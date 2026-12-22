import { sendProcessParentsCtx } from "./ib-commands";
afterEach(() => sendProcessParentsCtx.reset());
import { localAttachmentVolume } from "./peers/local-attachments";
import { autopromptConfigResolverCtx, autopromptContextReaderCtx, autopromptSenderCtx } from "./autoprompt";
import { test, expect, describe, beforeEach, afterEach, beforeAll, afterAll, mock, spyOn, setDefaultTimeout } from "bun:test";
import { join } from "path";
import { closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync, writeSync, existsSync, readFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { setUserHome, resetUserHome } from "./home";
import { saveRegistry } from "./registry";
import { setCoordinatorHome, resetCoordinatorHome } from "./coordinator";
import { claudeUsageFromRecord, readClaudeUsage, recordClaudeRateLimits, type ClaudeRateLimits } from "./claude-rate-limits";
import { acquireOutboxLock, releaseOutboxLock, agentOutboxDir, enqueueOutbox, outboxLockPath, OUTBOX_FILENAME, readOutbox } from "./outbox";
import { CHILD_NOTICE_HOLD_MS } from "./child-notices";
import * as fileLock from "./file-lock";
import { resetWatchLogPath, setWatchLogPath } from "./watch-log";
import { makeAgent, makeSpawnResult, waitFor } from "./test-utils";
import type { Agent } from "./agents";
import type { AgentState } from "./parse-state";
import {
  tick,
  getTracker,
  clearTrackers,
  createTracker,
  registerStateHandler,
  notifyManager,
  notifySpawner,
  getAllTrackers,
  resolveWatchdogState,
  INITIAL_NOTIFY_TICKS,
  COMPLETE_FALLBACK_DELAY_TICKS,
  MAX_NOTIFY_TICKS,
  MAX_MANAGER_NOTIFICATIONS,
  POLL_INTERVAL_MS,
  COMPACT_CHECK_COOLDOWN_MS,
  TMUX_GONE_GRACE_MS,
  setWatchdogSpawnRunner,
  resetWatchdogSpawnRunner,
  setWatchdogFetchUsage,
  resetWatchdogFetchUsage,
  setWatchdogReadConfig,
  resetWatchdogReadConfig,
  setWatchdogNow,
  resetWatchdogNow,
  RATE_LIMIT_NUDGE_BACKOFF_MS,
  runPerAgentWatchdog,
  watchdogDrainCtx,
  runManagedPerAgentWatchdog,
  setPerAgentExistsSync,
  resetPerAgentExistsSync,
  setPerAgentCaptureTmux,
  resetPerAgentCaptureTmux,
  setPerAgentVisibleCaptureTmux,
  resetPerAgentVisibleCaptureTmux,
  setPerAgentProbeTmuxSession,
  resetPerAgentProbeTmuxSession,
  setPerAgentProbeTmuxPane,
  resetPerAgentProbeTmuxPane,
  setPerAgentReadMeta,
  resetPerAgentReadMeta,
  setPerAgentSleep,
  resetPerAgentSleep,
  setPerAgentOutboxWatch,
  resetPerAgentOutboxWatch,
  setPerAgentReadState,
  resetPerAgentReadState,
  setPerAgentDrain,
  resetPerAgentDrain,
  setPerAgentSpawnBroker,
  resetPerAgentSpawnBroker,
  setWatchdogSleep,
  resetWatchdogSleep,
  setWatchdogCaptureTmux,
  resetWatchdogCaptureTmux,
  setWatchdogListRepos,
  resetWatchdogListRepos,
  setWatchdogReadAllAgents,
  resetWatchdogReadAllAgents,
  clearAllAgentsCache,
  makeLazyAllAgents,
  ALL_AGENTS_TTL_MS,
  RATE_LIMIT_MAX_RETRIES,
  RATE_LIMIT_RETRY_DELAY_MS,
  API_ERROR_MAX_RETRIES,
  API_ERROR_BACKOFF_MS,
  API_ERROR_RATE_LIMITED_START_INDEX,
  WATCHDOG_SENTINEL,
  COMPACT_CANCEL_ESCAPE_GAP_MS,
  setWatchdogSandboxProxyFns,
  resetWatchdogSandboxProxyFns,
  setWatchdogReadAck,
  resetWatchdogReadAck,
  setWatchdogAutoRetireSpawn,
  resetWatchdogAutoRetireSpawn,
  AUTO_RETIRE_SETTLE_SECONDS,
  type AgentTracker,
  type AutoRetireSpawn,
} from "./watchdog";
import { ensureSpawnBrokerDirs } from "./spawn-broker";
import { acquireWatchdogOwnership, readLiveWatchdogOwner, setWatchdogLaunch } from "./watchdog-ownership";
import { isPidIdentityCurrentCtx, writeAgentTransient, writeAgentState, resetListTmuxSessionsCache, type AgentAck } from "./agents";
import {
  drainOutbox,
  sendMessage,
  setSendSpawnRunner,
  resetSendSpawnRunner,
} from "./ib-commands";
import {
  setUsageReader,
  resetUsageReader,
  setCompactSpawnRunner,
  resetCompactSpawnRunner,
  AUTO_COMPACT_DISABLED,
} from "./auto-compact";
import {
  spawnCtx as tmuxPollerSpawnCtx,
} from "./tmux-poller";
import type { SpawnResult } from "./types";
import type { ConfigResult } from "./config";

// Some tests here spawn the real `tmux capture-pane` that `saveUnknownDebugLog`
// runs on every transition into `unknown`. A subprocess
// spawn is far more load-sensitive than in-process work — one was measured at
// 156s during a pathologically loaded run (see commit 5c8f254) — and bun's 5s
// default per-test timeout leaves no headroom for that. This is a FAILURE bound
// only: it weakens no assertion and passing tests are unaffected, it just
// decides how long a genuinely stuck spawn takes to be declared stuck. It also
// keeps the informative failure from `tickUntil` winning the race against a
// generic "test timed out".
setDefaultTimeout(60_000);

/**
 * Per-process itsybitsy home for the whole file.
 *
 * Every watchdog notification is delivered through the outbox, whose queue and
 * lock live under `<itsybitsy home>/agents/` (`agentOutboxDir`). Left
 * at its default that home is the developer's REAL `~/.itsybitsy`, which is
 * shared with every other `bun test` process on the machine — and the agent ids
 * here are generic ("a1", "mgr", "spawner"), so two suites running at once
 * share ONE queue per id.
 *
 * That is a real, reproduced flake and not a theoretical one: with four
 * concurrent runs of this file, 37 of 48 runs failed. The queue is not
 * lock-guarded at enqueue time (the lock guards delivery), so the other
 * process's drain reads a batch containing THIS process's just-enqueued
 * message, delivers it into ITS OWN spawn mock, and rewrites the file without
 * it. This process then acquires the lock, finds an empty queue, and
 * `drainOutbox` returns its synthetic success — so the watchdog counts the
 * notification as delivered while this process recorded no `send-keys` at all.
 * The mirror image also happens: a drain here can deliver the OTHER process's
 * message into our mock, which breaks the "and nobody else was notified"
 * assertions.
 *
 * Pointing the home at a per-process temp dir gives each test process its own
 * queue and lock. Nothing else in this file reads the real home.
 */
let outboxHome: string;

beforeAll(async () => {
  outboxHome = mkdtempSync(join(tmpdir(), "ib-watchdog-home-"));
  setCoordinatorHome(outboxHome);
  setUserHome(outboxHome);
  setWatchLogPath(join(outboxHome, "watch.log"));
  await Bun.write(join(outboxHome, ".itsybitsy", "machine-name"), "studio");
  await saveRegistry({ repos: [{ path: "/tmp/test", name: "test" }] });
});

// Again before every test: a nested cleanup that resets either override would
// otherwise leave every later test on the real home.
beforeEach(() => {
  setCoordinatorHome(outboxHome);
  setUserHome(outboxHome);
});

afterAll(() => {
  resetUserHome();
  resetCoordinatorHome();
  resetWatchLogPath();
  rmSync(outboxHome, { recursive: true, force: true });
});

/** Create a mock spawn runner that records calls and succeeds */
function mockSpawnRunner() {
  const calls: Array<{ args: any[]; opts: any }> = [];
  const runner = (args: any[], opts?: any): any => {
    calls.push({ args: [...args], opts });
    // Return a mock process object
    return {
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(""));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(""));
          controller.close();
        },
      }),
      exited: Promise.resolve(0),
    };
  };
  return { runner: runner as any, calls };
}

function agent(id: string, state: AgentState, manager: string | null = null): Agent {
  return makeAgent({
    id,
    state,
    meta: {
      id,
      session_id: `sess-${id}`,
      tmux_session: `tmux-${id}`,
      prompt: "test",
      manager,
      created: "2026-03-05T00:00:00Z",
      created_epoch: Math.floor(Date.now() / 1000) - 60,
      worktree: true,
      worker: false,
      model: "sonnet",
      claude_pid: "12345",
    },
  });
}

beforeEach(() => {
  localAttachmentVolume.set(join(tmpdir(), "ib-watch-recovery-" + crypto.randomUUID()));
  autopromptConfigResolverCtx.set(async () => null);
});
afterEach(() => {
  localAttachmentVolume.reset();
  autopromptConfigResolverCtx.reset();
  autopromptContextReaderCtx.reset();
  autopromptSenderCtx.reset();
});

describe("watchdog", () => {
  let spawnMock: ReturnType<typeof mockSpawnRunner>;

  beforeEach(() => {
    clearTrackers();
    spawnMock = mockSpawnRunner();
    setSendSpawnRunner(spawnMock.runner);
    setWatchdogSpawnRunner(spawnMock.runner);
  });

  afterEach(() => {
    clearTrackers();
    resetSendSpawnRunner();
    resetWatchdogSpawnRunner();
    resetWatchdogSandboxProxyFns();
    tmuxPollerSpawnCtx.reset();
    resetWatchdogFetchUsage();
    resetWatchdogReadConfig();
    resetWatchdogNow();
    resetUsageReader();
    resetCompactSpawnRunner();
    resetWatchdogSleep();
    resetWatchdogCaptureTmux();
    clearTrackers();
  });

  // =========================================================================
  // Phase 15-A: Core loop, tracker management, waiting/unknown handlers
  // =========================================================================

  describe("createTracker", () => {
    test("returns fresh tracker with default values", () => {
      const tracker = createTracker();
      expect(tracker.previousState).toBeNull();
      expect(tracker.waitCounter).toBe(0);
      expect(tracker.notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
      expect(tracker.completionNotified).toBe(false);
      expect(tracker.completeCounter).toBe(0);
      expect(tracker.rateLimitBypassed).toBe(false);
    });
  });

  describe("getTracker", () => {
    test("creates tracker for new agent", () => {
      const tracker = getTracker("agent-1");
      expect(tracker.waitCounter).toBe(0);
    });

    test("returns same tracker on subsequent calls", () => {
      const t1 = getTracker("agent-1");
      t1.waitCounter = 5;
      const t2 = getTracker("agent-1");
      expect(t2.waitCounter).toBe(5);
      expect(t1).toBe(t2);
    });
  });

  describe("state tracking across ticks", () => {
    test("creates trackers for new agents on tick", async () => {
      const agents = [agent("a1", "running"), agent("a2", "waiting", "a1")];
      await tick(agents);
      expect(getAllTrackers().size).toBe(2);
    });

    test("prunes trackers for removed agents", async () => {
      const agents = [agent("a1", "running"), agent("a2", "waiting", "a1")];
      await tick(agents);
      expect(getAllTrackers().size).toBe(2);

      // Remove a2
      await tick([agent("a1", "running")]);
      expect(getAllTrackers().size).toBe(1);
      expect(getAllTrackers().has("a1")).toBe(true);
      expect(getAllTrackers().has("a2")).toBe(false);
    });

    test("tracks previousState after each tick", async () => {
      const agents = [agent("a1", "running")];
      await tick(agents);
      expect(getTracker("a1").previousState).toBe("running");

      agents[0] = agent("a1", "waiting");
      await tick(agents);
      expect(getTracker("a1").previousState).toBe("waiting");
    });

    test("processes children recursively", async () => {
      const child = agent("child", "waiting", "parent");
      const parent = makeAgent({
        id: "parent",
        state: "running",
        children: [child],
        meta: {
          id: "parent",
          session_id: "sess-parent",
          tmux_session: "tmux-parent",
          prompt: "test",
          manager: null,
          created: "2026-03-05T00:00:00Z",
          created_epoch: Math.floor(Date.now() / 1000) - 60,
          worktree: true,
          worker: false,
          model: "sonnet",
          claude_pid: "12345",
        },
      });
      await tick([parent]);
      expect(getAllTrackers().has("parent")).toBe(true);
      expect(getAllTrackers().has("child")).toBe(true);
    });
  });

  describe("waiting handler", () => {
    test("increments wait counter on each tick", async () => {
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      await tick(agents);
      expect(getTracker("a1").waitCounter).toBe(1);

      await tick(agents);
      expect(getTracker("a1").waitCounter).toBe(2);
    });

    test("notifies manager after initial threshold (48 ticks = 4m)", async () => {
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      // Stop one tick short — no notification yet.
      for (let i = 0; i < INITIAL_NOTIFY_TICKS - 1; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(INITIAL_NOTIFY_TICKS - 1);

      // Final tick — threshold reached, notification sent.
      await tick(agents);
      // After notification, counter resets to 0
      expect(getTracker("a1").waitCounter).toBe(0);
    });

    test("doubles notify interval after each notification (exponential backoff)", async () => {
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      // First threshold: 48 ticks
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2); // 96

      // Second threshold: 96 ticks
      for (let i = 0; i < INITIAL_NOTIFY_TICKS * 2; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 4); // 192

      // Third threshold: 192 ticks
      for (let i = 0; i < INITIAL_NOTIFY_TICKS * 4; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 8); // 384
    });

    test("caps backoff at MAX_NOTIFY_TICKS (64 minutes)", async () => {
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      // Manually set interval near the cap
      const tracker = getTracker("a1");
      tracker.notifyInterval = MAX_NOTIFY_TICKS / 2; // 384
      tracker.waitCounter = MAX_NOTIFY_TICKS / 2; // trigger notification

      await tick(agents);
      expect(getTracker("a1").notifyInterval).toBe(MAX_NOTIFY_TICKS);

      // Beyond the cap — stays at MAX
      tracker.waitCounter = MAX_NOTIFY_TICKS;
      await tick(agents);
      expect(getTracker("a1").notifyInterval).toBe(MAX_NOTIFY_TICKS);
    });

    test("does not notify if agent has no manager", async () => {
      const a1 = agent("a1", "waiting", null); // no manager
      const agents = [a1];

      // Run past threshold
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      // Counter should still reset (handler ran), but no sendMessage call
      expect(getTracker("a1").waitCounter).toBe(0);
      // Only tmux has-session calls if any — filter for "send" args
      const sendCalls = spawnMock.calls.filter((c) =>
        c.args.some((a: string) => typeof a === "string" && a.includes("send-keys"))
      );
      expect(sendCalls.length).toBe(0);
    });
  });

  // ── waiting handler: work-in-flight suppression (Case 1 + Case 2) ──────────

  describe("waiting handler — work-in-flight suppression", () => {
    /** Return the number of `send-keys -l <message>` calls that carry the given substring. */
    function countSendKeysWithText(
      spawn: ReturnType<typeof mockSpawnRunner>,
      substr: string,
    ): number {
      return spawn.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: any) => typeof a === "string" && a.includes(substr))
      ).length;
    }

    test("background-shell tmux output → no notification, counter NOT advanced", async () => {
      setWatchdogCaptureTmux(async () => "⏵⏵ accept edits on · 1 shell");
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS + 5; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(0); // never advanced
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(0);
    });

    test("active child (running) → no notification, counter NOT advanced", async () => {
      setWatchdogCaptureTmux(async () => "no shells here");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const child = agent("child", "running", "a1");
      // child.meta.state stored as "running" so anyChildActive sees it
      child.meta.state = "running";
      const agents = [mgr, a1, child];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS + 5; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(0); // never advanced
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(0);
    });

    test("a running child of a same-id manager in another repo leaves the waiter eligible", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const waiter = agent("a1", "waiting", "mgr");
      const foreign = agent("child", "running", "a1");
      foreign.repoPath += "-other";
      foreign.meta.state = "running";
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) await tick([mgr, waiter, foreign]);
      expect(countSendKeysWithText(spawnMock, "Your subtask a1 recently started waiting")).toBe(1);
    });

    test("only waiting children → notification fires after threshold", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const child = agent("child", "waiting", "a1");
      child.meta.state = "waiting";
      const agents = [mgr, a1, child];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      // At the threshold, both a1 AND child waiting-handlers fire. One of them
      // (a1) is what we want to verify notified its manager.
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBeGreaterThan(0);
    });

    test("only complete children → notification fires after threshold", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const child = agent("child", "complete", "a1");
      child.meta.state = "complete";
      const agents = [mgr, a1, child];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBeGreaterThan(0);
    });

    test("only stopped children → notification fires after threshold", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const child = agent("child", "stopped", "a1");
      child.archived = true;
      const agents = [mgr, a1, child];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBeGreaterThan(0);
    });

    test("counter-pause behavioral: suppressed ticks do not count toward the threshold", async () => {
      let suppressed = true;
      setWatchdogCaptureTmux(async () =>
        suppressed ? "⏵⏵ accept edits on · 1 shell" : "no shells",
      );
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      // 3 suppressed ticks — counter stays at 0
      for (let i = 0; i < 3; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(0);
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(0);

      // Clear until one tick before the threshold — no notification yet.
      suppressed = false;
      for (let i = 0; i < INITIAL_NOTIFY_TICKS - 1; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(INITIAL_NOTIFY_TICKS - 1);
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(0);

      // One more clear tick → threshold reached, notification fires, counter resets
      await tick(agents);
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBeGreaterThan(0);
      expect(getTracker("a1").waitCounter).toBe(0);
    });

    test("pause-across-backoff: suppression does not reset doubled notifyInterval", async () => {
      let suppressed = false;
      setWatchdogCaptureTmux(async () =>
        suppressed ? "⏵⏵ accept edits on · 1 shell" : "no shells",
      );
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      // Run one full cycle so notifyInterval doubles to 96.
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);

      // Now suppress for several ticks — notifyInterval must NOT reset.
      suppressed = true;
      for (let i = 0; i < 4; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2); // still 96
    });

    test("notifySpawner is suppressed alongside notifyManager", async () => {
      setWatchdogCaptureTmux(async () => "⏵⏵ accept edits on · 1 shell");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "waiting", null); // no manager, but has spawner
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };
      const agents = [spawner, a1];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS + 5; i++) {
        await tick(agents);
      }
      // No notifications should have been emitted to spawner.
      expect(countSendKeysWithText(spawnMock, "you spawned recently started waiting")).toBe(0);
    });
  });

  describe("unknown handler", () => {
    test("increments wait counter on each tick", async () => {
      const a1 = agent("a1", "unknown", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      await tick(agents);
      expect(getTracker("a1").waitCounter).toBe(1);

      await tick(agents);
      expect(getTracker("a1").waitCounter).toBe(2);
    });

    test("notifies manager with 'unknown' message after threshold", async () => {
      const a1 = agent("a1", "unknown", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").waitCounter).toBe(0); // reset after notification

      // Verify the message contains "unknown"
      const sendKeysCalls = spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("unknown");
      });
      expect(sendKeysCalls.length).toBeGreaterThan(0);
    });

    test("uses same exponential backoff as waiting", async () => {
      const a1 = agent("a1", "unknown", "mgr");
      const mgr = agent("mgr", "running");
      const agents = [mgr, a1];

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);
    });

    test("saves debug log on first transition to unknown state", async () => {
      const tmpDir = join(tmpdir(), `watchdog-debug-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      mkdirSync(join(tmpDir, ".itsybitsy", "agents", "a1"), { recursive: true });

      // Create agent with repoPath pointing to our temp dir
      const a1 = agent("a1", "unknown", "mgr");
      a1.repoPath = tmpDir;
      const mgr = agent("mgr", "running");

      // Mock tmux-poller to return fake output
      const tmuxMock = mockSpawnRunner();
      // Override the stdout to return tmux output
      const origRunner = tmuxMock.runner;
      const tmuxRunner = (args: any[], opts?: any): any => {
        const result = origRunner(args, opts);
        if (args[0] === "tmux" && args[1] === "capture-pane") {
          return {
            ...result,
            stdout: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("fake tmux output for debug"));
                controller.close();
              },
            }),
          };
        }
        return result;
      };
      tmuxPollerSpawnCtx.set(tmuxRunner as any);

      // First tick: transition from null to unknown — should save debug log
      await tick([mgr, a1]);

      const debugDir = join(tmpDir, ".itsybitsy", "agents", "a1", "debug-logs");
      const files = await Array.fromAsync(new Bun.Glob("watchdog-*-unknown.txt").scan(debugDir));
      expect(files.length).toBe(1);

      const content = await Bun.file(join(debugDir, files[0]!)).text();
      expect(content).toContain("fake tmux output for debug");

      // Second tick: still unknown — should NOT create another debug file
      await tick([mgr, a1]);
      const files2 = await Array.fromAsync(new Bun.Glob("watchdog-*-unknown.txt").scan(debugDir));
      expect(files2.length).toBe(1);

      // Clean up
      const { rmSync } = require("fs");
      rmSync(tmpDir, { recursive: true, force: true });
    });

    test("does not save debug log when no tmux session", async () => {
      const a1 = agent("a1", "unknown", "mgr");
      a1.meta.tmux_session = "";
      const mgr = agent("mgr", "running");

      // Should not throw even without tmux session
      await tick([mgr, a1]);
    });
  });

  describe("counter reset on state transitions", () => {
    test("running resets wait counter and backoff interval", async () => {
      const a1 = agent("a1", "waiting", "mgr");
      const mgr = agent("mgr", "running");

      // Build up backoff state
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick([mgr, a1]);
      }
      // After first notification, interval doubled
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);

      // Transition to running
      const a1Running = agent("a1", "running", "mgr");
      await tick([mgr, a1Running]);
      expect(getTracker("a1").waitCounter).toBe(0);
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
    });

    test("waiting->running->waiting resets backoff completely", async () => {
      const mgr = agent("mgr", "running");

      // First waiting episode: build up backoff
      const a1Waiting = agent("a1", "waiting", "mgr");
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick([mgr, a1Waiting]);
      }
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);

      // Transition to running
      await tick([mgr, agent("a1", "running", "mgr")]);
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);

      // Second waiting episode: should start fresh
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick([mgr, a1Waiting]);
      }
      // Should be 12 (doubled once from 6), not continuing from 24
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);
    });

    test("all non-backoff states reset counters", async () => {
      const nonBackoffStates: AgentState[] = ["running", "creating", "complete", "stopped", "compacting", "rate_limited", "api_error"];

      for (const state of nonBackoffStates) {
        clearTrackers();
        spawnMock = mockSpawnRunner();
        setSendSpawnRunner(spawnMock.runner);
        setWatchdogSpawnRunner(spawnMock.runner);
        // For rate_limited, provide a mock fetchUsage that returns high usage
        setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
        // For rate_limited retry loop
        setWatchdogSleep(async () => {});
        setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

        const tracker = getTracker("a1");
        tracker.waitCounter = 10;
        tracker.notifyInterval = INITIAL_NOTIFY_TICKS * 8;

        await tick([agent("a1", state)]);
        expect(getTracker("a1").waitCounter).toBe(0);
        expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
      }
    });

    test("waiting and unknown do NOT reset their own counters mid-backoff", async () => {
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");

      // Tick 3 times
      for (let i = 0; i < 3; i++) {
        await tick([mgr, a1]);
      }
      expect(getTracker("a1").waitCounter).toBe(3);
      // Interval stays at initial since we haven't hit threshold
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
    });

    test("running state does not increment wait counter", async () => {
      const a1 = agent("a1", "running");
      await tick([a1]);
      expect(getTracker("a1").waitCounter).toBe(0);
    });

    test("stopped state does not increment wait counter", async () => {
      const a1 = agent("a1", "stopped");
      await tick([a1]);
      expect(getTracker("a1").waitCounter).toBe(0);
    });

    test("creating state does not increment wait counter", async () => {
      const a1 = agent("a1", "creating");
      await tick([a1]);
      expect(getTracker("a1").waitCounter).toBe(0);
    });
  });

  describe("registerStateHandler", () => {
    test("custom handler is called for registered state", async () => {
      let called = false;
      // Override the stopped handler (effectively a no-op) temporarily
      registerStateHandler("stopped", async (_agent, _tracker) => {
        called = true;
      });

      const a1 = agent("a1", "stopped");
      await tick([a1]);
      expect(called).toBe(true);

      // Restore — register the real stopped handler (no-op)
      registerStateHandler("stopped", async () => {});
    });
  });

  describe("notifyManager", () => {
    test("sends message to manager agent", async () => {
      const mgr = agent("mgr", "running");
      const worker = agent("w1", "waiting", "mgr");

      const other = { ...mgr, repoPath: join(mgr.repoPath, "other"), meta: { ...mgr.meta, tmux_session: "wrong-manager" } };
      await notifyManager(worker, "test message", [other, mgr, worker]);
      expect(spawnMock.calls.some((c) => c.args.includes("=wrong-manager:"))).toBe(false);

      // Should have calls to tmux (has-session check + send-keys)
      const hasSessionCalls = spawnMock.calls.filter((c) =>
        c.args.includes("has-session")
      );
      expect(hasSessionCalls.length).toBeGreaterThan(0);
    });

    test("a spawner id in another repo is resolved by its recorded path", async () => {
      const { notifySpawner } = await import("./watchdog");
      const spawner = agent("parent", "running");
      const wrong = { ...spawner, repoPath: join(spawner.repoPath, "other"),
        meta: { ...spawner.meta, tmux_session: "wrong-spawner" } };
      const worker = { ...agent("child", "waiting"), repoPath: wrong.repoPath };
      worker.meta.spawned_by = { agent_id: spawner.id, repo_path: spawner.repoPath };
      expect(await notifySpawner(worker, "test", [wrong, spawner, worker])).toBe(true);
      const sends = spawnMock.calls.filter((c) => c.args.includes("send-keys"));
      expect(sends.some((c) => c.args.includes(`=${spawner.meta.tmux_session}:`))).toBe(true);
      expect(sends.some((c) => c.args.includes("=wrong-spawner:"))).toBe(false);
    });

    test("no-op when agent has no manager", async () => {
      const a1 = agent("a1", "waiting", null);
      await notifyManager(a1, "test", [a1]);
      expect(spawnMock.calls.length).toBe(0);
    });

    test("no-op when manager not found in agent list", async () => {
      const a1 = agent("a1", "waiting", "nonexistent");
      await notifyManager(a1, "test", [a1]);
      expect(spawnMock.calls.length).toBe(0);
    });

    test("finds manager in nested children", async () => {
      const grandchild = agent("gc", "waiting", "child");
      const child = makeAgent({
        id: "child",
        state: "running",
        children: [grandchild],
        meta: {
          id: "child",
          session_id: "sess-child",
          tmux_session: "tmux-child",
          prompt: "test",
          manager: "root",
          created: "2026-03-05T00:00:00Z",
          created_epoch: Math.floor(Date.now() / 1000) - 60,
          worktree: true,
          worker: false,
          model: "sonnet",
          claude_pid: "12345",
        },
      });
      const root = makeAgent({
        id: "root",
        state: "running",
        children: [child],
        meta: {
          id: "root",
          session_id: "sess-root",
          tmux_session: "tmux-root",
          prompt: "test",
          manager: null,
          created: "2026-03-05T00:00:00Z",
          created_epoch: Math.floor(Date.now() / 1000) - 60,
          worktree: true,
          worker: false,
          model: "sonnet",
          claude_pid: "12345",
        },
      });

      await notifyManager(grandchild, "test", [root]);
      // Should find "child" as manager in nested tree
      const hasSessionCalls = spawnMock.calls.filter((c) =>
        c.args.includes("has-session")
      );
      expect(hasSessionCalls.length).toBeGreaterThan(0);
    });
  });

  // =========================================================================
  // Mutually-exclusive notify precedence (manager wins over spawned_by)
  // =========================================================================

  describe("notification routing by state", () => {
    /** Same matcher used elsewhere — counts the watchdog message that goes
     * over `tmux send-keys -l <text>`. */
    function countSendKeysWithText(
      spawn: ReturnType<typeof mockSpawnRunner>,
      substr: string,
    ): number {
      return spawn.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: any) => typeof a === "string" && a.includes(substr))
      ).length;
    }

    /**
     * Budget for {@link tickUntil}. Wide enough to cover several notify
     * attempts, not just the first: `handleWaiting`/`handleUnknown` DOUBLE
     * `notifyInterval` after every attempt they consider delivered, so the
     * attempts land on ticks 6, 18, 42, 90 — a budget of 6 buys exactly one.
     * Ticks are pure in-process work here (`setSendSpawnRunner` zeroes the
     * delivery delays), so an unused budget costs nothing.
     */
    const MAX_NOTIFY_WAIT_TICKS = 100;

    /**
     * Drive ticks until `pred()` holds, then return; throw naming `what` if it
     * never holds within `MAX_NOTIFY_WAIT_TICKS`.
     *
     * This is `waitFor` for a tick-driven engine: the watchdog's notify can
     * only advance when we tick it, so the wait has to supply the ticks rather
     * than sleep. The important half is the same — poll the EXACT condition the
     * test then asserts, and return the instant it holds.
     *
     * What it replaces: `for (i < INITIAL_NOTIFY_TICKS) await tick(...)`
     * followed by an assertion that the notification landed. That loop gives
     * the test exactly ONE delivery attempt and asserts it succeeded, so any
     * transient miss is a hard failure rather than a retry. It missed for a
     * real reason: the outbox queue every notification flows through is keyed
     * by agent id under the itsybitsy home, which used to be the developer's
     * REAL ~/.itsybitsy — shared with every other `bun test` process on the
     * machine. A concurrent suite's drain would deliver (and delete) THIS
     * process's queued message; `drainOutbox` then found an empty queue,
     * reported success, and the watchdog reset the counter and doubled the
     * interval — with zero `send-keys` recorded here. The per-file home
     * override at the top of this file removes that interference at the root;
     * waiting on the real condition removes the single-attempt fragility that
     * turned it into a failed assertion.
     */
    async function tickUntil(
      agents: Agent[],
      pred: () => boolean,
      what: string,
    ): Promise<void> {
      for (let i = 0; i < MAX_NOTIFY_WAIT_TICKS; i++) {
        await tick(agents);
        if (pred()) return;
      }
      throw new Error(`tickUntil: ${what} did not happen within ${MAX_NOTIFY_WAIT_TICKS} ticks`);
    }

    test("a Gemini quota stop silences child reminders until both panes clear", async () => {
      const quota = await Bun.file(import.meta.dir + "/fixtures/agy-individual-quota.txt").text();
      const codex = await Bun.file(import.meta.dir + "/fixtures/codex-working-weekly-zero.txt").text();
      const manager = agent("quota-mgr", "running");
      manager.meta.model = "agy:gemini";
      const child = agent("quota-child", resolveWatchdogState(quota, "waiting"), manager.id);
      child.meta.model = "agy:gemini";
      const spawner = agent("quota-spawner", "running");
      child.meta.spawned_by = { agent_id: spawner.id, repo_path: spawner.repoPath };
      expect(child.state).toBe("rate_limited");
      let recipientPane = quota;
      setSendSpawnRunner((args, opts) => args.includes("capture-pane") && args.includes("=tmux-quota-mgr:")
        ? makeSpawnResult(0, recipientPane) : spawnMock.runner(args, opts));
      setWatchdogCaptureTmux(async () => "");
      const tracker = getTracker(child.id);
      for (let i = 0; i <= INITIAL_NOTIFY_TICKS; i++) await tick([manager, spawner, child]);
      expect(spawnMock.calls.some(c => c.args.includes("send-keys"))).toBe(false);
      expect(tracker.waitCounter).toBe(0);

      child.state = resolveWatchdogState("", "waiting");
      for (let i = 0; i <= INITIAL_NOTIFY_TICKS; i++) await tick([manager, spawner, child]);
      expect(tracker.notifyCount).toBe(0);
      expect(spawnMock.calls.some(c => c.args.includes("send-keys"))).toBe(false);
      expect(await readOutbox(agentOutboxDir(manager))).toEqual([]);

      recipientPane = codex;
      await tick([manager, spawner, child]);
      expect(countSendKeysWithText(spawnMock, "reminder 1/5")).toBe(2);
    });

    test.each(["recipient", "subject", "manager"] as const)("a queued notice waits for its %s to recover, while other messages pass", async (blocked) => {
      const quota = await Bun.file(import.meta.dir + "/fixtures/agy-individual-quota.txt").text();
      const manager = agent("quota-drain", "waiting");
      manager.meta.model = "agy:gemini";
      const dir = agentOutboxDir(manager);
      await enqueueOutbox(dir, { message: "completion notice", fromAgent: "@watchdog", raw: false, watchdogNotice: { geminiSession: "tmux-child", managerSession: "tmux-manager" } });
      await enqueueOutbox(dir, { message: "reassigned", fromAgent: "@watchdog", raw: false });
      await enqueueOutbox(dir, { message: "manual note", fromAgent: "teammate", raw: false });
      let pane = quota;
      const target = { recipient: "=tmux-quota-drain:", subject: "=tmux-child:", manager: "=tmux-manager:" }[blocked];
      setSendSpawnRunner((args, opts) => args.includes("capture-pane") && args.includes(target)
        ? makeSpawnResult(0, pane) : spawnMock.runner(args, opts));
      await drainOutbox(manager, dir, { recheckQueue: true });
      expect(countSendKeysWithText(spawnMock, "completion notice")).toBe(0);
      expect(countSendKeysWithText(spawnMock, "reassigned")).toBe(1);
      expect(countSendKeysWithText(spawnMock, "manual note")).toBe(1);
      expect((await readOutbox(dir)).map(m => m.message)).toEqual(["completion notice"]);
      pane = "";
      await drainOutbox(manager, dir);
      expect(countSendKeysWithText(spawnMock, "completion notice")).toBe(1);
      expect(await readOutbox(dir)).toEqual([]);
    });

    test.each([false, true])("an inline decline preserves an already accepted duplicate (pending=%s)", async (pending) => {
      const quota = await Bun.file(import.meta.dir + "/fixtures/agy-individual-quota.txt").text();
      const manager = agent("inline-manager", "waiting");
      manager.meta.model = "agy:gemini";
      const spawner = agent("inline-spawner", "running");
      const child = agent("inline-child", "waiting", manager.id);
      child.meta.spawned_by = { agent_id: spawner.id, repo_path: spawner.repoPath };
      const dir = agentOutboxDir(spawner);
      if (pending) await enqueueOutbox(dir, { message: "waiting notice", fromAgent: "@watchdog", raw: false, watchdogNotice: { managerSession: manager.meta.tmux_session! } });
      let captures = 0;
      setSendSpawnRunner((args, opts) => args.includes("capture-pane") && args.includes("=tmux-inline-manager:")
        ? makeSpawnResult(0, ++captures === 2 ? quota : "") : spawnMock.runner(args, opts));
      expect(await notifySpawner(child, "waiting notice", [manager, spawner])).toBe(false);
      expect(countSendKeysWithText(spawnMock, "waiting notice")).toBe(0);
      expect((await readOutbox(dir)).length).toBe(pending ? 1 : 0);
      expect(await notifySpawner(child, "waiting notice", [manager, spawner])).toBe(true);
      expect(countSendKeysWithText(spawnMock, "waiting notice")).toBe(1);
    });

    test("an older delivery failure rolls back only the new inline notice", async () => {
      const manager = agent("stopped-manager", "stopped");
      manager.meta.model = "agy:gemini";
      const child = agent("waiting-child", "waiting", manager.id);
      const dir = agentOutboxDir(manager);
      await enqueueOutbox(dir, { message: "ordinary message", fromAgent: "teammate", raw: false });
      setSendSpawnRunner((args, opts) => args.includes("has-session") ? makeSpawnResult(1) : spawnMock.runner(args, opts));
      expect(await notifyManager(child, "waiting notice", [manager])).toBe(false);
      expect((await readOutbox(dir)).map(m => m.message)).toEqual(["ordinary message"]);
    });

    test("a busy inline recipient declines before publishing a reminder", async () => {
      const manager = agent("busy-manager", "waiting");
      manager.meta.model = "agy:gemini";
      const child = agent("busy-child", "waiting", manager.id);
      const dir = agentOutboxDir(manager);
      const lock = await acquireOutboxLock(dir, { create: true });
      expect(lock).not.toBeNull();
      try {
        expect(await notifyManager(child, "waiting notice", [manager])).toBe(false);
        expect(await readOutbox(dir)).toEqual([]);
      } finally {
        await releaseOutboxLock(lock);
      }
    });

    test("waiting: notifies both manager and distinct spawner", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "waiting", "mgr");
      spawner.repoPath += "-other";
      a1.repoRegistryName = "Source";
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      await tickUntil(
        [mgr, spawner, a1],
        () => countSendKeysWithText(spawnMock, "Your subtask a1 recently started waiting") > 0,
        "manager notified that a1 started waiting",
      );
      const notices = spawnMock.calls.filter(({ args }) =>
        args.includes("send-keys") && args.some((arg) => String(arg).includes("(reminder 1/5)"))
      );
      expect(notices.map(({ args }) => args[3])).toEqual(["=tmux-mgr:", "=tmux-spawner:"]);
      expect(countSendKeysWithText(spawnMock, "@Source/a1 you spawned recently started waiting")).toBe(1);
      // Each notice names the `ib ack` that silences it, addressed as its recipient sees the child.
      expect(countSendKeysWithText(
        spawnMock,
        "Your subtask a1 recently started waiting for input (reminder 1/5). Use `ib ack a1` to silence future nudges.",
      )).toBe(1);
      expect(countSendKeysWithText(
        spawnMock,
        "Agent @Source/a1 you spawned recently started waiting for input (reminder 1/5). Use `ib ack @Source/a1` to silence future nudges.",
      )).toBe(1);
    });

    test("waiting: one reminder when the same agent is manager and spawner", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", mgr.id);
      a1.meta.spawned_by = { agent_id: mgr.id, repo_path: mgr.repoPath };

      await tickUntil([mgr, a1], () => getTracker(a1.id).notifyCount === 1, "first reminder accepted");

      expect(countSendKeysWithText(spawnMock, "Your subtask a1 recently started waiting")).toBe(1);
      expect(countSendKeysWithText(spawnMock, "you spawned recently started waiting")).toBe(0);
    });

    test("waiting: an unavailable spawner does not interrupt the manager's backoff", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", mgr.id);
      a1.meta.spawned_by = { agent_id: "missing-spawner", repo_path: mgr.repoPath };

      await tickUntil([mgr, a1], () => getTracker(a1.id).notifyCount === 1, "first reminder accepted");
      await tick([mgr, a1]);

      expect(countSendKeysWithText(spawnMock, "Your subtask a1 recently started waiting")).toBe(1);
      expect(getTracker(a1.id).notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);
    });

    test("waiting: spawner notified when manager is null", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "waiting", null);
      spawner.repoPath += "-other";
      a1.repoRegistryName = "Source";
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      await tickUntil(
        [spawner, a1],
        () => countSendKeysWithText(spawnMock, "@Source/a1 you spawned recently started waiting") > 0,
        "spawner notified that a1 started waiting",
      );
      expect(countSendKeysWithText(spawnMock, "@Source/a1 you spawned recently started waiting")).toBeGreaterThan(0);
    });

    test("complete: manager wins — spawner is NOT notified", async () => {
      const mgr = agent("mgr", "running");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "complete", "mgr");
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      // The watchdog "recently completed" is a delayed fallback — it only fires
      // after the agent has been continuously complete for
      // COMPLETE_FALLBACK_DELAY_TICKS, so the first COMPLETE_FALLBACK_DELAY_TICKS-1
      // ticks of this wait can never satisfy it.
      await tickUntil(
        [mgr, spawner, a1],
        () => countSendKeysWithText(spawnMock, "Your subtask a1 recently completed") > 0,
        "manager notified that a1 completed",
      );
      expect(countSendKeysWithText(spawnMock, "Your subtask a1 recently completed")).toBeGreaterThan(0);
      expect(countSendKeysWithText(
        spawnMock,
        "Your subtask a1 recently completed. Use `ib ack a1` to silence future nudges.",
      )).toBeGreaterThan(0);
      expect(countSendKeysWithText(spawnMock, "you spawned recently completed")).toBe(0);
    });

    test("complete: spawner notified when manager is null", async () => {
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "complete", null);
      spawner.repoPath += "-other";
      a1.repoRegistryName = "Source";
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      await tickUntil(
        [spawner, a1],
        () => countSendKeysWithText(spawnMock, "@Source/a1 you spawned recently completed") > 0,
        "spawner notified that a1 completed",
      );
      expect(countSendKeysWithText(spawnMock, "@Source/a1 you spawned recently completed")).toBeGreaterThan(0);
      expect(countSendKeysWithText(
        spawnMock,
        "Agent @Source/a1 you spawned recently completed. Use `ib ack @Source/a1` to silence future nudges.",
      )).toBeGreaterThan(0);
    });

    test("complete: no ib ack hint when the child's repo is not registered", async () => {
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "complete", null);
      spawner.repoPath += "-other";
      // makeAgent gives every fixture a registry name; this child's repo has none.
      a1.repoRegistryName = "";
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      // Without a registry name there is no address `ib ack` could resolve.
      await tickUntil(
        [spawner, a1],
        () => countSendKeysWithText(spawnMock, `Agent a1 (repo ${a1.repoPath}) you spawned recently completed`) > 0,
        "spawner notified that a1 completed",
      );
      expect(countSendKeysWithText(spawnMock, "ib ack")).toBe(0);
    });

    test("unknown: manager wins — spawner is NOT notified", async () => {
      const mgr = agent("mgr", "running");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "unknown", "mgr");
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      await tickUntil(
        [mgr, spawner, a1],
        () => countSendKeysWithText(spawnMock, "Your subtask a1 state is unknown") > 0,
        "manager notified that a1's state is unknown",
      );
      expect(countSendKeysWithText(spawnMock, "Your subtask a1 state is unknown")).toBeGreaterThan(0);
      expect(countSendKeysWithText(spawnMock, "you spawned has an unknown state")).toBe(0);
    });

    test("unknown: spawner notified when manager is null", async () => {
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "unknown", null);
      spawner.repoPath += "-other";
      a1.repoRegistryName = "Source";
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: spawner.repoPath };

      await tickUntil(
        [spawner, a1],
        () => countSendKeysWithText(spawnMock, "@Source/a1 you spawned has an unknown state") > 0,
        "spawner notified that a1's state is unknown",
      );
      expect(countSendKeysWithText(spawnMock, "@Source/a1 you spawned has an unknown state")).toBeGreaterThan(0);
    });
  });

  // =========================================================================
  // notifySpawner: @-prefixed sentinel routing
  // =========================================================================

  describe("notifySpawner @-prefixed routing", () => {
    beforeEach(async () => {
      const { setSystemCoordinatorHasSessionFn } = await import("./index");
      setSystemCoordinatorHasSessionFn(async () => true);
    });

    afterEach(async () => {
      const { resetSystemCoordinatorHasSessionFn } = await import("./index");
      resetSystemCoordinatorHasSessionFn();
    });

    test("@system with no repository sends waiting reminders to the system coordinator", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "────\n❯ \n────\n"));
      const a1 = agent("a1", "waiting", null);
      a1.meta.spawned_by = { agent_id: "@system", repo_path: null };

      getTracker(a1.id).waitCounter = INITIAL_NOTIFY_TICKS - 1;
      await tick([a1]);

      // sendMessage delivers via `tmux send-keys -t <session> -l <chunk>` —
      // assert one chunked payload arrived at the coordinator session AND
      // carries the `[sent by watchdog]:` prefix, so a regression dropping
      // the WATCHDOG_SENTINEL would fail this test. Position-independent
      // arg scan mirrors the existing countSendKeysWithText helper.
      const { IB_COORDINATOR_SESSION } = await import("./coordinator");
      const matchingCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-t") &&
        c.args.includes("=" + IB_COORDINATOR_SESSION + ":") &&
        c.args.includes("-l") &&
        c.args.some((a: any) => typeof a === "string" &&
          a.includes("[sent by watchdog]:") && a.includes("you spawned recently started waiting"))
      );
      expect(matchingCalls).toHaveLength(1);
    });

    test("a system delivery deferred for readiness lets an inline Gemini notice retry", async () => {
      const { sendToSystemCoordinator } = await import("./index");
      const options = { fromAgent: "@watchdog", watchdogNotice: { geminiSession: "tmux-a1" } };
      tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "coordinator starting"));
      expect((await sendToSystemCoordinator("still waiting", options)).ok).toBe(false);
      expect(await readOutbox(outboxHome)).toEqual([]);
      tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "────\n❯ \n────\n"));
      expect((await sendToSystemCoordinator("still waiting", options)).ok).toBe(true);
      expect(spawnMock.calls.filter(call => call.args.includes("send-keys") &&
        call.args.at(-1) === "[sent by watchdog]: still waiting")).toHaveLength(1);
      expect(await readOutbox(outboxHome)).toEqual([]);
    });

    test.each([
      { role: "spawner only", alsoManager: false },
      { role: "manager and spawner", alsoManager: true },
    ])("@system with a repository sends one waiting reminder to the repo coordinator as $role", async ({ alsoManager }) => {
      setWatchdogCaptureTmux(async () => "no shells");
      // notifySpawner ignores the id in the sentinel: it finds the registered
      // repo whose path matches spawned_by.repo_path, then that repo's
      // coordinator by agentType. A real tempdir keeps the path match honest.
      const parentDir = mkdtempSync(join(tmpdir(), "ib-watchdog-system-repo-"));
      const repoBasename = "system";
      const repoDir = join(parentDir, repoBasename);
      const otherRepoDir = join(parentDir, "other", repoBasename);
      mkdirSync(repoDir, { recursive: true });

      try {
        const coord = makeAgent({
          repoPath: repoDir,
          id: repoBasename,
          state: "running",
          meta: {
            id: repoBasename,
            session_id: "sess-coord",
            tmux_session: "tmux-coord",
            prompt: "coord",
            manager: null,
            created: "2026-03-05T00:00:00Z",
            created_epoch: Math.floor(Date.now() / 1000) - 60,
            worktree: false,
            worker: false,
            model: "sonnet",
            claude_pid: "12345",
            agentType: "repo-coordinator",
          },
        });

        // Real on-disk coordinator meta so checkCoordinatorExists finds it.
        const agentDir = `${repoDir}/.itsybitsy/agents/${repoBasename}`;
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(`${agentDir}/meta.json`, JSON.stringify({
          id: repoBasename,
          agentType: "repo-coordinator",
        }));

        // Both repositories have the same basename. The stored path selects the coordinator.
        setWatchdogListRepos(async () => [
          { path: otherRepoDir, name: "other" },
          { path: repoDir, name: "completely-different-name" },
        ]);

        const a1 = agent("a1", "waiting", alsoManager ? repoBasename : null);
        if (alsoManager) a1.repoPath = repoDir;
        a1.meta.spawned_by = { agent_id: `@${repoBasename}`, repo_path: repoDir };

        const other = { ...coord, repoPath: otherRepoDir, meta: { ...coord.meta, tmux_session: "wrong-session" } };
        getTracker(a1.id).waitCounter = INITIAL_NOTIFY_TICKS - 1;
        await tick([a1, other, coord]);

        const sendKeysCalls = spawnMock.calls.filter((c) =>
          c.args.includes("send-keys") && c.args.includes("-l")
        );
        expect(sendKeysCalls).toHaveLength(1);
        expect(sendKeysCalls[0]!.args).toContain("=tmux-coord:");
        expect(sendKeysCalls[0]!.args.at(-1)).toContain(alsoManager ? "Your subtask a1" : "you spawned");
      } finally {
        rmSync(parentDir, { recursive: true, force: true });
        resetWatchdogListRepos();
      }
    });

    test("@<coordinator id> sentinel: no-op when repo_path is not a registered repo", async () => {
      setWatchdogListRepos(async () => []);
      try {
        const a1 = agent("a1", "complete", null);
        a1.meta.spawned_by = { agent_id: "@gone-repo", repo_path: "/tmp/gone" };

        const { notifySpawner } = await import("./watchdog");
        const ok = await notifySpawner(a1, "msg", []);

        expect(ok).toBe(false);
        expect(spawnMock.calls.filter((c) => c.args.includes("send-keys")).length).toBe(0);
      } finally {
        resetWatchdogListRepos();
      }
    });
  });

  // =========================================================================
  // BUG-1 regression: notify failures must not advance handler state
  // =========================================================================

  describe("notify failure handling", () => {
    /** Same matcher used elsewhere — counts the watchdog message that goes
     * over `tmux send-keys -l <text>`. */
    function countSendKeysWithText(
      spawn: ReturnType<typeof mockSpawnRunner>,
      substr: string,
    ): number {
      return spawn.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: any) => typeof a === "string" && a.includes(substr))
      ).length;
    }

    /** Spawn runner that fails `tmux has-session` so sendMessage returns ok:false. */
    function failingSendRunner() {
      const calls: Array<{ args: any[]; opts: any }> = [];
      const runner = (args: any[], opts?: any): any => {
        calls.push({ args: [...args], opts });
        const isHasSession = args.includes("has-session");
        return {
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(""));
              controller.close();
            },
          }),
          stderr: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(""));
              controller.close();
            },
          }),
          exited: Promise.resolve(isHasSession ? 1 : 0),
        };
      };
      return { runner: runner as any, calls };
    }

    test("notifyManager returns false when manager not found", async () => {
      const a1 = agent("a1", "waiting", "missing-mgr");
      const ok = await notifyManager(a1, "test", [a1]);
      expect(ok).toBe(false);
    });

    test("notifyManager returns false when sendMessage fails (tmux session gone)", async () => {
      const failing = failingSendRunner();
      setSendSpawnRunner(failing.runner);
      try {
        const mgr = agent("mgr", "running");
        const a1 = agent("a1", "waiting", "mgr");
        const ok = await notifyManager(a1, "test", [mgr, a1]);
        expect(ok).toBe(false);
      } finally {
        setSendSpawnRunner(spawnMock.runner);
      }
    });

    test("handleComplete: completionNotified is NOT set when sendMessage fails", async () => {
      const failing = failingSendRunner();
      setSendSpawnRunner(failing.runner);
      try {
        const mgr = agent("mgr", "running");
        const a1 = agent("a1", "complete", "mgr");
        // The fallback only attempts delivery once the delay threshold is
        // reached; advance to it so the (failing) delivery is actually tried.
        for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
          await tick([mgr, a1]);
        }
        // Threshold reached, notification attempted, failed → flag must NOT be set
        expect(getTracker("a1").completionNotified).toBe(false);

        // Recover: subsequent tick with working sendMessage delivers, then sets the flag
        setSendSpawnRunner(spawnMock.runner);
        await tick([mgr, a1]);
        expect(getTracker("a1").completionNotified).toBe(true);
      } finally {
        setSendSpawnRunner(spawnMock.runner);
      }
    });

    test("handleComplete: failure on @system delivery leaves completionNotified=false", async () => {
      // Force @system delivery to fail by reporting the coordinator session as
      // not running — sendToSystemCoordinator returns ok=false in that case.
      const { setSystemCoordinatorHasSessionFn, resetSystemCoordinatorHasSessionFn } =
        await import("./index");
      setSystemCoordinatorHasSessionFn(async () => false);
      try {
        const a1 = agent("a1", "complete", null);
        a1.meta.spawned_by = { agent_id: "@system", repo_path: null };
        // Advance past the fallback delay so delivery is attempted (and fails).
        for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
          await tick([a1]);
        }
        expect(getTracker("a1").completionNotified).toBe(false);
      } finally {
        resetSystemCoordinatorHasSessionFn();
      }
    });

    test("handleWaiting: failure does NOT advance backoff (notifyInterval stays at INITIAL)", async () => {
      const failing = failingSendRunner();
      setSendSpawnRunner(failing.runner);
      try {
        setWatchdogCaptureTmux(async () => "no shells");
        const mgr = agent("mgr", "running");
        const a1 = agent("a1", "waiting", "mgr");

        for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
          await tick([mgr, a1]);
        }
        // Notification tried but failed → notifyInterval stays at INITIAL
        // and counter is held just below threshold for next-tick retry.
        expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
        expect(getTracker("a1").waitCounter).toBe(INITIAL_NOTIFY_TICKS - 1);
      } finally {
        setSendSpawnRunner(spawnMock.runner);
      }
    });

    test("handleWaiting: success advances backoff as before", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick([mgr, a1]);
      }
      // Successful delivery → counter reset to 0, interval doubled.
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);
      expect(getTracker("a1").waitCounter).toBe(0);
      expect(countSendKeysWithText(spawnMock, "Your subtask a1 recently started waiting")).toBeGreaterThan(0);
    });

    test("handleWaiting: agent with no manager AND no spawner — backoff DOES advance (no recipient → no point retrying)", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const a1 = agent("a1", "waiting", null);
      // No spawned_by either

      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick([a1]);
      }
      // No-recipient case: treat as fully handled so we don't tight-loop
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS * 2);
      expect(getTracker("a1").waitCounter).toBe(0);
    });
  });

  // =========================================================================
  // Capped manager/spawner reminders: at most MAX_MANAGER_NOTIFICATIONS per
  // waiting/unknown episode, each carrying an (reminder X/5) counter.
  // =========================================================================

  describe("manager notification cap (reminder X/5)", () => {
    /** Count `send-keys -l <text>` calls whose payload carries `substr`. */
    function countSendKeysWithText(
      spawn: ReturnType<typeof mockSpawnRunner>,
      substr: string,
    ): number {
      return spawn.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: any) => typeof a === "string" && a.includes(substr))
      ).length;
    }

    /** Spawn runner that fails `tmux has-session` so sendMessage returns ok:false. */
    function failingSendRunner() {
      const calls: Array<{ args: any[]; opts: any }> = [];
      const runner = (args: any[], opts?: any): any => {
        calls.push({ args: [...args], opts });
        const isHasSession = args.includes("has-session");
        return {
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(""));
              controller.close();
            },
          }),
          stderr: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(""));
              controller.close();
            },
          }),
          exited: Promise.resolve(isHasSession ? 1 : 0),
        };
      };
      return { runner: runner as any, calls };
    }

    /**
     * Drive one delivered waiting reminder: preset waitCounter to the current
     * notifyInterval so `handleWaiting`'s `waitCounter++` crosses the threshold
     * on the next tick, then tick once. Cheap regardless of how far the backoff
     * has doubled (no need to actually wait out the interval).
     */
    async function tickOneReminder(agents: Agent[], id: string): Promise<void> {
      const tracker = getTracker(id);
      tracker.waitCounter = tracker.notifyInterval;
      await tick(agents);
    }

    test("MAX_MANAGER_NOTIFICATIONS === 5 (one reminder at each backoff interval)", () => {
      expect(MAX_MANAGER_NOTIFICATIONS).toBe(5);
    });

    test("handleWaiting: reminder text increments 1/5, 2/5, 3/5 ...", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const agents = [mgr, a1];

      // Each numbered reminder text is unique, so it is delivered exactly once.
      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(1);
      expect(
        countSendKeysWithText(spawnMock, "recently started waiting for input (reminder 1/5)"),
      ).toBe(1);

      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(2);
      expect(
        countSendKeysWithText(spawnMock, "recently started waiting for input (reminder 2/5)"),
      ).toBe(1);

      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(3);
      expect(
        countSendKeysWithText(spawnMock, "recently started waiting for input (reminder 3/5)"),
      ).toBe(1);
    });

    test("handleWaiting: goes silent after 5 delivered reminders (6th+ sends nothing)", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const agents = [mgr, a1];

      for (let n = 0; n < MAX_MANAGER_NOTIFICATIONS; n++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS);
      // Each reminder is a single sub-500-char send-keys -l, so the delivered
      // count is exactly 5.
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(5);
      // The 5th reminder carried 5/5 (delivered exactly once); a 6th was never built.
      expect(countSendKeysWithText(spawnMock, "(reminder 5/5)")).toBe(1);
      expect(countSendKeysWithText(spawnMock, "(reminder 6/5)")).toBe(0);

      // Several more eligible ticks — cap reached, nothing more is sent.
      for (let i = 0; i < 5; i++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS); // unchanged
      expect(countSendKeysWithText(spawnMock, "recently started waiting")).toBe(5); // still 5
    });

    test("handleWaiting: a failed delivery does NOT advance notifyCount (same reminder retried)", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const failing = failingSendRunner();
      setSendSpawnRunner(failing.runner);
      try {
        const mgr = agent("mgr", "running");
        const a1 = agent("a1", "waiting", "mgr");
        const agents = [mgr, a1];

        // First eligible tick: delivery fails → notifyCount must NOT advance.
        await tickOneReminder(agents, "a1");
        expect(getTracker("a1").notifyCount).toBe(0);

        // Recover: the same reminder number (1/5) is delivered, not skipped.
        setSendSpawnRunner(spawnMock.runner);
        const tracker = getTracker("a1");
        tracker.waitCounter = tracker.notifyInterval;
        await tick(agents);
        expect(getTracker("a1").notifyCount).toBe(1);
        // The failed attempt recorded nothing in spawnMock (it used the failing
        // runner and never reached send-keys), so the recovered 1/5 is the only
        // delivery here.
        expect(
          countSendKeysWithText(spawnMock, "recently started waiting for input (reminder 1/5)"),
        ).toBe(1);
        expect(countSendKeysWithText(spawnMock, "(reminder 2/5)")).toBe(0);
      } finally {
        setSendSpawnRunner(spawnMock.runner);
      }
    });

    test("notifyCount resets when the agent leaves the backoff states (next episode restarts at 1/5)", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const waitingAgents = [mgr, a1];

      // Burn a couple of reminders in the first episode.
      await tickOneReminder(waitingAgents, "a1");
      await tickOneReminder(waitingAgents, "a1");
      expect(getTracker("a1").notifyCount).toBe(2);

      // Agent goes running — a non-backoff state resets the reminder budget.
      await tick([mgr, agent("a1", "running", "mgr")]);
      expect(getTracker("a1").notifyCount).toBe(0);
      expect(getTracker("a1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);

      // A new waiting episode starts back at 1/5.
      const a1b = agent("a1", "waiting", "mgr");
      await tickOneReminder([mgr, a1b], "a1");
      expect(getTracker("a1").notifyCount).toBe(1);
      // NOT tightened to toBe(1): "(reminder 1/5)" is delivered once per episode,
      // and this test runs two episodes, so the substring appears twice overall.
      // Assert presence — notifyCount === 1 above already proves the reset.
      expect(
        countSendKeysWithText(spawnMock, "recently started waiting for input (reminder 1/5)"),
      ).toBeGreaterThan(0);
    });

    test("handleUnknown: shares the same cap + X/5 counter", async () => {
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "unknown", "mgr");
      const agents = [mgr, a1];
      // Skip the one-shot debug-log capture (real tmux subprocess) by pretending
      // we were already in unknown last tick.
      getTracker("a1").previousState = "unknown";

      // Each numbered reminder text is unique, so it is delivered exactly once.
      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(1);
      expect(
        countSendKeysWithText(spawnMock, "state is unknown - may need attention (reminder 1/5)"),
      ).toBe(1);

      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(2);
      expect(
        countSendKeysWithText(spawnMock, "state is unknown - may need attention (reminder 2/5)"),
      ).toBe(1);

      // Drive to the cap and confirm it goes silent.
      for (let n = 2; n < MAX_MANAGER_NOTIFICATIONS; n++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS);
      expect(countSendKeysWithText(spawnMock, "state is unknown")).toBe(5);

      for (let i = 0; i < 3; i++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS);
      expect(countSendKeysWithText(spawnMock, "state is unknown")).toBe(5);
    });

    test("handleWaiting: spawner (no manager) reminders also carry X/5 and cap", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "waiting", null); // no manager, but has a spawner
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: a1.repoPath };
      const agents = [spawner, a1];

      await tickOneReminder(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(1);
      expect(
        countSendKeysWithText(spawnMock, "you spawned recently started waiting for input (reminder 1/5)"),
      ).toBe(1);
    });

    test("handleWaiting: spawner path ALSO goes silent after 5 delivered reminders", async () => {
      setWatchdogCaptureTmux(async () => "no shells");
      const spawner = agent("spawner", "running");
      const a1 = agent("a1", "waiting", null); // no manager, but has a spawner
      a1.meta.spawned_by = { agent_id: "spawner", repo_path: a1.repoPath };
      const agents = [spawner, a1];

      for (let n = 0; n < MAX_MANAGER_NOTIFICATIONS; n++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS);
      // Each reminder is a single sub-500-char send-keys -l, so the delivered
      // count is exactly 5.
      expect(countSendKeysWithText(spawnMock, "you spawned recently started waiting")).toBe(5);

      // Several more eligible ticks — cap reached, the spawner is silenced too.
      for (let i = 0; i < 5; i++) {
        await tickOneReminder(agents, "a1");
      }
      expect(getTracker("a1").notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS); // unchanged
      expect(countSendKeysWithText(spawnMock, "you spawned recently started waiting")).toBe(5); // still 5
    });
  });

  describe("constants", () => {
    test("POLL_INTERVAL_MS is 5 seconds", () => {
      expect(POLL_INTERVAL_MS).toBe(5000);
    });

    test("INITIAL_NOTIFY_TICKS is 48 (4 minutes at 5s/tick)", () => {
      expect(INITIAL_NOTIFY_TICKS).toBe(48);
    });

    test("the completion fallback is queued well before a held Stop-hook notice is due", () => {
      expect(COMPLETE_FALLBACK_DELAY_TICKS * POLL_INTERVAL_MS).toBeLessThanOrEqual(CHILD_NOTICE_HOLD_MS / 2);
    });

    test("MAX_NOTIFY_TICKS is 768 (64 minutes at 5s/tick)", () => {
      expect(MAX_NOTIFY_TICKS).toBe(768);
    });

    test("waiting reminder sequence is 4m, 8m, 16m, 32m, 64m", () => {
      // Verify the doubling sequence in seconds
      const ticksToSeconds = (ticks: number) => ticks * (POLL_INTERVAL_MS / 1000);
      let interval = INITIAL_NOTIFY_TICKS;
      const sequence: number[] = [];

      for (let i = 0; i < MAX_MANAGER_NOTIFICATIONS; i++) {
        sequence.push(ticksToSeconds(interval));
        interval = Math.min(interval * 2, MAX_NOTIFY_TICKS);
      }

      expect(sequence).toEqual([240, 480, 960, 1920, 3840]);
    });
  });

  describe("full backoff integration", () => {
    test("waiting agent goes through full backoff cycle", async () => {
      const mgr = agent("mgr", "running");
      const a1 = agent("a1", "waiting", "mgr");
      const agents = [mgr, a1];

      const tracker = getTracker("a1");
      const notifications: number[] = []; // tick numbers when notifications fire

      let totalTicks = 0;

      // First notification at tick 48 (4 minutes)
      for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) {
        await tick(agents);
        totalTicks++;
      }
      notifications.push(totalTicks);
      expect(tracker.waitCounter).toBe(0); // reset

      // Second at tick 48 + 96 = 144
      for (let i = 0; i < INITIAL_NOTIFY_TICKS * 2; i++) {
        await tick(agents);
        totalTicks++;
      }
      notifications.push(totalTicks);
      expect(tracker.waitCounter).toBe(0);

      // Third at tick 144 + 192 = 336
      for (let i = 0; i < INITIAL_NOTIFY_TICKS * 4; i++) {
        await tick(agents);
        totalTicks++;
      }
      notifications.push(totalTicks);
      expect(tracker.waitCounter).toBe(0);

      expect(notifications).toEqual([48, 144, 336]);
    });
  });

  // =========================================================================
  // Phase 15-B: complete/running/creating/compacting/stopped/rate_limited handlers
  // =========================================================================

  describe("complete handler", () => {
    /** Count watchdog "recently completed" send-keys calls in the spawn mock. */
    function countRecentlyCompleted(): number {
      return spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("recently completed");
      }).length;
    }

    test("sends delayed fallback notification to manager after COMPLETE_FALLBACK_DELAY_TICKS", async () => {
      const mgr = agent("mgr", "running");
      const w1 = agent("w1", "complete", "mgr");

      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
        await tick([mgr, w1]);
      }

      expect(getTracker("w1").completionNotified).toBe(true);
      expect(countRecentlyCompleted()).toBeGreaterThan(0);
    });

    test("does NOT notify within the first ticks of complete (anti-duplicate delay)", async () => {
      const mgr = agent("mgr", "running");
      const w1 = agent("w1", "complete", "mgr");

      // Any tick strictly before the threshold must NOT send — the hook's
      // immediate "just completed" owns this window, and an active manager
      // reacts within it. This is the anti-duplicate guarantee.
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS - 1; i++) {
        await tick([mgr, w1]);
        expect(countRecentlyCompleted()).toBe(0);
        expect(getTracker("w1").completionNotified).toBe(false);
        expect(getTracker("w1").completeCounter).toBe(i + 1);
      }

      // The threshold tick fires the fallback.
      await tick([mgr, w1]);
      expect(countRecentlyCompleted()).toBe(1);
      expect(getTracker("w1").completionNotified).toBe(true);
    });

    test("resets completeCounter and does not notify if it leaves complete before threshold", async () => {
      const mgr = agent("mgr", "running");
      const w1 = agent("w1", "complete", "mgr");

      // A few complete ticks, but fewer than the threshold.
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS - 2; i++) {
        await tick([mgr, w1]);
      }
      expect(countRecentlyCompleted()).toBe(0);
      expect(getTracker("w1").completeCounter).toBe(COMPLETE_FALLBACK_DELAY_TICKS - 2);

      // Manager reacts — agent goes back to running before the fallback fires.
      await tick([mgr, agent("w1", "running", "mgr")]);
      expect(countRecentlyCompleted()).toBe(0);
      expect(getTracker("w1").completeCounter).toBe(0);
      expect(getTracker("w1").completionNotified).toBe(false);
    });

    test("does not re-notify on subsequent ticks", async () => {
      const mgr = agent("mgr", "running");
      const w1 = agent("w1", "complete", "mgr");

      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS + 3; i++) {
        await tick([mgr, w1]);
      }

      expect(countRecentlyCompleted()).toBe(1);
    });

    test("skips notification when no manager", async () => {
      const w1 = agent("w1", "complete", null);

      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
        await tick([w1]);
      }

      expect(getTracker("w1").completionNotified).toBe(true);
      const sendKeysCalls = spawnMock.calls.filter((c) =>
        c.args.some((a: string) => typeof a === "string" && a.includes("send-keys"))
      );
      expect(sendKeysCalls.length).toBe(0);
    });
  });

  describe("ib ack suppression (SPEC §8.5.2)", () => {
    /** Current ack per agent id, served by the injected reader. */
    let acks: Map<string, AgentAck>;

    beforeEach(() => {
      acks = new Map();
      setWatchdogReadAck(async (agentDir) => acks.get(agentDir.split("/").pop()!) ?? null);
      setWatchdogCaptureTmux(async () => "no shells");
    });

    afterEach(() => {
      resetWatchdogReadAck();
    });

    function sends(substr: string): number {
      return spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.some((a: any) => typeof a === "string" && a.includes(substr))
      ).length;
    }

    /** Make the next tick an eligible waiting-reminder tick, then run it. */
    async function eligibleTick(agents: Agent[], id: string): Promise<void> {
      const tracker = getTracker(id);
      tracker.waitCounter = tracker.notifyInterval;
      await tick(agents);
    }

    test("an acknowledged waiting agent gets no reminders, however long it waits", async () => {
      const agents = [agent("mgr", "running"), agent("a1", "waiting", "mgr")];
      acks.set("a1", { state: "waiting", by: "mgr", at: 1 });

      for (let i = 0; i < MAX_MANAGER_NOTIFICATIONS + 3; i++) await eligibleTick(agents, "a1");

      expect(sends("recently started waiting")).toBe(0);
      expect(getTracker("a1").notifyCount).toBe(0);
      expect(getTracker("a1").acked).toBe(true);
    });

    test("an ack stops reminders mid-episode; before it, the normal schedule ran", async () => {
      const agents = [agent("mgr", "running"), agent("a1", "waiting", "mgr")];
      await eligibleTick(agents, "a1");
      expect(sends("(reminder 1/5)")).toBe(1);

      acks.set("a1", { state: "waiting", by: "mgr", at: 1 });
      for (let i = 0; i < 3; i++) await eligibleTick(agents, "a1");
      expect(sends("recently started waiting")).toBe(1);
    });

    test("an ack written during manager delivery suppresses the distinct spawner reminder", async () => {
      const manager = agent("mgr", "running");
      const spawner = agent("spawner", "running");
      const child = agent("a1", "waiting", manager.id);
      child.meta.spawned_by = { agent_id: spawner.id, repo_path: spawner.repoPath };
      setSendSpawnRunner((args, opts) => {
        if (args.includes("send-keys") && args.includes("-l") && args.includes("=tmux-mgr:")) {
          acks.set(child.id, { state: "waiting", by: manager.id, at: 1 });
        }
        return spawnMock.runner(args, opts);
      });

      await eligibleTick([manager, spawner, child], child.id);

      expect(sends("Your subtask a1 recently started waiting")).toBe(1);
      expect(sends("you spawned recently started waiting")).toBe(0);
      expect(getTracker(child.id).acked).toBe(true);
    });

    test.each([
      { state: "waiting", message: "recently started waiting" },
      { state: "complete", message: "recently completed" },
    ] as const)("an ack written while the manager queue is locked prevents the $state notice from appending", async ({ state, message }) => {
      const manager = agent("mgr", "running");
      const child = agent("a1", state, manager.id);
      const agents = [manager, child];
      const outboxDir = agentOutboxDir(manager);
      mkdirSync(outboxDir, { recursive: true });
      const fd = openSync(outboxDir, "r");
      const flock = fileLock.flock;
      let blocked = false;
      const spy = spyOn(fileLock, "flock").mockImplementation((fd, operation) => {
        const result = flock(fd, operation);
        if (result !== 0) blocked = true;
        return result;
      });
      let sending: Promise<void> | undefined;
      try {
        expect(flock(fd, fileLock.LOCK_EX | fileLock.LOCK_NB)).toBe(0);
        if (state === "complete") {
          for (let i = 1; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick(agents);
        }
        sending = state === "waiting" ? eligibleTick(agents, child.id) : tick(agents);
        await waitFor(() => blocked, { message: `${state} notice blocked by the manager queue lock` });
        acks.set(child.id, { state, by: manager.id, at: 1 });
      } finally {
        closeSync(fd);
        spy.mockRestore();
        await sending;
      }

      expect(await readOutbox(outboxDir)).toEqual([]);
      expect(sends(message)).toBe(0);
      expect(getTracker(child.id).acked).toBe(true);
    });

    test("an ack during the system spawner probe prevents the waiting reminder from appending", async () => {
      const { setSystemCoordinatorHasSessionFn, resetSystemCoordinatorHasSessionFn } = await import("./index");
      const child = agent("a1", "waiting");
      child.meta.spawned_by = { agent_id: "@system", repo_path: null };
      setSystemCoordinatorHasSessionFn(async () => {
        acks.set(child.id, { state: "waiting", by: "@system", at: 1 });
        return true;
      });
      try {
        await eligibleTick([child], child.id);
        expect(await readOutbox(outboxHome)).toEqual([]);
        expect(sends("recently started waiting")).toBe(0);
        expect(getTracker(child.id).acked).toBe(true);
      } finally {
        resetSystemCoordinatorHasSessionFn();
      }
    });

    test("unowned top-level waiting reminders reach the operator watch log until a primary ack", async () => {
      const child = agent("a1", "waiting");
      const path = join(outboxHome, "top-level-watch.log");
      setWatchLogPath(path);
      try {
        await eligibleTick([child], child.id);
        const logged = (await Bun.file(path).text()).trimEnd().split("\n");
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(`[watchdog] Agent a1 in ${child.repoPath} recently started waiting for input (reminder 1/5)`);

        acks.set(child.id, { state: "waiting", by: "@primary", at: 1 });
        await eligibleTick([child], child.id);
        expect((await Bun.file(path).text()).trimEnd().split("\n")).toEqual(logged);
        expect(sends("recently started waiting")).toBe(0);
      } finally {
        setWatchLogPath(join(outboxHome, "watch.log"));
      }
    });

    test.each([{ by: "mgr" }, { by: "@system", coordinator_repo: null }])(
      "a waiting → running → waiting flip after an ack by $by restarts reminders at 1/5", async (owner) => {
      const agents = [agent("mgr", "running"), agent("a1", "waiting", "mgr")];
      // Two reminders in the first episode, then the manager or coordinator acks.
      await eligibleTick(agents, "a1");
      await eligibleTick(agents, "a1");
      expect(getTracker("a1").notifyCount).toBe(2);
      acks.set("a1", { state: "waiting", ...owner, at: 1 });
      await eligibleTick(agents, "a1");

      // The child ran and parked again between two polls: the watchdog saw
      // `waiting` throughout, but the state write dropped the ack.
      acks.delete("a1");
      await tick(agents);
      const tracker = getTracker("a1");
      expect(tracker.acked).toBe(false);
      expect(tracker.notifyCount).toBe(0);
      expect(tracker.notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
      expect(tracker.waitCounter).toBe(1);

      // The next reminder comes at the INITIAL interval and is numbered 1/5 again.
      for (let i = 1; i < INITIAL_NOTIFY_TICKS - 1; i++) await tick(agents);
      expect(sends("(reminder 1/5)")).toBe(1); // only the first episode's
      await tick(agents);
      expect(sends("(reminder 1/5)")).toBe(2);
      expect(sends("(reminder 3/5)")).toBe(0);
    });

    test("an acknowledged complete agent gets no delayed fallback", async () => {
      const agents = [agent("mgr", "running"), agent("w1", "complete", "mgr")];
      acks.set("w1", { state: "complete", by: "mgr", at: 1 });

      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS * 3; i++) await tick(agents);

      expect(sends("recently completed")).toBe(0);
      expect(getTracker("w1").completionNotified).toBe(false);
    });

    test("re-arm: a complete → running → complete flip between polls re-arms the 15s fallback", async () => {
      const agents = [agent("mgr", "running"), agent("w1", "complete", "mgr")];
      // Episode 1: the fallback fires, then the manager acks.
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick(agents);
      expect(sends("recently completed")).toBe(1);
      acks.set("w1", { state: "complete", by: "mgr", at: 1 });
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick(agents);

      // Episode 2 began between polls (the watchdog saw `complete` throughout).
      acks.delete("w1");
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS - 1; i++) await tick(agents);
      expect(sends("recently completed")).toBe(1);
      await tick(agents);
      expect(sends("recently completed")).toBe(2);
    });

    test("without an ack, a new completion between polls gets its own fallback", async () => {
      const w1 = agent("w1", "complete", "mgr");
      w1.meta.state_updated_at = 100;
      const agents = [agent("mgr", "running"), w1];
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS * 2; i++) await tick(agents);
      expect(sends("recently completed")).toBe(1);

      w1.meta.state_updated_at = 104;
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS - 1; i++) await tick(agents);
      expect(sends("recently completed")).toBe(1);
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick(agents);
      expect(sends("recently completed")).toBe(2);
    });

    test("an ack for a different state does not suppress", async () => {
      const agents = [agent("mgr", "running"), agent("w1", "complete", "mgr")];
      acks.set("w1", { state: "waiting", by: "mgr", at: 1 });
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick(agents);
      expect(sends("recently completed")).toBe(1);
    });

    test.each([
      { role: "manager", by: "mgr", manager: "mgr", spawned: false, notices: 1 },
      { role: "spawner with a distinct manager", by: "spawner", manager: "mgr", spawned: true, notices: 2 },
      { role: "spawner without a manager", by: "spawner", manager: null, spawned: true, notices: 1 },
      { role: "primary", by: "@primary", manager: null, spawned: false, notices: 0 },
    ])("ack by $role survives restart and re-arms after a state write", async ({ by, manager, spawned, notices }) => {
      resetWatchdogReadAck(); // the real meta.json reader
      const repo = mkdtempSync(join(tmpdir(), "ib-watchdog-ack-"));
      try {
        const agentDir = join(repo, ".itsybitsy", "agents", "a1");
        mkdirSync(agentDir, { recursive: true });
        const a1: Agent = { ...agent("a1", "waiting", manager), repoPath: repo };
        const spawner = { ...agent("spawner", "running"), repoPath: join(repo, "spawner-repo") };
        if (spawned) a1.meta.spawned_by = { agent_id: spawner.id, repo_path: spawner.repoPath };
        writeFileSync(join(agentDir, "meta.json"), JSON.stringify({
          ...a1.meta,
          state: "waiting",
          ack: { state: "waiting", by, at: 1, ...(spawned ? { spawner_repo: spawner.repoPath } : {}) },
        }));
        const agents = [{ ...agent("mgr", "running"), repoPath: repo }, spawner, a1];

        await eligibleTick(agents, "a1");
        clearTrackers(); // a new watchdog process starts with a fresh tracker
        await eligibleTick(agents, "a1");
        expect(getTracker(a1.id).acked).toBe(true);
        expect(getTracker(a1.id).notifyCount).toBe(0);
        expect(sends("recently started waiting")).toBe(0);

        // waiting → running → waiting through the shared state writer, all
        // between two polls.
        await writeAgentState(agentDir, "running");
        await writeAgentState(agentDir, "waiting");
        await tick(agents); // sees the ack gone: new episode
        expect(getTracker(a1.id).acked).toBe(false);
        await eligibleTick(agents, "a1");
        expect(getTracker(a1.id).notifyCount).toBe(1);
        expect(sends("(reminder 1/5)")).toBe(notices);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  });

  describe("running handler (completionNotified clearing)", () => {
    test("clears completionNotified and completeCounter when transitioning from complete to running", async () => {
      const mgr = agent("mgr", "running");
      const w1 = agent("w1", "complete", "mgr");

      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
        await tick([mgr, w1]);
      }
      expect(getTracker("w1").completionNotified).toBe(true);

      const w1Running = agent("w1", "running", "mgr");
      await tick([mgr, w1Running]);
      expect(getTracker("w1").completionNotified).toBe(false);
      expect(getTracker("w1").completeCounter).toBe(0);
    });

    test("complete -> running -> complete sends two notifications", async () => {
      const mgr = agent("mgr", "running");

      const countCompleted = () =>
        spawnMock.calls.filter((c) => {
          const joined = c.args.join(" ");
          return joined.includes("send-keys") && joined.includes("recently completed");
        }).length;

      // First completion episode — needs the full delay to fire once.
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
        await tick([mgr, agent("w1", "complete", "mgr")]);
      }
      expect(countCompleted()).toBe(1);

      // Back to running clears the flag + counter.
      await tick([mgr, agent("w1", "running", "mgr")]);

      // Second completion episode — the reset counter means it must again wait
      // the full delay before the second fallback fires.
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) {
        await tick([mgr, agent("w1", "complete", "mgr")]);
      }
      expect(countCompleted()).toBe(2);
    });

    test("clears rateLimitBypassed flag on running", async () => {
      const a1 = agent("a1", "running");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      expect(tracker.rateLimitBypassed).toBe(false);
    });
  });

  describe("creating handler", () => {
    test("does NOT clear completionNotified", async () => {
      const a1 = agent("a1", "creating");
      const tracker = getTracker("a1");
      tracker.completionNotified = true;

      await tick([a1]);

      expect(tracker.completionNotified).toBe(true);
    });

    test("clears rateLimitBypassed flag", async () => {
      const a1 = agent("a1", "creating");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      expect(tracker.rateLimitBypassed).toBe(false);
    });
  });

  describe("compacting handler", () => {
    test("does NOT clear completionNotified", async () => {
      const a1 = agent("a1", "compacting");
      const tracker = getTracker("a1");
      tracker.completionNotified = true;

      await tick([a1]);

      expect(tracker.completionNotified).toBe(true);
    });

    test("clears rateLimitBypassed flag", async () => {
      const a1 = agent("a1", "compacting");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      expect(tracker.rateLimitBypassed).toBe(false);
    });

    test("sends three Escape keys as separate send-keys calls when compacting is detected within 10s of restart", async () => {
      const now = 1_000_000;
      setWatchdogNow(() => now);
      // Stub the per-agent sleep so the inter-Escape settle gaps don't slow the
      // test. The compact-cancel sends each Escape as its OWN send-keys call
      // with a gap between them (see COMPACT_CANCEL_ESCAPE_GAP_MS): bursting all
      // three ESC bytes in one call gets them coalesced by the TUI's escape
      // disambiguation timeout, leaving `/compact` in the input box.
      const sleepCalls: number[] = [];
      setPerAgentSleep(async (ms) => { sleepCalls.push(ms); });
      const tempRepo = join(tmpdir(), `watchdog-restart-compact-${process.pid}-${Date.now()}`);
      const agentDir = join(tempRepo, ".itsybitsy", "agents", "a1");
      mkdirSync(agentDir, { recursive: true });
      await Bun.write(join(agentDir, "meta.transient.json"), JSON.stringify({
        tmux_compacting: true,
        tmux_rate_limited: false,
        tmux_api_error: false,
        tmux_api_terms: false,
        tmux_api_safeguard: false,
        has_background_tasks: false,
        updated_at_ms: now,
        watchdog_pid: process.pid,
        last_restarted_at_ms: now - 9_000,
        restart_compact_escape_sent_at_ms: null,
      }));

      const a1 = { ...agent("a1", "compacting"), repoPath: tempRepo };
      try {
        await tick([a1]);

        // Three DISTINCT send-keys calls, each carrying exactly one Escape.
        const escapeCalls = spawnMock.calls.filter((c) =>
          c.args[0] === "tmux" &&
          c.args[1] === "send-keys" &&
          c.args.filter((arg) => arg === "Escape").length === 1
        );
        expect(escapeCalls.length).toBe(3);
        // No call should batch multiple Escapes together.
        expect(spawnMock.calls.some((c) =>
          c.args.filter((arg) => arg === "Escape").length > 1
        )).toBe(false);
        // A settle gap ran between the 2nd and 3rd Escape (2 gaps for 3 keys),
        // each equal to the configured COMPACT_CANCEL_ESCAPE_GAP_MS.
        expect(sleepCalls.length).toBe(2);
        expect(sleepCalls.every((ms) => ms === COMPACT_CANCEL_ESCAPE_GAP_MS)).toBe(true);

        const transient = await Bun.file(join(agentDir, "meta.transient.json")).json();
        expect(transient.restart_compact_escape_sent_at_ms).toBe(now);
      } finally {
        resetPerAgentSleep();
      }
    });

    test("does not send Escape keys when compacting is detected after restart window", async () => {
      const now = 1_000_000;
      setWatchdogNow(() => now);
      const tempRepo = join(tmpdir(), `watchdog-late-compact-${process.pid}-${Date.now()}`);
      const agentDir = join(tempRepo, ".itsybitsy", "agents", "a1");
      mkdirSync(agentDir, { recursive: true });
      await Bun.write(join(agentDir, "meta.transient.json"), JSON.stringify({
        tmux_compacting: true,
        tmux_rate_limited: false,
        tmux_api_error: false,
        tmux_api_terms: false,
        tmux_api_safeguard: false,
        has_background_tasks: false,
        updated_at_ms: now,
        watchdog_pid: process.pid,
        last_restarted_at_ms: now - 10_001,
        restart_compact_escape_sent_at_ms: null,
      }));

      const a1 = { ...agent("a1", "compacting"), repoPath: tempRepo };
      await tick([a1]);

      expect(spawnMock.calls.some((c) => c.args.includes("Escape"))).toBe(false);
    });
  });

  describe("rate_limited handler", () => {
    test("sends Enter to tmux on first detection with retry loop", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      // After first Enter, still rate limited; after second, resolved
      let captureCount = 0;
      setWatchdogCaptureTmux(async () => {
        captureCount++;
        if (captureCount === 1) return "rate_limit_error: usage limit reached";
        return "running some task (Esc to interrupt)";
      });

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);

      const enterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      );
      // Should have sent Enter twice (first attempt still rate limited, second resolves)
      expect(enterCalls.length).toBe(2);
      expect(getTracker("a1").rateLimitBypassed).toBe(true);
    });

    test("retries up to 3 times if still rate limited", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      // Always return rate limited
      setWatchdogCaptureTmux(async () => "rate_limit_error: usage limit reached");

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);

      const enterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      );
      expect(enterCalls.length).toBe(RATE_LIMIT_MAX_RETRIES);
      expect(getTracker("a1").rateLimitBypassed).toBe(true);
    });

    test("breaks retry loop early when state clears", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      // First capture: resolved immediately
      setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);

      const enterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      );
      // Only 1 Enter — first attempt resolved it
      expect(enterCalls.length).toBe(1);
      expect(getTracker("a1").rateLimitBypassed).toBe(true);
    });

    test("waits 2s between retry attempts", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      const sleepCalls: number[] = [];
      setWatchdogSleep(async (ms) => { sleepCalls.push(ms); });
      setWatchdogCaptureTmux(async () => "rate_limit_error: usage limit reached");

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);

      expect(sleepCalls.length).toBe(RATE_LIMIT_MAX_RETRIES);
      for (const ms of sleepCalls) {
        expect(ms).toBe(RATE_LIMIT_RETRY_DELAY_MS);
      }
    });

    test("does not re-send Enter on subsequent ticks", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);
      const firstEnterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      ).length;

      await tick([a1]);
      const secondEnterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      ).length;

      expect(secondEnterCalls).toBe(firstEnterCalls);
    });

    test("nudges agent when usage drops below 5% threshold", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 3, weeklyPct: 30, sessionReset: "now", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

      let now = 1_000_000;
      setWatchdogNow(() => now);

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);
      now += RATE_LIMIT_NUDGE_BACKOFF_MS[0]!;
      await tick([a1]);

      const nudgeCalls = spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("Usage has refreshed");
      });
      expect(nudgeCalls.length).toBeGreaterThan(0);
      expect(getTracker("a1").rateLimitBypassed).toBe(false);
    });

    test("does not nudge when usage is still high", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 50, weeklyPct: 30, sessionReset: "1h", weeklyReset: "2d" }, error: false }));

      const a1 = agent("a1", "rate_limited");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      const nudgeCalls = spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("Usage has refreshed");
      });
      expect(nudgeCalls.length).toBe(0);
    });

    describe("recovery reads both windows", () => {
      const BASE_MS = 1_800_000_000_000;
      const BASE_S = BASE_MS / 1000;
      // Far enough ahead that a live window outlasts every clock advance below.
      const live = (pct: number) => ({ used_percentage: pct, resets_at: BASE_S + 30 * 86_400 });
      const ended = (pct: number) => ({ used_percentage: pct, resets_at: BASE_S - 60 });

      let now: number;

      beforeEach(() => {
        now = BASE_MS;
        setWatchdogNow(() => now);
        setWatchdogSleep(async () => {});
        setWatchdogCaptureTmux(async () => "idle");
        // The dialog bypass already ran, as it has by the time usage matters.
        getTracker("a1").rateLimitBypassed = true;
      });

      const nudges = () => spawnMock.calls
        .map((c) => c.args.join(" "))
        .filter((joined) => joined.includes("send-keys") && joined.includes("Usage has refreshed"));

      /** Move the clock, then tick with the reading the watchdog gets for these windows. */
      async function tickWith(windows: ClaudeRateLimits, afterMs = 0): Promise<void> {
        now += afterMs;
        const data = claudeUsageFromRecord({ updatedAt: BASE_S, ...windows }, new Date(now));
        setWatchdogFetchUsage(async () => ({ data, error: false }));
        await tick([agent("a1", "rate_limited")]);
      }

      const neverNudged: Array<[string, ClaudeRateLimits]> = [
        ["weekly full, no 5-hour window", { seven_day: live(100) }],
        ["weekly full, 5-hour window from before a plan change has ended", { five_hour: ended(1), seven_day: live(100) }],
        ["weekly full, 5-hour window nearly empty", { five_hour: live(3), seven_day: live(100) }],
        ["5-hour window full, weekly has room", { five_hour: live(100), seven_day: live(30) }],
        ["5-hour window partly used, no reset seen", { five_hour: live(50), seven_day: live(30) }],
        ["no windows at all", {}],
      ];

      test.each(neverNudged)("no nudge over hours: %s", async (_name, windows) => {
        await tickWith(windows);
        await tickWith(windows, 3_600_000);
        await tickWith(windows, 3_600_000);

        expect(nudges()).toEqual([]);
        expect(getTracker("a1").rateLimitBypassed).toBe(true);
      });

      const resets: Array<[string, ClaudeRateLimits, ClaudeRateLimits, string]> = [
        ["weekly limit, no 5-hour window", { seven_day: live(100) }, { seven_day: ended(100) }, "(weekly 0%)"],
        ["weekly limit, old 5-hour window has ended", { five_hour: ended(1), seven_day: live(100) }, { five_hour: ended(1), seven_day: ended(100) }, "(weekly 0%)"],
        ["weekly limit, 5-hour window half used", { five_hour: live(50), seven_day: live(100) }, { five_hour: live(50), seven_day: ended(100) }, "(session 50%, weekly 0%)"],
        ["5-hour limit, weekly has room", { five_hour: live(100), seven_day: live(30) }, { five_hour: ended(100), seven_day: live(30) }, "(weekly 30%)"],
        ["5-hour limit, weekly nearly full", { five_hour: live(100), seven_day: live(99) }, { five_hour: ended(100), seven_day: live(99) }, "(weekly 99%)"],
        ["last reading before the stop was below 100", { seven_day: live(97) }, { seven_day: ended(97) }, "(weekly 0%)"],
      ];

      test.each(resets)("nudges as soon as a window resets: %s", async (_name, before, after, expectedText) => {
        await tickWith(before);
        expect(nudges()).toEqual([]);

        await tickWith(after, 5_000);

        expect(nudges().length).toBe(1);
        expect(nudges()[0]).toContain(`Usage has refreshed ${expectedText}`);
        expect(getTracker("a1").rateLimitBypassed).toBe(false);
      });

      test("a reset does not nudge while the other window is still full", async () => {
        await tickWith({ five_hour: live(100), seven_day: live(100) });
        await tickWith({ five_hour: ended(100), seven_day: live(100) }, 5_000);
        expect(nudges()).toEqual([]);

        await tickWith({ five_hour: ended(100), seven_day: ended(100) }, 5_000);
        expect(nudges().length).toBe(1);
      });

      test("a weekly reset does not nudge during an active 5-hour stop", async () => {
        await tickWith({ five_hour: live(100), seven_day: live(100) });
        await tickWith({ five_hour: live(100), seven_day: ended(100) }, 5_000);
        expect(nudges()).toEqual([]);
      });

      // Other agents on the account can raise a reading after the stop.
      const risesThenResets: Array<[string, ClaudeRateLimits[], string]> = [
        ["session", [
          { five_hour: live(0), seven_day: live(30) },
          { five_hour: live(60), seven_day: live(30) },
          { five_hour: ended(60), seven_day: live(30) },
        ], "(weekly 30%)"],
        ["weekly", [
          { seven_day: live(0) },
          { seven_day: live(60) },
          { seven_day: ended(60) },
        ], "(weekly 0%)"],
      ];

      test.each(risesThenResets)("a %s reading that rose during the episode still shows its reset", async (_name, steps, expectedText) => {
        await tickWith(steps[0]!);
        await tickWith(steps[1]!, 5_000);
        expect(nudges()).toEqual([]);

        await tickWith(steps[2]!, 5_000);

        expect(nudges().length).toBe(1);
        expect(nudges()[0]).toContain(`Usage has refreshed ${expectedText}`);
      });

      const usageRecordDir = (id: string) => agentOutboxDir({ id, meta: null });

      test("a manual weekly reset nudges once a newer record reports the drop", async () => {
        // Real records under the test home. Idle agents keep the reading from
        // before the user reset the weekly limit (same resets_at); a newer
        // record reports the drop. The combined reading has to fall, or the
        // stopped agent is never nudged.
        const recordIds = ["rl-idle-a", "rl-idle-b", "rl-fresh"];
        setWatchdogFetchUsage(() => readClaudeUsage(new Date(now)));
        try {
          await recordClaudeRateLimits(usageRecordDir("rl-idle-a"), { seven_day: live(96) }, now - 1_200_000);
          await recordClaudeRateLimits(usageRecordDir("rl-idle-b"), { seven_day: live(100) }, now - 600_000);
          await tick([agent("a1", "rate_limited")]);
          expect(nudges()).toEqual([]);

          now += 5_000;
          await recordClaudeRateLimits(usageRecordDir("rl-fresh"), { seven_day: live(20) }, now);
          await tick([agent("a1", "rate_limited")]);

          expect(nudges().length).toBe(1);
          expect(nudges()[0]).toContain("Usage has refreshed (weekly 20%)");
        } finally {
          for (const id of recordIds) rmSync(usageRecordDir(id), { recursive: true, force: true });
        }
      });

      const jitter: Array<[string, (pct: number) => ClaudeRateLimits]> = [
        ["session", (pct) => ({ five_hour: live(pct), seven_day: live(30) })],
        ["weekly", (pct) => ({ seven_day: live(pct) })],
      ];

      test.each(jitter)("a newer %s record a point lower is not a reset", async (_name, windows) => {
        // Real records under the test home. Sessions can write adjacent values
        // out of order, so the combined (newest) reading can dip a point with
        // no reset. That dip must not nudge outside the backoff schedule.
        const recordIds = ["rl-earlier", "rl-later"];
        setWatchdogFetchUsage(() => readClaudeUsage(new Date(now)));
        try {
          await recordClaudeRateLimits(usageRecordDir("rl-earlier"), windows(60), now - 600_000);
          await tick([agent("a1", "rate_limited")]);
          expect(nudges()).toEqual([]);

          now += 5_000;
          await recordClaudeRateLimits(usageRecordDir("rl-later"), windows(59), now);
          await tick([agent("a1", "rate_limited")]);

          expect(nudges()).toEqual([]);
        } finally {
          for (const id of recordIds) rmSync(usageRecordDir(id), { recursive: true, force: true });
        }
      });

      test("one reset nudges once, then the agent is on the backoff schedule", async () => {
        const after = { five_hour: ended(100), seven_day: live(30) };
        await tickWith({ five_hour: live(100), seven_day: live(30) });
        await tickWith(after, 5_000);
        expect(nudges().length).toBe(1);

        await tickWith(after, 5_000);
        expect(nudges().length).toBe(1);

        await tickWith(after, RATE_LIMIT_NUDGE_BACKOFF_MS[1]! - 5_000);
        expect(nudges().length).toBe(2);
      });

      const unexplained: Array<[string, ClaudeRateLimits, string]> = [
        ["no 5-hour window, weekly has room", { seven_day: live(30) }, "(weekly 30%)"],
        ["5-hour window from before a plan change has ended", { five_hour: ended(1), seven_day: live(18) }, "(weekly 18%)"],
        ["5-hour window nearly empty", { five_hour: live(3), seven_day: live(30) }, "(session 3%, weekly 30%)"],
      ];

      test.each(unexplained)("backs off when the reading does not explain the stop: %s", async (_name, windows, expectedText) => {
        await tickWith(windows);
        expect(nudges()).toEqual([]);

        // Walk the schedule, then two gaps past its end to see that it stays hourly.
        const lastGap = RATE_LIMIT_NUDGE_BACKOFF_MS[RATE_LIMIT_NUDGE_BACKOFF_MS.length - 1]!;
        const gaps = [...RATE_LIMIT_NUDGE_BACKOFF_MS, lastGap, lastGap];
        for (const [index, gap] of gaps.entries()) {
          await tickWith(windows, gap - 1);
          expect(nudges().length).toBe(index);

          await tickWith(windows, 1);
          expect(nudges().length).toBe(index + 1);
          expect(nudges()[index]).toContain(`Usage has refreshed ${expectedText}`);
        }
      });

      test("a tick outside rate_limited right after a nudge does not undo the backoff", async () => {
        const windows = { seven_day: live(30) };
        await tickWith(windows);
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[0]!);
        expect(nudges().length).toBe(1);

        now += 5_000;
        await tick([agent("a1", "running")]);
        expect(getTracker("a1").rateLimitNudges).toBe(1);

        // The second gap counts from the nudge, and the first gap does not return.
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[1]! - 5_001);
        expect(nudges().length).toBe(1);
        await tickWith(windows, 1);
        expect(nudges().length).toBe(2);
      });

      test("staying outside rate_limited until the next nudge is due starts the schedule over", async () => {
        const windows = { seven_day: live(30) };
        await tickWith(windows);
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[0]!);
        expect(nudges().length).toBe(1);

        now += RATE_LIMIT_NUDGE_BACKOFF_MS[1]!;
        await tick([agent("a1", "running")]);
        expect(getTracker("a1").rateLimitNudges).toBe(0);

        // A new episode waits the first gap, not whatever was left of the second.
        await tickWith(windows, 5_000);
        expect(nudges().length).toBe(1);
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[0]!);
        expect(nudges().length).toBe(2);
      });

      const highThenLower: Array<[string, ClaudeRateLimits, ClaudeRateLimits]> = [
        ["session", { five_hour: live(50), seven_day: live(30) }, { five_hour: live(20), seven_day: live(30) }],
        ["weekly", { seven_day: live(50) }, { seven_day: live(20) }],
      ];

      test.each(highThenLower)("a %s high from before leaving rate_limited does not read as a reset later", async (_name, before, after) => {
        await tickWith(before);
        now += 5_000;
        await tick([agent("a1", "running")]);

        await tickWith(after, 5_000);

        expect(nudges()).toEqual([]);
      });

      test("limit text that comes and goes does not add up to a first nudge", async () => {
        const windows = { seven_day: live(30) };
        await tickWith(windows);
        now += 10_000;
        await tick([agent("a1", "running")]);

        // Back in the state past the first gap from the first match, but only just.
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[0]! - 5_000);
        expect(nudges()).toEqual([]);

        // A full first gap without a break nudges.
        await tickWith(windows, RATE_LIMIT_NUDGE_BACKOFF_MS[0]! - 1);
        expect(nudges()).toEqual([]);
        await tickWith(windows, 1);
        expect(nudges().length).toBe(1);
      });

      test("the bypass loop keeps trying while the pane shows a named limit banner", async () => {
        setWatchdogCaptureTmux(async () => "  ⎿  You've hit your weekly limit · resets 7am (America/Chicago)");
        getTracker("a1").rateLimitBypassed = false;

        await tickWith({ seven_day: live(100) });

        const enters = spawnMock.calls.filter((c) =>
          c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
        );
        expect(enters.length).toBe(RATE_LIMIT_MAX_RETRIES);
      });
    });

    test("handles null usage gracefully", async () => {
      setWatchdogFetchUsage(async () => ({ data: null, error: true }));

      const a1 = agent("a1", "rate_limited");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      const nudgeCalls = spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("Usage has refreshed");
      });
      expect(nudgeCalls.length).toBe(0);
    });

    test("does not nudge on a stale usage reading (error: true)", async () => {
      // A reading flagged error:true is not a live reading, so its low
      // percentage must not trigger the "refreshed" nudge. readClaudeUsage
      // never flags one today; this keeps the handler's gate honest.
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 3, weeklyPct: 30, sessionReset: "now", weeklyReset: "2d" }, error: true }));

      const a1 = agent("a1", "rate_limited");
      const tracker = getTracker("a1");
      tracker.rateLimitBypassed = true;

      await tick([a1]);

      const nudgeCalls = spawnMock.calls.filter((c) => {
        const joined = c.args.join(" ");
        return joined.includes("send-keys") && joined.includes("Usage has refreshed");
      });
      expect(nudgeCalls.length).toBe(0);
      // Bypass flag stays set: the episode is not over until a live reading says so
      expect(tracker.rateLimitBypassed).toBe(true);
    });

    test("resets wait counters", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

      const a1 = agent("a1", "rate_limited");
      const tracker = getTracker("a1");
      tracker.waitCounter = 10;
      tracker.notifyInterval = INITIAL_NOTIFY_TICKS * 8;

      await tick([a1]);

      expect(tracker.waitCounter).toBe(0);
      expect(tracker.notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
    });

    // captureTmuxOutput now passes tmux -J, so the bypass loop's parseState()
    // sees UNWRAPPED logical lines. The classify path must behave identically
    // whether a marker is a wide single line or physically wrapped.
    test("bypass loop classifies -J logical-line captures correctly", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 80, weeklyPct: 50, sessionReset: "1h", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      let captureCount = 0;
      // Both banners are single wide logical lines (as -J returns them). The
      // first is still rate-limited → retry; the second is a running interrupt
      // marker → the loop breaks.
      setWatchdogCaptureTmux(async () => {
        captureCount++;
        if (captureCount === 1) {
          return "You've hit your limit for the 5-hour window; your limit will reset at 3pm — run /upgrade to increase your usage limit and keep going";
        }
        return "Editing the project file across many modules and rebuilding the whole workspace right now (Esc to interrupt)";
      });

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);

      const enterCalls = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") && c.args.includes("Enter") && c.args.includes("=tmux-a1:")
      );
      // First wide banner still rate-limited, second wide line resolves → 2 Enters.
      expect(enterCalls.length).toBe(2);
      expect(getTracker("a1").rateLimitBypassed).toBe(true);
    });
  });

  describe("api_error handler", () => {
    /** Count "please retry" send-keys -l calls in spawnMock.
     *  sendMessage prepends `[sent by watchdog]: ` (see WATCHDOG_SENTINEL),
     *  so we substring-match instead of exact-match. */
    function countRetryCalls(): number {
      return spawnMock.calls.filter((c) => {
        if (!c.args.includes("send-keys") || !c.args.includes("-l")) return false;
        return c.args.some((a: unknown) => typeof a === "string" && a.includes("please retry"));
      }).length;
    }

    /** Stage a transient-error tmux output so the first-tick variant capture
     *  classifies the episode as a non-rate-limited api_error. */
    function stageTransientErrorOutput(): void {
      setWatchdogCaptureTmux(async () => "  ⎿  API Error: Stream idle timeout");
    }

    /** Stage the server-side rate-limited variant output. */
    function stageRateLimitedOutput(): void {
      setWatchdogCaptureTmux(async () =>
        "  ⎿  API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited"
      );
    }

    /** Indexed read from the readonly backoff schedule. The schedule is a
     *  fixed-length literal at the source, so any in-range index returns a
     *  defined value — the `as number` just sheds noUncheckedIndexedAccess
     *  noise in the tests. */
    function backoff(i: number): number {
      return API_ERROR_BACKOFF_MS[i] as number;
    }

    test("first detection is a no-op (deferred by backoff schedule)", async () => {
      stageTransientErrorOutput();
      setWatchdogNow(() => 1_000_000);
      const a1 = agent("a1", "api_error");

      await tick([a1]);

      expect(countRetryCalls()).toBe(0);
      const tracker = getTracker("a1");
      expect(tracker.apiErrorRetries).toBe(0);
      expect(tracker.apiErrorLastAtMs).toBe(1_000_000);
      expect(tracker.apiErrorRateLimited).toBe(false);
    });

    test("non-rate-limited variant: first nudge fires after 1s", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // 999ms in — still no nudge
      now += backoff(0) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // Reach 1s — first nudge fires
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);
      expect(getTracker("a1").apiErrorRetries).toBe(1);
    });

    test("second tick within retry interval is a no-op", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // Advance past index-0 (1s) — first nudge fires.
      now += backoff(0);
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);

      // Advance less than the next backoff step (index 1 = 2s) — no-op.
      now += backoff(1) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);
      expect(getTracker("a1").apiErrorRetries).toBe(1);
    });

    test("tick after retry interval sends another 'please retry'", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // After 1s: first nudge.
      now += backoff(0);
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);

      // After 2s more: second nudge.
      now += backoff(1);
      await tick([a1]);
      expect(countRetryCalls()).toBe(2);
      expect(getTracker("a1").apiErrorRetries).toBe(2);
    });

    test("schedule walks 1s -> 2s -> 5s -> 10s -> 20s -> 40s -> 80s -> 160s -> 300s", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // Walk each backoff step in the schedule.
      for (let i = 0; i < API_ERROR_BACKOFF_MS.length; i++) {
        const delay = backoff(i);
        // One short of the required delay: still no new nudge.
        now += delay - 1;
        await tick([a1]);
        expect(countRetryCalls()).toBe(i);
        // Cross the threshold: next nudge fires.
        now += 1;
        await tick([a1]);
        expect(countRetryCalls()).toBe(i + 1);
      }

      expect(getTracker("a1").apiErrorRetries).toBe(API_ERROR_BACKOFF_MS.length);
    });

    test("schedule caps at 300s for retries beyond the last index", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);

      // Walk through the full schedule.
      for (let i = 0; i < API_ERROR_BACKOFF_MS.length; i++) {
        now += backoff(i);
        await tick([a1]);
      }
      expect(countRetryCalls()).toBe(API_ERROR_BACKOFF_MS.length);

      // Beyond the last index, the cap (300s) should still gate.
      const cap = backoff(API_ERROR_BACKOFF_MS.length - 1);
      now += cap - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(API_ERROR_BACKOFF_MS.length);
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(API_ERROR_BACKOFF_MS.length + 1);
    });

    test("MAX_RETRIES caps further sends", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);

      // Walk the schedule (with cap) to fire MAX_RETRIES nudges.
      for (let i = 0; i < API_ERROR_MAX_RETRIES; i++) {
        const delayIndex = Math.min(i, API_ERROR_BACKOFF_MS.length - 1);
        now += backoff(delayIndex);
        await tick([a1]);
      }
      expect(countRetryCalls()).toBe(API_ERROR_MAX_RETRIES);

      // Further ticks should NOT send any more "please retry"s.
      const cap = backoff(API_ERROR_BACKOFF_MS.length - 1);
      for (let i = 0; i < 3; i++) {
        now += cap;
        await tick([a1]);
      }
      expect(countRetryCalls()).toBe(API_ERROR_MAX_RETRIES);
      expect(getTracker("a1").apiErrorRetries).toBe(API_ERROR_MAX_RETRIES);
    });

    test("transitioning to running resets the counter", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      // Advance past 1s, fire first nudge.
      now += backoff(0);
      await tick([a1]);
      expect(getTracker("a1").apiErrorRetries).toBe(1);

      // Move to running — counter resets.
      now += backoff(1);
      await tick([agent("a1", "running")]);
      expect(getTracker("a1").apiErrorRetries).toBe(0);
      expect(getTracker("a1").apiErrorLastAtMs).toBe(0);
      expect(getTracker("a1").apiErrorRateLimited).toBe(false);

      // Back into api_error — fresh episode: first tick is a no-op
      // (variant capture), and the first nudge waits a full 1s again.
      now += backoff(0);
      await tick([a1]);
      expect(getTracker("a1").apiErrorRetries).toBe(0);
      expect(countRetryCalls()).toBe(1);
      now += backoff(0);
      await tick([a1]);
      expect(getTracker("a1").apiErrorRetries).toBe(1);
      expect(countRetryCalls()).toBe(2);
    });

    test("transitioning to waiting also resets the counter", async () => {
      stageTransientErrorOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      // Fire first nudge so we have non-zero counters to reset.
      now += backoff(0);
      await tick([a1]);
      expect(getTracker("a1").apiErrorRetries).toBe(1);

      // Any non-api_error state (here: waiting) should clear the slate.
      now += backoff(1);
      await tick([agent("a1", "waiting")]);
      expect(getTracker("a1").apiErrorRetries).toBe(0);
      expect(getTracker("a1").apiErrorLastAtMs).toBe(0);
      expect(getTracker("a1").apiErrorRateLimited).toBe(false);
    });

    test("rate-limited variant: first tick records apiErrorRateLimited=true", async () => {
      stageRateLimitedOutput();
      setWatchdogNow(() => 1_000_000);
      const a1 = agent("a1", "api_error");

      await tick([a1]);

      expect(countRetryCalls()).toBe(0);
      const tracker = getTracker("a1");
      expect(tracker.apiErrorRateLimited).toBe(true);
      expect(tracker.apiErrorLastAtMs).toBe(1_000_000);
    });

    test("rate-limited variant: first nudge waits 5s (skips 1s and 2s)", async () => {
      stageRateLimitedOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture, no nudge.
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // 4999ms in — still no nudge.
      now += backoff(API_ERROR_RATE_LIMITED_START_INDEX) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // Reach 5000ms total — first nudge fires.
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);
    });

    test("rate-limited variant: subsequent retries continue from index 3 (10s) onward", async () => {
      stageRateLimitedOutput();
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture.
      await tick([a1]);

      // First nudge after 5s (index 2).
      now += backoff(API_ERROR_RATE_LIMITED_START_INDEX);
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);

      // Next nudge should require index 3 = 10s.
      now += backoff(API_ERROR_RATE_LIMITED_START_INDEX + 1) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(2);

      // Next nudge should require index 4 = 20s.
      now += backoff(API_ERROR_RATE_LIMITED_START_INDEX + 2) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(2);
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(3);
    });

    test("first-tick capture returning null falls back to non-rate-limited schedule (1s)", async () => {
      // If the variant-capture tmux read fails (returns null) on the first
      // tick of an episode, the handler must default `apiErrorRateLimited`
      // to false — the safe fallback that keeps the schedule aggressive
      // (1s start) rather than wrongly assuming an upstream throttle.
      setWatchdogCaptureTmux(async () => null);
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");

      // First tick: variant capture fails, no nudge.
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);
      const tracker = getTracker("a1");
      expect(tracker.apiErrorRateLimited).toBe(false);
      expect(tracker.apiErrorLastAtMs).toBe(1_000_000);

      // 999ms later: still no nudge — confirms the 1s gate is active.
      now += backoff(0) - 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(0);

      // Reach 1s — first nudge fires on the non-rate-limited schedule.
      now += 1;
      await tick([a1]);
      expect(countRetryCalls()).toBe(1);
    });
  });

  // =========================================================================
  // watchdog sentinel prefix — regression test for human-attribution bug.
  // The watchdog process runs with cwd = agent.repoPath (root repo, not a
  // worktree under .itsybitsy/agents/<id>/repo), so without WATCHDOG_SENTINEL
  // the new user-prefix branch in sendMessage would tag every watchdog nudge
  // as `[sent by user]`, making agents think the user typed "please retry"
  // when actually the watchdog injected it. The displayed prefix renders
  // without the leading `@` (see BARE_RENDERED_SENTINELS in ib-commands.ts)
  // so it cannot be misread as the routable `@<repo-name>` namespace.
  // =========================================================================

  describe("watchdog sentinel prefix", () => {
    test("WATCHDOG_SENTINEL is the literal @watchdog sentinel", () => {
      expect(WATCHDOG_SENTINEL).toBe("@watchdog");
    });

    test("notifyManager nudge carries [sent by watchdog]: prefix", async () => {
      const mgr = agent("mgr", "running");
      const worker = agent("w1", "waiting", "mgr");

      await notifyManager(worker, "hi", [mgr, worker]);

      const matching = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.includes("=tmux-mgr:") &&
        c.args.some((a: unknown) => typeof a === "string" && a.includes("[sent by watchdog]:"))
      );
      expect(matching.length).toBeGreaterThan(0);
    });

    test("api_error 'please retry' nudge carries [sent by watchdog]: prefix", async () => {
      // The api_error handler now defers the first nudge by API_ERROR_BACKOFF_MS[0]
      // (the variant capture happens on the first tick), so advance the clock
      // past that step before the second tick fires the nudge.
      setWatchdogCaptureTmux(async () => "  ⎿  API Error: Stream idle timeout");
      let now = 1_000_000;
      setWatchdogNow(() => now);
      const a1 = agent("a1", "api_error");
      await tick([a1]);
      now += (API_ERROR_BACKOFF_MS[0] as number);
      await tick([a1]);

      const matching = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: unknown) => typeof a === "string" && a === "[sent by watchdog]: please retry")
      );
      expect(matching.length).toBe(1);
    });

    test("rate-limit recovery nudge carries [sent by watchdog]: prefix", async () => {
      setWatchdogFetchUsage(async () => ({ data: { sessionPct: 3, weeklyPct: 30, sessionReset: "now", weeklyReset: "2d" }, error: false }));
      setWatchdogSleep(async () => {});
      setWatchdogCaptureTmux(async () => "running some task (Esc to interrupt)");

      let now = 1_000_000;
      setWatchdogNow(() => now);

      const a1 = agent("a1", "rate_limited");
      await tick([a1]);
      now += RATE_LIMIT_NUDGE_BACKOFF_MS[0]!;
      await tick([a1]);

      const matching = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: unknown) =>
          typeof a === "string" &&
          a.includes("[sent by watchdog]:") &&
          a.includes("Usage has refreshed")
        )
      );
      expect(matching.length).toBe(1);
    });

    test("displayed prefix has no leading @", async () => {
      // The displayed prefix must NOT begin `[sent by @watchdog]` — that
      // form is reserved for routable coordinator addresses (e.g. @system,
      // @<repo-name>). A regression here means the BARE_RENDERED_SENTINELS
      // allow-list in ib-commands.ts no longer covers @watchdog.
      const mgr = agent("mgr2", "running");
      const worker = agent("w2", "waiting", "mgr2");

      await notifyManager(worker, "hi", [mgr, worker]);

      const atPrefixed = spawnMock.calls.filter((c) =>
        c.args.includes("send-keys") &&
        c.args.includes("-l") &&
        c.args.some((a: unknown) => typeof a === "string" && a.includes("[sent by @watchdog]"))
      );
      expect(atPrefixed.length).toBe(0);
    });
  });

  describe("stopped handler", () => {
    test("resets counters via non-backoff reset", async () => {
      const a1 = agent("a1", "stopped");
      const tracker = getTracker("a1");
      tracker.waitCounter = 10;
      tracker.notifyInterval = INITIAL_NOTIFY_TICKS * 8;

      await tick([a1]);

      expect(tracker.waitCounter).toBe(0);
      expect(tracker.notifyInterval).toBe(INITIAL_NOTIFY_TICKS);
    });

    test("does not send any notifications", async () => {
      const a1 = agent("a1", "stopped");
      await tick([a1]);

      const sendKeysCalls = spawnMock.calls.filter((c) =>
        c.args.some((a: string) => typeof a === "string" && a.includes("send-keys"))
      );
      expect(sendKeysCalls.length).toBe(0);
    });
  });

  describe("api_safeguard handler", () => {
    // Terminal, no auto-retry — the handler is a no-op (surface to the user).
    // Exactly like api_terms/stopped: retrying just re-triggers the safeguard.
    test("sends no nudge/message (no send-keys)", async () => {
      const a1 = agent("a1", "api_safeguard");
      await tick([a1]);

      const sendKeysCalls = spawnMock.calls.filter((c) =>
        c.args.some((a: string) => typeof a === "string" && a.includes("send-keys"))
      );
      expect(sendKeysCalls.length).toBe(0);
    });
  });

  describe("unknown handler debug log", () => {
    test("saves debug log only on first transition to unknown", async () => {
      // saveUnknownDebugLog is called when previousState !== "unknown"
      // It silently handles missing tmux sessions, so no crash expected
      const a1 = agent("a1", "unknown");
      const tracker = getTracker("a1");

      // First tick: previousState is null, should trigger saveUnknownDebugLog
      await tick([a1]);
      expect(tracker.previousState).toBe("unknown");

      // Second tick: previousState is "unknown", should NOT trigger saveUnknownDebugLog
      await tick([a1]);
      expect(tracker.previousState).toBe("unknown");
    });

    test("does not throw for non-existent repoPath", async () => {
      const a1 = makeAgent({
        id: "nonexistent-agent",
        state: "unknown" as AgentState,
        repoPath: "/nonexistent/path",
      });

      // Should not throw — error is caught silently
      await tick([a1]);
    });
  });

  // =========================================================================
  // Full lifecycle integration tests
  // =========================================================================

  describe("lifecycle integration", () => {
    test("waiting accumulates across ticks then resets on running", async () => {
      const mgr = agent("mgr", "running");

      for (let i = 0; i < 3; i++) {
        await tick([mgr, agent("w1", "waiting", "mgr")]);
      }
      expect(getTracker("w1").waitCounter).toBe(3);

      await tick([mgr, agent("w1", "running", "mgr")]);
      expect(getTracker("w1").waitCounter).toBe(0);
      expect(getTracker("w1").notifyInterval).toBe(INITIAL_NOTIFY_TICKS);

      for (let i = 0; i < INITIAL_NOTIFY_TICKS - 1; i++) {
        await tick([mgr, agent("w1", "waiting", "mgr")]);
      }
      expect(getTracker("w1").waitCounter).toBe(INITIAL_NOTIFY_TICKS - 1);

      await tick([mgr, agent("w1", "waiting", "mgr")]);
      expect(getTracker("w1").waitCounter).toBe(0);
    });
  });

  // =========================================================================
  // Auto-compact integration
  // =========================================================================

  describe("auto-compact integration", () => {
    function mockConfig(threshold: number | undefined): ConfigResult {
      return {
        autoCompactThreshold: { value: threshold, source: threshold != null ? "user" : "default" },
      };
    }

    let compactCalls: Array<{ args: any[] }>;
    let currentTime: number;

    /**
     * Pre-create a tracker at the current simulated time, then advance time
     * past `COMPACT_CHECK_COOLDOWN_MS` so the next tick's cooldown gate is
     * satisfied. Without this, a freshly-created tracker has `lastCompactCheckMs`
     * stamped at "now" (see `createTracker()`), and the gate will block the
     * first check.
     */
    function seedTrackerAndAdvancePastCooldown(agentId: string): void {
      getTracker(agentId);
      currentTime += COMPACT_CHECK_COOLDOWN_MS;
    }

    beforeEach(() => {
      compactCalls = [];
      setCompactSpawnRunner((cmd) => {
        compactCalls.push({ args: [...cmd] });
        return { exited: Promise.resolve(0) };
      });
      currentTime = 100_000;
      setWatchdogNow(() => currentTime);
    });

    afterEach(() => {
      resetCompactSpawnRunner();
      resetUsageReader();
      resetWatchdogReadConfig();
      resetWatchdogNow();
    });

    test("sends /compact when usage exceeds threshold for running agent", async () => {
      if (AUTO_COMPACT_DISABLED) return; // EXPERIMENT (2026-05-09): kill switch on
      setUsageReader(async () => 85);
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);

      const compactSendKeys = compactCalls.filter((c) =>
        c.args.includes("/compact")
      );
      expect(compactSendKeys.length).toBe(1);
      expect(getTracker("a1").compactState.compactSent).toBe(true);
    });

    test("sends /compact when usage exceeds threshold for waiting agent", async () => {
      if (AUTO_COMPACT_DISABLED) return; // EXPERIMENT (2026-05-09): kill switch on
      setUsageReader(async () => 90);
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "waiting");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);

      const compactSendKeys = compactCalls.filter((c) =>
        c.args.includes("/compact")
      );
      expect(compactSendKeys.length).toBe(1);
    });

    test("does not send /compact when usage is below threshold", async () => {
      setUsageReader(async () => 50);
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);

      const compactSendKeys = compactCalls.filter((c) =>
        c.args.includes("/compact")
      );
      expect(compactSendKeys.length).toBe(0);
      expect(getTracker("a1").compactState.compactSent).toBe(false);
    });

    test("does not check when autoCompactThreshold is undefined", async () => {
      let usageChecked = false;
      setUsageReader(async () => {
        usageChecked = true;
        return 90;
      });
      setWatchdogReadConfig(async () => mockConfig(undefined));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);

      expect(usageChecked).toBe(false);
    });

    test("does not check for non-running/non-waiting states", async () => {
      let usageChecked = false;
      setUsageReader(async () => {
        usageChecked = true;
        return 90;
      });
      setWatchdogReadConfig(async () => mockConfig(80));

      for (const state of ["complete", "stopped", "creating", "compacting"] as const) {
        usageChecked = false;
        clearTrackers();
        const a1 = agent("a1", state);
        seedTrackerAndAdvancePastCooldown("a1");
        await tick([a1]);
        expect(usageChecked).toBe(false);
      }
    });

    test("fresh tracker does NOT pass compact-cooldown gate on its first check", async () => {
      if (AUTO_COMPACT_DISABLED) return; // EXPERIMENT (2026-05-09): kill switch on
      // Regression test: createTracker() must initialize lastCompactCheckMs to nowFn(),
      // not 0. Without this, a freshly-resumed agent (or any newly-tracked agent)
      // would receive /compact on the very first watchdog tick.
      let usageCheckCount = 0;
      setUsageReader(async () => {
        usageCheckCount++;
        return 90;
      });
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");

      // First tick — tracker is created at currentTime, gate is `now - now >= 60_000` (false)
      await tick([a1]);
      expect(usageCheckCount).toBe(0);
      expect(compactCalls.filter((c) => c.args.includes("/compact")).length).toBe(0);

      // Tick within cooldown — still must NOT check.
      currentTime += COMPACT_CHECK_COOLDOWN_MS - 1;
      await tick([a1]);
      expect(usageCheckCount).toBe(0);
      expect(compactCalls.filter((c) => c.args.includes("/compact")).length).toBe(0);

      // Tick after cooldown elapses — now the check fires.
      currentTime += 1;
      await tick([a1]);
      expect(usageCheckCount).toBe(1);
      expect(compactCalls.filter((c) => c.args.includes("/compact")).length).toBe(1);
    });

    test("respects per-agent cooldown — skips check within cooldown period", async () => {
      let usageCheckCount = 0;
      setUsageReader(async () => {
        usageCheckCount++;
        return 50;
      });
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      const tickStart = currentTime;
      await tick([a1]);
      expect(usageCheckCount).toBe(1);

      // Second tick 5s later — should be within cooldown
      currentTime = tickStart + 5_000;
      await tick([a1]);
      expect(usageCheckCount).toBe(1);

      // Third tick 60s after first — cooldown expired
      currentTime = tickStart + COMPACT_CHECK_COOLDOWN_MS;
      await tick([a1]);
      expect(usageCheckCount).toBe(2);
    });

    test("does not re-send /compact once compactSent is true", async () => {
      if (AUTO_COMPACT_DISABLED) return; // EXPERIMENT (2026-05-09): kill switch on
      setUsageReader(async () => 90);
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);
      expect(compactCalls.filter((c) => c.args.includes("/compact")).length).toBe(1);

      // Advance past cooldown
      currentTime += COMPACT_CHECK_COOLDOWN_MS;
      await tick([a1]);
      // checkAndCompact should not send again because compactSent is true
      expect(compactCalls.filter((c) => c.args.includes("/compact")).length).toBe(1);
    });

    test("resets compactSent when usage drops below threshold", async () => {
      let usagePct = 90;
      setUsageReader(async () => usagePct);
      setWatchdogReadConfig(async () => mockConfig(80));

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      await tick([a1]);
      expect(getTracker("a1").compactState.compactSent).toBe(true);

      // Usage drops
      usagePct = 50;
      currentTime += COMPACT_CHECK_COOLDOWN_MS;
      await tick([a1]);
      expect(getTracker("a1").compactState.compactSent).toBe(false);
    });

    test("COMPACT_CHECK_COOLDOWN_MS is 60 seconds", () => {
      expect(COMPACT_CHECK_COOLDOWN_MS).toBe(60_000);
    });

    test("tracker initializes with compactState and lastCompactCheckMs stamped to nowFn()", () => {
      // setWatchdogNow has been seeded by beforeEach to return `currentTime` (100_000).
      const tracker = createTracker();
      expect(tracker.compactState).toEqual({ compactSent: false });
      expect(tracker.lastCompactCheckMs).toBe(currentTime);
    });

    test("gracefully handles config read errors", async () => {
      setUsageReader(async () => 90);
      setWatchdogReadConfig(async () => {
        throw new Error("config read failed");
      });

      const a1 = agent("a1", "running");
      seedTrackerAndAdvancePastCooldown("a1");
      // Should not throw
      await tick([a1]);
      expect(compactCalls.length).toBe(0);
    });
  });
});

describe("auto-retire on completion (SPEC §21.3)", () => {
  const NOW_SEC = 1_900_000_000;
  /** A `complete` written this long ago has settled. */
  const SETTLED_AT = NOW_SEC - AUTO_RETIRE_SETTLE_SECONDS;
  const ATTEMPT = "[watchdog] auto-retire: state is complete and auto_retire is on — running ib retire w1 --force";

  let repo: string;
  let nowMs: number;
  let spawns: Array<{ argv: string[]; opts: Parameters<AutoRetireSpawn>[1] }>;
  let exitCode: number;
  let printed: string;

  beforeEach(() => {
    clearTrackers();
    repo = mkdtempSync(join(tmpdir(), "ib-watchdog-auto-retire-"));
    nowMs = NOW_SEC * 1000;
    spawns = [];
    exitCode = 0;
    printed = "";
    setWatchdogNow(() => nowMs);
    setWatchdogCaptureTmux(async () => "no shells");
    // Records the `ib retire` instead of starting it, and prints what a real
    // one would into the descriptor it was handed.
    setWatchdogAutoRetireSpawn((argv, opts) => {
      spawns.push({ argv: [...argv], opts });
      if (printed) writeSync(opts.stdout, printed);
      return { exited: Promise.resolve(exitCode) };
    });
  });

  afterEach(() => {
    clearTrackers();
    resetWatchdogNow();
    resetWatchdogCaptureTmux();
    resetWatchdogAutoRetireSpawn();
    rmSync(repo, { recursive: true, force: true });
  });

  const agentDirOf = (id: string) => join(repo, ".itsybitsy", "agents", id);

  /**
   * An agent in `repo` with no manager. Its meta.json on disk has `state` and
   * `disk`; the in-memory `agent.meta` (the watchdog's startup copy) never
   * carries `auto_retire`.
   */
  function onDisk(id: string, state: AgentState, disk: Record<string, unknown>): Agent {
    const a: Agent = { ...agent(id, state), repoPath: repo };
    mkdirSync(agentDirOf(id), { recursive: true });
    writeFileSync(join(agentDirOf(id), "meta.json"), JSON.stringify({
      ...a.meta,
      state,
      state_updated_at: SETTLED_AT,
      ...disk,
    }));
    return a;
  }

  function agentLog(id: string): string {
    const path = join(agentDirOf(id), "agent.log");
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
  }

  test("auto-retire leaves a completed agent available for its scheduled message", async () => {
    const w1 = onDisk("scheduled", "complete", { auto_retire: true });
    const dir = agentOutboxDir(w1);
    await enqueueOutbox(dir, { fromAgent: "", message: "check", raw: false, deliverAtMs: nowMs + 60_000 });
    await tick([w1]);
    expect(spawns).toHaveLength(0);
    nowMs += 60_000;
    await tick([w1]);
    expect(spawns).toHaveLength(0);
    rmSync(join(dir, OUTBOX_FILENAME));
    await tick([w1]);
    expect(spawns).toHaveLength(1);
  });

  test("complete with auto_retire runs `ib retire <id> --force` once, detached, from the agent's repo", async () => {
    const w1 = onDisk("w1", "complete", { auto_retire: true });
    expect(w1.meta.auto_retire).toBeUndefined();

    for (let i = 0; i < 3; i++) await tick([w1]);

    expect(spawns).toHaveLength(1);
    const { argv, opts } = spawns[0]!;
    expect(argv).toEqual(["ib", "retire", "w1", "--force"]);
    expect(opts.cwd).toBe(repo);
    expect(opts.detached).toBe(true);
    expect(opts.stdin).toBe("ignore");
    expect(opts.stderr).toBe(opts.stdout);
    expect(agentLog("w1")).toContain(ATTEMPT);
    expect(agentLog("w1")).not.toContain("auto-retire failed");
  });

  test.each([
    ["absent", {}],
    ["false", { auto_retire: false }],
    ["the string \"true\"", { auto_retire: "true" }],
  ])("complete with auto_retire %s retires nothing and completes as before", async (_label, disk) => {
    const w1 = onDisk("w1", "complete", disk);

    for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick([w1]);

    expect(spawns).toHaveLength(0);
    expect(getTracker("w1").completionNotified).toBe(true);
    expect(agentLog("w1")).not.toContain("auto-retire");
  });

  test.each(["waiting", "running"] as const)("%s with auto_retire retires nothing", async (state) => {
    const w1 = onDisk("w1", state, { auto_retire: true });

    for (let i = 0; i < 3; i++) await tick([w1]);

    expect(spawns).toHaveLength(0);
    expect(getTracker("w1").autoRetireAttemptedAt).toBeNull();
  });

  test("a complete younger than AUTO_RETIRE_SETTLE_SECONDS waits for a later tick", async () => {
    const w1 = onDisk("w1", "complete", { auto_retire: true, state_updated_at: SETTLED_AT + 1 });

    await tick([w1]);
    expect(spawns).toHaveLength(0);
    expect(getTracker("w1").autoRetireAttemptedAt).toBeNull();

    nowMs += 1000;
    await tick([w1]);
    expect(spawns).toHaveLength(1);
  });

  test("aborts while meta.json no longer says complete (the Stop hook reopened the agent)", async () => {
    // The tick resolved `complete`, but the file was rewritten to running since.
    const w1 = onDisk("w1", "running", { auto_retire: true });
    const resolvedComplete: Agent = { ...w1, state: "complete" };

    await tick([resolvedComplete]);
    expect(spawns).toHaveLength(0);
    expect(getTracker("w1").autoRetireAttemptedAt).toBeNull();
  });

  test("a failed retire is logged with its output and not retried on later complete ticks", async () => {
    exitCode = 1;
    printed = "Could not retire agent 'w1'\nWarning: could not remove agent directory\n";
    const w1 = onDisk("w1", "complete", { auto_retire: true });

    await tick([w1]);
    expect(spawns).toHaveLength(1);
    expect(agentLog("w1")).toContain(ATTEMPT);
    expect(agentLog("w1")).toContain(
      "[watchdog] auto-retire failed (exit 1) — leaving the agent as it is, no retry until it runs again: " +
      "Could not retire agent 'w1' Warning: could not remove agent directory",
    );

    for (let i = 1; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick([w1]);
    expect(spawns).toHaveLength(1);
    // The agent is left as it is: the normal complete handling carries on.
    expect(getTracker("w1").completionNotified).toBe(true);
  });

  test("a retire that cannot start is logged as such and not retried", async () => {
    setWatchdogAutoRetireSpawn((argv, opts) => {
      spawns.push({ argv: [...argv], opts });
      throw new Error("Executable not found in $PATH: \"ib\"");
    });
    const w1 = onDisk("w1", "complete", { auto_retire: true });

    await tick([w1]);
    await tick([w1]);

    expect(spawns).toHaveLength(1);
    expect(agentLog("w1")).toContain(
      "[watchdog] auto-retire failed (could not start) — leaving the agent as it is, no retry until it runs again: " +
      "Executable not found in $PATH: \"ib\"",
    );
  });

  test("after a failure, running again starts a new episode that retires again", async () => {
    exitCode = 1;
    await tick([onDisk("w1", "complete", { auto_retire: true })]);
    expect(spawns).toHaveLength(1);

    await tick([onDisk("w1", "running", { auto_retire: true })]);

    // The Stop hook's next `complete` write carries a new state_updated_at.
    exitCode = 0;
    nowMs += 10_000;
    await tick([onDisk("w1", "complete", { auto_retire: true, state_updated_at: SETTLED_AT + 10 })]);
    expect(spawns).toHaveLength(2);
  });

  test("after a failure, a new complete between two ticks (no running tick seen) retires again", async () => {
    // complete → running → complete all happened between two 5 s polls: the
    // watchdog sees only complete twice, but state_updated_at moved on.
    exitCode = 1;
    await tick([onDisk("w1", "complete", { auto_retire: true })]);
    expect(spawns).toHaveLength(1);

    nowMs += 10_000;
    await tick([onDisk("w1", "complete", { auto_retire: true })]);
    expect(spawns).toHaveLength(1);

    exitCode = 0;
    await tick([onDisk("w1", "complete", { auto_retire: true, state_updated_at: SETTLED_AT + 5 })]);
    expect(spawns).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Per-agent watchdog tests
// ---------------------------------------------------------------------------

describe("runPerAgentWatchdog", () => {
  let worktreeExists: boolean;
  let tmuxOutput: string | null;
  let pollCount: number;
  let currentTime: number;

  // Use a real Bun.sleep override by controlling when the loop exits
  // via worktreeExists and tmuxOutput

  beforeEach(() => {
    worktreeExists = true;
    tmuxOutput = "I HAVE COMPLETED THE GOAL"; // default: complete state
    pollCount = 0;
    currentTime = 1000000;

    setPerAgentExistsSync((_path: string) => worktreeExists);
    setPerAgentCaptureTmux(async (_session: string) => {
      pollCount++;
      return tmuxOutput;
    });
    // Default the visible re-capture to mirror the tick capture; accept-path
    // tests override it to model the live pane independently of history.
    setPerAgentVisibleCaptureTmux(async (_session: string) => tmuxOutput);
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
    setPerAgentReadMeta(async (_dir: string) => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: "agent-mgr",
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "999",
      },
    }));
    setWatchdogNow(() => currentTime);
    // No-op sleep for fast tests
    setPerAgentSleep(async () => {});
    // Stub sendMessage spawn runner to no-op
    setSendSpawnRunner(() => ({ stdout: "", exitCode: 0 }) as any);
    // No-op outbox drain — keeps the per-agent watchdog tests off the real FS
    // (default drainOutbox would touch /tmp/test). Per-drain assertions set
    // their own spy.
    setPerAgentDrain(async () => {});
    // No-op spawn-request broker — same reason: never touch the real FS.
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => {} });
    // Disable auto-compact
    setWatchdogReadConfig(async () => ({} as any));
    // Module-level snapshot cache survives across tests; clear so
    // notification-path handlers don't leak a populated cache forward.
    clearAllAgentsCache();
  });

  afterEach(() => {
    resetPerAgentExistsSync();
    resetPerAgentCaptureTmux();
    resetPerAgentVisibleCaptureTmux();
    resetPerAgentProbeTmuxSession();
    resetPerAgentProbeTmuxPane();
    resetPerAgentReadMeta();
    resetPerAgentSleep();
    resetWatchdogNow();
    resetSendSpawnRunner();
    resetWatchdogReadConfig();
    resetWatchdogSpawnRunner();
    resetPerAgentReadState();
    resetPerAgentDrain();
    resetPerAgentOutboxWatch();
    resetPerAgentSpawnBroker();
    clearAllAgentsCache();
  });

  test("a replacement watchdog drains a queue left locked by a dead owner", async () => {
    const repo = join(outboxHome, "repo");
    const target = makeAgent({ repoPath: repo, id: "review" });
    const dir = agentOutboxDir(target);
    await enqueueOutbox(dir, { message: "waiting for delivery", fromAgent: "@watchdog", raw: false });
    const lock = outboxLockPath(dir);
    await Bun.write(lock, "2147483647:1700000000:dead-owner");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);

    const typed: string[] = [];
    resetPerAgentDrain();
    setPerAgentReadMeta(async () => ({ meta: target.meta }));
    setPerAgentReadState(async () => "running");
    setPerAgentSleep(async () => { worktreeExists = false; });
    setSendSpawnRunner(cmd => {
      if (cmd.includes("-l")) typed.push(cmd.at(-1)!);
      return makeSpawnResult();
    });

    await runPerAgentWatchdog(target.id, repo);
    expect(typed).toEqual(["[sent by watchdog]: waiting for delivery"]);
    expect(await readOutbox(dir)).toEqual([]);
  });

  test.each([
    ["waiting", "Tests are running.\n\nWAITING", 0, "completed", "exited with code 0", false],
    ["waiting", "Tests are running.\n\nWAITING", 1, "failed", "exited with code 1", false],
    ["waiting", "Tests are running.\n\nWAITING", -1, "failed", "finished without an exit status", false],
    ["waiting", "Tests are running.", 0, "completed", "exited with code 0", false],
    ["complete", "Tests are running.\n\nI HAVE COMPLETED THE GOAL", 0, "completed", "exited with code 0", false],
    ["complete", "Tests are running.\n\nI HAVE COMPLETED THE GOAL", 0, "completed", "exited with code 0", true],
  ])("wakes a %s Codex agent once after %j and shell status %d (%s, %s, auto-retire %j)", async (state, lastMessage, exitCode, status, outcome, autoRetire) => {
    const id = `codex-shell-wakeup-${crypto.randomUUID()}`;
    const repo = join(outboxHome, id);
    const target = makeAgent({ repoPath: repo, id });
    const agentDir = join(repo, ".itsybitsy", "agents", target.id);
    const checkout = join(agentDir, "repo");
    const sessionId = "01a25d0f-2ff7-7200-800e-3731073b8edb";
    const earlierTurnId = "01a268d5-c913-76f3-9cdd-f9bea7b5babb";
    const turnId = "01a268d5-c913-76f3-9cdd-f9bea7b5bacc";
    const transcript = join(outboxHome, ".codex", "sessions", "2026", "12", "09", `rollout-2026-12-09T17-06-46-${sessionId}.jsonl`);
    currentTime = Date.now();
    Object.assign(target.meta, {
      model: "codex:gpt-6.2-sol",
      state,
      state_updated_at: Math.floor(currentTime / 1000),
      claude_pid: "1999",
      claude_pid_epoch: Math.floor(currentTime / 1000) - 60,
      transcript: { sessionId, path: transcript },
      auto_retire: autoRetire,
    });
    mkdirSync(checkout, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify(target.meta));

    const record = (type: string, payload: object, offsetMs = 0) =>
      JSON.stringify({ timestamp: new Date(currentTime + offsetMs).toISOString(), type, payload }) + "\n";
    const commandExit = (processId: string, code: number, commandStatus: string, offsetMs: number) => record("event_msg", {
      type: "item_completed", turn_id: earlierTurnId,
      item: { type: "CommandExecution", source: "unified_exec_startup",
        status: commandStatus, process_id: processId, exit_code: code },
    }, offsetMs);
    const idleRollout = record("session_meta", { id: sessionId, cwd: checkout }) +
      record("event_msg", { type: "task_complete", turn_id: earlierTurnId, last_agent_message: "WAITING" }, -15_000) +
      record("event_msg", { type: "task_started", turn_id: turnId }, -5_000) +
      commandExit("66699", 0, "completed", -100) +
      record("event_msg", { type: "task_complete", turn_id: turnId, last_agent_message: lastMessage });
    const firstExitRollout = idleRollout + commandExit("97885", exitCode, status, 3500);
    await Bun.write(transcript, idleRollout);

    const readyPane = `  I HAVE COMPLETED THE GOAL\n\n› Run the next build\n\n  ${lastMessage.replaceAll("\n", "\n  ")}\n\n` +
      "› \x1b[2mAsk Codex to do anything\x1b[0m\nGPT-6.2-Sol high · Context 27% left · weekly 95% left";
    let composer = readyPane.replace("\x1b[2mAsk Codex to do anything\x1b[0m", "draft from the user");
    let processIsCurrent = false;
    const staged: string[] = [];
    const submitted: string[] = [];
    // A child's notice that becomes due together with the wakeup.
    const childNotice = "Your subtask done just completed";
    const childDir = join(repo, ".itsybitsy", "agents", "done");
    mkdirSync(childDir, { recursive: true });
    await Bun.write(join(childDir, "meta.json"), JSON.stringify({ id: "done", state: "complete", state_updated_at: 1 }));
    const deliveries: string[] = [];
    const retireCommands: string[][] = [];
    setWatchdogAutoRetireSpawn(argv => {
      retireCommands.push(argv);
      return { exited: Promise.resolve(0) };
    });
    const queueDir = agentOutboxDir(target);
    resetPerAgentReadMeta();
    resetPerAgentDrain();
    setPerAgentOutboxWatch(() => ({ close: () => {} }));
    setSendSpawnRunner(cmd => {
      if (cmd.includes("set-buffer")) {
        staged.push(cmd[cmd.indexOf("--") + 1]!);
        return makeSpawnResult(0, "[-dpr] [-b buffer-name] [-t target-pane]");
      }
      if (cmd.includes("if-shell")) {
        expect(cmd[cmd.indexOf("-t") + 1]).toBe("%17");
        expect(cmd.at(-2)).toContain("#{==:#{pane_id},%17}");
        expect(cmd.at(-2)).toContain("#{==:#{pane_pid},777}");
        submitted.push(cmd.at(-1)!);
        deliveries.push("wakeup");
        return makeSpawnResult(0, "ib-input-sent");
      }
      if (cmd.includes("-l")) deliveries.push(cmd.at(-1)!);
      if (cmd.includes("list-panes")) return makeSpawnResult(0, "%18 778 0 0 0\n%17 777 0 0 0");
      if (cmd.includes("capture-pane")) {
        expect(cmd[cmd.indexOf("-t") + 1]).toBe("%17");
        return makeSpawnResult(0, composer);
      }
      return makeSpawnResult();
    });
    sendProcessParentsCtx.set(async () => new Map([[1999, 888], [888, 777], [777, 1], [778, 1]]));
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, composer));
    isPidIdentityCurrentCtx.set((pid, epoch) => {
      expect(pid).toBe(1999);
      expect(epoch).toBe(target.meta.claude_pid_epoch);
      return processIsCurrent;
    });
    tmuxOutput = readyPane;
    setPerAgentSleep(async () => {
      if (pollCount === 1) {
        expect(await readOutbox(queueDir)).toEqual([]);
        await Bun.write(transcript, firstExitRollout);
        currentTime += AUTO_RETIRE_SETTLE_SECONDS * 1000;
      } else if (pollCount <= 5) {
        expect(await readOutbox(queueDir)).toHaveLength(1);
        expect(submitted).toEqual([]);
        if (pollCount === 2) renameSync(transcript, `${transcript}.pending`);
        if (pollCount === 3) renameSync(`${transcript}.pending`, transcript);
        if (pollCount === 4) processIsCurrent = true;
        if (pollCount === 5) {
          await Bun.write(transcript, firstExitRollout + commandExit("88421", 0, "completed", 8500));
          composer = readyPane;
          // As if "hello" was scheduled before the wakeup and is due now.
          const records = [
            { id: "scheduled", message: "hello", fromAgent: "", raw: false, enqueuedAtMs: 1, deliverAtMs: 1 },
            ...await readOutbox(queueDir),
            {
              id: "notice", message: childNotice, fromAgent: "@watchdog", raw: false, enqueuedAtMs: 1,
              watchdogNotice: { child: { id: "done", repoPath: repo, state: "complete", address: "done" } },
            },
          ];
          await Bun.write(join(queueDir, OUTBOX_FILENAME), records.map(entry => JSON.stringify(entry)).join("\n") + "\n");
        }
      } else {
        worktreeExists = false;
      }
    });
    try {
      await runPerAgentWatchdog(target.id, repo);
      expect(staged).toEqual([`\x1b[200~[sent by watchdog]: Background command session 97885 ${outcome}. Background command session 88421 exited with code 0. Collect the results and continue your task.\x1b[201~\r`]);
      expect(submitted).toEqual([expect.stringMatching(/^paste-buffer -dr -b \S+ -t %17 /)]);
      // Any message that went before the wakeup would discard it.
      expect(deliveries).toEqual(["wakeup", `[sent by watchdog]: ${childNotice}`, "[sent by user]: hello"]);
      expect(retireCommands).toEqual([]);
      expect(await readOutbox(queueDir)).toEqual([]);
      expect((await Bun.file(join(agentDir, "meta.json")).json()).state).toBe("running");
    } finally {
      resetWatchdogAutoRetireSpawn();
      isPidIdentityCurrentCtx.reset();
      tmuxPollerSpawnCtx.reset();
    }
  });

  test.each([undefined, "spawn-host/original-registration/review"])("watchdog drains a newly queued send between polls (stored key %p)", async (key) => {
    const repo = join(outboxHome, "unregistered");
    const target = makeAgent({ repoPath: repo, id: "review" });
    target.meta.tmux_session = "itsybitsy-deadbeef-review";
    if (key) {
      target.meta.queue_key = key;
      mkdirSync(join(outboxHome, "agents", key), { recursive: true });
    }
    const agentDir = join(repo, ".itsybitsy", "agents", target.id);
    mkdirSync(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify(target.meta));
    // Neither the flat queue nor the stored key requires a repo identity read.
    await Bun.write(join(repo, ".itsybitsy", "repo-id"), "unreadable to sender");
    // The first tick writes a heartbeat that the sender checks against wall time.
    currentTime = Date.now();
    const expectedDir = join(outboxHome, "agents", key ?? "review");
    const drainedDirs: string[] = [];
    const watchers: Array<{ dir: string; notify: (event: string, filename: string | null) => void }> = [];
    setPerAgentOutboxWatch((dir, notify) => {
      watchers.push({ dir, notify });
      return { close: () => {} };
    });
    const tmuxCalls: string[][] = [];
    const isTextSend = (cmd: string[]) => cmd.includes("send-keys") && cmd.includes("-l");
    let pollPaused = false;
    let deliveredByWatch = false;
    const stopPolling = Promise.withResolvers<void>();
    setPerAgentReadMeta(async () => ({ meta: target.meta }));
    setPerAgentReadState(async () => "running");
    setPerAgentSleep(async () => {
      pollPaused = true;
      await stopPolling.promise;
    });
    setSendSpawnRunner(cmd => {
      tmuxCalls.push(cmd);
      return makeSpawnResult();
    });
    setPerAgentDrain(async (agent, dir) => {
      drainedDirs.push(dir);
      const callsBeforeDrain = tmuxCalls.length;
      await drainOutbox(agent, dir);
      if (tmuxCalls.slice(callsBeforeDrain).some(isTextSend)) deliveredByWatch = true;
    });

    const watchdog = runPerAgentWatchdog(target.id, repo);
    try {
      // The first empty drain registers the watcher. Hold the next poll
      // and fire the registered callback independently of OS events.
      await waitFor(() => pollPaused, { message: "watchdog paused between polls" });
      expect(watchers.map(({ dir }) => dir)).toEqual([expectedDir]);
      expect(await readOutbox(expectedDir)).toEqual([]);
      expect((await sendMessage(target, "queued", { cwd: "/" })).ok).toBe(true);
      expect((await readOutbox(expectedDir)).map(message => message.message)).toEqual(["queued"]);
      expect(tmuxCalls.filter(isTextSend)).toEqual([]);

      watchers[0]!.notify("rename", OUTBOX_FILENAME);
      await waitFor(() => deliveredByWatch, { message: `watch callback delivery from ${expectedDir}` });
      expect(await readOutbox(expectedDir)).toEqual([]);
      const sends = tmuxCalls.filter(isTextSend);
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(`=${target.meta.tmux_session}:`);
      expect(sends[0]?.at(-1)).toContain("queued");
    } finally {
      worktreeExists = false;
      stopPolling.resolve();
      await watchdog;
    }
    expect(drainedDirs.length).toBeGreaterThanOrEqual(2);
    expect(drainedDirs.every(dir => dir === expectedDir)).toBe(true);
  });

  test("managed watchdog rejects a stale launch and keeps ownership until admitted work settles", async () => {
    const home = mkdtempSync(join(tmpdir(), "ib-watchdog-handoff-"));
    const repo = join(home, "repo");
    const agentDir = join(repo, ".itsybitsy", "agents", "agent-test1");
    mkdirSync(join(agentDir, "repo"), { recursive: true });
    setUserHome(home);
    const oldLaunchId = crypto.randomUUID();
    const nextLaunchId = crypto.randomUUID();
    const workStarted = Promise.withResolvers<void>();
    const finishWork = Promise.withResolvers<void>();
    const nextPoll = Promise.withResolvers<void>();
    const startupProbe = Promise.withResolvers<void>();
    const finishProbe = Promise.withResolvers<{ status: "live" }>();
    let run: Promise<void> | undefined;
    let setupCalls = 0;
    let admitted = 0;
    let stopped = false;
    setPerAgentCaptureTmux(async () => null);
    setPerAgentProbeTmuxSession(async () => ({ status: "unknown", error: "tmux unavailable", exitCode: null }));
    setPerAgentReadState(async () => "running");
    setPerAgentSleep(() => nextPoll.promise);
    setPerAgentSpawnBroker({
      setup: async (dir) => { setupCalls++; return ensureSpawnBrokerDirs(dir); },
      process: async (_id, _repo, _jobs, signal) => {
        admitted++;
        signal.addEventListener("abort", () => { stopped = true; }, { once: true });
        workStarted.resolve();
        await finishWork.promise;
      },
    });
    try {
      await setWatchdogLaunch(agentDir, oldLaunchId);
      await runManagedPerAgentWatchdog("agent-test1", repo, "fixture-build", nextLaunchId);
      expect(setupCalls).toBe(0);

      setPerAgentProbeTmuxPane(async () => ({ status: "dead" }));
      await expect(runManagedPerAgentWatchdog("agent-test1", repo, "fixture-build", oldLaunchId)).rejects.toThrow("live tmux pane");
      expect(await readLiveWatchdogOwner(agentDir)).toBeNull();
      expect(admitted).toBe(0);
      setPerAgentProbeTmuxPane(() => {
        startupProbe.resolve();
        return finishProbe.promise;
      });
      const { readAgentTransient, updateAgentTransient } = await import("./agents");
      await updateAgentTransient(agentDir, cur => ({ ...cur, tmux_rate_limited: true, has_background_tasks: true }));

      run = runManagedPerAgentWatchdog("agent-test1", repo, "fixture-build", oldLaunchId);
      await Promise.race([startupProbe.promise, run]);
      await Bun.write(join(agentDir, "spawn-requests", `${"a".repeat(32)}.json`), "{}");
      const dispatchedBeforeReady = await Promise.race([
        workStarted.promise.then(() => true), Bun.sleep(150).then(() => false),
      ]);
      expect(dispatchedBeforeReady).toBe(false);
      finishProbe.resolve({ status: "live" });
      await Promise.race([workStarted.promise, run]);
      expect(admitted).toBe(1);
      expect(await readLiveWatchdogOwner(agentDir)).toMatchObject({
        launchId: oldLaunchId, ready: true, pid: process.pid,
      });
      expect(await readAgentTransient(agentDir)).toMatchObject({
        watchdog_pid: process.pid, tmux_rate_limited: false, has_background_tasks: false,
      });

      await setWatchdogLaunch(agentDir, nextLaunchId);
      nextPoll.resolve();
      await waitFor(() => stopped, { message: "old watchdog stops accepting work" });
      expect(await readLiveWatchdogOwner(agentDir)).toMatchObject({ launchId: oldLaunchId });
      const next = await acquireWatchdogOwnership(agentDir, nextLaunchId, { pid: process.pid, startedAt: null, build: "next" });
      await next?.release();
      expect(next).toBeNull();
    } finally {
      worktreeExists = false;
      finishProbe.resolve({ status: "live" });
      nextPoll.resolve();
      finishWork.resolve();
      try {
        await run;
        expect(await readLiveWatchdogOwner(agentDir)).toBeNull();
      } finally {
        resetUserHome();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  test("auto-retire takes auto_retire from meta.json on disk, not the startup copy (SPEC §21.3)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ib-watchdog-auto-retire-loop-"));
    try {
      mkdirSync(join(repo, ".itsybitsy", "agents", "agent-test1"), { recursive: true });
      const startup = makeAgent({ id: "agent-test1", meta: { tmux_session: "tmux-test1" } as Agent["meta"] }).meta;
      // The startup read has no flag; every later read of the file has it.
      let reads = 0;
      setPerAgentReadMeta(async () => ({
        meta: reads++ === 0
          ? startup
          : { ...startup, state: "complete", state_updated_at: currentTime / 1000 - AUTO_RETIRE_SETTLE_SECONDS, auto_retire: true },
      }));
      setPerAgentReadState(async () => "complete");
      const spawns: Array<{ argv: string[]; cwd: string }> = [];
      setWatchdogAutoRetireSpawn((argv, opts) => {
        spawns.push({ argv: [...argv], cwd: opts.cwd });
        worktreeExists = false; // the retire removed the worktree
        return { exited: Promise.resolve(0) };
      });
      // Stop after a few polls, so a watchdog that never retires fails fast.
      let polls = 0;
      setPerAgentSleep(async () => { if (++polls >= 3) worktreeExists = false; });

      await runPerAgentWatchdog("agent-test1", repo);

      expect(spawns).toEqual([{ argv: ["ib", "retire", "agent-test1", "--force"], cwd: repo }]);
    } finally {
      resetWatchdogAutoRetireSpawn();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  describe("rate-limit recovery from real pane text", () => {
    const BASE_MS = 1_800_000_000_000;
    const banner = "  ⎿  You've hit your weekly limit · resets 7am (America/Chicago)";
    const nudge = "❯ [sent by watchdog]: Usage has refreshed (weekly 30%). Please continue your task.";
    const chrome = ["", "────────", "❯ ", "────────", "  repo | Opus 5.5", "  agent/agent-test1", "  ctx: 11%"];
    const stopped = [banner, ...chrome].join("\n");
    const resumed = [banner, nudge, ...chrome].join("\n");

    let home: string;

    beforeEach(() => {
      // Nudges reach the agent through its outbox, which lives under this home.
      home = mkdtempSync(join(tmpdir(), "watchdog-rate-limit-"));
      setCoordinatorHome(home);
    });

    afterEach(() => {
      resetCoordinatorHome();
      rmSync(home, { recursive: true, force: true });
      resetWatchdogFetchUsage();
      resetWatchdogSleep();
      resetWatchdogCaptureTmux();
    });

    /**
     * Run the per-agent watchdog over scripted polls of [ms since start, pane,
     * weekly reading]. Returns each nudge as [1-based poll, text].
     */
    async function runPolls(polls: Array<[number, string, number]>): Promise<Array<[number, string]>> {
      const sent: Array<[number, string]> = [];
      let poll = 0;
      const outbox = agentOutboxDir({ id: "agent-test1", meta: null });
      // Take what the last poll queued, as a real drain would, so that the next
      // identical nudge isn't dropped as a duplicate of a pending one.
      const takeQueued = async () => {
        for (const queued of await readOutbox(outbox)) sent.push([poll, queued.message]);
        rmSync(outbox, { recursive: true, force: true });
      };
      setPerAgentDrain(takeQueued);
      setWatchdogSpawnRunner(mockSpawnRunner().runner);
      setWatchdogSleep(async () => {});
      setWatchdogCaptureTmux(async () => "idle");
      setPerAgentReadState(async () => "running");
      setWatchdogFetchUsage(async () => ({
        data: { sessionPct: null, weeklyPct: polls[poll - 1]![2], sessionReset: null, weeklyReset: "5d 0h" },
        error: false,
      }));
      setPerAgentExistsSync(() => poll < polls.length);
      setPerAgentCaptureTmux(async () => {
        const [atMs, pane] = polls[poll]!;
        poll++;
        currentTime = BASE_MS + atMs;
        return pane;
      });

      await runPerAgentWatchdog("agent-test1", "/tmp/test");
      await takeQueued();
      return sent;
    }

    test("a weekly stop waits while the window is full, then nudges when it resets", async () => {
      const sent = await runPolls([
        [0, stopped, 100],
        [3_600_000, stopped, 100],
        [7_200_000, stopped, 100],
        [7_205_000, stopped, 0],
      ]);

      expect(sent.map(([poll]) => poll)).toEqual([4]);
      expect(sent[0]![1]).toContain("Usage has refreshed (weekly 0%)");
    });

    test("a tick outside rate_limited keeps the backoff; staying out starts it over", async () => {
      const sent = await runPolls([
        [0, stopped, 30],
        [60_000, stopped, 30], // first gap (1m) over: nudge
        [65_000, resumed, 30], // the nudge retires the banner for a moment
        [70_000, stopped, 30], // the next rejection
        [179_000, stopped, 30], // second gap (2m) counts from the nudge
        [180_000, stopped, 30], // nudge
        [185_000, resumed, 30], // recovered...
        [480_000, resumed, 30], // ...until the third gap (5m) would have ended
        [485_000, stopped, 30], // a new episode
        [544_000, stopped, 30],
        [545_000, stopped, 30], // the first gap again: nudge
      ]);

      expect(sent.map(([poll]) => poll)).toEqual([2, 6, 11]);
    });
  });

  test("drains the outbox at the top of each poll tick", async () => {
    // Recorded, not asserted in the callback: the watchdog catches a failing drain.
    const drains: Array<[string, string]> = [];
    setPerAgentDrain(async (agent, queueDir) => { drains.push([agent.id, queueDir]); });
    // Exit after 3 ticks via existsSync.
    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 3;
    });
    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    // One drain per tick (3 ticks before the worktree-gone exit), each of the
    // agent's queue under the coordinator home.
    const queueDir = join(outboxHome, "agents", "agent-test1");
    expect(drains).toEqual(Array(3).fill(["agent-test1", queueDir]));
  });

  test("sets up the spawn-request broker once and runs it on every poll tick", async () => {
    // A sandboxed `ib new-agent` queues a request in the agent's own directory;
    // the (unsandboxed) watchdog must pick it up each tick.
    const setups: string[] = [];
    const processed: Array<[string, string]> = [];
    setPerAgentSpawnBroker({
      setup: async (agentDir) => { setups.push(agentDir); return null; },
      process: async (agentId, repoPath) => { processed.push([agentId, repoPath]); },
    });
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 3);
    setPerAgentReadState(async () => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(setups).toEqual(["/tmp/test/.itsybitsy/agents/agent-test1"]);
    expect(processed.length).toBeGreaterThanOrEqual(1);
    expect(processed.every(([id, repo]) => id === "agent-test1" && repo === "/tmp/test")).toBe(true);
  });

  test("removing the worktree aborts the watchdog's transfer and drains its cleanup", async () => {
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    setPerAgentSpawnBroker({
      setup: async () => null,
      process: async (id, _repo, jobs, signal) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        jobs.set(id, release.promise);
      },
    });
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 1);
    setPerAgentReadState(async () => undefined);
    let done = false;
    const watch = runPerAgentWatchdog("agent-test1", "/tmp/test").then(() => { done = true; });
    await aborted.promise;
    expect(done).toBe(false);
    release.resolve();
    await watch;
  });

  test("watchdog shutdown expires with a transfer stuck in cleanup", async () => {
    const release = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    setPerAgentSpawnBroker({ setup: async () => null, process: async (id, _repo, jobs, lifetime) => {
      signal = lifetime;
      jobs.set(id, release.promise);
    } });
    let checks = 0;
    setPerAgentExistsSync(() => ++checks <= 1);
    setPerAgentReadState(async () => undefined);
    expect(watchdogDrainCtx.fn).toBe(1500);
    watchdogDrainCtx.set(100);
    try {
      await runPerAgentWatchdog("agent-test1", "/tmp/test");
      expect(signal?.aborted).toBe(true);
    } finally { release.resolve(); watchdogDrainCtx.reset(); }
  }, 3000);

  test("a spawn-request handler that throws never crashes the watchdog", async () => {
    let calls = 0;
    setPerAgentSpawnBroker({
      setup: async () => null,
      process: async () => { calls++; throw new Error("boom"); },
    });
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 3);
    setPerAgentReadState(async () => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(calls).toBeGreaterThanOrEqual(1);
  });

  test("a broker setup failure is survivable: the watchdog still runs its ticks", async () => {
    setPerAgentSpawnBroker({
      setup: async () => { throw new Error("cannot create the queue"); },
      process: async () => {},
    });
    let drainCalls = 0;
    setPerAgentDrain(async () => { drainCalls++; });
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 2);
    setPerAgentReadState(async () => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(drainCalls).toBe(2);
  });

  test("background-task suppression preserves waiting reminder progress and budget", async () => {
    const tracker = getTracker("agent-test1");
    tracker.waitCounter = 321;
    tracker.notifyInterval = MAX_NOTIFY_TICKS;
    tracker.notifyCount = MAX_MANAGER_NOTIFICATIONS;

    tmuxOutput = "⏵⏵ accept edits on · 1 shell";
    setPerAgentReadState(async () => "waiting");
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 1);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(tracker.waitCounter).toBe(321);
    expect(tracker.notifyInterval).toBe(MAX_NOTIFY_TICKS);
    expect(tracker.notifyCount).toBe(MAX_MANAGER_NOTIFICATIONS);
  });

  test("runSessionExclusive serializes overlapping critical sections (both directions)", async () => {
    // The session-write mutex must guarantee a drain and a bare watchdog Enter
    // (or any two session writes) never overlap, in EITHER arrival order. We
    // launch two critical sections concurrently for the same agent; each marks
    // a shared `active` counter on entry and clears it on exit, with an await in
    // between so an unguarded pair WOULD overlap. The mutex must keep `active`
    // from ever exceeding 1, and the sections must run in arrival (FIFO) order.
    const { runSessionExclusive } = await import("./watchdog");
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const section = (label: string) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`${label}:enter`);
      await new Promise((r) => setTimeout(r, 5)); // yield — overlap window
      order.push(`${label}:exit`);
      active--;
    };

    await Promise.all([
      runSessionExclusive("agent-mx", section("A")),
      runSessionExclusive("agent-mx", section("B")),
    ]);

    expect(maxActive).toBe(1); // never overlapped
    // FIFO: A fully completes before B starts.
    expect(order).toEqual(["A:enter", "A:exit", "B:enter", "B:exit"]);
  });

  test("runSessionExclusive for DIFFERENT agents may overlap (no cross-agent block)", async () => {
    const { runSessionExclusive } = await import("./watchdog");
    let active = 0;
    let maxActive = 0;
    const section = () => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      // Not a wait for anything: this sleep IS the critical section being
      // serialized, and holding it open is what lets the second section
      // overlap. Both sections are awaited via Promise.all below, and a timer
      // can never fire before the pending microtasks that start section two,
      // so `maxActive` is deterministic rather than load-dependent.
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    await Promise.all([
      runSessionExclusive("agent-one", section()),
      runSessionExclusive("agent-two", section()),
    ]);
    // Different keys → genuinely concurrent (the global tick() path must not
    // cross-block unrelated agents).
    expect(maxActive).toBe(2);
  });

  test("runSessionExclusive: a throwing section does not poison the mutex", async () => {
    const { runSessionExclusive, isSessionWriteBusy } = await import("./watchdog");
    await expect(
      runSessionExclusive("agent-err", async () => { throw new Error("boom"); }),
    ).rejects.toThrow("boom");
    // Next acquirer still runs, and the mutex reports idle afterward.
    let ran = false;
    await runSessionExclusive("agent-err", async () => { ran = true; });
    expect(ran).toBe(true);
    expect(isSessionWriteBusy("agent-err")).toBe(false);
  });

  test("auto-accepts the NEW single-MCP prompt with Up, Up, Enter", async () => {
    const sentKeys: string[][] = [];
    setWatchdogSpawnRunner((cmd, _opts) => {
      sentKeys.push(cmd);
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: Promise.resolve(0) } as any;
    });

    const singleMcp = [
      "New MCP server found in this project: activepieces",
      "",
      "  1. Use this MCP server",
      "  2. Use this and all future MCP servers in this project",
      "  ❯ 3. Continue without using this MCP server",
    ].join("\n");
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls <= 1) return singleMcp;
      return "Claude Code v1.0.0\n[USER TASK]";
    });
    setPerAgentVisibleCaptureTmux(async (_session: string) => singleMcp);

    // Exit after a few ticks
    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 3;
    });

    // readAgentState returns undefined (no state set yet, brand new agent)
    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    // Exactly ONE send-keys: Up, Up, Enter (select "yes" — this server only).
    const sendKeys = sentKeys.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(1);
    const cmd = sendKeys[0]!;
    expect(cmd.filter((a) => a === "Up").length).toBe(2);
    expect(cmd[cmd.length - 1]).toBe("Enter");
    expect(cmd.includes("Down")).toBe(false);
  });

  test("auto-accepts the NEW multi-MCP checklist with N Downs then Enter", async () => {
    const sentKeys: string[][] = [];
    setWatchdogSpawnRunner((cmd, _opts) => {
      sentKeys.push(cmd);
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: Promise.resolve(0) } as any;
    });

    const multiMcp = [
      "3 new MCP servers found in this project",
      "Select any you wish to enable.",
      "",
      "MCP servers may execute code or access system resources. All tool calls require approval.",
      "",
      "  ❯ [✔] granola",
      "    [✔] activepieces",
      "    [✔] essential-mcp",
      "",
      "  Enable selected",
    ].join("\n");
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls <= 1) return multiMcp;
      return "Claude Code v1.0.0\n[USER TASK]";
    });
    setPerAgentVisibleCaptureTmux(async (_session: string) => multiMcp);

    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 3;
    });

    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    // Exactly ONE send-keys: 3 Downs (past the 3 preselected options onto the
    // "Enable selected" submit) then Enter, all in a single burst.
    const sendKeys = sentKeys.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(1);
    const cmd = sendKeys[0]!;
    const downs = cmd.filter((a) => a === "Down").length;
    expect(downs).toBe(3);
    expect(cmd[cmd.length - 1]).toBe("Enter");
  });

  test("stale trust prompt in history + clean visible pane → no keys, no starvation", async () => {
    const sentKeys: string[][] = [];
    setWatchdogSpawnRunner((cmd, _opts) => {
      sentKeys.push(cmd);
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: Promise.resolve(0) } as any;
    });

    // TICK capture (history window) keeps showing an already-answered trust
    // prompt in scrollback on EVERY tick...
    let tickCaptures = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      tickCaptures++;
      return "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel\n(scrolled-away history)";
    });
    // ...but the authoritative VISIBLE pane is the running session — no prompt.
    setPerAgentVisibleCaptureTmux(async (_session: string) => "Claude Code v1.0.0\n[USER TASK]\nrunning");

    // Let the loop run three full ticks, then the worktree "disappears".
    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 3;
    });

    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    // No keys are ever sent for the phantom prompt...
    expect(sentKeys.filter((c) => c.includes("send-keys")).length).toBe(0);
    // ...and the loop is NOT starved: it fell through to normal processing each
    // tick and exited on the worktree check (3 ticks captured, 4th exists=false).
    expect(tickCaptures).toBeGreaterThanOrEqual(3);
    expect(existsChecks).toBe(4);
  });

  describe("Codex folder access", () => {
    const repo = "/tmp/test";
    const id = "agent-test1";
    const worktree = `${repo}/.itsybitsy/agents/${id}/repo`;
    const rootNote = `  Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:\n  ${repo}\n`;
    const prompt = [
      "Folder access", `  ${worktree}`, "", rootNote,
      "  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.",
      "  Folder settings can run code automatically, even without a model request. Continue only if you",
      "  trust these files. Your trust decision will be saved.", "",
      "› 1. Trust and continue", "  2. Back to Agent Command Center", "",
      "  enter continue · esc back", "", "",
    ].join("\n");
    const backSelected = prompt.replace("› 1.", "  1.").replace("  2.", "› 2.");

    test("a queued message waits through either menu selection and is delivered once it closes", async () => {
      const agent = makeAgent({ id, repoPath: outboxHome });
      agent.meta.model = "codex:gpt-6.2-astra";
      const dir = agentOutboxDir(agent);
      await enqueueOutbox(dir, { message: "still queued", fromAgent: "@watchdog", raw: true });
      const sent: string[][] = [];
      setSendSpawnRunner(cmd => {
        if (cmd.includes("send-keys")) sent.push(cmd);
        return makeSpawnResult();
      });
      try {
        tmuxPollerSpawnCtx.set(() => makeSpawnResult(1, "", "capture failed"));
        expect((await drainOutbox(agent, dir)).ok).toBe(false);
        expect(await readOutbox(dir)).toHaveLength(1);
        expect(sent).toHaveLength(0);
        for (const pane of ["\n    \n", backSelected, prompt]) {
          tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, pane));
          await drainOutbox(agent, dir, { recheckQueue: true });
          expect(await readOutbox(dir)).toHaveLength(1);
          expect(sent).toHaveLength(0);
        }
        // A concurrent append causes the inline sender to recheck the pane.
        // A failed recheck must preserve the result of the first delivery.
        let captures = 0;
        tmuxPollerSpawnCtx.set(() => {
          if (++captures === 2) return makeSpawnResult(1, "", "capture failed");
          return {
            ...makeSpawnResult(0, "› Type a message"),
            exited: enqueueOutbox(dir, { message: "next", fromAgent: "@watchdog", raw: true }).then(() => 0),
          };
        });
        expect((await drainOutbox(agent, dir, { recheckQueue: true })).ok).toBe(true);
        expect((await readOutbox(dir)).map(item => item.message)).toEqual(["next"]);
        expect(sent.map(cmd => cmd.at(-1))).toEqual(["still queued", "Enter"]);
        tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "› Type a message"));
        await drainOutbox(agent, dir);
        expect(await readOutbox(dir)).toHaveLength(0);
      } finally {
        tmuxPollerSpawnCtx.reset();
      }
    });

    test.each([
      ["selected trust option", "codex:gpt-6.2-astra", prompt, true, 0],
      ["failed Enter", "codex:gpt-6.2-astra", prompt, true, 1],
      ["direct worktree trust", "codex:gpt-6.2-astra", prompt.replace(rootNote, ""), true, 0],
      ["Codex-backed Fugu", "fugu:fugu", prompt, true, 0],
      ["clipped heading and path", "codex:gpt-6.2-astra", prompt.slice(prompt.indexOf("› 1.")), true, 0],
      ["focus on Back", "codex:gpt-6.2-astra", backSelected, false, 0],
      ["menu in transcript", "codex:gpt-6.2-astra", prompt + "\n› Summarize this dialog", false, 0],
      ["prompt already dismissed", "codex:gpt-6.2-astra", "› Type a message", false, 0],
      ["Claude session", "claude:sonnet", prompt, false, 0],
    ] as const)("%s", async (_scenario, model, visible, sendsEnter, exitCode) => {
      const { meta } = makeAgent({ id });
      setPerAgentReadMeta(async () => ({ meta: { ...meta, model } }));
      tmuxOutput = prompt;
      setPerAgentVisibleCaptureTmux(async () => visible);
      let ticks = 0;
      setPerAgentSleep(async () => {
        tmuxOutput = "› Type a message";
        worktreeExists = ++ticks < 2;
      });
      let stateReads = 0;
      setPerAgentReadState(async () => { stateReads++; return undefined; });
      const keys: string[][] = [];
      setWatchdogSpawnRunner(cmd => {
        if (cmd.includes("send-keys")) keys.push(cmd.slice(4));
        return makeSpawnResult(exitCode);
      });
      await runPerAgentWatchdog(id, repo);
      expect(keys).toEqual(sendsEnter ? [["Enter"]] : []);
      expect(stateReads).toBe(sendsEnter && exitCode === 0 ? 1 : 2);
    });
  });

  test("auto-accepts a LEGACY workspace trust prompt with a bare Enter", async () => {
    const sentKeys: string[][] = [];
    setWatchdogSpawnRunner((cmd, _opts) => {
      sentKeys.push(cmd);
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: Promise.resolve(0) } as any;
    });

    const legacyTrust = "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel";
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls <= 1) return legacyTrust;
      return "Claude Code v1.0.0\n[USER TASK]";
    });
    // The authoritative visible re-capture also sees the live prompt.
    setPerAgentVisibleCaptureTmux(async (_session: string) => legacyTrust);

    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 2;
    });

    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    const enterCmds = sentKeys.filter(
      (cmd) => cmd.includes("send-keys") && cmd.includes("Enter"),
    );
    expect(enterCmds.length).toBeGreaterThanOrEqual(1);
    // Legacy layout: a BARE Enter, never navigation keys.
    expect(enterCmds.every((c) => !c.includes("Down") && !c.includes("Up"))).toBe(true);
  });

  test("auto-accepts the NEW 2.1.259 trust prompt with Down then Enter", async () => {
    const sentKeys: string[][] = [];
    setWatchdogSpawnRunner((cmd, _opts) => {
      sentKeys.push(cmd);
      return { stdout: new ReadableStream(), stderr: new ReadableStream(), exited: Promise.resolve(0) } as any;
    });

    const newTrust = [
      "Do you trust the files in this folder?",
      "  ❯ No, exit",
      "    Yes, I trust this folder",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls <= 1) return newTrust;
      return "Claude Code v1.0.0\n[USER TASK]";
    });
    setPerAgentVisibleCaptureTmux(async (_session: string) => newTrust);

    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return existsChecks <= 2;
    });

    setPerAgentReadState(async (_dir: string) => undefined);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    // Exactly ONE send-keys, and it is Down then Enter in a single burst.
    const sendKeys = sentKeys.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(1);
    const cmd = sendKeys[0]!;
    expect(cmd.includes("Down")).toBe(true);
    expect(cmd.includes("Enter")).toBe(true);
    expect(cmd.indexOf("Down")).toBeLessThan(cmd.indexOf("Enter"));
  });

  test("exits when worktree directory is removed", async () => {
    // After first poll, remove worktree
    const origExists = (_path: string) => worktreeExists;
    let checkCount = 0;
    setPerAgentExistsSync((_path: string) => {
      checkCount++;
      // Let first check pass, then fail
      return checkCount <= 1;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    // Should have exited after first poll when worktree was "removed"
    expect(checkCount).toBe(2);
  });

  test("exits when tmux session missing for >10s grace period", async () => {
    // Tmux session is gone from the start
    tmuxOutput = null;
    setPerAgentProbeTmuxSession(async () => ({
      status: "missing",
      error: "can't find session: tmux-test1",
    }));

    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return true; // worktree always exists
    });

    // Advance time past grace period on second check
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls >= 2) {
        currentTime += TMUX_GONE_GRACE_MS + 1;
      }
      return null; // tmux always gone
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    // Should have polled at least twice (first sets goneSince, second exceeds grace)
    expect(captureCalls).toBeGreaterThanOrEqual(2);
  });

  test("exits after grace when capture succeeds but every pane is authoritatively dead", async () => {
    let captureCalls = 0;
    setPerAgentCaptureTmux(async () => {
      captureCalls++;
      if (captureCalls >= 2) currentTime += TMUX_GONE_GRACE_MS + 1;
      return "retained pane output";
    });
    setPerAgentProbeTmuxPane(async () => ({ status: "dead" }));
    setPerAgentExistsSync(() => true);

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(captureCalls).toBeGreaterThanOrEqual(2);
  });

  test("successful capture with unavailable pane metadata preserves watchdog", async () => {
    setPerAgentCaptureTmux(async () => "ordinary live output");
    setPerAgentProbeTmuxPane(async () => ({
      status: "unknown",
      error: "tmux list-panes permission denied",
      exitCode: 1,
    }));

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(existsChecks).toBe(2);
  });

  test("resets tmux grace period when session reappears", async () => {
    setPerAgentProbeTmuxSession(async () => ({
      status: "missing",
      error: "can't find session: tmux-test1",
    }));
    let captureCalls = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      captureCalls++;
      if (captureCalls === 1) return null; // first: gone
      if (captureCalls === 2) return "I HAVE COMPLETED THE GOAL"; // second: back
      if (captureCalls === 3) return null; // third: gone again
      // fourth: advance time past grace and still gone → should exit
      currentTime += TMUX_GONE_GRACE_MS + 1;
      return null;
    });

    let existsChecks = 0;
    setPerAgentExistsSync((_path: string) => {
      existsChecks++;
      return true;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    // Grace period was reset when session reappeared, so we need 4+ captures
    expect(captureCalls).toBeGreaterThanOrEqual(4);
  });

  test("capture failure with unknown exact-session probe preserves watchdog", async () => {
    setPerAgentCaptureTmux(async () => null);
    setPerAgentProbeTmuxSession(async () => ({
      status: "unknown",
      error: "posix_spawn tmux: EPERM",
      exitCode: null,
    }));

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(existsChecks).toBe(2);
  });

  test("capture failure with live exact-session probe preserves watchdog", async () => {
    setPerAgentCaptureTmux(async () => null);
    setPerAgentProbeTmuxSession(async () => ({ status: "live" }));

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect(existsChecks).toBe(2);
  });

  test("exits immediately when meta cannot be read", async () => {
    setPerAgentReadMeta(async (_dir: string) => ({ meta: null, error: "not found" }));

    // Should return without entering the loop
    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(pollCount).toBe(0);
  });

  test("exits immediately when no tmux session in meta", async () => {
    setPerAgentReadMeta(async (_dir: string) => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "", // empty
        prompt: "test",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "999",
      },
    }));

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(pollCount).toBe(0);
  });

  test("TMUX_GONE_GRACE_MS is 10 seconds", () => {
    expect(TMUX_GONE_GRACE_MS).toBe(10_000);
  });

  test("exits early when meta has invalid tmux session name", async () => {
    setPerAgentReadMeta(async (_dir: string) => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "bad;inject",
        prompt: "test",
        manager: "",
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        claude_pid: "",
        model: "opus",
        role: "worker",
        permissions: { allow: [], deny: [] },
      },
    }));

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(pollCount).toBe(0);
  });
});

// ── resolveWatchdogState — background-shell override (Case 1) ────────────────

describe("resolveWatchdogState — waiting + background shell override", () => {
  test("Gemini stays running until its background task disappears, preserving completion", async () => {
    const output = await Bun.file(new URL("fixtures/agy-background-task.txt", import.meta.url)).text();
    expect(resolveWatchdogState(output, "waiting")).toBe("running");
    expect(resolveWatchdogState(output, "complete")).toBe("complete");
    expect(resolveWatchdogState(output, "running")).toBe("running");
    expect(resolveWatchdogState(output.replace(" running", " completed"), "waiting")).toBe("waiting");
  });

  test("waiting + bg shell → running", () => {
    expect(resolveWatchdogState("⏵⏵ accept edits on · 1 shell", "waiting")).toBe("running");
  });

  test("waiting + no bg shell → waiting", () => {
    expect(resolveWatchdogState("⏵⏵ accept edits on (shift+tab to cycle)", "waiting")).toBe("waiting");
  });

  test("complete + bg shell → complete (not overridden)", () => {
    expect(resolveWatchdogState("⏵⏵ accept edits on · 1 shell", "complete")).toBe("complete");
  });

  test("running + bg shell → running (unchanged)", () => {
    expect(resolveWatchdogState("⏵⏵ accept edits on · 1 shell", "running")).toBe("running");
  });

  test("compacting override still wins over bg shell", () => {
    // "Compacting conversation" appearing in last 5 lines takes precedence.
    const output = "noise\nnoise\n⏵⏵ accept edits on · 1 shell\nmore\nCompacting conversation";
    expect(resolveWatchdogState(output, "waiting")).toBe("compacting");
  });

  test("api_error tmux marker overrides meta state", () => {
    const output = "noise\n  ⎿  API Error: Stream idle timeout - partial response received";
    expect(resolveWatchdogState(output, "waiting")).toBe("api_error");
    expect(resolveWatchdogState(output, "running")).toBe("api_error");
  });

  test.each(["codex-retry-limit.txt", "codex-model-at-capacity.txt"])("Codex %s overrides stale running state without a Stop hook", async (fixture) => {
    const output = await Bun.file(new URL(`fixtures/${fixture}`, import.meta.url)).text();
    expect(resolveWatchdogState(output, "running")).toBe("api_error");
    expect(resolveWatchdogState(output, undefined)).toBe("api_error");
    const recovered = output.replace("›", "• Working (1s • esc to interrupt)\n\n›");
    expect(resolveWatchdogState(recovered, "running")).toBe("running");
  });

  test("only a known Codex pane can use a local model footer to identify an API error", () => {
    const retry = "■ exceeded retry limit, last status: 429 Too Many Requests";
    const quoted = [
      "⏺ The Codex capture showed:",
      `    ${retry}`,
      "    › Try again",
      "    qwen/model high · ~/worktree",
      "─────────────",
      "❯ ",
      "─────────────",
      "Opus high · ~/project",
    ].join("\n");
    expect(resolveWatchdogState(quoted, "waiting", "claude")).toBe("waiting");
    expect(resolveWatchdogState(quoted, "waiting")).toBe("waiting");
    expect(resolveWatchdogState(`${retry}\n› Try again\nqwen/model high · ~/worktree`, "waiting", "lmstudio")).toBe("api_error");
  });

  test("api_safeguard tmux marker overrides meta state (terminal, before api_error)", () => {
    const output = "narration\n⏺ API Error: Fable 5's safeguards flagged this message (https://www.anthropic.com/legal/aup). Claude Code can't respond to this message with Fable 5.";
    expect(resolveWatchdogState(output, "waiting")).toBe("api_safeguard");
    expect(resolveWatchdogState(output, "running")).toBe("api_safeguard");
  });

  test("REGRESSION: recoverable api_error + quoted safeguard phrase + aup on separate lines → api_error (NOT api_safeguard)", () => {
    // The safeguard phrase now appears in our SPEC/tests/docs; a recoverable
    // api_error line elsewhere in the window must not be flipped to the terminal
    // api_safeguard (which is checked before api_error) by an independent-token
    // match. The same-line anchor keeps this recoverable.
    const output = [
      "  ⎿  API Error: Stream idle timeout - partial response received",
      "The reviewer discussed how a model's safeguards flagged this message in some safe conversations.",
      "See the policy at https://www.anthropic.com/legal/aup for details.",
    ].join("\n");
    expect(resolveWatchdogState(output, "running")).toBe("api_error");
    expect(resolveWatchdogState(output, "waiting")).toBe("api_error");
  });
});

// ── Lazy + TTL-cached allAgents loading ──────────────────────────────────────

describe("lazy allAgents loading via runPerAgentWatchdog", () => {
  let worktreeExists: boolean;
  let tmuxOutput: string | null;
  let currentTime: number;
  let readAllAgentsCalls: number;

  beforeEach(() => {
    worktreeExists = true;
    tmuxOutput = null;
    currentTime = 1000000;
    readAllAgentsCalls = 0;

    setPerAgentExistsSync((_path: string) => worktreeExists);
    setPerAgentCaptureTmux(async (_session: string) => tmuxOutput);
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
    setPerAgentReadMeta(async (_dir: string) => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: "agent-mgr",
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "999",
      },
    }));
    setWatchdogNow(() => currentTime);
    setPerAgentSleep(async () => {});
    setSendSpawnRunner(() => ({ stdout: "", exitCode: 0 }) as any);
    setWatchdogReadConfig(async () => ({} as any));

    setWatchdogListRepos(async () => [{ path: "/tmp/r", name: "r" }]);
    setWatchdogReadAllAgents(async (_repos) => {
      readAllAgentsCalls++;
      return { agents: [], errors: [], orphanedTmuxSessions: [], liveTmuxSessions: new Set() };
    });
    clearAllAgentsCache();
  });

  afterEach(() => {
    resetPerAgentExistsSync();
    resetPerAgentCaptureTmux();
    resetPerAgentProbeTmuxSession();
    resetPerAgentProbeTmuxPane();
    resetPerAgentReadMeta();
    resetPerAgentSleep();
    resetWatchdogNow();
    resetSendSpawnRunner();
    resetWatchdogReadConfig();
    resetWatchdogSpawnRunner();
    resetPerAgentReadState();
    resetWatchdogListRepos();
    resetWatchdogReadAllAgents();
    clearAllAgentsCache();
  });

  test("running-state tick does NOT call readAllAgents (lazy thunk skipped)", async () => {
    // Running agent: handleRunning never invokes the thunk, so no disk read.
    setPerAgentReadState(async (_dir: string) => "running");
    tmuxOutput = "Claude Code v1.0.0\n[USER TASK]";

    let pollCount = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      pollCount++;
      // Allow a single poll, then exit by removing the worktree.
      if (pollCount >= 1) worktreeExists = false;
      return tmuxOutput;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(pollCount).toBeGreaterThanOrEqual(1);
    expect(readAllAgentsCalls).toBe(0);
  });

  test("TTL refetch: cache hit within window, fresh read after expiry", async () => {
    setPerAgentReadState(async (_dir: string) => "waiting");
    tmuxOutput = "no shells";

    let pollCount = 0;
    setPerAgentCaptureTmux(async (_session: string) => {
      pollCount++;
      if (pollCount >= 1) worktreeExists = false;
      return tmuxOutput;
    });

    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(readAllAgentsCalls).toBe(1); // cold cache → fresh read

    worktreeExists = true;
    pollCount = 0;
    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(readAllAgentsCalls).toBe(1); // cache hit (within TTL)

    currentTime += ALL_AGENTS_TTL_MS + 1;
    worktreeExists = true;
    pollCount = 0;
    await runPerAgentWatchdog("agent-test1", "/tmp/test");
    expect(readAllAgentsCalls).toBe(2); // cache miss (TTL expired) → fresh read
  });

  test("intra-tick memoization: a thunk's repeated calls trigger one disk read", async () => {
    // Direct test of makeLazyAllAgents() — bypasses the watchdog loop so we
    // don't have to override any production handler.
    clearAllAgentsCache();
    const thunk = makeLazyAllAgents();
    const a = await thunk();
    const b = await thunk();
    const c = await thunk();
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(readAllAgentsCalls).toBe(1);
  });
});

// ── ib ack in the live per-agent loop ───────────────────────────────────────

describe("runPerAgentWatchdog — ib ack", () => {
  afterEach(() => {
    resetPerAgentExistsSync();
    resetPerAgentCaptureTmux();
    resetPerAgentVisibleCaptureTmux();
    resetPerAgentProbeTmuxPane();
    resetPerAgentReadMeta();
    resetPerAgentReadState();
    resetPerAgentSleep();
    resetPerAgentDrain();
    resetPerAgentSpawnBroker();
    resetWatchdogReadAck();
    resetWatchdogReadConfig();
    resetWatchdogListRepos();
    resetWatchdogReadAllAgents();
    resetSendSpawnRunner();
    clearAllAgentsCache();
  });

  test("after reassignment invalidates an ack, the delayed fallback goes to the current manager", async () => {
    let poll = 0;
    const ackDirs = new Set<string>();
    const deliveries: Array<{ poll: number; target: string }> = [];
    const spawn = mockSpawnRunner();
    setSendSpawnRunner(((args: any[], opts?: any) => {
      if (args.includes("send-keys") && args.some((a: any) => typeof a === "string" && a.includes("recently completed"))) {
        deliveries.push({ poll, target: args[3] });
      }
      return spawn.runner(args, opts);
    }) as any);
    setPerAgentExistsSync(() => poll < 20);
    setPerAgentCaptureTmux(async () => { poll++; return "no shells"; });
    setPerAgentVisibleCaptureTmux(async () => "no shells");
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
    setPerAgentReadMeta(async () => ({
      meta: agent("agent-test1", "complete", poll <= 8 ? "agent-mgr" : "new-mgr").meta,
    }));
    setPerAgentReadState(async () => "complete");
    // Acked for polls 1-8; the new manager invalidates the old manager's ack.
    setWatchdogReadAck(async (dir) => {
      ackDirs.add(dir);
      return poll <= 8 ? { state: "complete", by: "agent-mgr", at: 1 } : null;
    });
    setPerAgentSleep(async () => {});
    setPerAgentDrain(async () => {});
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => {} });
    setWatchdogReadConfig(async () => ({} as any));
    setWatchdogListRepos(async () => [{ path: "/tmp/test", name: "test" }]);
    setWatchdogReadAllAgents(async () => ({
      agents: [agent("agent-mgr", "running"), agent("new-mgr", "running")],
      errors: [],
      orphanedTmuxSessions: [],
      liveTmuxSessions: new Set(),
    }));
    clearAllAgentsCache();

    await runPerAgentWatchdog("agent-test1", "/tmp/test");

    expect([...ackDirs]).toEqual(["/tmp/test/.itsybitsy/agents/agent-test1"]);
    // Polls 1-8 are acked (well past the fallback delay) and send nothing. Poll 9
    // re-arms the countdown and counts as its first poll.
    expect(deliveries).toEqual([{ poll: 8 + COMPLETE_FALLBACK_DELAY_TICKS, target: "=tmux-new-mgr:" }]);
  });
});

// ── meta.transient.json persistence ─────────────────────────────────────────

describe("runPerAgentWatchdog — meta.transient.json persistence", () => {
  let tempDir: string;
  let agentDir: string;

  beforeEach(async () => {
    const { mkdtemp } = await import("fs/promises");
    tempDir = await mkdtemp(join(tmpdir(), "ib-wd-transient-"));
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test1");
    mkdirSync(agentDir, { recursive: true });

    setPerAgentReadMeta(async () => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "999",
      },
    }));
    setPerAgentReadState(async () => "running");
    setPerAgentSleep(async () => {});
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
    setWatchdogReadConfig(async () => ({} as any));
    setSendSpawnRunner(() => ({ stdout: "", exitCode: 0 }) as any);
    clearAllAgentsCache();
    setWatchdogNow(() => 1_700_000_000_000);
  });

  afterEach(async () => {
    resetPerAgentExistsSync();
    resetPerAgentCaptureTmux();
    resetPerAgentProbeTmuxSession();
    resetPerAgentProbeTmuxPane();
    resetPerAgentReadMeta();
    resetPerAgentSleep();
    resetWatchdogNow();
    resetWatchdogSandboxProxyFns();
    resetSendSpawnRunner();
    resetWatchdogReadConfig();
    resetWatchdogSpawnRunner();
    resetPerAgentReadState();
    clearAllAgentsCache();
    const { rm } = await import("fs/promises");
    await rm(tempDir, { recursive: true, force: true });
  });

  test("writes meta.transient.json with classified booleans every tick", async () => {
    let captureCalls = 0;
    setPerAgentCaptureTmux(async () => {
      captureCalls++;
      // Tick 1: idle output → all booleans false
      // Tick 2: compacting output → tmux_compacting=true
      if (captureCalls === 1) return "ordinary output\n";
      return "Compacting conversation\nmore content";
    });

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 2;
    });

    await runPerAgentWatchdog("agent-test1", tempDir);

    const { readAgentTransient } = await import("./agents");
    const written = await readAgentTransient(agentDir);
    expect(written).not.toBeNull();
    expect(written!.tmux_compacting).toBe(true);
    expect(written!.tmux_rate_limited).toBe(false);
    expect(written!.has_background_tasks).toBe(false);
    expect(written!.updated_at_ms).toBe(1_700_000_000_000);
    expect(written!.watchdog_pid).toBe(process.pid);
  });

  test("background-shell output → has_background_tasks=true", async () => {
    // ⏵⏵ pattern with a duration like "⏵⏵ blah · 5 something"
    setPerAgentCaptureTmux(async () => "ordinary output\n⏵⏵ task running · 5 m\n");

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", tempDir);

    const { readAgentTransient } = await import("./agents");
    const written = await readAgentTransient(agentDir);
    expect(written).not.toBeNull();
    expect(written!.has_background_tasks).toBe(true);
    expect(written!.tmux_compacting).toBe(false);
    expect(written!.tmux_rate_limited).toBe(false);
  });

  test("Gemini background-task presence is persisted and cleared on the next capture", async () => {
    const output = await Bun.file(new URL("fixtures/agy-background-task.txt", import.meta.url)).text();
    let currentOutput = output;
    setPerAgentCaptureTmux(async () => currentOutput);
    setPerAgentReadState(async () => "waiting");
    const { readAgentTransient } = await import("./agents");
    for (const active of [true, false]) {
      currentOutput = active ? output : output.replace(" running", " completed");
      let existsChecks = 0;
      setPerAgentExistsSync(() => ++existsChecks <= 1);
      await runPerAgentWatchdog("agent-test1", tempDir);
      expect((await readAgentTransient(agentDir))?.has_background_tasks).toBe(active);
    }
  });

  test.each(["codex-retry-limit.txt", "codex-model-at-capacity.txt"])("Codex %s is persisted for dashboard readers and clears after recovery without hooks", async (fixture) => {
    setPerAgentReadMeta(async () => ({ meta: {
      ...makeAgent({ id: "agent-test1", state: "running" }).meta,
      model: "codex:gpt-6.1-sol", tmux_session: "tmux-test1", manager: null,
    } }));
    const captured = await Bun.file(new URL(`fixtures/${fixture}`, import.meta.url)).text();
    const { readAgentTransient } = await import("./agents");
    for (const failed of [true, false]) {
      const output = failed ? captured : captured.replace("›", "• Working (1s • esc to interrupt)\n\n›");
      setPerAgentCaptureTmux(async () => output);
      let existsChecks = 0;
      setPerAgentExistsSync(() => ++existsChecks <= 1);
      await runPerAgentWatchdog("agent-test1", tempDir);
      const written = await readAgentTransient(agentDir);
      expect(written?.tmux_api_error).toBe(failed);
      expect(written?.tmux_rate_limited).toBe(false);
    }
  });

  test("model-safeguard output → tmux_api_safeguard=true (api_error/api_terms stay false)", async () => {
    setPerAgentCaptureTmux(async () =>
      "⏺ API Error: Fable 5's safeguards flagged this message (https://www.anthropic.com/legal/aup). Claude Code can't respond to this message with Fable 5.\n",
    );

    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", tempDir);

    const { readAgentTransient } = await import("./agents");
    const written = await readAgentTransient(agentDir);
    expect(written).not.toBeNull();
    expect(written!.tmux_api_safeguard).toBe(true);
    // The safeguard banner must NOT be misclassified as a recoverable error or
    // a Usage-Policy violation — that is the bug this state fixes.
    expect(written!.tmux_api_error).toBe(false);
    expect(written!.tmux_api_terms).toBe(false);
  });

  test("watchdog transient write PRESERVES an in-flight operation field", async () => {
    // A merge/resume has set an `operation` marker. The watchdog's 5s tick
    // writes its tmux snapshot via updateAgentTransient — the op MUST survive
    // (it routes through the shared RMW, not a fresh literal that omits it).
    const { setAgentOperation, readAgentTransient } = await import("./agents");
    await setAgentOperation(agentDir, { kind: "merging", pid: 4242, started_at_ms: 123 });

    setPerAgentCaptureTmux(async () => "ordinary output\n");
    let existsChecks = 0;
    setPerAgentExistsSync(() => {
      existsChecks++;
      return existsChecks <= 1;
    });

    await runPerAgentWatchdog("agent-test1", tempDir);

    const written = await readAgentTransient(agentDir);
    expect(written).not.toBeNull();
    // Watchdog's fields were written…
    expect(written!.updated_at_ms).toBe(1_700_000_000_000);
    expect(written!.watchdog_pid).toBe(process.pid);
    // …AND the operation marker survived.
    expect(written!.operation).toEqual({ kind: "merging", pid: 4242, started_at_ms: 123 });
  });

  test("sandbox proxy health-check restarts a dead proxy while tmux is alive", async () => {
    setPerAgentReadMeta(async () => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        yolo: false,
        model: "claude:sonnet",
        claude_pid: "999",
        sandbox: {
          enabled: true,
          rawAllow: [],
          domains: ["api.anthropic.com"],
        },
        sandbox_proxy_port: 43140,
        sandbox_proxy_pid: 12345,
      },
    }));
    setPerAgentCaptureTmux(async () => "ordinary output\n");
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 1);
    const checked: number[] = [];
    const restarted: Array<{ dir: string; port: number }> = [];
    setWatchdogSandboxProxyFns(
      async (port) => { checked.push(port); return false; },
      async (dir, port) => { restarted.push({ dir, port }); return 54321; },
    );

    await runPerAgentWatchdog("agent-test1", tempDir);

    expect(checked).toEqual([43140]);
    expect(restarted).toEqual([{ dir: agentDir, port: 43140 }]);
    expect(await Bun.file(join(agentDir, "agent.log")).text()).toContain("sandbox proxy restarted pid=54321");
  });

  test("watchdog does not race start.sh before the initial proxy pid is recorded", async () => {
    setPerAgentReadMeta(async () => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        yolo: false,
        model: "claude:sonnet",
        claude_pid: "",
        sandbox: {
          enabled: true,
          rawAllow: [],
          domains: ["api.anthropic.com"],
        },
        sandbox_proxy_port: 43140,
      },
    }));
    setPerAgentCaptureTmux(async () => "starting\n");
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 1);
    let healthChecks = 0;
    setWatchdogSandboxProxyFns(
      async () => { healthChecks++; return false; },
      async () => 54321,
    );

    await runPerAgentWatchdog("agent-test1", tempDir);

    expect(healthChecks).toBe(0);
    expect(await Bun.file(join(agentDir, "agent.log")).exists()).toBe(false);
  });
});

// ── tmux clients per tick ───────────────────────────────────────────────────

describe("runPerAgentWatchdog — one tmux client per steady-state tick", () => {
  let tempDir: string;
  let agentDir: string;

  function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });
  }

  /**
   * A fake `tmux` that records every spawn. It splits argv on ";" as tmux does
   * and answers each command the way real tmux 3.x did when measured: list-panes
   * prints its -F format once per pane (one live pane here), display-message -p
   * prints its message, capture-pane -p prints the pane, list-sessions prints
   * the session names. Both the old separate calls and a combined sequence get
   * realistic output, so the count is the only thing that differs.
   */
  function fakeTmux(pane: string) {
    const spawns: string[][] = [];
    const runner = (cmd: string[], _opts?: any): any => {
      spawns.push([...cmd]);
      let stdout = "";
      const commands: string[][] = [[]];
      for (const arg of cmd.slice(1)) {
        if (arg === ";") commands.push([]);
        else commands[commands.length - 1]!.push(arg);
      }
      for (const c of commands) {
        const fIdx = c.indexOf("-F");
        const format = fIdx >= 0 ? c[fIdx + 1]! : "#{pane_dead}";
        if (c[0] === "list-panes") stdout += format.replace("#{pane_dead}", "0") + "\n";
        else if (c[0] === "display-message") stdout += c[c.length - 1] + "\n";
        else if (c[0] === "capture-pane") stdout += pane;
        else if (c[0] === "list-sessions") stdout += "tmux-test1\n";
      }
      return { stdout: streamOf(stdout), stderr: streamOf(""), exited: Promise.resolve(0) };
    };
    return { runner, spawns };
  }

  beforeEach(async () => {
    const { mkdtemp } = await import("fs/promises");
    tempDir = await mkdtemp(join(tmpdir(), "ib-wd-one-tmux-"));
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test1");
    mkdirSync(agentDir, { recursive: true });

    // No capture / pane-probe overrides: the tick must use its real tmux path.
    resetPerAgentCaptureTmux();
    resetPerAgentProbeTmuxPane();
    resetPerAgentProbeTmuxSession();
    resetPerAgentVisibleCaptureTmux();
    resetWatchdogCaptureTmux();
    resetWatchdogReadAllAgents();
    setPerAgentReadMeta(async () => ({
      meta: {
        id: "agent-test1",
        session_id: "sid-123",
        tmux_session: "tmux-test1",
        prompt: "test",
        manager: "agent-mgr",
        created: "2026-03-05T00:00:00Z",
        created_epoch: 1000,
        worktree: true,
        worker: false,
        model: "claude:sonnet",
        claude_pid: "999",
      },
    }));
    setPerAgentDrain(async () => {});
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => {} });
    setWatchdogReadAck(async () => null);
    setWatchdogReadConfig(async () => ({} as any));
    setWatchdogListRepos(async () => [{ path: tempDir, name: "repo" }]);
    setSendSpawnRunner(() => ({ stdout: "", exitCode: 0 }) as any);
    setWatchdogNow(() => 1_700_000_000_000);
    clearAllAgentsCache();
    resetListTmuxSessionsCache();
  });

  afterEach(async () => {
    tmuxPollerSpawnCtx.reset();
    resetWatchdogSpawnRunner();
    resetPerAgentExistsSync();
    resetPerAgentReadMeta();
    resetPerAgentReadState();
    resetPerAgentSleep();
    resetPerAgentDrain();
    resetPerAgentSpawnBroker();
    resetWatchdogReadAck();
    resetWatchdogReadConfig();
    resetWatchdogListRepos();
    resetSendSpawnRunner();
    resetWatchdogNow();
    clearAllAgentsCache();
    resetListTmuxSessionsCache();
    const { rm } = await import("fs/promises");
    await rm(tempDir, { recursive: true, force: true });
  });

  /** Run `ticks` full ticks for an agent whose stored state is `state`, and
   *  return the number of tmux clients each tick started. */
  async function tmuxClientsPerTick(state: "running" | "complete" | "waiting", ticks: number): Promise<number[]> {
    const tmux = fakeTmux("Claude Code v1.0.0\n[USER TASK]\nno shells\n");
    tmuxPollerSpawnCtx.set(tmux.runner);
    setWatchdogSpawnRunner(tmux.runner);
    setPerAgentReadState(async () => state);
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= ticks);
    // The loop sleeps once at the end of every tick: count the spawns since
    // the previous sleep.
    const perTick: number[] = [];
    let seen = 0;
    setPerAgentSleep(async () => {
      perTick.push(tmux.spawns.length - seen);
      seen = tmux.spawns.length;
    });

    await runPerAgentWatchdog("agent-test1", tempDir);

    expect(tmux.spawns.every((cmd) => cmd[0] === "tmux")).toBe(true);
    return perTick;
  }

  test("a running agent starts exactly one tmux client per tick", async () => {
    expect(await tmuxClientsPerTick("running", 3)).toEqual([1, 1, 1]);
  });

  test("a complete agent starts exactly one tmux client per tick", async () => {
    expect(await tmuxClientsPerTick("complete", 3)).toEqual([1, 1, 1]);
  });

  test("a waiting agent starts exactly one tmux client per tick", async () => {
    // Includes the first tick, whose cold agent snapshot is read from disk.
    expect(await tmuxClientsPerTick("waiting", 3)).toEqual([1, 1, 1]);
  });

  /**
   * A fake `tmux` whose one-client tick sequence fails as scripted and whose
   * exact has-session probe answers as scripted (both through the real
   * parsers). Every other command succeeds with no output.
   */
  function failingTmux(
    sequence: { exitCode: number; stdout: (nonce: string) => string; stderr: string },
    hasSession: { exitCode: number; stderr: string },
  ) {
    const spawns: string[][] = [];
    const runner = (cmd: string[], _opts?: any): any => {
      spawns.push([...cmd]);
      let result = { exitCode: 0, stdout: "", stderr: "" };
      if (cmd.includes("list-panes")) {
        const nonce = cmd[cmd.indexOf("-F") + 1]!.split(" ")[0]!;
        result = { exitCode: sequence.exitCode, stdout: sequence.stdout(nonce), stderr: sequence.stderr };
      } else if (cmd[1] === "has-session") {
        result = { exitCode: hasSession.exitCode, stdout: "", stderr: hasSession.stderr };
      }
      return { stdout: streamOf(result.stdout), stderr: streamOf(result.stderr), exited: Promise.resolve(result.exitCode) };
    };
    return { runner, spawns };
  }

  const noServer = "error connecting to /private/tmp/tmux-501/default (No such file or directory)";
  const errorRouting = [
    {
      // The sequence's own stderr even claims absence: only has-session decides.
      name: "list-panes fails, has-session live → preserve, no grace",
      sequence: { exitCode: 1, stdout: () => "", stderr: "can't find session: tmux-test1" },
      hasSession: { exitCode: 0, stderr: "" },
      grace: false,
    },
    {
      name: "no server, has-session unknown → preserve, no grace",
      sequence: { exitCode: 1, stdout: () => "", stderr: noServer },
      hasSession: { exitCode: 1, stderr: noServer },
      grace: false,
    },
    {
      name: "capture fails after a valid metadata prefix, has-session missing → grace starts",
      sequence: { exitCode: 1, stdout: (n: string) => `${n} 0\n${n} end\n`, stderr: "can't find window: 0" },
      hasSession: { exitCode: 1, stderr: "can't find session: tmux-test1" },
      grace: true,
    },
  ];

  for (const c of errorRouting) {
    test(`combined-call error routing: ${c.name}`, async () => {
      const tmux = failingTmux(c.sequence, c.hasSession);
      tmuxPollerSpawnCtx.set(tmux.runner);
      setWatchdogSpawnRunner(tmux.runner);
      setPerAgentReadState(async () => "running");
      let existsChecks = 0;
      setPerAgentExistsSync(() => ++existsChecks <= 2);
      setPerAgentSleep(async () => {});

      await runPerAgentWatchdog("agent-test1", tempDir);

      // Every tick: the one combined call failed, then the exact has-session probe.
      expect(tmux.spawns.filter((cmd) => cmd.includes("list-panes")).length).toBe(2);
      expect(tmux.spawns.filter((cmd) => cmd[1] === "has-session").length).toBe(2);
      const log = await Bun.file(join(agentDir, "agent.log")).text();
      if (c.grace) {
        expect(log).toContain("tmux lifecycle ended — starting 10s grace period");
        expect(log).toContain(`capture=${c.sequence.stderr}; probe=${c.hasSession.stderr}`);
        expect(log).not.toContain("preserving watchdog");
      } else {
        expect(log).toContain(`tmux observation unavailable — preserving watchdog: capture=${c.sequence.stderr}`);
        expect(log).not.toContain("grace period");
      }
    });
  }
});

describe("watchdog autoprompt", () => {
  let tempDir: string;
  let agentDir: string;

  beforeEach(() => {
    clearTrackers();
    tempDir = mkdtempSync(join(tmpdir(), "ib-wd-autoprompt-"));
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-ap1");
    mkdirSync(agentDir, { recursive: true });
    setWatchdogReadConfig(async () => ({} as any));
    setPerAgentDrain(async () => {});
    setPerAgentOutboxWatch(() => ({ close() {} }));
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => {} });
    setPerAgentProbeTmuxSession(async () => ({ status: "live" }));
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
  });

  afterEach(() => {
    clearTrackers();
    resetWatchdogReadConfig();
    resetPerAgentDrain();
    resetPerAgentOutboxWatch();
    resetPerAgentSpawnBroker();
    resetPerAgentExistsSync();
    resetPerAgentCaptureTmux();
    resetPerAgentProbeTmuxSession();
    resetPerAgentProbeTmuxPane();
    resetPerAgentReadMeta();
    resetPerAgentReadState();
    resetPerAgentSleep();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("global tick() triggers autoprompt on threshold crossings and avoids duplicate sends", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "You have {CONTEXT} percent context left.",
      thresholds: [50, 30, 10],
    }));
    let pct = 60;
    autopromptContextReaderCtx.set(async () => pct);
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    const a = makeAgent({
      id: "agent-ap1",
      repoPath: tempDir,
      state: "running",
      meta: {
        id: "agent-ap1",
        session_id: "sess-ap1",
        tmux_session: "tmux-ap1",
        prompt: "work",
        manager: null,
        created: "2026-12-08T00:00:00Z",
        created_epoch: 1796688000,
        worktree: true,
        worker: true,
        agentType: "worker",
        model: "claude:opus",
        claude_pid: "9999",
      },
    });

    await tick([a]);
    expect(sent).toEqual([]);

    pct = 48;
    await tick([a]);
    expect(sent).toEqual(["You have 48 percent context left."]);

    await tick([a]);
    expect(sent).toHaveLength(1);

    pct = 29;
    await tick([a]);
    expect(sent).toEqual([
      "You have 48 percent context left.",
      "You have 29 percent context left.",
    ]);
  });

  test("runPerAgentWatchdog parses Codex footer, persists autoprompt_fired, and hydrates across restarts", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Heads up: {CONTEXT}% left",
      thresholds: [50, 30, 10],
    }));
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    const codexMeta = {
      id: "agent-ap1",
      session_id: "sess-1",
      tmux_session: "tmux-ap1",
      prompt: "work",
      manager: null,
      created: "2026-12-08T00:00:00Z",
      created_epoch: 1796688000,
      worktree: true,
      worker: true,
      agentType: "worker",
      model: "codex:gpt-5.1-codex",
      claude_pid: "9999",
    };

    // First watchdog lifetime: Codex footer drops to 45% → crosses 50 and persists
    setPerAgentReadMeta(async () => ({ meta: { ...codexMeta } }));
    setPerAgentReadState(async () => "running");
    setPerAgentCaptureTmux(async () => "›\n  GPT-6.2-Astra high · Context 45% left · weekly 80% left\n");
    let existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 1);
    setPerAgentSleep(async () => {});

    await runPerAgentWatchdog("agent-ap1", tempDir);
    expect(sent).toEqual(["Heads up: 45% left"]);

    const transientAfterFirst = await Bun.file(join(agentDir, "meta.transient.json")).json();
    expect(transientAfterFirst.autoprompt_fired).toEqual([50]);

    // Second watchdog lifetime (simulating pause/resume): still at 42% → 50 is already hydrated, does NOT re-send;
    // then next tick drops to 28% → fires 30!
    let tickNum = 0;
    setPerAgentCaptureTmux(async () => {
      tickNum++;
      return tickNum === 1
        ? "›\n  GPT-6.2-Astra high · Context 42% left · weekly 80% left\n"
        : "›\n  GPT-6.2-Astra high · Context 28% left · weekly 80% left\n";
    });
    existsChecks = 0;
    setPerAgentExistsSync(() => ++existsChecks <= 2);

    await runPerAgentWatchdog("agent-ap1", tempDir);
    expect(sent).toEqual(["Heads up: 45% left", "Heads up: 28% left"]);

    const transientAfterSecond = await Bun.file(join(agentDir, "meta.transient.json")).json();
    expect(transientAfterSecond.autoprompt_fired).toEqual([50, 30]);
  });

  test("runPerAgentWatchdog checks autoprompt for --no-worktree / repo-coordinator agents without <agentDir>/repo", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Repo coordinator: {CONTEXT}% left",
      thresholds: [50],
    }));
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    // No <agentDir>/repo directory exists on disk — only agentDir itself exists!
    const coordMeta = {
      id: "agent-ap1",
      session_id: "sess-rc",
      tmux_session: "tmux-rc",
      prompt: "coordinate",
      manager: null,
      created: "2026-12-08T00:00:00Z",
      created_epoch: 1796688000,
      worktree: false,
      worker: false,
      agentType: "repo-coordinator",
      model: "fugu:fugu-ultra",
      claude_pid: "8888",
    };

    let brokerCalls = 0;
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => { brokerCalls++; } });
    setPerAgentReadMeta(async () => ({ meta: { ...coordMeta } }));
    setPerAgentReadState(async () => "running");
    setPerAgentCaptureTmux(async () => "›\n  fugu-ultra high · Context 28% left · weekly 46% left\n");
    let checks = 0;
    setPerAgentExistsSync((p) => {
      // Real filesystem check on first tick verifies watchdog checks agentDir (NOT agentDir/repo!)
      checks++;
      return checks <= 1 && existsSync(p);
    });
    setPerAgentSleep(async () => {});

    await runPerAgentWatchdog("agent-ap1", tempDir);
    expect(brokerCalls).toBe(0);
    expect(sent).toEqual(["Repo coordinator: 28% left"]);
  });

  test("two overlapping watchdogs (fast pause/resume) claim a threshold crossing only once", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Overlap check: {CONTEXT}% left",
      thresholds: [50],
    }));
    const sent: string[] = [];
    autopromptSenderCtx.set(async (_a, msg) => { sent.push(msg); return { ok: true }; });

    const meta = {
      id: "agent-ap1",
      session_id: "sess-ov",
      tmux_session: "tmux-ov",
      prompt: "work",
      manager: null,
      created: "2026-12-08T00:00:00Z",
      created_epoch: 1796688000,
      worktree: false,
      worker: true,
      agentType: "worker",
      model: "codex:gpt-5.1-codex",
      claude_pid: "7777",
    };

    setPerAgentReadMeta(async () => ({ meta: { ...meta } }));
    setPerAgentReadState(async () => "running");
    setPerAgentCaptureTmux(async () => "›\n  GPT-6.2-Astra high · Context 44% left · weekly 80% left\n");
    let totalChecks = 0;
    setPerAgentExistsSync(() => ++totalChecks <= 2);
    setPerAgentSleep(async () => {});

    // Run two watchdogs concurrently on the same agentDir with empty initial state
    await Promise.all([
      runPerAgentWatchdog("agent-ap1", tempDir),
      runPerAgentWatchdog("agent-ap1", tempDir),
    ]);
    expect(sent).toEqual(["Overlap check: 44% left"]);
  });
});
