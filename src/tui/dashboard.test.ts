import { useAttachmentTemp } from "../test-attachment-temp";
import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout, setSystemTime, mock, spyOn } from "bun:test";
import { join } from "path";
import { mkdirSync } from "fs";
import { mkdtemp, rm, mkdir, readdir, realpath, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { readAgentLog, readAgentFileWindow, readAgentPrompt, parseDenials } from "../agents";
import type { Agent, AgentMeta, DenialEntry, FlatEntry, PendingQuestion } from "../agents";
import { stripAnsi } from "../parse-state";
import { makeAgent as _makeAgent, makeFlatAgent, makeFlatRepoHeader, makeFlatSystemCoordinator, setAgentState, makeSpawnResult, waitFor, waitForValue } from "../test-utils";
import { TmuxPaneComponent, RightPaneComponent, DashboardComponent, AgentTreeComponent, colorizeDiff, colorizeLog, formatAgentRow, formatFooterClock, usageFetchCtx, CODEX_LIVE_PROBE_INTERVAL_MS } from "./dashboard";
import type { CodexUsageReading, GeminiUsageResult } from "../usage";
import type { CodexLiveUsageResult } from "../codex-live-usage";
import { getCellDimensions, resetCapabilitiesCache, setCellDimensions, TUI, visibleWidth } from "@mariozechner/pi-tui";
import type { CollectorHealth } from "../sandbox-collector-light";
import type { RemoteControlStatus } from "../remote-control-light";
import { setSendSpawnRunner, resetSendSpawnRunner, setKillPauseSpawnRunner, resetKillPauseSpawnRunner, setNukeResumeSpawnRunner, resetNukeResumeSpawnRunner, setNewAgentSpawnRunner, resetNewAgentSpawnRunner, setNewAgentCallerMetaReader, resetNewAgentCallerMetaReader, setDiffStatusSpawnRunner, resetDiffStatusSpawnRunner, setMergeSpawnRunner, resetMergeSpawnRunner, sealAgentRecord, pullSpawnCtx } from "../ib-commands";
import * as ibCommands from "../ib-commands";
import { sanitizeAgentNameInput } from "../validation";
import { spawnCtx as lifecycleSpawnCtx } from "../agent-lifecycle";
import { spawnCtx as tmuxPollerSpawnCtx } from "../tmux-poller";
import { gitStatusSpawnCtx } from "../git-status";
import { IB_COORDINATOR_SESSION, setCoordinatorHome, resetCoordinatorHome } from "../coordinator";
import { setUserConfigPath, resetUserConfigPath } from "../config";
import { setUserHome, resetUserHome } from "../home";
import { cloneRepoSpawnCtx } from "../clone-repo";
import * as cloneRepoModule from "../clone-repo";
import type { SpawnFn, SpawnResult } from "../types";
import type { TeamFlatEntry } from "./teams-tree";
import { PANE_MODES, FULL_WIDTH_MODES, type PaneMode } from "./pane-manager";
import { computeSidebarHeights } from "./sidebar";
import { assertDialog } from "./test-helpers";
import { DIALOG_WIDTH, buildNewAgentFormContent, dialogTitleMaxWidth, elideLeft } from "./dialog-handler";
import { clonePrompt, newRepoPrompt } from "./agent-actions";
import { TypePickerKeyboard } from "./type-picker-keyboard";
import { setStagedSenderForTests, resetStagedSenderForTests } from "./message-send";
import { setLayoutPath, loadLayout, flushPendingSave, cancelPendingSave } from "./layout";
import type { PeersDialogService } from "./peers-dialog";
import type { PeerServiceView } from "../peers/service";
import { parsePairTarget, type PairStage } from "../peers/pairing";
import { PeerBusyReply, PeerErrorReply, SEND_UNKNOWN, type RemoteAgent, type RemoteQuestion } from "../peers/peer-link";
import type { SendHeader } from "../peers/send-frame";
import type { RemotePermissionOutcome } from "../peers/remote-permissions";
import type { DashboardLifecycleOutcome, DashboardMergePushResult, MergePushResult } from "../peers/remote-lifecycle";
import { setWatchLogPath, resetWatchLogPath } from "../watch-log";
import { remoteLifecycleDenial, remotePermissionDenial } from "../peers/remote-start-caller";
import type { PeerLinkState } from "../peers/poller";
import type { PeerLogFile } from "../peers/agent-reads";
import { remoteTerminalSession, remoteTerminalSessionFor, terminalWindowCtx } from "../peers/terminal-window";
import { peerEntryKey } from "./peer-repos";
import { keyOf as treeKeyOf, selectById } from "./test-tree-keys";
import { installDashboardInput, resizeDashboard, MIN_TERMINAL_HEIGHT, MIN_TERMINAL_WIDTH, REMOTE_READ_ONLY_NOTICE, REMOTE_RIGHT_PANE_TEXT } from "./dashboard";
import { footerHints, footerShows, rowAllowsKey } from "./action-table";
import { remoteAgentHandle } from "./agent-handle";
import { remoteRowAccess } from "./row-access";
import { BOLD, DIM, DIM_GRAY, GREEN, ITALIC, RED, RESET, REVERSE, YELLOW } from "./colors";
import { setSandboxedProcessOverride } from "../sandbox-detect";
import { getStateColors, resetColorScheme, setupColorSchemeDetection } from "./color-scheme";
import * as settings from "../config";
import * as agentActions from "./agent-actions";
import * as agentPermissions from "../agent-permissions";
import type { Approval } from "../denial-groups";
import { prepareAccessTable } from "../sandbox";
import { localDenialsKey } from "./denials-pane";
import * as ghostty from "../ghostty";
import * as paneManager from "./pane-manager";
import * as runtimeNames from "../runtime-names";
import * as dashboardAttachments from "../peers/dashboard-attachments";
import { sweepDiffCopies } from "../peers/transfer-owner";
import { batchGitEnv } from "../git-batch-env";
import type { RepoEntry } from "../registry";
import { FOREST_ROWS, managerForest, writeForestMeta, type ManagerForest } from "./test-manager-forest";

// Many tests below simulate resize keystrokes, which call persistLayout() and
// schedule debounced layout saves. Route them to a temp file so a test run can
// never clobber the user's real ~/.itsybitsy/layout.json. This backstops the
// NODE_ENV=test default in layout.ts in case NODE_ENV is overridden.
//
// Deliberately never reset: layoutPath is module state in ./layout, and every
// value it can hold from here is a tmpdir() path, so leaving the override in
// place for the rest of the run is strictly safer than restoring the default.
// bun runs test files sequentially in one process, so no concurrently-running
// file can flip it back mid-file either. See also the cancelPendingSave() in
// the file-scope afterEach below, which stops a debounced write from outliving
// the test that scheduled it.
setLayoutPath(join(tmpdir(), `itsybitsy-layout-dashboard-test-${process.pid}.json`));

// FAILURE BOUND, not a wait: this caps how long a *stuck* test takes to report,
// and no test waits on it — every wait below polls a real condition and returns
// the moment it holds. bun's 5s default was too tight even for this in-process
// file: under load (measured with 20 CPU burners) a single `setTimeout(0)` turn
// took seconds of wall-clock, and the 5s bound tripped in the middle of the
// pinned-width migration test. Raising it changes no assertion and does not slow
// a passing run. 30s matches the bound src/channels/outbox.test.ts uses and
// leaves >5x headroom over the worst overrun observed (5.6s).
setDefaultTimeout(30_000);

/**
 * Timeout for the condition waits in this file. Sits well under the 30s test
 * bound so a wait that never comes true fails with a message naming *what* it
 * was waiting for instead of losing the race to a generic "test timed out" —
 * and well above the worst observed under-load latency so a busy machine can
 * never expire it on a healthy run. Like the bound above, it only shapes the
 * failure path: a satisfied condition returns immediately.
 */
const WAIT_TIMEOUT_MS = 20_000;

/**
 * Run `body` with stdout reporting a `columns`×`rows` terminal, then restore
 * the real size. Focus code reads the terminal size (Shift-Tab never arms a
 * [Send] under the too-small warning), so a test must not depend on the
 * terminal it happens to run in: piped, stdout has no size; in an 80-column
 * TTY it is too small.
 */
function withTerminalSize<T>(columns: number, rows: number, body: () => T): T {
  const original = { columns: process.stdout.columns, rows: process.stdout.rows };
  const set = (size: { columns: number | undefined; rows: number | undefined }) => {
    Object.defineProperty(process.stdout, "columns", { value: size.columns, writable: true, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: size.rows, writable: true, configurable: true });
  };
  set({ columns, rows });
  try {
    return body();
  } finally {
    set(original);
  }
}

/**
 * Helper: create a mock send spawn runner that records calls as {args, cwd}-style entries.
 *
 * Note the shape: the runner closes over the ARRAY INSTANCE it was handed, so
 * whatever it records lands in the array belonging to the test that installed
 * it. A recorder that instead re-read a describe-scoped `let` at push time
 * would append to whichever array is current *when the call happens* — which,
 * for work that outlives its test, is the next test's freshly-emptied fixture.
 * Every recorder in this file follows this instance-capturing shape.
 */
function mockSendSpawnRunner(calls: { args: string[]; cwd: string }[]) {
  setSendSpawnRunner((cmd: string[]) => {
    // Record "send" calls as ib-runner-style entries for test compatibility
    if (cmd[0] === "tmux" && cmd[1] === "send-keys" && cmd.length === 7 && cmd[4] === "-l" && cmd[5] === "--") {
      // This is the actual message send — extract message
      calls.push({ args: ["send", "TARGET", cmd[6]!], cwd: "" });
    }
    return makeSpawnResult();
  });
}

function makeAgent(id: string, repoPath: string, archived = false): Agent {
  const agent = _makeAgent({ id, repoPath, archived });
  agent.meta.tmux_session = `itsybitsy-abcdef01-${id}`;
  return agent;
}

/**
 * Every dashboard makeDashboard() built during the CURRENT test, so the
 * file-scope afterEach can stop it. See that hook for why this exists.
 */
const dashboardsThisTest: DashboardComponent[] = [];

/** Create a DashboardComponent with setTerminalTitle stubbed to prevent test output noise. */
function makeDashboard(): DashboardComponent {
  const d = new DashboardComponent();
  d.setTerminalTitle = () => {};
  dashboardsThisTest.push(d);
  return d;
}

/**
 * startPolling() runs the status-bar usage fetchers, which read the real
 * ~/.itsybitsy and ~/.codex (and fetchGeminiUsage can run agy). Every test
 * starts with inert ones; a usage-polling test installs its own in its body.
 */
beforeEach(() => {
  usageFetchCtx.set({
    readClaudeUsage: async () => ({ data: null, error: false }),
    fetchGeminiUsage: async () => ({ data: null, error: false }),
    readCodexLogUsage: async () => null,
    fetchCodexLiveUsage: async () => ({ reading: null, error: "inert test fetcher" }),
  });
});

/**
 * Stop everything the finished test left running. Runs after EVERY test in this
 * file — including one that failed or timed out, which is the case that matters.
 *
 * A dashboard starts interval timers on its own: selecting the system
 * coordinator (a plain `onUpdate([], [makeFlatSystemCoordinator()], [])`, no
 * startPolling() required) runs syncSelectedAgent → updatePollerVisibility,
 * which resumes the 1s coordinator TmuxPoller and starts the 3s coordinator
 * client-attach check. Nothing in a `const d = makeDashboard()` test ever
 * stopped them, so those timers ran for the rest of the process. Two
 * consequences, both real:
 *
 *  - Cross-test contamination. Every tick calls through the tmux spawn context.
 *    A dashboard from an earlier test therefore records `list-clients` /
 *    `resize-window` calls into a LATER test's mock — a fixture that test
 *    believes only it can write to.
 *  - Escaping the test process. Once the mock is reset the same ticks reach the
 *    real Bun.spawn and run `tmux capture-pane` / `list-clients` against the
 *    user's live `ib-coordinator` session, once a second, forever.
 *
 * Stopping the dashboards makes both structurally impossible rather than
 * merely unlikely. stopPolling() only clears timers (it spawns nothing), so it
 * is safe regardless of hook ordering relative to a describe's own afterEach,
 * and it is a no-op on a dashboard that never started polling.
 */
afterEach(() => {
  for (const d of dashboardsThisTest.splice(0)) {
    d.stopPolling();
  }
  usageFetchCtx.reset();
  // persistLayout() debounces a 500ms write in ./layout module state. A test
  // that pressed a resize key leaves that timer armed; cancel it so the write
  // cannot land during an unrelated later test. Tests that need the write to
  // happen await flushPendingSave() inside the test body, before this runs.
  cancelPendingSave();
});

describe("readAgentLog", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("reads agent.log for active agent", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-abc");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "line one\nline two\nline three");

    const agent = makeAgent("agent-abc", tmpDir, false);
    const lines = await readAgentLog(agent);
    expect(lines).toEqual(["line one", "line two", "line three"]);
  });

  test("reads agent.log for archived agent", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "archive", "agent-xyz");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "archived log");

    const agent = makeAgent("agent-xyz", tmpDir, true);
    const lines = await readAgentLog(agent);
    expect(lines).toEqual(["archived log"]);
  });

  test("returns placeholder when agent.log does not exist", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-nolog");
    await mkdir(agentDir, { recursive: true });

    const agent = makeAgent("agent-nolog", tmpDir, false);
    const lines = await readAgentLog(agent);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("No agent.log found");
  });

  test("returns placeholder when agent.log is empty", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-empty");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "");

    const agent = makeAgent("agent-empty", tmpDir, false);
    const lines = await readAgentLog(agent);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("empty");
  });
});

describe("readAgentFileWindow (agent.log)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("returns the entire file when small (atTop=true)", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-small");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "line one\nline two\nline three");

    const agent = makeAgent("agent-small", tmpDir, false);
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    expect(win.atTop).toBe(true);
    expect(win.isPlaceholder).toBe(false);
    expect(win.lines).toEqual(["line one", "line two", "line three"]);
    expect(win.fileSize).toBeGreaterThan(0);
  });

  test("drops partial first line when window starts past BOF", async () => {
    // Build a log large enough that the default window won't cover it from the top.
    // Each line is ~250 chars (over the 200 estimate) so 1000 lines is ~250KB.
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-big");
    await mkdir(agentDir, { recursive: true });
    const filler = "x".repeat(240);
    const lines: string[] = [];
    for (let i = 0; i < 1000; i++) lines.push(`line${String(i).padStart(4, "0")}-${filler}`);
    await Bun.write(join(agentDir, "agent.log"), lines.join("\n"));

    const agent = makeAgent("agent-big", tmpDir, false);
    // rows=20, scrollOffset=0 → desiredLines=60, desiredBytes=12000 → much smaller than file
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    expect(win.atTop).toBe(false);
    expect(win.isPlaceholder).toBe(false);
    // Last line of the window must be the last line of the file (lines are newest-last).
    expect(win.lines[win.lines.length - 1]).toBe(lines[lines.length - 1]);
    // The first line in the window must be a complete line (we drop the partial).
    // Verify: the first line should match one of the original whole lines.
    expect(win.lines[0]!.startsWith("line")).toBe(true);
    // No partial first line — the line before the first one in window
    // is also a whole line (because we trimmed the partial).
    const firstLineNum = parseInt(win.lines[0]!.slice(4, 8), 10);
    expect(firstLineNum).toBeGreaterThan(0);
    // Total lines returned should be at least rows + bufferRows (20 + 40 = 60),
    // give or take some bytes-per-line variance, but well under the file's 1000.
    expect(win.lines.length).toBeGreaterThan(20);
    expect(win.lines.length).toBeLessThan(1000);
  });

  test("scrollOffset extends window further back", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-scroll");
    await mkdir(agentDir, { recursive: true });
    const filler = "x".repeat(240);
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(`line${String(i).padStart(4, "0")}-${filler}`);
    await Bun.write(join(agentDir, "agent.log"), lines.join("\n"));

    const agent = makeAgent("agent-scroll", tmpDir, false);
    const small = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    const large = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 200 });
    // Bigger scrollOffset must produce a larger window (or atTop)
    expect(large.lines.length).toBeGreaterThan(small.lines.length);
    // Both should still end at the last line
    expect(small.lines[small.lines.length - 1]).toBe(lines[lines.length - 1]);
    expect(large.lines[large.lines.length - 1]).toBe(lines[lines.length - 1]);
  });

  test("returns 'No agent.log found' when file does not exist", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-missing");
    await mkdir(agentDir, { recursive: true });
    const agent = makeAgent("agent-missing", tmpDir, false);
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    expect(win.isPlaceholder).toBe(true);
    expect(win.fileSize).toBe(0);
    expect(win.atTop).toBe(true);
    expect(win.lines[0]).toContain("No agent.log found");
  });

  test("returns 'agent.log is empty' for zero-byte file", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-empty2");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "");
    const agent = makeAgent("agent-empty2", tmpDir, false);
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    expect(win.isPlaceholder).toBe(true);
    expect(win.fileSize).toBe(0);
    expect(win.lines[0]).toContain("empty");
  });

  test("works for archived agents", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "archive", "agent-arc");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "agent.log"), "old line one\nold line two");
    const agent = makeAgent("agent-arc", tmpDir, true);
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 20, scrollOffset: 0 });
    expect(win.atTop).toBe(true);
    expect(win.lines).toEqual(["old line one", "old line two"]);
  });

  test("returns 'line too long' placeholder when window covers a single oversized line", async () => {
    // Build a file where the trailing line is longer than any reasonable
    // tail-window byte budget. The first line is short so we have a clear
    // partial-line cut after the newline.
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-bigline");
    await mkdir(agentDir, { recursive: true });
    // 50KB single line (well over the default 8KB minimum read).
    const huge = "z".repeat(50_000);
    await Bun.write(join(agentDir, "agent.log"), `prefix-line\n${huge}`);
    const agent = makeAgent("agent-bigline", tmpDir, false);
    // Tiny rows/buffer → desiredBytes = 8192 < 50KB → tail starts mid-huge-line.
    const win = await readAgentFileWindow(agent, "agent.log", { rows: 5, scrollOffset: 0, bufferRows: 5 });
    expect(win.atTop).toBe(false);
    expect(win.isPlaceholder).toBe(true);
    // Not a stable missing/empty state, so callers must not cache it.
    expect(win.fileState).toBeUndefined();
    expect(win.lines[0]).toContain("line too long");
  });
});

describe("TmuxPaneComponent scroll logic", () => {
  function makeTmuxPane(lineCount: number, displayHeight: number): TmuxPaneComponent {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-tmux", "/tmp/test");
    pane.hasPolled = true;
    // Create rawOutput with lineCount lines (each shorter than render width)
    pane.rawOutput = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`).join("\n");
    pane.displayHeight = displayHeight;
    return pane;
  }

  test("scrollBack=0 shows bottom lines (auto-follow)", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 0;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // Last non-empty line should be the final content line
    const nonEmpty = result.filter((l) => l.length > 0);
    expect(nonEmpty[nonEmpty.length - 1]).toBe("line 30");
  });

  test("scrollBack clamped to maxScrollBack", () => {
    const pane = makeTmuxPane(20, 10);
    // Set scrollBack way beyond max
    pane.scrollBack = 999;
    const result = pane.render(80);

    // Nine rows of output fit above the indicator.
    expect(pane.scrollBack).toBe(11);
    expect(result.length).toBe(10);
    expect(result[0]).toBe("line 1");
  });

  test("scroll indicator shown when scrollBack > 0", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 5;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // The last non-pad line should be the scroll indicator
    const lastNonEmpty = result.filter((l) => l.length > 0);
    const indicator = lastNonEmpty[lastNonEmpty.length - 1];
    expect(indicator).toContain("5 lines below");
  });

  test("scroll indicator does not push past displayHeight", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 3;
    const result = pane.render(80);

    // Total lines returned should be exactly displayHeight
    expect(result.length).toBe(10);
  });

  test("scroll indicator reserves one line from content", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 1;
    const result = pane.render(80);

    // With scrollBack=1, contentHeight = displayHeight - 1 = 9
    // So we show 9 content lines + 1 indicator line = 10 total
    expect(result.length).toBe(10);

    // The content should show 9 lines, not 10
    const contentLines = result.filter((l) => l.length > 0 && !l.includes("lines below"));
    expect(contentLines.length).toBe(9);
  });

  test("no scroll indicator at scrollBack=0", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 0;
    const result = pane.render(80);

    const hasIndicator = result.some((l) => l.includes("lines below"));
    expect(hasIndicator).toBe(false);
  });

  test("scrollUp increments scrollBack", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollUp(3);
    expect(pane.scrollBack).toBe(3);
  });

  test("scrollDown decrements scrollBack but not below 0", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 2;
    pane.scrollDown(5);
    expect(pane.scrollBack).toBe(0);
  });

  test("resetForAgent clears scroll state", () => {
    const pane = makeTmuxPane(30, 10);
    pane.scrollBack = 5;
    pane.resetForAgent();
    expect(pane.scrollBack).toBe(0);
    expect(pane.hasPolled).toBe(false);
    expect(pane.rawOutput).toBe("");
  });

  test("fewer lines than displayHeight still renders to displayHeight", () => {
    const pane = makeTmuxPane(3, 10);
    pane.scrollBack = 0;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // First 3 lines should have content
    expect(result[0]).toBe("line 1");
    expect(result[1]).toBe("line 2");
    expect(result[2]).toBe("line 3");
  });

  test("wrapped long lines expand line count and scrollBack accounts for it", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-wrap", "/tmp/test");
    pane.hasPolled = true;
    pane.displayHeight = 5;
    // Create 3 lines, each 30 chars wide — at width=10, each wraps to 3 lines = 9 total
    pane.rawOutput = [
      "AAAAAAAAAA" + "BBBBBBBBBB" + "CCCCCCCCCC",
      "1111111111" + "2222222222" + "3333333333",
      "XXXXXXXXXX" + "YYYYYYYYYY" + "ZZZZZZZZZZ",
    ].join("\n");

    // scrollBack=0: show bottom 5 of 9 wrapped lines (auto-follow)
    pane.scrollBack = 0;
    const result = pane.render(10);
    expect(result.length).toBe(5);
    // Last visible content line should be the last wrap segment
    const nonEmpty = result.filter((l) => l.length > 0);
    expect(nonEmpty[nonEmpty.length - 1]).toBe("ZZZZZZZZZZ");

    // scrollBack=4: scroll up 4 from bottom, showing from the top
    // 9 wrapped lines, displayHeight=5, so maxScrollBack=4
    pane.scrollBack = 4;
    const scrolled = pane.render(10);
    expect(scrolled.length).toBe(5);
    // contentHeight = 5-1 = 4 (scroll indicator reserves 1 line)
    // end = 9-4 = 5, start = max(0, 5-4) = 1
    // So we see wrapped lines [1..4]: "BBBBBBBBBB", "CCCCCCCCCC", "1111111111", "2222222222"
    expect(scrolled[0]).toBe("BBBBBBBBBB");
    expect(scrolled[1]).toBe("CCCCCCCCCC");
    expect(scrolled[2]).toBe("1111111111");
    expect(scrolled[3]).toBe("2222222222");
    // Line 4 is the scroll indicator (truncated to width=10, so check for "4 lin")
    expect(scrolled[4]).toContain("4 lin");
  });

  test("clientAttached shows centered message instead of tmux output", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-test", "/tmp/test");
    pane.hasPolled = true;
    pane.rawOutput = "some tmux output\nline 2\n";
    pane.displayHeight = 10;
    pane.clientAttached = true;

    const result = pane.render(60);
    expect(result.length).toBe(10);
    // Should contain the centered message
    const allText = result.join("\n");
    expect(allText).toContain("[opened in terminal]");
    expect(allText).toContain("agent-test");
    // Should NOT contain the tmux output
    expect(allText).not.toContain("some tmux output");
  });

  test("clientAttached message is vertically centered", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-center", "/tmp/test");
    pane.displayHeight = 20;
    pane.clientAttached = true;

    const result = pane.render(60);
    expect(result.length).toBe(20);

    // The midpoint is line 10 (floor(20/2))
    // agent id on line 9, session on line 10, message on line 11
    // Lines before and after should be empty
    expect(result[0]).toBe("");
    expect(result[19]).toBe("");
    // The three content lines should be non-empty
    const mid = Math.floor(20 / 2);
    expect(result[mid - 1]!.length).toBeGreaterThan(0); // agent id
    expect(result[mid]!.length).toBeGreaterThan(0); // session
    expect(result[mid + 1]).toContain("[opened in terminal]");
  });

  test("clientAttached=false shows normal tmux output", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-normal", "/tmp/test");
    pane.hasPolled = true;
    pane.rawOutput = "normal output here\n";
    pane.displayHeight = 10;
    pane.clientAttached = false;

    const result = pane.render(60);
    const allText = result.join("\n");
    expect(allText).toContain("normal output here");
    expect(allText).not.toContain("[opened in terminal]");
  });

  test("trimInputSeparator removes Codex prompt chrome and preserves status line", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-codex", "/tmp/test");
    pane.agent.meta.model = "codex:gpt-5.5";
    pane.hasPolled = true;
    pane.displayHeight = 10;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "• SessionStart hook (completed)",
      "  hook context:",
      "",
      "• WAITING",
      "",
      "",
      "› Use /skills to list available skills",
      "",
      "  gpt-5.5 default · ~/Developer/muse/muse-ios/.itsybitsy/agents/agent-c8fc00e0/repo",
      "",
      "",
    ].join("\n");

    pane.parseStatusLines(120);
    expect(pane.statusLines).toEqual([
      "  gpt-5.5 default · ~/Developer/muse/muse-ios/.itsybitsy/agents/agent-c8fc00e0/repo",
    ]);

    const rendered = pane.render(120).map((line) => stripAnsi(line)).join("\n");
    expect(rendered).toContain("• WAITING");
    expect(rendered).not.toContain("Use /skills");
    expect(rendered).not.toContain("gpt-5.5 default");
  });

  test("trimInputSeparator finds Codex prompt chrome from the bottom after long wrapped input", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-codex", "/tmp/test");
    pane.agent.meta.model = "codex:gpt-5.5";
    pane.hasPolled = true;
    pane.displayHeight = 10;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "• Standing by.",
      "",
      "› long queued prompt",
      ...Array.from({ length: 25 }, (_, i) => `  continuation ${i}`),
      "",
      "  gpt-5.5 default · /tmp/test",
      "",
    ].join("\n");

    pane.parseStatusLines(80);
    expect(pane.statusLines).toEqual(["  gpt-5.5 default · /tmp/test"]);

    const rendered = pane.render(80).map((line) => stripAnsi(line)).join("\n");
    expect(rendered).toContain("• Standing by.");
    expect(rendered).not.toContain("long queued prompt");
    expect(rendered).not.toContain("continuation");
    expect(rendered).not.toContain("gpt-5.5 default");
  });

  test("trimInputSeparator clips at the last Codex prompt marker before the status bar", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-codex", "/tmp/test");
    pane.agent.meta.model = "codex:gpt-5.5";
    pane.hasPolled = true;
    pane.displayHeight = 10;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "• Standing by.",
      "",
      "› older queued prompt",
      "",
      "  › Improve documentation in @filename",
      "",
      "  gpt-5.5 default · /tmp/test",
      "",
    ].join("\n");

    pane.parseStatusLines(80);
    expect(pane.statusLines).toEqual(["  gpt-5.5 default · /tmp/test"]);

    const rendered = pane.render(80).map((line) => stripAnsi(line)).join("\n");
    expect(rendered).toContain("• Standing by.");
    expect(rendered).toContain("older queued prompt");
    expect(rendered).not.toContain("Improve documentation");
    expect(rendered).not.toContain("gpt-5.5 default");
  });

  describe("trimInputSeparator on real codex tmux captures", () => {
    // These fixtures are real `S`-key snapshots from codex agents where the
    // dashboard mis-rendered the input box at the bottom of the tmux pane.
    // Each capture ends with the codex input chrome:
    //
    //   › Improve documentation in @filename
    //
    //     <model> · <cwd>
    //
    // All four also contain codex section dividers (full-width "─" lines)
    // higher in the buffer — those dividers were tripping
    // findLastTwoSeparators, which was designed for Claude's input chrome.
    //
    // Expected: trim everything from the "›" line down, and surface the
    // status bar as statusLines.

    async function readFixture(name: string): Promise<string> {
      const text = await Bun.file(
        new URL(`../fixtures/${name}`, import.meta.url),
      ).text();
      // Snapshot files are written by handleSnapshot with a two-line header
      // followed by a blank line, then the raw tmux capture. Strip the header.
      const idx = text.indexOf("\n\n");
      return idx >= 0 ? text.slice(idx + 2) : text;
    }

    function makeCodexPane(rawOutput: string): TmuxPaneComponent {
      const pane = new TmuxPaneComponent();
      pane.agent = makeAgent("agent-codex", "/tmp/test");
      pane.agent.meta.model = "codex:gpt-5.5";
      pane.hasPolled = true;
      pane.displayHeight = 40;
      pane.trimInputSeparator = true;
      pane.rawOutput = rawOutput;
      return pane;
    }

    const fixtures = [
      "codex-snapshot-input-fail-1.txt",
      "codex-snapshot-input-fail-2.txt",
      "codex-snapshot-input-fail-3.txt",
      "codex-snapshot-input-fail-4.txt",
      "codex-snapshot-input-fail-5.txt",
      "codex-snapshot-input-fail-6.txt",
    ];

    for (const fixture of fixtures) {
      test(`${fixture} — status bar extracted and input chrome trimmed`, async () => {
        const raw = await readFixture(fixture);
        const pane = makeCodexPane(raw);

        // Match the real terminal width the captures were taken at — the
        // status line in every fixture is ~84 chars wide, so 154 leaves room
        // without wrapping.
        const width = 154;
        pane.parseStatusLines(width);

        // The status bar line (model + cwd) must surface in statusLines.
        expect(pane.statusLines.length).toBeGreaterThan(0);
        const statusJoined = pane.statusLines.map((l) => stripAnsi(l)).join("\n");
        expect(statusJoined).toContain("gpt-5.5");
        expect(statusJoined).toContain("·");

        // The rendered pane must NOT contain the input chrome (placeholder
        // text or status bar) — those belong to our own input field.
        const rendered = pane.render(width).map((l) => stripAnsi(l)).join("\n");
        expect(rendered).not.toContain("Improve documentation in @filename");
        expect(rendered).not.toContain("gpt-5.5 default ·");
      });
    }
  });

  test("resetForAgent clears clientAttached", () => {
    const pane = new TmuxPaneComponent();
    pane.clientAttached = true;
    pane.resetForAgent();
    expect(pane.clientAttached).toBe(false);
  });
});

describe("TmuxPaneComponent word-wrap + memoization", () => {
  test("getWrapped word-wraps -J logical lines to the pane width", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-wrap", "/tmp/test");
    // A single long logical line (as tmux -J returns it) with spaces — word-wrap
    // must break at spaces, and every output row must be within width.
    pane.rawOutput =
      "the quick brown fox jumps over the lazy dog and then keeps running down the road for a while";
    const width = 20;
    const wrapped = pane.getWrapped(width);
    expect(wrapped.length).toBeGreaterThan(1);
    for (const row of wrapped) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    }
    // Word-wrap (not char-wrap): no word straddles a row boundary.
    expect(wrapped.join(" ").replace(/\s+/g, " ").trim()).toBe(pane.rawOutput);
  });

  test("getWrapped returns the SAME array on a cache hit (same raw + width)", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-memo", "/tmp/test");
    pane.rawOutput = "some output line that is long enough to wrap at a narrow width here";
    const first = pane.getWrapped(20);
    const second = pane.getWrapped(20);
    // Identity check: a cache hit must not recompute (returns the memoized array).
    expect(second).toBe(first);
  });

  test("getWrapped recomputes on a width change (cache miss)", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-memo", "/tmp/test");
    pane.rawOutput = "some output line that is long enough to wrap at a narrow width here";
    const atTwenty = pane.getWrapped(20);
    const atForty = pane.getWrapped(40);
    expect(atForty).not.toBe(atTwenty);
    // And re-requesting width 20 recomputes (the memo only holds the latest).
    const atTwentyAgain = pane.getWrapped(20);
    expect(atTwentyAgain).not.toBe(atTwenty);
  });

  test("getWrapped recomputes when rawOutput content changes (cache miss)", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-memo", "/tmp/test");
    pane.rawOutput = "first output";
    const first = pane.getWrapped(20);
    // Each poll assigns fresh content; `raw === this.rawOutput` (string value
    // equality) busts the cache when the captured text differs.
    pane.rawOutput = "second output entirely different";
    const second = pane.getWrapped(20);
    expect(second).not.toBe(first);
    expect(second).not.toEqual(first);
  });

  test("resetForAgent clears the wrap cache", () => {
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-memo", "/tmp/test");
    const raw = "some output line that is long enough to wrap at a narrow width here";
    pane.rawOutput = raw;
    const before = pane.getWrapped(20);
    pane.resetForAgent();
    // rawOutput is now "" — restore the SAME string object; the cache was
    // cleared so this must recompute rather than return the stale array.
    pane.rawOutput = raw;
    const after = pane.getWrapped(20);
    expect(after).not.toBe(before);
    expect(after).toEqual(before);
  });

  test("a linked status line cut at the pane width closes its link", () => {
    const sep = "─".repeat(1000);
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-claude", "/tmp/test");
    pane.hasPolled = true;
    pane.displayHeight = 20;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "⏺ Reply",
      sep,
      "❯ ",
      sep,
      `  \x1b]8;;https://example.com/pull/1\x07${"x".repeat(100)}\x1b]8;;\x07`,
      "",
    ].join("\n");

    pane.parseStatusLines(40);

    expect(pane.statusLines).toHaveLength(1);
    expect(pane.statusLines[0]!).toContain("\x1b]8;;https://example.com/pull/1\x07");
    expect(pane.statusLines[0]!.endsWith("\x1b]8;;\x07")).toBe(true);
    expect(stripAnsi(pane.statusLines[0]!).length).toBeLessThanOrEqual(40);
  });

  test("render and parseStatusLines share the same memoized wrap (Claude chrome)", () => {
    // Claude input chrome: two ─ separator lines with a status bar below. Both
    // render() and parseStatusLines() must wrap identically so the status-line
    // detection lines up with the rendered output.
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-claude", "/tmp/test");
    pane.hasPolled = true;
    pane.displayHeight = 20;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "⏺ Done with the task.",
      "",
      "────────────────────",
      "❯ ",
      "────────────────────",
      "  ⏵⏵ accept edits on · 2 background tasks",
      "",
    ].join("\n");

    const width = 60;
    pane.parseStatusLines(width);
    // Status line (below the lower separator) is surfaced for our input overlay.
    const statusJoined = pane.statusLines.map((l) => stripAnsi(l)).join("\n");
    expect(statusJoined).toContain("accept edits on");

    const rendered = pane.render(width).map((l) => stripAnsi(l)).join("\n");
    // The Claude input chrome (separators + prompt + status bar) is trimmed.
    expect(rendered).toContain("Done with the task.");
    expect(rendered).not.toContain("accept edits on");
  });

  test("PINNED-width Claude chrome: a 1000-col separator is detected on logical lines, never leaks into the narrow-pane render", () => {
    // The pinned-tmux-width scenario this whole feature targets: at width 1000
    // the input-box separators are SINGLE ~1000-col logical lines. Rendering the
    // pane at a narrow display width (80) must still (a) trim the input chrome
    // and (b) never show a row of ─ separators — which is exactly what happened
    // when chrome was detected AFTER word-wrapping (the 1000-col separator
    // exploded into ~13 rows and mis-sliced).
    const sep = "─".repeat(1000);
    const pane = new TmuxPaneComponent();
    pane.agent = makeAgent("agent-claude", "/tmp/test");
    pane.hasPolled = true;
    pane.displayHeight = 20;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "⏺ Finished a long reply that itself stays well under the pinned width.",
      "",
      sep,
      "❯ ",
      sep,
      "  ⏵⏵ accept edits on · 2 background tasks",
      "",
    ].join("\n");

    const width = 80;
    pane.parseStatusLines(width);
    // Status line surfaced (chrome), truncated to width — never wrapped.
    expect(pane.statusLines.every((l) => stripAnsi(l).length <= width)).toBe(true);
    expect(pane.statusLines.map((l) => stripAnsi(l)).join("\n")).toContain("accept edits on");

    const renderedLines = pane.render(width).map((l) => stripAnsi(l));
    const rendered = renderedLines.join("\n");
    expect(rendered).toContain("Finished a long reply");
    expect(rendered).not.toContain("accept edits on");
    // No rendered row is an all-─ separator row, and every row is within width.
    for (const line of renderedLines) {
      expect(/^─+$/.test(line.trim())).toBe(false);
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("PINNED-width codex chrome: › prompt + status bar detected on logical lines at a narrow pane", () => {
    const bigDivider = "─".repeat(1000); // codex content divider, NOT the input box
    const codexStatus = "gpt-5-codex · ~/proj · Context 42% · 3h left";
    const pane = new TmuxPaneComponent();
    // makeAgent defaults to a claude model; force a codex model so
    // metadataCliOrClaude() routes through the codex chrome detector.
    const agent = makeAgent("agent-codex", "/tmp/test");
    agent.meta.model = "codex:gpt-5-codex";
    pane.agent = agent;
    pane.hasPolled = true;
    pane.displayHeight = 20;
    pane.trimInputSeparator = true;
    pane.rawOutput = [
      "codex: produced some transcript output above the input box",
      bigDivider,
      "› ",
      codexStatus,
    ].join("\n");

    const width = 70;
    pane.parseStatusLines(width);
    expect(pane.statusLines.map((l) => stripAnsi(l)).join("\n")).toContain("Context 42%");
    expect(pane.statusLines.every((l) => stripAnsi(l).length <= width)).toBe(true);

    const renderedLines = pane.render(width).map((l) => stripAnsi(l));
    expect(renderedLines.join("\n")).toContain("transcript output above the input box");
    // The status bar (chrome) is trimmed from the transcript render.
    expect(renderedLines.join("\n")).not.toContain("Context 42%");
    for (const line of renderedLines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});

describe("RightPaneComponent scroll logic", () => {
  function makeRightPane(contentLines: number, displayHeight: number): RightPaneComponent {
    const pane = new RightPaneComponent();
    pane.displayHeight = displayHeight;
    pane.agent = makeAgent("agent-right", "/tmp/test");
    // Set promptContent directly (loaded async in real use)
    pane.promptContent = Array.from({ length: contentLines }, (_, i) => `prompt line ${i + 1}`);
    pane.setMode("INITIAL PROMPT");
    return pane;
  }

  test("scrollOffset=0 shows tail (last lines)", () => {
    const pane = makeRightPane(20, 10);
    pane.scrollOffset = 0;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // Content is "Prompt:" + "" + 20 prompt lines = 22 lines
    // available=10, start = max(0, 22-10-0) = 12 → first visible is "prompt line 11"
    expect(result[0]).toContain("prompt line 11");
  });

  test("scrollOffset clamped to maxOffset", () => {
    const pane = makeRightPane(20, 10);
    // Content is: "Prompt:" + empty line + 20 prompt lines = 22 lines
    // available = displayHeight = 10
    // maxOffset = max(0, 22 - 10) = 12
    pane.scrollOffset = 999;
    pane.render(80);

    expect(pane.scrollOffset).toBe(12);
  });

  test("content sliced from scrollOffset", () => {
    const pane = makeRightPane(20, 10);
    pane.scrollOffset = 5;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // scrollOffset=5 means 5 lines back from tail
    // content=22 lines, available=10, start = max(0, 22-10-5) = 7 → "prompt line 6"
    expect(result[0]).toContain("prompt line 6");
  });

  test("pads to displayHeight when content is short", () => {
    const pane = makeRightPane(2, 10);
    pane.scrollOffset = 0;
    const result = pane.render(80);

    expect(result.length).toBe(10);
    // "Prompt:" + "" + 2 prompt lines = 4 content lines
    expect(result[0]).toContain("Prompt:");
    expect(result[2]).toContain("prompt line 1");
    expect(result[3]).toContain("prompt line 2");
    // Remaining lines should be padding (single space for left padding)
    for (let i = 4; i < 10; i++) {
      expect(result[i]).toBe(" ");
    }
  });

  test("setMode resets scrollOffset to 0", () => {
    const pane = makeRightPane(20, 10);
    pane.scrollOffset = 5;
    pane.setMode("TREE");
    expect(pane.scrollOffset).toBe(0);
  });
});

describe("DashboardComponent dialog and action handlers", () => {
  let dashboard: DashboardComponent;
  let lastIbCall: { args: string[]; cwd: string } | null = null;
  /** Tracks messages sent via native sendMessage (tmux send-keys) */
  let sentMessages: { target: string; message: string }[] = [];

  /**
   * Set up the send spawn runner mock that tracks messages. The runner captures
   * THIS test's array instead of re-reading `sentMessages` at push time, so a
   * send that outlives its test can only append to its own recording — see
   * mockSendSpawnRunner's note at the top of the file.
   */
  function setupSendMock() {
    const recorded: { target: string; message: string }[] = [];
    sentMessages = recorded;
    setSendSpawnRunner((cmd: string[]) => {
      // Track the actual message send-keys calls (not Enter or has-session)
      if (cmd[0] === "tmux" && cmd[1] === "send-keys" && cmd.length === 7 && cmd[4] === "-l" && cmd[5] === "--") {
        // Extract target session and message
        const target = cmd[3]!;
        recorded.push({ target, message: cmd[6]! });
      }
      return makeSpawnResult();
    });
  }

  let actionTempDir: string | null = null;
  let configTempDir: string;
  // Writable repo root for send tests: sendMessage ENQUEUES to the agent's
  // flat outbox dir (`<coordinatorHome>/agents/<agent>/`). The recipient's
  // log and state writes go to the per-worktree agent dir, so send targets
  // need a real (writable) repoPath rather than a synthetic /repos/... path.
  // The coordinator home itself is pinned to configTempDir/coord-home in
  // beforeEach so the central queue stays inside the sandbox.
  let sendRepoDir: string;

  beforeEach(async () => {
    // Isolate user config — sendMessage reads `user.name` to format
    // human-driven sends. Without isolation tests pick up whatever's in the
    // developer's ~/.itsybitsy/config.json, so `[sent by user]` asserts
    // would break if user.name is set.
    configTempDir = await mkdtemp(join(tmpdir(), "dashboard-config-"));
    setUserConfigPath(join(configTempDir, "config.json"));
    sendRepoDir = await mkdtemp(join(tmpdir(), "dashboard-send-"));
    // The keyless fixtures use getCoordinatorHome() / agents / <agent>.
    // Without this isolation, dashboard sends from this test suite would
    // accumulate in the developer's real ~/.itsybitsy/agents/agent-test/
    // outbox.jsonl, then leak into the next test run when sendMessage drains
    // them inline (no live watchdog in test setup), inflating sentMessages.
    const { setCoordinatorHome } = await import("../coordinator");
    setCoordinatorHome(join(configTempDir, "coord-home"));
    // Agent seals belong to the fixture, not the developer's home directory.
    setUserHome(configTempDir);
    await Bun.write(join(configTempDir, ".itsybitsy", "machine-name"), "studio");
    await (await import("../agent-types")).ensureAgentTypesDir();
  });

  test("registry errors in repo settings surface a notice and leave failed notes available for retry", async () => {
    const repo = { path: "/repos/test", name: "test", defaultAgentType: "worker", notes: "before" };
    const registry = join(configTempDir, ".itsybitsy", "repos.json");
    const view = makeDashboard();
    view.setRepos([repo]);
    view.onUpdate([], [makeFlatRepoHeader("test", repo.path, false, false, false)], [], []);
    expect(view.agentTree.selectByRepoPath(repo.path)).toBe(true);
    view.syncSelectedAgent();
    await Bun.write(registry, "{");
    view.handleInput("\t"); // focus the default type
    view.handleInput("\x7f"); // clear type
    await waitFor(() => view.notice?.includes(registry) === true);
    expect(repo.defaultAgentType).toBe("worker");
    view.setNotice("", "info");
    view.handleInput("\t"); // focus the merge base
    view.handleInput("\t"); // focus notes
    view.infoPanel.notesEditor.setText("new draft");
    view.handleInput("\x1b[Z"); // blur notes
    await waitFor(() => view.notice?.includes(registry) === true);
    expect(repo.notes).toBe("before");
    await Bun.write(registry, JSON.stringify({ repos: [repo] }));
    view.handleInput("\t");
    view.handleInput("\x1b[Z"); // retry the same draft
    await waitFor(async () => (await Bun.file(registry).json()).repos[0].notes === "new draft");
  });

  async function setupDashboardWithAgent(state = "running") {
    dashboard = makeDashboard();
    lastIbCall = null;

    // Create temp dir for native kill/pause operations
    actionTempDir = await mkdtemp(join(tmpdir(), "dashboard-action-"));
    const agentDir = join(actionTempDir, ".itsybitsy", "agents", "agent-test");
    await mkdir(agentDir, { recursive: true });
    // Mandatory sandbox: a resumable agent carries an enabled sandbox + paths.
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
      id: "agent-test",
      tmux_session: "itsybitsy-abcdef01-agent-test",
      worktree: false,
      agentType: "manager",
      sandbox: { enabled: true, rawAllow: [], domains: [] },
      paths: { allowRead: [], allowWrite: [], deny: [] },
    }));

    setupSendMock();

    // Mock spawn runners for native kill/pause/resume.
    // - pgrep → fail (no running process)
    // - has-session BEFORE new-session → fail (no live tmux, so resume guard passes)
    // - has-session AFTER new-session → succeed (resume's verify-before-nudge check)
    // - everything else → succeed
    let newSessionSeen = false;
    const spawnResult = (stdout: string, code: number): SpawnResult => ({
      stdout: new Response(stdout).body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(code),
    } as SpawnResult);
    const noopSpawn = (cmd: string[]) => {
      // Mandatory sandbox: resume runs prepareSandbox, so answer `which
      // sandbox-exec`, the compile lint, and the git common dir.
      if (cmd[0] === "which" && cmd[1] === "sandbox-exec") return spawnResult("/usr/bin/sandbox-exec\n", 0);
      if (cmd[0] === "/usr/bin/sandbox-exec") return spawnResult("", 0);
      if (cmd.includes("--git-common-dir")) return spawnResult(".git", 0);
      if (cmd[0] === "git" && cmd.includes("rev-parse") && cmd.at(-1) === "HEAD") return spawnResult("a".repeat(40), 0);
      if (cmd[0] === "tmux" && cmd[1] === "new-session") {
        newSessionSeen = true;
        return spawnResult("", 0);
      }
      const isHasSession = cmd[0] === "tmux" && cmd.includes("has-session");
      const isPgrep = cmd.includes("pgrep");
      const code = isPgrep ? 1 : isHasSession ? (newSessionSeen ? 0 : 1) : 0;
      return spawnResult("", code);
    };
    setKillPauseSpawnRunner(noopSpawn);
    lifecycleSpawnCtx.set(noopSpawn);
    setNukeResumeSpawnRunner(noopSpawn);
    // Mock spawn runners for native diff/status and merge-check
    setDiffStatusSpawnRunner(() => makeSpawnResult());
    setMergeSpawnRunner(() => makeSpawnResult());

    const agent = makeAgent("agent-test", actionTempDir);
    agent.meta.worktree = false;
    // Mandatory sandbox: arm the in-memory agent (resume reads agent.meta) and
    // seal it so R-key resume clears the fail-closed precondition + seal-verify.
    agent.meta.sandbox = { enabled: true, rawAllow: [], domains: [] };
    agent.meta.paths = { allowRead: [], allowWrite: [], deny: [] };
    agent.meta.agentType = "manager";
    await sealAgentRecord(actionTempDir, "agent-test", agent.meta as unknown as Record<string, unknown>, agentDir);
    setAgentState(agent, state);
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    return agent;
  }

  afterEach(async () => {
    resetSendSpawnRunner();
    resetKillPauseSpawnRunner();
    lifecycleSpawnCtx.reset();
    resetNukeResumeSpawnRunner();
    resetDiffStatusSpawnRunner();
    resetMergeSpawnRunner();
    resetNewAgentSpawnRunner();
    resetUserConfigPath();
    // Reset the fixture home installed in beforeEach, including any override
    // made by individual new-agent tests, so it cannot leak into later tests.
    resetUserHome();
    const { resetCoordinatorHome } = await import("../coordinator");
    resetCoordinatorHome();
    if (actionTempDir) {
      await rm(actionTempDir, { recursive: true, force: true });
      actionTempDir = null;
    }
    await rm(configTempDir, { recursive: true, force: true });
    await rm(sendRepoDir, { recursive: true, force: true });
  });

  test("x key opens retire confirm dialog with button UI", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x");
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.prompt).toContain("Retire agent");
    expect(d.prompt).toContain("agent-test");
    expect(d.confirmLabel).toBe("Retire");
    expect(d.focusedButton).toBe("cancel");
    const rendered = stripAnsi((dashboard as any).dialogOverlay.render(80).join("\n"));
    expect(rendered).toContain("[ Cancel ]   [ Retire ]");
    expect(rendered).not.toContain("[ ]");
    expect(rendered).not.toContain("Space to toggle");
  });

  test("retire confirm dialog: Enter on Retire button executes retire", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x");
    // focusedButton defaults to "cancel", Tab to Retire, then press Enter
    dashboard.handleInput("\t");
    expect(assertDialog(dashboard.dialog, 'confirm').focusedButton).toBe("confirm");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    // Dialog should be dismissed after native retire executes
    expect(dashboard.dialog).toBeNull();
    // Agent directory should be removed by teardown
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(false);
  });

  test.each(["repo header", "coordinator row"])("reset from the %s shows cleanup warnings even when respawn fails", async entry => {
    await setupDashboardWithAgent();
    const repo = { path: actionTempDir!, name: "project" };
    const agent = makeAgent("agent-test", repo.path);
    const key = "studio/project/agent-test";
    const agentDir = join(repo.path, ".itsybitsy", "agents", agent.id);
    await Bun.write(join(repo.path, ".itsybitsy", "repo-id"), "abcdef01");
    agent.meta = {
      ...await Bun.file(join(agentDir, "meta.json")).json(),
      agentType: "repo-coordinator",
      prompt: "Coordinate work in this repository.",
      queue_key: key,
      sandbox: { enabled: false, rawAllow: [], domains: [] },
    };
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify(agent.meta));
    const leftover = join(configTempDir, "coord-home", "agents", key, "outbox.jsonl");
    await mkdir(leftover, { recursive: true });
    await Bun.write(join(configTempDir, ".itsybitsy", "repos.json"), JSON.stringify({ repos: [repo] }));
    await Bun.write(join(configTempDir, ".itsybitsy", "agent-types", "repo-coordinator.md"),
      "---\nname: repo-coordinator\nmodel: claude:opus\nsandbox: false\n---\n");
    setNewAgentCallerMetaReader(() => null);
    // The reset preflights before teardown. Fail launch after cleanup so
    // this still exercises displaying cleanup warnings alongside the error.
    setNewAgentSpawnRunner(cmd => makeSpawnResult(
      cmd[0] === "tmux" && (cmd[1] === "new-session" || cmd[1] === "has-session") ? 1 : 0,
    ));

    dashboard.setRepos([repo]);
    dashboard.setWatcher({ lastAgents: [agent], refresh: () => {}, setGroupByParent: () => {}, healthReports: new Map(), repoSync: new Map() } as any);
    dashboard.onUpdate([agent], [
      makeFlatRepoHeader(repo.name, repo.path, false, false, false),
      makeFlatAgent(agent),
    ], []);
    if (entry === "repo header") expect(dashboard.agentTree.selectByRepoPath(repo.path)).toBe(true);
    else expect(dashboard.agentTree.selectAgent(agent)).toBe(true);
    dashboard.syncSelectedAgent();
    try {
      dashboard.handleInput("R");
      await dashboard.flushPendingActions();
    } finally {
      resetNewAgentCallerMetaReader();
    }
    expect({ dialog: dashboard.dialog, notice: dashboard.notice }).toMatchObject({ dialog: { type: "cleanup-warnings" } });
    const dialog = assertDialog(dashboard.dialog, "cleanup-warnings");
    expect(dialog.text).toContain("Reset failed during respawn");
    expect(dialog.text).toContain(`could not unlink ${leftover}:`);
  });

  test.each([false, true])("reset from a repo header tears down only that repo's same-named coordinator (duplicate display names: %p)", async duplicateNames => {
    await setupDashboardWithAgent();
    const nickname = duplicateNames ? "shared" : undefined;
    const first = { path: join(actionTempDir!, "first", "project"), name: "first", nickname };
    const second = { path: join(actionTempDir!, "second", "project"), name: "second", nickname };
    await mkdir(first.path, { recursive: true });
    await mkdir(second.path, { recursive: true });

    // The registry path may have a different spelling from the watched path.
    const linkedParent = join(actionTempDir!, "linked");
    await mkdir(linkedParent);
    const linkedSecond = { ...second, path: join(linkedParent, "project") };
    await symlink(second.path, linkedSecond.path);

    async function plantCoordinator(repo: typeof first, repoId: string) {
      const repoPath = await realpath(repo.path);
      const agent = makeAgent("project", repoPath);
      agent.repoName = repo.nickname ?? repo.name;
      agent.repoRegistryName = repo.name;
      Object.assign(agent.meta, {
        agentType: "repo-coordinator",
        prompt: "Coordinate work in this repository.",
        worktree: false,
        sandbox: { enabled: false, rawAllow: [], domains: [] },
        tmux_session: `itsybitsy-${repoId}-project`,
        queue_key: `studio/${repo.name}/project`,
      });
      const metaPath = join(repoPath, ".itsybitsy", "agents", agent.id, "meta.json");
      await Bun.write(join(repoPath, ".itsybitsy", "repo-id"), repoId);
      await Bun.write(metaPath, JSON.stringify(agent.meta));
      return { agent, metaPath };
    }

    const a = await plantCoordinator(first, "a1b2c3d4");
    const b = await plantCoordinator(second, "e5f6a7b8");
    const agents = [a.agent, b.agent];
    const repos = [first, linkedSecond];
    await Bun.write(join(configTempDir, ".itsybitsy", "repos.json"), JSON.stringify({ repos }));
    dashboard.setRepos(repos);
    dashboard.setWatcher({ lastAgents: agents, refresh: () => {}, setGroupByParent: () => {}, healthReports: new Map(), repoSync: new Map() } as any);
    dashboard.onUpdate(agents, [
      makeFlatRepoHeader(a.agent.repoName, first.path, false, false, false, first.name),
      makeFlatAgent(a.agent),
      makeFlatRepoHeader(b.agent.repoName, linkedSecond.path, false, false, false, linkedSecond.name),
      makeFlatAgent(b.agent),
    ], []);
    expect(dashboard.agentTree.selectByRepoPath(linkedSecond.path)).toBe(true);
    dashboard.syncSelectedAgent();

    const kills: string[] = [];
    setNukeResumeSpawnRunner(cmd => {
      if (cmd[1] === "list-sessions") {
        return makeSpawnResult(0, agents.map(agent => agent.meta.tmux_session).join("\n"));
      }
      if (cmd[1] === "kill-session") kills.push(cmd[cmd.indexOf("-t") + 1]!);
      return makeSpawnResult();
    });
    setNewAgentSpawnRunner(() => makeSpawnResult(1)); // Stop the reset at respawn.
    setNewAgentCallerMetaReader(() => null);
    try {
      dashboard.handleInput("R");
      await dashboard.flushPendingActions();
    } finally {
      resetNewAgentCallerMetaReader();
    }
    expect(dashboard.notice).toContain("Reset failed during respawn");
    expect(await Bun.file(a.metaPath).json()).toEqual(a.agent.meta);
    expect(kills).toEqual([`=${b.agent.meta.tmux_session}:`]);
    const archive = join(b.agent.repoPath, ".itsybitsy", "archive");
    const entries = await readdir(archive);
    expect(entries).toHaveLength(1);
    expect(await Bun.file(join(archive, entries[0]!, "meta.json")).json()).toEqual(b.agent.meta);
  });

  test("cleanup warnings wait for a send draft opened while teardown runs", async () => {
    await setupDashboardWithAgent();
    const departing = dashboard.agentTree.selectedAgent!;
    const recipient = makeAgent("agent-recipient", sendRepoDir);
    dashboard.onUpdate([departing, recipient], [makeFlatAgent(departing), makeFlatAgent(recipient)], []);
    expect(dashboard.agentTree.selectAgent(departing)).toBe(true);
    dashboard.syncSelectedAgent();

    const leftover = join(configTempDir, "coord-home", "agents", departing.id, "outbox.jsonl");
    await mkdir(leftover, { recursive: true });
    const teardownStarted = Promise.withResolvers<void>();
    const finishProbe = Promise.withResolvers<number>();
    lifecycleSpawnCtx.set(cmd => {
      if (cmd[0] === "tmux" && cmd[1] === "has-session") {
        teardownStarted.resolve();
        return { ...makeSpawnResult(1), exited: finishProbe.promise };
      }
      return makeSpawnResult();
    });

    dashboard.handleInput("!");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await teardownStarted.promise;
    try {
      expect(dashboard.agentTree.selectAgent(recipient)).toBe(true);
      dashboard.syncSelectedAgent();
      dashboard.handleInput("s");
      const draft = assertDialog(dashboard.dialog, "textarea");
      for (const ch of "message in progress") dashboard.handleInput(ch);
      finishProbe.resolve(1);
      await dashboard.flushPendingActions();

      expect(dashboard.dialog).toBe(draft);
      expect(draft.buffer.getText()).toBe("message in progress");
      dashboard.handleInput("\x1b");
      await Promise.resolve();
      const warnings = assertDialog(dashboard.dialog, "cleanup-warnings");
      expect(warnings.text).toContain(`could not unlink ${leftover}:`);
    } finally {
      finishProbe.resolve(1);
    }
  });

  test.each([["x", "Retired"], ["m", "Merged"], ["!", "Nuked"]])("%s shows complete, scrollable cleanup warnings at 80 columns", async (key, summary) => {
    await setupDashboardWithAgent();
    if (key === "m") {
      await mkdir(join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "repo"), { recursive: true });
    }
    const dir = join(configTempDir, "coord-home", "agents", "agent-test");
    const paths = ["outbox.jsonl", "claude-rate-limits.json"].map(name => join(dir, name));
    for (const path of paths) await mkdir(path, { recursive: true });

    dashboard.handleInput(key);
    await dashboard.flushPendingActions();
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    const dialog = assertDialog(dashboard.dialog, "cleanup-warnings");

    const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 10, configurable: true });
    try {
      const render = () => ((dashboard as any).dialogOverlay.render(80) as string[])
        .slice(1, -2).map(row => stripAnsi(row).slice(3, -1).trimEnd());
      const rows = render();
      expect(rows[0]).toContain(summary);
      expect(paths.some(path => !rows.join("").includes(`could not unlink ${path}:`))).toBe(true);
      let stabilized = false;
      // Each additional wrapped row consumes at least one character or newline.
      for (let presses = 0; presses < dialog.text.length; presses++) {
        const offset = dialog.offset;
        dashboard.handleInput("j");
        const viewport = render();
        if (dialog.offset === offset) {
          stabilized = true;
          break;
        }
        rows.push(viewport.at(-1)!);
      }
      expect(stabilized).toBe(true);
      expect(dialog.offset).toBeGreaterThan(0);
      const text = rows.join("");
      for (const path of paths) expect(text).toContain(`could not unlink ${path}:`);
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
    } finally {
      if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
      else Reflect.deleteProperty(process.stdout, "rows");
    }
  });

  test("retire confirm dialog: Enter on default Cancel dismisses", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x");
    expect(assertDialog(dashboard.dialog, 'confirm').focusedButton).toBe("cancel");
    dashboard.handleInput("\r");
    expect(dashboard.dialog).toBeNull();
    expect(lastIbCall).toBeNull();
  });

  test("retire confirm dialog: Tab cycles between buttons", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x");
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.focusedButton).toBe("cancel");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("confirm");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("cancel");
  });

  test("retire confirm dialog: Escape cancels", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x");
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    expect(lastIbCall).toBeNull();
  });

  test("! key opens nuke confirm dialog", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("!");
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.prompt).toContain("FORCE KILL");
    expect(d.confirmLabel).toBe("Nuke");
  });

  test("nuke confirm: Enter on Nuke button executes native nuke", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("!");
    // focusedButton defaults to "cancel", Tab to Nuke, then press Enter
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    // Dialog should be dismissed after native nuke executes
    expect(dashboard.dialog).toBeNull();
    // Agent directory should be removed by native nuke teardown
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(false);
  });

  test("! key with no agent selected opens nuke-all confirm dialog", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ name: "test-repo", path: "/repos/test" }]);
    // No agents — so no agent is selected
    dashboard.onUpdate([], [], []);
    dashboard.handleInput("!");
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.prompt).toContain("NUKE ALL");
    expect(d.confirmLabel).toBe("Nuke All");
    expect(d.focusedButton).toBe("cancel");
  });

  test("nuke-all confirm executes native nuke-all", async () => {
    dashboard = makeDashboard();
    lastIbCall = null;

    // Create temp dir with agent for nukeAllAgents to find
    actionTempDir = await mkdtemp(join(tmpdir(), "dashboard-nukeall-"));
    const agentDir = join(actionTempDir, ".itsybitsy", "agents", "agent-one");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
      id: "agent-one",
      tmux_session: "itsybitsy-abcdef01-agent-one",
    }));

    const noopSpawn = (cmd: string[]) => ({
      stdout: new Response("").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(cmd.includes("pgrep") || cmd.includes("list-sessions") ? 1 : 0),
    } as SpawnResult);
    lifecycleSpawnCtx.set(noopSpawn);
    setNukeResumeSpawnRunner(noopSpawn);

    dashboard.setRepos([{ name: "test-repo", path: actionTempDir }]);
    dashboard.onUpdate([], [], []);
    dashboard.handleInput("!");
    // focusedButton is "cancel", Tab to move to confirm, then Enter
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    // Agent directory should be removed by native nuke-all
    expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(false);
  });

  test("! key with no agent and multiple repos shows repo picker", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([
      { name: "repo-a", path: "/repos/a" },
      { name: "repo-b", path: "/repos/b" },
    ]);
    dashboard.onUpdate([], [], []);
    dashboard.handleInput("!");
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'select').prompt).toContain("Nuke ALL");
  });

  test("R key resumes stopped agents", async () => {
    await setupDashboardWithAgent("stopped");
    dashboard.handleInput("R");
    await dashboard.flushPendingActions();
    // Native resume creates resume.sh and logs to agent.log
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    const log = await Bun.file(join(agentDir, "agent.log")).text();
    expect(log).toContain("Agent resumed");
  });

  test("R key on a running agent attempts resume (defers refusal to liveness check)", async () => {
    await setupDashboardWithAgent("running");
    dashboard.handleInput("R");
    // The state gate was removed — handleResume no longer blocks a "running"
    // agent. It shows an immediate "Resuming…" notice synchronously, then
    // defers the actual refusal decision to resumeAgent()'s tmux-liveness
    // check. (This fixture mocks has-session→fail, so the resume proceeds.)
    expect(dashboard.notice).toContain("Resuming");
    await dashboard.flushPendingActions();
    // Resume proceeded: native resume logs to agent.log.
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    const log = await Bun.file(join(agentDir, "agent.log")).text();
    expect(log).toContain("Agent resumed");
  });

  test("P key opens pause confirm dialog for running agents", async () => {
    await setupDashboardWithAgent("running");
    dashboard.handleInput("P");
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.prompt).toContain("Pause agent");
    expect(d.confirmLabel).toBe("Pause");
    expect(d.focusedButton).toBe("cancel");
  });

  test("P key pause confirm executes pause command", async () => {
    await setupDashboardWithAgent("running");
    dashboard.handleInput("P");
    // Tab to confirm, then Enter
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    // Dialog should be dismissed after native pause executes
    expect(dashboard.dialog).toBeNull();
    // Agent directory should be preserved (pause does NOT remove it)
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(true);
    // Agent.log should contain "Agent paused"
    const log = await Bun.file(join(agentDir, "agent.log")).text();
    expect(log).toContain("Agent paused");
  });

  test("P key works for waiting agents", async () => {
    await setupDashboardWithAgent("waiting");
    dashboard.handleInput("P");
    expect(dashboard.dialog).not.toBeNull();
    expect(dashboard.dialog!.type).toBe("confirm");
  });

  test("P key does not pause stopped agents", async () => {
    await setupDashboardWithAgent("stopped");
    dashboard.handleInput("P");
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).not.toBeNull();
  });

  test("P key pauses complete agents", async () => {
    await setupDashboardWithAgent("complete");
    dashboard.handleInput("P");
    expect(dashboard.dialog).not.toBeNull();
    expect(dashboard.dialog!.type).toBe("confirm");
  });

  test("r key opens reassign fuzzy select dialog", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("r");
    expect(assertDialog(dashboard.dialog, 'fuzzy').prompt).toContain("Reassign");
  });

  test("reassign fuzzy: shows '(No parent - make root)' as first option", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, 'fuzzy');
    expect(d.allItems[0]).toBe("(No parent - make root)");
  });

  test("reassign fuzzy: selecting 'No parent' clears manager in meta.json", async () => {
    await setupDashboardWithAgent();
    // Write initial manager value
    const metaPath = join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "meta.json");
    const meta = await Bun.file(metaPath).json();
    meta.manager = "agent-old";
    await Bun.write(metaPath, JSON.stringify(meta));

    dashboard.handleInput("r");
    // First item is already selected (index 0 = No parent), press Enter
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    const updated = await Bun.file(metaPath).json();
    expect(updated.manager).toBeNull();
  });

  test("reassign fuzzy: selecting a manager updates meta.json", async () => {
    // Set up with multiple agents in a temp dir so meta.json exists
    dashboard = makeDashboard();
    actionTempDir = await mkdtemp(join(tmpdir(), "dashboard-reassign-"));
    const agentsDir = join(actionTempDir, ".itsybitsy", "agents");
    await mkdir(join(agentsDir, "agent-test"), { recursive: true });
    await mkdir(join(agentsDir, "agent-manager"), { recursive: true });
    await Bun.write(join(agentsDir, "agent-test", "meta.json"), JSON.stringify({
      id: "agent-test", tmux_session: "itsybitsy-abcdef01-agent-test", manager: "",
    }));
    await Bun.write(join(agentsDir, "agent-manager", "meta.json"), JSON.stringify({
      id: "agent-manager", tmux_session: "tmux-agent-manager",
    }));
    // Mock send runner to prevent real tmux calls
    setSendSpawnRunner((cmd: string[]) => ({
      stdout: new Response("").body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(cmd.includes("has-session") ? 1 : 0),
    } as SpawnResult));

    const agent1 = makeAgent("agent-test", actionTempDir);
    setAgentState(agent1, "running");
    const agent2 = makeAgent("agent-manager", actionTempDir);
    setAgentState(agent2, "running");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
      makeFlatAgent(agent2),
    ];
    dashboard.onUpdate([agent1, agent2], flatList, []);

    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, 'fuzzy');
    expect(d.allItems).toContain("agent-manager");
    // Move down to agent-manager (index 1) and select — use arrow key, not j (which is a search char in fuzzy)
    dashboard.handleInput("\x1b[B");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    const updated = await Bun.file(join(agentsDir, "agent-test", "meta.json")).json();
    expect(updated.manager).toBe("agent-manager");
  });

  test("reassign fuzzy: excludes self and workers from candidates", () => {
    dashboard = makeDashboard();

    const agent1 = makeAgent("agent-test", "/repos/test");
    setAgentState(agent1, "running");
    const worker = makeAgent("agent-worker", "/repos/test");
    setAgentState(worker, "running");
    worker.meta.worker = true;
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
      makeFlatAgent(worker),
    ];
    dashboard.onUpdate([agent1, worker], flatList, []);

    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, 'fuzzy');
    expect(d.allItems).not.toContain("agent-test");  // self excluded
    expect(d.allItems).not.toContain("agent-worker");  // worker excluded
    expect(d.allItems).toEqual(["(No parent - make root)"]);
  });

  test("reassign fuzzy: excludes descendants to prevent circular dependency", () => {
    dashboard = makeDashboard();

    const parent = makeAgent("agent-parent", "/repos/test");
    setAgentState(parent, "running");
    const child = makeAgent("agent-child", "/repos/test");
    setAgentState(child, "running");
    child.meta.manager = "agent-parent";
    const grandchild = makeAgent("agent-grandchild", "/repos/test");
    setAgentState(grandchild, "running");
    grandchild.meta.manager = "agent-child";
    // Build tree
    parent.children = [child];
    child.children = [grandchild];
    const sibling = makeAgent("agent-sibling", "/repos/test");
    setAgentState(sibling, "running");
    const flatList: FlatEntry[] = [
      makeFlatAgent(parent),
      makeFlatAgent(child, { depth: 1, connector: "├── " }),
      makeFlatAgent(grandchild, { depth: 2, connector: "│   └── " }),
      makeFlatAgent(sibling),
    ];
    dashboard.onUpdate([parent, child, grandchild, sibling], flatList, []);

    // Select parent and reassign
    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, 'fuzzy');
    // Should not include child or grandchild (descendants of parent)
    expect(d.allItems).not.toContain("agent-child");
    expect(d.allItems).not.toContain("agent-grandchild");
    // Should include sibling
    expect(d.allItems).toContain("agent-sibling");
    expect(d.allItems).toContain("(No parent - make root)");
  });

  test("reassign fuzzy: excludes agents from other repos", () => {
    dashboard = makeDashboard();

    const agent1 = makeAgent("agent-test", "/repos/test");
    setAgentState(agent1, "running");
    const otherRepo = makeAgent("agent-other", "/repos/other");
    setAgentState(otherRepo, "running");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
      makeFlatAgent(otherRepo),
    ];
    dashboard.onUpdate([agent1, otherRepo], flatList, []);

    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, 'fuzzy');
    expect(d.allItems).not.toContain("agent-other");
  });

  test("s key opens send textarea dialog", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    expect(assertDialog(dashboard.dialog, 'textarea').prompt).toContain("Send message");
  });

  test("send textarea: typing, backspace, and submitting", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    for (const ch of "hellx") dashboard.handleInput(ch);
    dashboard.handleInput("\x7f"); // backspace
    for (const ch of "o") dashboard.handleInput(ch);
    expect(assertDialog(dashboard.dialog, 'textarea').buffer.getText()).toBe("hello");
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]!.message).toBe("[sent by user]: hello");
  });

  test("send textarea: Schedule keeps the draft on Escape and queues the selected delay on Enter", async () => {
    const { readOutbox, agentOutboxDir } = await import("../outbox");
    const agent = await setupDashboardWithAgent("waiting");
    const render = () => stripAnsi((dashboard as any).dialogOverlay.render(80).join("\n"));
    dashboard.handleInput("s");
    for (const key of "check again") dashboard.handleInput(key);
    for (let i = 0; i < 3; i++) dashboard.handleInput("\t");
    expect(render()).toMatch(/\[ Schedule \]\s+\[ Send Esc \]/);
    dashboard.handleInput("\r");
    expect(render()).toContain("▶ in 1 min");
    dashboard.handleInput("\x1b");
    expect(render()).not.toContain("in 1 min");
    expect(assertDialog(dashboard.dialog, "textarea").buffer.getText()).toBe("check again");
    expect(await readOutbox(agentOutboxDir(agent))).toEqual([]);
    dashboard.handleInput("\r");
    dashboard.handleInput("\x1b[B");
    expect(render()).toContain("▶ in 5 min");
    const before = Date.now();
    dashboard.handleInput("\r");
    dashboard.handleInput("\r"); // cannot re-submit while the queue write is pending
    await dashboard.flushPendingActions();
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).toContain("Scheduled for agent-test in 5 min");
    expect(sentMessages).toEqual([]);
    const queue = await readOutbox(agentOutboxDir(agent));
    expect(queue).toHaveLength(1);
    expect(queue[0]!.message).toBe("check again");
    expect(queue[0]!.deliverAtMs!).toBeGreaterThanOrEqual(before + 300_000);
    expect(queue[0]!.deliverAtMs!).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  test("scheduled messages: cycle, select by due time, edit, reschedule, cancel and confirm deletion", async () => {
    const { enqueueOutbox, agentOutboxDir, readOutbox } = await import("../outbox");
    const agent = await setupDashboardWithAgent("waiting");
    const dir = agentOutboxDir(agent);
    const later = Date.now() + 3_600_000;
    const pending = { raw: false, fromAgent: "", deliverAtMs: later };
    const second = await enqueueOutbox(dir, { ...pending, message: "later" });
    const first = await enqueueOutbox(dir, { ...pending, message: "earlier", deliverAtMs: later - 60_000 });
    await dashboard.refreshScheduledMessages();
    expect(dashboard.agentTree.scheduledAgentKeys.has(dashboard.agentTree.agentKey(agent))).toBe(true);
    expect(dashboard.currentMode).toBe("AGENT LOG");
    dashboard.handleInput("n");
    expect(dashboard.currentMode).toBe("SCHEDULED MESSAGES");
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe("AGENT LOG");
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe("INITIAL PROMPT");
    dashboard.handleInput("n");
    dashboard.handleInput("n");
    expect(dashboard.currentMode).toBe("SCHEDULED MESSAGES");
    expect(dashboard.focus).toBe("right-pane");
    const rendered = () => stripAnsi(dashboard.rightPane.render(55).join("\n"));
    expect(rendered()).toMatch(/earlier[\s\S]*later/);
    dashboard.handleInput("j");
    dashboard.handleInput("\r");
    const edit = assertDialog(dashboard.dialog, "textarea");
    expect(edit.buffer.getText()).toBe("later");
    dashboard.handleInput("!");
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    expect(dashboard.dialog).toBeNull();
    expect(await readOutbox(dir)).toEqual([{ ...second, message: "later!" }, first]);
    dashboard.handleInput("k");
    dashboard.handleInput("\r");
    expect(assertDialog(dashboard.dialog, "textarea").buffer.getText()).toBe("earlier");
    dashboard.handleInput("\x1b[Z"); // backwards to Schedule
    dashboard.handleInput("\r");
    const before = Date.now();
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    const changed = (await readOutbox(dir))[1]!;
    expect(changed.id).toBe(first.id);
    expect(changed.deliverAtMs!).toBeGreaterThanOrEqual(before + 60_000);
    expect(changed.deliverAtMs!).toBeLessThanOrEqual(Date.now() + 60_000);
    dashboard.handleInput("\x1b[3~");
    expect(assertDialog(dashboard.dialog, "confirm").focusedButton).toBe("cancel");
    dashboard.handleInput("\r");
    expect(await readOutbox(dir)).toHaveLength(2);
    for (const key of ["\x1b[3~", "\x7f"]) {
      dashboard.handleInput(key);
      expect(assertDialog(dashboard.dialog, "confirm").confirmLabel).toBe("Delete");
      dashboard.handleInput("\t");
      dashboard.handleInput("\r");
      await dashboard.flushPendingActions();
      if (key === "\x1b[3~") expect((await readOutbox(dir)).map(m => m.id)).toEqual([second.id]);
    }
    expect(await readOutbox(dir)).toEqual([]);
    expect(dashboard.agentTree.scheduledAgentKeys.size).toBe(0);
    expect(rendered()).toContain("No scheduled messages");
    expect(sentMessages).toEqual([]);
    dashboard.handleInput("n");
    expect(dashboard.currentMode).toBe("WATCHDOG LOG");
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe("AGENT LOG");
  });

  test("scheduled messages: refresh follows the selected id and stale dialogs cannot touch its replacement", async () => {
    const { enqueueOutbox, agentOutboxDir, readOutbox, rewriteOutboxRemoving } = await import("../outbox");
    const agent = await setupDashboardWithAgent();
    const dir = agentOutboxDir(agent);
    const pending = { raw: false, fromAgent: "", deliverAtMs: Date.now() + 60_000 };
    const first = await enqueueOutbox(dir, { ...pending, message: "first" });
    const second = await enqueueOutbox(dir, { ...pending, message: "second" });
    const third = await enqueueOutbox(dir, { ...pending, message: "third" });
    await dashboard.refreshScheduledMessages();
    dashboard.handleInput("n");
    dashboard.handleInput("j");
    await rewriteOutboxRemoving(dir, new Set([first.id]));
    await dashboard.refreshScheduledMessages();
    dashboard.handleInput("\r");
    const edit = assertDialog(dashboard.dialog, "textarea");
    expect(edit.buffer.getText()).toBe("second");
    await rewriteOutboxRemoving(dir, new Set([second.id]));
    await dashboard.refreshScheduledMessages();
    edit.onSubmit("edited");
    await dashboard.flushPendingActions();
    expect(dashboard.notice).toContain("already sent");
    expect(await readOutbox(dir)).toEqual([third]);
    dashboard.handleInput("\x1b");
    dashboard.handleInput("\x1b");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("scheduled messages: editing a file path prompts before saving and cancellation preserves the draft", async () => {
    const { enqueueOutbox, agentOutboxDir, readOutbox } = await import("../outbox");
    const agent = await setupDashboardWithAgent();
    const dir = agentOutboxDir(agent);
    const original = await enqueueOutbox(dir, { message: "/compact", fromAgent: "", raw: false, deliverAtMs: Date.now() + 60_000 });
    const folder = await mkdtemp(join(process.cwd(), ".test-scheduled-"));
    const restore = useAttachmentTemp(folder);
    try {
      const file = join(folder, "doc.txt");
      await Bun.write(file, "attachment");
      await dashboard.refreshScheduledMessages();
      dashboard.jumpToMode("WATCHDOG LOG");
      dashboard.handleInput("p");
      dashboard.handleInput("\r");
      const edit = assertDialog(dashboard.dialog, "textarea");
      edit.buffer.clear();
      for (const ch of file) dashboard.handleInput(ch);
      edit.onSubmit(edit.buffer.getText());
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      dashboard.handleInput("\x1b");
      await dashboard.flushPendingActions();
      expect(dashboard.dialog).toBe(edit);
      expect(edit.buffer.getText()).toBe(file);
      expect(await readOutbox(dir)).toEqual([original]);
      edit.onSubmit(edit.buffer.getText());
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      await assertDialog(dashboard.dialog, "multi-select").onSubmit([0]);
      await dashboard.flushPendingActions();
      const [saved] = await readOutbox(dir);
      expect(saved!.message).toContain(folder + "/itsybitsy-attachments-");
      expect(saved!.message).not.toContain(file);
      expect(saved!.noPassthrough).toBe(true);
      expect(saved!.deliverAtMs).toBe(original.deliverAtMs);
      expect(dashboard.dialog).toBeNull();
      dashboard.handleInput("\r");
      assertDialog(dashboard.dialog, "textarea").onSubmit("/compact");
      await dashboard.flushPendingActions();
      const [command] = await readOutbox(dir);
      expect(command!.message).toBe("/compact");
      expect(command!.noPassthrough).not.toBe(true);
      dashboard.handleInput("\r");
      const live = file + ", please review";
      assertDialog(dashboard.dialog, "textarea").onSubmit(live);
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      await assertDialog(dashboard.dialog, "multi-select").onSubmit([]);
      await dashboard.flushPendingActions();
      expect((await readOutbox(dir))[0]).toMatchObject({ message: live, noPassthrough: true });
      dashboard.handleInput("\r");
      assertDialog(dashboard.dialog, "textarea").onSubmit(live, 5);
      await dashboard.flushPendingActions();
      const [rescheduled] = await readOutbox(dir);
      expect(rescheduled!.noPassthrough).toBe(true);
      expect(rescheduled!.deliverAtMs!).toBeGreaterThan(original.deliverAtMs!);
      await rm(file);
      dashboard.handleInput("\r");
      assertDialog(dashboard.dialog, "textarea").onSubmit(live + " when ready");
      await dashboard.flushPendingActions();
      expect((await readOutbox(dir))[0]).toMatchObject({ message: live + " when ready", noPassthrough: true });
    } finally {
      restore();
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("repo coordinator panes survive refreshes, use the coordinator log and target its approvals", async () => {
    const coord = _makeAgent({ id: "app", repoPath: sendRepoDir, repoName: "app" });
    coord.meta.agentType = "repo-coordinator";
    coord.meta.worktree = false;
    const worker = makeAgent("worker", sendRepoDir);
    const dir = runtimeNames.agentDir(sendRepoDir, coord.id);
    await Bun.write(join(dir, "meta.json"), JSON.stringify(coord.meta));
    await Bun.write(join(dir, "agent.log"), '[2026-12-28 16:00:01] [PermissionRequest] Tool denied: Bash("make")');
    await Bun.write(join(dir, "prompt.txt"), "Coordinator instructions");
    await Bun.write(join(dir, "watchdog.log"), "Coordinator watchdog");
    await Bun.write(join(dir, "sandbox-proxy.log"), "Coordinator proxy");
    const approve = spyOn(agentPermissions, "approveDenials").mockResolvedValue({ ok: true, exitCode: 0, stdout: "", stderr: "" });
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      dashboard = makeDashboard();
      const detected = [coord, worker];
      dashboard.watcher = {
        lastDetectedAgents: detected, lastLiveTmuxSessions: new Set(), lastTmuxPanePids: new Map(),
        healthReports: new Map(), repoSync: new Map(), refresh: () => {},
      } as unknown as DashboardComponent["watcher"];
      const refresh = () => dashboard.onUpdate(detected, [makeFlatRepoHeader("app", sendRepoDir), makeFlatAgent(worker)], []);
      const screen = () => withTerminalSize(160, 30, () => stripAnsi(dashboard.render(160).join("\n")));
      refresh();
      dashboard.agentTree.selectByRepoPath(sendRepoDir);
      dashboard.syncSelectedAgent();
      expect(dashboard.currentMode).toBe("REPO");
      for (const [mode, text] of [["AGENT LOG", "Tool denied"], ["INITIAL PROMPT", "Coordinator instructions"], ["DENIALS", "Bash(make)"]] as const) {
        dashboard.handleInput("p");
        refresh();
        expect(dashboard.currentMode).toBe(mode);
        await waitFor(() => screen().includes(text));
      }
      expect(dashboard.selectedAgent).toBeNull();
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.denialsFocused).toBe(true);
      dashboard.handleInput(";");
      expect(dashboard.rightPane.repoCoordinatorView.scrollBack).toBe(0);
      dashboard.handleInput(" ");
      expect(dashboard.rightPane.denials.selectedFor(localDenialsKey(coord))).toHaveLength(1);

      // R can replace the conversation at exactly the same path. Even a
      // matching denial must be selected again for the new session.
      const replacement = { ...coord, meta: { ...coord.meta, session_id: crypto.randomUUID() } };
      detected[0] = replacement;
      await Bun.write(join(dir, "meta.json"), JSON.stringify(replacement.meta));
      await Bun.write(join(dir, "prompt.txt"), "Replacement prompt");
      dashboard.syncSelectedAgent();
      expect(dashboard.rightPane.denialsContent).toBeNull();
      expect(dashboard.rightPane.agentLogContent).toBeNull();
      await waitFor(() => !dashboard.rightPane.denialsLoading && dashboard.rightPane.promptContent !== null);
      expect(dashboard.rightPane.promptContent).toContain("Replacement prompt");
      dashboard.handleInput("\r");
      expect(dashboard.dialog).toBeNull();
      dashboard.handleInput(" ");
      dashboard.handleInput("\r");
      const confirm = assertDialog(dashboard.dialog, "confirm");
      expect(confirm.prompt).toContain("Approve for app");
      confirm.onYes();
      await dashboard.flushPendingActions();
      expect(approve).toHaveBeenCalledWith(replacement, [{ kind: "tool", pattern: "Bash(make)" }],
        [{ kind: "tool", tool: "Bash", invoked: "Bash", command: "make" }]);
      dashboard.handleInput("p");
      expect(dashboard.currentMode).toBe("TREE");
      dashboard.handleInput("p");
      await waitFor(() => screen().includes("Coordinator proxy"));
      dashboard.handleInput("p");
      await waitFor(() => screen().includes("Coordinator watchdog"));
      dashboard.handleInput("p");
      expect(dashboard.currentMode).toBe("REPO");
      dashboard.jumpToMode("DENIALS");
      dashboard.focusManager.setFocus("agent-tree");
      dashboard.handleInput("j");
      expect(dashboard.selectedAgent?.id).toBe(worker.id);
      expect(dashboard.currentMode).toBe("AGENT LOG");
      expect(dashboard.rightPane.denialsContent).toBeNull();
    } finally {
      approve.mockRestore();
      tmuxPollerSpawnCtx.reset();
    }
  });

  test("scheduled messages: both coordinator views support editing the correct queue", async () => {
    const { enqueueOutbox, agentOutboxDir } = await import("../outbox");
    const { getCoordinatorHome } = await import("../coordinator");
    const coord = _makeAgent({ id: "app", repoPath: sendRepoDir, repoName: "app" });
    coord.meta.agentType = "repo-coordinator";
    const pending = { raw: false, fromAgent: "", deliverAtMs: Date.now() + 60_000 };
    await enqueueOutbox(getCoordinatorHome(), { ...pending, message: "system reminder" });
    await enqueueOutbox(agentOutboxDir(coord), { ...pending, message: "repo reminder" });
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      dashboard = makeDashboard();
      dashboard.watcher = {
        lastDetectedAgents: [coord], lastLiveTmuxSessions: new Set(), lastTmuxPanePids: new Map(),
        healthReports: new Map(), repoSync: new Map(), refresh: () => {},
      } as unknown as DashboardComponent["watcher"];
      dashboard.onUpdate([coord], [makeFlatSystemCoordinator(), makeFlatRepoHeader("app", sendRepoDir)], []);
      await dashboard.refreshScheduledMessages();
      dashboard.handleInput("n");
      expect(dashboard.coordinatorViewMode).toBe("SCHEDULED MESSAGES");
      dashboard.handleInput("\r");
      expect(assertDialog(dashboard.dialog, "textarea").buffer.getText()).toBe("system reminder");
      dashboard.handleInput("\x1b");
      dashboard.handleInput("p");
      expect(dashboard.coordinatorViewMode).toBe("TMUX");
      dashboard.agentTree.selectByRepoPath(sendRepoDir);
      dashboard.syncSelectedAgent();
      expect(dashboard.currentMode).toBe("REPO");
      dashboard.handleInput("p");
      dashboard.syncSelectedAgent();
      expect(dashboard.currentMode).toBe("SCHEDULED MESSAGES");
      dashboard.handleInput("\r");
      expect(assertDialog(dashboard.dialog, "textarea").buffer.getText()).toBe("repo reminder");
      dashboard.handleInput("\x1b");
      dashboard.handleInput("n");
      expect(dashboard.currentMode).toBe("REPO");
    } finally {
      tmuxPollerSpawnCtx.reset();
    }
  });

  test("send textarea: Tab cycles forward through text → cancel → send → schedule → esc → target → text", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.focusedButton).toBe("text");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("cancel");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("send");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("schedule");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("esc");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("target");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("text");
  });

  test("send textarea: Shift+Tab cycles backward through text → target → esc → schedule → send → cancel → text", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.focusedButton).toBe("text");
    // Legacy Shift+Tab sequence
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("target");
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("esc");
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("schedule");
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("send");
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("cancel");
    dashboard.handleInput("\x1b[Z");
    expect(d.focusedButton).toBe("text");
  });

  test("send textarea: Kitty protocol Shift+Tab cycles backward", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.focusedButton).toBe("text");
    // Kitty protocol Shift+Tab: CSI 9;2u (tab=9, shift modifier=2)
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("target");
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("esc");
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("schedule");
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("send");
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("cancel");
    dashboard.handleInput("\x1b[9;2u");
    expect(d.focusedButton).toBe("text");
  });

  test("send textarea: Enter on [ Send Esc ] button closes dialog and invokes onSendEsc", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.onSendEsc).toBeDefined();

    // Replace onSendEsc with a test spy that doesn't go through tmux
    let invoked = false;
    d.onSendEsc = () => { invoked = true; dashboard.closeDialog(); };

    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("esc");
    dashboard.handleInput("\r");
    expect(invoked).toBe(true);
    expect(dashboard.dialog).toBeNull();
  });

  test("send textarea: the To: field starts on this agent, closed", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    expect(assertDialog(dashboard.dialog, 'textarea').target).toEqual({ choice: "agent", open: false, highlighted: 0 });
  });

  test("send textarea: Ctrl+A cycles the To: choice and wraps", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    const choices: string[] = [];
    for (let i = 0; i < 4; i++) {
      dashboard.handleInput("\x01"); // Ctrl+A
      choices.push(d.target!.choice);
    }
    expect(choices).toEqual(["all", "local", "remote", "agent"]);
  });

  test("send textarea: Ctrl+A works from any focus position", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    // Start in text focus
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.focusedButton).toBe("text");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("all");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("cancel");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("local");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("send");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("remote");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("esc");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("agent");
    dashboard.handleInput("\t");
    expect(d.focusedButton).toBe("target");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("all");
    expect(d.buffer.getText()).toBe("");
    expect(dashboard.dialog).toBe(d);
  });

  test("send textarea: the all-agents choice sends to all active non-archived agents", async () => {
    dashboard = makeDashboard();
    setupSendMock();

    const agent1 = makeAgent("agent-a", sendRepoDir);
    agent1.state = "running";
    const agent2 = makeAgent("agent-b", sendRepoDir);
    agent2.state = "running";
    const agent3 = makeAgent("agent-c", sendRepoDir);
    agent3.archived = true; // should be skipped
    const agent4 = makeAgent("agent-d", sendRepoDir);
    agent4.meta.tmux_session = ""; // no tmux session, should be skipped
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
      makeFlatAgent(agent2),
      makeFlatAgent(agent3),
      makeFlatAgent(agent4),
    ];
    dashboard.onUpdate([agent1, agent2, agent3, agent4], flatList, []);

    dashboard.handleInput("s");
    dashboard.handleInput("\x01"); // Ctrl+A: To: all agents
    expect(assertDialog(dashboard.dialog, 'textarea').target!.choice).toBe("all");
    for (const ch of "hi") dashboard.handleInput(ch);
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    // Should have sent to agent-a and agent-b only (agent-c archived, agent-d no tmux)
    expect(sentMessages.length).toBe(2);
    expect(sentMessages[0]!.message).toBe("[sent by user]: hi");
    expect(sentMessages[1]!.message).toBe("[sent by user]: hi");
  });

  test("send textarea: the this-agent choice sends to selected agent only", async () => {
    dashboard = makeDashboard();
    setupSendMock();

    const agent1 = makeAgent("agent-a", sendRepoDir);
    agent1.state = "running";
    const agent2 = makeAgent("agent-b", sendRepoDir);
    agent2.state = "running";
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
      makeFlatAgent(agent2),
    ];
    dashboard.onUpdate([agent1, agent2], flatList, []);

    dashboard.handleInput("s");
    expect(assertDialog(dashboard.dialog, 'textarea').target!.choice).toBe("agent");
    for (const ch of "hi") dashboard.handleInput(ch);
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]!.message).toBe("[sent by user]: hi");
  });

  test("send textarea: the To: choice is reflected in dialog", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    const overlay = () => ((dashboard as any).dialogOverlay.render(80) as string[]).map(stripAnsi);
    // The To: line replaces the old [ALL] line, above the text.
    expect(overlay()[1]!).toContain("To: this agent ▾");
    expect(overlay().join("\n")).not.toContain("[ALL]");
    dashboard.handleInput("\x01");
    expect(d.target!.choice).toBe("all");
    expect(overlay()[1]!).toContain("To: all agents ▾");
    // Dialog prompt remains the same (title unchanged)
    expect(d.prompt).toContain("Send message");
  });

  test("send textarea: the open To: list is drawn under the field, and a frozen dialog draws it closed", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("s");
    const d = assertDialog(dashboard.dialog, 'textarea');
    const content = (width: number) => ((dashboard as any).dialogOverlay.render(width) as string[]).slice(1, -1).map(row => stripAnsi(row).slice(3, -1).trimEnd());
    for (const ch of "hi") dashboard.handleInput(ch);
    dashboard.handleInput("\x1b[Z"); // To: field
    dashboard.handleInput("\r"); // open
    dashboard.handleInput("j");
    expect(content(80).slice(0, 6)).toEqual([
      "To: this agent ▾",
      "    ✓ this agent",
      "  >   all agents",
      "      local agents",
      "      remote agents",
      "hi",
    ]);
    // Narrow: the field's rows are cut to the box.
    const narrow = (dashboard as any).dialogOverlay.render(20) as string[];
    expect(narrow.slice(1, 6).map(row => visibleWidth(row))).toEqual([20, 20, 20, 20, 20]);
    // 16 columns inside the box.
    expect(content(20).slice(0, 5)).toEqual(["To: this agent ▾", "    ✓ this agent", "  >   all agents", "      local agen", "      remote age"]);
    // Enter commits; the list closes and the text follows the field again.
    dashboard.handleInput("\r");
    expect(content(80).slice(0, 2)).toEqual(["To: all agents ▾", "hi"]);
    // A list left open while a send is in flight is drawn closed.
    d.target!.open = true;
    d.inFlight = true;
    expect(content(80).slice(0, 2)).toEqual(["To: all agents ▾", "hi"]);
    d.inFlight = false;
  });

  test("send textarea: a choice committed from the open list is what Send uses", async () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agent1 = makeAgent("agent-a", sendRepoDir);
    agent1.state = "running";
    const agent2 = makeAgent("agent-b", sendRepoDir);
    agent2.state = "running";
    dashboard.onUpdate([agent1, agent2], [makeFlatAgent(agent1), makeFlatAgent(agent2)], []);

    dashboard.handleInput("s");
    for (const ch of "hi") dashboard.handleInput(ch);
    dashboard.handleInput("\x1b[Z"); // To: field
    dashboard.handleInput(" ");  // open
    dashboard.handleInput("j");  // all agents
    dashboard.handleInput("\r"); // commit
    expect(assertDialog(dashboard.dialog, 'textarea').target!.choice).toBe("all");
    dashboard.handleInput("\t"); // text
    dashboard.handleInput("\t"); // cancel
    dashboard.handleInput("\t"); // send
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    expect(sentMessages.length).toBe(2);
  });

  test("send textarea: answer question dialog does NOT have the To: field", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    agent.state = "running";
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const question = { id: "q1", agent: "agent-test", question: "What?", timestamp: "2026-03-05T00:00:00Z", status: "pending" as const, repoPath: "/repos/test" };
    dashboard.onUpdate([agent], flatList, [question]);
    dashboard.jumpToMode("QUESTIONS");
    dashboard.handleInput("\r"); // Enter to answer
    const d = assertDialog(dashboard.dialog, 'textarea');
    expect(d.target).toBeUndefined();
  });

  test("m key runs merge-check then shows confirm", async () => {
    await setupDashboardWithAgent();
    // Create worktree dir so mergeCheckAgent passes that check
    await mkdir(join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "repo"), { recursive: true });
    dashboard.handleInput("m");
    await dashboard.flushPendingActions();
    expect(assertDialog(dashboard.dialog, 'confirm').prompt).toContain("Merge agent-test");
    const dialog = assertDialog(dashboard.dialog, "confirm");
    expect(dialog.focusedButton).toBe("cancel");
    expect(dialog.checkbox).toEqual({ label: "Keep agent after merge", checked: false });
    const overlay = (dashboard as any).dialogOverlay;
    expect(stripAnsi(overlay.render(80).join("\n"))).toContain("[ ] Keep agent after merge");
    expect(stripAnsi(overlay.render(80).join("\n"))).toContain("Space to toggle");
    dashboard.handleInput("\x1b[Z");
    expect(dialog.focusedButton).toBe("checkbox");
    expect(overlay.render(80).join("\n")).toContain("\x1b[7m[ ] Keep agent after merge");
    dashboard.handleInput(" ");
    expect(stripAnsi(overlay.render(80).join("\n"))).toContain("[x] Keep agent after merge");
    dashboard.handleInput("\x1b");
    dashboard.handleInput("m");
    await dashboard.flushPendingActions();
    expect(assertDialog(dashboard.dialog, "confirm").checkbox?.checked).toBe(false);
  });

  for (const keep of [false, true]) {
    test(`merge confirmation ${keep ? "keeps the agent when checked" : "closes the agent by default"}`, async () => {
      await setupDashboardWithAgent();
      const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
      await mkdir(join(agentDir, "repo"), { recursive: true });
      const commands: string[][] = [];
      setMergeSpawnRunner((cmd: string[]) => {
        commands.push(cmd);
        if (cmd.includes("log") && cmd.includes("--oneline")) return makeSpawnResult(0, "abc123 Agent change\n");
        if (cmd.includes("rev-parse") && cmd.includes("HEAD")) return makeSpawnResult(0, "a".repeat(40) + "\n");
        return makeSpawnResult();
      });
      dashboard.handleInput("m");
      await dashboard.flushPendingActions();
      if (keep) {
        dashboard.handleInput("\x1b[Z");
        dashboard.handleInput(" ");
        dashboard.handleInput("\x1b[Z");
      } else {
        dashboard.handleInput("\t");
      }
      dashboard.handleInput("\r");
      await dashboard.flushPendingActions();
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.notice).toBe(keep
        ? "agent-test kept running: merge complete"
        : "Merged agent-test");
      expect(commands.some(cmd => cmd.includes("merge"))).toBe(true);
      expect(commands.some(cmd => cmd.includes("kill-session"))).toBe(!keep);
      expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(keep);
    });
  }

  for (const keep of [false, true]) {
    test(`a ${keep ? "--keep" : "closing"} merge finishes while automatic push is pending`, async () => {
      const agent = await setupDashboardWithAgent();
      const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
      await mkdir(join(agentDir, "repo"), { recursive: true });
      await Bun.write(join(configTempDir, "config.json"), JSON.stringify({ merge: { pushAfterMerge: true } }));
      setSandboxedProcessOverride(() => false);
      const watchLog = join(configTempDir, "watch.log");
      setWatchLogPath(watchLog);
      const pushExit = Promise.withResolvers<number>();
      const commands: string[][] = [];
      setMergeSpawnRunner((cmd: string[]) => {
        commands.push(cmd);
        if (cmd.includes("--show-current") || cmd.includes("symbolic-ref")) return makeSpawnResult(0, "main");
        if (cmd.includes("remote") && cmd.includes("-v")) return makeSpawnResult(0, "origin\t/remotes/origin.git (fetch)\norigin\t/remotes/origin.git (push)");
        if (cmd.includes("push")) {
          const failure = makeSpawnResult(1, "", "To /remotes/origin.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to '/remotes/origin.git'\nhint: Updates were rejected because the remote contains work that you do not");
          return { ...failure, exited: pushExit.promise };
        }
        if (cmd.includes("log") && cmd.includes("--oneline")) return makeSpawnResult(0, "abc123 Agent change\n");
        if (cmd.includes("rev-parse") && cmd.includes("HEAD")) return makeSpawnResult(0, "a".repeat(40) + "\n");
        return makeSpawnResult();
      });
      try {
        dashboard.handleInput("m");
        await dashboard.flushPendingActions();
        if (keep) {
          dashboard.handleInput("\x1b[Z");
          dashboard.handleInput(" ");
          dashboard.handleInput("\x1b[Z");
        } else {
          dashboard.handleInput("\t");
        }
        dashboard.handleInput("\r");
        const success = keep ? "agent-test kept running: merge complete" : "Merged agent-test";
        let actionFinished = false;
        void dashboard.flushPendingActions().then(() => { actionFinished = true; });
        await waitFor(() => actionFinished, { message: "local merge action to finish while push is pending" });
        expect(dashboard.notice).toBe(success);
        await waitFor(() => commands.some(cmd => cmd[3] === "push"), { message: "automatic git push" });
        expect(dashboard.dialog).toBeNull();
        expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(keep);
        expect(dashboard.errors).toEqual([]);

        pushExit.resolve(1);
        await waitFor(() => dashboard.errors.length === 1, { message: "automatic push failure" });
        const label = `${agent.repoRegistryName}/agent-test`;
        const recovery = `Merged ${label} · push failed. Run \`ib push ${agent.repoRegistryName}\` to push it to every remote.`;
        const notice = `${recovery} · origin: ! [rejected]        main -> main (fetch first) · error: failed to push some refs to '/remotes/origin.git'`;
        expect(dashboard.notice).toBe(notice);
        expect(dashboard.render(240)[0]).toContain(`${RED}${recovery}`);
        expect(dashboard.errors.map(stripAnsi)[0]).toEndWith(notice);
        expect(dashboard.dialog).toBeNull();
        const log = await Bun.file(watchLog).text();
        expect(log).toContain(`[merge] Automatic push after merging ${label} (${agent.repoPath}) failed: ✗ origin: To /remotes/origin.git`);
        expect(log).toContain("hint: Updates were rejected");
        expect(log).toContain(`Run \`ib push ${agent.repoRegistryName}\` to push it to every remote.`);
      } finally {
        pushExit.resolve(1);
        resetWatchLogPath();
        setSandboxedProcessOverride(null);
      }
    });
  }

  for (const rejects of [false, true]) {
    test(`an immediately ${rejects ? "rejected" : "failed"} push preserves merge success and cleanup warnings`, async () => {
      const agent = await setupDashboardWithAgent();
      await mkdir(join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "repo"), { recursive: true });
      const watchLog = join(configTempDir, "watch.log");
      setWatchLogPath(watchLog);
      const mergeCanReturn = Promise.withResolvers<void>();
      const reason = rejects ? "could not start git push" : "origin: push rejected";
      const warning = "Could not remove the archived agent directory";
      const merge = spyOn(ibCommands, "mergeAgent").mockImplementation(async (_agent, _cwd, options) => {
        const onBackgroundPush = options?.onBackgroundPush;
        expect(onBackgroundPush).toBeFunction();
        const push = rejects
          ? Promise.reject(new Error(reason))
          : Promise.resolve({ report: `✗ ${reason}`, failure: reason });
        onBackgroundPush!(push);
        await mergeCanReturn.promise;
        return { ok: true, exitCode: 0, stdout: "Closed agent: agent-test", stderr: warning };
      });
      const notices = spyOn(dashboard, "setNotice");
      try {
        dashboard.handleInput("m");
        await dashboard.flushPendingActions();
        dashboard.handleInput("\t");
        dashboard.handleInput("\r");
        expect(merge).toHaveBeenCalledTimes(1);
        // Let the job settle before the local merge result reaches the dashboard.
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(dashboard.errors).toEqual([]);
        mergeCanReturn.resolve();
        await dashboard.flushPendingActions();
        const success = "Merged agent-test";
        const failure = `Merged ${agent.repoRegistryName}/agent-test · push failed. Run \`ib push ${agent.repoRegistryName}\` to push it to every remote. · ${reason}`;
        expect(notices.mock.calls.slice(-2)).toEqual([[success, "info"], [failure, "error"]]);
        expect(dashboard.notice).toBe(failure);
        expect(dashboard.errors.map(stripAnsi)[0]).toEndWith(failure);
        expect(assertDialog(dashboard.dialog, "cleanup-warnings").text).toBe(`${success}\n\n${warning}`);
        expect(await Bun.file(watchLog).text()).toContain(reason);
      } finally {
        mergeCanReturn.resolve();
        merge.mockRestore();
        notices.mockRestore();
        resetWatchLogPath();
      }
    });
  }

  for (const throws of [false, true]) {
    test(`a fast push failure preserves a ${throws ? "thrown" : "reported"} post-merge cleanup failure`, async () => {
      const agent = await setupDashboardWithAgent();
      await mkdir(join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "repo"), { recursive: true });
      setWatchLogPath(join(configTempDir, "watch.log"));
      const cleanupFailure = "Merge completed, but sealed-record cleanup failed";
      const pushFailure = "origin: push rejected";
      const merge = spyOn(ibCommands, "mergeAgent").mockImplementation(async (_agent, _cwd, options) => {
        options!.onBackgroundPush!(Promise.resolve({ report: `✗ ${pushFailure}`, failure: pushFailure }));
        if (throws) throw new Error(cleanupFailure);
        return { ok: false, exitCode: 1, stdout: "", stderr: cleanupFailure };
      });
      try {
        dashboard.handleInput("m");
        await dashboard.flushPendingActions();
        dashboard.handleInput("\t");
        dashboard.handleInput("\r");
        await dashboard.flushPendingActions();
        const label = `${agent.repoRegistryName}/agent-test`;
        const cleanupError = `${label} · Merge failed: ${cleanupFailure}`;
        const pushError = `Merged ${label} · push failed. Run \`ib push ${agent.repoRegistryName}\` to push it to every remote. · ${pushFailure}`;
        expect(dashboard.notice).toBe(pushError);
        expect(dashboard.errors.map(stripAnsi)).toEqual([
          expect.stringContaining(cleanupError),
          expect.stringContaining(pushError),
        ]);
      } finally {
        merge.mockRestore();
        resetWatchLogPath();
      }
    });
  }

  test("keep merge with no new commits reports nothing to merge", async () => {
    await setupDashboardWithAgent();
    const agentDir = join(actionTempDir!, ".itsybitsy", "agents", "agent-test");
    await mkdir(join(agentDir, "repo"), { recursive: true });
    dashboard.handleInput("m");
    await dashboard.flushPendingActions();
    dashboard.handleInput("\x1b[Z");
    dashboard.handleInput(" ");
    dashboard.handleInput("\x1b[Z");
    dashboard.handleInput("\r");
    await dashboard.flushPendingActions();
    expect(dashboard.notice).toBe("agent-test kept running: nothing to merge");
    expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(true);
  });

  test("merge: merge-check failure shows error message", async () => {
    await setupDashboardWithAgent();
    // Create worktree dir so mergeCheckAgent passes that check
    await mkdir(join(actionTempDir!, ".itsybitsy", "agents", "agent-test", "repo"), { recursive: true });
    // Mock mergeSpawnRunner to return dirty status
    setMergeSpawnRunner((cmd: string[]) => {
      if (cmd.includes("--porcelain")) {
        return makeSpawnResult(0, "M dirty-file.ts\n");
      }
      return makeSpawnResult();
    });
    dashboard.handleInput("m");
    await dashboard.flushPendingActions();
    expect(dashboard.notice).toContain("Merge-check failed");
  });

  test("dialog intercepts all input when active", async () => {
    await setupDashboardWithAgent();
    dashboard.handleInput("x"); // opens confirm
    // Navigation keys should not change selection
    dashboard.handleInput("j");
    expect(dashboard.dialog).not.toBeNull(); // dialog still open
    expect(dashboard.dialog!.type).toBe("confirm");
  });

  test("no dialog without selected agent", () => {
    dashboard = makeDashboard();
    // No agents loaded, so no agent selected
    dashboard.handleInput("x");
    expect(dashboard.dialog).toBeNull();
  });

  test("a key with single repo skips repo select, goes straight to form", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);
    lastIbCall = null;

    dashboard.handleInput("a");
    // Should be new-agent-form dialog, not select dialog (repo)
    expect(assertDialog(dashboard.dialog, 'new-agent-form').repoName).toBe("only-repo");
  });

  test("a key with multiple repos and no selection uses first repo", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([
      { path: "/repos/one", name: "repo-one" },
      { path: "/repos/two", name: "repo-two" },
    ]);
    lastIbCall = null;

    dashboard.handleInput("a");
    expect(assertDialog(dashboard.dialog, 'new-agent-form').repoName).toBe("repo-one");
  });

  test("new-agent form: Tab cycles focus through all fields", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    expect(d.focused).toBe("name");

    dashboard.handleInput("\t"); // Tab to agentType
    expect(d.focused).toBe("agentType");

    dashboard.handleInput("\t"); // Tab to prompt
    expect(d.focused).toBe("prompt");

    dashboard.handleInput("\t"); // Tab to cancel (create skipped — prompt empty)
    expect(d.focused).toBe("cancel");

    dashboard.handleInput("\t"); // Tab wraps to name (create skipped — prompt empty)
    expect(d.focused).toBe("name");

    // Type something in prompt to enable create
    dashboard.handleInput("\t"); // agentType
    dashboard.handleInput("\t"); // prompt
    for (const ch of "hello") dashboard.handleInput(ch);
    dashboard.handleInput("\t"); // cancel
    expect(d.focused).toBe("cancel");
    dashboard.handleInput("\t"); // create (now reachable)
    expect(d.focused).toBe("create");
  });

  test("new-agent form: Shift+Tab cycles focus backwards", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    expect(d.focused).toBe("name");

    // Shift+Tab should go to cancel (create skipped — prompt empty)
    dashboard.handleInput("\x1b[Z"); // Shift+Tab escape sequence
    expect(d.focused).toBe("cancel");

    dashboard.handleInput("\x1b[Z");
    expect(d.focused).toBe("prompt");
  });

  test("new-agent form: Agent type cycles with Space and Enter", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    dashboard.handleInput("\t"); // focus agentType
    expect(d.focused).toBe("agentType");
    expect(d.agentType).toBe("manager");

    // Cycling should walk through availableTypes in order and wrap.
    const types = d.availableTypes;
    expect(types.length).toBeGreaterThan(0);
    expect(types).toContain("manager");
    const managerIdx = types.indexOf("manager");

    // Space cycles forward once
    dashboard.handleInput(" ");
    expect(d.agentType).toBe(types[(managerIdx + 1) % types.length]!);

    // Enter cycles forward again
    dashboard.handleInput("\r");
    expect(d.agentType).toBe(types[(managerIdx + 2) % types.length]!);

    // Cycle all the way back to manager
    for (let i = 0; i < types.length - 2; i++) {
      dashboard.handleInput(" ");
    }
    expect(d.agentType).toBe("manager");
  });

  test("new-agent form: Kitty protocol Shift+Space cycles agent type backwards", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    dashboard.handleInput("\t"); // focus agentType
    expect(d.focused).toBe("agentType");
    expect(d.agentType).toBe("manager");

    const types = d.availableTypes;
    expect(types.length).toBeGreaterThan(1);
    const managerIdx = types.indexOf("manager");
    // Kitty protocol Shift+Space: CSI 32;2u (space=32, shift modifier=2)
    const shiftSpace = "\x1b[32;2u";

    // Shift+Space steps backward once, wrapping to the end when at index 0
    dashboard.handleInput(shiftSpace);
    expect(d.agentType).toBe(types[(managerIdx - 1 + types.length) % types.length]!);
    expect(d.focused).toBe("agentType");

    // Space then Shift+Space is a round trip
    dashboard.handleInput(" ");
    expect(d.agentType).toBe("manager");
    dashboard.handleInput(" ");
    expect(d.agentType).toBe(types[(managerIdx + 1) % types.length]!);
    dashboard.handleInput(shiftSpace);
    expect(d.agentType).toBe("manager");

    // A full backward lap returns to manager
    for (let i = 0; i < types.length; i++) {
      dashboard.handleInput(shiftSpace);
    }
    expect(d.agentType).toBe("manager");
  });

  test("new-agent form: negotiates text-key reporting and restores it after Type loses focus", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);
    let flags = 7; // WatchTerminal's initial Kitty flags
    const keyboard = new TypePickerKeyboard({
      kittyProtocolActive: true,
      write(sequence) {
        const match = sequence.match(/^\x1b\[=(\d+);([23])u$/)!;
        flags = match[2] === "2" ? flags | Number(match[1]) : flags & ~Number(match[1]);
      },
    }, () => dashboard.dialog?.type === "new-agent-form" && dashboard.dialog.focused === "agentType");
    const input = (data: string) => keyboard.handleInput(data, data => dashboard.handleInput(data));
    input("a");
    expect(flags).toBe(7);
    const d = assertDialog(dashboard.dialog, "new-agent-form");
    input("\t");
    expect(flags).toBe(31);
    d.agentType = d.availableTypes[0]!;
    // A terminal sends plain text unless report-all-keys is enabled.
    input(flags & 8 ? "\x1b[32;2;32u" : " ");
    expect(d.agentType).toBe(d.availableTypes.at(-1)!);
    input("\x1b[32;2:3u"); // release must not cycle a second time
    expect(d.agentType).toBe(d.availableTypes.at(-1)!);
    input("\x1b[32;1;32u"); // encoded plain Space still cycles forward
    expect(d.agentType).toBe(d.availableTypes[0]!);
    input("\x1b[9u"); // Tab to Prompt
    expect(d.focused).toBe("prompt");
    expect(flags).toBe(7);
    // Input may already be queued in the previous reporting mode.
    input("\x1b[97:65;2;65u");
    input("\x1b[32;2;32u");
    input("normal text");
    expect(d.buffer.getText()).toBe("A normal text");
    input("\x1b[9;2u"); // Shift+Tab back to Type
    expect(flags).toBe(31);
    input("\x1b[27u"); // Escape closes the form and restores reporting
    expect(dashboard.dialog).toBeNull();
    expect(flags).toBe(7);
  });

  test("new-agent form: Left/Right cycle without Kitty support", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);
    const writes: string[] = [];
    const keyboard = new TypePickerKeyboard({ kittyProtocolActive: false, write: data => { writes.push(data); } },
      () => dashboard.dialog?.type === "new-agent-form" && dashboard.dialog.focused === "agentType");
    const input = (data: string) => keyboard.handleInput(data, data => dashboard.handleInput(data));
    input("a");
    input("\t");
    const d = assertDialog(dashboard.dialog, "new-agent-form");
    d.agentType = d.availableTypes[0]!;
    input("\x1b[D");
    expect(d.agentType).toBe(d.availableTypes.at(-1)!);
    input("\x1b[C");
    expect(d.agentType).toBe(d.availableTypes[0]!);
    expect(d.focused).toBe("agentType");
    expect(writes).toEqual([]);
  });

  // Relies on the form's Type cycle for the embedded spawnable types being
  // [manager, worker, repo-coordinator] (repo-coordinator is always last in the
  // form), so a single Space press from the default focus advances the
  // selection from manager to worker. Isolates the home directory (via
  // setUserHome) so the cycle reads only the embedded layer files
  // (developer-customized ~/.itsybitsy/agent-types/ would otherwise inject
  // extra spawnable types between manager and worker).
  test("new-agent form: cycling from manager to worker creates agent with worker meta field", async () => {
    const newAgentTempDir = await mkdtemp(join(tmpdir(), "ib-na-test-"));
    await mkdir(join(newAgentTempDir, ".itsybitsy"), { recursive: true });
    await Bun.write(join(newAgentTempDir, ".itsybitsy", "repo-id"), "abcd1234\n");
    setUserConfigPath(join(newAgentTempDir, "config.json"));
    await Bun.write(join(newAgentTempDir, "config.json"), JSON.stringify({ model: "claude:sonnet" }));

    const tempHome = await mkdtemp(join(tmpdir(), "ib-na-home-"));
    setUserHome(tempHome);
    // Populate the temp home with embedded defaults so the form's Type cycle is
    // exactly [manager, worker, repo-coordinator] (system-coordinator / _all /
    // _non_coordinator are filtered out as spawnable: false).
    await (await import("../agent-types")).ensureAgentTypesDir();

    const spawnCalls: string[] = [];
    const mockSpawn = (cmd: string[]): SpawnResult => {
      const cmdStr = cmd.join(" ");
      spawnCalls.push(cmdStr);
      const makeResult = (s: string, c: number) => ({
        stdout: new ReadableStream({ start(ctrl) { ctrl.enqueue(new TextEncoder().encode(s)); ctrl.close(); } }),
        stderr: new ReadableStream({ start(ctrl) { ctrl.close(); } }),
        exited: Promise.resolve(c),
      });
      if (cmdStr.includes("tmux has-session")) {
        const afterNew = spawnCalls.some(c => c.includes("tmux new-session"));
        return makeResult("", afterNew ? 0 : 1);
      }
      if (cmdStr.includes("tmux start-server")) return makeResult("", 0);
      if (cmdStr.includes("tmux new-session")) return makeResult("", 0);
      if (cmdStr.includes("worktree add")) {
        const repoIdx = cmd.indexOf("add") + 1;
        if (repoIdx > 0 && repoIdx < cmd.length) require("fs").mkdirSync(cmd[repoIdx]!, { recursive: true });
        return makeResult("", 0);
      }
      if (cmdStr.includes("--git-common-dir --git-dir --show-toplevel")) return makeResult(`.git\n.git\n${newAgentTempDir}`, 0);
      if (cmdStr.includes("--git-common-dir") || cmdStr.includes("--git-dir")) return makeResult(".git", 0);
      if (cmdStr.includes("--show-toplevel")) return makeResult(newAgentTempDir, 0);
      if (cmdStr.includes("which gh")) return makeResult("", 1);
      if (cmd[cmd.length-1] === "remote") return makeResult("", 0);
      if (cmdStr.includes("capture-pane")) return makeResult("Claude Code v1.0", 0);
      return makeResult("", 0);
    };
    setNewAgentSpawnRunner(mockSpawn);
    setNewAgentCallerMetaReader(() => null);
    lifecycleSpawnCtx.set(mockSpawn);

    dashboard = makeDashboard();
    dashboard.setRepos([{ path: newAgentTempDir, name: "only-repo" }]);

    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    expect(form.availableTypes).toEqual(["manager", "worker", "repo-coordinator"]);
    dashboard.handleInput("\t");
    dashboard.handleInput(" "); // manager → worker
    expect(form.agentType).toBe("worker");
    dashboard.handleInput("\t");
    for (const ch of "do stuff") dashboard.handleInput(ch);
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");

    await dashboard.flushPendingActions();

    // Find the created agent's meta.json
    const agentsDir = join(newAgentTempDir, ".itsybitsy", "agents");
    const { readdir: rd } = await import("fs/promises");
    const entries = await rd(agentsDir, { withFileTypes: true });
    const agentDirs = entries.filter(e => e.isDirectory());
    expect(agentDirs.length).toBe(1);
    const meta = await Bun.file(join(agentsDir, agentDirs[0]!.name, "meta.json")).json();
    expect(meta.worker).toBe(true);
    expect(meta.prompt).toBe("do stuff");

    resetNewAgentSpawnRunner();
    lifecycleSpawnCtx.reset();
    resetUserConfigPath();
    resetUserHome();
    await rm(newAgentTempDir, { recursive: true, force: true });
    await rm(tempHome, { recursive: true, force: true });
  });

  test("new-agent form: repo-coordinator is last in the Type cycle even when custom types sort after it", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "ib-na-order-home-"));
    setUserHome(tempHome);
    try {
      const { ensureAgentTypesDir, listSpawnableTypeNamesSync } = await import("../agent-types");
      await ensureAgentTypesDir();
      // Both names sort after "repo-coordinator" alphabetically.
      const typesDir = join(tempHome, ".itsybitsy", "agent-types");
      await Bun.write(join(typesDir, "researcher.md"), "---\nname: researcher\ndescription: r\ncanSpawnChildren: false\n---\nbody");
      await Bun.write(join(typesDir, "zeta.md"), "---\nname: zeta\ndescription: z\ncanSpawnChildren: false\n---\nbody");

      // The shared list stays alphabetical (ib list-types and the info panel use it)...
      expect(listSpawnableTypeNamesSync()).toEqual(["manager", "repo-coordinator", "researcher", "worker", "zeta"]);

      // ...but the new-agent form puts the per-repo coordinator last.
      dashboard = makeDashboard();
      dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);
      dashboard.handleInput("a");
      const form = assertDialog(dashboard.dialog, "new-agent-form");
      expect(form.availableTypes).toEqual(["manager", "researcher", "worker", "zeta", "repo-coordinator"]);
      expect(form.agentType).toBe("manager");
    } finally {
      resetUserHome();
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  test("new-agent form: Name field passes --name flag", async () => {
    const newAgentTempDir = await mkdtemp(join(tmpdir(), "ib-na-test-"));
    await mkdir(join(newAgentTempDir, ".itsybitsy"), { recursive: true });
    await Bun.write(join(newAgentTempDir, ".itsybitsy", "repo-id"), "abcd1234\n");
    setUserConfigPath(join(newAgentTempDir, "config.json"));
    await Bun.write(join(newAgentTempDir, "config.json"), JSON.stringify({ model: "claude:sonnet" }));

    // Isolate from the developer's real ~/.itsybitsy/ so the agent-type layer
    // files (and any `model:` they declare) come from embedded defaults rather
    // than the host install. Without this, the spawn would read the user's
    // possibly-stale ~/.itsybitsy/agent-types/_all.md and a bare-name `model:`
    // there would be rejected by parseModel (D1/D5).
    const tempHome = await mkdtemp(join(tmpdir(), "ib-na-home-"));
    setUserHome(tempHome);
    await (await import("../agent-types")).ensureAgentTypesDir();

    const spawnCalls: string[] = [];
    const mockSpawn = (cmd: string[]): SpawnResult => {
      const cmdStr = cmd.join(" ");
      spawnCalls.push(cmdStr);
      const makeResult = (s: string, c: number) => ({
        stdout: new ReadableStream({ start(ctrl) { ctrl.enqueue(new TextEncoder().encode(s)); ctrl.close(); } }),
        stderr: new ReadableStream({ start(ctrl) { ctrl.close(); } }),
        exited: Promise.resolve(c),
      });
      if (cmdStr.includes("tmux has-session")) {
        const afterNew = spawnCalls.some(c => c.includes("tmux new-session"));
        return makeResult("", afterNew ? 0 : 1);
      }
      if (cmdStr.includes("tmux start-server")) return makeResult("", 0);
      if (cmdStr.includes("tmux new-session")) return makeResult("", 0);
      if (cmdStr.includes("worktree add")) {
        const repoIdx = cmd.indexOf("add") + 1;
        if (repoIdx > 0 && repoIdx < cmd.length) require("fs").mkdirSync(cmd[repoIdx]!, { recursive: true });
        return makeResult("", 0);
      }
      if (cmdStr.includes("--git-common-dir --git-dir --show-toplevel")) return makeResult(`.git\n.git\n${newAgentTempDir}`, 0);
      if (cmdStr.includes("--git-common-dir") || cmdStr.includes("--git-dir")) return makeResult(".git", 0);
      if (cmdStr.includes("--show-toplevel")) return makeResult(newAgentTempDir, 0);
      if (cmdStr.includes("which gh")) return makeResult("", 1);
      if (cmd[cmd.length-1] === "remote") return makeResult("", 0);
      if (cmdStr.includes("capture-pane")) return makeResult("Claude Code v1.0", 0);
      return makeResult("", 0);
    };
    setNewAgentSpawnRunner(mockSpawn);
    setNewAgentCallerMetaReader(() => null);
    lifecycleSpawnCtx.set(mockSpawn);

    dashboard = makeDashboard();
    dashboard.setRepos([{ path: newAgentTempDir, name: "only-repo" }]);

    dashboard.handleInput("a");
    for (const ch of "my-agent") dashboard.handleInput(ch);
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    for (const ch of "do stuff") dashboard.handleInput(ch);
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");

    await dashboard.flushPendingActions();

    const meta = await Bun.file(join(newAgentTempDir, ".itsybitsy", "agents", "my-agent", "meta.json")).json();
    expect(meta.id).toBe("my-agent");
    expect(meta.prompt).toBe("do stuff");

    resetNewAgentSpawnRunner();
    lifecycleSpawnCtx.reset();
    resetUserConfigPath();
    resetUserHome();
    await rm(newAgentTempDir, { recursive: true, force: true });
    await rm(tempHome, { recursive: true, force: true });
  });

  // SPEC §17.1 Favorites tab: an agent made from the Favorites tab becomes a
  // favorite (and is persisted); one made from the Agents or Teams tab does not,
  // and neither does a coordinator (it has no Agents-tree row).
  for (const [tabKey, tab, agentType, expectFavorite] of [
    ["3", "favorites", "manager", true],
    ["1", "agents", "manager", false],
    ["2", "teams", "manager", false],
    ["3", "favorites", "repo-coordinator", false],
  ] as const) {
    test(`new-agent form: a ${agentType} made from the ${tab} tab ${expectFavorite ? "is" : "is not"} a favorite`, async () => {
      const newAgentTempDir = await mkdtemp(join(tmpdir(), "ib-na-fav-"));
      await mkdir(join(newAgentTempDir, ".itsybitsy"), { recursive: true });
      await Bun.write(join(newAgentTempDir, ".itsybitsy", "repo-id"), "abcd1234\n");
      setUserConfigPath(join(newAgentTempDir, "config.json"));
      await Bun.write(join(newAgentTempDir, "config.json"), JSON.stringify({ model: "claude:sonnet" }));

      const tempHome = await mkdtemp(join(tmpdir(), "ib-na-fav-home-"));
      setUserHome(tempHome);
      await (await import("../agent-types")).ensureAgentTypesDir();

      const spawnCalls: string[] = [];
      const mockSpawn = (cmd: string[]): SpawnResult => {
        const cmdStr = cmd.join(" ");
        spawnCalls.push(cmdStr);
        const makeResult = (s: string, c: number) => ({
          stdout: new ReadableStream({ start(ctrl) { ctrl.enqueue(new TextEncoder().encode(s)); ctrl.close(); } }),
          stderr: new ReadableStream({ start(ctrl) { ctrl.close(); } }),
          exited: Promise.resolve(c),
        });
        // The kernel sandbox is on by default: answer its preflight (`which
        // sandbox-exec` + the profile compile lint) so the spawn succeeds.
        if (cmd[0] === "which" && cmd[1] === "sandbox-exec") return makeResult("/usr/bin/sandbox-exec\n", 0);
        if (cmd[0] === "/usr/bin/sandbox-exec") return makeResult("", 0);
        if (cmdStr.includes("tmux has-session")) {
          const afterNew = spawnCalls.some(c => c.includes("tmux new-session"));
          return makeResult("", afterNew ? 0 : 1);
        }
        if (cmdStr.includes("tmux start-server")) return makeResult("", 0);
        if (cmdStr.includes("tmux new-session")) return makeResult("", 0);
        if (cmdStr.includes("worktree add")) {
          const repoIdx = cmd.indexOf("add") + 1;
          if (repoIdx > 0 && repoIdx < cmd.length) require("fs").mkdirSync(cmd[repoIdx]!, { recursive: true });
          return makeResult("", 0);
        }
        if (cmdStr.includes("--git-common-dir --git-dir --show-toplevel")) return makeResult(`.git\n.git\n${newAgentTempDir}`, 0);
        if (cmdStr.includes("--git-common-dir") || cmdStr.includes("--git-dir")) return makeResult(".git", 0);
        if (cmdStr.includes("--show-toplevel")) return makeResult(newAgentTempDir, 0);
        if (cmdStr.includes("which gh")) return makeResult("", 1);
        if (cmd[cmd.length-1] === "remote") return makeResult("", 0);
        if (cmdStr.includes("capture-pane")) return makeResult("Claude Code v1.0", 0);
        return makeResult("", 0);
      };
      setNewAgentSpawnRunner(mockSpawn);
      setNewAgentCallerMetaReader(() => null);
      lifecycleSpawnCtx.set(mockSpawn);

      try {
        dashboard = makeDashboard();
        dashboard.setMachineName("studio");
        dashboard.setRepos([{ path: newAgentTempDir, name: "only-repo" }]);

        dashboard.handleInput(tabKey);
        expect(dashboard.sidebarMode).toBe(tab);
        dashboard.handleInput("a");
        assertDialog(dashboard.dialog, "new-agent-form").agentType = agentType;
        // Name left blank: the id is generated, so the favorite must be the id
        // newAgent returned, not anything typed in the form.
        dashboard.handleInput("\t");
        dashboard.handleInput("\t");
        for (const ch of "do stuff") dashboard.handleInput(ch);
        dashboard.handleInput("\t");
        dashboard.handleInput("\t");
        dashboard.handleInput("\r");

        await dashboard.flushPendingActions();

        const agentsDir = join(newAgentTempDir, ".itsybitsy", "agents");
        const { readdir: rd } = await import("fs/promises");
        const agentDirs = (await rd(agentsDir, { withFileTypes: true })).filter(e => e.isDirectory());
        expect(agentDirs.length).toBe(1);
        const meta = await Bun.file(join(agentsDir, agentDirs[0]!.name, "meta.json")).json();
        expect(meta.agentType).toBe(agentType);
        // meta.json is written before the late spawn steps — only the notice
        // shows that newAgent returned ok.
        expect(dashboard.notice).toBe("Created new agent in only-repo");
        // The favorite is the new agent's fully qualified id: machine/repo/id.
        const fullId = `studio/only-repo/${meta.id}`;
        expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(expectFavorite ? [fullId] : []);
        if (expectFavorite) {
          await flushPendingSave();
          expect((await loadLayout())!.favoriteAgentIds).toEqual([fullId]);
        }
      } finally {
        cancelPendingSave();
        resetNewAgentCallerMetaReader();
        resetNewAgentSpawnRunner();
        lifecycleSpawnCtx.reset();
        resetUserConfigPath();
        resetUserHome();
        await rm(newAgentTempDir, { recursive: true, force: true });
        await rm(tempHome, { recursive: true, force: true });
      }
    });
  }

  test("new-agent form: Create is no-op when prompt is empty", async () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    // Tab past name, agentType, prompt (empty) — create is skipped, lands on cancel, wraps to name
    dashboard.handleInput("\t"); // agentType
    dashboard.handleInput("\t"); // prompt
    dashboard.handleInput("\t"); // cancel (create skipped)
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    expect(d.focused).toBe("cancel");
    dashboard.handleInput("\t"); // name (create still skipped — prompt still empty)
    expect(d.focused).toBe("name");
    await dashboard.flushPendingActions();
    // Should NOT have called newAgent
    expect(lastIbCall).toBeNull();
    // Dialog should still be open
    expect(dashboard.dialog).not.toBeNull();
  });

  test.each([
    { prompt: "do stuff", attachment: false },
    { prompt: "read ./input.txt", attachment: true },
  ])("new-agent form: preserves the draft and displays spawn errors (attachment picker: $attachment)", async ({ prompt, attachment }) => {
    const newAgentTempDir = await mkdtemp(join(attachment ? process.cwd() : tmpdir(), ".ib-na-fail-"));
    await mkdir(join(newAgentTempDir, ".itsybitsy"), { recursive: true });
    await Bun.write(join(newAgentTempDir, ".itsybitsy", "repo-id"), "deadbeef\n");
    setUserConfigPath(join(newAgentTempDir, "config.json"));
    await Bun.write(join(newAgentTempDir, "config.json"), JSON.stringify({ model: "claude:sonnet" }));
    const stagingRoot = join(newAgentTempDir, "staging");
    await mkdir(stagingRoot);
    const restoreAttachmentTemp = useAttachmentTemp(stagingRoot);
    if (attachment) await Bun.write(join(newAgentTempDir, "input.txt"), "fixture");

    const tempHome = await mkdtemp(join(tmpdir(), "ib-na-fail-home-"));
    setUserHome(tempHome);
    await (await import("../agent-types")).ensureAgentTypesDir();

    // Mock spawn so the dirty-worktree gate fires: porcelain returns a dirty
    // status line, which makes newAgent() return ok: false. checkTargetWorktreeClean
    // drains stdout/stderr concurrently via Promise.all, so we must enqueue real
    // streams (the default makeSpawnResult only fakes exited/stdout).
    const mockSpawn = (cmd: string[]): SpawnResult => {
      const cmdStr = cmd.join(" ");
      const makeResult = (s: string, c: number) => ({
        stdout: new ReadableStream({ start(ctrl) { ctrl.enqueue(new TextEncoder().encode(s)); ctrl.close(); } }),
        stderr: new ReadableStream({ start(ctrl) { ctrl.close(); } }),
        exited: Promise.resolve(c),
      });
      if (cmdStr.includes("is-inside-work-tree")) return makeResult("true\n", 0);
      if (cmdStr.includes("status --porcelain")) return makeResult(" M dirty-file.ts\n", 0);
      if (cmdStr.includes("--git-common-dir --git-dir --show-toplevel")) return makeResult(`.git\n.git\n${newAgentTempDir}`, 0);
      if (cmdStr.includes("--git-common-dir") || cmdStr.includes("--git-dir")) return makeResult(".git", 0);
      if (cmdStr.includes("--show-toplevel")) return makeResult(newAgentTempDir, 0);
      if (cmdStr.includes("worktree add")) return makeResult("fatal: simulated failure\n", 1);
      return makeResult("", 0);
    };
    setNewAgentSpawnRunner(mockSpawn);
    setNewAgentCallerMetaReader(() => null);
    lifecycleSpawnCtx.set(mockSpawn);

    dashboard = makeDashboard();
    dashboard.setRepos([{ path: newAgentTempDir, name: "only-repo" }]);

    dashboard.handleInput("a");
    // Tab through name→agentType→prompt, type something, tab to cancel→create, press enter
    dashboard.handleInput("\t"); // name → agentType
    dashboard.handleInput("\t"); // agentType → prompt
    for (const ch of prompt) dashboard.handleInput(ch);
    dashboard.handleInput("\t"); // prompt → cancel
    dashboard.handleInput("\t"); // cancel → create
    dashboard.handleInput("\r"); // submit

    if (attachment) {
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      expect(assertDialog(dashboard.dialog, "multi-select").items).toEqual(["./input.txt"]);
      dashboard.handleInput(" "); // select the file
      dashboard.handleInput("\r"); // confirm the attachment picker
      expect(assertDialog(dashboard.dialog, "new-agent-form").inFlight).toBeTruthy();
    }
    await dashboard.flushPendingActions();

    // Dialog must stay open so the user doesn't lose their prompt
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    expect(d.buffer.getText()).toBe(prompt);
    expect(d.error).toContain("New agent failed");
    expect(d.inFlight).toBeUndefined();
    expect(await readdir(stagingRoot)).toEqual([]);

    restoreAttachmentTemp();
    resetNewAgentSpawnRunner();
    lifecycleSpawnCtx.reset();
    resetUserConfigPath();
    resetUserHome();
    await rm(newAgentTempDir, { recursive: true, force: true });
    await rm(tempHome, { recursive: true, force: true });
  });

  test("new-agent form: Cancel button closes dialog", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    expect(dashboard.dialog!.type).toBe("new-agent-form");
    // Tab to cancel
    dashboard.handleInput("\t"); // agentType
    dashboard.handleInput("\t"); // prompt
    dashboard.handleInput("\t"); // cancel
    expect(assertDialog(dashboard.dialog, 'new-agent-form').focused).toBe("cancel");
    dashboard.handleInput("\r");
    expect(dashboard.dialog).toBeNull();
  });

  test("new-agent form: Prompt supports multi-line with Enter", () => {
    dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/repos/only", name: "only-repo" }]);

    dashboard.handleInput("a");
    // Tab to prompt
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    const d = assertDialog(dashboard.dialog, 'new-agent-form');
    expect(d.focused).toBe("prompt");
    for (const ch of "line one") dashboard.handleInput(ch);
    dashboard.handleInput("\r"); // newline in prompt
    for (const ch of "line two") dashboard.handleInput(ch);
    expect(d.buffer.getLines()).toEqual(["line one", "line two"]);
  });

  test("A key is not bound (removed)", () => {
    dashboard = makeDashboard();
    const agent1 = makeAgent("agent-active", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent1], flatList, []);
    // A key should be a no-op (no crash)
    dashboard.handleInput("A");
  });

});

describe("Cross-repo send (E key)", () => {
  let dashboard: DashboardComponent;
  let sentMessages: { target: string; message: string }[] = [];
  // Writable repo root for the full-flow send test — sendMessage enqueues to
  // the target's flat outbox dir (`<coordinatorHome>/agents/<agent>/`), so
  // the send target needs both a real repoPath (for log/state writes) and a
  // pinned coordinator home (so the central queue dir resolves into the
  // sandbox, not the developer's real ~/.itsybitsy/).
  let sendRepoDir: string;

  /** Instance-capturing recorder — see mockSendSpawnRunner at the top of the file. */
  function setupSendMock() {
    const recorded: { target: string; message: string }[] = [];
    sentMessages = recorded;
    setSendSpawnRunner((cmd: string[]) => {
      if (cmd[0] === "tmux" && cmd[1] === "send-keys" && cmd.length === 7 && cmd[4] === "-l" && cmd[5] === "--") {
        recorded.push({ target: cmd[3]!, message: cmd[6]! });
      }
      return makeSpawnResult();
    });
  }

  beforeEach(async () => {
    sendRepoDir = await mkdtemp(join(tmpdir(), "dashboard-esend-"));
    // These keyless fixtures use getCoordinatorHome() / agents / <agent>.
    // Without this isolation, queued messages from the full-flow send test
    // would land in the developer's real ~/.itsybitsy/agents/agent-b/ and
    // leak into subsequent runs (sendMessage drains inline when no live
    // watchdog), inflating sentMessages.
    const { setCoordinatorHome } = await import("../coordinator");
    setCoordinatorHome(join(sendRepoDir, "coord-home"));
    setUserHome(sendRepoDir);
    await Bun.write(join(sendRepoDir, ".itsybitsy", "machine-name"), "studio");
  });

  afterEach(async () => {
    resetSendSpawnRunner();
    const { resetCoordinatorHome } = await import("../coordinator");
    resetCoordinatorHome();
    resetUserHome();
    await rm(sendRepoDir, { recursive: true, force: true });
  });

  test("E key no-op with single repo", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agent = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agent, "running");
    dashboard.setRepos([{ path: "/repos/alpha", name: "alpha" }]);
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    dashboard.handleInput("E");
    // Should show notice, not a dialog
    expect(dashboard.dialog).toBeNull();
  });

  test("E key shows repo select with 2+ repos", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", "/repos/beta");
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agentA, agentB], [makeFlatAgent(agentA), makeFlatAgent(agentB)], []);

    dashboard.handleInput("E");
    // Should exclude current agent's repo — only 1 candidate, so skip to agent select
    const d = assertDialog(dashboard.dialog, 'select');
    expect(d.prompt).toContain("Send to agent in");
    // Should show agent-b since we're in alpha's repo
    expect(d.items.length).toBe(1);
    expect(d.items[0]).toContain("agent-b");
  });

  test("E key shows repo picker when both repos have agents and no agent selected", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", "/repos/beta");
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate(
      [agentA, agentB],
      [makeFlatRepoHeader("alpha", "/repos/alpha", true), makeFlatAgent(agentA), makeFlatRepoHeader("beta", "/repos/beta", true), makeFlatAgent(agentB)],
      []
    );
    // Select a repo header so no agent is selected
    dashboard.agentTree.moveSelection(-10); // go to top
    dashboard.syncSelectedAgent();

    dashboard.handleInput("E");
    const d = assertDialog(dashboard.dialog, 'select');
    expect(d.prompt).toContain("which repo");
    expect(d.items.length).toBe(2);
  });

  test("E key step 2 shows agent select after repo select", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB1 = makeAgent("agent-b1", "/repos/beta");
    setAgentState(agentB1, "running");
    agentB1.repoName = "beta";
    const agentB2 = makeAgent("agent-b2", "/repos/beta");
    setAgentState(agentB2, "waiting");
    agentB2.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate(
      [agentA, agentB1, agentB2],
      [makeFlatAgent(agentA), makeFlatAgent(agentB1), makeFlatAgent(agentB2)],
      []
    );

    dashboard.handleInput("E");
    // Only 1 other repo — skips to agent select directly
    const d = assertDialog(dashboard.dialog, 'select');
    expect(d.prompt).toContain("Send to agent in");
    expect(d.items.length).toBe(2);
    expect(d.items[0]).toContain("agent-b1");
    expect(d.items[1]).toContain("agent-b2");
  });

  test("E key step 3 shows message input after agent select", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", "/repos/beta");
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agentA, agentB], [makeFlatAgent(agentA), makeFlatAgent(agentB)], []);

    dashboard.handleInput("E");
    // Step 2: agent select (repo was auto-skipped)
    const selectDialog = assertDialog(dashboard.dialog, 'select');
    selectDialog.onSelect(0); // select agent-b

    // Step 3: message input
    const inputDialog = assertDialog(dashboard.dialog, 'input');
    expect(inputDialog.prompt).toContain("agent-b");
  });

  test("E key full flow calls sendMessage with correct args", async () => {
    dashboard = makeDashboard();
    setupSendMock();
    const alphaPath = join(sendRepoDir, "alpha");
    const betaPath = join(sendRepoDir, "beta");
    const agentA = makeAgent("agent-a", alphaPath);
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", betaPath);
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    dashboard.setRepos([
      { path: alphaPath, name: "alpha" },
      { path: betaPath, name: "beta" },
    ]);
    dashboard.onUpdate([agentA, agentB], [makeFlatAgent(agentA), makeFlatAgent(agentB)], []);

    dashboard.handleInput("E");
    // Agent select (repo auto-skipped)
    assertDialog(dashboard.dialog, 'select').onSelect(0);
    // Message input
    const inputDialog = assertDialog(dashboard.dialog, 'input');
    inputDialog.onSubmit("hello cross-repo");
    await dashboard.flushPendingActions();

    // Verify message was sent to agent-b's tmux session
    expect(sentMessages.length).toBeGreaterThanOrEqual(1);
    const msg = sentMessages.find((m) => m.target === "=itsybitsy-abcdef01-agent-b:");
    expect(msg).toBeDefined();
    expect(msg!.message).toContain("hello cross-repo");
  });

  test("E key excludes archived agents from selection", () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", "/repos/beta");
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    const agentC = makeAgent("agent-c", "/repos/beta");
    setAgentState(agentC, "stopped");
    agentC.archived = true;
    agentC.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agentA, agentB, agentC], [makeFlatAgent(agentA), makeFlatAgent(agentB), makeFlatAgent(agentC)], []);

    dashboard.handleInput("E");
    const d = assertDialog(dashboard.dialog, 'select');
    // Only agent-b should be in the list (agent-c is archived)
    expect(d.items.length).toBe(1);
    expect(d.items[0]).toContain("agent-b");
  });

  test("E key empty message cancels send", async () => {
    dashboard = makeDashboard();
    setupSendMock();
    const agentA = makeAgent("agent-a", "/repos/alpha");
    setAgentState(agentA, "running");
    agentA.repoName = "alpha";
    const agentB = makeAgent("agent-b", "/repos/beta");
    setAgentState(agentB, "running");
    agentB.repoName = "beta";
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agentA, agentB], [makeFlatAgent(agentA), makeFlatAgent(agentB)], []);

    dashboard.handleInput("E");
    assertDialog(dashboard.dialog, 'select').onSelect(0);
    assertDialog(dashboard.dialog, 'input').onSubmit("  ");
    await dashboard.flushPendingActions();

    expect(sentMessages.length).toBe(0);
  });
});

describe("parseDenials", () => {
  test("parses PreToolUse denial lines", () => {
    const lines = [
      "[2026-03-05 15:37:26] [PreToolUse] Permission denied: Bash (command: ls, description: list files)",
      "[2026-03-05 15:37:30] Agent created (prompt: test)",
      "[2026-03-05 15:38:00] [PreToolUse] Permission denied: Read (file: /etc/passwd)",
    ];
    const denials = parseDenials(lines);
    expect(denials.length).toBe(2);
    expect(denials[0]!.timestamp).toBe("2026-03-05 15:37:26");
    expect(denials[0]!.line).toContain("Permission denied: Bash");
    expect(denials[1]!.timestamp).toBe("2026-03-05 15:38:00");
  });

  test("parses PermissionRequest denial lines", () => {
    const lines = [
      "[2026-03-05 15:37:26] [PermissionRequest] Tool denied: WebFetch",
      "[2026-03-05 15:37:30] [send] quoted: [PermissionRequest] Tool denied: WebFetch",
    ];
    const denials = parseDenials(lines);
    expect(denials.map(d => d.line)).toEqual([lines[0]!]);
    expect(denials[0]!.timestamp).toBe("2026-03-05 15:37:26");
  });

  test("returns empty array when no denials", () => {
    const lines = [
      "[2026-03-05 15:37:26] Agent created (prompt: test)",
      "[2026-03-05 15:37:30] Spawned worker subagent: agent-abc",
    ];
    expect(parseDenials(lines)).toEqual([]);
  });

  test("handles empty input", () => {
    expect(parseDenials([])).toEqual([]);
  });

  test("sets epoch from timestamp", () => {
    const lines = [
      "[2026-03-05 15:37:26] [PreToolUse] Permission denied: Bash (command: ls)",
    ];
    const denials = parseDenials(lines);
    expect(denials[0]!.epoch).toBeGreaterThan(0);
  });
});

describe("readAgentPrompt", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("reads prompt.txt for active agent", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-abc");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "prompt.txt"), "Do the thing\nLine 2");

    const agent = makeAgent("agent-abc", tmpDir, false);
    const lines = await readAgentPrompt(agent);
    expect(lines).toEqual(["Do the thing", "Line 2"]);
  });

  test("falls back to meta.prompt when prompt.txt missing", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-abc");
    await mkdir(agentDir, { recursive: true });

    const agent = makeAgent("agent-abc", tmpDir, false);
    agent.meta.prompt = "meta prompt text";
    const lines = await readAgentPrompt(agent);
    expect(lines).toEqual(["meta prompt text"]);
  });

  test("reads from archive dir for archived agent", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "archive", "agent-old");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "prompt.txt"), "archived prompt");

    const agent = makeAgent("agent-old", tmpDir, true);
    const lines = await readAgentPrompt(agent);
    expect(lines).toEqual(["archived prompt"]);
  });
});

describe("DashboardComponent right pane and navigation features", () => {
  let dashboard: DashboardComponent;
  let lastIbCall: { args: string[]; cwd: string } | null;
  let sentMessages: { target: string; message: string }[] = [];
  let configTempDir: string;

  /** Instance-capturing recorder — see mockSendSpawnRunner at the top of the file. */
  function setupSendMock() {
    const recorded: { target: string; message: string }[] = [];
    sentMessages = recorded;
    setSendSpawnRunner((cmd: string[]) => {
      if (cmd[0] === "tmux" && cmd[1] === "send-keys" && cmd.length === 7 && cmd[4] === "-l" && cmd[5] === "--") {
        recorded.push({ target: cmd[3]!, message: cmd[6]! });
      }
      return makeSpawnResult();
    });
  }

  function setupDashboard(state = "running") {
    dashboard = makeDashboard();
    setupSendMock();

    const agent = makeAgent("agent-test", "/repos/test");
    setAgentState(agent, state);
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
  }

  beforeEach(async () => {
    // Isolate user config — sendMessage reads `user.name` to format
    // human-driven sends. Without isolation tests would pick up the
    // developer's ~/.itsybitsy/config.json.
    configTempDir = await mkdtemp(join(tmpdir(), "dashboard-config-"));
    setUserConfigPath(join(configTempDir, "config.json"));
    setUserHome(configTempDir);
    await Bun.write(join(configTempDir, ".itsybitsy", "machine-name"), "studio");
  });

  afterEach(async () => {
    resetSendSpawnRunner();
    resetDiffStatusSpawnRunner();
    resetUserConfigPath();
    resetUserHome();
    await rm(configTempDir, { recursive: true, force: true });
  });

  test("addError adds timestamped error to errors list", () => {
    dashboard = makeDashboard();
    dashboard.addError("Something went wrong");
    expect(dashboard.errors.length).toBe(1);
    expect(dashboard.errors[0]).toContain("Something went wrong");
  });

  test("addError deduplicates same message and updates timestamp", () => {
    dashboard = makeDashboard();
    dashboard.addError("Failed to read meta.json");
    expect(dashboard.errors.length).toBe(1);
    const first = dashboard.errors[0]!;
    // Adding the same message again should NOT create a second entry
    dashboard.addError("Failed to read meta.json");
    expect(dashboard.errors.length).toBe(1);
    // The entry should still contain the message
    expect(dashboard.errors[0]).toContain("Failed to read meta.json");
  });

  test("addError keeps different messages separate", () => {
    dashboard = makeDashboard();
    dashboard.addError("error A");
    dashboard.addError("error B");
    expect(dashboard.errors.length).toBe(2);
    expect(dashboard.errors[0]).toContain("error A");
    expect(dashboard.errors[1]).toContain("error B");
  });

  test("addError does not false-match suffix substrings", () => {
    dashboard = makeDashboard();
    dashboard.addError("parse error");
    dashboard.addError("error");
    // These are different messages — both should be kept
    expect(dashboard.errors.length).toBe(2);
  });

  test("clearErrors removes all errors", () => {
    dashboard = makeDashboard();
    dashboard.addError("Error 1");
    dashboard.addError("Error 2");
    expect(dashboard.errors.length).toBe(2);
    dashboard.clearErrors();
    expect(dashboard.errors.length).toBe(0);
  });

  test("c key clears errors only in ERRORS mode", () => {
    setupDashboard();
    dashboard.addError("test error");
    // c in non-ERRORS mode does nothing
    dashboard.handleInput("c");
    expect(dashboard.errors.length).toBe(1);
    // Jump to ERRORS mode
    dashboard.handleInput("e");
    dashboard.handleInput("c");
    expect(dashboard.errors.length).toBe(0);
  });

  test("d key triggers diff loading and jumps to DIFF mode", async () => {
    setupDashboard();
    // diffAgent will fail (no worktree at /repos/test) but mode still switches
    dashboard.handleInput("d");
    expect(dashboard.currentMode).toBe("DIFF");
    // Wait for the load to actually finish rather than guessing at 50ms. The
    // load runs git in a subprocess, so its duration tracks how busy the
    // machine is; a fixed sleep asserts diffLoading===false while the load is
    // still in flight the moment the box is loaded enough.
    await waitFor(() => dashboard.rightPane.diffLoading === false, { message: "diff load to settle" });
    expect(dashboard.rightPane.diffLoading).toBe(false);
  });

  test("g key jumps to STATUS mode", () => {
    setupDashboard();
    expect(dashboard.currentMode).toBe("AGENT LOG");
    dashboard.handleInput("g");
    expect(dashboard.currentMode).toBe("STATUS");
  });

  test("g key in QUESTIONS mode navigates to agent and switches mode", () => {
    dashboard = makeDashboard();

    const agent1 = makeAgent("agent-a", "/repos/test");
    const agent2 = makeAgent("agent-b", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1, { connector: "├── " }),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    const questions: PendingQuestion[] = [{
      id: "q-1",
      agent: "agent-a",
      question: "Should I proceed?",
      timestamp: "2026-03-05T15:00:00Z",
      status: "pending",
      repoPath: "/repos/test",
    }];
    dashboard.onUpdate([agent1, agent2], flatList, questions);

    // Start with agent-a selected — questions filtered to agent-a
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    // Jump to QUESTIONS
    dashboard.handleInput("q");
    expect(dashboard.currentMode).toBe("QUESTIONS");
    // Press g to go to agent-a (the question's agent) — switches to AGENT LOG
    dashboard.handleInput("g");
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    expect(dashboard.currentMode).toBe("AGENT LOG");
  });

  test("Enter in QUESTIONS mode opens answer dialog", () => {
    dashboard = makeDashboard();

    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const questions: PendingQuestion[] = [{
      id: "q-1",
      agent: "agent-test",
      question: "Should I proceed?",
      timestamp: "2026-03-05T15:00:00Z",
      status: "pending",
      repoPath: "/repos/test",
    }];
    dashboard.onUpdate([agent], flatList, questions);

    dashboard.handleInput("q"); // jump to QUESTIONS
    dashboard.handleInput("\r"); // Enter to answer
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'textarea').prompt).toContain("Answer");
  });

  test("answer question sends acknowledge then message", async () => {
    // Set up a temp dir with a questions file for native acknowledgeQuestion
    const tempRepo = await mkdtemp(join(tmpdir(), "dash-ack-"));
    await mkdir(join(tempRepo, ".itsybitsy"), { recursive: true });
    const questionsPath = join(tempRepo, ".itsybitsy", "user-questions.json");
    await Bun.write(questionsPath, JSON.stringify({
      questions: [{ id: "q-1", agent: "agent-test", question: "Should I proceed?", status: "pending", timestamp: "2026-03-05T15:00:00Z" }],
    }, null, 2));

    dashboard = makeDashboard();
    setupSendMock();

    const agent = makeAgent("agent-test", tempRepo);
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const questions: PendingQuestion[] = [{
      id: "q-1",
      agent: "agent-test",
      question: "Should I proceed?",
      timestamp: "2026-03-05T15:00:00Z",
      status: "pending",
      repoPath: tempRepo,
    }];
    dashboard.onUpdate([agent], flatList, questions);

    dashboard.handleInput("q"); // QUESTIONS mode
    dashboard.handleInput("\r"); // Enter to answer — opens textarea
    // Type answer
    for (const ch of "yes") dashboard.handleInput(ch);
    dashboard.handleInput("\t"); // Tab to Cancel button
    dashboard.handleInput("\t"); // Tab to Send button
    dashboard.handleInput("\r"); // Submit
    await dashboard.flushPendingActions();

    // Should have acknowledged natively (file updated)
    const updated = await Bun.file(questionsPath).json();
    expect(updated.questions[0].status).toBe("acknowledged");
    expect(updated.questions[0].acknowledged_at).toBeTruthy();
    // And sent the message (via native send)
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]!.message).toBe("[sent by user]: yes");

    await rm(tempRepo, { recursive: true, force: true });
  });

  test("Escape in QUESTIONS mode acknowledges question", async () => {
    // Set up a temp dir with a questions file for native acknowledgeQuestion
    const tempRepo = await mkdtemp(join(tmpdir(), "dash-esc-ack-"));
    await mkdir(join(tempRepo, ".itsybitsy"), { recursive: true });
    const questionsPath = join(tempRepo, ".itsybitsy", "user-questions.json");
    await Bun.write(questionsPath, JSON.stringify({
      questions: [{ id: "q-1", agent: "agent-test", question: "Should I proceed?", status: "pending", timestamp: "2026-03-05T15:00:00Z" }],
    }, null, 2));

    dashboard = makeDashboard();

    const agent = makeAgent("agent-test", tempRepo);
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const questions: PendingQuestion[] = [{
      id: "q-1",
      agent: "agent-test",
      question: "Should I proceed?",
      timestamp: "2026-03-05T15:00:00Z",
      status: "pending",
      repoPath: tempRepo,
    }];
    dashboard.onUpdate([agent], flatList, questions);

    dashboard.handleInput("q"); // QUESTIONS mode
    dashboard.handleInput("\x1b"); // Escape to acknowledge
    await dashboard.flushPendingActions();

    // Should have acknowledged natively (file updated)
    const updated = await Bun.file(questionsPath).json();
    expect(updated.questions[0].status).toBe("acknowledged");
    expect(updated.questions[0].acknowledged_at).toBeTruthy();

    await rm(tempRepo, { recursive: true, force: true });
  });

  test("j/k navigate questions in QUESTIONS mode when questions focused", () => {
    dashboard = makeDashboard();
    const agent1 = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1),
    ];
    const questions: PendingQuestion[] = [
      { id: "q-1", agent: "agent-a", question: "Q1?", timestamp: "2026-03-05T15:00:00Z", status: "pending", repoPath: "/repos/test" },
      { id: "q-2", agent: "agent-a", question: "Q2?", timestamp: "2026-03-05T15:01:00Z", status: "pending", repoPath: "/repos/test" },
    ];
    dashboard.onUpdate([agent1], flatList, questions);

    dashboard.handleInput("q"); // QUESTIONS mode
    expect(dashboard.questionsSelectedIndex).toBe(0);
    // j/k navigate agents by default (not questions)
    expect(dashboard.questionsFocused).toBe(false);
    // Focus questions list directly (Tab now cycles panels, not questions)
    dashboard.setQuestionsFocused(true);
    expect(dashboard.questionsFocused).toBe(true);
    dashboard.handleInput("j"); // move down in questions
    expect(dashboard.questionsSelectedIndex).toBe(1);
    dashboard.handleInput("k"); // move back up
    expect(dashboard.questionsSelectedIndex).toBe(0);
    // j/k should not change agent tree selection when questions focused
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
  });

  test("j/k navigate agents in QUESTIONS mode when tree focused", () => {
    dashboard = makeDashboard();
    const agent1 = makeAgent("agent-a", "/repos/test");
    const agent2 = makeAgent("agent-b", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1, { connector: "├── " }),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    const questions: PendingQuestion[] = [
      { id: "q-1", agent: "agent-a", question: "Q1?", timestamp: "2026-03-05T15:00:00Z", status: "pending", repoPath: "/repos/test" },
      { id: "q-2", agent: "agent-b", question: "Q2?", timestamp: "2026-03-05T15:01:00Z", status: "pending", repoPath: "/repos/test" },
    ];
    dashboard.onUpdate([agent1, agent2], flatList, questions);

    dashboard.handleInput("q"); // QUESTIONS mode
    expect(dashboard.questionsFocused).toBe(false);
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    dashboard.handleInput("j"); // move to next agent
    expect(dashboard.selectedAgent?.id).toBe("agent-b");
  });

  test("j/k in QUESTIONS mode clamps to bounds when questions focused", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const questions: PendingQuestion[] = [
      { id: "q-1", agent: "agent-a", question: "Q1?", timestamp: "2026-03-05T15:00:00Z", status: "pending", repoPath: "/repos/test" },
    ];
    dashboard.onUpdate([agent], flatList, questions);

    dashboard.handleInput("q");
    dashboard.setQuestionsFocused(true); // focus questions (Tab now cycles panels)
    expect(dashboard.questionsSelectedIndex).toBe(0);
    dashboard.handleInput("j"); // try to go past end
    expect(dashboard.questionsSelectedIndex).toBe(0); // clamped
    dashboard.handleInput("k"); // try to go before start
    expect(dashboard.questionsSelectedIndex).toBe(0); // clamped
  });

  test("g in QUESTIONS selects the question's agent", () => {
    dashboard = makeDashboard();
    const agent1 = makeAgent("agent-a", "/repos/test");
    const agent2 = makeAgent("agent-b", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1, { connector: "├── " }),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    const questions: PendingQuestion[] = [{
      id: "q-1",
      agent: "agent-b",
      question: "test?",
      timestamp: "2026-03-05T15:00:00Z",
      status: "pending",
      repoPath: "/repos/test",
    }];
    dashboard.onUpdate([agent1, agent2], flatList, questions);

    // Select agent-b first so its question is visible
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    dashboard.handleInput("j"); // move to agent-b
    expect(dashboard.selectedAgent?.id).toBe("agent-b");
    dashboard.handleInput("q"); // QUESTIONS mode — shows agent-b's question
    dashboard.handleInput("g"); // go to agent-b (already selected, switches to AGENT LOG)
    expect(dashboard.selectedAgent?.id).toBe("agent-b");
    expect(dashboard.currentMode).toBe("AGENT LOG");
  });

  test("a fresh dashboard starts on AGENT LOG (not PANE_MODES[0])", () => {
    dashboard = makeDashboard();
    expect(dashboard.currentMode).toBe("AGENT LOG");
    expect(dashboard.rightPane.mode).toBe("AGENT LOG");
    setupDashboard();
    expect(dashboard.currentMode).toBe("AGENT LOG");
  });

  test("n from AGENT LOG goes to WATCHDOG LOG then PROXY LOG; p from AGENT LOG goes to INITIAL PROMPT", () => {
    setupDashboard();
    dashboard.handleInput("n");
    expect(dashboard.currentMode).toBe("WATCHDOG LOG");
    dashboard.handleInput("n");
    expect(dashboard.currentMode).toBe("PROXY LOG");
    dashboard.handleInput("p");
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe("AGENT LOG");
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe("INITIAL PROMPT");
  });

  test("moving between two agents with one id in two repos reloads the right pane and the info panel", async () => {
    const base = await mkdtemp(join(tmpdir(), "ib-dash-twin-"));
    try {
      const twins: Agent[] = [];
      for (const repo of ["alpha", "beta"]) {
        const repoPath = join(base, repo);
        const agentDir = join(repoPath, ".itsybitsy", "agents", "dup");
        await mkdir(agentDir, { recursive: true });
        await writeFile(join(agentDir, "agent.log"), `log of ${repo}/dup\n`);
        twins.push(_makeAgent({ id: "dup", repoPath, repoName: repo, state: "running" }));
      }
      const [alpha, beta] = twins as [Agent, Agent];
      dashboard = makeDashboard();
      dashboard.setMachineName("studio");
      dashboard.onUpdate([alpha, beta], [
        makeFlatRepoHeader("alpha", alpha.repoPath, true, true, true),
        makeFlatAgent(alpha),
        makeFlatRepoHeader("beta", beta.repoPath, true, true, true),
        makeFlatAgent(beta),
      ], []);
      const logText = () => (dashboard.rightPane.agentLogContent ?? []).map(stripAnsi).join("\n");

      dashboard.handleInput("j"); // alpha's dup
      expect(dashboard.currentAgentKey).toBe("studio/alpha/dup");
      await waitFor(() => logText().includes("log of alpha/dup"), { timeoutMs: WAIT_TIMEOUT_MS, message: "alpha's log" });

      dashboard.handleInput("j"); // beta's header
      dashboard.handleInput("j"); // beta's dup: the same bare id, another agent
      expect(dashboard.selectedAgent).toBe(beta);
      expect(dashboard.currentAgentKey).toBe("studio/beta/dup");
      expect(dashboard.infoPanel.agent).toBe(beta);
      await waitFor(() => logText().includes("log of beta/dup"), { timeoutMs: WAIT_TIMEOUT_MS, message: "beta's log" });
      expect(logText()).not.toContain("alpha");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("the input draft is kept per agent: two agents with one id in two repos do not share it", () => {
    dashboard = makeDashboard();
    dashboard.setMachineName("studio");
    const alpha = _makeAgent({ id: "dup", repoPath: "/repos/alpha", repoName: "alpha" });
    const beta = _makeAgent({ id: "dup", repoPath: "/repos/beta", repoName: "beta" });
    dashboard.onUpdate([alpha, beta], [
      makeFlatRepoHeader("alpha", "/repos/alpha", true, true, true),
      makeFlatAgent(alpha),
      makeFlatRepoHeader("beta", "/repos/beta", true, true, true),
      makeFlatAgent(beta),
    ], []);
    const select = (agent: Agent) => {
      dashboard.agentTree.selectAgent(agent);
      dashboard.syncSelectedAgent();
    };
    select(alpha);
    for (const ch of "for alpha") dashboard.inputField.handleInput(ch);
    expect(dashboard.inputField.getText()).toBe("for alpha");
    select(beta);
    expect(dashboard.inputField.getText()).toBe("");
    select(alpha);
    expect(dashboard.inputField.getText()).toBe("for alpha");
  });

  test("the per-repo coordinator draft is kept per repo, also when two repos' coordinators share an id", () => {
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      dashboard = makeDashboard();
      dashboard.setMachineName("studio");
      // Two folders named "app": the second registered as `ib add <path> app-two`.
      // A per-repo coordinator's id is its folder's name, so both are "app".
      const coordA = _makeAgent({ id: "app", repoPath: "/x/app", repoName: "app" });
      const coordB = _makeAgent({ id: "app", repoPath: "/y/app", repoName: "app-two", repoRegistryName: "app-two" });
      for (const coord of [coordA, coordB]) coord.meta.agentType = "repo-coordinator";
      dashboard.watcher = {
        lastDetectedAgents: [coordA, coordB],
        lastLiveTmuxSessions: new Set<string>(),
        lastTmuxPanePids: new Map(),
        healthReports: new Map(),
        repoSync: new Map(),
        refresh: () => {},
        updateRepos: () => {},
        recheckHealth: () => {},
      } as unknown as DashboardComponent["watcher"];
      dashboard.onUpdate([coordA, coordB], [
        makeFlatRepoHeader("app", "/x/app"),
        makeFlatRepoHeader("app-two", "/y/app", false, false, false, "app-two"),
      ], []);
      const selectRepo = (path: string) => {
        dashboard.agentTree.selectByRepoPath(path);
        dashboard.syncSelectedAgent();
      };
      selectRepo("/x/app");
      expect(dashboard.rightPane.repoCoordinatorAgent).toBe(coordA);
      for (const ch of "to the first") dashboard.repoCoordinatorInputField.handleInput(ch);
      selectRepo("/y/app");
      expect(dashboard.rightPane.repoCoordinatorAgent).toBe(coordB);
      expect(dashboard.repoCoordinatorInputField.getText()).toBe("");
      selectRepo("/x/app");
      expect(dashboard.repoCoordinatorInputField.getText()).toBe("to the first");
    } finally {
      tmuxPollerSpawnCtx.reset();
    }
  });

  test("REPO draws the coordinator's [Send] from the current focus, on the same frame", () => {
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      withTerminalSize(160, 30, () => {
        dashboard = makeDashboard();
        const coord = _makeAgent({ id: "app", repoPath: "/x/app", repoName: "app" });
        coord.meta.agentType = "repo-coordinator";
        dashboard.watcher = {
          lastDetectedAgents: [coord],
          lastLiveTmuxSessions: new Set<string>(),
          lastTmuxPanePids: new Map(),
          healthReports: new Map(),
          repoSync: new Map(),
          refresh: () => {},
          updateRepos: () => {},
          recheckHealth: () => {},
        } as unknown as DashboardComponent["watcher"];
        dashboard.onUpdate([coord], [makeFlatRepoHeader("app", "/x/app")], []);
        dashboard.agentTree.selectByRepoPath("/x/app");
        dashboard.syncSelectedAgent();
        expect(dashboard.rightPane.mode).toBe("REPO");
        expect(dashboard.focus).toBe("agent-tree");
        const highlighted = `${BOLD}${GREEN}[Send]`;

        dashboard.handleInput("\x1b[Z"); // agent-tree → repo-coordinator (wrap), at [Send]
        expect(dashboard.focus).toBe("repo-coordinator");
        expect(dashboard.subFocus).toBe("send");
        expect(dashboard.render(160).join("\n")).toContain(highlighted);

        dashboard.handleInput("\t"); // [Send] → agent-tree
        expect(dashboard.focus).toBe("agent-tree");
        expect(dashboard.render(160).join("\n")).not.toContain(highlighted);
      });
    } finally {
      tmuxPollerSpawnCtx.reset();
    }
  });

  test("the per-repo coordinator field sends to its coordinator and resolves whether the send was accepted", async () => {
    const sends: Array<[string, string]> = [];
    let accept = true;
    setStagedSenderForTests(async (agent, message) => {
      sends.push([agent.repoPath, message]);
      return accept
        ? { ok: true, exitCode: 0, stdout: "", stderr: "" }
        : { ok: false, exitCode: 1, stdout: "", stderr: "no tmux session" };
    });
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      dashboard = makeDashboard();
      const coord = _makeAgent({ id: "app", repoPath: "/x/app", repoName: "app" });
      coord.meta.agentType = "repo-coordinator";
      dashboard.watcher = {
        lastDetectedAgents: [coord],
        lastLiveTmuxSessions: new Set<string>(),
        lastTmuxPanePids: new Map(),
        healthReports: new Map(),
        repoSync: new Map(),
        refresh: () => {},
        updateRepos: () => {},
        recheckHealth: () => {},
      } as unknown as DashboardComponent["watcher"];
      dashboard.onUpdate([coord], [makeFlatRepoHeader("app", "/x/app")], []);
      dashboard.agentTree.selectByRepoPath("/x/app");
      dashboard.syncSelectedAgent();
      expect(dashboard.rightPane.repoCoordinatorAgent).toBe(coord);

      expect(await dashboard.repoCoordinatorInputField.onSubmit!("  hello  ")).toBe(true);
      expect(sends).toEqual([["/x/app", "hello"]]);
      expect(dashboard.notice).toBe("Sent to app");

      accept = false;
      expect(await dashboard.repoCoordinatorInputField.onSubmit!("again")).toBe(false);
      expect(sends).toEqual([["/x/app", "hello"], ["/x/app", "again"]]);
      expect(dashboard.notice).toBe("Send failed: no tmux session");
    } finally {
      tmuxPollerSpawnCtx.reset();
      resetStagedSenderForTests();
    }
  });

  test("a question marks (red) and filters to its own repo's agent, not another repo's agent with the same id", () => {
    dashboard = makeDashboard();
    dashboard.setMachineName("studio");
    const alpha = _makeAgent({ id: "dup", repoPath: "/repos/alpha", repoName: "alpha" });
    const beta = _makeAgent({ id: "dup", repoPath: "/repos/beta", repoName: "beta" });
    const question: PendingQuestion = { id: "q-1", agent: "dup", question: "?", timestamp: "t", status: "pending", repoPath: "/repos/beta" };
    dashboard.onUpdate([alpha, beta], [
      makeFlatRepoHeader("alpha", "/repos/alpha", true, true, true),
      makeFlatAgent(alpha),
      makeFlatRepoHeader("beta", "/repos/beta", true, true, true),
      makeFlatAgent(beta),
    ], [question]);
    expect([...dashboard.agentTree.questionAgentKeys]).toEqual(["studio/beta/dup"]);
    dashboard.agentTree.maxHeight = 20;
    const redRows = dashboard.agentTree.render(60).filter((l) => l.includes(`${RED}dup`));
    expect(redRows).toHaveLength(1);
    // The QUESTIONS list of alpha's agent is empty; beta's has the question.
    dashboard.agentTree.selectAgent(alpha);
    dashboard.syncSelectedAgent();
    expect(dashboard.rightPane.filteredQuestions).toEqual([]);
    dashboard.agentTree.selectAgent(beta);
    dashboard.syncSelectedAgent();
    expect(dashboard.rightPane.filteredQuestions).toEqual([question]);
  });

  test("selecting another agent drops every log mode's content and cached window", () => {
    dashboard = makeDashboard();
    const agent1 = makeAgent("agent-a", "/repos/test");
    const agent2 = makeAgent("agent-b", "/repos/test");
    const flatList: FlatEntry[] = [
      makeFlatAgent(agent1, { connector: "├── " }),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent1, agent2], flatList, []);
    dashboard.jumpToMode("WATCHDOG LOG");
    const staleWindow = {
      agentKey: dashboard.agentTree.agentKey(agent1), fileSize: 1, atTop: true, loadedLineCount: 1,
      displayHeight: 10, scrollOffset: 0, bufferRows: 20,
    };
    const rp = dashboard.rightPane;
    rp.agentLogContent = ["stale agent.log"];
    rp.watchdogLogContent = ["stale watchdog.log"];
    rp.proxyLogContent = ["stale sandbox-proxy.log"];
    rp.loadedLogWindow = staleWindow;
    rp.loadedWatchdogLogWindow = staleWindow;
    rp.loadedProxyLogWindow = staleWindow;

    dashboard.handleInput("j"); // move to agent-b
    expect(dashboard.selectedAgent?.id).toBe("agent-b");
    expect(dashboard.currentMode).toBe("WATCHDOG LOG");
    // The reloads for agent-b are async; synchronously the stale agent-a
    // content and windows must already be gone.
    expect(rp.agentLogContent).toBeNull();
    expect(rp.watchdogLogContent).toBeNull();
    expect(rp.proxyLogContent).toBeNull();
    expect(rp.loadedLogWindow).toBeNull();
    expect(rp.loadedWatchdogLogWindow).toBeNull();
    expect(rp.loadedProxyLogWindow).toBeNull();
  });
});

describe("focus cycling", () => {
  test("Tab cycles focus forward through all targets (no coordinator in normal mode)", () => {
    // §17.1: teams-tree is NOT in the agents cycle — reachable via '2'.
    const dashboard = makeDashboard();
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("Shift+Tab cycles focus backward through all targets (no coordinator in normal mode)", () => {
    // §17.1: teams-tree is NOT in the agents cycle — reachable via '2'.
    const dashboard = makeDashboard();
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("\x1b[Z"); // Shift+Tab
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("default focus is agent-tree on startup", () => {
    const dashboard = makeDashboard();
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("main title separator uses REVERSE when active-agent is focused", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Set terminal size for render
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      // Default focus (agent-tree): main title separator should NOT have REVERSE
      const linesDefault = dashboard.render(160);
      // The merged line contains sidebar│main — extract the main part (after sidebar separator │)
      const titleLineDefault = linesDefault.find(l => stripAnsi(l).includes("agent-a"));
      expect(titleLineDefault).toBeDefined();
      // Split at the │ separator to get just the main area portion
      const mainPartDefault = titleLineDefault!.split("│").slice(1).join("│");
      expect(mainPartDefault).not.toContain("\x1b[7m"); // REVERSE

      // Tab to active-agent (agent-tree -> info -> active-agent)
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      expect(dashboard.focus).toBe("active-agent");

      const linesFocused = dashboard.render(160);
      const titleLineFocused = linesFocused.find(l => stripAnsi(l).includes("agent-a"));
      expect(titleLineFocused).toBeDefined();
      const mainPartFocused = titleLineFocused!.split("│").slice(1).join("│");
      expect(mainPartFocused).toContain("\x1b[7m"); // REVERSE
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  // §17.1 Phase 3 three-axis model: `1` / `2` / `3` switch the sidebar tab
  // (Agents / Teams / Favorites). Focus moves only when the current target
  // would not exist in the new cycle: `agent-tree` ↔ `teams-tree` (Favorites
  // uses the agents cycle). Shared targets stay put.
  test("'1' / '2' / '3' set sidebarMode to agents / teams / favorites", () => {
    const dashboard = makeDashboard();
    expect(dashboard.sidebarMode).toBe("agents");
    dashboard.handleInput("3");
    expect(dashboard.sidebarMode).toBe("favorites");
    expect(dashboard.focusManager.sidebarMode).toBe("favorites");
    expect(dashboard.agentTree.favoritesOnly).toBe(true);
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode as string).toBe("teams");
    expect(dashboard.focusManager.sidebarMode as string).toBe("teams");
    expect(dashboard.agentTree.favoritesOnly).toBe(false);
    dashboard.handleInput("1");
    expect(dashboard.sidebarMode as string).toBe("agents");
    expect(dashboard.focusManager.sidebarMode as string).toBe("agents");
    expect(dashboard.agentTree.favoritesOnly).toBe(false);
  });

  test("'0' no longer switches the sidebar tab", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("0");
    expect(dashboard.sidebarMode).toBe("agents");
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("2");
    dashboard.handleInput("0");
    expect(dashboard.sidebarMode as string).toBe("teams");
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("'2' from agent-tree focus moves focus to teams-tree (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    expect(dashboard.focus).toBe("agent-tree");
    expect(dashboard.sidebarMode).toBe("agents");
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode).toBe("teams");
    // Phase 3: focus mirrors agent-tree → teams-tree.
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("'2' from a shared focus target leaves focus alone (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    // Move focus to a target that exists in BOTH FOCUS_ORDER and
    // TEAMS_FOCUS_ORDER (info / active-agent / right-pane). Tab once → info.
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode).toBe("teams");
    // Focus unchanged because info is in BOTH cycles.
    expect(dashboard.focus).toBe("info");
  });

  test("'2' from repo-coordinator focus moves focus to teams-tree", () => {
    const dashboard = makeDashboard();
    dashboard.focusManager.setFocus("repo-coordinator");
    dashboard.handleInput("2");
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("'1' from teams-tree focus moves focus to agent-tree (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    // Set up: sidebarMode=teams + focus on teams-tree (the natural state after `2`).
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode).toBe("teams");
    expect(dashboard.focus).toBe("teams-tree");
    dashboard.handleInput("1");
    expect(dashboard.sidebarMode as string).toBe("agents");
    // Phase 3: focus mirrors teams-tree → agent-tree.
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("'1' from a shared focus target leaves focus alone (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("2"); // sidebarMode=teams, focus=teams-tree
    dashboard.handleInput("\t"); // teams-tree → info (teams cycle)
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("1");
    expect(dashboard.sidebarMode as string).toBe("agents");
    // Focus unchanged because info is in BOTH cycles.
    expect(dashboard.focus).toBe("info");
  });

  test("'3' from teams-tree focus moves focus to agent-tree", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("2");
    expect(dashboard.focus).toBe("teams-tree");
    dashboard.handleInput("3");
    expect(dashboard.sidebarMode as string).toBe("favorites");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("'3' keeps agent-tree and shared focus targets", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("3");
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("1");
    dashboard.focusManager.setFocus("info");
    dashboard.handleInput("3");
    expect(dashboard.focus).toBe("info");
  });

  test("'2' from the Favorites tab moves agent-tree focus to teams-tree", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("3");
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode as string).toBe("teams");
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("Tab in favorites mode uses the agents cycle", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("3");
    expect(dashboard.focus).toBe("agent-tree");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\t");
    // repo-coordinator is skipped outside REPO mode; wraps to agent-tree.
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("j/k in favorites mode navigate the filtered Agents tree and keep activeSelectionSource 'agents'", () => {
    const dashboard = makeDashboard();
    const fav = makeAgent("agent-fav", "/repos/test");
    const plain = makeAgent("agent-plain", "/repos/test");
    dashboard.agentTree.setFlatList([makeFlatAgent(fav), makeFlatAgent(plain)]);
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "agent-fav"));
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    // Make the Teams tree the active source first, so j/k must flip it back.
    dashboard.handleInput("2");
    dashboard.handleInput("j");
    expect(dashboard.activeSelectionSource).toBe("teams");
    dashboard.handleInput("3");
    dashboard.handleInput("j");
    expect(dashboard.activeSelectionSource).toBe("agents");
    expect(dashboard.infoPanel.agent?.id).toBe("agent-fav");
    // The non-favorite is not in the view, so j wraps back to the favorite.
    dashboard.handleInput("j");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-fav");
    dashboard.handleInput("K");
    expect(dashboard.activeSelectionSource).toBe("agents");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-fav");
  });

  test("'3' keeps the selected non-favorite agent as the selection", () => {
    const dashboard = makeDashboard();
    const fav = makeAgent("agent-fav", "/repos/test");
    const plain = makeAgent("agent-plain", "/repos/test");
    dashboard.onUpdate([fav, plain], [makeFlatAgent(fav), makeFlatAgent(plain)], []);
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "agent-fav"));
    expect(selectById(dashboard.agentTree, "agent-plain")).toBe(true);
    dashboard.syncSelectedAgent();
    dashboard.handleInput("3");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-plain");
    expect(dashboard.infoPanel.agent?.id).toBe("agent-plain");
    // Moving away drops the non-favorite out of the view.
    dashboard.handleInput("k");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-fav");
    expect(dashboard.agentTree.visibleList.length).toBe(1);
  });

  test("Tab in agents mode never reaches teams-tree (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    expect(dashboard.focus).toBe("agent-tree");
    expect(dashboard.sidebarMode).toBe("agents");
    for (let i = 0; i < 20; i++) {
      dashboard.handleInput("\t");
      expect(dashboard.focus).not.toBe("teams-tree");
    }
    for (let i = 0; i < 20; i++) {
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.focus).not.toBe("teams-tree");
    }
  });

  test("Tab in teams mode cycles teams-tree → info → active-agent → right-pane → teams-tree (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("2"); // sidebarMode=teams, focus=teams-tree
    expect(dashboard.sidebarMode).toBe("teams");
    expect(dashboard.focus).toBe("teams-tree");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\t");
    // Wraps back to teams-tree (no repo-coordinator stop in teams mode).
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("Shift+Tab in teams mode cycles teams-tree backward through right-pane (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("2"); // sidebarMode=teams, focus=teams-tree
    expect(dashboard.focus).toBe("teams-tree");
    dashboard.handleInput("\x1b[Z"); // Shift+Tab → right-pane (wrap)
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("teams-tree");
  });

  test("Tab in coordinator mode uses COORDINATOR_FOCUS_ORDER regardless of sidebarMode (§17.1 Phase 3)", () => {
    const dashboard = makeDashboard();
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);
    // System coordinator is selected → coordinatorMode is on.
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    expect(dashboard.focusManager.coordinatorMode).toBe(true);
    // Flip sidebarMode to teams — coordinator mode should still trump it.
    dashboard.handleInput("2");
    expect(dashboard.sidebarMode).toBe("teams");
    expect(dashboard.focusManager.coordinatorMode).toBe(true);
    // Tab cycles agent-tree → info → coordinator → agent-tree (coordinator order).
    // Note: '2' from agent-tree moved focus to teams-tree, but the next Tab
    // resolves cycle() against COORDINATOR_FOCUS_ORDER. teams-tree is not in
    // that order, so it falls through to index 0 (agent-tree) + 1 = info.
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("coordinator");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("agent-tree");
    // teams-tree is NEVER in the coordinator-mode cycle.
    for (let i = 0; i < 10; i++) {
      dashboard.handleInput("\t");
      expect(dashboard.focus).not.toBe("teams-tree");
      expect(dashboard.focus).not.toBe("active-agent");
      expect(dashboard.focus).not.toBe("right-pane");
    }
  });

  test("'1' / '2' / '3' do not fire when typing in active-agent input field (§17.1)", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    // Tab into active-agent then into the input sub-focus.
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("input");

    // '2' should be captured by the input field, not switch focus to teams-tree.
    dashboard.handleInput("2");
    expect(dashboard.inputField.getText()).toBe("2");
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.sidebarMode).toBe("agents");

    // '1' and '3' likewise.
    dashboard.handleInput("1");
    dashboard.handleInput("3");
    for (const key of [":", "L", "\x1b[59:58;2u", "\x1b[108:76;2u"]) dashboard.handleInput(key);
    expect(dashboard.inputField.getText()).toBe("213:L:L");
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.sidebarMode).toBe("agents");
  });

  test("'1' / '2' / '3' typed into the repo notes editor stay in the notes", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-notes", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)], [], []);
    expect(dashboard.agentTree.selectByRepoPath("/repos/test")).toBe(true);
    dashboard.syncSelectedAgent();
    dashboard.handleInput("\t"); // agent-tree → info
    dashboard.handleInput("\t"); // info default-type → merge-base sub-field
    dashboard.handleInput("\t"); // merge-base → notes sub-field
    expect(dashboard.focus).toBe("info");
    expect(dashboard.infoPanel.subField).toBe("notes");

    for (const ch of "x123y") dashboard.handleInput(ch);
    for (const key of [":", "L", "\x1b[59:58;2u", "\x1b[108:76;2u"]) dashboard.handleInput(key);
    expect(dashboard.infoPanel.notesEditor.getText()).toBe("x123y:L:L");
    expect(dashboard.sidebarMode).toBe("agents");
    expect(dashboard.agentTree.favoritesOnly).toBe(false);
    expect(dashboard.focus).toBe("info");
  });
});

describe("colorizeDiff", () => {
  test("'+' line is wrapped in green", () => {
    const result = colorizeDiff(["+added line"]);
    expect(result[0]).toBe("\x1b[32m+added line\x1b[0m");
  });

  test("'+++' line is wrapped in dim, not green", () => {
    const result = colorizeDiff(["+++ a/file.ts"]);
    expect(result[0]).toBe("\x1b[2m+++ a/file.ts\x1b[0m");
  });

  test("'-' line is wrapped in red", () => {
    const result = colorizeDiff(["-removed line"]);
    expect(result[0]).toBe("\x1b[31m-removed line\x1b[0m");
  });

  test("'---' line is wrapped in dim, not red", () => {
    const result = colorizeDiff(["--- b/file.ts"]);
    expect(result[0]).toBe("\x1b[2m--- b/file.ts\x1b[0m");
  });

  test("'@@' line is wrapped in dim", () => {
    const result = colorizeDiff(["@@ -1,3 +1,4 @@"]);
    expect(result[0]).toBe("\x1b[2m@@ -1,3 +1,4 @@\x1b[0m");
  });

  test("'diff ' line is wrapped in dim", () => {
    const result = colorizeDiff(["diff --git a/file.ts b/file.ts"]);
    expect(result[0]).toBe("\x1b[2mdiff --git a/file.ts b/file.ts\x1b[0m");
  });

  test("regular context line is unchanged", () => {
    const result = colorizeDiff([" normal line"]);
    expect(result[0]).toBe(" normal line");
  });
});

describe("colorizeLog", () => {
  test("timestamp prefix is wrapped in dim", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26] Some event"]);
    expect(result[0]).toBe("\x1b[2m[2026-03-05 15:37:26]\x1b[0m Some event");
  });

  test("bracket token after timestamp is wrapped in cyan", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26] [PreToolUse] Permission denied"]);
    expect(result[0]).toBe("\x1b[2m[2026-03-05 15:37:26]\x1b[0m \x1b[36m[PreToolUse]\x1b[0m Permission denied");
  });

  test("multiple bracket tokens after timestamp are all cyan", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26] [PreToolUse] foo [Bash]"]);
    expect(result[0]).toBe("\x1b[2m[2026-03-05 15:37:26]\x1b[0m \x1b[36m[PreToolUse]\x1b[0m foo \x1b[36m[Bash]\x1b[0m");
  });

  test("brackets without preceding timestamp are NOT colorized", () => {
    const result = colorizeLog(["[PreToolUse] Permission denied"]);
    expect(result[0]).toBe("[PreToolUse] Permission denied");
  });

  test("timestamp-only line with no trailing text", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26]"]);
    expect(result[0]).toBe("\x1b[2m[2026-03-05 15:37:26]\x1b[0m");
  });

  test("line with no special patterns is unchanged", () => {
    const result = colorizeLog(["just text"]);
    expect(result[0]).toBe("just text");
  });
});

describe("formatAgentRow full-width highlight", () => {
  const RESET = "\x1b[0m";
  const REVERSE = "\x1b[7m";
  const paneWidth = 80;

  function makeTestAgent(overrides: Partial<Agent> = {}): Agent {
    return {
      id: "agent-abc",
      repoPath: "/repos/test",
      repoName: "test",
      repoRegistryName: "test",
      state: "running",
      age: "1m",
      archived: false,
      children: [],
      meta: {
        id: "agent-abc",
        session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        tmux_session: "tmux-agent-abc",
        prompt: "do stuff",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: Math.floor(Date.now() / 1000) - 60,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "12345",
      } as AgentMeta,
      ...overrides,
    };
  }

  test("selected row visible width equals pane width", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", true, paneWidth, 30);
    expect(visibleWidth(row)).toBe(paneWidth);
  });

  test("selected row starts with REVERSE and ends with RESET", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", true, paneWidth, 30);
    expect(row.startsWith(REVERSE)).toBe(true);
    expect(row.endsWith(RESET)).toBe(true);
  });

  test("selected row has no bare RESET that would cancel REVERSE", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", true, paneWidth, 30);
    // Every RESET inside the row (except the final one) should be followed by REVERSE
    const inner = row.slice(REVERSE.length, -RESET.length);
    const parts = inner.split(RESET);
    // Every part except the last should be followed by REVERSE (which starts the next part)
    for (let i = 0; i < parts.length - 1; i++) {
      expect(parts[i + 1]!.startsWith(REVERSE)).toBe(true);
    }
  });

  test("non-selected row has no REVERSE codes", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, paneWidth, 30);
    expect(row).not.toContain(REVERSE);
  });

  test("non-selected row is not padded to pane width", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, paneWidth, 30);
    // Non-selected row is truncated but not padded, so it should be <= paneWidth
    // and typically shorter (no trailing spaces added)
    expect(visibleWidth(row)).toBeLessThanOrEqual(paneWidth);
  });

  test("selected row with connector is still full width", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "├── ", true, paneWidth, 30);
    expect(visibleWidth(row)).toBe(paneWidth);
    expect(row.startsWith(REVERSE)).toBe(true);
    expect(row.endsWith(RESET)).toBe(true);
  });

  test("selected row with short content is padded to full width", () => {
    const agent = makeTestAgent({ id: "a", repoName: "r" });
    agent.meta.prompt = "x";
    const widePane = 120;
    const row = formatAgentRow(agent, "", true, widePane, 10);
    expect(visibleWidth(row)).toBe(widePane);
  });

  test("selected row with content exceeding width is truncated to width", () => {
    const agent = makeTestAgent();
    agent.meta.prompt = "a very long prompt that goes on and on and on and on and on and on and on and on";
    const narrowPane = 40;
    const row = formatAgentRow(agent, "", true, narrowPane, 30);
    expect(visibleWidth(row)).toBe(narrowPane);
  });

  test("orphaned agent has warning indicator", () => {
    const agent = makeTestAgent({ orphaned: true });
    const row = formatAgentRow(agent, "", false, paneWidth, 30);
    // Strip ANSI codes for readable assertion
    const stripped = row.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stripped).toContain("⚠ ");
  });

  test("non-orphaned agent has no warning indicator", () => {
    const agent = makeTestAgent({ orphaned: false });
    const row = formatAgentRow(agent, "", false, paneWidth, 30);
    const stripped = row.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stripped).not.toContain("⚠ ");
  });

  test("orphaned selected row is still full width", () => {
    const agent = makeTestAgent({ orphaned: true });
    const row = formatAgentRow(agent, "", true, paneWidth, 30);
    expect(visibleWidth(row)).toBe(paneWidth);
  });
});

describe("formatAgentRow compact mode", () => {
  function makeTestAgent(overrides: Partial<Agent> = {}): Agent {
    return {
      id: "agent-abc",
      repoPath: "/repos/test",
      repoName: "test",
      repoRegistryName: "test",
      state: "running",
      age: "1m",
      archived: false,
      children: [],
      meta: {
        id: "agent-abc",
        session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        tmux_session: "tmux-agent-abc",
        prompt: "do stuff with long description",
        manager: null,
        created: "2026-03-05T00:00:00Z",
        created_epoch: Math.floor(Date.now() / 1000) - 60,
        worktree: true,
        worker: false,
        model: "sonnet",
        claude_pid: "12345",
      } as AgentMeta,
      ...overrides,
    };
  }

  test("compact mode (width <= 60) omits model and prompt", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, 60, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("agent-abc");
    expect(stripped).not.toContain("sonnet");
    expect(stripped).not.toContain("do stuff");
  });

  test("full mode (width > 60) includes model and prompt", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, 100, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("agent-abc");
    expect(stripped).toContain("sonnet");
    expect(stripped).toContain("do stuff");
  });

  test("compact mode includes state and age", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, 50, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("running");
    expect(stripped).toContain("1m");
  });

  test("compact mode with orphaned agent renders correctly", () => {
    const agent = makeTestAgent({ orphaned: true });
    const row = formatAgentRow(agent, "", false, 60, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("⚠");
    expect(stripped).toContain("agent-abc");
    expect(stripped).not.toContain("sonnet");
  });

  test("compact mode selected row is full width", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", true, 60, 20);
    expect(visibleWidth(row)).toBe(60);
  });

  test("boundary: width 61 uses full mode", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, 61, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("sonnet");
  });

  test("coordinator agent uses ◇ icon", () => {
    const agent = makeTestAgent({ meta: { ...makeTestAgent().meta, agentType: "repo-coordinator" } });
    const row = formatAgentRow(agent, "", false, 80, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("◇");
    expect(stripped).not.toContain("◆");
  });

  test("regular agent uses ◆ icon", () => {
    const agent = makeTestAgent();
    const row = formatAgentRow(agent, "", false, 80, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("◆");
    expect(stripped).not.toContain("◇");
  });

  test("worker agent uses ⚙ icon (not overridden by coordinator)", () => {
    const agent = makeTestAgent({ meta: { ...makeTestAgent().meta, worker: true } });
    const row = formatAgentRow(agent, "", false, 80, 20);
    const stripped = stripAnsi(row);
    expect(stripped).toContain("⚙");
    expect(stripped).not.toContain("◇");
  });
});

describe("AgentTreeComponent scroll indicators", () => {
  /** Build a tree component with N fake agents and the given maxHeight/scrollOffset. */
  function makeTree(agentCount: number, maxHeight: number, scrollOffset: number): AgentTreeComponent {
    const tree = new AgentTreeComponent();
    tree.maxHeight = maxHeight;
    const flatList: FlatEntry[] = Array.from({ length: agentCount }, (_, i) =>
      makeFlatAgent(makeAgent(`agent-${i}`, "/repos/test"))
    );
    tree.setFlatList(flatList);
    // Override scrollOffset (private) via type assertion for testing.
    // §17.1: the tree now STARTS in no-selection. These scroll tests set
    // selectedIndex directly and then call moveSelection, so they need a real
    // selection (hasSelection) for moveSelection to advance from the set index
    // rather than treat the first call as the no-selection bootstrap.
    (tree as any).scrollOffset = scrollOffset;
    (tree as any).hasSelection = true;
    return tree;
  }

  function renderLines(tree: AgentTreeComponent): string[] {
    return tree.render(80).map(stripAnsi);
  }

  test("all items fit — no indicators, total equals item count", () => {
    const tree = makeTree(5, 7, 0);
    const lines = renderLines(tree);
    expect(lines.length).toBe(5);
    expect(lines.some((l) => l.includes("more"))).toBe(false);
  });

  test("scroll offset 0, many items — shows bottom indicator only, total = maxHeight", () => {
    const tree = makeTree(14, 7, 0);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines.some((l) => l.includes("▲"))).toBe(false);
    const bottom = lines[lines.length - 1]!;
    expect(bottom).toContain("▼");
    expect(bottom).not.toContain("▼ 1 more");
  });

  test("scroll offset 1 — absorbs hidden-above row, shows no top indicator", () => {
    const tree = makeTree(14, 7, 1);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    // No top indicator: item 0 should be visible
    expect(lines.some((l) => l.includes("▲"))).toBe(false);
    // Should show a bottom indicator for the items below
    expect(lines.some((l) => l.includes("▼"))).toBe(true);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
  });

  test("scroll offset 2+ — shows top indicator with correct count, total = maxHeight", () => {
    const tree = makeTree(14, 7, 2);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines[0]).toContain("▲ 2 more");
    expect(lines[lines.length - 1]).toContain("▼");
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
  });

  test("near-bottom: remaining === 1 is absorbed, no bottom indicator", () => {
    // 10 items, maxHeight 7, scrollOffset 4 → end = min(10, 4+6-1)=9, remaining=1 → absorbed
    const tree = makeTree(10, 7, 4);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▼"))).toBe(false);
    // Top indicator should show "4 more"
    expect(lines[0]).toContain("▲ 4 more");
  });

  test("remaining === 2 shows bottom indicator, not absorbed", () => {
    // 11 items, maxHeight 7, scrollOffset 4 → remaining=2 → shows indicator
    const tree = makeTree(11, 7, 4);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines[lines.length - 1]).toContain("▼ 2 more");
    expect(lines[0]).toContain("▲ 4 more");
  });

  test("never shows '▲ 1 more'", () => {
    // Test many configurations: no render should ever produce "▲ 1 more"
    for (let n = 1; n <= 15; n++) {
      for (let offset = 0; offset < n; offset++) {
        const tree = makeTree(n, 7, offset);
        const lines = renderLines(tree);
        for (const line of lines) {
          expect(line).not.toContain("▲ 1 more");
        }
      }
    }
  });

  test("never shows '▼ 1 more'", () => {
    // Test many configurations: no render should ever produce "▼ 1 more"
    for (let n = 1; n <= 15; n++) {
      for (let offset = 0; offset < n; offset++) {
        const tree = makeTree(n, 7, offset);
        const lines = renderLines(tree);
        for (const line of lines) {
          expect(line).not.toContain("▼ 1 more");
        }
      }
    }
  });

  test("total rendered rows never exceeds maxHeight", () => {
    for (let n = 1; n <= 15; n++) {
      for (let offset = 0; offset < n; offset++) {
        const tree = makeTree(n, 7, offset);
        const lines = renderLines(tree);
        expect(lines.length).toBeLessThanOrEqual(7);
      }
    }
  });

  test("scroll offset 0, exactly maxHeight items — all shown, no indicators", () => {
    const tree = makeTree(7, 7, 0);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines.some((l) => l.includes("more"))).toBe(false);
  });

  test("scroll offset 0, maxHeight+1 items — bottom items hidden, no '▼ 1 more'", () => {
    // 8 items, maxHeight 7, scrollOffset 0: reserved slot gives end=6, remaining=2 → "▼ 2 more".
    const tree = makeTree(8, 7, 0);
    const lines = renderLines(tree);
    expect(lines.length).toBe(7);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    // Bottom indicator should say "▼ 2 more" (both items 6 and 7 are hidden)
    expect(lines[lines.length - 1]).toContain("▼ 2 more");
  });

  test("selected item is always visible when scrollOffset=1 (edge case n=maxHeight+1)", () => {
    // n=8, h=7, scrollOffset=1: render absorbs to start=0, shows items[0..5]+▼2more.
    // selectedIndex=6 must still be visible — ensureSelectedVisible bumps scrollOffset to 2.
    const tree = makeTree(8, 7, 0);
    // Simulate navigation: move selection to index 6 (near bottom)
    (tree as any).selectedIndex = 5;
    (tree as any).scrollOffset = 0;
    tree.moveSelection(1); // selectedIndex → 6, triggers ensureSelectedVisible
    const lines = renderLines(tree);
    // Agent-6 must appear in the rendered output
    expect(lines.some((l) => l.includes("agent-6"))).toBe(true);
    // Total rows within maxHeight
    expect(lines.length).toBeLessThanOrEqual(7);
    // No "1 more" indicators
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
  });

  test("selected item visible after navigation to near-bottom: n=maxHeight+2", () => {
    // n=9, h=7: non-lastIndex case where old Math.max(2, +2) formula was insufficient.
    // moveSelection to index 7 must produce scrollOffset=3, showing items[3..8].
    const tree = makeTree(9, 7, 0);
    (tree as any).selectedIndex = 6;
    tree.moveSelection(1); // selectedIndex → 7
    const lines = renderLines(tree);
    expect(lines.some((l) => l.includes("agent-7"))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
  });

  test("selected item visible at lastIndex: n=maxHeight+2, selectedIndex=lastIndex", () => {
    // n=9, h=7, lastIndex=8: the stored offset is maxScrollOffset(9, 7) = 3, which shows item 8.
    const tree = makeTree(9, 7, 0);
    (tree as any).selectedIndex = 7;
    tree.moveSelection(1); // selectedIndex → 8 (lastIndex)
    const lines = renderLines(tree);
    expect(lines.some((l) => l.includes("agent-8"))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
  });

  test("navigate up to scrollOffset=1 then navigate down past maxHeight-2: selected visible", () => {
    // Regression for effectiveScrollOffset trigger bug:
    // 1. Start at scrollOffset=2, selectedIndex=3 (window=[2..7] with topSlot)
    // 2. Navigate up: selectedIndex→2, scroll-up check sets scrollOffset=1
    //    (render absorbs scrollOffset=1 to start=0, window=[0..5]+▼3more)
    // 3. Navigate down past maxHeight-2=5 (to selectedIndex=6)
    //    effectiveScrollOffset=0, topSlot=0, trigger: 7>=7 → scrollOffset=Math.max(2,2)=2
    //    render: start=2, topSlot=1, end=7, remaining=2 → agent-6 visible
    const tree = makeTree(9, 7, 2);
    (tree as any).selectedIndex = 3;

    // Navigate up: selectedIndex→2, scrollOffset should become 1
    tree.moveSelection(-1);
    expect((tree as any).scrollOffset).toBe(1);

    // Navigate down past maxHeight-2=5 to selectedIndex=6
    tree.moveSelection(1); // →3
    tree.moveSelection(1); // →4
    tree.moveSelection(1); // →5 (maxHeight-2)
    tree.moveSelection(1); // →6 (past maxHeight-2)

    const lines = renderLines(tree);
    expect(lines.some((l) => l.includes("agent-6"))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(7);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
  });

  test("dynamic list shrink: removing item above keeps no '▼ 1 more'", () => {
    // n=10, h=7, scrollOffset=3: start=3, topSlot=1, maxContent=6,
    // end=min(10,3+5)=8, remaining=2 → shows "▼ 2 more".
    const tree = makeTree(10, 7, 3);
    expect(renderLines(tree).some((l) => l.includes("▼ 2 more"))).toBe(true);

    // Shrink to n=9 (an agent above scrollOffset was deleted), scrollOffset stays at 3.
    // Now: end=min(9,3+5)=8, remaining=1 → absorbed: end=9, remaining=0. No bottom indicator.
    const tree2 = makeTree(9, 7, 3);
    const lines = renderLines(tree2);
    expect(lines.some((l) => l.includes("▼ 1 more"))).toBe(false);
    expect(lines.some((l) => l.includes("▲ 1 more"))).toBe(false);
    expect(lines.length).toBeLessThanOrEqual(7);
  });
});

describe("Terminal title (G-10)", () => {
  let dashboard: DashboardComponent;
  let titles: string[];

  beforeEach(() => {
    dashboard = makeDashboard();
    titles = [];
    dashboard.setTerminalTitle = (title: string) => { titles.push(title); };
  });

  test("emits terminal title with agent id on selection change", () => {
    const agent = makeAgent("agent-abc", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    expect(titles).toContain("ib: agent-abc");
  });

  test("emits generic title when no agent is selected", () => {
    const agent = makeAgent("agent-abc", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    titles = [];

    // Clear the list — no agents means no selection
    dashboard.onUpdate([], [], []);
    expect(titles).toContain("ib");
  });

  test("does not emit title when agent id has not changed", () => {
    const agent = makeAgent("agent-abc", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    titles = [];

    // Update again with same agent — no title change expected
    dashboard.onUpdate([agent], flatList, []);
    expect(titles).toHaveLength(0);
  });
});

describe("Orphaned tmux sessions (Phase 10)", () => {
  let dashboard: DashboardComponent;

  test("onUpdate stores orphaned sessions and updates error count", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-abc-orphan1", "itsybitsy-abc-orphan2"]);
    expect(dashboard.rightPane.orphanedTmuxSessions).toEqual(["itsybitsy-abc-orphan1", "itsybitsy-abc-orphan2"]);
  });

  test("ERRORS pane shows orphaned tmux sessions", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-abc-orphan1"]);
    dashboard.jumpToMode("ERRORS");
    const lines = dashboard.rightPane.render(80);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("Orphaned tmux sessions:");
    expect(allText).toContain("itsybitsy-abc-orphan1");
    expect(allText).toContain("no matching agent");
  });

  test("error count includes both errors and orphaned sessions", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    dashboard.addError("Some error");
    // Error badge should show 2 (1 error + 1 orphan)
    const rendered = dashboard.render(160);
    const allText = rendered.map(stripAnsi).join("\n");
    expect(allText).toContain("[2 errors]");
  });

  test("clearErrors clears errors but preserves orphaned sessions in count", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    dashboard.addError("Some error");
    dashboard.clearErrors();
    expect(dashboard.errors.length).toBe(0);
    // Orphan still counts
    dashboard.jumpToMode("ERRORS");
    const lines = dashboard.rightPane.render(80);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("itsybitsy-orphan");
  });

  test("ERRORS pane shows Enter hint when orphans exist", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    dashboard.jumpToMode("ERRORS");
    const lines = dashboard.rightPane.render(80);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("Enter to kill orphan");
  });

  test("Enter in ERRORS mode with orphans opens kill dialog", () => {
    dashboard = makeDashboard();

    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    dashboard.handleInput("e"); // jump to ERRORS mode
    dashboard.handleInput("\r"); // Enter
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'confirm').prompt).toContain("itsybitsy-orphan");

  });

  test("Enter in ERRORS mode with multiple orphans shows select dialog", () => {
    dashboard = makeDashboard();

    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan1", "itsybitsy-orphan2"]);
    dashboard.handleInput("e"); // jump to ERRORS mode
    dashboard.handleInput("\r"); // Enter
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'select');
    expect(d.items).toContain("itsybitsy-orphan1");
    expect(d.items).toContain("itsybitsy-orphan2");

  });

  test("pane cycle does not skip ERRORS when orphaned sessions exist", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    // No regular errors, but orphans exist
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    // Cycle through all modes — ERRORS should be reachable
    const modes: string[] = [];
    for (let i = 0; i < PANE_MODES.length + 1; i++) {
      modes.push(dashboard.currentMode);
      dashboard.handleInput("p");
    }
    expect(modes).toContain("ERRORS");

  });

  test("TREE mode is preserved when selecting a repo header (no auto-switch to REPO)", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const repoHeader = makeFlatRepoHeader("/repos/test");
    const flatList: FlatEntry[] = [repoHeader, makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], []);

    dashboard.jumpToMode("TREE");
    expect(dashboard.currentMode).toBe("TREE");

    // Select the repo header — would have auto-switched to REPO before the fix.
    dashboard.agentTree.selectByRepoPath("/repos/test");
    dashboard.onUpdate([agent], flatList, [], []);
    expect(dashboard.currentMode).toBe("TREE");
  });

  test("TREE mode hides the sidebar agent tree (no duplication)", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-dup-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], []);

    dashboard.jumpToMode("TREE");
    // Render and split each line at the sidebar/main separator (vertical bar `│`).
    // The tree row should only appear in the main column, never the sidebar
    // column (whose info panel names the agent only in its "Full id:" row).
    const lines = dashboard.render(160).map(stripAnsi);
    let sidebarHasTreeRow = false;
    for (const l of lines) {
      const sidebar = l.split("│")[0] ?? "";
      if (sidebar.includes("agent-dup-test") && !sidebar.includes("Full id:")) {
        sidebarHasTreeRow = true;
        break;
      }
    }
    expect(sidebarHasTreeRow).toBe(false);
  });

  test("onUpdate with empty orphans clears previous orphans", () => {
    dashboard = makeDashboard();
    const agent = makeAgent("agent-test", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], ["itsybitsy-orphan"]);
    expect(dashboard.rightPane.orphanedTmuxSessions.length).toBe(1);
    dashboard.onUpdate([agent], flatList, [], []);
    expect(dashboard.rightPane.orphanedTmuxSessions.length).toBe(0);
  });
});

describe("Minimum terminal size (G-11)", () => {
  let dashboard: DashboardComponent;
  let origRows: number | undefined;

  beforeEach(() => {
    dashboard = makeDashboard();
    origRows = process.stdout.rows;
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  });

  test("renders warning when terminal height < 24", () => {
    Object.defineProperty(process.stdout, "rows", { value: 20, writable: true, configurable: true });
    const lines = dashboard.render(160);
    expect(lines.length).toBe(1);
    expect(stripAnsi(lines[0]!)).toContain("Terminal too small");
  });

  test("renders warning when terminal width < 140", () => {
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    const lines = dashboard.render(100);
    expect(lines.length).toBe(1);
    expect(stripAnsi(lines[0]!)).toContain("Terminal too small");
  });

  test.each([40, 18, 8])("shows the minimum dimensions in a %i-column terminal", (width) => {
    const [warning] = dashboard.render(width);
    expect(stripAnsi(warning!)).toContain("140×24");
    expect(visibleWidth(warning!)).toBeLessThanOrEqual(width);
  });

  test("renders normally at exactly 140x24 (boundary)", () => {
    Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
    const lines = dashboard.render(140);
    expect(lines.length).toBeGreaterThan(1);
    expect(stripAnsi(lines[0]!)).toContain("ib");
  });

  test("renders normally when terminal is large enough", () => {
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    const lines = dashboard.render(160);
    expect(lines.length).toBeGreaterThan(1);
    expect(stripAnsi(lines[0]!)).toContain("ib");
  });

  function setupInput(write?: (data: string) => void) {
    const terminal = overlayTui(MIN_TERMINAL_WIDTH, MIN_TERMINAL_HEIGHT, write);
    const onQuit = mock(() => {});
    const onSchemeChange = mock(() => {});
    const colorDetection = setupColorSchemeDetection(onSchemeChange, () => {});
    dashboard.setTui(terminal.tui);
    installDashboardInput(terminal.tui, {
      onInput: (data) => dashboard.handleInput(data),
      onQuit,
      filterTerminalResponse: colorDetection.inputFilter,
      typePickerKeyboard: new TypePickerKeyboard({ kittyProtocolActive: true, write() {} }, () => false),
    });
    return { ...terminal, onQuit, onSchemeChange };
  }

  test.each([
    [MIN_TERMINAL_WIDTH - 1, MIN_TERMINAL_HEIGHT],
    [MIN_TERMINAL_WIDTH, MIN_TERMINAL_HEIGHT - 1],
  ])("drops dashboard shortcuts at %i×%i until the terminal fits again", (columns, rows) => {
    const { resize, sendInput } = setupInput();
    resize(columns, rows);
    sendInput("?");
    expect(dashboard.dialog).toBeNull();

    resize(MIN_TERMINAL_WIDTH, MIN_TERMINAL_HEIGHT);
    expect(dashboard.dialog).toBeNull();
    sendInput("?");
    expect(dashboard.dialog?.type).toBe("help");
  });

  test("paints the warning over an open dialog after a height-only shrink and restores the draft", async () => {
    const writes: string[] = [];
    const { tui, resize, sendInput } = setupInput((data) => writes.push(data));
    async function paintedRows(height: number): Promise<string[]> {
      await new Promise<void>((resolve) => process.nextTick(resolve));
      const frame = writes.findLast((data) => data.startsWith("\x1b[?2026h"));
      writes.length = 0;
      expect(frame).toBeDefined();
      return stripAnsi(frame!.replace(/\x1b\[\?2026[hl]/g, "")).split("\r\n").slice(-height);
    }
    function resizeTo(rows: number): void {
      Object.defineProperty(process.stdout, "rows", { value: rows, writable: true, configurable: true });
      resize(MIN_TERMINAL_WIDTH, rows);
      resizeDashboard(tui, dashboard);
    }
    const onSubmit = mock(() => {});
    const prompt = "Name this agent";
    tui.addChild(dashboard);
    dashboard.showDialog({ type: "input", prompt, value: "draft", onSubmit });
    resizeTo(MIN_TERMINAL_HEIGHT);
    tui.start();
    try {
      expect((await paintedRows(MIN_TERMINAL_HEIGHT)).join("\n")).toContain(prompt);

      resizeTo(12);
      expect(await paintedRows(12)).toEqual(["[Terminal too small — resize to at least 140×24]"]);
      sendInput("x");
      sendInput("\x1b[120;1;120u");
      sendInput("\x1b[200~pasted text\x1b[201~");
      sendInput("\r");
      sendInput("\x1b");
      expect(dashboard.dialog).toMatchObject({ type: "input", value: "draft" });
      expect(onSubmit).not.toHaveBeenCalled();

      resizeTo(MIN_TERMINAL_HEIGHT);
      expect((await paintedRows(MIN_TERMINAL_HEIGHT)).join("\n")).toContain(prompt);
      sendInput("\x1b[33;1;33u");
      sendInput("\r");
      expect(onSubmit).toHaveBeenCalledWith("draft!");
    } finally {
      tui.stop();
    }
  });

  test("keeps quit and Ghostty terminal replies available below the minimum", () => {
    const { tui, resize, sendInput, onQuit, onSchemeChange } = setupInput();
    const originalTerm = process.env.TERM_PROGRAM;
    const originalCellDimensions = getCellDimensions();
    try {
      process.env.TERM_PROGRAM = "ghostty";
      resetCapabilitiesCache();
      resetColorScheme();
      resize(MIN_TERMINAL_WIDTH - 1, MIN_TERMINAL_HEIGHT);
      tui.start();
      tui.stop(); // Keep the fake terminal from drawing while testing input dispatch.

      sendInput("\x1b[6;21;11t");
      expect(getCellDimensions()).toEqual({ widthPx: 11, heightPx: 21 });
      sendInput("\x1b[?2031;2m");
      expect(onSchemeChange).toHaveBeenCalledTimes(1);
      sendInput("\x03");
      sendInput("\x1b[99;5u");
      expect(onQuit).toHaveBeenCalledTimes(2);
    } finally {
      if (originalTerm === undefined) delete process.env.TERM_PROGRAM;
      else process.env.TERM_PROGRAM = originalTerm;
      setCellDimensions(originalCellDimensions);
      resetCapabilitiesCache();
      resetColorScheme();
    }
  });
});

describe("Context-sensitive footer (repo header vs agent)", () => {
  let dashboard: DashboardComponent;

  function setupMultiRepoWithRepoHeader() {
    dashboard = makeDashboard();

    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });

    const agent1 = _makeAgent({ id: "agent-a", repoPath: "/repos/alpha", repoName: "alpha" });
    agent1.state = "running";
    const agent2 = _makeAgent({ id: "agent-b", repoPath: "/repos/beta", repoName: "beta" });
    agent2.state = "running";

    // Simulate multi-repo flatList with repo headers
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("alpha", "/repos/alpha", true),
      makeFlatAgent(agent1, { connector: "└── " }),
      makeFlatRepoHeader("beta", "/repos/beta", true),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agent1, agent2], flatList, []);
    return { agent1, agent2 };
  }

  afterEach(() => {

  });

  test("footer shows repo actions when repo header is selected", () => {
    setupMultiRepoWithRepoHeader();
    // First row is repo header "alpha" — selectedIndex=0 is repo header
    expect(dashboard.agentTree.selectedRepoHeader).toBe("alpha");
    expect(dashboard.selectedAgent).toBeNull();

    const lines = dashboard.render(160);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("A: add repo");
    // Should NOT show agent-specific actions
    expect(allText).not.toContain("s: send");
    expect(allText).not.toContain("m: merge");
    expect(allText).not.toContain("G: ghostty");
  });

  test("footer shows agent actions when agent is selected", () => {
    setupMultiRepoWithRepoHeader();
    // Navigate down to agent-a (index 1)
    dashboard.handleInput("j");
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    expect(dashboard.agentTree.selectedRepoHeader).toBeNull();

    const lines = dashboard.render(160);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("s: send");
    expect(allText).toContain("m: merge");
    expect(allText).toContain("x: retire");
    // Should NOT show repo actions
    expect(allText).not.toContain("A: add repo");
  });

  test("r key on repo header opens rename dialog instead of reassign", () => {
    setupMultiRepoWithRepoHeader();
    expect(dashboard.agentTree.selectedRepoHeader).toBe("alpha");
    dashboard.handleInput("r");
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'input').prompt).toContain("Rename");
  });

  test("r key on agent opens reassign dialog", () => {
    setupMultiRepoWithRepoHeader();
    dashboard.handleInput("j"); // move to agent
    expect(dashboard.selectedAgent).not.toBeNull();
    dashboard.handleInput("r");
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'fuzzy').prompt).toContain("Reassign");
  });

  test("x key on repo header opens remove dialog instead of retire", async () => {
    setupMultiRepoWithRepoHeader();
    expect(dashboard.agentTree.selectedRepoHeader).toBe("alpha");
    dashboard.handleInput("x");
    await dashboard.flushPendingActions();
    expect(dashboard.dialog).not.toBeNull();
    const d = assertDialog(dashboard.dialog, 'confirm');
    expect(d.prompt).toContain("Remove");
    expect(d.prompt).toContain("alpha");
  });

  test("x key on agent opens retire dialog", () => {
    setupMultiRepoWithRepoHeader();
    dashboard.handleInput("j");
    expect(dashboard.selectedAgent).not.toBeNull();
    dashboard.handleInput("x");
    expect(dashboard.dialog).not.toBeNull();
    expect(assertDialog(dashboard.dialog, 'confirm').prompt).toContain("Retire");
  });
});

describe("Repo nickname display in agent tree", () => {
  let dashboard: DashboardComponent;

  afterEach(() => {

  });

  test("repo header shows nickname when set", () => {
    dashboard = makeDashboard();

    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });

    const agent = _makeAgent({ id: "agent-a", repoPath: "/repos/myproject", repoName: "myproj-nick" });
    agent.state = "running";

    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("myproj-nick", "/repos/myproject", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.setRepos([
      { path: "/repos/myproject", name: "myproject", nickname: "myproj-nick" },
      { path: "/repos/other", name: "other" },
    ]);
    dashboard.onUpdate([agent], flatList, []);

    const lines = dashboard.render(160);
    const allText = lines.map(stripAnsi).join("\n");
    expect(allText).toContain("myproj-nick");
  });

  test("a key with nickname shows nickname in new agent form", () => {
    dashboard = makeDashboard();

    dashboard.setRepos([{ path: "/repos/myproject", name: "myproject", nickname: "myproj" }]);
    dashboard.handleInput("a");
    expect(assertDialog(dashboard.dialog, 'new-agent-form').repoName).toBe("myproj");

  });
});

describe("Repo header selection persistence", () => {
  let dashboard: DashboardComponent;

  afterEach(() => {

  });

  function setupMultiRepo() {
    dashboard = makeDashboard();

    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });

    const agent1 = _makeAgent({ id: "agent-a", repoPath: "/repos/alpha", repoName: "alpha" });
    agent1.state = "running";
    const agent2 = _makeAgent({ id: "agent-b", repoPath: "/repos/beta", repoName: "beta" });
    agent2.state = "running";

    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("alpha", "/repos/alpha", true),
      makeFlatAgent(agent1, { connector: "└── " }),
      makeFlatRepoHeader("beta", "/repos/beta", true),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    dashboard.setRepos([
      { path: "/repos/alpha", name: "alpha" },
      { path: "/repos/beta", name: "beta" },
    ]);
    dashboard.onUpdate([agent1, agent2], flatList, []);
    return { agent1, agent2 };
  }

  test("repo header selection persists after tree refresh", () => {
    const { agent1, agent2 } = setupMultiRepo();
    // Select the beta repo header (index 2)
    dashboard.handleInput("j"); // agent-a (index 1)
    dashboard.handleInput("j"); // beta header (index 2)
    expect(dashboard.agentTree.selectedRepoHeader).toBe("beta");

    // Simulate a tree refresh with same data (e.g., after an agent state change)
    const newFlatList: FlatEntry[] = [
      makeFlatRepoHeader("alpha", "/repos/alpha", true),
      makeFlatAgent(agent1, { connector: "└── " }),
      makeFlatRepoHeader("beta", "/repos/beta", true),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent1, agent2], newFlatList, []);

    // Selection should still be on beta repo header
    expect(dashboard.agentTree.selectedRepoHeader).toBe("beta");
    expect(dashboard.selectedAgent).toBeNull();
  });

  test("repo header selection persists after agent is removed from tree", () => {
    const { agent1, agent2 } = setupMultiRepo();
    // Select the beta repo header
    dashboard.handleInput("j"); // agent-a
    dashboard.handleInput("j"); // beta header
    expect(dashboard.agentTree.selectedRepoHeader).toBe("beta");

    // Simulate agent-a being removed (merged/killed) — beta header moves up
    const newFlatList: FlatEntry[] = [
      makeFlatRepoHeader("alpha", "/repos/alpha", false),
      makeFlatRepoHeader("beta", "/repos/beta", true),
      makeFlatAgent(agent2, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent2], newFlatList, []);

    // Selection should still be on beta
    expect(dashboard.agentTree.selectedRepoHeader).toBe("beta");
  });

  test("repo header selection persists after display name changes (rename)", () => {
    const { agent1, agent2 } = setupMultiRepo();
    // Select the alpha repo header (index 0)
    expect(dashboard.agentTree.selectedRepoHeader).toBe("alpha");

    // Simulate rename: alpha → "my-alpha" — repoPath stays the same
    const renamedAgent1 = _makeAgent({ id: "agent-a", repoPath: "/repos/alpha", repoName: "my-alpha" });
    renamedAgent1.state = "running";
    const newFlatList: FlatEntry[] = [
      makeFlatRepoHeader("beta", "/repos/beta", true),
      makeFlatAgent(agent2, { connector: "└── " }),
      makeFlatRepoHeader("my-alpha", "/repos/alpha", true),
      makeFlatAgent(renamedAgent1, { connector: "└── " }),
    ];
    dashboard.onUpdate([renamedAgent1, agent2], newFlatList, []);

    // Selection should follow the renamed repo (same path)
    expect(dashboard.agentTree.selectedRepoHeader).toBe("my-alpha");
    expect(dashboard.selectedAgent).toBeNull();
  });
});


describe("usage error indicator", () => {
  test("shows warning prefix when usage fetch had an error with stale data", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    // Simulate an error fetch that returned stale data
    // Access the private statusBar via the dashboard's render
    (dashboard as any).statusBar.claudeUsage = { sessionPct: 57, weeklyPct: 35, sessionReset: "44m", weeklyReset: "2d 7h" };
    (dashboard as any).statusBar.claudeUsageError = true;

    const lines = dashboard.render(160);
    const footer = lines.map(l => stripAnsi(l)).join("\n");
    expect(footer).toContain("⚠️");
    expect(footer).toContain("claude session:57%");
  });

  test("leaves out the session segment when the session window has ended", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.claudeUsage = { sessionPct: 0, weeklyPct: 15, sessionReset: null, weeklyReset: "5d 18h", sessionWindowEnded: true };
    (dashboard as any).statusBar.claudeUsageError = false;

    const footer = dashboard.render(160).map(l => stripAnsi(l)).join("\n");
    expect(footer).not.toContain("session:");
    expect(footer).toContain("claude weekly:15% (5d 18h)");
  });

  test("still shows a session segment at 0% while the window is live", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.claudeUsage = { sessionPct: 0, weeklyPct: 15, sessionReset: "4h 59m", weeklyReset: "5d 18h" };
    (dashboard as any).statusBar.claudeUsageError = false;

    const footer = dashboard.render(160).map(l => stripAnsi(l)).join("\n");
    expect(footer).toContain("claude session:0% (4h 59m)");
  });

  test("shows 'usage unavailable' when error with no data", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.claudeUsage = null;
    (dashboard as any).statusBar.claudeUsageError = true;

    const lines = dashboard.render(160);
    const footer = lines.map(l => stripAnsi(l)).join("\n");
    expect(footer).toContain("⚠️  claude usage unavailable");
  });

  test("no warning when fetch succeeds", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.claudeUsage = { sessionPct: 57, weeklyPct: 35, sessionReset: "44m", weeklyReset: "2d 7h" };
    (dashboard as any).statusBar.claudeUsageError = false;

    const lines = dashboard.render(160);
    const footer = lines.map(l => stripAnsi(l)).join("\n");
    expect(footer).not.toContain("⚠️");
    expect(footer).toContain("claude session:57%");
  });

  test("no warning and no usage text when no data and no error", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.claudeUsage = null;
    (dashboard as any).statusBar.claudeUsageError = false;

    const lines = dashboard.render(160);
    const footer = lines.map(l => stripAnsi(l)).join("\n");
    expect(footer).not.toContain("⚠️");
    expect(footer).not.toContain("usage unavailable");
    expect(footer).not.toContain("session:");
  });

  test("shows codex usage on the second status row and time before jump", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.codexUsage = { sessionPct: 4, weeklyPct: 1, sessionReset: "5h 0m", weeklyReset: "7d 0h" };
    (dashboard as any).statusBar.codexUsageError = false;

    const lines = dashboard.render(160);
    const statusRows = lines.slice(-2).map(l => stripAnsi(l));
    expect(statusRows[1]).toMatch(/^\d{2}:\d{2}  @: jump/);
    expect(statusRows[1]).toContain("codex session:4%");
    expect(statusRows[1]).toContain("weekly:1%");
  });

  test("shows gemini usage to the left of codex usage on the second status row", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.geminiUsage = { sessionPct: 1, weeklyPct: 0, sessionReset: "9h 53m", weeklyReset: "7d 4h" };
    (dashboard as any).statusBar.geminiUsageError = false;
    (dashboard as any).statusBar.codexUsage = { sessionPct: 4, weeklyPct: 1, sessionReset: "5h 0m", weeklyReset: "7d 0h" };
    (dashboard as any).statusBar.codexUsageError = false;

    const lines = dashboard.render(180);
    const statusRows = lines.slice(-2).map(l => stripAnsi(l));
    expect(statusRows[1]).toContain("gemini session:1%");
    expect(statusRows[1]).toContain("codex session:4%");
    expect(statusRows[1]!.indexOf("gemini")).toBeLessThan(statusRows[1]!.indexOf("codex"));
  });

  test("shows only weekly gemini usage when user has no session limits", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.geminiUsage = { sessionPct: null, weeklyPct: 15, sessionReset: null, weeklyReset: "7d 4h" };
    (dashboard as any).statusBar.geminiUsageError = false;

    const lines = dashboard.render(160);
    const statusRows = lines.slice(-2).map(l => stripAnsi(l));
    expect(statusRows[1]).toContain("gemini weekly:15%");
    expect(statusRows[1]).not.toContain("gemini session:");
  });

  test("shows gemini usage unavailable when error with no data", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-1", "/repos/a");
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", true),
      makeFlatAgent(agent, { connector: "└── " }),
    ];
    dashboard.onUpdate([agent], flatList, []);

    (dashboard as any).statusBar.geminiUsage = null;
    (dashboard as any).statusBar.geminiUsageError = true;

    const lines = dashboard.render(160);
    const statusRows = lines.slice(-2).map(l => stripAnsi(l));
    expect(statusRows[1]).toContain("⚠️  gemini usage unavailable");
  });
});

describe("agy usage polling", () => {
  // Every `agy -p /usage` run can open a browser login window when agy cannot
  // read its stored token, so the dashboard polls agy only while a live agy
  // agent exists, and stops for good after a run that looks like a login prompt.
  const GEMINI_DATA = { sessionPct: 5, weeklyPct: 10, sessionReset: "4h 0m", weeklyReset: "6d 0h" };

  afterEach(() => {
    usageFetchCtx.reset();
  });

  function makeAgyAgent(id: string, state = "running"): Agent {
    const agent = makeAgent(id, "/repos/a");
    agent.meta.model = "agy:gemini-3.7-flash-low";
    setAgentState(agent, state);
    return agent;
  }

  /**
   * Install inert Claude/Codex fetchers and a gemini fetcher that returns
   * `results` in order (the last one repeats). The returned object counts the
   * gemini calls; the fetch is counted synchronously when it is called.
   */
  function installUsageFetchers(results: GeminiUsageResult[]): { gemini: number } {
    const calls = { gemini: 0 };
    usageFetchCtx.set({
      readClaudeUsage: async () => ({ data: null, error: false }),
      readCodexLogUsage: async () => null,
      fetchCodexLiveUsage: async () => ({ reading: null, error: "inert test fetcher" }),
      fetchGeminiUsage: async () => {
        const result = results[Math.min(calls.gemini, results.length - 1)]!;
        calls.gemini++;
        return result;
      },
    });
    return calls;
  }

  function update(dashboard: DashboardComponent, agents: Agent[]): void {
    const flatList: FlatEntry[] = [
      makeFlatRepoHeader("a", "/repos/a", agents.length > 0),
      ...agents.map((a) => makeFlatAgent(a)),
    ];
    dashboard.onUpdate(agents, flatList, []);
  }

  function statusRows(dashboard: DashboardComponent): string[] {
    return dashboard.render(180).slice(-2).map((l) => stripAnsi(l));
  }

  /**
   * Like installUsageFetchers, but each gemini fetch stays pending until the
   * test calls `resolve` (which settles the most recent fetch).
   */
  function installDeferredGeminiFetcher(): { calls: number; resolve: (result: GeminiUsageResult) => void } {
    const state = { calls: 0, resolve: (_result: GeminiUsageResult) => {} };
    usageFetchCtx.set({
      readClaudeUsage: async () => ({ data: null, error: false }),
      readCodexLogUsage: async () => null,
      fetchCodexLiveUsage: async () => ({ reading: null, error: "inert test fetcher" }),
      fetchGeminiUsage: () => {
        state.calls++;
        return new Promise<GeminiUsageResult>((resolve) => {
          state.resolve = resolve;
        });
      },
    });
    return state;
  }

  async function waitForGeminiIdle(dashboard: DashboardComponent): Promise<void> {
    await waitFor(() => (dashboard as any).geminiUsageInFlight === false, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "gemini usage fetch to settle",
    });
  }

  test("does not poll agy usage when no agy agent exists", () => {
    const calls = installUsageFetchers([{ data: GEMINI_DATA, error: false }]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgent("agent-1", "/repos/a")]);
    (dashboard as any).refreshUsage();

    expect(calls.gemini).toBe(0);
    expect((dashboard as any).statusBar.geminiUsage).toBeNull();
    expect((dashboard as any).statusBar.geminiUsageError).toBe(false);
    expect(statusRows(dashboard)[1]).not.toContain("gemini");
  });

  test("does not poll agy usage for stopped or archived agy agents", () => {
    const calls = installUsageFetchers([{ data: GEMINI_DATA, error: false }]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    const archived = makeAgyAgent("agy-archived");
    archived.archived = true;
    update(dashboard, [makeAgyAgent("agy-stopped", "stopped"), archived]);
    (dashboard as any).refreshUsage();

    expect(calls.gemini).toBe(0);
    expect(statusRows(dashboard)[1]).not.toContain("gemini");
  });

  test("polls agy usage when a live agy agent exists", async () => {
    const calls = installUsageFetchers([{ data: GEMINI_DATA, error: false }]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    // startPolling's first usage poll runs before the watcher reports any agent.
    expect(calls.gemini).toBe(0);

    // The first update with a live agy agent polls at once, not on the next tick.
    update(dashboard, [makeAgyAgent("agy-1", "waiting")]);
    expect(calls.gemini).toBe(1);
    await waitForGeminiIdle(dashboard);
    expect(statusRows(dashboard)[1]).toContain("gemini session:5%");

    // Each later tick polls again.
    (dashboard as any).refreshUsage();
    expect(calls.gemini).toBe(2);
  });

  test("clears the gemini status when the last live agy agent stops", async () => {
    const calls = installUsageFetchers([{ data: GEMINI_DATA, error: false }]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgyAgent("agy-1")]);
    await waitForGeminiIdle(dashboard);
    expect(statusRows(dashboard)[1]).toContain("gemini session:5%");

    update(dashboard, [makeAgyAgent("agy-1", "stopped")]);
    expect((dashboard as any).statusBar.geminiUsage).toBeNull();
    expect((dashboard as any).statusBar.geminiUsageError).toBe(false);
    expect(statusRows(dashboard)[1]).not.toContain("gemini");
    expect(calls.gemini).toBe(1);
  });

  test("drops a result that arrives after the last live agy agent stopped", async () => {
    const pending = installDeferredGeminiFetcher();
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgyAgent("agy-1")]);
    expect(pending.calls).toBe(1);

    update(dashboard, [makeAgyAgent("agy-1", "stopped")]);
    pending.resolve({ data: GEMINI_DATA, error: false });
    await waitForGeminiIdle(dashboard);

    expect((dashboard as any).statusBar.geminiUsage).toBeNull();
    expect((dashboard as any).statusBar.geminiUsageError).toBe(false);
    expect(statusRows(dashboard)[1]).not.toContain("gemini");
  });

  test("does not start a second agy run while one is in flight", async () => {
    const pending = installDeferredGeminiFetcher();
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgyAgent("agy-1")]);
    expect(pending.calls).toBe(1);

    // A tick and a live-agy flip while the first run is pending start no run.
    (dashboard as any).refreshUsage();
    update(dashboard, []);
    update(dashboard, [makeAgyAgent("agy-2")]);
    expect(pending.calls).toBe(1);

    // A live agy agent exists again, so the pending result is shown.
    pending.resolve({ data: GEMINI_DATA, error: false });
    await waitForGeminiIdle(dashboard);
    expect(statusRows(dashboard)[1]).toContain("gemini session:5%");

    // Once the run settles, the next tick polls again.
    (dashboard as any).refreshUsage();
    expect(pending.calls).toBe(2);
  });

  test("an auth failure stops agy polling and shows a login warning", async () => {
    const calls = installUsageFetchers([
      { data: null, error: true, authFailed: true },
      { data: GEMINI_DATA, error: false },
    ]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgyAgent("agy-1")]);
    expect(calls.gemini).toBe(1);
    await waitForGeminiIdle(dashboard);

    // Later ticks do not run agy again.
    (dashboard as any).refreshUsage();
    (dashboard as any).refreshUsage();
    expect(calls.gemini).toBe(1);

    // Neither does a new live agy agent.
    update(dashboard, []);
    update(dashboard, [makeAgyAgent("agy-2")]);
    expect(calls.gemini).toBe(1);

    const rows = statusRows(dashboard);
    expect(rows[1]).toContain("⚠️  gemini: agy login needed");
    expect(rows[1]).not.toContain("gemini usage unavailable");
  });

  test("a failure that is not an auth failure keeps polling", async () => {
    const calls = installUsageFetchers([
      { data: null, error: true },
      { data: GEMINI_DATA, error: false },
    ]);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    update(dashboard, [makeAgyAgent("agy-1")]);
    await waitForGeminiIdle(dashboard);
    expect(statusRows(dashboard)[1]).toContain("⚠️  gemini usage unavailable");

    (dashboard as any).refreshUsage();
    expect(calls.gemini).toBe(2);
    await waitForGeminiIdle(dashboard);
    const row = statusRows(dashboard)[1];
    expect(row).toContain("gemini session:5%");
    expect(row).not.toContain("agy login needed");
  });
});

describe("codex live usage", () => {
  // The session logs go stale when a window resets and no codex session runs,
  // so the dashboard also asks the account (`codex app-server`) at start, every
  // 8 hours, and once per passed reset time it shows.
  const DAY_MS = 86_400_000;
  const FAILED: CodexLiveUsageResult = { reading: null, error: "probe failed" };

  afterEach(() => {
    usageFetchCtx.reset();
    setSystemTime();
  });

  function weeklyReading(usedPercent: number, resetsAtMs: number, observedAtMs: number): CodexUsageReading {
    return {
      rateLimits: { primary: { used_percent: usedPercent, window_minutes: 10080, resets_at: resetsAtMs / 1000 }, secondary: null },
      observedAtMs,
    };
  }

  /**
   * Install inert Claude/Gemini fetchers, a log reader that returns `log()`,
   * and a live fetcher whose calls each stay pending until `resolve(i, result)`.
   */
  function installCodexFetchers(log: () => CodexUsageReading | null) {
    const live = {
      calls: 0,
      resolvers: [] as ((result: CodexLiveUsageResult) => void)[],
      resolve(index: number, result: CodexLiveUsageResult) { live.resolvers[index]!(result); },
    };
    usageFetchCtx.set({
      readClaudeUsage: async () => ({ data: null, error: false }),
      fetchGeminiUsage: async () => ({ data: null, error: false }),
      readCodexLogUsage: async () => log(),
      fetchCodexLiveUsage: () => {
        live.calls++;
        return new Promise<CodexLiveUsageResult>((resolve) => { live.resolvers.push(resolve); });
      },
    });
    return live;
  }

  function codexRow(dashboard: DashboardComponent): string {
    return dashboard.render(180).slice(-2).map((l) => stripAnsi(l))[1]!;
  }

  async function waitForCodexWeekly(dashboard: DashboardComponent, pct: number): Promise<void> {
    await waitFor(() => (dashboard as any).statusBar.codexUsage?.weeklyPct === pct, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: `codex weekly ${pct}% on the status bar`,
    });
  }

  async function waitForCodexIdle(dashboard: DashboardComponent): Promise<void> {
    await waitFor(() => (dashboard as any).codexLiveProbeInFlight === false, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the codex live probe to settle",
    });
  }

  /** Run `body` with setInterval/clearInterval handed to the test, as the footer clock test does for timeouts. */
  async function withCapturedIntervals(
    body: (armed: { fn: () => void; ms: number; handle: object }[]) => Promise<void>,
  ): Promise<void> {
    const g = globalThis as unknown as {
      setInterval: (fn: () => void, ms?: number) => unknown;
      clearInterval: (handle?: unknown) => void;
    };
    const realSetInterval = g.setInterval;
    const realClearInterval = g.clearInterval;
    const armed: { fn: () => void; ms: number; handle: object }[] = [];
    g.setInterval = (fn: () => void, ms = 0) => {
      const handle = {};
      armed.push({ fn, ms, handle });
      return handle;
    };
    g.clearInterval = (handle?: unknown) => {
      const i = armed.findIndex((a) => a.handle === handle);
      if (i !== -1) armed.splice(i, 1);
      else realClearInterval(handle);
    };
    try {
      await body(armed);
    } finally {
      g.setInterval = realSetInterval;
      g.clearInterval = realClearInterval;
    }
  }

  test("probes once when polling starts", () => {
    const live = installCodexFetchers(() => null);
    const dashboard = makeDashboard();
    expect(live.calls).toBe(0);
    dashboard.startPolling();
    expect(live.calls).toBe(1);
  });

  test("probes again from an 8-hour timer, which stopPolling clears", async () => {
    await withCapturedIntervals(async (armed) => {
      const live = installCodexFetchers(() => null);
      const dashboard = makeDashboard();
      dashboard.startPolling();
      const timer = armed.find((a) => a.ms === CODEX_LIVE_PROBE_INTERVAL_MS);
      expect(timer).toBeDefined();
      expect(CODEX_LIVE_PROBE_INTERVAL_MS).toBe(8 * 60 * 60 * 1000);

      live.resolve(0, FAILED);
      await waitForCodexIdle(dashboard);
      timer!.fn();
      expect(live.calls).toBe(2);

      dashboard.stopPolling();
      expect(armed.some((a) => a.ms === CODEX_LIVE_PROBE_INTERVAL_MS)).toBe(false);
    });
  });

  test("a timer tick while a probe is in flight starts no second probe", async () => {
    await withCapturedIntervals(async (armed) => {
      const live = installCodexFetchers(() => null);
      const dashboard = makeDashboard();
      dashboard.startPolling();
      const timer = armed.find((a) => a.ms === CODEX_LIVE_PROBE_INTERVAL_MS)!;

      timer.fn();
      expect(live.calls).toBe(1);

      live.resolve(0, FAILED);
      await waitForCodexIdle(dashboard);
      timer.fn();
      expect(live.calls).toBe(2);
      dashboard.stopPolling();
    });
  });

  test("shows a live reading newer than the log, then a log record written after the probe", async () => {
    const nowMs = Date.now();
    // The newest log record is two days old and its weekly window reset yesterday.
    let log: CodexUsageReading | null = weeklyReading(100, nowMs - DAY_MS, nowMs - 2 * DAY_MS);
    const live = installCodexFetchers(() => log);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    await waitForCodexWeekly(dashboard, 100);
    expect(codexRow(dashboard)).toContain("codex weekly:100% (now)");

    live.resolve(0, { reading: weeklyReading(3, nowMs + 7 * DAY_MS, nowMs), error: null });
    await waitForCodexWeekly(dashboard, 3);
    expect(codexRow(dashboard)).toContain("codex weekly:3% (6d 23h)");

    // A codex agent runs after the probe, so its log record is newer.
    log = weeklyReading(9, nowMs + 7 * DAY_MS, nowMs + 1_000);
    (dashboard as any).refreshUsage();
    await waitForCodexWeekly(dashboard, 9);
    expect(codexRow(dashboard)).toContain("codex weekly:9%");
    expect(live.calls).toBe(1);
  });

  test("a failed probe keeps the previous reading and adds no warning", async () => {
    const nowMs = Date.now();
    const live = installCodexFetchers(() => null);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    live.resolve(0, { reading: weeklyReading(3, nowMs + 7 * DAY_MS, nowMs), error: null });
    await waitForCodexWeekly(dashboard, 3);
    await waitForCodexIdle(dashboard);

    (dashboard as any).probeCodexLiveUsage();
    expect(live.calls).toBe(2);
    live.resolve(1, FAILED);
    await waitForCodexIdle(dashboard);
    (dashboard as any).refreshUsage();
    await Bun.sleep(25);

    const row = codexRow(dashboard);
    expect(row).toContain("codex weekly:3%");
    expect(row).not.toContain("⚠️");
    expect((dashboard as any).statusBar.codexUsageError).toBe(false);
  });

  test("a failed probe with no session logs shows the same warning as before", async () => {
    const live = installCodexFetchers(() => null);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    live.resolve(0, FAILED);
    await waitForCodexIdle(dashboard);
    await waitFor(() => (dashboard as any).statusBar.codexUsageError === true, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the no-logs codex warning",
    });
    expect(codexRow(dashboard)).toContain("⚠️  codex usage unavailable");
  });

  test("reset times are formatted from the stored reading on every refresh", async () => {
    const base = new Date("2026-11-07T22:00:00Z").getTime();
    setSystemTime(new Date(base));
    const live = installCodexFetchers(() => null);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    live.resolve(0, { reading: weeklyReading(3, base + 7 * DAY_MS, base), error: null });
    await waitForCodexWeekly(dashboard, 3);
    expect((dashboard as any).statusBar.codexUsage.weeklyReset).toBe("7d 0h");

    // The next 4-minute tick: same stored reading, later clock.
    setSystemTime(new Date(base + 4 * 60_000));
    (dashboard as any).refreshUsage();
    await waitFor(() => (dashboard as any).statusBar.codexUsage.weeklyReset === "6d 23h", {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the reset time re-formatted against the later clock",
    });

    setSystemTime(new Date(base + 8 * 3_600_000));
    (dashboard as any).refreshUsage();
    await waitFor(() => (dashboard as any).statusBar.codexUsage.weeklyReset === "6d 16h", {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the reset time 8 hours later",
    });
  });

  test("a passed reset time probes once per reset value, and never while a probe is in flight", async () => {
    const nowMs = Date.now();
    let log: CodexUsageReading | null = weeklyReading(100, nowMs - DAY_MS, nowMs - 2 * DAY_MS);
    const live = installCodexFetchers(() => log);
    const dashboard = makeDashboard();
    dashboard.startPolling();
    // The launch probe is in flight when the stale "(now)" reading shows.
    await waitForCodexWeekly(dashboard, 100);
    await Bun.sleep(25);
    expect(live.calls).toBe(1);

    live.resolve(0, FAILED);
    await waitForCodexIdle(dashboard);
    (dashboard as any).refreshUsage();
    await waitFor(() => live.calls === 2, { timeoutMs: WAIT_TIMEOUT_MS, message: "the probe for the passed reset" });

    live.resolve(1, FAILED);
    await waitForCodexIdle(dashboard);
    (dashboard as any).refreshUsage();
    (dashboard as any).refreshUsage();
    await Bun.sleep(25);
    expect(live.calls).toBe(2);

    // A different passed reset time gets its own single probe.
    log = weeklyReading(100, nowMs - 1_000, nowMs - DAY_MS);
    (dashboard as any).refreshUsage();
    await waitFor(() => live.calls === 3, { timeoutMs: WAIT_TIMEOUT_MS, message: "the probe for the second reset" });
    live.resolve(2, FAILED);
    await waitForCodexIdle(dashboard);
    (dashboard as any).refreshUsage();
    await Bun.sleep(25);
    expect(live.calls).toBe(3);
  });

  test("a passed reset does not probe once polling has stopped", async () => {
    const nowMs = Date.now();
    const live = installCodexFetchers(() => weeklyReading(100, nowMs - DAY_MS, nowMs - 2 * DAY_MS));
    const dashboard = makeDashboard();
    dashboard.startPolling();
    live.resolve(0, FAILED);
    await waitForCodexIdle(dashboard);
    dashboard.stopPolling();

    (dashboard as any).refreshUsage();
    await waitForCodexWeekly(dashboard, 100);
    await Bun.sleep(25);
    expect(live.calls).toBe(1);
  });
});

describe("applyLayout", () => {
  test("applies saved layout values", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 75,
      splitPaneLeftWidth: 100,
      heightOffsets: { tree: 3, info: -2, coordinator: -1 },
    });
    expect(dashboard.sidebarWidth).toBe(75);
    expect(dashboard.splitPane.getLeftWidth()).toBe(100);
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: 3, info: -2, coordinator: -1 });
  });

  test("clamps sidebarWidth to valid range", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 5,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect(dashboard.sidebarWidth).toBe(30); // MIN_SIDEBAR

    dashboard.applyLayout({
      sidebarWidth: 999,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect(dashboard.sidebarWidth).toBe(120); // MAX_SIDEBAR
  });

  test("clamps splitPaneLeftWidth to valid range", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 10,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect(dashboard.splitPane.getLeftWidth()).toBe(40); // MIN_LEFT_WIDTH

    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 500,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect(dashboard.splitPane.getLeftWidth()).toBe(160); // MAX_LEFT_WIDTH
  });

  // BUG-1: pinned repos are persisted in layout.json and restored on startup.
  test("applyLayout restores pinnedRepoPaths into the agent tree", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
      pinnedRepoPaths: ["/repos/alpha", "/repos/beta"],
    });
    expect(dashboard.agentTree.pinnedRepoPaths.has("/repos/alpha")).toBe(true);
    expect(dashboard.agentTree.pinnedRepoPaths.has("/repos/beta")).toBe(true);
    expect(dashboard.agentTree.pinnedRepoPaths.size).toBe(2);
  });

  // BUG-1: applyLayout without pinnedRepoPaths (old layout.json) leaves the
  // tree's existing pin set untouched rather than clobbering it.
  test("applyLayout without pinnedRepoPaths does not disturb existing pins", () => {
    const dashboard = makeDashboard();
    dashboard.agentTree.togglePinnedRepo("/repos/existing");
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect(dashboard.agentTree.pinnedRepoPaths.has("/repos/existing")).toBe(true);
  });

  // BUG-1 end-to-end: pressing '.' on a selected repo header pins it AND
  // persists the pin; a fresh dashboard restores it via applyLayout(loadLayout).
  test("'.' pins a repo, persists it, and applyLayout(loadLayout()) restores it", async () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-pin", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, [], []);
    // Select the repo header, then press '.' to pin it.
    expect(dashboard.agentTree.selectByRepoPath("/repos/test")).toBe(true);
    dashboard.handleInput(".");
    expect(dashboard.agentTree.pinnedRepoPaths.has("/repos/test")).toBe(true);

    // persistLayout() is debounced — flush it so the write lands, then read it.
    await flushPendingSave();
    const saved = await loadLayout();
    expect(saved).not.toBeNull();
    expect(saved!.pinnedRepoPaths).toContain("/repos/test");

    // A fresh dashboard restores the pin from the saved layout.
    const restored = makeDashboard();
    restored.applyLayout(saved!);
    expect(restored.agentTree.pinnedRepoPaths.has("/repos/test")).toBe(true);

    cancelPendingSave();
  });

  test("applyLayout restores favoriteAgentIds; a layout without them leaves existing favorites", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
      favoriteAgentIds: ["studio/web/agent-1", "studio/api/agent-2"],
    });
    expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(["studio/web/agent-1", "studio/api/agent-2"]);
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
    });
    expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(["studio/web/agent-1", "studio/api/agent-2"]);
  });

  test("applyLayout moves a favorite saved under this machine's display name to its clean name, and leaves the rest", () => {
    const dashboard = makeDashboard();
    dashboard.setMachineName("macbook-pro");
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: 0, info: 0, coordinator: 0 },
      favoriteAgentIds: ["MacBook Pro/test/agent-old", "macbook-pro/test/agent-new", "Laptop B/test/remote-1"],
    });
    expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(["macbook-pro/test/agent-old", "macbook-pro/test/agent-new", "Laptop B/test/remote-1"]);
    const agent = makeAgent("agent-old", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)], [], []);
    expect(dashboard.agentTree.isFavorite(agent)).toBe(true);
  });

  test("'.' on an agent toggles it as a favorite, persists its fully qualified id, and applyLayout(loadLayout()) restores it", async () => {
    const dashboard = makeDashboard();
    dashboard.setMachineName("studio");
    const agent = makeAgent("agent-star", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)], [], []);
    expect(selectById(dashboard.agentTree, "agent-star")).toBe(true);
    dashboard.handleInput(".");
    expect(dashboard.agentTree.favoriteAgentIds.has(treeKeyOf(dashboard.agentTree, "agent-star"))).toBe(true);
    expect(dashboard.notice).toBe("Favorited agent-star");
    // The repo is not pinned — '.' on an agent never pins.
    expect(dashboard.agentTree.pinnedRepoPaths.size).toBe(0);

    await flushPendingSave();
    const saved = await loadLayout();
    expect(saved!.favoriteAgentIds).toEqual(["studio/test/agent-star"]);
    const restored = makeDashboard();
    restored.setMachineName("studio");
    restored.applyLayout(saved!);
    restored.onUpdate([agent], [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)], [], []);
    expect(restored.agentTree.isFavorite(agent)).toBe(true);

    // Second press unfavorites and persists the removal.
    dashboard.handleInput(".");
    expect(dashboard.agentTree.favoriteAgentIds.has(treeKeyOf(dashboard.agentTree, "agent-star"))).toBe(false);
    expect(dashboard.notice).toBe("Unfavorited agent-star");
    await flushPendingSave();
    expect((await loadLayout())!.favoriteAgentIds).toEqual([]);

    cancelPendingSave();
  });

  test("after '.', the ★ renders in the Agents tree and the Teams tree, and reaches the right pane", () => {
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-star", "/repos/test");
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
        { kind: "team-member", teamName: "backend", agent, connector: "  " },
      ]);
      selectById(dashboard.agentTree, "agent-star");
      expect(stripAnsi(dashboard.render(160).join("\n"))).not.toContain("★");
      dashboard.handleInput(".");
      expect(stripAnsi(dashboard.render(160).join("\n"))).toMatch(/★ agent-star/);
      expect(dashboard.rightPane.favoriteAgentIds.has("local/test/agent-star")).toBe(true);
      dashboard.handleInput("2");
      expect(stripAnsi(dashboard.render(160).join("\n"))).toMatch(/★ \S*agent-star/);
      cancelPendingSave();
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("two local repos with one agent id: j reaches each, the info panel shows its full id, '.' favorites only it", () => {
    const dashboard = makeDashboard();
    dashboard.setMachineName("studio");
    const alpha = _makeAgent({ id: "dup", repoPath: "/repos/alpha", repoName: "alpha" });
    const beta = _makeAgent({ id: "dup", repoPath: "/repos/beta", repoName: "beta" });
    dashboard.onUpdate([alpha, beta], [
      makeFlatRepoHeader("alpha", "/repos/alpha", true, true, true),
      makeFlatAgent(alpha),
      makeFlatRepoHeader("beta", "/repos/beta", true, true, true),
      makeFlatAgent(beta),
    ], []);
    dashboard.infoPanel.displayHeight = 20;
    const fullId = () => dashboard.infoPanel.render(60).map(stripAnsi).find((l) => l.startsWith("Full id:"));

    dashboard.handleInput("j"); // the first row was auto-selected: now alpha's dup
    expect(dashboard.selectedAgent).toBe(alpha);
    expect(fullId()).toBe("Full id: studio/alpha/dup");
    dashboard.handleInput("j");
    dashboard.handleInput("j");
    expect(dashboard.selectedAgent).toBe(beta);
    expect(fullId()).toBe("Full id: studio/beta/dup");

    dashboard.handleInput(".");
    expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(["studio/beta/dup"]);
    expect(dashboard.agentTree.isFavorite(alpha)).toBe(false);
    cancelPendingSave();
  });

  test("'.' notice uses the agent's nickname", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-nick", "/repos/test");
    agent.meta.nickname = "builder";
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    selectById(dashboard.agentTree, "agent-nick");
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Favorited builder");
  });

  test("'.' on a team member in the Teams tree favorites that agent", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-member", "/repos/test");
    dashboard.agentTree.setFlatList([makeFlatAgent(agent)]);
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
      { kind: "team-member", teamName: "backend", agent, connector: "  " },
    ]);
    dashboard.handleInput("2");
    dashboard.handleInput("j"); // team header
    dashboard.handleInput("j"); // member
    expect(dashboard.activeSelectionSource).toBe("teams");
    dashboard.handleInput(".");
    expect(dashboard.agentTree.favoriteAgentIds.has(treeKeyOf(dashboard.agentTree, "agent-member"))).toBe(true);
    expect(dashboard.notice).toBe("Favorited agent-member");
  });

  test("'.' on a team anchor or the system coordinator changes nothing and shows a hint", () => {
    const dashboard = makeDashboard();
    dashboard.onUpdate([], [makeFlatSystemCoordinator()], []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Select an agent or repo header");
    expect(dashboard.agentTree.favoriteAgentIds.size).toBe(0);
    expect(dashboard.agentTree.pinnedRepoPaths.size).toBe(0);

    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard.handleInput("2");
    dashboard.handleInput("j");
    expect(dashboard.activeSelectionSource).toBe("teams");
    dashboard.setNotice("reset", "info");
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Select an agent or repo header");
    expect(dashboard.agentTree.favoriteAgentIds.size).toBe(0);
  });

  test("the Favorites tab always lists the system coordinator, which '.' cannot favorite", () => {
    const dashboard = makeDashboard();
    const a = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([a], [makeFlatSystemCoordinator(), makeFlatAgent(a)], []);
    dashboard.handleInput("3");
    expect(dashboard.agentTree.visibleList.map((f) => f.kind)).toEqual(["system-coordinator"]);
    dashboard.agentTree.selectFirstRow();
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Select an agent or repo header");
    expect(dashboard.agentTree.favoriteAgentIds.size).toBe(0);
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "agent-a"));
    dashboard.handleInput("j");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-a");
    expect(dashboard.agentTree.visibleList[0]!.kind).toBe("system-coordinator");
  });

  test("'.' in the Favorites tab keeps the unfavorited agent visible until the selection moves", () => {
    const dashboard = makeDashboard();
    const a = makeAgent("agent-a", "/repos/test");
    const b = makeAgent("agent-b", "/repos/test");
    dashboard.onUpdate([a, b], [makeFlatAgent(a), makeFlatAgent(b)], []);
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "agent-a"));
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "agent-b"));
    dashboard.handleInput("3");
    selectById(dashboard.agentTree, "agent-b");
    dashboard.handleInput(".");
    expect(dashboard.agentTree.favoriteAgentIds.has(treeKeyOf(dashboard.agentTree, "agent-b"))).toBe(false);
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-b");
    dashboard.handleInput("k");
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-a");
    expect(dashboard.agentTree.visibleList.length).toBe(1);
    cancelPendingSave();
  });
});

describe("sidebar height resize ({/} keys)", () => {
  test("} when agent-tree focused grows tree by stealing from info", () => {
    const dashboard = makeDashboard();
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree + 1);
    expect(dashboard.sidebar.heightOffsets.info).toBe(before.info - 1);
  });

  test("{ when agent-tree focused shrinks tree and gives back to info", () => {
    const dashboard = makeDashboard();
    // First grow tree so we have room to shrink
    dashboard.handleInput("}");
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree - 1);
    expect(dashboard.sidebar.heightOffsets.info).toBe(before.info + 1);
  });

  test("} when info focused grows info by stealing from tree", () => {
    const dashboard = makeDashboard();
    // Give tree some extra height so it can be stolen from (tree min is 1).
    // The offsets are a pair: each row the tree gains, info loses.
    dashboard.sidebar.heightOffsets = { tree: 3, info: -3, coordinator: 0 };
    dashboard.handleInput("\t"); // move to info
    expect(dashboard.focus).toBe("info");
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    expect(dashboard.sidebar.heightOffsets.info).toBe(before.info + 1);
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree - 1);
  });

  test("{ when info focused shrinks info and gives back to tree", () => {
    const dashboard = makeDashboard();
    // Give tree some extra height, then grow info to have room to shrink
    dashboard.sidebar.heightOffsets = { tree: 3, info: -3, coordinator: 0 };
    dashboard.handleInput("\t"); // move to info
    dashboard.handleInput("}"); // grow info, steal from tree
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets.info).toBe(before.info - 1);
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree + 1);
  });

  test("} when agent-tree focused does nothing if info height is at minimum", () => {
    const dashboard = makeDashboard();
    // Grow the tree until info is at its 1-row minimum (the offsets are a pair).
    const base = computeSidebarHeights(dashboard.sidebar.displayHeight, 0);
    dashboard.sidebar.heightOffsets = { tree: base.infoHeight - 1, info: 1 - base.infoHeight, coordinator: 0 };
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    // tree should not grow since info is at minimum (§7.7 guard: donor must stay ≥ 1)
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree);
  });

  test("{/} are no-ops for sidebar height when active-agent is focused", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    // Tab to active-agent
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    expect(dashboard.focus).toBe("active-agent");
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets).toEqual(before);
  });

  test("{/} are no-ops for sidebar height when right-pane is focused", () => {
    const dashboard = makeDashboard();
    // Tab to right-pane
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    dashboard.handleInput("\t"); // right-pane
    expect(dashboard.focus).toBe("right-pane");
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets).toEqual(before);
  });

  test("{/} keys: info panel cannot be reduced below 1 row when agent-tree focused", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    // Focus is already agent-tree by default; grow tree (shrinks info) many times
    expect(dashboard.focus).toBe("agent-tree");
    for (let i = 0; i < 100; i++) {
      dashboard.handleInput("}");
    }
    const base = computeSidebarHeights(30, dashboard.agentTree.visibleList.length);
    const effectiveInfo = base.infoHeight + dashboard.sidebar.heightOffsets.info;
    expect(effectiveInfo).toBeGreaterThanOrEqual(1);
  });

  test("{/} keys: tree panel cannot be reduced below 1 row when info focused", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    // Tab to info focus
    dashboard.handleInput("\t"); // info
    expect(dashboard.focus).toBe("info");
    // Grow info (shrink tree) as many times as possible
    for (let i = 0; i < 100; i++) {
      dashboard.handleInput("}");
    }
    const base = computeSidebarHeights(30, dashboard.agentTree.visibleList.length);
    const effectiveTree = base.treeHeight + dashboard.sidebar.heightOffsets.tree;
    expect(effectiveTree).toBeGreaterThanOrEqual(1);
  });

  test("{/} keys: info panel cannot be reduced below 1 row when shrinking via info focus", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    // Tab to info focus
    dashboard.handleInput("\t"); // info
    expect(dashboard.focus).toBe("info");
    // Shrink info as many times as possible
    for (let i = 0; i < 100; i++) {
      dashboard.handleInput("{");
    }
    const base = computeSidebarHeights(30, dashboard.agentTree.visibleList.length);
    const effectiveInfo = base.infoHeight + dashboard.sidebar.heightOffsets.info;
    expect(effectiveInfo).toBeGreaterThanOrEqual(1);
  });

  // §17.3 (B1): when teams-tree is focused, `[`/`]` must adjust the SIDEBAR
  // width (the panel that's focused), not the main split-pane. Before the fix,
  // teams-tree was not in the sidebar-width branch, so the keys fell through to
  // handleResizeLeft and resized the main split + fired resizeTmuxWindow on
  // every agent — wrong panel.
  test("[/] when teams-tree focused resizes the SIDEBAR, not the split pane (§17.3 B1)", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    dashboard.focusManager.setFocus("teams-tree");
    expect(dashboard.focus).toBe("teams-tree");

    const sidebarBefore = dashboard.sidebarWidth;
    const splitLeftBefore = dashboard.splitPane.getLeftWidth();

    dashboard.handleInput("]");
    expect(dashboard.sidebarWidth).toBeGreaterThan(sidebarBefore);
    expect(dashboard.splitPane.getLeftWidth()).toBe(splitLeftBefore);

    const sidebarAfterGrow = dashboard.sidebarWidth;
    dashboard.handleInput("[");
    expect(dashboard.sidebarWidth).toBeLessThan(sidebarAfterGrow);
    // Split pane still untouched after both keys.
    expect(dashboard.splitPane.getLeftWidth()).toBe(splitLeftBefore);
  });

  // §17.3 (B2): when teams-tree is focused, `{`/`}` must adjust the sidebar
  // tree-height the same way it does for agent-tree (they share heightOffsets.tree).
  // Before the fix, teams-tree hit no branch and the keys were silent no-ops.
  test("{/} when teams-tree focused adjusts heightOffsets.tree like agent-tree (§17.3 B2)", () => {
    const dashboard = makeDashboard();
    dashboard.focusManager.setFocus("teams-tree");
    expect(dashboard.focus).toBe("teams-tree");

    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("}");
    expect(dashboard.sidebar.heightOffsets.tree).toBe(before.tree + 1);
    expect(dashboard.sidebar.heightOffsets.info).toBe(before.info - 1);

    const afterGrow = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets.tree).toBe(afterGrow.tree - 1);
    expect(dashboard.sidebar.heightOffsets.info).toBe(afterGrow.info + 1);
  });

  test("{ in the Teams tab sizes from the Teams tree, as the sidebar render does", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    const agents = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((id) => makeAgent(id, "/repos/test"));
    dashboard.agentTree.setFlatList(agents.map((a) => makeFlatAgent(a)));
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard.handleInput("2");
    expect(dashboard.focus).toBe("teams-tree");
    // The Teams tree is one row, so the tree region is already at its 1-row
    // minimum: { must not shrink it (the 7-row Agents tree would allow it).
    const before = { ...dashboard.sidebar.heightOffsets };
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets).toEqual(before);
  });

  test("} acts at once on a tree offset past the clamp", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.agentTree.setFlatList([makeFlatAgent(agent)]);
    // Base tree height 1; a shrink of 6 rows left over from a taller tab.
    dashboard.sidebar.heightOffsets = { tree: -6, info: 6, coordinator: 0 };
    dashboard.handleInput("}");
    // Clamped to 0 (1 row), then grown by 1: the tree is 2 rows now.
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: 1, info: -1, coordinator: 0 });
  });

  test("} held in a tall tab stops with info at 1 row after a key in a short tab", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    const agents = Array.from({ length: 10 }, (_, i) => makeAgent(`a${i}`, "/repos/test"));
    dashboard.agentTree.setFlatList(agents.map((a) => makeFlatAgent(a)));
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "a0"));
    for (let i = 0; i < 4; i++) dashboard.handleInput("{"); // Agents tree 7 → 3 rows
    dashboard.handleInput("3");
    dashboard.handleInput("}"); // Favorites (base 1): clamped, then grown
    dashboard.handleInput("1");
    for (let i = 0; i < 40; i++) dashboard.handleInput("}");
    // Agents base: tree 7, info 30 - 1 - 7 - 1 = 21. Info stops at 1 row.
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: 20, info: -20, coordinator: 0 });
    dashboard.sidebar.sidebarMode = "agents";
    const lines = dashboard.sidebar.render(60).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    const infoAt = lines.findIndex((l) => l.includes("Info"));
    expect(infoAt).toBe(1 + 27); // tab line + 27 tree rows
    expect(lines.length - infoAt - 1).toBe(1); // 1 info row
  });

  test("{ that the guard stops leaves a shrink made in a taller tab alone", () => {
    const dashboard = makeDashboard();
    dashboard.sidebar.displayHeight = 30;
    const agents = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((id) => makeAgent(id, "/repos/test"));
    dashboard.agentTree.setFlatList(agents.map((a) => makeFlatAgent(a)));
    // Agents (base 7) shrunk to 5 rows.
    dashboard.sidebar.heightOffsets = { tree: -2, info: 2, coordinator: 0 };
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "a1"));
    dashboard.agentTree.toggleFavorite(treeKeyOf(dashboard.agentTree, "a2"));
    dashboard.handleInput("3");
    // Favorites (base 2) shows the tree at its 1-row minimum: { can't shrink it.
    dashboard.handleInput("{");
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: -2, info: 2, coordinator: 0 });
    // } grows it at once from the clamped 1 row, and stores that.
    dashboard.handleInput("}");
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: 0, info: 0, coordinator: 0 });
  });

  test("applyLayout keeps a saved tree shrink", () => {
    const dashboard = makeDashboard();
    dashboard.applyLayout({
      sidebarWidth: 60,
      splitPaneLeftWidth: 80,
      heightOffsets: { tree: -3, info: 3, coordinator: 0 },
    });
    expect(dashboard.sidebar.heightOffsets).toEqual({ tree: -3, info: 3, coordinator: 0 });
  });
});

describe("input field integration", () => {
  test("when agent selected, tmux display height is reduced by input field height", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      // Input field is always shown when agent selected (not full-width)
      dashboard.render(160);
      const displayH = dashboard.tmuxPane.displayHeight;

      // Chrome: header(1) + title-sep(1) + bottom-sep(1) + status(2) = 5
      const availableHeight = 30 - 5;
      // Input field: top sep(1) + 1 content line + bottom sep(1) = 3
      expect(displayH).toBe(availableHeight - 3);

      // Tabbing to active-agent doesn't change the height (input field always shown)
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // coordinator
      dashboard.handleInput("\t"); // active-agent
      expect(dashboard.focus).toBe("active-agent");

      dashboard.render(160);
      expect(dashboard.tmuxPane.displayHeight).toBe(displayH);
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("when active-agent focused, input field lines appear in render output", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      // Tab to active-agent, then Tab again to enter input sub-focus
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      expect(dashboard.focus).toBe("active-agent");
      dashboard.handleInput("\t"); // pane → input sub-focus

      // Type some text
      dashboard.handleInput("h");
      dashboard.handleInput("i");

      const lines = dashboard.render(160);
      const allText = lines.map(l => stripAnsi(l)).join("\n");
      // Input field should show "❯ hi█" somewhere in the output
      expect(allText).toContain("❯ hi█");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("when focus is not active-agent, input field appears without cursor", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      expect(dashboard.focus).toBe("agent-tree");
      const lines = dashboard.render(160);
      const allText = lines.map(l => stripAnsi(l)).join("\n");
      // Input field is shown but without cursor block (not active)
      expect(allText).toContain("❯ ");
      expect(allText).toContain("[Send]");
      expect(allText).not.toContain("█");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("message submission sends the draft and clears the field only once accepted", async () => {
    // Deterministic acceptance via the staged-send seam — the field now clears
    // on ACCEPTANCE (ok:true), not synchronously at submit time.
    const sends: string[] = [];
    setStagedSenderForTests(async (_agent, message) => {
      sends.push(message);
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-a", "/repos/test");
      agent.meta.tmux_session = "agent-a-session";
      const flatList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], flatList, []);

      // Tab to active-agent, then Tab to input sub-focus
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      expect(dashboard.focus).toBe("active-agent");
      dashboard.handleInput("\t"); // pane → input sub-focus

      // Type message, Tab to [Send], then press Enter to submit
      dashboard.handleInput("h");
      dashboard.handleInput("e");
      dashboard.handleInput("l");
      dashboard.handleInput("l");
      dashboard.handleInput("o");
      dashboard.handleInput("\t"); // input → send sub-focus
      dashboard.handleInput("\r"); // Enter on [Send] submits

      // The draft is preserved while the send is in flight — NOT cleared before
      // the send resolves — so a failed staged send could keep it.
      expect(dashboard.inputField.getText()).toBe("hello");

      await dashboard.flushPendingActions();
      expect(sends).toEqual(["hello"]);
      // Accepted → the field is cleared.
      expect(dashboard.inputField.getText()).toBe("");
    } finally {
      resetStagedSenderForTests();
    }
  });

  test("a failed inline send preserves the draft (real handleInput Send path)", async () => {
    setStagedSenderForTests(async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "cannot stage /tmp/missing.png" }));
    try {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-a", "/repos/test");
      agent.meta.tmux_session = "agent-a-session";
      const flatList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], flatList, []);

      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      dashboard.handleInput("\t"); // pane → input
      for (const ch of "hello") dashboard.handleInput(ch);
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\r"); // submit

      await dashboard.flushPendingActions();
      // Send failed → the draft is preserved so the user can fix the path and retry.
      expect(dashboard.inputField.getText()).toBe("hello");
    } finally {
      resetStagedSenderForTests();
    }
  });

  test("a duplicate inline Send while a send is in flight is ignored (real handleInput)", async () => {
    let calls = 0;
    let resolve!: (r: { ok: boolean; exitCode: number; stdout: string; stderr: string }) => void;
    const pending = new Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>((r) => { resolve = r; });
    setStagedSenderForTests(async () => { calls++; return pending; });
    try {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-a", "/repos/test");
      agent.meta.tmux_session = "agent-a-session";
      const flatList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], flatList, []);

      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      dashboard.handleInput("\t"); // pane → input
      for (const ch of "hello") dashboard.handleInput(ch);
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\r"); // submit 1 → in flight (sub-focus returns to pane)

      // Navigate back to [Send] and press Enter again while the send is pending.
      dashboard.handleInput("\t"); // pane → input
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\r"); // submit 2 → guarded, no second send
      expect(calls).toBe(1);

      resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      await dashboard.flushPendingActions();
    } finally {
      resetStagedSenderForTests();
    }
  });

  test("inline send with candidate attachment paths opens multi-select dialog and stages on confirm", async () => {
    const testDir = join(process.cwd(), `.test-db-send-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    const file = join(testDir, "doc.txt");
    await Bun.write(file, "some content");

    const sends: string[] = [];
    setStagedSenderForTests(async (_agent, message) => {
      sends.push(message);
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    });

    const restoreTemp = useAttachmentTemp(testDir);
    try {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-a", testDir);
      agent.meta.tmux_session = "agent-a-session";
      const flatList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], flatList, []);

      // Focus input field
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent
      dashboard.handleInput("\t"); // pane → input

      // Type message with file path
      const msg = `check ${file}`;
      for (const ch of msg) dashboard.handleInput(ch);
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\r"); // submit

      // The candidate paths are checked asynchronously before the dialog opens.
      await waitFor(() => dashboard.dialog !== null, { message: "the attachment dialog" });
      expect(dashboard.dialog?.type).toBe("multi-select");
      const dlg = dashboard.dialog as Extract<NonNullable<typeof dashboard.dialog>, { type: "multi-select" }>;
      expect(dlg.items).toEqual([file]);

      // Confirm with the item checked
      await (dlg.onSubmit as any)([0]);

      await dashboard.flushPendingActions();

      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(testDir + "/itsybitsy-attachments-");
      expect(sends[0]).not.toContain(file);
      expect(dashboard.inputField.getText()).toBe("");
    } finally {
      restoreTemp();
      resetStagedSenderForTests();
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test("Escape from input sub-focus clears input and returns to pane sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Tab to active-agent, then Tab to input sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t"); // pane → input sub-focus

    // Type some text
    dashboard.handleInput("h");
    dashboard.handleInput("i");
    expect(dashboard.inputField.getText()).toBe("hi");

    // Press Escape — returns to pane sub-focus, NOT agent-tree
    dashboard.handleInput("\x1b");
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");
    expect(dashboard.inputField.getText()).toBe("");
  });

  test("Tab away from active-agent preserves input field text (per-agent buffer)", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Tab to active-agent, then Tab to input sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t"); // pane → input sub-focus

    // Type some text
    dashboard.handleInput("h");
    dashboard.handleInput("i");
    expect(dashboard.inputField.getText()).toBe("hi");

    // Tab goes to send, then Tab cycles out
    dashboard.handleInput("\t"); // input → send
    dashboard.handleInput("\t"); // send → cycle out
    expect(dashboard.focus).toBe("right-pane");
    // Text is preserved (per-agent buffer)
    expect(dashboard.inputField.getText()).toBe("hi");
  });

  test("dashboard keybindings are suppressed when in input sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Tab to active-agent, then Tab to input sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    expect(dashboard.focus).toBe("active-agent");
    dashboard.handleInput("\t"); // pane → input sub-focus

    // Pressing 's' (which normally triggers send dialog) should type 's' into input field
    dashboard.handleInput("s");
    expect(dashboard.inputField.getText()).toBe("s");
    expect(dashboard.dialog).toBeNull();

    // Pressing 'j' (which normally navigates) should type 'j' into input field
    dashboard.handleInput("j");
    expect(dashboard.inputField.getText()).toBe("sj");
  });

  test("dashboard keybindings work in pane sub-focus (not captured by input)", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Tab to active-agent — stays in pane sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");

    // 'p' should cycle pane mode (not captured by input)
    const modeBefore = dashboard.currentMode;
    dashboard.handleInput("p");
    expect(dashboard.currentMode).not.toBe(modeBefore);
    expect(dashboard.inputField.getText()).toBe("");
  });

  test("Tab on active-agent pane sub-focus → input sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");

    dashboard.handleInput("\t"); // pane → input
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("input");
  });

  test("Tab on active-agent input sub-focus → send sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("send");
  });

  test("Tab on active-agent send sub-focus → next panel", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send
    dashboard.handleInput("\t"); // send → right-pane
    expect(dashboard.focus).toBe("right-pane");
    expect(dashboard.subFocus).toBe("pane");
  });

  test("Shift-Tab reversal through active-agent sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Get to send sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send
    expect(dashboard.subFocus).toBe("send");

    // Shift-Tab back through sub-focus
    dashboard.handleInput("\x1b[Z"); // send → input
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("input");

    dashboard.handleInput("\x1b[Z"); // input → pane
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");

    dashboard.handleInput("\x1b[Z"); // pane → prev panel (info)
    expect(dashboard.focus).toBe("info");
  });

  test("[Send] is highlighted only while active-agent holds focus on it", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    const highlighted = `${BOLD}${GREEN}[Send]`;

    withTerminalSize(160, 30, () => {
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent (pane)
      dashboard.handleInput("\t"); // pane → input
      dashboard.handleInput("\t"); // input → send
      expect(dashboard.render(160).join("\n")).toContain(highlighted);

      dashboard.handleInput("\t"); // send → right-pane
      expect(dashboard.focus).toBe("right-pane");
      const screen = dashboard.render(160).join("\n");
      expect(stripAnsi(screen)).toContain("[Send]");
      expect(screen).not.toContain(highlighted);
    });
  });

  test("Shift-Tab from the next panel enters active-agent at [Send], retracing Tab", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);

    withTerminalSize(160, 30, () => {
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent (pane)
      dashboard.handleInput("\t"); // pane → input
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\t"); // send → right-pane
      expect(dashboard.focus).toBe("right-pane");
      dashboard.render(160);

      dashboard.handleInput("\x1b[Z"); // right-pane → active-agent [Send]
      expect(dashboard.focus).toBe("active-agent");
      expect(dashboard.subFocus).toBe("send");
      expect(dashboard.render(160).join("\n")).toContain(`${BOLD}${GREEN}[Send]`);

      dashboard.handleInput("\x1b[Z"); // send → input
      expect(dashboard.subFocus).toBe("input");
      dashboard.handleInput("\x1b[Z"); // input → pane
      expect(dashboard.subFocus).toBe("pane");
      dashboard.handleInput("\x1b[Z"); // pane → info
      expect(dashboard.focus).toBe("info");
    });
  });

  for (const mode of ["TREE", "DENIALS"] as const) {
    test(`Tab and Shift-Tab skip a local agent's editor that ${mode} hides`, () => {
      const dashboard = makeDashboard();
      const agent = makeAgent("agent-a", "/repos/test");
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      withTerminalSize(160, 30, () => {
        dashboard.handleInput("\t"); // info
        dashboard.handleInput("\t"); // active-agent (pane)
        dashboard.handleInput("\t"); // pane → input
        dashboard.handleInput("h");
        dashboard.handleInput("\t"); // input → send
        dashboard.handleInput("\t"); // send → right-pane
        dashboard.jumpToMode(mode);

        // The agent's pane is off screen with its draft: Shift-Tab must not arm its [Send].
        dashboard.handleInput("\x1b[Z");
        expect(dashboard.focus).toBe("info");
        expect(dashboard.subFocus).toBe("pane");
        // Nor does Tab stop at the hidden input.
        dashboard.handleInput("\t");
        expect(dashboard.focus).toBe("right-pane");
        expect(dashboard.inputField.getText()).toBe("h");
      });
    });
  }

  describe("a focused DENIALS list", () => {
    const denial = (command: string, second: number) =>
      `[2026-12-28 16:00:0${second}] [PermissionRequest] Tool denied: Bash(${JSON.stringify(command)})`;
    /** Two agents, the first showing three denials, with the right pane focused. */
    function denialsDashboard() {
      const dashboard = makeDashboard();
      const agents = [makeAgent("agent-a", "/repos/test"), makeAgent("agent-b", "/repos/test")];
      dashboard.onUpdate(agents, agents.map(agent => makeFlatAgent(agent)), []);
      dashboard.jumpToMode("DENIALS");
      dashboard.rightPane.denialsContent = parseDenials([denial("make", 1), denial("git push origin", 2), denial("git pull", 3)]);
      const access = prepareAccessTable({ allowRead: [], allowWrite: [], deny: [], runtimeRoots: [], runtimeDenyRoots: [] });
      dashboard.rightPane.denialsPolicy = { policy: { allow: [], deny: [], sandboxed: true, domains: [], access, agentsDir: "/repo/.itsybitsy/agents" }, refusal: null };
      dashboard.rightPane.updateContent();
      dashboard.focusManager.setFocus("right-pane");
      return dashboard;
    }

    const selectedDenials = (dashboard: ReturnType<typeof denialsDashboard>) =>
      dashboard.rightPane.denials.selectedFor(localDenialsKey(dashboard.selectedAgent!));

    test("j and k move in it, and select agents again once it loses focus", () => {
      const dashboard = denialsDashboard();
      withTerminalSize(160, 30, () => {
        const cursor = () => stripAnsi(dashboard.render(160).join("\n")).split("\n").find(row => row.includes("▸ ["));
        expect(cursor()).toContain("Bash(git pull)");
        dashboard.handleInput("j");
        expect(cursor()).toContain("Bash(git push origin)");
        dashboard.handleInput("k");
        expect(cursor()).toContain("Bash(git pull)");
        expect(dashboard.selectedAgent?.id).toBe("agent-a");
        dashboard.focusManager.setFocus("agent-tree");
        expect(cursor()).toBeUndefined();
        dashboard.handleInput("j");
        expect(dashboard.selectedAgent?.id).toBe("agent-b");
      });
    });

    test("J and K go to its last and first row, and select repos again once it loses focus", () => {
      const dashboard = denialsDashboard();
      withTerminalSize(160, 30, () => {
        const cursor = () => stripAnsi(dashboard.render(160).join("\n")).split("\n").find(row => row.includes("▸ ["));
        const footer = () => stripAnsi(dashboard.render(160).join("\n"));
        dashboard.handleInput("J");
        expect(cursor()).toContain("Bash(make)");
        dashboard.handleInput("K");
        expect(cursor()).toContain("Bash(git pull)");
        expect(footer()).toContain("J/K: last/first");
        dashboard.focusManager.setFocus("agent-tree");
        expect(footer()).toContain("J/K: repo");
        const moveToRepo = spyOn(dashboard.agentTree, "moveToRepo");
        dashboard.handleInput("J");
        expect(moveToRepo).toHaveBeenCalledWith(1);
      });
    });

    test("Space on the last row scrolls down to the wider path it now shows", () => {
      const dashboard = denialsDashboard();
      const path = `/opt/${"long-folder-name/".repeat(4)}file`;
      dashboard.rightPane.denialsContent = parseDenials([
        ...[path, ...Array.from({ length: 40 }, (_, i) => `/opt/file${i}`)].map((target, i) =>
          `[2026-12-28 16:00:0${i === 0 ? 1 : 2}] [Sandbox] file-read-data process="x" pid=1 target="${target}" launch=l boot=b mach=1`),
      ]);
      dashboard.rightPane.updateContent();
      withTerminalSize(160, 30, () => {
        const paths = () => stripAnsi(dashboard.render(160).join("\n")).split("/opt/long-folder-name").length - 1;
        dashboard.handleInput("J");
        expect(paths()).toBe(1);
        dashboard.handleInput(" ");
        dashboard.handleInput(" ");
        expect(paths()).toBe(2);
      });
    });

    test("is one Tab stop with the agent's name, and the agent's own pane has its stop back in a split mode", () => {
      const dashboard = denialsDashboard();
      withTerminalSize(160, 30, () => {
        expect(dashboard.render(160).join("\n")).toContain(`${REVERSE}${BOLD} agent-a  DENIALS ${RESET}`);
        const stops = (key: string, count: number) => Array.from({ length: count }, () => { dashboard.handleInput(key); return dashboard.focus; });
        expect(stops("\t", 3)).toEqual(["agent-tree", "info", "right-pane"]);
        expect(stops("\x1b[Z", 3)).toEqual(["info", "agent-tree", "right-pane"]);
        dashboard.jumpToMode("AGENT LOG");
        dashboard.handleInput("\x1b[Z");
        expect(dashboard.focus).toBe("active-agent");
        // From the agent's pane, DENIALS takes the focus only while it shows.
        dashboard.jumpToMode("DENIALS");
        expect(dashboard.denialsFocused).toBe(true);
        dashboard.jumpToMode("AGENT LOG");
        expect(dashboard.focus).toBe("active-agent");
      });
    });

    test("with no agent in a split mode, the mode's title highlights only for its own stop", () => {
      const dashboard = makeDashboard();
      withTerminalSize(160, 30, () => {
        const highlighted = (focus: "active-agent" | "right-pane") => {
          dashboard.focusManager.setFocus(focus);
          return dashboard.render(160).join("\n").includes(`${REVERSE}${BOLD} AGENT LOG ${RESET}`);
        };
        expect(highlighted("right-pane")).toBe(true);
        expect(highlighted("active-agent")).toBe(false);
      });
    });

    test("the dialog lists first, and labels, a path that opens the whole home folder", () => {
      setUserHome("/opt/me");
      try {
        const dashboard = denialsDashboard();
        dashboard.rightPane.denialsContent = parseDenials([
          ...Array.from({ length: 11 }, (_, i) => denial(`tool${i}`, 2)),
          '[2026-12-28 16:00:01] [Sandbox] file-read-data process="x" pid=1 target="/opt/me/notes" launch=l boot=b mach=1',
        ]);
        dashboard.rightPane.updateContent();
        for (let i = 0; i < 11; i++) for (const key of ["j", " "]) dashboard.handleInput(key);
        for (const key of ["K", " ", " ", "\r"]) dashboard.handleInput(key);
        const lines = assertDialog(dashboard.dialog!, "confirm").prompt.split("\n");
        expect(lines[2]).toBe("  your whole home folder: read /opt/me");
        expect(lines.at(-1)).toContain("and 2 more");
      } finally {
        resetUserHome();
      }
    });

    test("an empty repo header cannot widen a hidden denial", () => {
      const dashboard = denialsDashboard();
      const agent = dashboard.selectedAgent!;
      dashboard.handleInput(" ");
      const key = localDenialsKey(agent);
      const pending = dashboard.rightPane.denials.selectedFor(key);
      dashboard.onUpdate([agent], [makeFlatRepoHeader("other", "/repos/other"), makeFlatAgent(agent)], []);
      dashboard.agentTree.selectByRepoPath("/repos/other");
      dashboard.syncSelectedAgent();
      dashboard.jumpToMode("DENIALS");
      dashboard.focusManager.setFocus("right-pane");
      expect(dashboard.denialsFocused).toBe(false);
      dashboard.handleInput(" ");
      expect(dashboard.rightPane.denials.selectedFor(key)).toEqual(pending);
    });

    test("returning from @system DENIALS keeps a worker's pending selection", () => {
      const dashboard = denialsDashboard();
      const agent = dashboard.selectedAgent!;
      dashboard.handleInput(" ");
      const pending = selectedDenials(dashboard);
      expect(pending).toHaveLength(1);
      dashboard.onUpdate([agent], [makeFlatSystemCoordinator(), makeFlatAgent(agent)], []);
      dashboard.agentTree.selectSystemCoordinator();
      dashboard.syncSelectedAgent();
      dashboard.jumpToMode("DENIALS");
      dashboard.rightPane.denialsContent = parseDenials([denial("ib watch", 1)]);
      dashboard.rightPane.updateContent();
      dashboard.focusManager.setFocus("agent-tree");
      dashboard.handleInput("j");
      expect(dashboard.currentMode).toBe("DENIALS");
      expect(selectedDenials(dashboard)).toEqual(pending);
    });

    test("after a switch to another agent, no key acts on the first one's selection", () => {
      const dashboard = denialsDashboard();
      const approve = spyOn(agentPermissions, "approveDenials").mockResolvedValue({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      try {
        dashboard.handleInput(" ");
        dashboard.focusManager.setFocus("agent-tree");
        dashboard.handleInput("j");
        expect(dashboard.selectedAgent?.id).toBe("agent-b");
        dashboard.focusManager.setFocus("right-pane");
        for (const key of [" ", "\r"]) {
          dashboard.handleInput(key);
          expect(dashboard.dialog).toBeNull();
          expect((dashboard as any).lastSentNotice).toBe("The denials are still loading");
        }
        expect(approve).not.toHaveBeenCalled();
      } finally {
        approve.mockRestore();
      }
    });

    test("a long command takes one row of the dialog, so its buttons stay on a 24-row screen", () => {
      const dashboard = denialsDashboard();
      const long = Array.from({ length: 12 }, (_, i) => denial(`tool${i} ${"x".repeat(2500)}`, 1));
      dashboard.rightPane.denialsContent = parseDenials(long);
      dashboard.rightPane.updateContent();
      withTerminalSize(160, 24, () => {
        for (let i = 0; i < 12; i++) for (const key of [" ", "j"]) dashboard.handleInput(key);
        dashboard.handleInput("\r");
        const prompt = assertDialog(dashboard.dialog!, "confirm").prompt;
        expect(prompt).toContain("and 2 more, marked [x] in the pane");
        for (const line of prompt.split("\n").slice(2)) expect(visibleWidth(line)).toBeLessThanOrEqual(75);
      });
    });

    test("j and k stay in the pane while its list is loading or empty", () => {
      const dashboard = denialsDashboard();
      for (const content of [null, []]) {
        dashboard.rightPane.denialsContent = content;
        dashboard.rightPane.updateContent();
        dashboard.handleInput("j");
        expect(dashboard.selectedAgent?.id).toBe("agent-a");
      }
    });

    test("Space selects, and Enter lists the approvals, then approves them for the agent once confirmed", async () => {
      const dashboard = denialsDashboard();
      const approve = spyOn(agentPermissions, "approveDenials").mockResolvedValue({ ok: false, exitCode: 1, stdout: "", stderr: "resume failed" });
      try {
        dashboard.handleInput("\r");
        expect(dashboard.dialog).toBeNull();
        expect((dashboard as any).lastSentNotice).toBe("Select a denial with Space first");

        dashboard.handleInput("j");
        for (const key of [" ", " ", "j", " "]) dashboard.handleInput(key);
        const approvals: Approval[] = [{ kind: "tool", pattern: "Bash(git push:*)" }, { kind: "tool", pattern: "Bash(make)" }];
        const confirm = async () => {
          dashboard.handleInput("\r");
          const dialog = assertDialog(dashboard.dialog!, "confirm");
          expect(dialog.confirmLabel).toBe("Confirm");
          // A held Enter closes the dialog it opened; it does not approve.
          expect(dialog.focusedButton).toBe("cancel");
          dashboard.handleInput("\t");
          expect(dialog.prompt).toContain("Approve for agent-a, then refresh its sandbox? The agent restarts");
          expect(dialog.prompt).toEndWith("\n\n  Bash(git push:*)\n  Bash(make)");
          dashboard.handleInput("\r");
          // A held Enter does not start a second refresh.
          dashboard.handleInput("\r");
          expect(dashboard.dialog).toBeNull();
          expect((dashboard as any).lastSentNotice).toBe("Still refreshing the sandbox of agent-a");
          await dashboard.flushPendingActions();
        };
        await confirm();
        expect(approve.mock.calls.map(([agent, list]) => [agent.id, list])).toEqual([["agent-a", approvals]]);
        // A failure keeps the selection for another try; a success drops it.
        expect((dashboard as any).lastSentNotice).toBe("resume failed");
        expect(dashboard.rightPane.errors.map(stripAnsi).join()).toEndWith(" Approving denials for agent-a: resume failed");
        expect(selectedDenials(dashboard)).toHaveLength(2);
        approve.mockResolvedValue({ ok: true, exitCode: 0, stdout: "", stderr: "" });
        await confirm();
        expect((dashboard as any).lastSentNotice).toBe("Approved 2 for agent-a; sandbox refreshed");
        expect(selectedDenials(dashboard)).toEqual([]);
      } finally {
        approve.mockRestore();
      }
    });
  });

  test("Shift-Tab enters active-agent at pane, not [Send], under the too-small warning", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    withTerminalSize(160, 30, () => {
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // active-agent (pane)
      dashboard.handleInput("\t"); // pane → input
      dashboard.handleInput("h");
      dashboard.handleInput("\t"); // input → send
      dashboard.handleInput("\t"); // send → right-pane
    });

    withTerminalSize(MIN_TERMINAL_WIDTH - 10, 30, () => {
      expect(stripAnsi(dashboard.render(MIN_TERMINAL_WIDTH - 10).join("\n"))).toContain("Terminal too small");
      dashboard.handleInput("\x1b[Z"); // right-pane → active-agent
      expect(dashboard.focus).toBe("active-agent");
      expect(dashboard.subFocus).toBe("pane");
      expect(dashboard.inputField.getText()).toBe("h");
    });
  });

  test("Shift-Tab into active-agent with no agent selected stays at pane sub-focus", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("\x1b[Z"); // agent-tree → right-pane (wrap)
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\x1b[Z"); // right-pane → active-agent
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");
  });

  test("[/] keys work in send sub-focus (resize, not captured)", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Get to send sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send

    // Store the split pane left width before resize
    const widthBefore = dashboard.splitPane.getLeftWidth();
    dashboard.handleInput("["); // resize should work
    expect(dashboard.splitPane.getLeftWidth()).not.toBe(widthBefore);
  });

  test("[/] keys captured as text in input sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Get to input sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input

    dashboard.handleInput("[");
    // Should be captured as text, not resize
    expect(dashboard.inputField.getText()).toBe("[");
  });

  test("Escape from send sub-focus returns to pane sub-focus", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);

    // Get to send sub-focus
    dashboard.handleInput("\t"); // info
    dashboard.handleInput("\t"); // active-agent (pane)
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send

    dashboard.handleInput("\x1b"); // Escape
    expect(dashboard.focus).toBe("active-agent");
    expect(dashboard.subFocus).toBe("pane");
  });
});

describe("coordinator TmuxPoller (Phase 47c)", () => {
  test("dashboard has coordinatorPane field", () => {
    const dashboard = makeDashboard();
    expect(dashboard.coordinatorPane).toBeDefined();
    expect(dashboard.coordinatorPane).toBeInstanceOf(TmuxPaneComponent);
  });

  test("coordinatorPane is wired to sidebar", () => {
    const dashboard = makeDashboard();
    expect(dashboard.sidebar.coordinatorPane).toBe(dashboard.coordinatorPane);
  });

  test.each([
    ["codex:gpt-5.5", "  gpt-5.5 high · Context 48% left"],
    ["lmstudio:local/model", "  local/model high · ~/.itsybitsy · Context 48% left"],
  ])("uses the reported %s model in the coordinator pane", (model, footer) => {
    const dashboard = makeDashboard();
    dashboard.onUpdate([], [{ ...makeFlatSystemCoordinator(), model }], []);

    const pane = dashboard.coordinatorPane;
    pane.trimInputSeparator = true;
    pane.rawOutput = `• Standing by.\n\n› Ask Codex to do anything\n\n${footer}\n`;
    pane.parseStatusLines(80);

    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    expect(dashboard.infoPanel.render(80).join("\n")).toContain(model);
    expect(pane.statusLines).toEqual([footer]);
    expect(pane.getWrapped(80).join("\n")).toContain("Standing by.");
    expect(pane.getWrapped(80).join("\n")).not.toContain("Ask Codex");
  });

  test("startPolling and stopPolling manage coordinator poller lifecycle", () => {
    const dashboard = makeDashboard();
    // Before startPolling, coordinator pane has no output
    expect(dashboard.coordinatorPane.hasPolled).toBe(false);
    expect(dashboard.coordinatorPane.rawOutput).toBe("");

    // startPolling should not throw
    dashboard.startPolling();
    // stopPolling should clean up without error
    dashboard.stopPolling();
  });

  test("coordinator poller is paused when the system coordinator is NOT selected", () => {
    const dashboard = makeDashboard();
    // No coordinator selected at startup → coordinator pane is off-screen → poller paused
    dashboard.startPolling();
    try {
      expect(dashboard.coordinatorPollerRunning).toBe(false);
    } finally {
      dashboard.stopPolling();
    }
  });

  test("coordinator poller resumes when the system coordinator is selected, pauses when deselected", () => {
    const dashboard = makeDashboard();
    dashboard.startPolling();
    try {
      // Select the system coordinator (only entry → auto-selected)
      const coordList: FlatEntry[] = [makeFlatSystemCoordinator()];
      dashboard.onUpdate([], coordList, []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      // Its TMUX pane is now on screen → poller running
      expect(dashboard.coordinatorPollerRunning).toBe(true);

      // Switch to a regular agent → coordinator pane off screen → poller paused
      const agent = makeAgent("agent-x", "/repos/test");
      const agentList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], agentList, []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);
      expect(dashboard.coordinatorPollerRunning).toBe(false);
    } finally {
      dashboard.stopPolling();
    }
  });

  test("coordinator poller pauses in DASHBOARD view, resumes in TMUX view", () => {
    const dashboard = makeDashboard();
    dashboard.startPolling();
    try {
      const coordList: FlatEntry[] = [makeFlatSystemCoordinator()];
      dashboard.onUpdate([], coordList, []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      // Default view is TMUX → poller running
      expect(dashboard.coordinatorViewMode).toBe("TMUX");
      expect(dashboard.coordinatorPollerRunning).toBe(true);

      // Only the TMUX view should poll, including when cycling through shared panes.
      dashboard.handleInput("p");
      expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");
      expect(dashboard.coordinatorPollerRunning).toBe(false);
      dashboard.handleInput("p");
      expect(dashboard.coordinatorViewMode).toBe("AGENT LOG");
      expect(dashboard.coordinatorPollerRunning).toBe(false);
      dashboard.handleInput("n");
      dashboard.handleInput("n");
      expect(dashboard.coordinatorViewMode).toBe("TMUX");
      expect(dashboard.coordinatorPollerRunning).toBe(true);
    } finally {
      dashboard.stopPolling();
    }
  });

  test("repo-coordinator poller stays paused when no repo coordinator is visible", () => {
    const dashboard = makeDashboard();
    dashboard.startPolling();
    try {
      // Default startup: not in REPO mode, no repo coordinator → poller paused
      expect(dashboard.repoCoordinatorPollerRunning).toBe(false);

      // Selecting a regular agent keeps it paused (REPO mode not active, no coordinator)
      const agent = makeAgent("agent-y", "/repos/test");
      const agentList: FlatEntry[] = [makeFlatAgent(agent)];
      dashboard.onUpdate([agent], agentList, []);
      expect(dashboard.rightPane.repoCoordinatorAgent).toBeNull();
      expect(dashboard.repoCoordinatorPollerRunning).toBe(false);

      // Selecting a repo header with no coordinator agent in REPO mode → still paused
      const repoHeader = makeFlatRepoHeader("test", "/repos/test", true);
      const listWithHeader: FlatEntry[] = [repoHeader, makeFlatAgent(agent)];
      dashboard.onUpdate([agent], listWithHeader, []);
      dashboard.agentTree.selectByRepoPath("/repos/test");
      dashboard.onUpdate([agent], listWithHeader, []);
      expect(dashboard.rightPane.repoCoordinatorAgent).toBeNull();
      expect(dashboard.repoCoordinatorPollerRunning).toBe(false);
    } finally {
      dashboard.stopPolling();
    }
  });

  test("coordinator pane never renders in sidebar (only in main area when selected)", () => {
    const dashboard = makeDashboard();
    // Simulate coordinator poller delivering output
    dashboard.coordinatorPane.rawOutput = "Hello from coordinator\nLine 2";
    dashboard.coordinatorPane.hasPolled = true;

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      // Coordinator is NOT rendered in the sidebar — only appears in main area when selected
      expect(text).not.toContain("System Coordinator");
      expect(text).not.toContain("Hello from coordinator");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });
});

describe("coordinator lifecycle (Phase 47f)", () => {
  test("R key triggers restartSystemCoordinator when coordinator is focused", async () => {
    const dashboard = makeDashboard();
    const { coordinatorSpawnCtx } = await import("../coordinator");
    // Use the embedded default model and keep the restart's files in the fixture.
    const tempHome = await mkdtemp(join(tmpdir(), "dash-coordinator-restart-"));
    setUserHome(tempHome);
    const coordCommands: string[][] = [];
    // Record the kill and report an existing session to stop before launch.
    coordinatorSpawnCtx.set((cmd: string[]) => {
      coordCommands.push([...cmd]);
      return makeSpawnResult(0);
    });
    try {
      // Select system coordinator in agent tree to enter coordinator mode.
      // In coordinator mode, COORDINATOR_FOCUS_ORDER applies: agent-tree → info → coordinator
      const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
      dashboard.onUpdate([], flatList, []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      // Tab twice to reach coordinator focus
      dashboard.handleInput("\t"); // info
      dashboard.handleInput("\t"); // coordinator
      expect(dashboard.focus).toBe("coordinator");

      // Press R — the system coordinator is selected, so handleResume delegates
      // to handleRestartSystemCoordinator, which queues the restart via
      // executeAndRefresh.
      dashboard.handleInput("R");
      // Drain the restart before restoring the home and spawn overrides.
      await dashboard.flushPendingActions();

      // Proof the restart ran to completion within the test: kill-session was
      // issued through the injected mock, so nothing reached real tmux.
      const issued = coordCommands.map((c) => c.join(" "));
      expect(issued.some((c) => c.includes("kill-session"))).toBe(true);
      expect(dashboard.notice).toBe("System coordinator restart did not reach readiness");
    } finally {
      coordinatorSpawnCtx.reset();
      resetUserHome();
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  test("R key triggers handleResume when agent-tree is focused (not coordinator)", () => {
    const dashboard = makeDashboard();
    // Default focus is agent-tree
    expect(dashboard.focus).toBe("agent-tree");

    // R with no agent selected does nothing (handleResume checks selectedAgent)
    dashboard.handleInput("R");
    // No crash — just returns silently
  });

  test("coordinator pane shows stopped message when session dies (main area when selected)", () => {
    const dashboard = makeDashboard();
    // Select system coordinator in the agent tree so its output appears in the main area
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);

    // Simulate coordinator session dying — hasPolled but no output
    dashboard.coordinatorPane.hasPolled = true;
    dashboard.coordinatorPane.rawOutput = "";

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      // Main area renders coordinator tmux via TmuxPaneComponent (agentless mode)
      // when coordinator is selected — the session dying shows as empty pane
      expect(text).toContain("System Coordinator");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("coordinator pane shows loading message before first poll (main area when selected)", () => {
    const dashboard = makeDashboard();
    // Select system coordinator in the agent tree so its output appears in the main area
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);

    dashboard.coordinatorPane.hasPolled = false;
    dashboard.coordinatorPane.rawOutput = "";

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      // Main area renders coordinator tmux via TmuxPaneComponent (agentless mode) before first poll
      expect(text).toContain("Waiting for output");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });
});

describe("coordinator input field (Phase 49)", () => {
  /** Helper to set up a dashboard with system coordinator selected */
  function setupCoordinatorDashboard() {
    const dashboard = makeDashboard();
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);
    // selectedIndex 0 is the system-coordinator entry
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    // coordinatorMode limits focus to agent-tree, info, and coordinator
    // Set coordinatorPane output — coordinator TMUX view uses coordinatorPane in main area
    // (tmuxPane is for regular agents; coordinatorPane has its own poller)
    dashboard.tmuxPane.rawOutput = "Coordinator output";
    dashboard.tmuxPane.hasPolled = true;
    dashboard.coordinatorPane.rawOutput = "Coordinator output";
    dashboard.coordinatorPane.hasPolled = true;
    return dashboard;
  }

  /** Tab from agent-tree to coordinator (skipping info in between) */
  function tabToCoordinator(dashboard: ReturnType<typeof setupCoordinatorDashboard>) {
    dashboard.handleInput("\t"); // agent-tree → info
    dashboard.handleInput("\t"); // info → coordinator
  }

  test("coordinator input field is a separate instance from agent input field", () => {
    const dashboard = makeDashboard();
    expect(dashboard.coordinatorInputField).not.toBe(dashboard.inputField);
    expect(dashboard.coordinatorInputField).toBeInstanceOf(Object);
  });

  test("when coordinator panel is focused, input routes to coordinator input field in input sub-focus", () => {
    const dashboard = setupCoordinatorDashboard();
    // Tab to coordinator (agent-tree → info → coordinator)
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");
    dashboard.handleInput("\t"); // pane → input sub-focus

    // Type some text — should go to coordinator input field
    dashboard.handleInput("h");
    dashboard.handleInput("i");
    expect(dashboard.coordinatorInputField.getText()).toBe("hi");
    // Agent input field should remain empty
    expect(dashboard.inputField.getText()).toBe("");
  });

  test("Escape from coordinator input sub-focus clears input and returns to pane sub-focus", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");
    dashboard.handleInput("\t"); // pane → input sub-focus

    dashboard.handleInput("h");
    dashboard.handleInput("i");
    expect(dashboard.coordinatorInputField.getText()).toBe("hi");

    dashboard.handleInput("\x1b"); // Escape — returns to pane sub-focus, NOT agent-tree
    expect(dashboard.focus).toBe("coordinator");
    expect(dashboard.subFocus).toBe("pane");
    expect(dashboard.coordinatorInputField.getText()).toBe("");
  });

  test("Tab from coordinator send sub-focus cycles focus normally", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");

    // Tab through sub-focus states: pane → input → send
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("\t"); // input → send
    expect(dashboard.subFocus).toBe("send");

    // Tab again — should cycle to agent-tree
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("Shift-Tab from coordinator pane sub-focus cycles focus backwards", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");
    expect(dashboard.subFocus).toBe("pane");

    // Shift-Tab from pane sub-focus — cycles backward to info
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.focus).toBe("info");
  });

  test("Shift-Tab from agent-tree wraps into the coordinator at [Send]", () => {
    const dashboard = setupCoordinatorDashboard();
    expect(dashboard.focus).toBe("agent-tree");

    withTerminalSize(160, 30, () => {
      // Tab leaves the coordinator from [Send] to agent-tree; Shift-Tab returns there.
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.focus).toBe("coordinator");
      expect(dashboard.subFocus).toBe("send");
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.subFocus).toBe("input");
    });
  });

  test("Tab and Shift-Tab skip the coordinator's editor in its DASHBOARD view", () => {
    const dashboard = setupCoordinatorDashboard();
    dashboard.handleInput("p"); // TMUX → DASHBOARD: the input field is not drawn
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");

    withTerminalSize(160, 30, () => {
      dashboard.handleInput("\x1b[Z"); // agent-tree → coordinator (wrap)
      expect(dashboard.focus).toBe("coordinator");
      expect(dashboard.subFocus).toBe("pane");
      dashboard.handleInput("\t"); // no hidden input stop
      expect(dashboard.focus).toBe("agent-tree");
    });
  });

  test("a coordinator restart (hasPolled reset) keeps the user in its input", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    dashboard.handleInput("\t"); // pane → input
    dashboard.handleInput("a");

    // `/restart` resets the pane until its next capture; the field stays on screen.
    dashboard.coordinatorPane.hasPolled = false;
    dashboard.handleInput("\x1b[24~"); // an unbound key (F12) while it waits
    dashboard.coordinatorPane.hasPolled = true;
    dashboard.handleInput("b");

    expect(dashboard.subFocus).toBe("input");
    expect(dashboard.coordinatorInputField.getText()).toBe("ab");
  });

  test("[Send] left armed when the DASHBOARD view hides it is disarmed, keeping the draft", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    dashboard.handleInput("\t"); // pane → input
    for (const ch of "draft") dashboard.handleInput(ch);
    dashboard.handleInput("\t"); // input → send
    expect(dashboard.subFocus).toBe("send");

    dashboard.handleInput("p"); // send falls through: TMUX → DASHBOARD
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");
    dashboard.handleInput("\x1b");
    dashboard.handleInput("n"); // DASHBOARD → TMUX
    expect(dashboard.coordinatorViewMode).toBe("TMUX");
    expect(dashboard.focus).toBe("coordinator");
    expect(dashboard.subFocus).toBe("pane");
    expect(dashboard.coordinatorInputField.getText()).toBe("draft");
  });

  test("coordinator input field renders in main area when in input sub-focus", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");
    dashboard.handleInput("\t"); // pane → input sub-focus

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      dashboard.handleInput("t");
      dashboard.handleInput("e");
      dashboard.handleInput("s");
      dashboard.handleInput("t");

      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      // Input field should show the typed text with cursor in main area
      expect(text).toContain("❯ test█");
      expect(text).toContain("[Send]");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("coordinator tmux output shown in main area when coordinator selected", () => {
    const dashboard = setupCoordinatorDashboard();
    // Focus stays on agent-tree
    expect(dashboard.focus).toBe("agent-tree");

    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      // Coordinator tmux output should appear in the main area
      expect(text).toContain("Coordinator output");
      // Sidebar should not have coordinator section
      expect(text).not.toContain("System Coordinator\n");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("dashboard keybindings are suppressed in coordinator input sub-focus", () => {
    const dashboard = setupCoordinatorDashboard();
    tabToCoordinator(dashboard);
    expect(dashboard.focus).toBe("coordinator");
    dashboard.handleInput("\t"); // pane → input sub-focus

    // 'p' should be consumed as text input, not cycle pane modes
    const modeBefore = dashboard.currentMode;
    dashboard.handleInput("p");
    expect(dashboard.currentMode).toBe(modeBefore);
    expect(dashboard.coordinatorInputField.getText()).toBe("p");
  });

  test.each([
    ["inline", "hi", "[sent by user Adam]: hi"],
    ["s dialog", "hi", "[sent by user Adam]: hi"],
    ["scheduled", "later", "[sent by user Adam]: later"],
    ["after failed inline drain", "retry", "[sent by user Adam]: retry"],
    ["inline", "/login", "/login"],
    ["s dialog", " /login ", "/login"],
    ["s dialog", "!pwd", "!pwd"],
  ])("coordinator %s sends %s through the outbox as %s", async (input, message, delivered) => {
    const { setSystemCoordinatorHasSessionFn, resetSystemCoordinatorHasSessionFn } = await import("../index");
    const { setCoordinatorHome, resetCoordinatorHome, IB_COORDINATOR_SESSION } = await import("../coordinator");
    const coordHome = await mkdtemp(join(tmpdir(), "dash-coord-home-"));
    const cfgDir = await mkdtemp(join(tmpdir(), "dash-coord-cfg-"));
    setUserConfigPath(join(cfgDir, "config.json"));
    setCoordinatorHome(coordHome);
    setSystemCoordinatorHasSessionFn(async () => true);
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "────\n❯ \n────\n"));
    const sendKeys: string[][] = [];
    setSendSpawnRunner((cmd: string[]) => {
      sendKeys.push(cmd);
      if (input === "after failed inline drain" && sendKeys.length === 1) return makeSpawnResult(1);
      return makeSpawnResult();
    });

    try {
      await Bun.write(join(cfgDir, "config.json"), JSON.stringify({ user: { name: "Adam" } }));
      const dashboard = setupCoordinatorDashboard();
      if (input === "inline") {
        tabToCoordinator(dashboard);
        expect(dashboard.focus).toBe("coordinator");
        dashboard.handleInput("\t"); // pane → input sub-focus
        for (const character of message) dashboard.handleInput(character);
        dashboard.handleInput("\t"); // input → send
        dashboard.handleInput("\r");
        expect(dashboard.coordinatorInputField.getText()).toBe("");
      } else {
        dashboard.handleInput("s");
        for (const character of message) dashboard.handleInput(character);
        dashboard.handleInput("\t"); // text → cancel
        dashboard.handleInput("\t"); // cancel → send
        if (input === "scheduled") {
          dashboard.handleInput("\t"); // send → schedule
          dashboard.handleInput("\r");
          dashboard.handleInput("\r"); // one minute
          await dashboard.flushPendingActions();
          const { coordinatorOutboxDrainCtx } = await import("../coordinator");
          const { readOutbox } = await import("../outbox");
          await coordinatorOutboxDrainCtx.fn(coordHome);
          expect(sendKeys).toEqual([]);
          const [queued] = await readOutbox(coordHome);
          expect(queued!.deliverAtMs).toBeGreaterThan(Date.now());
          setSystemTime(queued!.deliverAtMs!);
          await coordinatorOutboxDrainCtx.fn(coordHome);
        } else {
          dashboard.handleInput("\r");
        }
        expect(dashboard.dialog).toBeNull();
      }

      await dashboard.flushPendingActions();

      if (input === "after failed inline drain") {
        expect(dashboard.notice).toContain("Failed to send to coordinator");
        expect(dashboard.dialog).toBeNull();
        const { coordinatorOutboxDrainCtx } = await import("../coordinator");
        await coordinatorOutboxDrainCtx.fn(coordHome);
      }
      const literal = sendKeys.find(
        (c) => c[0] === "tmux" && c[1] === "send-keys" && c[3] === "=" + IB_COORDINATOR_SESSION + ":" && c[4] === "-l" && c[5] === "--",
      );
      expect(literal?.[6]).toBe(delivered);
      // And an Enter to the same session.
      expect(sendKeys.some((c) => c[3] === "=" + IB_COORDINATOR_SESSION + ":" && c[c.length - 1] === "Enter")).toBe(true);
    } finally {
      setSystemTime();
      resetSystemCoordinatorHasSessionFn();
      resetCoordinatorHome();
      resetUserConfigPath();
      resetSendSpawnRunner();
      tmuxPollerSpawnCtx.reset();
      await rm(coordHome, { recursive: true, force: true });
      await rm(cfgDir, { recursive: true, force: true });
    }
  });

  for (const cmd of ["/restart", "/respawn"]) {
    test(`coordinator submit of '${cmd}' fresh-restarts the coordinator and does NOT send it verbatim`, async () => {
      // Parity with the Telegram /restart dispatch: typing /restart or /respawn
      // into the coordinator chat box must tear down + rebuild a FRESH session
      // (cleared marker so the prior transcript is not resumed) via
      // restartSystemCoordinatorFresh — NOT be typed into Claude's prompt. We
      // prove it by (a) driving the coordinator lifecycle spawns through the
      // injected coordinatorSpawnCtx and asserting kill-session precedes
      // new-session + a cleared marker is written, and (b) asserting the outbox
      // send runner never emitted a verbatim send-keys carrying the command.
      const {
        setCoordinatorHome, resetCoordinatorHome, coordinatorSpawnCtx,
        setCoordinatorSleepFn, resetCoordinatorSleepFn,
      } = await import("../coordinator");
      const coordHome = await mkdtemp(join(tmpdir(), "dash-restart-home-"));
      const typesHome = await mkdtemp(join(tmpdir(), "dash-restart-types-"));
      const cfgDir = await mkdtemp(join(tmpdir(), "dash-restart-cfg-"));
      setUserConfigPath(join(cfgDir, "config.json"));
      setCoordinatorHome(coordHome);
      setUserHome(typesHome);
      setCoordinatorSleepFn(async () => {});

      // coordinatorSpawnCtx / tmuxPollerSpawnCtx are SpawnContexts whose runner
      // returns a spawn-like object ({stdout, stderr, exited}) — not the flat
      // SpawnResult that setSendSpawnRunner takes. Build streams for them.
      const streamOf = (text: string): ReadableStream<Uint8Array> => {
        const enc = new TextEncoder();
        return new ReadableStream({ start(c) { c.enqueue(enc.encode(text)); c.close(); } });
      };
      const emptyStreamOf = (): ReadableStream<Uint8Array> =>
        new ReadableStream({ start(c) { c.close(); } });

      const coordCommands: string[][] = [];
      coordinatorSpawnCtx.set((cmd2: string[], _opts?: any) => {
        coordCommands.push([...cmd2]);
        const s = cmd2.join(" ");
        // has-session must report "gone" after the discard so ensure spawns anew.
        const exit = s.includes("has-session") ? 1 : 0;
        return { stdout: streamOf(""), stderr: emptyStreamOf(), exited: Promise.resolve(exit) } as any;
      });
      // waitForCoordinatorReady captures the pane via the tmux-poller spawnCtx —
      // return the ready marker so the fresh restart resolves true.
      tmuxPollerSpawnCtx.set((_cmd: string[], _opts?: any) =>
        ({ stdout: streamOf("Claude Code v1.0.0"), stderr: emptyStreamOf(), exited: Promise.resolve(0) } as any));

      const sendKeys: string[][] = [];
      setSendSpawnRunner((c: string[]) => {
        sendKeys.push(c);
        return makeSpawnResult();
      });

      try {
        const dashboard = setupCoordinatorDashboard();
        tabToCoordinator(dashboard);
        dashboard.handleInput("\t"); // pane → input sub-focus
        for (const ch of cmd) dashboard.handleInput(ch);
        dashboard.handleInput("\t"); // input → send
        dashboard.handleInput("\r");

        await dashboard.flushPendingActions();

        // Fresh-restart lifecycle ran: kill (discard) precedes new-session (ensure).
        const coordStrs = coordCommands.map((c) => c.join(" "));
        const killIdx = coordStrs.findIndex((c) => c.includes("kill-session"));
        const newIdx = coordStrs.findIndex((c) => c.includes("new-session"));
        expect(killIdx).toBeGreaterThanOrEqual(0);
        expect(newIdx).toBeGreaterThan(killIdx);

        // Cleared marker written → this is a FRESH restart, not a resume.
        const markerExists = await Bun.file(join(coordHome, "coordinator-session.cleared")).exists();
        expect(markerExists).toBe(true);

        // The command was NOT sent verbatim to the coordinator via the outbox.
        const verbatim = sendKeys.find(
          (c) => c[0] === "tmux" && c[1] === "send-keys" && c[4] === "-l" && typeof c[6] === "string" && c[6].includes(cmd),
        );
        expect(verbatim).toBeUndefined();
      } finally {
        coordinatorSpawnCtx.reset();
        tmuxPollerSpawnCtx.reset();
        resetCoordinatorHome();
        resetCoordinatorSleepFn();
        resetUserConfigPath();
        resetSendSpawnRunner();
        resetUserHome();
        await rm(coordHome, { recursive: true, force: true });
        await rm(typesHome, { recursive: true, force: true });
        await rm(cfgDir, { recursive: true, force: true });
      }
    });
  }

  test("syncSelectedAgent switches coordinator input field buffer", () => {
    const dashboard = setupCoordinatorDashboard();

    // Tab to coordinator, then Tab to input sub-focus and type
    tabToCoordinator(dashboard);
    dashboard.handleInput("\t"); // pane → input sub-focus
    dashboard.handleInput("a");
    dashboard.handleInput("b");
    expect(dashboard.coordinatorInputField.getText()).toBe("ab");

    // Switch to a non-coordinator selection
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator(), makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    // Move selection to the agent
    dashboard.handleInput("\x1b[B"); // down arrow

    // Coordinator input buffer should be saved; switching back should restore it
    dashboard.handleInput("\x1b[A"); // up arrow to coordinator
    expect(dashboard.coordinatorInputField.getText()).toBe("ab");
  });
});

describe("coordinator view mode toggling (n/p)", () => {
  function setupCoordinatorDashboard() {
    const dashboard = makeDashboard();
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    dashboard.tmuxPane.rawOutput = "Coordinator tmux output";
    dashboard.tmuxPane.hasPolled = true;
    dashboard.coordinatorPane.rawOutput = "Coordinator tmux output";
    dashboard.coordinatorPane.hasPolled = true;
    return dashboard;
  }

  test("default coordinator view mode is TMUX", () => {
    const dashboard = setupCoordinatorDashboard();
    expect(dashboard.coordinatorViewMode).toBe("TMUX");
  });

  test("p key toggles coordinator view mode from TMUX to DASHBOARD", () => {
    const dashboard = setupCoordinatorDashboard();
    expect(dashboard.coordinatorViewMode).toBe("TMUX");
    dashboard.handleInput("p");
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");
  });

  test("n and right arrow cycle backwards through the available system views", () => {
    const dashboard = setupCoordinatorDashboard();
    for (const mode of ["TREE", "DENIALS", "AGENT LOG", "DASHBOARD", "TMUX"] as const) {
      dashboard.handleInput(mode === "DENIALS" ? "\x1b[C" : "n");
      expect(dashboard.coordinatorViewMode).toBe(mode);
    }
  });

  test("p cycles from DASHBOARD through the system hook log and read-only DENIALS", async () => {
    const home = await mkdtemp(join(tmpdir(), "system-pane-"));
    setCoordinatorHome(home);
    const dashboard = setupCoordinatorDashboard();
    const log = join(home, "agent.log");
    const denial = '[2026-12-28 16:00:01] [PreToolUse] Permission denied: Bash (command="ib watch") — Only the user can run ib watch';
    const screen = () => withTerminalSize(160, 30, () => stripAnsi(dashboard.render(160).join("\n")));
    try {
      await Bun.write(log, "system log marker\n" + denial);
      dashboard.handleInput("p");
      dashboard.handleInput("p");
      await waitFor(() => dashboard.rightPane.agentLogContent !== null);
      expect(screen()).toContain("system log marker");
      dashboard.handleInput("\x1b[D");
      await waitFor(() => !dashboard.rightPane.denialsLoading);
      expect(dashboard.coordinatorViewMode).toBe("DENIALS");
      expect(screen()).toContain("ib watch");
      expect(screen()).toContain("@system has no sandbox");
      expect(screen()).not.toContain("Coordinator tmux output");
      dashboard.handleInput(";");
      expect(dashboard.coordinatorPane.scrollBack).toBe(0);
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.denialsFocused).toBe(true);
      for (const key of [" ", "\r"]) {
        dashboard.handleInput(key);
        expect(dashboard.dialog).toBeNull();
        expect(dashboard.notice).toContain("@system has no sandbox");
      }
      await Bun.write(log, denial + "\n" + denial);
      dashboard.syncSelectedAgent();
      await waitFor(() => dashboard.rightPane.denialsContent?.length === 2);
      expect(screen()).toContain("2 denial(s)");
      dashboard.handleInput("p");
      dashboard.handleInput("p");
      expect(dashboard.coordinatorViewMode).toBe("TMUX");
      expect(dashboard.denialsFocused).toBe(false);
      dashboard.jumpToMode("DENIALS");
      expect(dashboard.coordinatorViewMode).toBe("DENIALS");
      await waitFor(() => !dashboard.rightPane.denialsLoading);
    } finally {
      resetCoordinatorHome();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("n/p does not cycle right-pane modes when coordinator is selected", () => {
    const dashboard = setupCoordinatorDashboard();
    const modeBefore = dashboard.currentMode;
    dashboard.handleInput("p");
    // Right pane mode should not change — p toggles coordinator view instead
    expect(dashboard.currentMode).toBe(modeBefore);
  });

  test("n/p cycles right-pane modes normally when coordinator is NOT selected", () => {
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    const modeBefore = dashboard.currentMode;
    dashboard.handleInput("p");
    // Right pane mode should change for normal agents
    expect(dashboard.currentMode).not.toBe(modeBefore);
  });

  test("TMUX view renders coordinator output in main area", () => {
    const dashboard = setupCoordinatorDashboard();
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      expect(text).toContain("Coordinator tmux output");
      expect(text).toContain("TMUX");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("DASHBOARD view renders system dashboard table in main area", () => {
    const dashboard = setupCoordinatorDashboard();
    dashboard.handleInput("p"); // switch to DASHBOARD
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    try {
      const lines = dashboard.render(160);
      const text = lines.map(l => stripAnsi(l)).join("\n");
      expect(text).toContain("DASHBOARD");
      // Should NOT contain tmux output in main area
      expect(text).not.toContain("Coordinator tmux output");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("coordinator view mode resets to TMUX when re-entering coordinator selection", () => {
    const dashboard = setupCoordinatorDashboard();
    dashboard.handleInput("p"); // switch to DASHBOARD
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");

    // Add an agent and select it
    const agent = makeAgent("agent-a", "/repos/test");
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator(), makeFlatAgent(agent)];
    dashboard.onUpdate([agent], flatList, []);
    dashboard.handleInput("\x1b[B"); // down arrow to agent
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);

    // Return to coordinator
    dashboard.handleInput("\x1b[A"); // up arrow to coordinator
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    expect(dashboard.coordinatorViewMode).toBe("TMUX"); // reset on re-entry
  });

  test("coordinator view mode persists across watcher ticks", () => {
    const dashboard = setupCoordinatorDashboard();
    dashboard.handleInput("p"); // switch to DASHBOARD
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");

    // Simulate watcher tick (onUpdate with same data)
    const flatList: FlatEntry[] = [makeFlatSystemCoordinator()];
    dashboard.onUpdate([], flatList, []);

    // View mode should persist — not be reset
    expect(dashboard.coordinatorViewMode).toBe("DASHBOARD");
  });
});

describe("Telegram header indicator", () => {
  let dashboard: DashboardComponent;
  let origRows: number | undefined;

  beforeEach(() => {
    dashboard = makeDashboard();
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  });

  test("header hides indicator when telegramStatus is null", () => {
    const lines = dashboard.render(160);
    const header = lines[0]!;
    expect(stripAnsi(header)).toContain("ib");
    expect(stripAnsi(header)).not.toContain("Telegram");
  });

  test("header shows green indicator when telegramStatus is green", () => {
    dashboard.setTelegramStatus("green");
    const lines = dashboard.render(160);
    const header = lines[0]!;
    expect(stripAnsi(header)).toContain("Telegram");
    // GREEN is "\x1b[32m"
    expect(header).toContain("\x1b[32m●");
  });

  test("header shows red indicator when telegramStatus is red", () => {
    dashboard.setTelegramStatus("red");
    const lines = dashboard.render(160);
    const header = lines[0]!;
    expect(stripAnsi(header)).toContain("Telegram");
    // RED is "\x1b[31m"
    expect(header).toContain("\x1b[31m●");
  });

  test("header shows yellow indicator when telegramStatus is yellow", () => {
    dashboard.setTelegramStatus("yellow");
    const lines = dashboard.render(160);
    const header = lines[0]!;
    expect(stripAnsi(header)).toContain("Telegram");
    // YELLOW is "\x1b[33m"
    expect(header).toContain("\x1b[33m●");
  });

  test("Telegram indicator right-aligns at terminal width", () => {
    dashboard.setTelegramStatus("green");
    const width = 160;
    const lines = dashboard.render(width);
    const header = lines[0]!;
    expect(visibleWidth(header)).toBeLessThanOrEqual(width);
    // The visible text should end with "Telegram"
    expect(stripAnsi(header).trimEnd().endsWith("Telegram")).toBe(true);
    // Visible width should equal width - 1 (one space of padding before the right edge)
    expect(visibleWidth(header)).toBe(width - 1);
  });

  test("narrow render width truncates and does not crash", () => {
    dashboard.setTelegramStatus("green");
    const lines = dashboard.render(140);
    expect(lines.length).toBeGreaterThan(0);
    const header = lines[0]!;
    expect(visibleWidth(header)).toBeLessThanOrEqual(140);
  });
});

function collectorHealth(light: CollectorHealth["light"], heartbeatAgeMs: number | null = null): CollectorHealth {
  const state = ({ grey: "idle", green: "ok", yellow: "stale", red: "broken" } as const)[light];
  return { light, state, pid: null, heartbeatAgeMs, launches: null };
}

describe("Collector header indicator", () => {
  let dashboard: DashboardComponent;
  let origRows: number | undefined;

  beforeEach(() => {
    dashboard = makeDashboard();
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  });

  test("header hides the indicator until a status is set", () => {
    expect(stripAnsi(dashboard.render(160)[0]!)).not.toContain("Collector");
  });

  test("renders to the left of Telegram, right-aligned with it", () => {
    dashboard.setCollectorStatus(collectorHealth("green"));
    dashboard.setTelegramStatus("green");
    const width = 160;
    const header = dashboard.render(width)[0]!;
    const text = stripAnsi(header).trimEnd();
    expect(text.endsWith("● Collector  ● Telegram")).toBe(true);
    expect(visibleWidth(header)).toBe(width - 1);
  });

  test("without Telegram it right-aligns on its own", () => {
    dashboard.setCollectorStatus(collectorHealth("green"));
    const header = dashboard.render(160)[0]!;
    expect(stripAnsi(header).trimEnd().endsWith("● Collector")).toBe(true);
    expect(visibleWidth(header)).toBe(159);
  });

  test("each light uses the stoplight color; grey dims the whole indicator", () => {
    const header = (light: CollectorHealth["light"]) => {
      dashboard.setCollectorStatus(collectorHealth(light));
      return dashboard.render(160)[0]!;
    };
    expect(header("green")).toContain("\x1b[32m●\x1b[0m Collector");
    expect(header("yellow")).toContain("\x1b[33m●\x1b[0m Collector");
    expect(header("red")).toContain("\x1b[31m●\x1b[0m Collector");
    expect(header("grey")).toContain("\x1b[90m●\x1b[0m \x1b[2mCollector\x1b[0m");
  });

  test("narrow width keeps both indicators inside the line", () => {
    dashboard.setCollectorStatus(collectorHealth("yellow"));
    dashboard.setTelegramStatus("green");
    const header = dashboard.render(140)[0]!;
    expect(visibleWidth(header)).toBeLessThanOrEqual(140);
    expect(stripAnsi(header).trimEnd().endsWith("● Collector  ● Telegram")).toBe(true);
  });
});

function remoteControl(state: RemoteControlStatus["state"]): RemoteControlStatus {
  const lights = { off: null, on: "green", "pending-on": "yellow", "pending-off": "yellow", stopped: "yellow" } as const;
  return { light: lights[state], state };
}

describe("LM Studio header indicator", () => {
  test("probes at startup, refreshes after one minute, and aborts on shutdown", async () => {
    const dashboard = makeDashboard();
    const pending = Promise.withResolvers<boolean>();
    const probe = mock<(signal: AbortSignal) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(pending.promise);
    const schedule = spyOn(globalThis, "setTimeout");
    try {
      const tick = async () => {
        const index = schedule.mock.calls.findLastIndex(([, ms]) => ms === 60_000);
        expect(index).toBeGreaterThanOrEqual(0);
        clearTimeout(schedule.mock.results[index]!.value as ReturnType<typeof setTimeout>);
        const callback = schedule.mock.calls[index]![0];
        callback();
        await Promise.resolve();
      };

      dashboard.startLmStudioPolling(probe);
      expect(probe).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      expect(dashboard.render(160)[0]).toContain("\x1b[31m●\x1b[0m LM Studio");

      await tick();
      expect(probe).toHaveBeenCalledTimes(2);
      expect(dashboard.render(160)[0]).toContain("\x1b[32m●\x1b[0m LM Studio");

      await tick();
      expect(probe).toHaveBeenCalledTimes(3);
      const scheduledBeforeShutdown = schedule.mock.calls.length;
      dashboard.stopPolling();
      expect(probe.mock.calls[2]![0].aborted).toBe(true);
      pending.resolve(false);
      await Promise.resolve();
      expect(schedule.mock.calls).toHaveLength(scheduledBeforeShutdown);
      expect(dashboard.render(160)[0]).toContain("\x1b[32m●\x1b[0m LM Studio");
    } finally {
      dashboard.stopPolling();
      schedule.mockRestore();
    }
  });
});

describe("Remote Control header indicator", () => {
  let dashboard: DashboardComponent;
  let origRows: number | undefined;

  beforeEach(() => {
    dashboard = makeDashboard();
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  });

  test("hidden before the first probe and while both are off", () => {
    expect(stripAnsi(dashboard.render(160)[0]!)).not.toContain("Remote Control");
    dashboard.setRemoteControlStatus(remoteControl("off"));
    expect(stripAnsi(dashboard.render(160)[0]!)).not.toContain("Remote Control");
  });

  test("green when on; yellow in both mismatch directions", () => {
    const header = (state: RemoteControlStatus["state"]) => {
      dashboard.setRemoteControlStatus(remoteControl(state));
      return dashboard.render(160)[0]!;
    };
    expect(header("on")).toContain("\x1b[32m●\x1b[0m Remote Control");
    expect(header("pending-on")).toContain("\x1b[33m●\x1b[0m Remote Control");
    expect(header("pending-off")).toContain("\x1b[33m●\x1b[0m Remote Control");
  });

  test("sits between Collector and Telegram, right-aligned with the same spacing", () => {
    dashboard.setCollectorStatus(collectorHealth("green"));
    dashboard.setRemoteControlStatus(remoteControl("on"));
    dashboard.setTelegramStatus("green");
    const width = 160;
    const header = dashboard.render(width)[0]!;
    expect(stripAnsi(header).trimEnd().endsWith("● Collector  ● Remote Control  ● Telegram")).toBe(true);
    expect(visibleWidth(header)).toBe(width - 1);
  });

  test("follows Collector when Telegram is not configured", () => {
    dashboard.setCollectorStatus(collectorHealth("green"));
    dashboard.setRemoteControlStatus(remoteControl("pending-on"));
    const header = dashboard.render(160)[0]!;
    expect(stripAnsi(header).trimEnd().endsWith("● Collector  ● Remote Control")).toBe(true);
    expect(visibleWidth(header)).toBe(159);
  });

  test("narrow width keeps all three indicators inside the line", () => {
    dashboard.setCollectorStatus(collectorHealth("yellow"));
    dashboard.setRemoteControlStatus(remoteControl("pending-off"));
    dashboard.setTelegramStatus("green");
    const header = dashboard.render(140)[0]!;
    expect(visibleWidth(header)).toBeLessThanOrEqual(140);
    expect(stripAnsi(header).trimEnd().endsWith("● Collector  ● Remote Control  ● Telegram")).toBe(true);
  });
});

describe("Remote Control light inputs", () => {
  let dir: string;
  let settingsPath: string;
  let configured: boolean;
  let dashboard: DashboardComponent;
  let counter: ReturnType<typeof countingTui>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "itsybitsy-remote-control-"));
    settingsPath = join(dir, "settings.local.json");
    configured = true;
    dashboard = makeDashboard();
    counter = countingTui();
    dashboard.setTui(counter.tui);
    // Temp files only; never the real system-coordinator.md or settings file.
    dashboard.remoteControlProbe = { settingsPath, loadSystemCoordinatorType: async () => ({ remoteControl: configured }) };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** The settings file a launch writes. */
  const launchedWith = (on: boolean) =>
    writeFile(settingsPath, JSON.stringify(on ? { spinnerTipsEnabled: false } : { disableRemoteControl: true }));
  /** One watcher update with the system coordinator in `state` (undefined: no entry). */
  const watcherUpdate = (state?: string) =>
    dashboard.onUpdate([], state === undefined ? [] : [makeFlatSystemCoordinator(state)], []);

  test("refreshRemoteControlStatus picks up a coordinator restart on the next tick", async () => {
    // Turned on in system-coordinator.md; the running coordinator was launched with it off.
    await launchedWith(false);
    await dashboard.refreshRemoteControlStatus();
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("pending-on"));
    expect(counter.renders()).toBe(1);

    // The restart's relaunch rewrites the settings file without the key.
    await launchedWith(true);
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));
    expect(counter.renders()).toBe(2);
  });

  test("a stopped coordinator turns green to yellow once two watcher updates in a row say so", async () => {
    await launchedWith(true);
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));

    watcherUpdate("stopped");
    expect(dashboard.isSystemCoordinatorStopped()).toBe(false);
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));
    watcherUpdate("stopped");
    expect(dashboard.isSystemCoordinatorStopped()).toBe(true);
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("stopped"));
    // The stop left the settings file in place; the next tick's read keeps it yellow.
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("stopped"));

    // Started again: green on the next update.
    watcherUpdate("running");
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));
  });

  test("not configured and stopped: hidden, although the last launch had it on", async () => {
    configured = false;
    await launchedWith(true);
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("pending-off"));
    watcherUpdate("stopped");
    watcherUpdate("stopped");
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("off"));
  });

  test("only an explicit stopped counts: any other state or a missing entry starts the count over", async () => {
    await launchedWith(true);
    await dashboard.refreshRemoteControlStatus();
    for (const between of ["running", "compacting", "rate_limited", undefined]) {
      watcherUpdate("stopped");
      watcherUpdate(between);
      watcherUpdate("stopped");
      expect(dashboard.isSystemCoordinatorStopped(), String(between)).toBe(false);
      expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));
      watcherUpdate("running");
    }
  });

  test("refreshRemoteControlAfterLaunch re-reads once the startup launch ends, even a failed one", async () => {
    await launchedWith(false); // the previous run's file
    await dashboard.refreshRemoteControlStatus();
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("pending-on"));

    let endLaunch!: () => void;
    const startup = new Promise<void>((resolve) => { endLaunch = resolve; });
    const refreshed = dashboard.refreshRemoteControlAfterLaunch(startup);
    await launchedWith(true); // the startup launch writes the new file
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("pending-on"));
    endLaunch();
    await refreshed;
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));

    await launchedWith(false);
    await dashboard.refreshRemoteControlAfterLaunch(Promise.reject(new Error("launch failed")));
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("pending-on"));
  });

  test("a refresh asked for while a read is in flight runs once more after it", async () => {
    await launchedWith(true);
    configured = false;
    let releaseFirstRead: (() => void) | undefined;
    let reads = 0;
    dashboard.remoteControlProbe = {
      settingsPath,
      loadSystemCoordinatorType: async () => {
        const value = configured; // what the file says when this read looks
        if (++reads === 1) await new Promise<void>((resolve) => { releaseFirstRead = resolve; });
        return { remoteControl: value };
      },
    };
    const first = dashboard.refreshRemoteControlStatus();
    await waitFor(() => releaseFirstRead !== undefined, { message: "first read started" });
    configured = true; // changed after the first read looked
    await dashboard.refreshRemoteControlStatus(); // queued behind the first read
    releaseFirstRead!();
    await first;
    expect(reads).toBe(2);
    expect(dashboard.remoteControlStatus).toEqual(remoteControl("on"));
  });
});

describe("DashboardComponent — §17 Teams panel wiring", () => {
  let coordHome: string;

  beforeEach(async () => {
    const { setCoordinatorHome } = await import("../coordinator");
    coordHome = await mkdtemp(join(tmpdir(), "dash-teams-coord-"));
    setCoordinatorHome(coordHome);
  });

  afterEach(async () => {
    const { resetCoordinatorHome } = await import("../coordinator");
    resetCoordinatorHome();
    await rm(coordHome, { recursive: true, force: true });
  });

  // §17.1 Phase 2: effective-selection routing follows `activeSelectionSource`,
  // not `sidebarMode`. These tests set BOTH because the Phase 2 model treats
  // them as independent axes — for a team to drive the main pane it must be
  // BOTH visible (sidebarMode=teams) AND the active selection
  // (activeSelectionSource=teams).
  test("selection sync: team-anchor selection populates infoPanel.selectedTeam + channelPane.teamName", () => {
    const dashboard = makeDashboard();
    // Directly drive the Teams tree (skip the on-disk teams.json round-trip)
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1735689600, createdBy: "@system" },
    ]);
    dashboard.teamsTree.navigate(1); // selects the team-header row
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();
    expect(dashboard.channelPane.teamName).toBe("backend");
    // infoPanel.selectedTeam is populated async — refreshSelectedTeamInfo runs
    // getTeam(name); when the team isn't in the on-disk registry it CLEARS.
    // Direct render-time guarantee: channelPane.teamName tracks the team anchor.
  });

  test("selection sync: team-MEMBER selection drives the agent path (rightPane/tmuxPane/infoPanel.agent)", () => {
    const dashboard = makeDashboard();
    const tmp = "/tmp/test-repo";
    const a = makeAgent("agent-tm1", tmp);
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
      { kind: "team-member", teamName: "backend", agent: a, connector: "  " },
    ]);
    dashboard.teamsTree.navigate(1); // header
    dashboard.teamsTree.navigate(1); // member row
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();
    // Member selection populates the agent path identically to an Agents-tree select.
    expect(dashboard.rightPane.agent?.id).toBe("agent-tm1");
    expect(dashboard.tmuxPane.agent?.id).toBe("agent-tm1");
    expect(dashboard.infoPanel.agent?.id).toBe("agent-tm1");
    // And the team-mode fields are CLEAR — no stale team state.
    expect(dashboard.channelPane.teamName).toBe(null);
    expect(dashboard.infoPanel.selectedTeam).toBe(null);
  });

  test("selection sync: switching activeSelectionSource from teams back to agents clears team state", () => {
    const dashboard = makeDashboard();
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard.teamsTree.navigate(1);
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();
    expect(dashboard.channelPane.teamName).toBe("backend");

    // Switch active source back to agents — selection-sync must clear team
    // state even though sidebarMode is still "teams" (Phase 2: independent axes).
    dashboard.activeSelectionSource = "agents";
    dashboard.syncSelectedAgent();
    expect(dashboard.channelPane.teamName).toBe(null);
    expect(dashboard.infoPanel.selectedTeam).toBe(null);
  });

  test("selection sync: teams active source with no selection clears all team/agent state", () => {
    const dashboard = makeDashboard();
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();
    expect(dashboard.channelPane.teamName).toBe(null);
    expect(dashboard.infoPanel.selectedTeam).toBe(null);
    expect(dashboard.rightPane.agent).toBe(null);
    expect(dashboard.tmuxPane.agent).toBe(null);
  });

  test("j/k routes to teamsTree.navigate when sidebarMode is teams (else agentTree.moveSelection)", () => {
    const dashboard = makeDashboard();
    // Populate both trees so j/k routes have something to move over
    const tmp = "/tmp/repo-jk";
    const a1 = makeAgent("agent-jk1", tmp);
    const a2 = makeAgent("agent-jk2", tmp);
    dashboard.agentTree.setFlatList([makeFlatAgent(a1), makeFlatAgent(a2)]);
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      { kind: "team-header", teamName: "t2", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);

    // §17.1 Phase 1: with sidebarMode=agents (default), j moves the agent tree.
    const before = dashboard.agentTree.selection;
    dashboard.handleInput("j");
    // agentTree starts in no-selection; j enters selected at index 0
    const after = dashboard.agentTree.selection;
    expect(after).not.toBeNull();
    // teamsTree should NOT have advanced
    expect(dashboard.teamsTree.selection).toBeNull();

    // Reset and switch to teams sidebar mode
    const dashboard2 = makeDashboard();
    dashboard2.agentTree.setFlatList([makeFlatAgent(a1), makeFlatAgent(a2)]);
    dashboard2.teamsTree.setFlatList([
      { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      { kind: "team-header", teamName: "t2", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard2.sidebarMode = "teams";
    dashboard2.handleInput("j");
    expect(dashboard2.teamsTree.selection?.kind).toBe("team");
    // agentTree must NOT have a selection — independent (§17.1)
    expect(dashboard2.agentTree.selection).toBeNull();
  });

  test("shift+j (J) routes to teamsTree.navigateAnchor when sidebarMode is teams", () => {
    const dashboard = makeDashboard();
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      { kind: "team-header", teamName: "t2", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard.sidebarMode = "teams";
    dashboard.handleInput("J");
    // From no-selection, shift+j lands on the first team anchor
    expect(dashboard.teamsTree.selection?.kind).toBe("team");
    if (dashboard.teamsTree.selection?.kind === "team") {
      expect(dashboard.teamsTree.selection.teamName).toBe("t1");
    }
  });

  test("focus toggle (Tab) preserves each tree's selection (§17.1 independent selection)", () => {
    const dashboard = makeDashboard();
    const tmp = "/tmp/repo-tog";
    const a = makeAgent("agent-tog", tmp);
    dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    // Select in both panels
    dashboard.agentTree.selectFirstRow();
    dashboard.teamsTree.navigate(1);
    expect(dashboard.agentTree.selection).not.toBeNull();
    expect(dashboard.teamsTree.selection).not.toBeNull();

    // Switch focus to teams-tree (via setFocus — the focus move pressing '2' makes)
    dashboard.focusManager.setFocus("teams-tree");
    // Each panel's selection is preserved
    expect(dashboard.agentTree.selection).not.toBeNull();
    expect(dashboard.teamsTree.selection).not.toBeNull();

    // Switch back (equivalent to pressing '1')
    dashboard.focusManager.setFocus("agent-tree");
    expect(dashboard.agentTree.selection).not.toBeNull();
    expect(dashboard.teamsTree.selection).not.toBeNull();
  });

  test("startup auto-select still selects first agent (§17.1 user-confirmed startup)", () => {
    const dashboard = makeDashboard();
    const tmp = "/tmp/repo-startup";
    const a = makeAgent("agent-startup", tmp);
    // hasAutoSelectedFirstAgent is private; we exercise it through onUpdate
    dashboard.onUpdate([a], [makeFlatAgent(a)], []);
    expect(dashboard.agentTree.selection).not.toBeNull();
    expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-startup");
  });

  test("selecting a team triggers an immediate channelPane.load() (§17.4 refresh cadence)", () => {
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    const dashboard = makeDashboard();
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);

    // Intercept channelPane.load() to assert the selection-change path triggers it
    let loadCalls = 0;
    const originalLoad = dashboard.channelPane.load.bind(dashboard.channelPane);
    dashboard.channelPane.load = async () => { loadCalls++; return originalLoad(); };

    dashboard.teamsTree.navigate(1);
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();

    // The one-shot refreshChannel() on team selection change fires load() once;
    // render() must NOT add a second call (that would re-introduce the loop bug).
    const lines = dashboard.render(160);
    expect(lines.length).toBeGreaterThan(1);
    expect(loadCalls).toBe(1);

    // Subsequent renders MUST NOT trigger load — the timer is the only driver.
    dashboard.render(160);
    dashboard.render(160);
    expect(loadCalls).toBe(1);
  });

  test("render with activeSelectionSource=teams + no selection does NOT call channelPane.load (no teamName)", () => {
    Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
    const dashboard = makeDashboard();
    dashboard.sidebarMode = "teams";
    dashboard.activeSelectionSource = "teams";
    dashboard.syncSelectedAgent();

    let loadCalls = 0;
    dashboard.channelPane.load = async () => { loadCalls++; };
    dashboard.render(160);
    expect(loadCalls).toBe(0);
  });

  // §17.1 Phase 2 — global-selection axis is independent of sidebar visibility.
  // These tests pin the three-axis model behavior: `1`/`2`/`3` flip the
  // sidebar tab but NEVER move the active selection; j/k flip the active
  // source to whichever tree is visible (the user just declared what they're
  // selecting).
  describe("§17.1 Phase 2 — global selection independent of sidebar mode", () => {
    test("'2' toggles sidebarMode without changing activeSelectionSource", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-glob1", "/tmp/repo-glob");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.agentTree.selectFirstRow();
      expect(dashboard.sidebarMode).toBe("agents");
      expect(dashboard.activeSelectionSource).toBe("agents");
      dashboard.handleInput("2");
      expect(dashboard.sidebarMode).toBe("teams");
      // The agent is still the active selection — Phase 2 invariant.
      expect(dashboard.activeSelectionSource).toBe("agents");
      // Info / main panes still drive off the agent (syncSelectedAgent ran).
      expect(dashboard.infoPanel.agent?.id).toBe("agent-glob1");
    });

    test("'1' toggles sidebarMode back without changing activeSelectionSource", () => {
      const dashboard = makeDashboard();
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      // User pressed '2' then j to make team t1 active.
      dashboard.handleInput("2");
      dashboard.handleInput("j");
      expect(dashboard.activeSelectionSource).toBe("teams");
      // Now press '1' — sidebar shows Agents, but team stays active.
      dashboard.handleInput("1");
      expect(dashboard.sidebarMode).toBe("agents");
      expect(dashboard.activeSelectionSource).toBe("teams");
      // Main / info pane STILL drives the team channel.
      expect(dashboard.channelPane.teamName).toBe("t1");
      // '3' likewise leaves the team as the active selection.
      dashboard.handleInput("3");
      expect(dashboard.sidebarMode as string).toBe("favorites");
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.channelPane.teamName).toBe("t1");
    });

    test("j/k in the visible tree flips activeSelectionSource to that tree", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-jk", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      // Start with the Agents tree as active (default), an agent selected.
      dashboard.handleInput("j");
      expect(dashboard.activeSelectionSource).toBe("agents");
      expect(dashboard.infoPanel.agent?.id).toBe("agent-jk");
      // Press '2' to flip sidebar to teams — active source stays "agents".
      dashboard.handleInput("2");
      expect(dashboard.activeSelectionSource).toBe("agents");
      // Press j — navigates Teams (visible) tree, active source flips to "teams".
      dashboard.handleInput("j");
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.channelPane.teamName).toBe("t1");
    });

    test("'2' mirrors active agent into the Teams tree when it's a team member", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-member", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
        { kind: "team-member", teamName: "backend", agent: a, connector: "  " },
      ]);
      dashboard.agentTree.selectFirstRow();
      // User flips to Teams panel — the active agent should mirror into the
      // Teams tree's member row for visual continuity.
      dashboard.handleInput("2");
      const sel = dashboard.teamsTree.selection;
      expect(sel?.kind).toBe("agent");
      if (sel?.kind === "agent") expect(sel.agent.id).toBe("agent-member");
    });

    test("'2' leaves Teams tree in no-selection when active agent is not a team member", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-loner", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      dashboard.agentTree.selectFirstRow();
      dashboard.handleInput("2");
      // The agent is not a member — Teams tree should NOT have a selection.
      expect(dashboard.teamsTree.selection).toBeNull();
      // But the Agents tree's selection is intact — agents tree remains the source.
      expect(dashboard.activeSelectionSource).toBe("agents");
      expect(dashboard.agentTree.selection).not.toBeNull();
    });

    test("'1' mirrors active team-member into the Agents tree", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-mirror", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
        { kind: "team-member", teamName: "backend", agent: a, connector: "  " },
      ]);
      // User on teams panel with the team MEMBER as the active selection.
      dashboard.sidebarMode = "teams";
      dashboard.activeSelectionSource = "teams";
      dashboard.teamsTree.navigate(1);
      dashboard.teamsTree.navigate(1); // land on the member row
      // Now press '1' — flips visibility to agents; agents tree should mirror.
      dashboard.handleInput("1");
      expect(dashboard.agentTree.selection?.kind).toBe("agent");
      expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-mirror");
      // Active source still "teams" — visual mirror only.
      expect(dashboard.activeSelectionSource).toBe("teams");
    });

    test("'1' leaves Agents tree in no-selection when active selection is a team anchor", () => {
      const dashboard = makeDashboard();
      const a = makeAgent("agent-x", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      dashboard.handleInput("2"); // sidebar -> teams
      dashboard.handleInput("j"); // select team anchor; active=teams
      expect(dashboard.activeSelectionSource).toBe("teams");
      dashboard.handleInput("1"); // sidebar -> agents
      // Agents tree has no agent counterpart for a team anchor — deselected.
      expect(dashboard.agentTree.selection).toBeNull();
      // But the team is still the active selection — main pane drives the team.
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.channelPane.teamName).toBe("backend");
    });

    test("active source = teams + team-anchor selected: Agents tree is deselected (no counterpart)", () => {
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      const dashboard = makeDashboard();
      const a = makeAgent("agent-sup", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.agentTree.selectFirstRow();
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "t1", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      // Force Teams tree as active source while sidebar shows Agents.
      dashboard.activeSelectionSource = "teams";
      dashboard.teamsTree.navigate(1);
      dashboard.syncSelectedAgent();
      dashboard.render(160);
      // A team anchor has no Agents-tree counterpart, so the inactive Agents
      // tree is deselected by the mirror — no highlight regardless of
      // suppressSelection (which is now only used for QUESTIONS dimming).
      expect(dashboard.agentTree.selection).toBeNull();
      expect(dashboard.agentTree.suppressSelection).toBe(false);
    });

    test("active source = teams + member-agent selected that also lives in Agents tree: BOTH trees highlight", () => {
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      const dashboard = makeDashboard();
      const a = makeAgent("agent-shared", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "t1", memberCount: 1, createdEpoch: 1, createdBy: "@system" },
        { kind: "team-member", teamName: "t1", agent: a, connector: "  " },
      ]);
      // Active source = teams, select the team member.
      dashboard.activeSelectionSource = "teams";
      dashboard.teamsTree.navigate(1); // team header
      dashboard.teamsTree.navigate(1); // member
      dashboard.syncSelectedAgent();
      dashboard.render(160);
      // BOTH trees should now point at the same agent (mirror selected it in
      // the Agents tree) and neither should be suppressed.
      expect(dashboard.agentTree.selection?.kind).toBe("agent");
      if (dashboard.agentTree.selection?.kind === "agent") {
        expect(dashboard.agentTree.selection.agent.id).toBe("agent-shared");
      }
      expect(dashboard.teamsTree.selection?.kind).toBe("agent");
      expect(dashboard.agentTree.suppressSelection).toBe(false);
      expect(dashboard.teamsTree.suppressSelection).toBe(false);
    });

    test("sidebarMode=activeSelectionSource: visible tree highlights normally", () => {
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      const dashboard = makeDashboard();
      const a = makeAgent("agent-norm", "/tmp/r");
      dashboard.agentTree.setFlatList([makeFlatAgent(a)]);
      dashboard.agentTree.selectFirstRow();
      dashboard.render(160);
      // Both agree on "agents" — agentTree should NOT be suppressed (not in
      // QUESTIONS focus, the only other source of suppress).
      expect(dashboard.agentTree.suppressSelection).toBe(false);
    });

    // Phase 2 reviewer regression: when the system coordinator was the active
    // selection and the user then navigates to a team, the stale coord pointer
    // in the (now-inactive) Agents tree must NOT bleed into the render path.
    // The team channel must render, NOT the coordinator pane.
    test("stale isSystemCoordinatorSelected does NOT suppress the team channel render path", () => {
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      const dashboard = makeDashboard();

      // 1. Start with the system coordinator selected (Agents tree, active).
      const coordList: FlatEntry[] = [makeFlatSystemCoordinator()];
      dashboard.onUpdate([], coordList, []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      expect(dashboard.activeSelectionSource).toBe("agents");

      // 2. User flips to teams, then selects a team header.
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      dashboard.handleInput("2"); // sidebarMode -> teams; coord still selected in agentTree
      dashboard.handleInput("j"); // navigate teams; activeSelectionSource -> teams

      expect(dashboard.activeSelectionSource).toBe("teams");
      // §17.1 Phase 2 (refined mirror): selecting a team anchor triggers
      // `mirrorSelectionToVisibleTree` which `deselect()`s the inactive
      // Agents tree, clearing the coord pointer too. The render path's
      // active-source gating still belt-and-suspenders the team view, but
      // there is no stale coord pointer left to mishandle.
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);

      // syncSelectedAgent already routes correctly — verify and pin.
      expect(dashboard.channelPane.teamName).toBe("backend");

      // Render and assert the result is the TEAM view, not the coord view.
      const output = dashboard.render(160).join("\n");
      const plain = stripAnsi(output);

      // Team title separator shows `@backend CHAT` / `@backend LOG`.
      expect(plain).toContain("@backend CHAT");
      expect(plain).toContain("@backend LOG");
      // No "Coordinator" title — the coord title separator's signature.
      expect(plain).not.toContain("Coordinator");
    });

    // The team title tabs (@team CHAT / @team LOG) must carry the same REVERSE
    // focus highlight as the AGENT LOG tab when tabbed to. In the team view the
    // LEFT (CHAT) pane is the "active-agent" focus target and the RIGHT (LOG)
    // pane is "right-pane" (TEAMS_FOCUS_ORDER).
    test("team title tab shows the REVERSE focus highlight on the focused pane", () => {
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      const dashboard = makeDashboard();

      // Get into the team view (mirror the setup above): coordinator selected,
      // then flip to teams and navigate to the team header.
      const coordList: FlatEntry[] = [makeFlatSystemCoordinator()];
      dashboard.onUpdate([], coordList, []);
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
      ]);
      dashboard.handleInput("2"); // sidebarMode -> teams
      dashboard.handleInput("j"); // navigate to the team header
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.channelPane.teamName).toBe("backend");

      // Focused title tabs are wrapped in REVERSE+BOLD (`\x1b[7m\x1b[1m`); an
      // unfocused tab is plain BOLD (`\x1b[1m`, no preceding REVERSE).
      const REV_BOLD = "\x1b[7m\x1b[1m";

      // Focus the LOG (right) pane → @backend LOG is REVERSE, CHAT stays plain.
      dashboard.focusManager.setFocus("right-pane");
      let raw = dashboard.render(160).join("\n");
      expect(raw).toContain(`${REV_BOLD} @backend LOG `);
      expect(raw).not.toContain(`${REV_BOLD} @backend CHAT `);

      // Focus the CHAT (left) pane → @backend CHAT is REVERSE, LOG stays plain.
      dashboard.focusManager.setFocus("active-agent");
      raw = dashboard.render(160).join("\n");
      expect(raw).toContain(`${REV_BOLD} @backend CHAT `);
      expect(raw).not.toContain(`${REV_BOLD} @backend LOG `);

      // Focus the Teams tree (sidebar) → NEITHER tab is REVERSE.
      dashboard.focusManager.setFocus("teams-tree");
      raw = dashboard.render(160).join("\n");
      expect(raw).not.toContain(`${REV_BOLD} @backend CHAT `);
      expect(raw).not.toContain(`${REV_BOLD} @backend LOG `);

      // Focus the Info panel (sidebar) → NEITHER tab is REVERSE (same as tree).
      dashboard.focusManager.setFocus("info");
      raw = dashboard.render(160).join("\n");
      expect(raw).not.toContain(`${REV_BOLD} @backend CHAT `);
      expect(raw).not.toContain(`${REV_BOLD} @backend LOG `);
    });

    test("updatePollerVisibility pauses the coordinator poller when active source is teams", () => {
      const dashboard = makeDashboard();
      dashboard.startPolling();
      try {
        // 1. Coordinator selected → poller running.
        const coordList: FlatEntry[] = [makeFlatSystemCoordinator()];
        dashboard.onUpdate([], coordList, []);
        expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
        expect(dashboard.coordinatorPollerRunning).toBe(true);

        // 2. Flip to teams panel, navigate to a team — active source flips,
        //    and the mirror clears the Agents tree's coord pointer (team
        //    anchors have no Agents-tree counterpart).
        dashboard.teamsTree.setFlatList([
          { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
        ]);
        dashboard.handleInput("2");
        dashboard.handleInput("j");
        expect(dashboard.activeSelectionSource).toBe("teams");
        expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);

        // Coordinator pane is no longer rendered — poller must pause.
        expect(dashboard.coordinatorPollerRunning).toBe(false);

        // 3. Flip back to agents (sidebar) — active source still teams, so the
        //    coord pane is still NOT rendered (sidebar shows the agents tree,
        //    but the main area drives off the active team selection). Poller
        //    must stay paused.
        dashboard.handleInput("1");
        expect(dashboard.activeSelectionSource).toBe("teams");
        expect(dashboard.coordinatorPollerRunning).toBe(false);

        // 4. Press j in the agents tree — active source flips back to agents,
        //    coord row is selected again, poller resumes.
        dashboard.handleInput("j");
        expect(dashboard.activeSelectionSource).toBe("agents");
        expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
        expect(dashboard.coordinatorPollerRunning).toBe(true);
      } finally {
        dashboard.stopPolling();
      }
    });
  });

  describe("manage roster ('t' on a team anchor)", () => {
    // saveRegistry writes to `<home>/.itsybitsy/repos.json` (registry.ts resolves
    // the home dir through the injectable home seam). Isolate the home dir for
    // every test in this sub-describe so a successful or aborted test cannot
    // bleed a `repos.json` entry into the developer's real ~/.itsybitsy/.
    let homeTmp: string;
    beforeEach(async () => {
      homeTmp = await mkdtemp(join(tmpdir(), "dash-roster-home-"));
      setUserHome(homeTmp);
      await Bun.write(join(homeTmp, ".itsybitsy", "machine-name"), "studio");
      // Stub the send spawn runner. These tests plant REAL agent dirs so the
      // roster wrappers can resolve bare ids, which means teamAdd/teamRemove's
      // join/leave fan-out reaches the real delivery path and spawns real tmux
      // subprocesses (against sessions that do not exist) with the real
      // inter-keystroke delays. That is seconds of unrelated work on a busy
      // machine — enough to blow the 5s per-test timeout — and none of it is
      // what these tests assert on. Stubbing keeps the roster assertions and
      // drops the dependency on tmux.
      setSendSpawnRunner(() => makeSpawnResult());
    });
    afterEach(async () => {
      resetSendSpawnRunner();
      resetUserHome();
      await rm(homeTmp, { recursive: true, force: true });
    });

    test("opens a multi-select dialog with current members pre-toggled ON; confirm adds/removes the diff", async () => {
      const { createTeam, addMember, readTeams } = await import("../teams");
      const { saveRegistry } = await import("../registry");
      // Plant a team with one existing member.
      await createTeam("backend", "user", 1700000000);
      await addMember("backend", "agent-existing");

      const dashboard = makeDashboard();
      // Plant real agent dirs so teamAdd/teamRemove's resolveFullAgentId
      // can resolve the bare ids — the wrappers walk repos.json + agent
      // dirs rather than trusting the in-memory lastAgents list.
      const repoTmp = await mkdtemp(join(tmpdir(), "dash-roster-repo-"));
      const { writeAgentTransient } = await import("../agents");
      async function plant(id: string) {
        const agentDir = join(repoTmp, ".itsybitsy", "agents", id);
        await mkdir(agentDir, { recursive: true });
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id, tmux_session: `t-${id}` }));
        await writeAgentTransient(agentDir, {
          tmux_compacting: false,
          tmux_rate_limited: false,
          tmux_api_error: false, tmux_api_terms: false, tmux_api_safeguard: false,
          has_background_tasks: false,
          updated_at_ms: Date.now(),
          watchdog_pid: 4242,
        });
      }
      await plant("agent-existing");
      await plant("agent-new");
      const repoEntry = { path: repoTmp, name: "repo-a" };
      // saveRegistry writes to <home>/.itsybitsy/repos.json; the home dir is the
      // isolated tmp set in beforeEach, so this is sandboxed.
      await saveRegistry({ repos: [repoEntry] });
      dashboard.repos = [repoEntry];

      // Three live agents: one already a member, two not.
      const a1 = makeAgent("agent-existing", repoTmp);
      const a2 = makeAgent("agent-new", repoTmp);
      const a3 = makeAgent("agent-other", "/tmp/repo-b");
      // Inject a fake watcher exposing lastAgents — the only thing
      // handleManageRoster reads off the watcher handle.
      dashboard.watcher = {
        lastAgents: [a1, a2, a3],
        refresh: () => {},
        updateRepos: () => {},
        recheckHealth: () => {},
      } as unknown as DashboardComponent["watcher"];

      // Drive the Teams tree to a team-header selection; the manage-roster
      // dispatch keys off `activeSelectionSource === "teams"` (Phase 2
      // §17.1) — set BOTH so the team panel is the active source.
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1700000000, createdBy: "user" },
      ]);
      dashboard.teamsTree.navigate(1); // header selected
      dashboard.sidebarMode = "teams";
      dashboard.activeSelectionSource = "teams";

      // Press 't' — should open the multi-select roster dialog.
      dashboard.handleInput("t");
      await dashboard.flushPendingActions();

      const dlg = assertDialog(dashboard.dialog, "multi-select");
      expect(dlg.prompt).toContain("Manage roster: @backend");
      expect(dlg.items.length).toBe(3);
      // Pre-check state reflects current roster: only agent-existing is ON.
      expect(dlg.checked).toEqual([true, false, false]);

      // Confirm with NEW selection — keep only `agent-new` (index 1) so the
      // diff is: -agent-existing, +agent-new. The handler reads
      // `checkedIndices` directly (NOT `dlg.checked`), so passing [1] is
      // the correct way to simulate the dialog-level toggle that
      // dialog-handler.ts builds before calling onSubmit.
      dlg.onSubmit([1]);
      await dashboard.flushPendingActions();

      // Roster after the diff: agent-new added, agent-existing removed.
      const reg = await readTeams();
      expect(reg.teams["backend"]!.members).toEqual(["agent-new"]);

      await rm(repoTmp, { recursive: true, force: true });
    });

    test("'t' when the active selection is NOT a team-header opens the add-to-team picker, NOT the manage-roster dialog", async () => {
      const { createTeam, addMember } = await import("../teams");
      // Plant a team so handleAddAgentToTeam's listTeams() branch into the
      // fuzzy picker (the path it takes when at least one team exists).
      await createTeam("backend", "user", 1700000000);
      await addMember("backend", "agent-other");

      const dashboard = makeDashboard();
      const a = makeAgent("agent-sel", "/tmp/repo");
      // Set up an Agents-tree selection so handleAddAgentToTeam has a
      // selectedAgent to add. Driving onUpdate populates the tree.
      const flatList: FlatEntry[] = [makeFlatAgent(a)];
      dashboard.onUpdate([a], flatList, []);
      dashboard.watcher = {
        lastAgents: [a],
        refresh: () => {},
        updateRepos: () => {},
        recheckHealth: () => {},
      } as unknown as DashboardComponent["watcher"];

      // Active selection is in the AGENTS tree (the dashboard default).
      // Even though the teams tree carries a header row, sidebarMode is
      // "agents" and activeSelectionSource is "agents", so `t` MUST route
      // to handleAddAgentToTeam — not handleManageRoster.
      dashboard.teamsTree.setFlatList([
        { kind: "team-header", teamName: "backend", memberCount: 1, createdEpoch: 1, createdBy: "user" },
      ]);
      expect(dashboard.sidebarMode).toBe("agents");
      expect(dashboard.activeSelectionSource).toBe("agents");

      // Sanity: the auto-select on first onUpdate should have selected
      // agent-sel — the precondition for handleAddAgentToTeam to do work.
      expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-sel");

      dashboard.handleInput("t");
      // handleAddAgentToTeam uses fire-and-forget listTeams().then(...) — not
      // executeAndRefresh — so flushPendingActions doesn't track it. Wait on
      // the dialog the assertions below check, not on a fixed 50ms: the .then()
      // is gated on a real file read, so how long it takes tracks how busy the
      // machine is, and a fixed sleep asserts "no dialog opened" the moment the
      // box is loaded enough to miss the deadline.
      await waitFor(() => dashboard.dialog !== null, {
        timeoutMs: WAIT_TIMEOUT_MS,
        message: "the add-to-team picker dialog to open",
      });

      // Positive assertion: the add-to-team picker opened (fuzzy picker
      // because at least one team exists). NOT a multi-select roster.
      expect(dashboard.dialog).not.toBeNull();
      const dlg = dashboard.dialog!;
      expect(dlg.type).toBe("fuzzy");
      // Belt-and-suspenders: if any future refactor changed the dialog
      // type, this still rules out the manage-roster path explicitly.
      if (dlg.type === "multi-select") {
        expect(dlg.prompt).not.toContain("Manage roster:");
      }
    });
  });

  describe("team-member picker ('x' / 't' on a member row)", () => {
    // Same isolation as the manage-roster tests above: a private home for
    // repos.json, and a stubbed send runner so teamRemove's leave notices
    // never reach tmux.
    let homeTmp: string;
    beforeEach(async () => {
      homeTmp = await mkdtemp(join(tmpdir(), "dash-member-home-"));
      setUserHome(homeTmp);
      await Bun.write(join(homeTmp, ".itsybitsy", "machine-name"), "studio");
      setSendSpawnRunner(() => makeSpawnResult());
    });
    afterEach(async () => {
      resetSendSpawnRunner();
      resetUserHome();
      await rm(homeTmp, { recursive: true, force: true });
    });

    const header = (teamName: string): TeamFlatEntry =>
      ({ kind: "team-header", teamName, memberCount: 1, createdEpoch: 1700000000, createdBy: "user" });
    const member = (teamName: string, agent: Agent): TeamFlatEntry =>
      ({ kind: "team-member", teamName, agent, connector: "  " });

    /**
     * A dashboard whose Agents tree holds `agents` and whose Teams tree holds
     * `rows`. Both lists are set directly: onUpdate would start an async
     * rebuild of the Teams tree from teams.json that lands mid-test.
     */
    function dashboardWith(agents: Agent[], rows: TeamFlatEntry[]): DashboardComponent {
      const dashboard = makeDashboard();
      dashboard.agentTree.setFlatList(agents.map((a) => makeFlatAgent(a)));
      dashboard.teamsTree.setFlatList(rows);
      return dashboard;
    }

    test("'x' on a member row opens the picker and does NOT open the retire confirm", () => {
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
      dashboard.handleInput("2"); // Teams tab
      dashboard.handleInput("j"); // @backend
      dashboard.handleInput("j"); // its member row
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.teamsTree.selectedMember).toEqual({ teamName: "backend", agent: a });

      dashboard.handleInput("x");
      const d = assertDialog(dashboard.dialog, "select");
      expect(d.prompt).toBe(`${a.repoName}/agent-tm1 in @backend`);
      expect(d.items).toEqual([
        `Remove ${a.repoName}/agent-tm1 from @backend`,
        `Retire ${a.repoName}/agent-tm1…`,
      ]);
      expect(d.selectedIndex).toBe(0);

      // A second 'x' is swallowed by the picker, and Esc closes it: nothing ran.
      dashboard.handleInput("x");
      expect(assertDialog(dashboard.dialog, "select")).toBe(d);
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
    });

    test("'x' then the Retire row reaches the retire confirm, still unconfirmed", () => {
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
      dashboard.handleInput("2");
      dashboard.handleInput("j");
      dashboard.handleInput("j");
      dashboard.handleInput("x");
      dashboard.handleInput("j");  // down to "Retire …"
      dashboard.handleInput("\r");
      const d = assertDialog(dashboard.dialog, "confirm");
      expect(d.prompt).toBe("Retire agent agent-tm1?");
      expect(d.confirmLabel).toBe("Retire");
      expect(d.focusedButton).toBe("cancel");
      // Enter on the default Cancel button dismisses without retiring.
      dashboard.handleInput("\r");
      expect(dashboard.dialog).toBeNull();
    });

    test("'x' then the Remove row removes the agent from the team its ROW is under, and keeps the agent", async () => {
      const { createTeam, addMember, readTeams } = await import("../teams");
      const { saveRegistry } = await import("../registry");
      const { writeAgentTransient } = await import("../agents");
      const repoTmp = await mkdtemp(join(tmpdir(), "dash-member-repo-"));
      try {
        // A real agent dir: teamRemove resolves the id from disk.
        const agentDir = join(repoTmp, ".itsybitsy", "agents", "agent-two");
        await mkdir(agentDir, { recursive: true });
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-two", tmux_session: "t-agent-two" }));
        await writeAgentTransient(agentDir, {
          tmux_compacting: false,
          tmux_rate_limited: false,
          tmux_api_error: false, tmux_api_terms: false, tmux_api_safeguard: false,
          has_background_tasks: false,
          updated_at_ms: Date.now(),
          watchdog_pid: 4242,
        });
        const repoEntry = { path: repoTmp, name: "repo-a" };
        await saveRegistry({ repos: [repoEntry] });
        // The agent is on TWO teams, so it has two rows.
        await createTeam("alpha", "user", 1700000000);
        await createTeam("beta", "user", 1700000000);
        await addMember("alpha", "agent-two");
        await addMember("beta", "agent-two");

        const a = makeAgent("agent-two", repoTmp);
        const dashboard = dashboardWith([a], [
          header("alpha"), member("alpha", a),
          header("beta"), member("beta", a),
        ]);
        dashboard.repos = [repoEntry];
        dashboard.handleInput("2");
        for (let i = 0; i < 4; i++) dashboard.handleInput("j"); // the row under @beta
        expect(dashboard.teamsTree.selectedMember?.teamName).toBe("beta");

        dashboard.handleInput("x");
        dashboard.handleInput("\r"); // "Remove … from @beta" is the default row
        const confirm = assertDialog(dashboard.dialog, "confirm");
        expect(confirm.prompt).toBe(`Remove ${a.repoName}/agent-two from @beta?`);
        expect(confirm.focusedButton).toBe("cancel");
        // Still nothing removed.
        expect((await readTeams()).teams["beta"]!.members).toEqual(["agent-two"]);

        dashboard.handleInput("\t"); // to [ Remove ]
        dashboard.handleInput("\r");
        await dashboard.flushPendingActions();

        const reg = await readTeams();
        expect(reg.teams["beta"]!.members).toEqual([]);
        expect(reg.teams["alpha"]!.members).toEqual(["agent-two"]);
        // Removed from a team, not retired.
        expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(true);
        expect(dashboard.dialog).toBeNull();
      } finally {
        await rm(repoTmp, { recursive: true, force: true });
      }
    });

    test("'x' on a member row the mirror highlighted (Agents tree owns the selection) opens the picker too", () => {
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
      dashboard.handleInput("j"); // select the agent in the Agents tab
      dashboard.handleInput("2"); // show Teams: the mirror highlights its member row
      expect(dashboard.activeSelectionSource).toBe("agents");
      expect(dashboard.teamsTree.selectedMember?.teamName).toBe("backend");

      dashboard.handleInput("x");
      expect(assertDialog(dashboard.dialog, "select").items[0]).toBe(`Remove ${a.repoName}/agent-tm1 from @backend`);
    });

    test("the mirror never highlights ANOTHER repo's same-id agent, and 'x' acts on the selected agent", () => {
      // api/review is selected in the Agents tab and is on no team; the
      // roster's "review" is web/review. The mirror matches by fully
      // qualified id, so it leaves web/review's row alone.
      const selected = makeAgent("review", "/tmp/repo-api");
      selected.repoName = "api";
      const twin = makeAgent("review", "/tmp/repo-web");
      twin.repoName = "web";
      const dashboard = dashboardWith([selected], [header("backend"), member("backend", twin)]);
      dashboard.handleInput("j"); // select api/review in the Agents tab
      dashboard.handleInput("2"); // no Teams row is this agent's
      expect(dashboard.activeSelectionSource).toBe("agents");
      expect(dashboard.agentTree.selectedAgent).toBe(selected);
      expect(dashboard.teamsTree.selectedMember).toBeNull();

      // No picker offering to remove or retire web/review: `x` is the retire
      // confirm for the Agents-tree selection, as before the picker existed.
      dashboard.handleInput("x");
      expect(assertDialog(dashboard.dialog, "confirm").prompt).toBe("Retire agent review?");
      dashboard.handleInput("\x1b");

      // Once j/k puts the selection on the row itself, the row is the
      // selection and the picker is for web/review.
      dashboard.handleInput("j");
      dashboard.handleInput("j");
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.teamsTree.selectedMember?.agent).toBe(twin);
      dashboard.handleInput("x");
      expect(assertDialog(dashboard.dialog, "select").items).toEqual([
        "Remove web/review from @backend",
        "Retire web/review…",
      ]);
    });

    test("'x' with the Agents or Favorites tab showing is the retire confirm, as before", () => {
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      for (const tab of ["1", "3"]) {
        // The Teams tree owns the member selection, but its tab is not showing.
        const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
        dashboard.handleInput("2");
        dashboard.handleInput("j");
        dashboard.handleInput("j");
        dashboard.handleInput(tab);
        expect(dashboard.activeSelectionSource).toBe("teams");
        dashboard.handleInput("x");
        expect(assertDialog(dashboard.dialog, "confirm").prompt).toBe("Retire agent agent-tm1?");
      }

      // And the plain case: an agent selected in the Agents tab that happens
      // to be on a team.
      const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
      dashboard.handleInput("j");
      expect(dashboard.teamsTree.selectedMember?.teamName).toBe("backend"); // mirrored, not showing
      dashboard.handleInput("x");
      expect(assertDialog(dashboard.dialog, "confirm").prompt).toBe("Retire agent agent-tm1?");
    });

    test("'x' on a team anchor still opens the manage-team picker", async () => {
      const { createTeam, addMember } = await import("../teams");
      await createTeam("backend", "user", 1700000000);
      await addMember("backend", "agent-tm1");
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      const dashboard = dashboardWith([a], [header("backend"), member("backend", a)]);
      dashboard.handleInput("2");
      dashboard.handleInput("j"); // the @backend anchor
      dashboard.handleInput("x");
      await dashboard.flushPendingActions();
      const d = assertDialog(dashboard.dialog, "select");
      expect(d.prompt).toBe("Manage team @backend");
      expect(d.items[0]).toBe("Disband team @backend");
    });

    test("'t' on a member row offers 'Remove from @<team>' for the ROW's agent, without an Agents-tree row", async () => {
      const { createTeam, addMember } = await import("../teams");
      await createTeam("alpha", "user", 1700000000);
      await createTeam("beta", "user", 1700000000);
      await addMember("beta", "agent-tm1");
      const a = makeAgent("agent-tm1", "/tmp/repo-x");
      // No Agents-tree row for the agent (as for a per-repo coordinator).
      const dashboard = dashboardWith([], [header("alpha"), header("beta"), member("beta", a)]);
      dashboard.handleInput("2");
      for (let i = 0; i < 3; i++) dashboard.handleInput("j");
      expect(dashboard.agentTree.selectedAgent).toBeNull();

      dashboard.handleInput("t");
      // The picker opens in a .then off listTeams(), not via executeAndRefresh.
      await waitFor(() => dashboard.dialog !== null, {
        timeoutMs: WAIT_TIMEOUT_MS,
        message: "the team picker dialog to open",
      });
      const d = assertDialog(dashboard.dialog, "fuzzy");
      expect(d.prompt).toBe("Team for agent-tm1:");
      expect(d.allItems).toEqual(["alpha", "Remove from @beta", "+ Create new team…"]);
    });
  });
});

describe("C watches the opened session's attach state while its row stays selected", () => {
  /** tmux answering `list-clients` from `live`, recording every command. */
  function fakeTmux() {
    const live = { attached: false };
    const calls: string[][] = [];
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      calls.push(cmd);
      if (cmd[1] === "list-clients") return makeSpawnResult(0, live.attached ? "client-0\n" : "");
      return makeSpawnResult(0);
    });
    return { live, calls };
  }
  afterEach(() => {
    tmuxPollerSpawnCtx.reset();
  });

  test("C on a detached local agent shows [opened in terminal] once the client attaches, without selecting the row again", async () => {
    const { live } = fakeTmux();
    const open = spyOn(ghostty, "openInGhostty").mockResolvedValue({ ok: true, message: "Opened in Ghostty" });
    try {
      const dashboard = makeDashboard();
      dashboard.clientCheckIntervalMs = 10;
      const agent = makeAgent("agent-c", "/repos/local");
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      dashboard.tmuxPane.rawOutput = "agent output";
      dashboard.tmuxPane.hasPolled = true;
      const screen = () => stripAnsi(dashboard.render(160).join("\n"));
      // Detached on selection: that check does not keep polling.
      await Bun.sleep(30);
      expect(screen()).toContain("agent output");
      dashboard.handleInput("C");
      expect(open).toHaveBeenCalledWith(agent.meta.tmux_session);
      await Bun.sleep(30);
      expect(screen()).not.toContain("[opened in terminal]");
      live.attached = true;
      await waitFor(() => screen().includes("[opened in terminal]"));
      expect(dashboard.selectedAgent).toBe(agent);
      live.attached = false;
      await waitFor(() => screen().includes("agent output"));
    } finally {
      open.mockRestore();
    }
  });

  test.each([
    ["the selection's check", false],
    ["the watch C starts", true],
  ] as const)("an attach reply that arrives after stopPolling, for %s, neither restarts the timer nor changes the pane", async (_name, pressC) => {
    // Every list-clients answers "attached", but only when the test releases it.
    const replies: ((code: number) => void)[] = [];
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      if (cmd[1] !== "list-clients") return makeSpawnResult(0);
      const exited = Promise.withResolvers<number>();
      replies.push(exited.resolve);
      return { stdout: new Response("client-0\n").body, stderr: new Response("").body, exited: exited.promise };
    });
    const open = spyOn(ghostty, "openInGhostty").mockResolvedValue({ ok: true, message: "Opened in Ghostty" });
    try {
      const dashboard = makeDashboard();
      dashboard.clientCheckIntervalMs = 10;
      const agent = makeAgent("agent-late", "/repos/local");
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      await waitFor(() => replies.length === 1);
      if (pressC) {
        dashboard.handleInput("C");
        await waitFor(() => replies.length === 2);
        expect((dashboard as any).clientCheckTimer).not.toBeNull();
      }
      dashboard.stopPolling();
      expect((dashboard as any).clientCheckTimer).toBeNull();
      for (const reply of replies) reply(0);
      await Bun.sleep(30);
      expect((dashboard as any).clientCheckTimer).toBeNull();
      expect(dashboard.tmuxPane.clientAttached).toBe(false);
      // Nothing polls tmux after the stop.
      const asked = replies.length;
      await Bun.sleep(30);
      expect(replies).toHaveLength(asked);
    } finally {
      open.mockRestore();
    }
  });

  test("C on the system coordinator outside its TMUX view checks its session until the row is left, so a detach re-pins it", async () => {
    const { live, calls } = fakeTmux();
    const open = spyOn(ghostty, "openInGhostty").mockResolvedValue({ ok: true, message: "Opened in Ghostty" });
    const local = makeAgent("agent-1", "/repos/local");
    try {
      const dashboard = makeDashboard();
      dashboard.onUpdate([local], [makeFlatSystemCoordinator(), makeFlatAgent(local)], []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      (dashboard as any).coordinatorViewMode = "DASHBOARD";
      (dashboard as any).updatePaneVisibility();
      expect((dashboard as any).coordClientCheckTimer).toBeNull();
      const checked = () => calls.filter((cmd) => cmd[1] === "list-clients" && cmd[3] === `=${IB_COORDINATOR_SESSION}:`).length;
      const before = checked();
      dashboard.handleInput("C");
      expect(open).toHaveBeenCalledWith(IB_COORDINATOR_SESSION);
      expect((dashboard as any).coordClientCheckTimer).not.toBeNull();
      await waitFor(() => checked() > before);
      live.attached = true;
      await dashboard.checkCoordinatorClients();
      live.attached = false;
      await dashboard.checkCoordinatorClients();
      expect(calls.filter((cmd) => cmd[1] === "resize-window" && cmd.includes(`=${IB_COORDINATOR_SESSION}:`))).toHaveLength(1);
      // Leaving the row ends the watch.
      dashboard.handleInput("j");
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);
      const after = checked();
      await dashboard.checkCoordinatorClients();
      expect(checked()).toBe(after);
    } finally {
      open.mockRestore();
    }
  });
});

describe("capture edge jumps", () => {
  test.each(["agent", "system coordinator", "repo coordinator"] as const)("jumps the visible %s capture and resumes live follow", async target => {
    const coordinatorHome = target === "system coordinator" ? await mkdtemp(join(tmpdir(), "ib-capture-coordinator-")) : null;
    if (coordinatorHome) setCoordinatorHome(coordinatorHome);
    const history = Array.from({ length: 450 }, (_, i) => `capture row ${String(i + 1).padStart(3, "0")}`).join("\n");
    const commands: string[][] = [];
    const releaseHistory = Promise.withResolvers<number>();
    let tail = "initial live tail";
    tmuxPollerSpawnCtx.set(cmd => {
      if (cmd[1] !== "capture-pane") return makeSpawnResult(0);
      commands.push(cmd);
      return cmd[cmd.indexOf("-S") + 1] === "-"
        ? { ...makeSpawnResult(0, history), exited: releaseHistory.promise }
        : makeSpawnResult(0, tail);
    });
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });
    const dashboard = makeDashboard();
    const agent = makeAgent("worker", "/repos/capture");
    const repoCoordinator = makeAgent("repo-capture", agent.repoPath);
    repoCoordinator.meta.agentType = "repo-coordinator";
    const session = target === "system coordinator" ? IB_COORDINATOR_SESSION
      : (target === "repo coordinator" ? repoCoordinator : agent).meta.tmux_session!;
    try {
      dashboard.watcher = {
        lastAgents: [agent, repoCoordinator], lastDetectedAgents: [agent, repoCoordinator],
        lastLiveTmuxSessions: new Set(), lastTmuxPanePids: new Map(), healthReports: new Map(), repoSync: new Map(),
      } as unknown as DashboardComponent["watcher"];
      dashboard.startPolling();
      const row = target === "system coordinator" ? makeFlatSystemCoordinator()
        : target === "repo coordinator" ? makeFlatRepoHeader("capture", agent.repoPath) : makeFlatAgent(agent);
      dashboard.onUpdate([agent, repoCoordinator], [row], []);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("initial live tail"));

      const jump = dashboard.jumpCaptureToEdge(true);
      expect(commands.filter(cmd => cmd[cmd.indexOf("-S") + 1] === "-")).toEqual([
        ["tmux", "capture-pane", "-t", `=${session}:`, "-p", "-e", "-J", "-S", "-", "-E", "-"],
      ]);
      dashboard.handleInput("l");
      expect(screen()).toContain(tail);
      releaseHistory.resolve(0);
      await jump;
      expect(screen()).toContain("capture row 011");
      expect(screen()).not.toContain("capture row 010");
      dashboard.handleInput(";");
      expect(screen()).toContain("capture row 001");
      dashboard.handleInput(";");
      dashboard.handleInput("l");
      expect(screen()).toContain("capture row 011");
      expect(screen()).not.toContain("capture row 010");

      // The reply has arrived, but there has been no paint since jumping.
      await dashboard.jumpCaptureToEdge(true);
      dashboard.handleInput(";");
      dashboard.handleInput("l");
      expect(screen()).toContain("capture row 011");
      expect(screen()).not.toContain("capture row 010");

      tail = "fresh live tail";
      await dashboard.jumpCaptureToEdge(false);
      await waitFor(() => screen().includes(tail));
      expect(screen()).not.toContain("lines below");
      expect(commands.at(-1)![commands.at(-1)!.indexOf("-S") + 1]).toBe("-200");

      await dashboard.jumpCaptureToEdge(true);
      expect(screen()).toContain("capture row 001");
      let missingText = "No active tmux session";
      if (target === "system coordinator") {
        dashboard.coordinatorPane.rawOutput = "";
        missingText = "Session stopped";
      } else if (target === "repo coordinator") {
        dashboard.rightPane.repoCoordinatorOutput = "";
        missingText = "Coordinator stopped";
      } else {
        dashboard.tmuxPane.rawOutput = "";
      }
      expect(screen()).toContain(missingText);
      expect(screen()).not.toContain("capture row 001");
    } finally {
      releaseHistory.resolve(0);
      dashboard.stopPolling();
      tmuxPollerSpawnCtx.reset();
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
      if (coordinatorHome) {
        resetCoordinatorHome();
        await rm(coordinatorHome, { recursive: true, force: true });
      }
    }
  });

  test("ignores an older jump after jumping to the end and skips a covered capture", async () => {
    const commands: string[][] = [];
    const release = Promise.withResolvers<number>();
    tmuxPollerSpawnCtx.set(cmd => {
      if (cmd[1] !== "capture-pane") return makeSpawnResult(0);
      commands.push(cmd);
      return cmd[cmd.indexOf("-S") + 1] === "-"
        ? { ...makeSpawnResult(0, "late history"), exited: release.promise }
        : makeSpawnResult(0, "live tail");
    });
    const dashboard = makeDashboard();
    try {
      const agent = makeAgent("worker", "/repos/capture");
      dashboard.startPolling();
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      const jump = dashboard.jumpCaptureToEdge(true);
      expect(commands.at(-1)).toContain("-E");
      dashboard.handleInput("l");
      await dashboard.jumpCaptureToEdge(false);
      release.resolve(0);
      await jump;
      expect(dashboard.tmuxPane.captureView.hasHistory).toBe(false);

      dashboard.jumpToMode("DENIALS");
      const before = commands.length;
      await dashboard.jumpCaptureToEdge(true);
      await dashboard.jumpCaptureToEdge(false);
      expect(commands).toHaveLength(before);
    } finally {
      release.resolve(0);
      dashboard.stopPolling();
      tmuxPollerSpawnCtx.reset();
    }
  });
});

describe("a center pane with more status lines than rows", () => {
  test("keeps the active draft and Send above a long command menu", () => {
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const agent = _makeAgent({ id: "agent-menu", repoPath: "/repos/local" });
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      dashboard.focusManager.setFocus("active-agent");
      dashboard.focusManager.subFocus = "input";
      const sep = "─".repeat(1000);
      dashboard.tmuxPane.rawOutput = [
        "transcript", sep, "❯ /", sep, ...Array.from({ length: 60 }, (_, i) => `/command-${i}`),
      ].join("\n");
      dashboard.tmuxPane.hasPolled = true;
      dashboard.inputField.handleInput("please review the draft ".repeat(5) + "latest");
      const text = dashboard.render(180).map(stripAnsi).join("\n");
      expect(text).toContain("latest█");
      expect(text).toContain("[Send]");
      expect(text).toContain("/command-0");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });

  test("matches the long-menu screen fixture when the terminal is short", async () => {
    // The CLI's 60 status lines (a `/` menu) outnumber the 24-row terminal,
    // so render() gives the center pane a negative height. The rows that
    // still come out are what SplitPane and the input overlay place. The
    // fixture comes from agent/peer-and-local-share at 75ccca40, before
    // CaptureView. The footer clock reads HH:MM and the Info rows use the
    // current order, with Full id, Type and Model directly after Git Status.
    const expected = (await Bun.file(new URL("../fixtures/center-pane-long-menu.txt", import.meta.url)).text()).replace(/\n$/, "").split("\n");
    const origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const agent = _makeAgent({ id: "agent-menu", repoPath: "/repos/local" });
      agent.meta.tmux_session = "itsybitsy-abcdef01-agent-menu";
      dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
      const sep = "─".repeat(1000);
      dashboard.tmuxPane.rawOutput = [
        ...Array.from({ length: 200 }, (_, i) => `transcript ${i + 1}`),
        sep, "❯ /", sep,
        ...Array.from({ length: 60 }, (_, i) => `/command-${i}`),
      ].join("\n");
      dashboard.tmuxPane.hasPolled = true;
      dashboard.tmuxPane.scrollBack = 500;
      const lines = dashboard.render(180).map((line) => stripAnsi(line).trimEnd().replace(/^\d\d:\d\d(?=  )/, "HH:MM"));
      expect(lines).toEqual(expected);
      expect(dashboard.tmuxPane.displayHeight).toBe(-44);
      expect(dashboard.tmuxPane.scrollBack).toBe(244);
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    }
  });
});

describe("pinned-width resize side-effects", () => {
  /**
   * Install a tmux mock that records `tmux resize-window -t <target> -x <width>`
   * calls and answers `list-clients`, driven through the tmux-poller spawnCtx
   * seam (the same context resizeTmuxWindow + hasAttachedClient use). Returns
   * the recorder, which the CALLING TEST owns.
   *
   * Per-test ownership is the point. These tests drive fire-and-forget async
   * work (resizeTmuxWindow and hasAttachedClient are unawaited by the code
   * under test), and bun does not cancel a test's continuation when it times
   * out — it abandons it and starts the next test, so the orphan resumes
   * later, in the middle of a DIFFERENT test. While the recording array was a
   * describe-scoped `let` emptied in beforeEach, that orphan read and wrote the
   * next test's fixture: the observed failure was this describe's first test
   * timing out and then reporting "Expected: 3, Received: 1" as an "Unhandled
   * error between tests", i.e. against the wrong test's data entirely. Because
   * the runner closure below captures the array it created, an orphan can only
   * ever touch its own recording, so a slow or timed-out test cannot corrupt a
   * later one no matter when it resumes. (The file-scope afterEach separately
   * stops the dashboards, which kills the repeating writers — the coordinator
   * pollers and the 3s client-attach check.)
   */
  function installTmuxRecorder() {
    const resizes: { session: string; width: number }[] = [];
    // Held in an object, not a closed-over `let`, purely so the accessor below
    // reads the same box the runner does.
    const live = { clientsAttached: false };
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      if (cmd[1] === "resize-window") {
        const tIdx = cmd.indexOf("-t");
        const xIdx = cmd.indexOf("-x");
        // tmuxSessionTarget wraps the name as "=<session>:" — unwrap it.
        const target = (cmd[tIdx + 1] ?? "").replace(/^=/, "").replace(/:$/, "");
        resizes.push({ session: target, width: Number(cmd[xIdx + 1]) });
        return makeSpawnResult(0);
      }
      if (cmd[1] === "list-clients") {
        return makeSpawnResult(0, live.clientsAttached ? "client-0\n" : "");
      }
      // has-session / capture-pane / anything else: succeed with empty output.
      return makeSpawnResult(0);
    });
    return {
      /** Every resize recorded so far, in order. */
      all: resizes,
      /** Resizes recorded for one session — the shape every assertion here checks. */
      forSession: (session: string) => resizes.filter((r) => r.session === session),
      /** What the next `tmux list-clients` should report. */
      setClientsAttached(attached: boolean) { live.clientsAttached = attached; },
      /** Drop everything recorded so far (this array, never a later test's). */
      clear() { resizes.length = 0; },
    };
  }

  /**
   * Track every coordinator client-attach check the dashboard starts, so a
   * test can wait for all of them to finish before it changes the live tmux
   * state or asserts.
   *
   * Making a coordinator pane visible fires one immediate check that the
   * dashboard does NOT await (updateCoordinatorClientCheck), and the 3s
   * interval it starts fires more. Each check samples `list-clients` when it
   * starts and writes the cached attach state when it finishes, so when two
   * checks overlap after sampling different live states, the one that
   * finishes LAST wins the cache. Starting first does not mean finishing
   * first, even with the mocked tmux: hasAttachedClient's
   * `await new Response(proc.stdout).text()` resolves an empty stream later
   * than a non-empty one (measured on Bun 1.3.14: 3 microtask turns against
   * 1), so an earlier check that read "no client" finishes after a later one
   * that read "client-0" and overwrites it with a stale `false`. Bun 1.3.10
   * finished the same pair in the other order, which is how these tests used
   * to pass while silently depending on it.
   *
   * Shadowing the method on the instance catches every caller: the immediate
   * check and the interval both call this.checkCoordinatorClients(), and the
   * test's own explicit checks go through it too.
   */
  function trackCoordinatorChecks(dashboard: DashboardComponent) {
    const started: Promise<void>[] = [];
    const run = dashboard.checkCoordinatorClients.bind(dashboard);
    dashboard.checkCoordinatorClients = () => {
      const check = run();
      started.push(check);
      return check;
    };
    return {
      /** Resolve once every check started so far has finished. */
      async settle() {
        let seen = -1;
        while (seen !== started.length) {
          seen = started.length;
          await Promise.all(started);
        }
      },
    };
  }

  afterEach(() => {
    tmuxPollerSpawnCtx.reset();
  });

  test("re-pin migration resizes every live agent + the system coordinator once, to 1000", async () => {
    const tmux = installTmuxRecorder();
    const dashboard = makeDashboard();
    const agentA = makeAgent("agent-a", "/repos/test");
    const agentB = makeAgent("agent-b", "/repos/test");
    const sessionA = agentA.meta.tmux_session!;
    const sessionB = agentB.meta.tmux_session!;
    const flatList: FlatEntry[] = [makeFlatAgent(agentA), makeFlatAgent(agentB)];

    // Arm the one-time migration (boot path calls this) and fire the first update.
    dashboard.requestTmuxRepin();
    dashboard.onUpdate([agentA, agentB], flatList, []);

    // Wait for the three re-pins the assertions below check — the real
    // condition — not for a fixed number of event-loop turns. onUpdate fires
    // resizeTmuxWindow() and hasAttachedClient() without awaiting them, and the
    // turn count it takes those to reach the recorder is an implementation
    // detail; the two-turn guess this replaces (`await Promise.resolve()` then
    // `await setTimeout(0)`) held only on an idle machine. Under load a single
    // setTimeout(0) turn was measured taking seconds, blowing the whole test's
    // time budget before the assertions ran. This wait returns the instant the
    // recorder holds what the test is about to assert, so it is both more
    // robust and faster.
    await waitFor(
      () =>
        tmux.forSession(sessionA).length === 1
        && tmux.forSession(sessionB).length === 1
        && tmux.forSession(IB_COORDINATOR_SESSION).length === 1,
      {
        timeoutMs: WAIT_TIMEOUT_MS,
        message: "the re-pin migration to resize agent-a, agent-b and the system coordinator",
      },
    );

    // Every live agent session + the system coordinator pinned to 1000.
    expect(tmux.forSession(sessionA)).toEqual([{ session: sessionA, width: 1000 }]);
    expect(tmux.forSession(sessionB)).toEqual([{ session: sessionB, width: 1000 }]);
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([
      { session: IB_COORDINATOR_SESSION, width: 1000 },
    ]);
    // Every recorded resize is the pin width — nothing follows a display pane.
    expect(tmux.all.every((r) => r.width === 1000)).toBe(true);

    // Idempotent: a SECOND update does NOT re-run the migration. This is a
    // NEGATIVE assertion — "no further resize is recorded" names no condition
    // that can be polled for, so it gets the one legitimate fixed wait in this
    // test: a single turn for anything the second onUpdate might have queued,
    // then a count that must not have moved.
    const before = tmux.all.length;
    dashboard.onUpdate([agentA, agentB], flatList, []);
    await Bun.sleep(0);
    expect(tmux.all.length).toBe(before);
  });

  test("migration re-pins the system coordinator even when there are ZERO agents", async () => {
    const tmux = installTmuxRecorder();
    const dashboard = makeDashboard();
    dashboard.requestTmuxRepin();
    dashboard.onUpdate([], [], []); // empty flatList
    // Wait on the coordinator re-pin itself — the assertion that follows.
    await waitFor(() => tmux.forSession(IB_COORDINATOR_SESSION).length === 1, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the migration to re-pin the system coordinator with zero agents",
    });
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([
      { session: IB_COORDINATOR_SESSION, width: 1000 },
    ]);
  });

  test("coordinator detach transition re-pins the displayed coordinator once, to 1000", async () => {
    const tmux = installTmuxRecorder();
    const dashboard = makeDashboard();
    const checks = trackCoordinatorChecks(dashboard);
    // Make the system coordinator the displayed pane so checkCoordinatorClients
    // considers IB_COORDINATOR_SESSION (onUpdate auto-selects it).
    //
    // Selecting it also makes updateCoordinatorClientCheck start the 3s
    // client-attach interval and fire one immediate, UNAWAITED check, which
    // samples "no client". Let it finish before tick 1 stages an attach. Left
    // running, it overlaps tick 1 and can finish after it (see
    // trackCoordinatorChecks): it then reads wasAttached=true from tick 1,
    // records the detach re-pin itself with its stale "no client", and tick 2
    // finds no transition left to observe. The interval it started is
    // cancelled by the file-scope afterEach (stopPolling), which is what stops
    // it ticking into a later test's recorder.
    dashboard.onUpdate([], [makeFlatSystemCoordinator()], []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    await checks.settle();
    // Ignore any resizes from selection wiring (there should be none — the pin
    // means nothing follows the pane) so the assertions below measure only the
    // detach transition.
    tmux.clear();

    // Tick 1: a client is attached — record the attached state, no re-pin.
    tmux.setClientsAttached(true);
    await dashboard.checkCoordinatorClients();
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([]);

    // Tick 2: the client detached — exactly one re-pin to 1000.
    tmux.setClientsAttached(false);
    await dashboard.checkCoordinatorClients();
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([
      { session: IB_COORDINATOR_SESSION, width: 1000 },
    ]);

    // Tick 3: still detached — no duplicate re-pin (transition already consumed).
    await dashboard.checkCoordinatorClients();
    expect(tmux.forSession(IB_COORDINATOR_SESSION).length).toBe(1);
  });

  test("detach that happens WHILE the coordinator is off-screen still re-pins on return (state preserved across visibility)", async () => {
    // The missed-detach scenario: attach observed while visible → navigate away
    // (pane hidden, timer stops) → Ghostty detaches while away → navigate back.
    // The last-observed attach state must survive the away period so the return
    // check sees the attached→detached transition and re-pins. If _coordClient-
    // Attached were dropped on hide, wasAttached would read false on return and
    // the window would stay stuck at the Ghostty width forever.
    const tmux = installTmuxRecorder();
    const dashboard = makeDashboard();
    const checks = trackCoordinatorChecks(dashboard);
    const agent = makeAgent("agent-a", "/repos/test");

    // Visible + attached: observe the attached state (no re-pin yet).
    // Selecting the coordinator fires an immediate UNAWAITED check that samples
    // "no client". Let it finish before staging the attach. Left running, it
    // can finish after the explicit check below (see trackCoordinatorChecks),
    // overwrite attached=true with its stale false and re-pin while we are
    // away, which also erases the attach state this test needs preserved.
    dashboard.onUpdate([], [makeFlatSystemCoordinator()], []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    await checks.settle();
    tmux.setClientsAttached(true);
    await dashboard.checkCoordinatorClients();
    tmux.clear();

    // Navigate AWAY (select a regular agent): the coordinator is no longer
    // visible, so a check now computes no visible coordinator sessions and does
    // not touch its preserved attach state.
    dashboard.onUpdate([agent], [makeFlatAgent(agent)], []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(false);
    // Ghostty detaches while we're away.
    tmux.setClientsAttached(false);
    await dashboard.checkCoordinatorClients(); // no visible coord → no-op, state kept
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([]);

    // Navigate BACK to the coordinator: the re-selection's immediate check
    // meets the preserved wasAttached=true with the now-detached live state
    // → exactly one re-pin. Settle that check instead of polling for the
    // re-pin, so the count asserted is final, not just the first value a
    // poll happened to see.
    dashboard.onUpdate([], [makeFlatSystemCoordinator()], []);
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    await checks.settle();
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([
      { session: IB_COORDINATOR_SESSION, width: 1000 },
    ]);
    // Exactly one re-pin total across the return: a further check while still
    // detached finds the transition already consumed and does not re-pin.
    await dashboard.checkCoordinatorClients();
    expect(tmux.forSession(IB_COORDINATOR_SESSION)).toEqual([
      { session: IB_COORDINATOR_SESSION, width: 1000 },
    ]);
  });
});

describe("Git Status commit count (§11.4)", () => {
  afterEach(() => {
    gitStatusSpawnCtx.reset();
  });

  /**
   * Fake git for the Git Status probes. Returns the array it records every
   * `rev-list` range into, and answers 5 for a range against `main` and 3 for
   * a range against a manager's branch, so a test can tell the two apart.
   * An earlier test's probe can still be running: only this repo's count.
   */
  function fakeGit(): string[] {
    const ranges: string[] = [];
    gitStatusSpawnCtx.set((cmd: string[]) => {
      if (cmd.includes("rev-list")) {
        const range = cmd[cmd.length - 1]!;
        if (cmd[2]!.startsWith("/tmp/repo-git-count/")) ranges.push(range);
        return makeSpawnResult(0, range.startsWith("refs/heads/main..") ? "5\n" : "3\n");
      }
      if (cmd.includes("rev-parse")) return makeSpawnResult(0, "abc1234\n");
      return makeSpawnResult(0, "");
    });
    return ranges;
  }

  test("counts against the manager's branch for an agent with a manager", async () => {
    const ranges = fakeGit();
    const dashboard = makeDashboard();
    const child = makeAgent("agent-child", "/tmp/repo-git-count");
    child.meta.manager = "agent-mgr";
    dashboard.onUpdate([child], [makeFlatAgent(child)], []);

    await waitFor(() => dashboard.infoPanel.gitCommitCount === 3, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the commit count against the manager's branch",
    });
    expect(ranges).toEqual(["agent/agent-mgr..HEAD"]);
    expect(dashboard.infoPanel.gitHead).toBe("abc1234");
  });

  test("counts a coordinator's worker commits and opens O against the live shared checkout HEAD", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ib-dashboard-shared-head-"));
    const worker = makeAgent("agent-child", repo);
    worker.meta.manager = "repo-coord";
    const worktree = runtimeNames.agentWorktree(repo, worker.id);
    const git = (cwd: string, ...args: string[]) => Bun.$`git ${args}`.cwd(cwd).quiet().then(result => result.text().trim());
    const commit = (cwd: string, message: string, ...args: string[]) => git(cwd, "-c", "user.name=test", "-c", "user.email=test@example.org",
      "-c", "commit.gpgsign=false", "commit", "-qm", message, ...args);
    try {
      await git(repo, "init", "-qb", "main", "--template=");
      await commit(repo, "base", "--allow-empty");
      await git(repo, "switch", "-qc", "topic/shared");
      await Bun.write(join(repo, "existing.txt"), "shared before spawn\n");
      await git(repo, "add", "existing.txt");
      await commit(repo, "shared existing commit");
      await Bun.write(join(runtimeNames.agentDir(repo, "repo-coord"), "meta.json"),
        JSON.stringify({ id: "repo-coord", worktree: false, agentType: "repo-coordinator" }));
      await git(repo, "worktree", "add", "-qb", `agent/${worker.id}`, worktree, "HEAD");
      expect(await git(repo, "branch", "--list", "agent/repo-coord")).toBe("");
      await Bun.write(join(worktree, "worker.txt"), "worker change\n");
      await git(worktree, "add", "worker.txt");
      await commit(worktree, "worker commit");
      await Bun.write(join(repo, "later.txt"), "manager change\n");
      await git(repo, "add", "later.txt");
      await commit(repo, "shared commit after spawn");
      const sharedTip = await git(repo, "rev-parse", "HEAD");

      gitStatusSpawnCtx.set(Bun.spawn as SpawnFn);
      const tool = join(repo, "diff-tool");
      await writeFile(tool, '#!/bin/sh\nprintf "%s\\n" "$1" > ../diff-ref\nexec git diff "$1" -- > ../diff-output\n', { mode: 0o700 });
      const dashboard = makeDashboard();
      dashboard.diffTool = tool;
      dashboard.onUpdate([worker], [makeFlatAgent(worker)], []);
      await waitFor(() => dashboard.infoPanel.gitCommitCount === 1, { message: "the shared checkout commit count" });
      expect(dashboard.infoPanel.gitHead).toBe(await git(worktree, "rev-parse", "--short", "HEAD"));

      dashboard.handleInput("O");
      await waitFor(() => dashboard.notice === `Opened diff vs shared checkout HEAD in ${tool}` &&
        !agentActions.getDiffToolLaunching() && agentActions.getActiveDiffProc() === null, { message: "the shared checkout diff tool" });
      const workerDir = runtimeNames.agentDir(repo, worker.id);
      expect((await Bun.file(join(workerDir, "diff-ref")).text()).trim()).toBe(sharedTip);
      const patch = await Bun.file(join(workerDir, "diff-output")).text();
      expect(patch).toContain("+worker change");
      expect(patch).toContain("-manager change");
      expect(patch).not.toContain("existing.txt");
    } finally {
      agentActions.killActiveDiffProc();
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("counts against main for an agent with no manager", async () => {
    const ranges = fakeGit();
    const dashboard = makeDashboard();
    const top = makeAgent("agent-top", "/tmp/repo-git-count");
    top.meta.manager = null;
    dashboard.onUpdate([top], [makeFlatAgent(top)], []);

    await waitFor(() => dashboard.infoPanel.gitCommitCount === 5, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the commit count against main",
    });
    expect(ranges).toEqual(["refs/heads/main..HEAD"]);
  });

  test("a selection change clears the count, then probes the new agent", async () => {
    const ranges = fakeGit();
    const dashboard = makeDashboard();
    const top = makeAgent("agent-top", "/tmp/repo-git-count");
    top.meta.manager = null;
    const child = makeAgent("agent-child", "/tmp/repo-git-count");
    child.meta.manager = "agent-mgr";
    dashboard.onUpdate([top, child], [makeFlatAgent(top), makeFlatAgent(child)], []);
    await waitFor(() => dashboard.infoPanel.gitCommitCount === 5, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the first agent's commit count",
    });

    dashboard.agentTree.moveSelection(1);
    dashboard.syncSelectedAgent();
    // Reset is synchronous: the previous agent's count never shows for the new one.
    expect(dashboard.infoPanel.agent?.id).toBe("agent-child");
    expect(dashboard.infoPanel.gitCommitCount).toBeNull();
    expect(dashboard.infoPanel.gitHead).toBeNull();

    await waitFor(() => dashboard.infoPanel.gitCommitCount === 3, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the second agent's commit count",
    });
    expect(ranges).toEqual(["refs/heads/main..HEAD", "agent/agent-mgr..HEAD"]);
  });
});

/** A TUI stand-in that only counts requestRender() calls. */
function countingTui(): { tui: TUI; renders: () => number } {
  let renders = 0;
  const tui = { requestRender: () => { renders++; } } as unknown as TUI;
  return { tui, renders: () => renders };
}

describe("footer clock", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("formats 24-hour HH:MM with no seconds", () => {
    expect(formatFooterClock(new Date(2026, 9, 5, 0, 7, 59))).toBe("00:07");
    expect(formatFooterClock(new Date(2026, 9, 5, 9, 5, 0))).toBe("09:05");
    expect(formatFooterClock(new Date(2026, 9, 5, 23, 59, 30))).toBe("23:59");
  });

  test("the status bar shows HH:MM", () => {
    setSystemTime(new Date(2026, 9, 5, 14, 3, 27));
    const dashboard = makeDashboard();
    const rows = (dashboard as any).statusBar.render(160).map((l: string) => stripAnsi(l));
    expect(rows[1]).toStartWith("14:03  @: jump");
  });

  test("startPolling renders at the next minute boundary, then re-arms for the following one", () => {
    // Hand the timeouts to the test (the poller tests do the same for
    // setInterval), so the boundary render fires without waiting a minute.
    const g = globalThis as unknown as {
      setTimeout: (fn: () => void, ms?: number) => unknown;
      clearTimeout: (handle?: unknown) => void;
    };
    const realSetTimeout = g.setTimeout;
    const realClearTimeout = g.clearTimeout;
    const armed: { fn: () => void; ms: number; handle: object }[] = [];
    g.setTimeout = (fn: () => void, ms = 0) => {
      const handle = {};
      armed.push({ fn, ms, handle });
      return handle;
    };
    g.clearTimeout = (handle?: unknown) => {
      const i = armed.findIndex((a) => a.handle === handle);
      if (i !== -1) armed.splice(i, 1);
      else realClearTimeout(handle);
    };
    try {
      const dashboard = makeDashboard();
      const counter = countingTui();
      dashboard.setTui(counter.tui);
      setSystemTime(new Date(2026, 9, 5, 14, 3, 27, 250));
      dashboard.startPolling();

      // 32.75s to 14:04:00.000.
      const first = armed.find((a) => a.ms === 32_750);
      expect(first).toBeDefined();
      const before = counter.renders();

      setSystemTime(new Date(2026, 9, 5, 14, 4, 0, 10));
      first!.fn();
      expect(counter.renders()).toBe(before + 1);
      // Re-armed from the real clock: 59.99s to 14:05:00.000.
      expect(armed.some((a) => a.ms === 59_990)).toBe(true);

      dashboard.stopPolling();
      expect(armed.some((a) => a.ms === 59_990)).toBe(false);
    } finally {
      g.setTimeout = realSetTimeout;
      g.clearTimeout = realClearTimeout;
    }
  });
});

describe("idle render checks", () => {
  test("setTelegramStatus renders only when the status changes", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);

    dashboard.setTelegramStatus("green");
    dashboard.setTelegramStatus("green");
    dashboard.setTelegramStatus("green");
    expect(counter.renders()).toBe(1);

    dashboard.setTelegramStatus("red");
    expect(counter.renders()).toBe(2);
  });

  test("setTelegramConnection drives the light and keeps the view for help; renders only on a light change", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);
    const connected = { state: "connected" as const, lastError: null, lastErrorAt: null, outboxPending: 0 };

    dashboard.setTelegramConnection({ state: "connecting", lastError: null, lastErrorAt: null, outboxPending: 0 });
    expect(dashboard.render(160)[0]!).toContain("\x1b[33m●\x1b[0m Telegram");
    dashboard.setTelegramConnection(connected);
    expect(dashboard.render(160)[0]!).toContain("\x1b[32m●\x1b[0m Telegram");
    const rendersBefore = counter.renders();
    // A new error or pending count with the same light: the view updates for
    // the help panel, but the header does not re-render.
    dashboard.setTelegramConnection({ ...connected, outboxPending: 3 });
    expect(counter.renders()).toBe(rendersBefore);
    expect(dashboard.telegramConnection?.outboxPending).toBe(3);
    dashboard.setTelegramConnection({ state: "reconnecting", lastError: "HTTP 502", lastErrorAt: 1, outboxPending: 3 });
    expect(dashboard.render(160)[0]!).toContain("\x1b[33m●\x1b[0m Telegram");
    dashboard.setTelegramConnection({ state: "disabled", lastError: "bot token rejected (HTTP 401)", lastErrorAt: 1, outboxPending: 0 });
    expect(dashboard.render(160)[0]!).toContain("\x1b[31m●\x1b[0m Telegram");
    dashboard.setTelegramConnection(null);
    expect(stripAnsi(dashboard.render(160)[0]!)).not.toContain("Telegram");
    expect(dashboard.telegramConnection).toBeNull();
  });

  test("setCollectorStatus renders only when the light changes", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);

    dashboard.setCollectorStatus(collectorHealth("green", 900));
    // Every 5s probe sees a new heartbeat age; the light is unchanged.
    dashboard.setCollectorStatus(collectorHealth("green", 1100));
    dashboard.setCollectorStatus(collectorHealth("green", 700));
    expect(counter.renders()).toBe(1);
    // The newest probe is kept for the help panel even without a render.
    expect(dashboard.collectorStatus?.heartbeatAgeMs).toBe(700);

    dashboard.setCollectorStatus(collectorHealth("yellow", 12_000));
    expect(counter.renders()).toBe(2);
  });

  test("setRemoteControlStatus renders only when the light changes", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);

    // Hidden before the first probe and hidden after it: nothing to draw.
    dashboard.setRemoteControlStatus(remoteControl("off"));
    dashboard.setRemoteControlStatus(remoteControl("off"));
    expect(counter.renders()).toBe(0);

    dashboard.setRemoteControlStatus(remoteControl("pending-on"));
    expect(counter.renders()).toBe(1);
    // Still yellow; the newest probe is kept for the help panel without a render.
    dashboard.setRemoteControlStatus(remoteControl("pending-on"));
    dashboard.setRemoteControlStatus(remoteControl("pending-off"));
    expect(counter.renders()).toBe(1);
    expect(dashboard.remoteControlStatus?.state).toBe("pending-off");

    dashboard.setRemoteControlStatus(remoteControl("on"));
    expect(counter.renders()).toBe(2);
    dashboard.setRemoteControlStatus(remoteControl("off"));
    expect(counter.renders()).toBe(3);
  });

  test("a refreshed Teams tree renders only when the Teams tree can be on screen", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "itsybitsy-teams-render-"));
    setUserHome(tempHome);
    try {
      const dashboard = makeDashboard();
      const counter = countingTui();
      dashboard.setTui(counter.tui);

      // Agents tab, Agents selection: the Teams tree is not drawn.
      await (dashboard as any).refreshTeamsTree([]);
      expect(counter.renders()).toBe(0);

      // Teams tab visible: the refreshed list must show.
      dashboard.setSidebarMode("teams");
      await (dashboard as any).refreshTeamsTree([]);
      expect(counter.renders()).toBe(1);

      // Agents tab again, but the Teams tree owns the selection (main area).
      dashboard.setSidebarMode("agents");
      dashboard.setActiveSelectionSource("teams");
      await (dashboard as any).refreshTeamsTree([]);
      expect(counter.renders()).toBe(2);
    } finally {
      resetUserHome();
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  test("an unchanged usage reading does not render", async () => {
    const reading = { sessionPct: 10, weeklyPct: 20, sessionReset: "1h", weeklyReset: "2d" };
    let current = { ...reading };
    // A Codex log reading that resets in 30d 0h 30m, so its "30d 0h" text does not change between refreshes.
    const codexLog = {
      rateLimits: { primary: { used_percent: 30, window_minutes: 10080, resets_at: Date.now() / 1000 + 30 * 86_400 + 1_800 }, secondary: null },
      observedAtMs: Date.now(),
    };
    usageFetchCtx.set({
      readClaudeUsage: async () => ({ data: { ...current }, error: false }),
      fetchGeminiUsage: async () => ({ data: null, error: false }),
      readCodexLogUsage: async () => ({ ...codexLog }),
      fetchCodexLiveUsage: async () => ({ reading: null, error: "inert test fetcher" }),
    });
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);

    // The first readings render once each: claude, then codex.
    (dashboard as any).refreshUsage();
    await waitFor(() => (dashboard as any).statusBar.claudeUsage !== null && (dashboard as any).statusBar.codexUsage !== null, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the first claude and codex usage readings",
    });
    expect(counter.renders()).toBe(2);

    // Same values in new objects: no render.
    (dashboard as any).refreshUsage();
    await Bun.sleep(25);
    expect(counter.renders()).toBe(2);

    current = { ...reading, sessionPct: 11 };
    (dashboard as any).refreshUsage();
    await waitFor(() => (dashboard as any).statusBar.claudeUsage.sessionPct === 11, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the changed claude usage reading",
    });
    expect(counter.renders()).toBe(3);
  });

  test("a coordinator pane reset is refilled by the next poll even when the capture is unchanged", async () => {
    // The pollers deliver only changed output. resetForAgent() (run after a
    // coordinator restart) clears the pane on the SAME session, so without a
    // re-delivery a still-dead coordinator would sit on "Waiting for output..."
    // instead of "Session stopped".
    tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
    try {
      const dashboard = makeDashboard();
      dashboard.startPolling();
      dashboard.onUpdate([], [makeFlatSystemCoordinator()], []);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      await waitFor(() => dashboard.coordinatorPane.hasPolled, {
        timeoutMs: WAIT_TIMEOUT_MS,
        message: "the coordinator pane's first (failed) capture",
      });
      expect(dashboard.coordinatorPane.rawOutput).toBe("");

      dashboard.coordinatorPane.resetForAgent();
      expect(dashboard.coordinatorPane.hasPolled).toBe(false);
      // The next 1s tick captures the same failure and must deliver it.
      await waitFor(() => dashboard.coordinatorPane.hasPolled, {
        timeoutMs: WAIT_TIMEOUT_MS,
        message: "the capture after the pane reset",
      });
      expect(dashboard.coordinatorPane.rawOutput).toBe("");
    } finally {
      tmuxPollerSpawnCtx.reset();
    }
  });
});

/**
 * A real pi-tui TUI over an inert terminal, initially stopped. Layout tests
 * call compositeOverlays() directly to inspect the rows without running
 * doRender(), which writes a crash log under the real home on an over-width row.
 */
function overlayTui(width: number, height: number, write: (data: string) => void = () => {}): {
  tui: TUI;
  composite: (lines: string[]) => string[];
  resize: (columns: number, rows: number) => void;
  sendInput: (data: string) => void;
} {
  const terminal = {
    start() {}, stop() {}, async drainInput() {}, write,
    get columns() { return width; }, get rows() { return height; },
    get kittyProtocolActive() { return false; },
    moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
  };
  const tui = new TUI(terminal);
  tui.stop();
  const internals = tui as unknown as {
    compositeOverlays(lines: string[], width: number, height: number): string[];
    handleInput(data: string): void;
  };
  return {
    tui,
    composite: (lines) => internals.compositeOverlays(lines, width, height),
    resize(columns, rows) { width = columns; height = rows; },
    sendInput: (data) => internals.handleInput(data),
  };
}

/** Exercise the dialog renderer directly for geometry below the dashboard minimum. */
function renderNarrowDialog(dashboard: DashboardComponent, width: number): string[] {
  const { dialogOverlay } = dashboard as unknown as { dialogOverlay: { render(width: number): string[] } };
  return dialogOverlay.render(width);
}

describe("tabs on screen under an overlay", () => {
  // pi-tui's visibleWidth() counts \t as 3 columns, but the slicing it uses to
  // composite an overlay onto a row counts it as 0. A tab on a row under an
  // overlay (or inside the overlay) made that row 3 columns too wide, and
  // doRender threw "Rendered line N exceeds terminal width". Seen live: the
  // command palette over AGENT LOG showing a codex stderr Ruby backtrace.
  const WIDTH = 160;
  const ROWS = 30;
  // At 160x30 the 80-column command palette covers columns 40-119 of rows
  // 10-18. A tab in those columns is cut out with them; a tab left or right of
  // them on a palette row overflows that row. Every fixture below places its
  // tabs so (checked with the fix reverted): each case overflows 5-9 rows.
  // The narrow right pane starts at column 142: a tab-first line, one row each.
  const narrowLines = (): string[] => Array.from({ length: 40 }, (_, i) => `\tfrom x.rb:${i}`);
  // Full-width views start their text at column 62: the tab is 60 columns in.
  const wideLines = (): string[] => Array.from({ length: 40 }, (_, i) => `${"x".repeat(60)}\tfrom x.rb:${i}`);

  let origRows: number;
  beforeEach(() => {
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: ROWS, writable: true, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  });

  /** A dashboard on the overlay TUI, with `agents` in the tree (the first selected). */
  function dashboardWith(agents: Agent[]): { dashboard: DashboardComponent; composite: (lines: string[]) => string[] } {
    const dashboard = makeDashboard();
    const { tui, composite } = overlayTui(WIDTH, ROWS);
    dashboard.setTui(tui);
    dashboard.onUpdate(agents, agents.map((agent) => makeFlatAgent(agent)), []);
    return { dashboard, composite };
  }

  /** Render, composite the open overlay, and check no row overflows and no tab reaches the screen. */
  function expectRowsFit(dashboard: DashboardComponent, composite: (lines: string[]) => string[], overlayTitle: string) {
    const rendered = dashboard.render(WIDTH);
    expect(stripAnsi(rendered.join("\n"))).toContain("from x.rb");
    const rows = composite(rendered);
    expect(stripAnsi(rows.join("\n"))).toContain(overlayTitle);
    const overWidth = rows.map((row, i) => ({ i, width: visibleWidth(row) })).filter((r) => r.width > WIDTH);
    expect(overWidth).toEqual([]);
    expect(rows.filter((row) => row.includes("\t"))).toEqual([]);
  }

  test("witness: pi-tui overflows a row whose tab is beside an overlay", () => {
    // No expansion anywhere: this proves the harness reproduces pi-tui's bug,
    // and fails loudly if an upgrade changes how pi-tui slices a tab.
    const { tui, composite } = overlayTui(WIDTH, ROWS);
    tui.showOverlay({ render: (width: number) => ["#".repeat(width)], invalidate() {} }, { width: 80, anchor: "center" });
    const base = Array.from({ length: ROWS }, () => `${"a".repeat(130)}\t${"b".repeat(27)}`);
    expect(visibleWidth(base[0]!)).toBe(WIDTH);
    expect(composite(base).map((row) => visibleWidth(row)).filter((width) => width > WIDTH)).toEqual([WIDTH + 3]);
  });

  // Every right-pane view that shows file or command text. DIFF / STATUS are
  // filled before jumpToMode so it does not spawn `ib diff` / `ib status`.
  const views: { mode: PaneMode; fill: (rp: RightPaneComponent, lines: string[]) => void }[] = [
    { mode: "AGENT LOG", fill: (rp, lines) => { rp.agentLogContent = lines; } },
    { mode: "WATCHDOG LOG", fill: (rp, lines) => { rp.watchdogLogContent = lines; } },
    { mode: "PROXY LOG", fill: (rp, lines) => { rp.proxyLogContent = lines; } },
    { mode: "INITIAL PROMPT", fill: (rp, lines) => { rp.promptContent = lines; } },
    { mode: "DENIALS", fill: (rp, lines) => {
      rp.denialsContent = lines.map((line) => ({ timestamp: "13:00:00", epoch: 0, line: `[13:00:00] ${line}` }));
    } },
    { mode: "ERRORS", fill: (rp, lines) => { rp.errors = lines; } },
    { mode: "DIFF", fill: (rp, lines) => { rp.diffContent = lines; } },
    { mode: "STATUS", fill: (rp, lines) => { rp.statusContent = lines; } },
    { mode: "QUESTIONS", fill: (rp, lines) => {
      rp.questions = lines.map((question, i) => ({ id: `q${i}`, agent: "agent-a", question, timestamp: "", status: "pending", repoPath: "/repos/test" }));
    } },
  ];

  for (const { mode, fill } of views) {
    test(`${mode}: every row fits the terminal with the command palette open`, () => {
      const { dashboard, composite } = dashboardWith([makeAgent("agent-a", "/repos/test")]);
      fill(dashboard.rightPane, FULL_WIDTH_MODES.has(mode) ? wideLines() : narrowLines());
      dashboard.jumpToMode(mode);
      dashboard.handleInput("/");
      expectRowsFit(dashboard, composite, "Command palette");
    });
  }

  // Tree rows and @-jump items show `meta.summary ?? meta.prompt` unexpanded.
  const tabPromptAgents = (prompt: (i: number) => string): Agent[] => Array.from({ length: 20 }, (_, i) => {
    const agent = makeAgent(`agent-${i}`, "/repos/test");
    agent.meta.prompt = prompt(i);
    return agent;
  });

  test("TREE: every row fits the terminal with the command palette open", () => {
    // Each tree row's tab lands at column 129; the selected agent's sidebar
    // Summary adds one at column 26.
    const { dashboard, composite } = dashboardWith(tabPromptAgents((i) => `Fix the crash. Backtrace:\n\tfrom x.rb:${i}`));
    dashboard.jumpToMode("TREE");
    dashboard.handleInput("/");
    expectRowsFit(dashboard, composite, "Command palette");
  });

  test("@ jump dialog: its own rows fit the terminal", () => {
    // The dialog IS the overlay, so a tab in one of its items overflows at any column.
    const { dashboard, composite } = dashboardWith(tabPromptAgents((i) => `\tfrom x.rb:${i}`));
    dashboard.handleInput("@");
    expectRowsFit(dashboard, composite, "Jump to agent, repo, or coordinator");
  });
});

// The folder browser's [ New Repo ] asks for a folder name in an `input`
// dialog, whose prompt is drawn as the title in the top border.
describe("New Repo folder-name dialog title", () => {
  function topBorder(parentPath: string): string {
    const dashboard = makeDashboard();
    dashboard.showDialog({ type: "input", prompt: newRepoPrompt(parentPath), value: "", onSubmit: () => {} });
    return stripAnsi((dashboard as any).dialogOverlay.render(DIALOG_WIDTH)[0]);
  }

  test("a long parent path is cut from the left so the title fits the box", () => {
    const parent = "/Users/someone/Developer/clients/acme-corporation/projects/2026/q4/experiments/backend";
    const prompt = newRepoPrompt(parent);
    expect(prompt).toStartWith("New repo in …");
    expect(prompt).toEndWith("/experiments/backend:");
    const border = topBorder(parent);
    expect(border).toContain(` ${prompt} `);
    expect(visibleWidth(border)).toBe(DIALOG_WIDTH);
    expect(border).toEndWith("┐");
  });

  test("a short parent path is shown whole", () => {
    expect(newRepoPrompt("/tmp/projects")).toBe("New repo in /tmp/projects:");
    const border = topBorder("/tmp/projects");
    expect(border).toStartWith("┌─ New repo in /tmp/projects: ─");
    expect(visibleWidth(border)).toBe(DIALOG_WIDTH);
  });
});

const PEERS_SELF = "5e".repeat(32);
const PEERS_OTHER = "0a".repeat(32);

/**
 * A scripted stand-in for the peer service (src/peers/service.ts), for the
 * Peers tab and the tree's remote rows. `set` changes its view and
 * notifies like the real one.
 */
class FakePeerService implements PeersDialogService {
  cancelReceipt = mock((_id: string) => {});
  sendRemoteMessage = mock<PeersDialogService["sendRemoteMessage"]>(async (_id, header) => header.id);
  fetchPane = mock(async (_peerId: string, _target: import("../peers/peer-link").PeerPaneTarget, _lines: number) => ({ state: "running", text: "peer capture" }));
  fetchAgentDiff = mock<PeersDialogService["fetchAgentDiff"]>(async () => { throw new Error("No changes to show — diff is empty"); });
  fetchAgentPrompt = mock<PeersDialogService["fetchAgentPrompt"]>(async (_peerId, _repo, id) => `Prompt for ${id}\nsecond line`);
  fetchAgentDiffText = mock<PeersDialogService["fetchAgentDiffText"]>(async (_peerId, _repo, id) => `diff --git a/${id} b/${id}\n+added by ${id}`);
  // Short: STATUS cuts its lines at the narrow right pane's width.
  fetchAgentStatus = mock<PeersDialogService["fetchAgentStatus"]>(async (_peerId, _repo, id) => `${id} ok`);
  fetchAgentLog = mock<PeersDialogService["fetchAgentLog"]>(async (_peerId, _repo, id, file, window) => ({
    size: 100,
    window: window && { lines: [`${file} of ${id}`], fileSize: 100, atTop: true, isPlaceholder: false, fileState: null },
  }));
  fetchAgentDenials = mock<PeersDialogService["fetchAgentDenials"]>(async () => ({ total: 0, alerts: 0, denials: [] }));
  fetchAgentProbe = mock<PeersDialogService["fetchAgentProbe"]>(async () => ({
    lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: "abc1234", commits: 0 }, paths: { allowRead: [], allowWrite: [], deny: [] },
  }));
  remoteStartDenial: string | null = null;
  publishAgentTypes = mock<PeersDialogService["publishAgentTypes"]>(async () => { throw new Error("Unexpected agent type publish"); });
  runRemoteLifecycle: PeersDialogService["runRemoteLifecycle"] = async () => { throw new Error("Unexpected lifecycle request"); };
  fetchReassignCandidates = mock<PeersDialogService["fetchReassignCandidates"]>(async () => { throw new Error("Unexpected reassign candidates request"); });
  acknowledgeRemoteQuestion = mock<PeersDialogService["acknowledgeRemoteQuestion"]>(async () => {});
  remotePermissions = mock<PeersDialogService["remotePermissions"]>(async () => { throw new Error("Unexpected permissions request"); });
  sendRemoteEsc = mock<PeersDialogService["sendRemoteEsc"]>(async () => { throw new Error("Unexpected Esc request"); });
  takeRemoteSnapshot = mock<PeersDialogService["takeRemoteSnapshot"]>(async () => { throw new Error("Unexpected snapshot request"); });
  saveRemoteSnapshotNote = mock<PeersDialogService["saveRemoteSnapshotNote"]>(async () => { throw new Error("Unexpected snapshot note request"); });
  startRemoteAgent: PeersDialogService["startRemoteAgent"] = async () => { throw new Error("Unexpected remote start"); };
  state: PeerServiceView = {
    status: { kind: "listening" },
    selfId: PEERS_SELF,
    identityError: null,
    peers: [],
    peersError: null,
    session: null,
    links: [],
  };
  calls: string[] = [];
  private listeners = new Set<() => void>();
  private nextId = 0;

  view(): PeerServiceView {
    return this.state;
  }
  openDialog(): void {
    this.calls.push("open");
  }
  closeDialog(): void {
    this.calls.push("close");
  }
  /** Validates with the real parsePairTarget, so inline errors are the real ones. */
  pairWith(input: string): string | null {
    this.calls.push(`pair:${input}`);
    const target = parsePairTarget(input, this.state.selfId);
    if (!target.ok) return target.error;
    this.setSession("initiator", { stage: "connecting" });
    return null;
  }
  /** What reconnectPeer answers. */
  reconnectError: string | null = null;
  reconnectPeer(peerId: string): string | null {
    this.calls.push(`reconnect:${peerId}`);
    return this.reconnectError;
  }
  /** Each removePeer call's result; a test resolves it by hand. */
  removals: Array<{ peerId: string; resolve: (error: string | null) => void }> = [];
  removePeer(peerId: string): Promise<string | null> {
    this.calls.push(`remove:${peerId}`);
    const { promise, resolve } = Promise.withResolvers<string | null>();
    this.removals.push({ peerId, resolve });
    return promise;
  }
  submitCode(code: string): void {
    this.calls.push(`code:${code}`);
  }
  submitName(name: string | null): void {
    this.calls.push(`name:${name}`);
  }
  cancel(): void {
    this.calls.push("cancel");
  }
  dismiss(): void {
    this.calls.push("dismiss");
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(view: Partial<PeerServiceView>): void {
    this.state = { ...this.state, ...view };
    for (const listener of this.listeners) listener();
  }
  /** A new session (new id) in `stage`. */
  setSession(role: "initiator" | "responder", stage: PairStage): void {
    this.set({ session: { id: ++this.nextId, role, peerId: PEERS_OTHER, stage } });
  }
  /** The same session, moved to `stage`. */
  setStage(stage: PairStage): void {
    this.set({ session: { ...this.state.session!, stage } });
  }
}

// The Peers tab (`I`, src/tui/peers-dialog.ts). The dashboard gets a
// scripted fake service, never the real one, so no test here binds an endpoint
// or loads the iroh addon.
describe("setup Peers tab", () => {
  const SELF = PEERS_SELF;
  const OTHER = PEERS_OTHER;
  const OTHER_SHORT = OTHER.slice(0, 10);

  function open(): { dashboard: DashboardComponent; service: FakePeerService } {
    const dashboard = makeDashboard();
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    dashboard.handleInput("I");
    return { dashboard, service };
  }

  function peersTab(dashboard: DashboardComponent) {
    const dialog = assertDialog(dashboard.dialog, "setup");
    expect(dialog.tab).toBe(2);
    expect(dialog.peers).toBeDefined();
    return dialog.peers!;
  }

  function rendered(dashboard: DashboardComponent): string[] {
    return (dashboard as any).dialogOverlay.render(DIALOG_WIDTH) as string[];
  }

  const text = (dashboard: DashboardComponent) => stripAnsi(rendered(dashboard).join("\n"));

  test("I opens setup on Peers and asks the service to start once", () => {
    const { dashboard, service } = open();
    expect(peersTab(dashboard).idValue).toBe("");
    expect(service.calls).toEqual(["open"]);
    const out = text(dashboard);
    expect(out).toContain("┌─ Peers ─");
    expect(out).toContain("[Hooks]  [Config]  [Peers]");
    expect(out).toContain("This install's id");
    expect(out).toContain(SELF);
    expect(out).toContain("accepting pairing requests while this tab is visible");
    expect(out).toContain("Paired peers");
    expect(out).toContain("none yet");
    expect(out).toContain("Pair with id");
    const rows = out.split("\n");
    const inputRow = rows.findIndex(row => row.includes("> █"));
    expect(inputRow).toBeGreaterThanOrEqual(0);
    expect(rows[inputRow + 1]).toMatch(/^│ +│$/);
    expect(rows[inputRow + 2]).toContain("[ Publish agent types and SSH files ]");
    expect(out).toContain("Enter: pair    Esc: close");
  });

  describe("publish agent types and SSH files", () => {
    function openConfirmation(dashboard: DashboardComponent) {
      dashboard.handleInput("\x1b[B");
      dashboard.handleInput("\r");
    }

    function confirm(dashboard: DashboardComponent) {
      openConfirmation(dashboard);
      rendered(dashboard);
    }

    test("shows the publish scope, SSH deletion and ZIP backup before sending", () => {
      const { dashboard, service } = open();
      service.set({ peers: [{ id: OTHER, name: "Laptop", pairedAt: "x" }] });
      dashboard.handleInput("abc12");
      dashboard.handleInput("j");
      expect(rendered(dashboard).find(row => row.includes("Publish agent types"))).toContain(`${GREEN}[ Publish agent types and SSH files ]`);
      expect(text(dashboard)).toContain("Enter/Space: review publish");
      expect(text(dashboard)).toContain("> abc12 ");
      expect(text(dashboard)).not.toContain("█");

      dashboard.handleInput(" ");
      const prompt = text(dashboard).replace(/[│\s]+/g, " ");
      expect(prompt).toContain("Publish agent types and SSH files to all paired peers?");
      expect(prompt).toContain("mirrors this machine's top-level Markdown files in ~/.itsybitsy/agent-types/ and its entire ~/.itsybitsy/ssh/ directory");
      expect(prompt).toContain("Files absent from the copy are removed.");
      expect(prompt).toContain("If this machine has no ~/.itsybitsy/ssh/, the peer's SSH directory is deleted.");
      expect(prompt).toContain("ZIP backup of its existing agent types and SSH files");
      expect(prompt).toContain("~/.itsybitsy/agent-types-backups/");
      expect(prompt).toContain("y: publish Esc or n: cancel");
      // Repeating activation or trying to switch tabs leaves the confirmation open.
      for (const key of ["\r", " ", "\t", "\x1b[Z", "4"]) dashboard.handleInput(key);
      expect(text(dashboard)).toContain("Publish agent types and SSH files to all paired peers?");
      for (const chunk of ["\x1b[200~", "y", "\x1b[201~"]) dashboard.handleInput(chunk);
      expect(service.publishAgentTypes).not.toHaveBeenCalled();
      dashboard.handleInput("\x1b");
      expect(text(dashboard)).toContain("[ Publish agent types and SSH files ]");
      dashboard.handleInput("k");
      expect(text(dashboard)).toContain("> abc12█");
      dashboard.handleInput("k");
      dashboard.handleInput("\r");
      expect(service.calls).toEqual(["open", `reconnect:${OTHER}`]);
      dashboard.handleInput("j");
      dashboard.handleInput("\r");
      expect(service.calls.at(-1)).toBe("pair:abc12");
    });

    test("checks caller denial on activation and again before confirming", () => {
      const { dashboard, service } = open();
      const denial = "Remote starts are disabled inside tmux";
      const message = "Restart ib watch from a terminal outside tmux.";
      const read = () => text(dashboard).replace(/[│\s]+/g, " ");
      service.remoteStartDenial = denial;
      confirm(dashboard);
      expect(read()).toContain(message);
      expect(text(dashboard)).not.toContain("ZIP backup");

      service.remoteStartDenial = null;
      dashboard.handleInput("\r");
      expect(text(dashboard)).toContain("ZIP backup");
      service.remoteStartDenial = denial;
      dashboard.handleInput("y");
      expect(read()).toContain(message);
      expect(service.publishAgentTypes).not.toHaveBeenCalled();
    });

    test("a 24-row terminal shows the publish scope, deletion warning and confirm key together", () => {
      const dashboard = makeDashboard();
      const service = new FakePeerService();
      const { tui, composite } = overlayTui(140, 24);
      dashboard.setTui(tui);
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      confirm(dashboard);

      const screen = stripAnsi(composite(dashboard.render(140)).slice(-24).join("\n"));
      const prompt = screen.replace(/[│\s]+/g, " ");
      expect(prompt).toContain("Publish agent types and SSH files to all paired peers?");
      expect(prompt).toContain("If this machine has no ~/.itsybitsy/ssh/, the peer's SSH directory is deleted.");
      expect(prompt).toContain("y: publish Esc or n: cancel");
      expect(service.publishAgentTypes).not.toHaveBeenCalled();
    });

    test.each([12, 16])("40x%i shows publish scope, deletion and keys before accepting y", height => {
      const dashboard = makeDashboard();
      const service = new FakePeerService();
      const { tui } = overlayTui(40, height);
      dashboard.setTui(tui);
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      openConfirmation(dashboard);
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).not.toHaveBeenCalled();

      const screen = stripAnsi(renderNarrowDialog(dashboard, 40).slice(-height).join("\n"));
      const prompt = screen.replace(/[│\s]+/g, " ");
      expect(prompt).toContain("Publish to all paired peers?");
      expect(prompt).toContain("Mirror ~/.itsybitsy/agent-types/*.md and the entire ~/.itsybitsy/ssh/.");
      expect(prompt).toContain("With no local SSH directory, each peer's SSH directory is deleted.");
      expect(prompt).toContain("y: publish Esc or n: cancel");
      expect(screen).toContain("└" + "─".repeat(38) + "┘");
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
    });

    test("shrinking blocks confirmation before redraw and until the prompt fits again", () => {
      const dashboard = makeDashboard();
      const service = new FakePeerService();
      const { tui, resize } = overlayTui(40, 12);
      dashboard.setTui(tui);
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      openConfirmation(dashboard);
      const screen = (rows: number) => stripAnsi(renderNarrowDialog(dashboard, 40).slice(-rows).join("\n"));
      expect(screen(12)).toContain("y: publish");

      resize(40, 8);
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).not.toHaveBeenCalled();
      const tooShort = screen(8);
      expect(tooShort).toContain("Resize to review publish.");
      expect(tooShort).toContain("Esc or n: cancel");
      expect(tooShort).not.toContain("y: publish");
      dashboard.handleInput("Y");
      expect(service.publishAgentTypes).not.toHaveBeenCalled();

      resize(40, 12);
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).not.toHaveBeenCalled();
      expect(screen(12)).toContain("y: publish");
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
    });

    test("blocks repeat activation while sending, then shows partial success and the offline peer", async () => {
      const { dashboard, service } = open();
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<PeersDialogService["publishAgentTypes"]>>>();
      service.publishAgentTypes.mockReturnValue(promise);
      confirm(dashboard);
      dashboard.handleInput("y");
      expect(text(dashboard)).toContain("Publishing agent types and SSH files…");
      for (const key of ["y", "\r", " "]) dashboard.handleInput(key);
      expect(peersTab(dashboard)).toBeDefined();
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
      expect(service.calls).toEqual(["open"]);
      resolve([{ name: "Laptop", error: null }, { name: "Studio", error: "Peer is offline" }]);
      await waitFor(() => text(dashboard).includes("Published agent types and SSH files to 1 of 2 paired peers. 1 failed."));
      expect(rendered(dashboard).some(row => row.includes(`${GREEN}Laptop: Published`))).toBe(true);
      expect(rendered(dashboard).some(row => row.includes(`${RED}Studio: Peer is offline`))).toBe(true);
      dashboard.handleInput("\r");
      expect(text(dashboard)).toContain("Pair with id");
      dashboard.handleInput("4");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
    });

    test("Tab and Shift+Tab leave progress or results, and Esc closes setup during a publish", async () => {
      const { dashboard, service } = open();
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<PeersDialogService["publishAgentTypes"]>>>();
      service.publishAgentTypes.mockReturnValue(promise);
      confirm(dashboard);
      dashboard.handleInput("y");

      function switchAwayAndBack(message: string) {
        dashboard.handleInput("\t");
        expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
        dashboard.handleInput("\x1b[Z");
        expect(text(dashboard)).toContain(message);
        dashboard.handleInput("\x1b[Z");
        expect(assertDialog(dashboard.dialog, "setup").tab).toBe(1);
        dashboard.handleInput("\t");
        expect(text(dashboard)).toContain(message);
      }

      expect(text(dashboard)).toContain("Esc: close setup");
      switchAwayAndBack("Publishing agent types and SSH files…");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(service.calls.at(-1)).toBe("close");
      resolve([{ name: "Laptop", error: null }]);
      await promise;

      dashboard.handleInput("I");
      expect(text(dashboard)).toContain("Laptop: Published");
      switchAwayAndBack("Laptop: Published");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
    });

    test("a pairing session stays interactive while the publish result arrives", async () => {
      const { dashboard, service } = open();
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<PeersDialogService["publishAgentTypes"]>>>();
      service.publishAgentTypes.mockReturnValue(promise);
      confirm(dashboard);
      dashboard.handleInput("y");
      service.setSession("responder", { stage: "code-shown", code: "ABCD1234", expiresAt: 0 });
      expect(text(dashboard)).toContain("Publishing agent types and SSH files…");
      resolve([{ name: "Laptop", error: null }]);
      await promise;
      expect(text(dashboard)).toContain("Code: ABCD-1234");
      expect(text(dashboard)).toContain("Publish result available after pairing.");
      dashboard.handleInput("\x1b");
      expect(service.calls).toEqual(["open", "cancel"]);
      dashboard.handleInput("1");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(0);
      service.set({ session: null });
      dashboard.handleInput("3");
      expect(text(dashboard)).toContain("Published agent types and SSH files to 1 paired peer.");
      dashboard.handleInput("\x1b");
      expect(text(dashboard)).toContain("> █");
    });

    test("pending publish survives pairing tab navigation and reopening setup without a duplicate", async () => {
      const { dashboard, service } = open();
      const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<PeersDialogService["publishAgentTypes"]>>>();
      service.publishAgentTypes.mockReturnValue(promise);
      confirm(dashboard);
      dashboard.handleInput("y");

      service.setSession("initiator", { stage: "code-entry" });
      dashboard.handleInput("4");
      expect(text(dashboard)).toContain("> 4█");
      expect(text(dashboard)).toContain("Tab/Shift+Tab: switch tabs");
      dashboard.handleInput("\t");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
      service.set({ session: null });
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();

      dashboard.handleInput("I");
      expect(text(dashboard)).toContain("Publishing agent types and SSH files…");
      confirm(dashboard);
      dashboard.handleInput("y");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);

      service.setSession("responder", { stage: "incoming" });
      dashboard.handleInput("\x1b[Z");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(1);
      service.set({ session: null });
      resolve([{ name: "Laptop", error: null }]);
      await promise;
      dashboard.handleInput("3");
      expect(text(dashboard)).toContain("Laptop: Published");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
    });

    test("shows unconfirmed replies separately from offline failures and confirmed publishes", async () => {
      const { dashboard, service } = open();
      service.publishAgentTypes.mockResolvedValue([
        { name: "Laptop", error: null },
        { name: "Studio", error: "Peer is offline" },
        { name: "Office", error: "The reply was lost after sending the snapshot", unknown: true },
      ]);
      confirm(dashboard);
      dashboard.handleInput("y");
      const summary = "Published agent types and SSH files to 1 of 3 paired peers. 1 failed, 1 unconfirmed.";
      await waitFor(() => text(dashboard).replace(/[│\s]+/g, " ").includes(summary));
      const rows = rendered(dashboard);
      expect(rows.some(row => row.includes(`${GREEN}Laptop: Published`))).toBe(true);
      expect(rows.some(row => row.includes(`${RED}Studio: Peer is offline`))).toBe(true);
      expect(rows.some(row => row.includes(`${YELLOW}Office: Unconfirmed. The reply was lost`))).toBe(true);
    });

    test.each([
      { results: [], summary: "No paired peers to receive agent types and SSH files." },
      { results: [{ name: "Laptop", error: null }, { name: "Studio", error: null }], summary: "Published agent types and SSH files to 2 paired peers." },
      { results: [{ name: "Laptop", error: "Could not save backup" }], summary: "Could not publish agent types and SSH files to 1 paired peer." },
    ])("renders $summary from the service result", async ({ results, summary }) => {
      const { dashboard, service } = open();
      service.publishAgentTypes.mockResolvedValue([...results]);
      confirm(dashboard);
      dashboard.handleInput("y");
      await waitFor(() => text(dashboard).includes(summary));
      for (const { name, error } of results) expect(text(dashboard)).toContain(`${name}: ${error ?? "Published"}`);
    });

    test("renders a publish-wide failure and allows another attempt", async () => {
      const { dashboard, service } = open();
      service.publishAgentTypes.mockRejectedValue(new Error("Could not read local agent types"));
      confirm(dashboard);
      dashboard.handleInput("y");
      await waitFor(() => text(dashboard).includes("Could not read local agent types"));
      expect(text(dashboard)).toContain("Could not publish agent types and SSH files.");
      dashboard.handleInput("\x1b");
      dashboard.handleInput("\r");
      expect(text(dashboard)).toContain("ZIP backup");
      expect(service.publishAgentTypes).toHaveBeenCalledTimes(1);
    });

    test("scrolls to additional peer failures when they exceed the overlay height", async () => {
      const { dashboard, service } = open();
      service.publishAgentTypes.mockResolvedValue(Array.from({ length: 40 }, (_, i) => ({ name: `peer-${i + 1}`, error: "Offline" })));
      confirm(dashboard);
      dashboard.handleInput("y");
      await waitFor(() => text(dashboard).includes("peer-1: Offline"));
      expect(text(dashboard)).toContain("↑/↓ or k/j: scroll");
      expect(text(dashboard)).not.toContain("peer-40: Offline");
      for (let i = 0; i < 40; i++) {
        dashboard.handleInput("\x1b[B");
        rendered(dashboard);
      }
      expect(text(dashboard)).toContain("Could not publish agent types and SSH files to 40 paired peers.");
      expect(text(dashboard)).toContain("peer-40: Offline");
      dashboard.handleInput("k");
      expect(text(dashboard)).not.toContain("peer-40: Offline");
    });
  });

  test("only the visible Peers tab opens the service, including after re-entry", () => {
    const dashboard = makeDashboard();
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    dashboard.handleInput("h");
    const tab = () => assertDialog(dashboard.dialog, "setup").tab;
    expect(tab()).toBe(0);
    dashboard.handleInput("\t");
    expect(tab()).toBe(1);
    expect(service.calls).toEqual([]);
    dashboard.handleInput("3");
    expect(tab()).toBe(2);
    expect(service.calls).toEqual(["open"]);
    dashboard.handleInput("\x1b[Z");
    expect(tab()).toBe(1);
    expect(service.calls).toEqual(["open", "close"]);
    dashboard.handleInput("\t");
    expect(tab()).toBe(2);
    dashboard.handleInput("\t");
    expect(tab()).toBe(3);
    dashboard.handleInput("\t");
    expect(tab()).toBe(0);
    dashboard.handleInput("\x1b[Z");
    expect(tab()).toBe(3);
    dashboard.handleInput("\x1b[Z");
    expect(tab()).toBe(2);
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    expect(service.calls).toEqual(["open", "close", "open", "close", "open", "close"]);
  });

  test.each(["Config", "Peers"])("settings finish loading with %s visible", async visible => {
    const dashboard = makeDashboard();
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    const { promise, resolve } = Promise.withResolvers<settings.ConfigResult>();
    const read = spyOn(settings, "readConfig").mockReturnValue(promise);
    try {
      dashboard.handleInput("h");
      expect(text(dashboard)).toContain("Loading settings…");
      dashboard.handleInput("2");
      expect(text(dashboard)).toContain("Loading settings…");
      expect(text(dashboard)).not.toContain("No configuration keys found");
      await waitFor(() => read.mock.calls.length === 1, { message: "pending settings read" });
      if (visible === "Peers") dashboard.handleInput("3");
      resolve(Object.fromEntries(settings.CONFIG_KEYS.map(def => [def.key, { value: def.default, source: "default" }])));
      await new Promise<void>(done => setImmediate(done));
      if (visible === "Peers") {
        expect(peersTab(dashboard)).toBeDefined();
        expect(service.calls).toEqual(["open"]);
        dashboard.handleInput("\x1b[Z");
      }
      expect(text(dashboard)).toContain(settings.CONFIG_KEYS[0]!.key);
      dashboard.handleInput("1");
      expect(text(dashboard)).toContain("Safety hooks");
      dashboard.handleInput("2");
      expect(text(dashboard)).toContain(settings.CONFIG_KEYS[0]!.key);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  test("Config edits live attachment limits and keeps invalid edits open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-attachment-config-"));
    const path = join(dir, "config.json");
    setUserConfigPath(path);
    const dashboard = makeDashboard();
    try {
      dashboard.handleInput("h");
      dashboard.handleInput("2");
      async function edit(key: string) {
        await waitFor(() => dashboard.dialog?.type === "setup" && !!dashboard.dialog.configItems?.length);
        const setup = assertDialog(dashboard.dialog, "setup");
        setup.configSelectedIndex = setup.configItems!.findIndex(item => item.key === "peering.attachments." + key);
        dashboard.handleInput("\r");
        expect(text(dashboard)).toContain("0 = attachments disabled");
        if (key.endsWith("MB")) expect(text(dashboard)).toContain("MB");
        return assertDialog(dashboard.dialog, "input");
      }
      const file = await edit("maxFileMB");
      for (const [value, reason] of [["1.5", "integer"], ["65537", "between 0 and 65536"], ["2049", "≤ maxMessageMB (2048)"]] as const) {
        file.onSubmit(value);
        await waitFor(() => dashboard.notice?.includes(reason) === true);
        expect(dashboard.dialog).toBe(file);
        expect(await Bun.file(path).exists()).toBe(false);
      }
      dashboard.handleInput("\x1b");
      dashboard.handleInput("h");
      dashboard.handleInput("2");
      (await edit("maxMessageMB")).onSubmit("0");
      const disabled = await edit("maxMessageMB");
      expect(disabled.value).toBe("0");
      expect((await settings.readTransferLimits()).maxMessageBytes).toBe(0);
      disabled.onSubmit("2048");
      const restored = await edit("maxFileMB");
      expect((await settings.readTransferLimits()).maxMessageBytes).toBe(2048 * 1024 ** 2);
      restored.onSubmit("25");
      const message = await edit("maxMessageMB");
      message.onSubmit("24");
      await waitFor(() => dashboard.notice?.includes("≥ maxFileMB (25)") === true);
      message.onSubmit("100");
      const count = await edit("maxFiles");
      count.onSubmit("0");
      await waitFor(() => dashboard.dialog?.type === "setup" && !!dashboard.dialog.configItems?.length);
      expect((await Bun.file(path).json()).peering.attachments).toEqual({ maxFileMB: 25, maxMessageMB: 100, maxFiles: 0 });
      expect(await settings.readTransferLimits()).toEqual({ maxFileBytes: 25 * 1024 ** 2, maxMessageBytes: 100 * 1024 ** 2, maxFiles: 0 });
    } finally {
      resetUserConfigPath();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("saving repos.cloneRoot in Config re-reads the relPath each repo sends to peers", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-clone-root-config-")));
    const repoPath = join(dir, "work", "app");
    await mkdir(repoPath, { recursive: true });
    setUserConfigPath(join(dir, "config.json"));
    const dashboard = makeDashboard();
    try {
      dashboard.setRepos([{ name: "app", path: repoPath }]);
      // Under the default ~/Developer root, the repo has no relPath.
      await waitFor(() => dashboard.repoCloneInfo.has(repoPath));
      expect(dashboard.repoCloneInfo.get(repoPath)).toEqual({ remoteUrl: null, relPath: null });

      dashboard.handleInput("h");
      dashboard.handleInput("2");
      await waitFor(() => dashboard.dialog?.type === "setup" && !!dashboard.dialog.configItems?.length);
      const setup = assertDialog(dashboard.dialog, "setup");
      setup.configSelectedIndex = setup.configItems!.findIndex(item => item.key === "repos.cloneRoot");
      dashboard.handleInput("\r");
      assertDialog(dashboard.dialog, "input").onSubmit(dir);
      await waitFor(() => dashboard.repoCloneInfo.get(repoPath)?.relPath === "work/app");
      expect((await Bun.file(join(dir, "config.json")).json()).repos).toEqual({ cloneRoot: dir });
    } finally {
      resetUserConfigPath();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Config shows a stored 512 MB message limit that conflicts with the default file limit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-config-repair-"));
    const path = join(dir, "config.json");
    setUserConfigPath(path);
    try {
      await Bun.write(path, JSON.stringify({ peering: { attachments: { maxMessageMB: 512 } } }));
      const dashboard = makeDashboard();
      dashboard.handleInput("h");
      dashboard.handleInput("2");
      await waitFor(() => dashboard.dialog?.type === "setup" && !!dashboard.dialog.configItems?.length);
      const setup = assertDialog(dashboard.dialog, "setup");
      setup.configSelectedIndex = setup.configItems!.findIndex(item => item.key.endsWith(".maxMessageMB"));
      expect(text(dashboard)).toContain("512 (needs repair)");
      dashboard.handleInput("\r");
      expect(assertDialog(dashboard.dialog, "input").value).toBe("512");
      expect(text(dashboard)).toContain("maxMessageMB = 512");
      expect(text(dashboard)).toContain("maxFileMB (1024)");
      await expect(settings.writeConfig(path, "peering.attachments.maxFileMB", 700)).rejects.toThrow("≤ maxMessageMB (512)");
      await settings.writeConfig(path, "peering.attachments.maxFileMB", 512);
      expect((await settings.readTransferLimits()).maxMessageBytes).toBe(512 * 1024 ** 2);
    } finally {
      resetUserConfigPath();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Config displays the malformed companion and enforces its effective budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-attachment-companion-"));
    const path = join(dir, "config.json");
    setUserConfigPath(path);
    const original = JSON.stringify({ peering: { attachments: { maxFileMB: "typo" } } });
    try {
      await Bun.write(path, original);
      const dashboard = makeDashboard();
      dashboard.handleInput("h");
      dashboard.handleInput("2");
      await waitFor(() => dashboard.dialog?.type === "setup" && !!dashboard.dialog.configItems?.length);
      const setup = assertDialog(dashboard.dialog, "setup");
      setup.configSelectedIndex = setup.configItems!.findIndex(item => item.key.endsWith(".maxMessageMB"));
      dashboard.handleInput("\r");
      expect(text(dashboard)).toContain('maxFileMB = "typo" (using 1024)');
      assertDialog(dashboard.dialog, "input").onSubmit("512");
      await waitFor(() => dashboard.notice?.includes("≥ maxFileMB (1024)") === true);
      expect(await Bun.file(path).text()).toBe(original);
    } finally {
      resetUserConfigPath();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Kitty Tab and Shift+Tab cycle setup in both directions", () => {
    const { dashboard, service } = open();
    dashboard.handleInput("\x1b[9u");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
    dashboard.handleInput("\x1b[9;2u");
    expect(peersTab(dashboard)).toBeDefined();
    expect(service.calls).toEqual(["open", "close", "open"]);
  });

  test("the numbered tab shortcuts type into every pairing field", () => {
    const { dashboard, service } = open();
    const typeDigits = () => { for (const digit of "1234") dashboard.handleInput(digit); };
    typeDigits();
    expect(peersTab(dashboard).idValue).toBe("1234");
    service.setSession("initiator", { stage: "code-entry" });
    typeDigits();
    expect(peersTab(dashboard).sessionValue).toBe("1234");
    service.setStage({ stage: "naming", savedName: OTHER_SHORT });
    typeDigits();
    expect(peersTab(dashboard).sessionValue).toBe("1234");
    expect(service.calls).toEqual(["open"]);
    service.setStage({ stage: "verifying" });
    dashboard.handleInput("1");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(0);
    expect(service.calls).toEqual(["open", "close"]);
  });

  test("without a peer service, I shows a notice and opens nothing", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("I");
    expect(dashboard.dialog).toBeNull();
  });

  test("the help lists I, and its whole description fits the help dialog", () => {
    const dashboard = makeDashboard();
    dashboard.handleInput("?");
    const lines = assertDialog(dashboard.dialog, "help").lines.map(stripAnsi);
    expect(lines).toContain(`  ${"I".padEnd(18)}setup: Peers tab (pair and publish)`);
    // The help dialog is 72 wide (68 inside), so the row is drawn uncut.
    const drawn = stripAnsi(((dashboard as any).dialogOverlay.render(72) as string[]).join("\n"));
    expect(drawn).toMatch(/│ {4}I {17}setup: Peers tab \(pair and publish\) +│/);
  });

  test("the / command palette has a peers entry that opens the dialog", () => {
    const dashboard = makeDashboard();
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    dashboard.handleInput("/");
    const palette = assertDialog(dashboard.dialog, "fuzzy");
    const index = palette.allItems.indexOf("setup: Peers tab — I");
    expect(index).toBeGreaterThanOrEqual(0);
    palette.onSelect(index);
    expect(peersTab(dashboard)).toBeTruthy();
    expect(service.calls).toEqual(["open"]);
  });

  test("the idle view lists paired peers and every endpoint status", () => {
    const { dashboard, service } = open();
    service.set({ peers: [{ id: OTHER, name: "Laptop B", pairedAt: "x" }, { id: "1b".repeat(32), name: "C", pairedAt: "y" }] });
    let out = text(dashboard);
    expect(out).toContain(`Laptop B  ${OTHER_SHORT}`);
    expect(out).toContain(`C         ${"1b".repeat(5)}`);
    service.set({ status: { kind: "starting" } });
    expect(text(dashboard)).toContain("starting…");
    service.set({ status: { kind: "disabled", ownerPid: 4242 } });
    expect(text(dashboard)).toContain("peering disabled: ib watch pid 4242 owns the endpoint");
    service.set({ status: { kind: "error", message: "load: dlopen failed", retryAt: null } });
    out = text(dashboard);
    expect(out).toContain("peering unavailable: load: dlopen failed");
    expect(out).not.toContain("retrying");
    // A pending automatic rebind: the countdown, rounded up, and the last error.
    service.set({ status: { kind: "error", message: "load: dlopen failed", retryAt: Date.now() + 9_500 } });
    out = text(dashboard);
    expect(out).toContain("peering unavailable; retrying in 10 s");
    expect(out).toContain("last error: load: dlopen failed");
    service.set({ status: { kind: "error", message: "load: dlopen failed", retryAt: Date.now() - 50 } });
    expect(text(dashboard)).toContain("retrying in 1 s");
    service.set({ selfId: null });
    expect(text(dashboard)).toContain("loading…");
    service.set({ identityError: "secret.key is not 64 lowercase hex characters", peersError: "peers.json: not valid JSON" });
    out = text(dashboard);
    expect(out).toContain("unavailable: secret.key is not 64 lowercase hex characters");
    expect(out).toContain("peers.json: not valid JSON");
  });

  test("shows how to replace a legacy peer name starting with @", () => {
    const { dashboard, service } = open();
    service.set({ peers: [{ id: OTHER, name: "@legacy", pairedAt: "x" }] });
    expect(text(dashboard)).toContain("@legacy");
    expect(text(dashboard)).toContain("Remove and re-pair");
  });

  test("paired peers show a colored link status and the last error under an offline peer", () => {
    const { dashboard, service } = open();
    const C = "1b".repeat(32);
    const D = "2c".repeat(32);
    const E = "3d".repeat(32);
    service.set({
      peers: [
        { id: OTHER, name: "Laptop B", pairedAt: "x" },
        { id: C, name: "C", pairedAt: "x" },
        { id: D, name: "D", pairedAt: "x" },
        { id: E, name: "E", pairedAt: "x" },
      ],
      links: [
        { id: OTHER, name: "Laptop B", connected: true, connectedAt: Date.now(), lastOkAt: Date.now(), coordinator: null, lastError: null, repos: [], agents: [], questions: [] },
        { id: C, name: "C", connected: false, connectedAt: null, lastOkAt: Date.now(), coordinator: null, lastError: "closed by the other side", repos: [], agents: [], questions: [] },
        { id: D, name: "D", connected: false, connectedAt: null, lastOkAt: null, coordinator: null, lastError: "timed out", repos: null, agents: null, questions: null },
      ],
    });
    function expectRow(id: string, word: string, color: string, error?: string) {
      const rows = rendered(dashboard);
      const short = id.slice(0, 10);
      const index = rows.findIndex(row => row.includes(short));
      expect(stripAnsi(rows[index]!)).toContain(`${short}  ${word}`);
      expect(rows[index]).toContain(`${color}${word}${RESET}`);
      if (error) expect(stripAnsi(rows[index + 1]!)).toContain(`    ${error}`);
    }
    expectRow(OTHER, "connected", GREEN);
    expectRow(C, "offline", RED, "closed by the other side");
    expectRow(D, "offline", RED, "timed out");
    expectRow(E, "connecting", YELLOW); // newly paired, before the poller lists it
    service.set({ links: [{ id: E, name: "E", connected: false, connectedAt: null, lastOkAt: null, coordinator: null, lastError: null, repos: null, agents: null, questions: null }] });
    expectRow(E, "connecting", YELLOW); // first dial in progress
  });

  test("a long peer name leaves the short id and status visible at 40 columns", () => {
    const { dashboard, service } = open();
    service.set({ peers: [{ id: OTHER, name: "N".repeat(32), pairedAt: "x" }] });
    const rows = (dashboard as any).dialogOverlay.render(40) as string[];
    const peer = rows.map(stripAnsi).find(row => row.includes(OTHER_SHORT))!;
    expect(peer).toMatch(new RegExp(`N+…  ${OTHER_SHORT}  connecting`));
    expect(visibleWidth(peer)).toBe(40);
  });

  test("with no peer section on screen, a service change renders only while the Peers tab is open", () => {
    const dashboard = makeDashboard();
    // Counts renders, and stands in for the overlay the dialog opens.
    let renders = 0;
    const counter = { renders: () => renders };
    dashboard.setTui({
      requestRender: () => {
        renders++;
      },
      showOverlay: () => ({ hide: () => {} }),
    } as unknown as TUI);
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    const link = { id: OTHER, name: "B", connected: true, connectedAt: Date.now(), lastOkAt: Date.now(), coordinator: null, lastError: null, repos: [], agents: [], questions: [] };
    // The Teams tab draws only its local tree.
    dashboard.setSidebarMode("teams");

    // Closed: the poller's background changes draw nothing.
    service.set({ links: [link] });
    service.set({ links: [{ ...link, connected: false, connectedAt: null, coordinator: null, lastError: "timed out" }] });
    expect(counter.renders()).toBe(0);

    dashboard.handleInput("I");
    const opened = counter.renders();
    service.set({ links: [link] });
    expect(counter.renders()).toBe(opened + 1);
    // The open dialog redraws on every change, one the sections do not show included.
    service.set({ status: { kind: "starting" } });
    expect(counter.renders()).toBe(opened + 2);

    dashboard.handleInput("\x1b[Z"); // Config is visible.
    const hidden = counter.renders();
    service.set({ status: { kind: "listening" } });
    expect(counter.renders()).toBe(hidden);
    dashboard.handleInput("3");
    const reopened = counter.renders();
    service.set({ status: { kind: "starting" } });
    expect(counter.renders()).toBe(reopened + 1);
    dashboard.handleInput("\x1b");
    const closed = counter.renders();
    service.set({ links: [{ ...link, connected: false, connectedAt: null }] });
    expect(counter.renders()).toBe(closed);
  });

  test("a narrow dialog wraps the full id instead of cutting it", () => {
    const { dashboard } = open();
    const narrow = stripAnsi(((dashboard as any).dialogOverlay.render(40) as string[]).join("\n"));
    expect(narrow.replace(/[│\s]/g, "")).toContain(SELF);
  });

  for (const [label, paste] of [
    ["a bracketed paste", (id: string) => [`\x1b[200~${id}\x1b[201~`]],
    ["a bracketed paste split across reads", (id: string) => [`\x1b[200~${id.slice(0, 30)}`, `${id.slice(30)}\n\x1b[201~`]],
    ["a plain multi-character paste", (id: string) => [id]],
  ] as const) {
    test(`a pasted 64-character id (${label}) fills the input, and Enter pairs with it`, () => {
      const { dashboard, service } = open();
      for (const chunk of paste(`  ${OTHER.toUpperCase()}`)) dashboard.handleInput(chunk);
      const dialog = peersTab(dashboard);
      const typed = dialog.idValue;
      expect(typed.trim()).toBe(OTHER.toUpperCase());
      expect(text(dashboard)).toContain(OTHER.toUpperCase());
      dashboard.handleInput("\r");
      expect(service.calls.at(-1)).toBe(`pair:${typed}`);
      expect(dialog.error).toBeNull();
      expect(dialog.idValue).toBe("");
      expect(text(dashboard)).toContain(`Connecting to ${OTHER_SHORT}…`);
    });
  }

  test("tab switches and digits inside a chunked paste stay in the input", () => {
    const { dashboard, service } = open();
    for (const chunk of ["\x1b[200~id", "\t", "3", "\x1b[201~"]) dashboard.handleInput(chunk);
    expect(peersTab(dashboard).idValue).toBe("id 3");
    expect(service.calls).toEqual(["open"]);
  });

  test("an invalid id shows the error inline; typing clears it", () => {
    const { dashboard } = open();
    for (const ch of "abc123") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    expect(text(dashboard)).toContain("Not an id: an id is 64 hex characters.");
    dashboard.handleInput("\x7f");
    expect(text(dashboard)).not.toContain("Not an id");
    expect(peersTab(dashboard).idValue).toBe("abc12");
    // This install's own id is refused too.
    peersTab(dashboard).idValue = SELF;
    dashboard.handleInput("\r");
    expect(text(dashboard)).toContain("That is this install's own id.");
  });

  test("initiator: connecting → code entry (with this install's short id) → verifying → naming → result", () => {
    const { dashboard, service } = open();
    service.setSession("initiator", { stage: "connecting" });
    expect(text(dashboard)).toContain(`Connecting to ${OTHER_SHORT}…`);
    expect(text(dashboard)).toContain("Esc: cancel");

    service.setStage({ stage: "code-entry" });
    let out = text(dashboard);
    expect(out).toContain(`${OTHER_SHORT} is showing a pairing code. Type it here.`);
    expect(out).toContain(`Code  (your id: ${SELF.slice(0, 10)})`);
    expect(out).toContain("Enter: send code    Esc: cancel");

    // A malformed code stays local (B allows one attempt) and shows inline.
    for (const ch of "abc") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    expect(text(dashboard)).toContain("A code is 8 characters, like ABCD-1234.");
    expect(service.calls.some((c) => c.startsWith("code:"))).toBe(false);
    for (const ch of "d-l2o4") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    expect(service.calls.at(-1)).toBe("code:ABCD1204");

    service.setStage({ stage: "verifying" });
    expect(text(dashboard)).toContain(`Checking the code with ${OTHER_SHORT}…`);

    service.setStage({ stage: "naming", savedName: OTHER_SHORT });
    out = text(dashboard);
    expect(out).toContain(`Paired with ${OTHER_SHORT}.`);
    expect(out).toContain(`Name for ${OTHER_SHORT}:`);
    expect(out).toContain(`Esc: keep "${OTHER_SHORT}"`);
    for (const ch of "Laptop B") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    expect(service.calls.at(-1)).toBe("name:Laptop B");

    service.setStage({ stage: "done", name: "Laptop B", alreadyPaired: false });
    expect(text(dashboard)).toContain(`Paired with "Laptop B" (${OTHER_SHORT}).`);
    expect(text(dashboard)).toContain("Enter or Esc: return to Peers");
    service.calls = [];
    dashboard.handleInput("x");
    expect(service.calls).toEqual([]);
    dashboard.handleInput("\r");
    expect(service.calls).toEqual(["dismiss"]);
    expect(peersTab(dashboard)).toBeTruthy();
  });

  test("responder: the request with its code, exactly as specified, then naming", () => {
    const { dashboard, service } = open();
    service.setSession("responder", { stage: "incoming" });
    expect(text(dashboard)).toContain(`Pairing request from ${OTHER_SHORT}…`);
    service.setStage({ stage: "code-shown", code: "ABCD1234", expiresAt: 0 });
    expect(text(dashboard)).toContain(`Pairing request from ${OTHER_SHORT}. Code: ABCD-1234. Expires in 2 min.`);
    expect(text(dashboard)).toContain("Esc: cancel");
    service.setStage({ stage: "naming", savedName: OTHER_SHORT });
    expect(text(dashboard)).toContain(`Name for ${OTHER_SHORT}:`);
    service.setStage({ stage: "done", name: "Old name", alreadyPaired: true });
    expect(text(dashboard)).toContain(`${OTHER_SHORT} was already paired, as "Old name".`);
  });

  test("the name prompt refuses, inline, another peer's name, this machine's name, and a /", () => {
    const dashboard = makeDashboard();
    dashboard.setMachineName("Studio");
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    dashboard.handleInput("I");
    const THIRD = "0b".repeat(32);
    service.set({
      peers: [
        { id: THIRD, name: "Laptop", pairedAt: "x" },
        // The peer being named is already saved, under its short id.
        { id: OTHER, name: OTHER_SHORT, pairedAt: "x" },
      ],
    });
    service.setSession("initiator", { stage: "naming", savedName: OTHER_SHORT });
    service.calls = [];
    const submit = (name: string) => {
      const dialog = peersTab(dashboard);
      dialog.sessionValue = "";
      for (const ch of name) dashboard.handleInput(ch);
      dashboard.handleInput("\r");
      return dialog;
    };

    expect(submit("laptop").error).toBe(`Another peer is already named "Laptop".`);
    expect(text(dashboard)).toContain(`Another peer is already named "Laptop".`);
    expect(submit(" STUDIO ").error).toBe(`"Studio" is this machine's name.`);
    expect(submit("@office").error).toBe("A machine name cannot start with @.");
    expect(submit("home/office").error).toBe(`A name cannot contain "/".`);
    expect(service.calls).toEqual([]);

    // Typing clears the error; the peer's own saved name and a new name are fine.
    dashboard.handleInput("x");
    expect(peersTab(dashboard).error).toBeNull();
    submit(OTHER_SHORT.toUpperCase());
    expect(service.calls).toEqual([`name:${OTHER_SHORT.toUpperCase()}`]);
    submit("Desk");
    expect(service.calls.at(-1)).toBe("name:Desk");
    // Esc and a blank name still keep the saved name.
    submit("   ");
    expect(service.calls.at(-1)).toBe("name:   ");
    dashboard.handleInput("\x1b");
    expect(service.calls.at(-1)).toBe("name:null");
  });

  test("every failure renders its message", () => {
    const { dashboard, service } = open();
    const cases: Array<[PairStage, string]> = [
      [{ stage: "failed", failure: { kind: "refused", reason: "not-accepting" } }, `Pairing refused: ${OTHER_SHORT} does not have its Peers tab open.`],
      [{ stage: "failed", failure: { kind: "refused", reason: "busy" } }, `Pairing refused: ${OTHER_SHORT} is busy with another pairing.`],
      [{ stage: "failed", failure: { kind: "wrong-code" } }, "Wrong code."],
      [{ stage: "failed", failure: { kind: "expired" } }, "The code expired."],
      [{ stage: "failed", failure: { kind: "cancelled" } }, "Pairing cancelled."],
      [{ stage: "failed", failure: { kind: "connection-failed", detail: "timed out" } }, "Connection failed: timed out"],
      [{ stage: "failed", failure: { kind: "error", detail: "message is not JSON" } }, "Pairing failed: message is not JSON"],
    ];
    for (const [stage, message] of cases) {
      service.setSession("initiator", stage);
      expect(text(dashboard)).toContain(message);
      expect(text(dashboard)).toContain("Enter or Esc: return to Peers");
    }
  });

  test("Esc: cancels while pairing runs, keeps the name at the name prompt, leaves a result, closes from idle", () => {
    const { dashboard, service } = open();
    for (const stage of [
      { stage: "connecting" },
      { stage: "code-entry" },
      { stage: "verifying" },
      { stage: "incoming" },
      { stage: "code-shown", code: "ABCD1234", expiresAt: 0 },
    ] as PairStage[]) {
      service.setSession("initiator", stage);
      service.calls = [];
      dashboard.handleInput("\x1b");
      expect(service.calls).toEqual(["cancel"]);
      expect(peersTab(dashboard)).toBeTruthy();
    }
    service.setSession("responder", { stage: "naming", savedName: OTHER_SHORT });
    service.calls = [];
    dashboard.handleInput("\x1b");
    expect(service.calls).toEqual(["name:null"]);
    service.setStage({ stage: "failed", failure: { kind: "cancelled" } });
    service.calls = [];
    dashboard.handleInput("x");
    expect(service.calls).toEqual([]);
    dashboard.handleInput("\x1b");
    expect(service.calls).toEqual(["dismiss"]);

    service.set({ session: null });
    service.calls = [];
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    expect(service.calls).toEqual(["close"]);
  });

  test("keys that pick other actions do nothing while the dialog is open", () => {
    const { dashboard, service } = open();
    service.setSession("responder", { stage: "code-shown", code: "ABCD1234", expiresAt: 0 });
    service.calls = [];
    for (const key of ["x", "?", "a", "\r", "j"]) dashboard.handleInput(key);
    expect(service.calls).toEqual([]);
    expect(peersTab(dashboard)).toBeTruthy();
  });

  test("a new session starts with an empty input and no stale error", () => {
    const { dashboard, service } = open();
    service.setSession("initiator", { stage: "code-entry" });
    for (const ch of "zz") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    const dialog = peersTab(dashboard);
    expect(dialog.sessionValue).toBe("zz");
    expect(dialog.error).not.toBeNull();
    service.setSession("responder", { stage: "naming", savedName: OTHER_SHORT });
    expect(dialog.sessionValue).toBe("");
    expect(dialog.error).toBeNull();
  });

  test("replacing the dialog closes it on the service (pairing is accepted only while it is open)", () => {
    const { dashboard, service } = open();
    dashboard.showDialog({ type: "help", lines: ["x"] });
    expect(service.calls).toEqual(["open", "close"]);
  });

  test("a 24-row terminal keeps code entry, its validation error and the hint on screen", () => {
    const originalRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const { tui, composite } = overlayTui(140, 24);
      dashboard.setTui(tui);
      const service = new FakePeerService();
      const peers = Array.from({ length: 11 }, (_, i) => ({ id: i.toString(16).repeat(64), name: `peer-${i}`, pairedAt: "x" }));
      service.set({ peers, links: peers.map(peer => ({ ...peer, connected: false, connectedAt: null, lastOkAt: null,
        coordinator: null, lastError: "connection refused", repos: null, agents: null, questions: null })) });
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      service.setSession("initiator", { stage: "code-entry" });
      dashboard.handleInput("12");
      dashboard.handleInput("\r");
      const visible = stripAnsi(composite(dashboard.render(140)).slice(-24).join("\n"));
      expect(visible).toContain("Code  (your id:");
      expect(visible).toContain("> 12█");
      expect(visible).toContain("A code is 8 characters");
      expect(visible).toContain("Enter: send code    Esc: cancel");
      expect(visible).toContain("connection refused");
      expect(visible).toMatch(/…and \d+ more/);
      expect(visible).toContain("└" + "─".repeat(68) + "┘");
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: originalRows, writable: true, configurable: true });
    }
  });

  test.each(["code-entry", "naming"] as const)("40x24 keeps the first peer visible alongside a %s error", stage => {
    const originalRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const { tui } = overlayTui(40, 24);
      dashboard.setTui(tui);
      const service = new FakePeerService();
      const peers = Array.from({ length: 11 }, (_, i) => ({ id: i.toString(16).repeat(64), name: `peer-${i}`, pairedAt: "x" }));
      service.set({ peers, links: peers.map(peer => ({ ...peer, connected: false, connectedAt: null, lastOkAt: null,
        coordinator: null, lastError: "connection refused while trying to reach the other endpoint during the most recent polling attempt", repos: null, agents: null, questions: null })) });
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      service.setSession("initiator", stage === "code-entry" ? { stage } : { stage, savedName: OTHER_SHORT });
      const value = stage === "code-entry" ? "12" : "peer-0";
      dashboard.handleInput(value);
      dashboard.handleInput("\r");
      const screen = renderNarrowDialog(dashboard, 40).slice(-24).map(stripAnsi);
      const lines = screen.map(line => line.slice(1, -1).trim());
      const content = lines.join(" ");
      expect(content).toContain("0000000000  offline");
      expect(content).toContain("connection refused");
      expect(lines).toContain("…and 10 more");
      expect(content).toContain(`> ${value}█`);
      if (stage === "code-entry") {
        expect(content).toContain("Code  (your id:");
        expect(content).toContain("A code is 8 characters, like ABCD-1234.");
        expect(content).toContain("Enter: send code    Esc: cancel");
      } else {
        expect(content).toContain(`Name for ${OTHER_SHORT}:`);
        expect(content).toContain('Another peer is already named "peer-0".');
        expect(content).toContain(`Enter: save    Esc: keep "${OTHER_SHORT}"`);
      }
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: originalRows, writable: true, configurable: true });
    }
  });

  test.each([70, 40])("the %i-column Peers overlay shows status, count, field, hint and borders", width => {
    const height = 24;
    const originalRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: height, writable: true, configurable: true });
    try {
      const dashboard = makeDashboard();
      const { tui } = overlayTui(width, height);
      dashboard.setTui(tui);
      const service = new FakePeerService();
      const peers = Array.from({ length: 11 }, (_, i) => ({ id: i.toString(16).repeat(64), name: "N".repeat(32), pairedAt: "x" }));
      service.set({ peers, links: peers.map(peer => ({ ...peer, connected: false, connectedAt: null, lastOkAt: null,
        coordinator: null, lastError: "connection refused", repos: null, agents: null, questions: null })) });
      dashboard.setPeerService(service);
      dashboard.handleInput("I");
      dashboard.handleInput("abc");
      const screen = renderNarrowDialog(dashboard, width).slice(-height).map(stripAnsi);
      const start = screen.findIndex(line => line.startsWith("┌─ Peers "));
      const end = screen.indexOf("└" + "─".repeat(width - 2) + "┘");
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const body = screen.slice(start + 1, end);
      for (const line of body) {
        expect(line).toStartWith("│");
        expect(line).toEndWith("│");
        expect(visibleWidth(line)).toBe(width);
      }
      const shown = body.filter(line => /\d{10}  offline/.test(line)).length;
      expect(shown).toBeGreaterThan(0);
      const content = body.map(line => line.slice(1, -1).trim()).join(" ");
      expect(content).toContain(`…and ${11 - shown} more (ib peer list shows all)`);
      expect(content).toContain("Pair with id > abc█");
      // With peers listed, the hint names the key that selects one; 40 columns wrap it.
      expect(content).toMatch(/Enter: pair {4}↑\/k: select a peer( {4}| )Esc: close/);
    } finally {
      Object.defineProperty(process.stdout, "rows", { value: originalRows, writable: true, configurable: true });
    }
  });

  // Selecting a paired peer: Enter reconnects it, Delete asks to remove it (SPEC §20.1).
  describe("paired peer selection", () => {
    const A = "1a".repeat(32);
    const B = "2b".repeat(32);
    const C = "3c".repeat(32);
    const peer = (id: string, name: string) => ({ id, name, pairedAt: "x" });
    const ROW_HINT = "Enter: reconnect    Delete: remove    Esc: close";
    const INPUT_HINT = "Enter: pair    ↑/k: select a peer    Esc: close";
    const PROMPT_HINT = "Enter or y: remove    Esc or n: cancel";

    function withPeers(...peers: Array<{ id: string; name: string; pairedAt: string }>) {
      const { dashboard, service } = open();
      service.set({ peers });
      return { dashboard, service, dialog: peersTab(dashboard) };
    }
    const settle = () => new Promise<void>(done => setImmediate(done));

    test("the input has focus first; Up/k selects the last peer, then the one above; Down/j returns to the input", () => {
      const { dashboard, dialog } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"), peer(C, "Charlie"));
      expect(dialog.selectedPeerId).toBeNull();
      expect(text(dashboard)).toContain("> █");
      expect(text(dashboard)).toContain(INPUT_HINT);
      const walk = (keys: string[]) => keys.map(key => { dashboard.handleInput(key); return dialog.selectedPeerId; });
      expect(walk(["k", "\x1b[A", "k", "k"])).toEqual([C, B, A, A]);
      expect(walk(["j", "\x1b[B", "j"])).toEqual([B, C, null]);
      // j and k never typed; the input still types the rest, and a paste keeps them.
      expect(dialog.idValue).toBe("");
      for (const chunk of ["ab", "\x1b[200~c", "k", "j\x1b[201~"]) dashboard.handleInput(chunk);
      expect(dialog.idValue).toBe("abckj");
      expect(dialog.selectedPeerId).toBeNull();
    });

    test("a selected row is marked like the Scheduled tab's, and the input loses its cursor", () => {
      const { dashboard, dialog } = withPeers(peer(A, "Alpha"), peer(C, "Charlie"));
      dialog.idValue = "ab";
      dashboard.handleInput("k");
      const rows = rendered(dashboard);
      expect(rows.find(row => row.includes(C.slice(0, 10)))).toContain(`${GREEN}> ${BOLD}Charlie`);
      // The marker takes the place of the indent, so the names stay in one column.
      expect(stripAnsi(rows.find(row => row.includes(C.slice(0, 10)))!)).toMatch(/│ {2}> Charlie /);
      expect(stripAnsi(rows.find(row => row.includes(A.slice(0, 10)))!)).toMatch(/│ {4}Alpha /);
      const out = text(dashboard);
      expect(out).toContain("> ab ");
      expect(out).not.toContain("█");
      expect(out).toContain(ROW_HINT);
    });

    test("with no peers, Up/k keeps focus in the input and Down/j reaches Publish", () => {
      const { dashboard, dialog } = withPeers();
      for (const key of ["k", "\x1b[A"]) dashboard.handleInput(key);
      expect(dialog.selectedPeerId).toBeNull();
      expect(dialog.idValue).toBe("");
      expect(text(dashboard)).toContain("Enter: pair    Esc: close");
      expect(text(dashboard)).not.toContain("select a peer");
      dashboard.handleInput("j");
      expect(text(dashboard)).toContain("Enter/Space: review publish");
    });

    test("Enter on a peer asks the service to reconnect it; its error shows inline, and moving clears it", () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"));
      dashboard.handleInput("k");
      dashboard.handleInput("k");
      service.calls = [];
      dashboard.handleInput("\r");
      expect(service.calls).toEqual([`reconnect:${A}`]);
      expect(dialog.error).toBeNull();
      service.reconnectError = "Peering is disabled: ib watch pid 4242 owns the endpoint.";
      dashboard.handleInput("\r");
      expect(service.calls).toEqual([`reconnect:${A}`, `reconnect:${A}`]);
      expect(text(dashboard)).toContain("Peering is disabled: ib watch pid 4242 owns the endpoint.");
      expect(rendered(dashboard).some(row => row.includes(`${RED}Peering is disabled`))).toBe(true);
      dashboard.handleInput("j");
      expect(dialog.error).toBeNull();
      expect(service.calls.some(call => call.startsWith("pair:"))).toBe(false);
    });

    test("digits switch tabs from a peer row and type in the input", () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"));
      dashboard.handleInput("1");
      expect(dialog.idValue).toBe("1");
      dashboard.handleInput("k");
      dashboard.handleInput("1");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(0);
      expect(service.calls).toEqual(["open", "close"]);
    });

    test("Esc on a peer row closes the dialog", () => {
      const { dashboard, service } = withPeers(peer(A, "Alpha"));
      dashboard.handleInput("k");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(service.calls).toEqual(["open", "close"]);
    });

    test("Delete or Backspace opens the remove prompt in place of the input; n and Esc cancel it", () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"));
      dashboard.handleInput("k");
      for (const [key, cancel] of [["\x1b[3~", "n"], ["\x7f", "\x1b"]]) {
        dashboard.handleInput(key!);
        const out = text(dashboard);
        expect(out).toContain(`Remove "Bravo" (${B.slice(0, 10)})?`);
        expect(out.replace(/[│\s]+/g, " ")).toContain("This machine stops polling it. The other machine keeps its own entry until it removes this one.");
        expect(out).toContain(PROMPT_HINT);
        expect(out).not.toContain("Pair with id");
        dashboard.handleInput(cancel!);
        expect(dialog.removing).toBeNull();
        expect(dialog.selectedPeerId).toBe(B);
        expect(text(dashboard)).toContain(ROW_HINT);
      }
      expect(peersTab(dashboard)).toBe(dialog);
      expect(service.calls).toEqual(["open"]);
    });

    test("Enter or y removes by full id, then selects the peer that took its place, else the new last, else the input", async () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"), peer(C, "Charlie"));
      service.calls = [];
      const remove = async (confirm: string, remaining: Array<ReturnType<typeof peer>>) => {
        dashboard.handleInput("\x1b[3~");
        dashboard.handleInput(confirm);
        const removing = dialog.removing!.peer.id;
        expect(service.calls.at(-1)).toBe(`remove:${removing}`);
        expect(text(dashboard)).toContain("Removing…");
        dashboard.handleInput("n"); // nothing to cancel any more
        expect(dialog.removing?.pending).toBe(true);
        // The service re-reads peers.json, then resolves.
        service.set({ peers: remaining });
        expect(dialog.removing?.pending).toBe(true);
        service.removals.at(-1)!.resolve(null);
        await settle();
        expect(dialog.removing).toBeNull();
        return dialog.selectedPeerId;
      };
      dashboard.handleInput("k");
      dashboard.handleInput("k");
      expect(await remove("\r", [peer(A, "Alpha"), peer(C, "Charlie")])).toBe(C);
      expect(await remove("y", [peer(A, "Alpha")])).toBe(A);
      expect(await remove("Y", [])).toBeNull();
      expect(service.calls).toEqual([`remove:${B}`, `remove:${C}`, `remove:${A}`]);
      expect(text(dashboard)).toContain("Enter: pair    Esc: close");
      expect(text(dashboard)).toContain("> █");
    });

    test("a failed removal shows its error in red and keeps the peer selected", async () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"));
      dashboard.handleInput("k");
      dashboard.handleInput("\x7f");
      dashboard.handleInput("\r");
      service.removals[0]!.resolve("Could not remove Alpha: disk full");
      await settle();
      expect(dialog.removing).toBeNull();
      expect(dialog.selectedPeerId).toBe(A);
      expect(rendered(dashboard).some(row => row.includes(`${RED}Could not remove Alpha: disk full`))).toBe(true);
      expect(text(dashboard)).toContain(ROW_HINT);
    });

    test("Esc while Removing… closes the dialog; reopened once the removal settles, the input has focus and no prompt shows", async () => {
      const { dashboard, service } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"));
      dashboard.handleInput("k");
      dashboard.handleInput("\x1b[3~");
      dashboard.handleInput("\r");
      expect(text(dashboard)).toContain("Removing…");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(service.calls).toEqual(["open", `remove:${B}`, "close"]);

      service.set({ peers: [peer(A, "Alpha")] });
      service.removals[0]!.resolve(null);
      await settle();
      dashboard.handleInput("I");
      const reopened = peersTab(dashboard);
      expect(reopened.selectedPeerId).toBeNull();
      expect(reopened.removing).toBeNull();
      const out = text(dashboard);
      expect(out).toContain("> █");
      expect(out).toContain(INPUT_HINT);
      expect(out).not.toContain("Remove \"");
      expect(out).not.toContain("Removing…");
      expect(service.calls).toEqual(["open", `remove:${B}`, "close", "open"]);
    });

    test("a peer that leaves the list cancels its prompt, and a selected one gives the input focus", () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"), peer(B, "Bravo"));
      dashboard.handleInput("k");
      dashboard.handleInput("\x1b[3~");
      service.set({ peers: [peer(A, "Alpha")] }); // ib peer remove, elsewhere
      expect(dialog.removing).toBeNull();
      expect(dialog.selectedPeerId).toBeNull();
      expect(text(dashboard)).toContain("> █");
      dashboard.handleInput("k");
      service.set({ peersError: "peers.json: not valid JSON" });
      expect(dialog.selectedPeerId).toBeNull();
      expect(service.calls).toEqual(["open"]);
    });

    test("a pairing session takes over from a selected row or the prompt; when it ends, the input has focus", () => {
      const { dashboard, service, dialog } = withPeers(peer(A, "Alpha"));
      for (const keys of [["k"], ["k", "\x1b[3~"]]) {
        for (const key of keys) dashboard.handleInput(key);
        service.setSession("responder", { stage: "incoming" });
        expect(text(dashboard)).toContain(`Pairing request from ${OTHER_SHORT}…`);
        expect(dialog.selectedPeerId).toBeNull();
        expect(dialog.removing).toBeNull();
        dashboard.handleInput("k"); // no navigation during a session
        expect(dialog.selectedPeerId).toBeNull();
        service.set({ session: null });
        expect(text(dashboard)).toContain("> █");
        expect(text(dashboard)).toContain(INPUT_HINT);
      }
    });

    test("a short overlay keeps the selected peer's row on screen", () => {
      const originalRows = process.stdout.rows;
      Object.defineProperty(process.stdout, "rows", { value: 24, writable: true, configurable: true });
      try {
        const peers = Array.from({ length: 11 }, (_, i) => peer(i.toString(16).repeat(64), `peer-${i}`));
        const { dashboard, service, dialog } = withPeers(...peers);
        service.set({ links: peers.map(p => ({ ...p, connected: false, connectedAt: null, lastOkAt: null,
          coordinator: null, lastError: "connection refused", repos: null, agents: null, questions: null })) });
        const visible = () => rendered(dashboard).map(stripAnsi).join("\n");
        /** The peers whose rows show; the count line must name all the others, hidden above or below. */
        const shownPeers = () => {
          const out = visible();
          const shown = [...out.matchAll(/peer-(\d+) +[0-9a-f]{10}  offline/g)].map(match => Number(match[1]));
          expect(shown.length).toBeGreaterThan(0);
          expect(out).toContain(`…and ${peers.length - shown.length} more`);
          return shown;
        };
        expect(visible()).not.toContain("peer-9");
        dashboard.handleInput("k"); // the last listed peer: the 10th
        expect(dialog.selectedPeerId).toBe(peers[9]!.id);
        expect(visible()).toMatch(/> peer-9 +9999999999  offline/);
        const atLast = shownPeers();
        expect(atLast.at(-1)).toBe(9);
        expect(atLast).not.toContain(0); // the rows above are left out
        for (let i = 0; i < 9; i++) dashboard.handleInput("k");
        expect(visible()).toMatch(/> peer-0 +0000000000  offline/);
        const atFirst = shownPeers();
        expect(atFirst[0]).toBe(0);
        expect(atFirst).not.toContain(9);
      } finally {
        Object.defineProperty(process.stdout, "rows", { value: originalRows, writable: true, configurable: true });
      }
    });
  });

  test("every row fits the dialog in every stage", () => {
    const { dashboard, service } = open();
    service.set({
      peers: [{ id: OTHER, name: "N".repeat(32), pairedAt: "x" }],
      links: [{ id: OTHER, name: "N".repeat(32), connected: false, connectedAt: null, lastOkAt: Date.now() - 50 * 3_600_000, coordinator: null, lastError: "e".repeat(160), repos: null, agents: null, questions: null }],
    });
    const stages: PairStage[] = [
      { stage: "connecting" },
      { stage: "code-entry" },
      { stage: "code-shown", code: "ABCD1234", expiresAt: 0 },
      { stage: "naming", savedName: "N".repeat(32) },
      { stage: "failed", failure: { kind: "error", detail: "x".repeat(120) } },
    ];
    peersTab(dashboard).idValue = "y".repeat(200);
    for (const width of [70, 40]) {
      service.set({ session: null });
      const idle = (dashboard as any).dialogOverlay.render(width) as string[];
      expect(idle.filter((row) => visibleWidth(row) !== width)).toEqual([]);
      for (const stage of stages) {
        service.setSession("initiator", stage);
        const rows = (dashboard as any).dialogOverlay.render(width) as string[];
        expect(rows.filter((row) => visibleWidth(row) !== width)).toEqual([]);
      }
    }
  });
});

// The unified Agents tree and the read-only guard (SPEC §20.5). The
// poller's state comes from the scripted FakePeerService; tmux and git go
// through recording fakes, so nothing here reaches a real session or worktree.
describe("Unified peer repos in the Agents tree", () => {
  const PEER_B = "0b".repeat(32);
  const PEER_C = "0c".repeat(32);
  const PEER_D = "0d".repeat(32);
  const WIDTH = 160;
  /** The peers' names in links(): a remote row's key starts with its peer's name. */
  const PEER_NAMES: Record<string, string> = { [PEER_B]: "Laptop B", [PEER_C]: "Laptop C", [PEER_D]: "Laptop D" };
  /** A remote agent's selection key (peer-repos.ts peerEntryKey): `<peer name>/<repo>/<id>`. */
  const agentKey = (peer: string, repo: string, id: string) => `${PEER_NAMES[peer]}/${repo}/${id}`;
  const repoKey = (repo: string) => `/${repo.toLowerCase()}`;
  const repos = (...names: string[]) => names.map((name) => ({ registryName: name, displayName: name, remoteUrl: null, relPath: null }));
  const WORKER_KEY = agentKey(PEER_B, "itsybitsy", "worker-abc");

  let origRows: number;
  let spawns: string[][];
  beforeEach(() => {
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });
    const recorded: string[][] = [];
    spawns = recorded;
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      recorded.push(cmd);
      return makeSpawnResult(1);
    });
    gitStatusSpawnCtx.set((cmd: string[]) => {
      recorded.push(cmd);
      return makeSpawnResult(1);
    });
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    tmuxPollerSpawnCtx.reset();
    gitStatusSpawnCtx.reset();
  });

  function remote(id: string, repoName: string, overrides: Partial<RemoteAgent> = {}): RemoteAgent {
    return { id, nickname: null, repoName, repoRegistryName: repoName, repoPath: `/remote/${repoName}`, state: "running", agentType: "worker", manager: null, createdEpoch: Math.floor(Date.now() / 1000), model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, ...overrides };
  }

  /** Laptop B connected; Laptop C unreachable, offline; Laptop D never answered. */
  function links(): PeerLinkState[] {
    const now = Date.now();
    return [
      {
        id: PEER_B, name: "Laptop B", connected: true, connectedAt: now - 300_000, lastOkAt: now, coordinator: null, lastError: null,
        repos: repos("itsybitsy", "other-repo"),
        agents: [
          remote("worker-abc", "itsybitsy", { manager: "manager-def", nickname: "abc-nick", model: "codex:gpt-5-codex" }),
          remote("manager-def", "itsybitsy", { state: "waiting", agentType: "manager", icon: "棋" }),
          remote("agent-1", "other-repo", { state: "complete" }),
        ],
        questions: [],
      },
      { id: PEER_C, name: "Laptop C", connected: false, connectedAt: null, lastOkAt: now - 125_000, coordinator: null, lastError: "timed out", repos: repos("app"), agents: [remote("agent-1", "app")], questions: [] },
      { id: PEER_D, name: "Laptop D", connected: false, connectedAt: null, lastOkAt: null, coordinator: null, lastError: "timed out", repos: null, agents: null, questions: null },
    ];
  }

  /** A dashboard whose one local agent is `agent-1` (selected), with `links()` as the poller's state. */
  function setup(): { dashboard: DashboardComponent; service: FakePeerService; local: Agent } {
    const dashboard = makeDashboard();
    const local = makeAgent("agent-1", "/repos/local");
    dashboard.onUpdate([local], [makeFlatAgent(local)], []);
    const service = new FakePeerService();
    const current = links();
    service.state = { ...service.state, links: current, peers: current.map(link => ({ id: link.id, name: link.name, pairedAt: "x" })) };
    dashboard.setPeerService(service);
    return { dashboard, service, local };
  }

  /** The screen as of `at`. To compare two renders, take both at one instant:
   * agent rows show an age in seconds, and the footer shows the time. */
  function renderAt(dashboard: DashboardComponent, at: Date): string[] {
    setSystemTime(at);
    try {
      return dashboard.render(WIDTH);
    } finally {
      setSystemTime();
    }
  }

  const keyOf = (dashboard: DashboardComponent): string | null => {
    const row = dashboard.agentTree.selectedRemote;
    return row ? peerEntryKey(row) : null;
  };

  /** Press j until the selected row is `key`: real navigation, through the guard. */
  function selectByKey(dashboard: DashboardComponent, key: string): void {
    for (let i = 0; i < 30 && keyOf(dashboard) !== key; i++) dashboard.handleInput("j");
    expect(keyOf(dashboard)).toBe(key);
  }

  /** Tab to the selected remote row's message editor (`s` opens the send dialog instead). */
  function focusEditor(dashboard: DashboardComponent): void {
    const inEditor = () => dashboard.focus === "active-agent" && dashboard.focusManager.subFocus === "input";
    for (let i = 0; i < 10 && !inEditor(); i++) dashboard.handleInput("\t");
    expect(inEditor()).toBe(true);
  }

  /** Wait for a send's path dialog, expect its `items` all unchecked, check the ones in `attach`, and submit it with Enter. */
  async function submitPathDialog(dashboard: DashboardComponent, items: readonly string[], attach: readonly string[] = items) {
    await waitFor(() => dashboard.dialog?.type === "multi-select", { message: "the path dialog" });
    const picker = assertDialog(dashboard.dialog, "multi-select");
    expect(picker.prompt).toBe("Send as attachments to Laptop B:");
    expect(picker.items).toEqual([...items]);
    expect(picker.checked).toEqual(items.map(() => false));
    for (const [index, item] of items.entries()) {
      if (index) dashboard.handleInput("j");
      if (attach.includes(item)) dashboard.handleInput(" ");
    }
    dashboard.handleInput("\r");
  }

  /** Every row of the Agents tree at `width`, uncut by the sidebar's height. */
  function treeRows(dashboard: DashboardComponent, width = 60): string[] {
    dashboard.agentTree.maxHeight = 100;
    return dashboard.agentTree.render(width);
  }

  const resetNotice = (dashboard: DashboardComponent) => {
    (dashboard as any).lastSentNotice = null;
  };

  /**
   * The text of the main area's center (`pane` 2) or right (`pane` 1) pane in
   * rendered `lines`, its wrapped lines joined: the cells after the sidebar's
   * seam, split on the panes' seam.
   */
  function paneText(lines: string[], pane: 1 | 2): string {
    return lines
      .map((line) => stripAnsi(line).split("│"))
      .filter((cells) => cells.length >= 3)
      .map((cells) => cells[cells.length - pane]!.trim())
      .filter((cell) => cell !== "")
      .join(" ");
  }

  test("j from the local coordinator output, Tab, k cannot edit the hidden coordinator", () => {
    const { dashboard } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    dashboard.agentTree.selectSystemCoordinator();
    dashboard.syncSelectedAgent();
    dashboard.coordinatorPane.hasPolled = true;
    dashboard.focusManager.setFocus("coordinator");
    dashboard.focusManager.setSubFocus("pane");
    dashboard.handleInput("j");
    expect(keyOf(dashboard)).toBe(PEER_B + "/@system");
    expect(dashboard.focusManager.current()).toBe("agent-tree");
    dashboard.handleInput("\t");
    expect(dashboard.focusManager.current()).toBe("info");
    dashboard.handleInput("k");
    expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
    expect(dashboard.coordinatorInputField.getText()).toBe("");
  });

  test("on the Teams tab j from the local coordinator, Tab, k uses the visible tree", () => {
    const { dashboard } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    dashboard.agentTree.selectSystemCoordinator();
    dashboard.syncSelectedAgent();
    dashboard.coordinatorPane.hasPolled = true;
    dashboard.focusManager.setFocus("coordinator");
    dashboard.handleInput("2");
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "east", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    dashboard.handleInput("j");
    expect(dashboard.activeSelectionSource).toBe("teams");
    expect(dashboard.focus).toBe("teams-tree");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("info");
    dashboard.handleInput("k");
    expect(dashboard.coordinatorInputField.getText()).toBe("");
    expect(dashboard.activeSelectionSource).toBe("teams");
  });

  test("Tab visits the full-width peer capture, its editor and Send", () => {
    const { dashboard } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    dashboard.focusManager.setFocus("right-pane");
    selectByKey(dashboard, PEER_B + "/@system");
    expect(dashboard.focus).toBe("active-agent");
    for (const sub of ["input", "send"] as const) {
      dashboard.handleInput("\t");
      expect(dashboard.focusManager.subFocus).toBe(sub);
    }
    for (const stop of ["agent-tree", "info", "active-agent"] as const) {
      dashboard.handleInput("\t");
      expect(dashboard.focus).toBe(stop);
      expect(dashboard.focusManager.subFocus).toBe("pane");
    }
    expect(dashboard.render(180).join("")).toContain(REVERSE + BOLD + " Laptop B/@system ");
    for (const stop of ["info", "agent-tree", "active-agent"] as const) {
      dashboard.handleInput("\x1b[Z");
      expect(dashboard.focus).toBe(stop);
    }
  });

  test.each(["1", "2"])("the peer coordinator replaces TREE with a fixed capture on sidebar %s", async tab => {
    const { dashboard, service, local } = setup();
    const peer = { ...links()[0]!, repos: [], agents: [] };
    service.set({ peers: [{ id: peer.id, name: peer.name, pairedAt: "now" }], links: [peer] });
    dashboard.onUpdate([local], [{ kind: "system-coordinator", state: "running", age: "1m" },
      makeFlatRepoHeader("local", local.repoPath), makeFlatAgent(local)], []);
    dashboard.persistLayout();
    await flushPendingSave();
    const saved = await loadLayout();
    const persist = spyOn(dashboard, "persistLayout");
    dashboard.teamsTree.setFlatList([
      { kind: "team-header", teamName: "east", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const screen = () => dashboard.render(180);
    const expectSidebar = (name: "Agents" | "Teams") => {
      const title = screen().find(line => line.includes(REVERSE + BOLD + ` ${name} ` + RESET));
      expect(title).toBeDefined();
      expect(visibleWidth(title!.split("│")[0]!)).toBe(saved!.sidebarWidth);
      expect(dashboard.focus).toBe(name === "Teams" ? "teams-tree" : "agent-tree");
    };
    try {
      if (tab === "1") dashboard.agentTree.selectAgent(local);
      else dashboard.agentTree.selectByRepoPath(local.repoPath);
      dashboard.syncSelectedAgent();
      for (let i = 0; i < PANE_MODES.length && dashboard.rightPane.mode !== "TREE"; i++) dashboard.handleInput("p");
      dashboard.handleInput(tab);
      expect(dashboard.rightPane.mode).toBe("TREE");
      expect(stripAnsi(screen().join(" "))).toContain(" TREE ");
      expect(dashboard.focus).toBe("agent-tree");
      if (tab === "1") {
        dashboard.handleInput("j"); // wrap to local @system, then its paired child
        expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
        dashboard.handleInput("j");
      } else {
        dashboard.handleInput("k"); // the peer is immediately above the repo in the expanded Agents tree
      }
      expect(keyOf(dashboard)).toBe(PEER_B + "/@system");
      await waitFor(() => stripAnsi(screen().join(" ")).includes("peer capture"));
      expectSidebar(tab === "1" ? "Agents" : "Teams");
      for (const key of ["p", "n", "\x1b[D", "\x1b[C", "[", "]", "{", "}"]) {
        resetNotice(dashboard);
        dashboard.handleInput(key);
        expect(dashboard.notice).toBe("[]{}".includes(key) ? "resize from a local row" : "view mode is fixed for remote coordinators");
        expect(dashboard.rightPane.mode).toBe("AGENT LOG");
        expect(stripAnsi(screen().join(" "))).toContain("peer capture");
      }
      expect(stripAnsi(screen().at(-2)!)).not.toContain("p/n: pane");
      if (tab === "2") {
        // Carry the peer selection across sidebar switches. From Teams, j selects the team.
        dashboard.handleInput("1");
        dashboard.handleInput("2");
        expect(keyOf(dashboard)).toBe(PEER_B + "/@system");
        dashboard.handleInput("j");
        expect(dashboard.channelPane.teamName).toBe("east");
        expectSidebar("Teams");
        dashboard.handleInput("1");
        selectByKey(dashboard, PEER_B + "/@system");
      }
      dashboard.handleInput(tab === "1" ? "\t" : "\x1b[9u");
      expect(dashboard.focus).toBe("info");
      dashboard.handleInput("j");
      expect(dashboard.agentTree.selectedRepoPath).toBe(local.repoPath);
      expect(dashboard.rightPane.mode).toBe("REPO");
      expectSidebar("Agents");
      dashboard.handleInput("2");
      dashboard.handleInput("j");
      expect(dashboard.channelPane.teamName).toBe("east");
      expectSidebar("Teams");
      expect(persist).not.toHaveBeenCalled();
      await flushPendingSave();
      expect(await loadLayout()).toEqual(saved);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test.each(["?", "/", "@", "I"])("dialog %s pauses coordinator reads and resumes once", async key => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const timers = new Set<() => void>();
    (dashboard as any).remotePanePoller.every = (_ms: number, tick: () => void) => {
      timers.add(tick);
      return () => timers.delete(tick);
    };
    const pending = Promise.withResolvers<{ state: string; text: string }>();
    service.fetchPane.mockImplementationOnce(() => pending.promise);
    try {
      selectByKey(dashboard, PEER_B + "/@system");
      dashboard.handleInput(key);
      expect(dashboard.dialog).not.toBeNull();
      for (let tick = 0; tick < 3; tick++) for (const poll of timers) poll();
      expect(timers.size).toBe(0);
      expect(service.fetchPane).toHaveBeenCalledTimes(1);
      pending.resolve({ state: "running", text: "late reply" });
      await Promise.resolve();
      expect((dashboard as any).remotePane.render(60, 3).join(" ")).not.toContain("late reply");
      dashboard.closeDialog();
      expect(timers.size).toBe(1);
      expect(service.fetchPane).toHaveBeenCalledTimes(2);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("the peer coordinator uses main width and its scroll keys affect only its capture", async () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const last = "peer-output-".repeat(8);
    service.fetchPane.mockResolvedValue({ state: "running", text: [
      ...Array.from({ length: (process.stdout.rows || 24) + 20 }, (_, i) => "line " + i), last,
    ].join("\n") });
    try {
      selectByKey(dashboard, PEER_B + "/@system");
      await Promise.resolve();
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      expect(screen()).toContain(last);
      dashboard.handleInput(";");
      expect(screen()).not.toContain(last);
      expect(dashboard.coordinatorPane.scrollBack).toBe(0);
      expect(dashboard.rightPane.scrollOffset).toBe(0);
      dashboard.handleInput("l");
      expect(screen()).toContain(last);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test.each(["agent", "coordinator"] as const)("remote %s capture jumps within the peer's history cap", async kind => {
    const { dashboard, service, local } = setup();
    dashboard.onUpdate([local], [makeFlatSystemCoordinator(), makeFlatAgent(local)], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const history = Array.from({ length: 300 }, (_, i) => `peer row ${String(i + 1).padStart(3, "0")}`).join("\n");
    const releaseHistory = Promise.withResolvers<void>();
    let tail = "initial peer tail";
    service.fetchPane.mockImplementation(async (_peer, _target, lines) => {
      if (lines === 5_000) await releaseHistory.promise;
      return { state: "running", text: lines === 5_000 ? history : tail };
    });
    try {
      const key = kind === "agent" ? WORKER_KEY : PEER_B + "/@system";
      selectByKey(dashboard, key);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes(tail));
      service.fetchPane.mockClear();
      const jump = dashboard.jumpCaptureToEdge(true);
      expect(service.fetchPane.mock.calls).toEqual([[PEER_B, kind === "agent"
        ? { op: "agent-pane", repo: "itsybitsy", id: "worker-abc" } : { op: "coordinator-pane" }, 5_000]]);
      dashboard.handleInput(";");
      dashboard.handleInput("l");
      releaseHistory.resolve();
      await jump;
      // A second down input still works before the first paint of the history.
      dashboard.handleInput("l");
      expect(screen()).toContain("peer row 021");
      expect(screen()).not.toContain("peer row 020");
      dashboard.scrollOutput(true);
      dashboard.scrollOutput(true);
      expect(screen()).toContain("peer row 001");
      tail = "fresh peer tail";
      await dashboard.jumpCaptureToEdge(false);
      await waitFor(() => screen().includes(tail));
      expect(service.fetchPane.mock.calls.map(call => call[2])).toEqual([5_000, 200]);
    } finally {
      releaseHistory.resolve();
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("a remote jump waiting on the peer slot does not start after its capture is covered", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const reply = Promise.withResolvers<{ state: string; text: string }>();
    service.fetchPane.mockImplementationOnce(() => reply.promise);
    try {
      dashboard.syncSelectedAgent();
      const jump = dashboard.jumpCaptureToEdge(true);
      expect(service.fetchPane.mock.calls.map(call => call[2])).toEqual([200]);
      dashboard.handleInput("l");
      dashboard.jumpToMode("DENIALS");
      await dashboard.jumpCaptureToEdge(true);
      reply.resolve({ state: "running", text: "late peer capture" });
      await jump;
      expect(service.fetchPane.mock.calls.map(call => call[2])).toEqual([200]);
      expect(dashboard.render(180).join("\n")).not.toContain("late peer capture");
    } finally {
      reply.resolve({ state: "running", text: "" });
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  /** A peer's capture of `lines` numbered history lines, then a Claude input box and three status lines. */
  const peerHistory = (lines: number) => [
    ...Array.from({ length: lines }, (_, i) => "history " + (lines - i)),
    "─".repeat(300), "❯ ", "─".repeat(300), "  status one", "  status two", "  status three",
  ].join("\n");

  test("leaving a scrolled-back remote agent reads only the row it moves to, with that row's budget", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    service.fetchPane.mockImplementation(async (_peer, _target, lines) => ({ state: "running", text: peerHistory(lines) }));
    try {
      selectByKey(dashboard, WORKER_KEY);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("history 1"));
      for (let i = 0; i < 80; i++) { dashboard.handleInput(";"); screen(); }
      await waitFor(() => /history [2-9]\d\d/.test(screen()));
      const worker = service.fetchPane.mock.calls.at(-1)!;
      expect(worker[1]).toEqual({ op: "agent-pane", repo: "itsybitsy", id: "worker-abc" });
      expect(worker[2]).toBeGreaterThan(200);
      // The worker's reads have settled; move to the manager above it.
      await Bun.sleep(0);
      const before = service.fetchPane.mock.calls.length;
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      screen();
      await Bun.sleep(0);
      expect(service.fetchPane.mock.calls.slice(before)).toEqual([
        [PEER_B, { op: "agent-pane", repo: "itsybitsy", id: "manager-def" }, 200],
      ]);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("re-syncing an unchanged remote selection while scrolled back, or opening a dialog, starts no read", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    service.fetchPane.mockImplementation(async (_peer, _target, lines) => ({ state: "running", text: peerHistory(lines) }));
    try {
      // The manager reports no model, so its capture is sliced by Claude's detector.
      selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("status one"));
      expect((dashboard as any).remotePane.statusLines(80)).toHaveLength(3);
      for (let i = 0; i < 80; i++) { dashboard.handleInput(";"); screen(); }
      await waitFor(() => /history [2-9]\d\d/.test(screen()));
      expect(service.fetchPane.mock.calls.at(-1)![2]).toBeGreaterThan(200);
      await Bun.sleep(0);
      const before = service.fetchPane.mock.calls.length;
      // The three status lines sit under the editor; the re-sync sizes the pane as render() does.
      for (let i = 0; i < 3; i++) { (dashboard as any).syncRemotePane(); screen(); }
      await Bun.sleep(0);
      expect(service.fetchPane.mock.calls.length).toBe(before);
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      await Bun.sleep(0);
      expect(service.fetchPane.mock.calls.length).toBe(before);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("scrolling a remote agent requests older history on the next poll", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    let poll: () => void = () => {};
    (dashboard as any).remotePanePoller.every = (_ms: number, tick: () => void) => { poll = tick; return () => {}; };
    service.fetchPane.mockImplementation(async (_peer, _target, lines) => ({
      state: "running", text: Array.from({ length: lines }, (_, i) => "history " + (lines - i)).join("\n"),
    }));
    try {
      selectByKey(dashboard, WORKER_KEY);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("history 1"));
      for (let i = 0; i < 80; i++) { dashboard.handleInput(";"); screen(); }
      poll();
      await Promise.resolve();
      const lines = service.fetchPane.mock.calls.at(-1)![2];
      expect(lines).toBeGreaterThan(210);
      expect(screen()).toMatch(/history [2-9]\d\d/);
      dashboard.handleInput("s");
      expect(assertDialog(dashboard.dialog, "textarea").prompt).toBe("Send message to Laptop B/abc-nick:");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("C on a detached remote agent shows [opened in terminal] once the client attaches, without selecting the row again", async () => {
    const { dashboard, service } = setup();
    dashboard.clientCheckIntervalMs = 10;
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const session = remoteTerminalSessionFor({ peerId: PEER_B, repo: "itsybitsy", agent: "worker-abc" })!;
    const live = { attached: false };
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      if (cmd[1] !== "list-clients") return makeSpawnResult(1);
      return makeSpawnResult(0, live.attached && cmd[3] === `=${session}:` ? "client-0\n" : "");
    });
    terminalWindowCtx.set({ runTmux: async () => 0, openInGhostty: async () => ({ ok: true, message: "Opened in Ghostty" }) });
    service.fetchPane.mockResolvedValue({ state: "running", text: "peer capture" });
    try {
      selectByKey(dashboard, WORKER_KEY);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("peer capture"));
      // Detached on selection, so the selection's own check stopped.
      await Bun.sleep(30);
      expect(screen()).not.toContain("[opened in terminal]");
      dashboard.handleInput("C");
      await Bun.sleep(30);
      expect(screen()).not.toContain("[opened in terminal]");
      live.attached = true;
      await waitFor(() => screen().includes("[opened in terminal]"));
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      // Detaching brings the capture back on a later check, still with no reselection.
      live.attached = false;
      await waitFor(() => screen().includes("peer capture"));
    } finally {
      terminalWindowCtx.reset();
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("while this machine's ib-remote session for a remote agent has a client, its pane shows the local [opened in terminal] panel", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const session = remoteTerminalSessionFor({ peerId: PEER_B, repo: "itsybitsy", agent: "worker-abc" })!;
    const live = { attached: true };
    const asked: string[] = [];
    tmuxPollerSpawnCtx.set((cmd: string[]) => {
      if (cmd[1] !== "list-clients") return makeSpawnResult(1);
      asked.push(cmd[3]!);
      return makeSpawnResult(0, live.attached ? "client-0\n" : "");
    });
    service.fetchPane.mockResolvedValue({ state: "running", text: "peer capture" });
    try {
      selectByKey(dashboard, WORKER_KEY);
      const screen = () => stripAnsi(dashboard.render(180).join("\n"));
      await waitFor(() => screen().includes("[opened in terminal]"));
      // Each remote row passed on the way was checked as it was selected.
      expect(asked.at(-1)).toBe(`=${session}:`);
      expect(screen()).toContain(session);
      expect(screen()).not.toContain("peer capture");
      // Detached and selected again: the capture is back.
      live.attached = false;
      dashboard.handleInput("k");
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => screen().includes("peer capture"));
      expect(screen()).not.toContain("[opened in terminal]");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("the peer coordinator's own input box is trimmed and its status lines sit below the dashboard editor", async () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const sep = "─".repeat(300);
    service.fetchPane.mockResolvedValue({ state: "running",
      text: ["peer reply", sep, "❯ /rc", sep, "  ⏵⏵ auto mode on", ""].join("\n") });
    try {
      selectByKey(dashboard, PEER_B + "/@system");
      await Promise.resolve();
      const main = dashboard.render(180).map((line) => stripAnsi(line).split("│").at(-1)!.trim()).filter(Boolean);
      expect(main).not.toContain("❯ /rc");
      const reply = main.indexOf("peer reply");
      const prompt = main.indexOf("❯");
      const status = main.indexOf("⏵⏵ auto mode on");
      expect(reply).toBeGreaterThan(0);
      expect(prompt).toBeGreaterThan(reply);
      expect(main[prompt + 1]).toMatch(/^─+ \[Send\] ─+$/);
      expect(status).toBe(prompt + 2);
      expect(main.slice(reply + 1, prompt - 1).every((line) => !/^─+$/.test(line))).toBe(true);

      // More status lines than the main area holds (a `/` menu on the peer)
      // still fill the terminal exactly, with the editor kept on screen.
      const menu = Array.from({ length: 60 }, (_, i) => `  /command-${i}`);
      service.fetchPane.mockResolvedValue({ state: "running", text: ["peer reply", sep, "❯ /", sep, ...menu].join("\n") });
      const poller = (dashboard as any).remotePanePoller;
      poller.poll(poller.source);
      await waitFor(() => stripAnsi(dashboard.render(180).join("\n")).includes("/command-0"));
      const lines = dashboard.render(180);
      expect(lines).toHaveLength(process.stdout.rows);
      expect(stripAnsi(lines.join("\n"))).toContain("[Send]");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("a peer agent's own input box is trimmed by its CLI's detector and its status lines sit below the dashboard editor", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    // worker-abc runs codex on Laptop B: a `›` prompt over its status bar, no separators.
    const codexStatus = "gpt-5-codex · ~/proj · Context 42% · 3h left";
    service.fetchPane.mockResolvedValue({ state: "running", text: ["peer reply", "› draft", codexStatus].join("\n") });
    try {
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => stripAnsi(dashboard.render(180).join("\n")).includes("peer reply"));
      const rows = dashboard.render(180).map(stripAnsi);
      const row = (text: string) => rows.findIndex((line) => line.includes(text));
      expect(row("› draft")).toBe(-1);
      expect(row("[Send]")).toBeGreaterThan(row("peer reply"));
      expect(row(codexStatus)).toBe(row("[Send]") + 1);
      expect(rows).toHaveLength(process.stdout.rows);

      // A Claude agent's `/` menu: more status lines than the pane holds still
      // fill the terminal exactly, with the editor kept on screen.
      const sep = "─".repeat(300);
      const menu = Array.from({ length: 60 }, (_, i) => `  /command-${i}`);
      service.fetchPane.mockResolvedValue({ state: "running", text: ["peer reply", sep, "❯ /", sep, ...menu].join("\n") });
      selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
      await waitFor(() => stripAnsi(dashboard.render(180).join("\n")).includes("/command-0"));
      const lines = dashboard.render(180);
      expect(lines).toHaveLength(process.stdout.rows);
      expect(stripAnsi(lines.join("\n"))).toContain("[Send]");
      expect(stripAnsi(lines.join("\n"))).not.toContain("❯ /");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("a highlighted coordinator shows the startup denial, then the remote capture when permitted", async () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    try {
      service.remoteStartDenial = "Dashboard is inside tmux";
      selectByKey(dashboard, PEER_B + "/@system");
      expect(stripAnsi(dashboard.render(180).join("\n"))).toContain("Dashboard is inside tmux");
      expect(service.fetchPane).not.toHaveBeenCalled();
      service.remoteStartDenial = null;
      service.set({});
      await waitFor(() => stripAnsi(dashboard.render(180).join("\n")).includes("peer capture"));
      expect(service.fetchPane.mock.calls).toEqual([[PEER_B, { op: "coordinator-pane" }, 200]]);
      dashboard.handleInput("s");
      const send = assertDialog(dashboard.dialog, "textarea");
      expect(send.prompt).toBe("Send message to Laptop B/@system:");
      send.onSubmit("hi");
      await waitFor(() => dashboard.dialog === null);
      expect(service.sendRemoteMessage.mock.calls[0]?.slice(0, 2)).toMatchObject([PEER_B, {
        from: { kind: "user" }, target: { kind: "system" }, message: "hi", files: [],
      }]);
      dashboard.handleInput("k");
      expect(stripAnsi(dashboard.render(180).join("\n"))).not.toContain("peer capture");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("unpairing the selected coordinator returns to @system while the stale link still exists", () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const cancel = mock(() => {});
    (dashboard as any).remotePanePoller.every = () => cancel;
    try {
      selectByKey(dashboard, PEER_B + "/@system");
      const remaining = [{ id: PEER_C, name: "Renamed machine", pairedAt: "now" }];
      service.set({ peers: remaining });
      expect(service.state.links.some(link => link.id === PEER_B)).toBe(true);
      expect(dashboard.agentTree.isSystemCoordinatorSelected).toBe(true);
      expect(dashboard.agentTree.visibleList.filter(row => row.kind === "remote-coordinator").map(row => row.peerName))
        .toEqual(["Renamed machine"]);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(service.fetchPane).toHaveBeenCalledTimes(1);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("paired coordinators are selectable children of @system, including offline peers", () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const [b, c] = links();
    for (const count of [0, 1, 2]) {
      const current = [b!, c!].slice(0, count);
      service.set({ peers: current.map(link => ({ ...link, pairedAt: "x" })),
        links: current.map(link => ({ ...link, coordinator: { state: "compacting" } })) });
      expect(dashboard.agentTree.visibleList.filter(row => row.kind === "remote-coordinator")).toHaveLength(count);
      expect(dashboard.agentTree.visibleList.slice(0, 1 + count).map(row => row.kind)).toEqual([
        "system-coordinator", ...Array(count).fill("remote-coordinator"),
      ]);
    }
    const rows = treeRows(dashboard);
    expect(stripAnsi(rows[0]!)).toContain("running");
    expect(rows[1]).toContain(ITALIC + "Laptop B");
    expect(rows[1]).toContain(GREEN + "connected" + RESET);
    expect(rows[2]).toContain(RED + "offline" + RESET);
    // Connected: the link word and how long it has been up, without the coordinator's state.
    expect(stripAnsi(rows[1]!).trimEnd()).toMatch(/Laptop B +connected +5m$/);
    expect(stripAnsi(rows[2]!)).toContain("compacting");
    expect(rows[2]).toContain(DIM);
    expect(stripAnsi(rows[2]!)).toContain("2m ago");
    selectByKey(dashboard, PEER_B + "/@system");
    expect(stripAnsi(dashboard.infoPanel.render(60).join("\n"))).toContain("State: compacting");
    selectByKey(dashboard, PEER_C + "/@system");
    service.set({ peers: [c!, b!].map(link => ({ ...link, pairedAt: "x" })), links: [c!, b!] });
    expect(keyOf(dashboard)).toBe(PEER_C + "/@system");
    expect(stripAnsi(dashboard.infoPanel.render(60).join("\n"))).toContain("Machine: Laptop C · offline");
    const permittedAscii = new Set([..."jkJK123V@?/I;l:Ls.ahATEH", "\t", "\x03"]);
    const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
    for (const key of permittedAscii) expect(dashboard.refuseKey(key)).toBe(false);
    const refused = new Set([
      ...ascii.filter(key => !permittedAscii.has(key)),
      "i", " ", "\r", "edit these notes", "x", "!", "R", "P", "r", "m", "N",
      "d", "o", "O", "G", "C", "\x1b[200~pasted text\x1b[201~",
    ]);
    const handlers = [
      ...Object.keys(agentActions).filter(name => typeof (agentActions as Record<string, unknown>)[name] === "function")
        .map(name => spyOn(agentActions as Record<string, any>, name).mockImplementation(() => undefined)),
      spyOn(dashboard, "jumpToMode"), spyOn(dashboard.infoPanel.notesEditor, "handleInput"),
      spyOn(dashboard.inputField, "handleInput"), spyOn(dashboard.coordinatorInputField, "handleInput"),
    ];
    try {
      for (const key of refused) {
        resetNotice(dashboard);
        dashboard.handleInput(key);
        const notice = ["[", "]", "{", "}"].includes(key) ? "resize from a local row"
          : ["p", "n", "d", "e", "g"].includes(key) ? "view mode is fixed for remote coordinators" : REMOTE_READ_ONLY_NOTICE;
        expect(dashboard.notice).toBe(notice);
        expect(dashboard.dialog).toBeNull();
      }
      for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
    } finally {
      for (const handler of handlers) handler.mockRestore();
    }
    expect(dashboard.agentTree.selectedAgent).toBeNull();
    expect(keyOf(dashboard)).toBe(PEER_C + "/@system");
    service.set({ peers: [{ ...b!, pairedAt: "x" }], links: [{ ...b!, connected: false, connectedAt: null, lastError: null, lastOkAt: null }] });
    expect(treeRows(dashboard)[1]).toContain(YELLOW + "connecting" + RESET);
  });

  test("a connected peer with no coordinator row says unavailable in the info panel, not the tree", () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const [b] = links();
    service.set({ peers: [{ ...b!, pairedAt: "x" }], links: [b!] });
    expect(stripAnsi(treeRows(dashboard)[1]!).trimEnd()).toMatch(/Laptop B +connected +5m$/);
    selectByKey(dashboard, PEER_B + "/@system");
    expect(stripAnsi(dashboard.infoPanel.render(60).join("\n"))).toContain("State: unavailable");
  });

  test("peer coordinator and remote agent rows share the local rows' state and age columns", () => {
    const { dashboard, service, local } = setup();
    dashboard.onUpdate([local], [{ kind: "system-coordinator", state: "running", age: "1m" }, makeFlatAgent(local)], []);
    const [b, c, d] = links();
    // D has not answered yet (connecting); C is offline and last reported a coordinator state.
    const current = [b!, { ...c!, coordinator: { state: "compacting" } }, { ...d!, lastError: null }];
    service.set({ peers: current.map(link => ({ id: link.id, name: link.name, pairedAt: "x" })), links: current });
    const rows = treeRows(dashboard).map(row => stripAnsi(row).trimEnd());
    const stateIndex = (row: string) => row.search(/ (running|waiting|complete|connected|offline|connecting)\b/) + 1;
    const stateCol = (row: string) => visibleWidth(row.slice(0, stateIndex(row)));
    /** Where the age ends: the state word, its padding, then the age. */
    const ageEnd = (row: string) => stateCol(row) + row.slice(stateIndex(row)).match(/^\S+ +\S+/)![0].length;
    const coordinator = rows.find(row => row.includes("◆ coordinator"))!;
    const peer = (name: string) => rows.find(row => row.includes(name))!;
    const stated = rows.filter(row => stateCol(row) > 0);
    // The coordinator, three peers, the local agent and four remote agents.
    expect(stated).toHaveLength(9);
    for (const row of stated) expect(stateCol(row)).toBe(stateCol(coordinator));
    expect(peer("Laptop B")).toMatch(/connected +5m$/);
    expect(peer("Laptop C")).toMatch(/offline +2m ago  compacting$/);
    expect(peer("Laptop D")).toMatch(/Laptop D +connecting$/);
    for (const name of ["Laptop B", "Laptop C"]) expect(ageEnd(peer(name))).toBe(ageEnd(coordinator));
  });

  test("at a narrow width remote and peer rows keep the shared state column and are cut at the edge like local rows", () => {
    const { dashboard, service, local } = setup();
    dashboard.onUpdate([local], [{ kind: "system-coordinator", state: "running", age: "1m" }, makeFlatAgent(local)], []);
    const [b] = links();
    // The widest name is a remote one, so it sets the shared name column.
    const wide = { ...b!, agents: b!.agents!.map(a => a.id === "manager-def" ? { ...a, nickname: "a-remote-nickname-wider-than-every-other-name" } : a) };
    service.set({ peers: [{ id: wide.id, name: wide.name, pairedAt: "x" }], links: [wide] });
    const STATE = / (running|waiting|complete|connected)\b/;
    const stateCol = (row: string) => visibleWidth(row.slice(0, row.search(STATE) + 1));
    const full = treeRows(dashboard, WIDTH).map(row => stripAnsi(row).trimEnd());
    const coordinator = full.find(row => row.includes("◆ coordinator"))!;
    // Room for only the first 3 cells of each state.
    const cut = treeRows(dashboard, stateCol(coordinator) + 3).map(row => stripAnsi(row).trimEnd());
    const stated = full.flatMap((row, i) => row.search(STATE) < 0 ? [] : [i]);
    // The coordinator, the peer, the local agent and three remote agents.
    expect(stated).toHaveLength(6);
    for (const i of stated) {
      const row = full[i]!;
      expect(stateCol(row)).toBe(stateCol(coordinator));
      expect(cut[i]).toBe(row.slice(0, row.search(STATE) + 1) + row.match(STATE)![1]!.slice(0, 3));
    }
  });

  test("remote-only repos follow local rows in display order, with italic agents and dim stale rows", () => {
    const { dashboard } = setup();
    const raw = treeRows(dashboard);
    expect(raw.map(stripAnsi).slice(1).map((r) => r.trimEnd().replace(/  +(waiting|running|complete) +\d+s$/, " $1 <age>"))).toEqual([
      "▾ app", "└── ⚙ agent-1 running <age>",
      "▾ itsybitsy", "└── 棋 manager-def waiting <age>", "    └── ⚙ abc-nick running <age>",
      "▾ other-repo", "└── ⚙ agent-1 complete <age>",
    ]);
    expect(raw.map((r) => r.includes(ITALIC))).toEqual([false, false, true, false, true, true, false, true]);
    expect(raw[2]).toContain(DIM);
    expect(raw[2]).not.toContain(getStateColors().running!);
    expect(raw[4]).toContain(getStateColors().waiting!);
  });

  test("matches registry name across paths and case, keeping local order, labels, actions and selection", () => {
    const dashboard = makeDashboard();
    const local = makeAgent("manager", "/here/app");
    const localChild = makeAgent("kid", "/here/app");
    const header = makeFlatRepoHeader("Local nickname", "/here/app", true, true, true, "App");
    const localOnly = makeFlatRepoHeader("Only here", "/here/other");
    const localRows = [header, { ...makeFlatAgent(local), connector: "└── " },
      { ...makeFlatAgent(localChild), depth: 1, connector: "    └── " }, localOnly];
    dashboard.onUpdate([local, localChild], localRows, []);
    dashboard.agentTree.selectByRepoPath(header.repoPath);
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    const peer = (index: number, registry: string) => ({
      ...links()[index]!, repos: [...repos(registry), { registryName: "remote", displayName: "Empty remote", remoteUrl: null, relPath: null }],
      agents: [remote("kid", registry, { manager: "manager" }), remote("manager", registry)],
    });
    service.set({ links: [peer(0, "APP"), peer(1, "app")] });
    expect(dashboard.agentTree.selectedRepoPath).toBe(header.repoPath);
    expect(dashboard.agentTree.visibleList.map((r) => {
      if (r.kind === "agent") return r.connector + r.agent.id;
      if (r.kind === "remote-agent") return r.connector + peerEntryKey(r);
      if (r.kind === "repo-header" || r.kind === "remote-repo-header") return [r.kind, r.repoName];
    })).toEqual([
      ["repo-header", "Local nickname"], "├── manager", "│   └── kid",
      "├── Laptop B/APP/manager", "│   └── Laptop B/APP/kid",
      "└── Laptop C/app/manager", "    └── Laptop C/app/kid",
      ["repo-header", "Only here"], ["remote-repo-header", "Empty remote"],
    ]);
    const newAgent = spyOn(agentActions, "handleNewAgent").mockImplementation(() => {});
    try {
      dashboard.handleInput("a");
      expect(newAgent).toHaveBeenCalledWith(dashboard);
      dashboard.handleInput(".");
      expect(dashboard.agentTree.pinnedRepoPaths.has(header.repoPath)).toBe(true);
      expect(dashboard.agentTree.pinnedRemoteRepoNames.size).toBe(0);
    } finally {
      newAgent.mockRestore();
    }
    // Dropping and restoring the local registration keeps the same selected header.
    dashboard.onUpdate([], [localOnly], []);
    expect(keyOf(dashboard)).toBe("/app");
    dashboard.onUpdate([local, localChild], localRows, []);
    expect(dashboard.agentTree.selectedRepoPath).toBe(header.repoPath);
    service.set({ links: [] });
    expect(dashboard.agentTree.selectedRepoPath).toBe(header.repoPath);
  });

  test("one empty local registration still owns its shared header under running-only", () => {
    const dashboard = makeDashboard();
    dashboard.setRepos([{ name: "APP", nickname: "Local app", path: "/here/empty" }]);
    dashboard.onUpdate([], [], []);
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    service.set({ links: [links()[1]!] });
    dashboard.agentTree.setRepoFilter("running-only");
    expect(dashboard.agentTree.visibleList.map((row) => row.kind)).toEqual(["repo-header", "remote-agent"]);
    expect(dashboard.agentTree.selectByRepoPath("/here/empty")).toBe(true);
    service.set({ links: [] });
    expect(dashboard.agentTree.selectedRepoHeader).toBe("Local app");
  });

  for (const hasLocalAgent of [false, true]) {
    test(`synthesized header opens its local path and shows its local repo summary (local agent: ${hasLocalAgent})`, () => {
      const dashboard = makeDashboard();
      const repoPath = "/here/Local App";
      dashboard.setRepos([{ name: "APP", nickname: "Local app", path: repoPath }]);
      const agents = hasLocalAgent ? [makeAgent("local-worker", repoPath)] : [];
      dashboard.onUpdate(agents, agents.map((agent) => makeFlatAgent(agent)), []);
      const service = new FakePeerService();
      dashboard.setPeerService(service);
      service.set({ links: [links()[1]!] });
      expect(dashboard.agentTree.selectByRepoPath(repoPath)).toBe(true);
      dashboard.syncSelectedAgent();
      const open = spyOn(ghostty, "openPathInGhostty").mockResolvedValue({ ok: true, message: "opened" });
      try {
        dashboard.handleInput("G");
        expect(open).toHaveBeenCalledTimes(1);
        expect(open).toHaveBeenCalledWith(repoPath);
      } finally {
        open.mockRestore();
      }
      for (const mode of ["REPO", "AGENT LOG"] as const) {
        dashboard.rightPane.setMode(mode);
        const rows = dashboard.rightPane.render(80).join("\n");
        expect(rows).toContain("\x1b]8;;file:///here/Local%20App\x07/here/Local App\x1b]8;;\x07");
        if (mode === "AGENT LOG") {
          expect(stripAnsi(rows)).toContain(hasLocalAgent ? "▾ Local app" : "▸ Local app");
          expect(stripAnsi(rows)).toContain(`Agents: ${agents.length}`);
        }
      }
    });
  }

  test("Favorites repaints its selected local favorite when a peer adds or removes the single-repo header", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);
    const local = makeAgent("fav", "/here/app");
    dashboard.setRepos([{ name: "app", path: local.repoPath }]);
    dashboard.onUpdate([local], [makeFlatAgent(local)], []);
    dashboard.agentTree.addFavorite(dashboard.agentTree.agentKey(local));
    dashboard.setSidebarMode("favorites");
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    const kinds = () => dashboard.agentTree.visibleList.map((row) => row.kind);
    const before = counter.renders();
    expect(kinds()).toEqual(["agent"]);
    service.set({ links: [links()[1]!] });
    expect(counter.renders()).toBe(before + 1);
    expect(kinds()).toEqual(["repo-header", "agent"]);
    service.set({ links: [] });
    expect(counter.renders()).toBe(before + 2);
    expect(kinds()).toEqual(["agent"]);
    expect(dashboard.selectedAgent).toBe(local);
  });

  test("reuses merged rows across renders and invalidates on peer, local, filter and carve-out changes", () => {
    const { dashboard, service, local } = setup();
    const tree = dashboard.agentTree;
    const initial = tree.visibleList;
    treeRows(dashboard, 40);
    treeRows(dashboard, 80);
    expect(tree.visibleList).toBe(initial);
    service.set({ links: [links()[1]!] });
    const changed = tree.visibleList;
    expect(changed).not.toBe(initial);
    tree.setFlatList([makeFlatAgent(local)]);
    expect(tree.visibleList).not.toBe(changed);
    tree.setFavoritesOnly(true);
    const favorites = tree.visibleList;
    expect(favorites.map((r) => r.kind)).toEqual(["agent"]);
    tree.deselect();
    expect(tree.visibleList).toEqual([]);
    expect(tree.visibleList).not.toBe(favorites);
    tree.addFavorite(tree.agentKey(local));
    expect(tree.visibleList.map((r) => r.kind)).toEqual(["agent"]);
  });

  test("identical paths with different registry names keep separate headers", () => {
    const dashboard = makeDashboard();
    const service = new FakePeerService();
    dashboard.onUpdate([], [makeFlatRepoHeader("Same label", "/local", false, false, false, "a")], []);
    dashboard.setPeerService(service);
    service.set({ links: [{ ...links()[0]!, repos: [{ registryName: "b", displayName: "Same label", remoteUrl: null, relPath: null }],
      agents: [remote("worker", "Same label", { repoRegistryName: "b", repoPath: "/local" })] }] });
    expect(dashboard.agentTree.visibleList.map((row) => row.kind)).toEqual(["repo-header", "remote-repo-header", "remote-agent"]);
  });

  test("a remote state that names an inherited property is drawn as text, never as the property", () => {
    const { dashboard, service } = setup();
    const odd = ["constructor", "toString", "__proto__", "hasOwnProperty"];
    service.set({ links: [{ ...links()[0]!, repos: repos("app"), agents: odd.map((state, i) => remote(`odd-${i}`, "app", { state })) }] });
    const rows = treeRows(dashboard).join("\n");
    for (const state of odd) expect(stripAnsi(rows)).toContain(state);
    expect(rows).not.toContain("function");
    expect(rows).not.toContain("[object");
    // The info panel shows a local agent's fields, which have no state line:
    // none of the odd states draws anything inherited there either.
    dashboard.infoPanel.displayHeight = 20;
    odd.forEach((_, i) => {
      selectByKey(dashboard, agentKey(PEER_B, "app", `odd-${i}`));
      const info = dashboard.infoPanel.render(60).join("\n");
      expect(stripAnsi(info)).toContain(`Full id: laptop-b/app/odd-${i}`);
      expect(info).not.toContain("function");
      expect(info).not.toContain("[object");
    });
  });

  test("running-only hides stopped remote agents and their empty header", () => {
    const { dashboard, service } = setup();
    service.set({ links: [{ ...links()[0]!, repos: repos("app"), agents: [remote("old", "app", { state: "stopped" })] }] });
    dashboard.agentTree.setRepoFilter("running-only");
    expect(dashboard.agentTree.visibleList.map((row) => row.kind)).toEqual(["agent"]);
  });

  test.each([
    ["remote agent", agentKey(PEER_B, "app", "old")],
    ["peer coordinator", PEER_B + "/@system"],
    ["empty remote-only header", repoKey("empty")],
  ])("V cycles the filter and keeps the selected %s", (_, key) => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    service.set({ links: [{ ...links()[0]!, repos: repos("app", "empty"), agents: [remote("old", "app", { state: "stopped" })] }] });
    selectByKey(dashboard, key);

    for (const filter of ["non-empty", "running-only", "all"] as const) {
      dashboard.handleInput("V");
      expect(dashboard.agentTree.repoFilter).toBe(filter);
      expect(keyOf(dashboard)).toBe(key);
      const visible = dashboard.agentTree.visibleList;
      expect(visible.some(row => row.kind === "remote-agent")).toBe(filter !== "running-only" || key === agentKey(PEER_B, "app", "old"));
      expect(visible.some(row => row.kind === "remote-repo-header" && peerEntryKey(row) === repoKey("empty")))
        .toBe(filter === "all" || key === repoKey("empty"));
    }
  });

  for (const width of [40, 80]) {
    test(`at ${width} columns a remote row's state keeps its styling through selection and disconnect`, () => {
      const { dashboard, service } = setup();
      const name = "P".repeat(32);
      const agent = remote("worker", "app", { nickname: "nick", state: "waiting" });
      const peer = { ...links()[0]!, name, repos: repos("app"), agents: [agent] };
      service.set({ links: [peer] });
      const assertStyle = (stale: boolean, selected: boolean) => {
        const line = treeRows(dashboard, width).find((row) => row.includes("nick"))!;
        // SGR 0 clears all three attributes. Look after the last reset before the state.
        const atState = line.slice(0, line.indexOf("waiting")).split("\x1b[0m").at(-1)!;
        expect(line).toContain("waiting");
        expect(atState).toContain(ITALIC);
        expect(atState.includes(DIM)).toBe(stale);
        expect(atState.includes("\x1b[7m")).toBe(selected);
        // The styling ends at the state word, not after the state column's
        // padding: under REVERSE a style left on paints the padding cells.
        expect(line).toContain("waiting\x1b[0m");
        // No styling stays open past the row: nothing follows its last reset
        // but padding (an unselected row resets after the state word, before
        // the state column's padding, as a local row does).
        expect(line).toContain("\x1b[0m");
        expect(line.slice(line.lastIndexOf("\x1b[0m") + "\x1b[0m".length)).not.toContain("\x1b[");
        // A selected row is highlighted across the full width.
        if (selected) expect(visibleWidth(line)).toBe(width);
        else expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      };
      assertStyle(false, false);
      selectByKey(dashboard, `${name}/app/worker`);
      assertStyle(false, true);
      dashboard.infoPanel.displayHeight = 20;
      const machine = () => dashboard.infoPanel.render(width).find(row => stripAnsi(row).startsWith("Machine:"))!;
      const expectedLine = (connection: string) => {
        const available = width - visibleWidth(`Machine:  · ${connection}`);
        const label = available >= name.length ? name : name.slice(0, available - 1) + "…";
        return `Machine: ${label} · ${connection}`;
      };
      expect(stripAnsi(machine()).trimEnd()).toBe(expectedLine("connected"));
      expect(machine()).toContain(`${GREEN}connected${RESET}`);
      service.set({ links: [{ ...peer, connected: false, connectedAt: null, lastOkAt: Date.now() - 125_000 }] });
      assertStyle(true, true);
      expect(stripAnsi(machine()).trimEnd()).toBe(expectedLine("offline"));
      expect(machine()).toContain(`${RED}offline${RESET}`);
      dashboard.handleInput("k");
      assertStyle(true, false);
    });

    test(`at ${width} columns every row fits and a long remote name moves every row's state, as a long local name does`, () => {
      const { dashboard, service } = setup();
      const long = remote("n".repeat(100), "r".repeat(100), { repoPath: `/${"p".repeat(200)}`, state: "s".repeat(50), agentType: "t".repeat(100), model: "x".repeat(100), manager: "m".repeat(100) });
      const short = remote("short", "r".repeat(100), { repoPath: `/${"p".repeat(200)}` });
      service.set({ links: [{ id: PEER_B, name: "P".repeat(32), connected: true, connectedAt: Date.now(), lastOkAt: Date.now(), coordinator: null, lastError: null, repos: repos(long.repoName), agents: [long, short], questions: [] }] });
      const rows = treeRows(dashboard, width);
      expect(rows.filter((r) => visibleWidth(r) > width)).toEqual([]);
      // The long name widens the shared name column, so the local and the
      // short remote row lose their state off the right edge together. The
      // long one's manager is not among the peer's agents, so it is marked ⚠.
      expect(rows.map((r) => stripAnsi(r).trimEnd())).toEqual([
        "◆ agent-1",
        `▾ ${"r".repeat(width - 3)}…`,
        `├── ⚠ ⚙ ${"n".repeat(width - 8)}`,
        "└── ⚙ short",
      ]);
      // The info panel and the whole screen fit too, with the long row selected.
      selectByKey(dashboard, `${"P".repeat(32)}/${"r".repeat(100)}/${"n".repeat(100)}`);
      dashboard.infoPanel.displayHeight = 20;
      expect(dashboard.infoPanel.render(width).filter((r) => visibleWidth(r) > width)).toEqual([]);
      dashboard.sidebarWidth = width;
      expect(dashboard.render(WIDTH).filter((r) => visibleWidth(r) > WIDTH)).toEqual([]);
    });
  }

  test("a long remote state is cut to its 16-cell state column", () => {
    const { dashboard, service } = setup();
    service.set({ links: [{ ...links()[0]!, repos: repos("app"), agents: [remote("worker", "app", { state: "s".repeat(50) })] }] });
    const row = treeRows(dashboard, WIDTH).map(stripAnsi).find((r) => r.includes("worker"))!;
    // A full-width row: the age, then the model (none sent) and the empty summary.
    expect(row.trimEnd()).toMatch(new RegExp(`worker +${"s".repeat(15)}… +\\d+s  —$`));
  });

  test("the selected remote agent's orphan warning follows its manager leaving and coming back, with no local refresh", () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    dashboard.infoPanel.displayHeight = 20;
    const warned = () => dashboard.infoPanel.render(60).map(stripAnsi).some((line) => line.startsWith("⚠ Manager not found: manager-def"));
    const row = () => treeRows(dashboard).map(stripAnsi).find((r) => r.includes("abc-nick"))!;
    const peers = () => {
      const [first, ...rest] = links();
      return { first: first!, rest };
    };
    expect(warned()).toBe(false);
    const gone = peers();
    service.set({ links: [{ ...gone.first, agents: gone.first.agents!.filter((agent) => agent.id !== "manager-def") }, ...gone.rest] });
    expect(keyOf(dashboard)).toBe(WORKER_KEY);
    expect(row()).toContain("⚠ ⚙ abc-nick");
    expect(warned()).toBe(true);
    const back = peers();
    service.set({ links: [back.first, ...back.rest] });
    expect(row()).not.toContain("⚠");
    expect(warned()).toBe(false);
  });

  test("same-id agents in a shared repo keep their own highlight and info when peer rows move or disconnect", () => {
    const { dashboard, service, local } = setup();
    const name = local.repoRegistryName;
    dashboard.setRepos([{ name, path: local.repoPath }]);
    const peer = (base: PeerLinkState, state: string): PeerLinkState => ({
      ...base, connected: true, connectedAt: Date.now(), coordinator: null, lastError: null, repos: repos(name), agents: [remote(local.id, name, { state })],
    });
    const [first, second] = links();
    const b = peer(first!, "waiting");
    const c = peer(second!, "complete");
    service.set({ links: [b, c] });
    expect(treeRows(dashboard).map(stripAnsi).filter((line) => line.includes(local.id))).toHaveLength(3);
    selectByKey(dashboard, agentKey(PEER_B, name, local.id));
    expect(dashboard.infoPanel.remote).toMatchObject({ peerId: PEER_B });
    const key = agentKey(PEER_C, name, local.id);
    selectByKey(dashboard, key);
    const checkSelection = (linkState: string) => {
      expect(keyOf(dashboard)).toBe(key);
      const highlighted = treeRows(dashboard).filter((r) => r.includes("\x1b[7m")).map(stripAnsi);
      expect(highlighted).toEqual([expect.stringContaining("complete")]);
      dashboard.infoPanel.displayHeight = 20;
      const info = dashboard.infoPanel.render(60).map(stripAnsi).join("\n");
      expect(info).toContain(`Machine: Laptop C · ${linkState}`);
      // The row key keeps the display name; Full id is the clean address.
      expect(info).toContain(`Full id: laptop-c/${name}/${local.id}`);
      expect(dashboard.selectedAgent).toBeNull();
    };
    checkSelection("connected");
    const index = () => dashboard.agentTree.visibleList.findIndex((r) => r.kind === "remote-agent" && peerEntryKey(r) === key);
    const originalIndex = index();
    service.set({ links: [c] });
    expect(index()).toBe(originalIndex - 1);
    checkSelection("connected");
    service.set({ links: [b, c] });
    expect(index()).toBe(originalIndex);
    checkSelection("connected");
    service.set({ links: [b, { ...c, connected: false, connectedAt: null, lastOkAt: Date.now() - 125_000 }] });
    checkSelection("offline");
  });

  test("the @ jump lists the remote agents with the local one, in tree order, and no remote-only header or peer coordinator", () => {
    const { dashboard } = setup();
    dashboard.handleInput("@");
    const items = assertDialog(dashboard.dialog, "fuzzy").allItems.map(stripAnsi);
    const names = items.map((item) => item.split("  ")[0]);
    // One item per agent row, as `<repo>/<id>` here and `<peer>/<repo>/<id>` on a peer (SPEC §20.5 "The `@` jump").
    expect(names).toEqual([
      "test/agent-1", "Laptop C/app/agent-1", "Laptop B/itsybitsy/manager-def", "Laptop B/itsybitsy/worker-abc", "Laptop B/other-repo/agent-1",
    ]);
    const shown = dashboard.agentTree.visibleList.flatMap((row) => row.kind === "agent" ? [`${row.agent.repoName}/${row.agent.id}`]
      : row.kind === "remote-agent" ? [`${row.peerName}/${row.remote.repoRegistryName}/${row.remote.id}`] : []);
    expect(names).toEqual(shown);
    expect(items[names.indexOf("Laptop B/itsybitsy/worker-abc")]).toContain("  abc-nick  ");
  });

  test("the @ jump finds a remote agent by its id or nickname when long machine and repo names cut them from its item", () => {
    // 40 characters each, with no `s` or `w`: only the id or the nickname can match.
    const machine = "Laptop-A-in-the-back-lab-next-to-the-hub";
    const repo = "alpha-monorepo-for-the-billing-platform1";
    for (const query of ["Scout", "worker"]) {
      const { dashboard, service } = setup();
      const [first] = links();
      service.set({ links: [{ ...first!, name: machine, repos: repos(repo), agents: [remote("worker", repo, { nickname: "Scout" })] }] });
      dashboard.handleInput("@");
      const jump = assertDialog(dashboard.dialog, "fuzzy");
      const item = jump.allItems.find((i) => i.startsWith(`${machine}/`))!;
      expect(item.split("  ")[0]).toBe(`${`${machine}/${repo}`.slice(0, 79)}…`);
      for (const key of query) dashboard.handleInput(key);
      expect(jump.filteredItems).toEqual([item]);
      dashboard.handleInput("\r");
      expect(dashboard.dialog).toBeNull();
      expect(keyOf(dashboard)).toBe(`${machine}/${repo}/worker`);
    }
  });

  test("a selected remote agent shows its capture in the center and its fields in the info panel", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    try {
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => paneText(dashboard.render(WIDTH), 2).startsWith("peer capture"));
      expect(service.fetchPane.mock.calls.at(-1)).toEqual([PEER_B, { op: "agent-pane", repo: "itsybitsy", id: "worker-abc" }, 200]);
      // TREE draws the tree, and the full-width modes (DIFF, DENIALS, ERRORS,
      // QUESTIONS) the normal full-width pane. Since plan Phase 8 each split
      // mode shows the agent's own content, read from the peer, where it
      // showed `Not available for remote agents`.
      const splitText: Partial<Record<PaneMode, string>> = {
        "PROXY LOG": "proxy-log of worker-abc",
        "WATCHDOG LOG": "watchdog-log of worker-abc",
        "AGENT LOG": "agent-log of worker-abc",
        "INITIAL PROMPT": "Prompt: Prompt for worker-abc second line",
        "STATUS": "worker-abc ok",
      };
      for (const mode of PANE_MODES.filter((m) => m !== "TREE" && !FULL_WIDTH_MODES.has(m))) {
        if (mode === "SCHEDULED MESSAGES") {
          // Peer rows have no local outbox. Neither a jump nor cycling
          // back from AGENT LOG should open another recipient's queue.
          dashboard.jumpToMode("AGENT LOG");
          dashboard.jumpToMode(mode);
          expect(dashboard.currentMode).toBe("AGENT LOG");
          dashboard.handleInput("n");
          expect(dashboard.currentMode).toBe("WATCHDOG LOG");
          dashboard.handleInput("p");
          expect(dashboard.currentMode).toBe("AGENT LOG");
          continue;
        }
        dashboard.jumpToMode(mode);
        await waitFor(() => paneText(dashboard.render(WIDTH), 1) === splitText[mode], { message: `${mode}'s content` });
        const lines = dashboard.render(WIDTH);
        // The message editor sits at the bottom of the center pane, under the
        // capture, as on a local agent's tmux pane, and never spans the right pane.
        expect(paneText(lines, 2)).toMatch(/^peer capture ─+ ❯ ─+ \[Send\] ─+$/);
        expect(stripAnsi(lines[1]!)).toContain(` Laptop B/abc-nick ─`);
        expect(stripAnsi(lines[1]!)).toContain(` ${mode} `);
      }
      // Read once, while INITIAL PROMPT showed the agent; never in the other modes.
      expect(service.fetchAgentPrompt.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc"]]);
      dashboard.infoPanel.displayHeight = 20;
      const info = dashboard.infoPanel.render(60).map((r) => stripAnsi(r).trimEnd()).filter((r) => r !== "");
      // The local panel's fields, under the Machine line: the lights, Git
      // Status and Paths from the agent's probe, Sandbox from the snapshot.
      expect(info).toEqual([
        "Machine: Laptop B · connected",
        "● Codex", "● Watchdog", "● Tmux", "● Git Status (abc1234, 0 commits)",
        "Full id: laptop-b/itsybitsy/worker-abc",
        "Nickname: abc-nick",
        "Type: worker",
        "Model: codex:gpt-5-codex",
        "Sandbox: disabled",
        "Paths: runtime roots only",
      ]);

      // Cycling to TREE is still available. Selecting the manager opens its own capture.
      dashboard.jumpToMode("TREE");
      const tree = stripAnsi(dashboard.render(WIDTH).join("\n"));
      expect(tree).toContain("abc-nick");
      expect(tree).not.toContain(REMOTE_RIGHT_PANE_TEXT);
      dashboard.handleInput("k");
      expect(dashboard.rightPane.mode).not.toBe("TREE");
      await waitFor(() => paneText(dashboard.render(WIDTH), 2).startsWith("peer capture"));
      expect(service.fetchPane.mock.calls.at(-1)?.[1]).toEqual({ op: "agent-pane", repo: "itsybitsy", id: "manager-def" });
      // A peer that sent no model shows the same placeholder as the other absent fields.
      expect(dashboard.infoPanel.render(60).map((r) => stripAnsi(r).trimEnd())).toContain("Model: —");
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  test("INITIAL PROMPT reads a remote agent's prompt while it shows the agent, caches it per agent, and scrolls it with ; and l", async () => {
    const { dashboard, service } = setup();
    const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
    const replies = new Map<string, PromiseWithResolvers<string>>();
    service.fetchAgentPrompt.mockImplementation((_peerId, _repo, id) => {
      const reply = Promise.withResolvers<string>();
      replies.set(id, reply);
      return reply.promise;
    });
    const right = () => paneText(dashboard.render(WIDTH), 1);
    const ids = () => service.fetchAgentPrompt.mock.calls.map((call) => call[2]);
    try {
      selectByKey(dashboard, WORKER_KEY);
      expect(ids()).toEqual([]);
      dashboard.jumpToMode("INITIAL PROMPT");
      expect(right()).toBe("Loading prompt.txt...");
      // The read waits for the AGENT LOG read the selection started: one request at a time per agent.
      await waitFor(() => ids().length === 1);
      const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
      replies.get("worker-abc")!.resolve(long);
      // Anchored at the bottom, as a local agent's prompt is.
      await waitFor(() => right().endsWith("line 99 line 100"));
      // A dialog over the pane pauses the read; closing it reads again at once.
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(ids()).toEqual(["worker-abc", "worker-abc"]);
      replies.get("worker-abc")!.resolve(long);
      await Bun.sleep(0);
      for (let i = 0; i < 40; i++) dashboard.handleInput(";");
      expect(right()).toStartWith("Prompt: line 1 line 2 ");
      for (let i = 0; i < 40; i++) dashboard.handleInput("l");
      expect(right()).toEndWith("line 99 line 100");

      // A failed read shows its reason, as a local read failure does.
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      expect(right()).toBe("Loading prompt.txt...");
      replies.get("manager-def")!.reject(new Error("Machine is disconnected"));
      await waitFor(() => right() === "Prompt: Machine is disconnected");

      // Back on the worker, its cached prompt shows at once while it is read again.
      dashboard.handleInput("j");
      expect(right()).toEndWith("line 99 line 100");
      expect(ids()).toEqual(["worker-abc", "worker-abc", "manager-def", "worker-abc"]);
      // That read finishes after the selection moved: it is cached, not shown.
      dashboard.handleInput("k");
      replies.get("worker-abc")!.resolve("a changed prompt");
      await Bun.sleep(0);
      expect(right()).toBe("Loading prompt.txt...");
      dashboard.handleInput("j");
      expect(right()).toBe("Prompt: a changed prompt");

      // Passing the manager starts no second read while its last one is pending.
      // A remote repo header keeps the placeholder and reads nothing.
      dashboard.handleInput("k");
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(repoKey("itsybitsy"));
      expect(right()).toBe(REMOTE_RIGHT_PANE_TEXT);
      expect(ids()).toEqual(["worker-abc", "worker-abc", "manager-def", "worker-abc", "manager-def", "worker-abc"]);
    } finally {
      running.mockRestore();
      dashboard.stopPolling();
    }
  });

  // Plan Phase 9: a remote agent's info panel shows its lights and Git Status
  // from its machine's `agent-probe`, polled only while the agent is selected
  // and its info panel shows it.
  describe("a remote agent's info-panel probe", () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    /** setup() with polling running and the probe's interval held: `tick()` runs it, `timers` lists the live ones. */
    function setupProbe() {
      const { dashboard, service, local } = setup();
      const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
      const timers = new Set<{ ms: number; tick: () => void }>();
      (dashboard as any).remoteInfoProbe.every = (ms: number, tick: () => void) => {
        const timer = { ms, tick };
        timers.add(timer);
        return () => timers.delete(timer);
      };
      cleanups.push(() => {
        running.mockRestore();
        dashboard.stopPolling();
      });
      const tick = () => {
        for (const timer of [...timers]) timer.tick();
      };
      return { dashboard, service, local, timers, tick };
    }
    /** The probes sent for `id` so far. */
    const probes = (service: FakePeerService, id = "worker-abc") => service.fetchAgentProbe.mock.calls.filter((call) => call[2] === id).length;
    /** Let every queued read finish. */
    const settle = () => Bun.sleep(1);
    const probeWith = (head: string, lights: import("../agent-probe").ProbeLights = { cli: true, watchdog: false, tmux: true },
      paths: { allowRead: string[]; allowWrite: string[]; deny: string[] } = { allowRead: [], allowWrite: [], deny: [] }) =>
      ({ lights, git: { cleanliness: "dirty" as const, head, commits: 1 }, paths });
    /** The panel's Paths lines, each with its value's color when it has one. */
    const pathLines = (dashboard: DashboardComponent) => {
      dashboard.infoPanel.displayHeight = 20;
      return dashboard.infoPanel.render(60).filter((line) => stripAnsi(line).startsWith("Paths"))
        .map((line) => `${line.includes(`${DIM_GRAY}unknown`) ? "grey " : ""}${stripAnsi(line).trimEnd()}`);
    };
    /** The process and Git Status lines as the panel draws them, each with its light's color. */
    const lights = (dashboard: DashboardComponent) => {
      dashboard.infoPanel.displayHeight = 20;
      const colors: [string, string][] = [[GREEN, "green"], [RED, "red"], [YELLOW, "yellow"], [DIM_GRAY, "grey"]];
      return dashboard.infoPanel.render(60).flatMap((line) => {
        const color = colors.find(([code]) => line.startsWith(`${code}●`));
        return color ? [`${color[1]} ${stripAnsi(line).trimEnd()}`] : [];
      });
    };
    const GREY = ["grey ● Codex", "grey ● Watchdog", "grey ● Tmux", "grey ● Git Status"];
    const LIT = ["green ● Codex", "green ● Watchdog", "green ● Tmux", "green ● Git Status (abc1234, 0 commits)"];
    /** Press k until the selection is no longer a remote agent. */
    const leaveRemoteAgents = (dashboard: DashboardComponent) => {
      for (let i = 0; i < 30 && dashboard.agentTree.selectedRemote?.kind === "remote-agent"; i++) dashboard.handleInput("k");
      expect(dashboard.agentTree.selectedRemote?.kind).not.toBe("remote-agent");
    };

    test("selecting a remote agent probes at once and then every 3 s, and the panel shows each answer; moving off stops it", async () => {
      const { dashboard, service, timers, tick } = setupProbe();
      const counter = countingTui();
      dashboard.setTui(counter.tui);
      selectByKey(dashboard, WORKER_KEY);
      expect(lights(dashboard)).toEqual(GREY);
      expect(pathLines(dashboard)).toEqual(["grey Paths: unknown"]);
      // At once: no tick has run.
      await waitFor(() => probes(service) === 1);
      expect(service.fetchAgentProbe.mock.calls.at(-1)).toEqual([PEER_B, "itsybitsy", "worker-abc"]);
      expect([...timers].map((timer) => timer.ms)).toEqual([3000]);
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      expect(lights(dashboard)).toEqual(LIT);
      expect(pathLines(dashboard)).toEqual(["Paths: runtime roots only"]);
      // Each tick probes again. The same answer changes nothing and draws nothing.
      const shown = dashboard.infoPanel.remoteProbe;
      await settle();
      const renders = counter.renders();
      tick();
      await waitFor(() => probes(service) === 2);
      await settle();
      expect(dashboard.infoPanel.remoteProbe).toBe(shown);
      expect(counter.renders()).toBe(renders);
      // A changed one is drawn.
      service.fetchAgentProbe.mockImplementationOnce(async () => probeWith("fed4321"));
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe?.git.head === "fed4321");
      expect(counter.renders()).toBeGreaterThan(renders);
      expect(lights(dashboard)).toEqual(["green ● Codex", "red ● Watchdog", "green ● Tmux", "yellow ● Git Status (fed4321, 1 commit)"]);
      expect(probes(service)).toBe(3);
      // A change in the path lists alone is drawn too.
      const beforePaths = counter.renders();
      service.fetchAgentProbe.mockImplementationOnce(async () => probeWith("fed4321", undefined, { allowRead: ["/data"], allowWrite: [], deny: [] }));
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe?.paths.allowRead.length === 1);
      expect(counter.renders()).toBeGreaterThan(beforePaths);
      expect(pathLines(dashboard)).toEqual(["Paths ro: /data"]);
      expect(probes(service)).toBe(4);
      // PID-only changes redraw the process rows with the host's light colors.
      const withPaths = dashboard.infoPanel.remoteProbe!;
      const beforePid = counter.renders();
      service.fetchAgentProbe.mockImplementationOnce(async () => ({
        ...withPaths, lights: { ...withPaths.lights, cliPid: 4241, watchdogPid: 4242, tmuxPanePid: 4243 },
      }));
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe?.lights.watchdogPid === 4242);
      expect(counter.renders()).toBeGreaterThan(beforePid);
      expect(lights(dashboard)[0]).toBe("green ● Codex    (PID 4241)");
      expect(lights(dashboard)[1]).toBe("red ● Watchdog (PID 4242)");
      expect(lights(dashboard)[2]).toBe("green ● Tmux     (PID 4243)");
      // Moving to the manager probes it instead, its lights grey and its Paths unknown until it answers.
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      expect(dashboard.infoPanel.remoteProbe).toBeNull();
      expect(stripAnsi(dashboard.infoPanel.render(60)[1]!)).toBe("● Claude");
      expect(lights(dashboard)[1]).toBe("grey ● Watchdog");
      expect(pathLines(dashboard)).toEqual(["grey Paths: unknown"]);
      const managerProbes = probes(service, "manager-def");
      await waitFor(() => probes(service, "manager-def") === managerProbes + 1);
      tick();
      await settle();
      expect(probes(service)).toBe(5);
      // Off the remote agents: no timer, and nothing probed.
      leaveRemoteAgents(dashboard);
      expect(timers.size).toBe(0);
      expect(dashboard.infoPanel.remoteProbe).toBeNull();
      const total = service.fetchAgentProbe.mock.calls.length;
      tick();
      await settle();
      expect(service.fetchAgentProbe.mock.calls.length).toBe(total);
    });

    test("a dialog pauses it, also a probe already waiting in the agent's queue, and closing the dialog probes at once", async () => {
      const { dashboard, service, timers, tick } = setupProbe();
      // The worker's AGENT LOG read, which its selection starts, is held: the probe waits behind it.
      const gate = Promise.withResolvers<void>();
      service.fetchAgentLog.mockImplementation(async (_peerId, _repo, id, file, window) => {
        if (id === "worker-abc") await gate.promise;
        return { size: 100, window: window && { lines: [`${file} of ${id}`], fileSize: 100, atTop: true, isPlaceholder: false, fileState: null } };
      });
      selectByKey(dashboard, WORKER_KEY);
      await settle();
      expect(probes(service)).toBe(0);
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      expect(timers.size).toBe(0);
      // The queued probe starts under the dialog: its start check stops it.
      gate.resolve();
      await settle();
      tick();
      await settle();
      expect(probes(service)).toBe(0);
      expect(dashboard.infoPanel.remoteProbe).toBeNull();
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(timers.size).toBe(1);
      await waitFor(() => probes(service) === 1);
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      expect(lights(dashboard)).toEqual(LIT);
    });

    test("an info panel the sidebar did not draw is not probed, and showing it again probes; TREE, where it takes the whole sidebar, still probes", async () => {
      const { dashboard, service, tick } = setupProbe();
      /** Wait for the `n`th probe and its answer, so the next tick is not held by the in-flight guard. */
      const probed = async (n: number) => {
        await waitFor(() => probes(service) === n);
        await settle();
      };
      selectByKey(dashboard, WORKER_KEY);
      await probed(1);
      // An Info section of 0 rows. At a legal terminal size the sidebar
      // always keeps one row for it (MAX_TREE_HEIGHT), so its heights are forced here.
      const heights = spyOn(dashboard.sidebar, "clampedHeights").mockReturnValue({
        base: { treeHeight: 40, infoHeight: 0, coordinatorHeight: 0 }, offsets: { tree: 0, info: 0, coordinator: 0 },
      });
      try {
        expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).not.toContain("Info");
        expect(dashboard.sidebar.infoPanelDrawn).toBe(false);
        tick();
        await settle();
        expect(probes(service)).toBe(1);
      } finally {
        heights.mockRestore();
      }
      // Shown again: the next tick probes.
      expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).toContain("Info");
      tick();
      await probed(2);
      // A terminal too small draws no sidebar at all.
      dashboard.render(MIN_TERMINAL_WIDTH - 1);
      tick();
      await settle();
      expect(probes(service)).toBe(2);
      dashboard.render(WIDTH);
      tick();
      await probed(3);
      // TREE: the expanded tree in the main area, the info panel the whole sidebar.
      dashboard.jumpToMode("TREE");
      const screen = stripAnsi(dashboard.render(WIDTH).join("\n"));
      expect(screen).toContain("Info");
      expect(screen).toContain("Machine: Laptop B");
      tick();
      await probed(4);
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      expect(dashboard.rightPane.mode).toBe("TREE");
    });

    test("a denied caller decision sends no probe", async () => {
      const { dashboard, service, timers, tick } = setupProbe();
      service.remoteStartDenial = "the human caller check failed";
      selectByKey(dashboard, WORKER_KEY);
      await settle();
      tick();
      await settle();
      expect(timers.size).toBe(0);
      expect(service.fetchAgentProbe).not.toHaveBeenCalled();
      expect(lights(dashboard)).toEqual(GREY);
    });

    test("a busy probe keeps the lights and Paths as they are and the next tick reads; a failed one turns them grey and unknown and the next tick reads", async () => {
      const { dashboard, service, tick } = setupProbe();
      const PATHS = { allowRead: ["/data"], allowWrite: [], deny: ["/secrets"] };
      service.fetchAgentProbe.mockImplementation(async () => ({
        lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: "abc1234", commits: 0 }, paths: PATHS,
      }));
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      const shown = dashboard.infoPanel.remoteProbe;
      expect(pathLines(dashboard)).toEqual(["Paths ro: /data", "Paths deny: /secrets"]);
      // Busy: skipped, not failed.
      service.fetchAgentProbe.mockImplementationOnce(async () => { throw new PeerBusyReply("busy, try again"); });
      tick();
      await waitFor(() => probes(service) === 2);
      await settle();
      expect(dashboard.infoPanel.remoteProbe).toBe(shown);
      expect(lights(dashboard)).toEqual(LIT);
      expect(pathLines(dashboard)).toEqual(["Paths ro: /data", "Paths deny: /secrets"]);
      service.fetchAgentProbe.mockImplementationOnce(async () => probeWith("fed4321"));
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe?.git.head === "fed4321");
      // Failed: unknown, grey, as after a failed local git probe.
      service.fetchAgentProbe.mockImplementationOnce(async () => { throw new Error("Machine is disconnected"); });
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe === null);
      expect(lights(dashboard)).toEqual(GREY);
      expect(pathLines(dashboard)).toEqual(["grey Paths: unknown"]);
      expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).not.toContain("disconnected");
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      expect(lights(dashboard)).toEqual(LIT);
      expect(pathLines(dashboard)).toEqual(["Paths ro: /data", "Paths deny: /secrets"]);
      expect(probes(service)).toBe(5);
    });

    test("an answer that arrives after another row is selected is dropped", async () => {
      const { dashboard, service } = setupProbe();
      const held = Promise.withResolvers<ReturnType<typeof probeWith>>();
      service.fetchAgentProbe.mockImplementation(async (_peerId, _repo, id) => id === "worker-abc" ? held.promise : probeWith("abc1234", { cli: true, watchdog: true, tmux: true }));
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => probes(service) === 1);
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      held.resolve(probeWith("dead111", { cli: true, watchdog: true, tmux: true, watchdogPid: 4242 }));
      await settle();
      expect(dashboard.infoPanel.remoteProbe?.git.head).toBe("abc1234");
      expect(lights(dashboard)[1]).toBe("green ● Watchdog");
      // On a local row too.
      leaveRemoteAgents(dashboard);
      expect(dashboard.infoPanel.remoteProbe).toBeNull();
    });

    test("the rendered remote panel shows every field of the local panel", async () => {
      const { dashboard, service, tick } = setupProbe();
      const counter = countingTui();
      dashboard.setTui(counter.tui);
      const [b, ...rest] = links();
      service.set({ links: [{ ...b!, agents: b!.agents!.map((agent) => agent.id === "worker-abc"
        ? { ...agent, summary: "Builds the parser", sandbox: "enabled" as const }
        : agent) }, ...rest] });
      service.fetchAgentProbe.mockImplementation(async () => ({
        lights: { cli: true, watchdog: false, tmux: true, proxyPid: 4103, proxy: true },
        git: { cleanliness: "dirty", head: "abc1234", commits: 1 },
        paths: { allowRead: ["/data"], allowWrite: [], deny: ["/secrets", "/keys"] },
      }));
      selectByKey(dashboard, WORKER_KEY);
      await waitFor(() => dashboard.infoPanel.remoteProbe !== null);
      // The sidebar's Info section, as the dashboard draws it: each row's part left of the seam.
      const info = dashboard.render(WIDTH).map((line) => stripAnsi(line).split("│")[0]!.trimEnd());
      const start = info.findIndex((line) => line.startsWith("Machine:"));
      expect(info.slice(start, start + 16)).toEqual([
        "Machine: Laptop B · connected",
        "● Codex", "● Watchdog", "● Tmux", "● Sandbox proxy (PID 4103)", "● Git Status (abc1234, 1 commit)",
        "Full id: laptop-b/itsybitsy/worker-abc", "Nickname: abc-nick", "Type: worker", "Model: codex:gpt-5-codex",
        "Sandbox: enabled", "Paths ro: /data", "Paths deny: /secrets, /keys",
        "Summary:", "Builds the parser", "",
      ]);
      expect(lights(dashboard)).toEqual([
        "green ● Codex", "red ● Watchdog", "green ● Tmux", "green ● Sandbox proxy (PID 4103)", "yellow ● Git Status (abc1234, 1 commit)",
      ]);

      const shown = dashboard.infoPanel.remoteProbe!;
      const before = counter.renders();
      service.fetchAgentProbe.mockImplementationOnce(async () => ({ ...shown, lights: { ...shown.lights, proxy: false } }));
      tick();
      await waitFor(() => dashboard.infoPanel.remoteProbe?.lights.proxy === false);
      expect(counter.renders()).toBeGreaterThan(before);
      expect(lights(dashboard)[3]).toBe("red ● Sandbox proxy (PID 4103)");
    });
  });

  // Plan Phase 8b: the right pane draws a remote agent's modes through the
  // local mode code, reading through the fake peer service.
  describe("right-pane modes on a remote agent", () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    /**
     * setup() with polling running, the capture poller's timer held in
     * `timers` (one while the capture is read), and the worker selected.
     */
    function setupModes() {
      const { dashboard, service, local } = setup();
      const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
      const timers = new Set<() => void>();
      (dashboard as any).remotePanePoller.every = (_ms: number, tick: () => void) => {
        timers.add(tick);
        return () => timers.delete(tick);
      };
      cleanups.push(() => {
        running.mockRestore();
        dashboard.stopPolling();
      });
      selectByKey(dashboard, WORKER_KEY);
      return { dashboard, service, local, timers };
    }

    const right = (dashboard: DashboardComponent) => paneText(dashboard.render(WIDTH), 1);
    const screen = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH).join("\n"));
    /** A watcher update, which syncs the selection and its loads as every 2 s in ib watch. */
    const watcherUpdate = (dashboard: DashboardComponent, local: Agent) => dashboard.onUpdate([local], [makeFlatAgent(local)], []);
    /** Let every queued read and loader step finish. */
    const settle = () => Bun.sleep(1);
    const denial = (n: number, collector = false): DenialEntry => ({
      timestamp: "2026-11-27 10:00:00",
      epoch: 1_795_000_000 + n,
      line: collector
        ? `[2026-11-27 10:00:00] [SandboxCollector] ERROR: alert ${n}`
        : `[2026-11-27 10:00:00] [PreToolUse] Permission denied: tool ${n}`,
    });
    /**
     * The `agent-log` reads of `id` so far (selectByKey passes other agents),
     * as `<file> size` or `<file> window <rows>/<scrollOffset>/<bufferRows>`.
     */
    const logReads = (service: FakePeerService, id = "worker-abc") => service.fetchAgentLog.mock.calls
      .filter((call) => call[2] === id)
      .map(([, , , file, window]) => window ? `${file} window ${window.rows}/${window.scrollOffset}/${window.bufferRows}` : `${file} size`);

    test("DIFF, DENIALS and ERRORS use the normal full-width pane, pause the capture read, and ; and l scroll the right pane", async () => {
      const { dashboard, service, timers } = setupModes();
      const pane = (dashboard as any).remotePane;
      service.fetchAgentDiffText.mockImplementation(async () => Array.from({ length: 120 }, (_, i) => `+line ${i + 1}`).join("\n"));
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 1, alerts: 0, denials: [denial(1)] }));
      dashboard.addError("disk full");
      expect(timers.size).toBe(1);
      const modes: [PaneMode, () => void, string][] = [
        ["DIFF", () => dashboard.handleInput("d"), "+line 1"],
        ["DENIALS", () => dashboard.jumpToMode("DENIALS"), "1 denial(s)"],
        ["ERRORS", () => dashboard.handleInput("e"), "disk full"],
      ];
      for (const [mode, enter, text] of modes) {
        enter();
        expect(dashboard.currentMode).toBe(mode);
        await waitFor(() => screen(dashboard).includes(text), { message: `${mode}'s content` });
        const title = stripAnsi(dashboard.render(WIDTH)[1]!);
        // No seam under the title and no capture: the capture is not read either.
        expect(title).toContain(` ${mode} `);
        expect(title).not.toContain("┬");
        expect(screen(dashboard)).not.toContain("peer capture");
        expect(timers.size).toBe(0);
        dashboard.handleInput(";");
        expect(pane.captureView.scrollBack).toBe(0);
        expect(dashboard.rightPane.scrollOffset).toBe(10);
        dashboard.handleInput("l");
        expect(dashboard.rightPane.scrollOffset).toBe(0);
      }
      // Tab reaches the right pane, whose title shows the focus, as on a local agent.
      for (let i = 0; i < 10 && dashboard.focus !== "right-pane"; i++) dashboard.handleInput("\t");
      expect(dashboard.focus).toBe("right-pane");
      expect(dashboard.render(WIDTH)[1]).toContain(`${REVERSE}${BOLD} Laptop B/abc-nick  ERRORS ${RESET}`);
      // A split mode reads the capture again.
      dashboard.jumpToMode("AGENT LOG");
      expect(timers.size).toBe(1);
    });

    test("a full-width mode's title names the remote agent as the split title does, as a local agent's names its id; QUESTIONS's too", () => {
      const { dashboard, service, local } = setupModes();
      // The main area's part of the title row.
      const title = () => stripAnsi(dashboard.render(WIDTH)[1]!).split("│").at(-1)!;
      // A long nickname, so the split title cuts it.
      const [b, ...rest] = links();
      service.set({ links: [{ ...b!, agents: b!.agents!.map((agent) => agent.id === "worker-abc" ? { ...agent, nickname: "n".repeat(200) } : agent) }, ...rest] });
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      const split = /^─+ (.+?) ─+┬ AGENT LOG ─+$/.exec(title())?.[1];
      expect(split).toStartWith("Laptop B/nnn");
      expect(split).toEndWith("…");
      for (const [key, mode] of [["d", "DIFF"], ["q", "QUESTIONS"]] as const) {
        dashboard.handleInput(key);
        expect(dashboard.currentMode).toBe(mode);
        expect(title()).toMatch(/^─── .+  [A-Z]+ ─+$/);
        expect(title()).toStartWith(`─── ${split}  ${mode} ─`);
      }
      // A local agent's full-width title, the same shape with its id.
      dashboard.agentTree.selectAgent(local);
      dashboard.syncSelectedAgent();
      dashboard.handleInput("d");
      expect(title()).toMatch(/^─── agent-1  DIFF ─+$/);
    });

    test("the logs, INITIAL PROMPT and STATUS draw beside the capture, ; and l scroll both, and d and g read again", async () => {
      const { dashboard, service } = setupModes();
      const pane = (dashboard as any).remotePane;
      for (const mode of ["AGENT LOG", "WATCHDOG LOG", "PROXY LOG", "INITIAL PROMPT", "STATUS"] as const) {
        dashboard.jumpToMode(mode);
        await waitFor(() => !right(dashboard).startsWith("Loading"), { message: `${mode}'s content` });
        const lines = dashboard.render(WIDTH);
        expect(stripAnsi(lines[1]!)).toContain("┬");
        expect(paneText(lines, 2)).toStartWith("peer capture");
        dashboard.handleInput(";");
        expect(pane.captureView.scrollBack).toBeGreaterThan(0);
        expect(dashboard.rightPane.scrollOffset).toBe(10);
        dashboard.handleInput("l");
        expect(pane.captureView.scrollBack).toBe(0);
        expect(dashboard.rightPane.scrollOffset).toBe(0);
      }
      expect(right(dashboard)).toBe("worker-abc ok");
      // A jump that does not force keeps what STATUS shows; g reads it again, as locally.
      dashboard.jumpToMode("STATUS");
      expect(service.fetchAgentStatus).toHaveBeenCalledTimes(1);
      dashboard.handleInput("g");
      await waitFor(() => service.fetchAgentStatus.mock.calls.length === 2);
      expect(service.fetchAgentDiffText).not.toHaveBeenCalled();
      dashboard.handleInput("d");
      await waitFor(() => screen(dashboard).includes("+added by worker-abc"));
      dashboard.handleInput("d");
      await waitFor(() => service.fetchAgentDiffText.mock.calls.length === 2);
      expect(service.fetchAgentDiffText.mock.calls[0]).toEqual([PEER_B, "itsybitsy", "worker-abc"]);
    });

    test("a tail log reads only its size while its window covers the view, and a window when the size changes, the pane resizes or a scroll needs more lines", async () => {
      const { dashboard, service, local } = setupModes();
      let size = 1000;
      service.fetchAgentLog.mockImplementation(async (_peerId, _repo, _id, file, window) => ({
        size,
        window: window && {
          lines: Array.from({ length: window.rows + window.scrollOffset + window.bufferRows }, (_, i) => `${file} ${i}`),
          fileSize: size, atTop: false, isPlaceholder: false, fileState: null,
        },
      }));
      await settle();
      dashboard.render(WIDTH);
      const rows = dashboard.rightPane.displayHeight;
      service.fetchAgentLog.mockClear();

      dashboard.jumpToMode("WATCHDOG LOG");
      await waitFor(() => right(dashboard).endsWith("watchdog-log " + (3 * rows - 1)));
      expect(logReads(service)).toEqual(["watchdog-log size", `watchdog-log window ${rows}/0/${2 * rows}`]);
      // Unchanged and covered: each watcher update reads the size alone.
      watcherUpdate(dashboard, local);
      await settle();
      expect(logReads(service).slice(2)).toEqual(["watchdog-log size"]);
      // The file grew: the window is read again.
      size = 2000;
      watcherUpdate(dashboard, local);
      await settle();
      expect(logReads(service).slice(3)).toEqual(["watchdog-log size", `watchdog-log window ${rows}/0/${2 * rows}`]);

      // A resize, as startDashboard's handler does it: the window for the new height.
      Object.defineProperty(process.stdout, "rows", { value: 30, writable: true, configurable: true });
      dashboard.render(WIDTH);
      const shorter = dashboard.rightPane.displayHeight;
      expect(shorter).toBeLessThan(rows);
      dashboard.rightPane.invalidateTailLogWindow("WATCHDOG LOG");
      dashboard.loadTailLogIfNeeded("WATCHDOG LOG");
      await settle();
      expect(logReads(service).slice(5)).toEqual(["watchdog-log size", `watchdog-log window ${shorter}/0/${2 * shorter}`]);

      // Scrolling within the window reads the size alone; past it, a window that covers the new offset.
      service.fetchAgentLog.mockClear();
      let offset = 0;
      while (offset + shorter <= 3 * shorter) {
        dashboard.handleInput(";");
        offset += 10;
        await settle();
      }
      const reads = logReads(service);
      expect(reads.slice(0, -2).every((read) => read === "watchdog-log size")).toBe(true);
      expect(reads.slice(-2)).toEqual(["watchdog-log size", `watchdog-log window ${shorter}/${offset}/${2 * shorter}`]);
      // Each read asked for this agent's file, never another mode's.
      expect(service.fetchAgentLog.mock.calls.every(([peer, repo, id]) => peer === PEER_B && repo === "itsybitsy" && id === "worker-abc")).toBe(true);
    });

    test("DENIALS counts the whole log from the reply, says how many of the newest show, and reads them again only when agent.log changes size", async () => {
      const { dashboard, service, local } = setupModes();
      let size = 500;
      service.fetchAgentLog.mockImplementation(async () => ({ size, window: null }));
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 5000, alerts: 3, denials: [denial(1), denial(2, true)] }));
      await settle();
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("4997 denial log line(s), 3 collector alert(s)"));
      const text = screen(dashboard);
      expect(text).toContain("Showing the newest 2 of 5000");
      expect(text).toMatch(/1× 11-27 10:00 tool 1/);
      expect(service.fetchAgentDenials).toHaveBeenCalledTimes(1);
      const sizeReads = () => logReads(service).filter((read) => read === "agent-log size").length;
      const before = sizeReads();
      watcherUpdate(dashboard, local);
      await settle();
      expect(sizeReads()).toBe(before + 1);
      expect(service.fetchAgentDenials).toHaveBeenCalledTimes(1);
      // agent.log changed size: the denials are read again. All of them came, so no "newest" line.
      size = 600;
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 2, alerts: 1, denials: [denial(1), denial(2, true)] }));
      watcherUpdate(dashboard, local);
      await waitFor(() => screen(dashboard).includes("1 denial(s), 1 collector alert(s)"));
      expect(service.fetchAgentDenials).toHaveBeenCalledTimes(2);
      expect(screen(dashboard)).not.toContain("Showing the newest");
    });

    test("reads only what the shown mode needs: none under a dialog, one after it closes, none in TREE", async () => {
      const { dashboard, service, local } = setupModes();
      await waitFor(() => right(dashboard) === "agent-log of worker-abc");
      const others = () => service.fetchAgentDiffText.mock.calls.length + service.fetchAgentStatus.mock.calls.length + service.fetchAgentDenials.mock.calls.length;
      // AGENT LOG was read when it showed for the selection, and does not follow growth.
      expect(logReads(service)).toEqual(["agent-log size", expect.stringMatching(/^agent-log window /)]);
      watcherUpdate(dashboard, local);
      await settle();
      expect(logReads(service)).toHaveLength(2);
      dashboard.jumpToMode("WATCHDOG LOG");
      await waitFor(() => right(dashboard) === "watchdog-log of worker-abc");
      expect(logReads(service)).toHaveLength(4);
      // Under a dialog nothing is read: not on a watcher update, nor from the
      // scroll and resize handlers' reload. Closing it reads once.
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      watcherUpdate(dashboard, local);
      dashboard.loadTailLogIfNeeded("WATCHDOG LOG");
      await settle();
      expect(logReads(service)).toHaveLength(4);
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      await settle();
      expect(logReads(service).slice(4)).toEqual(["watchdog-log size"]);
      // The expanded tree reads nothing.
      dashboard.jumpToMode("TREE");
      watcherUpdate(dashboard, local);
      dashboard.handleInput(";");
      await settle();
      expect(logReads(service)).toHaveLength(5);
      expect(others()).toBe(0);
    });

    test("one read at a time per agent: a load waits for the outstanding one, and a late result for another selection is dropped", async () => {
      const { dashboard, service } = setupModes();
      await settle();
      const diff = Promise.withResolvers<string>();
      service.fetchAgentDiffText.mockImplementation(() => diff.promise);
      dashboard.handleInput("d");
      expect(service.fetchAgentDiffText).toHaveBeenCalledTimes(1);
      // STATUS, asked for while the diff is outstanding, waits for it.
      dashboard.handleInput("g");
      await settle();
      expect(service.fetchAgentStatus).not.toHaveBeenCalled();
      expect(right(dashboard)).toBe("Loading status...");
      diff.resolve("+late diff");
      await waitFor(() => right(dashboard) === "worker-abc ok");
      expect(service.fetchAgentStatus).toHaveBeenCalledTimes(1);

      // The worker's next STATUS read finishes after the manager was selected: it is dropped.
      const late = Promise.withResolvers<string>();
      service.fetchAgentStatus.mockImplementation((_peerId, _repo, id) => id === "worker-abc" ? late.promise : Promise.resolve(`${id} ok`));
      dashboard.handleInput("g");
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      // The manager's read is its own: it does not wait for the worker's.
      await waitFor(() => right(dashboard) === "manager-def ok");
      late.resolve("worker late");
      await settle();
      expect(right(dashboard)).toBe("manager-def ok");
      expect(dashboard.rightPane.statusContent).toEqual(["manager-def ok"]);
    });

    /** The fake's log reply, each `file` size read first waiting for a gate pushed to `gates`. */
    const gateSizeReads = (service: FakePeerService, file: PeerLogFile, gates: PromiseWithResolvers<void>[]) =>
      service.fetchAgentLog.mockImplementation(async (_peerId, _repo, id, asked, window) => {
        if (asked === file && window === null) {
          const gate = Promise.withResolvers<void>();
          gates.push(gate);
          await gate.promise;
        }
        return { size: 100, window: window && { lines: [`${asked} of ${id}`], fileSize: 100, atTop: true, isPlaceholder: false, fileState: null } };
      });

    test("a request starts only while its mode shows: a queued STATUS read after STATUS is left, and a log window after its size read once TREE or another mode shows, read nothing", async () => {
      const { dashboard, service } = setupModes();
      await settle();
      // g asks for STATUS while DIFF's read is outstanding, then STATUS is left.
      const diff = Promise.withResolvers<string>();
      service.fetchAgentDiffText.mockImplementation(() => diff.promise);
      dashboard.handleInput("d");
      dashboard.handleInput("g");
      expect(dashboard.currentMode).toBe("STATUS");
      dashboard.jumpToMode("ERRORS");
      diff.resolve("+late diff");
      await settle();
      expect(service.fetchAgentStatus).not.toHaveBeenCalled();
      // Skipped, not failed: no error text and nothing loading, so showing STATUS again reads.
      expect(dashboard.rightPane.statusContent).toBeNull();
      expect(dashboard.rightPane.statusLoading).toBe(false);
      dashboard.jumpToMode("STATUS");
      await waitFor(() => right(dashboard) === "worker-abc ok");
      expect(service.fetchAgentStatus).toHaveBeenCalledTimes(1);

      const gates: PromiseWithResolvers<void>[] = [];
      gateSizeReads(service, "watchdog-log", gates);
      service.fetchAgentLog.mockClear();
      // TREE shows while WATCHDOG LOG's size read is outstanding: its window is not read.
      dashboard.jumpToMode("WATCHDOG LOG");
      expect(logReads(service)).toEqual(["watchdog-log size"]);
      dashboard.jumpToMode("TREE");
      gates.shift()!.resolve();
      await settle();
      expect(logReads(service)).toEqual(["watchdog-log size"]);
      expect(dashboard.rightPane.watchdogLogContent).toBeNull();
      expect(dashboard.rightPane.watchdogLogLoading).toBe(false);
      // PROXY LOG shows instead: its own reads run, WATCHDOG LOG's window does not.
      service.fetchAgentLog.mockClear();
      dashboard.jumpToMode("WATCHDOG LOG");
      dashboard.jumpToMode("PROXY LOG");
      expect(logReads(service)).toEqual(["watchdog-log size"]);
      gates.shift()!.resolve();
      await waitFor(() => right(dashboard) === "proxy-log of worker-abc");
      expect(logReads(service)).toEqual(["watchdog-log size", "proxy-log size", expect.stringMatching(/^proxy-log window /)]);
      expect(dashboard.rightPane.watchdogLogContent).toBeNull();
      // Showing WATCHDOG LOG again reads it.
      dashboard.jumpToMode("WATCHDOG LOG");
      gates.shift()!.resolve();
      await waitFor(() => right(dashboard) === "watchdog-log of worker-abc");
      expect(logReads(service).slice(3)).toEqual(["watchdog-log size", expect.stringMatching(/^watchdog-log window /)]);
    });

    test("a dialog opened while a request is pending: nothing starts under it, a queued read nor a size read's next read, and closing it reads", async () => {
      const { dashboard, service } = setupModes();
      await settle();
      // A STATUS read queued behind DIFF's.
      const diff = Promise.withResolvers<string>();
      service.fetchAgentDiffText.mockImplementation(() => diff.promise);
      dashboard.handleInput("d");
      dashboard.handleInput("g");
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      diff.resolve("+late diff");
      await settle();
      expect(service.fetchAgentStatus).not.toHaveBeenCalled();
      expect(dashboard.rightPane.statusContent).toBeNull();
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      await waitFor(() => right(dashboard) === "worker-abc ok");
      expect(service.fetchAgentStatus).toHaveBeenCalledTimes(1);

      // DENIALS' read after its agent.log size read.
      const gates: PromiseWithResolvers<void>[] = [];
      gateSizeReads(service, "agent-log", gates);
      service.fetchAgentLog.mockClear();
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 1, alerts: 0, denials: [denial(1)] }));
      dashboard.jumpToMode("DENIALS");
      expect(logReads(service)).toEqual(["agent-log size"]);
      dashboard.handleInput("?");
      expect(dashboard.dialog).not.toBeNull();
      gates.shift()!.resolve();
      await settle();
      expect(service.fetchAgentDenials).not.toHaveBeenCalled();
      expect(dashboard.rightPane.denialsError).toBeNull();
      expect(dashboard.rightPane.denialsLoading).toBe(false);
      dashboard.handleInput("\x1b");
      await waitFor(() => gates.length === 1);
      gates.shift()!.resolve();
      await waitFor(() => screen(dashboard).includes("1 denial(s)"));
      expect(service.fetchAgentDenials).toHaveBeenCalledTimes(1);
      expect(logReads(service)).toEqual(["agent-log size", "agent-log size"]);
    });

    test("INITIAL PROMPT's reads share the agent's queue: STATUS waits for a pending prompt read, and a refresh tick once the prompt is hidden reads nothing", async () => {
      const { dashboard, service } = setupModes();
      await settle();
      // The prompt's refresh timer, held: its cancel leaves the tick callable.
      const ticks: (() => void)[] = [];
      (dashboard as any).remotePrompt.every = (_ms: number, tick: () => void) => {
        ticks.push(tick);
        return () => {};
      };
      const prompt = Promise.withResolvers<string>();
      service.fetchAgentPrompt.mockImplementation(() => prompt.promise);
      dashboard.jumpToMode("INITIAL PROMPT");
      expect(service.fetchAgentPrompt).toHaveBeenCalledTimes(1);
      // STATUS, shown while the prompt read is outstanding, waits for it.
      dashboard.jumpToMode("STATUS");
      await settle();
      expect(service.fetchAgentStatus).not.toHaveBeenCalled();
      expect(right(dashboard)).toBe("Loading status...");
      prompt.resolve("the prompt");
      await waitFor(() => right(dashboard) === "worker-abc ok");
      expect(service.fetchAgentStatus).toHaveBeenCalledTimes(1);
      // INITIAL PROMPT is hidden: a refresh tick starts no read.
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      await settle();
      expect(service.fetchAgentPrompt).toHaveBeenCalledTimes(1);
      // Shown again: the cached prompt at once, and a new read.
      dashboard.jumpToMode("INITIAL PROMPT");
      expect(right(dashboard)).toBe("Prompt: the prompt");
      expect(service.fetchAgentPrompt).toHaveBeenCalledTimes(2);
    });

    test("a failed read shows its reason in red where the mode had nothing, keeps what it shows otherwise, and DIFF and STATUS keep the local error text", async () => {
      const { dashboard, service, local } = setupModes();
      await waitFor(() => right(dashboard) === "agent-log of worker-abc");
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 1, alerts: 0, denials: [denial(1)] }));
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("1 denial(s)"));
      const disconnected = async (): Promise<never> => {
        throw new Error("Machine is disconnected");
      };
      service.fetchAgentLog.mockImplementation(disconnected);
      service.fetchAgentDenials.mockImplementation(disconnected);
      service.fetchAgentDiffText.mockImplementation(disconnected);
      service.fetchAgentStatus.mockImplementation(disconnected);
      // Kept: DENIALS' list and AGENT LOG's lines.
      watcherUpdate(dashboard, local);
      await settle();
      expect(screen(dashboard)).toContain("1 denial(s)");
      dashboard.jumpToMode("AGENT LOG");
      dashboard.handleInput(";");
      await settle();
      expect(service.fetchAgentLog.mock.calls.length).toBeGreaterThan(2);
      dashboard.handleInput("l");
      expect(right(dashboard)).toBe("agent-log of worker-abc");
      // Nothing shown yet: the reason, in red.
      dashboard.jumpToMode("WATCHDOG LOG");
      await waitFor(() => right(dashboard) === "Machine is disconnected");
      expect(dashboard.rightPane.watchdogLogContent).toEqual([`${RED}Machine is disconnected${RESET}`]);
      dashboard.handleInput("k");
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("Machine is disconnected"));
      expect(dashboard.rightPane.denialsError).toEqual([`${RED}Machine is disconnected${RESET}`]);
      // DIFF and STATUS: the local `Error loading …` text.
      dashboard.handleInput("d");
      await waitFor(() => screen(dashboard).includes("Error loading diff: Error: Machine is disconnected"));
      dashboard.handleInput("g");
      await waitFor(() => dashboard.rightPane.statusContent !== null);
      expect(dashboard.rightPane.statusContent).toEqual(["Error loading status: Error: Machine is disconnected"]);
    });

    test("a read the agent's machine refuses as busy shows no error and caches nothing: DIFF and STATUS stay loading, a log and DENIALS keep what they show, and the next load reads and shows it", async () => {
      const { dashboard, service, local } = setupModes();
      await waitFor(() => right(dashboard) === "agent-log of worker-abc");
      const busy = async (): Promise<never> => {
        throw new PeerBusyReply("busy, try again");
      };
      const noError = () => {
        expect(screen(dashboard)).not.toContain("busy");
        expect(screen(dashboard)).not.toContain("Error loading");
      };
      // DIFF and STATUS: `Loading …`, nothing cached, and the next watcher update reads.
      for (const [key, fetch, loading, shown] of [
        ["d", service.fetchAgentDiffText, "Loading diff...", "+added by worker-abc"],
        ["g", service.fetchAgentStatus, "Loading status...", "worker-abc ok"],
      ] as const) {
        fetch.mockImplementationOnce(busy);
        dashboard.handleInput(key);
        await waitFor(() => fetch.mock.calls.length === 1);
        await settle();
        expect(screen(dashboard)).toContain(loading);
        noError();
        watcherUpdate(dashboard, local);
        await waitFor(() => screen(dashboard).includes(shown), { message: `${key}'s content after the busy read` });
        expect(fetch).toHaveBeenCalledTimes(2);
      }
      expect(dashboard.rightPane.diffContent).not.toBeNull();

      // A log: a busy first read shows `Loading …`; once it shows, a busy read keeps its lines; each next update reads.
      service.fetchAgentLog.mockClear();
      service.fetchAgentLog.mockImplementationOnce(busy);
      dashboard.jumpToMode("WATCHDOG LOG");
      await settle();
      expect(right(dashboard)).toBe("Loading watchdog.log...");
      expect(dashboard.rightPane.tailLogFailures.has("WATCHDOG LOG")).toBe(false);
      watcherUpdate(dashboard, local);
      await waitFor(() => right(dashboard) === "watchdog-log of worker-abc");
      service.fetchAgentLog.mockImplementationOnce(busy);
      watcherUpdate(dashboard, local);
      await settle();
      expect(right(dashboard)).toBe("watchdog-log of worker-abc");
      expect(dashboard.rightPane.tailLogFailures.has("WATCHDOG LOG")).toBe(false);
      const before = logReads(service).length;
      watcherUpdate(dashboard, local);
      await settle();
      expect(logReads(service).length).toBe(before + 1);

      // DENIALS: the same, with no error list.
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 1, alerts: 0, denials: [denial(1)] }));
      service.fetchAgentDenials.mockImplementationOnce(busy);
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => service.fetchAgentDenials.mock.calls.length === 1);
      await settle();
      expect(screen(dashboard)).toContain("Loading denials...");
      expect(dashboard.rightPane.denialsError).toBeNull();
      noError();
      watcherUpdate(dashboard, local);
      await waitFor(() => screen(dashboard).includes("1 denial(s)"));
      expect(service.fetchAgentDenials).toHaveBeenCalledTimes(2);

      // INITIAL PROMPT: a busy read shows nothing, and the next refresh tick reads and shows the prompt.
      const ticks: (() => void)[] = [];
      (dashboard as any).remotePrompt.every = (_ms: number, tick: () => void) => {
        ticks.push(tick);
        return () => {};
      };
      service.fetchAgentPrompt.mockImplementationOnce(busy);
      dashboard.jumpToMode("INITIAL PROMPT");
      await waitFor(() => service.fetchAgentPrompt.mock.calls.length === 1);
      await settle();
      expect(right(dashboard)).toBe("Loading prompt.txt...");
      expect(ticks).toHaveLength(1);
      ticks[0]!();
      await waitFor(() => right(dashboard) === "Prompt: Prompt for worker-abc second line");
      expect(service.fetchAgentPrompt).toHaveBeenCalledTimes(2);
    });

    test("a read that fails on the agent's machine, answered with an error reply, keeps a populated log and DENIALS, and shows the reply's reason in red in an empty one", async () => {
      const { dashboard, service, local } = setupModes();
      service.fetchAgentDenials.mockImplementation(async () => ({ total: 1, alerts: 0, denials: [denial(1)] }));
      dashboard.jumpToMode("WATCHDOG LOG");
      await waitFor(() => right(dashboard) === "watchdog-log of worker-abc");
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("1 denial(s)"));
      // The host's file reads fail (EACCES): its error reply carries the reason,
      // which the dialer throws as a PeerErrorReply. Each file grew, so each mode reads again.
      const reason = "EACCES: permission denied, open 'agent.log'";
      service.fetchAgentLog.mockImplementation(async (_peerId, _repo, _id, _file, window) => {
        if (window === null) return { size: 200, window: null };
        throw new PeerErrorReply(reason);
      });
      service.fetchAgentDenials.mockImplementation(async () => {
        throw new PeerErrorReply(reason);
      });
      // Kept: DENIALS' list, then WATCHDOG LOG's lines.
      watcherUpdate(dashboard, local);
      await waitFor(() => service.fetchAgentDenials.mock.calls.length === 2);
      await settle();
      expect(screen(dashboard)).toContain("1 denial(s)");
      expect(dashboard.rightPane.denialsError).toBeNull();
      dashboard.jumpToMode("WATCHDOG LOG");
      await waitFor(() => logReads(service).at(-1)?.startsWith("watchdog-log window ") === true);
      await settle();
      expect(right(dashboard)).toBe("watchdog-log of worker-abc");
      // Nothing shown yet: the reply's reason, in red.
      dashboard.jumpToMode("PROXY LOG");
      await waitFor(() => right(dashboard) === reason);
      expect(dashboard.rightPane.proxyLogContent).toEqual([`${RED}${reason}${RESET}`]);
      dashboard.handleInput("k");
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes(reason));
      expect(dashboard.rightPane.denialsError).toEqual([`${RED}${reason}${RESET}`]);
    });

    test("a first read that failed is read again once the link is back: leaving and returning shows each log and the denials", async () => {
      const { dashboard, service } = setupModes();
      await waitFor(() => right(dashboard) === "agent-log of worker-abc");
      let linkUp = false;
      service.fetchAgentLog.mockImplementation(async (_peerId, _repo, id, file, window) => {
        if (!linkUp) throw new Error("Machine is disconnected");
        return { size: 100, window: window && { lines: [`${file} of ${id}`], fileSize: 100, atTop: true, isPlaceholder: false, fileState: null } };
      });
      service.fetchAgentDenials.mockImplementation(async () => {
        if (!linkUp) throw new Error("Machine is disconnected");
        return { total: 1, alerts: 0, denials: [denial(1)] };
      });
      // The manager has loaded nothing yet, so each mode's first read fails and shows the reason.
      dashboard.handleInput("k");
      expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "itsybitsy", "manager-def"));
      await waitFor(() => right(dashboard) === "Machine is disconnected");
      expect(dashboard.rightPane.tailLogFailures.has("AGENT LOG")).toBe(true);
      for (const mode of ["WATCHDOG LOG", "PROXY LOG"] as const) {
        dashboard.jumpToMode(mode);
        await waitFor(() => right(dashboard) === "Machine is disconnected");
      }
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("Machine is disconnected"));

      // The link is back. Leaving each mode and returning reads it again and shows it.
      linkUp = true;
      for (const [mode, file] of [["AGENT LOG", "agent-log"], ["WATCHDOG LOG", "watchdog-log"], ["PROXY LOG", "proxy-log"]] as const) {
        dashboard.jumpToMode("STATUS");
        const before = logReads(service, "manager-def").length;
        dashboard.jumpToMode(mode);
        await waitFor(() => right(dashboard) === `${file} of manager-def`);
        expect(logReads(service, "manager-def").slice(before)).toEqual([`${file} size`, expect.stringMatching(new RegExp(`^${file} window `))]);
      }
      expect(dashboard.rightPane.tailLogFailures.size).toBe(0);
      dashboard.jumpToMode("STATUS");
      dashboard.jumpToMode("DENIALS");
      await waitFor(() => screen(dashboard).includes("1 denial(s)"));
      expect(dashboard.rightPane.denialsError).toBeNull();

      // A log that loaded keeps AGENT LOG's rule: returning to it reads nothing.
      const loaded = logReads(service, "manager-def").length;
      dashboard.jumpToMode("AGENT LOG");
      await settle();
      expect(right(dashboard)).toBe("agent-log of manager-def");
      expect(logReads(service, "manager-def")).toHaveLength(loaded);
    });

    test("the startup caller decision's denial is a failed read: shown in red, and as the local error text", async () => {
      const { dashboard, service } = setupModes();
      await settle();
      const reason = "Only a human can start an agent on another machine";
      // As PeerService.fetch…: the caller decision is applied first, and no request is sent.
      const denied = async (): Promise<never> => {
        throw new Error(service.remoteStartDenial!);
      };
      service.fetchAgentLog.mockImplementation(denied);
      service.fetchAgentDiffText.mockImplementation(denied);
      service.remoteStartDenial = reason;
      dashboard.handleInput("k");
      dashboard.handleInput("j");
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      await waitFor(() => dashboard.rightPane.agentLogContent !== null);
      expect(dashboard.rightPane.agentLogContent).toEqual([`${RED}${reason}${RESET}`]);
      dashboard.handleInput("d");
      await waitFor(() => screen(dashboard).includes(`Error loading diff: Error: ${reason}`));
    });

    test("ERRORS on a remote agent lists this dashboard's errors and orphans; c clears the errors and Enter offers to kill the orphan", () => {
      const { dashboard, local } = setupModes();
      dashboard.onUpdate([local], [makeFlatAgent(local)], [], ["ib-orphan-1"]);
      dashboard.addError("disk full");
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      dashboard.handleInput("e");
      const text = screen(dashboard);
      expect(text).toContain("2 error(s) — 'c' to clear, Enter to kill orphan");
      expect(text).toContain("disk full");
      expect(text).toContain("⚠ ib-orphan-1 (no matching agent)");
      resetNotice(dashboard);
      dashboard.handleInput("c");
      expect(dashboard.notice).toBeNull();
      expect(dashboard.rightPane.errors).toEqual([]);
      expect(screen(dashboard)).not.toContain("disk full");
      dashboard.handleInput("\r");
      expect(assertDialog(dashboard.dialog, "confirm").prompt).toBe('Kill orphaned tmux session "ib-orphan-1"?');
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
    });

    test("no mode shows `Not available for remote agents` on a remote agent; a remote-only header keeps it", async () => {
      const { dashboard } = setupModes();
      for (const mode of PANE_MODES.filter((m) => m !== "REPO")) {
        dashboard.jumpToMode(mode);
        await settle();
        const lines = dashboard.render(WIDTH);
        // The right pane's wrapped text, and the whole screen for the full-width modes.
        expect(paneText(lines, 1)).not.toContain(REMOTE_RIGHT_PANE_TEXT);
        expect(stripAnsi(lines.join("\n"))).not.toContain(REMOTE_RIGHT_PANE_TEXT);
      }
      dashboard.jumpToMode("AGENT LOG");
      selectByKey(dashboard, repoKey("other-repo"));
      expect(right(dashboard)).toBe(REMOTE_RIGHT_PANE_TEXT);
    });

    test("a peer coordinator keeps its fixed view and reads no right-pane mode", async () => {
      const { dashboard, service } = setupModes();
      // The local coordinator's row: a peer coordinator's row shows with it.
      const update = () => dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
      update();
      const [b] = links();
      service.set({ peers: [{ ...b!, pairedAt: "x" }], links: [b!] });
      selectByKey(dashboard, PEER_B + "/@system");
      await settle();
      for (const mock of [service.fetchAgentDiffText, service.fetchAgentStatus, service.fetchAgentLog, service.fetchAgentDenials]) mock.mockClear();
      const mode = dashboard.currentMode;
      for (const key of ["d", "g", "e", "p"]) {
        resetNotice(dashboard);
        dashboard.handleInput(key);
        expect(dashboard.notice).toBe("view mode is fixed for remote coordinators");
      }
      dashboard.jumpToMode("DIFF");
      update();
      dashboard.handleInput(";");
      await settle();
      expect(dashboard.currentMode).toBe(mode);
      expect(dashboard.paneReader).toBeNull();
      const lines = dashboard.render(WIDTH);
      expect(stripAnsi(lines[1]!)).toContain(" Laptop B/@system ");
      expect(stripAnsi(lines[1]!)).toContain(" TMUX ");
      expect(service.fetchAgentDiffText.mock.calls.length + service.fetchAgentStatus.mock.calls.length
        + service.fetchAgentLog.mock.calls.length + service.fetchAgentDenials.mock.calls.length).toBe(0);
    });
  });

  test("a remote-only header keeps the repo placeholder, and a stale agent shows its last contact", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, repoKey("itsybitsy"));
    expect(paneText(dashboard.render(WIDTH), 2)).toBe("Remote repo on Laptop B (read-only)");
    dashboard.infoPanel.displayHeight = 20;
    expect(dashboard.infoPanel.render(60).map(stripAnsi).join("\n")).toContain("Agents: 2");
    selectByKey(dashboard, agentKey(PEER_C, "app", "agent-1"));
    expect(dashboard.infoPanel.render(60).map(stripAnsi).join("\n")).toContain("Machine: Laptop C · offline");
  });

  test("TREE is one Tab stop on a remote-only header too", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.jumpToMode("TREE");
    dashboard.focusManager.setFocus("info");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("right-pane");
    dashboard.handleInput("\t");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("on a remote row no local path runs: no tmux setAgent, no git probe, no right-pane loader", async () => {
    const { dashboard } = setup();
    // Let the local agent's first git probe finish before recording.
    await waitFor(() => !(dashboard as any).gitStatusInFlight, { timeoutMs: WAIT_TIMEOUT_MS, message: "the local git probe" });
    const sessions: (string | null)[] = [];
    for (const name of ["tmuxPoller", "coordinatorPoller", "repoCoordinatorPoller"]) {
      const poller = (dashboard as any)[name];
      const setAgent = poller.setAgent.bind(poller);
      poller.setAgent = (session: string | null) => {
        sessions.push(session);
        setAgent(session);
      };
    }
    const realTrigger = paneManager.triggerAsyncLoadIfNeeded;
    const triggeredWith: unknown[] = [];
    const loaders = [
      spyOn(paneManager, "loadAgentLog"),
      spyOn(paneManager, "loadTailLog"),
      spyOn(paneManager, "loadAgentPrompt"),
    ];
    const trigger = spyOn(paneManager, "triggerAsyncLoadIfNeeded").mockImplementation((ctx, force) => {
      triggeredWith.push(ctx.agentTree.selectedAgent);
      realTrigger(ctx, force);
    });
    try {
      spawns.length = 0;
      selectByKey(dashboard, WORKER_KEY);
      for (const mode of PANE_MODES) dashboard.jumpToMode(mode);
      dashboard.jumpToMode("AGENT LOG");
      for (const key of ["p", "n", "j", "k"]) dashboard.handleInput(key);
      dashboard.loadTailLogIfNeeded("WATCHDOG LOG");
      await (dashboard as any).refreshGitStatus();
      dashboard.render(WIDTH);
      await Bun.sleep(5);

      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions.every((s) => s === null)).toBe(true);
      for (const loader of loaders) expect(loader).not.toHaveBeenCalled();
      expect(triggeredWith.length).toBeGreaterThan(0);
      expect(triggeredWith.every((agent) => agent === null)).toBe(true);
      // The one local tmux call is the client check on this machine's own
      // `ib-remote-…` session for the row (`C`), for [opened in terminal].
      expect(spawns.filter((cmd) => !(cmd[1] === "list-clients" && cmd[3]?.startsWith("=ib-remote-")))).toEqual([]);
      expect(dashboard.rightPane.agent).toBeNull();
      expect(dashboard.tmuxPane.agent).toBeNull();
      expect(dashboard.infoPanel.agent).toBeNull();
    } finally {
      for (const loader of loaders) loader.mockRestore();
      trigger.mockRestore();
    }
  });

  test("remote text input retains a refused draft and clears it on acceptance", async () => {
    const { dashboard, service } = setup();
    dashboard.noticeMs = 100;
    selectByKey(dashboard, WORKER_KEY);
    focusEditor(dashboard);
    dashboard.handleInput("/compact");
    service.remoteStartDenial = "Remote starts are disabled inside tmux";
    dashboard.inputField.submit();
    await Bun.sleep(0);
    expect(dashboard.notice).toBe("Remote sends are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux");
    service.remoteStartDenial = "Only a human can start an agent on another machine";
    dashboard.inputField.submit();
    await Bun.sleep(0);
    expect(dashboard.notice).toBe("Only a human can send to another machine");
    expect(service.sendRemoteMessage).not.toHaveBeenCalled();
    expect(dashboard.inputField.getText()).toBe("/compact");

    service.remoteStartDenial = null;
    service.sendRemoteMessage.mockRejectedValueOnce(new Error("Machine is disconnected"));
    dashboard.inputField.submit();
    await waitFor(() => dashboard.notice !== "Only a human can send to another machine");
    expect(dashboard.notice).toBe("Machine is disconnected");
    expect(dashboard.inputField.getText()).toBe("/compact");

    const pending = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => pending.promise);
    dashboard.inputField.submit();
    // The pending line must outlive a notice.
    await Bun.sleep(dashboard.noticeMs + 50);
    expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).toContain("sending to Laptop B/");
    const [peer, header] = service.sendRemoteMessage.mock.calls[1]!;
    expect(peer).toBe(PEER_B);
    expect(header).toMatchObject({ from: { kind: "user" }, message: "/compact", files: [],
      target: { kind: "agent", repo: "itsybitsy", agent: "worker-abc" } });
    pending.resolve(header.id);
    await waitFor(() => dashboard.inputField.getText() === "");
    expect(dashboard.notice).toContain("Sent to Laptop B/");
  });

  test("s on a remote agent opens the send dialog: it closes once pending, and a failure reopens it with the draft", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput("s");
    const send = assertDialog(dashboard.dialog, "textarea");
    expect(send.prompt).toBe("Send message to Laptop B/abc-nick:");
    // Plan Phase 12: a remote agent's dialog has the `To:` field, on this agent.
    expect(send.target).toMatchObject({ choice: "agent", open: false });
    // [Send Esc] reaches the agent through its machine (SPEC §20.4 "Remote Esc").
    expect(send.onSendEsc).toBeFunction();
    expect(dashboard.focusManager.subFocus).toBe("pane");
    for (const ch of "/compact") dashboard.handleInput(ch);
    // Tab through Cancel to Send.
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    expect(send.focusedButton).toBe("send");
    // Enter on [ Send ]; focus stays there for the retry.
    const submit = () => dashboard.handleInput("\r");
    const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);

    const refused = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => refused.promise);
    submit();
    expect(send.inFlight).toBe(true);
    await waitFor(() => dashboard.dialog === null);
    expect(header()).toStartWith("ib — sending to Laptop B/abc-nick…");
    refused.reject(new Error("Machine is disconnected"));
    await waitFor(() => dashboard.dialog === send);
    expect(dashboard.notice).toBe("Machine is disconnected");
    expect(send.inFlight).toBe(false);
    expect(send.buffer.getText()).toBe("/compact");
    expect(send.focusedButton).toBe("send");

    const pending = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => pending.promise);
    submit();
    await waitFor(() => dashboard.dialog === null);
    const [peer, sent] = service.sendRemoteMessage.mock.calls[1]!;
    expect(peer).toBe(PEER_B);
    expect(sent).toMatchObject({ from: { kind: "user" }, message: "/compact", files: [],
      target: { kind: "agent", repo: "itsybitsy", agent: "worker-abc" } });
    pending.resolve(sent.id);
    await waitFor(() => dashboard.notice === "Sent to Laptop B/abc-nick");
    expect(dashboard.dialog).toBeNull();
  });

  test("a send failure does not replace a dialog opened while it was pending", async () => {
    const { dashboard, service } = setup();
    const refused = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => refused.promise);
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput("s");
    assertDialog(dashboard.dialog, "textarea").onSubmit("hello");
    await waitFor(() => dashboard.dialog === null);
    dashboard.handleInput("?");
    const help = dashboard.dialog;
    expect(help?.type).toBe("help");
    refused.reject(new Error("Machine is disconnected"));
    await waitFor(() => dashboard.notice === "Machine is disconnected");
    await Bun.sleep(0);
    expect(dashboard.dialog).toBe(help);
  });

  test("Esc on the row cancels a send from the dialog, and the dialog comes back with the draft", async () => {
    const { dashboard, service } = setup();
    service.sendRemoteMessage.mockImplementationOnce((_peer, header, _source, transfer) =>
      new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason))));
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput("s");
    const send = assertDialog(dashboard.dialog, "textarea");
    for (const ch of "hello") dashboard.handleInput(ch);
    // Tab through Cancel to Send.
    dashboard.handleInput("\t");
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
    expect(dashboard.dialog).toBeNull();
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toStartWith("ib — sending to Laptop B/abc-nick…  Esc: cancel");
    dashboard.handleInput("\x1b");
    await waitFor(() => dashboard.dialog === send);
    expect(dashboard.notice).toBe("Send cancelled");
    expect(send.inFlight).toBe(false);
    expect(send.buffer.getText()).toBe("hello");
    const overlay = () => stripAnsi(((dashboard as any).dialogOverlay.render(80) as string[]).join("\n"));
    expect(overlay()).not.toContain("Sending…");
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
  });

  test("a pending remote send shows in the header alert and leaves the layout in place", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const at = new Date();
    const before = renderAt(dashboard, at).map(stripAnsi);
    const pending = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => pending.promise);
    dashboard.handleInput("s");
    assertDialog(dashboard.dialog, "textarea").onSubmit("hello");
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
    dashboard.closeDialog();
    const during = renderAt(dashboard, at);
    expect(during).toHaveLength(before.length);
    expect(stripAnsi(during[0]!)).toStartWith("ib — sending to Laptop B/abc-nick…");
    expect(during[0]).toContain(YELLOW);
    expect(during.slice(1).map(stripAnsi)).toEqual(before.slice(1));
    // A long alert ends in "…", and leaves any indicators on the line.
    dashboard.setNotice("x".repeat(WIDTH), "info");
    const bare = stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(bare).toEndWith("…");
    expect(visibleWidth(bare)).toBeLessThanOrEqual(WIDTH);
    dashboard.setTelegramStatus("green");
    const header = stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(header).toMatch(/…\s+● Telegram$/);
    expect(visibleWidth(header)).toBeLessThanOrEqual(WIDTH);
    pending.resolve(service.sendRemoteMessage.mock.calls[0]![1].id);
    await waitFor(() => dashboard.notice === "Sent to Laptop B/abc-nick");
  });

  test("a pending send waits for the peer once everything is written, instead of showing a full count", async () => {
    const { dashboard, service } = setup();
    const result = Promise.withResolvers<string>();
    let sent: (() => void) | undefined;
    service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) => {
      sent = transfer!.onSent;
      return result.promise;
    });
    selectByKey(dashboard, WORKER_KEY);
    focusEditor(dashboard);
    dashboard.handleInput("hello");
    dashboard.inputField.submit();
    await waitFor(() => sent !== undefined);
    const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(header()).toContain("sending to Laptop B/abc-nick…  Esc: cancel");
    expect(header()).not.toContain("waiting for");
    sent!();
    expect(header()).toContain("sending to Laptop B/abc-nick… waiting for Laptop B to confirm");
    // A written request cannot be cancelled, only made unknown: Esc says so and leaves it alone.
    expect(header()).not.toContain("Esc: cancel");
    dashboard.handleInput("\x1b");
    expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
    expect(service.sendRemoteMessage.mock.calls[0]![3]!.signal!.aborted).toBe(false);
    result.resolve(service.sendRemoteMessage.mock.calls[0]![1].id);
    await waitFor(() => dashboard.notice === "Sent to Laptop B/abc-nick");
    expect(header()).not.toContain("waiting for");
  });

  test("a multi-line notice is joined onto the header's one row", () => {
    const { dashboard } = setup();
    // The shape of a failed pull before `ib merge` (status lines with indented detail).
    dashboard.setNotice("Merge failed: Pull of main failed, so nothing was merged:\n✗ origin: fatal: no repo\n  fatal: Could not read\n", "error");
    expect(dashboard.notice).toBe("Merge failed: Pull of main failed, so nothing was merged: · ✗ origin: fatal: no repo · fatal: Could not read");
    // A "\n" inside the header row would push the rest of the screen down a row.
    const header = dashboard.render(WIDTH)[0]!;
    expect(header).not.toContain("\n");
    expect(stripAnsi(header)).toStartWith("ib — Merge failed: Pull of main failed");
  });

  test.each(["Esc", "shutdown"])("remote row detects files, shows progress and cleans staging on %s", async action => {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-transfer-"));
    setUserHome(home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(await import("../runtime-names"), "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    try {
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      const source = join(home, "notes.txt");
      await Bun.write(source, "contents");
      const { dashboard, service } = setup();
      const entered = Promise.withResolvers<void>();
      let staged: string | undefined;
      service.sendRemoteMessage.mockImplementationOnce(async (_peer, header, _source, transfer) => {
        expect(header.files).toHaveLength(1);
        expect(header.files[0]?.spellings).toContain(source);
        staged = join(transfer!.filesDir!, "0");
        expect(await Bun.file(staged).text()).toBe("contents");
        transfer!.onProgress!(3);
        entered.resolve();
        return new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason)));
      });
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      dashboard.handleInput(`Read ${source} and ./live.ts`);
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, [source]);
      await entered.promise;
      expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).toContain("3 / 8 bytes");
      if (action === "Esc") dashboard.handleInput("\x1b");
      else await dashboard.stopRemoteSends();
      await waitFor(() => dashboard.notice === (action === "Esc" ? "Send cancelled" : "Dashboard shutting down"));
      await waitFor(async () => !await Bun.file(staged!).exists());
      expect(dashboard.inputField.getText()).toContain(source);
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  });

  test("a dashboard snapshot whose owner cannot be verified is refused locally", async () => {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-owner-"));
    const { processStartEpochSecondsCtx } = await import("../agents");
    setUserHome(home);
    const stagingRoot = spyOn(await import("../runtime-names"), "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => null);
    try {
      const path = join(home, "file");
      await Bun.write(path, "contents");
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      dashboard.handleInput(path);
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, [path]);
      await waitFor(() => dashboard.notice === "Cannot verify the outgoing attachment owner");
      expect(service.sendRemoteMessage).not.toHaveBeenCalled();
      await dashboard.stopRemoteSends();
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  });

  test("Ctrl+C with a move under way says so in red and quits nothing; a second while that shows forces the quit", () => {
    const { dashboard } = setup();
    // No move: it quits.
    expect(dashboard.ctrlC(false, 1_000)).toBe("quit");
    expect(dashboard.ctrlC(true, 1_000)).toBe("warn");
    expect(dashboard.notice).toBe("Move in progress (Ctrl+C again to force quit)");
    expect((dashboard as unknown as { lastSentNoticeKind: string }).lastSentNoticeKind).toBe("error");
    expect(dashboard.ctrlC(true, 1_000 + dashboard.noticeMs - 1)).toBe("force");
    // Once the notice is gone, the next one only warns again.
    expect(dashboard.ctrlC(true, 1_000 + dashboard.noticeMs)).toBe("warn");
  });

  test("the palette's quit runs what Ctrl+C runs, which startDashboard hands to both", async () => {
    const { dashboard } = setup();
    const onQuit = mock(() => {});
    dashboard.onQuit = onQuit;
    dashboard.handleInput("/");
    const palette = assertDialog(dashboard.dialog, "fuzzy");
    palette.onSelect(palette.allItems.indexOf("quit — Ctrl-C"));
    expect(dashboard.dialog).toBeNull();
    expect(onQuit).toHaveBeenCalledTimes(1);

    const source = await Bun.file(join(import.meta.dir, "dashboard.ts")).text();
    const wiring = source.slice(source.indexOf("  dashboard.onQuit = onQuit;\n"));
    expect(wiring).toStartWith("  dashboard.onQuit = onQuit;\n  installDashboardInput(tui, {\n    onInput: (data) => dashboard.handleInput(data),\n    onQuit,\n");
  });

  test("a forced quit does not wait for a move: the service's shutdown is told to abandon it", async () => {
    const { dashboard } = setup();
    const steps: string[] = [];
    await dashboard.shutdownPeerTransfers({
      drainMoves: async () => { steps.push("drain"); },
      shutdown: async abandon => { steps.push(`shutdown ${abandon}`); },
    }, () => () => {}, undefined, true);
    expect(steps).toEqual(["shutdown true"]);
  });

  test("quitting waits for a move of an agent under way before the peer step's 2 s bound starts", async () => {
    const { dashboard } = setup();
    const moving = Promise.withResolvers<void>();
    const steps: string[] = [];
    const bounds: number[] = [];
    const said: string[] = [];
    let returned = false;
    const quitting = dashboard.shutdownPeerTransfers({
      drainMoves: async say => { steps.push("drain"); say?.("Waiting up to 120 s for a move of an agent to finish…"); await moving.promise; },
      shutdown: async () => { steps.push("shutdown"); },
    }, ms => { bounds.push(ms); return () => {}; }, line => said.push(line)).then(() => { returned = true; });
    await Bun.sleep(10);
    // The move holds the quit: no shutdown, and no bound armed, until it ends.
    expect({ steps, bounds, returned }).toEqual({ steps: ["drain"], bounds: [], returned: false });
    expect(said).toEqual(["Waiting up to 120 s for a move of an agent to finish…"]);
    moving.resolve();
    await quitting;
    expect({ steps, bounds }).toEqual({ steps: ["drain", "shutdown"], bounds: [2000] });
  });

  test("a mixed-case local registry root resolves a relative reference for the peer", async () => {
    const project = await mkdtemp(join(tmpdir(), "ib-project-case-"));
    try {
      await Bun.write(join(project, "file"), "live");
      const { dashboard, service } = setup();
      dashboard.setRepos([{ name: "ITSYBITSY", path: project }]);
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      dashboard.handleInput("./file");
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, ["./file"], []);
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      expect(service.sendRemoteMessage.mock.calls[0]![1]).toMatchObject({ files: [], message: "./file", noPassthrough: true });
    } finally { await rm(project, { recursive: true, force: true }); }
  });

  test("a missing path is sent as raw text without a path dialog", async () => {
    const { dashboard, service } = setup();
    const shown = spyOn(dashboard, "showDialog");
    selectByKey(dashboard, WORKER_KEY);
    focusEditor(dashboard);
    dashboard.handleInput("/nonexistent/fake.png is gone");
    dashboard.inputField.submit();
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
    expect(service.sendRemoteMessage.mock.calls[0]![1]).toMatchObject({ files: [], message: "/nonexistent/fake.png is gone", noPassthrough: true });
    expect(shown).not.toHaveBeenCalled();
    await waitFor(() => dashboard.notice === "Sent to Laptop B/abc-nick");
  });

  test("checked paths are attached and unchecked ones are sent as raw text", async () => {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-pick-"));
    setUserHome(home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(await import("../runtime-names"), "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    try {
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      const picked = join(home, "picked.txt");
      const left = join(home, "left.txt");
      await Bun.write(picked, "picked");
      await Bun.write(left, "left");
      const { dashboard, service } = setup();
      let copied: string | undefined;
      service.sendRemoteMessage.mockImplementationOnce(async (_peer, header, _source, transfer) => {
        copied = await Bun.file(join(transfer!.filesDir!, "0")).text();
        return header.id;
      });
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      const text = `Compare ${picked} with ${left}`;
      dashboard.handleInput(text);
      dashboard.inputField.submit();
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      const picker = assertDialog(dashboard.dialog, "multi-select");
      expect(picker.items).toEqual([picked, left]);
      expect(picker.checked).toEqual([false, false]);
      for (const key of [" ", "\r"]) dashboard.handleInput(key);
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      const header = service.sendRemoteMessage.mock.calls[0]![1];
      expect(header.message).toBe(text);
      expect(header.files).toHaveLength(1);
      expect(header.files[0]!.spellings).toContain(picked);
      expect(header.files[0]!.spellings).not.toContain(left);
      await waitFor(() => dashboard.inputField.getText() === "");
      expect(copied).toBe("picked");
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  });

  test("two spellings of one file are one row, and checking it attaches the file with both", async () => {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-one-row-"));
    setUserHome(home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(await import("../runtime-names"), "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    try {
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      const checkout = join(home, "checkout");
      const live = join(checkout, "live.ts");
      await Bun.write(live, "live");
      const { dashboard, service } = setup();
      dashboard.setRepos([{ name: "itsybitsy", path: checkout }]);
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      const text = `Compare ./live.ts with ${live}`;
      dashboard.handleInput(text);
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, ["./live.ts"]);
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      const header = service.sendRemoteMessage.mock.calls[0]![1];
      expect(header.message).toBe(text);
      expect(header.files).toHaveLength(1);
      expect(header.files[0]!.spellings).toEqual(expect.arrayContaining(["./live.ts", live]));
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  });

  test("cancelling the path dialog sends nothing and keeps the draft", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-cancel-"));
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      const draft = `Read ${file}`;
      dashboard.handleInput(draft);
      dashboard.inputField.submit();
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      // The dialog asks before the send is pending.
      expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("sending to");
      dashboard.handleInput("\x1b");
      await waitFor(() => dashboard.notice === "Send cancelled");
      await Bun.sleep(0);
      expect(dashboard.dialog).toBeNull();
      expect(service.sendRemoteMessage).not.toHaveBeenCalled();
      expect(dashboard.inputField.getText()).toBe(draft);

      // The kept draft sends on the next submit, here with the path unchecked.
      dashboard.inputField.submit();
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.inputField.getText() === "");
      expect(service.sendRemoteMessage.mock.calls.map(call => call[1])).toMatchObject([{ message: draft, files: [] }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("the s dialog comes back when the path dialog closes, and closes once the send is pending", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-restore-"));
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("s");
      const send = assertDialog(dashboard.dialog, "textarea");
      const draft = `Read ${file}`;
      for (const ch of draft) dashboard.handleInput(ch);
      // Tab through Cancel to Send.
      dashboard.handleInput("\t");
      dashboard.handleInput("\t");
      const submit = async () => {
        dashboard.handleInput("\r");
        await waitFor(() => dashboard.dialog?.type === "multi-select");
        expect(send.inFlight).toBe(true);
      };

      // Esc on the path dialog: the s dialog is back with its draft, editable.
      await submit();
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBe(send);
      await waitFor(() => !send.inFlight);
      expect(dashboard.notice).toBe("Send cancelled");
      expect(send.buffer.getText()).toBe(draft);
      expect(service.sendRemoteMessage).not.toHaveBeenCalled();

      // Unchecked and submitted: the s dialog closes once the send is pending,
      // and Esc on the row cancels it and brings the dialog back with the draft.
      service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) =>
        new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason))));
      await submit();
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog === null);
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      expect(service.sendRemoteMessage.mock.calls[0]![1]).toMatchObject({ message: draft, files: [] });
      dashboard.handleInput("\x1b");
      await waitFor(() => dashboard.dialog === send);
      expect(send.inFlight).toBe(false);
      expect(dashboard.notice).toBe("Send cancelled");
      expect(send.buffer.getText()).toBe(draft);

      // Accepted: the dialog stays closed.
      await submit();
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog === null);
      expect(dashboard.notice).toBe("Sent to Laptop B/abc-nick");
      expect(service.sendRemoteMessage).toHaveBeenCalledTimes(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("Esc on the s dialog while its paths are looked up cancels before any path dialog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-early-esc-"));
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const { dashboard, service } = setup();
      const shown = spyOn(dashboard, "showDialog");
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("s");
      const send = assertDialog(dashboard.dialog, "textarea");
      for (const ch of `Read ${file}`) dashboard.handleInput(ch);
      // Tab through Cancel to Send.
      dashboard.handleInput("\t");
      dashboard.handleInput("\t");
      dashboard.handleInput("\r");
      dashboard.handleInput("\x1b");
      await waitFor(() => !send.inFlight);
      expect(dashboard.notice).toBe("Send cancelled");
      expect(dashboard.dialog).toBe(send);
      expect(shown).toHaveBeenCalledTimes(1);
      expect(service.sendRemoteMessage).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a local editor keeps Escape while remote requests have duplicate display labels", async () => {
    const { dashboard, service, local } = setup();
    const result = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementation(() => result.promise);
    const sameLabel = links();
    sameLabel[0]!.agents = sameLabel[0]!.agents!.map(agent => ({ ...agent, nickname: "duplicate" }));
    service.set({ links: sameLabel });
    for (const key of [WORKER_KEY, agentKey(PEER_B, "itsybitsy", "manager-def")]) {
      dashboard.focusManager.setFocus("agent-tree");
      selectByKey(dashboard, key);
      focusEditor(dashboard);
      dashboard.handleInput("hello");
      dashboard.inputField.submit();
    }
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 2);
    // Both pending sends share the header line's alert.
    const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(header().match(/sending to Laptop B\/duplicate…/g)).toHaveLength(2);
    expect(header().match(/Esc: cancel/g)).toHaveLength(1);
    dashboard.agentTree.selectAgent(local);
    dashboard.syncSelectedAgent();
    dashboard.focusManager.setFocus("active-agent");
    dashboard.focusManager.setSubFocus("input");
    expect(header().match(/sending to Laptop B\/duplicate…/g)).toHaveLength(2);
    expect(header()).not.toContain("Esc: cancel");
    dashboard.handleInput("\x1b");
    expect(dashboard.focusManager.subFocus).toBe("pane");
    expect(service.sendRemoteMessage.mock.calls.every(call => !call[3]?.signal?.aborted)).toBe(true);
    result.resolve("accepted");
  });

  test("dashboard submission and incoming admission reserve the same temporary volume", async () => {
    const { createCliFixture } = await import("../test-cli-runner");
    const { createMessageReceiver } = await import("../peers/receive-message");
    const { createAttachmentReceiver } = await import("../peers/receive-attachments");
    const { textHeader } = await import("../peers/peer-outbox");
    const space = await import("../peers/attachment-space");
    const cli = await createCliFixture();
    setUserHome(cli.home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(await import("../runtime-names"), "transferStagingRoot").mockReturnValue(join(cli.root, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const seen: number[] = [];
    const receiver = createMessageReceiver(() => {}, () => {}, Date.now, 4096, createAttachmentReceiver({
      tempDir: "/tmp", hasFreeSpace: async (_dir, bytes) => { seen.push(bytes); return false; },
    }));
    const actual = space.hasFreeSpace;
    const spy = spyOn(space, "hasFreeSpace").mockImplementation(async (dir, bytes) => {
      if (!dir.startsWith(join(cli.root, "staging/outgoing") + "/")) return actual(dir, bytes);
      entered.resolve(); await release.promise; return true;
    });
    try {
      await Bun.write(join(cli.home, ".itsybitsy/machine-name"), "local");
      const repo = await cli.addRepo("example");
      await cli.addAgent(repo, "worker", { tmux_session: "ib-worker" });
      tmuxPollerSpawnCtx.set(() => makeSpawnResult(0, "0"));
      const source = join(cli.home, "report");
      await Bun.write(source, "abc");
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      dashboard.handleInput(source);
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, [source]);
      await entered.promise;
      const header = textHeader({ kind: "agent", agent: "worker" }, "read", { kind: "user" });
      header.files = [{ name: "file", size: 4, sha256: "0".repeat(64), spellings: ["file"] }];
      await expect(receiver(header, "peer", async () => "desk", { read: async () => Buffer.alloc(0) })).rejects.toThrow("Insufficient space");
      expect(seen).toEqual([7]);
      release.resolve();
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      await dashboard.stopRemoteSends();
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); release.resolve(); spy.mockRestore(); resetUserHome(); await cli.cleanup(); }
  });

  test("dashboard quit closes a held reset before exit and startup reclaims stranded staging", async () => {
    const { PeerService, defaultPeerServiceDeps } = await import("../peers/service");
    const { requestSend } = await import("../peers/peer-link");
    const { createMemoryLink } = await import("../peers/test-pair-transport");
    const owners = await import("../peers/transfer-owner");
    const { processStartEpochSecondsCtx } = await import("../agents");
    const fs = await import("node:fs/promises");
    const root = await mkdtemp(join(tmpdir(), "ib-quit-recovery-"));
    setUserHome(root);
    processStartEpochSecondsCtx.set(() => 123);
    const create = owners.makeOutgoingDirectory;
    let staged = "";
    const make = spyOn(owners, "makeOutgoingDirectory").mockImplementation(async () => staged = await create(root));
    const remove = fs.rm;
    const failCleanup = spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (staged && path === staged) throw Error("storage temporarily unavailable");
      return remove(path, options);
    });
    const { a, b } = createMemoryLink("sender", "peer");
    const started = Promise.withResolvers<void>();
    const open = a.openBi.bind(a);
    a.openBi = async () => {
      const stream = await open();
      stream.write = async () => { started.resolve(); return new Promise(() => {}); };
      stream.cancel = () => new Promise(() => {});
      return stream;
    };
    const deps = { ...defaultPeerServiceDeps("local", () => {}, () => ({ agents: [], repos: [], coordinator: null, questions: [] }), () => {}, null),
      readPeers: async () => [], recoverTransfers: () => owners.sweepOutgoingDirectories(root) };
    const next = new PeerService(deps);
    try {
      const source = join(root, "report");
      await Bun.write(source, "file");
      await Bun.write(join(root, ".itsybitsy/machine-name"), "sender");
      const { dashboard, service } = setup();
      service.sendRemoteMessage.mockImplementation((_peer, header, _source, transfer) =>
        requestSend(a, header, (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }, transfer));
      selectByKey(dashboard, WORKER_KEY);
      focusEditor(dashboard);
      dashboard.handleInput(source);
      dashboard.inputField.submit();
      await submitPathDialog(dashboard, [source]);
      await started.promise;
      await dashboard.shutdownPeerTransfers(new PeerService(deps));
      expect(b.closeInfo()?.reason).toBe("send reset stalled");
      expect(await Bun.file(join(staged, "owner.json")).json()).toEqual({ pid: process.pid, start: 123 });
      failCleanup.mockRestore();
      processStartEpochSecondsCtx.set(() => 124);
      await next.bootIfPaired();
      expect(await Bun.file(join(staged, "owner.json")).exists()).toBe(false);
    } finally {
      await next.shutdown(); a.close(0, "done");
      failCleanup.mockRestore(); make.mockRestore(); processStartEpochSecondsCtx.reset();
      resetUserHome(); await remove(root, { recursive: true, force: true });
    }
  });

  test("a local selection renders receipt admission, one coalesced progress burst, and removal", async () => {
    const { PeerService, defaultPeerServiceDeps } = await import("../peers/service");
    const { textHeader } = await import("../peers/peer-outbox");
    const release = Promise.withResolvers<void>();
    const service = new PeerService({ ...defaultPeerServiceDeps("local", () => {}, () => ({ agents: [], repos: [], coordinator: null, questions: [] }), () => {}, null),
      receiveMessage: async (_header, _peer, _name, _body, options) => {
        options?.admitted?.(true);
        for (let byte = 1; byte <= 100; byte++) options?.onProgress?.(byte);
        await release.promise;
      },
    });
    const { dashboard } = setup();
    const counter = countingTui();
    dashboard.setTui(counter.tui);
    let beforeNotify = 0;
    service.onChange(() => { beforeNotify = counter.renders(); });
    dashboard.setPeerService(service);
    expect(dashboard.remoteSelection).toBeNull();
    const notifications = mock(() => { expect(counter.renders()).toBe(beforeNotify + 1); });
    service.onChange(notifications);
    const header = textHeader({ kind: "system" }, "read", { kind: "user" });
    header.files = [{ name: "f", size: 100, sha256: "0".repeat(64), spellings: ["f"] }];
    const transfer = service.receiveTracked(header, PEER_B, async () => "peer");
    try {
      expect(notifications).toHaveBeenCalledTimes(1);
      await waitFor(() => notifications.mock.calls.length === 2);
      expect(stripAnsi(dashboard.render(WIDTH).join("\n"))).toContain("100 / 100 bytes");
    } finally { release.resolve(); await transfer; }
    expect(notifications).toHaveBeenCalledTimes(3);
  });

  test("an inbound transfer shows in the header alert; Ctrl-T selects it and Esc aborts that receipt", () => {
    const { dashboard, service } = setup();
    const at = new Date();
    const before = renderAt(dashboard, at).map(stripAnsi);
    service.set({ incoming: [{ id: "first", label: "Laptop → worker", bytes: 3, total: 12 }] });
    const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(header()).toStartWith("ib — receiving Laptop → worker  3 / 12 bytes  Ctrl-T: select");
    expect(renderAt(dashboard, at).slice(1).map(stripAnsi)).toEqual(before.slice(1));
    dashboard.handleInput("\x14");
    expect(header()).toStartWith("ib — › receiving Laptop → worker  3 / 12 bytes  Esc: cancel");
    dashboard.handleInput("\x1b");
    expect(service.cancelReceipt.mock.calls).toEqual([["first"]]);
  });

  test("the palette's select-transfer selects an incoming transfer as Ctrl-T does", () => {
    const { dashboard, service } = setup();
    service.set({ incoming: [{ id: "first", label: "Laptop → worker", bytes: 3, total: 12 }] });
    dashboard.handleInput("/");
    const palette = assertDialog(dashboard.dialog, "fuzzy");
    palette.onSelect(palette.allItems.indexOf("select incoming transfer — Ctrl-T"));
    expect(dashboard.dialog).toBeNull();
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toStartWith("ib — › receiving Laptop → worker  3 / 12 bytes  Esc: cancel");
    dashboard.handleInput("\x1b");
    expect(service.cancelReceipt.mock.calls).toEqual([["first"]]);
  });

  test("a Ctrl-T-selected receipt leads the header alert ahead of a pending send", async () => {
    const { dashboard, service } = setup();
    const pending = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => pending.promise);
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput("s");
    assertDialog(dashboard.dialog, "textarea").onSubmit("hello");
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
    dashboard.closeDialog();
    service.set({ incoming: [{ id: "first", label: "Laptop → worker", bytes: 3, total: 12 }] });
    const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);
    expect(header()).toStartWith("ib — sending to Laptop B/abc-nick…  Esc: cancel  ·  receiving Laptop → worker");
    dashboard.handleInput("\x14");
    expect(header()).toStartWith("ib — › receiving Laptop → worker  3 / 12 bytes  Esc: cancel  ·  sending to Laptop B/abc-nick…");
    expect(header().match(/Esc: cancel/g)).toHaveLength(1);
    pending.resolve(service.sendRemoteMessage.mock.calls[0]![1].id);
    await waitFor(() => dashboard.notice === "Sent to Laptop B/abc-nick");
  });

  describe("the s dialog's fan-out (plan Phase 12)", () => {
    afterEach(() => {
      resetStagedSenderForTests();
    });

    interface ScriptedSend { peer: string; header: SendHeader; signal: AbortSignal; written(): void; resolve(): void }

    /** Remote sends that wait for the test; an abort rejects one, with SEND_UNKNOWN once it is written, as requestSend does. */
    function scriptSends(service: FakePeerService): ScriptedSend[] {
      const calls: ScriptedSend[] = [];
      service.sendRemoteMessage.mockImplementation((peer, header, _source, transfer) => {
        const reply = Promise.withResolvers<string>();
        const signal = transfer!.signal!;
        let sent = false;
        signal.addEventListener("abort", () => reply.reject(sent ? new Error(SEND_UNKNOWN) : signal.reason), { once: true });
        calls.push({ peer, header, signal, written: () => { sent = true; transfer?.onSent?.(); }, resolve: () => reply.resolve(header.id) });
        return reply.promise;
      });
      return calls;
    }

    /** `s` on the selected row, Ctrl-A `cycles` times (this agent → all → local → remote), then Send `text`. */
    function fanOut(dashboard: DashboardComponent, cycles: number, text: string) {
      dashboard.handleInput("s");
      const send = assertDialog(dashboard.dialog, "textarea");
      for (let i = 0; i < cycles; i++) dashboard.handleInput("\x01");
      send.onSubmit(text);
      return send;
    }

    const header = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH)[0]!);

    test("from a local row: one pending entry, k/N, no single-send entries, and Esc on any row cancels the unwritten remainder", async () => {
      const { dashboard, service, local } = setup();
      setStagedSenderForTests(async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }));
      const calls = scriptSends(service);
      expect(dashboard.agentTree.selectedAgent).toBe(local);
      const send = fanOut(dashboard, 1, "hello all");
      expect(send.target!.choice).toBe("all");
      // Laptop B's three non-stopped agents, one at a time; Laptop C is offline.
      await waitFor(() => calls.length === 1, { message: "the first remote send" });
      expect(dashboard.dialog).toBeNull();
      await waitFor(() => header(dashboard).startsWith("ib — sending to 4 agents… 1/4  Esc: cancel"), { message: "the entry after the local send" });
      expect(header(dashboard)).not.toContain("sending to Laptop B/");
      // In tree order: worker-abc's manager first.
      expect(calls[0]!.header).toMatchObject({ message: "hello all", target: { kind: "agent", repo: "itsybitsy", agent: "manager-def" } });

      // Esc on another row: the in-flight one is aborted and the queued ones never start.
      selectByKey(dashboard, agentKey(PEER_B, "other-repo", "agent-1"));
      dashboard.handleInput("\x1b");
      expect(calls[0]!.signal.aborted).toBe(true);
      await waitFor(() => dashboard.notice === "Sent to 1 agents (1 local, 0 remote), 3 cancelled", { message: "the fan-out's notice" });
      expect(calls.length).toBe(1);
      expect(header(dashboard)).not.toContain("sending to");
      // Cancelled recipients bring the dialog back with its draft's choice.
      expect(dashboard.dialog).toBe(send);
      expect(send.target!.choice).toBe("all");
    });

    test("from a remote row: after a write Esc cancels only the rest, then says it is waiting for the peer", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      selectByKey(dashboard, WORKER_KEY);
      fanOut(dashboard, 3, "hello remote");
      await waitFor(() => calls.length === 1, { message: "the first remote send" });
      calls[0]!.written();
      expect(header(dashboard)).toStartWith("ib — sending to 3 agents… 0/3  Esc: cancel");
      dashboard.handleInput("\x1b");
      expect(calls[0]!.signal.aborted).toBe(false);
      // Nothing left to cancel: the hint goes, and Esc says why.
      expect(header(dashboard)).toStartWith("ib — sending to 3 agents… 2/3");
      expect(header(dashboard)).not.toContain("Esc: cancel");
      dashboard.handleInput("\x1b");
      expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
      calls[0]!.resolve();
      await waitFor(() => dashboard.notice === "Sent to 1 agents (0 local, 1 remote), 2 cancelled", { message: "the fan-out's notice" });
      expect(calls.length).toBe(1);
    });

    test("Esc order: a selected receipt, then a single send for the selected row, then the newest fan-out", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      fanOut(dashboard, 3, "fan");
      await waitFor(() => calls.length === 1, { message: "the fan-out's first send" });
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("s");
      assertDialog(dashboard.dialog, "textarea").onSubmit("single");
      await waitFor(() => calls.length === 2, { message: "the single send" });
      const [fan, single] = calls as [ScriptedSend, ScriptedSend];
      expect(single.header.message).toBe("single");
      service.set({ incoming: [{ id: "first", label: "Laptop → worker", bytes: 3, total: 12 }] });
      // The fan-out's entry keeps its hint off while Esc would reach the single send.
      expect(header(dashboard)).toContain("sending to 3 agents… 0/3");
      expect(header(dashboard).match(/Esc: cancel/g)).toHaveLength(1);

      dashboard.handleInput("\x14");
      dashboard.handleInput("\x1b");
      expect(service.cancelReceipt.mock.calls).toEqual([["first"]]);
      expect([fan.signal.aborted, single.signal.aborted]).toEqual([false, false]);
      service.set({ incoming: [] });

      dashboard.handleInput("\x1b");
      expect([fan.signal.aborted, single.signal.aborted]).toEqual([false, true]);
      // The cancelled single send brings back its own dialog; close it.
      await waitFor(() => dashboard.dialog !== null, { message: "the single send's dialog back" });
      dashboard.closeDialog();

      dashboard.handleInput("\x1b");
      expect(fan.signal.aborted).toBe(true);
      await waitFor(() => dashboard.notice === "Sent to 0 agents (0 local, 0 remote), 3 cancelled", { message: "the fan-out's notice" });
    });

    /** Laptop B with every agent but worker-abc stopped, so a fan-out to remote agents reaches it alone. */
    function onlyWorker(service: FakePeerService) {
      const [b, ...rest] = links();
      service.set({ links: [{ ...b!, agents: b!.agents!.map(agent => agent.id === "worker-abc" ? agent : { ...agent, state: "stopped" }) }, ...rest] });
    }

    test("Esc acts on the newest fan-out only: one waiting for its peer says so, and an older one keeps its recipients", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      // The older fan-out: Laptop B's three agents, one at a time; the first is in flight, unwritten.
      fanOut(dashboard, 3, "older");
      await waitFor(() => calls.length === 1, { message: "the older fan-out's first send" });
      // The newest reaches worker-abc alone, and its one request is written.
      onlyWorker(service);
      fanOut(dashboard, 3, "newest");
      await waitFor(() => calls.length === 2, { message: "the newest fan-out's send" });
      const [older, newest] = calls as [ScriptedSend, ScriptedSend];
      expect([older.header.message, newest.header.message]).toEqual(["older", "newest"]);
      newest.written();
      // Esc would reach neither's unwritten remainder: no hint on either entry.
      expect(header(dashboard)).toContain("sending to 3 agents… 0/3");
      expect(header(dashboard)).toContain("sending to 1 agents… 0/1");
      expect(header(dashboard)).not.toContain("Esc: cancel");
      dashboard.handleInput("\x1b");
      expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
      expect(older.signal.aborted).toBe(false);

      // Once the newest is done, the older one is the newest, still cancellable.
      newest.resolve();
      await waitFor(() => header(dashboard).includes("sending to 3 agents… 0/3  Esc: cancel") && !header(dashboard).includes("sending to 1 agents"),
        { message: "the older fan-out alone, with its hint" });
      expect(dashboard.notice).toBe("Sent to 1 agents (0 local, 1 remote)");
      dashboard.handleInput("\x1b");
      expect(older.signal.aborted).toBe(true);
      await waitFor(() => dashboard.notice === "Sent to 0 agents (0 local, 0 remote), 3 cancelled", { message: "the older fan-out's notice" });
      expect(calls.length).toBe(2);
    });

    test("Esc cancels the newest fan-out's unwritten remainder, not an older one waiting for its peer", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      // The older fan-out reaches worker-abc alone, and its request is written.
      onlyWorker(service);
      fanOut(dashboard, 3, "older");
      await waitFor(() => calls.length === 1, { message: "the older fan-out's send" });
      calls[0]!.written();
      // The newest: Laptop B's three agents again; the first is in flight, unwritten.
      service.set({ links: links() });
      fanOut(dashboard, 3, "newest");
      await waitFor(() => calls.length === 2, { message: "the newest fan-out's first send" });
      const [older, newest] = calls as [ScriptedSend, ScriptedSend];
      expect(header(dashboard)).toContain("sending to 3 agents… 0/3  Esc: cancel");
      expect(header(dashboard).match(/Esc: cancel/g)).toHaveLength(1);
      dashboard.handleInput("\x1b");
      expect([older.signal.aborted, newest.signal.aborted]).toEqual([false, true]);
      await waitFor(() => dashboard.notice === "Sent to 0 agents (0 local, 0 remote), 3 cancelled", { message: "the newest fan-out's notice" });
      // Its cancelled recipients bring its dialog back; close it. Esc then reaches the older one, which is written.
      await waitFor(() => dashboard.dialog !== null && !header(dashboard).includes("sending to 3 agents"), { message: "the newest fan-out's dialog back" });
      dashboard.closeDialog();
      dashboard.handleInput("\x1b");
      expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
      expect(older.signal.aborted).toBe(false);
      older.resolve();
      await waitFor(() => dashboard.notice === "Sent to 1 agents (0 local, 1 remote)", { message: "the older fan-out's notice" });
    });

    test("Esc acts on no fan-out while the newest has only a local send in flight", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      const held = Promise.withResolvers<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>();
      const sent: string[] = [];
      setStagedSenderForTests(async (agent) => { sent.push(agent.id); return held.promise; });
      // The older fan-out: Laptop B's three agents; the first is in flight, unwritten.
      fanOut(dashboard, 3, "older");
      await waitFor(() => calls.length === 1, { message: "the older fan-out's first send" });
      // The newest: this machine's agent-1 and worker-abc; worker-abc accepts, agent-1's send is held.
      onlyWorker(service);
      fanOut(dashboard, 1, "newest");
      await waitFor(() => calls.length === 2 && sent.length === 1, { message: "the newest fan-out's sends" });
      calls[1]!.resolve();
      await waitFor(() => header(dashboard).includes("sending to 2 agents… 1/2"), { message: "the newest fan-out's progress" });
      expect(header(dashboard)).not.toContain("Esc: cancel");
      const before = dashboard.notice;
      dashboard.handleInput("\x1b");
      expect(calls[0]!.signal.aborted).toBe(false);
      expect(dashboard.notice).toBe(before);

      held.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      await waitFor(() => header(dashboard).includes("sending to 3 agents… 0/3  Esc: cancel") && !header(dashboard).includes("sending to 2 agents"),
        { message: "the older fan-out alone, with its hint" });
      expect(dashboard.notice).toBe("Sent to 2 agents (1 local, 1 remote)");
      dashboard.handleInput("\x1b");
      expect(calls[0]!.signal.aborted).toBe(true);
      await waitFor(() => dashboard.notice === "Sent to 0 agents (0 local, 0 remote), 3 cancelled", { message: "the older fan-out's notice" });
    });

    test("shutdown stops a pending fan-out, written sends included, and waits for it", async () => {
      const { dashboard, service } = setup();
      const calls = scriptSends(service);
      selectByKey(dashboard, WORKER_KEY);
      fanOut(dashboard, 3, "bye");
      await waitFor(() => calls.length === 1, { message: "the first remote send" });
      calls[0]!.written();
      await dashboard.stopRemoteSends();
      expect(calls[0]!.signal.aborted).toBe(true);
      expect(calls.length).toBe(1);
      expect(header(dashboard)).not.toContain("sending to");
      expect(dashboard.notice).toBe("Sent to 0 agents (0 local, 0 remote), 2 cancelled, 1 unknown — check Laptop B/itsybitsy/manager-def…");
    });

    /** Let pending callbacks run: a held promise stays held, anything else gets to settle. */
    const turns = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

    /** Start `stopRemoteSends()` and report whether it has resolved. */
    function startStopping(dashboard: DashboardComponent) {
      let resolved = false;
      const done = dashboard.stopRemoteSends().then(() => { resolved = true; });
      return { done, resolved: () => resolved };
    }

    test("shutdown during the attachment search waits for it, and nobody is sent to after it", async () => {
      const { dashboard, service } = setup();
      const sent: string[] = [];
      setStagedSenderForTests(async (agent) => { sent.push(agent.id); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
      const calls = scriptSends(service);
      const search = Promise.withResolvers<Awaited<ReturnType<typeof dashboardAttachments.peerAttachmentCandidates>>>();
      const held = spyOn(dashboardAttachments, "peerAttachmentCandidates").mockImplementation(() => search.promise);
      try {
        const send = fanOut(dashboard, 1, "hello all");
        await waitFor(() => held.mock.calls.length === 1, { message: "the candidate search" });
        // Not shown yet: the frozen dialog is still open.
        expect(dashboard.dialog).toBe(send);
        expect(header(dashboard)).not.toContain("sending to");
        const stopping = startStopping(dashboard);
        await turns();
        expect(stopping.resolved()).toBe(false);
        search.resolve({ candidates: [], noPassthrough: false });
        await stopping.done;
        expect({ local: sent, remote: calls.length }).toEqual({ local: [], remote: 0 });
        await turns();
        expect({ local: sent, remote: calls.length }).toEqual({ local: [], remote: 0 });
        expect(header(dashboard)).not.toContain("sending to");
      } finally {
        held.mockRestore();
      }
    });

    test("shutdown with the picker open closes it, and nobody is sent to", async () => {
      const dir = await mkdtemp(join(tmpdir(), "dash-fanout-"));
      try {
        const file = join(dir, "notes.txt");
        await Bun.write(file, "notes");
        const { dashboard, service } = setup();
        const calls = scriptSends(service);
        fanOut(dashboard, 3, `see ${file}`);
        await waitFor(() => dashboard.dialog?.type === "multi-select", { message: "the picker" });
        expect(assertDialog(dashboard.dialog, "multi-select").prompt).toBe("Send as attachments to 3 remote agents (0 bytes):");
        await dashboard.stopRemoteSends();
        expect(dashboard.dialog?.type).not.toBe("multi-select");
        await turns();
        expect(calls.length).toBe(0);
        expect(header(dashboard)).not.toContain("sending to");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("shutdown during a local-only fan-out waits for the local send in flight and starts no other", async () => {
      const { dashboard, local } = setup();
      const others = ["agent-2", "agent-3"].map((id) => makeAgent(id, "/repos/local"));
      dashboard.onUpdate([local, ...others], [local, ...others].map((agent) => makeFlatAgent(agent)), []);
      expect(dashboard.agentTree.selectedAgent).toBe(local);
      const first = Promise.withResolvers<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>();
      const sent: string[] = [];
      setStagedSenderForTests(async (agent) => {
        sent.push(agent.id);
        return agent.id === local.id ? first.promise : { ok: true, exitCode: 0, stdout: "", stderr: "" };
      });
      const send = fanOut(dashboard, 2, "hold on");
      expect(send.target!.choice).toBe("local");
      await waitFor(() => sent.length === 1, { message: "the first local send" });
      const stopping = startStopping(dashboard);
      await turns();
      expect(stopping.resolved()).toBe(false);
      first.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      await stopping.done;
      expect(sent).toEqual([local.id]);
      expect(dashboard.notice).toBe("Sent to 1 agents (1 local, 0 remote), 2 cancelled");
      await turns();
      expect(sent).toEqual([local.id]);
    });

    test("quit returns at the 2 s bound while a fan-out's local send is held, and the next startup removes the staging it left", async () => {
      const { PeerService, defaultPeerServiceDeps } = await import("../peers/service");
      const owners = await import("../peers/transfer-owner");
      const { processStartEpochSecondsCtx } = await import("../agents");
      const root = await mkdtemp(join(tmpdir(), "dash-fanout-quit-"));
      setUserHome(root);
      const restoreTemp = useAttachmentTemp(root);
      processStartEpochSecondsCtx.set(() => 123);
      const create = owners.makeOutgoingDirectory;
      let staged = "";
      const make = spyOn(owners, "makeOutgoingDirectory").mockImplementation(async () => staged = await create(join(root, "staging")));
      const delivery = Promise.withResolvers<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>();
      // The next ib watch's peer service: its startup runs the real transfer recovery over the same root.
      const next = new PeerService({
        ...defaultPeerServiceDeps("local", () => {}, () => ({ agents: [], repos: [], coordinator: null, questions: [] }), () => {}, null, join(root, "staging")),
        readPeers: async () => [],
      });
      const copies = async () => (await readdir(root)).filter(name => name.startsWith("itsybitsy-attachments-"));
      try {
        await Bun.write(join(root, ".itsybitsy/machine-name"), "local");
        const file = join(root, "notes.txt");
        await Bun.write(file, "notes");
        const { dashboard, service, local } = setup();
        const calls = scriptSends(service);
        // A local send in flight cannot be aborted: held, it keeps the fan-out going past the bound.
        const sent: string[] = [];
        setStagedSenderForTests(async (agent) => { sent.push(agent.id); return delivery.promise; });
        selectByKey(dashboard, WORKER_KEY);
        const send = fanOut(dashboard, 1, `see ${file}`);
        expect(send.target!.choice).toBe("all");
        await waitFor(() => dashboard.dialog?.type === "multi-select", { message: "the picker" });
        dashboard.handleInput(" ");
        dashboard.handleInput("\r");
        await waitFor(() => calls.length === 1 && sent.length === 1, { message: "the first remote send and the local send" });
        const [copy] = await copies();
        expect(copy).toBeDefined();
        expect(await Bun.file(join(staged, "owner.json")).json()).toEqual({ pid: process.pid, start: 123 });

        const bounds: number[] = [];
        let expire = () => {};
        let returned = false;
        const quitting = dashboard.shutdownPeerTransfers({ shutdown: async () => {} }, (ms, fn) => {
          bounds.push(ms);
          expire = fn;
          return () => {};
        }).then(() => { returned = true; });
        await turns();
        // Stopped: the remote send in flight is aborted; the held local send keeps the quit waiting.
        expect(bounds).toEqual([2000]);
        expect(calls[0]!.signal.aborted).toBe(true);
        expect(returned).toBe(false);
        expire();
        await quitting;
        // No recipient started after the stop: Laptop B's two queued agents never did.
        expect({ remote: calls.length, local: sent }).toEqual({ remote: 1, local: [local.id] });
        // Its cleanup has not run: the staging this process owns and the local copy are both still there.
        expect(await Bun.file(join(staged, "owner.json")).json()).toEqual({ pid: process.pid, start: 123 });
        expect(await copies()).toEqual([copy!]);

        // The next startup, once the PID names a process with another start time (ib watch exited, the PID was reused).
        processStartEpochSecondsCtx.set(() => 124);
        await next.bootIfPaired();
        expect(await readdir(join(root, "staging", "outgoing"))).toEqual([]);
        // No sweep reads the local copy: it is left to OS cleanup.
        expect(await copies()).toEqual([copy!]);

        // Settle the held send. In this process the fan-out then ends, and it removes the copy no local agent accepted.
        delivery.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "" });
        await waitFor(() => dashboard.notice === "Sent to 0 agents (0 local, 0 remote), 1 failed, 3 cancelled", { message: "the fan-out's notice" });
        expect(await copies()).toEqual([]);
        expect(calls.length).toBe(1);
      } finally {
        delivery.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "" });
        await next.shutdown();
        make.mockRestore(); restoreTemp(); processStartEpochSecondsCtx.reset(); resetUserHome();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("incoming notices and overlapping completions leave each pending send visible", async () => {
    const { dashboard, service } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    dashboard.agentTree.selectSystemCoordinator();
    dashboard.syncSelectedAgent();
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    service.sendRemoteMessage.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    for (const key of [PEER_B + "/@system", WORKER_KEY]) {
      dashboard.focusManager.setFocus("agent-tree");
      selectByKey(dashboard, key);
      focusEditor(dashboard);
      dashboard.handleInput("hello");
      dashboard.inputField.submit();
    }
    await waitFor(() => service.sendRemoteMessage.mock.calls.length === 2);
    const content = () => stripAnsi(dashboard.render(WIDTH).join("\n"));
    dashboard.setNotice("Incoming peer message", "info");
    // The notice comes first, then each send; the one Esc cancels leads.
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toMatch(
      /^ib — Incoming peer message {2}· {2}sending to Laptop B\/abc-nick… {2}Esc: cancel {2}· {2}sending to Laptop B\/@system…/);
    expect(content().match(/sending to Laptop B\//g)).toHaveLength(2);
    first.resolve("first");
    await Bun.sleep(0);
    expect(content()).toContain("Sent to Laptop B/@system");
    expect(content()).not.toContain("sending to Laptop B/@system");
    expect(content()).toContain("sending to Laptop B/");
    second.reject(new Error("disconnected"));
    await Bun.sleep(0);
    expect(content()).toContain("disconnected");
    expect(content()).not.toContain("sending to Laptop B/");
  });

  test("remote m checks before confirming keep, x confirms retirement, P confirms pausing, and R resumes directly", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const run = spyOn(service, "runRemoteLifecycle").mockResolvedValue({ output: "Ready to merge" });
    dashboard.handleInput("m");
    await Bun.sleep(0);
    const merge = assertDialog(dashboard.dialog, "confirm");
    expect(merge.prompt).toContain("Ready to merge");
    expect(merge.focusedButton).toBe("cancel");
    expect(run.mock.calls).toEqual([[PEER_B, { id: "worker-abc", repo: "itsybitsy", action: "merge", checkOnly: true }]]);
    merge.checkbox!.checked = true;
    run.mockResolvedValueOnce({ output: "Nothing to merge: branch is current" });
    merge.onYes();
    await Bun.sleep(0);
    expect(run.mock.calls.at(-1)?.[1]).toMatchObject({ action: "merge", keep: true });
    expect(dashboard.notice).toBe(WORKER_KEY + ": Nothing to merge: branch is current");
    dashboard.handleInput("x");
    expect(assertDialog(dashboard.dialog, "confirm").focusedButton).toBe("cancel");
    dashboard.closeDialog();
    expect(run).toHaveBeenCalledTimes(2);
    const at = new Date();
    const before = renderAt(dashboard, at).map(stripAnsi);
    dashboard.handleInput("x");
    const pending = Promise.withResolvers<{ output: string }>();
    run.mockReturnValueOnce(pending.promise);
    assertDialog(dashboard.dialog, "confirm").onYes();
    // The pending command is a yellow alert in the header row, after the
    // notice, and leaves every other row in place.
    const rows = renderAt(dashboard, at);
    expect(rows[0]).toContain(`${YELLOW}retire ${WORKER_KEY}…`);
    expect(stripAnsi(rows[0]!)).toStartWith(`ib — ${WORKER_KEY}: Nothing to merge: branch is current  ·  retire ${WORKER_KEY}…`);
    expect(rows).toHaveLength(before.length);
    expect(rows.slice(1).map(stripAnsi)).toEqual(before.slice(1));
    pending.resolve({ output: "" });
    await Bun.sleep(0);
    expect(dashboard.notice).toContain("retired");
    dashboard.handleInput("P");
    const pause = assertDialog(dashboard.dialog, "confirm");
    expect(pause.prompt).toBe(`Pause agent ${WORKER_KEY}?`);
    expect(pause.focusedButton).toBe("cancel");
    dashboard.closeDialog();
    expect(run).toHaveBeenCalledTimes(3);
    dashboard.handleInput("P");
    run.mockResolvedValueOnce({ output: "" });
    assertDialog(dashboard.dialog, "confirm").onYes();
    await Bun.sleep(0);
    expect(run.mock.calls.at(-1)).toEqual([PEER_B, { id: "worker-abc", repo: "itsybitsy", action: "pause" }]);
    expect(dashboard.notice).toBe(`${WORKER_KEY} paused`);
    run.mockRejectedValueOnce(new Error("Agent is already running"));
    dashboard.handleInput("R");
    await Bun.sleep(0);
    expect(dashboard.dialog).toBeNull();
    expect(run.mock.calls.at(-1)?.[1]).toMatchObject({ action: "resume" });
    expect(dashboard.notice).toContain("Agent is already running");
  });

  test("b on a remote agent opens the local permission dialog, and the agent's machine makes each change", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const target = { repo: "itsybitsy", id: "worker-abc" };
    const read = Promise.withResolvers<RemotePermissionOutcome>();
    service.remotePermissions.mockImplementationOnce(() => read.promise);
    dashboard.handleInput("b");
    // The read is a pending command in the header alert until the peer answers.
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toContain(`permissions ${WORKER_KEY}…`);
    expect(dashboard.dialog).toBeNull();
    read.resolve({ canSpawnChildren: false });
    await waitFor(() => dashboard.dialog !== null, { message: "the permission dialog" });
    const dialog = assertDialog(dashboard.dialog, "add-permission");
    expect(dialog.prompt).toBe(`Add permission to ${WORKER_KEY}:`);
    expect(dialog.focused).toBe("input");
    expect(dialog.canSpawnChildren).toBe(false);
    expect(service.remotePermissions.mock.calls).toEqual([[PEER_B, target]]);
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain(`permissions ${WORKER_KEY}…`);

    service.remotePermissions.mockResolvedValueOnce({ canSpawnChildren: false });
    for (const ch of "Bash(git status:*)") dashboard.handleInput(ch);
    dashboard.handleInput("\r");
    expect(dashboard.dialog).toBeNull();
    await waitFor(() => dashboard.notice === `Added Bash(git status:*) to ${WORKER_KEY} allow list`, { message: "the added notice" });
    expect(service.remotePermissions.mock.calls.at(-1)).toEqual([PEER_B, { ...target, allow: "Bash(git status:*)" }]);

    // Tab to the toggle: it flips the capability the peer reported.
    service.remotePermissions.mockResolvedValueOnce({ canSpawnChildren: true });
    dashboard.handleInput("b");
    await waitFor(() => dashboard.dialog !== null, { message: "the permission dialog" });
    expect(assertDialog(dashboard.dialog, "add-permission").canSpawnChildren).toBe(true);
    service.remotePermissions.mockResolvedValueOnce({ canSpawnChildren: false });
    dashboard.handleInput("\t");
    dashboard.handleInput("\r");
    expect(dashboard.dialog).toBeNull();
    await waitFor(() => dashboard.notice === `Disabled sub-agent spawning for ${WORKER_KEY}`, { message: "the toggle notice" });
    expect(service.remotePermissions.mock.calls.at(-1)).toEqual([PEER_B, { ...target, canSpawnChildren: false }]);
  });

  test("b on a remote agent shows refusals, a failed notify and the caller denial as the local dialog does", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const open = async () => {
      service.remotePermissions.mockResolvedValueOnce({ canSpawnChildren: false });
      dashboard.handleInput("b");
      await waitFor(() => dashboard.dialog?.type === "add-permission", { message: "the permission dialog" });
      return assertDialog(dashboard.dialog, "add-permission");
    };
    // The peer's refusal is the local dialog's notice.
    let dialog = await open();
    service.remotePermissions.mockRejectedValueOnce(new Error("Already in allow list"));
    dialog.onSubmit("Read");
    await waitFor(() => dashboard.notice === "Already in allow list", { message: "the refusal" });
    dialog = await open();
    service.remotePermissions.mockResolvedValueOnce({ canSpawnChildren: true, notifyError: "No active tmux session" });
    dialog.onToggleSpawn();
    await waitFor(() => dashboard.notice === `Toggled spawn for ${WORKER_KEY}, but notify failed: No active tmux session`, { message: "the notify failure" });
    // An empty or invalid entry is handled here, as locally: nothing is sent.
    const sent = service.remotePermissions.mock.calls.length;
    (await open()).onSubmit("Bash(foo; rm -rf /)");
    expect(dashboard.notice).toBe("Invalid permission entry — disallowed characters");
    (await open()).onSubmit("  ");
    expect(dashboard.notice).toBe("Permission add cancelled");
    expect(service.remotePermissions.mock.calls.length).toBe(sent + 2);

    // A failed read opens no dialog, nor does one answered once another dialog
    // is open (it would replace it) or after the selection moved.
    service.remotePermissions.mockRejectedValueOnce(new Error("Laptop B is disconnected"));
    dashboard.handleInput("b");
    await waitFor(() => dashboard.notice === "Laptop B is disconnected", { message: "the read failure" });
    const covered = Promise.withResolvers<RemotePermissionOutcome>();
    service.remotePermissions.mockImplementationOnce(() => covered.promise);
    dashboard.handleInput("b");
    dashboard.handleInput("?");
    expect(dashboard.dialog?.type).toBe("help");
    covered.resolve({ canSpawnChildren: true });
    await Bun.sleep(0);
    expect(dashboard.dialog?.type).toBe("help");
    dashboard.closeDialog();
    const late = Promise.withResolvers<RemotePermissionOutcome>();
    service.remotePermissions.mockImplementationOnce(() => late.promise);
    dashboard.handleInput("b");
    dashboard.handleInput("j");
    late.resolve({ canSpawnChildren: true });
    await Bun.sleep(0);
    expect(dashboard.dialog).toBeNull();

    selectByKey(dashboard, WORKER_KEY);
    service.remoteStartDenial = "Remote starts are disabled inside tmux";
    const before = service.remotePermissions.mock.calls.length;
    dashboard.handleInput("b");
    await waitFor(() => dashboard.notice === "Remote permission changes are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux",
      { message: "the caller denial" });
    expect(service.remotePermissions.mock.calls.length).toBe(before);
    expect(dashboard.dialog).toBeNull();

    // A remote coordinator stays read-only.
    const row = dashboard.agentTree.selectedRemote!;
    expect(rowAllowsKey(dashboard, "b")).toBe(true);
    expect(row.kind === "remote-agent" && rowAllowsKey(dashboard, "b", remoteAgentHandle(dashboard, { ...row, remote: { ...row.remote, agentType: "repo-coordinator" } }))).toBe(false);
  });

  test("P on a remote agent its peer reports stopped is refused without asking the peer", () => {
    const { dashboard, service } = setup();
    const [b, ...rest] = links();
    service.set({ links: [{ ...b!, agents: b!.agents!.map(agent => agent.id === "worker-abc" ? { ...agent, state: "stopped" } : agent) }, ...rest] });
    selectByKey(dashboard, WORKER_KEY);
    const run = spyOn(service, "runRemoteLifecycle");
    dashboard.handleInput("P");
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).toBe("Can only pause running, waiting, or complete agents");
    expect(run).not.toHaveBeenCalled();
  });

  test("a remote merge whose push failed on the peer shows the failure in red", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const run = spyOn(service, "runRemoteLifecycle").mockResolvedValue({ output: "Ready to merge" });
    // git's whole error, as the peer sends it: later lines indented.
    const pushFailure = "origin: To /remotes/origin.git\n  ! [rejected] main -> main (fetch first)\n  hint: Updates were rejected";
    const report = `✗ ${pushFailure}\nWarning: merged, but the push of main failed. Run \`ib push itsybitsy\` on Laptop B to push it to every remote.`;
    const warnings = "Could not remove the agent directory";
    // The peer's replies (remote-lifecycle.ts): a closing merge's output is its
    // teardown warnings plus its merge report, with the warnings also apart.
    const cases = [
      { keep: false, reply: { output: `Closed agent: worker-abc\n${report}`, pushFailure } },
      { keep: false, reply: { output: `${warnings}\nClosed agent: worker-abc\n${report}`, pushFailure, warnings } },
      { keep: true, reply: { output: `Merged agent worker-abc into main (1 commit(s), agent kept running)\n${report}`, pushFailure } },
    ];
    for (const { keep, reply } of cases) {
      dashboard.handleInput("m");
      await Bun.sleep(0);
      const merge = assertDialog(dashboard.dialog, "confirm");
      merge.checkbox!.checked = keep;
      run.mockResolvedValueOnce(reply);
      merge.onYes();
      await Bun.sleep(0);
      expect(run.mock.calls.at(-1)?.[1]).toMatchObject({ action: "merge", keep });
      // The one-row notice drops git's `To <url>` and `hint:` lines.
      const notice = `${WORKER_KEY} merged · push failed: origin: ! [rejected] main -> main (fetch first)`;
      expect(dashboard.notice).toBe(notice);
      expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${notice}`);
      // As for a local merge, teardown warnings open the cleanup-warnings dialog.
      if (reply.warnings) {
        expect(assertDialog(dashboard.dialog, "cleanup-warnings").text).toBe(`${notice}\n\n${warnings}`);
        dashboard.closeDialog();
      } else {
        expect(dashboard.dialog).toBeNull();
      }
    }
    // Without a push failure the same merge is an info notice, as before.
    dashboard.handleInput("m");
    await Bun.sleep(0);
    run.mockResolvedValueOnce({ output: "" });
    assertDialog(dashboard.dialog, "confirm").onYes();
    await Bun.sleep(0);
    expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
    expect(dashboard.render(WIDTH)[0]).toContain(`${YELLOW}${WORKER_KEY} merged`);
  });

  describe("pull after a remote merge", () => {
    const LOCAL = "/local/itsybitsy";
    let gitCalls: string[][];
    /** The environment each fetch got. */
    let fetchEnvs: (Record<string, string | undefined> | undefined)[];
    /**
     * Each git subcommand's answer, or `<subcommand> <first arg>`'s (one
     * remote's fetch); `fetch` can wait on `fetchGate`.
     */
    let answers: Record<string, [number, string?, string?]>;
    let fetchGate: Promise<void> | null;
    beforeEach(() => {
      gitCalls = [];
      fetchEnvs = [];
      fetchGate = null;
      answers = {
        "show-ref": [0],
        remote: [0, `origin\t/remotes/origin.git (fetch)\norigin\t/remotes/origin.git (push)`],
        "symbolic-ref": [0, "main"],
        status: [0, ""],
        fetch: [0],
        // What git prints with merge.stat on: a diffstat after the merge.
        merge: [0, "Updating 1111111..2222222\nFast-forward\n src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)"],
      };
      pullSpawnCtx.set((cmd: string[], opts?: { env?: Record<string, string | undefined> }) => {
        gitCalls.push(cmd);
        if (cmd[3] === "fetch") fetchEnvs.push(opts?.env);
        const [code, stdout, stderr] = answers[`${cmd[3]} ${cmd[4]}`] ?? answers[cmd[3]!] ?? [1];
        const result = makeSpawnResult(code, stdout, stderr);
        return cmd[3] === "fetch" && fetchGate ? { ...result, exited: fetchGate.then(() => code) } : result;
      });
    });
    afterEach(() => pullSpawnCtx.reset());

    /** `m`, the merge-check, then Merge (with `keep`) answered by `reply`. */
    async function remoteMerge(dashboard: DashboardComponent, run: ReturnType<typeof spyOn>, reply: DashboardLifecycleOutcome, keep = false) {
      run.mockResolvedValueOnce({ output: "Ready to merge" });
      dashboard.handleInput("m");
      await Bun.sleep(0);
      const merge = assertDialog(dashboard.dialog, "confirm");
      merge.checkbox!.checked = keep;
      run.mockResolvedValueOnce(reply);
      merge.onYes();
      await dashboard.flushPendingActions();
    }

    const PUSHED = Promise.resolve({ status: "pushed" } as const);

    /** The --keep merge's stdout includes the receiving machine's pre-merge pull. */
    const KEEP_OUTPUT = `Merged agent worker-abc into main at ${"a".repeat(40)} (1 commit(s), agent kept running)\n` +
      "✓ origin: pulled main\n  Already up to date.";
    /** The one-row notice keeps only git's first detail line under a ✓ line; watch.log keeps it all. */
    const PULLED = `${WORKER_KEY} merged · ✓ origin: pulled main · Updating 1111111..2222222`;

    test("the merge completes before a delayed push result pulls only the matching local repo", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      // Registry names match ignoring case, as the tree unifies them.
      dashboard.repos = [{ name: "other-repo", path: "/local/other" }, { name: "ITSYBITSY", path: LOCAL }];
      const run = spyOn(service, "runRemoteLifecycle");
      const logDir = await mkdtemp(join(tmpdir(), "ib-pull-after-merge-"));
      setWatchLogPath(join(logDir, "watch.log"));
      try {
        const gate = Promise.withResolvers<void>();
        const pushed = Promise.withResolvers<MergePushResult>();
        fetchGate = gate.promise;
        await remoteMerge(dashboard, run, { output: "", backgroundPush: pushed.promise });
        expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
        expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain(`merge ${WORKER_KEY}…`);
        expect(gitCalls).toEqual([]);
        pushed.resolve({ status: "pushed" });
        await waitFor(() => gitCalls.some(cmd => cmd[3] === "fetch"), { message: "the pull's fetch" });
        expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toContain(`${WORKER_KEY} merged  ·  pull ITSYBITSY…`);
        const row = dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", "worker-abc")!;
        run.mockResolvedValueOnce({ output: "Ready again" });
        await expect(dashboard.runRemoteRowCommand(row, { action: "merge", checkOnly: true })).resolves.toBe("Ready again");
        gate.resolve();
        await waitFor(() => dashboard.notice !== `${WORKER_KEY} merged`, { message: "the pull's notice" });
        expect(dashboard.notice).toBe(PULLED);
        expect(dashboard.render(WIDTH)[0]).toContain(`${YELLOW}${PULLED}`);
        expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("pull ITSYBITSY…");
        expect(dashboard.dialog).toBeNull();
        // The remotes check, then ib pull's own calls (the checkout checked
        // again after the fetch).
        expect(gitCalls.filter(cmd => cmd[3] !== "config").map(cmd => cmd.slice(1, 4))).toEqual([
          ["-C", LOCAL, "remote"], ["-C", LOCAL, "show-ref"], ["-C", LOCAL, "remote"], ["-C", LOCAL, "symbolic-ref"],
          ["-C", LOCAL, "status"], ["-C", LOCAL, "fetch"], ["-C", LOCAL, "symbolic-ref"], ["-C", LOCAL, "merge"],
        ]);
        // The background environment reads core.sshCommand in the checkout,
        // unless the user's GIT_SSH_COMMAND already names the ssh to run.
        expect(gitCalls.filter(cmd => cmd[3] === "config")).toEqual(
          process.env.GIT_SSH_COMMAND?.trim() ? [] : [["git", "-C", LOCAL, "config", "--get", "core.sshCommand"]]);
        // No prompt can wait: ssh in batch mode (the config read found none
        // here), no terminal prompt, no askpass program, no credential manager sign-in.
        expect(fetchEnvs).toEqual([{ ...await batchGitEnv(process.env, async () => null), GIT_ASKPASS: "", GCM_INTERACTIVE: "false" }]);
        expect(fetchEnvs[0]!.GIT_TERMINAL_PROMPT).toBe("0");
        expect(await Bun.file(join(logDir, "watch.log")).text()).toMatch(new RegExp(
          `\\[peers\\] ib pull ${LOCAL} after ${WORKER_KEY} merged succeeded: ✓ origin: pulled main · Updating 1111111\\.\\.2222222 · Fast-forward · src/a\\.ts \\| 2 \\+- · 1 file changed, 1 insertion\\(\\+\\), 1 deletion\\(-\\)\\n$`));
      } finally {
        resetWatchLogPath();
        await rm(logDir, { recursive: true, force: true });
      }
      // A --keep merge that landed pulls too. Its notice and the pending
      // entry start from the short label, not the peer's long report
      // (KEEP_OUTPUT), so the pull's part shows.
      gitCalls = [];
      const keepGate = Promise.withResolvers<void>();
      fetchGate = keepGate.promise;
      await remoteMerge(dashboard, run, { output: KEEP_OUTPUT, backgroundPush: PUSHED }, true);
      await waitFor(() => gitCalls.some(cmd => cmd[3] === "fetch"), { message: "the --keep pull's fetch" });
      expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toStartWith(`ib — ${WORKER_KEY} merged  ·  pull ITSYBITSY…`);
      keepGate.resolve();
      fetchGate = null;
      await waitFor(() => dashboard.notice === PULLED, { message: "the --keep pull's notice" });
      expect(dashboard.dialog).toBeNull();
      // A successful push can still produce an up-to-date pull.
      answers.merge = [0, "Already up to date."];
      await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
      await waitFor(() => dashboard.notice === `${WORKER_KEY} merged · ✓ origin: pulled main · Already up to date.`, { message: "the up-to-date notice" });
    });

    test("shows cleanup warnings at merge completion and a delayed push failure separately", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const run = spyOn(service, "runRemoteLifecycle");
      const pushed = Promise.withResolvers<MergePushResult>();
      const warnings = "Could not remove the agent directory";
      await remoteMerge(dashboard, run, { output: warnings, warnings, backgroundPush: pushed.promise });
      const dialog = assertDialog(dashboard.dialog, "cleanup-warnings");
      expect(dialog.text).toBe(`${WORKER_KEY} merged\n\n${warnings}`);
      expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
      expect(gitCalls).toEqual([]);
      pushed.resolve({ status: "failed", failure: "origin: ! [rejected] main -> main (fetch first)" });
      const failed = `${WORKER_KEY} merged · push failed: origin: ! [rejected] main -> main (fetch first)`;
      await waitFor(() => dashboard.notice === failed, { message: "the push failure notice" });
      expect(dashboard.dialog).toBe(dialog);
      expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${failed}`);
      expect(dashboard.errors[0]).toContain(`${failed} Run \`ib push itsybitsy\` on Laptop B to push it to every remote.`);
      expect(gitCalls).toEqual([]);
    });

    test("shows cleanup warnings with a bare merge reply and no push", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const warnings = "Could not remove the agent directory";
      await remoteMerge(dashboard, spyOn(service, "runRemoteLifecycle"), { output: warnings });
      expect(assertDialog(dashboard.dialog, "cleanup-warnings").text).toBe(`${WORKER_KEY} merged\n\n${warnings}`);
      expect(gitCalls).toEqual([]);
    });

    test("keeps a reported cleanup error visible and pulls the landed merge on confirmed push", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const pushed = Promise.withResolvers<MergePushResult>();
      const cleanupError = "Merge completed, but sealed-record cleanup failed";
      const failed = `${WORKER_KEY} merged · cleanup failed: ${cleanupError}`;
      await remoteMerge(dashboard, spyOn(service, "runRemoteLifecycle"), { output: "", cleanupError, backgroundPush: pushed.promise });
      expect(dashboard.notice).toBe(failed);
      expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${failed}`);
      expect(gitCalls).toEqual([]);
      pushed.resolve({ status: "pushed" });
      await waitFor(() => dashboard.notice === PULLED, { message: "the landed merge's pull" });
      expect(dashboard.errors[0]).toContain(failed);
    });

    test("out-of-order late push errors retain both agents and their recovery details", async () => {
      const { dashboard, service } = setup();
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const worker = dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", "worker-abc")!;
      const manager = dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", "manager-def")!;
      const first = Promise.withResolvers<DashboardMergePushResult>();
      const second = Promise.withResolvers<DashboardMergePushResult>();
      spyOn(service, "runRemoteLifecycle")
        .mockResolvedValueOnce({ output: "", backgroundPush: first.promise })
        .mockResolvedValueOnce({ output: "", backgroundPush: second.promise });
      await Promise.all([dashboard.runRemoteRowCommand(worker, { action: "merge" }), dashboard.runRemoteRowCommand(manager, { action: "merge" })]);
      const managerNotice = "Laptop B/itsybitsy/manager-def merged · push result unavailable";
      second.resolve({ status: "unavailable" });
      await waitFor(() => dashboard.notice === managerNotice);
      const workerNotice = `${WORKER_KEY} merged · push failed: origin: rejected`;
      first.resolve({ status: "failed", failure: "origin: rejected" });
      await waitFor(() => dashboard.notice === workerNotice);
      expect(dashboard.errors).toEqual([
        expect.stringContaining(`${managerNotice}. Check Laptop B for the push result.`),
        expect.stringContaining(`${workerNotice} Run \`ib push itsybitsy\` on Laptop B to push it to every remote.`),
      ]);
      expect(gitCalls).toEqual([]);
    });

    test("a failed pull leaves the merge done and turns its notice into an alert", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const run = spyOn(service, "runRemoteLifecycle");
      answers.status = [0, " M src/index.ts"];
      await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
      const notice = `${WORKER_KEY} merged · pull failed: Uncommitted changes in ${LOCAL}; commit or stash them before pulling`;
      await waitFor(() => dashboard.notice === notice, { message: "the failed pull's notice" });
      expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${notice}`);
      expect(gitCalls.some(cmd => cmd[3] === "fetch")).toBe(false);
      // Two remotes (`git remote -v` sorts them), the second one's fetch
      // failing, after a --keep merge too: the ✗ entry comes first and the
      // working remote shows its status line alone, so the reason is in view
      // at the narrowest layout, with the Collector light ib watch always shows.
      answers.status = [0, ""];
      answers.remote = [0, "origin\t/remotes/origin.git (fetch)\norigin\t/remotes/origin.git (push)\n" +
        "upstream\t/remotes/upstream.git (fetch)\nupstream\t/remotes/upstream.git (push)"];
      // ssh ends its error lines with \r\n: a plain line end, not a line to erase.
      answers["fetch upstream"] = [128, "", "ssh: Could not resolve hostname git.invalid: nodename nor servname provided, or not known\r\nfatal: Could not read from remote repository."];
      await remoteMerge(dashboard, run, { output: KEEP_OUTPUT, backgroundPush: PUSHED }, true);
      const fetchFailed = `${WORKER_KEY} merged · pull failed: ✗ upstream: ssh: Could not resolve hostname git.invalid: nodename nor servname provided, or not known · fatal: Could not read from remote repository. · ✓ origin: pulled main`;
      await waitFor(() => dashboard.notice === fetchFailed, { message: "the failed fetch's notice" });
      dashboard.setCollectorStatus(collectorHealth("grey"));
      expect(dashboard.render(MIN_TERMINAL_WIDTH)[0]).toContain(`${RED}${WORKER_KEY} merged · pull failed: ✗ upstream: ssh: Could not resolve hostname`);
      // A pull that throws is a failed pull too.
      pullSpawnCtx.set(() => { throw new Error("git: not found"); });
      await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
      const threw = `${WORKER_KEY} merged · pull failed: git: not found`;
      await waitFor(() => dashboard.notice === threw, { message: "the thrown pull's notice" });
      expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${threw}`);
    });

    test("a pull that rebases shows its status line, and git's progress carriage returns stay out", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      const run = spyOn(service, "runRemoteLifecycle");
      // This machine's main has a commit origin lacks: --ff-only fails, the
      // rebase runs, and git prints its progress with \r even on a pipe.
      answers.merge = [1, "", "fatal: Not possible to fast-forward, aborting."];
      answers["rev-list"] = [0, "1"];
      answers.rebase = [0, "", "Rebasing (1/2)\rRebasing (2/2)\rSuccessfully rebased and updated refs/heads/main."];
      const logDir = await mkdtemp(join(tmpdir(), "ib-pull-after-merge-"));
      setWatchLogPath(join(logDir, "watch.log"));
      try {
        await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
        const notice = `${WORKER_KEY} merged · ✓ origin: rebased main onto origin/main`;
        await waitFor(() => dashboard.notice === notice, { message: "the rebase pull's notice" });
        expect(dashboard.render(WIDTH)[0]).not.toContain("\r");
        const log = await Bun.file(join(logDir, "watch.log")).text();
        expect(log).not.toContain("\r");
        expect(log).toContain(`[peers] ib pull ${LOCAL} after ${WORKER_KEY} merged succeeded: ✓ origin: rebased main onto origin/main · Successfully rebased and updated refs/heads/main.\n`);
      } finally {
        resetWatchLogPath();
        await rm(logDir, { recursive: true, force: true });
      }
    });

    test("no pull without a merge that landed, a push that worked, or a repo of that name here", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const run = spyOn(service, "runRemoteLifecycle");
      // No local repo of that name.
      dashboard.repos = [{ name: "other-repo", path: "/local/other-repo" }];
      await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
      await Bun.sleep(0);
      expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
      dashboard.repos = [{ name: "itsybitsy", path: LOCAL }];
      // A bare successful reply when the peer skips pushing.
      await remoteMerge(dashboard, run, { output: "" });
      expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
      // A --keep merge with nothing to merge.
      await remoteMerge(dashboard, run, { output: "Nothing to merge: branch is current" }, true);
      await waitFor(() => dashboard.notice === `${WORKER_KEY}: Nothing to merge: branch is current`, { message: "the nothing-to-merge notice" });
      // The peer's push failed (on at least one remote).
      await remoteMerge(dashboard, run, { output: "Closed agent: worker-abc", pushFailure: "origin: ! [rejected] main -> main (fetch first)" });
      await waitFor(() => dashboard.notice?.includes("push failed") === true, { message: "the push failure notice" });
      // Another lifecycle command.
      dashboard.handleInput("x");
      run.mockResolvedValueOnce({ output: "" });
      assertDialog(dashboard.dialog, "confirm").onYes();
      await waitFor(() => dashboard.notice === `${WORKER_KEY} retired`, { message: "the retire notice" });
      await Bun.sleep(0);
      expect(gitCalls).toEqual([]);
      // A repo here with no remotes: the remotes check only, and the merge notice stays.
      answers.remote = [0, ""];
      await remoteMerge(dashboard, run, { output: "", backgroundPush: PUSHED });
      await waitFor(() => gitCalls.length === 1, { message: "the remotes check" });
      await Bun.sleep(0);
      expect(gitCalls.map(cmd => cmd.slice(1, 4))).toEqual([["-C", LOCAL, "remote"]]);
      expect(dashboard.notice).toBe(`${WORKER_KEY} merged`);
      expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("pull itsybitsy…");
    });
  });

  test("on the machine that ran a peer's merge, a failed push is a red notice too", () => {
    const { dashboard } = setup();
    const failed = "Laptop B merged worker in itsybitsy · push failed: origin: ! [rejected] main -> main (fetch first)";
    dashboard.remoteAgentStarted(failed, "error");
    expect(dashboard.render(WIDTH)[0]).toContain(`${RED}${failed}`);
    dashboard.remoteAgentStarted("Laptop B retired worker in itsybitsy");
    expect(dashboard.render(WIDTH)[0]).toContain(`${YELLOW}Laptop B retired worker in itsybitsy`);
  });

  test("o opens only a remote agent diff, requiring the tool, human caller and local registration", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    dashboard.diffTool = undefined;
    dashboard.handleInput("o");
    expect(dashboard.notice).toContain("No diff tool configured");
    dashboard.diffTool = "diff-tool";
    service.remoteStartDenial = "Human caller required";
    dashboard.handleInput("o");
    expect(dashboard.notice).toBe("Human caller required");
    service.remoteStartDenial = null;
    dashboard.handleInput("o");
    expect(dashboard.notice).toBe("Open diff needs itsybitsy on this machine");
    expect(service.fetchAgentDiff).not.toHaveBeenCalled();
    dashboard.repos = [{ name: "ITSYBITSY", path: "/local/app" }];
    dashboard.handleInput("o");
    await waitFor(() => dashboard.notice === "No changes to show — diff is empty");
    expect(service.fetchAgentDiff.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc", "main"]]);
    selectByKey(dashboard, repoKey("other-repo"));
    expect(dashboard.refuseKey("o")).toBe(true);
  });

  test("remote o passes the merge base to the tool and retains its fresh checkout after the launcher exits", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const root = await mkdtemp(join(tmpdir(), "remote-tool-"));
    const staging = join(root, "staging");
    const stage = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(staging);
    try {
      const repo = join(root, "local");
      await mkdir(repo);
      await Bun.$`git init -qb main`.cwd(repo).quiet();
      await Bun.write(join(repo, "tracked"), "before\n");
      await Bun.$`git add tracked`.cwd(repo).quiet();
      await Bun.$`git -c user.name=test -c user.email=test@example.org commit -qm base`.cwd(repo).quiet();
      const base = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();
      await Bun.write(join(repo, "tracked"), "after\n");
      const patch = (await Bun.$`git diff --binary HEAD`.cwd(repo).quiet()).stdout;
      await Bun.$`git restore tracked`.cwd(repo).quiet();
      service.fetchAgentDiff.mockResolvedValue({ base, patch, manager: null });
      dashboard.repos = [{ name: "itsybitsy", path: repo }];
      const tool = join(root, "tool");
      await writeFile(tool, '#!/bin/bash\nprintf "%s\\n" "$1" > ../launched\n', { mode: 0o700 });
      dashboard.diffTool = tool;
      dashboard.handleInput("o");
      await waitFor(() => dashboard.notice === `Opened diff vs merge-base on Laptop B in ${tool}` && !agentActions.getDiffToolLaunching());
      const [name] = await readdir(join(staging, "diffs"));
      const dir = join(staging, "diffs", name!);
      await waitFor(() => agentActions.getActiveDiffProc() === null);
      await sweepDiffCopies(staging);
      expect((await Bun.file(join(dir, "launched")).text()).trim()).toBe(base);
      expect(await Bun.file(join(dir, "repo/tracked")).text()).toBe("after\n");
      expect(await Bun.file(join(repo, "tracked")).text()).toBe("before\n");
    } finally {
      const active = agentActions.getActiveDiffProc();
      agentActions.killActiveDiffProc();
      await active?.proc.exited;
      stage.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("remote o when this machine's repo lacks the merge base", () => {
    const git = (cwd: string, ...args: string[]) =>
      Bun.$`git -c user.name=test -c user.email=test@example.org -c commit.gpgsign=false ${args}`.cwd(cwd).quiet();
    const head = async (cwd: string) => (await git(cwd, "rev-parse", "HEAD")).text().trim();
    let root: string;
    let stage: ReturnType<typeof spyOn>;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "remote-pull-"));
      stage = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(join(root, "staging"));
      // ib pull's git runs for real, in this test's repos only.
      pullSpawnCtx.set(Bun.spawn as SpawnFn);
    });
    afterEach(async () => {
      const active = agentActions.getActiveDiffProc();
      agentActions.killActiveDiffProc();
      await active?.proc.exited;
      agentActions.resetDiffToolsStopped();
      pullSpawnCtx.reset();
      stage.mockRestore();
      await rm(root, { recursive: true, force: true });
    });

    /**
     * `origin.git`, and `local`, this machine's clone of it, at its first
     * commit. The agent's machine, cloned from it too, adds a second commit,
     * pushed to origin when `pushed`: that commit is the merge base it sends,
     * with the patch of an edit on top of it.
     */
    async function scenario(pushed: boolean) {
      const seed = join(root, "seed");
      await mkdir(seed);
      await git(seed, "init", "-qb", "main");
      await Bun.write(join(seed, "tracked"), "first\n");
      await git(seed, "add", "tracked");
      await git(seed, "commit", "-qm", "first");
      const origin = join(root, "origin.git");
      const local = join(root, "local");
      const agentMachine = join(root, "agent-machine");
      await git(root, "clone", "-q", "--bare", seed, origin);
      await git(root, "clone", "-q", origin, local);
      await git(root, "clone", "-q", origin, agentMachine);
      await Bun.write(join(agentMachine, "tracked"), "second\n");
      await git(agentMachine, "commit", "-qam", "second");
      if (pushed) await git(agentMachine, "push", "-q", "origin", "main");
      const base = await head(agentMachine);
      // What its manager's branch tip has on top of the base, for O.
      await Bun.write(join(agentMachine, "tracked"), "the manager's tip\n");
      const managerPatch = (await git(agentMachine, "diff", "--binary", "HEAD")).stdout;
      await Bun.write(join(agentMachine, "tracked"), "the agent's edit\n");
      const patch = (await git(agentMachine, "diff", "--binary", "HEAD")).stdout;
      return { local, base, patch, managerPatch, first: await head(local) };
    }

    /**
     * `setup()` with WORKER_KEY selected, `local` registered as itsybitsy
     * (with `extra` repos too), the peer's reply scripted, and a tool that
     * records its argument.
     */
    async function ready(local: string, base: string, patch: Buffer, extra: RepoEntry[] = []) {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      service.fetchAgentDiff.mockResolvedValue({ base, patch, manager: null });
      dashboard.repos = [{ name: "itsybitsy", path: local }, ...extra];
      const tool = join(root, "tool");
      await writeFile(tool, '#!/bin/bash\nprintf "%s\\n" "$1" > ../launched\n', { mode: 0o700 });
      dashboard.diffTool = tool;
      return { dashboard, service, tool };
    }

    /** Press `o` and wait for its notice once the launch is over. */
    async function pressO(dashboard: DashboardComponent): Promise<string | null> {
      dashboard.handleInput("o");
      await waitFor(() => !agentActions.getDiffToolLaunching(), { message: "o's launch to end" });
      return dashboard.notice;
    }

    test("pulls the repo, with `pulling <repo>…` in yellow in the header, then opens the tool on the pulled base from the same reply", async () => {
      const { local, base, patch } = await scenario(true);
      const { dashboard, service, tool } = await ready(local, base, patch);
      // Hold the pull, to see the header while it runs.
      const gate = Promise.withResolvers<void>();
      const realPull = ibCommands.pullRepo;
      const pull = spyOn(ibCommands, "pullRepo").mockImplementation(async (...args) => {
        await gate.promise;
        return realPull(...args);
      });
      // An older notice too long for the header's row, and a transfer in flight.
      dashboard.setNotice(`Laptop B/itsybitsy/worker-abc merged · ${"✓ origin: pulled main · Already up to date. · ".repeat(4)}`, "info");
      service.set({ incoming: [{ id: "first", label: "Laptop B → worker-abc", bytes: 12_345_678, total: 98_765_432 }] });
      try {
        dashboard.handleInput("o");
        await waitFor(() => pull.mock.calls.length === 1, { message: "the pull" });
        expect(pull.mock.calls).toEqual([[local, false, { background: true }]]);
        // Listed first, so neither pushes it past the header's cut at the narrowest layout.
        const header = dashboard.render(MIN_TERMINAL_WIDTH)[0]!;
        expect(header).toContain(`${YELLOW}pulling itsybitsy…`);
        expect(stripAnsi(header)).toStartWith("ib — pulling itsybitsy…  ·  Laptop B/itsybitsy/worker-abc merged · ");
        // One o at a time, as before.
        dashboard.handleInput("o");
        expect(dashboard.notice).toBe("Diff tool is already launching");
      } finally {
        gate.resolve();
        // Restored even when the wait fails: the next test would wrap a spy left here around itself, and never end.
        try {
          await waitFor(() => !agentActions.getDiffToolLaunching(), { message: "o's launch to end" });
        } finally { pull.mockRestore(); }
      }
      expect(dashboard.notice).toBe(`Opened diff vs merge-base on Laptop B in ${tool}`);
      expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("pulling itsybitsy…");
      // The copy came from the first reply: the peer was asked once.
      expect(service.fetchAgentDiff).toHaveBeenCalledTimes(1);
      expect(await head(local)).toBe(base);
      await waitFor(() => agentActions.getActiveDiffProc() === null);
      const diffs = await readdir(join(root, "staging", "diffs"));
      expect(diffs).toHaveLength(1);
      const dir = join(root, "staging", "diffs", diffs[0]!);
      expect((await Bun.file(join(dir, "launched")).text()).trim()).toBe(base);
      expect(await Bun.file(join(dir, "repo/tracked")).text()).toBe("the agent's edit\n");
    });

    test("a quit while the pull runs opens no tool when the copy gets ready", async () => {
      const { local, base, patch } = await scenario(true);
      const { dashboard } = await ready(local, base, patch);
      const gate = Promise.withResolvers<void>();
      const realPull = ibCommands.pullRepo;
      const pull = spyOn(ibCommands, "pullRepo").mockImplementation(async (...args) => {
        await gate.promise;
        return realPull(...args);
      });
      try {
        dashboard.handleInput("o");
        await waitFor(() => pull.mock.calls.length === 1, { message: "the pull" });
        // What the dashboard's quit does first.
        agentActions.stopDiffTools();
      } finally {
        gate.resolve();
        // Restored even when the wait fails: the next test would wrap a spy left here around itself, and never end.
        try {
          await waitFor(() => !agentActions.getDiffToolLaunching(), { message: "o's launch to end" });
        } finally { pull.mockRestore(); }
      }
      expect(await head(local)).toBe(base);
      expect(agentActions.getActiveDiffProc()).toBeNull();
      expect(dashboard.notice).not.toStartWith("Opened diff");
      const diffs = await readdir(join(root, "staging", "diffs"));
      expect(diffs).toHaveLength(1);
      expect(await Bun.file(join(root, "staging", "diffs", diffs[0]!, "launched")).exists()).toBe(false);
    });

    // startDashboard only runs in a real `ib watch`, so its quit is checked in
    // the source, as orphan-scan-timer.test.ts does. stopBackgroundPulls
    // itself is tested in pull-repo.test.ts.
    test("ib watch's quit stops diff launches and automatic pulls, and waits for them before it releases the coordinator and exits", async () => {
      const source = await Bun.file(join(import.meta.dir, "dashboard.ts")).text();
      const body = source.slice(source.indexOf("async function startDashboard("));
      const quit = body.slice(body.indexOf("const quitDashboard = "), body.indexOf("process.on(BOUNCE_SIGNAL"));
      expect(quit).toContain("agentActions.stopDiffTools();");
      expect(quit).not.toContain("killActiveDiffProc");
      expect(quit).toContain("const stopPulls = stopBackgroundPulls();");
      // In the Promise.all whose .then releases the coordinator and whose .finally exits.
      const awaited = quit.slice(quit.indexOf("Promise.all(["), quit.indexOf("]).then(() => {"));
      expect(awaited).toContain("stopPulls.catch(");
      const after = quit.slice(quit.indexOf("]).then(() => {"));
      expect(after).toContain("releaseSystemCoordinator(");
      // The exit is the body of the chain's .finally callback…
      expect(after).toMatch(/\}\)\.finally\(\(\) => \{\s*process\.exit\(0\);\s*\}\);/);
      // …and the quit's only one (comments aside).
      const code = quit.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
      expect(code.match(/process\.exit\(/g)).toHaveLength(1);
    });

    test("a pull that does not bring the base says it pulled, and to push it from the agent's machine; the errors list has it whole", async () => {
      const { local, base, patch, first } = await scenario(false);
      const { dashboard } = await ready(local, base, patch);
      const pull = spyOn(ibCommands, "pullRepo");
      const notice = `Pulled itsybitsy but still missing ${base.slice(0, 10)} from Laptop B — push it from Laptop B`;
      try {
        expect(await pressO(dashboard)).toBe(notice);
        expect(pull).toHaveBeenCalledTimes(1);
      } finally { pull.mockRestore(); }
      // Whole, in red, at the narrowest layout.
      expect(dashboard.render(MIN_TERMINAL_WIDTH)[0]).toContain(`${RED}${notice}`);
      expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("pulling itsybitsy…");
      expect(dashboard.rightPane.errors.map(stripAnsi)).toEqual([expect.stringMatching(new RegExp(
        `\\] Pulled itsybitsy, but commit ${base} from Laptop B is still not in your copy — push it from Laptop B first$`))]);
      expect(await head(local)).toBe(first);
      // Both copies were removed.
      expect(await readdir(join(root, "staging", "diffs"))).toEqual([]);
    });

    test("a failed pull puts its reason first, and the errors list keeps the refusal whole", async () => {
      const { local, base, patch, first } = await scenario(true);
      const { dashboard } = await ready(local, base, patch);
      await Bun.write(join(local, "tracked"), "uncommitted\n");
      const reason = `Uncommitted changes in ${local}; commit or stash them before pulling`;
      expect(await pressO(dashboard)).toBe(`Pull of itsybitsy failed: ${reason} · still missing ${base.slice(0, 10)} from Laptop B`);
      expect(dashboard.render(MIN_TERMINAL_WIDTH)[0]).toContain(`${RED}Pull of itsybitsy failed: Uncommitted changes in `);
      expect(dashboard.rightPane.errors.map(stripAnsi)).toEqual([expect.stringContaining(
        `] Fetch or pull itsybitsy first: commit ${base} from Laptop B is not in your copy · pull failed: ${reason}`)]);
      expect(await head(local)).toBe(first);
      expect(await Bun.file(join(local, "tracked")).text()).toBe("uncommitted\n");
    });

    test("O: a pull whose fetch brings the base before its rebase aborts still opens the tool, from the one reply", async () => {
      const { local, base, patch, managerPatch, first } = await scenario(true);
      // A local commit that conflicts with the agent machine's: the pull fetches, then its rebase aborts.
      await Bun.write(join(local, "tracked"), "a local change\n");
      await git(local, "commit", "-qam", "local");
      const mine = await head(local);
      const { dashboard, service, tool } = await ready(local, base, patch);
      service.fetchAgentDiff.mockResolvedValue({ base, patch, manager: { ref: "agent/manager-def", patch: managerPatch } });
      const pull = spyOn(ibCommands, "pullRepo");
      try {
        dashboard.handleInput("O");
        await waitFor(() => !agentActions.getDiffToolLaunching(), { message: "O's launch to end" });
        expect(pull).toHaveBeenCalledTimes(1);
        expect((await (pull.mock.results[0]!.value as ReturnType<typeof ibCommands.pullRepo>)).ok).toBe(false);
      } finally { pull.mockRestore(); }
      expect(dashboard.notice).toBe(`Opened diff vs agent/manager-def in ${tool}`);
      expect(service.fetchAgentDiff).toHaveBeenCalledTimes(1);
      expect(dashboard.rightPane.errors).toEqual([]);
      // main kept its own commit (the rebase was aborted), and the fetch brought the base.
      expect(await head(local)).toBe(mine);
      expect(mine).not.toBe(first);
      await git(local, "cat-file", "-e", `${base}^{commit}`);
      await waitFor(() => agentActions.getActiveDiffProc() === null);
      const [name] = await readdir(join(root, "staging", "diffs"));
      const dir = join(root, "staging", "diffs", name!);
      expect((await Bun.file(join(dir, "launched")).text()).trim()).toBe("agent/manager-def");
      expect(await Bun.file(join(dir, "repo/tracked")).text()).toBe("the agent's edit\n");
      expect((await git(join(dir, "repo"), "show", "agent/manager-def:tracked")).text()).toBe("the manager's tip\n");
    });

    test("waits for a pull already running in the repo (a peer merge's), and never runs beside it", async () => {
      const { local, base, patch } = await scenario(true);
      const { dashboard, tool } = await ready(local, base, patch);
      const gate = Promise.withResolvers<void>();
      const realPull = ibCommands.pullRepo;
      let started = 0;
      let running = 0;
      let most = 0;
      const pull = spyOn(ibCommands, "pullRepo").mockImplementation(async (...args) => {
        const first = ++started === 1;
        most = Math.max(most, ++running);
        try {
          if (first) await gate.promise;
          return await realPull(...args);
        } finally { running--; }
      });
      const asked = spyOn(dashboard, "pullForRemoteDiff");
      let merged: Promise<void> | undefined;
      try {
        merged = (dashboard as unknown as { pullAfterRemoteMerge(label: string, repo: string): Promise<void> })
          .pullAfterRemoteMerge(WORKER_KEY, "itsybitsy");
        await waitFor(() => started === 1, { message: "the merge's pull" });
        dashboard.handleInput("o");
        await waitFor(() => asked.mock.calls.length === 1, { message: "o's pull request" });
        await Bun.sleep(20);
        // o's pull waits its turn: the merge's entry shows, o's does not yet.
        expect(started).toBe(1);
        const waiting = stripAnsi(dashboard.render(WIDTH)[0]!);
        expect(waiting).toContain("pull itsybitsy…");
        expect(waiting).not.toContain("pulling itsybitsy…");
      } finally {
        // Both pulls and the launch end before the spies go and the repos are removed.
        gate.resolve();
        try {
          await merged;
          await waitFor(() => !agentActions.getDiffToolLaunching(), { message: "o's launch to end" });
        } finally {
          asked.mockRestore();
          pull.mockRestore();
        }
      }
      expect(started).toBe(2);
      expect(most).toBe(1);
      expect(dashboard.notice).toBe(`Opened diff vs merge-base on Laptop B in ${tool}`);
    });

    test("the pull keeps the checkout's own core.sshCommand, in batch mode, and asks no askpass program or credential manager", async () => {
      const { local, base, patch } = await scenario(true);
      // A per-checkout key, as for a second GitHub account.
      await git(local, "config", "core.sshCommand", "ssh -i ~/.ssh/work_key");
      const { dashboard, tool } = await ready(local, base, patch);
      const fetchEnvs: (Record<string, string | undefined> | undefined)[] = [];
      const spawn = Bun.spawn as SpawnFn;
      pullSpawnCtx.set((cmd, opts) => {
        if (cmd[3] === "fetch") fetchEnvs.push(opts?.env);
        return spawn(cmd, opts);
      });
      // The user's own GIT_SSH_COMMAND would win over the checkout's setting.
      const userSsh = process.env.GIT_SSH_COMMAND;
      delete process.env.GIT_SSH_COMMAND;
      try {
        expect(await pressO(dashboard)).toBe(`Opened diff vs merge-base on Laptop B in ${tool}`);
      } finally {
        if (userSsh !== undefined) process.env.GIT_SSH_COMMAND = userSsh;
      }
      expect(fetchEnvs).toHaveLength(1);
      expect(fetchEnvs[0]).toMatchObject({
        GIT_SSH_COMMAND: "ssh -i ~/.ssh/work_key -o BatchMode=yes",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        GCM_INTERACTIVE: "false",
      });
    });

    test("without a remote to pull from, or with the name registered twice here, the refusal stands and nothing is pulled", async () => {
      const { local, base, patch } = await scenario(true);
      const refusal = `Fetch or pull itsybitsy first: commit ${base} from Laptop B is not in your copy`;
      // A legacy registry can hold the same name twice, ignoring case: which checkout to pull is unclear.
      const twice = await ready(local, base, patch, [{ name: "ITSYBITSY", path: join(root, "agent-machine") }]);
      const pull = spyOn(ibCommands, "pullRepo");
      try {
        expect(await pressO(twice.dashboard)).toBe(refusal);
        await git(local, "remote", "remove", "origin");
        const { dashboard } = await ready(local, base, patch);
        expect(await pressO(dashboard)).toBe(refusal);
        expect(pull).not.toHaveBeenCalled();
        expect(dashboard.rightPane.errors).toEqual([]);
      } finally { pull.mockRestore(); }
    });
  });

  test("O asks for the manager base under o's checks, and shows the agent machine's refusal or busy reply as its notice", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    dashboard.diffTool = undefined;
    dashboard.handleInput("O");
    expect(dashboard.notice).toContain("No diff tool configured");
    dashboard.diffTool = "diff-tool";
    service.remoteStartDenial = "Human caller required";
    dashboard.handleInput("O");
    expect(dashboard.notice).toBe("Human caller required");
    service.remoteStartDenial = null;
    dashboard.handleInput("O");
    expect(dashboard.notice).toBe("Open diff needs itsybitsy on this machine");
    expect(service.fetchAgentDiff).not.toHaveBeenCalled();
    dashboard.repos = [{ name: "ITSYBITSY", path: "/local/app" }];
    service.fetchAgentDiff.mockRejectedValueOnce(new PeerErrorReply("Manager branch agent/manager-def not found — manager may have been merged or retired"));
    dashboard.handleInput("O");
    await waitFor(() => dashboard.notice === "Manager branch agent/manager-def not found — manager may have been merged or retired" && !agentActions.getDiffToolLaunching());
    service.fetchAgentDiff.mockRejectedValueOnce(new PeerBusyReply("busy, try again"));
    dashboard.handleInput("O");
    await waitFor(() => dashboard.notice === "busy, try again" && !agentActions.getDiffToolLaunching());
    expect(service.fetchAgentDiff.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc", "manager"], [PEER_B, "itsybitsy", "worker-abc", "manager"]]);
    selectByKey(dashboard, repoKey("other-repo"));
    expect(dashboard.refuseKey("O")).toBe(true);
  });

  test("remote O passes the manager's branch to the tool, in a fresh checkout that has the agent machine's tip", async () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const root = await mkdtemp(join(tmpdir(), "remote-tool-"));
    const staging = join(root, "staging");
    const stage = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(staging);
    try {
      const repo = join(root, "local");
      await mkdir(repo);
      await Bun.$`git init -qb main`.cwd(repo).quiet();
      await Bun.write(join(repo, "tracked"), "before\n");
      await Bun.$`git add tracked`.cwd(repo).quiet();
      await Bun.$`git -c user.name=test -c user.email=test@example.org commit -qm base`.cwd(repo).quiet();
      const base = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();
      // What the agent's machine sends: the patches from the merge base to its manager's tip and to its worktree.
      await Bun.write(join(repo, "tracked"), "the manager's tip\n");
      const managerPatch = (await Bun.$`git diff --binary HEAD`.cwd(repo).quiet()).stdout;
      await Bun.write(join(repo, "tracked"), "the worker's edit\n");
      const patch = (await Bun.$`git diff --binary HEAD`.cwd(repo).quiet()).stdout;
      await Bun.$`git restore tracked`.cwd(repo).quiet();
      service.fetchAgentDiff.mockResolvedValue({ base, patch, manager: { ref: "agent/manager-def", patch: managerPatch } });
      dashboard.repos = [{ name: "itsybitsy", path: repo }];
      const tool = join(root, "tool");
      await writeFile(tool, '#!/bin/bash\nprintf "%s\\n" "$1" > ../launched\n', { mode: 0o700 });
      dashboard.diffTool = tool;
      dashboard.handleInput("O");
      // The local O's notice, naming the manager's branch as the agent's machine does.
      await waitFor(() => dashboard.notice === `Opened diff vs agent/manager-def in ${tool}` && !agentActions.getDiffToolLaunching());
      expect(service.fetchAgentDiff.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc", "manager"]]);
      const [name] = await readdir(join(staging, "diffs"));
      const dir = join(staging, "diffs", name!);
      await waitFor(() => agentActions.getActiveDiffProc() === null);
      expect((await Bun.file(join(dir, "launched")).text()).trim()).toBe("agent/manager-def");
      expect(await Bun.file(join(dir, "repo/tracked")).text()).toBe("the worker's edit\n");
      expect(await Bun.$`git show agent/manager-def:tracked`.cwd(join(dir, "repo")).text()).toBe("the manager's tip\n");
      // This machine's repo is untouched: no manager branch, its file as it was.
      expect((await Bun.$`git branch --list agent/manager-def`.cwd(repo).text()).trim()).toBe("");
      expect(await Bun.file(join(repo, "tracked")).text()).toBe("before\n");
    } finally {
      const active = agentActions.getActiveDiffProc();
      agentActions.killActiveDiffProc();
      await active?.proc.exited;
      stage.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the guard refuses action keys on a remote row with the notice, and none of their handlers run", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const favorites = [...dashboard.agentTree.favoriteAgentIds];
    const handlers = Object.keys(agentActions)
      .filter((name) => typeof (agentActions as Record<string, unknown>)[name] === "function")
      .map((name) => spyOn(agentActions as Record<string, any>, name).mockImplementation(() => undefined));
    try {
      // `c` left this list in plan Phase 8: on a remote agent it is ERRORS' "clear errors" key, as on a local one.
      // `!`, `N`, `O` and `S` left it in plan Phase 10 (`O` diffs a remote agent against its manager's branch,
      // `S` saves a snapshot on its machine); `w` and `G` open this machine's files and stay local.
      for (const key of ["t", "w", "G"]) {
        resetNotice(dashboard);
        dashboard.handleInput(key);
        expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
        expect(dashboard.dialog).toBeNull();
      }
      for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
      expect([...dashboard.agentTree.favoriteAgentIds]).toEqual(favorites);
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
    } finally {
      for (const handler of handlers) handler.mockRestore();
    }
  });

  test.each([0, 1, 2])("new-agent form with %i connected matching peers", count => {
    const dashboard = makeDashboard();
    dashboard.setRepos([{ path: "/local/project", name: "App", nickname: "Project" }]);
    const service = new FakePeerService();
    const linked = links().map((link, index) => ({ ...link, repos: repos("aPP"), connected: index < count }));
    service.set({ links: [...linked, { ...linked[0]!, id: "other", connected: true, repos: repos("Project") }] });
    dashboard.setPeerService(service);
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    const text = () => stripAnsi(buildNewAgentFormContent(form, 70).contentLines.join("\n"));
    expect(form.machine).toEqual({ id: null, name: "This machine" });
    expect(text().includes("Machine:")).toBe(count > 0);
    expect(text()).not.toContain("Attachments");
    expect(form.machines().map(m => m.id)).toEqual([null, ...linked.slice(0, count).map(l => l.id)]);
    dashboard.handleInput("\t");
    expect(form.focused).toBe(count ? "machine" : "agentType");
    if (!count) return;
    const types = [...form.availableTypes];
    dashboard.handleInput(" ");
    expect(form.machine?.id).toBe(PEER_B);
    expect(text()).not.toContain("Attachments");
    expect(form.availableTypes).toEqual(types);
    dashboard.handleInput("\x1b[D");
    expect(form.machine?.id).toBeNull();
    dashboard.handleInput("\x1b[D");
    expect(form.machine?.id).toBe(count === 1 ? PEER_B : PEER_C);
    dashboard.handleInput("\r");
    expect(form.machine?.id).toBeNull();
  });

  test("a on a remote-only header starts on its first connected peer, preserves the draft on failure and submits once", async () => {
    const { dashboard, service } = setup();
    const [b, c] = links();
    service.set({ links: [{ ...b!, connected: false }, { ...c!, repos: repos("itsybitsy"), connected: true }] });
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    expect(form.machine).toEqual({ id: PEER_C, name: "Laptop C" });
    expect(form.machines().map(m => m.id)).toEqual([PEER_C]);
    form.name = "builder";
    form.agentType = "worker";
    // A missing path stays in the prompt and opens no path dialog.
    const prompt = "Inspect /no/such/dir/report.txt";
    form.buffer.handleInput("\x1b[200~" + prompt + "\x1b[201~");
    form.focused = "create";
    const refused = Promise.withResolvers<string>();
    const start = spyOn(service, "startRemoteAgent").mockReturnValueOnce(refused.promise);
    dashboard.handleInput("\r");
    // Handed off: the form closes and the header alert carries the start.
    await waitFor(() => dashboard.dialog === null);
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).toStartWith("ib — starting agent on Laptop C…");
    refused.reject(new Error("Type unavailable"));
    // The failure brings the form back with its draft and the error.
    await waitFor(() => dashboard.dialog === form);
    expect(form.error).toBe("Remote start on Laptop C: Type unavailable");
    expect(form.inFlight).toBeUndefined();
    expect(buildNewAgentFormContent(form, 70).contentLines.join(" ")).toContain("Type unavailable");
    expect(form.buffer.getText()).toBe(prompt);
    expect(form.name).toBe("builder");
    expect(form.agentType).toBe("worker");
    expect(form.machine).toEqual({ id: PEER_C, name: "Laptop C" });
    expect(stripAnsi(dashboard.render(WIDTH)[0]!)).not.toContain("starting agent");
    const longId = "builder-" + "w".repeat(240);
    start.mockResolvedValue(longId);
    dashboard.handleInput("\r");
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.notice?.startsWith("Created agent") === true);
    const transfer = expect.objectContaining({ signal: expect.any(AbortSignal) });
    expect(start.mock.calls).toEqual(Array(2).fill([PEER_C, { repo: "itsybitsy", type: "worker", name: "builder", prompt }, transfer]));
    expect(dashboard.notice).toBe(`Created agent ${longId.slice(0, 79)}… on Laptop C`);
    expect(dashboard.dialog).toBeNull();
  });

  /** The New Agent form on the remote-only `itsybitsy` header, whose first machine is Laptop B, with `prompt` typed. */
  function remoteStartForm(prompt: string) {
    const { dashboard, service } = setup();
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    expect(form.machine).toEqual({ id: PEER_B, name: "Laptop B" });
    form.agentType = "worker";
    form.buffer.handleInput("\x1b[200~" + prompt + "\x1b[201~");
    form.focused = "create";
    return { dashboard, service, form };
  }

  test("a peer start asks which paths to attach and sends the checked ones as files", async () => {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-start-pick-"));
    setUserHome(home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    try {
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      const picked = join(home, "picked.txt");
      const left = join(home, "left.txt");
      await Bun.write(picked, "picked");
      await Bun.write(left, "left");
      const prompt = `Compare ${picked} with ${left}`;
      const { dashboard, service, form } = remoteStartForm(prompt);
      const result = Promise.withResolvers<string>();
      let copied: string | undefined;
      const start = spyOn(service, "startRemoteAgent").mockImplementation(async (_peer, _request, transfer) => {
        copied = await Bun.file(join(transfer!.filesDir!, "0")).text();
        return result.promise;
      });
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select", { message: "the path dialog" });
      const picker = assertDialog(dashboard.dialog, "multi-select");
      expect(picker.prompt).toBe("Send as attachments to Laptop B:");
      expect(picker.items).toEqual([picked, left]);
      expect(picker.checked).toEqual([false, false]);
      // The start holds the pending slot while the path dialog is open.
      expect(dashboard.remoteStartPending).toBe(true);
      for (const key of [" ", "\r"]) dashboard.handleInput(key);
      // Handed off: the form closes and the header alert carries the start.
      await waitFor(() => start.mock.calls.length === 1);
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.remoteStartPending).toBe(true);
      const [peer, request, transfer] = start.mock.calls[0]!;
      expect(peer).toBe(PEER_B);
      expect(request).toMatchObject({ repo: "itsybitsy", type: "worker", prompt });
      expect(request.files).toHaveLength(1);
      expect(request.files![0]!.spellings).toContain(picked);
      expect(request.files![0]!.spellings).not.toContain(left);
      await waitFor(() => copied !== undefined);
      expect(copied).toBe("picked");
      // Bytes written to the link, then the wait for the peer's reply.
      const header = () => stripAnsi(dashboard.render(WIDTH)[0]!);
      expect(header()).toContain("starting agent on Laptop B… 0 / 6 bytes");
      transfer!.onProgress!(6);
      expect(header()).toContain("starting agent on Laptop B… 6 / 6 bytes");
      transfer!.onSent!();
      expect(header()).toContain("starting agent on Laptop B… waiting for Laptop B to confirm");
      result.resolve("builder");
      await waitFor(() => dashboard.notice === "Created agent builder on Laptop B");
      expect(dashboard.dialog).toBeNull();
      await waitFor(() => !header().includes("starting agent"), { message: "peer start progress cleared" });
      await waitFor(() => !dashboard.remoteStartPending);
      expect(await Bun.file(join(transfer!.filesDir!, "0")).exists()).toBe(false);
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  });

  test("cancelling the path dialog keeps the form and its draft, and unchecked paths stay in the prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-start-cancel-"));
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const prompt = `Read ${file}`;
      const { dashboard, service, form } = remoteStartForm(prompt);
      const start = spyOn(service, "startRemoteAgent").mockResolvedValue("builder");
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBe(form);
      await waitFor(() => !dashboard.remoteStartPending);
      expect(dashboard.notice).toBe("New agent cancelled");
      expect(form.inFlight).toBeUndefined();
      expect(form.buffer.getText()).toBe(prompt);
      expect(start).not.toHaveBeenCalled();

      // The kept draft submits again; with the path unchecked it stays raw text and no file is sent.
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.notice === "Created agent builder on Laptop B");
      expect(start.mock.calls).toEqual([[PEER_B, { repo: "itsybitsy", type: "worker", prompt }, expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
      expect(dashboard.dialog).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a start failure does not replace a dialog opened after the form closed", async () => {
    const { dashboard, service } = remoteStartForm("hello");
    const result = Promise.withResolvers<string>();
    spyOn(service, "startRemoteAgent").mockReturnValue(result.promise);
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.dialog === null);
    expect(dashboard.remoteStartPending).toBe(true);
    dashboard.handleInput("?");
    const help = dashboard.dialog;
    expect(help?.type).toBe("help");
    result.reject(new Error("spawn failed"));
    await waitFor(() => !dashboard.remoteStartPending);
    expect(dashboard.notice).toBe("Remote start on Laptop B: spawn failed");
    expect(dashboard.dialog).toBe(help);
  });

  test("a prompt with no attachable paths starts with the JSON request and no path dialog", async () => {
    const prompt = "Inspect /no/such/dir/report.txt and ./relative.txt";
    const { dashboard, service } = remoteStartForm(prompt);
    const shown = spyOn(dashboard, "showDialog");
    const start = spyOn(service, "startRemoteAgent").mockResolvedValue("builder");
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.notice === "Created agent builder on Laptop B");
    expect(dashboard.dialog).toBeNull();
    expect(shown).not.toHaveBeenCalled();
    expect(start.mock.calls).toEqual([[PEER_B, { repo: "itsybitsy", type: "worker", prompt }, expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
    expect(start.mock.calls[0]![1].files).toBeUndefined();
  });

  test("a relative path in this machine's checkout of the repo starts unchecked", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "ib-dashboard-start-local-"));
    try {
      await Bun.write(join(checkout, "src/app.ts"), "app");
      const dashboard = makeDashboard();
      dashboard.setRepos([{ name: "itsybitsy", path: checkout }]);
      const service = new FakePeerService();
      service.set({ links: [links()[0]!] });
      dashboard.setPeerService(service);
      dashboard.handleInput("a");
      const form = assertDialog(dashboard.dialog, "new-agent-form");
      form.machine = form.machines().find(machine => machine.id === PEER_B)!;
      form.agentType = "worker";
      form.buffer.handleInput("\x1b[200~Review ./src/app.ts\x1b[201~");
      form.focused = "create";
      const start = spyOn(service, "startRemoteAgent").mockResolvedValue("builder");
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      const picker = assertDialog(dashboard.dialog, "multi-select");
      expect(picker.items).toEqual(["./src/app.ts"]);
      expect(picker.checked).toEqual([false]);
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog === null);
      expect(start.mock.calls[0]![1]).toEqual({ repo: "itsybitsy", type: "worker", prompt: "Review ./src/app.ts" });
    } finally { await rm(checkout, { recursive: true, force: true }); }
  });

  test("dashboard shutdown aborts a pending remote start", async () => {
    const { dashboard, service } = remoteStartForm("hello");
    spyOn(service, "startRemoteAgent").mockImplementation((_peer, _request, transfer) =>
      new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason))));
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.remoteStart !== null);
    await dashboard.stopRemoteSends();
    expect(dashboard.remoteStartPending).toBe(false);
    expect(dashboard.remoteStart).toBeNull();
  });

  test("dashboard shutdown while the start's path dialog is open settles at once and closes the dialog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-start-quit-dialog-"));
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const { dashboard, service, form } = remoteStartForm(`Read ${file}`);
      const start = spyOn(service, "startRemoteAgent");
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      await dashboard.stopRemoteSends();
      expect(dashboard.remoteStartPending).toBe(false);
      expect(dashboard.remoteStart).toBeNull();
      expect(dashboard.dialog).toBe(form);
      expect(start).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  /** A home whose staging root is under it, as in the dashboard send tests that stage files. */
  async function withStagingHome(use: (home: string) => Promise<void>) {
    const home = await mkdtemp(join(tmpdir(), "ib-dashboard-start-stage-"));
    setUserHome(home);
    const { processStartEpochSecondsCtx } = await import("../agents");
    const stagingRoot = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(join(home, "staging"));
    processStartEpochSecondsCtx.set(() => 123);
    try {
      await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
      await use(home);
    } finally { stagingRoot.mockRestore(); processStartEpochSecondsCtx.reset(); resetUserHome(); await rm(home, { recursive: true, force: true }); }
  }

  test.each(["shutdown", "failure"])("a start with staged files removes its staging directory on %s", async outcome => {
    await withStagingHome(async home => {
      const file = join(home, "notes.txt");
      await Bun.write(file, "notes");
      const { dashboard, service, form } = remoteStartForm(`Read ${file}`);
      let filesDir: string | undefined;
      let staged: string | undefined;
      spyOn(service, "startRemoteAgent").mockImplementation(async (_peer, _request, transfer) => {
        staged = await Bun.file(join(transfer!.filesDir!, "0")).text();
        filesDir = transfer!.filesDir;
        if (outcome === "failure") throw new Error("spawn failed");
        return new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason)));
      });
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select");
      dashboard.handleInput(" ");
      dashboard.handleInput("\r");
      await waitFor(() => filesDir !== undefined, { message: "the start with its staged files" });
      expect(staged).toBe("notes");
      if (outcome === "shutdown") await dashboard.stopRemoteSends();
      await waitFor(() => !dashboard.remoteStartPending);
      expect(await Bun.file(join(filesDir!, "0")).exists()).toBe(false);
      expect(await Array.fromAsync(new Bun.Glob("staging/outgoing/*").scan({ cwd: home, onlyFiles: false }))).toEqual([]);
      expect(dashboard.dialog).toBe(form);
      expect(form.error).toEqual(outcome === "failure" ? "Remote start on Laptop B: spawn failed" : expect.stringContaining("Remote start on Laptop B"));
    });
  });

  test.each(["failure first", "peer update first"])("renders both the original peer failure and the new machine (%s)", async order => {
    const { dashboard, service } = setup();
    const [b, c] = links();
    const replacement = { ...c!, repos: repos("itsybitsy"), connected: true };
    service.set({ links: [b!, replacement] });
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    const pending = Promise.withResolvers<string>();
    spyOn(service, "startRemoteAgent").mockReturnValue(pending.promise);
    form.onSubmit("", "worker", "hello");
    if (order === "peer update first") service.set({ links: [replacement] });
    pending.reject(new Error("Type unavailable"));
    await waitFor(() => !dashboard.remoteStartPending);
    if (order === "failure first") service.set({ links: [replacement] });
    form.focused = "agentType";
    dashboard.handleInput(" ");
    const rendered = buildNewAgentFormContent(form, 80).contentLines.map(stripAnsi);
    expect(rendered).toContain("Remote start on Laptop B: Type unavailable");
    expect(rendered).toContain("Machine changed to Laptop C. Review before creating the agent.");
  });

  test("the pending remote start status fits the 66-column form", async () => {
    const { dashboard, service } = setup();
    const name = "界".repeat(16);
    service.set({ links: [{ ...links()[0]!, name }] });
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    const pending = Promise.withResolvers<string>();
    spyOn(service, "startRemoteAgent").mockReturnValue(pending.promise);
    const submitted = form.onSubmit("", "worker", "hello");
    const lines = buildNewAgentFormContent(form, 66).contentLines;
    expect(lines.map(stripAnsi).join(" ")).toContain(`Starting agent on ${name}… (Esc to dismiss)`);
    expect(Math.max(...lines.map(visibleWidth))).toBeLessThanOrEqual(66);
    pending.resolve("worker");
    await submitted;
  });

  test.each(["success", "failure"])("a detached %s is reported without replacing the next dialog", async outcome => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const first = assertDialog(dashboard.dialog, "new-agent-form");
    const pending = Promise.withResolvers<string>();
    const start = spyOn(service, "startRemoteAgent").mockReturnValue(pending.promise);
    first.onSubmit("builder", "worker", "hello");
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    dashboard.handleInput("a");
    const second = assertDialog(dashboard.dialog, "new-agent-form");
    second.onSubmit("", "worker", "another draft");
    const rendered = () => buildNewAgentFormContent(second, 70).contentLines.map(stripAnsi).join(" ");
    expect(rendered()).toContain("already pending");
    await waitFor(() => start.mock.calls.length === 1);
    await Bun.sleep(0);
    expect(start).toHaveBeenCalledTimes(1);
    if (outcome === "success") pending.resolve("builder");
    else pending.reject(new Error("spawn failed"));
    await waitFor(() => !dashboard.remoteStartPending);
    expect(dashboard.dialog).toBe(second);
    expect(dashboard.notice).toBe(outcome === "success" ? "Created agent builder on Laptop B" : "Remote start on Laptop B: spawn failed");
    expect(rendered()).not.toContain("already pending");
    start.mockResolvedValueOnce("second-agent");
    second.buffer.handleInput("x");
    second.focused = "create";
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.dialog === null);
    expect(start).toHaveBeenCalledTimes(2);
    expect(dashboard.notice).toBe("Created agent second-agent on Laptop B");
  });

  test("an open remote form shows the startup check and enables Create when the decision allows it", async () => {
    const { dashboard, service } = setup();
    service.remoteStartDenial = "checking whether remote starts are allowed";
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    form.buffer.handleInput("x");
    const rendered = () => buildNewAgentFormContent(form, 70).contentLines.map(stripAnsi).join(" ");
    const start = spyOn(service, "startRemoteAgent").mockResolvedValue("builder");
    expect(rendered()).toContain("checking whether remote starts are allowed");
    await form.onSubmit("", "worker", "x");
    expect(start).not.toHaveBeenCalled();
    service.remoteStartDenial = null;
    service.set({});
    expect(rendered()).not.toContain("checking whether remote starts are allowed");
    form.focused = "create";
    dashboard.handleInput("\r");
    await waitFor(() => dashboard.dialog === null);
    expect(start).toHaveBeenCalledTimes(1);
  });

  test("a denied remote-start decision is displayed and prevents form submission", () => {
    const { dashboard, service } = setup();
    service.remoteStartDenial = "Remote starts require an interactive terminal";
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    form.buffer.handleInput("x");
    expect(buildNewAgentFormContent(form, 70).contentLines.join(" ")).toContain(service.remoteStartDenial);
    const start = spyOn(service, "startRemoteAgent");
    form.focused = "create";
    dashboard.handleInput("\r");
    form.onSubmit("", "worker", "x");
    expect(start).not.toHaveBeenCalled();
  });

  test("losing the selected peer on a shared repo makes the local replacement visible", () => {
    const dashboard = makeDashboard();
    dashboard.setRepos([{ name: "itsybitsy", path: "/local/project" }]);
    const service = new FakePeerService();
    dashboard.setPeerService(service);
    service.set({ links: links() });
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    dashboard.handleInput("\t");
    dashboard.handleInput(" ");
    expect(form.machine?.id).toBe(PEER_B);
    form.focused = "create";
    service.set({ links: [] });
    expect(form.machine).toEqual({ id: null, name: "This machine" });
    const text = buildNewAgentFormContent(form, 70).contentLines.join(" ");
    expect(text).toContain("Machine changed to This machine");
    expect(assertDialog(dashboard.dialog, "new-agent-form").focused).toBe("agentType");
  });

  test("an incoming successful start requests a watcher refresh without waiting for the scan", () => {
    const dashboard = makeDashboard();
    const scan = Promise.withResolvers<void>();
    const refresh = mock(() => scan.promise);
    dashboard.watcher = { refresh } as unknown as NonNullable<DashboardComponent["watcher"]>;
    expect(dashboard.remoteAgentStarted("Laptop B started agent builder in app")).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(dashboard.notice).toBe("Laptop B started agent builder in app");
    scan.resolve();
  });

  test("peer updates keep the open draft, reconcile by id, and disable Create when its last host vanishes", () => {
    const { dashboard, service } = setup();
    const [b, c] = links();
    const second = { ...c!, connected: true, repos: repos("itsybitsy") };
    service.set({ links: [b!, second] });
    selectByKey(dashboard, repoKey("itsybitsy"));
    dashboard.handleInput("a");
    const form = assertDialog(dashboard.dialog, "new-agent-form");
    form.buffer.handleInput("x");
    service.set({ links: [second, { ...b!, name: "Renamed" }] });
    expect(form.machine).toEqual({ id: PEER_B, name: "Renamed" });
    form.focused = "create";
    service.set({ links: [second, { ...b!, connected: false }] });
    expect(form.machine?.id).toBe(PEER_C);
    expect(assertDialog(dashboard.dialog, "new-agent-form").focused).toBe("machine");
    expect(buildNewAgentFormContent(form, 70).contentLines.join(" ")).toContain("Machine changed to Laptop C");
    service.set({ links: [{ ...second, repos: [] }] });
    expect(form.machine).toBeNull();
    expect(form.buffer.getText()).toBe("x");
    expect(buildNewAgentFormContent(form, 70).contentLines.join(" ")).toContain("No connected machine");
    const start = spyOn(service, "startRemoteAgent");
    form.focused = "cancel";
    dashboard.handleInput("\t");
    expect(assertDialog(dashboard.dialog, "new-agent-form").focused).toBe("name"); // disabled Create is skipped
    form.onSubmit("", "worker", "x");
    expect(start).not.toHaveBeenCalled();
    service.set({ links: [b!] });
    expect(form.machine?.id).toBe(PEER_B);
    expect(assertDialog(dashboard.dialog, "new-agent-form").focused).toBe("machine");
    // A change unseen by the listener must still be reconciled before submission.
    service.state.links = [second];
    form.onSubmit("", "worker", "x");
    expect(start).not.toHaveBeenCalled();
    expect(form.machine?.id).toBe(PEER_C);
    expect(form.buffer.getText()).toBe("x");
  });

  test("a on a disconnected remote-only header identifies the unavailable repo", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, repoKey("app"));
    dashboard.handleInput("a");
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).toBe("No connected machine has app");
  });

  test("c reaches Clone here only on a remote-only header; with no remote URL it shows a notice and opens nothing", () => {
    const { dashboard, local } = setup();
    const clone = spyOn(agentActions, "handleCloneHere");
    try {
      // A remote agent row: c is ERRORS' "clear errors" key, as on a local row
      // (plan Phase 8), so outside ERRORS it does nothing.
      selectByKey(dashboard, WORKER_KEY);
      resetNotice(dashboard);
      dashboard.handleInput("c");
      expect(dashboard.notice).toBeNull();
      expect(clone).not.toHaveBeenCalled();

      // A remote-only header whose peer reports no remote.
      selectByKey(dashboard, repoKey("other-repo"));
      resetNotice(dashboard);
      dashboard.handleInput("c");
      expect(clone).toHaveBeenCalledTimes(1);
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.notice).toBe("Laptop B reports no remote for other-repo");

      // A local row: c is the ERRORS-mode "clear errors" key, as before.
      for (let i = 0; i < 20 && dashboard.selectedAgent !== local; i++) dashboard.handleInput("k");
      expect(dashboard.selectedAgent).toBe(local);
      dashboard.handleInput("c");
      expect(clone).toHaveBeenCalledTimes(1);
    } finally {
      clone.mockRestore();
    }
  });

  test("c on a header whose peer repo name is not a valid repo name shows a notice and opens no dialog", async () => {
    const { dashboard, service } = setup();
    service.set({ links: links().map((link) => link.id === PEER_B
      ? { ...link, repos: [{ registryName: "bad.name", displayName: "bad", remoteUrl: "git@github.com:o/r.git", relPath: null }, ...repos("other-repo")] }
      : link) });
    selectByKey(dashboard, repoKey("bad.name"));
    resetNotice(dashboard);
    await agentActions.handleCloneHere(dashboard);
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).toBe("Will not clone: Laptop B reports a repo name that is not valid here");
  });

  test("c on a header whose remote URL the grammar refuses shows the refusal and opens no dialog", async () => {
    const { dashboard, service } = setup();
    const clone = spyOn(cloneRepoModule, "cloneRepo");
    try {
      for (const remoteUrl of ["file:///tmp/evil", "ext::sh -c id", "ssh://-oProxyCommand=x@host/repo"]) {
        service.set({ links: links().map((link) => link.id === PEER_B
          ? { ...link, repos: [{ registryName: "itsybitsy", displayName: "itsybitsy", remoteUrl, relPath: null }, ...repos("other-repo")] }
          : link) });
        selectByKey(dashboard, repoKey("itsybitsy"));
        resetNotice(dashboard);
        await agentActions.handleCloneHere(dashboard);
        expect(dashboard.dialog).toBeNull();
        // The notice names the rule the URL breaks (clone-repo.test.ts covers each rule's text).
        const checked = cloneRepoModule.checkCloneUrl(remoteUrl);
        expect("refusal" in checked && dashboard.notice === checked.refusal).toBe(true);
      }
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
  });

  // clonePrompt allocates columns: the floor is `Clone <name cut to 4> from
  // <host left-cut to 24> (<owner>…) into:`; spare columns go to the host, the
  // name, the rest of the path, then " via <peer>". `title(cols, …)` is the
  // title for a dialog that many columns wide.
  const title = (cols: number, name: string, path: string, host: string, peer = "Laptop B") =>
    clonePrompt(name, path, host, peer, dialogTitleMaxWidth(cols));
  const NAME = "muse-ios-shared-utils";
  const ORIGINAL = "museapphq/muse-ios-shared-utils.git";
  const FORK = "someoneelse/muse-ios-shared-utils.git";

  test("the Clone here title: everything fits, then the spare columns go to the host, the name, the path, the peer", () => {
    expect(title(80, "foo", "o/foo.git", "github.com", "Desk")).toBe("Clone foo from github.com (o/foo.git) via Desk into:");
    expect(title(80, "itsybitsy", "owner/itsybitsy.git", "github.com")).toBe("Clone itsybitsy from github.com (owner/itsybitsy.git) via Laptop B into:");
    // Not enough for the peer: the path takes the rest.
    expect(title(80, NAME, ORIGINAL, "github.com")).toBe("Clone muse-ios-shared-utils from github.com (museapphq/muse-ios-sha…) into:");
    // The name grows before the path: only the owner shows.
    expect(title(64, NAME, ORIGINAL, "github.com")).toBe("Clone muse-ios-shared-u… from github.com (museapphq…) into:");
    // The host grows first, from its left-cut toward the whole host...
    expect(title(66, NAME, ORIGINAL, "gitlab.internal.example.com")).toBe("Clone mus… from …tlab.internal.example.com (museapphq…) into:");
    // ...and once it is whole, the name gets the rest.
    expect(title(68, NAME, ORIGINAL, "gitlab.internal.example.com")).toBe("Clone muse… from gitlab.internal.example.com (museapphq…) into:");
    // A long owner beside a long host: the host is left-cut, the owner kept.
    expect(title(80, "app", "averylongownername/repo.git", "hhhhhhhhhhhhhhhhhhhhhhhhhhhh.example.com"))
      .toBe("Clone app from …hhhhhhhhhhhhhhhhhhh.example.com (averylongownername…) into:");
    // A 64-character name takes what the floor leaves.
    expect(title(80, "n".repeat(64), "o/r.git", "github.com")).toBe(`Clone ${"n".repeat(41)}… from github.com (o…) into:`);
  });

  test.each([
    // github.com, at 60 and 80 columns.
    [60, "github.com", "Clone muse-ios-shar… from github.com (museapphq…) into:", "Clone muse-ios-sh… from github.com (someoneelse…) into:"],
    [80, "github.com", "Clone muse-ios-shared-utils from github.com (museapphq/muse-ios-sha…) into:",
      "Clone muse-ios-shared-utils from github.com (someoneelse/muse-ios-s…) into:"],
    // A 27-character self-hosted GitLab host, at 64 to 68 columns.
    [64, "gitlab.internal.example.com", "Clone mus… from …ab.internal.example.com (museapphq…) into:",
      "Clone muse-ios-shar… from gitlab.internal.example.com into:"],
    [66, "gitlab.internal.example.com", "Clone mus… from …tlab.internal.example.com (museapphq…) into:",
      "Clone mus… from …ab.internal.example.com (someoneelse…) into:"],
    [68, "gitlab.internal.example.com", "Clone muse… from gitlab.internal.example.com (museapphq…) into:",
      "Clone mus… from …tlab.internal.example.com (someoneelse…) into:"],
    // A 29-character one.
    [64, "git.internal.company-name.com", "Clone mus… from …ternal.company-name.com (museapphq…) into:",
      "Clone muse-ios-sh… from git.internal.company-name.com into:"],
    [66, "git.internal.company-name.com", "Clone mus… from …internal.company-name.com (museapphq…) into:",
      "Clone mus… from …ternal.company-name.com (someoneelse…) into:"],
    [68, "git.internal.company-name.com", "Clone mus… from …t.internal.company-name.com (museapphq…) into:",
      "Clone mus… from …internal.company-name.com (someoneelse…) into:"],
  ] as const)("at %i columns on %s, the original and a fork with another owner get different titles", (cols, host, original, fork) => {
    expect(title(cols, NAME, ORIGINAL, host)).toBe(original);
    expect(title(cols, NAME, FORK, host)).toBe(fork);
  });

  test("the Clone here title measures wide characters by their columns, not their length", () => {
    // A CJK owner: 3 characters but 6 columns, so the floor is 41 columns wide.
    expect(clonePrompt("app", "日本語/app.git", "github.com", "Laptop B", 41)).toBe("Clone app from github.com (日本語…) into:");
    expect(clonePrompt("app", "日本語/app.git", "github.com", "Laptop B", 42)).toBe("Clone app from github.com (日本語/…) into:");
    // One column short of the floor: the owner is left out, not cut to "日…".
    expect(clonePrompt("app", "日本語/app.git", "github.com", "Laptop B", 40)).toBe("Clone app from github.com into:");
    // A CJK peer: " via 東京のMac" is 11 characters but 14 columns.
    for (const max of [55, 56]) {
      expect(clonePrompt("foo", "o/foo.git", "github.com", "東京のMac", max)).toBe("Clone foo from github.com (o/foo.git) into:");
    }
    const withPeer = clonePrompt("foo", "o/foo.git", "github.com", "東京のMac", 57);
    expect(withPeer).toBe("Clone foo from github.com (o/foo.git) via 東京のMac into:");
    expect(visibleWidth(withPeer)).toBe(57);
  });

  test.each([
    // No room for the owner: the host takes what is beside the 3-character name, and keeps its end.
    [45, "Clone app from …l.company-name.com into:"],
    [43, "Clone app from …company-name.com into:"],
    [41, "Clone app from …mpany-name.com into:"],
  ] as const)("at %i columns the host's end survives: %s", (cols, expected) => {
    expect(title(cols, "app", "team/app.git", "git.internal.company-name.com")).toBe(expected);
  });

  test("across widths and hosts: never wider than max; the owner shows whenever the floor fits; forks differ; the host keeps its end", () => {
    const longHost = `${"a".repeat(30)}.${"b".repeat(30)}.${"c".repeat(20)}.evil.example`;
    const hosts = ["github.com", "gitlab.example.com", "gitlab.internal.example.com", "git.internal.company-name.com", longHost];
    const names = ["app", "itsybitsy", NAME, "n".repeat(64)];
    const pairs = [[ORIGINAL, FORK], ["team/app.git", "teamx/app.git"], ["o/r.git", "averylongownername/r.git"],
      // Wide owners: their columns, not their length, decide the floor.
      ["日本語/app.git", "中文组织/app.git"]] as const;
    const ownerOf = (path: string) => path.split("/")[0]!;
    // The floor, as clonePrompt's doc defines it, in columns.
    const floorFits = (max: number, name: string, path: string, host: string) =>
      21 + Math.min(name.length, 4) + Math.min(host.length, 24) + Math.min(visibleWidth(path), visibleWidth(ownerOf(path)) + 1) <= max;
    for (let cols = 10; cols <= 100; cols++) {
      const max = dialogTitleMaxWidth(cols);
      for (const host of hosts) for (const name of names) for (const [original, fork] of pairs) {
        const shown = [original, fork].map((path) => clonePrompt(name, path, host, "Laptop B", max));
        for (const [i, path] of [original, fork].entries()) {
          const text = shown[i]!;
          expect(visibleWidth(text)).toBeLessThanOrEqual(max);
          expect(text).not.toContain("\x1b");
          if (floorFits(max, name, path, host)) expect(text).toContain(` (${ownerOf(path)}`);
          // Unless it is cut at its end, the title keeps the host's last character.
          if (max >= 18 + Math.min(name.length, 4) + 2) expect(text).toMatch(new RegExp(`${host.at(-1)} (\\(|via |into:)`));
        }
        if (floorFits(max, name, original, host) || floorFits(max, name, fork, host)) expect(shown[0]).not.toBe(shown[1]);
      }
    }
  });

  test("the Clone here title is built at each render, so a terminal that shrinks after open keeps the host whole", async () => {
    const { dashboard, service } = setup();
    service.set({ links: links().map((link) => link.id === PEER_B
      ? { ...link, repos: [{ registryName: "itsybitsy", displayName: "itsybitsy", remoteUrl: "git@github.com:museapphq/muse-ios-shared-utils.git", relPath: null }, ...repos("other-repo")] }
      : link) });
    selectByKey(dashboard, repoKey("itsybitsy"));
    await agentActions.handleCloneHere(dashboard);
    const titleRow = (width: number) => stripAnsi(((dashboard as any).dialogOverlay.render(width) as string[])[0]!);
    // Opened at the dialog's 80 columns...
    expect(titleRow(80)).toContain(" Clone itsybitsy from github.com (museapphq/muse-ios-shared-utils.git) into: ");
    // ...then drawn at 50: the title is rebuilt for 45 columns; the name is cut
    // so the owner still shows, and the host stays whole.
    const narrow = titleRow(50);
    expect(narrow).toContain(" Clone its… from github.com (museapphq…) into: ");
    expect(visibleWidth(narrow)).toBe(50);
  });

  test("c on a remote-only header with a remote URL clones into the peer's exact folder under the clone root, and the header turns local", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "ib-dashboard-clone-")));
    await mkdir(join(home, ".itsybitsy"));
    setUserHome(home);
    setCoordinatorHome(join(home, ".itsybitsy"));
    const clones: string[][] = [];
    const url = "git@github.com:owner/itsybitsy.git";
    cloneRepoSpawnCtx.set(((cmd: string[]) => {
      if (cmd[3] === "clone") {
        clones.push(cmd);
        mkdirSync(join(cmd.at(-1)!, ".git"), { recursive: true });
        return makeSpawnResult(0);
      }
      // A repo's origin (the clone's, once registered); no core.sshCommand (read from "/").
      return cmd.at(-1) === "remote.origin.url" ? makeSpawnResult(0, url) : makeSpawnResult(1);
    }) as SpawnFn);
    try {
      const { dashboard, service } = setup();
      // Laptop C reports a URL for itsybitsy too, but Laptop B is first.
      service.set({ links: links().map((link) => link.id === PEER_B
        ? { ...link, repos: [{ registryName: "itsybitsy", displayName: "itsybitsy", remoteUrl: url, relPath: "bun/ItsyBitsy" }, ...repos("other-repo")] }
        : link.id === PEER_C
          ? { ...link, repos: [...repos("app"), { registryName: "itsybitsy", displayName: "itsybitsy", remoteUrl: "https://elsewhere/x", relPath: null }] }
          : link) });
      selectByKey(dashboard, repoKey("itsybitsy"));
      dashboard.handleInput("c");
      const dialog = await waitForValue(() => dashboard.dialog?.type === "input" ? dashboard.dialog : null);
      // The title names the host git will connect to and the URL's path, whose
      // owner tells a fork or a stale remote apart; it is built for the overlay's width.
      expect(typeof dialog.prompt === "function" && dialog.prompt(dialogTitleMaxWidth()))
        .toBe("Clone itsybitsy from github.com (owner/itsybitsy.git) via Laptop B into:");
      // The peer's folder name, in its case; the clone still registers as itsybitsy.
      const dest = join(home, "Developer", "bun", "ItsyBitsy");
      expect(dialog.value).toBe(dest);

      dialog.onSubmit(dialog.value);
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.notice).toBe("Cloning itsybitsy…");
      // A second c while the clone runs opens no second dialog.
      dashboard.handleInput("c");
      expect(dashboard.notice).toBe("Already cloning itsybitsy");
      await waitFor(() => dashboard.repos.length === 1);
      expect(dashboard.notice).toBe(`Cloned and added: itsybitsy (${dest})`);
      expect(clones).toEqual([["git", "-C", "/", "clone", "--quiet", "--", url, dest]]);
      expect(dashboard.repos).toEqual([{ path: dest, name: "itsybitsy" }]);
      // The reload went through setRepos: the peer snapshot's cache now has the clone.
      await waitFor(() => dashboard.repoCloneInfo.has(dest));
      expect(dashboard.repoCloneInfo.get(dest)).toEqual({ remoteUrl: url, relPath: "bun/ItsyBitsy" });

      // The watcher's next list carries the new local header under the same key:
      // the selection stays on it, now a shared local header.
      dashboard.onUpdate([], [makeFlatRepoHeader("itsybitsy", dest, false, false, false, "itsybitsy")], []);
      expect(dashboard.remoteSelection).toBeNull();
      expect(dashboard.agentTree.selectedRepoPath).toBe(dest);
      expect(treeRows(dashboard).map((r) => stripAnsi(r).trim()).filter((r) => r.startsWith("▾ itsybitsy"))).toHaveLength(1);
    } finally {
      cloneRepoSpawnCtx.reset();
      resetCoordinatorHome();
      resetUserHome();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("c checks the prefilled destination against the clone root it was built from, so a symlink cannot take it out", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "ib-dashboard-clone-")));
    await mkdir(join(home, ".itsybitsy"));
    setUserHome(home);
    setCoordinatorHome(join(home, ".itsybitsy"));
    // An earlier clone under the default root (~/Developer) tracks a link out of it.
    const outside = join(home, "outside");
    await mkdir(join(outside, ".config"), { recursive: true });
    await mkdir(join(home, "Developer", "A"), { recursive: true });
    await symlink(outside, join(home, "Developer", "A", "esc"));
    const gitCalls: string[][] = [];
    cloneRepoSpawnCtx.set(((cmd: string[]) => {
      gitCalls.push(cmd);
      return makeSpawnResult(1);
    }) as SpawnFn);
    try {
      const { dashboard, service } = setup();
      const url = "git@github.com:owner/itsybitsy.git";
      service.set({ links: links().map((link) => link.id === PEER_B
        ? { ...link, repos: [{ registryName: "itsybitsy", displayName: "itsybitsy", remoteUrl: url, relPath: "A/esc/.config/git" }, ...repos("other-repo")] }
        : link) });
      selectByKey(dashboard, repoKey("itsybitsy"));
      dashboard.handleInput("c");
      const dialog = await waitForValue(() => dashboard.dialog?.type === "input" ? dashboard.dialog : null);
      expect(dialog.value).toBe(join(home, "Developer", "A", "esc", ".config", "git"));

      dialog.onSubmit(dialog.value);
      await waitFor(() => dashboard.notice !== "Cloning itsybitsy…");
      expect(dashboard.notice).toBe(`Will not clone: the destination leaves the clone root through a symlink (${join(outside, ".config", "git")})`);
      expect(gitCalls).toEqual([]);
      expect(await readdir(join(outside, ".config"))).toEqual([]);
      expect(dashboard.repos).toEqual([]);
    } finally {
      cloneRepoSpawnCtx.reset();
      resetCoordinatorHome();
      resetUserHome();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("all non-allowlisted keys are refused on a remote-only header before dispatch", () => {
    const key = repoKey("itsybitsy");
    const { dashboard } = setup();
    selectByKey(dashboard, key);
    const pinned = [...dashboard.agentTree.pinnedRepoPaths];
    const handlers = Object.keys(agentActions)
      .filter((name) => typeof (agentActions as Record<string, unknown>)[name] === "function")
      .map((name) => spyOn(agentActions as Record<string, any>, name).mockImplementation(() => undefined));
    try {
      for (const k of Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).filter((k) => k !== "c" && !rowAllowsKey(dashboard, k))) {
        resetNotice(dashboard);
        dashboard.handleInput(k);
        expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
        expect(dashboard.dialog).toBeNull();
      }
      for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
      expect([...dashboard.agentTree.pinnedRepoPaths]).toEqual(pinned);
      expect(keyOf(dashboard)).toBe(key);
    } finally {
      for (const handler of handlers) handler.mockRestore();
    }
  });

  test("one agent id in two repos of one peer: each row selects on its own, and the rows below stay reachable", () => {
    const { dashboard, service } = setup();
    const agents = () => [remote("dup", "alpha"), remote("dup", "beta", { state: "waiting" }), remote("after", "gamma")];
    service.set({ links: [{ ...links()[0]!, repos: repos("alpha", "beta", "gamma"), agents: agents() }] });
    const alpha = agentKey(PEER_B, "alpha", "dup");
    const beta = agentKey(PEER_B, "beta", "dup");
    selectByKey(dashboard, alpha);
    expect(dashboard.infoPanel.remote).toMatchObject({ kind: "remote-agent", remote: { repoPath: "/remote/alpha" } });
    dashboard.handleInput("j"); // beta's repo header
    dashboard.handleInput("j");
    expect(keyOf(dashboard)).toBe(beta);
    expect(dashboard.infoPanel.remote).toMatchObject({ kind: "remote-agent", remote: { repoPath: "/remote/beta", state: "waiting" } });
    expect(treeRows(dashboard).filter((r) => r.includes("\x1b[7m")).map((r) => stripAnsi(r).trim())).toEqual([expect.stringMatching(/^└── ⚙ dup +waiting +\d+s$/)]);
    dashboard.handleInput("j");
    dashboard.handleInput("j");
    expect(keyOf(dashboard)).toBe(agentKey(PEER_B, "gamma", "after"));

    // J from alpha's row lands on beta's; a refresh with new objects keeps beta's; so does the Favorites carve-out.
    selectByKey(dashboard, alpha);
    dashboard.handleInput("J");
    expect(keyOf(dashboard)).toBe(beta);
    service.set({ links: [{ ...links()[0]!, repos: repos("alpha", "beta", "gamma"), agents: agents() }] });
    expect(keyOf(dashboard)).toBe(beta);
    dashboard.handleInput("3");
    expect(treeRows(dashboard).map((r) => stripAnsi(r).trim()).filter((r) => /▾|└──/.test(r))).toEqual([
      "▾ beta",
      expect.stringMatching(/^└── ⚙ dup +waiting +\d+s$/),
    ]);
  });

  test("a vanished bottom-most local agent selects the local row above it", () => {
    const dashboard = makeDashboard();
    const a = makeAgent("agent-a", "/repos/local");
    const b = makeAgent("agent-b", "/repos/local");
    dashboard.onUpdate([a, b], [makeFlatAgent(a), makeFlatAgent(b)], []);
    const service = new FakePeerService();
    service.state = { ...service.state, links: links() };
    dashboard.setPeerService(service);
    dashboard.handleInput("j");
    expect(dashboard.selectedAgent?.id).toBe("agent-b");

    // agent-b is retired: the watcher's next list lacks it.
    dashboard.onUpdate([a], [makeFlatAgent(a)], []);
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    expect(keyOf(dashboard)).toBeNull();
    expect(dashboard.infoPanel.remote).toBeNull();
  });

  test("the footer lists only the keys a remote row allows, and the agent hints come back on a local row", () => {
    const { dashboard, local } = setup();
    const footer = () => ((dashboard as any).statusBar.render(WIDTH) as string[]).map(stripAnsi).join("\n");
    expect(footer()).toContain("s: send");

    selectByKey(dashboard, WORKER_KEY);
    const text = footer();
    const shown = [";/l: scroll", "j/k: select", "J/K: repo", "p/n: pane", "@: jump", "/: commands", "?: help"];
    for (const hint of shown) expect(text).toContain(hint);
    // Nothing is cut at the narrowest width the dashboard draws.
    const narrow = ((dashboard as any).statusBar.render(MIN_TERMINAL_WIDTH) as string[]).map(stripAnsi).join("\n");
    for (const hint of ["s: send", "x: retire"]) expect(narrow).toContain(hint);
    expect(text).toContain("s: send");
    for (const hint of ["m: merge", "x: retire", "q: questions"]) expect(text).toContain(hint);
    // The remote footer is the local footer filtered by capability, in the
    // local order. The keys the local footer does not list stay in `?` help.
    const wide = ((dashboard as any).statusBar.render(240) as string[]).map(stripAnsi).join("\n");
    expect(wide).toMatch(/a: new agent +\?: help +h: setup +x: retire/);
    for (const hint of ["1/2/3: tab", "V: filter", "[ ] { }: resize", "I: peers tab", "C: terminal", "o: diff", "R/P: resume/pause", ".: favorite"]) {
      expect(wide).not.toContain(hint);
    }
    // The row ends with the row's own action, as a local agent's does.
    for (const cols of [MIN_TERMINAL_WIDTH, 150, 158]) {
      const row2 = stripAnsi(((dashboard as any).statusBar.render(cols) as string[])[1]!).trimEnd();
      expect(row2).toMatch(/x: retire$/);
    }
    // Nor does one push the version on the right out of the row.
    (dashboard as any).statusBar.version = "0.1.0";
    let shownWithVersion = 0;
    for (let cols = MIN_TERMINAL_WIDTH; cols <= 200; cols++) {
      const row2 = stripAnsi(((dashboard as any).statusBar.render(cols) as string[])[1]!).trimEnd();
      if (row2.includes("a: new agent")) {
        expect(row2).toEndWith("v0.1.0");
        shownWithVersion++;
      }
    }
    expect(shownWithVersion).toBeGreaterThan(0);
    (dashboard as any).statusBar.version = "";
    for (const hint of ["c: clone here", "A: add repo", "f: fix"]) {
      expect(text).not.toContain(hint);
    }
    // Every key the remote footer names is one the guard allows.
    for (const key of ["j", "k", "J", "K", "p", "n", "1", "2", "3", "[", "]", "{", "}", "@", "/", "?", "I", "a", "h"]) {
      expect(rowAllowsKey(dashboard, key, remoteRowAccess([]))).toBe(true);
    }
    expect(rowAllowsKey(dashboard, "q")).toBe(true);

    selectByKey(dashboard, repoKey("itsybitsy"));
    expect(footer()).not.toContain(".: pin");
    expect(footer()).not.toContain("q: questions");
    expect(rowAllowsKey(dashboard, "q")).toBe(false);
    // A remote-only header has the header layout, with Clone here, the key it alone takes.
    for (const hint of ["a: new agent", "c: clone here"]) expect(footer()).toContain(hint);
    expect(footer()).not.toContain("s: send");
    for (let i = 0; i < 20 && dashboard.selectedAgent !== local; i++) dashboard.handleInput("k");
    expect(footer()).toContain("s: send");
    expect(footer()).not.toContain("C: terminal");
    expect(footer()).not.toContain("c: clone here");
  });

  test("each remote row's footer is the local footer of its layout without the keys the row refuses", () => {
    const { dashboard } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const footer = () => ((dashboard as any).statusBar.render(WIDTH) as string[]).map((row) => stripAnsi(row).replace(/^\d{2}:\d{2}  /, "HH:MM  "));
    selectByKey(dashboard, PEER_B + "/@system");
    expect(footer()).toEqual([
      "j/k: select    J/K: repo    ;/l: scroll    s: send",
      "HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup",
    ]);
    selectByKey(dashboard, WORKER_KEY);
    expect(footer()).toEqual([
      "j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions    s: send    m: merge",
      "HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    x: retire",
    ]);
    // A remote repo coordinator has no merge or retire.
    const worker = dashboard.agentTree.selectedRemote!;
    if (worker.kind !== "remote-agent") throw new Error("expected a remote agent");
    const repoCoordinator = remoteAgentHandle(dashboard, { ...worker, remote: { ...worker.remote, agentType: "repo-coordinator" } });
    expect(footerHints("agent", (action) => footerShows(dashboard, repoCoordinator, action), { pendingQuestions: 0, hasResolvableWarnings: true, denialsFocused: false })).toEqual([
      ["j/k: select", "J/K: repo", ";/l: scroll", "p/n: pane", "q: questions", "s: send"],
      ["@: jump", "/: commands", "a: new agent", "?: help", "h: setup"],
    ]);
    selectByKey(dashboard, repoKey("itsybitsy"));
    (dashboard as any).statusBar.hasResolvableWarnings = true;
    expect(footer()).toEqual([
      "j/k: select    J/K: repo    p/n: pane",
      "HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    A: add repo    c: clone here",
    ]);
  });

  test("C on a remote agent opens a local tmux session running ib peer attach on it; a remote repo header refuses C", async () => {
    const calls: string[][] = [];
    const opened: string[] = [];
    terminalWindowCtx.set({
      runTmux: async (args) => { calls.push(args); return args[0] === "has-session" ? 1 : 0; },
      openInGhostty: async (session) => { opened.push(session); return { ok: true, message: "Opened in Ghostty" }; },
    });
    try {
      const { dashboard } = setup();
      selectByKey(dashboard, WORKER_KEY);
      resetNotice(dashboard);
      dashboard.handleInput("C");
      await waitFor(() => opened.length === 1, { message: "Ghostty opened" });
      const session = remoteTerminalSession(PEER_B, "itsybitsy", "worker-abc");
      expect(calls).toEqual([
        ["has-session", "-t", `=${session}`],
        ["new-session", "-d", "-s", session, "ib", "peer", "attach", `${PEER_B}/itsybitsy/worker-abc`],
      ]);
      expect(opened).toEqual([session]);
      await waitFor(() => dashboard.notice === "Opened Laptop B/itsybitsy/worker-abc in Ghostty", { message: "notice" });

      selectByKey(dashboard, repoKey("other-repo"));
      resetNotice(dashboard);
      dashboard.handleInput("C");
      expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
      expect(calls.length).toBe(2);
    } finally {
      terminalWindowCtx.reset();
    }
  });

  test("C on a remote agent shows the startup human-caller denial and starts nothing", () => {
    const calls: string[][] = [];
    terminalWindowCtx.set({
      runTmux: async (args) => { calls.push(args); return 0; },
      openInGhostty: async () => ({ ok: true, message: "Opened in Ghostty" }),
    });
    try {
      const { dashboard, service } = setup();
      service.remoteStartDenial = "Remote starts are disabled inside tmux";
      selectByKey(dashboard, WORKER_KEY);
      resetNotice(dashboard);
      dashboard.handleInput("C");
      expect(dashboard.notice).toBe("Remote terminals are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux");
      expect(calls).toEqual([]);
    } finally {
      terminalWindowCtx.reset();
    }
  });

  test("@ works on a remote row and lands on a local agent, and from a local row lands on a remote one", () => {
    const { dashboard, local } = setup();
    selectByKey(dashboard, WORKER_KEY);
    resetNotice(dashboard);
    dashboard.handleInput("@");
    expect(dashboard.notice).not.toBe(REMOTE_READ_ONLY_NOTICE);
    let jump = assertDialog(dashboard.dialog, "fuzzy");
    jump.onSelect(jump.allItems.map(stripAnsi).findIndex((item) => item.startsWith("test/agent-1  ")));
    expect(dashboard.selectedAgent).toBe(local);
    expect(keyOf(dashboard)).toBeNull();
    expect(dashboard.infoPanel.remote).toBeNull();
    expect(dashboard.infoPanel.agent).toBe(local);

    // The same id on an offline peer, in another repo: its own row, through the shared selection.
    dashboard.handleInput("@");
    jump = assertDialog(dashboard.dialog, "fuzzy");
    jump.onSelect(jump.allItems.map(stripAnsi).findIndex((item) => item.startsWith("Laptop C/app/agent-1  ")));
    expect(dashboard.dialog).toBeNull();
    expect(keyOf(dashboard)).toBe(agentKey(PEER_C, "app", "agent-1"));
    expect(dashboard.selectedAgent).toBeNull();
    expect(dashboard.infoPanel.remote).toMatchObject({ peerId: PEER_C });
    expect(dashboard.rightPane.mode).toBe("AGENT LOG");
    expect(dashboard.focus).toBe("agent-tree");
  });

  test("every allowlisted key still works on a remote row", () => {
    const onRemote = (): DashboardComponent => {
      const { dashboard } = setup();
      selectByKey(dashboard, WORKER_KEY);
      resetNotice(dashboard);
      return dashboard;
    };
    const notRefused = (dashboard: DashboardComponent) => expect(dashboard.notice).not.toBe(REMOTE_READ_ONLY_NOTICE);

    // j / k / ↓ / ↑ move one row; J / K jump between repo anchors, remote ones included.
    let d = onRemote();
    d.handleInput("j");
    expect(keyOf(d)).toBe(repoKey("other-repo"));
    d.handleInput("k");
    expect(keyOf(d)).toBe(WORKER_KEY);
    d.handleInput("\x1b[B");
    expect(keyOf(d)).toBe(repoKey("other-repo"));
    d.handleInput("\x1b[A");
    expect(keyOf(d)).toBe(WORKER_KEY);
    d.handleInput("J");
    expect(keyOf(d)).toBe(agentKey(PEER_B, "other-repo", "agent-1"));
    d.handleInput("J");
    expect(keyOf(d)).toBe(agentKey(PEER_C, "app", "agent-1"));
    d.handleInput("K");
    expect(keyOf(d)).toBe(agentKey(PEER_B, "other-repo", "agent-1"));
    notRefused(d);

    // Tab / Shift+Tab move the focus; [ ] { } resize the sidebar.
    d = onRemote();
    d.handleInput("\t");
    expect(d.focus).toBe("info");
    d.handleInput("\x1b[Z");
    expect(d.focus).toBe("agent-tree");
    const width = d.sidebarWidth;
    d.handleInput("]");
    expect(d.sidebarWidth).toBe(width + 5);
    d.handleInput("[");
    expect(d.sidebarWidth).toBe(width);
    d.handleInput("}");
    expect(d.sidebar.heightOffsets.tree).toBe(1);
    d.handleInput("{");
    expect(d.sidebar.heightOffsets.tree).toBe(0);
    notRefused(d);

    // 1 / 2 / 3 switch the tab; the remote row stays the global selection.
    d = onRemote();
    d.handleInput("2");
    expect(d.sidebarMode).toBe("teams");
    expect(keyOf(d)).toBe(WORKER_KEY);
    d.handleInput("3");
    expect(d.sidebarMode).toBe("favorites");
    expect(keyOf(d)).toBe(WORKER_KEY);
    d.handleInput("1");
    expect(d.sidebarMode).toBe("agents");
    expect(keyOf(d)).toBe(WORKER_KEY);
    notRefused(d);

    // p / n and ← / → cycle the right pane's mode.
    d = onRemote();
    for (const key of ["p", "n", "\x1b[D", "\x1b[C"]) {
      const before = d.currentMode;
      d.handleInput(key);
      expect(d.currentMode).not.toBe(before);
    }
    notRefused(d);

    // a opens the New Agent form (its peer has the repo).
    d = onRemote();
    d.handleInput("a");
    expect(d.dialog?.type).toBe("new-agent-form");
    notRefused(d);

    // ? / / / I / h open their dialogs; Ctrl+C (handled before the dashboard) is never refused.
    d = onRemote();
    d.setPeerService(new FakePeerService());
    for (const [key, type] of [["?", "help"], ["/", "fuzzy"], ["I", "setup"], ["h", "setup"]] as const) {
      d.handleInput(key);
      expect(d.dialog?.type).toBe(type);
      d.closeDialog();
    }
    d.handleInput("\x03");
    notRefused(d);
  });

  test("the global actions A, T, E and H reach their handlers on a remote agent and a remote-only header", () => {
    const { dashboard } = setup();
    const spies = {
      A: spyOn(agentActions, "handleAddRepo").mockImplementation(async () => {}),
      T: spyOn(agentActions, "handleCreateTeam").mockImplementation(() => {}),
      E: spyOn(agentActions, "handleCrossRepoSend").mockImplementation(() => {}),
    };
    const recheck = mock(() => {});
    (dashboard as any).watcher = { recheckHealth: recheck };
    try {
      for (const key of [WORKER_KEY, repoKey("other-repo")]) {
        selectByKey(dashboard, key);
        for (const [k, spy] of Object.entries(spies)) {
          const before = spy.mock.calls.length;
          resetNotice(dashboard);
          dashboard.handleInput(k);
          expect(dashboard.notice).not.toBe(REMOTE_READ_ONLY_NOTICE);
          expect(spy.mock.calls.length).toBe(before + 1);
          dashboard.closeDialog();
        }
        const checks = recheck.mock.calls.length;
        dashboard.handleInput("H");
        expect(dashboard.notice).toBe("Re-checking repo health...");
        expect(recheck.mock.calls.length).toBe(checks + 1);
      }
    } finally {
      for (const spy of Object.values(spies)) spy.mockRestore();
    }
  });

  test("a remote row opens Setup with h, and Tab reaches Scheduled, Hooks and Config from Peers", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, WORKER_KEY);
    resetNotice(dashboard);
    dashboard.handleInput("h");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(0);
    dashboard.closeDialog();
    dashboard.handleInput("I");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(2);
    dashboard.handleInput("\t");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
    dashboard.handleInput("\t");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(0);
    dashboard.handleInput("\x1b[Z");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(3);
    dashboard.handleInput("\x1b[Z");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(2);
    dashboard.handleInput("\x1b[Z");
    expect(assertDialog(dashboard.dialog, "setup").tab).toBe(1);
    expect(dashboard.notice).not.toBe(REMOTE_READ_ONLY_NOTICE);
  });

  test("a on a remote agent opens the New Agent form for that agent's repo", () => {
    const { dashboard } = setup();
    selectByKey(dashboard, WORKER_KEY);
    // Not registered here: the form names the remote repo and offers only its peer.
    dashboard.repos = [{ name: "local", path: "/repos/local" }];
    dashboard.handleInput("a");
    let form = assertDialog(dashboard.dialog, "new-agent-form");
    expect(form.repoName).toBe("itsybitsy");
    expect(form.machines()).toEqual([{ id: PEER_B, name: "Laptop B" }]);
    expect(form.machine).toEqual({ id: PEER_B, name: "Laptop B" });
    dashboard.closeDialog();

    // Registered here under another case: this machine comes first, under its display name.
    dashboard.repos = [{ name: "local", path: "/repos/local" }, { name: "ItsyBitsy", path: "/repos/itsy", nickname: "Itsy" }];
    dashboard.handleInput("a");
    form = assertDialog(dashboard.dialog, "new-agent-form");
    expect(form.repoName).toBe("Itsy");
    expect(form.machines()).toEqual([{ id: null, name: "This machine" }, { id: PEER_B, name: "Laptop B" }]);
    dashboard.closeDialog();

    // An offline peer's agent, its repo registered nowhere else: the form's no-host notice.
    selectByKey(dashboard, agentKey(PEER_C, "app", "agent-1"));
    resetNotice(dashboard);
    dashboard.handleInput("a");
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.notice).toBe("No connected machine has app");
  });

  test("a on a remote agent looks for the prompt's files in this machine's checkout of the repo", async () => {
    const checkout = await mkdtemp(join(tmpdir(), "ib-dashboard-remote-agent-start-"));
    try {
      await Bun.write(join(checkout, "src/app.ts"), "app");
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const start = spyOn(service, "startRemoteAgent").mockResolvedValue("builder");
      const openForm = (repos: typeof dashboard.repos) => {
        dashboard.repos = repos;
        dashboard.handleInput("a");
        const form = assertDialog(dashboard.dialog, "new-agent-form");
        form.machine = { id: PEER_B, name: "Laptop B" };
        form.agentType = "worker";
        form.buffer.handleInput("\x1b[200~Review ./src/app.ts\x1b[201~");
        form.focused = "create";
        return form;
      };

      // Registered here under another case: the relative path resolves in that checkout and is offered, unchecked.
      const form = openForm([{ name: "ItsyBitsy", path: checkout }]);
      dashboard.handleInput("\r");
      await waitFor(() => dashboard.dialog?.type === "multi-select", { message: "the path dialog" });
      const picker = assertDialog(dashboard.dialog, "multi-select");
      expect(picker.items).toEqual(["./src/app.ts"]);
      expect(picker.checked).toEqual([false]);
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBe(form);
      await waitFor(() => !dashboard.remoteStartPending);
      dashboard.closeDialog();

      // Not registered here: no local checkout, so the relative path stays text with no dialog.
      openForm([{ name: "local", path: "/repos/local" }]);
      const shown = spyOn(dashboard, "showDialog");
      dashboard.handleInput("\r");
      await waitFor(() => start.mock.calls.length === 1);
      expect(dashboard.dialog).toBeNull();
      expect(shown).not.toHaveBeenCalled();
      expect(start.mock.calls).toEqual([[PEER_B, { repo: "itsybitsy", type: "worker", prompt: "Review ./src/app.ts" }, expect.objectContaining({ signal: expect.any(AbortSignal) })]]);
    } finally { await rm(checkout, { recursive: true, force: true }); }
  });

  test("the command palette goes through the same guard", () => {
    const { dashboard, service } = setup();
    selectByKey(dashboard, WORKER_KEY);
    const retire = spyOn(agentActions, "handleRetire").mockImplementation(() => {});
    try {
      const pick = (label: string) => {
        dashboard.handleInput("/");
        const palette = assertDialog(dashboard.dialog, "fuzzy");
        palette.onSelect(palette.allItems.indexOf(label));
      };
      resetNotice(dashboard);
      pick("retire agent — x");
      expect(retire).toHaveBeenCalledTimes(1);
      resetNotice(dashboard);
      pick("open worktree — w");
      expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
      expect(dashboard.dialog).toBeNull();
      // Clone here is a remote-only header's key, not a remote agent's.
      resetNotice(dashboard);
      pick("clone repo here (peer-only repo) — c");
      expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
      selectByKey(dashboard, repoKey("other-repo"));
      pick("clone repo here (peer-only repo) — c");
      expect(dashboard.notice).toBe("Laptop B reports no remote for other-repo");
      pick("setup: Peers tab — I");
      expect(assertDialog(dashboard.dialog, "setup").tab).toBe(2);
      expect(service.calls).toContain("open");
    } finally {
      retire.mockRestore();
    }
  });

  test("palette mode jumps and d/e/g work on a remote agent; a peer coordinator keeps its fixed view", () => {
    const pick = (dashboard: DashboardComponent, label: string) => {
      dashboard.handleInput("/");
      const palette = assertDialog(dashboard.dialog, "fuzzy");
      palette.onSelect(palette.allItems.findIndex((item) => item.startsWith(label + " —")));
    };
    const { dashboard } = setup();
    selectByKey(dashboard, WORKER_KEY);
    for (const mode of ["AGENT LOG", "INITIAL PROMPT", "WATCHDOG LOG", "PROXY LOG", "DENIALS", "DIFF", "STATUS", "ERRORS", "TREE"] as const) {
      resetNotice(dashboard);
      pick(dashboard, mode);
      expect(dashboard.notice).toBeNull();
      expect(dashboard.currentMode).toBe(mode);
    }
    for (const [key, mode] of [["d", "DIFF"], ["e", "ERRORS"], ["g", "STATUS"]] as const) {
      resetNotice(dashboard);
      dashboard.handleInput(key);
      expect(dashboard.notice).toBeNull();
      expect(dashboard.currentMode).toBe(mode);
    }
    expect(keyOf(dashboard)).toBe(WORKER_KEY);

    const { dashboard: coordinator, service } = setup();
    coordinator.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    const [b] = links();
    service.set({ peers: [{ ...b!, pairedAt: "x" }], links: [b!] });
    selectByKey(coordinator, PEER_B + "/@system");
    const mode = coordinator.currentMode;
    for (const press of [() => pick(coordinator, "AGENT LOG"), () => coordinator.handleInput("d")]) {
      resetNotice(coordinator);
      press();
      expect(coordinator.notice).toBe("view mode is fixed for remote coordinators");
      expect(coordinator.currentMode).toBe(mode);
    }
  });

  test("remote favorites toggle locally, dim when offline, and survive a missing snapshot row", async () => {
    const { dashboard, service, local } = setup();
    const tree = dashboard.agentTree;
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Favorited abc-nick");
    tree.selectAgent(local);
    dashboard.syncSelectedAgent();
    dashboard.handleInput("3");
    const rows = () => treeRows(dashboard);
    const favorite = () => rows().find(row => row.includes("abc-nick"));
    expect(rows().map(stripAnsi)).toContain("▾ itsybitsy");
    expect(favorite()).toContain(YELLOW + "★" + RESET + ITALIC + " abc-nick");
    expect(rows().join("")).not.toContain("manager-def");
    expect(rows().join("")).not.toContain("No favorites");
    const peer = links()[0]!;
    service.set({ links: [{ ...peer, connected: false, connectedAt: null, lastError: "offline" }] });
    expect(favorite()).toContain(ITALIC + DIM + " abc-nick");
    service.set({ links: [{ ...peer, agents: [] }] });
    expect(favorite()).toBeUndefined();
    await flushPendingSave();
    expect((await loadLayout())?.favoriteAgentIds).toEqual([WORKER_KEY]);
    service.set({ links: [peer] });
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Unfavorited abc-nick");
    expect(tree.favoriteAgentIds.size).toBe(0);
    dashboard.handleInput("k");
    expect(favorite()).toBeUndefined();
    expect(service.calls).toEqual([]);
  });

  test("favoriting a remote manager shows its descendants under their shared local header", () => {
    const { dashboard, local } = setup();
    dashboard.setRepos([{ name: "ItsyBitsy", nickname: "Local label", path: local.repoPath }]);
    selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
    dashboard.handleInput(".");
    dashboard.agentTree.selectByRepoPath(local.repoPath);
    dashboard.syncSelectedAgent();
    dashboard.handleInput("3");
    const rows = treeRows(dashboard).map(row => stripAnsi(row).trimEnd());
    expect(rows).toEqual(["▾ Local label", expect.stringContaining("└── 棋 ★ manager-def"), expect.stringContaining("    └── ⚙ abc-nick")]);
  });

  test("a remote repo pin follows its registry name across peers under V", async () => {
    const { dashboard, service, local } = setup();
    const tree = dashboard.agentTree;
    const [first, second] = links();
    service.set({ links: [{ ...first!, repos: repos("App"), agents: [] }] });
    selectByKey(dashboard, repoKey("App"));
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Pinned App");
    tree.selectAgent(local);
    dashboard.syncSelectedAgent();
    await flushPendingSave();
    const saved = await loadLayout();
    expect(saved?.pinnedRemoteRepoNames).toEqual(["app"]);
    expect(saved?.pinnedRepoPaths).toEqual([]);
    expect(saved?.favoriteAgentIds).toEqual([]);
    const restored = makeDashboard();
    restored.applyLayout(saved!);
    expect([...restored.agentTree.pinnedRemoteRepoNames]).toEqual(["app"]);
    service.set({ links: [{ ...second!, repos: [{ registryName: "APP", displayName: "Renamed", remoteUrl: null, relPath: null }], agents: [] }] });
    for (const filter of ["non-empty", "running-only"] as const) {
      tree.setRepoFilter(filter);
      expect(treeRows(dashboard).map(stripAnsi)).toContain("⚲ Renamed");
    }
    selectByKey(dashboard, repoKey("APP"));
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Unpinned Renamed");
    tree.selectAgent(local);
    expect(treeRows(dashboard).join("")).not.toContain("Renamed");
    expect(tree.pinnedRemoteRepoNames.size).toBe(0);
    expect(service.calls).toEqual([]);
  });

  test("dot on either system coordinator gives the same informational notice", () => {
    const { dashboard } = setup();
    dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
    dashboard.agentTree.selectSystemCoordinator();
    dashboard.syncSelectedAgent();
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Select an agent or repo header");
    selectByKey(dashboard, PEER_B + "/@system");
    resetNotice(dashboard);
    dashboard.handleInput(".");
    expect(dashboard.notice).toBe("Select an agent or repo header");
    expect(dashboard.agentTree.favoriteAgentIds.size).toBe(0);
    expect(dashboard.agentTree.pinnedRemoteRepoNames.size).toBe(0);
  });

  test("without remote favorites, Favorites only keeps the selected peer row and its header", () => {
    const { dashboard } = setup();
    dashboard.handleInput("3");
    expect(treeRows(dashboard).map(stripAnsi).some((r) => r.includes("Laptop"))).toBe(false);
    dashboard.handleInput("1");
    selectByKey(dashboard, WORKER_KEY);
    dashboard.handleInput("3");
    const rows = treeRows(dashboard).map((r) => stripAnsi(r).trimEnd());
    expect(rows.filter((r) => /Laptop|▾|└──/.test(r))).toEqual([
      "▾ itsybitsy",
      expect.stringMatching(/^└── ⚙ abc-nick  running +\d+s$/),
    ]);
    expect(keyOf(dashboard)).toBe(WORKER_KEY);
  });

  test("poll updates redraw only a visible change in the Agents tab or TREE mode", () => {
    const dashboard = makeDashboard();
    const counter = countingTui();
    dashboard.setTui(counter.tui);
    const local = makeAgent("agent-1", "/repos/local");
    dashboard.onUpdate([local], [makeFlatAgent(local)], []);
    const service = new FakePeerService();
    dashboard.setPeerService(service);

    let renders = counter.renders();
    service.set({ links: links() });
    expect(counter.renders()).toBe(renders + 1);
    expect(treeRows(dashboard).map(stripAnsi).some((r) => r.includes("abc-nick"))).toBe(true);

    // Nothing the sections show: the same peers and lists, a dialog-only change.
    renders = counter.renders();
    service.set({ links: [...service.state.links] });
    service.set({ status: { kind: "starting" } });
    const connectedB = service.state.links[0]!;
    service.set({ links: [{ ...connectedB, lastOkAt: connectedB.lastOkAt! + 5_000 }, ...service.state.links.slice(1)] });
    expect(counter.renders()).toBe(renders);

    // Disk paths appear only in the selected agent's info. Poll errors appear only in Peers.
    const b = service.state.links[0]!;
    const c = service.state.links[1]!;
    service.set({ links: [{ ...b, agents: b.agents!.map((agent) => ({ ...agent, repoPath: "/elsewhere" })) },
      { ...c, coordinator: null, lastError: "still unreachable" }, ...service.state.links.slice(2)] });
    expect(counter.renders()).toBe(renders);

    // The Teams tab draws no section: rebuilt, but no render.
    dashboard.setSidebarMode("teams");
    service.set({ links: [{ ...service.state.links[0]!, connected: false }, ...service.state.links.slice(1)] });
    expect(counter.renders()).toBe(renders);
    expect(dashboard.agentTree.visibleList.find((r) => r.kind === "remote-agent" && r.peerId === PEER_B)).toMatchObject({ linkStatus: "offline" });
    // TREE mode draws the Agents tree in the main area, whatever the tab.
    dashboard.jumpToMode("TREE");
    renders = counter.renders();
    service.set({ links: [{ ...service.state.links[0]!, connected: true }, ...service.state.links.slice(1)] });
    expect(counter.renders()).toBe(renders + 1);
  });

  test("a selected remote row that its peer drops moves the selection, and the panes follow", () => {
    const { dashboard, service, local } = setup();
    selectByKey(dashboard, repoKey("other-repo"));
    service.set({ links: [] });
    expect(keyOf(dashboard)).toBeNull();
    expect(dashboard.selectedAgent).toBe(local);
    expect(dashboard.infoPanel.remote).toBeNull();
    expect(dashboard.infoPanel.agent).toBe(local);
  });

  describe("peer questions (SPEC §20.5)", () => {
    const asked = (agent: string, repo: string): RemoteQuestion =>
      ({ id: `q-${agent}`, agent, repoRegistryName: repo, question: `${agent} asks?\nsecond line`, timestamp: "2026-11-24T10:00:00Z" });
    const footer = (dashboard: DashboardComponent) => ((dashboard as any).statusBar.render(WIDTH) as string[]).map(stripAnsi).join("\n");
    const listed = (dashboard: DashboardComponent) => dashboard.rightPane.questions.map((q) => `${q.peer?.name ?? "local"}:${q.agent}`);
    const screen = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH).join("\n"));

    /**
     * setup() with the local agent asking a question, Laptop B's worker-abc
     * asking one (and one for an agent it has no row for), and offline
     * Laptop C's agent-1 asking one. `peerAgentAt` moves Laptop B's agent-1
     * to that path.
     */
    function setupQuestions(peerAgentAt?: string) {
      const { dashboard, service, local } = setup();
      dashboard.onUpdate([local], [makeFlatAgent(local)], [
        { id: "q-local", agent: local.id, question: "Local asks?", timestamp: "2026-11-24T09:00:00Z", status: "pending", repoPath: local.repoPath },
      ]);
      const [b, c, d] = links();
      const agents = b!.agents!.map((agent) => agent.id === "agent-1" && peerAgentAt ? { ...agent, repoPath: peerAgentAt } : agent);
      service.set({ links: [
        { ...b!, agents, questions: [asked("worker-abc", "itsybitsy"), asked("gone", "itsybitsy"), ...peerAgentAt ? [asked("agent-1", "other-repo")] : []] },
        { ...c!, questions: [asked("agent-1", "app")] },
        d!,
      ] });
      return { dashboard, service, local };
    }

    test("follow the local questions in the list and the count, from connected peers only, and turn the name red", () => {
      const { dashboard, service, local } = setupQuestions();
      expect(listed(dashboard)).toEqual(["local:agent-1", "Laptop B:worker-abc"]);
      expect(dashboard.rightPane.questions[1]).toMatchObject({
        id: "q-worker-abc", question: "worker-abc asks?\nsecond line", repoPath: "/remote/itsybitsy",
        peer: { id: PEER_B, name: "Laptop B", repo: "itsybitsy" },
      });
      expect(footer(dashboard)).toContain("q: questions (2)");
      expect([...dashboard.agentTree.questionAgentKeys]).toEqual([dashboard.agentTree.agentKey(local), WORKER_KEY]);
      expect(treeRows(dashboard).some((row) => row.includes(RED + "abc-nick"))).toBe(true);

      // A new local list keeps the peer's after it.
      dashboard.onUpdate([local], [makeFlatAgent(local)], []);
      expect(listed(dashboard)).toEqual(["Laptop B:worker-abc"]);
      expect(footer(dashboard)).toContain("q: questions (1)");

      // Laptop B drops: its question and red name go with it.
      const [b, ...rest] = service.state.links;
      service.set({ links: [{ ...b!, connected: false, connectedAt: null, lastError: "timed out" }, ...rest] });
      expect(listed(dashboard)).toEqual([]);
      expect(footer(dashboard)).not.toContain("q: questions (");
      expect(dashboard.agentTree.questionAgentKeys.size).toBe(0);
    });

    test("g on a remote-only header left in QUESTIONS jumps to STATUS, not to a question it hides", () => {
      const { dashboard } = setupQuestions();
      dashboard.handleInput("q");
      selectByKey(dashboard, repoKey("other-repo"));
      expect(dashboard.currentMode).toBe("QUESTIONS");
      expect(dashboard.rightPane.filteredQuestions.length).toBeGreaterThan(0);
      resetNotice(dashboard);
      dashboard.handleInput("g");
      expect(keyOf(dashboard)).toBe(repoKey("other-repo"));
      expect(dashboard.currentMode).toBe("STATUS");
      expect(dashboard.notice).toBeNull();
    });

    test("with no agent selected every question is listed, a peer's under its machine, and g selects its remote row", () => {
      const { dashboard } = setupQuestions();
      dashboard.agentTree.deselect();
      dashboard.syncSelectedAgent();
      dashboard.handleInput("q");
      const text = screen(dashboard);
      expect(text).toContain("agent-1: Local asks?");
      expect(text).toContain("Laptop B/worker-abc: worker-abc asks?");
      expect(text).toContain("second line");
      dashboard.setQuestionsFocused(true);
      dashboard.handleInput("j");
      dashboard.handleInput("g");
      expect(keyOf(dashboard)).toBe(WORKER_KEY);
      expect(dashboard.activeSelectionSource).toBe("agents");
      expect(dashboard.currentMode).toBe("AGENT LOG");
    });

    test("q on a remote agent shows its questions full-width and pauses its pane read while they show", () => {
      const { dashboard } = setupQuestions();
      const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
      const timers = new Set<() => void>();
      (dashboard as any).remotePanePoller.every = (_ms: number, tick: () => void) => {
        timers.add(tick);
        return () => timers.delete(tick);
      };
      try {
        selectByKey(dashboard, WORKER_KEY);
        expect(timers.size).toBe(1);
        resetNotice(dashboard);
        dashboard.handleInput("q");
        expect(dashboard.notice).toBeNull();
        expect(dashboard.currentMode).toBe("QUESTIONS");
        expect(timers.size).toBe(0);
        const text = screen(dashboard);
        expect(text).toContain("Laptop B/worker-abc: worker-abc asks?");
        expect(text).not.toContain("Local asks?");
        expect(text).not.toContain(REMOTE_RIGHT_PANE_TEXT);
        expect(text).not.toContain("peer capture");
        // p/n cycle out to the split view and its read, and back to the same
        // questions. `p` reaches STATUS: `n` reaches DIFF, which is full width
        // since plan Phase 8.
        dashboard.handleInput("p");
        expect(dashboard.currentMode).not.toBe("QUESTIONS");
        expect(timers.size).toBe(1);
        dashboard.handleInput("n");
        expect(dashboard.currentMode).toBe("QUESTIONS");
        expect(timers.size).toBe(0);
        expect(screen(dashboard)).toContain("Laptop B/worker-abc: worker-abc asks?");

        selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
        expect(dashboard.currentMode).toBe("QUESTIONS");
        expect(screen(dashboard)).toContain("No pending questions for Laptop B/manager-def");
      } finally {
        running.mockRestore();
        dashboard.stopPolling();
      }
    });

    test("Enter answers with the remote send, then acknowledges on the peer; a failed acknowledge never resends", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("q");
      dashboard.handleInput("\r");
      const dialog = assertDialog(dashboard.dialog, "textarea");
      expect(dialog.prompt).toBe("Answer Laptop B/worker-abc's question:");
      service.acknowledgeRemoteQuestion.mockRejectedValueOnce(new Error("Laptop B is disconnected"));
      dialog.onSubmit("Yes, ship it");
      await waitFor(() => !dialog.inFlight && service.acknowledgeRemoteQuestion.mock.calls.length === 1);
      expect(service.sendRemoteMessage.mock.calls.map((call) => call.slice(0, 2))).toMatchObject([[PEER_B, {
        from: { kind: "user" }, target: { kind: "agent", repo: "itsybitsy", agent: "worker-abc" }, message: "Yes, ship it", files: [],
      }]]);
      expect(dashboard.dialog).toBe(dialog);
      expect(dashboard.notice).toBe("Answered Laptop B/worker-abc, but acknowledge failed: Laptop B is disconnected");
      expect(listed(dashboard)).toContain("Laptop B:worker-abc");

      // The retry acknowledges only.
      dialog.onSubmit("Yes, ship it");
      await waitFor(() => dashboard.dialog === null);
      expect(service.sendRemoteMessage).toHaveBeenCalledTimes(1);
      expect(service.acknowledgeRemoteQuestion.mock.calls).toEqual([
        [PEER_B, "itsybitsy", "q-worker-abc"], [PEER_B, "itsybitsy", "q-worker-abc"],
      ]);
      expect(dashboard.notice).toBe("Answered Laptop B/worker-abc");
      expect(listed(dashboard)).toEqual(["local:agent-1"]);
    });

    test("an answer naming a file asks for attachments over the answer dialog, which comes back until the acknowledge", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ib-dashboard-answer-"));
      try {
        const file = join(dir, "log.txt");
        await Bun.write(file, "log");
        const { dashboard, service } = setupQuestions();
        selectByKey(dashboard, WORKER_KEY);
        dashboard.handleInput("q");
        dashboard.handleInput("\r");
        const dialog = assertDialog(dashboard.dialog, "textarea");
        const answer = `See ${file}`;
        dialog.onSubmit(answer);
        await waitFor(() => dashboard.dialog?.type === "multi-select");
        dashboard.handleInput("\x1b");
        expect(dashboard.dialog).toBe(dialog);
        await waitFor(() => !dialog.inFlight);
        expect(dashboard.notice).toBe("Send cancelled");
        expect(service.sendRemoteMessage).not.toHaveBeenCalled();
        expect(service.acknowledgeRemoteQuestion).not.toHaveBeenCalled();

        dialog.onSubmit(answer);
        await waitFor(() => dashboard.dialog?.type === "multi-select");
        dashboard.handleInput("\r");
        expect(dashboard.dialog).toBe(dialog);
        await waitFor(() => dashboard.dialog === null);
        expect(service.sendRemoteMessage.mock.calls.map(call => call[1])).toMatchObject([{ message: answer, files: [] }]);
        expect(service.acknowledgeRemoteQuestion).toHaveBeenCalledTimes(1);
        expect(dashboard.notice).toBe("Answered Laptop B/worker-abc");
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

    test("Esc cancels a pending send first, then acknowledges, and the question leaves at once until a poll drops it", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("q");
      service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) => new Promise((_resolve, reject) => {
        transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason));
      }));
      dashboard.handleInput("s");
      assertDialog(dashboard.dialog, "textarea").onSubmit("hello");
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      dashboard.closeDialog();
      dashboard.handleInput("\x1b");
      await waitFor(() => dashboard.notice === "Send cancelled");
      expect(service.acknowledgeRemoteQuestion).not.toHaveBeenCalled();
      // The cancelled send's dialog comes back with its draft; Esc closes it.
      await waitFor(() => dashboard.dialog?.type === "textarea");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();

      service.acknowledgeRemoteQuestion.mockRejectedValueOnce(new Error("Question 'q-worker-abc' not found"));
      dashboard.handleInput("\x1b");
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe("Acknowledge failed: Question 'q-worker-abc' not found");
      expect(listed(dashboard)).toContain("Laptop B:worker-abc");

      dashboard.handleInput("\x1b");
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe("Acknowledged q-worker-abc");
      expect(service.acknowledgeRemoteQuestion.mock.calls.at(-1)).toEqual([PEER_B, "itsybitsy", "q-worker-abc"]);
      expect(listed(dashboard)).toEqual(["local:agent-1"]);
      expect(dashboard.agentTree.questionAgentKeys.has(WORKER_KEY)).toBe(false);
      expect(screen(dashboard)).toContain("No pending questions for Laptop B/worker-abc");

      // A poll that still lists it keeps it hidden; one that drops it forgets it.
      const [b, ...rest] = service.state.links;
      service.set({ links: [{ ...b!, questions: [...b!.questions!] }, ...rest] });
      expect(listed(dashboard)).toEqual(["local:agent-1"]);
      service.set({ links: [{ ...b!, questions: [] }, ...rest] });
      service.set({ links: [{ ...b!, questions: [asked("worker-abc", "itsybitsy")] }, ...rest] });
      expect(listed(dashboard)).toEqual(["local:agent-1", "Laptop B:worker-abc"]);
    });

    /** Open the answer dialog for the selected remote agent's question and press Send on `draft`. */
    function submitAnswer(dashboard: DashboardComponent, draft: string) {
      dashboard.handleInput("q");
      dashboard.handleInput("\r");
      const dialog = assertDialog(dashboard.dialog, "textarea");
      for (const ch of draft) dashboard.handleInput(ch);
      dashboard.handleInput("\x1b[Z");
      dashboard.handleInput("\r");
      return dialog;
    }

    test("a failed answer send keeps the dialog and its draft, and acknowledges nothing", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      service.sendRemoteMessage.mockRejectedValueOnce(new Error("Laptop B is disconnected"));
      const dialog = submitAnswer(dashboard, "yes");
      await waitFor(() => dashboard.notice === "Laptop B is disconnected" && !dialog.inFlight);
      expect(service.sendRemoteMessage).toHaveBeenCalledTimes(1);
      expect(dashboard.dialog).toBe(dialog);
      expect(dialog.buffer.getText()).toBe("yes");
      expect(service.acknowledgeRemoteQuestion).not.toHaveBeenCalled();
      expect(listed(dashboard)).toContain("Laptop B:worker-abc");
    });

    test("Esc while the answer is sending cancels it, keeps the draft and acknowledges nothing", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) =>
        new Promise((_, reject) => transfer!.signal!.addEventListener("abort", () => reject(transfer!.signal!.reason))));
      const dialog = submitAnswer(dashboard, "yes");
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      expect(dialog.inFlight).toBe(true);
      dashboard.handleInput("\x1b");
      await waitFor(() => dashboard.notice === "Send cancelled" && !dialog.inFlight);
      expect(dashboard.dialog).toBe(dialog);
      expect(dialog.buffer.getText()).toBe("yes");
      expect(service.acknowledgeRemoteQuestion).not.toHaveBeenCalled();
      expect(listed(dashboard)).toContain("Laptop B:worker-abc");
    });

    test("once the answer is written, its dialog says it waits for the peer and Esc cannot cancel", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      const result = Promise.withResolvers<string>();
      let sent: (() => void) | undefined;
      service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) => {
        sent = transfer!.onSent;
        return result.promise;
      });
      const dialog = submitAnswer(dashboard, "yes");
      await waitFor(() => sent !== undefined);
      const overlay = () => stripAnsi(((dashboard as any).dialogOverlay.render(80) as string[]).join("\n"));
      expect(overlay()).toContain("Sending… Esc: cancel");
      sent!();
      expect(overlay()).not.toContain("Esc: cancel");
      expect(overlay()).toContain("Waiting for Laptop B to confirm…");
      // Aborting now would only leave the answer's outcome unknown, inviting a duplicate.
      dashboard.handleInput("\x1b");
      expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
      expect(service.sendRemoteMessage.mock.calls[0]![3]!.signal!.aborted).toBe(false);
      expect(dashboard.dialog).toBe(dialog);
      expect(dialog.inFlight).toBe(true);
      // Accepted: the note goes while the question is acknowledged.
      const acknowledged = Promise.withResolvers<void>();
      service.acknowledgeRemoteQuestion.mockImplementationOnce(() => acknowledged.promise);
      result.resolve(service.sendRemoteMessage.mock.calls[0]![1].id);
      await waitFor(() => service.acknowledgeRemoteQuestion.mock.calls.length === 1);
      expect(overlay()).not.toContain("Waiting for");
      acknowledged.resolve();
      await waitFor(() => dashboard.notice === "Answered Laptop B/worker-abc");
      expect(dashboard.dialog).toBeNull();
    });

    test("a written answer that then fails leaves no waiting note for the retry", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      service.sendRemoteMessage.mockImplementationOnce(async (_peer, _header, _source, transfer) => {
        transfer!.onSent!();
        throw new Error("Agent not found: worker-abc");
      });
      const dialog = submitAnswer(dashboard, "yes");
      await waitFor(() => dashboard.notice === "Agent not found: worker-abc" && !dialog.inFlight);
      expect(dialog.inFlightNote).toBeUndefined();
      expect(dialog.buffer.getText()).toBe("yes");
      const pending = Promise.withResolvers<string>();
      service.sendRemoteMessage.mockImplementationOnce(() => pending.promise);
      dashboard.handleInput("\r");
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 2);
      const overlay = stripAnsi(((dashboard as any).dialogOverlay.render(80) as string[]).join("\n"));
      expect(overlay).toContain("Sending… Esc: cancel");
      pending.resolve(service.sendRemoteMessage.mock.calls[1]![1].id);
      await waitFor(() => dashboard.notice === "Answered Laptop B/worker-abc");
    });

    test("Esc on the questions while a written send waits says it cannot cancel, and acknowledges nothing", async () => {
      const { dashboard, service } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      dashboard.handleInput("q");
      const result = Promise.withResolvers<string>();
      service.sendRemoteMessage.mockImplementationOnce((_peer, _header, _source, transfer) => {
        transfer!.onSent!();
        return result.promise;
      });
      dashboard.handleInput("s");
      assertDialog(dashboard.dialog, "textarea").onSubmit("hello");
      await waitFor(() => service.sendRemoteMessage.mock.calls.length === 1);
      expect(dashboard.dialog).toBeNull();
      dashboard.handleInput("\x1b");
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe("Cannot cancel: waiting for Laptop B to confirm");
      expect(service.acknowledgeRemoteQuestion).not.toHaveBeenCalled();
      expect(service.sendRemoteMessage.mock.calls[0]![3]!.signal!.aborted).toBe(false);
      result.resolve(service.sendRemoteMessage.mock.calls[0]![1].id);
      await waitFor(() => dashboard.notice?.startsWith("Sent to Laptop B/") === true);
      expect(listed(dashboard)).toContain("Laptop B:worker-abc");
    });

    test("; and l scroll a remote agent's questions, not its hidden capture", () => {
      const { dashboard } = setupQuestions();
      selectByKey(dashboard, WORKER_KEY);
      const pane = (dashboard as any).remotePane;
      dashboard.handleInput("q");
      dashboard.handleInput(";");
      expect(pane.captureView.scrollBack).toBe(0);
      expect(dashboard.rightPane.scrollOffset).toBeGreaterThan(0);
      dashboard.handleInput("l");
      expect(dashboard.rightPane.scrollOffset).toBe(0);
      // In the split view `;` scrolls the capture again. `p` reaches STATUS:
      // `n` reaches DIFF, which is full width since plan Phase 8.
      dashboard.handleInput("p");
      dashboard.handleInput(";");
      expect(pane.captureView.scrollBack).toBeGreaterThan(0);
    });

    test("the palette's QUESTIONS entry passes the guard as q: allowed on a remote agent, refused on a remote header", () => {
      const { dashboard } = setupQuestions();
      const runQuestions = () => {
        dashboard.handleInput("/");
        const palette = assertDialog(dashboard.dialog, "fuzzy");
        palette.onSelect(palette.allItems.findIndex((item) => item.startsWith("QUESTIONS")));
      };
      selectByKey(dashboard, WORKER_KEY);
      resetNotice(dashboard);
      runQuestions();
      expect(dashboard.notice).toBeNull();
      expect(dashboard.currentMode).toBe("QUESTIONS");
      expect(screen(dashboard)).toContain("Laptop B/worker-abc: worker-abc asks?");

      dashboard.handleInput("n");
      const mode = dashboard.currentMode;
      selectByKey(dashboard, repoKey("other-repo"));
      runQuestions();
      expect(dashboard.notice).toBe(REMOTE_READ_ONLY_NOTICE);
      expect(dashboard.currentMode).toBe(mode);
    });

    test("a local agent with the peer agent's id and path never gets the peer's question", () => {
      const { dashboard, local } = setupQuestions("/repos/local");
      expect(local.repoPath).toBe("/repos/local");
      expect(dashboard.selectedAgent).toBe(local);
      dashboard.handleInput("q");
      expect(dashboard.rightPane.filteredQuestions.map((q) => q.id)).toEqual(["q-local"]);
      expect(screen(dashboard)).not.toContain("Laptop B/agent-1");
      expect(dashboard.agentTree.questionAgentKeys.has(agentKey(PEER_B, "other-repo", "agent-1"))).toBe(true);
      dashboard.onUpdate([local], [makeFlatAgent(local)], []);
      expect(dashboard.rightPane.filteredQuestions).toEqual([]);
      expect(screen(dashboard)).toContain("No pending questions for agent-1");
      expect(dashboard.agentTree.questionAgentKeys.has(dashboard.agentTree.agentKey(local))).toBe(false);
      resetNotice(dashboard);
      dashboard.handleInput("\r");
      dashboard.handleInput("\x1b");
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.notice).toBeNull();
    });
  });

  // Plan Phase 5: runRemoteRowCommand and runRemotePermissions share one
  // helper for the pending-command bookkeeping (withPendingCommand).
  describe("pending commands on a remote agent", () => {
    const MANAGER_KEY = agentKey(PEER_B, "itsybitsy", "manager-def");
    const rowOf = (dashboard: DashboardComponent, id: string) => dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", id)!;
    const header = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH)[0]!);
    const pendingCount = (dashboard: DashboardComponent) => (dashboard as any).pendingLifecycle.size as number;

    test("without a peer service each command refuses with its own text and leaves nothing pending", async () => {
      const { dashboard } = setup();
      const worker = rowOf(dashboard, "worker-abc");
      dashboard.peerService = null;
      await expect(dashboard.runRemoteRowCommand(worker, { action: "retire" })).rejects.toThrow("Remote lifecycle commands are unavailable");
      await expect(dashboard.runRemotePermissions(worker, {})).rejects.toThrow("Remote permissions are unavailable");
      expect(pendingCount(dashboard)).toBe(0);
    });

    test("under the startup caller's denial each command refuses in its own words and never asks the peer", async () => {
      const { dashboard, service } = setup();
      const worker = rowOf(dashboard, "worker-abc");
      const reason = "Remote starts require a human caller";
      service.remoteStartDenial = reason;
      const run = spyOn(service, "runRemoteLifecycle");
      await expect(dashboard.runRemoteRowCommand(worker, { action: "merge", checkOnly: true })).rejects.toThrow(remoteLifecycleDenial(reason, "merge"));
      await expect(dashboard.runRemoteRowCommand(worker, { action: "pause" })).rejects.toThrow(remoteLifecycleDenial(reason, "pause"));
      await expect(dashboard.runRemotePermissions(worker, {})).rejects.toThrow(remotePermissionDenial(reason));
      expect(run).not.toHaveBeenCalled();
      expect(service.remotePermissions).not.toHaveBeenCalled();
      expect(pendingCount(dashboard)).toBe(0);
    });

    test("one command at a time per agent, across both kinds, each shown in the header until it settles, a failure included", async () => {
      const { dashboard, service } = setup();
      const worker = rowOf(dashboard, "worker-abc");
      const read = Promise.withResolvers<RemotePermissionOutcome>();
      service.remotePermissions.mockImplementationOnce(() => read.promise);
      const reading = dashboard.runRemotePermissions(worker, {});
      expect(header(dashboard)).toContain(`permissions ${WORKER_KEY}…`);

      // A request that got through would settle at once, so a missing refusal fails here, not by a timeout.
      const run = spyOn(service, "runRemoteLifecycle").mockResolvedValue({ output: "" });
      const refusal = `A remote command is already pending for ${WORKER_KEY}`;
      await expect(dashboard.runRemoteRowCommand(worker, { action: "retire" })).rejects.toThrow(refusal);
      await expect(dashboard.runRemotePermissions(worker, { canSpawnChildren: true })).rejects.toThrow(refusal);
      expect(run).not.toHaveBeenCalled();
      expect(service.remotePermissions).toHaveBeenCalledTimes(1);

      // Another agent on the same peer is not held up.
      const check = Promise.withResolvers<{ output: string }>();
      run.mockImplementationOnce(() => check.promise);
      const managerCheck = dashboard.runRemoteRowCommand(rowOf(dashboard, "manager-def"), { action: "merge", checkOnly: true });
      expect(run.mock.calls).toEqual([[PEER_B, { id: "manager-def", repo: "itsybitsy", action: "merge", checkOnly: true }]]);
      expect(header(dashboard)).toContain(`merge-check ${MANAGER_KEY}…`);

      read.resolve({ canSpawnChildren: false });
      expect(await reading).toEqual({ canSpawnChildren: false });
      expect(header(dashboard)).not.toContain(`permissions ${WORKER_KEY}…`);

      check.reject(new Error("Laptop B is disconnected"));
      await expect(managerCheck).rejects.toThrow("Laptop B is disconnected");
      expect(header(dashboard)).not.toContain("merge-check");
      expect(pendingCount(dashboard)).toBe(0);

      // Settled, the agent takes a new command.
      run.mockResolvedValueOnce({ output: "" });
      expect(await dashboard.runRemoteRowCommand(worker, { action: "pause" })).toBe("");
      expect(dashboard.notice).toBe(`${WORKER_KEY} paused`);
    });

    // Review round 1 of Phase 6: the handle's answer and the handler's dialog
    // are two steps with promise boundaries between them, so the "still
    // wanted" check must sit right before the dialog opens. Each case lets
    // the peer answer, then, after `depth` microtasks, selects another row or
    // opens another dialog: whenever that happens before the dialog opened,
    // the dialog must never open (SPEC §20.5: "a read answered once another
    // dialog is open or another row is selected opens nothing").
    const DEPTHS = Array.from({ length: 24 }, (_, depth) => depth);
    const isOpen = (dashboard: DashboardComponent, type: "confirm" | "add-permission" | "fuzzy") => dashboard.dialog?.type === type;
    // `r`'s candidates read too (plan Phase 10).
    for (const [key, type] of [["m", "confirm"], ["b", "add-permission"], ["r", "fuzzy"]] as const) {
      for (const meanwhile of ["selects another row", "opens another dialog"] as const) {
        test(`${key}: a peer answer that arrives just as the user ${meanwhile} opens nothing, at every microtask depth`, async () => {
          let reachedBeforeOpen = 0;
          for (const depth of DEPTHS) {
            const { dashboard, service } = setup();
            selectByKey(dashboard, WORKER_KEY);
            const answer = Promise.withResolvers<void>();
            if (key === "m") spyOn(service, "runRemoteLifecycle").mockImplementation(() => answer.promise.then(() => ({ output: "Ready to merge" })));
            else if (key === "b") service.remotePermissions.mockImplementationOnce(() => answer.promise.then(() => ({ canSpawnChildren: true })));
            else service.fetchReassignCandidates.mockImplementationOnce(() => answer.promise.then(() => ["manager-def"]));
            dashboard.handleInput(key);
            answer.resolve();
            for (let i = 0; i < depth; i++) await Promise.resolve();
            if (isOpen(dashboard, type)) continue;
            reachedBeforeOpen++;
            if (meanwhile === "selects another row") selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
            else dashboard.showDialog({ type: "help", lines: ["help"] });
            await Bun.sleep(0);
            await dashboard.flushPendingActions();
            expect({ depth, dialog: dashboard.dialog?.type ?? null }).toEqual({ depth, dialog: meanwhile === "opens another dialog" ? "help" : null });
          }
          // The early depths reach the gap the review found, before the dialog opens.
          expect(reachedBeforeOpen).toBeGreaterThan(2);
        });
      }
    }
  });
  // Plan Phase 12 item 7: [Send Esc] in a remote agent's `s` dialog reaches
  // the agent through its machine (SPEC §20.4 "Remote Esc").
  describe("[Send Esc] on a remote agent", () => {
    const header = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH)[0]!);
    const pendingCount = (dashboard: DashboardComponent) => (dashboard as any).pendingLifecycle.size as number;
    const sendKeys = () => spawns.filter(cmd => cmd[0] === "tmux" && cmd[1] === "send-keys");

    /** `s`, then Shift+Tab twice from the editor to [Send Esc], then Enter. */
    function pressSendEsc(dashboard: DashboardComponent) {
      dashboard.handleInput("s");
      const send = assertDialog(dashboard.dialog, "textarea");
      expect(send.onSendEsc).toBeFunction();
      dashboard.handleInput("\x1b[Z");
      dashboard.handleInput("\x1b[Z");
      expect(send.focusedButton).toBe("esc");
      dashboard.handleInput("\r");
    }

    test("closes the dialog, is pending in the header, asks the row's peer for its repo and id, then shows the outcome", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const sent = Promise.withResolvers<void>();
      service.sendRemoteEsc.mockImplementationOnce(() => sent.promise);
      pressSendEsc(dashboard);
      expect(dashboard.dialog).toBeNull();
      expect(header(dashboard)).toContain(`send-esc ${WORKER_KEY}…`);
      expect(service.sendRemoteEsc.mock.calls).toEqual([[PEER_B, { repo: "itsybitsy", id: "worker-abc" }]]);

      // One command per agent: a second press while it is pending asks nothing.
      pressSendEsc(dashboard);
      await waitFor(() => dashboard.notice === `Failed to send Esc to Laptop B/abc-nick: A remote command is already pending for ${WORKER_KEY}`,
        { message: "the pending refusal" });
      expect(service.sendRemoteEsc).toHaveBeenCalledTimes(1);

      sent.resolve();
      await waitFor(() => dashboard.notice === "Sent Esc to Laptop B/abc-nick", { message: "the sent notice" });
      expect(header(dashboard)).not.toContain("send-esc");
      expect(pendingCount(dashboard)).toBe(0);

      service.sendRemoteEsc.mockRejectedValueOnce(new Error("No active tmux session"));
      pressSendEsc(dashboard);
      await waitFor(() => dashboard.notice === "Failed to send Esc to Laptop B/abc-nick: No active tmux session", { message: "the failure notice" });
      expect(pendingCount(dashboard)).toBe(0);
      expect(sendKeys()).toEqual([]);
    });

    test("the startup caller's denial and a missing peer service refuse without asking the peer", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      service.remoteStartDenial = "Remote starts are disabled inside tmux";
      pressSendEsc(dashboard);
      await waitFor(() => dashboard.notice === "Failed to send Esc to Laptop B/abc-nick: Remote sends are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux",
        { message: "the caller denial" });
      expect(service.sendRemoteEsc).not.toHaveBeenCalled();
      expect(pendingCount(dashboard)).toBe(0);

      const worker = dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", "worker-abc")!;
      dashboard.peerService = null;
      await expect(dashboard.runRemoteEsc(worker)).rejects.toThrow("Remote Esc is unavailable");
      expect(pendingCount(dashboard)).toBe(0);
    });

    test("a local and a remote agent with the same id each reach only their own Esc", async () => {
      const { dashboard, service } = setup();
      // The local agent-1 is selected: its Esc is this machine's send-keys, never the peer.
      expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-1");
      dashboard.handleInput("s");
      assertDialog(dashboard.dialog, "textarea").onSendEsc!();
      await dashboard.flushPendingActions();
      await waitFor(() => sendKeys().length === 1, { message: "the local send-keys" });
      expect(sendKeys()[0]).toEqual(["tmux", "send-keys", "-t", expect.stringContaining("itsybitsy-abcdef01-agent-1"), "Escape"]);
      expect(service.sendRemoteEsc).not.toHaveBeenCalled();

      // Laptop B's agent-1: its machine, by its own repo, and no local send-keys.
      service.sendRemoteEsc.mockResolvedValueOnce(undefined);
      selectByKey(dashboard, agentKey(PEER_B, "other-repo", "agent-1"));
      pressSendEsc(dashboard);
      await waitFor(() => dashboard.notice === "Sent Esc to Laptop B/agent-1", { message: "the remote notice" });
      expect(service.sendRemoteEsc.mock.calls).toEqual([[PEER_B, { repo: "other-repo", id: "agent-1" }]]);
      expect(sendKeys()).toHaveLength(1);
    });

    test("pending Escapes to same-named peer coordinators are independent", async () => {
      const { dashboard, service } = setup();
      const first = Promise.withResolvers<void>();
      service.sendRemoteEsc.mockImplementationOnce(() => first.promise).mockResolvedValueOnce(undefined);
      const host = { kind: "remote-coordinator", peerName: "Laptop", state: "running", linkStatus: "connected", connectedAt: null, lastOkAt: null } as const;
      const pending = dashboard.runRemoteEsc({ ...host, peerId: PEER_B });
      try {
        await dashboard.runRemoteEsc({ ...host, peerId: PEER_C });
        expect(service.sendRemoteEsc.mock.calls).toEqual([[PEER_B, { id: "@system" }], [PEER_C, { id: "@system" }]]);
      } finally {
        first.resolve();
        await pending;
      }
    });

    test("the peer coordinator dialog sends Escape to that peer’s @system session", async () => {
      const { dashboard, service } = setup();
      service.sendRemoteEsc.mockResolvedValueOnce(undefined);
      dashboard.onUpdate([], [{ kind: "system-coordinator", state: "running", age: "1m" }], []);
      const running = spyOn((dashboard as any).tmuxPoller, "isRunning").mockReturnValue(true);
      try {
        selectByKey(dashboard, PEER_B + "/@system");
        dashboard.handleInput("s");
        const send = assertDialog(dashboard.dialog, "textarea");
        expect(send.prompt).toBe("Send message to Laptop B/@system:");
        expect(stripAnsi((dashboard as any).dialogOverlay.render(80).join("\n"))).toContain("[ Send Esc ]");
        dashboard.handleInput("\x1b[Z");
        expect(send.focusedButton).toBe("esc");
        dashboard.handleInput("\r");
        expect(dashboard.dialog).toBeNull();
        expect(service.sendRemoteEsc.mock.calls).toEqual([[PEER_B, { id: "@system" }]]);
        await waitFor(() => dashboard.notice === "Sent Esc to Laptop B/@system", { message: "the coordinator Esc acknowledgement" });
        expect(sendKeys()).toEqual([]);
      } finally {
        running.mockRestore();
        dashboard.stopPolling();
      }
    });
  });

  // Plan Phase 10: `N`, `!` and `r` on a remote agent, with the local
  // dialogs and notices, naming the agent by <peer>/<repo>/<id>, each request
  // a pending command through its machine (SPEC §20.4 "Remote nickname, nuke
  // and reassign").
  describe("N, ! and r on a remote agent", () => {
    const header = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH)[0]!);
    const NO_PARENT = "(No parent - make root)";
    const target = { id: "worker-abc", repo: "itsybitsy" };

    test("N opens the local nickname dialog pre-filled with the peer's nickname, then sets and clears it on the peer", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const run = spyOn(service, "runRemoteLifecycle");
      dashboard.handleInput("N");
      const input = assertDialog(dashboard.dialog, "input");
      expect(input.prompt).toBe(`Nickname for ${WORKER_KEY} (empty to clear):`);
      expect(input.value).toBe("abc-nick");
      expect(input.sanitize).toBe(sanitizeAgentNameInput);
      expect(run).not.toHaveBeenCalled();
      const pending = Promise.withResolvers<{ output: string }>();
      run.mockReturnValueOnce(pending.promise);
      input.onSubmit("  scout ");
      expect(dashboard.dialog).toBeNull();
      expect(run.mock.calls).toEqual([[PEER_B, { ...target, action: "nickname", nickname: "scout" }]]);
      expect(header(dashboard)).toContain(`nickname ${WORKER_KEY}…`);
      pending.resolve({ output: "" });
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nicknamed ${WORKER_KEY} "scout"`);
      expect(header(dashboard)).not.toContain(`nickname ${WORKER_KEY}…`);

      // Empty clears.
      run.mockResolvedValueOnce({ output: "" });
      dashboard.handleInput("N");
      assertDialog(dashboard.dialog, "input").onSubmit("");
      await dashboard.flushPendingActions();
      expect(run.mock.calls.at(-1)).toEqual([PEER_B, { ...target, action: "nickname", nickname: null }]);
      expect(dashboard.notice).toBe(`Cleared nickname for ${WORKER_KEY}`);

      // A collision the peer finds is the local failure notice.
      run.mockRejectedValueOnce(new Error('Error: nickname "scout" is already used by agent other-1'));
      dashboard.handleInput("N");
      assertDialog(dashboard.dialog, "input").onSubmit("scout");
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nickname failed: Error: nickname "scout" is already used by agent other-1`);
    });

    test("N on a remote agent without a nickname pre-fills empty", () => {
      const { dashboard } = setup();
      selectByKey(dashboard, agentKey(PEER_B, "itsybitsy", "manager-def"));
      dashboard.handleInput("N");
      expect(assertDialog(dashboard.dialog, "input").value).toBe("");
    });

    test("! opens the local FORCE KILL confirm, then nukes on the peer and shows its teardown warnings in their own dialog", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const run = spyOn(service, "runRemoteLifecycle");
      dashboard.handleInput("!");
      const confirm = assertDialog(dashboard.dialog, "confirm");
      expect(confirm.prompt).toBe(`${RED}FORCE KILL ${WORKER_KEY}? This cannot be undone.${RESET}`);
      expect(confirm.confirmLabel).toBe("Nuke");
      expect(confirm.focusedButton).toBe("cancel");
      dashboard.closeDialog();
      expect(run).not.toHaveBeenCalled();

      dashboard.handleInput("!");
      const pending = Promise.withResolvers<{ output: string }>();
      run.mockReturnValueOnce(pending.promise);
      assertDialog(dashboard.dialog, "confirm").onYes();
      expect(run.mock.calls).toEqual([[PEER_B, { ...target, action: "nuke" }]]);
      expect(header(dashboard)).toContain(`nuke ${WORKER_KEY}…`);
      pending.resolve({ output: "Could not remove the worktree" });
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nuked ${WORKER_KEY}`);
      expect(assertDialog(dashboard.dialog, "cleanup-warnings").text).toBe(`Nuked ${WORKER_KEY}\n\nCould not remove the worktree`);
      dashboard.closeDialog();

      // Without warnings, only the notice.
      run.mockResolvedValueOnce({ output: "" });
      dashboard.handleInput("!");
      assertDialog(dashboard.dialog, "confirm").onYes();
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nuked ${WORKER_KEY}`);
      expect(dashboard.dialog).toBeNull();

      run.mockRejectedValueOnce(new Error("outcome unknown — check Laptop B"));
      dashboard.handleInput("!");
      assertDialog(dashboard.dialog, "confirm").onYes();
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe("Nuke failed: outcome unknown — check Laptop B");
      expect(dashboard.dialog).toBeNull();
    });

    test("! on a remote agent never offers this machine's nuke-all", () => {
      const { dashboard } = setup();
      selectByKey(dashboard, WORKER_KEY);
      agentActions.handleNuke(dashboard);
      expect(assertDialog(dashboard.dialog, "confirm").prompt).not.toContain("NUKE ALL");
      dashboard.closeDialog();
      // A remote-only header has no agent: the handler does nothing, though the guard refuses `!` there first.
      selectByKey(dashboard, repoKey("other-repo"));
      expect(dashboard.refuseKey("!")).toBe(true);
      agentActions.handleNuke(dashboard);
      expect(dashboard.dialog).toBeNull();
    });

    test("r reads the peer's candidates as a pending command, then opens the local picker and reassigns on the peer", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const read = Promise.withResolvers<string[]>();
      service.fetchReassignCandidates.mockImplementationOnce(() => read.promise);
      dashboard.handleInput("r");
      expect(service.fetchReassignCandidates.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc"]]);
      expect(header(dashboard)).toContain(`reassign ${WORKER_KEY}…`);
      expect(dashboard.dialog).toBeNull();
      read.resolve(["manager-def", "lead"]);
      await waitFor(() => dashboard.dialog !== null, { message: "the reassign picker" });
      const picker = assertDialog(dashboard.dialog, "fuzzy");
      expect(picker.prompt).toBe(`Reassign ${WORKER_KEY} to:`);
      expect(picker.allItems).toEqual([NO_PARENT, "manager-def", "lead"]);
      expect(picker.selectedIndex).toBe(0);
      expect(header(dashboard)).not.toContain(`reassign ${WORKER_KEY}…`);

      const run = spyOn(service, "runRemoteLifecycle");
      const change = Promise.withResolvers<{ output: string }>();
      run.mockReturnValueOnce(change.promise);
      picker.onSelect(2);
      expect(dashboard.dialog).toBeNull();
      expect(run.mock.calls).toEqual([[PEER_B, { ...target, action: "reassign", manager: "lead" }]]);
      expect(header(dashboard)).toContain(`reassign ${WORKER_KEY}…`);
      change.resolve({ output: "" });
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Reassigned ${WORKER_KEY} → lead`);

      // "(No parent)" makes it a root.
      service.fetchReassignCandidates.mockResolvedValueOnce(["manager-def"]);
      dashboard.handleInput("r");
      await waitFor(() => dashboard.dialog !== null, { message: "the reassign picker" });
      run.mockResolvedValueOnce({ output: "" });
      assertDialog(dashboard.dialog, "fuzzy").onSelect(0);
      await dashboard.flushPendingActions();
      expect(run.mock.calls.at(-1)).toEqual([PEER_B, { ...target, action: "reassign", manager: null }]);
      expect(dashboard.notice).toBe(`Reassigned ${WORKER_KEY} → root`);

      // The peer's revalidation refuses a parent that changed meanwhile.
      service.fetchReassignCandidates.mockResolvedValueOnce(["manager-def"]);
      dashboard.handleInput("r");
      await waitFor(() => dashboard.dialog !== null, { message: "the reassign picker" });
      run.mockRejectedValueOnce(new Error("Circular dependency: 'manager-def' is a descendant of 'worker-abc'"));
      assertDialog(dashboard.dialog, "fuzzy").onSelect(1);
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe("Reassign failed: Circular dependency: 'manager-def' is a descendant of 'worker-abc'");
    });

    test("r with a failed candidates read shows its reason and opens nothing; one answered after the selection moved opens nothing", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      service.fetchReassignCandidates.mockRejectedValueOnce(new Error("Laptop B is disconnected"));
      dashboard.handleInput("r");
      await waitFor(() => dashboard.notice === "Laptop B is disconnected", { message: "the read failure" });
      expect(dashboard.dialog).toBeNull();
      const late = Promise.withResolvers<string[]>();
      service.fetchReassignCandidates.mockImplementationOnce(() => late.promise);
      dashboard.handleInput("r");
      dashboard.handleInput("j");
      late.resolve(["manager-def"]);
      await Bun.sleep(0);
      expect(dashboard.dialog).toBeNull();
    });

    test("r refused as busy shows busy, try again as o and O show it, opens nothing, and the next r reads again", async () => {
      // Review round 2: the candidates read takes one of the right-pane reads' slots on the agent's machine.
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      service.fetchReassignCandidates.mockRejectedValueOnce(new PeerBusyReply("busy, try again"));
      dashboard.handleInput("r");
      await waitFor(() => dashboard.notice === "busy, try again", { message: "the busy notice" });
      expect(dashboard.dialog).toBeNull();
      expect(header(dashboard)).not.toContain(`reassign ${WORKER_KEY}…`);
      service.fetchReassignCandidates.mockResolvedValueOnce(["manager-def"]);
      dashboard.handleInput("r");
      await waitFor(() => dashboard.dialog?.type === "fuzzy", { message: "the reassign picker" });
      expect(service.fetchReassignCandidates.mock.calls).toEqual(Array(2).fill([PEER_B, "itsybitsy", "worker-abc"]));
    });

    test("under the startup caller's denial N, ! and r refuse in their own words and never ask the peer", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const reason = "Remote starts require a human caller";
      service.remoteStartDenial = reason;
      const run = spyOn(service, "runRemoteLifecycle");
      dashboard.handleInput("N");
      assertDialog(dashboard.dialog, "input").onSubmit("scout");
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nickname failed: ${remoteLifecycleDenial(reason, "nickname")}`);
      dashboard.handleInput("!");
      assertDialog(dashboard.dialog, "confirm").onYes();
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nuke failed: ${remoteLifecycleDenial(reason, "nuke")}`);
      dashboard.handleInput("r");
      await waitFor(() => dashboard.notice === remoteLifecycleDenial(reason, "reassign"), { message: "the reassign denial" });
      expect(dashboard.dialog).toBeNull();
      expect(run).not.toHaveBeenCalled();
      expect(service.fetchReassignCandidates).not.toHaveBeenCalled();
      expect(remoteLifecycleDenial(reason, "reassign")).toBe("Remote reassign requires a human caller");
    });

    test("one command at a time per agent: a pending read holds the others back", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const read = Promise.withResolvers<string[]>();
      service.fetchReassignCandidates.mockImplementationOnce(() => read.promise);
      dashboard.handleInput("r");
      const run = spyOn(service, "runRemoteLifecycle").mockResolvedValue({ output: "" });
      dashboard.handleInput("!");
      assertDialog(dashboard.dialog, "confirm").onYes();
      await dashboard.flushPendingActions();
      expect(dashboard.notice).toBe(`Nuke failed: A remote command is already pending for ${WORKER_KEY}`);
      expect(run).not.toHaveBeenCalled();
      read.resolve([]);
      await waitFor(() => dashboard.dialog?.type === "fuzzy", { message: "the reassign picker" });
      expect(assertDialog(dashboard.dialog, "fuzzy").allItems).toEqual([NO_PARENT]);
    });

    test("the same id on another machine, in another repo of the same peer, and locally each reach only their own agent", async () => {
      const { dashboard, service, local } = setup();
      const [b, ...rest] = links();
      service.set({ links: [{ ...b!, agents: [...b!.agents!, remote("agent-1", "itsybitsy")] }, ...rest] });
      const run = spyOn(service, "runRemoteLifecycle").mockResolvedValue({ output: "" });
      const rename = spyOn(ibCommands, "renameAgent").mockResolvedValue({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      const reassign = spyOn(ibCommands, "reassignAgent");
      try {
        for (const [peer, repo] of [[PEER_B, "other-repo"], [PEER_B, "itsybitsy"], [PEER_C, "app"]] as const) {
          selectByKey(dashboard, agentKey(peer, repo, "agent-1"));
          service.fetchReassignCandidates.mockResolvedValueOnce([]);
          dashboard.handleInput("r");
          await waitFor(() => dashboard.dialog?.type === "fuzzy", { message: "the reassign picker" });
          dashboard.closeDialog();
          dashboard.handleInput("N");
          assertDialog(dashboard.dialog, "input").onSubmit("twin");
          await dashboard.flushPendingActions();
          expect(service.fetchReassignCandidates.mock.calls.at(-1)).toEqual([peer, repo, "agent-1"]);
          expect(run.mock.calls.at(-1)).toEqual([peer, { id: "agent-1", repo, action: "nickname", nickname: "twin" }]);
          expect(dashboard.notice).toBe(`Nicknamed ${agentKey(peer, repo, "agent-1")} "twin"`);
        }
        // The local agent-1: the local picker and renameAgent, no peer call.
        const reads = service.fetchReassignCandidates.mock.calls.length;
        const changes = run.mock.calls.length;
        for (let i = 0; i < 30 && dashboard.agentTree.selectedAgent !== local; i++) dashboard.handleInput("k");
        expect(dashboard.agentTree.selectedAgent).toBe(local);
        dashboard.handleInput("r");
        expect(assertDialog(dashboard.dialog, "fuzzy").prompt).toBe("Reassign agent-1 to:");
        dashboard.closeDialog();
        dashboard.handleInput("N");
        assertDialog(dashboard.dialog, "input").onSubmit("twin");
        await dashboard.flushPendingActions();
        expect(rename.mock.calls).toEqual([[local, "twin"]]);
        expect(dashboard.notice).toBe(`Nicknamed agent-1 "twin"`);
        expect(service.fetchReassignCandidates.mock.calls.length).toBe(reads);
        expect(run.mock.calls.length).toBe(changes);
        expect(reassign).not.toHaveBeenCalled();
      } finally {
        rename.mockRestore();
        reassign.mockRestore();
      }
    });

    test("a remote repo coordinator refuses N, ! and r as read-only", () => {
      const { dashboard } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const row = dashboard.agentTree.selectedRemote!;
      for (const key of ["N", "!", "r"]) {
        expect(rowAllowsKey(dashboard, key)).toBe(true);
        expect(row.kind === "remote-agent" && rowAllowsKey(dashboard, key, remoteAgentHandle(dashboard, { ...row, remote: { ...row.remote, agentType: "repo-coordinator" } }))).toBe(false);
      }
    });
  });

  // Plan Phase 10: `S` on a remote agent asks its machine for the snapshot
  // (SPEC §20.4 "Remote snapshots"). Every answer here is a refusal, so the
  // viewer writes no copy; snapshot-handle.test.ts covers the copy.
  describe("S on a remote agent", () => {
    const header = (dashboard: DashboardComponent) => stripAnsi(dashboard.render(WIDTH)[0]!);
    const pendingCount = (dashboard: DashboardComponent) => (dashboard as any).pendingLifecycle.size as number;
    const captures = () => spawns.filter(cmd => cmd[0] === "tmux" && cmd[1] === "capture-pane" && cmd[3]?.includes("worker-abc"));

    test("is pending in the header, asks the row's peer for its repo, id and the center pane's width, one at a time, and captures nothing here", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      const answered = Promise.withResolvers<never>();
      service.takeRemoteSnapshot.mockImplementationOnce(() => answered.promise);
      dashboard.handleInput("S");
      expect(header(dashboard)).toContain(`snapshot ${WORKER_KEY}…`);
      expect(service.takeRemoteSnapshot.mock.calls).toEqual([[PEER_B, "itsybitsy", "worker-abc", dashboard.getSnapshotPaneWidth()]]);

      // One command per agent: a second S while it is pending asks nothing.
      dashboard.handleInput("S");
      await waitFor(() => dashboard.notice === `Snapshot error: A remote command is already pending for ${WORKER_KEY}`, { message: "the pending refusal" });
      expect(service.takeRemoteSnapshot).toHaveBeenCalledTimes(1);

      answered.reject(new PeerErrorReply("No tmux output captured"));
      await waitFor(() => dashboard.notice === "No tmux output captured", { message: "the local no-output notice" });
      expect(header(dashboard)).not.toContain("snapshot ");
      expect(pendingCount(dashboard)).toBe(0);
      expect(dashboard.dialog).toBeNull();
      expect(captures()).toEqual([]);
    });

    test("the startup caller's denial and a missing peer service refuse without asking the peer", async () => {
      const { dashboard, service } = setup();
      selectByKey(dashboard, WORKER_KEY);
      service.remoteStartDenial = "Remote starts are disabled inside tmux";
      dashboard.handleInput("S");
      await waitFor(() => dashboard.notice === "Snapshot error: Remote snapshots are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux",
        { message: "the caller denial" });
      expect(service.takeRemoteSnapshot).not.toHaveBeenCalled();
      expect(pendingCount(dashboard)).toBe(0);

      const worker = dashboard.agentTree.remoteAgentRow(PEER_B, "itsybitsy", "worker-abc")!;
      await expect(dashboard.runRemoteSnapshotNote(worker, "snapshot-2026-11-27T10-11-12-345Z-waiting", "n"))
        .rejects.toThrow("Remote snapshots are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux");
      expect(service.saveRemoteSnapshotNote).not.toHaveBeenCalled();
      dashboard.peerService = null;
      await expect(dashboard.runRemoteSnapshot(worker, 40)).rejects.toThrow("Remote snapshots are unavailable");
      await expect(dashboard.runRemoteSnapshotNote(worker, "snapshot-2026-11-27T10-11-12-345Z-waiting", "n")).rejects.toThrow("Remote snapshots are unavailable");
      expect(pendingCount(dashboard)).toBe(0);
    });

    test("a local agent's S stays local: it captures this machine's tmux and never asks the peer", async () => {
      const { dashboard, service } = setup();
      // The local agent-1 is selected: its S captures this machine's tmux, never the peer.
      expect(dashboard.agentTree.selectedAgent?.id).toBe("agent-1");
      dashboard.handleInput("S");
      await waitFor(() => spawns.some(cmd => cmd[0] === "tmux" && cmd[1] === "capture-pane" && cmd[3]?.includes("agent-1")), { message: "the local capture" });
      // The stub tmux fails, as locally: nothing is captured.
      await waitFor(() => dashboard.notice === "No tmux output captured", { message: "the local notice" });
      expect(service.takeRemoteSnapshot).not.toHaveBeenCalled();
    });
  });
});

// What the peer snapshot sends with each repo (SPEC §20.4): read in the
// background by setRepos, through a fake git.
describe("the peer snapshot's clone-info cache", () => {
  afterEach(() => cloneRepoSpawnCtx.reset());

  /** A fake git whose `config --get remote.origin.url` for each repo answers once its gate opens. */
  function gatedGit() {
    const gates = new Map<string, () => void>();
    cloneRepoSpawnCtx.set(((cmd: string[]) => {
      const path = cmd[2]!;
      const open = new Promise<void>((resolve) => gates.set(path, resolve));
      const stdout = new ReadableStream<Uint8Array>({
        async start(c) {
          await open;
          c.enqueue(new TextEncoder().encode(`git@github.com:owner/${path.split("/").pop()}.git\n`));
          c.close();
        },
      });
      return { stdout, stderr: new Response("").body, exited: open.then(() => 0) };
    }) as SpawnFn);
    return gates;
  }

  test("setRepos re-reads each repo's origin URL in the background", async () => {
    const gates = gatedGit();
    const dashboard = makeDashboard();
    dashboard.setRepos([{ name: "app", path: "/repos/app" }, { name: "lib", path: "/repos/lib" }]);
    expect(dashboard.repoCloneInfo.size).toBe(0);
    // By path: a re-read an earlier test's dashboard left running can reach this fake too.
    await waitFor(() => gates.has("/repos/app") && gates.has("/repos/lib"));
    for (const open of gates.values()) open();
    await waitFor(() => dashboard.repoCloneInfo.size === 2);
    expect([...dashboard.repoCloneInfo]).toEqual([
      ["/repos/app", { remoteUrl: "git@github.com:owner/app.git", relPath: null }],
      ["/repos/lib", { remoteUrl: "git@github.com:owner/lib.git", relPath: null }],
    ]);
  });

  test("a re-read that a newer one overtook is dropped", async () => {
    const gates = gatedGit();
    const dashboard = makeDashboard();
    dashboard.repos = [{ name: "old", path: "/repos/old" }];
    const older = dashboard.refreshRepoCloneInfo();
    dashboard.repos = [{ name: "new", path: "/repos/new" }];
    const newer = dashboard.refreshRepoCloneInfo();
    await waitFor(() => gates.has("/repos/old") && gates.has("/repos/new"));
    gates.get("/repos/new")!();
    await newer;
    gates.get("/repos/old")!();
    await older;
    expect([...dashboard.repoCloneInfo]).toEqual([["/repos/new", { remoteUrl: "git@github.com:owner/new.git", relPath: null }]]);
  });
});

describe("footer and palette regressions (plan Phase 6)", () => {
  function setupLocalRows() {
    const dashboard = makeDashboard();
    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });
    const agent = _makeAgent({ id: "agent-a", repoPath: "/repos/alpha", repoName: "alpha" });
    agent.state = "running";
    dashboard.setRepos([{ path: "/repos/alpha", name: "alpha" }]);
    dashboard.onUpdate([agent], [makeFlatRepoHeader("alpha", "/repos/alpha", true), makeFlatAgent(agent, { connector: "└── " })], []);
    return dashboard;
  }
  const footerRows = (dashboard: DashboardComponent) =>
    ((dashboard as any).statusBar.render(200) as string[]).map((row) => row.replace(/\d{2}:\d{2}  /, "HH:MM  "));

  test("a local agent's and a local repo header's footers are pinned byte for byte", () => {
    const dashboard = setupLocalRows();
    const statusBar = (dashboard as any).statusBar;
    expect(dashboard.agentTree.selectedRepoHeader).toBe("alpha");
    expect(footerRows(dashboard)).toEqual([
      `${DIM}j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions${RESET}`,
      `${DIM}HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    A: add repo${RESET}`,
    ]);
    statusBar.hasResolvableWarnings = true;
    statusBar.pendingQuestions = 2;
    statusBar.errorCount = 3;
    expect(footerRows(dashboard)).toEqual([
      `${DIM}j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions (2)  ${BOLD}${RED}[3 errors]${RESET}${DIM}${RESET}`,
      `${DIM}HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    A: add repo    f: fix${RESET}`,
    ]);

    dashboard.handleInput("j");
    expect(dashboard.selectedAgent?.id).toBe("agent-a");
    expect(footerRows(dashboard)).toEqual([
      `${DIM}j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions (2)    s: send    m: merge  ${BOLD}${RED}[3 errors]${RESET}${DIM}${RESET}`,
      `${DIM}HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    x: retire${RESET}`,
    ]);
    statusBar.pendingQuestions = 0;
    statusBar.errorCount = 0;
    expect(footerRows(dashboard)).toEqual([
      `${DIM}j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions    s: send    m: merge${RESET}`,
      `${DIM}HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    x: retire${RESET}`,
    ]);
  });

  test("the command palette lists its commands in order", () => {
    const dashboard = setupLocalRows();
    dashboard.handleInput("/");
    expect(assertDialog(dashboard.dialog!, "fuzzy").allItems).toEqual([
      "AGENT LOG — show agent log",
      "WATCHDOG LOG — show watchdog log",
      "PROXY LOG — show sandbox proxy log",
      "INITIAL PROMPT — show initial prompt",
      "DENIALS — show tool denials",
      "TREE — show full agent tree",
      "ERRORS — show errors — e",
      "DIFF — run ib diff — d",
      "STATUS — run ib status — g",
      "QUESTIONS — show pending questions — q",
      "go to the question's agent (in QUESTIONS) — g",
      "answer question (in QUESTIONS) — Enter",
      "acknowledge question (in QUESTIONS) — Esc",
      "clear errors (in ERRORS) — c",
      "kill orphaned tmux session (in ERRORS) — Enter",
      "select denial to approve / widen it (in DENIALS) — Space",
      "approve selected denials and refresh sandbox (in DENIALS) — Enter",
      "go to last denial (in DENIALS) — J",
      "go to first denial (in DENIALS) — K",
      "send message — s",
      "cross-repo send — E",
      "merge agent — m",
      "retire agent — x",
      "force kill agent (all if none selected) — !",
      "resume agent / restart coordinator — R",
      "pause agent — P",
      "move agent to another machine — M",
      "reassign manager — r",
      "nickname agent — N",
      "add permission / toggle sub-agent spawning — b",
      "favorite/unfavorite agent — .",
      "new agent — a",
      "clone repo here (peer-only repo) — c",
      "create team — T",
      "add agent to team / remove from team — t",
      "edit team roster (on a team) — t",
      "disband team / remove a member (on a team) — x",
      "remove from team / retire (on a team member) — x",
      "kill system coordinator (on its row) — x",
      "open worktree — w",
      "open diff in tool — o",
      "open diff vs manager in tool — O",
      "open in Ghostty (repo/worktree) — G",
      "open in Ghostty (Claude tmux) — C",
      "debug snapshot — S",
      "fuzzy jump to agent/repo/coordinator — @",
      "add repo — A",
      "remove repo (on header) — x / D",
      "rename repo (on header) — r",
      "pin/unpin repo (on header) — .",
      "cycle filter: all / non-empty / running-only — V",
      "fix resolvable health warnings — f",
      "re-check repo health — H",
      "help — ?",
      "setup (Hooks, Config, Peers, Scheduled) — h",
      "setup: Peers tab — I",
      "scroll up — ;",
      "scroll down — l",
      "scroll all the way with ; — :",
      "scroll all the way with l — L",
      "select next row — j / ↓",
      "select previous row — k / ↑",
      "select next repo/team — J",
      "select previous repo/team — K",
      "focus next panel — Tab",
      "focus previous panel — Shift+Tab",
      "sidebar: Agents tab — 1",
      "sidebar: Teams tab — 2",
      "sidebar: Favorites tab — 3",
      "cycle pane forward — p / ←",
      "cycle pane backward — n / →",
      "make sidebar or focused pane narrower — [",
      "make sidebar or focused pane wider — ]",
      "make sidebar panel or repo coordinator shorter — {",
      "make sidebar panel or repo coordinator taller — }",
      "select incoming transfer — Ctrl-T",
      "quit — Ctrl-C",
    ]);
  });
});

describe("dashboard over the tree pipeline's cycle, self-managed and coordinator rows (plan Phase 11)", () => {
  // The watcher's flat list (buildAgentTree → flattenAgentTree) now holds the
  // agents it used to drop: a manager cycle, a self-managed agent and a hidden
  // repo coordinator's children (src/tui/test-manager-forest.ts).
  const WIDTH = 160;
  const NO_PARENT = "(No parent - make root)";
  let origRows: number;
  let home: string;

  beforeEach(async () => {
    origRows = process.stdout.rows;
    Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });
    home = await mkdtemp(join(tmpdir(), "dashboard-forest-"));
    // Teams, outboxes and config resolve inside the fixture, not the developer's home.
    setUserHome(home);
    setCoordinatorHome(join(home, "coord-home"));
    setUserConfigPath(join(home, "config.json"));
    await Bun.write(join(home, ".itsybitsy", "machine-name"), "studio");
    setSendSpawnRunner((cmd: string[]) => makeSpawnResult(cmd.includes("has-session") ? 1 : 0));
  });

  afterEach(async () => {
    Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
    resetSendSpawnRunner();
    resetUserConfigPath();
    resetCoordinatorHome();
    resetUserHome();
    await rm(home, { recursive: true, force: true });
  });

  function forestDashboard(forest = managerForest()): { dashboard: DashboardComponent; forest: ManagerForest } {
    const dashboard = makeDashboard();
    dashboard.onUpdate(forest.agents, forest.flatList, []);
    return { dashboard, forest };
  }

  /** The ids of the tree rows a rendered screen draws, in order. */
  const drawnRows = (lines: string[]): string[] => lines.map(stripAnsi).flatMap((line) => {
    const match = /[├└]── \S+ (agent-[\w-]+)/.exec(line);
    return match ? [match[1]!] : [];
  });

  test("the Agents tree, the right pane and the system dashboard share a flat list holding every one of them", () => {
    const { dashboard, forest } = forestDashboard();
    const ids = (list: FlatEntry[]) => list.flatMap((f) => f.kind === "agent" ? [f.agent.id] : []);
    expect(ids(dashboard.agentTree.visibleList)).toEqual([...FOREST_ROWS, "agent-other"]);
    expect(dashboard.rightPane.allAgents).toBe(forest.flatList);
    expect(dashboard.systemDashboard.flatList).toBe(forest.flatList);
  });

  test("TREE draws the cycle from its entry, the self-managed agent and a hidden coordinator's children in the main area", () => {
    const { dashboard } = forestDashboard();
    dashboard.jumpToMode("TREE");
    const screen = dashboard.render(WIDTH);
    expect(drawnRows(screen)).toEqual([...FOREST_ROWS, "agent-other"]);
    expect(drawnRows(screen)).not.toContain("agent-hub");
  });

  test("REPO lists the selected repo's cycle, self-managed agent and coordinator's children", () => {
    const { dashboard } = forestDashboard();
    expect(dashboard.agentTree.selectByRepoPath("/repos/forest")).toBe(true);
    dashboard.syncSelectedAgent();
    dashboard.jumpToMode("REPO");
    // The sidebar draws the Agents tree beside it; read the REPO pane alone.
    expect(drawnRows(dashboard.rightPane.render(100))).toEqual(FOREST_ROWS);
  });

  /** Open the reassign picker on the fixture agent `id` and return its items. */
  function reassignItems(dashboard: DashboardComponent, id: string): string[] {
    expect(selectById(dashboard.agentTree, id)).toBe(true);
    dashboard.handleInput("r");
    const items = assertDialog(dashboard.dialog, "fuzzy").allItems;
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    return items;
  }

  test("r on a cycle's entry offers neither the other members nor itself; on a self-managed agent, all but itself", () => {
    const { dashboard } = forestDashboard();
    // agent-rim is a worker; agent-hub has no row; agent-other is another repo's.
    expect(reassignItems(dashboard, "agent-cyc-a")).toEqual([NO_PARENT, "agent-self", "agent-spoke"]);
    expect(reassignItems(dashboard, "agent-self")).toEqual([NO_PARENT, "agent-cyc-a", "agent-cyc-c", "agent-cyc-b", "agent-spoke"]);
    expect(reassignItems(dashboard, "agent-spoke")).toEqual([NO_PARENT, "agent-cyc-a", "agent-cyc-c", "agent-cyc-b", "agent-self"]);
  });

  test.each(["agent-cyc-a", "agent-self"])("r on %s to a coordinator's child writes the new manager and ends", async (id) => {
    const repo = join(home, "forest");
    const forest = managerForest(repo);
    await writeForestMeta(forest, repo);
    const { dashboard } = forestDashboard(forest);
    expect(selectById(dashboard.agentTree, id)).toBe(true);
    dashboard.handleInput("r");
    const d = assertDialog(dashboard.dialog, "fuzzy");
    d.onSelect(d.allItems.indexOf("agent-spoke"));
    await dashboard.flushPendingActions();
    expect(dashboard.notice).toBe(`Reassigned ${id} → agent-spoke`);
    const meta = await Bun.file(join(runtimeNames.agentDir(repo, id), "meta.json")).json();
    expect(meta.manager).toBe("agent-spoke");
  });

  test("@ lists them, and picking one selects its row", () => {
    const { dashboard, forest } = forestDashboard();
    dashboard.handleInput("@");
    const items = assertDialog(dashboard.dialog, "fuzzy").allItems;
    expect(items.filter((item) => !item.endsWith("(repo)")).map((item) => item.split("  ")[0]))
      .toEqual([...FOREST_ROWS.map((id) => `forest/${id}`), "other/agent-other"]);
    dashboard.handleInput("\x1b");

    for (const id of ["agent-cyc-b", "agent-self", "agent-rim"]) {
      dashboard.handleInput("@");
      const d = assertDialog(dashboard.dialog, "fuzzy");
      d.onSelect(d.allItems.findIndex((item) => item.startsWith(`forest/${id}  `)));
      expect(dashboard.dialog).toBeNull();
      expect(dashboard.agentTree.selectedAgent).toBe(forest.agent(id));
      expect(dashboard.selectedAgent).toBe(forest.agent(id));
    }
  });

  test("a team member that is a cycle member or a coordinator's child mirrors between the Agents and Teams trees", async () => {
    const { createTeam, addMember } = await import("../teams");
    await createTeam("crew", "user", 1700000000);
    for (const id of ["agent-cyc-b", "agent-spoke", "agent-hub"]) await addMember("crew", id);
    const { dashboard, forest } = forestDashboard();
    // The Teams tree is built from the complete agent list, the hidden coordinator included.
    await waitFor(() => dashboard.teamsTree.flatList.length === 4, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the Teams tree to list @crew's three members",
    });
    const members = dashboard.teamsTree.flatList.flatMap((row) => row.kind === "team-member" ? [row.agent] : []);
    expect(members).toEqual([forest.agent("agent-cyc-b"), forest.agent("agent-spoke"), forest.agent("agent-hub")]);

    // Selected in Teams, each member with an Agents row mirrors into the Agents tree.
    dashboard.handleInput("2");
    dashboard.handleInput("j"); // @crew
    for (const id of ["agent-cyc-b", "agent-spoke"]) {
      dashboard.handleInput("j");
      expect(dashboard.activeSelectionSource).toBe("teams");
      expect(dashboard.teamsTree.selectedMember).toEqual({ teamName: "crew", agent: forest.agent(id) });
      expect(dashboard.agentTree.selectedAgent).toBe(forest.agent(id));
    }
    // The coordinator has no Agents row: the Agents tree holds no selection for it.
    dashboard.handleInput("j");
    expect(dashboard.teamsTree.selectedMember).toEqual({ teamName: "crew", agent: forest.agent("agent-hub") });
    expect(dashboard.agentTree.selection).toBeNull();

    // Selected in Agents, each mirrors into the Teams tree.
    dashboard.handleInput("1");
    for (const id of ["agent-cyc-b", "agent-spoke"]) {
      dashboard.handleInput("@");
      const d = assertDialog(dashboard.dialog, "fuzzy");
      d.onSelect(d.allItems.findIndex((item) => item.startsWith(`forest/${id}  `)));
      expect(dashboard.activeSelectionSource).toBe("agents");
      dashboard.handleInput("2");
      expect(dashboard.teamsTree.selectedMember).toEqual({ teamName: "crew", agent: forest.agent(id) });
      dashboard.handleInput("1");
    }
  });
});

describe("Repo header main hash (§8.11)", () => {
  afterEach(() => {
    gitStatusSpawnCtx.reset();
  });

  test("selecting a repo header shows its full main hash in both panes, and leaving clears it", async () => {
    const hash = "0123456789abcdef0123456789abcdef01234567";
    gitStatusSpawnCtx.set((cmd: string[]) =>
      makeSpawnResult(0, cmd.includes("refs/heads/main^{commit}") ? `${hash}\n` : ""));
    const dashboard = makeDashboard();
    const agent = makeAgent("agent-main", "/repos/test");
    dashboard.onUpdate([agent], [makeFlatRepoHeader("test", "/repos/test", true, true, true), makeFlatAgent(agent)], [], []);
    expect(dashboard.agentTree.selectByRepoPath("/repos/test")).toBe(true);
    dashboard.syncSelectedAgent();

    await waitFor(() => dashboard.infoPanel.repoMainHead === hash, {
      timeoutMs: WAIT_TIMEOUT_MS,
      message: "the repo's main hash",
    });
    expect(dashboard.rightPane.repoMainHead).toBe(hash);
    expect(dashboard.rightPane.render(120).join("\n")).toContain(hash);

    dashboard.agentTree.moveSelection(1);
    dashboard.syncSelectedAgent();
    expect(dashboard.infoPanel.repoMainHead).toBeNull();
    expect(dashboard.rightPane.repoMainHead).toBeNull();
  });
});

describe("Merge Base field (§3.8)", () => {
  const PATH = "/repos/test";
  const MAIN = "0".repeat(40);
  const MUSE = "1".repeat(40);
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ib-merge-base-field-"));
    setUserHome(home);
    await Bun.write(join(home, ".itsybitsy", "repos.json"), JSON.stringify({ repos: [{ path: PATH, name: "test" }] }));
  });
  afterEach(async () => {
    gitStatusSpawnCtx.reset();
    resetUserHome();
    await rm(home, { recursive: true, force: true });
  });

  const registry = () => join(home, ".itsybitsy", "repos.json");
  const entry = async () => (await Bun.file(registry()).json()).repos[0];
  const saved = async () => (await entry()).mergeBase;
  const listed = (dashboard: DashboardComponent) =>
    waitFor(() => assertDialog(dashboard.dialog, "fuzzy").allItems.length > 0, { message: "the branches" });
  const panel = (dashboard: DashboardComponent) => stripAnsi(dashboard.infoPanel.render(120).join("\n"));

  /** The repo header selected, its Merge Base field focused. `branches` is what git lists once `answer` settles, or its failure. */
  function focusField(branches: string[] | null, answer: Promise<void> = Promise.resolve()): DashboardComponent {
    gitStatusSpawnCtx.set((cmd: string[]) => {
      if (cmd.includes("for-each-ref")) {
        const result = branches === null ? makeSpawnResult(128, "", "fatal: not a git repository") : makeSpawnResult(0, branches.join("\n"));
        return { ...result, exited: answer.then(() => result.exited) };
      }
      if (cmd.includes("refs/heads/main^{commit}")) return makeSpawnResult(0, MAIN);
      return cmd.includes("refs/heads/muse^{commit}") ? makeSpawnResult(0, MUSE) : makeSpawnResult(1);
    });
    const dashboard = makeDashboard();
    dashboard.setRepos([{ path: PATH, name: "test" }]);
    dashboard.onUpdate([], [makeFlatRepoHeader("test", PATH, false, false, false)], [], []);
    expect(dashboard.agentTree.selectByRepoPath(PATH)).toBe(true);
    dashboard.syncSelectedAgent();
    dashboard.handleInput("\t"); // agent-tree → info, on the default type
    dashboard.handleInput("\t"); // → merge base
    expect(dashboard.infoPanel.subField).toBe("merge-base");
    dashboard.render(200);
    return dashboard;
  }

  test("Space opens the branches, a choice is saved and shown with its own hash, and Delete goes back to main", async () => {
    const dashboard = focusField(["feature", "agent/worker", "muse", "main"]);
    expect(panel(dashboard)).toContain("Merge Base: main");
    await waitFor(() => dashboard.infoPanel.repoMainHead === MAIN, { message: "main's hash" });

    dashboard.handleInput(" ");
    await listed(dashboard);
    const picker = assertDialog(dashboard.dialog, "fuzzy");
    expect(picker.prompt).toBe("Merge base branch:");
    expect(picker.allItems).toEqual(["feature", "muse", "main"]);
    expect(picker.selectedIndex).toBe(2); // the branch in use
    for (const key of "muse") dashboard.handleInput(key);
    dashboard.handleInput("\r");
    expect(dashboard.dialog).toBeNull();
    await waitFor(async () => await saved() === "muse", { message: "muse to be saved" });
    await waitFor(() => dashboard.infoPanel.repoMainHead === MUSE, { message: "muse's hash" });
    expect(panel(dashboard)).toContain("Merge Base: muse");
    expect(panel(dashboard)).toContain(`muse: ${MUSE}`);
    expect(stripAnsi(dashboard.rightPane.render(120).join("\n"))).toContain(`muse: ${MUSE}`);
    // A later selection sync reads the same value.
    dashboard.syncSelectedAgent();
    expect(dashboard.infoPanel.repoMergeBase).toBe("muse");

    dashboard.handleInput("\x7f");
    await waitFor(async () => await saved() === undefined, { message: "the setting to be cleared" });
    await waitFor(() => dashboard.infoPanel.repoMainHead === MAIN, { message: "main's hash again" });
    expect(panel(dashboard)).toContain("Merge Base: main");
  });

  test("Enter opens it too; Escape changes nothing; a git failure is a notice", async () => {
    const dashboard = focusField(["muse", "main"]);
    dashboard.handleInput("\r");
    await listed(dashboard);
    dashboard.handleInput("\x1b");
    expect(dashboard.dialog).toBeNull();
    expect(dashboard.infoPanel.repoMergeBase).toBe("main");
    expect(await saved()).toBeUndefined();

    const failing = focusField(null);
    failing.handleInput(" ");
    await waitFor(() => failing.notice === "Could not list branches: fatal: not a git repository", { message: "the notice" });
    expect(failing.dialog).toBeNull();
  });

  test("the picker takes the keys typed before git answers, and an answer after Escape opens and says nothing", async () => {
    const answer = Promise.withResolvers<void>();
    const dashboard = focusField(["feature", "muse", "main"], answer.promise);
    dashboard.handleInput(" ");
    const picker = assertDialog(dashboard.dialog, "fuzzy");
    expect(picker.prompt).toContain("loading");
    dashboard.handleInput("\r"); // nothing to choose yet
    for (const key of "mus") dashboard.handleInput(key);
    expect(dashboard.dialog).toBe(picker);
    answer.resolve();
    await listed(dashboard);
    expect(picker.filteredItems).toEqual(["muse"]);
    dashboard.handleInput("\r");
    await waitFor(async () => await saved() === "muse", { message: "muse to be saved" });

    for (const branches of [["muse", "main"], null]) {
      const late = Promise.withResolvers<void>();
      const closed = focusField(branches, late.promise);
      closed.handleInput(" ");
      closed.handleInput("\x1b");
      closed.handleInput("\t");
      late.resolve();
      await Bun.sleep(20);
      expect(closed.dialog).toBeNull();
      expect(closed.notice ?? "").not.toContain("Could not list branches");
      expect(closed.infoPanel.subField).toBe("notes");
    }
  });

  test("choosing main stores no setting, and a failed save is a notice that changes nothing", async () => {
    await Bun.write(registry(), JSON.stringify({ repos: [{ path: PATH, name: "test", mergeBase: "muse" }] }));
    const dashboard = focusField(["muse", "main"]);
    const choose = async (branch: string) => {
      dashboard.handleInput(" ");
      await listed(dashboard);
      for (const key of branch) dashboard.handleInput(key);
      dashboard.handleInput("\r");
    };
    await choose("main");
    await waitFor(async () => await saved() === undefined, { message: "the setting to be cleared" });

    await Bun.write(registry(), "{");
    await choose("muse");
    await waitFor(() => (dashboard.notice ?? "").includes("Cannot read repo registry"), { message: "the notice" });
    expect(dashboard.infoPanel.repoMergeBase).toBe("main");
    expect(await Bun.file(registry()).text()).toBe("{");

    // The failure does not hold up the saves after it.
    await Bun.write(registry(), JSON.stringify({ repos: [{ path: PATH, name: "test" }] }));
    await choose("muse");
    await waitFor(async () => await saved() === "muse", { message: "muse to be saved" });
  });

  test("notes saved on the way out and a reset right after are both kept", async () => {
    await Bun.write(registry(), JSON.stringify({ repos: [{ path: PATH, name: "test", mergeBase: "muse" }] }));
    const dashboard = focusField(["muse", "main"]);
    dashboard.handleInput("\t"); // → notes
    for (const key of "hello") dashboard.handleInput(key);
    dashboard.handleInput("\x1b[Z"); // saves them, → merge base
    dashboard.handleInput("\x7f");
    await waitFor(async () => await saved() === undefined, { message: "the setting to be cleared" });
    expect(await entry()).toEqual({ path: PATH, name: "test", notes: "hello" });
  });

  test("the repo pane never cuts the hash of a branch with a long name", () => {
    const pane = new RightPaneComponent();
    Object.assign(pane, { mode: "REPO", selectedRepo: { repoName: "test", repoPath: PATH }, repoMainHead: MUSE, repoMergeBase: "release/2026.12", displayHeight: 20 });
    pane.updateContent();
    const rows = pane.render(46).map(row => stripAnsi(row).trim());
    expect(rows).toContain("release/2026.12:");
    expect(rows).toContain(MUSE);
  });

  test("Tab goes default type → merge base → notes, and Shift-Tab back", () => {
    const dashboard = focusField(["main"]);
    dashboard.handleInput("\t");
    expect(dashboard.infoPanel.subField).toBe("notes");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.infoPanel.subField).toBe("merge-base");
    dashboard.handleInput("\x1b[Z");
    expect(dashboard.infoPanel.subField).toBe("default-type");
    expect(dashboard.focus).toBe("info");
  });
});

// SPEC.md §3.7: each watcher update hands the repos' running pushes and pulls to the tree.
test("onUpdate passes the watcher's repoSync to the agent tree, so the repo header shows its arrow", () => {
  const dashboard = makeDashboard();
  const agent = makeAgent("agent-a", "/test/repo");
  const flat = [makeFlatRepoHeader("my-repo", "/test/repo", true), makeFlatAgent(agent)];
  const publish = (repoSync: Map<string, { push: boolean; pull: boolean }>) => {
    dashboard.watcher = {
      lastAgents: [agent], lastDetectedAgents: [agent], lastLiveTmuxSessions: new Set(), lastTmuxPanePids: new Map(),
      healthReports: new Map(), repoSync,
    } as unknown as DashboardComponent["watcher"];
    dashboard.onUpdate([agent], flat, []);
  };
  const header = () => stripAnsi(dashboard.agentTree.render(80)[0]!);

  publish(new Map([["/test/repo", { push: true, pull: false }]]));
  expect(header()).toContain("my-repo ↑");
  publish(new Map());
  expect(header()).not.toMatch(/[↑↓↕]/);
});
