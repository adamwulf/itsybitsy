import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { Agent } from "./agents";
import * as runtimeNames from "./runtime-names";
import {
  CLAUDE_CONTEXT_FILE,
  autopromptConfigResolverCtx,
  autopromptContextReaderCtx,
  autopromptSenderCtx,
  checkAndAutoprompt,
  checkSystemCoordinatorAutoprompt,
  createAutopromptState,
  deleteClaudeContext,
  evaluateAutopromptThresholds,
  getAgentContextRemaining,
  parseAutoThresholds,
  parseCodexContextRemaining,
  parseStatuslineContextRemaining,
  readClaudeContextRemaining,
  recordClaudeContextRemaining,
  renderAutoprompt,
  resolveAutopromptConfig,
} from "./autoprompt";

function makeAgent(overrides: Omit<Partial<Agent>, "meta"> & { meta?: Partial<Agent["meta"]> } = {}): Agent {
  const { meta: metaOverrides, ...rest } = overrides;
  return {
    id: "agent-test",
    repoPath: "/tmp/repo",
    repoName: "repo",
    repoRegistryName: "repo",
    state: "running",
    age: "1m",
    archived: false,
    children: [],
    ...rest,
    meta: {
      id: "agent-test",
      session_id: "sess-1",
      tmux_session: "ib-agent-test",
      prompt: "do work",
      manager: null,
      created: "2026-12-08T00:00:00Z",
      created_epoch: 1796688000,
      worktree: true,
      worker: true,
      agentType: "worker",
      model: "claude:opus",
      claude_pid: "1234",
      ...metaOverrides,
    },
  };
}

describe("parseAutoThresholds", () => {
  test("returns empty object when absent or empty string", () => {
    expect(parseAutoThresholds(undefined)).toEqual({});
    expect(parseAutoThresholds("")).toEqual({});
    expect(parseAutoThresholds("   ")).toEqual({});
  });

  test("parses comma-separated string, deduplicates, and sorts descending", () => {
    expect(parseAutoThresholds("50,30,20,10")).toEqual({ thresholds: [50, 30, 20, 10] });
    expect(parseAutoThresholds("10, 50, 30, 50, 20")).toEqual({ thresholds: [50, 30, 20, 10] });
    expect(parseAutoThresholds("33.5, 10, 0, 100")).toEqual({ thresholds: [100, 33.5, 10, 0] });
  });

  test("parses single number and YAML arrays", () => {
    expect(parseAutoThresholds(50)).toEqual({ thresholds: [50] });
    expect(parseAutoThresholds(0)).toEqual({ thresholds: [0] });
    expect(parseAutoThresholds(["50", "30", "20", "10"])).toEqual({ thresholds: [50, 30, 20, 10] });
    expect(parseAutoThresholds([20, 50])).toEqual({ thresholds: [50, 20] });
  });

  test("rejects invalid shapes, out-of-range numbers, and empty tokens", () => {
    expect(parseAutoThresholds(-1).error).toBeDefined();
    expect(parseAutoThresholds(101).error).toBeDefined();
    expect(parseAutoThresholds(NaN).error).toBeDefined();
    expect(parseAutoThresholds("50,,30").error).toBeDefined();
    expect(parseAutoThresholds(",50").error).toBeDefined();
    expect(parseAutoThresholds("50,").error).toBeDefined();
    expect(parseAutoThresholds("50%").error).toBeDefined();
    expect(parseAutoThresholds("abc").error).toBeDefined();
    expect(parseAutoThresholds([]).error).toBeDefined();
    expect(parseAutoThresholds(true).error).toBeDefined();
    expect(parseAutoThresholds({ a: 1 }).error).toBeDefined();
  });
});

describe("renderAutoprompt", () => {
  test("replaces all {CONTEXT} placeholders with rounded integer remaining percentage", () => {
    expect(
      renderAutoprompt("This is the text of the autoprompt, you have {CONTEXT} percent context left.", 50),
    ).toBe("This is the text of the autoprompt, you have 50 percent context left.");

    expect(renderAutoprompt("{CONTEXT}% left ({CONTEXT} percent)", 29.6)).toBe("30% left (30 percent)");
    expect(renderAutoprompt("{CONTEXT}% left", 29.4)).toBe("29% left");
    expect(renderAutoprompt("{CONTEXT}%", -5)).toBe("0%");
    expect(renderAutoprompt("{CONTEXT}%", 120)).toBe("100%");
    expect(renderAutoprompt("No placeholder here", 40)).toBe("No placeholder here");
  });
});

describe("parseStatuslineContextRemaining & claude-context.json persistence", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ib-autoprompt-ctx-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("prefers remaining_percentage, falls back to used_percentage and current_usage", () => {
    expect(
      parseStatuslineContextRemaining({
        session_id: "s1",
        context_window: { remaining_percentage: 48.4, used_percentage: 51.6 },
      }),
    ).toEqual({ remainingPct: 48, sessionId: "s1" });

    expect(
      parseStatuslineContextRemaining({
        session_id: "s2",
        context_window: { used_percentage: 70 },
      }),
    ).toEqual({ remainingPct: 30, sessionId: "s2" });

    expect(
      parseStatuslineContextRemaining({
        context_window: {
          context_window_size: 1_000_000,
          current_usage: {
            input_tokens: 100_000,
            cache_creation_input_tokens: 50_000,
            cache_read_input_tokens: 450_000,
            output_tokens: 0,
          },
        },
      }),
    ).toEqual({ remainingPct: 40 });

    expect(parseStatuslineContextRemaining({ session_id: "s3", context_window: { remaining_percentage: null } })).toEqual({
      remainingPct: null,
      sessionId: "s3",
    });
    expect(parseStatuslineContextRemaining(null)).toEqual({ remainingPct: null });
  });

  test("records, skips unchanged writes, clears on session change with null reading, and deletes cleanly", async () => {
    await recordClaudeContextRemaining(tempDir, { remainingPct: 52, sessionId: "s1" }, 1_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBe(52);
    const first = await Bun.file(join(tempDir, CLAUDE_CONTEXT_FILE)).json();
    expect(first).toEqual({ remainingPct: 52, updatedAt: 1000, sessionId: "s1" });

    // Unchanged reading does not rewrite updatedAt
    await recordClaudeContextRemaining(tempDir, { remainingPct: 52, sessionId: "s1" }, 2_000_000);
    const second = await Bun.file(join(tempDir, CLAUDE_CONTEXT_FILE)).json();
    expect(second.updatedAt).toBe(1000);

    // Changed reading updates file
    await recordClaudeContextRemaining(tempDir, { remainingPct: 48, sessionId: "s1" }, 3_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBe(48);

    // Null reading for SAME session leaves existing record intact
    await recordClaudeContextRemaining(tempDir, { remainingPct: null, sessionId: "s1" }, 4_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBe(48);

    // Null reading for NEW session (e.g. after /clear) deletes stale record
    await recordClaudeContextRemaining(tempDir, { remainingPct: null, sessionId: "s2" }, 5_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBeNull();

    // deleteClaudeContext removes both the record and leftover temp files
    await recordClaudeContextRemaining(tempDir, { remainingPct: 20, sessionId: "s2" }, 6_000_000);
    await Bun.write(join(tempDir, `${CLAUDE_CONTEXT_FILE}.tmp.999`), "partial");
    const warnings = await deleteClaudeContext(tempDir);
    expect(warnings).toEqual([]);
    expect(await readClaudeContextRemaining(tempDir)).toBeNull();
    expect(await Bun.file(join(tempDir, `${CLAUDE_CONTEXT_FILE}.tmp.999`)).exists()).toBe(false);
  });
});

describe("parseCodexContextRemaining", () => {
  test("parses standard Codex footer, LM Studio footer, and queued composer footer", () => {
    expect(
      parseCodexContextRemaining(
        "• Working (12s • esc to interrupt)\n\n› Ask Codex\n\n  GPT-6.2-Astra high · Context 93% left · weekly 0% left   ⚠ 3 warnings\n",
      ),
    ).toBe(93);

    expect(
      parseCodexContextRemaining(
        "›\n  qwen/qwen4-35b-a3b high · ~/worktree · Context 48% left\n",
      ),
    ).toBe(48);

    expect(
      parseCodexContextRemaining(
        "• Running\n  \x1b[2mtab to queue message      29% context left\x1b[0m\n",
      ),
    ).toBe(29);
  });

  test("ignores transcript mentions above the bottom footer", () => {
    expect(
      parseCodexContextRemaining(
        "You have Context 10% left in this quote\nline 2\nline 3\nline 4\n›\n  gpt-6-astra high · ~/worktree\n",
      ),
    ).toBeNull();
    expect(parseCodexContextRemaining("")).toBeNull();
  });
});

describe("evaluateAutopromptThresholds", () => {
  test("fires each threshold once on crossing, handles multi-threshold jump, and re-arms on compaction", () => {
    const thresholds = [50, 30, 20, 10];
    let fired = new Set<number>();

    // Above all thresholds
    let res = evaluateAutopromptThresholds(75, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(false);

    // Cross 50
    res = evaluateAutopromptThresholds(50, thresholds, fired);
    expect(res.newlyCrossed).toEqual([50]);
    expect(res.changed).toBe(true);
    fired = res.nextFired;

    // Stay below 50, above 30
    res = evaluateAutopromptThresholds(42, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(false);

    // Big jump straight from 42 to 18 — crosses both 30 and 20 together
    res = evaluateAutopromptThresholds(18, thresholds, fired);
    expect(res.newlyCrossed).toEqual([30, 20]);
    expect(res.changed).toBe(true);
    fired = res.nextFired;

    // Still at 15 — neither 30 nor 20 re-fires
    res = evaluateAutopromptThresholds(15, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(false);

    // Partial compaction up to 35 — re-arms 30 and 20, keeps 50 fired
    res = evaluateAutopromptThresholds(35, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(true);
    expect(Array.from(res.nextFired)).toEqual([50]);
    fired = res.nextFired;

    // Drop to 28 — fires 30 again, does NOT re-fire 50
    res = evaluateAutopromptThresholds(28, thresholds, fired);
    expect(res.newlyCrossed).toEqual([30]);
    fired = res.nextFired;

    // Full compaction up to 90 — clears all fired thresholds
    res = evaluateAutopromptThresholds(90, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(true);
    expect(res.nextFired.size).toBe(0);
    fired = res.nextFired;

    // Drop to 49 — fires 50 again
    res = evaluateAutopromptThresholds(49, thresholds, fired);
    expect(res.newlyCrossed).toEqual([50]);
  });
});

describe("resolveAutopromptConfig", () => {
  let fakeHome: string;
  let typesDir: string;

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), "ib-autoprompt-home-"));
    typesDir = join(fakeHome, ".itsybitsy", "agent-types");
    mkdirSync(typesDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(fakeHome, { recursive: true, force: true });
  });

  test("resolves layer precedence: <type> > _non_coordinator > _all, and coordinators skip _non_coordinator", async () => {
    await Bun.write(
      join(typesDir, "_all.md"),
      "---\nspawnable: false\nautoprompt: From all {CONTEXT}%\nautothreshold: 50,30\n---\n",
    );
    await Bun.write(
      join(typesDir, "_non_coordinator.md"),
      "---\nspawnable: false\nautoprompt: From non-coord {CONTEXT}%\n---\n",
    );
    await Bun.write(
      join(typesDir, "worker.md"),
      "---\ndescription: worker\ncanSpawnChildren: false\nautothreshold: 40,20,10\n---\n",
    );
    await Bun.write(
      join(typesDir, "repo-coordinator.md"),
      "---\ndescription: coord\ncanSpawnChildren: true\n---\n",
    );

    const workerCfg = await resolveAutopromptConfig("worker", false, fakeHome);
    expect(workerCfg).toEqual({
      prompt: "From non-coord {CONTEXT}%",
      thresholds: [40, 20, 10],
    });

    const coordCfg = await resolveAutopromptConfig("repo-coordinator", true, fakeHome);
    expect(coordCfg).toEqual({
      prompt: "From all {CONTEXT}%",
      thresholds: [50, 30],
    });
  });

  test("returns null if either autoprompt or autothreshold is missing across all layers", async () => {
    await Bun.write(
      join(typesDir, "worker.md"),
      "---\ndescription: worker\nautoprompt: Only prompt {CONTEXT}%\n---\n",
    );
    expect(await resolveAutopromptConfig("worker", false, fakeHome)).toBeNull();
  });
});

describe("checkAndAutoprompt & checkSystemCoordinatorAutoprompt", () => {
  let tempRepo: string;
  let origHome: string | undefined;
  let fakeHome: string;

  beforeEach(() => {
    tempRepo = mkdtempSync(join(tmpdir(), "ib-autoprompt-repo-"));
    fakeHome = mkdtempSync(join(tmpdir(), "ib-autoprompt-sys-"));
    origHome = process.env.HOME;
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    autopromptConfigResolverCtx.reset();
    autopromptContextReaderCtx.reset();
    autopromptSenderCtx.reset();
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  test("sends rendered prompt on threshold crossing, logs audit line, persists fired thresholds, and retries on failure", async () => {
    const agentDir = runtimeNames.agentDir(tempRepo, "agent-ap");
    mkdirSync(agentDir, { recursive: true });
    const agent = makeAgent({ id: "agent-ap", repoPath: tempRepo, state: "running" });

    autopromptConfigResolverCtx.set(async () => ({
      prompt: "This is the text of the autoprompt, you have {CONTEXT} percent context left.",
      thresholds: [50, 30, 20, 10],
    }));

    let currentPct: number | null = 65;
    autopromptContextReaderCtx.set(async () => currentPct);

    const sent: string[] = [];
    let shouldFail = false;
    autopromptSenderCtx.set(async (_agent, msg) => {
      if (shouldFail) return { ok: false, stderr: "delivery failed" };
      sent.push(msg);
      return { ok: true };
    });

    const persisted: number[][] = [];
    const persistFired = async (fired: number[]) => { persisted.push(fired); };
    const state = createAutopromptState();

    // 65% — nothing sent
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual([]);
    expect(persisted).toEqual([]);

    // 48% with transient delivery failure — does NOT mark 50 fired
    currentPct = 48;
    shouldFail = true;
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual([]);
    expect(state.firedThresholds.has(50)).toBe(false);

    // Retry succeeds — sends once, marks 50 fired, persists, logs to agent.log
    shouldFail = false;
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual(["This is the text of the autoprompt, you have 48 percent context left."]);
    expect(persisted).toEqual([[50]]);
    const logContent = await Bun.file(join(agentDir, "agent.log")).text();
    expect(logContent).toContain("[autoprompt] sent prompt: remaining=48% crossed=50");

    // Second tick at 48% — no duplicate send
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toHaveLength(1);

    // Crosses 30 and 20 in one jump at 19% — sends ONE prompt with 19
    currentPct = 19;
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual([
      "This is the text of the autoprompt, you have 48 percent context left.",
      "This is the text of the autoprompt, you have 19 percent context left.",
    ]);
    expect(persisted[persisted.length - 1]).toEqual([50, 30, 20]);

    // Compaction to 85% — persists cleared fired set without sending
    currentPct = 85;
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toHaveLength(2);
    expect(persisted[persisted.length - 1]).toEqual([]);
  });

  test("does not fire when agent is complete, stopped, compacting, or rate_limited", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Context {CONTEXT}%",
      thresholds: [50],
    }));
    autopromptContextReaderCtx.set(async () => 20);
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    for (const inactiveState of ["complete", "stopped", "compacting", "rate_limited", "api_error", "creating"] as const) {
      const state = createAutopromptState();
      await checkAndAutoprompt(makeAgent({ state: inactiveState }), state);
    }
    expect(sent).toEqual([]);
  });

  test("getAgentContextRemaining reads Claude statusline file and Codex tmux footer", async () => {
    const claudeAgent = makeAgent({ id: "agent-c", meta: { id: "agent-c", model: "claude:opus" } });
    const queueDir = join(fakeHome, ".itsybitsy", "agents", "agent-c");
    await recordClaudeContextRemaining(queueDir, { remainingPct: 37, sessionId: "s1" });
    expect(await getAgentContextRemaining(claudeAgent)).toBe(37);

    const codexAgent = makeAgent({ id: "agent-x", meta: { id: "agent-x", model: "codex:gpt-5.1-codex" } });
    expect(
      await getAgentContextRemaining(codexAgent, "›\n  GPT-6.2-Astra high · Context 28% left · weekly 40% left\n"),
    ).toBe(28);
  });

  test("checkSystemCoordinatorAutoprompt sends when coordinator crosses threshold", async () => {
    const coordHome = join(fakeHome, ".itsybitsy");
    await recordClaudeContextRemaining(coordHome, { remainingPct: 29, sessionId: "sys-1" });
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "System coordinator has {CONTEXT}% left",
      thresholds: [50, 30, 10],
    }));
    const sent: string[] = [];
    const apState = createAutopromptState();

    await checkSystemCoordinatorAutoprompt("running", null, apState, {
      coordinatorHome: coordHome,
      send: async (msg) => { sent.push(msg); return { ok: true }; },
    });
    expect(sent).toEqual(["System coordinator has 29% left"]);
    expect(Array.from(apState.firedThresholds).sort((a, b) => b - a)).toEqual([50, 30]);

    // Stopped/compacting does nothing
    await checkSystemCoordinatorAutoprompt("compacting", null, apState, {
      coordinatorHome: coordHome,
      send: async (msg) => { sent.push(msg); return { ok: true }; },
    });
    expect(sent).toHaveLength(1);
  });
});
