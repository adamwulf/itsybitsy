import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout, spyOn } from "bun:test";
import { dirname, join } from "path";
import { chmod, mkdtemp, rm, readFile, readdir, mkdir, open, stat } from "fs/promises";
import { tmpdir } from "os";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import {
  BOUNCE_RESTART_NOTICE,
  BOUNCE_SIGNAL,
  bounceNoticeCtx,
  bounceWatch,
  IB_COORDINATOR_SESSION,
  COORDINATOR_REMOTE_CONTROL_NAME,
  buildSystemCoordinatorSettings,
  sanitizeTmuxInput,
  ensureSystemCoordinator,
  acquireSystemCoordinator,
  takeCoordinatorPaneWarning,
  waitForCoordinatorPaneRegistration,
  releaseSystemCoordinator,
  restartSystemCoordinator,
  detectSystemCoordinatorState,
  coordinatorSpawnCtx,
  coordinatorSenderPanePid,
  localCoordinatorLaunchPanePid,
  localRegisteredCoordinatorPanePid,
  setCoordinatorHome,
  resetCoordinatorHome,
  setCoordinatorSleepFn,
  resetCoordinatorSleepFn,
  buildPerRepoCoordinatorSettings,
  perRepoCoordinatorPrompt,
  coordinatorIdFromFolderName,
  getCoordinatorAgentId,
  checkCoordinatorExists,
  getRepoBasename,
  getLastCoordinatorSpawnMode,
  discardSystemCoordinator,
  waitForCoordinatorReady,
  restartSystemCoordinatorFresh,
  isCoordinatorRestartCommand,
  COORDINATOR_RESTART_COMMANDS,
  isPermissionPrompt,
  isCoordinatorAutoAcceptablePrompt,
  classifyClaudeStartupPrompt,
  autoAcceptCoordinatorPrompt,
  pollSystemCoordinator,
  classifyCoordinatorState,
  resetCoordinatorPollLogState,
  flushCoordinatorAutoprompt,
  coordinatorAutopromptSendCtx,
  coordinatorOutboxDrainCtx,
  isCoordinatorReadyForAutoprompt,
  getActiveSystemCoordinatorCli,
  getActiveSystemCoordinatorModel,
  getActiveSystemCoordinatorSessionId,
  getVerifiedSystemCodexLaunch,
  captureSystemCodexCoordinator,
  captureSystemCoordinatorDisplay,
  sendSystemCodexDraft,
  isSystemCoordinatorDeliveryPaneLive,
  recordSystemCodexSession,
  acknowledgeSystemCodexStartup,
  systemCodexStartupPrompt,
  systemCoordinatorSessionProbeArgs,
  type SystemCodexPane,
  shouldDeferSystemCoordinatorDelivery,
} from "./coordinator";
import { processStartEpochSecondsCtx } from "./agents";
import { SYSTEM_CODEX_LAUNCH_ENV, systemCodexNonceCtx, systemCodexProcessTableCtx } from "./peers/remote-start-caller";
import { lmStudioSpawnCtx } from "./lmstudio";
import { encodeClaudeProjectPath } from "./auto-compact";
import { spawnCtx as tmuxSpawnCtx } from "./tmux-poller";
import { setWatchLogPath, resetWatchLogPath } from "./watch-log";
import { STARTUP_MARKERS } from "./parse-state";
import { setUserHome, resetUserHome } from "./home";
import { fetchCtx as telegramFetchCtx } from "./channels/telegram-client";
import { writeSystemTurnState } from "./system-coordinator-state";
import { flock, LOCK_EX, LOCK_NB } from "./file-lock";
import { isValidAgentId, isValidTmuxSession } from "./validation";
import { autopromptConfigResolverCtx, recordClaudeContextRemaining } from "./autoprompt-core";
import { waitFor } from "./test-utils";
import { mockCoordinatorCodexConfig } from "./test-codex-config";

beforeEach(() => {
  autopromptConfigResolverCtx.set(async () => null);
  coordinatorAutopromptSendCtx.set(async () => ({ ok: true, stderr: "" }));
  coordinatorOutboxDrainCtx.set(async () => {});
});
afterEach(() => {
  autopromptConfigResolverCtx.reset();
  coordinatorAutopromptSendCtx.reset();
  coordinatorOutboxDrainCtx.reset();
});

// The system-coordinator lifecycle tests drive real async work — git init /
// settings writes through the injected spawn contexts and readiness polling.
// Even with sleepFn stubbed, the timeout and retry paths can exceed Bun's 5s
// default per-test timeout on a loaded machine. Raise the bound
// so this file passes standalone (matching index/ib-commands/watchdog test
// files). This only changes how long a stuck test waits before failing — every
// assertion is unaffected.
setDefaultTimeout(60_000);

describe("IB_COORDINATOR_SESSION", () => {
  test("has expected session name", () => {
    expect(IB_COORDINATOR_SESSION).toBe("ib-coordinator");
  });
});

describe("buildSystemCoordinatorSettings", () => {
  // Isolate the home dir (via setUserHome) so these tests read the
  // embedded `_all.md` / `system-coordinator.md` layers rather than the developer's
  // customized files. Without this, any extra entry the user has added locally
  // leaks into the test assertions.
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "sys-coord-settings-"));
    setUserHome(tempHome);
    // Populate with embedded defaults (including _all.md and system-coordinator.md)
    // so loadAgentType works and returns the unmodified layers.
    await (await import("./agent-types")).ensureAgentTypesDir();
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("returns permissions object with allow and deny", async () => {
    const settings = await buildSystemCoordinatorSettings();
    expect(settings).toHaveProperty("permissions");
    expect(settings.permissions).toHaveProperty("allow");
    expect(settings.permissions).toHaveProperty("deny");
  });

  // The scheduling tools come from the embedded system-coordinator.md layer: the watchdog
  // does not notify @system about agents in other repos, so it schedules its
  // own check-ins (the coordinator wait hint in hooks/wait-hint.ts names them).
  test("allows Bash(ib:*), ToolSearch, and the scheduling tools", async () => {
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.allow).toEqual([
      "Bash(ib:*)", "ToolSearch", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList",
    ]);
  });

  test("does not deny unqualified Bash (would remove tool entirely)", async () => {
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.deny).not.toContain("Bash");
  });

  test("denies all file access tools", async () => {
    const settings = await buildSystemCoordinatorSettings();
    const deny = settings.permissions.deny;
    expect(deny).toContain("Read");
    expect(deny).toContain("Write");
    expect(deny).toContain("Edit");
    expect(deny).toContain("Glob");
    expect(deny).toContain("Grep");
    expect(deny).not.toContain("MultiEdit");
    expect(deny).not.toContain("LS");
  });

  test("final settings contain no obsolete permission tool names", async () => {
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.allow).not.toContain("MultiEdit");
    expect(settings.permissions.allow).not.toContain("LS");
    expect(settings.permissions.deny).not.toContain("MultiEdit");
    expect(settings.permissions.deny).not.toContain("LS");
  });

  test("denies web access tools", async () => {
    const settings = await buildSystemCoordinatorSettings();
    const deny = settings.permissions.deny;
    expect(deny).toContain("WebFetch");
    expect(deny).toContain("WebSearch");
  });

  test("denies agent/task spawning tools", async () => {
    const settings = await buildSystemCoordinatorSettings();
    const deny = settings.permissions.deny;
    expect(deny).toContain("Task");
    expect(deny).toContain("TaskCreate");
    expect(deny).toContain("TaskOutput");
    expect(deny).toContain("Agent");
  });

  test("denies other restricted tools", async () => {
    const settings = await buildSystemCoordinatorSettings();
    const deny = settings.permissions.deny;
    expect(deny).toContain("NotebookEdit");
    expect(deny).toContain("KillShell");
    expect(deny).toContain("EnterPlanMode");
    expect(deny).toContain("ExitPlanMode");
  });

  test("deny list has exactly 15 entries (embedded layers add nothing)", async () => {
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.deny).toHaveLength(15);
  });

  test("returns fresh arrays on each call (no shared mutation)", async () => {
    const a = await buildSystemCoordinatorSettings();
    const b = await buildSystemCoordinatorSettings();
    expect(a.permissions.allow).not.toBe(b.permissions.allow);
    expect(a.permissions.deny).not.toBe(b.permissions.deny);
    a.permissions.allow.push("extra");
    expect(b.permissions.allow).not.toContain("extra");
  });

  test("merges system-coordinator.md allow entries into final allow list", async () => {
    // Edit ~/.itsybitsy/agent-types/system-coordinator.md to add a custom permission
    const systemPath = join(tempHome, ".itsybitsy", "agent-types", "system-coordinator.md");
    await Bun.write(
      systemPath,
      `---
name: system-coordinator
description: System coordinator layer (permissions, prompt and optional model for @system)
spawnable: false
permissions:
  allow:
    - "Bash(echo:*)"
  deny: []
---
`,
    );
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.allow).toContain("Bash(echo:*)");
    // Hardcoded floor still present
    expect(settings.permissions.allow).toContain("Bash(ib:*)");
    expect(settings.permissions.allow).toContain("ToolSearch");
  });

  test("merges _all.md allow entries into final allow list", async () => {
    const allPath = join(tempHome, ".itsybitsy", "agent-types", "_all.md");
    await Bun.write(
      allPath,
      `---
name: _all
description: Permissions and prompt prefix applied to every agent
spawnable: false
permissions:
  allow:
    - "Bash(date:*)"
  deny: []
---
`,
    );
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.allow).toContain("Bash(date:*)");
  });

  test("merges system-coordinator.md deny entries into final deny list", async () => {
    const systemPath = join(tempHome, ".itsybitsy", "agent-types", "system-coordinator.md");
    await Bun.write(
      systemPath,
      `---
name: system-coordinator
description: System coordinator layer (permissions, prompt and optional model for @system)
spawnable: false
permissions:
  allow: []
  deny:
    - SomeCustomTool
---
`,
    );
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.deny).toContain("SomeCustomTool");
    // Hardcoded floor still present
    expect(settings.permissions.deny).toContain("Read");
  });

  test("silently drops system-coordinator.md allow entry that conflicts with hardcoded deny", async () => {
    // Read is in SYSTEM_COORDINATOR_DENY, so a layer that tries to allow it must be dropped
    const systemPath = join(tempHome, ".itsybitsy", "agent-types", "system-coordinator.md");
    await Bun.write(
      systemPath,
      `---
name: system-coordinator
description: System coordinator layer (permissions, prompt and optional model for @system)
spawnable: false
permissions:
  allow:
    - Read
  deny: []
---
`,
    );
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.deny).toContain("Read");
    expect(settings.permissions.allow).not.toContain("Read");
  });

  test("silently drops _all.md allow entry that conflicts with hardcoded deny", async () => {
    const allPath = join(tempHome, ".itsybitsy", "agent-types", "_all.md");
    await Bun.write(
      allPath,
      `---
name: _all
description: Permissions and prompt prefix applied to every agent
spawnable: false
permissions:
  allow:
    - Write
  deny: []
---
`,
    );
    const settings = await buildSystemCoordinatorSettings();
    expect(settings.permissions.deny).toContain("Write");
    expect(settings.permissions.allow).not.toContain("Write");
  });
});

// -------------------------------------------------------------------
// sanitizeTmuxInput
// -------------------------------------------------------------------
describe("sanitizeTmuxInput", () => {
  test("passes through normal text", () => {
    expect(sanitizeTmuxInput("Hello, world!")).toBe("Hello, world!");
  });

  test("strips null byte", () => {
    expect(sanitizeTmuxInput("abc\x00def")).toBe("abcdef");
  });

  test("strips Ctrl-C (0x03)", () => {
    expect(sanitizeTmuxInput("hello\x03world")).toBe("helloworld");
  });

  test("strips Ctrl-D (0x04)", () => {
    expect(sanitizeTmuxInput("hello\x04world")).toBe("helloworld");
  });

  test("strips Escape (0x1B)", () => {
    expect(sanitizeTmuxInput("hello\x1Bworld")).toBe("helloworld");
  });

  test("strips DEL (0x7F)", () => {
    expect(sanitizeTmuxInput("hello\x7Fworld")).toBe("helloworld");
  });

  test("strips newline (0x0A) and carriage return (0x0D)", () => {
    expect(sanitizeTmuxInput("line1\nline2\r")).toBe("line1line2");
  });

  test("bracketed paste preserves line feeds and drops terminal controls", () => {
    expect(sanitizeTmuxInput("one\r\ntwo🌲\x1b\u009b\x07\nthree", { multiline: true })).toBe("one\ntwo🌲\nthree");
  });

  test("strips tab (0x09)", () => {
    expect(sanitizeTmuxInput("col1\tcol2")).toBe("col1col2");
  });

  test("preserves space (0x20)", () => {
    expect(sanitizeTmuxInput("hello world")).toBe("hello world");
  });

  test("preserves unicode", () => {
    expect(sanitizeTmuxInput("hello 🌍 world")).toBe("hello 🌍 world");
  });

  test("strips all C0 controls in mixed text", () => {
    expect(sanitizeTmuxInput("\x01\x02hello\x03\x04 world\x1B\x7F!")).toBe("hello world!");
  });

  test("returns empty string for all-control input", () => {
    expect(sanitizeTmuxInput("\x00\x01\x02\x03\x1B\x7F")).toBe("");
  });

  test("returns empty string for empty input", () => {
    expect(sanitizeTmuxInput("")).toBe("");
  });
});

// -------------------------------------------------------------------
// Helper: mock spawn for coordinator and tmux-poller contexts
// -------------------------------------------------------------------
function mockStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { c.close(); } });
}

/** Create a spawn mock that routes commands to different handlers based on the command. */
function createCommandRouter(handlers: Record<string, { stdout?: string; exitCode?: number }>) {
  return (cmd: string[], _opts?: any) => {
    // Build a key from the command for matching
    const cmdStr = cmd.join(" ");
    for (const [pattern, response] of Object.entries(handlers)) {
      if (cmdStr.includes(pattern)) {
        return {
          stdout: mockStream(response.stdout ?? ""),
          stderr: emptyStream(),
          exited: Promise.resolve(response.exitCode ?? 0),
        };
      }
    }
    // Default: success with no output
    return {
      stdout: mockStream(""),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    };
  };
}

// -------------------------------------------------------------------
// ensureSystemCoordinator
// -------------------------------------------------------------------
describe("ensureSystemCoordinator", () => {
  let tmpDir: string;
  let typesHome: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-test-"));
    setCoordinatorHome(tmpDir);
    // Isolate the home dir (via setUserHome) for agent-types loading
    // so buildSystemCoordinatorSettings reads the embedded `_all.md`/`system-coordinator.md`
    // layers, not the developer's customized ones (which would leak extra allow
    // entries into the assertions).
    typesHome = await mkdtemp(join(tmpdir(), "coord-types-home-"));
    setUserHome(typesHome);
    // Redirect the watch log into the temp home so the new [coordinator]
    // resume/ready log lines don't touch the developer's real ~/.itsybitsy.
    setWatchLogPath(join(tmpDir, "watch.log"));
    setCoordinatorSleepFn(async () => {}); // No-op sleep for tests
    // Stub tmuxSpawnCtx so waitForCoordinatorReady's capture returns
    // a "ready" marker on the first poll. Individual tests can override.
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("Claude Code v1.0.0"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorSleepFn();
    resetWatchLogPath();
    resetUserHome();
    await rm(tmpDir, { recursive: true, force: true });
    await rm(typesHome, { recursive: true, force: true });
  });

  test("returns session name when session already exists", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({
      "has-session": { exitCode: 0 },
    }));

    const result = await ensureSystemCoordinator();
    expect(result).toBe("ib-coordinator");
  });

  test.each(["launch poll", "watcher poll"])("publishes yellow after the %s finds readiness and waits for red on shutdown", async (readyBy) => {
    const configDir = join(typesHome, ".itsybitsy");
    await mkdir(configDir, { recursive: true });
    await Bun.write(join(configDir, "config.json"), JSON.stringify({ channels: { telegram: { bot_token: "fake-token" } } }));
    await Bun.write(join(tmpDir, "telegram-name-status.json"), JSON.stringify({ applied: "stopped", baseName: "Winston" }));
    writeSystemTurnState("running", tmpDir);
    const names: string[] = [];
    let remoteName = "Winston 🔴";
    let redAborted = false;
    const redRequest = Promise.withResolvers<void>();
    const redResponse = Promise.withResolvers<void>();
    telegramFetchCtx.set(async (url, init) => {
      if (new URL(String(url)).pathname.endsWith("/getMyName")) {
        return Response.json({ ok: true, result: { name: remoteName } });
      }
      const { name } = JSON.parse(String(init?.body));
      names.push(name);
      remoteName = name;
      if (name === "Winston 🔴") {
        redRequest.resolve();
        if (readyBy === "watcher poll") {
          await new Promise<void>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener("abort", () => {
              redAborted = true;
              reject(signal.reason);
            }, { once: true });
          });
        } else {
          await redResponse.promise;
        }
      }
      return Response.json({ ok: true, result: true });
    });
    const status = { exitCode: 1 };
    const router = createCommandRouter({ "has-session": status, "new-session": { stdout: "%4" } });
    coordinatorSpawnCtx.set((cmd, opts) => {
      if (cmd.includes("new-session")) status.exitCode = 0;
      if (cmd.includes("kill-session")) status.exitCode = 1;
      return router(cmd, opts);
    });
    const idlePane = await Bun.file("src/fixtures/claude-idle-shortcuts.txt").text();
    const startingPane = readyBy === "watcher poll" ? "starting Claude" : idlePane;
    tmuxSpawnCtx.set(createCommandRouter({ "capture-pane": { stdout: startingPane } }));

    try {
      await acquireSystemCoordinator();
      await ensureSystemCoordinator();
      if (readyBy === "watcher poll") {
        expect(names).toEqual([]);
        tmuxSpawnCtx.set(createCommandRouter({ "capture-pane": { stdout: idlePane } }));
        await pollSystemCoordinator(true);
      }
      await waitFor(() => names.includes("Winston 🟡"), { message: "ready coordinator to publish yellow" });
      const expected = ["Winston 🟡"];
      if (readyBy === "watcher poll") {
        writeSystemTurnState("running", tmpDir);
        tmuxSpawnCtx.set(createCommandRouter({ "capture-pane": { stdout: "You've hit your limit for the day" } }));
        await waitFor(async () => {
          expect(await pollSystemCoordinator(true)).toBe("rate_limited");
          return names.includes("Winston 🟢");
        }, { message: "watcher to reconcile a turn whose rename did not run" });
        expected.push("Winston 🟢");
        writeSystemTurnState("waiting", tmpDir);
        await waitFor(async () => {
          await pollSystemCoordinator(true);
          return remoteName === "Winston 🟡";
        }, { message: "watcher's yellow update before shutdown" });
        expected.push("Winston 🟡");
      }
      let released = false;
      const release = releaseSystemCoordinator().then(() => { released = true; });
      try {
        await Promise.race([redRequest.promise, release]);
        expect(names).toEqual([...expected, "Winston 🔴"]);
        expect(released).toBe(false);
      } finally {
        redResponse.resolve();
        await waitFor(() => released, { message: "coordinator release to finish after the red attempt" });
        await release;
      }
      expect(redAborted).toBe(readyBy === "watcher poll");
      if (redAborted) {
        const cache = await Bun.file(join(tmpDir, "telegram-name-status.json")).json();
        expect(cache).toEqual({ failures: 0 });
        // Telegram applied red before the deadline interrupted its response.
        // The replacement has reached an idle prompt without running a turn.
        status.exitCode = 0;
        tmuxSpawnCtx.set(createCommandRouter({ "capture-pane": { stdout: idlePane } }));
        await waitFor(async () => {
          await pollSystemCoordinator(true);
          return remoteName === "Winston 🟡";
        }, { message: "replacement to recover from a red rename without an acknowledged response" });
        expect(names).toEqual([...expected, "Winston 🔴", "Winston 🟡"]);
      }
    } finally {
      telegramFetchCtx.reset();
    }
  });

  test("bounds last-watcher shutdown when another rename holds the lock", async () => {
    const configDir = join(typesHome, ".itsybitsy");
    await mkdir(configDir, { recursive: true });
    await Bun.write(join(configDir, "config.json"), JSON.stringify({ channels: { telegram: { bot_token: "fake-token" } } }));
    coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 1 } }));
    const lock = await open(join(tmpDir, ".telegram-name-status.lock"), "a", 0o600);
    let requests = 0;
    telegramFetchCtx.set(async () => {
      requests++;
      return Response.json({ ok: true, result: { name: "Winston" } });
    });
    expect(flock(lock.fd, LOCK_EX | LOCK_NB)).toBe(0);
    let released = false;
    const release = releaseSystemCoordinator().then(() => { released = true; });
    try {
      await waitFor(() => released, { message: "shutdown to reach its deadline while the Telegram rename lock is held" });
      expect(requests).toBe(0);
    } finally {
      await lock.close();
      await release;
      telegramFetchCtx.reset();
    }
  });

  test.each(["before renaming", "during name lookup"])("skips red when a replacement coordinator appears %s", async when => {
    const configDir = join(typesHome, ".itsybitsy");
    await mkdir(configDir, { recursive: true });
    await Bun.write(join(configDir, "config.json"), JSON.stringify({ channels: { telegram: { bot_token: "fake-token" } } }));
    let replacementPresent = when === "before renaming";
    let checks = 0;
    coordinatorSpawnCtx.set(cmd => {
      const hasSession = cmd.includes("has-session");
      if (hasSession) checks++;
      return { stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(hasSession && !replacementPresent ? 1 : 0) };
    });
    const methods: string[] = [];
    telegramFetchCtx.set(async url => {
      methods.push(new URL(String(url)).pathname.split("/").at(-1)!);
      replacementPresent = true;
      return Response.json({ ok: true, result: { name: "Winston 🟡" } });
    });
    try {
      await releaseSystemCoordinator();
      expect(checks).toBe(when === "before renaming" ? 1 : 2);
      expect(methods).toEqual(when === "before renaming" ? [] : ["getMyName"]);
    } finally {
      telegramFetchCtx.reset();
    }
  });

  test("keeps legacy Claude OAuth entry available without a startup banner", async () => {
    tmuxSpawnCtx.set(createCommandRouter({ "capture-pane": { stdout: "Paste code here if prompted >\n" } }));
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(false);
  });

  describe("after ib bounce", () => {
    let events: string[];
    const markerPath = () => join(tmpDir, "coordinator-bounce.json");

    beforeEach(async () => {
      events = [];
      tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => {
        events.push("ready poll");
        return { stdout: mockStream("Claude Code v1.0.0"), stderr: emptyStream(), exited: Promise.resolve(0) };
      });
      bounceNoticeCtx.set(async (message) => {
        events.push(message);
        return { ok: true, stderr: "" };
      });
      await Bun.write(markerPath(), JSON.stringify({ bounced_at: 0 }));
    });

    afterEach(() => {
      bounceNoticeCtx.reset();
    });

    test("sends the restart notice once the launched session is ready", async () => {
      const router = createCommandRouter({ "has-session": { exitCode: 1 } });
      coordinatorSpawnCtx.set((cmd: string[], opts?: any) => {
        // The launched session's SessionStart hook deletes the marker.
        if (cmd.includes("send-keys") && cmd.some((arg) => arg.startsWith("claude "))) rmSync(markerPath());
        return router(cmd, opts);
      });

      await ensureSystemCoordinator();

      expect(events.filter((e) => e === BOUNCE_RESTART_NOTICE)).toHaveLength(1);
      expect(events.at(-1)).toBe(BOUNCE_RESTART_NOTICE);
      expect(events).toContain("ready poll");
    });

    test("sends nothing when the coordinator session was already running", async () => {
      coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 0 } }));
      await ensureSystemCoordinator();
      expect(events).not.toContain(BOUNCE_RESTART_NOTICE);
    });

    test("sends nothing on a launch without the marker", async () => {
      rmSync(markerPath());
      coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 1 } }));
      await ensureSystemCoordinator();
      expect(events).not.toContain(BOUNCE_RESTART_NOTICE);
    });
  });

  test("creates session when none exists", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return {
          stdout: mockStream(""),
          stderr: emptyStream(),
          exited: Promise.resolve(1), // No session
        };
      }
      return {
        stdout: mockStream(""),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      };
    });

    const result = await ensureSystemCoordinator();
    expect(result).toBe("ib-coordinator");

    // Verify the sequence of tmux commands
    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("has-session"))).toBe(true);
    expect(cmdStrs.some((c) => c.includes("new-session"))).toBe(true);
    expect(cmdStrs.some((c) => c.includes("send-keys") && c.includes("claude --model"))).toBe(true);
    // No tmux send-keys -l (literal paste) command should fire — the prompt is
    // delivered as a positional arg to claude on the same send-keys command.
    expect(cmdStrs.some((c) => c.includes("send-keys") && c.includes("-l"))).toBe(false);
    // The new-session command must pass `bash` as the pane command so the
    // launch line's POSIX `$(cat …)` substitution works regardless of the
    // user's default $SHELL (fish uses `(…)` and would silently misbehave).
    const newSession = commands.find((c) => c.includes("new-session"));
    expect(newSession).toBeDefined();
    expect(newSession![newSession!.length - 1]).toBe("bash");
  });

  test("only a successful registration publishes the launch provider and a failed relaunch removes it", async () => {
    const path = join(tmpDir, "peer", "coordinator-tmux.json");
    const exe = join(tmpDir, "tmux");
    const socket = join(tmpDir, "launch socket");
    await Bun.write(exe, "#!/bin/sh\nexit 1\n");
    await chmod(exe, 0o700);
    const oldPath = process.env.PATH!;
    let registrationOK = true;
    try {
      process.env.PATH = tmpDir + ":" + oldPath;
      coordinatorSpawnCtx.set(cmd => {
        let out = "";
        let code = 0;
        if (cmd.includes("has-session")) code = 1;
        if (cmd.includes("new-session")) {
          expect(cmd[0]).toBe(exe);
          expect(cmd).toContain("#{pane_id}\t#{socket_path}\t#{pane_pid}");
          // As from a launcher without a UTF-8 locale: tmux prints the tab as `_` unless -u precedes the command.
          out = "%22" + (cmd.slice(0, cmd.indexOf("new-session")).includes("-u") ? "\t" : "_") + socket;
        }
        if (cmd.includes("if-shell") && cmd.at(-1)?.startsWith("capture-pane")) out = "Claude Code v1.0.0";
        if (cmd.includes("display-message")) out = "claude";
        if (cmd.includes("@ib-system-coordinator-command")) {
          expect(cmd.slice(0, 3)).toEqual([exe, "-S", socket]);
          if (!registrationOK) code = 1;
        }
        return { stdout: mockStream(out), stderr: emptyStream(), exited: Promise.resolve(code) };
      });
      await ensureSystemCoordinator();
      await waitForCoordinatorPaneRegistration();
      expect(await Bun.file(path).json()).toEqual({ executable: exe, socket, paneId: "%22", model: "claude:opus" });
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      registrationOK = false;
      await ensureSystemCoordinator();
      await waitForCoordinatorPaneRegistration();
      expect(await Bun.file(path).exists()).toBe(false);
    } finally { process.env.PATH = oldPath; }
  });

  test("the caller cannot select a different coordinator tmux executable or server", async () => {
    const { isSystemPaneCaller } = await import("./peers/remote-start-caller");
    const record = { executable: "/launcher/bin/tmux", socket: "/launcher/socket", paneId: "%22" };
    await Bun.write(join(tmpDir, "peer", "coordinator-tmux.json"), JSON.stringify(record));
    const original = [process.env.PATH, process.env.TMUX, process.env.TMUX_TMPDIR];
    Object.assign(process.env, { PATH: "/caller/bin", TMUX: "/caller/socket,10,1", TMUX_TMPDIR: "/caller" });
    let calls = 0;
    coordinatorSpawnCtx.set((cmd, opts) => {
      calls++;
      const pinned = cmd[0] === record.executable && cmd[1] === "-S" && cmd[2] === record.socket;
      const env = opts?.env ?? process.env;
      const selected = !pinned || !!(env.PATH || env.TMUX || env.TMUX_TMPDIR);
      return { stdout: mockStream("ib-coordinator\t%22\t0\t%22\t" + (selected ? "200" : "250")), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    try {
      const ancestors = async () => [
        "PID PPID STARTED                  KERNEL COMMAND",
        "300  200 Sat Nov 21 12:01:00 2026 bash   bash",
        "200    1 Sat Nov 21 12:01:00 2026 bash   bash",
        "  1    0 Sat Nov 21 12:01:00 2026 init   /sbin/launchd",
      ].join("\n");
      expect(await isSystemPaneCaller(300, coordinatorSenderPanePid, ancestors)).toBe(false);
      expect(calls).toBe(1);
    } finally {
      ["PATH", "TMUX", "TMUX_TMPDIR"].forEach((key, i) => {
        if (original[i] === undefined) delete process.env[key]; else process.env[key] = original[i];
      });
    }
  });

  test("system sender ancestry follows the registered pane when another pane has focus", async () => {
    const { isSystemPaneCaller } = await import("./peers/remote-start-caller");
    const path = join(tmpDir, "peer", "coordinator-tmux.json");
    const record = { executable: "/launcher/bin/tmux", socket: "/launcher/socket", paneId: "%22" };
    const from = (parent: number) => isSystemPaneCaller(300, coordinatorSenderPanePid, async () => [
      "PID PPID STARTED                  KERNEL COMMAND",
      `300  ${parent} Sat Nov 21 12:01:00 2026 bash   bash`,
      `${parent}    1 Sat Nov 21 12:01:00 2026 bash   bash`,
      "  1    0 Sat Nov 21 12:01:00 2026 init   /sbin/launchd",
    ].join("\n"));
    let calls = 0;
    let session = "ib-coordinator", dead = "0", registered = "%22";
    coordinatorSpawnCtx.set(cmd => {
      calls++;
      const target = cmd[cmd.indexOf("-t") + 1];
      const focused = target === "=ib-coordinator:";
      const id = focused ? "%23" : target;
      const pid = id === "%22" ? 200 : 250;
      return { stdout: mockStream([session, id, dead, registered, pid].join("\t")), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    expect(await from(200)).toBe(false); // missing record
    expect(calls).toBe(0);
    await Bun.write(path, JSON.stringify(record));
    expect(await from(200)).toBe(true);
    expect(await from(250)).toBe(false);
    dead = "1";
    expect(await from(200)).toBe(false);
    dead = "0";
    session = "another-session";
    expect(await from(200)).toBe(false);
    session = "ib-coordinator";
    registered = "%24"; // socket and pane id reused after the recorded launch
    expect(await from(200)).toBe(false);
  });

  test("the pane probe keeps its tab separators under the scrubbed tmux env", async () => {
    const record = { executable: "/launcher/bin/tmux", socket: "/launcher/socket", paneId: "%22" };
    await Bun.write(join(tmpDir, "peer", "coordinator-tmux.json"), JSON.stringify(record));
    // tmux 3.8 prints a tab as `_` to a client it does not treat as UTF-8.
    coordinatorSpawnCtx.set((cmd, opts) => {
      const env = opts?.env ?? process.env;
      const utf8 = cmd.slice(0, cmd.indexOf("display-message")).includes("-u") ||
        /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "");
      const out = ["ib-coordinator", "%22", "0", "%22", "200"].join(utf8 ? "\t" : "_");
      return { stdout: mockStream(out), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    expect(await coordinatorSenderPanePid()).toBe(200);
  });

  test("local system caller verifies the launch pane and Claude ancestry without remote registration", async () => {
    const { isLocalSystemPaneCaller, isSystemPaneCaller } = await import("./peers/remote-start-caller");
    const socketDir = join(tmpDir, "tmux");
    await mkdir(socketDir, { mode: 0o700 });
    const socket = join(socketDir, "default");
    const server = Bun.listen({ unix: socket, socket: { data() {} } });
    const executable = "/trusted/bin/tmux";
    const row = (pane: string, pid: number, cwd = tmpDir, dead = "0") =>
      ["ib-coordinator", pane, dead, "bash", cwd, pid].join("\t");
    let panes = [row("%22", 200), row("%23", 210, typesHome), row("%24", 220, tmpDir, "1")];
    let probes = 0;
    coordinatorSpawnCtx.set((cmd, opts) => {
      probes++;
      expect(cmd.slice(0, 8)).toEqual([executable, "-S", socket, "-u", "list-panes", "-s", "-t", "=ib-coordinator:"]);
      expect(opts?.env).toEqual({ LC_ALL: "C" });
      return { stdout: mockStream(panes.join("\n")), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    const ancestry = (claudeParent: number, name = "claude") => async () => [
      "PID PPID STARTED                  KERNEL COMMAND",
      "300  250 Sat Nov 21 12:01:00 2026 bash   bash",
      `250  ${claudeParent} Sat Nov 21 12:01:00 2026 ${name.padEnd(7)}${name}`,
      `${claudeParent}    1 Sat Nov 21 12:01:00 2026 bash   bash`,
      "  1    0 Sat Nov 21 12:01:00 2026 init   /sbin/launchd",
    ].join("\n");
    const launchPane = () => localCoordinatorLaunchPanePid(executable, socketDir);
    const localCaller = (claudeParent: number, name?: string) =>
      isLocalSystemPaneCaller(300, localRegisteredCoordinatorPanePid, launchPane, ancestry(claudeParent, name));
    try {
      expect(await isSystemPaneCaller(300, coordinatorSenderPanePid, ancestry(200))).toBe(false);
      expect(probes).toBe(0);
      expect(await localCaller(200)).toBe(true);
      expect(await localCaller(210)).toBe(false);
      expect(await localCaller(200, "bash")).toBe(false);
      panes = [row("%22", 200), row("%23", 210)];
      expect(await localCaller(200)).toBe(false);
      await chmod(socketDir, 0o755);
      expect(await launchPane()).toBeNull();
      expect(probes).toBe(4);
    } finally {
      server.stop(true);
    }
  });

  test.skipIf(!Bun.which("tmux"))("the local launch probe recognizes a real tmux coordinator pane", async () => {
    const tmux = Bun.which("tmux")!;
    const socket = join(tmpDir, "default");
    coordinatorSpawnCtx.set((args, opts) => {
      expect(args.slice(0, 3)).toEqual([tmux, "-S", socket]);
      const proc = Bun.spawn(args, opts);
      return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill("SIGKILL") };
    });
    const command = (...args: string[]) => coordinatorSpawnCtx.run([tmux, "-S", socket, ...args]);
    try {
      const launch = await command("-f", "/dev/null", "new-session", "-dP", "-F", "#{pane_id}", "-s", IB_COORDINATOR_SESSION, "-c", tmpDir, "bash");
      expect(launch.exitCode, launch.stderr).toBe(0);
      const probe = await command("-u", "list-panes", "-s", "-t", "=ib-coordinator:", "-F", "#{pane_id} #{pane_pid} #{pane_start_command} #{pane_start_path}");
      expect(probe.exitCode, probe.stderr).toBe(0);
      const expected = Number(probe.stdout.split(" ")[1]);
      expect(expected, JSON.stringify({ launch, probe })).toBeGreaterThan(1);
      expect(await localCoordinatorLaunchPanePid(tmux, tmpDir), probe.stdout).toBe(expected);
    } finally {
      await command("kill-server");
    }
  });

  test("the visible launch line contains only Claude and preserves its exit status", async () => {
    const router = createCommandRouter({ "has-session": { exitCode: 1 }, "new-session": { stdout: "%4" } });
    let keys: string[] = [];
    coordinatorSpawnCtx.set((cmd, opts) => {
      if (cmd[1] === "send-keys") keys = cmd.slice(2);
      return router(cmd, opts);
    });
    await ensureSystemCoordinator();
    expect(keys).toEqual(["-t", "%4", "claude --model opus", "Enter"]);
    const proc = Bun.spawn(["bash", "-c", `claude() { return 42; }\n${keys[2]}`]);
    expect(await proc.exited).toBe(42);
  });

  test.each(["new-session id", "foreground read", "record write"])("a failed %s leaves the local coordinator running", async failure => {
    let created = false;
    let launches = 0;
    coordinatorSpawnCtx.set((cmd) => {
      let stdout = "";
      let code = 0;
      if (cmd[1] === "has-session") code = created ? 0 : 1;
      if (cmd.includes("new-session")) {
        created = true;
        stdout = failure === "new-session id" ? "" : "%4";
      }
      if (cmd[1] === "send-keys" && cmd.includes("claude --model opus")) {
        expect(cmd.at(-1)).toBe("Enter");
        launches++;
      }
      if (cmd[1] === "display-message") {
        expect(launches).toBe(1);
        stdout = "claude";
        if (failure === "foreground read") code = 1;
      }
      if (cmd.includes("@ib-system-coordinator-command") && failure === "record write") code = 1;
      return { stdout: mockStream(stdout), stderr: mockStream(code ? failure : ""), exited: Promise.resolve(code) };
    });

    expect(await ensureSystemCoordinator()).toBe("ib-coordinator");
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    await waitForCoordinatorPaneRegistration();
    const warning = takeCoordinatorPaneWarning();
    expect(warning).toContain("Remote coordinator capture disabled");
    expect(await readFile(join(tmpDir, "watch.log"), "utf8")).toContain(warning!);
    expect(takeCoordinatorPaneWarning()).toBeNull();
    expect(await ensureSystemCoordinator()).toBe("ib-coordinator");
    expect(getLastCoordinatorSpawnMode()).toBe("existing");
    expect(launches).toBe(1);
  });

  test("local launch and the bounce notice complete while registration is stalled, then its child is killed and reaped", async () => {
    const router = createCommandRouter({ "has-session": { exitCode: 1 }, "new-session": { stdout: "%4" } });
    const exit = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const killed = Promise.withResolvers<void>();
    const cancellations: string[] = [];
    coordinatorSpawnCtx.set((cmd, opts) => {
      if (cmd[1] !== "display-message") return router(cmd, opts);
      started.resolve();
      return {
        stdout: new ReadableStream({ cancel() { cancellations.push("out"); } }),
        stderr: new ReadableStream({ cancel() { cancellations.push("err"); } }),
        exited: exit.promise,
        kill(signal) { expect(signal).toBe("SIGKILL"); killed.resolve(); },
      };
    });
    await Bun.write(join(tmpDir, "coordinator-bounce.json"), "{}");
    let notice = "";
    bounceNoticeCtx.set(async message => { notice = message; return { ok: true, stderr: "" }; });
    try {
      const launch = ensureSystemCoordinator();
      await started.promise;
      expect(await Promise.race([launch, killed.promise])).toBe("ib-coordinator");
      expect(notice).toBe(BOUNCE_RESTART_NOTICE);
      expect(getLastCoordinatorSpawnMode()).toBe("fresh");
      let registered = false;
      const registration = waitForCoordinatorPaneRegistration().then(() => { registered = true; });
      await killed.promise;
      expect(registered).toBe(false);
      exit.resolve(137);
      await registration;
      expect(cancellations.sort()).toEqual(["err", "out"]);
      expect(takeCoordinatorPaneWarning()).toContain("registration timed out");
    } finally {
      exit.resolve(137);
      bounceNoticeCtx.reset();
    }
  });

  test.each(["Claude Code v1.0.0", "old pane closed"])("only the replacement publishes readiness when the older poll returns %s", async oldOutput => {
    // Leave an earlier launch failure pending for the dashboard.
    coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 1 } }));
    await ensureSystemCoordinator();
    await waitForCoordinatorPaneRegistration();
    expect(await readFile(join(tmpDir, "watch.log"), "utf8")).toContain("tmux did not report the launched pane id");

    const projectDir = join(typesHome, ".claude", "projects", encodeClaudeProjectPath(tmpDir));
    await mkdir(projectDir, { recursive: true });
    const transcript = join(projectDir, "44444444-4444-4444-4444-444444444444.jsonl");
    await Bun.write(transcript, "{}\n");
    const olderPoll = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const records: string[] = [];
    let panes = 0;
    let kills = 0;
    coordinatorSpawnCtx.set(cmd => {
      let text = "";
      if (cmd.includes("new-session")) text = `%${++panes}`;
      if (cmd[1] === "kill-session") kills++;
      if (cmd[1] === "display-message") text = "claude";
      if (cmd.includes("@ib-system-coordinator-command")) records.push(cmd[3]!);
      return { stdout: mockStream(text), stderr: emptyStream(), exited: Promise.resolve(cmd[1] === "has-session" ? 1 : 0) };
    });
    tmuxSpawnCtx.set(() => {
      if (panes === 1) {
        started.resolve();
        return { stdout: mockStream(oldOutput), stderr: emptyStream(), exited: olderPoll.promise };
      }
      return { stdout: mockStream("Claude Code v1.0.0"), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    const older = restartSystemCoordinator();
    try {
      await started.promise;
      expect(takeCoordinatorPaneWarning()).toBeNull(); // cleared as soon as this pane was created
      await rm(transcript); // the replacement launches fresh, the older launch attempted resume
      await restartSystemCoordinator();
      await waitForCoordinatorPaneRegistration();
      const replacementRegistration = waitForCoordinatorPaneRegistration();
      olderPoll.resolve(0);
      await older;
      expect(waitForCoordinatorPaneRegistration()).toBe(replacementRegistration);
      expect(getLastCoordinatorSpawnMode()).toBe("fresh");
      expect(records).toEqual(["%2"]);
      expect(kills).toBe(2); // no stale resume-failure kill/retry
      expect(takeCoordinatorPaneWarning()).toBeNull();
      const log = await readFile(join(tmpDir, "watch.log"), "utf8");
      expect(log).not.toContain("ready mode=resumed");
      expect(log).not.toContain("ready-poll exhausted");
    } finally {
      olderPoll.resolve(0);
      await older;
    }
  });

  test("an older registration failure cannot publish while the replacement is waiting for readiness", async () => {
    const oldWrite = Promise.withResolvers<number>();
    const writing = Promise.withResolvers<void>();
    const newPoll = Promise.withResolvers<number>();
    const polling = Promise.withResolvers<void>();
    let panes = 0;
    coordinatorSpawnCtx.set(cmd => {
      if (cmd.includes("@ib-system-coordinator-command") && panes === 1) {
        writing.resolve();
        return { stdout: emptyStream(), stderr: mockStream("stale write"), exited: oldWrite.promise };
      }
      const text = cmd.includes("new-session") ? `%${++panes}` : cmd[1] === "display-message" ? "claude" : "";
      return { stdout: mockStream(text), stderr: emptyStream(), exited: Promise.resolve(cmd[1] === "has-session" ? 1 : 0) };
    });
    tmuxSpawnCtx.set(() => {
      if (panes === 2) polling.resolve();
      return { stdout: mockStream("Claude Code v1.0.0"), stderr: emptyStream(), exited: panes === 2 ? newPoll.promise : Promise.resolve(0) };
    });
    await restartSystemCoordinator();
    await writing.promise;
    const olderRegistration = waitForCoordinatorPaneRegistration();
    const replacement = restartSystemCoordinator();
    try {
      await polling.promise;
      oldWrite.resolve(1);
      await olderRegistration;
      expect(takeCoordinatorPaneWarning()).toBeNull();
      expect(await readFile(join(tmpDir, "watch.log"), "utf8")).not.toContain("stale write");
    } finally {
      oldWrite.resolve(1);
      newPoll.resolve(0);
      await replacement;
      await waitForCoordinatorPaneRegistration();
    }
  });

  test("logs the resolved model and its source layer on spawn", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 1 } }));
    await ensureSystemCoordinator();
    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    // The log must name the resolved model AND which layer supplied it — that
    // source token is how an unexpected fall-off-system-coordinator.md is
    // spotted. The exact source depends on the environment's agent-type files,
    // so assert the SHAPE (a resolved model + a valid source token), not a
    // fixed value.
    expect(log).toMatch(
      /\[coordinator\] model resolved to '[^']+' from (system-coordinator\.md|_all\.md|default\(claude:opus\))/,
    );
  });

  test("logs the exact launch command (fresh) on spawn", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({ "has-session": { exitCode: 1 } }));
    await ensureSystemCoordinator();
    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    // Fresh launch (has-session → exit 1, no resume candidate). The model name
    // is environment-dependent; assert the stable prefix + the fresh mode.
    expect(log).toMatch(/\[coordinator\] launch cmd \(fresh\): claude --model \S+/);
  });

  test("sets window-size manual on the coordinator session during creation", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return {
          stdout: mockStream(""),
          stderr: emptyStream(),
          exited: Promise.resolve(1), // No session
        };
      }
      return {
        stdout: mockStream(""),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      };
    });

    await ensureSystemCoordinator();

    // window-size manual prevents tmux from auto-resizing the coordinator
    // session to the latest attached client's terminal size.
    const setWindowSize = commands.find(
      (c) =>
        c[0] === "tmux" &&
        c[1] === "set-option" &&
        c.includes("=" + IB_COORDINATOR_SESSION + ":") &&
        c.includes("window-size") &&
        c.includes("manual")
    );
    expect(setWindowSize).toBeDefined();
  });

  test("writes settings.local.json during creation", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({
      "has-session": { exitCode: 1 },
    }));

    await ensureSystemCoordinator();

    const settingsPath = join(tmpDir, ".claude", "settings.local.json");
    const content = await readFile(settingsPath, "utf-8");
    const settings = JSON.parse(content);
    expect(settings.permissions.allow).toEqual([
      "Bash(ib:*)", "ToolSearch", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList",
    ]);
    expect(settings.permissions.deny).not.toContain("Bash");
  });

  test("writes the agent hooks including Stop and spinnerTipsEnabled:false", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({
      "has-session": { exitCode: 1 },
    }));

    await ensureSystemCoordinator();

    const settingsPath = join(tmpDir, ".claude", "settings.local.json");
    const settings = JSON.parse(await readFile(settingsPath, "utf-8"));

    expect(settings.spinnerTipsEnabled).toBe(false);

    // The statusline records Claude plan usage for `ib watch`, then runs the
    // user's own statusline (src/hooks/statusline.ts).
    expect(settings.statusLine.type).toBe("command");
    expect(settings.statusLine.command).toBe("ib hooks statusline @system");

    // The Stop hook only records the `waiting` turn state; the pane still
    // decides stopped / compacting / rate_limited.
    expect(settings.hooks.Stop).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: "ib hook-status @system" }] },
    ]);

    // PreToolUse: path-check + intercept-task
    const preToolUse = settings.hooks.PreToolUse;
    expect(Array.isArray(preToolUse)).toBe(true);
    const preCommands = preToolUse.flatMap((entry: any) =>
      entry.hooks.map((h: any) => h.command),
    );
    expect(preCommands).toContain("ib hook-check-path @system");
    expect(preCommands).toContain("ib hooks intercept-task");

    // PermissionRequest
    const permissionRequest = settings.hooks.PermissionRequest;
    expect(Array.isArray(permissionRequest)).toBe(true);
    const permCommands = permissionRequest.flatMap((entry: any) =>
      entry.hooks.map((h: any) => h.command),
    );
    expect(permCommands).toContain("ib hook-permission-denied @system");

    // SessionStart
    const sessionStart = settings.hooks.SessionStart;
    expect(Array.isArray(sessionStart)).toBe(true);
    const ssCommands = sessionStart.flatMap((entry: any) =>
      entry.hooks.map((h: any) => h.command),
    );
    expect(ssCommands).toContain("ib hooks session-start @system");

    // Telegram typing indicator: present in both UserPromptSubmit and
    // PostToolUse so the chat shows "typing..." while the coordinator works.
    const userPromptSubmit = settings.hooks.UserPromptSubmit;
    expect(Array.isArray(userPromptSubmit)).toBe(true);
    const upsCommands = userPromptSubmit.flatMap((entry: any) =>
      entry.hooks.map((h: any) => h.command),
    );
    expect(upsCommands).toContain("ib tgtyping");

    const postToolUse = settings.hooks.PostToolUse;
    expect(Array.isArray(postToolUse)).toBe(true);
    const ptuCommands = postToolUse.flatMap((entry: any) =>
      entry.hooks.map((h: any) => h.command),
    );
    expect(ptuCommands).toContain("ib tgtyping");
  });

  test("does NOT write coordinator-prompt.txt during creation", async () => {
    // The system coordinator's prompt is delivered via the SessionStart hook's
    // additionalContext (see src/hooks/session-start.ts's @system branch),
    // same as every other agent type. No prompt file is written.
    coordinatorSpawnCtx.set(createCommandRouter({
      "has-session": { exitCode: 1 },
    }));

    await ensureSystemCoordinator();

    const promptPath = join(tmpDir, "coordinator-prompt.txt");
    const promptFile = Bun.file(promptPath);
    expect(await promptFile.exists()).toBe(false);
  });

  test("writes .gitignore with *", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({
      "has-session": { exitCode: 1 },
      "rev-parse": { exitCode: 1 }, // Not a git repo yet
    }));

    await ensureSystemCoordinator();

    const gitignorePath = join(tmpDir, ".gitignore");
    const content = await readFile(gitignorePath, "utf-8");
    expect(content.trim()).toBe("*");
  });

  test("runs git init when directory is not a git repo", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      if (cmdStr.includes("rev-parse")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("git init"))).toBe(true);
  });

  test("skips git init when directory is already a git repo", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      if (cmdStr.includes("rev-parse")) {
        return { stdout: mockStream(".git"), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("git init"))).toBe(false);
  });

  test("TOCTOU: falls through when new-session fails but session exists", async () => {
    let hasSessionCallCount = 0;
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        hasSessionCallCount++;
        // First call: no session. Second call: session exists (race winner created it).
        const exitCode = hasSessionCallCount === 1 ? 1 : 0;
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(exitCode) };
      }
      if (cmdStr.includes("new-session")) {
        // Session creation fails — another instance won the race
        return { stdout: mockStream(""), stderr: mockStream("duplicate session"), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    const result = await ensureSystemCoordinator();
    expect(result).toBe("ib-coordinator");
  });

  test("TOCTOU: throws when new-session fails and session does not exist", async () => {
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      if (cmdStr.includes("new-session")) {
        return { stdout: mockStream(""), stderr: mockStream("error"), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await expect(ensureSystemCoordinator()).rejects.toThrow("Failed to create system coordinator tmux session");
  });

  test("reads model from the system-coordinator agent-type file", async () => {
    // The system coordinator's model is sourced from its own agent-type file
    // (~/.itsybitsy/agent-types/system-coordinator.md), NOT from any
    // config.json key. Seed it with a custom model and confirm the spawn line
    // picks it up.
    const systemTypePath = join(typesHome, ".itsybitsy", "agent-types", "system-coordinator.md");
    await mkdir(join(typesHome, ".itsybitsy", "agent-types"), { recursive: true });
    await Bun.write(
      systemTypePath,
      [
        "---",
        "name: system-coordinator",
        "description: test system coordinator",
        "spawnable: false",
        "model: claude:sonnet",
        "---",
        "",
        "body",
        "",
      ].join("\n"),
    );

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    const claudeCmd = cmdStrs.find((c) => c.includes("claude --model"));
    expect(claudeCmd).toContain("claude --model sonnet");
    // The prompt is delivered via the SessionStart hook now — no positional
    // arg and no cat substitution.
    expect(claudeCmd).not.toContain("$(cat");
    expect(claudeCmd).not.toContain("coordinator-prompt.txt");
  });

  test("does not read the per-repo coordinator's model", async () => {
    // repo-coordinator.md belongs to per-repo coordinators. A model there must
    // not reach the system coordinator: with no model in
    // system-coordinator.md or _all.md, the chain ends at claude:opus.
    const typesDir = join(typesHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
    await Bun.write(
      join(typesDir, "repo-coordinator.md"),
      "---\nname: repo-coordinator\ndescription: test repo coordinator\ncanSpawnChildren: true\nmodel: claude:sonnet\n---\n\nbody\n",
    );
    await Bun.write(
      join(typesDir, "system-coordinator.md"),
      "---\nname: system-coordinator\ndescription: test system coordinator\nspawnable: false\nmodel:\n---\n\nbody\n",
    );

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const claudeCmd = commands.map((c) => c.join(" ")).find((c) => c.includes("claude --model"));
    expect(claudeCmd).toContain("claude --model opus");
    expect(claudeCmd).not.toContain("claude --model sonnet");
  });

  test("falls back to _all.md model when system-coordinator.md declares no model", async () => {
    // Precedence chain for the system coordinator is:
    //   system-coordinator.md model > _all.md model > "claude:opus"
    // Seed _all.md with a model and leave system-coordinator.md's model:
    // blank — the _all.md value must win.
    const typesDir = join(typesHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
    await Bun.write(
      join(typesDir, "system-coordinator.md"),
      "---\nname: system-coordinator\ndescription: test system coordinator\nspawnable: false\nmodel:\n---\n\nbody\n",
    );
    await Bun.write(
      join(typesDir, "_all.md"),
      "---\nname: _all\ndescription: test all layer\nspawnable: false\nmodel: claude:sonnet\n---\n\nbody\n",
    );

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const claudeCmd = commands.map((c) => c.join(" ")).find((c) => c.includes("claude --model"));
    expect(claudeCmd).toContain("claude --model sonnet");
  });

  test("ignores config.model on the coordinator path (final fallback is claude:opus)", async () => {
    // config.model is intentionally NOT consulted for coordinators — the
    // coordinator agent-type file is authoritative. Set a config.model
    // distractor, leave both system-coordinator.md and _all.md with no
    // model:, and assert the spawn line uses the literal claude:opus fallback
    // rather than the config.model value.
    await mkdir(tmpDir, { recursive: true });
    const configPath = join(tmpDir, "config.json");
    await Bun.write(configPath, JSON.stringify({ model: "claude:sonnet" }));
    const { setUserConfigPath, resetUserConfigPath } = await import("./config");
    setUserConfigPath(configPath);

    const typesDir = join(typesHome, ".itsybitsy", "agent-types");
    await mkdir(typesDir, { recursive: true });
    await Bun.write(
      join(typesDir, "system-coordinator.md"),
      "---\nname: system-coordinator\ndescription: test system coordinator\nspawnable: false\nmodel:\n---\n\nbody\n",
    );
    // _all.md absent — chain terminates at the hardcoded claude:opus default.

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    try {
      await ensureSystemCoordinator();

      const claudeCmd = commands.map((c) => c.join(" ")).find((c) => c.includes("claude --model"));
      expect(claudeCmd).toContain("claude --model opus");
      expect(claudeCmd).not.toContain("claude --model sonnet");
    } finally {
      resetUserConfigPath();
    }
  });

  test("fresh launch with --channels does not append `--` (no positional prompt to terminate)", async () => {
    // After moving the prompt to the SessionStart hook, the claude launch has
    // no positional prompt — so no `--` end-of-flags marker is needed (or
    // appropriate). The --channels values stand alone.
    const { mkdir } = await import("fs/promises");
    await mkdir(tmpDir, { recursive: true });
    const configPath = join(tmpDir, "config.json");
    await Bun.write(
      configPath,
      JSON.stringify({ coordinator: { imessage: true } }),
    );

    const { setUserConfigPath, resetUserConfigPath } = await import("./config");
    setUserConfigPath(configPath);

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    try {
      await ensureSystemCoordinator();

      const claudeCmd = commands
        .map((c) => c.join(" "))
        .find((c) => c.includes("claude --model"));
      expect(claudeCmd).toBeDefined();
      expect(claudeCmd).toContain("--channels plugin:imessage@claude-plugins-official");
      expect(claudeCmd).not.toContain("$(cat");
      expect(claudeCmd).not.toContain(" -- ");
    } finally {
      resetUserConfigPath();
    }
  });

  test("fresh launch without --channels does not emit a stray `--` separator", async () => {
    // When no channels flag is present, we must not append `--` — there is no
    // positional prompt that would need an end-of-flags marker.
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const claudeCmd = commands
      .map((c) => c.join(" "))
      .find((c) => c.includes("claude --model"));
    expect(claudeCmd).toBeDefined();
    expect(claudeCmd).not.toContain("--channels");
    expect(claudeCmd).not.toContain(" -- ");
  });

  // Remote Control is set by `remoteControl:` in system-coordinator.md
  // (SPEC.md §15). On: no `disableRemoteControl` in settings.local.json AND
  // `--remote-control '<name>'` on the launch line (omitting the key alone does
  // not turn it on — auto-start depends on a server-side gate). Off: the key is
  // written and no flag is passed.
  describe("Remote Control (system-coordinator.md remoteControl)", () => {
    const REMOTE_CONTROL_ARG = `--remote-control '${COORDINATOR_REMOTE_CONTROL_NAME}'`;

    async function writeTypeFile(name: string, frontmatter: string[]): Promise<void> {
      const typesDir = join(typesHome, ".itsybitsy", "agent-types");
      await mkdir(typesDir, { recursive: true });
      await Bun.write(
        join(typesDir, `${name}.md`),
        ["---", `name: ${name}`, "description: test layer", "spawnable: false", ...frontmatter, "---", "", "body", ""].join("\n"),
      );
    }

    async function seedResumeTranscript(sessionId: string): Promise<void> {
      const projectDir = join(typesHome, ".claude", "projects", encodeClaudeProjectPath(tmpDir));
      await mkdir(projectDir, { recursive: true });
      await Bun.write(join(projectDir, `${sessionId}.jsonl`), "{}\n");
    }

    /** Launch the coordinator; return the claude launch line and the settings written. */
    async function launch(): Promise<{ claudeCmd: string; settings: Record<string, unknown> }> {
      const commands: string[][] = [];
      coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
        commands.push([...cmd]);
        const exitCode = cmd.join(" ").includes("has-session") ? 1 : 0;
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(exitCode) };
      });
      await ensureSystemCoordinator();
      const launches = commands
        .filter((c) => c.includes("send-keys"))
        .flatMap((c) => c.filter((a) => a.startsWith("claude ")));
      expect(launches).toHaveLength(1);
      const settings = JSON.parse(await readFile(join(tmpDir, ".claude", "settings.local.json"), "utf-8"));
      return { claudeCmd: launches[0]!, settings };
    }

    test("the embedded system-coordinator.md keeps it off: disableRemoteControl written, no flag", async () => {
      // No type files seeded: ensureAgentTypesDir writes the embedded defaults,
      // whose system-coordinator.md declares remoteControl: false.
      const { claudeCmd, settings } = await launch();
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).not.toContain("--remote-control");
    });

    test("remoteControl absent keeps it off", async () => {
      await writeTypeFile("system-coordinator", []);
      const { claudeCmd, settings } = await launch();
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).not.toContain("--remote-control");
    });

    test("remoteControl: false keeps it off", async () => {
      await writeTypeFile("system-coordinator", ["remoteControl: false"]);
      const { claudeCmd, settings } = await launch();
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).not.toContain("--remote-control");
    });

    test("remoteControl: true omits disableRemoteControl and passes the flag on a fresh launch", async () => {
      await writeTypeFile("system-coordinator", ["remoteControl: true"]);
      const { claudeCmd, settings } = await launch();
      expect(getLastCoordinatorSpawnMode()).toBe("fresh");
      expect("disableRemoteControl" in settings).toBe(false);
      expect(claudeCmd).toBe(`claude --model opus ${REMOTE_CONTROL_ARG}`);
    });

    test("remoteControl: true passes the flag on a --resume launch", async () => {
      const sessionId = "deadbeef-1234-5678-90ab-cdef00002222";
      await seedResumeTranscript(sessionId);
      await writeTypeFile("system-coordinator", ["remoteControl: true"]);
      const { claudeCmd, settings } = await launch();
      expect(getLastCoordinatorSpawnMode()).toBe("resumed");
      expect("disableRemoteControl" in settings).toBe(false);
      expect(claudeCmd).toBe(`claude --resume ${sessionId} --model opus ${REMOTE_CONTROL_ARG}`);
    });

    test("a --resume launch without remoteControl passes no flag", async () => {
      const sessionId = "deadbeef-1234-5678-90ab-cdef00003333";
      await seedResumeTranscript(sessionId);
      await writeTypeFile("system-coordinator", ["remoteControl: false"]);
      const { claudeCmd, settings } = await launch();
      expect(getLastCoordinatorSpawnMode()).toBe("resumed");
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).toBe(`claude --resume ${sessionId} --model opus`);
    });

    for (const resume of [false, true]) {
      for (const name of ["Adam's $(hostname) `whoami` coordinator", "", 42]) {
        test(`configured name ${JSON.stringify(name)} on ${resume ? "resume" : "fresh"} launch`, async () => {
          const configPath = join(tmpDir, "config.json");
          await Bun.write(configPath, JSON.stringify({ coordinator: { remoteControlName: name } }));
          const { setUserConfigPath, resetUserConfigPath } = await import("./config");
          setUserConfigPath(configPath);
          try {
            const sessionId = "deadbeef-1234-5678-90ab-cdef00004444";
            if (resume) await seedResumeTranscript(sessionId);
            await writeTypeFile("system-coordinator", ["remoteControl: true"]);
            const { claudeCmd, settings } = await launch();
            const expectedName = typeof name === "string" && name
              ? "'Adam'\\''s $(hostname) `whoami` coordinator'"
              : "'itsybitsy coordinator'";
            expect(claudeCmd).toBe(
              `claude${resume ? ` --resume ${sessionId}` : ""} --model opus --remote-control ${expectedName}`,
            );
            expect("disableRemoteControl" in settings).toBe(false);
          } finally {
            resetUserConfigPath();
          }
        });
      }
    }

    test("remoteControl: true in _all.md does not turn it on", async () => {
      await writeTypeFile("system-coordinator", []);
      await writeTypeFile("_all", ["remoteControl: true"]);
      const { claudeCmd, settings } = await launch();
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).not.toContain("--remote-control");
    });

    test("a system-coordinator.md that fails to load falls back to off", async () => {
      // A missing parent makes loadAgentType throw; remoteControl: true in the
      // unloadable file must not take effect.
      await writeTypeFile("system-coordinator", ["remoteControl: true", "inherits: missing-parent"]);
      const { claudeCmd, settings } = await launch();
      expect(settings.disableRemoteControl).toBe(true);
      expect(claudeCmd).not.toContain("--remote-control");
      const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
      expect(log).toContain("failed to load system-coordinator agent type layer");
    });

    test("a leftover coordinator.remoteControl key in config.json is ignored", async () => {
      await mkdir(tmpDir, { recursive: true });
      const configPath = join(tmpDir, "config.json");
      await Bun.write(configPath, JSON.stringify({ coordinator: { remoteControl: true, remoteControlName: "My coordinator" } }));
      const { setUserConfigPath, resetUserConfigPath } = await import("./config");
      setUserConfigPath(configPath);
      try {
        await writeTypeFile("system-coordinator", []);
        const { claudeCmd, settings } = await launch();
        expect(settings.disableRemoteControl).toBe(true);
        expect(claudeCmd).not.toContain("--remote-control");
      } finally {
        resetUserConfigPath();
      }
    });

    test("remoteControl and imessage combine: the flag comes before --channels", async () => {
      await mkdir(tmpDir, { recursive: true });
      const configPath = join(tmpDir, "config.json");
      await Bun.write(configPath, JSON.stringify({ coordinator: { imessage: true } }));
      const { setUserConfigPath, resetUserConfigPath } = await import("./config");
      setUserConfigPath(configPath);
      try {
        await writeTypeFile("system-coordinator", ["remoteControl: true"]);
        const { claudeCmd, settings } = await launch();
        expect("disableRemoteControl" in settings).toBe(false);
        expect(claudeCmd).toBe(
          `claude --model opus ${REMOTE_CONTROL_ARG} --channels plugin:imessage@claude-plugins-official`,
        );
      } finally {
        resetUserConfigPath();
      }
    });
  });

  test("fresh launch does NOT pass any prompt as a positional arg", async () => {
    // The prompt body for @system is delivered via the SessionStart hook's
    // additionalContext (see src/hooks/session-start.ts's @system branch),
    // same as every other agent type. Nothing about the prompt should appear
    // on the claude command line, no cat substitution, no literal paste,
    // and no inline prompt body.
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const claudeLaunch = commands.find(
      (c) => c.includes("send-keys") && c.some((a) => a.startsWith("claude --model")),
    );
    expect(claudeLaunch).toBeDefined();
    const claudeCmd = claudeLaunch!.find((a) => a.startsWith("claude --model"))!;
    expect(claudeCmd).not.toContain("$(cat");
    expect(claudeCmd).not.toContain("coordinator-prompt.txt");

    // No send-keys -l (literal paste) command should fire either.
    const literalPaste = commands.find((c) => c.includes("send-keys") && c.includes("-l"));
    expect(literalPaste).toBeUndefined();

    // The launch command must not carry the prompt body inline.
    const carriesPromptBody = commands.find((c) =>
      c.some((arg) => arg.includes("itsybitsy system coordinator")),
    );
    expect(carriesPromptBody).toBeUndefined();
  });

  test("polls for 'Claude Code v' readiness marker after launching claude", async () => {
    // Even though we no longer paste a prompt, waitForCoordinatorReady is
    // still called so the resume-failure fallback can trigger when claude
    // never reaches the marker. Verify we keep polling until ready and stop
    // immediately once the marker appears.
    const events: string[] = [];
    let capturePolls = 0;

    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      if (cmd.includes("new-session")) return { stdout: mockStream("%4"), stderr: emptyStream(), exited: Promise.resolve(0) };
      if (cmd[1] === "display-message") {
        expect(cmd.slice(2)).toEqual(["-p", "-t", "%4", "#{pane_current_command}"]);
        events.push("read foreground");
        return { stdout: mockStream("claude"), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      if (cmd.includes("@ib-system-coordinator-command")) {
        expect(cmd.slice(2)).toEqual(["-t", "%4", "@ib-system-coordinator-command", "claude",
          ";", "set-option", "-t", "%4", "@ib-system-coordinator-pane-id", "%4"]);
        events.push("record");
      }
      if (cmd.includes("send-keys")) {
        const launch = cmd.findIndex(arg => arg.startsWith("claude --model"));
        if (launch >= 0) {
          expect(cmd.slice(launch + 1)).toEqual(["Enter"]);
          events.push("launch-claude");
        }
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        capturePolls++;
        events.push(`poll-${capturePolls}`);
        const out = capturePolls < 4 ? "(loading)" : "Claude Code v1.0.0";
        return {
          stdout: mockStream(out),
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    // Claude is launched first, then polling begins.
    const launchIdx = events.indexOf("launch-claude");
    expect(launchIdx).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("poll-1")).toBeGreaterThan(launchIdx);
    // Loop stops once the marker appears (4th poll).
    expect(capturePolls).toBe(4);
    await waitForCoordinatorPaneRegistration();
    expect(events.slice(-3)).toEqual(["poll-4", "read foreground", "record"]);
  });

  test("waitForCoordinatorReady recognises [USER TASK] marker", async () => {
    // Verifies the alternative readiness marker (used when a task has already
    // been injected by a previous wake-up) is also accepted.
    let polls = 0;
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        polls++;
        return {
          stdout: mockStream("[USER TASK] some prior task"),
          stderr: emptyStream(),
          exited: Promise.resolve(0),
        };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    // First poll already returns ready, so we should only see one poll.
    expect(polls).toBe(1);
  });

  test("session resume: launches without a positional prompt and registers a pane with only the Claude composer", async () => {
    const sessionId = "deadbeef-1234-5678-90ab-cdef00001111";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${sessionId}.jsonl`), "{}\n");

    const executable = join(tmpDir, "tmux");
    const socket = join(tmpDir, "tmux.sock");
    await Bun.write(executable, "#!/bin/sh\nexit 1\n");
    await chmod(executable, 0o700);
    const screen = [
      "\x1b[38;5;244m────────────────────\x1b[0m",
      "\x1b[39m❯\u00a0",
      "\x1b[38;5;244m────────────────────\x1b[0m",
      "\x1b[33m  ⏵⏵ auto mode on (shift+tab to cycle)\x1b[0m",
      ...Array<string>(16).fill("\x1b[39m    "),
    ].join("\n");
    const commands: string[][] = [];
    coordinatorSpawnCtx.set(cmd => {
      commands.push([...cmd]);
      if (cmd.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      if (cmd.includes("new-session")) {
        return { stdout: mockStream(`%4\t${socket}\t123`), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      if (cmd.includes("#{pane_current_command}")) {
        return { stdout: mockStream("claude"), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      if (cmd.includes("if-shell") && cmd.at(-1)?.startsWith("capture-pane -t %4 ")) {
        expect(cmd.slice(0, 3)).toEqual([executable, "-S", socket]);
        return { stdout: mockStream(screen), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    tmuxSpawnCtx.set(() => ({ stdout: emptyStream(), stderr: emptyStream(), exited: Promise.resolve(1) }));

    const oldPath = process.env.PATH!;
    try {
      process.env.PATH = `${tmpDir}:${oldPath}`;
      await ensureSystemCoordinator();
      await waitForCoordinatorPaneRegistration();
    } finally {
      process.env.PATH = oldPath;
    }

    expect(getLastCoordinatorSpawnMode()).toBe("resumed");
    expect(commands.find(cmd => cmd.includes("@ib-system-coordinator-command"))).toEqual([
      executable, "-S", socket, "set-option", "-t", "%4", "@ib-system-coordinator-command", "claude",
      ";", "set-option", "-t", "%4", "@ib-system-coordinator-pane-id", "%4",
    ]);
    expect(await Bun.file(join(tmpDir, "peer", "coordinator-tmux.json")).json()).toEqual({
      executable, socket, paneId: "%4", panePid: 123, model: "claude:opus",
    });

    const claudeCmd = commands
      .map((c) => c.join(" "))
      .find((c) => c.includes("claude --resume"));
    expect(claudeCmd).toBeDefined();
    expect(claudeCmd).toContain(`claude --resume ${sessionId}`);
    expect(claudeCmd).toContain("--model");

    // No positional prompt — the SessionStart hook delivers system-coordinator.md's
    // markdown body via additionalContext on every session start.
    expect(claudeCmd).not.toContain("$(cat");
    expect(claudeCmd).not.toContain("coordinator-prompt.txt");

    // No tmux paste on resume either.
    const pastedPrompt = commands.find((c) => c.includes("-l"));
    expect(pastedPrompt).toBeUndefined();
  });

  test("session resume: falls back to fresh launch when no transcript exists", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("claude --resume"))).toBe(false);
    expect(cmdStrs.some((c) => c.includes("claude --model"))).toBe(true);
    // Fresh launch must NOT include a positional prompt — the SessionStart
    // hook delivers system-coordinator.md's markdown body via additionalContext.
    expect(cmdStrs.some((c) => c.includes("$(cat"))).toBe(false);
    expect(cmdStrs.some((c) => c.includes("coordinator-prompt.txt"))).toBe(false);
    // No tmux -l (literal paste) fallback.
    expect(commands.some((c) => c.includes("-l"))).toBe(false);
  });

  test("session resume: picks the newest transcript regardless of name", async () => {
    const oldId = "11111111-1111-1111-1111-111111111111";
    const newId = "22222222-2222-2222-2222-222222222222";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${oldId}.jsonl`), "{}\n");
    const { utimes } = await import("fs/promises");
    const past = new Date(Date.now() - 60_000);
    await utimes(join(projectDir, `${oldId}.jsonl`), past, past);
    await Bun.write(join(projectDir, `${newId}.jsonl`), "{}\n");

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    const claudeCmd = commands.map((c) => c.join(" ")).find((c) => c.includes("claude --resume"));
    expect(claudeCmd).toContain(`claude --resume ${newId}`);
    expect(claudeCmd).not.toContain(oldId);
  });

  test("session resume: skips headless queue-operation stubs and resumes the newest interactive transcript", async () => {
    // A `claude -p` task-summarizer stub lands in the coordinator's own project
    // dir with a NEWER mtime than the real coordinator transcript. Without stub
    // filtering the scan would pick the stub (newest) and dead-resume it; with
    // filtering it must fall back to the older interactive transcript.
    const interactiveId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const stubId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });

    // Interactive transcript — real conversation record, OLDER mtime.
    await Bun.write(join(projectDir, `${interactiveId}.jsonl`), '{"type":"summary","summary":"real session"}\n');
    const { utimes } = await import("fs/promises");
    const past = new Date(Date.now() - 60_000);
    await utimes(join(projectDir, `${interactiveId}.jsonl`), past, past);

    // Headless summarizer stub — first line is a queue-operation record, NEWER mtime.
    await Bun.write(join(projectDir, `${stubId}.jsonl`), '{"type":"queue-operation","op":"summarize"}\n');

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    expect(getLastCoordinatorSpawnMode()).toBe("resumed");
    const claudeCmd = commands.map((c) => c.join(" ")).find((c) => c.includes("claude --resume"));
    expect(claudeCmd).toContain(`claude --resume ${interactiveId}`);
    expect(claudeCmd).not.toContain(stubId);
  });

  test("session resume: logs a cross-check mismatch when the recorded session id differs from the scan choice", async () => {
    const scanId = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    const recordedId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${scanId}.jsonl`), '{"type":"summary"}\n');
    // Recorded id (from the SessionStart hook) points elsewhere.
    await Bun.write(
      join(tmpDir, "coordinator-session.json"),
      JSON.stringify({ session_id: recordedId, captured_at: 123 }),
    );

    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    // The scan choice still wins (resume targets scanId), but the mismatch is logged.
    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    expect(log).toContain(`[coordinator] resume id=${scanId}`);
    expect(log).toContain(`recorded session id=${recordedId} differs from scan choice ${scanId}`);
  });

  test("session resume: all transcripts are stubs → fresh launch (no resume candidate)", async () => {
    const stubId = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${stubId}.jsonl`), '{"type":"queue-operation","op":"summarize"}\n');

    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
  });

  test("cleared-marker suppresses prior transcripts so the next launch is fresh", async () => {
    const sessionId = "33333333-3333-3333-3333-333333333333";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${sessionId}.jsonl`), "{}\n");
    // Marker stamped AFTER the transcript was written — must suppress it.
    await Bun.write(join(tmpDir, "coordinator-session.cleared"), String(Date.now() + 1_000) + "\n");

    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await ensureSystemCoordinator();

    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
  });

  test("resume failure: kills the dead session, writes cleared marker, then fresh-launches", async () => {
    const sessionId = "44444444-4444-4444-4444-444444444444";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    await Bun.write(join(projectDir, `${sessionId}.jsonl`), "{}\n");

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    // Force readiness to fail (capture-pane never returns the marker). On the
    // first attempt this triggers the resume-failure fallback: kill the
    // session, write the cleared marker, recurse with retryAfterResumeFailure.
    // On the retry, no transcript is found (cleared marker hides it), so the
    // spawn mode lands on "fresh".
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    expect(await ensureSystemCoordinator()).toBe("ib-coordinator");
    const warning = "remote capture disabled: coordinator did not become ready";
    expect(takeCoordinatorPaneWarning()).toBe(warning);
    const log = await readFile(join(tmpDir, "watch.log"), "utf8");
    expect(log).toContain("readiness timed out mode=fresh");
    expect(log).toContain(warning);
    expect(log).not.toContain("ready mode=fresh");

    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("kill-session"))).toBe(true);
    expect(cmdStrs.some((c) => c.includes("claude --resume"))).toBe(true);
    expect(cmdStrs.some((c) => c.includes("claude --model"))).toBe(true);
    // Cleared marker must exist so the bad transcript isn't tried again.
    const markerExists = await Bun.file(join(tmpDir, "coordinator-session.cleared")).exists();
    expect(markerExists).toBe(true);
  });
});

// -------------------------------------------------------------------
// waitForCoordinatorReady
// -------------------------------------------------------------------
describe("system Codex coordinator lifecycle", () => {
  const firstId = "11111111-1111-1111-1111-111111111111";
  const readyPane = "╭─ OpenAI Codex (v0.174.0) ─╮\n\n›\n\n  gpt-5.4 high · Context 25% left\n";
  const framed = (draft: string) => `\x1b[200~${draft}\x1b[201~\r`;
  const startupScriptOf = (body: string) => /coordinator-codex-start-[a-f0-9-]+\.sh/.exec(body)?.[0];
  let account: string;
  let home: string;
  let oldPath: string | undefined;
  let output: string;
  let screenCommand: string;
  let launcherCommand: string;
  let selectedPane: string;
  let startedAt: number;
  let hasSession: boolean;
  let preflightFailure: "nonzero" | "legacy-output" | null;
  let resumeFails: boolean;
  let liveHooks: boolean;
  let cliVersion: string;
  let launchNonce: string;
  let nativePid: number;
  let extraNative: boolean;
  let pin: string;
  let conversation: string;
  let failConversationPublish: boolean;
  let inputCompletion: Promise<void> | undefined;
  let panePid: number;
  let originalPane: string;
  let paneInMode: boolean;
  let paneDead: boolean;
  let exitOnHandoff: boolean;
  let loseNativeOnHandoff: boolean;
  let replaceBeforeBinding: boolean;
  let replaceBeforeLaunchInput: boolean;
  let creationHookFails: boolean;
  let cleanupThrows: boolean;
  let failResumeRecordRemoval: boolean;
  let blockedResumeRecord: boolean;
  let receipt: string;
  let loseSubmitReply: boolean;
  let onStage: (() => void) | null;
  let buffers: Map<string, string>;
  let inputAction: ((cmd: string[]) => boolean) | null;
  let calls: string[][];
  let startupScripts: string[];

  async function select(model: string) {
    await Bun.write(join(home, "agent-types", "system-coordinator.md"),
      `---\nname: system-coordinator\nspawnable: false\nmodel: ${model}\nremoteControl: true\n---\nSystem coordinator role\n`);
  }

  beforeEach(async () => {
    account = await mkdtemp(join(tmpdir(), "coord-codex-test-"));
    home = join(account, ".itsybitsy");
    await mkdir(join(home, "agent-types"), { recursive: true });
    await Bun.write(join(home, "agent-types", "_all.md"), "---\nname: _all\nspawnable: false\n---\n");
    setUserHome(account);
    setCoordinatorHome(home);
    setCoordinatorSleepFn(async () => {});
    setWatchLogPath(join(home, "watch.log"));
    oldPath = process.env.PATH;
    for (const name of ["codex", "ib", "tmux"]) {
      const path = join(account, name);
      await Bun.write(path, "#!/bin/sh\nexit 99\n");
      await chmod(path, 0o700);
    }
    process.env.PATH = `${account}:${oldPath ?? ""}`;
    calls = [];
    startupScripts = [];
    output = readyPane;
    screenCommand = "bash";
    launcherCommand = "codex";
    selectedPane = "%22";
    hasSession = false;
    preflightFailure = null;
    resumeFails = false;
    liveHooks = true;
    cliVersion = "codex-cli 0.174.0";
    launchNonce = "";
    nativePid = 102;
    extraNative = false;
    pin = conversation = "";
    failConversationPublish = false;
    inputCompletion = undefined;
    receipt = "";
    panePid = 101;
    originalPane = "%22";
    paneInMode = false;
    paneDead = exitOnHandoff = loseNativeOnHandoff = false;
    replaceBeforeBinding = replaceBeforeLaunchInput = false;
    creationHookFails = cleanupThrows = false;
    failResumeRecordRemoval = blockedResumeRecord = false;
    loseSubmitReply = false;
    onStage = null;
    buffers = new Map();
    inputAction = null;
    startedAt = 1_770_000_000;
    processStartEpochSecondsCtx.set(pid => pid === 101 ? startedAt : null);
    systemCodexProcessTableCtx.set(async () => {
      const [day, month, dateOfMonth, year, time] = new Date(startedAt * 1000).toString().split(" ");
      const date = `${day} ${month} ${dateOfMonth} ${time} ${year}`;
      const child = (pid: number) => `${pid}  101 ${date} codex  /fixture/codex`;
      return [
        "PID PPID STARTED                  KERNEL COMMAND",
        `101    1 ${date} ${screenCommand.padEnd(6)} /fixture/${screenCommand}`,
        ...(screenCommand === "node" ? [child(nativePid)] : []),
        ...(extraNative ? [child(104)] : []),
      ].join("\n");
    });
    systemCodexNonceCtx.set((pid, nonce) => nonce === launchNonce && pid === (screenCommand === "node" ? nativePid : 101));
    lmStudioSpawnCtx.set(cmd => {
      const list = cmd.at(-1)?.includes("/api/")
        ? { models: [{ loaded_instances: [{ id: "local/model", config: { context_length: 4096 } }] }] }
        : { data: [{ id: "local/model" }] };
      return { stdout: new Response(JSON.stringify(list)).body!, exited: Promise.resolve(0) };
    });
    coordinatorSpawnCtx.set((cmd, opts) => {
      calls.push(cmd);
      let stdout = "";
      let stderr = "";
      let code = 0;
      let hookCompletion = Promise.resolve();
      if (cmd[1] === "--version") stdout = cliVersion;
      else if (cmd.includes("app-server")) return mockCoordinatorCodexConfig(cmd, opts?.cwd ?? home);
      else if (cmd[1] === "hooks") {
        expect(opts?.cwd).toBe(home);
        expect(cmd.slice(3)).toEqual(["@system", "--dry-run"]);
        if (preflightFailure === "nonzero") code = 1;
        if (preflightFailure === "legacy-output") stdout = '{"hookSpecificOutput":{"permissionDecision":"deny"}}';
      } else if (cmd.includes("has-session")) code = hasSession ? 0 : 1;
      else if (cmd.includes("new-session")) {
        if (blockedResumeRecord) {
          rmSync(join(home, "coordinator-codex-session.json"), { recursive: true });
          blockedResumeRecord = false;
        }
        const marker = cmd[cmd.indexOf("-F") + 1]?.startsWith("ib-startup-created\t") ? "ib-startup-created\t" : "";
        stdout = `${marker}${originalPane}\t/test/socket\t${panePid}`;
        hasSession = true;
        paneDead = false;
        pin = receipt = conversation = "";
        if (creationHookFails) {
          code = 1;
          stderr = "fixture after-new-session hook failed";
          stdout = `hook output before\n${stdout}\nhook output after`;
        }
      } else if (cmd.includes("kill-pane") || cmd.includes("kill-session")) {
        screenCommand = "bash";
        hasSession = false;
      } else if (cmd.includes("load-buffer")) {
        expect(cmd.slice(0, 4)).toEqual([join(account, "tmux"), "-S", "/test/socket", "-u"]);
        expect(opts?.stdin).toBe("pipe");
        expect(cmd.slice(-5)).toEqual([";", "list-commands", "-F", "#{command_list_usage}", "paste-buffer"]);
        return {
          stdout: mockStream("[-dprS] [-s separator] [-b buffer-name] [-t target-pane]\n"), stderr: emptyStream(), exited: Promise.resolve(0),
          stdin: {
            write: body => {
              buffers.set(cmd[cmd.indexOf("-b") + 1]!, body);
              onStage?.();
            },
            end: () => {},
          },
        };
      } else if (cmd.includes("delete-buffer")) {
        buffers.delete(cmd[cmd.indexOf("-b") + 1]!);
      } else if (cmd.includes("if-shell")) {
        const body = cmd.at(-1)!;
        const buffer = /paste-buffer -drS -b (\S+)/.exec(body)?.[1];
        if (body.endsWith("ib-startup-ready") && exitOnHandoff) paneDead = true;
        if (body.endsWith("ib-startup-ready") && loseNativeOnHandoff) nativePid++;
        if (body.endsWith("ib-startup-bound") && replaceBeforeBinding) panePid++;
        if (body.endsWith("ib-startup-sent") && replaceBeforeLaunchInput) panePid++;
        const matches = hasSession && cmd[7] === originalPane && cmd[8]?.includes(`#{==:#{pane_pid},${panePid}}`) &&
          (!cmd[8].includes("@ib-system-codex-launch") || cmd[8].includes(`#{==:#{@ib-system-codex-launch},${launchNonce}}`)) &&
          (!paneDead || !cmd[8].includes("#{==:#{pane_dead},0}"));
        if (!matches) {
          // A respawn can keep the same pane ID and pane options. The original
          // shell PID still has to match before capture or input can execute.
        } else if (body.endsWith("ib-startup-bound")) {
          launchNonce = /@ib-system-codex-launch (\S+)/.exec(body)![1]!;
          stdout = "ib-startup-bound";
        } else if (body.endsWith("ib-startup-sent")) {
          const script = readFileSync(join(home, startupScriptOf(body)!), "utf8");
          startupScripts.push(script);
          screenCommand = launcherCommand;
          if (resumeFails) output = script.includes("'resume'") ? "cannot find saved session" : readyPane;
          stdout = "ib-startup-sent";
        } else if (body === `kill-pane -t ${originalPane}`) {
          if (cleanupThrows) throw new Error("fixture tmux cleanup timed out");
          if (failResumeRecordRemoval) {
            const path = join(home, "coordinator-codex-session.json");
            rmSync(path);
            mkdirSync(path);
            blockedResumeRecord = true;
          }
          screenCommand = "bash";
          hasSession = false;
        } else if (body.includes("capture-pane") && body.includes("ib-startup")) {
          stdout = `ib-startup\t${Number(paneDead)}\t\t${paneDead ? "15" : ""}\t${screenCommand}\t${pin}\n${output}`;
        } else if (body.includes("capture-pane")) {
          stdout = `ib-pane:${receipt}:${Number(paneInMode)}:0\n${output}`;
        } else if (body.endsWith("ib-conversation-set")) {
          if (failConversationPublish) {
            failConversationPublish = false;
            code = 1;
          } else {
            conversation = /@ib-system-conversation (\S+)/.exec(body)![1]!;
            stdout = "ib-conversation-set";
          }
        } else if (body.endsWith("ib-startup-ready")) {
          expect(body).toBe(`set-option -pu -t ${originalPane} remain-on-exit ; display-message -p ib-startup-ready`);
          stdout = "ib-startup-ready";
        } else if (body.startsWith("set-option")) {
          pin ||= /@ib-system-codex-native (\d+:\d+)/.exec(body)![1]!;
          stdout = `ib-coordinator\t${originalPane}\t0\t${panePid}\t${screenCommand}\t${launchNonce}\t${pin}`;
        } else if ((inputAction?.(cmd) ?? true) && !paneInMode && matches && cmd[8]?.includes(`#{==:#{pane_pid},${panePid}}`) &&
          (!cmd[8]?.includes("@ib-system-conversation") || cmd[8].includes(`#{==:#{@ib-system-conversation},${conversation}}`))) {
          const pane = JSON.parse(readFileSync(join(home, "coordinator-codex-launch.json"), "utf8")) as SystemCodexPane;
          if (buffer && buffers.get(buffer) === framed(systemCodexStartupPrompt(pane.launchId))) {
            if (liveHooks) {
              const launch = { ...pane, nativePid: launcherCommand === "node" ? nativePid : 101, nativeStartedAt: startedAt };
              const id = launch.resumeId ?? crypto.randomUUID();
              hookCompletion = recordSystemCodexSession(launch, id).then(saved => {
                expect(saved).toBe(true);
                expect(acknowledgeSystemCodexStartup(launch, id)).toBe(true);
              });
            }
          }
          if (buffer) buffers.delete(buffer);
          receipt = /@ib-system-codex-submitted ([a-f0-9]+)/.exec(body)?.[1] ?? receipt;
          if (inputCompletion) hookCompletion = inputCompletion;
          if (loseSubmitReply) code = 1;
          else stdout = "ib-input-sent";
        }
      } else if (cmd.includes("display-message")) {
        const target = cmd[cmd.indexOf("-t") + 1];
        const pane = target === originalPane ? target : selectedPane;
        if (cmd.at(-1) === "#{pane_dead}") stdout = String(Number(paneDead));
        else if (cmd.at(-1)?.includes("pane_dead")) {
          stdout = `ib-coordinator\t${pane}\t0\t${panePid}\t${screenCommand}\t${launchNonce}\t${pin}`;
        } else stdout = screenCommand;
      } else if (cmd.includes("capture-pane")) stdout = output;
      return { stdout: mockStream(stdout), stderr: mockStream(stderr), exited: hookCompletion.then(() => code) };
    });
  });

  afterEach(async () => {
    await waitForCoordinatorPaneRegistration();
    process.env.PATH = oldPath;
    processStartEpochSecondsCtx.reset();
    systemCodexProcessTableCtx.reset();
    systemCodexNonceCtx.reset();
    lmStudioSpawnCtx.reset();
    coordinatorSpawnCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorSleepFn();
    resetWatchLogPath();
    resetUserHome();
    await rm(account, { recursive: true, force: true });
  });

  test.each([
    { selector: "codex:gpt-5.4", model: "codex:gpt-5.4", cli: "codex", launcher: "codex" },
    { selector: "lmstudio:missing, local/model", model: "lmstudio:local/model", cli: "lmstudio", launcher: "node" },
  ])("preflights and adopts a live $cli pane under $launcher after verifying its policy hooks", async ({ selector, model, cli, launcher }) => {
    launcherCommand = launcher;
    await select(selector);
    await ensureSystemCoordinator();
    const hookPreflights = calls.filter(cmd => cmd[1] === "hooks");
    expect(hookPreflights.map(cmd => cmd.slice(2))).toEqual([
      ["codex-pre-tool-use", "@system", "--dry-run"],
      ["codex-session-start", "@system", "--dry-run"],
      ["codex-user-prompt-submit", "@system", "--dry-run"],
      ["codex-stop", "@system", "--dry-run"],
      ["codex-pre-model-request", "@system", "--dry-run"],
    ]);
    expect(calls.findIndex(cmd => cmd[1] === "hooks")).toBeLessThan(calls.findIndex(cmd => cmd.includes("new-session")));
    const retain = calls.findIndex(cmd => cmd.at(-1)?.includes("remain-on-exit on"));
    expect(retain).toBeGreaterThanOrEqual(0);
    expect(retain).toBeLessThan(calls.findIndex(cmd => cmd.at(-1)?.endsWith("ib-startup-sent")));
    expect(calls.some(cmd => cmd.at(-1) === "set-option -pu -t %22 remain-on-exit ; display-message -p ib-startup-ready")).toBe(true);
    const sendKeys = calls.find(cmd => cmd.at(-1)?.endsWith("ib-startup-sent"))!.at(-1)!;
    expect(sendKeys.length).toBeLessThan(350);
    expect(existsSync(join(home, startupScriptOf(sendKeys)!))).toBe(false);
    const launchKeys = startupScripts[0]!;
    expect(launchKeys).toContain("exec /usr/bin/env");
    expect(launchKeys).toContain(`HOME='${account}'`);
    expect(launchKeys).toContain(`PATH='${dirname(hookPreflights[0]![0]!)}':"$PATH"`);
    expect(launchKeys).toContain("'--no-daemon'");
    expect(launchKeys).toContain('"model-with-reasoning","current-dir","context-remaining"');
    expect(launchKeys).not.toContain("--dangerously-bypass-hook-trust");
    expect(launchKeys).toContain(`${SYSTEM_CODEX_LAUNCH_ENV}='${launchNonce}'`);
    expect(launchKeys).toContain("hooks.PreToolUse");
    expect(launchKeys).toContain("hooks.PreModelRequest");
    expect(launchKeys).toContain("features.multi_agent=false");
    expect(launchKeys).not.toContain("--remote-control");
    expect(launchKeys).not.toContain("--channels");
    if (cli === "lmstudio") {
      expect(launchKeys).toContain("'--model=local/model'");
      expect(launchKeys).toStartWith('NO_PROXY="${NO_PROXY:-${no_proxy:-}}"\n');
      expect(launchKeys).toContain("export NO_PROXY no_proxy\nexec");
      expect(launchKeys).toContain("model_context_window=4096");
      expect(launchKeys).toContain("itsybitsy_lmstudio");
    } else {
      expect(launchKeys).toContain("-u OPENAI_BASE_URL");
    }
    expect(await getActiveSystemCoordinatorSessionId()).not.toBeNull();
    expect((await getVerifiedSystemCodexLaunch())?.nativePid).toBe(launcher === "node" ? nativePid : 101);
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(false);

    // Subsequent watchers adopt the persisted backend even after the
    // frontmatter selects a different backend for the next restart.
    await select("claude:sonnet");
    await ensureSystemCoordinator();
    expect(getLastCoordinatorSpawnMode()).toBe("existing");
    expect(await getActiveSystemCoordinatorCli()).toBe(cli);
    expect(await getActiveSystemCoordinatorModel()).toBe(model);
    expect(calls.filter(cmd => cmd.includes("new-session"))).toHaveLength(1);

    selectedPane = "%23";
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(false);
    selectedPane = "%22";
    output = readyPane.replace("›", "› a human draft");
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
    output = readyPane.replace("›", "Working (5s • esc to interrupt)\n\n›");
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
    expect(await detectSystemCoordinatorState()).toBe("running");
    startedAt++;
    expect(await getVerifiedSystemCodexLaunch()).toBeNull();
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
  });

  test("binds resume to the exact model and clears it across a switch and a fresh restart", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    const launch = (await getVerifiedSystemCodexLaunch())!;
    expect(await recordSystemCodexSession(launch, firstId)).toBe(true);
    await restartSystemCoordinator();
    expect(startupScripts.at(-1)).toContain(`'resume' '${firstId}'`);
    expect(getLastCoordinatorSpawnMode()).toBe("resumed");
    expect(await getActiveSystemCoordinatorSessionId()).toBe(firstId);
    expect(await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId)).toBe(true);
    await select("lmstudio:local/model");
    await restartSystemCoordinator();
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    expect(await Bun.file(join(home, "coordinator-codex-session.json")).json()).toMatchObject({ model: "lmstudio:local/model" });
    await select("codex:gpt-5.4");
    await restartSystemCoordinator();
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    expect(await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId)).toBe(true);
    await Bun.write(join(home, "coordinator.refs"), `${process.pid}\n`);
    expect(await restartSystemCoordinatorFresh()).toBe(true);
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    expect(await getActiveSystemCoordinatorSessionId()).not.toBe(firstId);
    expect(await Bun.file(join(home, "coordinator.refs")).text()).toBe(`${process.pid}\n`);
  });

  test("keeps the original native identity when a wrapped launch gains or replaces a Codex child", async () => {
    launcherCommand = "node";
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    expect((await getVerifiedSystemCodexLaunch())?.nativePid).toBe(102);
    extraNative = true;
    expect(await getVerifiedSystemCodexLaunch()).toBeNull();
    extraNative = false;
    nativePid = 103;
    expect(await getVerifiedSystemCodexLaunch()).toBeNull();
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
    expect(pin).toBe(`102:${startedAt}`);
  });

  test("adopts and captures the original LM Studio pane while busy without a banner", async () => {
    await select("lmstudio:local/model");
    await ensureSystemCoordinator();
    const { launchId } = (await getVerifiedSystemCodexLaunch())!;
    // A long conversation has pushed the startup banner beyond the capture.
    output = `${"• Response line\n".repeat(60)}›\n  local/model high · Context 23% left\n  esc twice to interrupt\n`;
    selectedPane = "%23";
    await ensureSystemCoordinator();
    expect(getLastCoordinatorSpawnMode()).toBe("existing");
    expect(await detectSystemCoordinatorState()).toBe("running");
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
    expect(await captureSystemCodexCoordinator()).toMatchObject({ output, cli: "lmstudio", launchId });
    expect(await captureSystemCoordinatorDisplay(IB_COORDINATOR_SESSION, "beginning")).toBe(output);
    expect(calls.some(cmd => cmd.at(-1)?.includes("capture-pane -t %22 -p -e -J -S - -E -"))).toBe(true);
    panePid = 105; // respawn-pane keeps the old pane ID and options
    expect(await captureSystemCodexCoordinator()).toBeNull();
    expect(await captureSystemCoordinatorDisplay(IB_COORDINATOR_SESSION, 200)).toBeNull();
    expect(await detectSystemCoordinatorState()).toBe("stopped");
  });

  test.each(["focus", "pane", "native", "copy mode", "human draft", "lost reply"])("uses one guarded input operation with %s", async change => {
    const { drainOutbox, setSendSpawnRunner, resetSendSpawnRunner } = await import("./ib-commands");
    const { buildSystemCoordinatorAgent } = await import("./index");
    const { enqueueOutbox, outboxLockPath, readOutbox } = await import("./outbox");
    launcherCommand = "node";
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    expect(systemCoordinatorSessionProbeArgs(IB_COORDINATOR_SESSION)).toEqual([
      join(account, "tmux"), "-S", "/test/socket", "has-session", "-t", "=ib-coordinator:",
    ]);
    await waitForCoordinatorPaneRegistration();
    selectedPane = "%23";
    expect(await isSystemCoordinatorDeliveryPaneLive()).toBe(true);
    expect(calls.at(-1)?.slice(0, 8)).toEqual([join(account, "tmux"), "-S", "/test/socket", "-u", "display-message", "-p", "-t", "%22"]);
    selectedPane = "%22";
    const message = `${"x".repeat(499)}🌲\nDon't expand $HOME or #{pane_id}. This is a backslash: \\;`;
    const queued = await enqueueOutbox(home, { message: `${message}\x1b\x03`, fromAgent: "", raw: true });
    if (change === "native") onStage = () => { nativePid = 103; };
    if (change === "human draft") onStage = () => { output = readyPane.replace("›", "› human draft"); };
    loseSubmitReply = change === "lost reply";
    const writes: string[] = [];
    inputAction = cmd => {
      expect(existsSync(outboxLockPath(home))).toBe(true);
      expect(cmd.slice(0, 4)).toEqual([join(account, "tmux"), "-S", "/test/socket", "-u"]);
      expect(cmd.slice(4, 8)).toEqual(["if-shell", "-F", "-t", "%22"]);
      expect(cmd[8]).toContain(`#{==:#{pane_id},%22}`);
      expect(cmd[8]).toContain(`#{==:#{@ib-system-codex-launch},${launchNonce}}`);
      expect(cmd[8]).toContain(`#{==:#{@ib-system-codex-native},102:${startedAt}}`);
      const body = cmd.at(-1)!;
      expect(body).not.toContain("Don't expand");
      expect(body).toEndWith("display-message -p -t %22 ib-input-sent");
      const buffer = /^paste-buffer -drS -b (\S+) -t %22 ; set-option/.exec(body)![1]!;
      expect(buffers.get(buffer)).toBe(framed(message));
      if (change === "pane") panePid = 105;
      if (change === "copy mode" && writes.length === 0) paneInMode = true;
      writes.push(body);
      selectedPane = "%23";
      return true;
    };
    setSendSpawnRunner(() => { throw new Error("Codex delivery must use the recorded tmux client"); });
    try {
      const result = await drainOutbox(buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION, home), home);
      const delivered = change === "focus" || change === "lost reply";
      expect(result.ok).toBe(delivered);
      expect(writes).toHaveLength(change === "native" || change === "human draft" ? 0 : 1);
      expect(await readOutbox(home)).toEqual(delivered ? [] : [queued]);
      if (!delivered) expect(receipt).not.toBe(Bun.SHA256.hash(queued.id, "hex"));
      if (change === "copy mode") {
        expect(paneInMode).toBe(true);
        expect(output).toBe(readyPane);
        paneInMode = false;
        expect((await drainOutbox(buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION, home), home)).ok).toBe(true);
        expect(writes).toHaveLength(2);
        expect(await readOutbox(home)).toEqual([]);
      }
      if (delivered) {
        // Emulate a drain interrupted before its queue rewrite. The receipt
        // protects this exact ID even while the pane is busy.
        output = "Working (5s • esc to interrupt)\n";
        const launch = (await getVerifiedSystemCodexLaunch())!;
        expect(await sendSystemCodexDraft(launch, message, queued.id)).toBeNull();
        expect(writes).toHaveLength(1);
      }
      expect(buffers.size).toBe(0);
    } finally {
      resetSendSpawnRunner();
    }
  });

  test.each([false, true])("a Codex restart (fresh=%s) reports failure if shutdown supersedes its launch", async fresh => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    setCoordinatorSleepFn(async ms => {
      if (ms === 500) await discardSystemCoordinator();
    });
    if (fresh) expect(await restartSystemCoordinatorFresh()).toBe(false);
    else expect(await restartSystemCoordinator()).toBeNull();
    expect(await getVerifiedSystemCodexLaunch()).toBeNull();
  });

  const realTmux = Bun.which("tmux");
  test.skipIf(!realTmux)("preserves an early Codex exit and its stderr before removing the pane", async () => {
    await select("lmstudio:local/model");
    const executable = join(account, "codex");
    await Bun.write(executable, "#!/bin/sh\nprintf '%s\\n' 'fixture startup error' >&2\nexit 41\n");
    await chmod(executable, 0o700);
    const socket = join(account, "crash-socket");
    const mock = coordinatorSpawnCtx.runner;
    const originalWhich = Bun.which.bind(Bun);
    const which = spyOn(Bun, "which").mockImplementation((name, options) =>
      name === "codex" || name === "ib" ? join(account, name) : originalWhich(name, options));
    const tmux = (args: string[]) => Bun.spawnSync([realTmux!, "-f", "/dev/null", "-S", socket, ...args]);
    processStartEpochSecondsCtx.set(() => startedAt);
    setCoordinatorSleepFn(async () => { await Bun.sleep(10); });
    coordinatorSpawnCtx.set((cmd, opts) => {
      if (cmd[0] !== "tmux" && cmd[0] !== join(account, "tmux")) return mock(cmd, opts);
      const args = cmd.slice(cmd[1] === "-S" ? 3 : 1);
      if (args.at(-1)?.endsWith("ib-startup-sent")) {
        expect(readFileSync(join(home, startupScriptOf(args.at(-1)!)!), "utf8")).toContain(`'${executable}'`);
      }
      const proc = Bun.spawn([realTmux!, "-f", "/dev/null", "-S", socket, ...args], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
    });
    try {
      await expect(ensureSystemCoordinator()).rejects.toThrow("did not reach a verified ready prompt");
      const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
      expect(dumps).toHaveLength(1);
      const path = join(home, dumps[0]!);
      const dump = await Bun.file(path).text();
      expect(dump).toContain("Pane state: exited");
      expect(dump).toContain("Exit status: 41");
      expect(dump).toContain("Matching SessionStart record: unavailable");
      expect(dump).toContain("fixture startup error");
      const launch = await Bun.file(join(home, "coordinator-codex-launch.json")).json() as SystemCodexPane;
      expect(dump).not.toContain(launch.launchId);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(await Bun.file(join(home, "watch.log")).text()).toContain(`Diagnostics saved to ${path}`);
      expect(tmux(["has-session", "-t", "=ib-coordinator:"]).exitCode).toBe(1);
    } finally {
      if (existsSync(socket)) tmux(["kill-server"]);
      which.mockRestore();
    }
  });

  test.skipIf(!realTmux)("a real tmux copy-mode race delivers no bytes and its retry delivers one bracketed draft and Enter", async () => {
    const socket = join(account, "socket");
    const received = join(account, "input");
    const reader = join(account, "reader.ts");
    await Bun.write(reader, `
      const stty = Bun.spawnSync(["/bin/stty", "raw", "-echo"], { stdin: "inherit" });
      if (stty.exitCode !== 0) process.exit(stty.exitCode);
      process.stdout.write(${JSON.stringify("\x1b[?2004h" + readyPane.replaceAll("\n", "\r\n"))});
      const bytes: Buffer[] = [];
      for await (const chunk of Bun.stdin.stream()) {
        bytes.push(Buffer.from(chunk));
        await Bun.write(${JSON.stringify(received)}, Buffer.concat(bytes));
      }
    `);
    const tmux = (...args: string[]) => {
      const result = Bun.spawnSync([realTmux!, "-f", "/dev/null", "-S", socket, "-u", ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trimEnd();
    };
    try {
      const [paneId, pid] = tmux("new-session", "-dP", "-F", "#{pane_id}\t#{pane_pid}", "-s", IB_COORDINATOR_SESSION,
        process.execPath, reader).split("\t");
      const launchId = crypto.randomUUID();
      const launch = {
        executable: realTmux!, socket, paneId: paneId!, panePid: Number(pid), startedAt, launchId,
        model: "lmstudio:local/model", ibBinaryPath: join(account, "ib"),
      } satisfies SystemCodexPane;
      await Bun.write(join(home, "coordinator-codex-launch.json"), JSON.stringify(launch));
      tmux("set-option", "-p", "-t", launch.paneId, "@ib-system-codex-launch", launchId);
      const [day, month, dateOfMonth, year, time] = new Date(startedAt * 1000).toString().split(" ");
      const processPrefix = `${pid}  1 ${day} ${month} ${dateOfMonth} ${time} ${year} `;
      systemCodexProcessTableCtx.set(async () => `${"PID PPID STARTED".padEnd(processPrefix.length)}KERNEL COMMAND\n${processPrefix}codex  /fixture/codex`);
      systemCodexNonceCtx.set((nativePid, nonce) => nativePid === launch.panePid && nonce === launchId);
      let enterCopyMode = false;
      let rotateBeforePaste = false;
      coordinatorSpawnCtx.set((cmd, opts) => {
        if (cmd.at(-1)?.startsWith("paste-buffer")) {
          if (enterCopyMode) {
            enterCopyMode = false;
            tmux("copy-mode", "-t", launch.paneId);
          }
          if (rotateBeforePaste) {
            rotateBeforePaste = false;
            // SessionStart has published the new pane conversation, while
            // the shared session record still holds the previous one.
            tmux("set-option", "-p", "-t", launch.paneId, "@ib-system-conversation", `codex:${"f".repeat(64)}`);
          }
        }
        const proc = Bun.spawn(cmd, { stdin: opts?.stdin === "pipe" ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
        return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, stdin: proc.stdin ?? undefined, kill: () => proc.kill("SIGKILL") };
      });
      await waitFor(() => tmux("capture-pane", "-p", "-t", launch.paneId).includes("Context 25% left"));
      const verified = (await getVerifiedSystemCodexLaunch())!;
      expect(verified).not.toBeNull();
      expect(await recordSystemCodexSession(verified, firstId)).toBe(true);
      expect(acknowledgeSystemCodexStartup(verified, firstId)).toBe(true);
      tmux("split-window", "-h", "-t", launch.paneId, "sleep", "30");
      expect((await captureSystemCodexCoordinator())?.output).toContain("Context 25% left");

      const text = "One 🌲\nTwo";
      const queueId = crypto.randomUUID();
      enterCopyMode = true;
      expect(await sendSystemCodexDraft(verified, text, queueId)).not.toBeNull();
      expect(tmux("display-message", "-p", "-t", launch.paneId, "#{pane_in_mode}")).toBe("1");
      expect(existsSync(received)).toBe(false);
      tmux("send-keys", "-t", launch.paneId, "-X", "cancel");
      tmux("set-hook", "-g", "after-paste-buffer", `copy-mode -t ${launch.paneId}`);
      expect(await sendSystemCodexDraft(verified, text, queueId)).toBeNull();
      expect(tmux("display-message", "-p", "-t", launch.paneId, "#{pane_in_mode}")).toBe("1");
      expect(await sendSystemCodexDraft(verified, text, queueId)).toBeNull();
      const expected = framed(text);
      await waitFor(async () => (await Bun.file(received).exists()) && (await Bun.file(received).text()).length >= expected.length);
      expect(await Bun.file(received).text()).toBe(expected);

      tmux("send-keys", "-t", launch.paneId, "-X", "cancel");
      const original = await captureSystemCodexCoordinator();
      rotateBeforePaste = true;
      expect(await sendSystemCodexDraft(verified, "/compact", crypto.randomUUID(), original!.commandTarget)).not.toBeNull();
      expect(rotateBeforePaste).toBe(false);
      expect(await Bun.file(received).text()).toBe(expected);

      tmux("respawn-pane", "-k", "-t", launch.paneId, "sleep", "30");
      expect(tmux("display-message", "-p", "-t", launch.paneId, "#{pane_id}")).toBe(launch.paneId);
      expect(await captureSystemCodexCoordinator()).toBeNull();
      expect(await sendSystemCodexDraft(verified, "do not type into the replacement", crypto.randomUUID())).not.toBeNull();
    } finally {
      if (existsSync(socket)) tmux("kill-server");
    }
  });

  test("keeps the existing pane when preflight fails and removes an unready launch", async () => {
    await select("codex:gpt-5.4");
    hasSession = true;
    cliVersion = "codex-cli 0.149.0";
    await expect(restartSystemCoordinator()).rejects.toThrow("stable Codex CLI 0.165.0");
    cliVersion = "codex-cli 0.174.0";
    preflightFailure = "nonzero";
    await expect(restartSystemCoordinatorFresh()).rejects.toThrow("codex-pre-tool-use preflight failed");
    preflightFailure = "legacy-output";
    await expect(restartSystemCoordinator()).rejects.toThrow("installed ib does not support the system hook");
    expect(calls.some(cmd => cmd.includes("kill-session") || cmd.includes("new-session"))).toBe(false);
    preflightFailure = null;
    hasSession = false;
    output = "login required";
    await expect(ensureSystemCoordinator()).rejects.toThrow("did not reach a verified ready prompt");
    expect(calls.some(cmd => cmd.at(-1) === "kill-pane -t %22")).toBe(true);
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
    output = readyPane;
    liveHooks = false;
    await expect(ensureSystemCoordinator()).rejects.toThrow("support for its inline hooks");
    expect(calls.filter(cmd => cmd.at(-1) === "kill-pane -t %22")).toHaveLength(2);
    expect(await shouldDeferSystemCoordinatorDelivery()).toBe(true);
  });

  test("refuses an unexpected folder trust menu without sending input to it", async () => {
    await select("codex:gpt-5.4");
    output = "Do you trust this folder?\n› 1. Trust and continue\n  2. Back to Agent Command Center\nenter continue · esc back\n";
    await expect(ensureSystemCoordinator()).rejects.toThrow("unexpected folder trust prompt");
    expect(calls.some(cmd => cmd.includes("load-buffer"))).toBe(false);
    expect(calls.some(cmd => cmd.at(-1) === "kill-pane -t %22")).toBe(true);
  });

  test("dumps a pane that exits between hook readiness and the tmux handoff", async () => {
    await select("codex:gpt-5.4");
    exitOnHandoff = true;
    await expect(ensureSystemCoordinator()).rejects.toThrow("Could not finish system Codex startup");
    const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
    expect(dumps).toHaveLength(1);
    const dump = await Bun.file(join(home, dumps[0]!)).text();
    expect(dump).toContain("Matching SessionStart record: present");
    expect(dump).toContain("Startup check acknowledged: yes");
    expect(dump).toContain("Exit signal: 15");
    expect(await Bun.file(join(home, "watch.log")).text()).not.toContain("ready mode=");
    expect(hasSession).toBe(false);
  });

  test("checks the native Codex process again when its launcher survives the handoff", async () => {
    await select("lmstudio:local/model");
    launcherCommand = "node";
    loseNativeOnHandoff = true;
    await expect(ensureSystemCoordinator()).rejects.toThrow("Could not verify the native Codex process at startup handoff");
    expect(hasSession).toBe(false);
    expect(await Bun.file(join(home, "watch.log")).text()).not.toContain("ready mode=");
  });

  test("avoids binding, capturing, or killing a replacement in the original pane slot", async () => {
    await select("codex:gpt-5.4");
    replaceBeforeBinding = true;
    output = "different pane output";
    await expect(ensureSystemCoordinator()).rejects.toThrow("Could not bind the original system Codex pane");
    const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
    expect(dumps).toHaveLength(1);
    const dump = await Bun.file(join(home, dumps[0]!)).text();
    expect(dump).toContain("Pane output unavailable");
    expect(dump).not.toContain(output);
    expect(calls.some(cmd => cmd.at(-1)?.endsWith("ib-startup-sent"))).toBe(false);
    expect(await Bun.file(join(home, "coordinator-codex-launch.json")).exists()).toBe(false);
    expect(hasSession).toBe(true);
  });

  test("withholds startup input from a pane respawned after binding", async () => {
    await select("codex:gpt-5.4");
    replaceBeforeLaunchInput = true;
    await expect(ensureSystemCoordinator()).rejects.toThrow("Could not send startup input to the original Codex pane");
    expect(startupScripts).toHaveLength(0);
    expect((await readdir(home)).some(name => name.startsWith("coordinator-codex-start-"))).toBe(false);
    expect(hasSession).toBe(true);
  });

  test("dumps and cleans up a pane created by tmux before its creation hook fails", async () => {
    await select("codex:gpt-5.4");
    creationHookFails = true;
    await expect(ensureSystemCoordinator()).rejects.toThrow("fixture after-new-session hook failed");
    const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
    expect(dumps).toHaveLength(1);
    expect(await Bun.file(join(home, dumps[0]!)).text()).toContain("fixture after-new-session hook failed");
    expect(startupScripts).toHaveLength(0);
    expect(hasSession).toBe(false);
  });

  test("reports the startup error even when tmux cleanup throws", async () => {
    await select("codex:gpt-5.4");
    output = "login required";
    cleanupThrows = true;
    await expect(ensureSystemCoordinator()).rejects.toThrow(/did not reach a verified ready prompt.*fixture tmux cleanup timed out/);
    const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
    expect(dumps).toHaveLength(1);
    expect(await Bun.file(join(home, dumps[0]!)).text()).toContain("login required");
  });

  test("replaces a failed saved-session resume with a fresh Codex pane", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    expect(await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId)).toBe(true);
    resumeFails = true;
    await restartSystemCoordinator();
    expect(startupScripts.map(script => script.includes("'resume'"))).toEqual([false, true, false]);
    expect(calls.filter(cmd => cmd.at(-1) === "kill-pane -t %22")).toHaveLength(1);
    const dumps = (await readdir(home)).filter(name => name.startsWith("coordinator-codex-startup-fail-"));
    expect(dumps).toHaveLength(1);
    const dump = await Bun.file(join(home, dumps[0]!)).text();
    expect(dump).toContain("Codex resume startup failed");
    expect(dump).toContain("Pane state: running");
    expect(dump).toContain("cannot find saved session");
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    expect(await getActiveSystemCoordinatorSessionId()).not.toBe(firstId);
  });

  test("reports a failed diagnostic write and still retries a failed resume", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId);
    resumeFails = true;
    setWatchLogPath(join(home, "agent-types", "system-coordinator.md", "watch.log"));
    expect(await restartSystemCoordinator()).toBe("fresh");
    expect(getLastCoordinatorSpawnMode()).toBe("fresh");
    expect(takeCoordinatorPaneWarning()).toContain("Could not save Codex startup diagnostics");
  });

  test("still retries a failed resume when clearing its previous record fails", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId);
    resumeFails = failResumeRecordRemoval = true;
    expect(await restartSystemCoordinator()).toBe("fresh");
    expect(startupScripts.map(script => script.includes("'resume'"))).toEqual([false, true, false]);
    expect(takeCoordinatorPaneWarning()).toContain("Could not clear the failed Codex resume record");
  });

  test("drains the ready Codex pane and uses its session context for autoprompt", async () => {
    await select("lmstudio:local/model");
    await ensureSystemCoordinator();
    const prompts: unknown[] = [];
    let drains = 0;
    coordinatorOutboxDrainCtx.set(async () => { drains++; });
    autopromptConfigResolverCtx.set(async () => ({ thresholds: [30], prompt: "Context at {CONTEXT}%" }));
    coordinatorAutopromptSendCtx.set(async (message, meta) => {
      prompts.push({ message, sessionId: meta?.sessionId });
      return { ok: true, stderr: "" };
    });
    output = readyPane.replace("25%", "40%");
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(drains).toBe(1);
    expect(prompts).toEqual([]);
    expect(await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, firstId)).toBe(true);
    output = readyPane;
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(drains).toBe(2);
    expect(prompts).toEqual([{ message: "Context at 25%", sessionId: firstId }]);
    output = readyPane.replace("›", "› unsent draft");
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(drains).toBe(2);
  });

  test("drains a context notice from the completed turn of a ready system Codex pane", async () => {
    const { buildSystemCoordinatorAgent } = await import("./index");
    const { drainOutbox, resetSendSpawnRunner, setSendSpawnRunner } = await import("./ib-commands");
    const { enqueueOutbox, readOutbox } = await import("./outbox");
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    const sessionId = await getActiveSystemCoordinatorSessionId();
    expect(sessionId).not.toBeNull();
    autopromptConfigResolverCtx.set(async () => ({ thresholds: [30], prompt: "Context at {CONTEXT}%" }));
    output = readyPane.replace("›", "I HAVE COMPLETED THE GOAL\n\n›");
    let sawContext = false;
    inputAction = () => {
      sawContext ||= [...buffers.values()].some(value => value.includes("Context at 25%"));
      return true;
    };
    tmuxSpawnCtx.set(() => { throw new Error("Codex autoprompt must use the verified capture"); });
    setSendSpawnRunner(() => { throw new Error("Codex autoprompt must use the recorded tmux client"); });
    try {
      await enqueueOutbox(home, {
        message: "awaiting live context", fromAgent: "@watchdog", raw: true,
        autoprompt: { isSystemCoordinator: true, thresholds: [30], sessionId: sessionId! },
      });
      const agent = { ...buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION), repoPath: account };
      expect((await drainOutbox(agent, home)).ok).toBe(true);
      expect(sawContext).toBe(true);
      expect(await readOutbox(home)).toEqual([]);
    } finally {
      resetSendSpawnRunner();
      tmuxSpawnCtx.reset();
    }
  });

  test.each(["rotation", "submitted clear"] as const)("drops stale Telegram compaction after a same-pane %s", async change => {
    const { buildSystemCoordinatorAgent } = await import("./index");
    const { drainOutbox } = await import("./ib-commands");
    const { enqueueOutbox, readOutbox } = await import("./outbox");
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    const original = (await captureSystemCodexCoordinator())!;
    const opts = { fromAgent: "@telegram", raw: true, systemCommandTarget: original.commandTarget };
    if (change === "submitted clear") await enqueueOutbox(home, { ...opts, message: "/clear" });
    await enqueueOutbox(home, { ...opts, message: "/compact" });
    if (change === "rotation") {
      expect(await recordSystemCodexSession((await getVerifiedSystemCodexLaunch())!, crypto.randomUUID(), home, "clear")).toBe(true);
      const rotated = await captureSystemCodexCoordinator();
      expect(rotated?.launchId).toBe(original.launchId);
      expect(rotated?.commandTarget).not.toBe(original.commandTarget);
    }
    const writes: string[] = [];
    inputAction = cmd => {
      const buffer = /paste-buffer -drS -b (\S+)/.exec(cmd.at(-1)!)?.[1];
      if (buffer) writes.push(String(buffers.get(buffer)));
      return true;
    };
    const agent = { ...buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION), repoPath: account };
    expect((await drainOutbox(agent, home)).ok).toBe(true);
    expect(writes).toEqual(change === "submitted clear" ? [framed("/clear")] : []);
    expect(await readOutbox(home)).toEqual([]);
  });

  test("recovers Codex commands after a one-shot conversation publication failure", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    const original = (await captureSystemCodexCoordinator())!;
    const launch = (await getVerifiedSystemCodexLaunch())!;
    failConversationPublish = true;
    expect(await recordSystemCodexSession(launch, crypto.randomUUID(), home, "clear")).toBe(true);
    expect(conversation).toEndWith(original.commandTarget);
    expect(await sendSystemCodexDraft(launch, "/clear", crypto.randomUUID(), original.commandTarget)).not.toBeNull();
    const recovered = (await captureSystemCodexCoordinator())!;
    expect(recovered.commandTarget).not.toBe(original.commandTarget);
    expect(await sendSystemCodexDraft(launch, "/clear", crypto.randomUUID(), recovered.commandTarget)).toBeNull();
    expect(conversation).toEndWith(recovered.commandTarget);
  });

  test("serializes a failed SessionStart publication with an in-flight guarded paste", async () => {
    await select("codex:gpt-5.4");
    await ensureSystemCoordinator();
    const original = (await captureSystemCodexCoordinator())!;
    const launch = (await getVerifiedSystemCodexLaunch())!;
    const enteredPaste = Promise.withResolvers<void>();
    const finishPaste = Promise.withResolvers<void>();
    inputCompletion = finishPaste.promise;
    inputAction = () => {
      enteredPaste.resolve();
      return true;
    };
    const sending = sendSystemCodexDraft(launch, "/compact", crypto.randomUUID(), original.commandTarget);
    await enteredPaste.promise;
    failConversationPublish = true;
    const recording = recordSystemCodexSession(launch, crypto.randomUUID(), home, "clear");
    try {
      await Bun.sleep(30);
      expect(failConversationPublish).toBe(true);
      expect((await captureSystemCodexCoordinator())?.commandTarget).toBe(original.commandTarget);
    } finally {
      finishPaste.resolve();
    }
    expect(await sending).toBeNull();
    expect(await recording).toBe(true);
    expect(failConversationPublish).toBe(false);
    expect((await captureSystemCodexCoordinator())?.commandTarget).not.toBe(original.commandTarget);
    expect(conversation).toEndWith(original.commandTarget);
    expect(await sendSystemCodexDraft(launch, "/compact", crypto.randomUUID(), original.commandTarget)).not.toBeNull();
  });

  test("queues a multiline Telegram message while LM Studio is busy and delivers it after a fresh restart", async () => {
    const { TelegramDispatcher, sendCtx } = await import("./channels/dispatcher");
    const { resetMessageCache } = await import("./channels/message-cache");
    const { buildSystemCoordinatorAgent, resetSystemCoordinatorHasSessionFn, sendToSystemCoordinator, setSystemCoordinatorHasSessionFn } = await import("./index");
    const { drainOutbox, resetSendSpawnRunner, setSendSpawnRunner } = await import("./ib-commands");
    const { readOutbox } = await import("./outbox");
    const replies: string[] = [];
    const client = {
      sendMessage: async ({ text }: { text: string }) => {
        replies.push(text);
        return { ok: true, result: { message_id: 99 } };
      },
    } as unknown as import("./channels/telegram-client").TelegramClient;
    const dispatcher = new TelegramDispatcher({
      client, chatId: "100", allowedChatIds: ["100"], allowedUserIds: [], getCoordinatorCli: getActiveSystemCoordinatorCli,
    });
    const message = `${"x".repeat(499)}🌲\nHere's a second line with $HOME and a backslash: \\`;
    await select("lmstudio:local/model");
    await ensureSystemCoordinator();
    const originalSessionId = await getActiveSystemCoordinatorSessionId();
    const original = await captureSystemCodexCoordinator();
    expect(original).not.toBeNull();
    output = readyPane.replace("›", "Working (5s • esc to interrupt)\n\n›");
    sendCtx.set(sendToSystemCoordinator);
    setSystemCoordinatorHasSessionFn(async () => hasSession);
    setSendSpawnRunner(() => { throw new Error("LM Studio delivery must use the recorded tmux client"); });
    try {
      await dispatcher["processBatch"]([{ update_id: 1, message: { message_id: 1, chat: { id: 100 }, date: 1, text: message } }]);
      const queued = await readOutbox(home);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.message).toContain(message);
      expect(queued[0]?.message).toContain('<channel source="telegram"');
      expect(queued[0]?.raw).toBe(true);
      selectedPane = "%23";
      tmuxSpawnCtx.set(() => ({ stdout: mockStream(readyPane.replace("25%", "91%")), stderr: emptyStream(), exited: Promise.resolve(0) }));
      await dispatcher["processBatch"]([{ update_id: 2, message: { message_id: 2, chat: { id: 100 }, date: 2, text: "/context" } }]);
      expect(replies).toEqual(["Coordinator context remaining: 25%."]);
      const compact = await sendToSystemCoordinator("/compact", {
        fromAgent: "@telegram", raw: true, systemCommandTarget: original!.commandTarget,
      });
      expect(compact.ok).toBe(true);
      expect(await readOutbox(home)).toHaveLength(2);

      output = readyPane;
      expect(await restartSystemCoordinatorFresh()).toBe(true);
      expect(await getActiveSystemCoordinatorSessionId()).not.toBe(originalSessionId);
      expect((await readOutbox(home))[0]).toEqual(queued[0]);
      const writes: string[] = [];
      inputAction = cmd => {
        const pasteBuffer = /paste-buffer -drS -b (\S+)/.exec(cmd.at(-1)!)?.[1];
        if (pasteBuffer) writes.push(String(buffers.get(pasteBuffer)));
        return true;
      };
      const agent = { ...buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION), repoPath: account };
      expect((await drainOutbox(agent, home)).ok).toBe(true);
      expect(writes).toEqual([framed(queued[0]!.message)]);
      expect(await readOutbox(home)).toEqual([]);
    } finally {
      sendCtx.reset();
      resetSendSpawnRunner();
      tmuxSpawnCtx.reset();
      resetSystemCoordinatorHasSessionFn();
      resetMessageCache();
    }
  });
});

describe("waitForCoordinatorReady", () => {
  let logDir: string;
  let logPath: string;

  beforeEach(async () => {
    // No-op sleep so the 30×500ms budget runs instantly in tests.
    setCoordinatorSleepFn(async () => {});
    // Redirect the watch log to a temp file so the exhausted-poll diagnostic
    // never touches the real ~/.itsybitsy/watch.log.
    logDir = await mkdtemp(join(tmpdir(), "ready-poll-log-"));
    logPath = join(logDir, "watch.log");
    // A live Codex launch record would select Codex readiness instead of the
    // Claude pane markers exercised here.
    setUserHome(logDir);
    setWatchLogPath(logPath);
  });

  afterEach(async () => {
    tmuxSpawnCtx.reset();
    resetCoordinatorSleepFn();
    resetWatchLogPath();
    resetUserHome();
    await rm(logDir, { recursive: true, force: true });
  });

  /** Stub the coordinator's capture-pane spawn to return a fixed pane body. */
  function stubCapture(paneBody: string, exitCode = 0): void {
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        return { stdout: mockStream(paneBody), stderr: emptyStream(), exited: Promise.resolve(exitCode) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
  }

  // Each of the four shared STARTUP_MARKERS must be accepted as ready.
  test("returns ready on the original 'Claude Code v' marker", async () => {
    stubCapture("loading...\nClaude Code v1.2.3");
    expect(await waitForCoordinatorReady()).toBe(true);
  });

  test("returns ready on the original '[USER TASK]' marker", async () => {
    stubCapture("[USER TASK] do the thing");
    expect(await waitForCoordinatorReady()).toBe(true);
  });

  // Newly-accepted marker #1 — a resumed session shows the boxed logo line.
  test("returns ready on the newly-accepted boxed-logo marker '╭─ Claude Code'", async () => {
    stubCapture("╭─ Claude Code\n│ resumed session");
    expect(await waitForCoordinatorReady()).toBe(true);
  });

  // Newly-accepted marker #2 — the agent-context header a resumed session emits.
  test("returns ready on the newly-accepted '[AGENT CONTEXT]' marker", async () => {
    stubCapture("[AGENT CONTEXT] resumed coordinator session");
    expect(await waitForCoordinatorReady()).toBe(true);
  });

  // Guards against STARTUP_MARKERS silently drifting away from the four the
  // above cases assert (an emptied array would make marker tests vacuous).
  test("STARTUP_MARKERS holds exactly the four expected markers", () => {
    expect(STARTUP_MARKERS).toEqual([
      "Claude Code v",
      "[USER TASK]",
      "╭─ Claude Code",
      "[AGENT CONTEXT]",
    ]);
  });

  test("exhausted poll returns false and logs the last 5 non-empty pane lines", async () => {
    // Pane body with an interior blank line so we can prove the log keeps only
    // the last 5 NON-EMPTY lines (l1 is dropped, the blank is dropped).
    const paneBody = ["l1", "l2", "l3", "", "l4", "l5", "l6"].join("\n");
    stubCapture(paneBody);

    const ready = await waitForCoordinatorReady();
    expect(ready).toBe(false);

    const log = await readFile(logPath, "utf-8");
    // Single log call: header names the nominal 30×500ms = 15000ms budget.
    expect(log).toContain("[coordinator] ready-poll exhausted after 15000ms; pane tail:");
    // The last 5 non-empty lines, newline-joined, blank line dropped.
    expect(log).toContain("l2\nl3\nl4\nl5\nl6");
    // The dropped earliest line must not appear in the tail.
    expect(log).not.toContain("l1\nl2");
  });

  test("exhausted poll with a null final capture logs the null sentinel", async () => {
    // capture-pane exits non-zero → captureTmuxOutput returns null every poll.
    stubCapture("", 1);

    const ready = await waitForCoordinatorReady();
    expect(ready).toBe(false);

    const log = await readFile(logPath, "utf-8");
    expect(log).toContain("[coordinator] ready-poll exhausted after 15000ms; pane tail:");
    expect(log).toContain("(final capture returned null)");
  });
});

// -------------------------------------------------------------------
// discardSystemCoordinator
// -------------------------------------------------------------------
describe("discardSystemCoordinator", () => {
  let tmpDir: string;
  let typesHome: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-discard-"));
    setCoordinatorHome(tmpDir);
    // Isolate the home dir (via setUserHome) so the transcript-dir
    // lookup (~/.claude/projects/<encoded>) resolves under a test-controlled tree.
    typesHome = await mkdtemp(join(tmpdir(), "coord-discard-home-"));
    setUserHome(typesHome);
    setCoordinatorSleepFn(async () => {}); // No-op sleep so tests don't actually wait 1s
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorSleepFn();
    resetUserHome();
    await rm(tmpDir, { recursive: true, force: true });
    await rm(typesHome, { recursive: true, force: true });
  });

  test("kills tmux, writes cleared marker, removes self PID from refs", async () => {
    const refsFile = join(tmpDir, "coordinator.refs");
    const otherPid = process.ppid;
    await Bun.write(refsFile, `${otherPid}\n${process.pid}\n`);

    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await discardSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("kill-session") && c.includes("ib-coordinator"))).toBe(true);

    const markerExists = await Bun.file(join(tmpDir, "coordinator-session.cleared")).exists();
    expect(markerExists).toBe(true);

    const refs = await readFile(refsFile, "utf-8");
    expect(refs).not.toContain(String(process.pid));
    expect(refs).toContain(String(otherPid));
  });

  test("regression: cleared marker is later than a transcript flushed after kill-session", async () => {
    // Reproduces the race in the live bug report: `tmux kill-session` returns
    // immediately but Claude takes ~500–700ms to flush its final transcript
    // batch. Simulate that by laying down a transcript whose mtime is in the
    // future relative to "now" (the moment writeClearedMarker computes its
    // timestamp). The fix scans the dir and bumps the marker past that mtime.
    const sessionId = "55555555-5555-5555-5555-555555555555";
    const encoded = encodeClaudeProjectPath(tmpDir);
    const projectDir = join(typesHome, ".claude", "projects", encoded);
    await mkdir(projectDir, { recursive: true });
    const transcriptPath = join(projectDir, `${sessionId}.jsonl`);
    await Bun.write(transcriptPath, "{}\n");

    // Set the transcript's mtime to 500ms in the future — simulates a flush
    // that lands AFTER the kill-session returns but BEFORE the marker is
    // stamped at "Date.now()".
    const { utimes, stat } = await import("fs/promises");
    const future = new Date(Date.now() + 500);
    await utimes(transcriptPath, future, future);
    const transcriptMtime = (await stat(transcriptPath)).mtimeMs;

    coordinatorSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0),
    }));

    await discardSystemCoordinator();

    const markerRaw = (await readFile(join(tmpDir, "coordinator-session.cleared"), "utf-8")).trim();
    const markerValue = parseInt(markerRaw, 10);
    expect(markerValue).toBeGreaterThan(transcriptMtime);
  });
});

// -------------------------------------------------------------------
// PID reference counting
// -------------------------------------------------------------------
describe("acquireSystemCoordinator / releaseSystemCoordinator", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-refs-"));
    setCoordinatorHome(tmpDir);
    // readLivePids logs a [coordinator-prune] line to the watch log whenever it
    // drops a stale PID. Redirect that log into the temp dir so the prune tests
    // below never append to the developer's real ~/.itsybitsy/watch.log.
    const { setWatchLogPath } = await import("./watch-log");
    setWatchLogPath(join(tmpDir, "watch.log"));
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    resetCoordinatorHome();
    const { resetWatchLogPath } = await import("./watch-log");
    resetWatchLogPath();
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("acquire writes current PID to refs file", async () => {
    await acquireSystemCoordinator();

    const content = await readFile(join(tmpDir, "coordinator.refs"), "utf-8");
    expect(content).toContain(String(process.pid));
  });

  test("acquire is idempotent — same PID not duplicated", async () => {
    await acquireSystemCoordinator();
    await acquireSystemCoordinator();

    const content = await readFile(join(tmpDir, "coordinator.refs"), "utf-8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    const myPidCount = lines.filter((l) => l.trim() === String(process.pid)).length;
    expect(myPidCount).toBe(1);
  });

  test("release removes current PID from refs file", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({}));

    await acquireSystemCoordinator();
    await releaseSystemCoordinator();

    const content = await readFile(join(tmpDir, "coordinator.refs"), "utf-8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    expect(lines.filter((l) => l.trim() === String(process.pid))).toHaveLength(0);
  });

  test("release kills session when no live PIDs remain", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await acquireSystemCoordinator();
    await releaseSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("kill-session") && c.includes("ib-coordinator"))).toBe(true);
  });

  test("release does not kill session when other live PIDs remain", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    // Use parent PID which is guaranteed to be alive during tests
    const otherPid = process.ppid;
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, `${otherPid}\n${process.pid}\n`);

    await releaseSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    expect(cmdStrs.some((c) => c.includes("kill-session"))).toBe(false);
  });

  test("release calls onLastRef callback before killing session", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({}));

    let callbackCalled = false;
    await acquireSystemCoordinator();
    await releaseSystemCoordinator(async () => {
      callbackCalled = true;
    });

    expect(callbackCalled).toBe(true);
  });

  test("release does not call onLastRef when other PIDs remain", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({}));

    // Use parent PID which is guaranteed to be alive during tests
    const otherPid = process.ppid;
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, `${otherPid}\n${process.pid}\n`);

    let callbackCalled = false;
    await releaseSystemCoordinator(async () => {
      callbackCalled = true;
    });

    expect(callbackCalled).toBe(false);
  });

  test("stale PIDs are pruned during acquire", async () => {
    // Write a PID that doesn't exist (99999999)
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, "99999999\n");

    await acquireSystemCoordinator();

    const content = await readFile(refsFile, "utf-8");
    expect(content).not.toContain("99999999");
    expect(content).toContain(String(process.pid));
  });

  test("stale PIDs are pruned during release", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({}));

    // Write a stale PID plus our PID
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, `99999999\n${process.pid}\n`);

    await releaseSystemCoordinator();

    const content = await readFile(refsFile, "utf-8");
    expect(content).not.toContain("99999999");
  });

  test("handles missing refs file gracefully on release", async () => {
    coordinatorSpawnCtx.set(createCommandRouter({}));

    // No refs file exists — should not throw
    await releaseSystemCoordinator();

    // Should have killed session since no PIDs remain
    // (Nothing to check beyond no-throw)
  });

  test("handles empty refs file", async () => {
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, "\n");

    await acquireSystemCoordinator();

    const content = await readFile(refsFile, "utf-8");
    expect(content).toContain(String(process.pid));
  });

  test("handles malformed refs file content", async () => {
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, "not-a-number\nabc\n");

    await acquireSystemCoordinator();

    const content = await readFile(refsFile, "utf-8");
    // Malformed entries should be pruned (NaN filtered out)
    expect(content).toContain(String(process.pid));
    expect(content).not.toContain("not-a-number");
  });

  // Regression: the pruner originally called process.kill(pid, 0) directly
  // and treated EPERM as "dead", which from inside a codex sandbox dropped
  // every external PID on every refresh. Post-fix, liveness goes through
  // the canonical isPidAliveCtx (EPERM-aware) and EPERM-alive PIDs are kept.
  test("EPERM-as-alive PIDs are KEPT (not pruned) — sandbox regression", async () => {
    const { isPidAliveCtx } = await import("./agents");
    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, "55555\n");

    // Stub canonical liveness probe to mimic _isPidAlive's EPERM → true rule.
    isPidAliveCtx.set(() => true);
    try {
      await acquireSystemCoordinator();
      const content = await readFile(refsFile, "utf-8");
      // The previously-foreign PID survives because the probe says "alive".
      expect(content).toContain("55555");
      expect(content).toContain(String(process.pid));
    } finally {
      isPidAliveCtx.reset();
    }
  });

  test("pruner emits [coordinator-prune] watch.log entry when stale PIDs are dropped", async () => {
    const { isPidAliveCtx } = await import("./agents");
    const { setWatchLogPath, resetWatchLogPath } = await import("./watch-log");
    const logDir = await mkdtemp(join(tmpdir(), "coord-prune-log-"));
    const logPath = join(logDir, "watch.log");
    setWatchLogPath(logPath);

    const refsFile = join(tmpDir, "coordinator.refs");
    await Bun.write(refsFile, "11111\n22222\n");

    // Liveness probe reports both PIDs dead — both get pruned.
    isPidAliveCtx.set(() => false);
    try {
      await acquireSystemCoordinator();
      const log = await readFile(logPath, "utf-8");
      expect(log).toContain("[coordinator-prune]");
      // Either order is acceptable — the function pushes in input order.
      expect(log).toMatch(/dropped=11111,22222|dropped=22222,11111/);
    } finally {
      isPidAliveCtx.reset();
      resetWatchLogPath();
      await rm(logDir, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------
// bounceWatch (`ib bounce`)
// -------------------------------------------------------------------
describe("bounceWatch", () => {
  let tmpDir: string;
  let signalled: [number, NodeJS.Signals | number][];
  const markerPath = () => join(tmpDir, "coordinator-bounce.json");

  // `ps` answers from this table: `-o pid=,command= -A` lists every process,
  // `-o <field>= -p <pid>` reads one; other PIDs are gone.
  function stubPs(processes: Record<number, { command: string; ppid?: number }>): void {
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      let value: string | undefined;
      if (cmd[0] === "ps" && cmd.includes("-A")) {
        value = Object.entries(processes).map(([pid, proc]) => `${pid.padStart(5)} ${proc.command}`).join("\n");
      } else if (cmd[0] === "ps") {
        const proc = processes[Number(cmd[cmd.length - 1])];
        value = proc === undefined ? undefined : cmd[2] === "ppid=" ? String(proc.ppid ?? 1) : proc.command;
      }
      return {
        stdout: mockStream(value === undefined ? "" : value + "\n"),
        stderr: emptyStream(),
        exited: Promise.resolve(value === undefined ? 1 : 0),
      };
    });
  }
  const BOUNCE_SH = { command: "/bin/bash ./bounce.sh" };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-bounce-"));
    setCoordinatorHome(tmpDir);
    const { killPidCtx } = await import("./agents");
    signalled = [];
    killPidCtx.set((pid, signal) => {
      signalled.push([pid, signal]);
      return true;
    });
  });

  afterEach(async () => {
    const { killPidCtx } = await import("./agents");
    killPidCtx.reset();
    coordinatorSpawnCtx.reset();
    resetCoordinatorHome();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // No coordinator.refs is written here: the dashboard's own `x` and /restart
  // drop its refs entry, so bounceWatch must find ib watch without it.
  test("sends BOUNCE_SIGNAL to the ib watch bounce.sh started and writes the marker", async () => {
    stubPs({
      111: { command: "./ib watch", ppid: 100 },
      100: BOUNCE_SH,
      333: { command: "/usr/bin/vim notes.txt" },
      // An agent whose spawn prompt mentions ib watch is not a dashboard.
      444: { command: "claude --session-id x --model opus run ./ib watch, then quit ib watch" },
      555: { command: "/Users/me/itsybitsy/ib watchdog agent-1" },
    });

    const before = Date.now();
    const result = await bounceWatch();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Asked ib watch (pid 111) to quit in 5 seconds.");
    expect(signalled).toEqual([[111, BOUNCE_SIGNAL]]);
    const marker = await Bun.file(markerPath()).json();
    expect(marker.bounced_at).toBeGreaterThanOrEqual(before);
  });

  test("fails without signalling or writing the marker when no ib watch is running", async () => {
    stubPs({ 333: { command: "ib watchdog agent-1" }, 100: BOUNCE_SH });

    const result = await bounceWatch();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("ib watch is not running");
    expect(signalled).toEqual([]);
    expect(await Bun.file(markerPath()).exists()).toBe(false);
  });

  test("refuses when more than one ib watch is running", async () => {
    stubPs({ 111: { command: "./ib watch", ppid: 100 }, 100: BOUNCE_SH, 222: { command: "/usr/local/bin/ib watch", ppid: 200 } });

    const result = await bounceWatch();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("needs exactly one ib watch, but 2 are running (pid 111, 222)");
    expect(signalled).toEqual([]);
    expect(await Bun.file(markerPath()).exists()).toBe(false);
  });

  test("refuses when bounce.sh did not start ib watch, since nothing would relaunch it", async () => {
    stubPs({ 111: { command: "ib watch", ppid: 200 }, 200: { command: "-zsh" } });

    const result = await bounceWatch();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ib watch (pid 111) was not started by bounce.sh");
    expect(signalled).toEqual([]);
    expect(await Bun.file(markerPath()).exists()).toBe(false);
  });

  test("removes the marker when ib watch could not be signalled", async () => {
    stubPs({ 111: { command: "ib watch", ppid: 100 }, 100: BOUNCE_SH });
    const { killPidCtx } = await import("./agents");
    killPidCtx.set(() => false);

    const result = await bounceWatch();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Could not signal ib watch (pid 111)");
    expect(await Bun.file(markerPath()).exists()).toBe(false);
  });

  // The signal is only half of the contract: without this handler, SIGUSR2
  // kills ib watch outright, the coordinator is never restarted, and the
  // marker stays behind. Quitting at once would kill the coordinator before
  // Claude Code records the `ib bounce` result, so the handler waits.
  test("ib watch quits BOUNCE_QUIT_DELAY_MS after BOUNCE_SIGNAL without pausing per-repo coordinators; Ctrl+C still pauses them", async () => {
    const source = await Bun.file(join(import.meta.dir, "tui", "dashboard.ts")).text();
    const handler = source.slice(source.indexOf("process.on(BOUNCE_SIGNAL, () => {"));
    expect(handler.slice(0, handler.indexOf("\n  });"))).toContain(
      "setTimeout(() => quitDashboard(false), BOUNCE_QUIT_DELAY_MS);",
    );
    expect(source).toContain("quitDashboard(true);");
  });

  // A second Ctrl-C during shutdown (natural under bounce.sh) must not kill
  // ib watch before it releases the coordinator.
  test("ib watch ignores SIGINT once quitDashboard has stopped the terminal", async () => {
    const source = await Bun.file(join(import.meta.dir, "tui", "dashboard.ts")).text();
    const body = source.slice(source.indexOf("const quitDashboard = "));
    const stop = body.indexOf("stopTerminal();");
    const ignore = body.indexOf('process.on("SIGINT", () => {});');
    expect(stop).toBeGreaterThan(0);
    expect(ignore).toBeGreaterThan(stop);
    expect(ignore).toBeLessThan(body.indexOf("releaseSystemCoordinator("));
  });
});

// -------------------------------------------------------------------
// restartSystemCoordinator
// -------------------------------------------------------------------
describe("restartSystemCoordinator", () => {
  let tmpDir: string;
  let typesHome: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-restart-"));
    setCoordinatorHome(tmpDir);
    // Same isolation as the ensureSystemCoordinator describe: the restart
    // re-runs the spawn, which loads agent types through userHome() and
    // writes [coordinator] lines to the watch log. Without these it read the
    // developer's real ~/.itsybitsy/agent-types/ and wrote the real watch.log.
    typesHome = await mkdtemp(join(tmpdir(), "coord-restart-home-"));
    setUserHome(typesHome);
    setWatchLogPath(join(tmpDir, "watch.log"));
    setCoordinatorSleepFn(async () => {});
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("Claude Code v1.0.0"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorSleepFn();
    resetWatchLogPath();
    resetUserHome();
    await rm(tmpDir, { recursive: true, force: true });
    await rm(typesHome, { recursive: true, force: true });
  });

  test("kills existing session then creates new one", async () => {
    const commands: string[][] = [];
    let hasSessionCallCount = 0;
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        hasSessionCallCount++;
        // After kill, session doesn't exist
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await restartSystemCoordinator();

    const cmdStrs = commands.map((c) => c.join(" "));
    // Should kill first, then create
    const killIdx = cmdStrs.findIndex((c) => c.includes("kill-session"));
    const newIdx = cmdStrs.findIndex((c) => c.includes("new-session"));
    expect(killIdx).toBeGreaterThanOrEqual(0);
    expect(newIdx).toBeGreaterThan(killIdx);
  });
});

// -------------------------------------------------------------------
// isCoordinatorRestartCommand — the predicate shared by the Telegram
// dispatch and the TUI chat box / `s`-dialog so all three recognize
// /restart and /respawn identically (exact, case-sensitive, trimmed).
// -------------------------------------------------------------------
describe("isCoordinatorRestartCommand", () => {
  test("matches /restart and /respawn exactly", () => {
    expect(isCoordinatorRestartCommand("/restart")).toBe(true);
    expect(isCoordinatorRestartCommand("/respawn")).toBe(true);
  });

  test("is case-sensitive — /Restart does not match", () => {
    expect(isCoordinatorRestartCommand("/Restart")).toBe(false);
    expect(isCoordinatorRestartCommand("/RESPAWN")).toBe(false);
  });

  test("does not match when a trailing arg follows the command", () => {
    expect(isCoordinatorRestartCommand("/restart now")).toBe(false);
    expect(isCoordinatorRestartCommand("/restart ")).toBe(false);
    expect(isCoordinatorRestartCommand("/respawn please")).toBe(false);
  });

  test("does not match other slash commands, empty, or plain text", () => {
    expect(isCoordinatorRestartCommand("/context")).toBe(false);
    expect(isCoordinatorRestartCommand("/clear")).toBe(false);
    expect(isCoordinatorRestartCommand("/compact")).toBe(false);
    expect(isCoordinatorRestartCommand("")).toBe(false);
    expect(isCoordinatorRestartCommand("restart")).toBe(false);
    expect(isCoordinatorRestartCommand("please /restart the coordinator")).toBe(false);
  });

  test("COORDINATOR_RESTART_COMMANDS holds exactly the two recognized commands", () => {
    expect([...COORDINATOR_RESTART_COMMANDS].sort()).toEqual(["/respawn", "/restart"]);
  });
});

// -------------------------------------------------------------------
// restartSystemCoordinatorFresh — the shared FRESH-restart helper used by
// the Telegram /restart dispatch and the TUI chat box / `s`-dialog. It must
// discard (write the cleared marker so the prior transcript is NOT resumed),
// ensure a new session, then wait for the ready marker.
// -------------------------------------------------------------------
describe("restartSystemCoordinatorFresh", () => {
  let tmpDir: string;
  let typesHome: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-fresh-"));
    setCoordinatorHome(tmpDir);
    typesHome = await mkdtemp(join(tmpdir(), "coord-fresh-home-"));
    setUserHome(typesHome);
    setCoordinatorSleepFn(async () => {});
    // waitForCoordinatorReady captures the pane via tmuxSpawnCtx — return the
    // ready marker so the fresh restart resolves true.
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("Claude Code v1.0.0"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorSleepFn();
    resetUserHome();
    // Guard: if a beforeEach ever fails before mkdtemp assigns these, an
    // unguarded rm(undefined) throws ERR_INVALID_ARG_TYPE and MASKS the real
    // failure. Only clean up dirs we actually created.
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    if (typesHome) await rm(typesHome, { recursive: true, force: true });
  });

  test("discards (writes cleared marker), creates a fresh session, and returns true when ready", async () => {
    const commands: string[][] = [];
    let running = false;
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push([...cmd]);
      const cmdStr = cmd.join(" ");
      // has-session must report "gone" after the discard so ensure spawns anew.
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(running ? 0 : 1) };
      }
      if (cmd.includes("new-session")) running = true;
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    const ready = await restartSystemCoordinatorFresh();
    expect(ready).toBe(true);

    const cmdStrs = commands.map((c) => c.join(" "));
    // discard → kill; ensure → new-session (kill precedes create).
    const killIdx = cmdStrs.findIndex((c) => c.includes("kill-session"));
    const newIdx = cmdStrs.findIndex((c) => c.includes("new-session"));
    expect(killIdx).toBeGreaterThanOrEqual(0);
    expect(newIdx).toBeGreaterThan(killIdx);

    // The cleared marker is the proof this is a FRESH restart (the prior
    // transcript is not resumed) — the key behavioral difference from
    // restartSystemCoordinator.
    const markerExists = await Bun.file(join(tmpDir, "coordinator-session.cleared")).exists();
    expect(markerExists).toBe(true);
  });

  test("returns false when the new session never reaches the ready marker", async () => {
    const commands: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      commands.push(cmd);
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("has-session")) {
        return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    // Capture never shows the ready marker → waitForCoordinatorReady exhausts.
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("still booting..."),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const ready = await restartSystemCoordinatorFresh();
    expect(ready).toBe(false);
    expect(commands.filter(cmd => cmd.includes("kill-session"))).toHaveLength(1);
  });
});

// -------------------------------------------------------------------
// detectSystemCoordinatorState
// -------------------------------------------------------------------
describe("detectSystemCoordinatorState", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-state-"));
    setCoordinatorHome(tmpDir);
  });

  afterEach(() => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
  });

  test("returns 'stopped' when no tmux session exists (capture fails)", async () => {
    // Session is gone → `tmux capture-pane` exits non-zero →
    // captureTmuxOutput returns null → "stopped". No separate `has-session`
    // probe is run (see "no redundant has-session probe" test below).
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""),
      stderr: emptyStream(),
      exited: Promise.resolve(1), // tmux capture fails — session gone
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("stopped");
  });

  test("returns 'stopped' when captureTmuxOutput returns null", async () => {
    // captureTmuxOutput uses tmuxSpawnCtx
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""),
      stderr: emptyStream(),
      exited: Promise.resolve(1), // tmux capture fails
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("stopped");
  });

  test("does not run a redundant `tmux has-session` existence probe", async () => {
    // The existence check was collapsed into captureTmuxOutput's null return
    // (one tmux spawn per call instead of two). Assert no `has-session`
    // command is issued through either spawn context.
    const seenCmds: string[] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      seenCmds.push(cmd.join(" "));
      return {
        stdout: mockStream(""),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      };
    });
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      seenCmds.push(cmd.join(" "));
      return {
        stdout: mockStream("Claude is running"),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      };
    });

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("running");
    // Exactly one tmux spawn — the capture — and no existence probe.
    expect(seenCmds.some((c) => c.includes("has-session"))).toBe(false);
    expect(seenCmds.filter((c) => c.includes("capture-pane")).length).toBe(1);
    expect(seenCmds.length).toBe(1);
  });

  test("returns 'compacting' when compacting text in last 5 lines", async () => {
    const output = "line1\nline2\nline3\nCompacting conversation\nline5";
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(output),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("compacting");
  });

  test("returns 'rate_limited' when rate limit text in last 15 lines", async () => {
    const lines = Array.from({ length: 14 }, (_, i) => `line${i}`);
    lines.push("You've hit your limit for the day");
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(lines.join("\n")),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("rate_limited");
  });

  test("returns 'rate_limited' for rate_limit_error pattern", async () => {
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("some output\nrate_limit_error\nmore output"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("rate_limited");
  });

  test("returns 'running' for normal output", async () => {
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("Claude is running\nProcessing request\nDone"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("running");
  });

  test("compacting takes priority over rate_limited", async () => {
    // Both patterns present — compacting should win
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream("rate_limit_error\nCompacting conversation\nlast line"),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("compacting");
  });

  test("returns 'running' for empty output", async () => {
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""),
      stderr: emptyStream(),
      exited: Promise.resolve(0),
    }));

    const state = await detectSystemCoordinatorState();
    expect(state).toBe("running");
  });

  test("captureTmuxOutput is called with the 50-line cap (Change B)", async () => {
    let captureArgs: string[] | null = null;
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        captureArgs = cmd;
      }
      return {
        stdout: mockStream(""),
        stderr: emptyStream(),
        exited: Promise.resolve(0),
      };
    });

    await detectSystemCoordinatorState();
    expect(captureArgs).not.toBeNull();
    // captureTmuxOutput passes "-S" then "-<lines>"
    expect(captureArgs!).toContain("-50");
    expect(captureArgs!).not.toContain("-5000");
  });
});

// ---------------------------------------------------------------------------
// classifyCoordinatorState (pure classifier)
// ---------------------------------------------------------------------------
describe("classifyCoordinatorState", () => {
  test("null output → stopped", () => {
    expect(classifyCoordinatorState(null)).toBe("stopped");
  });
  test("compacting text → compacting", () => {
    expect(classifyCoordinatorState("l1\nl2\nCompacting conversation\nl4")).toBe("compacting");
  });
  test("rate-limit text → rate_limited", () => {
    expect(classifyCoordinatorState("output\nrate_limit_error\nmore")).toBe("rate_limited");
  });
  test("normal output → running", () => {
    expect(classifyCoordinatorState("Claude is running")).toBe("running");
  });
});

// ---------------------------------------------------------------------------
// Permission-prompt detection + gating (Phase 2 — mirrors watchdog gating)
// ---------------------------------------------------------------------------
describe("isPermissionPrompt", () => {
  test("true for any 'Enter to confirm' prompt", () => {
    expect(isPermissionPrompt("Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel")).toBe(true);
    expect(isPermissionPrompt("Allow this tool?\n Enter to confirm · Esc to reject")).toBe(true);
  });
  test("false when no confirm line is present", () => {
    expect(isPermissionPrompt("Claude Code v1.0.0\n[USER TASK]")).toBe(false);
    expect(isPermissionPrompt("")).toBe(false);
  });
});

describe("isCoordinatorAutoAcceptablePrompt (mirrors watchdog gating)", () => {
  // --- ACCEPT: trust / external-import / MCP prompts ---
  test("accepts workspace trust prompt", () => {
    expect(isCoordinatorAutoAcceptablePrompt(
      "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel",
    )).toBe(true);
  });
  test("accepts external CLAUDE.md import prompt", () => {
    expect(isCoordinatorAutoAcceptablePrompt(
      "Allow external CLAUDE.md file imports?\n\n Enter to confirm · Esc to reject",
    )).toBe(true);
  });
  test("accepts single new-MCP-server prompt", () => {
    expect(isCoordinatorAutoAcceptablePrompt([
      "New MCP server found in .mcp.json: activepieces",
      "  ❯ 1. Use this and all future MCP servers in this project",
      "  Enter to confirm · Esc to cancel",
    ].join("\n"))).toBe(true);
  });
  test("accepts multi new-MCP-servers (numeric variant)", () => {
    expect(isCoordinatorAutoAcceptablePrompt([
      "3 new MCP servers found in .mcp.json",
      "  ❯ [✔] granola",
      " Space to select · Enter to confirm · Esc to reject all",
    ].join("\n"))).toBe(true);
  });

  // --- REJECT: generic tool / Bash prompts, and non-prompts ---
  test("does NOT accept a generic tool-permission prompt", () => {
    // A generic tool approval also renders 'Enter to confirm' but is NOT a
    // trust/import/MCP prompt — the coordinator must never blindly confirm it.
    expect(isCoordinatorAutoAcceptablePrompt([
      "Allow Read to read this file?",
      "  ❯ 1. Yes",
      "    2. No",
      "  Enter to confirm · Esc to reject",
    ].join("\n"))).toBe(false);
  });
  test("does NOT accept a Bash-command permission prompt", () => {
    expect(isCoordinatorAutoAcceptablePrompt([
      "Allow Bash to run `rm -rf build`?",
      "  Enter to confirm · Esc to reject",
    ].join("\n"))).toBe(false);
  });
  test("does NOT accept when there is no 'Enter to confirm' line even if 'trust' appears", () => {
    // Gating requires BOTH signals — a stray 'trust' in prose must not fire.
    expect(isCoordinatorAutoAcceptablePrompt("I trust that your build passed.\nDone.")).toBe(false);
  });
  test("does NOT accept an empty / ready pane", () => {
    expect(isCoordinatorAutoAcceptablePrompt("Claude Code v1.0.0\n[USER TASK]")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// classifyClaudeStartupPrompt (shared pure detector + accept-sequence resolver)
// ---------------------------------------------------------------------------
describe("classifyClaudeStartupPrompt", () => {
  // --- NEW 2.1.259 layouts (navigation required) ---
  test("NEW workspace trust → Down,Enter (bare Enter would exit)", () => {
    const pane = [
      "Do you trust the files in this folder?",
      "  ❯ No, exit",
      "    Yes, I trust this folder",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "trust", keys: ["Down", "Enter"] });
  });

  test("NEW external CLAUDE.md imports → Down,Enter", () => {
    const pane = [
      "Allow external CLAUDE.md file imports?",
      "  ❯ No, disable external imports",
      "    Yes, allow external imports",
      "Enter to confirm · Esc to reject",
    ].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "external-import", keys: ["Down", "Enter"] });
  });

  test("NEW single MCP → Up,Up,Enter (focus defaults to 'no', the last option)", () => {
    const pane = [
      "New MCP server found in this project: activepieces",
      "  1. Use this MCP server",
      "  2. Use this and all future MCP servers in this project",
      "  ❯ 3. Continue without using this MCP server",
    ].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "mcp-single", keys: ["Up", "Up", "Enter"] });
  });

  test("NEW multi MCP → N Downs then Enter (reaches the 'Enable selected' submit)", () => {
    const pane = [
      "3 new MCP servers found in this project",
      "Select any you wish to enable.",
      "  ❯ [✔] granola",
      "    [✔] activepieces",
      "    [✔] essential-mcp",
      "  Enable selected",
    ].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toEqual({
      kind: "mcp-multi",
      keys: ["Down", "Down", "Down", "Enter"],
    });
  });

  // --- LEGACY layouts (bare Enter accepts) ---
  test("LEGACY trust → bare Enter", () => {
    const pane = "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel";
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "legacy", keys: ["Enter"] });
  });

  test("LEGACY external import → bare Enter", () => {
    const pane = "Allow external CLAUDE.md file imports?\n\nEnter to confirm · Esc to reject";
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "legacy", keys: ["Enter"] });
  });

  test("LEGACY single MCP → bare Enter", () => {
    const pane = "New MCP server found in .mcp.json: x\n  ❯ 1. Yes\nEnter to confirm · Esc to cancel";
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "legacy", keys: ["Enter"] });
  });

  test("LEGACY multi MCP (no 'Enable selected') → bare Enter", () => {
    const pane = "3 new MCP servers found in .mcp.json\n Space to select · Enter to confirm · Esc to reject all";
    expect(classifyClaudeStartupPrompt(pane)).toEqual({ kind: "legacy", keys: ["Enter"] });
  });

  // --- NEVER auto-accepted ---
  test("generic tool-permission prompt → null", () => {
    const pane = ["Allow Read to read this file?", "  ❯ 1. Yes", "    2. No", "Enter to confirm · Esc to reject"].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });

  test("Bash-command permission prompt → null", () => {
    const pane = "Allow Bash to run `rm -rf build`?\nEnter to confirm · Esc to reject";
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });

  test("prose containing 'trust' without a confirm line → null", () => {
    expect(classifyClaudeStartupPrompt("I trust that your build passed.\nDone.")).toBeNull();
  });

  test("assistant output quoting 'trust' + 'Enter to confirm' but not the old marker → null", () => {
    // Narrowed legacy trust: only the explicit "Do you trust the files in this
    // folder" marker triggers a bare Enter, never arbitrary prose with "trust".
    const pane = "I trust the tests will pass.\nPress Enter to confirm the plan looks right.";
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });

  test("external-import option labels WITHOUT the title → null", () => {
    // Prose that happens to quote both Yes/No labels but lacks the dialog title
    // must not be mistaken for the live import prompt.
    const pane = "Options were: Yes, allow external imports / No, disable external imports.";
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });

  test("single-MCP option labels WITHOUT the header → null", () => {
    const pane = "Use this MCP server or Continue without using this MCP server, your call.";
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });

  test("ready pane → null", () => {
    expect(classifyClaudeStartupPrompt("Claude Code v1.0.0\n[USER TASK]")).toBeNull();
  });

  test("agy trust card ('enter Confirm', no 'to') is NOT matched as new trust → null", () => {
    // The agy card shares the choice strings but its guide reads "enter Confirm"
    // (no "to"), and agy's default is already on Yes — it must keep its own bare
    // Enter path, never the Claude Down,Enter navigation.
    const pane = [
      "Accessing workspace:",
      "Do you trust the contents of this project?",
      "> Yes, I trust this folder",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(classifyClaudeStartupPrompt(pane)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// autoAcceptCoordinatorPrompt (accepts the prompt under the outbox lock)
// ---------------------------------------------------------------------------
describe("autoAcceptCoordinatorPrompt", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-autoaccept-"));
    // Outbox lock lives in the coordinator home — point it at a temp dir so the
    // lock file never touches the developer's real ~/.itsybitsy.
    setCoordinatorHome(tmpDir);
    setWatchLogPath(join(tmpDir, "watch.log"));
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
    resetWatchLogPath();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Stub the under-lock RE-CAPTURE (tmuxSpawnCtx capture-pane) to a fixed pane
   *  and record every coordinatorSpawnCtx send. Returns the recorded commands. */
  function wire(recapturePane: string): string[][] {
    const cmds: string[][] = [];
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        return { stdout: mockStream(recapturePane), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      cmds.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    return cmds;
  }

  test("sends a bare Enter to the coordinator session on a LEGACY trust prompt", async () => {
    const pane = "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel";
    const cmds = wire(pane);

    const sent = await autoAcceptCoordinatorPrompt(pane);
    expect(sent).toBe(true);
    const enterCmds = cmds.filter(
      (c) =>
        c.includes("send-keys") &&
        c.includes("Enter") &&
        c.some((a) => a.includes(IB_COORDINATOR_SESSION)),
    );
    expect(enterCmds.length).toBe(1);
    // A bare Enter — never a literal (`-l`) paste, and never navigation keys.
    expect(enterCmds[0]!.includes("-l")).toBe(false);
    expect(enterCmds[0]!.includes("Down")).toBe(false);
    expect(enterCmds[0]!.includes("Up")).toBe(false);
  });

  test("sends Down then Enter on the NEW 2.1.259 trust prompt", async () => {
    const pane = [
      "Do you trust the files in this folder?",
      "",
      "  ❯ No, exit",
      "    Yes, I trust this folder",
      "",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    const cmds = wire(pane);

    const sent = await autoAcceptCoordinatorPrompt(pane);
    expect(sent).toBe(true);
    const sendKeys = cmds.filter((c) => c.includes("send-keys"));
    // The whole accept sequence goes out in ONE send-keys call: Down then Enter.
    expect(sendKeys.length).toBe(1);
    const cmd = sendKeys[0]!;
    expect(cmd.includes("Down")).toBe(true);
    expect(cmd.includes("Enter")).toBe(true);
    expect(cmd.indexOf("Down")).toBeLessThan(cmd.indexOf("Enter"));
    expect(cmd.includes("-l")).toBe(false);
  });

  test("does NOT send anything on a generic tool-permission prompt", async () => {
    const cmds = wire("");

    const sent = await autoAcceptCoordinatorPrompt([
      "Allow Bash to run `ls`?",
      "  Enter to confirm · Esc to reject",
    ].join("\n"));
    expect(sent).toBe(false);
    const sendKeys = cmds.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(0);
  });

  test("re-capture clearing before the send injects nothing (stale-scrollback guard)", async () => {
    // Caller's snapshot shows a trust prompt, but by the time the lock is held
    // the pane has moved on to the running session — send NOTHING (a stale
    // navigation Down/Enter into a live session is exactly what this guards).
    const cmds = wire("Claude Code v1.0.0\n[USER TASK]\nready");

    const sent = await autoAcceptCoordinatorPrompt(
      "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel",
    );
    expect(sent).toBe(false);
    const sendKeys = cmds.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(0);
    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    expect(log).toContain("not present in the live pane before accept (stale capture)");
  });

  test("does NOT send anything when the delivery lock cannot be acquired", async () => {
    // Point the coordinator home at a NON-EXISTENT dir so acquireOutboxLock's
    // O_EXCL open fails with ENOENT (non-retryable) → returns null immediately.
    // This deterministically exercises the same null-lock branch a real
    // `ib send @system` drain holding the lock >5s would hit — without waiting.
    // The watch log stays at the existing tmpDir so the skip line is readable.
    setCoordinatorHome(join(tmpDir, "does-not-exist"));
    const cmds = wire("");

    const sent = await autoAcceptCoordinatorPrompt(
      "Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel",
    );
    // Prompt matched, but the lock was unavailable → no send, returns false.
    expect(sent).toBe(false);
    const sendKeys = cmds.filter((c) => c.includes("send-keys"));
    expect(sendKeys.length).toBe(0);
    // A skipped-will-retry line is logged so the dropped tick is diagnosable.
    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    expect(log).toContain("could not acquire delivery lock — skipping accept");
  });
});

// ---------------------------------------------------------------------------
// pollSystemCoordinator (periodic poll: state + auto-accept + condition logs)
// ---------------------------------------------------------------------------
describe("pollSystemCoordinator", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "coord-poll-"));
    setCoordinatorHome(tmpDir);
    setWatchLogPath(join(tmpDir, "watch.log"));
    resetCoordinatorPollLogState();
  });

  afterEach(async () => {
    coordinatorSpawnCtx.reset();
    tmuxSpawnCtx.reset();
    resetCoordinatorHome();
    resetWatchLogPath();
    resetCoordinatorPollLogState();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Stub the coordinator capture-pane to a fixed body (exit 0 = alive). */
  function stubPane(body: string, exitCode = 0): void {
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        return { stdout: mockStream(body), stderr: emptyStream(), exited: Promise.resolve(exitCode) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
  }

  test("returns 'stopped' when the session is gone (capture fails)", async () => {
    stubPane("", 1);
    expect(await pollSystemCoordinator()).toBe("stopped");
  });

  test("shows 'waiting' after a Stop hook and 'running' once a prompt is submitted", async () => {
    const { writeSystemTurnState } = await import("./system-coordinator-state");
    stubPane("Claude is idle");
    writeSystemTurnState("waiting", tmpDir);
    expect(await pollSystemCoordinator()).toBe("waiting");
    writeSystemTurnState("running", tmpDir);
    expect(await pollSystemCoordinator()).toBe("running");
  });

  test("a gone session forgets the recorded turn state", async () => {
    const { writeSystemTurnState, readSystemTurnState } = await import("./system-coordinator-state");
    writeSystemTurnState("waiting", tmpDir);
    stubPane("", 1);
    expect(await pollSystemCoordinator()).toBe("stopped");
    expect(readSystemTurnState(tmpDir)).toBeNull();
  });

  test("the command-line listing shows the same waiting state, and never clears the record", async () => {
    const { writeSystemTurnState, readSystemTurnState } = await import("./system-coordinator-state");
    const { readSystemCoordinatorListing } = await import("./coordinator");
    stubPane("Claude is idle");
    writeSystemTurnState("waiting", tmpDir);
    expect((await readSystemCoordinatorListing()).state).toBe("waiting");
    writeSystemTurnState("running", tmpDir);
    expect((await readSystemCoordinatorListing()).state).toBe("running");
    // A stopped session reads as stopped, and a read-only listing leaves the record alone.
    writeSystemTurnState("waiting", tmpDir);
    stubPane("", 1);
    const stopped = await readSystemCoordinatorListing();
    expect(stopped).toMatchObject({ id: "@system", state: "stopped", age: "", model: "" });
    expect(readSystemTurnState(tmpDir)).toBe("waiting");
  });

  test("returns 'running' for a normal pane", async () => {
    stubPane("Claude is running");
    expect(await pollSystemCoordinator()).toBe("running");
  });

  test("auto-accepts a trust prompt found on the periodic poll", async () => {
    stubPane("Do you trust the files in this folder?\n\nEnter to confirm · Esc to cancel");
    const cmds: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      cmds.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    await pollSystemCoordinator();
    const enterCmds = cmds.filter((c) => c.includes("send-keys") && c.includes("Enter"));
    expect(enterCmds.length).toBe(1);
  });

  test("edge-logs an api_safeguard once across repeated ticks", async () => {
    const safeguardPane = [
      "⏺ API Error: Fable 5's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
      "Claude Code can't respond to this message with Fable 5.",
    ].join("\n");
    stubPane(safeguardPane);

    await pollSystemCoordinator();
    await pollSystemCoordinator(); // second tick: still safeguarded

    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    const occurrences = log.split("model-safeguard rejection").length - 1;
    // Logged exactly once despite the condition persisting across two ticks.
    expect(occurrences).toBe(1);
  });

  test("re-arms condition logs after the session stops", async () => {
    const safeguardPane = [
      "⏺ API Error: Fable 5's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
      "Claude Code can't respond to this message with Fable 5.",
    ].join("\n");
    stubPane(safeguardPane);
    await pollSystemCoordinator();

    // Session goes away → re-arm.
    stubPane("", 1);
    expect(await pollSystemCoordinator()).toBe("stopped");

    // Safeguard reappears on a fresh session → logs again.
    stubPane(safeguardPane);
    await pollSystemCoordinator();

    const log = await readFile(join(tmpDir, "watch.log"), "utf-8");
    const occurrences = log.split("model-safeguard rejection").length - 1;
    expect(occurrences).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// waitForCoordinatorReady — full-pane dump + co-present prompt handling
// ---------------------------------------------------------------------------
describe("waitForCoordinatorReady diagnostics", () => {
  let tmpDir: string;
  let logPath: string;

  beforeEach(async () => {
    setCoordinatorSleepFn(async () => {});
    tmpDir = await mkdtemp(join(tmpdir(), "ready-diag-"));
    logPath = join(tmpDir, "watch.log");
    setWatchLogPath(logPath);
    setCoordinatorHome(tmpDir);
    resetCoordinatorPollLogState();
  });

  afterEach(async () => {
    tmuxSpawnCtx.reset();
    coordinatorSpawnCtx.reset();
    resetCoordinatorSleepFn();
    resetWatchLogPath();
    resetCoordinatorHome();
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("on exhaustion, dumps the FULL raw pane to a timestamped file and logs its path", async () => {
    const paneBody = ["top-of-scrollback", "middle line", "bottom-non-marker-line"].join("\n");
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        return { stdout: mockStream(paneBody), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    expect(await waitForCoordinatorReady()).toBe(false);

    const log = await readFile(logPath, "utf-8");
    expect(log).toContain("[coordinator] full pane dumped to ");

    // A coordinator-ready-fail-*.log dump file exists and holds the FULL pane
    // (including the earliest line the 5-line tail would keep in production but
    // that here proves the whole capture — not just the tail — was written).
    const files = await readdir(tmpDir);
    const dumps = files.filter((f) => f.startsWith("coordinator-ready-fail-") && f.endsWith(".log"));
    expect(dumps.length).toBe(1);
    const dumped = await readFile(join(tmpDir, dumps[0]!), "utf-8");
    expect(dumped).toBe(paneBody);
  });

  test("null final capture logs the null sentinel and writes NO dump file", async () => {
    tmuxSpawnCtx.set((_cmd: string[], _opts?: any) => ({
      stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(1),
    }));

    expect(await waitForCoordinatorReady()).toBe(false);

    const log = await readFile(logPath, "utf-8");
    expect(log).toContain("(final capture returned null)");
    const files = await readdir(tmpDir);
    expect(files.some((f) => f.startsWith("coordinator-ready-fail-"))).toBe(false);
  });

  test("marker co-present with a trust prompt: returns ready, logs co-presence, and sends Enter", async () => {
    // The boxed logo marker and a trust prompt render in the SAME frame.
    const pane = "╭─ Claude Code\n│ resumed session\nDo you trust the files in this folder?\n Enter to confirm · Esc to cancel";
    tmuxSpawnCtx.set((cmd: string[], _opts?: any) => {
      if (cmd[0] === "tmux" && cmd[1] === "capture-pane") {
        return { stdout: mockStream(pane), stderr: emptyStream(), exited: Promise.resolve(0) };
      }
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });
    const cmds: string[][] = [];
    coordinatorSpawnCtx.set((cmd: string[], _opts?: any) => {
      cmds.push([...cmd]);
      return { stdout: mockStream(""), stderr: emptyStream(), exited: Promise.resolve(0) };
    });

    expect(await waitForCoordinatorReady()).toBe(true);

    const log = await readFile(logPath, "utf-8");
    expect(log).toContain("ready marker found WITH a co-present permission prompt");
    const enterCmds = cmds.filter((c) => c.includes("send-keys") && c.includes("Enter"));
    expect(enterCmds.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Per-repo coordinator tests (SPEC §12.2)
// ---------------------------------------------------------------------------

describe("coordinatorIdFromFolderName", () => {
  test("replaces a dot with an underscore", () => {
    expect(coordinatorIdFromFolderName("adamwulf.me")).toBe("adamwulf_me");
    expect(coordinatorIdFromFolderName("milestonemade.com")).toBe("milestonemade_com");
  });

  test("replaces each space with an underscore", () => {
    expect(coordinatorIdFromFolderName("My Repo")).toBe("My_Repo");
    expect(coordinatorIdFromFolderName("a  b")).toBe("a__b");
  });

  test("replaces other punctuation and non-ASCII characters, one underscore per character", () => {
    expect(coordinatorIdFromFolderName("a+b(c)!")).toBe("a_b_c__");
    expect(coordinatorIdFromFolderName("café")).toBe("caf_");
    expect(coordinatorIdFromFolderName("r🚀")).toBe("r_");
  });

  test("leaves an already valid name unchanged, case kept", () => {
    for (const name of ["Mantra", "muse-ios", "my_repo", "ABC-123"]) {
      expect(coordinatorIdFromFolderName(name)).toBe(name);
    }
    expect(coordinatorIdFromFolderName("Adam.Wulf")).toBe("Adam_Wulf");
  });

  test("always gives a valid agent id and tmux session name", () => {
    for (const name of ["adamwulf.me", "My Repo", "a:b", "x\ty", "é"]) {
      const id = coordinatorIdFromFolderName(name);
      expect(isValidAgentId(id)).toBe(true);
      expect(isValidTmuxSession(id)).toBe(true);
    }
  });
});

describe("getCoordinatorAgentId", () => {
  test("returns repo basename", () => {
    expect(getCoordinatorAgentId("/Users/adam/Developer/muse-ios")).toBe("muse-ios");
    expect(getCoordinatorAgentId("/home/user/itsybitsy")).toBe("itsybitsy");
  });

  test("sanitizes a dotted or spaced folder name", () => {
    expect(getCoordinatorAgentId("/Users/adam/Developer/html/adamwulf.me")).toBe("adamwulf_me");
    expect(getCoordinatorAgentId("/Users/adam/My Repo")).toBe("My_Repo");
  });
});

describe("getRepoBasename", () => {
  test("returns basename of a path", () => {
    expect(getRepoBasename("/Users/adam/Developer/muse-ios")).toBe("muse-ios");
    expect(getRepoBasename("/home/user/itsybitsy")).toBe("itsybitsy");
  });
});

describe("perRepoCoordinatorPrompt", () => {
  test("includes repo name", () => {
    const prompt = perRepoCoordinatorPrompt("muse-ios");
    expect(prompt).toContain("muse-ios");
  });

  test("mentions Read, Glob, Grep, and Bash(ls:*)", () => {
    const prompt = perRepoCoordinatorPrompt("test-repo");
    expect(prompt).toContain("Read");
    expect(prompt).toContain("Glob");
    expect(prompt).toContain("Grep");
    expect(prompt).toContain("Bash(ls:*)");
    expect(prompt).not.toContain("LS");
  });

  test("mentions ib new-agent --type worker", () => {
    const prompt = perRepoCoordinatorPrompt("test-repo");
    expect(prompt).toContain("ib new-agent --type worker");
  });

  test("mentions ib send @system for system coordinator messaging", () => {
    const prompt = perRepoCoordinatorPrompt("test-repo");
    expect(prompt).toContain('ib send @system "message"');
  });

  test("says coordinator does not write code", () => {
    const prompt = perRepoCoordinatorPrompt("test-repo");
    expect(prompt).toContain("do NOT write code directly");
  });

  test("includes agent ID equal to repo name", () => {
    const prompt = perRepoCoordinatorPrompt("muse-ios");
    expect(prompt).toContain("Your agent ID is `muse-ios`");
  });

  test("mentions workers send messages via @coordinator", () => {
    const prompt = perRepoCoordinatorPrompt("muse-ios");
    expect(prompt).toContain('ib send @coordinator "message"');
  });
});

describe("buildPerRepoCoordinatorSettings", () => {
  // Isolate the home dir (via setUserHome) so these tests read the
  // embedded `_all.md` layer rather than the developer's customized
  // ~/.itsybitsy/agent-types/_all.md. Without this, any extra Bash(...) entry the
  // user has added locally leaks into the test assertions (e.g. if the user
  // allows `Bash(git add:*)` for themselves, the "write git commands not
  // allowed" test fails).
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "coord-settings-"));
    setUserHome(tempHome);
    // Populate with embedded defaults (including _all.md) so loadAgentType
    // works and returns the unmodified layer.
    await (await import("./agent-types")).ensureAgentTypesDir();
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("includes read-only tools in allow list", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).toContain("Read");
    expect(settings.permissions.allow).toContain("Glob");
    expect(settings.permissions.allow).toContain("Grep");
    expect(settings.permissions.allow).not.toContain("LS");
    expect(settings.permissions.allow).toContain("TodoWrite");
    expect(settings.permissions.allow).not.toContain("AskUserQuestion");
    expect(settings.permissions.allow).toContain("ToolSearch");
  });

  test("final settings contain no obsolete permission tool names", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).not.toContain("MultiEdit");
    expect(settings.permissions.allow).not.toContain("LS");
    expect(settings.permissions.deny).not.toContain("MultiEdit");
    expect(settings.permissions.deny).not.toContain("LS");
  });

  test("does not allow write tools", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).not.toContain("Write");
    expect(settings.permissions.allow).not.toContain("Edit");
    expect(settings.permissions.allow).not.toContain("MultiEdit");
    expect(settings.permissions.allow).not.toContain("NotebookEdit");
  });

  test("includes Bash(ib:*) in allow list", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).toContain("Bash(ib:*)");
  });

  test("includes read-only git commands but not write git commands", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    // Read-only git commands allowed
    expect(settings.permissions.allow).toContain("Bash(git status:*)");
    expect(settings.permissions.allow).toContain("Bash(git log:*)");
    expect(settings.permissions.allow).toContain("Bash(git diff:*)");
    expect(settings.permissions.allow).toContain("Bash(git show:*)");
    expect(settings.permissions.allow).toContain("Bash(git ls-files:*)");
    // Write git commands not allowed
    expect(settings.permissions.allow).not.toContain("Bash(git add:*)");
    expect(settings.permissions.allow).not.toContain("Bash(git commit:*)");
    expect(settings.permissions.allow).not.toContain("Bash(git merge:*)");
    expect(settings.permissions.allow).not.toContain("Bash(git rebase:*)");
  });

  test("does not allow Task, Agent, WebFetch, WebSearch, KillShell", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).not.toContain("Task");
    expect(settings.permissions.allow).not.toContain("Agent");
    expect(settings.permissions.allow).not.toContain("WebFetch");
    expect(settings.permissions.allow).not.toContain("WebSearch");
    expect(settings.permissions.allow).not.toContain("TaskOutput");
    expect(settings.permissions.allow).not.toContain("KillShell");
  });

  test("does not allow shell commands that can write via redirection", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).not.toContain("Bash(cat:*)");
    expect(settings.permissions.allow).not.toContain("Bash(head:*)");
    expect(settings.permissions.allow).not.toContain("Bash(tail:*)");
    expect(settings.permissions.allow).not.toContain("Bash(grep:*)");
    expect(settings.permissions.allow).not.toContain("Bash(git grep:*)");
  });

  test("denies write tools, web tools, and plan mode", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.deny).toContain("Write");
    expect(settings.permissions.deny).toContain("Edit");
    expect(settings.permissions.deny).toContain("NotebookEdit");
    expect(settings.permissions.deny).toContain("WebFetch");
    expect(settings.permissions.deny).toContain("WebSearch");
    expect(settings.permissions.deny).toContain("Task");
    expect(settings.permissions.deny).toContain("TaskOutput");
    expect(settings.permissions.deny).toContain("Agent");
    expect(settings.permissions.deny).toContain("KillShell");
    expect(settings.permissions.deny).toContain("EnterPlanMode");
    expect(settings.permissions.deny).toContain("ExitPlanMode");
  });

  test("does not deny unqualified Bash", async () => {
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.deny).not.toContain("Bash");
  });

  test("silently drops config allow entries that conflict with hardcoded deny", async () => {
    // Write is in hardcoded deny, so adding it to permissions.all.allow should be dropped.
    // (permissions.coordinator.* is removed; coordinator-specific permissions now live in
    // ~/.itsybitsy/agent-types/repo-coordinator.md frontmatter.)
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.deny).toContain("Write");
    expect(settings.permissions.allow).not.toContain("Write");
  });

  test("merges repo-coordinator.md allow entries into final allow list", async () => {
    // Edit ~/.itsybitsy/agent-types/repo-coordinator.md to add a custom allow entry.
    const coordPath = join(tempHome, ".itsybitsy", "agent-types", "repo-coordinator.md");
    await Bun.write(
      coordPath,
      `---
name: repo-coordinator
description: Read-only coordinator that manages agents without writing code
canSpawnChildren: true
icon: ◇
permissions:
  allow:
    - "Bash(echo:*)"
  deny:
    - Write
    - Edit
---
`,
    );
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.allow).toContain("Bash(echo:*)");
    // Hardcoded floor still present
    expect(settings.permissions.allow).toContain("Bash(ib:*)");
  });

  test("merges repo-coordinator.md deny entries into final deny list", async () => {
    const coordPath = join(tempHome, ".itsybitsy", "agent-types", "repo-coordinator.md");
    await Bun.write(
      coordPath,
      `---
name: repo-coordinator
description: Read-only coordinator that manages agents without writing code
canSpawnChildren: true
icon: ◇
permissions:
  allow: []
  deny:
    - SomeCustomTool
---
`,
    );
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.deny).toContain("SomeCustomTool");
    // Hardcoded floor still present
    expect(settings.permissions.deny).toContain("Write");
  });

  test("silently drops repo-coordinator.md allow entry that conflicts with hardcoded deny", async () => {
    // Write is in PER_REPO_COORDINATOR_DENY; a repo-coordinator.md that tries to allow it
    // must be silently dropped from the final allow list.
    const coordPath = join(tempHome, ".itsybitsy", "agent-types", "repo-coordinator.md");
    await Bun.write(
      coordPath,
      `---
name: repo-coordinator
description: Read-only coordinator that manages agents without writing code
canSpawnChildren: true
icon: ◇
permissions:
  allow:
    - Write
  deny: []
---
`,
    );
    const settings = await buildPerRepoCoordinatorSettings();
    expect(settings.permissions.deny).toContain("Write");
    expect(settings.permissions.allow).not.toContain("Write");
  });
});

describe("checkCoordinatorExists", () => {
  test("returns false when no agents directory", async () => {
    const td = join(tmpdir(), `coord-nodir-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(td, { recursive: true });
    const result = await checkCoordinatorExists(td);
    expect(result.exists).toBe(false);
    if (!result.exists) {
      expect(result.collision).toBe(false);
    }
    await rm(td, { recursive: true, force: true });
  });

  test("returns exists when any agent has agentType: repo-coordinator", async () => {
    const td = join(tmpdir(), `coord-true-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const coordDir = join(td, ".itsybitsy", "agents", "my-repo");
    await mkdir(coordDir, { recursive: true });
    await Bun.write(join(coordDir, "meta.json"), JSON.stringify({ id: "my-repo", agentType: "repo-coordinator" }));

    const result = await checkCoordinatorExists(td);
    expect(result.exists).toBe(true);
    if (result.exists) {
      expect(result.isCoordinator).toBe(true);
      expect(result.agentId).toBe("my-repo");
    }
    await rm(td, { recursive: true, force: true });
  });

  test("returns collision when basename-named agent exists without coordinator flag", async () => {
    // Repo path ends in "coord-repo" so basename is "coord-repo"
    const td = join(tmpdir(), `coord-repo`);
    const agentDir = join(td, ".itsybitsy", "agents", "coord-repo");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "coord-repo" }));

    const result = await checkCoordinatorExists(td);
    expect(result.exists).toBe(false);
    if (!result.exists) {
      expect(result.collision).toBe(true);
    }
    await rm(td, { recursive: true, force: true });
  });

  test("a dotted folder's collision is an agent with the sanitized id, not the raw basename", async () => {
    const td = join(tmpdir(), `coord-dot-${Date.now()}-${Math.random().toString(36).slice(2)}`, "site.me");
    const agentDir = join(td, ".itsybitsy", "agents", "site_me");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "site_me" }));

    const result = await checkCoordinatorExists(td);
    expect(result).toEqual({ exists: false, collision: true });
    await rm(dirname(td), { recursive: true, force: true });
  });

  test("returns no collision when agents exist but none match basename", async () => {
    const td = join(tmpdir(), `coord-nocol-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const agentDir = join(td, ".itsybitsy", "agents", "agent-abc123");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-abc123" }));

    const result = await checkCoordinatorExists(td);
    expect(result.exists).toBe(false);
    if (!result.exists) {
      expect(result.collision).toBe(false);
    }
    await rm(td, { recursive: true, force: true });
  });

  test("finds coordinator regardless of agent directory name", async () => {
    const td = join(tmpdir(), `coord-anyname-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    // Agent named with suffix due to collision, but still has agentType: repo-coordinator
    const coordDir = join(td, ".itsybitsy", "agents", "my-repo-a3f2");
    await mkdir(coordDir, { recursive: true });
    await Bun.write(join(coordDir, "meta.json"), JSON.stringify({ id: "my-repo-a3f2", agentType: "repo-coordinator" }));

    const result = await checkCoordinatorExists(td);
    expect(result.exists).toBe(true);
    if (result.exists) {
      expect(result.isCoordinator).toBe(true);
      expect(result.agentId).toBe("my-repo-a3f2");
    }
    await rm(td, { recursive: true, force: true });
  });
});

describe("pollSystemCoordinator autoprompt", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "ib-coord-ap-"));
    setCoordinatorHome(tempHome);
    resetCoordinatorPollLogState();
  });

  afterEach(async () => {
    await flushCoordinatorAutoprompt();
    tmuxSpawnCtx.reset();
    coordinatorAutopromptSendCtx.reset();
    coordinatorOutboxDrainCtx.reset();
    resetCoordinatorHome();
    resetCoordinatorPollLogState();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("gates on Claude readiness/errors, persists across restarts, and resets on session change", async () => {
    autopromptConfigResolverCtx.set(async () => ({
      prompt: "Coordinator has {CONTEXT} percent context left.",
      thresholds: [50, 20],
    }));

    const sent: string[] = [];
    coordinatorAutopromptSendCtx.set(async (msg) => {
      sent.push(msg);
      return { ok: true, stderr: "" };
    });

    const readyPane = await Bun.file("src/fixtures/claude-idle-shortcuts.txt").text();
    let paneText: string | null = "bash-3.2$ ";

    tmuxSpawnCtx.set((() => ({
      stdout: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(paneText ?? ""));
          c.close();
        },
      }),
      stderr: new ReadableStream({ start(c) { c.close(); } }),
      exited: Promise.resolve(paneText === null ? 1 : 0),
    })) as any);

    await recordClaudeContextRemaining(tempHome, { remainingPct: 45, sessionId: "sys-1" });

    // Startup shell (not ready) — must NOT send
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toEqual([]);

    // API error visible — must NOT send
    paneText = "  ⎿  API Error: 529 overloaded_error\n" + readyPane;
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toEqual([]);

    // Ready Claude pane — sends once asynchronously
    paneText = readyPane;
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toEqual(["Coordinator has 45 percent context left."]);

    // Simulated ib watch restart / second dashboard on SAME sessionId — durable state prevents resend
    resetCoordinatorPollLogState();
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toHaveLength(1);

    // /clear starts new session sys-2 -> resets durable state and sends when sys-2 crosses 50
    await recordClaudeContextRemaining(tempHome, { remainingPct: null, sessionId: "sys-2" });
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toHaveLength(1);

    await recordClaudeContextRemaining(tempHome, { remainingPct: 48, sessionId: "sys-2" });
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(sent).toEqual([
      "Coordinator has 45 percent context left.",
      "Coordinator has 48 percent context left.",
    ]);
  });

  test("recognizes default idle Claude composer, ignores stale scrollback Enter to confirm, and retries pending outbox drain", async () => {
    const defaultIdlePane = [
      "Old line with Enter to confirm",
      ...Array.from({ length: 20 }, (_, i) => `scrollback line ${i}`),
      "────────────────────────────────────────────────────────────",
      "❯",
      "────────────────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");

    expect(isCoordinatorReadyForAutoprompt(defaultIdlePane)).toBe(true);
    expect(isCoordinatorReadyForAutoprompt("bash-3.2$ ")).toBe(false);
    expect(isCoordinatorReadyForAutoprompt("Do you trust the files in this folder?\n❯ 1. Yes, proceed\nEnter to confirm")).toBe(false);
    expect(isCoordinatorReadyForAutoprompt("Claude Code v2.1\n\n Paste code here if prompted")).toBe(false);
    expect(isCoordinatorReadyForAutoprompt("──────\n❯ draft text\n──────\n? for shortcuts")).toBe(false);

    let drainCalls = 0;
    coordinatorOutboxDrainCtx.set(async () => { drainCalls++; });
    tmuxSpawnCtx.set((() => ({
      stdout: new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(defaultIdlePane)); c.close(); },
      }),
      stderr: new ReadableStream({ start(c) { c.close(); } }),
      exited: Promise.resolve(0),
    })) as any);

    // Even with no new threshold crossing, a ready poll invokes the pending outbox drainer
    expect(await pollSystemCoordinator()).toBe("running");
    await flushCoordinatorAutoprompt();
    expect(drainCalls).toBe(1);
  });
});
