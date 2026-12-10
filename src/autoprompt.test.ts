import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { Agent } from "./agents";
import * as runtimeNames from "./runtime-names";
import { enqueueOutbox, readOutbox } from "./outbox";
import { drainOutbox, setSendSpawnRunner, resetSendSpawnRunner } from "./ib-commands";
import { spawnCtx as tmuxPollerSpawnCtx } from "./tmux-poller";
import { IB_COORDINATOR_SESSION } from "./coordinator";
import { isCodexApiError } from "./parse-state";
import { WATCHDOG_SENTINEL } from "./watchdog";
import {
  CLAUDE_CONTEXT_FILE,
  COORDINATOR_AUTOPROMPT_FILE,
  autopromptConfigResolverCtx,
  autopromptContextReaderCtx,
  autopromptSenderCtx,
  checkAndAutoprompt,
  checkSystemCoordinatorAutoprompt,
  createAutopromptState,
  deleteClaudeContext,
  deleteCoordinatorAutopromptState,
  evaluateAutopromptThresholds,
  getAgentContextRemaining,
  hasReadyCodexComposer,
  hasClaudeDraft,
  parseAutoThresholds,
  parseCodexContextRemaining,
  parseStatuslineContextRemaining,
  readClaudeContextRecord,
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

  test("preserves exact precision from remaining_percentage, used_percentage, and current_usage", () => {
    expect(
      parseStatuslineContextRemaining({
        session_id: "s1",
        context_window: { remaining_percentage: 50.4, used_percentage: 49.6 },
      }),
    ).toEqual({ remainingPct: 50.4, sessionId: "s1" });

    expect(
      parseStatuslineContextRemaining({
        session_id: "s2",
        context_window: { used_percentage: 69.5 },
      }),
    ).toEqual({ remainingPct: 30.5, sessionId: "s2" });

    // Exact decimal equality without IEEE-754 subtraction noise (100 - 99.8 === 0.2)
    const tiny = parseStatuslineContextRemaining({
      session_id: "s-tiny",
      context_window: { used_percentage: 99.8 },
    });
    expect(tiny).toEqual({ remainingPct: 0.2, sessionId: "s-tiny" });
    expect(evaluateAutopromptThresholds(tiny.remainingPct!, [0.2], new Set()).newlyCrossed).toEqual([0.2]);

    // Token-count fallback also preserves exact decimal equality (400 / 200000 = 0.2%)
    const tinyTokens = parseStatuslineContextRemaining({
      session_id: "s-tiny-tok",
      context_window: {
        context_window_size: 200_000,
        current_usage: { input_tokens: 199_600 },
      },
    });
    expect(tinyTokens).toEqual({ remainingPct: 0.2, sessionId: "s-tiny-tok" });
    expect(evaluateAutopromptThresholds(tinyTokens.remainingPct!, [0.2], new Set()).newlyCrossed).toEqual([0.2]);

    expect(
      parseStatuslineContextRemaining({
        context_window: {
          context_window_size: 1_000_000,
          current_usage: {
            input_tokens: 100_000,
            cache_creation_input_tokens: 50_000,
            cache_read_input_tokens: 450_000,
            output_tokens: 20_000,
          },
        },
      }),
    ).toEqual({ remainingPct: 40 });

    expect(parseStatuslineContextRemaining({ session_id: "s3", context_window: {
      remaining_percentage: null, context_window_size: 200_000, current_usage: { input_tokens: 0 },
    } })).toEqual({
      remainingPct: null,
      sessionId: "s3",
    });
    expect(parseStatuslineContextRemaining(null)).toEqual({ remainingPct: null });
  });

  test("records, skips unchanged writes, records cleared session_id marker, and deletes cleanly", async () => {
    await recordClaudeContextRemaining(tempDir, { remainingPct: 52.4, sessionId: "s1" }, 1_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBe(52.4);
    expect(await readClaudeContextRecord(tempDir)).toEqual({ remainingPct: 52.4, updatedAt: 1000, sessionId: "s1" });

    // Unchanged reading does not rewrite updatedAt
    await recordClaudeContextRemaining(tempDir, { remainingPct: 52.4, sessionId: "s1" }, 2_000_000);
    expect((await readClaudeContextRecord(tempDir))?.updatedAt).toBe(1000);

    // Changed reading updates file
    await recordClaudeContextRemaining(tempDir, { remainingPct: 48, sessionId: "s1" }, 3_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBe(48);

    // After compaction the same session can be waiting for a fresh sample.
    await recordClaudeContextRemaining(tempDir, { remainingPct: null, sessionId: "s1" }, 4_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBeNull();

    // Null reading for NEW session (e.g. after /clear) records null + new sessionId so readers reset fired state
    await recordClaudeContextRemaining(tempDir, { remainingPct: null, sessionId: "s2" }, 5_000_000);
    expect(await readClaudeContextRemaining(tempDir)).toBeNull();
    expect(await readClaudeContextRecord(tempDir)).toEqual({ remainingPct: null, updatedAt: 5000, sessionId: "s2" });

    // deleteClaudeContext removes both the record and leftover temp files
    await recordClaudeContextRemaining(tempDir, { remainingPct: 20, sessionId: "s2" }, 6_000_000);
    await Bun.write(join(tempDir, `${CLAUDE_CONTEXT_FILE}.tmp.999`), "partial");
    const warnings = await deleteClaudeContext(tempDir);
    expect(warnings).toEqual([]);
    expect(await readClaudeContextRecord(tempDir)).toBeNull();
    expect(await Bun.file(join(tempDir, `${CLAUDE_CONTEXT_FILE}.tmp.999`)).exists()).toBe(false);
  });
});

describe("parseCodexContextRemaining", () => {
  test("parses standard Codex footer, v0.174 two-line footer, LM Studio footer, and queued composer footer", () => {
    expect(
      parseCodexContextRemaining(
        "• Working (12s • esc to interrupt)\n\n› Ask Codex\n\n  GPT-6.2-Astra high · Context 93% left · weekly 0% left   ⚠ 3 warnings\n",
      ),
    ).toBe(93);

    expect(
      parseCodexContextRemaining(
        "› Ask Codex to do anything\n  GPT-6.2-Sol high · Context 76% left · weekly 0% left\n  ← for agents · ? for shortcuts\n",
      ),
    ).toBe(76);

    expect(
      parseCodexContextRemaining(
        "›\n  qwen/qwen4-35b-a3b high · ~/worktree · Context 48% left\n",
      ),
    ).toBe(48);

    // Fugu footers omit a directory segment and do not start with gpt-/codex-
    expect(parseCodexContextRemaining("›\n  fugu high · Context 28% left\n")).toBe(28);
    expect(parseCodexContextRemaining("›\n  fugu-ultra high · Context 28% left · weekly 46% left\n")).toBe(28);
    expect(
      parseCodexContextRemaining(
        "› Show the footer\n  fugu high · Context 12% left\n  fugu high · weekly 80% left\n",
      ),
    ).toBeNull();
    expect(hasReadyCodexComposer("• Running\n›\n  tab to queue message      29% context left\n")).toBe(false);
    expect(hasReadyCodexComposer("› draft text\n  gpt-5.5 high · Context 45% left\n")).toBe(false);
    expect(hasReadyCodexComposer("›\n  multiline draft line\n  gpt-5.5 high · Context 45% left\n")).toBe(false);
    expect(hasReadyCodexComposer("› Ask Codex to do anything\n  GPT-6.2-Astra high · Context 45% left\n")).toBe(false);
    expect(hasReadyCodexComposer("› \x1b[2mAsk Codex to do anything\x1b[0m\n  GPT-6.2-Astra high · Context 45% left\n")).toBe(true);
    expect(hasReadyCodexComposer("›\n  fugu high · Context 28% left\n")).toBe(true);
    expect(hasReadyCodexComposer("›\n  local/model high · ~/.itsybitsy\n  ? for shortcuts\n\x1b[0m\n")).toBe(true);
    expect(hasReadyCodexComposer("›\n  73% context left\n")).toBe(true);
    expect(hasReadyCodexComposer("›\n  local/model high · Context 73% left\n  ctrl+c to interrupt\n")).toBe(false);

    expect(hasClaudeDraft("──────\n❯ draft text\n──────\n? for shortcuts\n")).toBe(true);
    expect(hasClaudeDraft("──────\n❯\nsecond line\n──────\n? for shortcuts\n")).toBe(true);
    expect(hasClaudeDraft("──────\n❯\n──────\n? for shortcuts\n")).toBe(false);
    expect(hasClaudeDraft("──────\n❯ \x1b[2mTry \"fix tests\"\x1b[0m\n──────\n? for shortcuts\n")).toBe(false);

    expect(hasReadyCodexComposer("GPT-6.2-Astra high · Context 45% left")).toBe(false);

    // Codex v0.174 two-line footer is recognized by isCodexApiError too
    const v174CapErr = "■ Selected model is at capacity. Please try a different model.\n›\n  GPT-6.2-Astra high · Context 45% left\n  ← for agents · ? for shortcuts\n";
    expect(isCodexApiError(v174CapErr, true)).toBe(true);

    expect(
      parseCodexContextRemaining(
        "• Running\n›\n  \x1b[2mtab to queue message      29% context left\x1b[0m\n",
      ),
    ).toBe(29);
  });

  test("ignores draft/transcript lines that resemble footers above the real footer or prompt", () => {
    // Footer-like draft immediately above a real footer lacking a context gauge
    expect(
      parseCodexContextRemaining(
        "› Show the footer\n  GPT-6.2-Astra high · Context 12% left\n  GPT-6.2-Astra high · weekly 80% left\n",
      ),
    ).toBeNull();

    // Transcript line containing · Context N% left above the prompt
    expect(
      parseCodexContextRemaining("• Summarize when there is  ·  Context 12% left\n›\n"),
    ).toBeNull();

    // Random text ending in N% context left without "tab to queue message"
    expect(
      parseCodexContextRemaining("Some output line      12% context left\n"),
    ).toBeNull();

    expect(parseCodexContextRemaining("")).toBeNull();
    expect(parseCodexContextRemaining("›\n  ? for shortcuts      23% context left")).toBe(23);
    expect(parseCodexContextRemaining("›\n  ? for shortcuts 23% context left")).toBe(23);
    expect(parseCodexContextRemaining("›\n  ← for agents · ? for shortcuts      23% context left")).toBe(23);
    expect(parseCodexContextRemaining("›\n  Plan mode (⇧tab to cycle) · 24% context left")).toBe(24);
    expect(parseCodexContextRemaining("›\n  ? for shortcuts      24% context left · ⚠ 5 warnings · f2 to view")).toBe(24);
    expect(parseCodexContextRemaining("›\n  ? for shortcuts      100% context left")).toBeNull();
    expect(parseCodexContextRemaining("›\n  23% context left")).toBe(23);
    expect(parseCodexContextRemaining("›\n  Context 23% left")).toBe(23);
    expect(parseCodexContextRemaining("›\n  Context 23% left · ~/repo")).toBe(23);
    expect(parseCodexContextRemaining("Context 23% left")).toBeNull();
  });
});

describe("evaluateAutopromptThresholds", () => {
  test("compares exact unrounded percentages (does not fire 50% at 50.4% or 0% at 0.4%)", () => {
    expect(evaluateAutopromptThresholds(50.4, [50], new Set()).newlyCrossed).toEqual([]);
    expect(evaluateAutopromptThresholds(0.4, [0], new Set()).newlyCrossed).toEqual([]);
    // Recovery to 50.4% re-arms 50%
    expect(evaluateAutopromptThresholds(50.4, [50], new Set([50])).nextFired.has(50)).toBe(false);
    // Fractional threshold 50.5 fires at 50.4 and not at 50.6
    expect(evaluateAutopromptThresholds(50.6, [50.5], new Set()).newlyCrossed).toEqual([]);
    expect(evaluateAutopromptThresholds(50.4, [50.5], new Set()).newlyCrossed).toEqual([50.5]);
  });

  test("fires each threshold once on crossing, handles multi-threshold jump, and re-arms on compaction", () => {
    const thresholds = [50, 30, 20, 10];
    let fired = new Set<number>();

    let res = evaluateAutopromptThresholds(75, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(false);

    res = evaluateAutopromptThresholds(50, thresholds, fired);
    expect(res.newlyCrossed).toEqual([50]);
    expect(res.changed).toBe(true);
    fired = res.nextFired;

    res = evaluateAutopromptThresholds(42, thresholds, fired);
    expect(res.newlyCrossed).toEqual([]);
    expect(res.changed).toBe(false);

    // Big jump straight from 42 to 18 — crosses both 30 and 20 together
    res = evaluateAutopromptThresholds(18, thresholds, fired);
    expect(res.newlyCrossed).toEqual([30, 20]);
    expect(res.changed).toBe(true);
    fired = res.nextFired;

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

describe("checkAndAutoprompt, session clear, persistDirty retry, and outbox delivery gating", () => {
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
    resetSendSpawnRunner();
    tmuxPollerSpawnCtx.reset();
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    rmSync(tempRepo, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  test("sends rendered prompt on threshold crossing, logs audit line, retries dropped persistence without resending, and resets on /clear session change", async () => {
    const agentDir = runtimeNames.agentDir(tempRepo, "agent-ap");
    mkdirSync(agentDir, { recursive: true });
    const agent = makeAgent({ id: "agent-ap", repoPath: tempRepo, state: "running" });

    autopromptConfigResolverCtx.set(async () => ({
      prompt: "This is the text of the autoprompt, you have {CONTEXT} percent context left.",
      thresholds: [100, 50, 30, 20, 10],
    }));

    let currentReading: { remainingPct: number | null; sessionId?: string } | null = {
      remainingPct: 48.2,
      sessionId: "s1",
    };
    autopromptContextReaderCtx.set(async () => currentReading);

    const sent: string[] = [];
    autopromptSenderCtx.set(async (_agent, msg) => {
      sent.push(msg);
      return { ok: true };
    });

    // Simulate a dropped transient lock write on the first persist attempt
    let allowPersist = false;
    const persisted: Array<{ fired: number[]; sessionId?: string }> = [];
    const persistFired = async (fired: number[], sessionId: string | undefined) => {
      if (!allowPersist) return false;
      persisted.push({ fired, sessionId });
      return true;
    };
    const state = createAutopromptState();

    // Crosses 100 and 50 at 48.2%; persistence fails -> persistDirty stays true
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual(["This is the text of the autoprompt, you have 48 percent context left."]);
    expect(persisted).toEqual([]);
    expect(state.persistDirty).toBe(true);

    // Next tick at same reading: persistence now succeeds without sending again!
    allowPersist = true;
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toHaveLength(1);
    expect(persisted).toEqual([{ fired: [100, 50], sessionId: "s1" }]);
    expect(state.persistDirty).toBe(false);

    // /clear happens: new sessionId "s2" with remainingPct: null resets firedThresholds!
    currentReading = { remainingPct: null, sessionId: "s2" };
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(state.firedThresholds.size).toBe(0);
    expect(state.sessionId).toBe("s2");
    expect(persisted[persisted.length - 1]).toEqual({ fired: [], sessionId: "s2" });

    // First reading of new session "s2" is 100% -> 100% threshold fires again cleanly!
    currentReading = { remainingPct: 100, sessionId: "s2" };
    await checkAndAutoprompt(agent, state, { persistFired });
    expect(sent).toEqual([
      "This is the text of the autoprompt, you have 48 percent context left.",
      "This is the text of the autoprompt, you have 100 percent context left.",
    ]);
  });

  test("does not fire when agent is complete, stopped, compacting, or rate_limited", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Context {CONTEXT}%",
      thresholds: [50],
    }));
    autopromptContextReaderCtx.set(async () => ({ remainingPct: 20, sessionId: "s1" }));
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    for (const inactiveState of ["complete", "stopped", "compacting", "rate_limited", "api_error", "creating"] as const) {
      const state = createAutopromptState();
      await checkAndAutoprompt(makeAgent({ state: inactiveState }), state);
    }
    expect(sent).toEqual([]);
  });

  test("drainOutbox discards queued autoprompt if agent completed, compacted, or cleared before delivery", async () => {
    const agentDir = runtimeNames.agentDir(tempRepo, "agent-gate");
    mkdirSync(agentDir, { recursive: true });
    const queueDir = join(fakeHome, ".itsybitsy", "agents", "agent-gate");
    mkdirSync(queueDir, { recursive: true });

    const typesDir = join(fakeHome, ".itsybitsy", "agent-types");
    mkdirSync(typesDir, { recursive: true });
    const workerType = join(typesDir, "worker.md");
    await Bun.write(workerType, "---\nname: worker\nautoprompt: You have {CONTEXT} percent context left.\nautothreshold: [50, 30, 20]\n---\n");

    const tmuxCalls: string[][] = [];
    setSendSpawnRunner((cmd) => {
      tmuxCalls.push(cmd);
      return {
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        exited: Promise.resolve(0),
      };
    });

    const agent = makeAgent({
      id: "agent-gate",
      repoPath: tempRepo,
      state: "running",
      meta: { id: "agent-gate", tmux_session: "tmux-gate", model: "claude:opus" },
    });

    // Mock tmux pane probe (live vs dead) + capture-pane for live delivery-time checks
    const readyClaudePane = await Bun.file("src/fixtures/claude-idle-shortcuts.txt").text();
    let livePaneText = readyClaudePane;
    let paneDead = false;
    tmuxPollerSpawnCtx.set(((cmd: string[]) => {
      const text = cmd[1] === "list-panes" ? (paneDead ? "1\n" : "0\n") : livePaneText;
      return {
        stdout: new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
        }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        exited: Promise.resolve(0),
      };
    }) as any);

    // Case 1: agent signed off (meta.json state = "complete") before drain
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ ...agent.meta, state: "complete" }));
    await enqueueOutbox(queueDir, {
      message: "You have 48 percent context left.",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { sessionId: "s1", threshold: 50 },
    });
    await drainOutbox(agent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Case 2: agent is still running, but compacted above threshold (80% > 50%) before drain
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ ...agent.meta, state: "running" }));
    await recordClaudeContextRemaining(queueDir, { remainingPct: 80, sessionId: "s1" });
    await enqueueOutbox(queueDir, {
      message: "You have 48 percent context left.",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { sessionId: "s1", threshold: 50 },
    });
    await drainOutbox(agent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Case 3: agent cleared (sessionId changed to "s2") before drain
    await recordClaudeContextRemaining(queueDir, { remainingPct: null, sessionId: "s2" });
    await enqueueOutbox(queueDir, {
      message: "You have 48 percent context left.",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { sessionId: "s1", threshold: 50 },
    });
    await drainOutbox(agent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Case 4: multi-threshold crossing [30, 20] queued at 18% -> partial recovery to 25% STILL delivers AND re-renders live {CONTEXT}=25!
    await recordClaudeContextRemaining(queueDir, { remainingPct: 25, sessionId: "s2" });
    await enqueueOutbox(queueDir, {
      message: "You have 18 percent context left.",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: {
        sessionId: "s2",
        threshold: 30,
        thresholds: [30, 20],
        template: "You have {CONTEXT} percent context left.",
      },
    });
    await drainOutbox(agent, queueDir);
    const sendKeyArgs = tmuxCalls.filter((c) => c[1] === "send-keys").map((c) => c.join(" "));
    expect(sendKeyArgs.some((line) => line.includes("You have 25 percent context left."))).toBe(true);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Case 4b: Claude permission dialog or draft defers per-agent Claude delivery
    tmuxCalls.length = 0;
    livePaneText = "──────\n❯ unfinished draft\n──────\n? for shortcuts\n";
    await enqueueOutbox(queueDir, {
      message: "You have 25 percent context left.",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { sessionId: "s2", threshold: 30, thresholds: [30], template: "You have {CONTEXT} percent context left." },
    });
    await drainOutbox(agent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toHaveLength(1);

    // Dead retained pane discards the queued prompt
    paneDead = true;
    await drainOutbox(agent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toEqual([]);
    paneDead = false;

    // Case 5: Codex queued at 45% -> live footer rose to 80% -> discarded (even while draft open!)
    tmuxCalls.length = 0;
    const codexAgent = makeAgent({
      id: "agent-gate",
      repoPath: tempRepo,
      state: "running",
      meta: { id: "agent-gate", tmux_session: "tmux-gate", model: "codex:gpt-5.1-codex" },
    });
    livePaneText = "• Running\n› draft text\n  tab to queue message      60% context left\n";
    await enqueueOutbox(queueDir, {
      message: "Codex 45% left",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { threshold: 50, thresholds: [50] },
    });
    await drainOutbox(codexAgent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Codex idle draft ("› draft text" above normal footer) -> deferred, stays queued
    livePaneText = "› draft text\n  GPT-6.2-Astra high · Context 29% left\n";
    await enqueueOutbox(queueDir, {
      message: "Codex 29% left",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { threshold: 30, thresholds: [30] },
    });
    await drainOutbox(codexAgent, queueDir);
    expect(tmuxCalls.filter((c) => c[1] === "send-keys")).toEqual([]);
    expect(await readOutbox(queueDir)).toHaveLength(1);

    // A working composer or a hidden gauge keeps the notice in the outbox.
    livePaneText = await Bun.file("src/fixtures/codex-snapshot-input-fail-6.txt").text();
    livePaneText = livePaneText.replace("86% left", "24% left");
    await drainOutbox(codexAgent, queueDir);
    expect(await readOutbox(queueDir)).toHaveLength(1);
    livePaneText = "› \x1b[2mAsk Codex to do anything\x1b[0m\n  Context 24% left\n  ← for agents · esc to interrupt";
    await drainOutbox(codexAgent, queueDir);
    expect(await readOutbox(queueDir)).toHaveLength(1);
    livePaneText = livePaneText.replace("esc to interrupt", "esc twice to interrupt");
    await drainOutbox(codexAgent, queueDir);
    expect(await readOutbox(queueDir)).toHaveLength(1);
    livePaneText = "›\n  ? for shortcuts";
    await drainOutbox(codexAgent, queueDir);
    expect(await readOutbox(queueDir)).toHaveLength(1);
    // Removing the type setting cancels the queued notice even when the
    // composer becomes ready again.
    await Bun.write(workerType, "---\nname: worker\n---\n");
    livePaneText = "›\n  ? for shortcuts      24% context left";
    await drainOutbox(codexAgent, queueDir);
    expect(await readOutbox(queueDir)).toEqual([]);
    expect(tmuxCalls.filter((cmd) => cmd[1] === "send-keys")).toEqual([]);

    // Agy's custom statusline reports usage. A draft defers the notice and
    // delivery substitutes the remaining percentage from the latest idle pane.
    const agyAgent = makeAgent({
      id: "agent-gate",
      repoPath: tempRepo,
      state: "waiting",
      meta: { id: "agent-gate", tmux_session: "tmux-gate", model: "agy:default" },
    });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ ...agyAgent.meta, state: "waiting" }));
    const idlePane = await Bun.file("src/fixtures/agy-idle-prompt.txt").text();
    const gaugePane = idlePane.trimEnd() + "\nGemini 3.8 Flash (High) | Context: 76%\n";
    livePaneText = gaugePane.replace("\n>\n", "\n> draft\n");
    await Bun.write(workerType, "---\nname: worker\nautoprompt: Agy {CONTEXT}% left\nautothreshold: 30\n---\n");
    const pending = createAutopromptState();
    await checkAndAutoprompt(agyAgent, pending, { tmuxOutput: livePaneText });
    await checkAndAutoprompt(agyAgent, pending, { tmuxOutput: livePaneText });
    await drainOutbox(agyAgent, queueDir);
    expect(await readOutbox(queueDir)).toHaveLength(1);
    livePaneText = gaugePane.replace("76%", "77%");
    await drainOutbox(agyAgent, queueDir);
    expect(tmuxCalls.some((cmd) => cmd[1] === "send-keys" && cmd.join(" ").includes("Agy 23% left"))).toBe(true);
    expect(await readOutbox(queueDir)).toEqual([]);

    // Case 6: @system with deleted context record after fresh restart -> discarded, without masking a subsequent failed send
    const sysQueue = join(fakeHome, ".itsybitsy", "sys-gate");
    mkdirSync(sysQueue, { recursive: true });
    livePaneText = readyClaudePane;
    const sysAgent = makeAgent({
      id: IB_COORDINATOR_SESSION,
      repoPath: tempRepo,
      state: "running",
      meta: { id: IB_COORDINATOR_SESSION, tmux_session: IB_COORDINATOR_SESSION, model: "claude:opus" },
    });
    await enqueueOutbox(sysQueue, {
      message: "Old session autoprompt",
      fromAgent: WATCHDOG_SENTINEL,
      raw: false,
      autoprompt: { sessionId: "old-sys-session", threshold: 50, thresholds: [50], isSystemCoordinator: true },
    });
    await enqueueOutbox(sysQueue, {
      message: "Ordinary message",
      fromAgent: "",
      raw: false,
    });
    setSendSpawnRunner((cmd) => ({
      stdout: new ReadableStream({ start(c) { c.close(); } }),
      stderr: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("tmux fail")); c.close(); } }),
      exited: Promise.resolve(cmd[1] === "send-keys" ? 1 : 0),
    }));
    const drainRes = await drainOutbox(sysAgent, sysQueue);
    expect(drainRes.ok).toBe(false);
    const remainingQueue = await readOutbox(sysQueue);
    expect(remainingQueue.map((m) => m.message)).toEqual(["Ordinary message"]);
  });

  test("getAgentContextRemaining reads Claude statusline record with sessionId and Codex tmux footer", async () => {
    const claudeAgent = makeAgent({ id: "agent-c", meta: { id: "agent-c", model: "claude:opus" } });
    const queueDir = join(fakeHome, ".itsybitsy", "agents", "agent-c");
    await recordClaudeContextRemaining(queueDir, { remainingPct: 37.5, sessionId: "s1" });
    expect(await getAgentContextRemaining(claudeAgent)).toEqual({ remainingPct: 37.5, sessionId: "s1" });

    const codexAgent = makeAgent({ id: "agent-x", meta: { id: "agent-x", model: "codex:gpt-5.1-codex" } });
    expect(
      await getAgentContextRemaining(codexAgent, "›\n  GPT-6.2-Astra high · Context 28% left · weekly 40% left\n"),
    ).toEqual({ remainingPct: 28 });
  });

  test("checkSystemCoordinatorAutoprompt persists durable state across dashboards and resets on session change", async () => {
    const coordHome = join(fakeHome, ".itsybitsy");
    await recordClaudeContextRemaining(coordHome, { remainingPct: 29, sessionId: "sys-1" });
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "System coordinator has {CONTEXT}% left",
      thresholds: [50, 30, 10],
    }));
    const sent: Array<{ msg: string; meta?: { sessionId?: string; threshold?: number; thresholds?: number[]; template?: string; isSystemCoordinator?: boolean } }> = [];

    // First dashboard poll fires 50 & 30 and persists to coordinator-autoprompt.json
    await checkSystemCoordinatorAutoprompt("running", {
      coordinatorHome: coordHome,
      send: async (msg, meta) => { sent.push({ msg, meta }); return { ok: true }; },
    });
    expect(sent).toEqual([{ msg: "System coordinator has 29% left", meta: { sessionId: "sys-1", threshold: 50, thresholds: [50, 30], template: "System coordinator has {CONTEXT}% left", isSystemCoordinator: true } }]);
    const persisted = await Bun.file(join(coordHome, COORDINATOR_AUTOPROMPT_FILE)).json();
    expect(persisted).toEqual({ firedThresholds: [50, 30], sessionId: "sys-1" });

    // Second dashboard / restarted ib watch with SAME sessionId does NOT re-send
    await checkSystemCoordinatorAutoprompt("running", {
      coordinatorHome: coordHome,
      send: async (msg, meta) => { sent.push({ msg, meta }); return { ok: true }; },
    });
    expect(sent).toHaveLength(1);

    // /clear changes sessionId to sys-2 -> resets durable state and fires again when sys-2 crosses 50
    await recordClaudeContextRemaining(coordHome, { remainingPct: null, sessionId: "sys-2" });
    await checkSystemCoordinatorAutoprompt("running", {
      coordinatorHome: coordHome,
      send: async (msg, meta) => { sent.push({ msg, meta }); return { ok: true }; },
    });
    expect(await Bun.file(join(coordHome, COORDINATOR_AUTOPROMPT_FILE)).json()).toEqual({
      firedThresholds: [],
      sessionId: "sys-2",
    });

    await recordClaudeContextRemaining(coordHome, { remainingPct: 45, sessionId: "sys-2" });
    await checkSystemCoordinatorAutoprompt("running", {
      coordinatorHome: coordHome,
      send: async (msg, meta) => { sent.push({ msg, meta }); return { ok: true }; },
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ msg: "System coordinator has 45% left", meta: { sessionId: "sys-2", threshold: 50, thresholds: [50], template: "System coordinator has {CONTEXT}% left", isSystemCoordinator: true } });

    await deleteCoordinatorAutopromptState(coordHome);
    expect(await Bun.file(join(coordHome, COORDINATOR_AUTOPROMPT_FILE)).exists()).toBe(false);
  });
});
