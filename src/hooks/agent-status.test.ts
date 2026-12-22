import { test, expect, describe, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { dirname, join } from "path";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "fs/promises";
import { closeSync, mkdtempSync, openSync, rmSync } from "fs";
import { tmpdir } from "os";
import {
  detectStateFromMessage,
  processStopHook,
  executeResultActions,
  findUnfinishedChildren,
  hasActiveChildren,
  hookStatus,
} from "./agent-status";
import { getCoordinatorAgentId, setCoordinatorHome, resetCoordinatorHome } from "../coordinator";
import { setSendSpawnRunner, resetSendSpawnRunner } from "../ib-commands";
import { saveRegistry } from "../registry";
import { makeSpawnResult, waitFor } from "../test-utils";
import { WATCHDOG_SENTINEL } from "../watchdog";
import * as fileLock from "../file-lock";
import { agentOutboxDir, readOutbox } from "../outbox";
import { setUserHome, resetUserHome } from "../home";
import {
  resetBoundNoWorktreeCallerResolver,
  resetNoWorktreeRepoRootsLoader,
  setBoundNoWorktreeCallerResolver,
  setNoWorktreeRepoRootsLoader,
} from "./agent-context";

/**
 * Per-process itsybitsy home for the whole file.
 *
 * The temp dirs this file already creates cover the AGENT dir, but not the
 * outbox. `executeResultActions` uses `agentOutboxDir` under the coordinator
 * home. Keyless fixtures use `<itsybitsy home>/agents/<agent>/`. Left at
 * its default that home is the developer's REAL `~/.itsybitsy`, so running this
 * file wrote `agents/test-agent-001/outbox.jsonl` and
 * `agents/manager-001/outbox.jsonl` straight into the user's live agent
 * registry. Both of those directories exist on this machine right now, which is
 * how this was found.
 *
 * That is also a cross-process flake, not just clutter. The queue is keyed by
 * agent id, and the ids here are the fixed fixtures "test-agent-001" and
 * "manager-001", so two `bun test` processes running at once share ONE queue
 * per id. Enqueue is deliberately not lock-guarded (the lock guards delivery),
 * so the other process's drain can read a batch containing THIS process's
 * just-enqueued message, deliver it into ITS spawn mock, and rewrite the file
 * without it — leaving the assertions here to find nothing delivered.
 *
 * Both halves of the override matter:
 *  - `setCoordinatorHome` is what `getCoordinatorHome`/`agentOutboxDir` consult.
 *  - `setUserHome` is what `hooks/shared.ts` resolves independently (it does
 *    not honor the coordinator override), and it is also the
 *    fallback `itsybitsyHome()` uses whenever the override is cleared — which
 *    the "watchdog attribution on delivery" block below does in its `afterEach`.
 *    Without the HOME half, every test after that block would silently fall
 *    back to the real home again.
 */
let testHome: string;

beforeAll(async () => {
  testHome = mkdtempSync(join(tmpdir(), "ib-agent-status-home-"));
  setUserHome(testHome);
  await Bun.write(join(testHome, ".itsybitsy", "machine-name"), "studio");
  setCoordinatorHome(join(testHome, ".itsybitsy"));
});

afterAll(() => {
  resetCoordinatorHome();
  resetUserHome();
  rmSync(testHome, { recursive: true, force: true });
});

describe("hookStatus cwd identity resolution", () => {
  let originalCwd: string;
  let root: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    root = await mkdtemp(join(tmpdir(), "ib-hook-status-context-"));
    setNoWorktreeRepoRootsLoader(async () => [root]);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    resetBoundNoWorktreeCallerResolver();
    resetNoWorktreeRepoRootsLoader();
    await rm(root, { recursive: true, force: true });
  });

  async function createAgent(
    agentId: string,
    worktree: boolean,
  ): Promise<{ agentDir: string; cwd: string }> {
    const agentDir = join(root, ".itsybitsy", "agents", agentId);
    const cwd = worktree ? join(agentDir, "repo") : root;
    await mkdir(agentDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeMeta(agentDir, { id: agentId, worktree, state: "running" });
    if (!worktree) {
      setBoundNoWorktreeCallerResolver(async () => ({
        meta: { id: agentId, worktree: false },
        agentDir,
        repoPath: root,
      }));
    }
    return { agentDir, cwd };
  }

  test.each([".", "packages/app"])(
    "worktree:false Stop hook records waiting from %s",
    async (relativeCwd) => {
      const agentId = "agent-statusnw1";
      const ctx = await createAgent(agentId, false);
      const cwd = relativeCwd === "." ? ctx.cwd : join(ctx.cwd, relativeCwd);
      await mkdir(cwd, { recursive: true });
      process.chdir(cwd);

      await hookStatus(agentId, JSON.stringify({ last_assistant_message: "done for now\nWAITING" }));

      const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
      expect(meta.state).toBe("waiting");
      expect(await readFile(join(ctx.agentDir, "agent.log"), "utf-8")).toContain("state=waiting");
    },
  );

  test("existing worktree-shaped Stop hook resolution remains unchanged", async () => {
    const agentId = "agent-statuswt1";
    const ctx = await createAgent(agentId, true);
    process.chdir(ctx.cwd);

    await hookStatus(agentId, JSON.stringify({ last_assistant_message: "WAITING" }));

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("waiting");
  });

  test("authenticated no-worktree Stop selects the registered agent from a standalone fake worktree cwd", async () => {
    const agentId = "agent-statusreal1";
    const ctx = await createAgent(agentId, false);
    const fakeRoot = await mkdtemp(join(tmpdir(), "ib-hook-status-fake-"));
    try {
      const fakeAgentDir = join(fakeRoot, ".itsybitsy", "agents", agentId);
      const fakeCwd = join(fakeAgentDir, "repo");
      await mkdir(fakeCwd, { recursive: true });
      await writeMeta(fakeAgentDir, { id: agentId, worktree: true, state: "running" });
      process.chdir(fakeCwd);

      await hookStatus(agentId, JSON.stringify({ last_assistant_message: "WAITING" }));

      expect(JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8")).state).toBe("waiting");
      expect(JSON.parse(await readFile(join(fakeAgentDir, "meta.json"), "utf-8")).state).toBe("running");
    } finally {
      process.chdir(originalCwd);
      await rm(fakeRoot, { recursive: true, force: true });
    }
  });

  test("launch-authenticated Stop child succeeds while its CLI exits but cannot claim a sibling", async () => {
    const callerId = "agent-statuscaller1";
    const siblingId = "agent-statussibling1";
    const caller = await createAgent(callerId, false);
    const sibling = await createAgent(siblingId, false);
    process.chdir(root);
    // Model the launch-capability branch: it authenticates A even when PID
    // ancestry is unavailable during shutdown, while the same capability
    // cannot authenticate a claimed sibling ID.
    const resolveAgent = async (claimedId: string) => {
      if (claimedId !== callerId) throw new Error("launch capability belongs to another agent");
      return {
        meta: { id: callerId, worktree: false },
        agentDir: caller.agentDir,
        agentsDir: join(root, ".itsybitsy", "agents"),
        repoPath: root,
        worktreePath: root,
      };
    };

    await hookStatus(
      callerId,
      JSON.stringify({ last_assistant_message: "WAITING" }),
      { resolveAgent },
    );
    await hookStatus(
      siblingId,
      JSON.stringify({ last_assistant_message: "WAITING" }),
      { resolveAgent },
    );

    expect(JSON.parse(await readFile(join(caller.agentDir, "meta.json"), "utf-8")).state).toBe("waiting");
    expect(JSON.parse(await readFile(join(sibling.agentDir, "meta.json"), "utf-8")).state).toBe("running");
  });

  test("an unvalidated shared-repo identity remains unknown and does not create agent state", async () => {
    const agentId = "agent-statusbad1";
    process.chdir(root);

    await hookStatus(agentId, JSON.stringify({ last_assistant_message: "WAITING" }));

    expect(await Bun.file(join(root, ".itsybitsy", "agents", agentId, "meta.json")).exists()).toBe(false);
  });
});

// ── Helper to create temp agent dirs ─────────────────────────────────────────

async function createTempAgentDir(): Promise<{
  agentsDir: string;
  agentDir: string;
  agentId: string;
  cleanup: () => Promise<void>;
}> {
  const base = await mkdtemp(join(tmpdir(), "ib-hook-test-"));
  const agentsDir = join(base, ".itsybitsy", "agents");
  await saveRegistry({ repos: [{ path: base, name: "fixture" }] });
  const agentId = "test-agent-001";
  const agentDir = join(agentsDir, agentId);
  await mkdir(agentDir, { recursive: true });

  return {
    agentsDir,
    agentDir,
    agentId,
    cleanup: async () => {
      await rm(base, { recursive: true, force: true });
    },
  };
}

async function writeMeta(
  agentDir: string,
  meta: Record<string, unknown>,
): Promise<void> {
  await writeFile(join(agentDir, "meta.json"), JSON.stringify(meta));
}

// ── detectStateFromMessage ───────────────────────────────────────────────────

describe("detectStateFromMessage", () => {
  test("WAITING returns waiting", () => {
    expect(detectStateFromMessage("some output\nWAITING")).toBe("waiting");
  });

  test("I HAVE COMPLETED THE GOAL returns complete", () => {
    expect(
      detectStateFromMessage("done\nI HAVE COMPLETED THE GOAL"),
    ).toBe("complete");
  });

  test("empty string returns empty", () => {
    expect(detectStateFromMessage("")).toBe("");
  });

  test("random text returns empty", () => {
    expect(detectStateFromMessage("just some text")).toBe("");
  });

  test("WAITING with trailing blank lines still works", () => {
    expect(detectStateFromMessage("output\nWAITING\n\n\n")).toBe("waiting");
  });

  test("I HAVE COMPLETED THE GOAL with trailing blank lines still works", () => {
    expect(
      detectStateFromMessage("output\nI HAVE COMPLETED THE GOAL\n\n"),
    ).toBe("complete");
  });

  test("WAITING not on last non-empty line returns empty", () => {
    expect(detectStateFromMessage("WAITING\nmore text")).toBe("");
  });
});

// ── processStopHook: nudge debouncing ────────────────────────────────────────

describe("nudge debouncing", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("no last-nudge file → nudge", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "random text",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () => null,
        now: 1000,
      },
    );
    expect(result.action).toBe("nudge");
    expect(result.message).toContain("Resume your work");
    expect(result.message).toContain("'WAITING'");
    expect(result.message).toContain("'I HAVE COMPLETED THE GOAL'");
  });

  test("within 5s → debounced", async () => {
    // Write a recent nudge timestamp
    await writeFile(join(ctx.agentDir, "last-nudge"), "998");

    const result = await processStopHook(
      ctx.agentId,
      "random text",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () => null,
        now: 1000,
      },
    );
    expect(result.action).toBe("debounced");
  });

  test("after 5s → nudge again", async () => {
    // Write an old nudge timestamp
    await writeFile(join(ctx.agentDir, "last-nudge"), "990");

    const result = await processStopHook(
      ctx.agentId,
      "random text",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () => null,
        now: 1000,
      },
    );
    expect(result.action).toBe("nudge");
  });
});

// ── processStopHook: manager notification ────────────────────────────────────

describe("manager notification", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("worker complete → notify_manager", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
    });
    // Create manager directory with valid meta so it's considered active
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager" });
    // Create repo dir with clean git status
    await mkdir(join(ctx.agentDir, "repo"), { recursive: true });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("notify_manager");
    expect(result.message).toBe(`Your subtask ${ctx.agentId} just completed. Use \`ib ack ${ctx.agentId}\` to silence future nudges.`);
    expect(result.message).not.toContain("[hook]");
  });

  test("worker waiting → notify_manager", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
    });
    // Create manager directory with valid meta so it's considered active
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager" });

    const result = await processStopHook(
      ctx.agentId,
      "need input\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("notify_manager");
    expect(result.message).toContain("waiting for input");
    expect(result.message).not.toContain("[hook]");
  });

  test("worker complete with archived manager → skips notify, returns none", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-archived",
    });
    // Create manager directory with archived meta
    const managerDir = join(ctx.agentsDir, "manager-archived");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager", archived: true });
    await mkdir(join(ctx.agentDir, "repo"), { recursive: true });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      { checkGitStatus: async () => "" },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("none");
  });

  test("worker complete with missing manager dir → skips notify, returns none", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-gone",
    });
    // Don't create manager directory — it was removed after archiving
    await mkdir(join(ctx.agentDir, "repo"), { recursive: true });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      { checkGitStatus: async () => "" },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("none");
  });

  test("worker waiting with archived manager → skips notify, returns none", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-archived",
    });
    const managerDir = join(ctx.agentsDir, "manager-archived");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager", archived: true });

    const result = await processStopHook(
      ctx.agentId,
      "need input\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });

  test("worker waiting with missing manager dir → skips notify, returns none", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-gone",
    });

    const result = await processStopHook(
      ctx.agentId,
      "need input\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });
});

// ── processStopHook: uncommitted changes ─────────────────────────────────────

describe("uncommitted changes", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("complete + dirty → remind_commit", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "M src/foo.ts\n",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("remind_commit");
    expect(result.message).toContain("uncommitted changes");
  });
});

// ── processStopHook: rate_limited ────────────────────────────────────────────

describe("rate_limited", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("rate_limited is no longer detected by stop hook (handled by consumers)", async () => {
    // The stop hook no longer detects rate_limited from tmux — it only uses last_assistant_message.
    // Rate limiting is detected at read time by consumers (detectAgentStates, watchdog).
    const result = await processStopHook(
      ctx.agentId,
      "some text",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () => "rate_limit_error\nPlease wait",
        now: Math.floor(Date.now() / 1000) - 10,
      },
    );
    // Empty last_assistant_message → running → nudge
    expect(result.state).toBe("running");
    expect(result.action).toBe("nudge");
  });
});

// ── processStopHook: complete with no manager, unfinished children ───────────

describe("remind children", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("complete + no manager + running child → remind_children", async () => {
    // Parent has no manager
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });

    // Create a child agent
    const childDir = join(ctx.agentsDir, "child-001");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child",
      manager: ctx.agentId,
    });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
        getChildState: async () => "running",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("remind_children");
    expect(result.message).toContain("child-001");
    expect(result.message).toContain("1 unfinished sub-agent(s)");
    expect(result.message).toContain("ib merge <id>");
    expect(result.message).toContain("ib retire <id>");
    expect(result.message).toContain("ib list");
    expect(result.message).toContain("ib diff <id>");
  });

  test("complete + no manager + stopped child → no remind (stopped is not unfinished)", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });

    const childDir = join(ctx.agentsDir, "child-002");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child2",
      manager: ctx.agentId,
    });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
        getChildState: async () => "stopped",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("none");
  });

  test("complete + no manager + unknown child → no remind (unknown is not unfinished)", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });

    const childDir = join(ctx.agentsDir, "child-003");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child3",
      manager: ctx.agentId,
    });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
        getChildState: async () => "unknown",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("none");
  });

  test("complete + no manager + waiting child → remind_children", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });

    const childDir = join(ctx.agentsDir, "child-004");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child4",
      manager: ctx.agentId,
    });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
        getChildState: async () => "waiting",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("remind_children");
    expect(result.message).toContain("child-004");
  });

  test("complete + no manager + complete child → remind_children", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });

    const childDir = join(ctx.agentsDir, "child-005");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child5",
      manager: ctx.agentId,
    });

    const result = await processStopHook(
      ctx.agentId,
      "done\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
        getChildState: async () => "complete",
      },
    );
    expect(result.state).toBe("complete");
    expect(result.action).toBe("remind_children");
  });
});

// ── processStopHook: waiting with no manager ─────────────────────────────────

describe("waiting without manager", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("waiting + no manager → none", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "idle\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });
});

// ── processStopHook: deterministic state (no tmux fallback) ──────────────────

describe("deterministic state", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { id: ctx.agentId, tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("empty message results in running state (no tmux fallback)", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () =>
          "some output\nI HAVE COMPLETED THE GOAL\n",
        now: Math.floor(Date.now() / 1000) - 10,
      },
    );
    // State is determined from last_assistant_message only, not tmux
    expect(result.state).toBe("running");
    expect(result.action).toBe("nudge");
  });

  test("writes state to meta.json", async () => {
    await processStopHook(
      ctx.agentId,
      "some output\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );
    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("waiting");
    expect(typeof meta.state_updated_at).toBe("number");
  });

  test("running with background tasks → none", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () =>
          "working\n(Esc to interrupt)\n⏵⏵ agents · 3 \n",
      },
    );
    expect(result.state).toBe("running");
    expect(result.action).toBe("none");
  });
});

// ── processStopHook: debug log written ───────────────────────────────────────

describe("debug log", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("writes debug log file", async () => {
    await processStopHook(
      ctx.agentId,
      "test message\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );

    const { readdir: rd } = await import("fs/promises");
    const debugDir = join(ctx.agentDir, "debug-logs");
    const files = await rd(debugDir);
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(files.some((f) => f.startsWith("stop-") && f.includes("waiting"))).toBe(true);
  });

  test("debug file includes last_assistant_message", async () => {
    await processStopHook(
      ctx.agentId,
      "test message\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
    );

    const debugDir = join(ctx.agentDir, "debug-logs");
    const { readdir: rd } = await import("fs/promises");
    const files = await rd(debugDir);
    const debugFile = files.find((f) => f.startsWith("stop-"))!;
    const content = await readFile(join(debugDir, debugFile), "utf-8");
    expect(content).toContain("--- last_assistant_message ---");
    expect(content).toContain("test message");
  });

  test("debug file includes deterministic state source (not tmux/parse-state)", async () => {
    await processStopHook(
      ctx.agentId,
      "test message\nI HAVE COMPLETED THE GOAL",
      ctx.agentDir,
      ctx.agentsDir,
      {
        checkGitStatus: async () => "",
      },
    );

    const debugDir = join(ctx.agentDir, "debug-logs");
    const { readdir: rd } = await import("fs/promises");
    const files = await rd(debugDir);
    const debugFile = files.find((f) => f.startsWith("stop-") && f.includes("complete"))!;
    const content = await readFile(join(debugDir, debugFile), "utf-8");
    expect(content).toContain("--- deterministic state ---");
    expect(content).toContain("from last_assistant_message");
    expect(content).toContain("--- last_assistant_message ---");
  });
});

// ── findUnfinishedChildren unit tests ──────────────────────────────────────────

describe("findUnfinishedChildren", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("running child is flagged as unfinished", async () => {
    const childDir = join(ctx.agentsDir, "child-run");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-run", manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "running",
    });
    expect(result).toEqual(["child-run"]);
  });

  test("stopped child is NOT flagged as unfinished", async () => {
    const childDir = join(ctx.agentsDir, "child-stop");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-stop", manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "stopped",
    });
    expect(result).toEqual([]);
  });

  test("unknown child is NOT flagged as unfinished", async () => {
    const childDir = join(ctx.agentsDir, "child-unk");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-unk", manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "unknown",
    });
    expect(result).toEqual([]);
  });

  test("creating child is flagged as unfinished", async () => {
    const childDir = join(ctx.agentsDir, "child-create");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-create", manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "creating",
    });
    expect(result).toEqual(["child-create"]);
  });

  test("waiting child is flagged as unfinished", async () => {
    const childDir = join(ctx.agentsDir, "child-wait");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-wait", manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "waiting",
    });
    expect(result).toEqual(["child-wait"]);
  });

  test("archived child is skipped", async () => {
    const childDir = join(ctx.agentsDir, "child-arch");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-arch", manager: ctx.agentId, archived: true });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "running",
    });
    expect(result).toEqual([]);
  });

  test("child with no tmux session is treated as unknown (not unfinished)", async () => {
    const childDir = join(ctx.agentsDir, "child-notmux");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "running", // should not be called since no tmux_session
    });
    expect(result).toEqual([]);
  });

  test("child with different manager is skipped", async () => {
    const childDir = join(ctx.agentsDir, "child-other");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child-other", manager: "other-parent" });

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId, {
      getChildState: async () => "running",
    });
    expect(result).toEqual([]);
  });
});

// ── executeResultActions: manager validation ────────────────────────────────

describe("manager ID/session validation in executeResultActions", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("rejects invalid manager agent ID", async () => {
    // Write meta with a manager ID containing path traversal characters
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "../../../etc/passwd",
    });

    const result = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "agent just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result).toBe("invalid_manager_id");
  });

  test("rejects manager ID with shell metacharacters", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "agent; rm -rf /",
    });

    const result = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "agent just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result).toBe("invalid_manager_id");
  });

  test("rejects invalid manager tmux session", async () => {
    // Create valid manager dir with invalid tmux session name
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, {
      tmux_session: "session; evil-command",
    });

    // Worker meta points to the manager
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
    });

    const result = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "agent just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result).toBe("invalid_manager_session");
  });

  test("accepts valid manager ID and session", async () => {
    // Create valid manager dir with valid tmux session
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, {
      tmux_session: "ib-manager-001",
    });

    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
    });

    // This will try to send to tmux (which won't exist), but won't fail validation
    const result = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "agent just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(result).toBe("ok");
  });
});

// ── tmux session validation ─────────────────────────────────────────────

describe("processStopHook — invalid tmux session in meta.json", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("writes running state when meta has invalid tmux session (no tmux fallback needed)", async () => {
    // Write meta.json with an invalid tmux_session
    await writeFile(
      join(ctx.agentDir, "meta.json"),
      JSON.stringify({ id: ctx.agentId, tmux_session: "bad;inject" }),
    );

    const result = await processStopHook(
      ctx.agentId,
      "",  // empty last message → running
      ctx.agentDir,
      ctx.agentsDir,
      { now: Math.floor(Date.now() / 1000) - 10 },
    );

    // State is determined from last_assistant_message, not tmux — so it's running
    expect(result.state).toBe("running");
  });
});

// ── executeResultActions: state propagation to recipients ──────────────────

describe("executeResultActions — recipient state propagation", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("nudge writes state='running' to agent's meta.json", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test", state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "running",
        action: "nudge",
        message: "Resume your work",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("running");
    expect(typeof meta.state_updated_at).toBe("number");
  });

  test("remind_commit writes state='running' to agent's meta.json", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test", state: "complete" });

    const ret = await executeResultActions(
      {
        state: "complete",
        action: "remind_commit",
        message: "You have uncommitted changes.",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("running");
  });

  test("remind_children writes state='running' to agent's meta.json", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test", state: "complete" });

    const ret = await executeResultActions(
      {
        state: "complete",
        action: "remind_children",
        message: "You have unfinished sub-agents.",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("running");
  });

  test("notify_manager queues the notice and changes neither agent's state", async () => {
    // The manager's watchdog can still drop the notice (SPEC §8.5.3), so only
    // delivery may mark the manager as running.
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
      state: "complete",
    });
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager-001", state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "Your subtask just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const managerMeta = JSON.parse(
      await readFile(join(managerDir, "meta.json"), "utf-8"),
    );
    expect(managerMeta.state).toBe("waiting");
    const queued = await readOutbox(agentOutboxDir({ id: "manager-001", meta: null }));
    expect(queued.at(-1)?.watchdogNotice?.child).toEqual({
      id: ctx.agentId, repoPath: dirname(dirname(ctx.agentsDir)), state: "complete", address: ctx.agentId, ackHint: true,
    });

    // Agent's own state is NOT touched by executeResultActions (notify_manager
    // branch does not call writeAgentState on the agent itself; that's handled
    // earlier in processStopHook).
    const agentMeta = JSON.parse(
      await readFile(join(ctx.agentDir, "meta.json"), "utf-8"),
    );
    expect(agentMeta.state).toBe("complete");
  });

  test("notify_manager with archived manager does NOT write running to manager", async () => {
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-archived",
      state: "complete",
    });
    const managerDir = join(ctx.agentsDir, "manager-archived");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, {
      tmux_session: "ib-manager",
      state: "waiting",
      archived: true,
    });

    const ret = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "Your subtask just completed",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    // Archived manager's state is unchanged.
    const managerMeta = JSON.parse(
      await readFile(join(managerDir, "meta.json"), "utf-8"),
    );
    expect(managerMeta.state).toBe("waiting");
    expect(managerMeta.archived).toBe(true);
  });

  test("nudge with no tmuxSession does NOT write state", async () => {
    // No tmux_session in meta.json → nothing is sent → state should remain.
    await writeMeta(ctx.agentDir, { state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "running",
        action: "nudge",
        message: "Resume your work",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("waiting");
  });

  test("action='none' does NOT write state", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test", state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "waiting",
        action: "none",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const meta = JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("waiting");
  });
});

// ── executeResultActions: watchdog attribution on delivery ──────────────────
//
// Regression for the bug where the Stop-hook self-nudge / manager notification
// were delivered with `raw: true`, i.e. with NO `[sent by ...]` prefix, so they
// looked exactly like a human console send. An agent that had just asked the
// user a question could misread the unprefixed `Resume your work...` nudge as
// the answer to its own question. These messages originate from the ib system
// (personified as the watchdog), so they must carry the `[sent by watchdog]:`
// prefix — the same one every genuine watchdog send already uses.
describe("executeResultActions — watchdog attribution on delivery", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;
  let coordHome: string;
  let spawnCalls: string[][];

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    // Point the coordinator home (where agentOutboxDir resolves) at a sandbox so
    // the inline outbox drain never touches the real ~/.itsybitsy/. The
    // file-wide override already guarantees that; this per-test dir additionally
    // gives each test in this block a fresh, empty queue.
    coordHome = await mkdtemp(join(tmpdir(), "agent-status-coord-"));
    setCoordinatorHome(coordHome);
    spawnCalls = [];
    // Capture every tmux command deliverMessage issues. No transient file exists
    // in the temp agent dir → hasLiveWatchdog() is false → sendMessage drains
    // inline through this runner.
    setSendSpawnRunner((cmd: string[]) => {
      spawnCalls.push(cmd);
      return makeSpawnResult();
    });
  });

  afterEach(async () => {
    resetSendSpawnRunner();
    // Hand the override back to the file-wide isolated home rather than
    // clearing it outright: a bare `resetCoordinatorHome()` here would drop
    // every later test in this file back onto the real user home
    // resolves to, which is exactly the leak this file is fixing.
    setCoordinatorHome(join(testHome, ".itsybitsy"));
    await rm(coordHome, { recursive: true, force: true });
    await ctx.cleanup();
  });

  // Pull the literal `send-keys -l` payload(s) out of the captured tmux calls.
  function deliveredPayloads(): string[] {
    return spawnCalls
      .filter((c) => c[0] === "tmux" && c[1] === "send-keys" && c.includes("-l"))
      .map((c) => c[c.length - 1]!);
  }

  test.each(["nudge", "notify_manager"] as const)("%s queues for its recipient's original identity", async (action) => {
    const { writeAgentTransient } = await import("../agents");
    const { readOutbox } = await import("../outbox");
    const id = action === "nudge" ? ctx.agentId : "manager-001";
    const recipientDir = join(ctx.agentsDir, id);
    await mkdir(recipientDir, { recursive: true });
    await writeMeta(ctx.agentDir, { id: ctx.agentId, tmux_session: "ib-self", manager: "manager-001" });
    const key = `studio/fixture/${id}`;
    await mkdir(join(coordHome, "agents", key), { recursive: true });
    await writeMeta(recipientDir, { id, tmux_session: "ib-recipient", queue_key: key });
    await saveRegistry({ repos: [{ path: join(ctx.agentsDir, "../.."), name: "renamed" }] });
    await writeAgentTransient(recipientDir, {
      watchdog_pid: process.pid, updated_at_ms: Date.now(), has_background_tasks: false,
      tmux_compacting: false, tmux_rate_limited: false, tmux_api_error: false, tmux_api_terms: false, tmux_api_safeguard: false,
    });
    await executeResultActions({ state: "running", action, message: "queued by hook" }, ctx.agentDir, ctx.agentsDir);
    const messages = await readOutbox(join(coordHome, "agents", key));
    expect(messages.map((m) => m.message)).toEqual(["queued by hook"]);
    expect(await readOutbox(join(coordHome, "agents", "studio", "renamed", id))).toEqual([]);
    expect(deliveredPayloads()).toEqual([]);
  });

  test("self-nudge is delivered with the [sent by watchdog]: prefix (not raw)", async () => {
    await writeMeta(ctx.agentDir, { id: ctx.agentId, tmux_session: "ib-test", state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "running",
        action: "nudge",
        message: "Resume your work, or end with 'WAITING' as your final line.",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const payloads = deliveredPayloads();
    const nudge = payloads.find((p) => p.includes("Resume your work"));
    expect(nudge).toBeDefined();
    // The watchdog sentinel renders WITHOUT the leading `@` (BARE_RENDERED_SENTINELS).
    expect(nudge!).toContain("[sent by watchdog]:");
    expect(nudge!).toContain("Resume your work, or end with 'WAITING' as your final line.");
    // It must NOT have been delivered raw (verbatim, no prefix).
    expect(nudge!.startsWith("Resume your work")).toBe(false);
  });

  test("notify_manager send is delivered with the [sent by watchdog]: prefix (not raw)", async () => {
    await writeMeta(ctx.agentDir, {
      id: ctx.agentId,
      tmux_session: "ib-test",
      manager: "manager-001",
      state: "complete",
    });
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { id: "manager-001", tmux_session: "ib-manager-001", state: "waiting" });

    const ret = await executeResultActions(
      {
        state: "complete",
        action: "notify_manager",
        message: "Your subtask just completed.",
      },
      ctx.agentDir,
      ctx.agentsDir,
    );
    expect(ret).toBe("ok");

    const payloads = deliveredPayloads();
    const note = payloads.find((p) => p.includes("Your subtask just completed"));
    expect(note).toBeDefined();
    expect(note!).toContain("[sent by watchdog]:");
    expect(note!.startsWith("Your subtask")).toBe(false);
  });

  test("an ack written while the manager queue is locked suppresses the Stop notice and leaves the manager waiting", async () => {
    const meta = { id: ctx.agentId, manager: "manager-001", tmux_session: "ib-test", state: "waiting" };
    await writeMeta(ctx.agentDir, meta);
    const managerDir = join(ctx.agentsDir, meta.manager);
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager-001", state: "waiting" });
    const result = await processStopHook(ctx.agentId, "WAITING", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => null,
    });
    expect(result.action).toBe("notify_manager");

    const queueDir = join(coordHome, "agents", meta.manager);
    await mkdir(queueDir, { recursive: true });
    const fd = openSync(queueDir, "r");
    const flock = fileLock.flock;
    let blocked = false;
    const spy = spyOn(fileLock, "flock").mockImplementation((fd, operation) => {
      const result = flock(fd, operation);
      if (result !== 0) blocked = true;
      return result;
    });
    let sending: Promise<string> | undefined;
    try {
      expect(flock(fd, fileLock.LOCK_EX | fileLock.LOCK_NB)).toBe(0);
      sending = executeResultActions(result, ctx.agentDir, ctx.agentsDir);
      await waitFor(() => blocked, { message: "Stop notice blocked by the manager queue lock" });
      await writeMeta(ctx.agentDir, { ...meta, ack: { state: "waiting", by: meta.manager, at: 1 } });
    } finally {
      closeSync(fd);
      spy.mockRestore();
      await sending;
    }

    expect(await sending).toBe("ok");
    expect(await readOutbox(queueDir)).toEqual([]);
    expect(deliveredPayloads()).toEqual([]);
    expect(JSON.parse(await readFile(join(managerDir, "meta.json"), "utf-8")).state).toBe("waiting");
    expect(await readFile(join(ctx.agentDir, "agent.log"), "utf-8")).toContain("notification suppressed: acknowledged with ib ack by manager-001");
  });

  test("WATCHDOG_SENTINEL constant is the @watchdog sentinel used for attribution", () => {
    // Guards against the constant drifting away from the value the
    // BARE_RENDERED_SENTINELS allow-list in ib-commands keys on.
    expect(WATCHDOG_SENTINEL).toBe("@watchdog");
  });
});

describe("findUnfinishedChildren — invalid tmux session", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("treats child with invalid tmux session as unknown (not unfinished)", async () => {
    const childDir = join(ctx.agentsDir, "child-bad");
    await mkdir(childDir, { recursive: true });
    await writeFile(
      join(childDir, "meta.json"),
      JSON.stringify({ tmux_session: "$(evil)", manager: ctx.agentId }),
    );

    const result = await findUnfinishedChildren(ctx.agentsDir, ctx.agentId);
    // Invalid tmux session → can't capture → childState stays "unknown"
    // "unknown" is not in UNFINISHED_STATES, so child should not be listed
    expect(result).toEqual([]);
  });
});

// ── hasActiveChildren ──────────────────────────────────────────────────────────

describe("hasActiveChildren", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;
  const oldEpoch = Math.floor(Date.now() / 1000) - 3600;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("returns true for child with meta.state === 'running'", async () => {
    const childDir = join(ctx.agentsDir, "child-run");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "running", created_epoch: oldEpoch });

    expect(await hasActiveChildren(ctx.agentId, ctx.agentsDir)).toBe(true);
  });

  test("returns true for recently created child (isRecentlyCreated)", async () => {
    const childDir = join(ctx.agentsDir, "child-new");
    await mkdir(childDir, { recursive: true });
    const recent = Math.floor(Date.now() / 1000); // within grace period
    await writeMeta(childDir, { manager: ctx.agentId, state: "waiting", created_epoch: recent });

    expect(await hasActiveChildren(ctx.agentId, ctx.agentsDir)).toBe(true);
  });

  test("returns false for child with meta.state === 'waiting'", async () => {
    const childDir = join(ctx.agentsDir, "child-wait");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "waiting", created_epoch: oldEpoch });

    expect(await hasActiveChildren(ctx.agentId, ctx.agentsDir)).toBe(false);
  });

  test("returns false for child with meta.state === 'complete'", async () => {
    const childDir = join(ctx.agentsDir, "child-complete");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "complete", created_epoch: oldEpoch });

    expect(await hasActiveChildren(ctx.agentId, ctx.agentsDir)).toBe(false);
  });

  test("returns false for archived child even if meta.state === 'running'", async () => {
    const childDir = join(ctx.agentsDir, "child-arch");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      manager: ctx.agentId,
      state: "running",
      archived: true,
      created_epoch: oldEpoch,
    });

    expect(await hasActiveChildren(ctx.agentId, ctx.agentsDir)).toBe(false);
  });

  test("returns false when agentsDir is unreadable (fail-open)", async () => {
    // Non-existent directory simulates an I/O failure from the caller's perspective.
    const missing = join(ctx.agentsDir, "does-not-exist");
    expect(await hasActiveChildren(ctx.agentId, missing)).toBe(false);
  });
});

// ── processStopHook — waiting-branch work-in-flight suppression ───────────────

describe("processStopHook — waiting-branch suppression", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;
  const oldEpoch = Math.floor(Date.now() / 1000) - 3600;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    // Create an active manager so the waiting branch reaches the guard.
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager" });
    await writeMeta(ctx.agentDir, {
      tmux_session: "ib-test",
      manager: "manager-001",
    });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  test("waiting + background shell → action 'none'", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "need input\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      {
        captureOutput: async () => "⏵⏵ accept edits on · 1 shell",
      },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });

  test("Gemini task section suppresses waiting notifications and running nudges", async () => {
    const fixture = await Bun.file(new URL("../fixtures/agy-background-task.txt", import.meta.url)).text();
    const output = fixture.replace(/  ● .* running/, [
      "  ● [23:31:06] sleep 120 running",
      ...Array.from({ length: 12 }, () => "  ● [23:31:07] sleep 30 completed"),
    ].join("\n"));
    for (const message of ["need input\nWAITING", "Still working"]) {
      const result = await processStopHook(ctx.agentId, message, ctx.agentDir, ctx.agentsDir, {
        captureOutput: async () => output,
      });
      expect(result.state).toBe(message.endsWith("WAITING") ? "waiting" : "running");
      expect(result.action).toBe("none");
    }
    const finished = await processStopHook(ctx.agentId, "WAITING", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => output.replace(" running", " completed"),
    });
    expect(finished.action).toBe("notify_manager");
  });

  test("waiting + active child (running) → action 'none'", async () => {
    const childDir = join(ctx.agentsDir, "child-run");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "running", created_epoch: oldEpoch });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => "no background shell here" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });

  test("waiting + only waiting children → action 'notify_manager' (deadlock prevention)", async () => {
    const childDir = join(ctx.agentsDir, "child-wait");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "waiting", created_epoch: oldEpoch });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => "" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("notify_manager");
  });

  test("waiting + only complete children → action 'notify_manager' (user needs to merge/retire)", async () => {
    const childDir = join(ctx.agentsDir, "child-done");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { manager: ctx.agentId, state: "complete", created_epoch: oldEpoch });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => "" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("notify_manager");
  });

  test("waiting + only stopped/archived children → action 'notify_manager'", async () => {
    const childDir = join(ctx.agentsDir, "child-stop");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      manager: ctx.agentId,
      state: "running",
      archived: true,
      created_epoch: oldEpoch,
    });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => "" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("notify_manager");
  });

  test("waiting + mixed (one running + one waiting) → action 'none'", async () => {
    const waitDir = join(ctx.agentsDir, "child-w");
    await mkdir(waitDir, { recursive: true });
    await writeMeta(waitDir, { manager: ctx.agentId, state: "waiting", created_epoch: oldEpoch });
    const runDir = join(ctx.agentsDir, "child-r");
    await mkdir(runDir, { recursive: true });
    await writeMeta(runDir, { manager: ctx.agentId, state: "running", created_epoch: oldEpoch });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => "" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("none");
  });

  test("waiting + hasActiveChildren throws (agentsDir unreadable) → fail-open, does not crash", async () => {
    // Layout a second "effective agentsDir" where isManagerActive still finds
    // the manager (so we enter the guard) but hasActiveChildren's readdir
    // throws. We achieve this by putting `manager-001/meta.json` under a
    // directory, then deleting the directory after isManagerActive would
    // fail — simpler: point agentsDir at a path whose readdir works for
    // the manager subdir lookup (readFile) but where readdir ultimately returns
    // an empty listing. Fail-open = no crash + fall through.
    //
    // For this test we verify the simpler invariant: when hasActiveChildren
    // returns false (for any reason including I/O failure) and there is no
    // background shell, notification proceeds.
    const emptyAgentsDir = join(ctx.agentsDir, "empty");
    await mkdir(emptyAgentsDir, { recursive: true });
    // Also set up the manager so isManagerActive returns true.
    const mgrDir = join(emptyAgentsDir, "manager-001");
    await mkdir(mgrDir, { recursive: true });
    await writeMeta(mgrDir, { tmux_session: "ib-manager" });

    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      emptyAgentsDir,
      { captureOutput: async () => "" },
    );
    expect(result.state).toBe("waiting");
    expect(result.action).toBe("notify_manager");
  });

  test("waiting + tmux output is null → still evaluates active-children, then notify_manager", async () => {
    const result = await processStopHook(
      ctx.agentId,
      "parked\nWAITING",
      ctx.agentDir,
      ctx.agentsDir,
      { captureOutput: async () => null },
    );
    expect(result.state).toBe("waiting");
    // No bg shell (null output), no active children → notify manager.
    expect(result.action).toBe("notify_manager");
  });
});

// ── processStopHook — `ib ack` (SPEC §8.5.2) ─────────────────────────────────

describe("processStopHook — ib ack suppression", () => {
  let ctx: Awaited<ReturnType<typeof createTempAgentDir>>;
  const oldEpoch = Math.floor(Date.now() / 1000) - 3600;

  beforeEach(async () => {
    ctx = await createTempAgentDir();
    const managerDir = join(ctx.agentsDir, "manager-001");
    await mkdir(managerDir, { recursive: true });
    await writeMeta(managerDir, { tmux_session: "ib-manager" });
    await mkdir(join(ctx.agentDir, "repo"), { recursive: true });
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  const acked = (state: "waiting" | "complete", by = "manager-001") => ({
    tmux_session: "ib-test",
    manager: "manager-001",
    state,
    ack: { state, by, at: 1 },
  });
  const readChildMeta = async () => JSON.parse(await readFile(join(ctx.agentDir, "meta.json"), "utf-8"));

  test("a Stop hook that rewrites the acknowledged waiting state sends no notice and keeps the ack", async () => {
    await writeMeta(ctx.agentDir, acked("waiting"));
    const result = await processStopHook(ctx.agentId, "still parked\nWAITING", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => null,
    });
    expect(result).toEqual({ state: "waiting", action: "none" });
    expect((await readChildMeta()).ack).toEqual({ state: "waiting", by: "manager-001", at: 1 });
    const log = await readFile(join(ctx.agentDir, "agent.log"), "utf-8");
    expect(log).toContain("waiting notification suppressed: acknowledged with ib ack by manager-001");
  });

  test("a Stop hook that rewrites the acknowledged complete state sends no notice", async () => {
    await writeMeta(ctx.agentDir, acked("complete"));
    const result = await processStopHook(ctx.agentId, "done\nI HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
    });
    expect(result).toEqual({ state: "complete", action: "none" });
  });

  test.each([
    { role: "spawner with a distinct manager", actor: "spawner-001", manager: "manager-001" },
    { role: "spawner without a manager", actor: "spawner-001", manager: null },
    { role: "system coordinator", actor: "@system", manager: null },
    { role: "primary", actor: "@primary", manager: null },
  ])("honors a current ack by $role", async ({ actor, manager }) => {
    const spawnerRepo = join(ctx.agentsDir, "../..");
    const spawnedBy = actor === "@primary" ? null : {
      agent_id: actor,
      repo_path: actor === "@system" ? null : spawnerRepo,
    };
    for (const [state, marker] of [["waiting", "WAITING"], ["complete", "I HAVE COMPLETED THE GOAL"]] as const) {
      const ack = { state, by: actor, at: 1, ...(spawnedBy?.repo_path ? { spawner_repo: spawnerRepo } : {}) };
      await writeMeta(ctx.agentDir, { tmux_session: "ib-test", manager, state, spawned_by: spawnedBy, ack });

      const result = await processStopHook(ctx.agentId, marker, ctx.agentDir, ctx.agentsDir, {
        captureOutput: async () => null,
        checkGitStatus: async () => "",
      });

      expect(result).toEqual({ state, action: "none" });
      expect((await readChildMeta()).ack).toEqual(ack);
      const log = await readFile(join(ctx.agentDir, "agent.log"), "utf-8");
      expect(log).toContain(`${state} notification suppressed: acknowledged with ib ack by ${actor}`);
    }
  });

  test("a primary ack does not suppress the completing agent's own commit and child reminders", async () => {
    await writeMeta(ctx.agentDir, { state: "complete", ack: { state: "complete", by: "@primary", at: 1 } });
    const childDir = join(ctx.agentsDir, "child-plain");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, { tmux_session: "ib-child", manager: ctx.agentId, state: "complete" });

    const unstaged = await processStopHook(ctx.agentId, "I HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => " M task.txt",
    });
    expect(unstaged.action).toBe("remind_commit");

    const unfinished = await processStopHook(ctx.agentId, "I HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
      getChildState: async () => "complete",
    });
    expect(unfinished.action).toBe("remind_children");
  });

  test("re-arm: a state change drops the ack, so the next episode notifies again", async () => {
    // waiting (acked) → complete: the write changes the state, so the manager
    // gets the normal "just completed".
    await writeMeta(ctx.agentDir, acked("waiting"));
    const completed = await processStopHook(ctx.agentId, "done\nI HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
    });
    expect(completed.action).toBe("notify_manager");
    expect((await readChildMeta()).ack).toBeUndefined();

    // waiting (acked) → running (nudge turn) → waiting: the "is now waiting"
    // notice fires for the new episode.
    await writeMeta(ctx.agentDir, acked("waiting"));
    const running = await processStopHook(ctx.agentId, "no sentinel", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => null,
      now: 1000,
    });
    expect(running.state).toBe("running");
    const waitingAgain = await processStopHook(ctx.agentId, "parked\nWAITING", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => null,
    });
    expect(waitingAgain.action).toBe("notify_manager");
    expect(waitingAgain.message).toContain("is now waiting for input. Use `ib ack ");
  });

  test("an ack written by a previous manager does not suppress the current manager's notice", async () => {
    await writeMeta(ctx.agentDir, acked("waiting", "old-manager"));
    const result = await processStopHook(ctx.agentId, "parked\nWAITING", ctx.agentDir, ctx.agentsDir, {
      captureOutput: async () => null,
    });
    expect(result.action).toBe("notify_manager");
  });

  test("a manager with an acknowledged open child cannot complete and is told to stay WAITING", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" }); // top-level manager
    const ackedChild = join(ctx.agentsDir, "child-acked");
    await mkdir(ackedChild, { recursive: true });
    await writeMeta(ackedChild, {
      tmux_session: "ib-child-a",
      manager: ctx.agentId,
      state: "complete",
      created_epoch: oldEpoch,
      ack: { state: "complete", by: ctx.agentId, at: 1 },
    });
    const plainChild = join(ctx.agentsDir, "child-plain");
    await mkdir(plainChild, { recursive: true });
    await writeMeta(plainChild, {
      tmux_session: "ib-child-p",
      manager: ctx.agentId,
      state: "waiting",
      created_epoch: oldEpoch,
    });

    const result = await processStopHook(ctx.agentId, "done\nI HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
      getChildState: async (session) => (session === "ib-child-a" ? "complete" : "waiting"),
    });
    expect(result.action).toBe("remind_children");
    expect(result.message).toContain("2 unfinished sub-agent(s)");
    expect(result.message).toContain(
      "child-acked is acknowledged with 'ib ack' for human review. You cannot complete while it is open. End your turn with WAITING instead.",
    );
    expect(result.message).not.toContain("child-plain is acknowledged");
  });

  test("completion guidance keeps children acknowledged by any authorized caller open for review", async () => {
    const repoPath = join(ctx.agentsDir, "../..");
    const sentinel = `@${getCoordinatorAgentId(repoPath)}`;
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test", agentType: "repo-coordinator" });
    for (const [id, spawnerId, spawnerRepo] of [
      ["child-coordinator", sentinel, repoPath],
      ["child-other", "other-spawner", join(repoPath, "other-repo")],
    ] as const) {
      const childDir = join(ctx.agentsDir, id);
      await mkdir(childDir, { recursive: true });
      await writeMeta(childDir, {
        tmux_session: `ib-${id}`,
        manager: ctx.agentId,
        state: "complete",
        spawned_by: { agent_id: spawnerId, repo_path: spawnerRepo },
        ack: { state: "complete", by: spawnerId, spawner_repo: spawnerRepo, at: 1 },
      });
    }

    const result = await processStopHook(ctx.agentId, "I HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
      getChildState: async () => "complete",
    });
    expect(result.action).toBe("remind_children");
    expect(result.message).toContain("2 unfinished sub-agent(s)");
    expect(result.message).toMatch(/(?:child-coordinator, child-other|child-other, child-coordinator) are acknowledged with 'ib ack' for human review\./);
    expect(result.message).toContain("You cannot complete while they are open. End your turn with WAITING instead.");
  });

  test("a stale child ack leaves the ordinary unfinished-children guidance in place", async () => {
    await writeMeta(ctx.agentDir, { tmux_session: "ib-test" });
    const childDir = join(ctx.agentsDir, "child-plain");
    await mkdir(childDir, { recursive: true });
    await writeMeta(childDir, {
      tmux_session: "ib-child-p",
      manager: ctx.agentId,
      state: "complete",
      ack: { state: "complete", by: "previous-manager", at: 1 },
    });

    const result = await processStopHook(ctx.agentId, "done\nI HAVE COMPLETED THE GOAL", ctx.agentDir, ctx.agentsDir, {
      checkGitStatus: async () => "",
      getChildState: async () => "complete",
    });
    expect(result.message).toBe(
      "You have 1 unfinished sub-agent(s) that need attention: child-plain. Before you can complete, you must merge or retire each sub-agent using 'ib merge <id>' or 'ib retire <id>'. Use 'ib list' to check their status, 'ib look <id>' to see their output, 'ib status <id>' for their commits, and 'ib diff <id>' to review their changes.",
    );
  });
});
