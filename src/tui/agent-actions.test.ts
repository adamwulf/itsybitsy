import { useAttachmentTemp } from "../test-attachment-temp";
import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout, spyOn } from "bun:test";
import { chmod, mkdtemp, readdir, rename, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { makeAgent, makeFlatAgent, makeFlatRepoHeader, makeFlatSystemCoordinator, makeSpawnResult, waitFor, waitForValue } from "../test-utils";
import type { Agent, FlatEntry, PendingQuestion } from "../agents";
import type { RepoEntry } from "../registry";
import type { ActionCtx, RemoteSendHooks } from "./agent-actions";
import type { RemoteEntry } from "../agents";
import type { RemoteMessageEntry } from "./peer-repos";
import { fuzzyFilterIndices, handleDialogInput, type DialogCtx, type DialogState } from "./dialog-handler";
import type { IbCommandResult } from "../ib-commands";
import { newSendTargetField } from "./send-target";
import type { PendingFanOut } from "./send-fanout";
import { PeerErrorReply, SEND_UNKNOWN, type OutgoingTransfer } from "../peers/peer-link";
import type { SendHeader } from "../peers/send-frame";
import type { PeersDialogService } from "./peers-dialog";
import { remoteSendDenial } from "../peers/remote-start-caller";
import * as runtimeNames from "../runtime-names";
import * as dashboardAttachments from "../peers/dashboard-attachments";
import * as fanoutAttachments from "./fanout-attachments";
import { buildFolderItems } from "./folder-browser";
import { createRepoSpawnCtx } from "../create-repo";
import { makeGitIdentity } from "../test-git-identity";
import type { PaneMode } from "./pane-manager";
import { assertDialog } from "./test-helpers";
import { setStagedSenderForTests, resetStagedSenderForTests } from "./message-send";
import type { StagedSendOptions, StagedTeamSendOptions } from "./message-send";
import {
  handleRetire, handleNuke, handleNukeAll, handleResume, handlePause, handleMove,
  handleSend, handleNewAgent, handleScrollUp, handleScrollDown,
  handleHelp, handleResizeLeft, handleFuzzyAgent, handleGoToQuestionAgent, handleRename,
  handleSnapshot,
  handleOpenDiffTool, handleOpenDiffToolVsManager, getActiveDiffProc, setActiveDiffProc, killActiveDiffProc,
  getDiffToolLaunching, setDiffToolLaunching,
  handleAddPermission, handleAnswerQuestion, handleAcknowledgeQuestion,
  getCoordinatorSpawnsInFlight, clearCoordinatorSpawnsInFlight,
  handleCreateTeam, handleAddAgentToTeam, handleDisbandTeam, handleManageRoster, handleManageTeam, handleManageTeamMember,
  handleFolderBrowser, newRepoPrompt, newAgentFormTypeOrder, handleReassign,
} from "./agent-actions";
import { FOREST_REPO, FOREST_ROWS, managerForest } from "./test-manager-forest";
import { addPermissionToSettings, agentSettingsLocalPath, effectiveSpawnCapability } from "../agent-permissions";
import { requestWatchBounceCtx, setCoordinatorHome, resetCoordinatorHome } from "../coordinator";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { readTeams, createTeam, addMember, removeMember, deleteTeam } from "../teams";
import { teamLogPath, channelPath, appendChannelMessage, appendTeamLog } from "../team-channel";
import { existsSync, readdirSync } from "node:fs";
import { saveRegistry, loadRegistry } from "../registry";
import {
  writeAgentTransient,
  isPidAliveCtx,
  resetReadAgentMetaCache,
  processStartEpochSecondsCtx,
} from "../agents";
import { setUserConfigPath, resetUserConfigPath } from "../config";
import { mkdir } from "fs/promises";
import { basename } from "path";
import { MIN_LEFT_WIDTH, MAX_LEFT_WIDTH } from "./split-pane";
import {
  setKillPauseSpawnRunner, resetKillPauseSpawnRunner,
  setNukeResumeSpawnRunner, resetNukeResumeSpawnRunner,
  setSendSpawnRunner, resetSendSpawnRunner,
  setNewAgentSpawnRunner, resetNewAgentSpawnRunner,
  setNewAgentNoWorktreeCallerResolver, resetNewAgentNoWorktreeCallerResolver,
  sealAgentRecord, getRepoId,
  setSealDirectWriteForTesting, resetSealDirectWriteForTesting,
} from "../ib-commands";
import { resolveNoWorktreeCaller } from "../no-worktree-caller";
import { verifyMetaAgainstSeal, readSealRecord } from "../agent-seal";
import { spawnCtx as lifecycleSpawnCtx } from "../agent-lifecycle";
import { spawnCtx as tmuxSpawnCtx } from "../tmux-poller";
import type { SpawnResult } from "../types";
import { setUserHome, resetUserHome } from "../home";
import { stripAnsi } from "../parse-state";

// These tests do REAL subprocess work: `git init`/`commit`/`branch` in the
// diff-tool fixtures, `mkdir -p` via Bun.$ inside handleSnapshot, and a real
// spawn of the external diff tool. Bun's 5s default per-test timeout is a
// measure of MACHINE LOAD, not of correctness — a single subprocess spawn has
// been measured at 156s on a pathologically loaded machine (see commit
// 5c8f254, which raised three other subprocess-spawning files to 60s for the
// same reason). Raising the bound only changes how long a genuinely-stuck test
// waits before failing; it does not weaken a single assertion, because every
// wait below polls a real condition and reports what it was waiting for.
setDefaultTimeout(60_000);

/**
 * Bound for every condition wait in this file.
 *
 * `waitFor`'s own 4s default is sized to sit just under bun's 5s per-test
 * timeout, so that a stuck wait reports WHAT it was waiting for instead of
 * losing the race to a generic "test timed out". That reasoning has to be
 * rescaled here: with the per-test bound raised to 60s above, a 4s wait would
 * be the thing that fires first, and the headroom that timeout was added for
 * would never be used. This keeps the same relationship — comfortably under
 * the test timeout, far above any realistic completion time. It costs nothing
 * on the passing path, where a wait returns the moment its condition holds.
 */
const WAIT_MS = 50_000;

/** Noop spawn runner that always succeeds */
function noopSpawnRunner(): SpawnResult {
  return {
    stdout: new Response("").body!,
    stderr: new Response("").body!,
    exited: Promise.resolve(0),
  } as SpawnResult;
}

/** Build a mock ActionCtx. Returns the ctx plus trackers for calls. */
function makeMockCtx(overrides?: {
  agent?: Agent | null;
  repoHeader?: string | null;
  repoPath?: string;
  repos?: RepoEntry[];
  flatList?: FlatEntry[];
  leftWidth?: number;
  errors?: string[];
  questions?: PendingQuestion[];
  orphanedTmuxSessions?: string[];
  mode?: PaneMode;
  /** §17: focused panel — defaults to "agent-tree". */
  focus?: import("./focus").FocusTarget;
  /** §17.1 Phase 1: sidebar mode — defaults to "agents". */
  sidebarMode?: import("./sidebar").SidebarMode;
  /** §17.1 Phase 2: active selection source — defaults to "agents". */
  activeSelectionSource?: import("./sidebar").SelectionSource;
  /** §17: teams-tree selection — defaults to null. */
  teamsSelection?: import("./selection").Selection;
  /** §17: teamSend stub override. */
  teamSend?: ActionCtx["teamSend"];
  /** §17.3 manage-team: lastAgents on the watcher handle, used by handlers
   *  that look up live Agent records by id (e.g. handleManageTeam for the
   *  <repo>/<id> member labels). Defaults to []. */
  lastAgents?: Agent[];
  /** Every remote agent row (agentTree.remoteAgentRows), shown or not. Defaults to []. */
  remoteRows?: Extract<RemoteEntry, { kind: "remote-agent" }>[];
}): {
  ctx: ActionCtx;
  /** The fan-outs the handler showed as pending (registered with ctx.trackFanOut and visible), in order. */
  readonly fanOuts: PendingFanOut[];
  /** Every fan-out registered with ctx.trackFanOut, shown or not, in order. */
  tracked: PendingFanOut[];
  dialogs: NonNullable<DialogState>[];
  notices: string[];
  refreshCalls: number[];
  scrollUpCalls: number[];
  scrollDownCalls: number[];
  /** Modes passed to loadTailLogIfNeeded, in order. */
  loadTailLogIfNeededCalls: import("./pane-manager").TailLogMode[];
  /** §17: focus targets passed to focusManager.setFocus, in order. */
  setFocusCalls: import("./focus").FocusTarget[];
  /** §17: teamSend invocations the handler made. */
  teamSendCalls: Array<{ teamName: string; members: Agent[]; message: string; fromAgent: string | undefined }>;
  /** §17.1 Phase 2: activeSelectionSource values passed to the ctx setter. */
  setActiveSelectionSourceCalls: import("./sidebar").SelectionSource[];
  /** §17.1 Phase 2: sidebarMode values passed to the ctx setter. */
  setSidebarModeCalls: import("./sidebar").SidebarMode[];
  /** Await every executeAndRefresh action kicked off so far — deterministic
   *  alternative to a fixed Bun.sleep for fire-and-forget send paths. */
  flushActions: () => Promise<void>;
} {
  const dialogs: NonNullable<DialogState>[] = [];
  const notices: string[] = [];
  const tracked: PendingFanOut[] = [];
  const refreshCalls: number[] = [];
  const scrollUpCalls: number[] = [];
  const scrollDownCalls: number[] = [];
  const loadTailLogIfNeededCalls: import("./pane-manager").TailLogMode[] = [];
  const pendingActions: Promise<void>[] = [];
  const setFocusCalls: import("./focus").FocusTarget[] = [];
  const teamSendCalls: Array<{ teamName: string; members: Agent[]; message: string; fromAgent: string | undefined }> = [];
  const setActiveSelectionSourceCalls: import("./sidebar").SelectionSource[] = [];
  const setSidebarModeCalls: import("./sidebar").SidebarMode[] = [];
  let currentFocus: import("./focus").FocusTarget = overrides?.focus ?? "agent-tree";
  let currentSidebarMode: import("./sidebar").SidebarMode = overrides?.sidebarMode ?? "agents";
  let currentActiveSelectionSource: import("./sidebar").SelectionSource =
    overrides?.activeSelectionSource ?? "agents";
  let leftWidth = overrides?.leftWidth ?? 60;

  let currentDialog: DialogState = null;
  const ctx: ActionCtx = {
    remoteStartPending: false,
    submitRemoteMessage: async () => true,
    runRemoteRowCommand: async () => { throw new Error("Unexpected remote command"); },
    runRemotePermissions: async () => { throw new Error("Unexpected remote permissions request"); },
    runRemoteEsc: async () => { throw new Error("Unexpected remote Esc"); },
    runRemoteRowChange: async () => { throw new Error("Unexpected remote change"); },
    readRemoteReassignCandidates: async () => { throw new Error("Unexpected remote reassign candidates read"); },
    runRemoteSnapshot: async () => { throw new Error("Unexpected remote snapshot"); },
    runRemoteSnapshotNote: async () => { throw new Error("Unexpected remote snapshot note"); },
    acknowledgePeerQuestion: async () => { throw new Error("Unexpected peer acknowledge"); },
    pullForRemoteDiff: async () => { throw new Error("Unexpected pull for a remote diff"); },
    get dialog() { return currentDialog; },
    peerService: null,
    remoteSelection: null,
    agentTree: {
      selectedAgent: overrides?.agent ?? null,
      selectedRepoHeader: overrides?.repoHeader ?? null,
      selectedRepoPath: overrides?.repoPath ?? null,
      isSystemCoordinatorSelected: false,
      flatList: overrides?.flatList ?? [],
      unfilteredList: overrides?.flatList ?? [],
      machineName: "studio",
      selectAgent: () => true,
      selectAgentByKey: () => true,
      selectByRepoPath: () => true,
      selectSystemCoordinator: () => true,
      remoteAgentRow: () => null,
      remoteAgentRows: () => overrides?.remoteRows ?? [],
    },
    trackFanOut: (fanOut) => { tracked.push(fanOut); },
    // §17 ActionCtx additions: a focus handle, a teams-tree selection handle,
    // and a teamSend ctx field. Defaults: focus on agent-tree, no teams
    // selection, teamSend stub that returns OK.
    focusManager: {
      current: () => currentFocus,
      setFocus: (t) => { setFocusCalls.push(t); currentFocus = t; },
    },
    get sidebarMode() { return currentSidebarMode; },
    get activeSelectionSource() { return currentActiveSelectionSource; },
    setActiveSelectionSource: (source) => {
      setActiveSelectionSourceCalls.push(source);
      currentActiveSelectionSource = source;
    },
    setSidebarMode: (mode) => {
      setSidebarModeCalls.push(mode);
      currentSidebarMode = mode;
    },
    addFavorite: () => {},
    teamsTree: {
      selection: overrides?.teamsSelection ?? null,
    },
    teamSend: overrides?.teamSend
      ?? (async (teamName, members, message, opts) => {
        teamSendCalls.push({ teamName, members, message, fromAgent: opts?.fromAgent });
        return { ok: true, stdout: `sent to @${teamName}`, stderr: "", exitCode: 0, acceptedRecipientIds: [] };
      }),
    rightPane: {
      mode: overrides?.mode ?? "AGENT LOG",
      agent: null,
      denials: { cycle: () => null, refusal: null, selectedFor: () => [], selectedTools: () => [], deselect: () => {}, applying: new Set<string>() },
      moveDenialCursor: () => {},
      repoCoordinatorAgent: null,
      filteredQuestions: overrides?.questions ?? [],
      questionsSelectedIndex: 0,
      scrollOffset: 5,
      scrollBy(delta: number) { this.scrollOffset = Math.max(0, this.scrollOffset + delta); },
      scrollRepoCoordinator() {},
      errors: overrides?.errors ?? [],
      orphanedTmuxSessions: overrides?.orphanedTmuxSessions ?? [],
      updateContent: () => {},
    },
    tmuxPane: {
      scrollUp: (n?: number) => scrollUpCalls.push(n ?? 10),
      scrollDown: (n?: number) => scrollDownCalls.push(n ?? 10),
    },
    coordinatorPane: {
      scrollUp: () => {},
      scrollDown: () => {},
      resetForAgent: () => {},
    },
    channelPane: {
      scrollUp: () => {},
      scrollDown: () => {},
    },
    teamLogPane: {
      scrollUp: () => {},
      scrollDown: () => {},
    },
    systemDashboard: {
      scrollUp: () => {},
      scrollDown: () => {},
    },
    splitPane: {
      getLeftWidth: () => leftWidth,
      setLeftWidth: (w: number) => { leftWidth = w; },
    },
    tui: { requestRender: () => {} },
    repos: overrides?.repos ?? [],
    watcher: { refresh: () => refreshCalls.push(1), updateRepos: () => {}, recheckHealth: () => {}, lastAgents: overrides?.lastAgents ?? [] },
    diffTool: undefined,
    pendingSelectNewestInRepo: null,
    // Dashboard methods depend on their receiver; arrow stubs hide unbound callbacks.
    showDialog(d: NonNullable<DialogState>) {
      expect(this).toBe(ctx);
      currentDialog = d;
      dialogs.push(d);
    },
    closeDialog() { expect(this).toBe(ctx); currentDialog = null; },
    setNotice(text: string, _kind: "info" | "error") {
      expect(this).toBe(ctx);
      notices.push(text);
    },
    executeAndRefresh: (fn: () => Promise<void>) => {
      // Capture the in-flight action so tests can await it deterministically
      // (flushActions) instead of racing a fixed sleep against the inline
      // outbox drain. Swallow errors here to mirror the real wrapper's
      // try/catch and avoid unhandled rejections leaking across tests.
      const p = (async () => { try { await fn(); } catch { /* ignore */ } })();
      pendingActions.push(p);
      return p;
    },
    syncSelectedAgent: () => {},
    jumpToMode: () => {},
    loadTailLogIfNeeded: (mode) => {
      loadTailLogIfNeededCalls.push(mode);
    },
    setQuestionsFocused: () => {},
    healthReport: undefined,
    getSnapshotPaneWidth: () => leftWidth,
  };
  const flushActions = async () => { await Promise.all(pendingActions); };
  return { ctx, dialogs, notices, get fanOuts() { return tracked.filter((f) => f.visible); }, tracked, refreshCalls, scrollUpCalls, scrollDownCalls, loadTailLogIfNeededCalls, setFocusCalls, teamSendCalls, setActiveSelectionSourceCalls, setSidebarModeCalls, flushActions };
}

// Per-test isolated repo root + coordinator home. sendMessage now writes a
// real outbox.jsonl + .outbox.lock under the CENTRAL outbox dir
// (under `<coordinatorHome>/agents/`), so send-path
// tests MUST pin both: a fresh repoPath (the agent's worktree, used for
// log/state writes) AND a fresh coordinator home (so the central queue dir
// resolves into the sandbox instead of the developer's real ~/.itsybitsy/).
// Without coordinator-home isolation, a queued message from one test can
// drain inline in the NEXT test (sendMessage has no live watchdog in this
// suite), inflating call counts and corrupting target-id assertions.
let sendRepoDir: string;

beforeEach(async () => {
  setKillPauseSpawnRunner(noopSpawnRunner);
  setNukeResumeSpawnRunner(noopSpawnRunner);
  setSendSpawnRunner(noopSpawnRunner);
  setNewAgentSpawnRunner(noopSpawnRunner);
  lifecycleSpawnCtx.set(noopSpawnRunner);
  sendRepoDir = await mkdtemp(join(tmpdir(), "agent-actions-send-"));
  setNewAgentNoWorktreeCallerResolver((cwd, options) =>
    resolveNoWorktreeCaller(cwd, { ...options, registryHome: sendRepoDir }));
  const { setCoordinatorHome } = await import("../coordinator");
  setCoordinatorHome(join(sendRepoDir, "coord-home"));
  setUserHome(sendRepoDir);
  await Bun.write(join(sendRepoDir, ".itsybitsy", "machine-name"), "studio");
});

afterEach(async () => {
  resetKillPauseSpawnRunner();
  resetNukeResumeSpawnRunner();
  resetSendSpawnRunner();
  resetNewAgentSpawnRunner();
  resetNewAgentNoWorktreeCallerResolver();
  lifecycleSpawnCtx.reset();
  tmuxSpawnCtx.reset();
  const { resetCoordinatorHome } = await import("../coordinator");
  resetCoordinatorHome();
  resetUserHome();
  await rm(sendRepoDir, { recursive: true, force: true });
});

describe("handleSnapshot", () => {
  test("saves unwrapped + wrapped snapshots and note to per-agent debug logs and ~/.itsybitsy/snapshots", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-snapshot-"));
    const repoDir = join(baseDir, "repo");
    const homeDir = join(baseDir, "home");
    await mkdir(repoDir, { recursive: true });
    await mkdir(join(homeDir, ".itsybitsy"), { recursive: true });
    setUserConfigPath(join(homeDir, ".itsybitsy", "config.json"));

    try {
      tmuxSpawnCtx.set(() => makeSpawnResult(
        0,
        "› check snapshot mirror\n\n  gpt-5.5 default · /repo\n",
      ));
      const agent = makeAgent({ id: "agent-snap", repoPath: repoDir });
      agent.meta.model = "codex:gpt-5.5";
      agent.meta.tmux_session = "tmux-agent-snap";
      // leftWidth=40 → getSnapshotPaneWidth() returns 40, so the wrapped file
      // uses that width in its header.
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, leftWidth: 40 });

      handleSnapshot(ctx);
      // handleSnapshot is fire-and-forget: a tmux capture, then two `mkdir -p`
      // subprocesses and four file writes, and only THEN the notice and the
      // dialog. The dialog is the last step, so waiting for it also
      // establishes everything asserted below it. A fixed sleep raced all of
      // that work.
      await waitForDialog(dialogs, "handleSnapshot to open its note dialog");

      expect(dialogs).toHaveLength(1);
      expect(notices.at(-1)).toContain("Snapshot saved:");

      const debugDir = join(repoDir, ".itsybitsy", "agents", "agent-snap", "debug-logs");
      const debugFiles = await readdir(debugDir);
      const unwrappedName = debugFiles.find((name) => /^snapshot-.*-waiting-unwrapped\.txt$/.test(name));
      const wrappedName = debugFiles.find((name) => /^snapshot-.*-waiting-wrapped\.txt$/.test(name));
      expect(unwrappedName).toBeDefined();
      expect(wrappedName).toBeDefined();

      const snapshotsDir = join(homeDir, ".itsybitsy", "snapshots");
      const mirrorFiles = await readdir(snapshotsDir);
      const mirrorUnwrappedName = mirrorFiles.find((name) => /^agent-snap-snapshot-.*-waiting-unwrapped\.txt$/.test(name));
      const mirrorWrappedName = mirrorFiles.find((name) => /^agent-snap-snapshot-.*-waiting-wrapped\.txt$/.test(name));
      expect(mirrorUnwrappedName).toBeDefined();
      expect(mirrorWrappedName).toBeDefined();

      const unwrappedText = await Bun.file(join(debugDir, unwrappedName!)).text();
      const wrappedText = await Bun.file(join(debugDir, wrappedName!)).text();
      const mirrorUnwrappedText = await Bun.file(join(snapshotsDir, mirrorUnwrappedName!)).text();
      const mirrorWrappedText = await Bun.file(join(snapshotsDir, mirrorWrappedName!)).text();

      // Debug + mirror copies are byte-identical.
      expect(mirrorUnwrappedText).toBe(unwrappedText);
      expect(mirrorWrappedText).toBe(wrappedText);

      // Both carry the State/Reason header; the wrapped copy notes the pane width.
      expect(unwrappedText).toContain("State: waiting");
      expect(unwrappedText).toContain("check snapshot mirror");
      expect(wrappedText).toContain("State: waiting");
      expect(wrappedText).toContain("Pane width: 40");
      expect(wrappedText).toContain("check snapshot mirror");
      // The unwrapped copy must NOT carry the "Pane width:" line — it's the
      // logical (state-detection) view, not the on-screen view.
      expect(unwrappedText).not.toContain("Pane width:");

      const dialog = assertDialog(dialogs[0]!, "textarea");
      dialog.onSubmit("remember this capture");
      await flushActions();

      // The note base name is the shared prefix (no -unwrapped/-wrapped suffix).
      const baseName = unwrappedName!.replace(/-unwrapped\.txt$/, "");
      const noteText = await Bun.file(join(debugDir, `${baseName}-note.txt`)).text();
      const mirrorNoteText = await Bun.file(join(snapshotsDir, `agent-snap-${baseName}-note.txt`)).text();
      expect(noteText).toBe("remember this capture\n");
      expect(mirrorNoteText).toBe(noteText);
    } finally {
      resetUserConfigPath();
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  test("expands literal tabs (to 3 spaces) in BOTH snapshot bodies, matching the live pane", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-snapshot-tabs-"));
    const repoDir = join(baseDir, "repo");
    const homeDir = join(baseDir, "home");
    await mkdir(repoDir, { recursive: true });
    await mkdir(join(homeDir, ".itsybitsy"), { recursive: true });
    setUserConfigPath(join(homeDir, ".itsybitsy", "config.json"));

    try {
      // Output containing a literal tab — as a codex agent editing a .pbxproj
      // would produce. captureTmuxOutput strips ANSI but does NOT expand tabs;
      // the live display poller does. The snapshot must expand them too.
      tmuxSpawnCtx.set(() => makeSpawnResult(
        0,
        "indented\tvalue with a literal tab\n\n  gpt-5.5 default · /repo\n",
      ));
      const agent = makeAgent({ id: "agent-tab", repoPath: repoDir });
      agent.meta.model = "codex:gpt-5.5";
      agent.meta.tmux_session = "tmux-agent-tab";
      const { ctx } = makeMockCtx({ agent, leftWidth: 60 });

      handleSnapshot(ctx);

      // Wait on exactly what this test asserts: both snapshot bodies present
      // AND fully written. handleSnapshot is fire-and-forget (tmux capture →
      // two `mkdir -p` subprocesses → four writes), which a fixed sleep raced.
      // A dirent appears at open() time, before the contents are flushed, so
      // requiring the header every snapshot body starts with is what makes
      // this proof against a torn read — not just against an absent file.
      const debugDir = join(repoDir, ".itsybitsy", "agents", "agent-tab", "debug-logs");
      const { unwrappedName, wrappedName } = await waitForValue(
        async () => {
          let debugFiles: string[];
          try {
            debugFiles = await readdir(debugDir);
          } catch {
            return null; // dir not created yet
          }
          const unwrappedName = debugFiles.find((name) => /-unwrapped\.txt$/.test(name));
          const wrappedName = debugFiles.find((name) => /-wrapped\.txt$/.test(name));
          if (!unwrappedName || !wrappedName) return null;
          const u = await Bun.file(join(debugDir, unwrappedName)).text();
          const w = await Bun.file(join(debugDir, wrappedName)).text();
          if (!u.startsWith("State: ") || !w.startsWith("State: ")) return null;
          return { unwrappedName, wrappedName };
        },
        { message: `both snapshot bodies to be written under ${debugDir}`, timeoutMs: WAIT_MS },
      );
      expect(unwrappedName).toBeDefined();
      expect(wrappedName).toBeDefined();

      const unwrappedText = await Bun.file(join(debugDir, unwrappedName!)).text();
      const wrappedText = await Bun.file(join(debugDir, wrappedName!)).text();

      // The literal tab is gone; it was expanded to 3 spaces in both bodies.
      expect(unwrappedText).not.toContain("\t");
      expect(wrappedText).not.toContain("\t");
      expect(unwrappedText).toContain("indented   value with a literal tab");
      expect(wrappedText).toContain("indented   value");
    } finally {
      resetUserConfigPath();
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  /** A local agent of a temp repo, its home's snapshots folder and a directory outside both, for the symlink cases. */
  async function linkFixture(prefix: string) {
    const baseDir = await mkdtemp(join(tmpdir(), prefix));
    const repoDir = join(baseDir, "repo");
    const homeDir = join(baseDir, "home");
    const target = join(baseDir, "elsewhere");
    const debugDir = join(repoDir, ".itsybitsy", "agents", "agent-link", "debug-logs");
    await mkdir(join(homeDir, ".itsybitsy"), { recursive: true });
    setUserConfigPath(join(homeDir, ".itsybitsy", "config.json"));
    tmuxSpawnCtx.set(() => makeSpawnResult(0, "WAITING\n"));
    const agent = makeAgent({ id: "agent-link", repoPath: repoDir });
    agent.meta.tmux_session = "tmux-agent-link";
    const snapshots = () => readdir(join(homeDir, ".itsybitsy", "snapshots")).catch(() => [] as string[]);
    return { baseDir, target, debugDir, agent, snapshots };
  }

  test("a symlinked debug-logs refuses the snapshot as a Snapshot error: no dialog, and nothing written in the link's target", async () => {
    const fx = await linkFixture("agent-actions-snapshot-link-");
    try {
      await mkdir(dirname(fx.debugDir), { recursive: true });
      await mkdir(fx.target);
      await symlink(fx.target, fx.debugDir);
      const { ctx, dialogs, notices } = makeMockCtx({ agent: fx.agent, leftWidth: 40 });
      handleSnapshot(ctx);
      await waitFor(() => notices.length > 0, { message: "the snapshot's notice", timeoutMs: WAIT_MS });
      expect(notices).toEqual(["Snapshot error: Error: Snapshot directory is not a plain directory"]);
      expect(dialogs).toHaveLength(0);
      expect(await readdir(fx.target)).toEqual([]);
      // Both folders are checked before either is written in: no copy under the snapshots folder either.
      expect(await fx.snapshots()).toEqual([]);
    } finally {
      resetUserConfigPath();
      await rm(fx.baseDir, { recursive: true, force: true });
    }
  });

  test("a debug-logs swapped for a symlink before the note refuses it as a Note save error, with nothing written in the link's target", async () => {
    const fx = await linkFixture("agent-actions-snapshot-note-link-");
    try {
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: fx.agent, leftWidth: 40 });
      handleSnapshot(ctx);
      await waitForDialog(dialogs, "handleSnapshot to open its note dialog");
      await rename(fx.debugDir, fx.target);
      await symlink(fx.target, fx.debugDir);
      const moved = (await readdir(fx.target)).sort();
      expect(moved).toHaveLength(2);
      assertDialog(dialogs[0]!, "textarea").onSubmit("remember this capture");
      await flushActions();
      expect(notices.at(-1)).toBe("Note save error: Error: Snapshot directory is not a plain directory");
      expect((await readdir(fx.target)).sort()).toEqual(moved);
      // Neither note is written: both folders are checked first.
      expect((await fx.snapshots()).some((name) => name.endsWith("-note.txt"))).toBe(false);
    } finally {
      resetUserConfigPath();
      await rm(fx.baseDir, { recursive: true, force: true });
    }
  });
});

describe("handleRetire", () => {
  test("does nothing when no agent selected", () => {
    const { ctx, dialogs } = makeMockCtx({ agent: null });
    handleRetire(ctx);
    expect(dialogs).toHaveLength(0);
  });

  test("shows confirm dialog", () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleRetire(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "confirm");
    expect(d.prompt).toContain("agent-1");
    expect(d.confirmLabel).toBe("Retire");
  });

  test("onYes calls executeAndRefresh with retireAgent", () => {
    const agent = makeAgent({ id: "agent-1" });
    let executeCalled = false;
    const { ctx, dialogs } = makeMockCtx({ agent });
    ctx.executeAndRefresh = async (fn) => { executeCalled = true; };
    handleRetire(ctx);
    const d = assertDialog(dialogs[0]!, "confirm");
    // onYes calls ctx.executeAndRefresh SYNCHRONOUSLY, and the stub above sets
    // the flag before its first await — so there is nothing to wait for. The
    // old Bun.sleep(1) implied a race that does not exist.
    d.onYes();
    expect(executeCalled).toBe(true);
  });
});

describe("handleNuke", () => {
  test("no agent delegates to handleNukeAll", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo", name: "repo" }];
    const { ctx, dialogs } = makeMockCtx({ agent: null, repos });
    handleNuke(ctx);
    // Should show nuke-all confirm for the single repo
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "confirm");
    expect(d.prompt).toContain("NUKE ALL");
  });

  test("with agent shows confirm dialog", () => {
    const agent = makeAgent({ id: "agent-2" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleNuke(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "confirm");
    expect(d.prompt).toContain("FORCE KILL");
    expect(d.prompt).toContain("agent-2");
  });
});

describe("handleNukeAll", () => {
  test("no repos shows notice", () => {
    const { ctx, notices } = makeMockCtx({ repos: [] });
    handleNukeAll(ctx);
    expect(notices).toEqual(["No repos registered"]);
  });

  test("single repo shows confirm directly", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo", name: "repo" }];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNukeAll(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "confirm");
  });

  test("multiple repos shows select picker first", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo1", name: "repo1" }, { path: "/tmp/repo2", name: "repo2" }];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNukeAll(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "select");
  });
});

describe("handleResume", () => {
  test("does nothing when no agent selected", () => {
    const { ctx, notices } = makeMockCtx({ agent: null });
    handleResume(ctx);
    expect(notices).toHaveLength(0);
  });

  // The old behavior rejected non-stopped/complete agents with
  // "Can only resume stopped or complete agents". That racy state gate was
  // removed — handleResume now defers to resumeAgent()'s tmux-liveness check,
  // so a running/waiting agent still goes through to a resume attempt.
  test("attempts resume for running agent (defers to liveness check)", async () => {
    const agent = makeAgent({ id: "agent-1", state: "running" });
    const { ctx, notices, flushActions } = makeMockCtx({ agent });
    handleResume(ctx);
    // The result notice is set INSIDE the executeAndRefresh body, which the
    // mock ctx captures — so awaiting it awaits exactly the work that produces
    // the notice asserted below. The old fixed sleep raced resumeAgent().
    await flushActions();
    expect(notices.some((n) => n.includes("Can only resume"))).toBe(false);
    expect(notices.some((n) => n.includes("Resuming") || n.includes("Resumed") || n.includes("Resume failed"))).toBe(true);
  });

  test("attempts resume for waiting agent (defers to liveness check)", async () => {
    const agent = makeAgent({ id: "agent-1", state: "waiting" });
    const { ctx, notices, flushActions } = makeMockCtx({ agent });
    handleResume(ctx);
    await flushActions();
    expect(notices.some((n) => n.includes("Can only resume"))).toBe(false);
    expect(notices.some((n) => n.includes("Resuming") || n.includes("Resumed") || n.includes("Resume failed"))).toBe(true);
  });

  test("resumes stopped agent", async () => {
    const agent = makeAgent({ id: "agent-1", state: "stopped" });
    const { ctx, notices, flushActions } = makeMockCtx({ agent });
    handleResume(ctx);
    await flushActions();
    expect(notices.some((n) => n.includes("Resumed") || n.includes("Resume failed"))).toBe(true);
  });

  test("resumes complete agent", async () => {
    const agent = makeAgent({ id: "agent-1", state: "complete" });
    const { ctx, notices, flushActions } = makeMockCtx({ agent });
    handleResume(ctx);
    await flushActions();
    expect(notices.some((n) => n.includes("Resumed") || n.includes("Resume failed"))).toBe(true);
  });

  test("shows immediate 'Resuming…' notice synchronously on press", () => {
    const agent = makeAgent({ id: "agent-1", state: "stopped" });
    const { ctx, notices } = makeMockCtx({ agent });
    handleResume(ctx);
    // The "Resuming…" notice must appear synchronously, before resumeAgent
    // resolves — no await here.
    expect(notices[0]).toBe("Resuming agent-1…");
  });

  // The old in-memory `resumingAgentIds` double-press guard has been removed.
  // Concurrent-press protection is now durable: resumeAgent() takes the
  // cross-process op-guard (acquireAgentOperation, kind `restarting`) and a
  // second concurrent attempt is refused with "Agent is currently restarting…",
  // which handleResume surfaces as "Resume failed: …". That refusal is tested
  // at the resumeAgent level in ib-commands.test.ts; here we only verify the
  // handler still issues a single resume per press and surfaces the result.
  test("each press issues one resume and surfaces its result", async () => {
    const agent = makeAgent({ id: "agent-1", state: "stopped" });
    let resumeAttempts = 0;
    const inFlight: Promise<void>[] = [];
    const { ctx, notices } = makeMockCtx({ agent });
    ctx.executeAndRefresh = (fn) => {
      resumeAttempts++;
      // Keep the body's promise so the test can await the real resume instead
      // of guessing at a sleep. Nothing is asserted about it — this only stops
      // the fire-and-forget work from outliving the test and landing in the
      // next one.
      inFlight.push(fn().catch(() => {}));
      return Promise.resolve();
    };
    handleResume(ctx);
    expect(resumeAttempts).toBe(1);
    expect(notices).toContain("Resuming agent-1…");
    await Promise.all(inFlight);
  });

  // ── coordinator SPAWN double-press guard (UI-layer, FIX 2) ──────────────────
  //
  // When no coordinator exists yet there is no agent dir / meta.transient.json,
  // so the durable op-guard inside resumeAgent() structurally can't cover the
  // first-time spawn. A small per-repo in-flight set serializes the spawn path
  // so two rapid 'R' presses don't both newAgent() into the same dir.
  describe("coordinator-spawn in-flight guard", () => {
    afterEach(() => {
      clearCoordinatorSpawnsInFlight();
    });

    test("double-press only fires one coordinator spawn", async () => {
      // Non-existent repo path → checkCoordinatorExists() returns exists:false,
      // so handleResume takes the SPAWN branch (the path the durable guard
      // can't cover).
      const repos: RepoEntry[] = [{ path: "/tmp/ib-no-coord-doublepress", name: "my-repo" }];
      const { ctx } = makeMockCtx({ repoHeader: "my-repo", repoPath: repos[0]!.path, repos });

      // Hold each executeAndRefresh body pending so the in-flight key stays set
      // across the second synchronous press (mirrors the real race: the first
      // press's async spawn hasn't finished when the second press lands).
      let entered = 0;
      const pending: Array<() => Promise<void>> = [];
      ctx.executeAndRefresh = (fn) => {
        entered++;
        pending.push(fn); // capture, do NOT run → key stays held
        return Promise.resolve();
      };

      handleResume(ctx); // first press: takes the in-flight key, queues the spawn
      handleResume(ctx); // second press: blocked synchronously by the in-flight key

      // Only the first press entered the spawn path.
      expect(entered).toBe(1);
      expect(getCoordinatorSpawnsInFlight().has("repo:/tmp/ib-no-coord-doublepress")).toBe(true);
    });

    test("in-flight key is released after the spawn body completes", async () => {
      const repos: RepoEntry[] = [{ path: "/tmp/ib-no-coord-release", name: "my-repo" }];
      const { ctx, flushActions } = makeMockCtx({ repoHeader: "my-repo", repoPath: repos[0]!.path, repos });

      // The default makeMockCtx executeAndRefresh runs the body to completion
      // (checkCoordinatorExists → exists:false → newAgent stubbed by the noop
      // spawn runner from beforeEach) AND registers the promise so flushActions
      // can await it. Awaiting the real completion is deterministic — the old
      // fixed Bun.sleep(20) raced the spawn body and flaked under CPU load.
      handleResume(ctx);
      await flushActions();

      // finally cleared the key, so the path is open for a subsequent press.
      expect(getCoordinatorSpawnsInFlight().has("repo:/tmp/ib-no-coord-release")).toBe(false);
    });

    test("in-flight key is released even when the spawn body THROWS", async () => {
      const repos: RepoEntry[] = [{ path: "/tmp/ib-no-coord-throw", name: "my-repo" }];
      const { ctx, flushActions } = makeMockCtx({ repoHeader: "my-repo", repoPath: repos[0]!.path, repos });

      // Force the spawn body to throw: checkCoordinatorExists → exists:false →
      // newAgent rejects because its spawn runner throws. The body's `finally`
      // must still release the in-flight key. The default makeMockCtx
      // executeAndRefresh already swallows the rejection (mirrors the real
      // wrapper) and registers the promise, so flushActions awaits the real
      // completion deterministically instead of racing a fixed Bun.sleep(20).
      setNewAgentSpawnRunner(() => { throw new Error("boom: spawn failed"); });

      handleResume(ctx);
      await flushActions();

      // Despite the throw, the finally released the key — no stuck guard.
      expect(getCoordinatorSpawnsInFlight().has("repo:/tmp/ib-no-coord-throw")).toBe(false);
    });
  });
});

describe("handlePause", () => {
  test("does nothing when no agent selected", () => {
    const { ctx, notices, dialogs } = makeMockCtx({ agent: null });
    handlePause(ctx);
    expect(notices).toHaveLength(0);
    expect(dialogs).toHaveLength(0);
  });

  test("shows notice for stopped agent", () => {
    const agent = makeAgent({ id: "agent-1", state: "stopped" });
    const { ctx, notices } = makeMockCtx({ agent });
    handlePause(ctx);
    expect(notices).toEqual(["Can only pause running, waiting, or complete agents"]);
  });

  test("shows confirm for complete agent", () => {
    const agent = makeAgent({ id: "agent-1", state: "complete" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handlePause(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "confirm");
  });

  test("shows notice for archived agent", () => {
    const agent = makeAgent({ id: "agent-1", state: "running", archived: true });
    const { ctx, notices } = makeMockCtx({ agent });
    handlePause(ctx);
    expect(notices).toEqual(["Can only pause running, waiting, or complete agents"]);
  });

  test("shows confirm for running agent", () => {
    const agent = makeAgent({ id: "agent-1", state: "running" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handlePause(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "confirm");
  });

  test("shows confirm for waiting agent", () => {
    const agent = makeAgent({ id: "agent-1", state: "waiting" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handlePause(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "confirm");
  });
});

describe("handleMove", () => {
  const moved = { ok: true, exitCode: 0, stdout: "Moved agent-1 from laptop-a to laptop-b", stderr: "" };
  /** A paired machine's link, as the peer service lists it. */
  const link = (id: string, name: string, connected: boolean) => ({ id, name, connected }) as never;

  function moving(agent: Agent | null, links: unknown[], result: IbCommandResult = moved) {
    const m = makeMockCtx({ agent });
    m.ctx.peerService = { view: () => ({ links }) } as unknown as ActionCtx["peerService"];
    const runs: Array<[string, string, string | null]> = [];
    m.ctx.runMove = async (address, label, machine) => { runs.push([address, label, machine]); return result; };
    return { ...m, runs };
  }

  test("an agent here goes to a connected paired machine: the dialog picks it, Move runs ib move from ib watch", async () => {
    const agent = makeAgent({ id: "agent-1", repoRegistryName: "app" });
    const { ctx, dialogs, notices, runs } = moving(agent, [link("a".repeat(64), "laptop-b", true), link("b".repeat(64), "laptop-c", false)]);
    handleMove(ctx);
    const dialog = assertDialog(dialogs[0]!, "move-agent");
    // Only the connected machine: never the agent's own.
    expect(dialog.machines).toEqual([{ name: "laptop-b", label: "laptop-b" }]);
    expect(dialog.agentLabel).toBe("agent-1");
    expect(dialog.focused).toBe("machine");
    dialog.onMove("laptop-b", "laptop-b");
    await Bun.sleep(0);
    expect(runs).toEqual([["@app/agent-1", "agent-1", "laptop-b"]]);
    expect(notices).toEqual(["Moved agent-1 from laptop-a to laptop-b"]);
    expect(dialogs).toHaveLength(1);
  });

  test("a paired machine's agent comes only here; a move the check refuses shows every problem", async () => {
    const refused = { ok: false, exitCode: 1, stdout: "", stderr: "worker-abc cannot move from Laptop B to laptop-a:\n  laptop-a: An agent worker-abc is already active in itsybitsy" };
    const { ctx, dialogs, notices, runs } = moving(null, [link("a".repeat(64), "laptop-c", true)], refused);
    ctx.remoteSelection = {
      kind: "remote-agent", peerId: "peer-b", peerName: "Laptop B", connector: "", linkStatus: "connected", orphaned: false,
      remote: {
        id: "worker-abc", nickname: null, repoName: "itsybitsy", repoRegistryName: "itsybitsy", repoPath: "/remote/itsybitsy", state: "running",
        agentType: "worker", manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const,
      },
    };
    handleMove(ctx);
    const dialog = assertDialog(dialogs[0]!, "move-agent");
    expect(dialog.machines).toEqual([{ name: null, label: "This machine" }]);
    dialog.onMove(null, "This machine");
    await Bun.sleep(0);
    expect(runs).toEqual([["Laptop B/itsybitsy/worker-abc", "Laptop B/itsybitsy/worker-abc", null]]);
    expect(notices).toEqual(["worker-abc cannot move from Laptop B to laptop-a:"]);
    const shown = assertDialog(dialogs[1]!, "cleanup-warnings");
    expect(shown.title).toBe("Move");
    expect(shown.text).toBe(refused.stderr);
  });

  test("with no paired machine connected, or no agent, there is nothing to move", () => {
    const none = moving(makeAgent({ id: "agent-1" }), [link("a".repeat(64), "laptop-b", false)]);
    handleMove(none.ctx);
    expect(none.notices).toEqual(["No paired machine is connected"]);
    expect(none.dialogs).toEqual([]);
    const empty = moving(null, []);
    handleMove(empty.ctx);
    expect(empty.notices).toEqual(["No agent selected"]);
  });

  test("the dialog: arrows change the machine, Tab reaches the buttons, Enter on Move moves, Esc cancels", () => {
    const chosen: Array<string | null> = [];
    let closed = 0;
    const dialog: Extract<NonNullable<DialogState>, { type: "move-agent" }> = {
      type: "move-agent", agentLabel: "agent-1", focused: "machine", machine: 0,
      machines: [{ name: "laptop-b", label: "laptop-b" }, { name: "laptop-c", label: "laptop-c" }],
      onMove: machine => { chosen.push(machine); },
    };
    const dialogCtx: DialogCtx = { _dialog: dialog, repos: [], tui: null, closeDialog: () => { closed++; } };
    handleDialogInput(dialogCtx, "\x1b[C");
    expect(dialog.machine).toBe(1);
    handleDialogInput(dialogCtx, "\x1b[C");
    expect(dialog.machine).toBe(0);
    handleDialogInput(dialogCtx, "\x1b[D");
    expect(dialog.machine).toBe(1);
    handleDialogInput(dialogCtx, "\t");
    expect(dialog.focused).toBe("cancel");
    handleDialogInput(dialogCtx, "\t");
    expect(dialog.focused).toBe("move");
    handleDialogInput(dialogCtx, "\r");
    expect(chosen).toEqual(["laptop-c"]);
    expect(closed).toBe(0);
    handleDialogInput(dialogCtx, "\x1b[D");
    expect(dialog.focused).toBe("cancel");
    handleDialogInput(dialogCtx, "\r");
    expect(closed).toBe(1);
    handleDialogInput(dialogCtx, "\x1b");
    expect(closed).toBe(2);
    expect(chosen).toEqual(["laptop-c"]);
  });
});

describe("handleSend", () => {
  test("a send dialog runs /bounce locally and shows the watcher outcome", async () => {
    let requested = 0;
    requestWatchBounceCtx.set(async () => {
      requested++;
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    });
    try {
      const agent = makeAgent({ id: "agent-1", repoPath: sendRepoDir });
      const { ctx, dialogs, notices } = makeMockCtx({ agent });
      handleSend(ctx);
      assertDialog(dialogs[0]!, "textarea").onSubmit(" /bounce ");
      await waitFor(() => notices.includes("ib watch bounce started."));
      expect(requested).toBe(1);
      expect(ctx.dialog).toBeNull();
    } finally {
      requestWatchBounceCtx.reset();
    }
  });

  test("does nothing when no agent selected", () => {
    const { ctx, dialogs } = makeMockCtx({ agent: null });
    handleSend(ctx);
    expect(dialogs).toHaveLength(0);
  });

  test("shows textarea dialog", () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleSend(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "textarea");
  });

  test("onSubmit calls sendMessage", async () => {
    const agent = makeAgent({ id: "agent-1", repoPath: sendRepoDir });
    agent.meta.tmux_session = "itsybitsy-abcd1234-agent-1";
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("Hello agent");
    await flushActions();
    expect(notices).toContain("Sent to agent-1");
  });

  test("empty message cancels send", () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("   ");
    expect(notices).toEqual(["Send cancelled"]);
  });

  test("shows textarea dialog for per-repo coordinator when repo header selected", () => {
    const coordAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    const { ctx, dialogs } = makeMockCtx({ repoHeader: "my-repo" });
    ctx.rightPane.repoCoordinatorAgent = coordAgent;
    handleSend(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "textarea");
    expect(d.prompt).toContain("coord-1");
  });

  test("per-repo coordinator send calls sendMessage", async () => {
    const coordAgent = makeAgent({ id: "coord-1", repoPath: sendRepoDir });
    coordAgent.meta.agentType = "repo-coordinator";
    coordAgent.meta.tmux_session = "itsybitsy-abcd1234-coord-1";
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repoHeader: "my-repo" });
    ctx.rightPane.repoCoordinatorAgent = coordAgent;
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("Hello coordinator");
    await flushActions();
    expect(notices).toContain("Sent to coord-1");
  });

  test("does nothing when repo header selected but no coordinator agent", () => {
    const { ctx, dialogs } = makeMockCtx({ repoHeader: "my-repo" });
    // repoCoordinatorAgent is null by default
    handleSend(ctx);
    expect(dialogs).toHaveLength(0);
  });

  test("shows notice and no dialog when repo coordinator is stopped", () => {
    const coordAgent = makeAgent({ id: "coord-1", state: "stopped", meta: { agentType: "repo-coordinator" } as any });
    const { ctx, dialogs, notices } = makeMockCtx({ repoHeader: "my-repo" });
    ctx.rightPane.repoCoordinatorAgent = coordAgent;
    handleSend(ctx);
    expect(dialogs).toHaveLength(0);
    expect(notices).toEqual(["Coordinator coord-1 is not running"]);
  });

  for (const cmd of ["/restart", "/respawn"]) {
    test(`s-dialog submit of '${cmd}' to system coordinator fresh-restarts and does NOT send verbatim`, async () => {
      // Parity with the Telegram /restart dispatch and the coordinator chat box:
      // /restart and /respawn in the `s`-dialog tear down + rebuild a FRESH
      // session via restartSystemCoordinatorFresh instead of being typed into
      // Claude's prompt. Drive the coordinator lifecycle through the injected
      // coordinatorSpawnCtx and prove: kill precedes new-session, a cleared
      // marker is written, and the outbox send runner never emitted the command.
      const {
        coordinatorSpawnCtx, setCoordinatorSleepFn, resetCoordinatorSleepFn,
      } = await import("../coordinator");
      const coordHome = await mkdtemp(join(tmpdir(), "aa-restart-home-"));
      const typesHome = await mkdtemp(join(tmpdir(), "aa-restart-types-"));
      const cfgDir = await mkdtemp(join(tmpdir(), "aa-restart-cfg-"));
      setUserConfigPath(join(cfgDir, "config.json"));
      setCoordinatorHome(coordHome);
      setUserHome(typesHome);
      setCoordinatorSleepFn(async () => {});

      const streamOf = (text: string): ReadableStream<Uint8Array> => {
        const enc = new TextEncoder();
        return new ReadableStream({ start(c) { c.enqueue(enc.encode(text)); c.close(); } });
      };
      const emptyStreamOf = (): ReadableStream<Uint8Array> =>
        new ReadableStream({ start(c) { c.close(); } });

      const coordCommands: string[][] = [];
      let running = false;
      coordinatorSpawnCtx.set((c2: string[], _opts?: any) => {
        coordCommands.push([...c2]);
        if (c2.includes("new-session")) running = true;
        const exit = c2.includes("has-session") && !running ? 1 : 0;
        return { stdout: streamOf(""), stderr: emptyStreamOf(), exited: Promise.resolve(exit) } as any;
      });
      // waitForCoordinatorReady captures the pane via the tmux-poller spawnCtx.
      tmuxSpawnCtx.set((_cmd: string[], _opts?: any) =>
        ({ stdout: streamOf("Claude Code v1.0.0"), stderr: emptyStreamOf(), exited: Promise.resolve(0) } as any));

      const sendKeys: string[][] = [];
      setSendSpawnRunner((c: string[]) => { sendKeys.push(c); return noopSpawnRunner(); });

      try {
        const { ctx, dialogs, notices, flushActions } = makeMockCtx({});
        ctx.agentTree.isSystemCoordinatorSelected = true;
        handleSend(ctx);
        const d = assertDialog(dialogs[0]!, "textarea");
        d.onSubmit(cmd);
        await flushActions();

        // Fresh-restart lifecycle ran: kill (discard) precedes new-session (ensure).
        const coordStrs = coordCommands.map((c) => c.join(" "));
        const killIdx = coordStrs.findIndex((c) => c.includes("kill-session"));
        const newIdx = coordStrs.findIndex((c) => c.includes("new-session"));
        expect(killIdx).toBeGreaterThanOrEqual(0);
        expect(newIdx).toBeGreaterThan(killIdx);

        // Cleared marker written → FRESH restart, not a resume.
        const markerExists = await Bun.file(join(coordHome, "coordinator-session.cleared")).exists();
        expect(markerExists).toBe(true);

        // Success notice surfaced; NOT the verbatim "Sent to coordinator" notice.
        expect(notices).toContain("Coordinator restarted with a fresh session");
        expect(notices).not.toContain("Sent to coordinator");

        // The command was NOT sent verbatim to the coordinator via the outbox.
        const verbatim = sendKeys.find(
          (c) => c[0] === "tmux" && c[1] === "send-keys" && c[4] === "-l" && typeof c[6] === "string" && c[6].includes(cmd),
        );
        expect(verbatim).toBeUndefined();
      } finally {
        coordinatorSpawnCtx.reset();
        tmuxSpawnCtx.reset();
        resetCoordinatorSleepFn();
        resetCoordinatorHome();
        resetUserConfigPath();
        resetSendSpawnRunner();
        resetUserHome();
        await rm(coordHome, { recursive: true, force: true });
        await rm(typesHome, { recursive: true, force: true });
        await rm(cfgDir, { recursive: true, force: true });
      }
    });
  }
});

describe("handleNewAgent", () => {
  test("no repos shows notice", () => {
    const { ctx, notices } = makeMockCtx({ repos: [] });
    handleNewAgent(ctx);
    expect(notices).toEqual(["No repos registered"]);
  });

  test("single repo shows new-agent-form immediately", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo", name: "repo" }];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNewAgent(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "new-agent-form");
  });

  test("multiple repos with selected agent infers repo", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo1", name: "repo1" }, { path: "/tmp/repo2", name: "repo2" }];
    const agent = makeAgent({ id: "agent-1", repoPath: "/tmp/repo2" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos });
    handleNewAgent(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "new-agent-form");
  });

  test("multiple repos without selection falls back to first repo", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo1", name: "repo1" }, { path: "/tmp/repo2", name: "repo2" }];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNewAgent(ctx);
    expect(dialogs).toHaveLength(1);
    assertDialog(dialogs[0]!, "new-agent-form");
  });

  test("repo with saved defaultAgentType pre-selects it in dialog", () => {
    const repos: RepoEntry[] = [
      { path: "/tmp/repo", name: "repo", defaultAgentType: "worker" },
    ];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNewAgent(ctx);
    const d = assertDialog(dialogs[0]!, "new-agent-form");
    // worker is one of the built-in spawnable types, so it should be valid
    if (d.availableTypes.includes("worker")) {
      expect(d.agentType).toBe("worker");
    }
  });

  test("repo with missing defaultAgentType falls back to manager", () => {
    const repos: RepoEntry[] = [
      { path: "/tmp/repo", name: "repo", defaultAgentType: "this-type-does-not-exist" },
    ];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNewAgent(ctx);
    const d = assertDialog(dialogs[0]!, "new-agent-form");
    // "this-type-does-not-exist" is not in availableTypes, so fall back to manager
    expect(d.availableTypes).not.toContain("this-type-does-not-exist");
    if (d.availableTypes.includes("manager")) {
      expect(d.agentType).toBe("manager");
    }
  });

  test("repo without defaultAgentType uses manager fallback", () => {
    const repos: RepoEntry[] = [{ path: "/tmp/repo", name: "repo" }];
    const { ctx, dialogs } = makeMockCtx({ repos });
    handleNewAgent(ctx);
    const d = assertDialog(dialogs[0]!, "new-agent-form");
    if (d.availableTypes.includes("manager")) {
      expect(d.agentType).toBe("manager");
    }
  });

  test("submitting new-agent-form with candidate paths prompts and stages selected attachments", async () => {
    const testDir = join(process.cwd(), `.test-aa-newagent-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    const file = join(testDir, "spec.txt");
    await Bun.write(file, "specification");

    try {
      const repos: RepoEntry[] = [{ path: testDir, name: "repo" }];
      const { ctx, dialogs, flushActions } = makeMockCtx({ repos });
      handleNewAgent(ctx);
      const d = assertDialog(dialogs[0]!, "new-agent-form");

      // Submit with path in prompt
      d.onSubmit("worker-1", "worker", `Read ${file}`);
      // The candidate paths are checked asynchronously before the picker opens.
      await waitFor(() => dialogs.length >= 2, { message: "the attachment picker", timeoutMs: WAIT_MS });

      // Should open multi-select dialog for attachments
      expect(dialogs.length).toBe(2);
      const picker = assertDialog(dialogs[1]!, "multi-select");
      expect(picker.items).toEqual([file]);
      expect(picker.checked).toEqual([false]);

      picker.onSubmit([0]);
      await flushActions();
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });
});

describe("handleScrollUp / handleScrollDown", () => {
  test("scrollUp increments scrollOffset and calls tmuxPane.scrollUp", () => {
    const { ctx, scrollUpCalls } = makeMockCtx();
    const before = ctx.rightPane.scrollOffset;
    handleScrollUp(ctx);
    expect(ctx.rightPane.scrollOffset).toBe(before + 10);
    expect(scrollUpCalls).toHaveLength(1);
  });

  test("scrollDown decrements scrollOffset and calls tmuxPane.scrollDown", () => {
    const { ctx, scrollDownCalls } = makeMockCtx();
    ctx.rightPane.scrollOffset = 15;
    handleScrollDown(ctx);
    expect(ctx.rightPane.scrollOffset).toBe(5);
    expect(scrollDownCalls).toHaveLength(1);
  });

  test("scrollDown does not go below 0", () => {
    const { ctx, scrollDownCalls } = makeMockCtx();
    ctx.rightPane.scrollOffset = 3;
    handleScrollDown(ctx);
    expect(ctx.rightPane.scrollOffset).toBe(0);
    expect(scrollDownCalls).toHaveLength(1);
  });

  for (const mode of ["AGENT LOG", "WATCHDOG LOG", "PROXY LOG"] as const) {
    test(`scrollUp triggers loadTailLogIfNeeded("${mode}") when in ${mode} mode`, () => {
      const { ctx, loadTailLogIfNeededCalls } = makeMockCtx({ mode });
      handleScrollUp(ctx);
      expect(loadTailLogIfNeededCalls).toEqual([mode]);
    });

    test(`scrollDown triggers loadTailLogIfNeeded("${mode}") when in ${mode} mode`, () => {
      const { ctx, loadTailLogIfNeededCalls } = makeMockCtx({ mode });
      handleScrollDown(ctx);
      expect(loadTailLogIfNeededCalls).toEqual([mode]);
    });
  }

  test("scrollUp/scrollDown do NOT trigger loadTailLogIfNeeded outside the tail-log modes", () => {
    const { ctx, loadTailLogIfNeededCalls } = makeMockCtx({ mode: "DENIALS" });
    handleScrollUp(ctx);
    handleScrollDown(ctx);
    expect(loadTailLogIfNeededCalls).toHaveLength(0);
  });
});

describe("handleHelp", () => {
  test("shows help dialog", () => {
    const { ctx, dialogs } = makeMockCtx();
    handleHelp(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "help");
    expect(d.lines.length).toBeGreaterThan(5);
  });

  test("help legend lists the N nickname action", () => {
    const { ctx, dialogs } = makeMockCtx();
    handleHelp(ctx);
    const d = assertDialog(dialogs[0]!, "help");
    const text = d.lines.join("\n");
    expect(text).toContain("nickname agent");
  });

  test("help legend lists the team keys, in the Actions and Team sections", () => {
    const { ctx, dialogs } = makeMockCtx();
    handleHelp(ctx);
    const lines = assertDialog(dialogs[0]!, "help").lines.map(stripAnsi);
    const row = (key: string, desc: string) => `  ${key.padEnd(18)}${desc}`;
    expect(lines).toContain(row("t", "add agent to team / remove from team"));
    const team = lines.indexOf("Team (Teams tab)");
    expect(lines.slice(team, team + 5)).toEqual([
      "Team (Teams tab)",
      row("t", "edit roster (on a team)"),
      row("x", "disband / remove a member (on a team)"),
      row("x", "remove from team / retire (on a member)"),
      "",
    ]);
  });

  test("help shows the collector light's details first, only when probed", () => {
    const { ctx, dialogs } = makeMockCtx();
    handleHelp(ctx);
    expect(assertDialog(dialogs[0]!, "help").lines.join("\n")).not.toContain("Collector");

    ctx.collectorStatus = { light: "green", state: "ok", pid: 4242, heartbeatAgeMs: 2000, launches: 1 };
    handleHelp(ctx);
    const lines = assertDialog(dialogs[1]!, "help").lines.map(stripAnsi);
    expect(lines[0]).toBe("Status");
    expect(lines[1]).toContain("Collector");
    expect(lines[1]).toContain("ok: pid 4242, heartbeat 2s ago, 1 launch");
  });

  test("help shows a Remote Control row next to Collector only while its light is shown", () => {
    const { ctx, dialogs } = makeMockCtx();
    const helpLines = () => {
      handleHelp(ctx);
      return assertDialog(dialogs[dialogs.length - 1]!, "help").lines.map(stripAnsi);
    };

    ctx.remoteControlStatus = { light: null, state: "off" };
    expect(helpLines().join("\n")).not.toContain("Remote Control");

    // Without a Collector probe the Status section still opens the panel.
    ctx.remoteControlStatus = { light: "green", state: "on" };
    let lines = helpLines();
    expect(lines[0]).toBe("Status");
    expect(lines[1]).toBe(`  ${"Remote Control".padEnd(18)}on`);
    expect(lines[2]).toBe("");

    ctx.collectorStatus = { light: "green", state: "ok", pid: 4242, heartbeatAgeMs: 2000, launches: 1 };
    ctx.remoteControlStatus = { light: "yellow", state: "pending-on" };
    lines = helpLines();
    expect(lines.slice(0, 5)).toEqual([
      "Status",
      `  ${"Collector".padEnd(18)}ok: pid 4242, heartbeat 2s ago, 1 launch`,
      `  ${"Remote Control".padEnd(18)}turned on in system-coordinator.md;`,
      `  ${"".padEnd(18)}restart the coordinator (R) to apply`,
      "",
    ]);

    ctx.remoteControlStatus = { light: "yellow", state: "pending-off" };
    lines = helpLines();
    expect(lines.slice(2, 4)).toEqual([
      `  ${"Remote Control".padEnd(18)}turned off in system-coordinator.md;`,
      `  ${"".padEnd(18)}still on until the coordinator restarts (R)`,
    ]);

    ctx.remoteControlStatus = { light: "yellow", state: "stopped" };
    lines = helpLines();
    expect(lines.slice(2, 5)).toEqual([
      `  ${"Remote Control".padEnd(18)}on in system-coordinator.md;`,
      `  ${"".padEnd(18)}coordinator stopped: start it (R)`,
      "",
    ]);
  });

  test("help shows a Telegram row last in Status, only with a connection view", () => {
    const { ctx, dialogs } = makeMockCtx();
    const helpLines = () => {
      handleHelp(ctx);
      return assertDialog(dialogs[dialogs.length - 1]!, "help").lines.map(stripAnsi);
    };
    const row = (key: string, desc: string) => `  ${key.padEnd(18)}${desc}`;

    // No token → no view → no row.
    ctx.telegramConnection = null;
    expect(helpLines().join("\n")).not.toContain("Telegram");

    ctx.telegramConnection = { state: "connected", lastError: null, lastErrorAt: null, outboxPending: 0 };
    let lines = helpLines();
    expect(lines.slice(0, 3)).toEqual(["Status", row("Telegram", "connected"), ""]);

    ctx.collectorStatus = { light: "green", state: "ok", pid: 4242, heartbeatAgeMs: 2000, launches: 1 };
    ctx.remoteControlStatus = { light: "green", state: "on" };
    ctx.telegramConnection = {
      state: "reconnecting",
      lastError: "HTTP 502",
      lastErrorAt: Date.now() - 40_000,
      outboxPending: 2,
    };
    lines = helpLines();
    expect(lines[1]).toContain("Collector");
    expect(lines[2]).toBe(row("Remote Control", "on"));
    expect(lines[3]).toMatch(/^ {2}Telegram {10}reconnecting — HTTP 502 \(4\ds ago\); 2 queued$/);
    expect(lines[4]).toBe("");

    // A long disabled reason continues on rows with an empty key.
    ctx.telegramConnection = {
      state: "disabled",
      lastError: "no recent inbound from an allowlisted private chat. DM your bot, then restart ib watch.",
      lastErrorAt: null,
      outboxPending: 0,
    };
    lines = helpLines();
    expect(lines[3]!.startsWith(row("Telegram", "disabled — no recent inbound"))).toBe(true);
    expect(lines[4]!.startsWith(row("", ""))).toBe(true);
    expect(lines[4]!.trim()).not.toBe("");
  });

  test("help lists every key section and row, byte for byte", () => {
    const { ctx, dialogs } = makeMockCtx();
    handleHelp(ctx);
    const bold = "\x1b[1m";
    const reset = "\x1b[0m";
    const header = (title: string) => `${bold}${title}${reset}`;
    const row = (key: string, desc: string) => `  ${bold}${key.padEnd(18)}${reset}${desc}`;
    expect(assertDialog(dialogs[0]!, "help").lines).toEqual([
      header("Navigation"),
      row("j / k / ↑↓", "select agent"),
      row("1 / 2 / 3", "switch sidebar (Agents / Teams / Favorites)"),
      row("@", "fuzzy jump to agent/repo/coordinator"),
      row("/", "command palette: search every command"),
      "",
      header("Panes"),
      row("p / n / ←→", "cycle pane left/right"),
      row("[ / ]", "resize tmux/right split"),
      row("d / g / e / q", "diff / status / errors / questions"),
      row("Space / Enter", "in DENIALS (Tab): select or widen / confirm"),
      row("J / K", "in DENIALS (Tab): last / first row"),
      "",
      header("Scroll"),
      row(";", "scroll up"),
      row("l", "scroll down"),
      row("Shift+; (:)", "scroll all the way with ;"),
      row("Shift+L", "scroll all the way with l"),
      "",
      header("Actions"),
      row("s", "send message"),
      row("E", "cross-repo send"),
      row("T", "create team"),
      row("t", "add agent to team / remove from team"),
      row("b", "add permission / toggle sub-agent spawning (Tab)"),
      row("m", "merge"),
      row("x / !", "retire / nuke (all if none selected)"),
      row("R", "resume agent / reset repo coordinator (loses grants)"),
      row("P", "pause"),
      row("M", "move to another machine"),
      row("r", "reassign"),
      row("N", "nickname agent"),
      row(".", "favorite/unfavorite agent (★, Favorites tab)"),
      row("a", "new agent"),
      "",
      header("Team (Teams tab)"),
      row("t", "edit roster (on a team)"),
      row("x", "disband / remove a member (on a team)"),
      row("x", "remove from team / retire (on a member)"),
      "",
      header("Repo"),
      row("+ / A", "add repo"),
      row("x / D", "remove repo (on header)"),
      row("r", "rename repo (on header)"),
      row("c", "clone here (on a repo only a peer has)"),
      row("f", "fix resolvable health warnings"),
      row("V", "cycle filter: all / non-empty / running-only"),
      row(".", "pin/unpin repo (on header; stays visible under V)"),
      "",
      header("Open"),
      row("w", "worktree"),
      row("o", "diff tool"),
      row("O", "diff tool vs manager"),
      row("G", "Ghostty (repo/worktree)"),
      row("C", "Ghostty (Claude tmux; remote agent: its terminal)"),
      row("S", "snapshot"),
      "",
      header("App"),
      row("?", "help"),
      row("h", "setup (Hooks, Config, Peers, Scheduled)"),
      row("I", "setup: Peers tab (pair and publish)"),
      row("Ctrl-C", "quit"),
      "",
      "\x1b[2mPress any key to dismiss\x1b[0m",
    ]);
  });
});

describe("handleFuzzyAgent nickname search", () => {
  test("includes the agent's nickname in the searchable item string", () => {
    const agent = makeAgent({ id: "agent-fuzz1" });
    agent.meta.nickname = "pikachu";
    const { ctx, dialogs } = makeMockCtx({ flatList: [makeFlatAgent(agent)] });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    // The item that contains the agent id should also contain the nickname so
    // `@` can jump by nickname.
    const item = d.allItems.find((s) => s.includes("agent-fuzz1"));
    expect(item).toBeDefined();
    expect(item!).toContain("pikachu");
  });

  test("agents without a nickname still appear (no extra token)", () => {
    const agent = makeAgent({ id: "agent-fuzz2" });
    const { ctx, dialogs } = makeMockCtx({ flatList: [makeFlatAgent(agent)] });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    expect(d.allItems.some((s) => s.includes("agent-fuzz2"))).toBe(true);
  });
});

describe("reassign picker and @ jump over the tree pipeline's cycle, self-managed and coordinator rows (plan Phase 11)", () => {
  // The flat list is the watcher's (buildAgentTree → flattenAgentTree); the
  // selected agent's `children` are buildAgentTree's, which have no cycle.
  const NO_PARENT = "(No parent - make root)";

  /** The reassign picker's items for the fixture agent `id`; the handler returns with the dialog open. */
  function reassignItems(id: string): string[] {
    const forest = managerForest();
    const { ctx, dialogs } = makeMockCtx({ agent: forest.agent(id), flatList: forest.flatList });
    handleReassign(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    expect(d.prompt).toBe(`Reassign ${id} to:`);
    return d.allItems;
  }

  test("reassign on a cycle's entry excludes the other members, its descendants", () => {
    // agent-rim is a worker; agent-hub has no row; agent-other is another repo's.
    expect(reassignItems("agent-cyc-a")).toEqual([NO_PARENT, "agent-self", "agent-spoke"]);
  });

  test("reassign on a cycle member past the entry excludes every other member: each manages it by meta.manager", () => {
    // Review round 1: the drawn tree cuts the cycle at the entry, but
    // reassignAgent refuses every member as circular, so the picker offers none.
    expect(reassignItems("agent-cyc-c")).toEqual([NO_PARENT, "agent-self", "agent-spoke"]);
    expect(reassignItems("agent-cyc-b")).toEqual([NO_PARENT, "agent-self", "agent-spoke"]);
  });

  test("reassign on a self-managed agent excludes only itself, and offers a coordinator's child", () => {
    expect(reassignItems("agent-self")).toEqual([NO_PARENT, "agent-cyc-a", "agent-cyc-c", "agent-cyc-b", "agent-spoke"]);
  });

  test("reassign on a coordinator's child offers the cycle members and the self-managed agent", () => {
    expect(reassignItems("agent-spoke")).toEqual([NO_PARENT, "agent-cyc-a", "agent-cyc-c", "agent-cyc-b", "agent-self"]);
  });

  // Plan Phase 10: the rule reads `meta.worker`, so a custom type counts by what its record says.
  test("reassign leaves out an agent of a custom worker type and offers one of a custom non-worker type", () => {
    const make = (id: string, agentType: string, worker: boolean) =>
      makeAgent({ id, repoPath: "/repos/forest", repoName: FOREST_REPO, meta: { agentType, worker } as Agent["meta"] });
    const agent = make("agent-x", "worker", true);
    const flatList = [agent, make("agent-researcher", "researcher", true), make("agent-planner", "planner", false)].map((a) => makeFlatAgent(a));
    const { ctx, dialogs } = makeMockCtx({ agent, flatList });
    handleReassign(ctx);
    expect(assertDialog(dialogs[0]!, "fuzzy").allItems).toEqual([NO_PARENT, "agent-planner"]);
  });

  test("@ lists the cycle members, the self-managed agent and a coordinator's children, and selecting one selects it", () => {
    const forest = managerForest();
    const { ctx, dialogs } = makeMockCtx({ flatList: forest.flatList });
    const selected: Agent[] = [];
    ctx.agentTree.selectAgent = (agent) => { selected.push(agent); return true; };
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    const agentItems = d.allItems.filter((item) => !item.endsWith("(repo)")).map((item) => item.split("  ")[0]);
    expect(agentItems).toEqual([...FOREST_ROWS.map((id) => `${FOREST_REPO}/${id}`), "other/agent-other"]);
    for (const id of ["agent-cyc-b", "agent-self", "agent-spoke", "agent-rim"]) {
      d.onSelect(d.allItems.findIndex((item) => item.startsWith(`${FOREST_REPO}/${id}  `)));
      expect(selected.at(-1)).toBe(forest.agent(id));
    }
    expect(selected).toHaveLength(4);
  });
});

describe("newAgentFormTypeOrder", () => {
  test("moves repo-coordinator to the end and keeps the rest in order", () => {
    expect(newAgentFormTypeOrder(["manager", "repo-coordinator", "worker"])).toEqual(["manager", "worker", "repo-coordinator"]);
  });

  test("repo-coordinator stays last even when custom types sort after it", () => {
    expect(newAgentFormTypeOrder(["assistant", "manager", "repo-coordinator", "researcher", "worker", "zeta"]))
      .toEqual(["assistant", "manager", "researcher", "worker", "zeta", "repo-coordinator"]);
  });

  test("leaves a list without repo-coordinator unchanged", () => {
    expect(newAgentFormTypeOrder(["manager", "worker"])).toEqual(["manager", "worker"]);
    expect(newAgentFormTypeOrder([])).toEqual([]);
  });
});

describe("handleFuzzyAgent system coordinator", () => {
  test("lists the system coordinator first, and 'coor' matches it", () => {
    const agent = makeAgent({ id: "agent-fuzz3" });
    const { ctx, dialogs } = makeMockCtx({
      flatList: [makeFlatSystemCoordinator("running", "5m"), makeFlatRepoHeader("/tmp/some/repo"), makeFlatAgent(agent)],
    });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    expect(d.allItems[0]).toContain("coordinator");
    expect(d.allItems[0]).toContain("(system coordinator)");
    expect(d.allItems[0]).toContain("running");
    expect(fuzzyFilterIndices(d.allItems, "coor")).toContain(0);
  });

  test("opens with only the system coordinator in the list", () => {
    const { ctx, dialogs, notices } = makeMockCtx({ flatList: [makeFlatSystemCoordinator()] });
    handleFuzzyAgent(ctx);
    expect(notices).toEqual([]);
    expect(assertDialog(dialogs[0]!, "fuzzy").allItems).toHaveLength(1);
  });

  test("selecting it selects the coordinator row and syncs, without a pane-mode jump", () => {
    const { ctx, dialogs, setFocusCalls, setSidebarModeCalls, setActiveSelectionSourceCalls } = makeMockCtx({
      focus: "teams-tree",
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      flatList: [makeFlatSystemCoordinator(), makeFlatAgent(makeAgent({ id: "agent-fuzz4" }))],
    });
    const calls: string[] = [];
    ctx.agentTree.selectAgent = () => { calls.push("selectAgent"); return true; };
    ctx.agentTree.selectSystemCoordinator = () => { calls.push("selectSystemCoordinator"); return true; };
    ctx.syncSelectedAgent = () => { calls.push("syncSelectedAgent"); };
    ctx.jumpToMode = (mode) => { calls.push(`jumpToMode:${mode}`); };
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    d.onSelect(0);
    expect(calls).toEqual(["selectSystemCoordinator", "syncSelectedAgent"]);
    expect(setFocusCalls).toEqual(["agent-tree"]);
    expect(setSidebarModeCalls).toEqual(["agents"]);
    expect(setActiveSelectionSourceCalls).toEqual(["agents"]);
  });
});

describe("handleRename", () => {
  test("does nothing when no agent selected", () => {
    const { ctx, dialogs } = makeMockCtx({ agent: null });
    handleRename(ctx);
    expect(dialogs).toHaveLength(0);
  });

  test("opens an input dialog pre-filled with the current nickname", () => {
    const agent = makeAgent({ id: "agent-ren1" });
    agent.meta.nickname = "pikachu";
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleRename(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    expect(d.value).toBe("pikachu");
    expect(d.prompt).toContain("agent-ren1");
  });

  test("pre-fills EMPTY when no nickname is set (Enter-unchanged is a no-op clear, not nickname==id)", () => {
    const agent = makeAgent({ id: "agent-ren2" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleRename(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    expect(d.value).toBe("");
  });
});

describe("handleResizeLeft", () => {
  test("increases width by delta", () => {
    const { ctx } = makeMockCtx({ leftWidth: 60 });
    handleResizeLeft(ctx, 5);
    expect(ctx.splitPane.getLeftWidth()).toBe(65);
  });

  test("decreases width by delta", () => {
    const { ctx } = makeMockCtx({ leftWidth: 60 });
    handleResizeLeft(ctx, -5);
    expect(ctx.splitPane.getLeftWidth()).toBe(55);
  });

  test("clamps to MIN_LEFT_WIDTH", () => {
    const { ctx } = makeMockCtx({ leftWidth: MIN_LEFT_WIDTH + 2 });
    handleResizeLeft(ctx, -10);
    expect(ctx.splitPane.getLeftWidth()).toBe(MIN_LEFT_WIDTH);
  });

  test("clamps to MAX_LEFT_WIDTH", () => {
    const { ctx } = makeMockCtx({ leftWidth: MAX_LEFT_WIDTH - 2 });
    handleResizeLeft(ctx, 10);
    expect(ctx.splitPane.getLeftWidth()).toBe(MAX_LEFT_WIDTH);
  });

  test("no-op when already at limit", () => {
    const { ctx } = makeMockCtx({ leftWidth: MIN_LEFT_WIDTH });
    handleResizeLeft(ctx, -5);
    // Width unchanged
    expect(ctx.splitPane.getLeftWidth()).toBe(MIN_LEFT_WIDTH);
  });
});

describe("handleOpenDiffTool", () => {
  afterEach(() => {
    setActiveDiffProc(null);
    setDiffToolLaunching(false);
  });

  test("bails out with notice when diff tool is already launching", async () => {
    setDiffToolLaunching(true);
    const agent = makeAgent({ id: "test-agent" });
    const { ctx, notices } = makeMockCtx({ agent });
    ctx.diffTool = "some-tool";
    await handleOpenDiffTool(ctx);
    expect(notices).toContain("Diff tool is already launching");
    // Flag should still be true — the function bailed without clearing it
    expect(getDiffToolLaunching()).toBe(true);
  });

  test("kills previous diff process before launching new one", async () => {
    let killed = false;
    const fakeProc = {
      kill: () => { killed = true; },
      exited: new Promise<number>(() => {}), // never resolves
      stdout: new Response("").body!,
      stderr: new Response("").body!,
    } as unknown as ReturnType<typeof Bun.spawn>;

    setActiveDiffProc({ proc: fakeProc, agentId: "old-agent" });

    // Call with no agent selected — will bail early after killing previous proc
    const { ctx, notices } = makeMockCtx();
    await handleOpenDiffTool(ctx);

    expect(killed).toBe(true);
    expect(getActiveDiffProc()).toBeNull();
    expect(notices).toContain("No agent selected");
  });

  test("shows notice when no agent is selected", async () => {
    const { ctx, notices } = makeMockCtx();
    await handleOpenDiffTool(ctx);
    expect(notices).toContain("No agent selected");
  });

  test("shows notice when no diff tool configured", async () => {
    const agent = makeAgent({ id: "test-agent" });
    const { ctx, notices } = makeMockCtx({ agent });
    ctx.diffTool = undefined;
    await handleOpenDiffTool(ctx);
    expect(notices).toContain("No diff tool configured — set externalDiffTool in ~/.itsybitsy/config.json");
  });
});

describe("handleOpenDiffToolVsManager", () => {
  afterEach(() => {
    setActiveDiffProc(null);
    setDiffToolLaunching(false);
  });

  test("shows notice when no agent is selected", async () => {
    const { ctx, notices } = makeMockCtx();
    await handleOpenDiffToolVsManager(ctx);
    expect(notices).toContain("No agent selected");
  });

  test("shows notice when no diff tool configured", async () => {
    const agent = makeAgent({ id: "test-agent" });
    const { ctx, notices } = makeMockCtx({ agent });
    ctx.diffTool = undefined;
    await handleOpenDiffToolVsManager(ctx);
    expect(notices).toContain("No diff tool configured — set externalDiffTool in ~/.itsybitsy/config.json");
  });

  test("shows notice when agent has no manager", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-diff-mgr-"));
    try {
      const agent = makeAgent({ id: "agent-1", repoPath: baseDir });
      await mkdir(join(baseDir, ".itsybitsy", "agents", "agent-1", "repo"), { recursive: true });
      const { ctx, notices } = makeMockCtx({ agent });
      ctx.diffTool = "some-tool";
      await handleOpenDiffToolVsManager(ctx);
      expect(notices).toContain("Agent has no manager — use 'o' to diff against main");
      expect(getDiffToolLaunching()).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  test("shows notice when manager branch does not exist", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-diff-mgr-"));
    try {
      const agent = makeAgent({ id: "agent-1", repoPath: baseDir });
      agent.meta.manager = "mgr-1";
      const worktree = join(baseDir, ".itsybitsy", "agents", "agent-1", "repo");
      await mkdir(worktree, { recursive: true });
      await Bun.$`git init -q`.cwd(worktree).quiet();
      const { ctx, notices } = makeMockCtx({ agent });
      ctx.diffTool = "some-tool";
      await handleOpenDiffToolVsManager(ctx);
      expect(notices).toContain("Manager branch agent/mgr-1 not found — manager may have been merged or retired");
      expect(getDiffToolLaunching()).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  test("shows empty-diff notice when worker matches manager branch", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-diff-mgr-"));
    try {
      const agent = makeAgent({ id: "agent-1", repoPath: baseDir });
      agent.meta.manager = "mgr-1";
      const worktree = join(baseDir, ".itsybitsy", "agents", "agent-1", "repo");
      await mkdir(worktree, { recursive: true });
      await Bun.$`git init -q`.cwd(worktree).quiet();
      await Bun.$`git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init`.cwd(worktree).quiet();
      await Bun.$`git branch agent/mgr-1`.cwd(worktree).quiet();
      const { ctx, notices } = makeMockCtx({ agent });
      ctx.diffTool = "some-tool";
      await handleOpenDiffToolVsManager(ctx);
      expect(notices).toContain("No changes to show — diff is empty");
      expect(getDiffToolLaunching()).toBe(false);
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  test("launches the diff tool against the manager branch when the worker differs", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-diff-mgr-"));
    try {
      const agent = makeAgent({ id: "agent-1", repoPath: baseDir });
      agent.meta.manager = "mgr-1";
      const worktree = join(baseDir, ".itsybitsy", "agents", "agent-1", "repo");
      await mkdir(worktree, { recursive: true });
      await Bun.$`git init -q`.cwd(worktree).quiet();
      await Bun.write(join(worktree, "a.txt"), "manager\n");
      await Bun.$`git add a.txt`.cwd(worktree).quiet();
      await Bun.$`git -c user.email=t@t -c user.name=t commit -q -m init`.cwd(worktree).quiet();
      await Bun.$`git branch agent/mgr-1`.cwd(worktree).quiet();
      // Uncommitted worker-side change makes the diff vs the manager branch non-empty
      await Bun.write(join(worktree, "a.txt"), "worker\n");

      // A stand-in diff tool that RECORDS what it was launched with (its cwd
      // and argv) and then BLOCKS until killed. Both halves are load-bearing.
      //
      // Recording turns the assertion into one about what was LAUNCHED — a
      // durable artifact on disk that nothing can race away — rather than one
      // about a field that only reflects the launch indirectly.
      //
      // Blocking removes the flake at its root. This test used to pass
      // `true` (/usr/bin/true), which exits instantly, and then assert that
      // `getActiveDiffProc()` was still populated. openDiffTool starts a
      // DETACHED handler that awaits `proc.exited` and nulls the field
      // (`if (activeDiffProc?.proc === proc) activeDiffProc = null`). That
      // handler reaches its await BEFORE handleOpenDiffToolVsManager returns,
      // so its continuation is queued AHEAD of this test's: whenever the child
      // has already been reaped, the field is cleared before the test ever
      // gets to read it. Measured directly: with an instantly-exiting tool,
      // 1 in 3000 launches under 16 CPU burners observed the field already
      // null (0 in 3000 on an idle machine) — matching the ~1-in-13
      // full-suite failure rate. A wait cannot fix that: the value is set and
      // cleared before the first poll, so polling for non-null is racing the
      // same interleaving, just more slowly. A tool that CANNOT exit while the
      // test is looking removes the race outright — the exit handler cannot
      // run until the `finally` below kills the process.
      const toolPath = join(baseDir, "fake-diff-tool.sh");
      const argsFile = join(baseDir, "launch-args.txt");
      await Bun.write(
        toolPath,
        `#!/bin/bash\nprintf '%s\\n' "$PWD" "$@" > ${JSON.stringify(argsFile)}\nexec sleep 300\n`,
      );
      await chmod(toolPath, 0o755);

      const { ctx, notices } = makeMockCtx({ agent });
      ctx.diffTool = toolPath;
      await handleOpenDiffToolVsManager(ctx);
      expect(notices).toContain(`Opened diff vs agent/mgr-1 in ${toolPath}`);
      expect(getDiffToolLaunching()).toBe(false);

      // First, what was LAUNCHED: wait for the tool's own record of its cwd and
      // argv. Require both lines so a half-written file is never read as a
      // complete one. Reaching this point also means the tool has passed its
      // `printf` and is parked in `exec sleep 300` — so it provably cannot exit
      // (and the exit handler provably cannot fire) for the assertion below.
      // Ordering it this way also turns a failed spawn into a named timeout
      // ("waiting for: the diff tool to record…") rather than a bare undefined.
      const recorded = await waitForValue(
        async () => {
          const file = Bun.file(argsFile);
          if (!(await file.exists())) return null;
          const lines = (await file.text()).split("\n").filter((l) => l.length > 0);
          return lines.length >= 2 ? lines : null;
        },
        { message: `the diff tool to record its cwd + argv in ${argsFile}`, timeoutMs: WAIT_MS },
      );
      const [launchCwd, ...args] = recorded;
      // Compare by suffix: macOS resolves the temp dir through /private, so the
      // tool's $PWD is the physical path while `worktree` is the logical one.
      expect(launchCwd).toContain(join(".itsybitsy", "agents", "agent-1", "repo"));
      expect(args).toEqual(["agent/mgr-1"]);

      // …and the launch is attributed to the right agent. The tool is blocked
      // in `sleep 300`, so this field cannot be cleared out from under us.
      const active = getActiveDiffProc();
      expect(active?.agentId).toBe("agent-1");
    } finally {
      // The stand-in tool blocks forever by design — kill it, and await the
      // exit so no `sleep` outlives the test.
      const running = getActiveDiffProc();
      killActiveDiffProc();
      if (running) await running.proc.exited;
      await rm(baseDir, { recursive: true, force: true });
    }
  });
});

describe("killActiveDiffProc", () => {
  afterEach(() => {
    setActiveDiffProc(null);
  });

  test("kills active diff process and clears state", () => {
    let killed = false;
    const fakeProc = {
      kill: () => { killed = true; },
      exited: new Promise<number>(() => {}),
      stderr: new Response("").body!,
    } as unknown as ReturnType<typeof Bun.spawn>;
    setActiveDiffProc({ proc: fakeProc, agentId: "test-agent" });

    killActiveDiffProc();

    expect(killed).toBe(true);
    expect(getActiveDiffProc()).toBeNull();
  });

  test("is a no-op when no diff process is active", () => {
    setActiveDiffProc(null);
    killActiveDiffProc(); // should not throw
    expect(getActiveDiffProc()).toBeNull();
  });
});

describe("agentSettingsLocalPath", () => {
  test("non-coordinator uses <agentDir>/repo/.claude/settings.local.json", () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/tmp/myrepo" });
    expect(agentSettingsLocalPath(agent)).toBe(
      "/tmp/myrepo/.itsybitsy/agents/agent-1/repo/.claude/settings.local.json",
    );
  });

  test("coordinator uses <agentDir>/.claude/settings.local.json", () => {
    const agent = makeAgent({
      id: "coord-1",
      repoPath: "/tmp/myrepo",
      meta: { agentType: "repo-coordinator" } as any,
    });
    expect(agentSettingsLocalPath(agent)).toBe(
      "/tmp/myrepo/.itsybitsy/agents/coord-1/.claude/settings.local.json",
    );
  });

  test("a Claude agent without a worktree uses the file its hook reads, <agentDir>/.claude", () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/tmp/myrepo", meta: { worktree: false, model: "claude:sonnet" } as any });
    expect(agentSettingsLocalPath(agent)).toBe("/tmp/myrepo/.itsybitsy/agents/agent-1/.claude/settings.local.json");
  });

  test("archived non-coordinator uses archive/<id>/repo", () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/tmp/myrepo", archived: true });
    expect(agentSettingsLocalPath(agent)).toBe(
      "/tmp/myrepo/.itsybitsy/archive/agent-1/repo/.claude/settings.local.json",
    );
  });
});

describe("addPermissionToSettings", () => {
  const tmpDir = `/tmp/ib-perm-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  afterEach(async () => {
    await Bun.$`rm -rf ${tmpDir}`.quiet().nothrow();
  });

  test("creates missing file and appends entry", async () => {
    const p = `${tmpDir}/settings.local.json`;
    const result = await addPermissionToSettings(p, "Bash(git status:*)");
    expect(result).toEqual({ added: true });
    const contents = await Bun.file(p).json();
    expect(contents.permissions.allow).toEqual(["Bash(git status:*)"]);
    expect(contents.permissions.deny).toEqual([]);
  });

  test("appends to existing allow list and preserves deny + other keys", async () => {
    const p = `${tmpDir}/settings.local.json`;
    await Bun.write(p, JSON.stringify({
      extra: "keep-me",
      permissions: {
        allow: ["Bash(ib:*)"],
        deny: ["Bash(rm:*)"],
      },
    }, null, 2));
    const result = await addPermissionToSettings(p, "Bash(git status:*)");
    expect(result).toEqual({ added: true });
    const contents = await Bun.file(p).json();
    expect(contents.extra).toBe("keep-me");
    expect(contents.permissions.allow).toEqual(["Bash(ib:*)", "Bash(git status:*)"]);
    expect(contents.permissions.deny).toEqual(["Bash(rm:*)"]);
  });

  test("duplicate entry is not written twice", async () => {
    const p = `${tmpDir}/settings.local.json`;
    await addPermissionToSettings(p, "Bash(git status:*)");
    const secondResult = await addPermissionToSettings(p, "Bash(git status:*)");
    expect(secondResult).toEqual({ added: false, reason: "duplicate" });
    const contents = await Bun.file(p).json();
    expect(contents.permissions.allow).toEqual(["Bash(git status:*)"]);
  });

  test("malformed JSON returns error and does not overwrite", async () => {
    const p = `${tmpDir}/settings.local.json`;
    await Bun.write(p, "{ not json");
    const result = await addPermissionToSettings(p, "Bash(git status:*)");
    expect(result.added).toBe(false);
    if (!result.added) expect(result.reason).toBe("error");
    // Original file content is preserved
    const raw = await Bun.file(p).text();
    expect(raw).toBe("{ not json");
  });

  test("handles file with no permissions key", async () => {
    const p = `${tmpDir}/settings.local.json`;
    await Bun.write(p, JSON.stringify({ other: "value" }, null, 2));
    const result = await addPermissionToSettings(p, "Bash(git status:*)");
    expect(result).toEqual({ added: true });
    const contents = await Bun.file(p).json();
    expect(contents.other).toBe("value");
    expect(contents.permissions.allow).toEqual(["Bash(git status:*)"]);
  });
});

/**
 * Wait for a fire-and-forget handler to actually open its dialog.
 *
 * Several handlers open their dialog inside a `.then` off real disk I/O —
 * `handleAddPermission` off `effectiveSpawnCapability`/`loadAgentType`,
 * `handleAddAgentToTeam` off `listTeams`, `handleSnapshot` off a tmux capture
 * plus two `mkdir -p` subprocesses and four file writes. None of that lands in
 * a fixed number of ticks, so under full-suite load the dialog is not there
 * yet and `dialogs[0]!` is undefined by the time `assertDialog` reads it.
 *
 * Poll for the dialog itself. This is a deadline-based wait (via the shared
 * `waitFor`) rather than a tick COUNT: the old 100-x-`setTimeout(0)` version
 * gave up SILENTLY, so a genuine failure surfaced as a baffling "expected
 * length 1, received 0" instead of naming what was awaited.
 */
async function waitForDialog(
  dialogs: NonNullable<DialogState>[],
  message = "a dialog to open",
): Promise<void> {
  await waitFor(() => dialogs.length > 0, { message, timeoutMs: WAIT_MS });
}

describe("handleAddPermission", () => {
  test("does nothing when no agent selected and no repo header", () => {
    const { ctx, dialogs, notices } = makeMockCtx({ agent: null });
    handleAddPermission(ctx);
    expect(dialogs).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  test("skipped when system coordinator selected", () => {
    const { ctx, dialogs } = makeMockCtx({ agent: null });
    ctx.agentTree.isSystemCoordinatorSelected = true;
    handleAddPermission(ctx);
    expect(dialogs).toHaveLength(0);
  });

  // The dialog opens after `effectiveSpawnCapability` resolves. For the agents
  // below that resolves without disk I/O (an explicit canSpawnChildren, or no
  // agentType at all), so a single macrotask happens to be enough TODAY — but
  // that is a guess about how many promise hops the handler takes, which is
  // the same assumption that made the disk-backed sites flake. Waiting for the
  // dialog itself costs nothing here (it is there on the first poll) and stops
  // these from breaking confusingly if an await is ever added to that path.

  test("shows add-permission dialog for selected agent, input focused by default", async () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs, "handleAddPermission to open the add-permission dialog");
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.prompt).toContain("agent-1");
    expect(d.focused).toBe("input");
    // Default makeAgent: worker=false, no agentType → effective spawn = true.
    expect(d.canSpawnChildren).toBe(true);
  });

  test("worker override false reflects in the toggle label state", async () => {
    const agent = makeAgent({ id: "agent-1", meta: { canSpawnChildren: false } as any });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs, "handleAddPermission to open the add-permission dialog");
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.canSpawnChildren).toBe(false);
  });

  test("archived agent gets notice", () => {
    const agent = makeAgent({ id: "agent-1", archived: true });
    const { ctx, notices, dialogs } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    expect(dialogs).toHaveLength(0);
    expect(notices).toEqual(["Cannot modify archived agent"]);
  });

  test("repo header without coordinator shows notice", () => {
    const { ctx, notices, dialogs } = makeMockCtx({ repoHeader: "my-repo" });
    handleAddPermission(ctx);
    expect(dialogs).toHaveLength(0);
    expect(notices).toEqual(["No coordinator for this repo"]);
  });

  test("repo header with coordinator routes to coordinator", async () => {
    const coordAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    const { ctx, dialogs } = makeMockCtx({ repoHeader: "my-repo" });
    ctx.rightPane.repoCoordinatorAgent = coordAgent;
    handleAddPermission(ctx);
    // agentType "coordinator" with no canSpawnChildren → the dialog waits on
    // a disk-backed loadAgentType, so poll instead of yielding a single tick.
    await waitForDialog(dialogs);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.prompt).toContain("coord-1");
  });

  test("empty submit cancels", async () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs, "handleAddPermission to open the add-permission dialog");
    const d = assertDialog(dialogs[0]!, "add-permission");
    d.onSubmit("   ");
    expect(notices).toEqual(["Permission add cancelled"]);
  });

  test("Enter adds the entry and sets one notice with the outcome; a listed entry is refused", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "aa-add-permission-"));
    try {
      // No tmux session in this meta, so telling the agent fails at once.
      const agent = makeAgent({ id: "agent-1", repoPath: repoDir, meta: { canSpawnChildren: false } as any });
      const { ctx, dialogs, notices } = makeMockCtx({ agent });
      const add = async (entry: string) => {
        const opened = dialogs.length;
        handleAddPermission(ctx);
        await waitFor(() => dialogs.length > opened, { message: "the add-permission dialog", timeoutMs: WAIT_MS });
        const shown = notices.length;
        assertDialog(dialogs.at(-1)!, "add-permission").onSubmit(entry);
        await waitFor(() => notices.length > shown, { message: "the add's notice", timeoutMs: WAIT_MS });
        return notices.slice(shown);
      };
      expect(await add("Read")).toEqual(["Added Read, but notify failed: Agent has no tmux session"]);
      expect(await add("Read")).toEqual(["Already in allow list"]);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("invalid characters rejected", async () => {
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs, "handleAddPermission to open the add-permission dialog");
    const d = assertDialog(dialogs[0]!, "add-permission");
    d.onSubmit("Bash(foo; rm -rf /)");
    expect(notices.some((n) => n.includes("Invalid permission"))).toBe(true);
  });
});

// A4 G3 review: the 'b' spawn toggle writes meta.canSpawnChildren, a SEALED
// profile input. Without re-sealing, this legitimate change reads as tamper on
// the next resume/respawn and bricks a sandboxed agent. These prove the toggle
// re-seals an enabled agent, leaves a disabled agent's seal untouched, and rolls
// the meta write back if the re-seal fails.
describe("handleAddPermission spawn toggle re-seals (A4 G3)", () => {
  let repoDir: string;
  let homeDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "aa-toggle-seal-"));
    homeDir = await mkdtemp(join(tmpdir(), "aa-toggle-home-"));
    setUserHome(homeDir); // isolate the seal dir into the sandbox
  });

  afterEach(async () => {
    resetSealDirectWriteForTesting();
    resetUserHome();
    await rm(repoDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  async function setupAgent(id: string, meta: Record<string, unknown>): Promise<string> {
    const agentDir = join(repoDir, ".itsybitsy", "agents", id);
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(repoDir, ".itsybitsy", "repo-id"), "deadbeef\n");
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id, tmux_session: "", ...meta }, null, 2));
    return agentDir;
  }

  const enabledMeta = {
    agentType: "worker",
    canSpawnChildren: false,
    worker: true,
    sandbox: { enabled: true, rawAllow: [], domains: [] },
    paths: { allowRead: [], allowWrite: [], deny: [] },
  };

  test("toggling spawn on an ENABLED agent re-seals with the new canSpawnChildren", async () => {
    const id = "toggle-enabled";
    const agentDir = await setupAgent(id, enabledMeta);
    // Seal at the current (false) capability, exactly as spawn would.
    await sealAgentRecord(repoDir, id, { id, ...enabledMeta }, agentDir);
    const repoId = await getRepoId(repoDir);
    const before = await readSealRecord(repoId, id);
    expect(before!.inputs.canSpawnChildren).toBe(false);

    const agent = makeAgent({ id, repoPath: repoDir, meta: { ...enabledMeta } as any });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs);
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.canSpawnChildren).toBe(false);
    d.onToggleSpawn();

    // The re-seal happens after the meta write; poll for the seal to reflect it.
    await waitFor(async () => {
      const rec = await readSealRecord(repoId, id);
      return rec?.inputs.canSpawnChildren === true;
    }, { message: "the seal to reflect the enabled spawn capability", timeoutMs: WAIT_MS });

    const updatedMeta = await Bun.file(join(agentDir, "meta.json")).json();
    expect(updatedMeta.canSpawnChildren).toBe(true);
    // The frozen meta now matches its (re-derived) seal — no tamper on resume.
    const verification = await verifyMetaAgainstSeal(repoId, id, updatedMeta);
    expect(verification.ok).toBe(true);
    // The toggle's one notice: success, or success with a failed notify (no tmux here).
    await waitFor(() => notices.some((n) => toggledOn(id).test(n)), { message: "the toggle's notice", timeoutMs: WAIT_MS });
  });

  test("toggling spawn on a DISABLED agent does not touch the seal", async () => {
    const id = "toggle-disabled";
    const disabledMeta = { ...enabledMeta, sandbox: { enabled: false, rawAllow: [], domains: [] } };
    const agentDir = await setupAgent(id, disabledMeta);
    const repoId = await getRepoId(repoDir);
    // No seal exists for a disabled agent (never verified).
    expect(await readSealRecord(repoId, id)).toBeNull();

    const agent = makeAgent({ id, repoPath: repoDir, meta: { ...disabledMeta } as any });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs);
    const d = assertDialog(dialogs[0]!, "add-permission");
    d.onToggleSpawn();

    // Wait for the toggle to finish (its notice lands after the skipped re-seal).
    await waitFor(
      async () => notices.some((n) => toggledOn(id).test(n)),
      { message: "the disabled-agent toggle to complete", timeoutMs: WAIT_MS },
    );
    const updatedMeta = await Bun.file(join(agentDir, "meta.json")).json();
    expect(updatedMeta.canSpawnChildren).toBe(true); // meta still written
    expect(await readSealRecord(repoId, id)).toBeNull(); // but no seal created
  });

  test("a re-seal failure rolls back the meta write", async () => {
    const id = "toggle-rollback";
    const agentDir = await setupAgent(id, enabledMeta);
    await sealAgentRecord(repoDir, id, { id, ...enabledMeta }, agentDir);
    // Force the re-seal to fail (non-EPERM → sealAgentRecord rethrows, no tmux fallback).
    setSealDirectWriteForTesting(async () => { throw new Error("disk full"); });

    const agent = makeAgent({ id, repoPath: repoDir, meta: { ...enabledMeta } as any });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs);
    const d = assertDialog(dialogs[0]!, "add-permission");
    d.onToggleSpawn();

    await waitFor(
      async () => notices.some((n) => n.includes("Failed to re-seal")),
      { message: "the re-seal failure notice", timeoutMs: WAIT_MS },
    );
    // Meta rolled back to the pre-toggle capability — never left mismatching its seal.
    const rolledBack = await Bun.file(join(agentDir, "meta.json")).json();
    expect(rolledBack.canSpawnChildren).toBe(false);
    // In-memory record was NOT advanced, and no enable notice / send happened.
    expect(agent.meta.canSpawnChildren).toBe(false);
    expect(notices.some((n) => toggledOn(id).test(n))).toBe(false);
  });
});

/** A spawn toggle's success notice, with or without a failed notify of the agent. */
const toggledOn = (id: string) => new RegExp(`^(Enabled sub-agent spawning for ${id}$|Toggled spawn for ${id}, but notify failed: )`);

describe("effectiveSpawnCapability", () => {
  beforeEach(async () => { await (await import("../agent-types")).ensureAgentTypesDir(); });
  test("per-agent canSpawnChildren override wins over type/worker (true)", async () => {
    const agent = makeAgent({ id: "agent-1", meta: { worker: true, agentType: "worker", canSpawnChildren: true } as any });
    expect(await effectiveSpawnCapability(agent)).toBe(true);
  });

  test("per-agent canSpawnChildren override wins over type/worker (false)", async () => {
    const agent = makeAgent({ id: "agent-1", meta: { worker: false, agentType: "manager", canSpawnChildren: false } as any });
    expect(await effectiveSpawnCapability(agent)).toBe(false);
  });

  test("falls back to agentType when no override (worker type → false)", async () => {
    const agent = makeAgent({ id: "agent-1", meta: { worker: false, agentType: "worker" } as any });
    expect(await effectiveSpawnCapability(agent)).toBe(false);
  });

  test("falls back to agentType when no override (manager type → true)", async () => {
    const agent = makeAgent({ id: "agent-1", meta: { worker: true, agentType: "manager" } as any });
    expect(await effectiveSpawnCapability(agent)).toBe(true);
  });

  test("falls back to !worker when no override and no agentType", async () => {
    const legacyWorker = makeAgent({ id: "agent-1", meta: { worker: true } as any });
    const legacyManager = makeAgent({ id: "agent-2", meta: { worker: false } as any });
    expect(await effectiveSpawnCapability(legacyWorker)).toBe(false);
    expect(await effectiveSpawnCapability(legacyManager)).toBe(true);
  });
});

describe("handleAddPermission — onToggleSpawn", () => {
  async function readMeta(repoPath: string, id: string): Promise<Record<string, unknown>> {
    return (await Bun.file(join(repoPath, ".itsybitsy", "agents", id, "meta.json")).json()) as Record<string, unknown>;
  }

  test("toggle ON writes canSpawnChildren=true, preserves other fields, notifies agent", async () => {
    const id = "agent-toggle-on";
    const agentDir = join(sendRepoDir, ".itsybitsy", "agents", id);
    await mkdir(agentDir, { recursive: true });
    // A worker agent whose effective spawn = false (worker type).
    const original = {
      id, worker: true, manager: "agent-parent", agentType: "worker",
      nickname: "spot", model: "claude:sonnet",
    };
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify(original, null, 2));

    const agent = makeAgent({ id, repoPath: sendRepoDir, meta: original as any });
    const { ctx, dialogs, notices } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs);
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.canSpawnChildren).toBe(false); // worker → cannot spawn
    d.onToggleSpawn();

    // Poll until BOTH sides land. onToggleSpawn awaits the atomic disk write
    // and only assigns the in-memory field on the next line, so polling the
    // disk alone can exit while execution is still suspended in that await —
    // the in-memory assertion below would then read undefined. Wait on the
    // full condition this test actually asserts.
    let meta: Record<string, unknown> = {};
    await waitFor(
      async () => {
        meta = await readMeta(sendRepoDir, id);
        return meta.canSpawnChildren === true && agent.meta.canSpawnChildren === true;
      },
      {
        message: `meta.json AND the in-memory record to both show canSpawnChildren=true for ${id}`,
        timeoutMs: WAIT_MS,
      },
    );
    expect(meta.canSpawnChildren).toBe(true);
    // Other fields preserved.
    expect(meta.agentType).toBe("worker");
    expect(meta.worker).toBe(true);
    expect(meta.nickname).toBe("spot");
    expect(meta.manager).toBe("agent-parent");
    // In-memory record updated.
    expect(agent.meta.canSpawnChildren).toBe(true);
    // A success notice fired (either enabled or notify-failed, both mention the id).
    expect(notices.some((n) => n.includes(id))).toBe(true);
  });

  test("toggle OFF writes canSpawnChildren=false for a spawn-capable agent", async () => {
    const id = "agent-toggle-off";
    const agentDir = join(sendRepoDir, ".itsybitsy", "agents", id);
    await mkdir(agentDir, { recursive: true });
    // A manager agent whose effective spawn = true.
    const original = { id, worker: false, manager: null, agentType: "manager" };
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify(original, null, 2));

    const agent = makeAgent({ id, repoPath: sendRepoDir, meta: original as any });
    const { ctx, dialogs } = makeMockCtx({ agent });
    handleAddPermission(ctx);
    await waitForDialog(dialogs);
    const d = assertDialog(dialogs[0]!, "add-permission");
    expect(d.canSpawnChildren).toBe(true); // manager → can spawn
    d.onToggleSpawn();

    // Same both-sides wait as the toggle-ON case. The target value here is
    // `false`, so the predicate must test for it explicitly rather than for
    // "not true" — both fields start out absent (undefined), and a
    // not-true condition would treat that as already-settled and return on
    // the very first poll.
    let meta: Record<string, unknown> = {};
    await waitFor(
      async () => {
        meta = await readMeta(sendRepoDir, id);
        return meta.canSpawnChildren === false && agent.meta.canSpawnChildren === false;
      },
      {
        message: `meta.json AND the in-memory record to both show canSpawnChildren=false for ${id}`,
        timeoutMs: WAIT_MS,
      },
    );
    expect(meta.canSpawnChildren).toBe(false);
    expect(meta.agentType).toBe("manager");
    expect(agent.meta.canSpawnChildren).toBe(false);
  });
});

describe("handleSend — §17.3a team-target branch", () => {
  // §17.1 Phase 2: the team-target branch keys off
  // `activeSelectionSource === "teams"` (the Teams tree OWNS the global
  // selection), not sidebarMode. These tests pass BOTH
  // `sidebarMode: "teams"` AND `activeSelectionSource: "teams"` because the
  // user's "select-then-send" flow puts the Teams tree both visible AND
  // active — that's the only state where `s` should hit the team fan-out.
  test("teams active source + team selection opens an @<team> dialog (no agent dialog)", () => {
    const { ctx, dialogs } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "team", teamName: "backend" },
    });
    handleSend(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "textarea");
    expect(d.prompt).toContain("@backend");
    // Team send dialog must NOT show the `To:` target field (a team send
    // already fans out). The textarea dialog has no target field for team
    // sends — only the agent-send branch sets that.
    expect(d.target).toBeUndefined();
  });

  test("onSubmit routes through ctx.teamSend (not sendMessage)", async () => {
    const { ctx, dialogs, teamSendCalls, flushActions } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "team", teamName: "backend" },
    });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("standup time");
    await flushActions();
    expect(teamSendCalls).toHaveLength(1);
    expect(teamSendCalls[0]!.teamName).toBe("backend");
    expect(teamSendCalls[0]!.message).toBe("standup time");
    // fromAgent is undefined: the dashboard `s`-send is a CLI/human send;
    // teamSend will tag it with user.name (or fall back to "user") itself.
    expect(teamSendCalls[0]!.fromAgent).toBeUndefined();
  });

  test("team-member (kind:agent) selection from Teams panel is NOT a team-target — falls through to agent send", () => {
    // §17.3 child-agent-indistinguishable: selecting a member row in the
    // Teams panel must behave like selecting that agent in the Agents panel.
    const agent = makeAgent({ id: "agent-a" });
    const { ctx, dialogs, teamSendCalls } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "agent", agent },
    });
    handleSend(ctx);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "textarea");
    // Point-to-point dialog prompts for the agent, not the team
    expect(d.prompt).toContain("agent-a");
    expect(d.prompt).not.toContain("@");
    // And teamSend is NOT called
    expect(teamSendCalls).toHaveLength(0);
  });

  test("empty message cancels the team send", async () => {
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "team", teamName: "backend" },
    });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("   ");
    await flushActions();
    expect(teamSendCalls).toHaveLength(0);
    expect(notices.some((n) => n.includes("Send cancelled"))).toBe(true);
  });

  test("Phase 2: team selected but Agents tree is the active source — `s` does NOT fan out to the team", () => {
    // §17.1 Phase 2: after the user has navigated to a team but then flipped
    // back to the Agents tree (sidebarMode flip + j to select an agent), the
    // active selection lives in the Agents tree. Even though the Teams tree
    // still has a team selected, `s` must NOT open the team dialog — it
    // should drive whatever the Agents tree's selection is.
    const agent = makeAgent({ id: "agent-active" });
    const { ctx, dialogs, teamSendCalls } = makeMockCtx({
      agent,
      sidebarMode: "agents",
      activeSelectionSource: "agents",
      // Teams tree still holds a team selection that pre-dated the flip.
      teamsSelection: { kind: "team", teamName: "backend" },
    });
    handleSend(ctx);
    // The team fan-out branch must NOT have fired.
    expect(teamSendCalls).toHaveLength(0);
    // We expect the agent point-to-point send dialog instead.
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "textarea");
    expect(d.prompt).toContain("agent-active");
    expect(d.prompt).not.toContain("@backend");
  });
});

describe("handleFuzzyAgent — §17.3 @-jump force-select in Agents panel", () => {
  test("selecting an agent ALWAYS calls focusManager.setFocus('agent-tree') first", () => {
    const agent = makeAgent({ id: "agent-x" });
    const { ctx, dialogs, setFocusCalls } = makeMockCtx({
      focus: "teams-tree", // user is on the Teams panel
      flatList: [makeFlatAgent(agent)],
    });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    // The single agent entry — fuzzy lists put repo headers first, agents after.
    // Our flatList has just an agent so originalIndex 0 selects it.
    d.onSelect(0);
    expect(setFocusCalls[0]).toBe("agent-tree");
  });

  test("selecting a repo also force-focuses to agent-tree", () => {
    const { ctx, dialogs, setFocusCalls } = makeMockCtx({
      focus: "teams-tree",
      flatList: [makeFlatRepoHeader("/tmp/some/repo")],
    });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    d.onSelect(0);
    expect(setFocusCalls[0]).toBe("agent-tree");
  });

  test("§17.1 Phase 2: @-jump flips sidebarMode AND activeSelectionSource to 'agents'", () => {
    const agent = makeAgent({ id: "agent-jumped" });
    // User is on the Teams panel with the Teams tree active — the @-jump
    // must yank both axes back to Agents so the jumped-to agent is the
    // visible, active selection.
    const { ctx, dialogs, setSidebarModeCalls, setActiveSelectionSourceCalls } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      flatList: [makeFlatAgent(agent)],
    });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    d.onSelect(0);
    expect(setSidebarModeCalls).toEqual(["agents"]);
    expect(setActiveSelectionSourceCalls).toEqual(["agents"]);
  });

  // The Favorites tab already shows the Agents tree, so the @-jump keeps it
  // (the selected-row carve-out keeps the target visible); only Teams flips.
  test("@-jump from the Favorites tab keeps sidebarMode and makes Agents the active source", () => {
    const agent = makeAgent({ id: "agent-fav-jump" });
    const { ctx, dialogs, setSidebarModeCalls, setActiveSelectionSourceCalls } = makeMockCtx({
      sidebarMode: "favorites",
      activeSelectionSource: "teams",
      flatList: [makeFlatAgent(agent)],
    });
    handleFuzzyAgent(ctx);
    const d = assertDialog(dialogs[0]!, "fuzzy");
    d.onSelect(0);
    expect(setSidebarModeCalls).toEqual([]);
    expect(ctx.sidebarMode).toBe("favorites");
    expect(setActiveSelectionSourceCalls).toEqual(["agents"]);
  });
});

describe("handleGoToQuestionAgent — sidebar tab", () => {
  // The question's agent has a row in the tree; the jump selects that row's agent.
  const asker = makeAgent({ id: "agent-q" });
  const question: PendingQuestion = { id: "q1", agent: "agent-q", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending", repoPath: asker.repoPath };

  test("from the Teams tab: switches to Agents and makes Agents the active source", () => {
    const { ctx, setSidebarModeCalls, setActiveSelectionSourceCalls } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      questions: [question],
      flatList: [makeFlatAgent(asker)],
    });
    const selected: Agent[] = [];
    ctx.agentTree.selectAgent = (agent) => { selected.push(agent); return true; };
    handleGoToQuestionAgent(ctx);
    expect(selected).toEqual([asker]);
    expect(setSidebarModeCalls).toEqual(["agents"]);
    expect(setActiveSelectionSourceCalls).toEqual(["agents"]);
  });

  test("from the Favorites tab: stays in Favorites", () => {
    const { ctx, setSidebarModeCalls, setActiveSelectionSourceCalls } = makeMockCtx({
      sidebarMode: "favorites",
      questions: [question],
      flatList: [makeFlatAgent(asker)],
    });
    handleGoToQuestionAgent(ctx);
    expect(setSidebarModeCalls).toEqual([]);
    expect(ctx.sidebarMode).toBe("favorites");
    expect(setActiveSelectionSourceCalls).toEqual(["agents"]);
  });
});

describe("handleScrollUp/Down — §17.4 channel pane scrolls alongside", () => {
  test("scrollUp also scrolls the channel pane", () => {
    let chScrollUp = 0;
    const { ctx } = makeMockCtx();
    ctx.channelPane.scrollUp = () => { chScrollUp++; };
    handleScrollUp(ctx);
    expect(chScrollUp).toBe(1);
  });

  test("scrollDown also scrolls the channel pane", () => {
    let chScrollDown = 0;
    const { ctx } = makeMockCtx();
    ctx.channelPane.scrollDown = () => { chScrollDown++; };
    handleScrollDown(ctx);
    expect(chScrollDown).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Teams handlers — Change 3: 'T' creates a team, 't' adds selected agent to a
// team. Both handlers now route through `teamCreate` / `teamAdd` from
// ib-commands so the audit log (appendTeamLog → channelPath) and the join-
// notice fan-out (fireJoinNotice) run in the TUI path exactly as they do for
// the CLI. The fixtures isolate HOME + coordinator home, register a real repo,
// and plant the selected agent on disk so `teamAdd`'s resolver finds it.
// ---------------------------------------------------------------------------

/** Read the team's audit log (the `<team>.log` file appendTeamLog writes to). */
async function readTeamAuditLog(team: string): Promise<string> {
  try {
    return await Bun.file(teamLogPath(team)).text();
  } catch {
    return "";
  }
}

/**
 * Plant a real agent meta.json + a live-watchdog transient under
 * `<repoDir>/.itsybitsy/agents/<id>/`. The transient makes sendMessage DEFER
 * delivery so we don't shell out from tests; the meta is enough for
 * readAllAgents (which teamAdd uses) to surface the id.
 */
async function plantTestAgent(repoDir: string, id: string): Promise<string> {
  const agentDir = join(repoDir, ".itsybitsy", "agents", id);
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
  return agentDir;
}

async function setupTeamsFixture(): Promise<{
  baseDir: string;
  homeDir: string;
  repoDir: string;
  repoEntry: RepoEntry;
}> {
  const baseDir = await mkdtemp(join(tmpdir(), "agent-actions-teams-" + crypto.randomUUID() + "-"));
  const homeDir = join(baseDir, ".itsybitsy");
  const repoDir = join(baseDir, "repo");
  await mkdir(homeDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  setUserHome(baseDir);
  await Bun.write(join(baseDir, ".itsybitsy", "machine-name"), "studio");
  setCoordinatorHome(homeDir);
  setUserConfigPath(join(homeDir, "config.json"));
  const repoEntry: RepoEntry = { path: repoDir, name: basename(repoDir) };
  await saveRegistry({ repos: [repoEntry] });
  setSendSpawnRunner(() => makeSpawnResult());
  isPidAliveCtx.set(() => true);
  resetReadAgentMetaCache();
  return { baseDir, homeDir, repoDir, repoEntry };
}

async function teardownTeamsFixture(fx: {
  baseDir: string;
}): Promise<void> {
  resetSendSpawnRunner();
  resetUserConfigPath();
  resetCoordinatorHome();
  isPidAliveCtx.reset();
  resetUserHome();
  resetReadAgentMetaCache();
  await rm(fx.baseDir, { recursive: true, force: true });
}

describe("handleCreateTeam", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("opens an empty input dialog labeled 'Team name:'", () => {
    const { ctx, dialogs } = makeMockCtx({ repos: [fx.repoEntry] });
    handleCreateTeam(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    expect(d.value).toBe("");
    expect(d.prompt).toBe("Team name:");
  });

  test("happy path: a valid name creates a team, drives the wizard to completion, AND writes the audit-log entry the CLI would", async () => {
    // With no live agents the wizard skips the member picker and goes straight
    // to the first-message textarea; an empty submit ends the wizard cleanly.
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleCreateTeam(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    d.onSubmit("backend");
    await flushActions();
    const ta = assertDialog(dialogs[1]!, "textarea");
    ta.onSubmit("");
    await flushActions();
    const reg = await readTeams();
    expect(reg.teams["backend"]).toBeDefined();
    expect(notices.some((n) => n.includes("created team @backend"))).toBe(true);
    // Audit log written via teamCreate → appendTeamLog. The audit log carries
    // "team created by …" — present here means the TUI path runs the same
    // audit as the CLI does (Reviewer Issue A).
    const audit = await readTeamAuditLog("backend");
    expect(audit).toContain("team created by");
  });

  test("invalid name: surfaces teamCreate's error verbatim and does not create the team", async () => {
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleCreateTeam(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    d.onSubmit("has spaces");
    await flushActions();
    const reg = await readTeams();
    expect(Object.keys(reg.teams)).toHaveLength(0);
    // teamCreate's error string: 'Error: invalid team name "has spaces" — …'
    expect(notices.some((n) => n.toLowerCase().includes("invalid team name"))).toBe(true);
  });

  test("empty submission is a silent no-op (no team, no notice)", async () => {
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleCreateTeam(ctx);
    const d = assertDialog(dialogs[0]!, "input");
    d.onSubmit("   ");
    await flushActions();
    const reg = await readTeams();
    expect(Object.keys(reg.teams)).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  // ─── Wizard: 3-step name → members → first-message flow ─────────────────

  test("wizard happy path: name → check 2 of 3 → send first message → teamSend called once, single combined notice", async () => {
    // Plant 3 candidate agents; check 2 of them.
    await plantTestAgent(fx.repoDir, "agent-a");
    await plantTestAgent(fx.repoDir, "agent-b");
    await plantTestAgent(fx.repoDir, "agent-c");
    const a = makeAgent({ id: "agent-a", repoPath: fx.repoDir });
    const b = makeAgent({ id: "agent-b", repoPath: fx.repoDir });
    const c = makeAgent({ id: "agent-c", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [a, b, c],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("squad");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    expect(picker.items.length).toBe(3);
    // Check items 0 and 2.
    picker.onSubmit([0, 2]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    ta.onSubmit("hello team");
    await flushActions();
    // teamSend was called exactly once with the message.
    expect(teamSendCalls).toHaveLength(1);
    expect(teamSendCalls[0]!.teamName).toBe("squad");
    expect(teamSendCalls[0]!.message).toBe("hello team");
    // The team has both checked agents (teamAdd was called twice).
    const reg = await readTeams();
    expect(reg.teams["squad"]).toBeDefined();
    expect(reg.teams["squad"]!.members.sort()).toEqual(["agent-a", "agent-c"]);
    // Single combined final notice mentioning the recipient count.
    expect(notices.some((n) => n.includes("created team @squad") && n.includes("2 member") && n.includes("recipient"))).toBe(true);
  });

  test("wizard with empty message: name → check 1 → Esc on textarea → teamAdd called once, no teamSend", async () => {
    await plantTestAgent(fx.repoDir, "agent-x");
    const x = makeAgent({ id: "agent-x", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [x],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("solo");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    picker.onSubmit([0]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    // Empty submission — equivalent to Esc-skip from the wizard's perspective.
    ta.onSubmit("");
    await flushActions();
    expect(teamSendCalls).toHaveLength(0);
    const reg = await readTeams();
    expect(reg.teams["solo"]!.members).toEqual(["agent-x"]);
    expect(notices.some((n) => n.includes("created team @solo") && n.includes("1 member"))).toBe(true);
  });

  test("wizard with no members selected: textarea still appears; teamCreate only, no teamAdd, no teamSend", async () => {
    await plantTestAgent(fx.repoDir, "agent-y");
    const y = makeAgent({ id: "agent-y", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [y],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("empty-team");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    // Submit with NO checked indices.
    picker.onSubmit([]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    ta.onSubmit("");
    await flushActions();
    expect(teamSendCalls).toHaveLength(0);
    const reg = await readTeams();
    expect(reg.teams["empty-team"]).toBeDefined();
    expect(reg.teams["empty-team"]!.members).toEqual([]);
    expect(notices.some((n) => n.includes("created team @empty-team"))).toBe(true);
  });

  test("wizard Esc on member step: teamDelete is called to roll back the just-created team", async () => {
    await plantTestAgent(fx.repoDir, "agent-z");
    const z = makeAgent({ id: "agent-z", repoPath: fx.repoDir });
    const { ctx, dialogs, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [z],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("ephemeral");
    await flushActions();
    // Team exists at this point.
    let reg = await readTeams();
    expect(reg.teams["ephemeral"]).toBeDefined();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    // Invoke onCancel (the wizard's rollback hook). Mirrors the dialog-handler
    // Esc path that fires onCancel on a multi-select dialog.
    expect(picker.onCancel).toBeDefined();
    picker.onCancel!();
    await flushActions();
    reg = await readTeams();
    expect(reg.teams["ephemeral"]).toBeUndefined();
  });

  test("wizard pre-checks the agent 't' was pressed on", async () => {
    // runCreateTeam's preCheckAgent is null in the T flow (handleCreateTeam)
    // and the picker's agent in the t flow, so the pre-check only fires via
    // handleAddAgentToTeam. We exercise it by submitting through the
    // empty-teams path.
    await plantTestAgent(fx.repoDir, "agent-pre");
    await plantTestAgent(fx.repoDir, "agent-other");
    const preChecked = makeAgent({ id: "agent-pre", repoPath: fx.repoDir });
    const other = makeAgent({ id: "agent-other", repoPath: fx.repoDir });
    const { ctx, dialogs, flushActions } = makeMockCtx({
      agent: preChecked,
      repos: [fx.repoEntry],
      lastAgents: [preChecked, other],
    });
    handleAddAgentToTeam(ctx);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the create-team input");
    // Empty-teams → input dialog opens directly.
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("alpha");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    // The selected agent (agent-pre) is pre-checked; the other is NOT.
    const preIdx = picker.items.findIndex((i) => i.includes("agent-pre"));
    const otherIdx = picker.items.findIndex((i) => i.includes("agent-other"));
    expect(preIdx).toBeGreaterThanOrEqual(0);
    expect(otherIdx).toBeGreaterThanOrEqual(0);
    expect(picker.checked[preIdx]).toBe(true);
    expect(picker.checked[otherIdx]).toBe(false);
  });

  test("wizard Esc on textarea: emits the same notice as empty-submit (team + members persist)", async () => {
    // Reviewer must-fix #1: Esc on step 3 must NOT vanish silently. The
    // wizard's textarea now wires an onCancel that emits the same notice as
    // an empty-submit would.
    await plantTestAgent(fx.repoDir, "agent-keep");
    const keep = makeAgent({ id: "agent-keep", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [keep],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("persist");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    picker.onSubmit([0]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    // Invoke the Esc-cancel hook directly (mirrors the dialog-handler global
    // Esc path that fires onCancel on a textarea with one set).
    expect(ta.onCancel).toBeDefined();
    ta.onCancel!();
    await flushActions();
    // Team + members persisted; final notice fired.
    const reg = await readTeams();
    expect(reg.teams["persist"]!.members).toEqual(["agent-keep"]);
    expect(notices.some((n) => n.includes("created team @persist") && n.includes("1 member"))).toBe(true);
  });

  test("wizard step-2 Esc: success notice mentions rollback (not just silence)", async () => {
    // Reviewer should-fix #4: the onCancel branch now emits a success notice
    // on successful teamDelete, not only on failure.
    await plantTestAgent(fx.repoDir, "agent-tmp");
    const tmp = makeAgent({ id: "agent-tmp", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [tmp],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("doomed");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    picker.onCancel!();
    await flushActions();
    // Team gone + user-visible notice that the rollback happened.
    const reg = await readTeams();
    expect(reg.teams["doomed"]).toBeUndefined();
    expect(notices.some((n) => n.includes("doomed") && n.toLowerCase().includes("rolled back"))).toBe(true);
  });

  test("wizard teamSend failure: notice includes 'send failed'", async () => {
    // Reviewer should-fix #5a: assert the send-failure branch produces the
    // expected notice format.
    await plantTestAgent(fx.repoDir, "agent-q");
    const q = makeAgent({ id: "agent-q", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [q],
      teamSend: async (teamName) => ({
        ok: false,
        stdout: "",
        stderr: "delivery failed",
        exitCode: 1,
        acceptedRecipientIds: [],
      }),
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("brokerage");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    picker.onSubmit([0]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    ta.onSubmit("ping");
    await flushActions();
    expect(notices.some((n) => n.includes("created team @brokerage") && n.includes("send failed") && n.includes("delivery failed"))).toBe(true);
  });

  test("wizard partial add failure: notice includes the add-failure count", async () => {
    // Reviewer should-fix #5b: assert partial-failure path. lastAgents
    // surfaces an entry not planted on disk so teamAdd's resolver errors out
    // — produces ok:false on that one teamAdd while the other succeeds.
    await plantTestAgent(fx.repoDir, "agent-real");
    const real = makeAgent({ id: "agent-real", repoPath: fx.repoDir });
    // ghost is NOT planted — readAllAgents won't surface it, so teamAdd's
    // resolveFullAgentId returns an error and the add fails.
    const ghost = makeAgent({ id: "agent-ghost", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent: null,
      repos: [fx.repoEntry],
      lastAgents: [real, ghost],
    });
    handleCreateTeam(ctx);
    const nameInput = assertDialog(dialogs[0]!, "input");
    nameInput.onSubmit("mixed");
    await flushActions();
    const picker = assertDialog(dialogs[1]!, "multi-select");
    // Check BOTH — the real one will succeed, the ghost will fail.
    picker.onSubmit([0, 1]);
    await flushActions();
    const ta = assertDialog(dialogs[2]!, "textarea");
    ta.onSubmit("");
    await flushActions();
    expect(notices.some((n) => n.includes("created team @mixed") && n.includes("1 member") && n.includes("1 add failure"))).toBe(true);
  });
});

describe("handleAddAgentToTeam", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("no agent selected: does nothing (no dialog)", async () => {
    const { ctx, dialogs } = makeMockCtx({ agent: null, repos: [fx.repoEntry] });
    handleAddAgentToTeam(ctx);
    // Deliberately still a sleep: this asserts a NEGATIVE, so there is no
    // condition to poll for — a "wait until dialogs.length === 0" would pass
    // instantly and prove nothing. The handler bails at `if (!agent) return`
    // before listTeams is ever called, so this is a grace period for a dialog
    // that should never come, not a race. Load can only make it stricter.
    await Bun.sleep(5);
    expect(dialogs).toHaveLength(0);
  });

  test("happy path: picking an existing team adds the agent, shows a notice, AND fires the audit-log join entry", async () => {
    await createTeam("backend", "user", 1700000000);
    await plantTestAgent(fx.repoDir, "agent-aaa");
    const agent = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleAddAgentToTeam(ctx);
    // The dialog opens in a `.then` off listTeams() — real disk I/O, which a
    // fixed sleep raced. Poll for the dialog this test then reads.
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the team picker");
    const d = assertDialog(dialogs[0]!, "fuzzy");
    // The "+ Create new team…" entry must be the last item.
    expect(d.allItems[d.allItems.length - 1]).toContain("Create new team");
    // The first item is the existing team.
    expect(d.allItems[0]).toBe("backend");
    d.onSelect(0);
    await flushActions();
    const reg = await readTeams();
    expect(reg.teams["backend"]!.members).toContain("agent-aaa");
    expect(notices.some((n) => n.includes("Added agent-aaa to @backend"))).toBe(true);
    // teamAdd → fireJoinNotice → appendTeamLog("agent agent-aaa joined").
    // This is the proof the TUI path runs the SAME audit + notice helpers as
    // the CLI (Reviewer Issue A).
    const audit = await readTeamAuditLog("backend");
    expect(audit).toContain("agent-aaa joined");
  });

  test("empty teams: skips the picker and opens the create-team input directly", async () => {
    await plantTestAgent(fx.repoDir, "agent-bbb");
    const agent = makeAgent({ id: "agent-bbb", repoPath: fx.repoDir });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleAddAgentToTeam(ctx);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the create-team input");
    // No fuzzy picker — went straight to the input.
    const d = assertDialog(dialogs[0]!, "input");
    expect(d.prompt).toBe("Team name:");
    expect(d.value).toBe("");
  });

  test("empty teams: submitting the create input pre-checks the selected agent, then drives the wizard to completion", async () => {
    await plantTestAgent(fx.repoDir, "agent-ccc");
    const agent = makeAgent({ id: "agent-ccc", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent,
      repos: [fx.repoEntry],
      lastAgents: [agent],
    });
    handleAddAgentToTeam(ctx);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the create-team input");
    const d = assertDialog(dialogs[0]!, "input");
    d.onSubmit("frontend");
    await flushActions();
    // Step 2: multi-select picker opens with the selected agent pre-checked.
    const picker = assertDialog(dialogs[1]!, "multi-select");
    expect(picker.items[0]).toContain("agent-ccc");
    expect(picker.checked[0]).toBe(true);
    picker.onSubmit([0]);
    await flushActions();
    // Step 3: textarea — skip with empty submit.
    const ta = assertDialog(dialogs[2]!, "textarea");
    ta.onSubmit("");
    await flushActions();
    const reg = await readTeams();
    expect(reg.teams["frontend"]).toBeDefined();
    expect(reg.teams["frontend"]!.members).toContain("agent-ccc");
    // BOTH the create-audit and the join-audit must be present.
    const audit = await readTeamAuditLog("frontend");
    expect(audit).toContain("team created by");
    expect(audit).toContain("agent-ccc joined");
  });

  test("picker '+ Create new team…' branch: also drives the wizard with the selected agent pre-checked", async () => {
    await createTeam("existing", "user", 1700000000);
    await plantTestAgent(fx.repoDir, "agent-ddd");
    const agent = makeAgent({ id: "agent-ddd", repoPath: fx.repoDir });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      agent,
      repos: [fx.repoEntry],
      lastAgents: [agent],
    });
    handleAddAgentToTeam(ctx);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the team picker");
    const picker = assertDialog(dialogs[0]!, "fuzzy");
    // Select the LAST entry — "+ Create new team…"
    const createIdx = picker.allItems.length - 1;
    expect(picker.allItems[createIdx]).toContain("Create new team");
    picker.onSelect(createIdx);
    // Picker transitions to an input dialog for the new team name.
    const input = assertDialog(dialogs[1]!, "input");
    expect(input.prompt).toBe("Team name:");
    input.onSubmit("brand-new");
    await flushActions();
    // Wizard step 2: multi-select with the selected agent pre-checked.
    const memberPicker = assertDialog(dialogs[2]!, "multi-select");
    expect(memberPicker.checked[0]).toBe(true);
    memberPicker.onSubmit([0]);
    await flushActions();
    // Wizard step 3: textarea — skip.
    const ta = assertDialog(dialogs[3]!, "textarea");
    ta.onSubmit("");
    await flushActions();
    const reg = await readTeams();
    expect(reg.teams["brand-new"]).toBeDefined();
    expect(reg.teams["brand-new"]!.members).toContain("agent-ddd");
  });

  /** Open the picker for `ctx`'s agent and return its fuzzy dialog. */
  async function openPicker(
    ctx: ActionCtx,
    dialogs: NonNullable<DialogState>[],
    memberRowAgent?: Agent,
  ): Promise<Extract<NonNullable<DialogState>, { type: "fuzzy" }>> {
    handleAddAgentToTeam(ctx, memberRowAgent);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the team picker");
    return assertDialog(dialogs[0]!, "fuzzy");
  }

  test("picker for an agent on NO team: every team is an add entry, then Create", async () => {
    await createTeam("alpha", "user", 1700000000);
    await createTeam("beta", "user", 1700000000);
    await addMember("beta", "agent-other");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    expect(d.prompt).toBe("Team for agent-eee:");
    expect(d.allItems).toEqual(["alpha", "beta", "+ Create new team…"]);
    expect(d.filteredItems).toEqual(d.allItems);
  });

  test("picker for an agent on ONE team: other teams first, then 'Remove from @<team>', then Create", async () => {
    // The joined team is FIRST in the registry, so the list below proves the
    // order is by group and not by registry position.
    await createTeam("alpha", "user", 1700000000);
    await createTeam("beta", "user", 1700000000);
    await createTeam("gamma", "user", 1700000000);
    await addMember("alpha", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    expect(d.allItems).toEqual(["beta", "gamma", "Remove from @alpha", "+ Create new team…"]);
  });

  test("picker for an agent on TWO teams: one 'Remove from @<team>' entry per team", async () => {
    await createTeam("alpha", "user", 1700000000);
    await createTeam("beta", "user", 1700000000);
    await createTeam("gamma", "user", 1700000000);
    await addMember("alpha", "agent-eee");
    await addMember("gamma", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    expect(d.allItems).toEqual(["beta", "Remove from @alpha", "Remove from @gamma", "+ Create new team…"]);
  });

  test("picker for an agent on EVERY team: only Remove entries and Create", async () => {
    await createTeam("alpha", "user", 1700000000);
    await addMember("alpha", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    expect(d.allItems).toEqual(["Remove from @alpha", "+ Create new team…"]);
  });

  test("membership falls back to the bare roster id when the watcher has no agents yet", async () => {
    await createTeam("alpha", "user", 1700000000);
    await addMember("alpha", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    // No lastAgents: nothing to resolve the roster id against.
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    const d = await openPicker(ctx, dialogs);
    expect(d.allItems).toEqual(["Remove from @alpha", "+ Create new team…"]);
  });

  test("'Remove from @<team>': confirm, then teamRemove on THAT team with the agent's id", async () => {
    await plantTestAgent(fx.repoDir, "agent-eee");
    await plantTestAgent(fx.repoDir, "agent-peer");
    await createTeam("backend", "user", 1700000000);
    await createTeam("frontend", "user", 1700000000);
    await addMember("backend", "agent-eee");
    await addMember("backend", "agent-peer");
    await addMember("frontend", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    expect(d.allItems).toEqual(["Remove from @backend", "Remove from @frontend", "+ Create new team…"]);
    d.onSelect(0); // Remove from @backend

    // Nothing is removed before the confirm.
    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toBe("Remove api/agent-eee from @backend?");
    expect(confirm.confirmLabel).toBe("Remove");
    expect(confirm.focusedButton).toBe("cancel");
    await flushActions();
    expect((await readTeams()).teams["backend"]!.members).toEqual(["agent-eee", "agent-peer"]);

    confirm.onYes();
    await flushActions();
    const reg = await readTeams();
    // Only this agent left, and only the chosen team changed.
    expect(reg.teams["backend"]!.members).toEqual(["agent-peer"]);
    expect(reg.teams["frontend"]!.members).toEqual(["agent-eee"]);
    // The notice is teamRemove's own stdout, as for `ib team remove`.
    expect(notices).toEqual(["Removed agent-eee from @backend"]);
    // teamRemove → fireRemoveLeaveNotice: the audit-log line and the channel
    // SYSTEM record. A bare registry removeMember would write neither.
    expect(await readTeamAuditLog("backend")).toContain("agent agent-eee left");
    expect(await Bun.file(channelPath("backend")).text()).toContain("left the team");
    expect(await readTeamAuditLog("frontend")).not.toContain("left");
  });

  test("cancelling the Remove confirm changes nothing", async () => {
    await plantTestAgent(fx.repoDir, "agent-eee");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    d.onSelect(0); // Remove from @backend
    assertDialog(dialogs[1]!, "confirm");
    // Never call onYes: Esc / Cancel just close the dialog.
    await flushActions();
    expect((await readTeams()).teams["backend"]!.members).toEqual(["agent-eee"]);
    expect(notices).toEqual([]);
    expect(await readTeamAuditLog("backend")).not.toContain("left");
    expect(dialogs).toHaveLength(2);
  });

  test("Remove on a team deleted in the meantime shows teamRemove's error", async () => {
    await plantTestAgent(fx.repoDir, "agent-eee");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-eee");
    const agent = makeAgent({ id: "agent-eee", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry], lastAgents: [agent] });
    const d = await openPicker(ctx, dialogs);
    d.onSelect(0);
    await deleteTeam("backend");
    assertDialog(dialogs[1]!, "confirm").onYes();
    await flushActions();
    expect(notices).toEqual(["Error: team @backend not found"]);
  });

  test("same id in two repos: only the agent the roster id resolves to is offered Remove", async () => {
    // team.members holds the BARE id, so "agent-twin" cannot say which repo it
    // means. Readers resolve it to the LAST live agent with that id (the Teams
    // tree's id → Agent map), so that agent is the member and its twin is not.
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-twin");
    const twinA = makeAgent({ id: "agent-twin", repoPath: "/repos/api", repoName: "api" });
    const twinB = makeAgent({ id: "agent-twin", repoPath: "/repos/web", repoName: "web" });

    const forB = makeMockCtx({ agent: twinB, repos: [fx.repoEntry], lastAgents: [twinA, twinB] });
    expect((await openPicker(forB.ctx, forB.dialogs)).allItems).toEqual(["Remove from @backend", "+ Create new team…"]);

    const forA = makeMockCtx({ agent: twinA, repos: [fx.repoEntry], lastAgents: [twinA, twinB] });
    expect((await openPicker(forA.ctx, forA.dialogs)).allItems).toEqual(["backend", "+ Create new team…"]);

    // The rule follows the live list, not the agent: with the order swapped,
    // the roster id resolves to the other twin.
    const swapped = makeMockCtx({ agent: twinA, repos: [fx.repoEntry], lastAgents: [twinB, twinA] });
    expect((await openPicker(swapped.ctx, swapped.dialogs)).allItems).toEqual(["Remove from @backend", "+ Create new team…"]);
  });

  test("same id in two repos: the member twin's confirm names its own repo", async () => {
    await plantTestAgent(fx.repoDir, "agent-twin");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-twin");
    const twinA = makeAgent({ id: "agent-twin", repoPath: "/repos/api", repoName: "api" });
    const twinB = makeAgent({ id: "agent-twin", repoPath: fx.repoDir, repoName: "web" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: twinB, repos: [fx.repoEntry], lastAgents: [twinA, twinB] });
    const d = await openPicker(ctx, dialogs);
    d.onSelect(0);
    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toBe("Remove web/agent-twin from @backend?");
    confirm.onYes();
    await flushActions();
    expect((await readTeams()).teams["backend"]!.members).toEqual([]);
    expect(notices).toEqual(["Removed agent-twin from @backend"]);
  });

  test("a Teams-tree member row's agent is used instead of the Agents tree's selection", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-row");
    const rowAgent = makeAgent({ id: "agent-row", repoPath: fx.repoDir, repoName: "api" });
    const other = makeAgent({ id: "agent-other", repoPath: fx.repoDir, repoName: "api" });

    // The Agents tree points at another agent: the row's agent still wins.
    const withOther = makeMockCtx({ agent: other, repos: [fx.repoEntry], lastAgents: [rowAgent, other] });
    const d = await openPicker(withOther.ctx, withOther.dialogs, rowAgent);
    expect(d.prompt).toBe("Team for agent-row:");
    expect(d.allItems).toEqual(["Remove from @backend", "+ Create new team…"]);

    // The Agents tree has no row for it at all (e.g. a per-repo coordinator).
    const withNone = makeMockCtx({ agent: null, repos: [fx.repoEntry], lastAgents: [rowAgent] });
    expect((await openPicker(withNone.ctx, withNone.dialogs, rowAgent)).allItems)
      .toEqual(["Remove from @backend", "+ Create new team…"]);
  });

  test("'+ Create new team…' from a member row's picker pre-checks the ROW's agent and records it as creator", async () => {
    await createTeam("existing", "user", 1700000000);
    await plantTestAgent(fx.repoDir, "agent-row");
    const rowAgent = makeAgent({ id: "agent-row", repoPath: fx.repoDir, repoName: "api" });
    const other = makeAgent({ id: "agent-other", repoPath: fx.repoDir, repoName: "api" });
    // The Agents tree points at ANOTHER agent; the wizard must not pick it up.
    const { ctx, dialogs, flushActions } = makeMockCtx({ agent: other, repos: [fx.repoEntry], lastAgents: [other, rowAgent] });
    const d = await openPicker(ctx, dialogs, rowAgent);
    d.onSelect(d.allItems.length - 1); // + Create new team…
    assertDialog(dialogs[1]!, "input").onSubmit("brand-new");
    await flushActions();
    const members = assertDialog(dialogs[2]!, "multi-select");
    expect(members.items.map((i) => i.split(" ")[0])).toEqual(["api/agent-other", "api/agent-row"]);
    expect(members.checked).toEqual([false, true]);
    members.onSubmit([1]);
    await flushActions();
    assertDialog(dialogs[3]!, "textarea").onSubmit("");
    await flushActions();
    const team = (await readTeams()).teams["brand-new"]!;
    expect(team.members).toEqual(["agent-row"]);
    expect(team.created_by).toBe("agent-row");
  });

  test("no teams: a member row's agent is the one the create wizard pre-checks", async () => {
    const rowAgent = makeAgent({ id: "agent-row", repoPath: fx.repoDir, repoName: "api" });
    // No Agents-tree selection at all (as for a per-repo coordinator's row).
    const { ctx, dialogs, flushActions } = makeMockCtx({ agent: null, repos: [fx.repoEntry], lastAgents: [rowAgent] });
    handleAddAgentToTeam(ctx, rowAgent);
    await waitForDialog(dialogs, "handleAddAgentToTeam to open the create-team input");
    assertDialog(dialogs[0]!, "input").onSubmit("first-team");
    await flushActions();
    expect(assertDialog(dialogs[1]!, "multi-select").checked).toEqual([true]);
  });

  test("team actions keep the selected twin's repo when both are used from the same cwd", async () => {
    tmuxSpawnCtx.set(noopSpawnRunner);
    const web = join(fx.baseDir, "web");
    await plantTestAgent(fx.repoDir, "agent-twin");
    await plantTestAgent(web, "agent-twin");
    await createTeam("backend", "user", 1700000000);
    const twinA = makeAgent({ id: "agent-twin", repoPath: fx.repoDir, repoName: "api" });
    const twinB = makeAgent({ id: "agent-twin", repoPath: web, repoName: "web" });
    const repos = [fx.repoEntry, { path: web, name: "web" }];
    const lastAgents = [twinA, twinB];
    const members = async () => (await readTeams()).teams["backend"]!.members;
    const previous = process.cwd();
    process.chdir(fx.repoDir);
    try {
      for (const [agent, accepted] of [[twinA, false], [twinB, true]] as const) {
        const add = makeMockCtx({ agent, repos, lastAgents });
        (await openPicker(add.ctx, add.dialogs)).onSelect(0);
        await add.flushActions();
        expect(await members()).toEqual(accepted ? ["agent-twin"] : []);
        expect(add.notices[0]).toContain(accepted ? "Added agent-twin" : "does not identify this agent reliably");
      }

      for (const [agent, accepted] of [[twinA, false], [twinB, true]] as const) {
        const remove = makeMockCtx({ agent, repos, lastAgents });
        handleManageTeamMember(remove.ctx, "backend", agent);
        assertDialog(remove.dialogs[0]!, "select").onSelect(0);
        assertDialog(remove.dialogs[1]!, "confirm").onYes();
        await remove.flushActions();
        expect(await members()).toEqual(accepted ? [] : ["agent-twin"]);
        expect(remove.notices[0]).toContain(accepted ? "Removed agent-twin" : "does not identify this agent reliably");
      }

      for (const added of [true, false]) {
        const roster = makeMockCtx({ repos, lastAgents });
        handleManageRoster(roster.ctx, "backend");
        await roster.flushActions();
        const editor = assertDialog(roster.dialogs[0]!, "multi-select");
        expect(editor.checked).toEqual([false, !added]);
        const dialogCtx: DialogCtx = { _dialog: editor, repos, tui: null, closeDialog: () => {} };
        handleDialogInput(dialogCtx, "j");
        handleDialogInput(dialogCtx, " ");
        handleDialogInput(dialogCtx, "\r");
        await roster.flushActions();
        expect(await members()).toEqual(added ? ["agent-twin"] : []);
        expect(roster.notices[0]).toContain(added ? "+1" : "-1");
      }

      const create = makeMockCtx({ agent: twinB, repos, lastAgents });
      const picker = await openPicker(create.ctx, create.dialogs);
      picker.onSelect(picker.allItems.length - 1);
      assertDialog(create.dialogs[1]!, "input").onSubmit("new-team");
      await create.flushActions();
      const selected = assertDialog(create.dialogs[2]!, "multi-select");
      expect(selected.checked).toEqual([false, true]);
      selected.onSubmit([1]);
      await create.flushActions();
      expect((await readTeams()).teams["new-team"]!.members).toEqual(["agent-twin"]);
    } finally {
      process.chdir(previous);
    }
  });

  test("the roster summary counts no writes when another edit already made the requested changes", async () => {
    tmuxSpawnCtx.set(noopSpawnRunner);
    const leaving = "agent-leaving";
    const joining = "agent-joining";
    await plantTestAgent(fx.repoDir, leaving);
    await plantTestAgent(fx.repoDir, joining);
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", leaving);
    const repos = [fx.repoEntry];
    const lastAgents = [leaving, joining].map((id) => makeAgent({ id, repoPath: fx.repoDir }));
    const roster = makeMockCtx({ repos, lastAgents });
    handleManageRoster(roster.ctx, "backend");
    await roster.flushActions();
    const editor = assertDialog(roster.dialogs[0]!, "multi-select");
    expect(editor.checked).toEqual([true, false]);
    const dialogCtx: DialogCtx = { _dialog: editor, repos, tui: null, closeDialog: () => {} };
    handleDialogInput(dialogCtx, " ");
    handleDialogInput(dialogCtx, "j");
    handleDialogInput(dialogCtx, " ");

    await removeMember("backend", leaving);
    await addMember("backend", joining);
    handleDialogInput(dialogCtx, "\r");
    await roster.flushActions();

    expect((await readTeams()).teams["backend"]!.members).toEqual([joining]);
    expect(roster.notices).toEqual(["Updated @backend: no changes"]);
  });
});

describe("handleDisbandTeam", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("opens a confirm dialog with disband prompt", () => {
    const { ctx, dialogs } = makeMockCtx({ repos: [fx.repoEntry] });
    handleDisbandTeam(ctx, "backend");
    const d = assertDialog(dialogs[0]!, "confirm");
    expect(d.prompt).toContain("Disband team @backend");
    expect(d.prompt).toContain("Members will be notified");
    expect(d.confirmLabel).toBe("Disband");
    expect(d.focusedButton).toBe("cancel");
  });

  test("happy path: confirm fans out closure message to members, deletes the team + channel files, and reports success", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("backend", "agent-bbb");
    // Plant channel + log files so we can assert they're cleaned up by
    // teamDelete (matching `ib team delete`'s §17.4 cleanup default). The real
    // teamSend would write a channel record during fan-out; the test's stub
    // skips that, so we seed the files directly to verify the post-delete
    // cleanup, not the fan-out's channel append.
    await appendChannelMessage("backend", { ts: 1700000001, fromAgent: "user", message: "hello" });
    await appendTeamLog("backend", "team created by user");
    expect(existsSync(channelPath("backend"))).toBe(true);
    expect(existsSync(teamLogPath("backend"))).toBe(true);
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleDisbandTeam(ctx, "backend");
    const d = assertDialog(dialogs[0]!, "confirm");
    d.onYes();
    await flushActions();
    // teamSend was called with the closure message and an undefined opts (a
    // CLI/human send — matches the 's'-key team-send call shape exactly; the
    // resolver tags a falsy fromAgent with the configured user.name).
    expect(teamSendCalls).toHaveLength(1);
    expect(teamSendCalls[0]!.teamName).toBe("backend");
    expect(teamSendCalls[0]!.message).toBe("team @backend has been disbanded");
    expect(teamSendCalls[0]!.fromAgent).toBeUndefined();
    // Team is gone from the registry.
    const reg = await readTeams();
    expect(reg.teams["backend"]).toBeUndefined();
    // Channel + log files cleaned up too (§17.4 cleanup default).
    expect(existsSync(channelPath("backend"))).toBe(false);
    expect(existsSync(teamLogPath("backend"))).toBe(false);
    // Notice reports the count and confirms deletion.
    expect(notices.some((n) => n.includes("disbanded team @backend") && n.includes("2 members notified"))).toBe(true);
  });

  test("cancel: dismissing the confirm dialog does not call teamSend and leaves the team intact", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleDisbandTeam(ctx, "backend");
    // Don't call onYes — just flush any pending actions (there should be none).
    await flushActions();
    // teamSend was never invoked.
    expect(teamSendCalls).toHaveLength(0);
    // Team is still in the registry.
    const reg = await readTeams();
    expect(reg.teams["backend"]).toBeDefined();
    expect(reg.teams["backend"]!.members).toContain("agent-aaa");
    // No success notice was emitted.
    expect(notices.some((n) => n.includes("disbanded"))).toBe(false);
    // The dialog WAS shown though.
    expect(dialogs).toHaveLength(1);
  });

  test("team vanished mid-flight: skips fan-out, sets notice, does not error", async () => {
    // Team is never created — getTeam returns null.
    const { ctx, dialogs, notices, teamSendCalls, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleDisbandTeam(ctx, "ghost");
    const d = assertDialog(dialogs[0]!, "confirm");
    d.onYes();
    await flushActions();
    // No fan-out (we never resolved a team).
    expect(teamSendCalls).toHaveLength(0);
    // Notice reports the vanished state.
    expect(notices.some((n) => n.includes("team @ghost no longer exists"))).toBe(true);
  });

  test("team deleted between getTeam and teamDelete: still reports vanished state", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    // Inject a teamSend stub that deletes the team mid-flight to simulate a race.
    const teamSend: ActionCtx["teamSend"] = async (teamName, _members, _message, _opts) => {
      await deleteTeam(teamName);
      return { ok: true, stdout: `sent to @${teamName}`, stderr: "", exitCode: 0, acceptedRecipientIds: [] };
    };
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry], teamSend });
    handleDisbandTeam(ctx, "backend");
    const d = assertDialog(dialogs[0]!, "confirm");
    d.onYes();
    await flushActions();
    // Team is gone (the stub did it).
    const reg = await readTeams();
    expect(reg.teams["backend"]).toBeUndefined();
    // Notice reports the vanished-mid-flight state rather than success — the
    // teamDelete wrapper returned ok:false so we don't claim a successful disband.
    expect(notices.some((n) => n.includes("no longer exists"))).toBe(true);
  });
});

// --- handleManageTeam (§17.3 manage-team picker — x-on-team-anchor) ---------
//
// The picker shows a `select` dialog whose first option disbands the team and
// whose remaining options remove a single member each. Each destructive choice
// is gated by a second confirm dialog before any state change. Member labels
// are `<repo>/<id>` when the member's live Agent record is resolvable, or the
// bare id otherwise (no Agents record yet, e.g. for a recently-added member).

function mkAgent(id: string, repoName: string): Agent {
  return {
    id,
    repoPath: `/repos/${repoName}/${id}`,
    repoName,
    repoRegistryName: repoName,
    meta: {
      id,
      session_id: `sess-${id}`,
      tmux_session: `itsybitsy-${repoName}-${id}`,
      prompt: `Task for ${id}`,
      manager: null,
      created: "2025-01-01T00:00:00Z",
      created_epoch: 1735689600,
      worktree: true,
      worker: false,
      model: "sonnet",
      claude_pid: "12345",
    },
    state: "running",
    age: "5m",
    archived: false,
    children: [],
  };
}

describe("handleManageTeam", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("opens a select dialog with Disband first then one Remove row per member", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("backend", "agent-bbb");
    const lastAgents = [mkAgent("agent-aaa", "api"), mkAgent("agent-bbb", "web")];
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const d = assertDialog(dialogs[0]!, "select");
    expect(d.prompt).toContain("Manage team @backend");
    // Order: Disband, then members in roster order.
    expect(d.items[0]).toBe("Disband team @backend");
    expect(d.items[1]).toBe("Remove api/agent-aaa");
    expect(d.items[2]).toBe("Remove web/agent-bbb");
    expect(d.items.length).toBe(3);
  });

  test("a member with no live Agent record falls back to the bare id label", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("backend", "agent-ghost"); // not in lastAgents
    const lastAgents = [mkAgent("agent-aaa", "api")];
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const d = assertDialog(dialogs[0]!, "select");
    // Resolvable member is repo-qualified; unresolvable falls back to bare id.
    expect(d.items[1]).toBe("Remove api/agent-aaa");
    expect(d.items[2]).toBe("Remove agent-ghost");
  });

  test("an empty team still opens the dialog with only the Disband option", async () => {
    await createTeam("backend", "user", 1700000000);
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const d = assertDialog(dialogs[0]!, "select");
    expect(d.items).toEqual(["Disband team @backend"]);
  });

  test("picking index 0 falls through to handleDisbandTeam's confirm dialog", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    const lastAgents = [mkAgent("agent-aaa", "api")];
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const picker = assertDialog(dialogs[0]!, "select");
    picker.onSelect(0); // Disband
    // The disband confirm dialog is now the next-pushed dialog.
    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toContain("Disband team @backend");
    expect(confirm.confirmLabel).toBe("Disband");
  });

  test("picking a Remove row opens a confirm dialog with the labelled member", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("backend", "agent-bbb");
    const lastAgents = [mkAgent("agent-aaa", "api"), mkAgent("agent-bbb", "web")];
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const picker = assertDialog(dialogs[0]!, "select");
    picker.onSelect(2); // Remove web/agent-bbb
    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toContain("Remove web/agent-bbb from @backend");
    expect(confirm.confirmLabel).toBe("Remove");
    expect(confirm.focusedButton).toBe("cancel");
  });

  test("confirming Remove calls teamRemove which prunes the roster + fires the leave notice", async () => {
    tmuxSpawnCtx.set(noopSpawnRunner);
    const web = join(fx.baseDir, "web");
    await plantTestAgent(fx.repoDir, "agent-aaa");
    await plantTestAgent(web, "agent-bbb");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("backend", "agent-bbb");
    const lastAgents = [
      makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" }),
      makeAgent({ id: "agent-bbb", repoPath: web, repoName: "web" }),
    ];
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({
      repos: [fx.repoEntry, { path: web, name: "web" }], lastAgents,
    });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const picker = assertDialog(dialogs[0]!, "select");
    picker.onSelect(2); // Remove agent-bbb
    const confirm = assertDialog(dialogs[1]!, "confirm");
    confirm.onYes();
    await flushActions();
    // The persist step ran (member is gone from the roster); teamRemove is the
    // CLI wrapper that also fires the leave notice (§16.4.2 — best-effort, may
    // be a no-op in this fixture if the recipient agent has no live tmux pane,
    // which is fine: the registry update is the visible state change).
    const reg = await readTeams();
    expect(reg.teams["backend"]!.members).toEqual(["agent-aaa"]);
    expect(notices.some((n) => n.includes("Removed") && n.includes("backend"))).toBe(true);
    expect(await readTeamAuditLog("backend")).toContain("agent agent-bbb left");
  });

  test("confirming an unresolved row removes only the stored ID even if another member has that nickname", async () => {
    tmuxSpawnCtx.set(noopSpawnRunner);
    const survivor = "agent-live";
    const dir = await plantTestAgent(fx.repoDir, survivor);
    const metaPath = join(dir, "meta.json");
    await Bun.write(metaPath, JSON.stringify({ ...await Bun.file(metaPath).json(), nickname: "stale-with-nickname" }));
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", survivor);
    const lastAgents = [makeAgent({ id: survivor, repoPath: fx.repoDir })];
    for (const id of ["stale-with-nickname", "stale-without-match"]) {
      await addMember("backend", id);
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
      handleManageTeam(ctx, "backend");
      await flushActions();
      const picker = assertDialog(dialogs[0]!, "select");
      picker.onSelect(picker.items.indexOf(`Remove ${id}`));
      assertDialog(dialogs[1]!, "confirm").onYes();
      await flushActions();
      expect((await readTeams()).teams["backend"]!.members).toEqual([survivor]);
      expect(notices).toEqual([`Removed ${id} from @backend`]);
      expect(await readTeamAuditLog("backend")).toContain(`agent ${id} left`);
    }
  });

  test("cancelling the Remove confirm leaves the roster intact", async () => {
    await plantTestAgent(fx.repoDir, "agent-aaa");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    const lastAgents = [mkAgent("agent-aaa", "api")];
    const { ctx, dialogs, flushActions } = makeMockCtx({ repos: [fx.repoEntry], lastAgents });
    handleManageTeam(ctx, "backend");
    await flushActions();
    const picker = assertDialog(dialogs[0]!, "select");
    picker.onSelect(1); // Remove agent-aaa
    // Don't call onYes — just leave the confirm open. The roster is unchanged.
    await flushActions();
    const reg = await readTeams();
    expect(reg.teams["backend"]!.members).toEqual(["agent-aaa"]);
  });

  test("a team that does not exist sets a notice and does NOT open a dialog", async () => {
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ repos: [fx.repoEntry] });
    handleManageTeam(ctx, "ghost");
    await flushActions();
    expect(dialogs).toHaveLength(0);
    expect(notices.some((n) => n.includes("team @ghost no longer exists"))).toBe(true);
  });
});

// --- handleManageTeamMember (§17.3 team-member picker — x-on-member-row) ----
//
// `x` on a team-member row opens a `select` dialog instead of the retire
// confirm: "Remove <repo>/<id> from @<team>" first, "Retire <repo>/<id>…"
// second. Each choice has its own confirm dialog before any state change.
// A per-repo coordinator's row has no Retire option (Remove only).

describe("handleManageTeamMember", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("opens a select dialog: Remove from the row's team first, Retire second", () => {
    const agent = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", agent);
    expect(dialogs).toHaveLength(1);
    const d = assertDialog(dialogs[0]!, "select");
    expect(d.prompt).toBe("api/agent-aaa in @backend");
    expect(d.items).toEqual(["Remove api/agent-aaa from @backend", "Retire api/agent-aaa…"]);
    // The safe choice is the default.
    expect(d.selectedIndex).toBe(0);
  });

  test("Remove: confirm, then teamRemove on the ROW's team only", async () => {
    // The agent is on two teams; the row under @frontend was the one selected.
    await plantTestAgent(fx.repoDir, "agent-aaa");
    await createTeam("backend", "user", 1700000000);
    await createTeam("frontend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    await addMember("frontend", "agent-aaa");
    const agent = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "frontend", agent);
    assertDialog(dialogs[0]!, "select").onSelect(0);

    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toBe("Remove api/agent-aaa from @frontend?");
    expect(confirm.confirmLabel).toBe("Remove");
    expect(confirm.focusedButton).toBe("cancel");
    confirm.onYes();
    await flushActions();

    const reg = await readTeams();
    expect(reg.teams["frontend"]!.members).toEqual([]);
    expect(reg.teams["backend"]!.members).toEqual(["agent-aaa"]);
    expect(notices).toEqual(["Removed agent-aaa from @frontend"]);
    expect(await readTeamAuditLog("frontend")).toContain("agent agent-aaa left");
    // The agent itself is untouched: removing from a team is not a retire.
    expect(existsSync(join(fx.repoDir, ".itsybitsy", "agents", "agent-aaa", "meta.json"))).toBe(true);
  });

  test("Remove: cancelling the confirm changes nothing", async () => {
    await plantTestAgent(fx.repoDir, "agent-aaa");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    const agent = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", agent);
    assertDialog(dialogs[0]!, "select").onSelect(0);
    assertDialog(dialogs[1]!, "confirm");
    await flushActions();
    expect((await readTeams()).teams["backend"]!.members).toEqual(["agent-aaa"]);
    expect(notices).toEqual([]);
  });

  test("opening the picker alone neither removes nor retires", async () => {
    await plantTestAgent(fx.repoDir, "agent-aaa");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-aaa");
    const agent = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", agent);
    await flushActions();
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.type).toBe("select");
    expect(notices).toEqual([]);
    expect((await readTeams()).teams["backend"]!.members).toEqual(["agent-aaa"]);
    expect(existsSync(join(fx.repoDir, ".itsybitsy", "agents", "agent-aaa", "meta.json"))).toBe(true);
  });

  test("Retire: opens the same retire confirm `x` opens on an agent, for the ROW's agent", async () => {
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "agent-row");
    // The Agents tree points at ANOTHER agent: the picker still retires the
    // agent its row names.
    const rowAgent = makeAgent({ id: "agent-row", repoPath: fx.repoDir, repoName: "api" });
    const other = makeAgent({ id: "agent-other", repoPath: fx.repoDir, repoName: "api" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: other, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", rowAgent);
    assertDialog(dialogs[0]!, "select").onSelect(1);

    const viaPicker = assertDialog(dialogs[1]!, "confirm");
    // Byte-for-byte the dialog handleRetire opens for that agent.
    const direct = makeMockCtx({ agent: rowAgent, repos: [fx.repoEntry] });
    handleRetire(direct.ctx);
    const viaX = assertDialog(direct.dialogs[0]!, "confirm");
    expect(viaPicker.prompt).toBe("Retire agent agent-row?");
    expect({ ...viaPicker, onYes: undefined }).toEqual({ ...viaX, onYes: undefined });

    // Nothing ran yet, and the team roster is not touched by this branch.
    await flushActions();
    expect(notices).toEqual([]);
    expect((await readTeams()).teams["backend"]!.members).toEqual(["agent-row"]);

    // Confirm: retireAgent runs for the row's agent. It has no agent dir and
    // `tmux has-session` reports no session, so retireAgent stops at its
    // not-found check — which names the agent it was called with.
    setKillPauseSpawnRunner(() => makeSpawnResult(1));
    viaPicker.onYes();
    await flushActions();
    expect(notices).toEqual(["Retire failed: Agent 'agent-row' not found"]);
  });

  test("a per-repo coordinator's row: the picker offers Remove only, and it opens the remove confirm", async () => {
    await plantTestAgent(fx.repoDir, "coord-1");
    await createTeam("backend", "user", 1700000000);
    await addMember("backend", "coord-1");
    const base = makeAgent({ id: "coord-1", repoPath: fx.repoDir, repoName: "api" });
    const coord: Agent = { ...base, meta: { ...base.meta, agentType: REPO_COORDINATOR_TYPE } };
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: coord, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", coord);

    // Still a picker (not a straight-to-confirm), with exactly one item.
    expect(dialogs).toHaveLength(1);
    const picker = assertDialog(dialogs[0]!, "select");
    expect(picker.prompt).toBe("api/coord-1 in @backend");
    expect(picker.items).toEqual(["Remove api/coord-1 from @backend"]);
    expect(picker.selectedIndex).toBe(0);

    picker.onSelect(0);
    expect(dialogs).toHaveLength(2);
    const confirm = assertDialog(dialogs[1]!, "confirm");
    expect(confirm.prompt).toBe("Remove api/coord-1 from @backend?");
    expect(confirm.confirmLabel).toBe("Remove");
    expect(confirm.focusedButton).toBe("cancel");
    confirm.onYes();
    await flushActions();

    expect((await readTeams()).teams["backend"]!.members).toEqual([]);
    expect(notices).toEqual(["Removed coord-1 from @backend"]);
    // Removing from a team does not retire the coordinator.
    expect(existsSync(join(fx.repoDir, ".itsybitsy", "agents", "coord-1", "meta.json"))).toBe(true);
  });

  test("a non-coordinator typed agent's row still offers Remove and Retire", () => {
    const base = makeAgent({ id: "agent-aaa", repoPath: fx.repoDir, repoName: "api" });
    const worker: Agent = { ...base, meta: { ...base.meta, agentType: "worker" } };
    const { ctx, dialogs } = makeMockCtx({ agent: worker, repos: [fx.repoEntry] });
    handleManageTeamMember(ctx, "backend", worker);
    expect(dialogs).toHaveLength(1);
    expect(assertDialog(dialogs[0]!, "select").items).toEqual([
      "Remove api/agent-aaa from @backend",
      "Retire api/agent-aaa…",
    ]);
  });
});

describe("handleFolderBrowser", () => {
  let fx: Awaited<ReturnType<typeof setupTeamsFixture>>;

  beforeEach(async () => { fx = await setupTeamsFixture(); });
  afterEach(async () => { await teardownTeamsFixture(fx); });

  test("sanitizes a folder name with a space when adding a repo", async () => {
    // Plant a folder named "Rice Teaching" under the temp base dir. The
    // fixture has already pre-seeded a "repo" entry via saveRegistry —
    // we look up our new entry by its path.
    const repoPath = join(fx.baseDir, "Rice Teaching");
    await mkdir(repoPath, { recursive: true });

    const { ctx, dialogs } = makeMockCtx({ repos: [fx.repoEntry] });
    await handleFolderBrowser(ctx);
    const dialog = assertDialog(dialogs[0]!, "folder-browser");

    // Simulate the user picking the "Rice Teaching" folder. onSelect is
    // fire-and-forget (addRepo runs inside a .then chain); poll the registry
    // until the new entry appears.
    dialog.onSelect(repoPath);
    const added = await waitForValue(
      async () => (await loadRegistry()).repos.find((r) => r.path === repoPath),
      { message: `the registry to contain the added repo ${repoPath}`, timeoutMs: WAIT_MS },
    );
    expect(added).toBeDefined();
    expect(added.name).toBe("rice-teaching");
  });

  test("[ New Repo ] asks for a folder name, then creates, inits and registers the repo", async () => {
    const identity = await makeGitIdentity(fx.baseDir);
    createRepoSpawnCtx.set(identity.spawn);
    try {
      const { ctx, dialogs, notices } = makeMockCtx({ repos: [fx.repoEntry] });
      await handleFolderBrowser(ctx);
      const browser = assertDialog(dialogs[0]!, "folder-browser");

      // The browser opens at process.cwd() (a git repo); point it at the
      // non-git temp base dir, as navigating there would.
      browser.items = await buildFolderItems(fx.baseDir);
      browser.currentPath = fx.baseDir;
      browser.selectedIndex = browser.items.findIndex((i) => i.isCurrent);

      // Drive the real key handler: Tab to Cancel, Tab to New Repo, Enter.
      const dialogCtx: DialogCtx = { _dialog: browser, repos: ctx.repos, tui: null, closeDialog: () => {} };
      handleDialogInput(dialogCtx, "\t");
      handleDialogInput(dialogCtx, "\t");
      expect(browser.focused).toBe("newRepo");
      handleDialogInput(dialogCtx, "\r");

      const input = assertDialog(dialogs[1]!, "input");
      // The temp path is long, so the prompt keeps only its end (see the
      // "New Repo folder-name dialog title" tests in dashboard.test.ts).
      expect(input.prompt).toBe(newRepoPrompt(fx.baseDir));
      input.onSubmit("Fresh Repo");

      // createRepo runs fire-and-forget; ctx.repos is reloaded last.
      const target = join(fx.baseDir, "Fresh Repo");
      const inCtx = await waitForValue(
        () => ctx.repos.find((r) => r.path === target),
        { message: `ctx.repos to contain the new repo ${target}`, timeoutMs: WAIT_MS },
      );
      expect(inCtx.name).toBe("fresh-repo");
      expect((await loadRegistry()).repos.find((r) => r.path === target)?.name).toBe("fresh-repo");
      expect(notices).toContain(`Created and added: fresh-repo (${target})`);
      const subjects = (await Bun.$`git log --format=%s`.cwd(target).env(identity.env).quiet().text()).trim();
      expect(subjects).toBe("Initial commit");
    } finally {
      createRepoSpawnCtx.reset();
    }
  });

  test.each(["Add", "New Repo"])("[ %s ] refuses a folder basename registered at another path", async (action) => {
    const parent = join(fx.baseDir, "elsewhere");
    const target = join(parent, "Repo");
    await mkdir(parent);
    const existing = { path: fx.repoDir, name: "website" };
    await saveRegistry({ repos: [existing] });
    const { ctx, dialogs, notices } = makeMockCtx({ repos: [existing] });
    await handleFolderBrowser(ctx);
    const browser = assertDialog(dialogs[0]!, "folder-browser");
    if (action === "Add") {
      await mkdir(target);
      browser.onSelect(target);
    } else {
      browser.onNewRepo(parent);
      assertDialog(dialogs[1]!, "input").onSubmit("Repo");
    }

    const notice = await waitForValue(() => notices[0], { message: "the registration refusal", timeoutMs: WAIT_MS });
    expect(notice).toContain(`coordinator id "Repo" (from repo root folder name "Repo") matches, ignoring case, the coordinator id "repo" of registered repo "${existing.name}" (${existing.path})`);
    expect((await loadRegistry()).repos).toEqual([existing]);
    expect(existsSync(target)).toBe(action === "Add");
    expect(existsSync(join(target, ".git"))).toBe(false);
  });
});

describe("handleSend — attachment staging + acceptance-gated draft", () => {
  const okResult = { ok: true, exitCode: 0, stdout: "", stderr: "" };
  const failResult = { ok: false, exitCode: 1, stdout: "", stderr: "cannot stage attachment /tmp/missing.png" };

  afterEach(() => {
    resetStagedSenderForTests();
  });

  test("point-to-point: a failed send keeps the dialog open and preserves the draft", async () => {
    setStagedSenderForTests(async () => failResult);
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });
    let closeCalls = 0;
    ctx.closeDialog = () => { closeCalls++; };
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("look at /tmp/missing.png");
    await flushActions();
    expect(closeCalls).toBe(0); // draft/dialog preserved on failure
    expect(notices.some((n) => n.includes("Send failed"))).toBe(true);
  });

  test("point-to-point: a successful send closes the dialog", async () => {
    setStagedSenderForTests(async () => okResult);
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });
    let closeCalls = 0;
    ctx.closeDialog = () => { closeCalls++; };
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("hello");
    await flushActions();
    expect(closeCalls).toBe(1); // close/clear only on acceptance
    expect(notices.some((n) => n.includes("Sent to agent-1"))).toBe(true);
  });

  test("point-to-point: forwards the destination repo as attachmentBaseDir", async () => {
    const seen: StagedSendOptions[] = [];
    setStagedSenderForTests(async (_agent, _message, o) => { if (o) seen.push(o); return okResult; });
    const agent = makeAgent({ id: "agent-1", repoPath: "/repos/one" });
    const { ctx, dialogs, flushActions } = makeMockCtx({ agent });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("hi");
    await flushActions();
    expect(seen[0]?.attachmentBaseDir).toBe("/repos/one");
  });

  test("point-to-point: a duplicate submit while in flight is ignored", async () => {
    let calls = 0;
    let resolve!: (r: typeof okResult) => void;
    const pending = new Promise<typeof okResult>((r) => { resolve = r; });
    setStagedSenderForTests(async () => { calls++; return pending; });
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, flushActions } = makeMockCtx({ agent });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("hi"); // first submit → in flight
    d.onSubmit("hi"); // second submit → guarded
    expect(calls).toBe(1);
    resolve(okResult);
    await flushActions();
  });

  test("send-all: a retry after partial failure resends only the not-yet-accepted agents", async () => {
    const attempts = new Map<string, number>();
    const sends: string[] = [];
    setStagedSenderForTests(async (agent) => {
      const n = (attempts.get(agent.id) ?? 0) + 1;
      attempts.set(agent.id, n);
      sends.push(agent.id);
      // agent-2 fails only on its first attempt, succeeds on retry.
      const ok = !(agent.id === "agent-2" && n === 1);
      return ok ? okResult : failResult;
    });
    const a1 = makeAgent({ id: "agent-1" });
    const a2 = makeAgent({ id: "agent-2" });
    const flatList: FlatEntry[] = [makeFlatAgent(a1), makeFlatAgent(a2)];
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: a1, flatList });
    let closeCalls = 0;
    ctx.closeDialog = () => { closeCalls++; };
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.target!.choice = "all";
    d.onSubmit("broadcast"); // round 1: agent-1 accepts, agent-2 fails
    await flushActions();
    expect(closeCalls).toBe(0); // partial failure → dialog stays open
    d.onSubmit("broadcast"); // round 2 (retry): only agent-2 is resent
    await flushActions();
    expect(closeCalls).toBe(1); // every recipient accepted → closed
    // agent-1 accepted in round 1 is never resent; agent-2 retried (fail then ok).
    expect(sends).toEqual(["agent-1", "agent-2", "agent-2"]);
    expect(notices.some((n) => n.includes("Sent to 2 agents"))).toBe(true);
  });

  test("team: a retry after partial failure passes the accepted ids as skipRecipientIds", async () => {
    const teamOpts: Array<StagedTeamSendOptions | undefined> = [];
    let round = 0;
    const teamSend: ActionCtx["teamSend"] = async (_teamName, _members, _message, o) => {
      round++;
      teamOpts.push(o);
      if (round === 1) {
        // Partial failure: agent-a accepted, overall not-ok so the draft stays.
        return { ok: false, exitCode: 1, stdout: "", stderr: "1 failed", acceptedRecipientIds: ["agent-a"] };
      }
      return { ok: true, exitCode: 0, stdout: "sent", stderr: "", acceptedRecipientIds: ["agent-a", "agent-b"] };
    };
    const { ctx, dialogs, flushActions } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "team", teamName: "backend" },
      teamSend,
    });
    let closeCalls = 0;
    ctx.closeDialog = () => { closeCalls++; };
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("standup"); // round 1: partial failure
    await flushActions();
    expect(closeCalls).toBe(0);
    expect(teamOpts[0]?.stageAttachments).toBe(true);
    expect(teamOpts[0]?.skipRecipientIds).toBeUndefined();
    d.onSubmit("standup"); // round 2: retry the same draft
    await flushActions();
    expect(teamOpts[1]?.skipRecipientIds).toEqual(["agent-a"]);
    expect(closeCalls).toBe(1);
  });

  test("send-all: editing the draft after a partial failure resends the new text to everyone", async () => {
    const sends: Array<{ id: string; message: string }> = [];
    setStagedSenderForTests(async (agent, message) => {
      sends.push({ id: agent.id, message });
      // agent-2 fails on the FIRST message only.
      const ok = !(agent.id === "agent-2" && message === "msg1");
      return ok ? okResult : failResult;
    });
    const a1 = makeAgent({ id: "agent-1" });
    const a2 = makeAgent({ id: "agent-2" });
    const flatList: FlatEntry[] = [makeFlatAgent(a1), makeFlatAgent(a2)];
    const { ctx, dialogs, flushActions } = makeMockCtx({ agent: a1, flatList });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.target!.choice = "all";
    d.onSubmit("msg1"); // round 1: agent-1 accepts, agent-2 fails
    await flushActions();
    d.onSubmit("msg2"); // EDITED draft → a new message goes to EVERYONE
    await flushActions();
    // agent-1 accepted "msg1" but STILL receives the edited "msg2" — the accepted
    // set is scoped to the exact message, not carried across an edit.
    expect(sends).toEqual([
      { id: "agent-1", message: "msg1" },
      { id: "agent-2", message: "msg1" },
      { id: "agent-1", message: "msg2" },
      { id: "agent-2", message: "msg2" },
    ]);
  });

  test("team: editing the draft after a partial failure clears skipRecipientIds", async () => {
    const teamOpts: Array<StagedTeamSendOptions | undefined> = [];
    const messages: string[] = [];
    let round = 0;
    const teamSend: ActionCtx["teamSend"] = async (_teamName, _members, message, o) => {
      round++;
      teamOpts.push(o);
      messages.push(message);
      if (round === 1) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "1 failed", acceptedRecipientIds: ["agent-a"] };
      }
      return { ok: true, exitCode: 0, stdout: "sent", stderr: "", acceptedRecipientIds: ["agent-a", "agent-b"] };
    };
    const { ctx, dialogs, flushActions } = makeMockCtx({
      sidebarMode: "teams",
      activeSelectionSource: "teams",
      teamsSelection: { kind: "team", teamName: "backend" },
      teamSend,
    });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("msg1"); // round 1: partial failure, accepts agent-a
    await flushActions();
    d.onSubmit("msg2"); // EDITED draft
    await flushActions();
    expect(messages).toEqual(["msg1", "msg2"]);
    expect(teamOpts[0]?.skipRecipientIds).toBeUndefined();
    // The edit reset the accepted set — the new message is NOT skipping agent-a.
    expect(teamOpts[1]?.skipRecipientIds).toBeUndefined();
  });

  test("cancelling with an empty draft sends nothing (no attachment copied)", async () => {
    let calls = 0;
    setStagedSenderForTests(async () => { calls++; return okResult; });
    const agent = makeAgent({ id: "agent-1" });
    const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });
    handleSend(ctx);
    const d = assertDialog(dialogs[0]!, "textarea");
    d.onSubmit("   "); // whitespace-only → cancel, never invokes the sender
    await flushActions();
    expect(calls).toBe(0);
    expect(notices).toContain("Send cancelled");
  });

  test("shows checkbox dialog when message contains file paths; checked paths are copied to /tmp and swapped", async () => {
    const testDir = join(process.cwd(), `.test-aa-send-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    const file1 = join(testDir, "test1.txt");
    const file2 = join(testDir, "test2.txt");
    await Bun.write(file1, "content 1");
    await Bun.write(file2, "content 2");

    const restoreTemp = useAttachmentTemp(testDir);
    try {
      const sentMessages: string[] = [];
      setStagedSenderForTests(async (_agent, message) => {
        sentMessages.push(message);
        return okResult;
      });
      const agent = makeAgent({ id: "agent-1", repoPath: testDir });
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });

      handleSend(ctx);
      const textDialog = assertDialog(dialogs[0]!, "textarea");
      textDialog.onSubmit(`Here is ${file1} and ${file2}`);
      // The candidate paths are checked asynchronously before the picker opens.
      await waitFor(() => dialogs.length >= 2, { message: "the attachment picker", timeoutMs: WAIT_MS });

      expect(dialogs.length).toBe(2);
      const picker = assertDialog(dialogs[1]!, "multi-select");
      expect(picker.prompt).toBe("Copy paths to /tmp:");
      expect(picker.items).toEqual([file1, file2]);
      expect(picker.checked).toEqual([false, false]);

      picker.onSubmit([0]);
      await flushActions();

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0]!;
      expect(sent).toContain(testDir + "/itsybitsy-attachments-");
      expect(sent).not.toContain(file1);
      expect(sent).toContain(file2);
      expect(notices).toContain("Sent to agent-1");
    } finally {
      restoreTemp();
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test("reports attachment copy failures through the context notice method", async () => {
    const testDir = await mkdtemp(join(process.cwd(), ".test-aa-send-"));
    const file = join(testDir, "test.txt");
    await Bun.write(file, "hello");

    try {
      let sends = 0;
      setStagedSenderForTests(async () => {
        sends++;
        return okResult;
      });
      const agent = makeAgent({ id: "agent-1", repoPath: testDir });
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });
      handleSend(ctx);
      assertDialog(dialogs[0]!, "textarea").onSubmit(`See ${file}`);
      await waitFor(() => dialogs.length === 2, {
        message: "attachment picker to open",
        timeoutMs: WAIT_MS,
      });

      // The file can disappear between discovery and confirmation.
      await rm(file);
      await assertDialog(dialogs[1]!, "multi-select").onSubmit([0]);
      await flushActions();

      expect(sends).toBe(0);
      expect(notices.some((notice) => notice.startsWith("Failed to copy attachments:"))).toBe(true);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test("filters out nonexistent paths and /tmp paths from the checkbox list", async () => {
    const testDir = join(process.cwd(), `.test-aa-send-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    const existingFile = join(testDir, "exists.txt");
    await Bun.write(existingFile, "exists");

    try {
      const sentMessages: string[] = [];
      setStagedSenderForTests(async (_agent, message) => {
        sentMessages.push(message);
        return okResult;
      });
      const agent = makeAgent({ id: "agent-1", repoPath: testDir });
      const { ctx, dialogs, flushActions } = makeMockCtx({ agent });

      handleSend(ctx);
      const textDialog = assertDialog(dialogs[0]!, "textarea");
      textDialog.onSubmit(`Check ${existingFile}, /tmp/some_temp.png, and /nonexistent/fake.png`);
      // The candidate paths are checked asynchronously before the picker opens.
      await waitFor(() => dialogs.length >= 2, { message: "the attachment picker", timeoutMs: WAIT_MS });

      expect(dialogs.length).toBe(2);
      const picker = assertDialog(dialogs[1]!, "multi-select");
      expect(picker.items).toEqual([existingFile]);

      picker.onSubmit([]);
      await flushActions();

      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toBe(`Check ${existingFile}, /tmp/some_temp.png, and /nonexistent/fake.png`);
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });

  test("cancelling the checkbox dialog cancels the send", async () => {
    const testDir = join(process.cwd(), `.test-aa-send-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
    const file = join(testDir, "test.txt");
    await Bun.write(file, "hello");

    try {
      let sends = 0;
      setStagedSenderForTests(async () => {
        sends++;
        return okResult;
      });
      const agent = makeAgent({ id: "agent-1", repoPath: testDir });
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent });

      handleSend(ctx);
      const textDialog = assertDialog(dialogs[0]!, "textarea");
      textDialog.onSubmit(`See ${file}`);
      // The candidate paths are checked asynchronously before the picker opens.
      await waitFor(() => dialogs.length >= 2, { message: "the attachment picker", timeoutMs: WAIT_MS });

      const picker = assertDialog(dialogs[1]!, "multi-select");
      picker.onCancel?.();
      await flushActions();

      expect(sends).toBe(0);
      expect(notices).toContain("Send cancelled");
    } finally {
      await rm(testDir, { recursive: true, force: true });
    }
  });
});

// Plan Phase 12: the `s` dialog's `To:` field sends to all, local or remote
// agents through the fan-out (send-fanout.ts). Local recipients go through the
// staged sender; remote ones through a scripted peerService.sendRemoteMessage.
describe("handleSend — the To: field's fan-out (plan Phase 12)", () => {
  const okResult = { ok: true, exitCode: 0, stdout: "", stderr: "" };
  const failResult = { ok: false, exitCode: 1, stdout: "", stderr: "queue refused" };
  const PEER_B = "0b".repeat(32);
  const PEER_C = "0c".repeat(32);
  const PEER_D = "0d".repeat(32);
  type RemoteAgentRow = Extract<RemoteEntry, { kind: "remote-agent" }>;

  afterEach(() => {
    resetStagedSenderForTests();
  });

  function row(peerId: string, peerName: string, id: string, opts: { repo?: string; state?: string; linkStatus?: "connected" | "offline" } = {}): RemoteAgentRow {
    const repo = opts.repo ?? "itsybitsy";
    return {
      kind: "remote-agent", peerId, peerName, connector: "", linkStatus: opts.linkStatus ?? "connected", orphaned: false,
      remote: { id, nickname: null, repoName: repo, repoRegistryName: repo, repoPath: `/remote/${repo}`, state: opts.state ?? "running",
        agentType: "worker", manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const },
    };
  }

  interface PeerCall { peerId: string; header: SendHeader; transfer: OutgoingTransfer | undefined }

  /** A peer service whose sends `reply` answers (accepted by default), recording each call. */
  function fakePeers(ctx: ActionCtx, reply: (call: PeerCall) => Promise<string> = async ({ header }) => header.id) {
    const calls: PeerCall[] = [];
    const service = {
      remoteStartDenial: null as string | null,
      sendRemoteMessage: (peerId: string, header: SendHeader, _source?: string, transfer?: OutgoingTransfer) => {
        const call = { peerId, header, transfer };
        calls.push(call);
        return reply(call);
      },
    };
    ctx.peerService = service as unknown as PeersDialogService;
    return { service, calls };
  }

  /** Where the local sends went: `<repo>/<id>` each. */
  function recordLocal(fail: (agent: Agent, message: string) => boolean = () => false) {
    const sent: { to: string; message: string }[] = [];
    setStagedSenderForTests(async (agent, message) => {
      sent.push({ to: `${agent.repoName}/${agent.id}`, message });
      return fail(agent, message) ? failResult : okResult;
    });
    return sent;
  }

  /** Open the `s` dialog on the selection, pick `choice` and submit `text`. */
  function submitTo(m: ReturnType<typeof makeMockCtx>, choice: "agent" | "all" | "local" | "remote", text: string) {
    handleSend(m.ctx);
    const d = assertDialog(m.dialogs.at(-1)!, "textarea");
    d.target!.choice = choice;
    d.onSubmit(text);
    return d;
  }

  const remoteLabel = (c: PeerCall) => `${c.peerId.slice(0, 2)}/${c.header.target.kind === "agent" ? c.header.target.agent : "@system"}`;

  test("each choice, from a local and from a remote row, reaches its set, rows hidden by V and Favorites included", async () => {
    const mine = makeAgent({ id: "mine", repoPath: "/repos/alpha", repoName: "alpha" });
    const other = makeAgent({ id: "other", repoPath: "/repos/beta", repoName: "beta" });
    const old = makeAgent({ id: "old", repoPath: "/repos/alpha", repoName: "alpha", archived: true });
    const rows = [row(PEER_B, "Laptop B", "theirs"), row(PEER_B, "Laptop B", "done", { state: "stopped" }),
      row(PEER_C, "Laptop C", "away", { linkStatus: "offline" }), row(PEER_B, "Laptop B", "elsewhere", { repo: "other-repo" })];
    const expected = {
      all: { local: ["alpha/mine", "beta/other"], remote: ["0b/theirs", "0b/elsewhere"], notice: "Sent to 4 agents (2 local, 2 remote)" },
      local: { local: ["alpha/mine", "beta/other"], remote: [], notice: "Sent to 2 agents (2 local, 0 remote)" },
      remote: { local: [], remote: ["0b/theirs", "0b/elsewhere"], notice: "Sent to 2 agents (0 local, 2 remote)" },
    };
    for (const from of ["local", "remote"] as const) {
      for (const choice of ["agent", "all", "local", "remote"] as const) {
        const local = recordLocal();
        // Recipients come from the unfiltered lists (flatList, remoteAgentRows):
        // ActionCtx exposes no list that V or Favorites narrows.
        const m = makeMockCtx({ agent: mine, flatList: [mine, other, old].map((a) => makeFlatAgent(a)), remoteRows: rows });
        if (from === "remote") m.ctx.remoteSelection = rows[0]!;
        const single: string[] = [];
        m.ctx.submitRemoteMessage = async (remote) => { single.push(remote.kind === "remote-agent" ? remote.remote.id : "?"); return true; };
        const peers = fakePeers(m.ctx);
        submitTo(m, choice, "hello");
        await m.flushActions();
        const where = `${choice} from a ${from} row`;
        if (choice === "agent") {
          // This agent: today's single-target send.
          expect({ where, local: local.map((s) => s.to), single, fanOuts: m.fanOuts.length })
            .toEqual({ where, local: from === "local" ? ["alpha/mine"] : [], single: from === "remote" ? ["theirs"] : [], fanOuts: 0 });
          continue;
        }
        expect({ where, local: local.map((s) => s.to), remote: peers.calls.map(remoteLabel), notice: m.notices.at(-1) })
          .toEqual({ where, ...expected[choice] });
        expect(single).toEqual([]);
        // One pending entry for a fan-out with remote recipients; the dialog closed on success.
        expect(m.fanOuts.length).toBe(expected[choice].remote.length ? 1 : 0);
        expect(m.ctx.dialog).toBeNull();
      }
    }
  });

  test("the same bare id in two repos, on two peers and on a peer named like this machine: distinct recipients, and a retry resends only the failed ones", async () => {
    const dupAlpha = makeAgent({ id: "dup", repoPath: "/repos/alpha", repoName: "alpha" });
    const dupBeta = makeAgent({ id: "dup", repoPath: "/repos/beta", repoName: "beta" });
    const rows = [row(PEER_B, "Laptop B", "dup"), row(PEER_C, "Laptop C", "dup"), row(PEER_D, "studio", "dup")];
    let round = 1;
    const local = recordLocal((agent) => round === 1 && agent.repoName === "beta");
    const m = makeMockCtx({ agent: dupAlpha, flatList: [makeFlatAgent(dupAlpha), makeFlatAgent(dupBeta)], remoteRows: rows });
    const peers = fakePeers(m.ctx, async ({ peerId, header }) => {
      if (round === 1 && peerId === PEER_C) throw new PeerErrorReply("agent not found");
      return header.id;
    });
    const d = submitTo(m, "all", "hi");
    await m.flushActions();
    expect(local.map((s) => s.to)).toEqual(["alpha/dup", "beta/dup"]);
    expect(peers.calls.map((c) => c.peerId)).toEqual([PEER_B, PEER_C, PEER_D]);
    expect(m.notices.at(-1)).toBe("Sent to 3 agents (1 local, 2 remote), 2 failed");
    // A failed recipient brings the dialog back with its draft and choice.
    expect(m.ctx.dialog).toBe(d);
    expect(d.target!.choice).toBe("all");

    round = 2;
    d.onSubmit("hi");
    await m.flushActions();
    expect(local.map((s) => s.to)).toEqual(["alpha/dup", "beta/dup", "beta/dup"]);
    expect(peers.calls.map((c) => c.peerId)).toEqual([PEER_B, PEER_C, PEER_D, PEER_C]);
    expect(m.notices.at(-1)).toBe("Sent to 5 agents (2 local, 3 remote)");
    expect(m.ctx.dialog).toBeNull();
  });

  test("a choice with nobody to send to sends nothing, says so and closes the dialog", async () => {
    for (const choice of ["all", "local", "remote"] as const) {
      const local = recordLocal();
      const archived = makeAgent({ id: "old", archived: true });
      const m = makeMockCtx({ agent: makeAgent({ id: "mine" }), flatList: [makeFlatAgent(archived)],
        remoteRows: [row(PEER_B, "Laptop B", "done", { state: "stopped" })] });
      const peers = fakePeers(m.ctx);
      submitTo(m, choice, "hello");
      await m.flushActions();
      expect({ choice, sends: local.length + peers.calls.length, notice: m.notices.at(-1), dialog: m.ctx.dialog })
        .toEqual({ choice, sends: 0, notice: choice === "remote" ? "No remote agents to send to" : "No active agents to send to", dialog: null });
    }
  });

  test("under the startup caller's denial, All and Remote are refused before any path dialog or send, while Local still works", async () => {
    const dir = await mkdtemp(join(process.cwd(), ".test-aa-fanout-"));
    const restoreTemp = useAttachmentTemp(dir);
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      const local = recordLocal();
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
      const peers = fakePeers(m.ctx);
      peers.service.remoteStartDenial = "Remote starts need a person at the keyboard";
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      for (const choice of ["all", "remote"] as const) {
        d.target!.choice = choice;
        d.onSubmit(`See ${file}`);
        await m.flushActions();
        expect(m.notices.at(-1)).toBe(remoteSendDenial("Remote starts need a person at the keyboard"));
        expect(m.dialogs.length).toBe(1);
        expect(m.ctx.dialog).toBe(d);
        expect(d.inFlight).toBe(false);
      }
      expect(local.length + peers.calls.length).toBe(0);

      d.target!.choice = "local";
      d.onSubmit(`See ${file}`);
      const picker = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the path dialog", timeoutMs: WAIT_MS }), "multi-select");
      expect(picker.prompt).toBe("Copy paths to /tmp:");
      await picker.onSubmit([0]);
      await m.flushActions();
      expect(local.map((s) => s.to)).toEqual(["test/mine"]);
      expect(local[0]!.message).toContain(join(dir, "itsybitsy-attachments-"));
      expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote)");
      expect(m.ctx.dialog).toBeNull();
    } finally {
      restoreTemp();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the outcomes together: the dialog comes back, a retry resends only the failed one, an edited draft goes to everyone", async () => {
    const mine = makeAgent({ id: "mine" });
    const local = recordLocal();
    const refused = row(PEER_B, "Laptop B", "refused");
    const lost = row(PEER_C, "Laptop C", "lost");
    const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [refused, lost] });
    let refuse = true;
    const peers = fakePeers(m.ctx, async ({ header, transfer }) => {
      const target = header.target.kind === "agent" ? header.target.agent : "";
      if (target === "refused" && refuse) throw new PeerErrorReply("agent not found");
      if (target === "lost") {
        // The acknowledgement is lost after FIN.
        transfer?.onSent?.();
        throw new Error(SEND_UNKNOWN);
      }
      return header.id;
    });
    const d = submitTo(m, "all", "ship it");
    await m.flushActions();
    expect(local.length).toBe(1);
    expect(peers.calls.map(remoteLabel)).toEqual(["0b/refused", "0c/lost"]);
    expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote), 1 failed, 1 unknown — check Laptop C/itsybitsy/lost…");
    expect(m.ctx.dialog).toBe(d);

    // The same draft: only the failed one, never the unknown one; it fails again.
    d.onSubmit("ship it");
    await m.flushActions();
    expect(local.length).toBe(1);
    expect(peers.calls.map(remoteLabel)).toEqual(["0b/refused", "0c/lost", "0b/refused"]);
    expect(m.ctx.dialog).toBe(d);

    // An edited draft goes to everyone.
    refuse = false;
    d.onSubmit("ship it now");
    await m.flushActions();
    expect(local.map((s) => s.message)).toEqual(["ship it", "ship it now"]);
    expect(peers.calls.map(remoteLabel)).toEqual(["0b/refused", "0c/lost", "0b/refused", "0b/refused", "0c/lost"]);
    // Each remote recipient got a header of its own.
    expect(new Set(peers.calls.map((c) => c.header.id)).size).toBe(5);
    expect(m.notices.at(-1)).toBe("Sent to 2 agents (1 local, 1 remote), 1 unknown — check Laptop C/itsybitsy/lost…");
    expect(m.ctx.dialog).toBeNull();
  });

  test("a Send that finds every recipient in the ledger sends nothing and closes the dialog", async () => {
    const mine = makeAgent({ id: "mine" });
    const local = recordLocal();
    const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_C, "Laptop C", "lost")] });
    const peers = fakePeers(m.ctx, async () => { throw new Error(SEND_UNKNOWN); });
    const d = submitTo(m, "all", "once");
    await m.flushActions();
    // Unknown is not failed: the dialog does not come back on its own.
    expect(m.ctx.dialog).toBeNull();
    m.ctx.showDialog(d);
    d.onSubmit("once");
    await m.flushActions();
    expect(local.length + peers.calls.length).toBe(2);
    expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote), 1 unknown — check Laptop C/itsybitsy/lost…");
    expect(m.ctx.dialog).toBeNull();
  });

  test("a local-only fan-out keeps the dialog frozen, the To: field included, and Esc there cancels its remainder", async () => {
    const agents = ["one", "two", "three"].map((id) => makeAgent({ id }));
    const first = Promise.withResolvers<typeof okResult>();
    const sent: string[] = [];
    setStagedSenderForTests(async (agent) => {
      sent.push(agent.id);
      return agent.id === "one" ? first.promise : okResult;
    });
    const m = makeMockCtx({ agent: agents[0]!, flatList: agents.map((a) => makeFlatAgent(a)) });
    const d = submitTo(m, "local", "hold on");
    await waitFor(() => sent.length === 1, { message: "the first local send", timeoutMs: WAIT_MS });
    expect(d.inFlight).toBe(true);
    expect(m.fanOuts.length).toBe(0);
    const dialogCtx: DialogCtx = { _dialog: d, repos: [], tui: null, closeDialog: () => {} };
    // Ctrl-A, Tab and Enter do nothing while it is in flight.
    for (const key of ["\x01", "\t", "\r"]) handleDialogInput(dialogCtx, key);
    expect(d.target!.choice).toBe("local");
    expect(d.onCancelInFlight).toBeFunction();
    handleDialogInput(dialogCtx, "\x1b");
    // Nothing left to cancel: the dialog's `Esc: cancel` hint goes.
    expect(d.onCancelInFlight).toBeUndefined();
    first.resolve(okResult);
    await m.flushActions();
    expect(sent).toEqual(["one"]);
    expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote), 2 cancelled");
    // Cancelled recipients keep the dialog, unfrozen, with its choice.
    expect(m.ctx.dialog).toBe(d);
    expect(d.inFlight).toBe(false);
    expect(d.target!.choice).toBe("local");
    d.onSubmit("hold on");
    await m.flushActions();
    expect(sent).toEqual(["one", "two", "three"]);
    expect(m.ctx.dialog).toBeNull();
  });

  test("every Send registers its fan-out at once, for shutdown; only one with remote recipients shows, once its search ends", async () => {
    const mine = makeAgent({ id: "mine" });
    recordLocal();
    const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
    fakePeers(m.ctx);
    submitTo(m, "local", "hello");
    // Registered on Send, before the attachment search; a local-only one never shows.
    expect(m.tracked.map((f) => f.visible)).toEqual([false]);
    await m.flushActions();
    await m.tracked[0]!.done;
    expect(m.tracked.map((f) => f.visible)).toEqual([false]);

    submitTo(m, "all", "hello");
    expect(m.tracked.map((f) => f.visible)).toEqual([false, false]);
    await m.flushActions();
    await m.tracked[1]!.done;
    expect(m.tracked.map((f) => f.visible)).toEqual([false, true]);
    expect(m.notices.at(-1)).toBe("Sent to 2 agents (1 local, 1 remote)");
  });

  test("Esc in the frozen dialog while a fan-out with remote recipients looks for attachments sends to nobody and keeps the draft", async () => {
    const mine = makeAgent({ id: "mine" });
    const local = recordLocal();
    const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
    const peers = fakePeers(m.ctx);
    const search = Promise.withResolvers<Awaited<ReturnType<typeof dashboardAttachments.peerAttachmentCandidates>>>();
    const held = spyOn(dashboardAttachments, "peerAttachmentCandidates").mockImplementation(() => search.promise);
    try {
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      typeDraft(d, "see ./notes.txt");
      d.target!.choice = "all";
      d.onSubmit(d.buffer.getText());
      await waitFor(() => held.mock.calls.length === 1, { message: "the candidate search", timeoutMs: WAIT_MS });
      expect(d.inFlight).toBe(true);
      expect(m.ctx.dialog).toBe(d);
      expect(d.onCancelInFlight).toBeFunction();
      handleDialogInput({ _dialog: d, repos: [], tui: null, closeDialog: () => {} }, "\x1b");
      expect(d.onCancelInFlight).toBeUndefined();
      search.resolve({ candidates: [], noPassthrough: false });
      await m.flushActions();
      expect(local.length + peers.calls.length).toBe(0);
      expect(m.fanOuts.length).toBe(0);
      expect(m.notices.at(-1)).toBe("Send cancelled");
      expect(m.ctx.dialog).toBe(d);
      expect(d.inFlight).toBe(false);
      expect(d.buffer.getText()).toBe("see ./notes.txt");
    } finally {
      held.mockRestore();
    }
  });

  test("a failed local fan-out behind the path dialog brings the dialog back with its draft", async () => {
    const dir = await mkdtemp(join(process.cwd(), ".test-aa-fanout-"));
    const restoreTemp = useAttachmentTemp(dir);
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      const other = makeAgent({ id: "other", repoPath: dir });
      const local = recordLocal((agent) => agent.id === "other");
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine), makeFlatAgent(other)] });
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      typeDraft(d, `See ${file}`);
      d.target!.choice = "local";
      d.onSubmit(d.buffer.getText());
      const picker = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the path dialog", timeoutMs: WAIT_MS }), "multi-select");
      // Cancel: nobody gets it, and the dialog is back with its draft.
      picker.onCancel!();
      await m.flushActions();
      expect(local.length).toBe(0);
      expect(m.notices.at(-1)).toBe("Send cancelled");
      expect(m.ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe(`See ${file}`);

      d.onSubmit(d.buffer.getText());
      const again = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the path dialog", timeoutMs: WAIT_MS }), "multi-select");
      await again.onSubmit([0]);
      await m.flushActions();
      expect(local.map((s) => s.to)).toEqual(["test/mine", "test/other"]);
      expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote), 1 failed");
      expect(m.ctx.dialog).toBe(d);
      expect(d.inFlight).toBe(false);
    } finally {
      restoreTemp();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a single local send behind the path dialog: a cancel or a failure brings the dialog back with its draft", async () => {
    const dir = await mkdtemp(join(process.cwd(), ".test-aa-fanout-"));
    const restoreTemp = useAttachmentTemp(dir);
    try {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      let fail = true;
      const local = recordLocal(() => fail);
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)] });
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      typeDraft(d, `See ${file}`);
      const picker = async () => assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the path dialog", timeoutMs: WAIT_MS }), "multi-select");

      d.onSubmit(d.buffer.getText());
      (await picker()).onCancel!();
      await m.flushActions();
      expect(local.length).toBe(0);
      expect(m.notices.at(-1)).toBe("Send cancelled");
      expect(m.ctx.dialog).toBe(d);
      expect(d.inFlight).toBe(false);

      d.onSubmit(d.buffer.getText());
      await (await picker()).onSubmit([0]);
      await m.flushActions();
      expect(local.length).toBe(1);
      expect(m.notices.at(-1)).toBe("Send failed: queue refused");
      expect(m.ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe(`See ${file}`);

      fail = false;
      d.onSubmit(d.buffer.getText());
      await (await picker()).onSubmit([0]);
      await m.flushActions();
      expect(m.notices.at(-1)).toBe("Sent to mine");
      expect(m.ctx.dialog).toBeNull();
    } finally {
      restoreTemp();
      await rm(dir, { recursive: true, force: true });
    }
  });

  function typeDraft(dialog: { buffer: { handleInput(data: string): boolean } }, draft: string) {
    for (const ch of draft) dialog.buffer.handleInput(ch);
  }

  describe("attachments", () => {
    let dir: string;
    let staging: string;
    let restoreTemp: () => void;
    let stagingSpy: ReturnType<typeof spyOn<typeof runtimeNames, "transferStagingRoot">>;
    beforeEach(async () => {
      // Outside /tmp, where the local rules offer files.
      dir = await mkdtemp(join(process.cwd(), ".test-aa-fanout-"));
      restoreTemp = useAttachmentTemp(dir);
      staging = await mkdtemp(join(tmpdir(), "aa-fanout-staging-"));
      stagingSpy = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(join(staging, "root"));
      processStartEpochSecondsCtx.set(() => 123);
    });
    afterEach(async () => {
      restoreTemp();
      stagingSpy.mockRestore();
      processStartEpochSecondsCtx.reset();
      await rm(dir, { recursive: true, force: true });
      await rm(staging, { recursive: true, force: true });
    });

    const outgoing = () => Array.fromAsync(new Bun.Glob("root/outgoing/*").scan({ cwd: staging, onlyFiles: false }));
    /** The local copy directories that exist now (the redirected /tmp/itsybitsy-attachments-XXXX). */
    const localCopies = () => readdirSync(dir).filter((name) => name.startsWith("itsybitsy-attachments-"));

    /** Open the `s` dialog, pick `choice`, send `text` and check every row of the one picker. */
    async function sendChecked(m: ReturnType<typeof makeMockCtx>, choice: "all" | "local", text: string) {
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      d.target!.choice = choice;
      d.onSubmit(text);
      const picker = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the picker", timeoutMs: WAIT_MS }), "multi-select");
      await picker.onSubmit(picker.items.map((_, i) => i));
      await m.flushActions();
    }

    test("no local recipient accepting removes the local copy after the last local send, while a remote one accepts", async () => {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const agents = ["mine", "other"].map((id) => makeAgent({ id, repoPath: dir }));
      const copiesAtSend: number[] = [];
      const local = recordLocal(() => { copiesAtSend.push(localCopies().length); return true; });
      const m = makeMockCtx({ agent: agents[0]!, flatList: agents.map((a) => makeFlatAgent(a)), remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
      const peers = fakePeers(m.ctx);
      await sendChecked(m, "all", `See ${file}`);
      expect(local.map((s) => s.to)).toEqual(["test/mine", "test/other"]);
      expect(local[0]!.message).toContain(join(dir, "itsybitsy-attachments-"));
      expect(peers.calls.length).toBe(1);
      expect(m.notices.at(-1)).toBe("Sent to 1 agents (0 local, 1 remote), 2 failed");
      // The copy was there for each local send; nothing refers to it now.
      expect(copiesAtSend).toEqual([1, 1]);
      expect(localCopies()).toEqual([]);
      expect(await outgoing()).toEqual([]);
    });

    test("a cancel as preparation ends sends to nobody and removes the local copy and the staging", async () => {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      const local = recordLocal();
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
      const peers = fakePeers(m.ctx);
      const prepare = fanoutAttachments.prepareFanOutAttachments;
      const copiesWhenCancelled: number[] = [];
      const spy = spyOn(fanoutAttachments, "prepareFanOutAttachments").mockImplementation(async (req) => {
        const prepared = await prepare(req);
        // Esc, or shutdown, once everything is staged and before the round starts.
        copiesWhenCancelled.push(localCopies().length);
        m.tracked.at(-1)!.cancel();
        return prepared;
      });
      try {
        await sendChecked(m, "all", `See ${file}`);
        expect(copiesWhenCancelled).toEqual([1]);
        expect(local.length + peers.calls.length).toBe(0);
        expect(m.notices.at(-1)).toBe("Send cancelled");
        expect(localCopies()).toEqual([]);
        expect(await outgoing()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    test("a local recipient accepting keeps the local copy its message refers to", async () => {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const agents = ["mine", "other"].map((id) => makeAgent({ id, repoPath: dir }));
      const local = recordLocal((agent) => agent.id === "other");
      const m = makeMockCtx({ agent: agents[0]!, flatList: agents.map((a) => makeFlatAgent(a)) });
      await sendChecked(m, "local", `See ${file}`);
      expect(m.notices.at(-1)).toBe("Sent to 1 agents (1 local, 0 remote), 1 failed");
      const copies = localCopies();
      expect(copies).toHaveLength(1);
      expect(local[0]!.message).toContain(join(dir, copies[0]!));
      expect(await Bun.file(join(dir, copies[0]!, "0", "notes.txt")).text()).toBe("notes");
    });

    test("cancelling the one picker sends to nobody and brings the dialog back with its draft", async () => {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "notes");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      const local = recordLocal();
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: [row(PEER_B, "Laptop B", "theirs")] });
      const peers = fakePeers(m.ctx);
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      d.target!.choice = "all";
      d.onSubmit(`See ${file}`);
      const picker = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the picker", timeoutMs: WAIT_MS }), "multi-select");
      expect(picker.prompt).toBe("Send as attachments to 1 remote agent (0 bytes):");
      expect(picker.items).toEqual([file]);
      picker.onCancel!();
      await m.flushActions();
      expect(local.length + peers.calls.length).toBe(0);
      expect(m.fanOuts.length).toBe(0);
      expect(m.notices.at(-1)).toBe("Send cancelled");
      expect(m.ctx.dialog).toBe(d);
      expect(d.inFlight).toBe(false);
    });

    test("mixed recipients: local ones get the local copy, remote ones one staging, released after the last", async () => {
      const file = join(dir, "notes.txt");
      await Bun.write(file, "12345");
      const mine = makeAgent({ id: "mine", repoPath: dir });
      const local = recordLocal();
      const rows = [row(PEER_B, "Laptop B", "b1"), row(PEER_B, "Laptop B", "b2")];
      const m = makeMockCtx({ agent: mine, flatList: [makeFlatAgent(mine)], remoteRows: rows });
      const replies: PromiseWithResolvers<string>[] = [];
      const peers = fakePeers(m.ctx, ({ transfer }) => {
        transfer?.onProgress?.(5);
        transfer?.onSent?.();
        const reply = Promise.withResolvers<string>();
        replies.push(reply);
        return reply.promise;
      });
      handleSend(m.ctx);
      const d = assertDialog(m.dialogs[0]!, "textarea");
      d.target!.choice = "all";
      d.onSubmit(`See ${file}`);
      const picker = assertDialog(await waitForValue(() => m.ctx.dialog?.type === "multi-select" ? m.ctx.dialog : undefined,
        { message: "the picker", timeoutMs: WAIT_MS }), "multi-select");
      expect(picker.promptFor!([true])).toBe("Send as attachments to 2 remote agents (10 bytes):");
      await picker.onSubmit([0]);
      await waitFor(() => peers.calls.length === 1, { message: "the first remote send", timeoutMs: WAIT_MS });
      // Pending in the header alert: the dialog closed.
      expect(m.fanOuts.length).toBe(1);
      expect(m.ctx.dialog).toBeNull();
      // The local one is done, b1 is written, and b2 waits its turn for Laptop B.
      await waitFor(() => m.fanOuts[0]!.entry(true) === "sending to 3 agents… 1/3 5 / 10 bytes  Esc: cancel",
        { message: "the entry's progress", timeoutMs: WAIT_MS });
      expect(local.length).toBe(1);
      expect(local[0]!.message).toContain(join(dir, "itsybitsy-attachments-"));
      expect(local[0]!.message).not.toContain(file);
      replies[0]!.resolve(peers.calls[0]!.header.id);
      await waitFor(() => peers.calls.length === 2, { message: "the second remote send", timeoutMs: WAIT_MS });
      const [first, second] = peers.calls as [PeerCall, PeerCall];
      expect(first.header.message).toBe(`See ${file}`);
      expect(first.header.files).toHaveLength(1);
      expect(second.header.files).toEqual(first.header.files);
      expect(second.transfer?.filesDir).toBe(first.transfer!.filesDir!);
      expect(second.header.id).not.toBe(first.header.id);
      expect(await outgoing()).toHaveLength(1);
      replies[1]!.resolve(second.header.id);
      await m.flushActions();
      expect(await outgoing()).toEqual([]);
      expect(m.notices.at(-1)).toBe("Sent to 3 agents (1 local, 2 remote)");
      expect(m.ctx.dialog).toBeNull();
    });
  });
});

describe("handleAnswerQuestion — deliver the answer before acknowledging", () => {
  afterEach(() => {
    resetStagedSenderForTests();
  });

  /** Build a repo dir; optionally seed a pending user-questions.json for q1. */
  async function makeQuestionRepo(withFile: boolean): Promise<{ repoDir: string; questionsPath: string }> {
    const repoDir = await mkdtemp(join(tmpdir(), "aa-answer-"));
    await mkdir(join(repoDir, ".itsybitsy"), { recursive: true });
    const questionsPath = join(repoDir, ".itsybitsy", "user-questions.json");
    if (withFile) {
      await Bun.write(questionsPath, JSON.stringify({
        questions: [{ id: "q1", agent: "agent-1", question: "?", status: "pending", timestamp: "2026-01-01T00:00:00Z" }],
      }));
    }
    return { repoDir, questionsPath };
  }

  function openAnswerDialog(repoDir: string) {
    const agent = makeAgent({ id: "agent-1", repoPath: repoDir });
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    const question: PendingQuestion = { id: "q1", agent: "agent-1", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending", repoPath: repoDir };
    const mock = makeMockCtx({ agent, flatList, questions: [question] });
    let closeCalls = 0;
    mock.ctx.closeDialog = () => { closeCalls++; };
    handleAnswerQuestion(mock.ctx);
    const d = assertDialog(mock.dialogs[0]!, "textarea");
    return { ...mock, d, closeCalls: () => closeCalls };
  }

  test("a staging failure keeps the draft and does NOT acknowledge the question", async () => {
    const { repoDir, questionsPath } = await makeQuestionRepo(true);
    try {
      setStagedSenderForTests(async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "cannot stage /tmp/x.png" }));
      const { d, notices, flushActions, closeCalls } = openAnswerDialog(repoDir);
      d.onSubmit("see /tmp/x.png");
      await flushActions();
      // The question must remain — acknowledging before the answer was delivered
      // would remove an UNANSWERED question permanently.
      const data = await Bun.file(questionsPath).json();
      expect(data.questions[0].status).toBe("pending");
      expect(closeCalls()).toBe(0);
      expect(notices.some((n) => n.includes("Send failed"))).toBe(true);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("a successful answer delivers, then acknowledges, then closes", async () => {
    const { repoDir, questionsPath } = await makeQuestionRepo(true);
    try {
      let sends = 0;
      setStagedSenderForTests(async () => { sends++; return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
      const { d, notices, flushActions, closeCalls } = openAnswerDialog(repoDir);
      d.onSubmit("the answer");
      await flushActions();
      const data = await Bun.file(questionsPath).json();
      expect(data.questions[0].status).toBe("acknowledged");
      expect(sends).toBe(1);
      expect(closeCalls()).toBe(1);
      expect(notices.some((n) => n.includes("Answered"))).toBe(true);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("with one agent id in two repos, g, A and Enter act on the asking repo's agent (SPEC §17.1)", async () => {
    const base = await mkdtemp(join(tmpdir(), "aa-twin-q-"));
    try {
      const twins: Agent[] = [];
      const questions: PendingQuestion[] = [];
      for (const repo of ["alpha", "beta"]) {
        const repoPath = join(base, repo);
        await mkdir(join(repoPath, ".itsybitsy"), { recursive: true });
        const q = { id: `q-${repo}`, agent: "dup", question: `${repo}?`, timestamp: "2026-01-01T00:00:00Z", status: "pending" as const };
        await Bun.write(join(repoPath, ".itsybitsy", "user-questions.json"), JSON.stringify({ questions: [q] }));
        questions.push({ ...q, repoPath });
        twins.push(makeAgent({ id: "dup", repoPath, repoName: repo }));
      }
      const [alpha, beta] = twins as [Agent, Agent];
      const status = async (repo: string) =>
        (await Bun.file(join(base, repo, ".itsybitsy", "user-questions.json")).json()).questions[0].status;
      const { ctx, dialogs, flushActions } = makeMockCtx({ flatList: [makeFlatAgent(alpha), makeFlatAgent(beta)], questions });

      // g on beta's question selects beta's agent, not the first "dup".
      ctx.rightPane.questionsSelectedIndex = 1;
      const selected: Agent[] = [];
      ctx.agentTree.selectAgent = (agent) => { selected.push(agent); return true; };
      handleGoToQuestionAgent(ctx);
      expect(selected).toEqual([beta]);

      // A acknowledges it in beta's repo only.
      handleAcknowledgeQuestion(ctx);
      await flushActions();
      expect(await status("beta")).toBe("acknowledged");
      expect(await status("alpha")).toBe("pending");

      // Enter on beta's question (re-opened) answers beta's agent: beta is the
      // second "dup" row, so a bare-id lookup would answer alpha.
      await Bun.write(join(base, "beta", ".itsybitsy", "user-questions.json"),
        JSON.stringify({ questions: [{ ...questions[1]!, repoPath: undefined }] }));
      const sentTo: Agent[] = [];
      setStagedSenderForTests(async (agent) => { sentTo.push(agent); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
      ctx.rightPane.questionsSelectedIndex = 1;
      handleAnswerQuestion(ctx);
      assertDialog(dialogs.at(-1)!, "textarea").onSubmit("yes");
      await flushActions();
      expect(sentTo).toEqual([beta]);
      expect(await status("beta")).toBe("acknowledged");
      expect(await status("alpha")).toBe("pending");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("if acknowledge fails after a delivered answer, a retry re-acks without resending", async () => {
    // No questions file → acknowledgeQuestion fails, but the answer still sends.
    const { repoDir } = await makeQuestionRepo(false);
    try {
      let sends = 0;
      setStagedSenderForTests(async () => { sends++; return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
      const { d, notices, flushActions, closeCalls } = openAnswerDialog(repoDir);
      d.onSubmit("the answer");
      await flushActions();
      expect(sends).toBe(1);
      expect(closeCalls()).toBe(0); // ack failed → dialog stays open
      expect(notices.some((n) => n.includes("acknowledge failed"))).toBe(true);
      // Retry the same draft: the answer was already accepted, so it must NOT be
      // resent — only the acknowledge is retried.
      d.onSubmit("the answer");
      await flushActions();
      expect(sends).toBe(1);
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});

// Plan Phase 5 (docs/plans/local-remote-agent-sharing-plan.md): one send
// dialog and one answer flow serve local and remote targets. Each test drives
// the shared flow through a local endpoint (the staged sender, the repo's
// user-questions.json) and a remote one (a scripted ctx.submitRemoteMessage
// and ctx.acknowledgePeerQuestion), as the dashboard wires them.
describe("shared send dialog and answer flow, local and remote (plan Phase 5)", () => {
  const okResult = { ok: true, exitCode: 0, stdout: "", stderr: "" };
  const failResult = { ok: false, exitCode: 1, stdout: "", stderr: "cannot stage attachment /tmp/missing.png" };

  afterEach(() => {
    resetStagedSenderForTests();
  });

  function remoteRow(id = "worker-abc"): Extract<RemoteEntry, { kind: "remote-agent" }> {
    return {
      kind: "remote-agent", peerId: "peer-b", peerName: "Laptop B", connector: "", linkStatus: "connected", orphaned: false,
      remote: {
        id, nickname: null, repoName: "itsybitsy", repoRegistryName: "itsybitsy", repoPath: "/remote/itsybitsy", state: "running",
        agentType: "worker", manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const,
      },
    };
  }

  /** One call of the scripted remote send: settle it, or abort it through its controller. */
  interface RemoteCall {
    remote: RemoteMessageEntry;
    text: string;
    controller: AbortController;
    hooks: RemoteSendHooks;
    settle(accepted: boolean): void;
  }

  /** Replace ctx.submitRemoteMessage with one the test settles; an abort fails it, as the dashboard's does. */
  function scriptRemoteSends(ctx: ActionCtx): RemoteCall[] {
    const calls: RemoteCall[] = [];
    ctx.submitRemoteMessage = (remote, text, controller = new AbortController(), hooks = {}) => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      controller.signal.addEventListener("abort", () => resolve(false));
      calls.push({ remote, text, controller, hooks, settle: resolve });
      return promise;
    };
    return calls;
  }

  function typeDraft(dialog: { buffer: { handleInput(data: string): boolean } }, draft: string) {
    for (const ch of draft) dialog.buffer.handleInput(ch);
  }

  const helpDialog = (): NonNullable<DialogState> => ({ type: "help", lines: ["help"] });

  describe("the send dialog", () => {
    test("each single-target dialog has its title and only its own optional parts", () => {
      const agent = makeAgent({ id: "agent-1" });
      const local = makeMockCtx({ agent });
      handleSend(local.ctx);
      const toAgent = assertDialog(local.dialogs[0]!, "textarea");
      expect(toAgent.prompt).toBe("Send message to agent-1:");
      expect(toAgent.target).toEqual(newSendTargetField());
      expect(toAgent.onSendEsc).toBeFunction();

      const coordinator = makeMockCtx({ repoHeader: "repo" });
      coordinator.ctx.rightPane.repoCoordinatorAgent = makeAgent({ id: "coord-1", state: "running" });
      handleSend(coordinator.ctx);
      const toCoordinator = assertDialog(coordinator.dialogs[0]!, "textarea");
      expect(toCoordinator.prompt).toBe("Send message to coord-1 (coordinator):");
      expect(toCoordinator.target).toBeUndefined();
      expect(toCoordinator.onSendEsc).toBeFunction();

      const remote = makeMockCtx();
      remote.ctx.remoteSelection = remoteRow();
      handleSend(remote.ctx);
      const toRemote = assertDialog(remote.dialogs[0]!, "textarea");
      expect(toRemote.prompt).toBe("Send message to Laptop B/worker-abc:");
      // Plan Phase 12: a remote agent's dialog has the `To:` field too; a peer coordinator's does not.
      expect(toRemote.target).toEqual(newSendTargetField());
      // [Send Esc] reaches a remote agent through its machine (SPEC §20.4 "Remote Esc").
      expect(toRemote.onSendEsc).toBeFunction();
      remote.ctx.remoteSelection = { kind: "remote-coordinator", peerId: "peer-b", peerName: "Laptop B", state: "running", linkStatus: "connected", connectedAt: null, lastOkAt: null };
      handleSend(remote.ctx);
      const toPeerCoordinator = assertDialog(remote.dialogs[1]!, "textarea");
      expect(toPeerCoordinator.prompt).toBe("Send message to Laptop B/@system:");
      expect(toPeerCoordinator.target).toBeUndefined();
      expect(toPeerCoordinator.onSendEsc).toBeFunction();
    });

    test("[Send Esc] on a remote agent's dialog closes it, asks its machine for that row, and shows the outcome", async () => {
      const remote = makeMockCtx();
      const row = remoteRow();
      remote.ctx.remoteSelection = row;
      const asked: unknown[] = [];
      const sent = Promise.withResolvers<void>();
      remote.ctx.runRemoteEsc = (r) => { asked.push(r); return sent.promise; };
      handleSend(remote.ctx);
      assertDialog(remote.dialogs[0]!, "textarea").onSendEsc!();
      expect(remote.ctx.dialog).toBeNull();
      expect(asked).toEqual([row]);
      sent.resolve();
      await Bun.sleep(0);
      expect(remote.notices.at(-1)).toBe("Sent Esc to Laptop B/worker-abc");
    });

    test("an empty draft closes a local and a remote dialog alike with Send cancelled, sending nothing", () => {
      let sends = 0;
      setStagedSenderForTests(async () => { sends++; return okResult; });
      const local = makeMockCtx({ agent: makeAgent({ id: "agent-1" }) });
      const remote = makeMockCtx();
      remote.ctx.remoteSelection = remoteRow();
      const remoteCalls = scriptRemoteSends(remote.ctx);
      for (const { ctx, dialogs, notices } of [local, remote]) {
        handleSend(ctx);
        assertDialog(dialogs[0]!, "textarea").onSubmit("  \n ");
        expect(ctx.dialog).toBeNull();
        expect(notices).toEqual(["Send cancelled"]);
      }
      expect(sends).toBe(0);
      expect(remoteCalls).toEqual([]);
    });

    test("local: frozen while in flight with no Esc cancel, the draft kept on failure, and closed on acceptance", async () => {
      const results = [Promise.withResolvers<typeof okResult>(), Promise.withResolvers<typeof okResult>()];
      const sent: string[] = [];
      setStagedSenderForTests(async (_agent, message) => { sent.push(message); return results[sent.length - 1]!.promise; });
      const { ctx, dialogs, notices, flushActions } = makeMockCtx({ agent: makeAgent({ id: "agent-1" }) });
      handleSend(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      typeDraft(d, "hello");
      d.onSubmit("hello");
      expect(d.inFlight).toBe(true);
      expect(d.onCancelInFlight).toBeUndefined();
      d.onSubmit("hello");
      expect(sent).toEqual(["hello"]);

      results[0]!.resolve(failResult);
      await flushActions();
      expect(d.inFlight).toBe(false);
      expect(ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe("hello");
      expect(notices).toEqual(["Send failed: cannot stage attachment /tmp/missing.png"]);

      d.onSubmit("hello");
      results[1]!.resolve(okResult);
      await flushActions();
      expect(sent).toEqual(["hello", "hello"]);
      expect(ctx.dialog).toBeNull();
      expect(notices.at(-1)).toBe("Sent to agent-1");
    });

    test("remote: open while it looks for attachments, closed once pending, and back with the draft when it then fails", async () => {
      const { ctx, dialogs, notices } = makeMockCtx();
      const row = remoteRow();
      ctx.remoteSelection = row;
      const calls = scriptRemoteSends(ctx);
      handleSend(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      typeDraft(d, "hello");
      d.onSubmit("hello");
      expect(calls.map(call => [call.remote, call.text])).toEqual([[row, "hello"]]);
      expect(d.inFlight).toBe(true);
      expect(ctx.dialog).toBe(d);
      d.onSubmit("hello");
      expect(calls).toHaveLength(1);

      calls[0]!.hooks.onPending!();
      expect(ctx.dialog).toBeNull();
      calls[0]!.settle(false);
      await waitFor(() => ctx.dialog === d, { message: "the dialog to come back" });
      expect(d.inFlight).toBe(false);
      expect(d.onCancelInFlight).toBeUndefined();
      expect(d.buffer.getText()).toBe("hello");
      // The remote send shows its own notices; the dialog adds none.
      expect(notices).toEqual([]);
    });

    test("remote: a failure before pending keeps the open dialog, and one after pending leaves a dialog opened meanwhile", async () => {
      const { ctx, dialogs } = makeMockCtx();
      ctx.remoteSelection = remoteRow();
      const calls = scriptRemoteSends(ctx);
      handleSend(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      d.onSubmit("hello");
      calls[0]!.settle(false);
      await waitFor(() => !d.inFlight);
      expect(ctx.dialog).toBe(d);

      d.onSubmit("hello");
      calls[1]!.hooks.onPending!();
      const help = helpDialog();
      ctx.showDialog(help);
      calls[1]!.settle(false);
      await waitFor(() => !d.inFlight);
      await Bun.sleep(0);
      expect(ctx.dialog).toBe(help);
    });

    test("remote: accepted after pending, it closes nothing, so a dialog opened meanwhile stays", async () => {
      const { ctx, dialogs } = makeMockCtx();
      ctx.remoteSelection = remoteRow();
      const calls = scriptRemoteSends(ctx);
      handleSend(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      d.onSubmit("hello");
      calls[0]!.hooks.onPending!();
      const help = helpDialog();
      ctx.showDialog(help);
      calls[0]!.settle(true);
      await waitFor(() => !d.inFlight);
      await Bun.sleep(0);
      expect(ctx.dialog).toBe(help);
    });

    test("remote: Esc cancels until the request is written, then the dialog waits for the peer and Esc cannot cancel", async () => {
      const { ctx, dialogs, notices } = makeMockCtx();
      ctx.remoteSelection = remoteRow();
      const calls = scriptRemoteSends(ctx);
      handleSend(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      typeDraft(d, "hello");
      d.onSubmit("hello");
      d.onCancelInFlight!();
      expect(calls[0]!.controller.signal.aborted).toBe(true);
      expect(calls[0]!.controller.signal.reason).toEqual(new Error("Send cancelled"));
      await waitFor(() => !d.inFlight);
      expect(ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe("hello");

      d.onSubmit("hello");
      calls[1]!.hooks.onPending!();
      calls[1]!.hooks.onSent!();
      expect(d.inFlightNote).toBe("Waiting for Laptop B to confirm…");
      d.onCancelInFlight!();
      expect(calls[1]!.controller.signal.aborted).toBe(false);
      expect(notices).toEqual(["Cannot cancel: waiting for Laptop B to confirm"]);
      calls[1]!.settle(true);
      await waitFor(() => !d.inFlight);
      expect(d.inFlightNote).toBeUndefined();
      expect(d.onCancelInFlight).toBeUndefined();
      expect(ctx.dialog).toBeNull();
    });
  });

  describe("the answer flow", () => {
    let repoDir: string;
    beforeEach(async () => {
      repoDir = await mkdtemp(join(tmpdir(), "aa-shared-answer-"));
      await mkdir(join(repoDir, ".itsybitsy"), { recursive: true });
    });
    afterEach(async () => {
      await rm(repoDir, { recursive: true, force: true });
    });

    const questionsFile = () => join(repoDir, ".itsybitsy", "user-questions.json");
    const writeQuestion = () => Bun.write(questionsFile(), JSON.stringify({
      questions: [{ id: "q1", agent: "agent-1", question: "?", status: "pending", timestamp: "2026-01-01T00:00:00Z" }],
    }));
    const questionStatus = async () => (await Bun.file(questionsFile()).json()).questions[0].status;

    function localQuestion() {
      const agent = makeAgent({ id: "agent-1", repoPath: repoDir });
      const question: PendingQuestion = { id: "q1", agent: "agent-1", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending", repoPath: repoDir };
      return makeMockCtx({ agent, flatList: [makeFlatAgent(agent)], questions: [question] });
    }

    /** A paired machine's question, with its agent row in the tree and a recording acknowledge. */
    function peerQuestion() {
      const question: PendingQuestion = {
        id: "q-peer", agent: "worker-abc", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending",
        repoPath: "/remote/itsybitsy", peer: { id: "peer-b", name: "Laptop B", repo: "itsybitsy" },
      };
      const mock = makeMockCtx({ questions: [question] });
      const row = remoteRow();
      mock.ctx.agentTree.remoteAgentRow = (peerId, repo, id) => peerId === "peer-b" && repo === "itsybitsy" && id === "worker-abc" ? row : null;
      const acks: Array<[NonNullable<PendingQuestion["peer"]>, string]> = [];
      const ackFailures: string[] = [];
      mock.ctx.acknowledgePeerQuestion = async (peer, id) => {
        acks.push([peer, id]);
        const failure = ackFailures.shift();
        if (failure) throw new Error(failure);
      };
      return { ...mock, row, acks, ackFailures, calls: scriptRemoteSends(mock.ctx) };
    }

    test("an empty answer closes a local and a peer question's dialog alike with Answer cancelled", () => {
      for (const { ctx, dialogs, notices } of [localQuestion(), peerQuestion()]) {
        handleAnswerQuestion(ctx);
        assertDialog(dialogs[0]!, "textarea").onSubmit("   ");
        expect(ctx.dialog).toBeNull();
        expect(notices).toEqual(["Answer cancelled"]);
      }
    });

    test("local: frozen while in flight; a failed send keeps the draft and acknowledges nothing; then answers, acknowledges and closes", async () => {
      await writeQuestion();
      const results = [Promise.withResolvers<typeof okResult>(), Promise.withResolvers<typeof okResult>()];
      let sends = 0;
      setStagedSenderForTests(async () => results[sends++]!.promise);
      const { ctx, dialogs, notices, flushActions } = localQuestion();
      handleAnswerQuestion(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      expect(d.prompt).toBe("Answer agent-1's question:");
      typeDraft(d, "yes");
      d.onSubmit("yes");
      expect(d.inFlight).toBe(true);
      expect(d.onCancelInFlight).toBeUndefined();
      d.onSubmit("yes");
      expect(sends).toBe(1);
      results[0]!.resolve(failResult);
      await flushActions();
      expect(d.inFlight).toBe(false);
      expect(ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe("yes");
      expect(notices).toEqual(["Send failed: cannot stage attachment /tmp/missing.png"]);
      expect(await questionStatus()).toBe("pending");

      d.onSubmit("yes");
      results[1]!.resolve(okResult);
      await flushActions();
      expect(await questionStatus()).toBe("acknowledged");
      expect(ctx.dialog).toBeNull();
      expect(notices.at(-1)).toBe("Answered agent-1");
    });

    test("local: a failed acknowledge keeps the dialog with its reason, and the retry only acknowledges", async () => {
      let sends = 0;
      setStagedSenderForTests(async () => { sends++; return okResult; });
      const { ctx, dialogs, notices, flushActions } = localQuestion();
      handleAnswerQuestion(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      d.onSubmit("yes");
      await flushActions();
      expect(sends).toBe(1);
      expect(ctx.dialog).toBe(d);
      expect(notices).toEqual(["Answered agent-1, but acknowledge failed: No questions file found"]);

      await writeQuestion();
      d.onSubmit("yes");
      await flushActions();
      expect(sends).toBe(1);
      expect(await questionStatus()).toBe("acknowledged");
      expect(ctx.dialog).toBeNull();
      expect(notices.at(-1)).toBe("Answered agent-1");
    });

    /** A file outside the question's repo for a draft to name, its staged copies kept in the same folder. */
    async function withAttachableFile(run: (file: string) => Promise<void>) {
      const fileDir = await mkdtemp(join(process.cwd(), ".test-aa-answer-"));
      const restoreTemp = useAttachmentTemp(fileDir);
      try {
        const file = join(fileDir, "notes.txt");
        await Bun.write(file, "notes");
        await run(file);
      } finally {
        restoreTemp();
        await rm(fileDir, { recursive: true, force: true });
      }
    }

    /** After a submit: the local path dialog, once it opens (or null if the flow settled without it). */
    async function pathDialogAfterSubmit(ctx: ActionCtx, d: { inFlight?: boolean }) {
      await waitFor(() => ctx.dialog?.type === "multi-select" || !d.inFlight, { message: "the path dialog or the end of the flow", timeoutMs: WAIT_MS });
      return ctx.dialog?.type === "multi-select" ? ctx.dialog : null;
    }

    test("local: a retry whose draft now names a file opens the path dialog; cancelling it acknowledges nothing, and the answer is never resent", async () => {
      await withAttachableFile(async (file) => {
        let sends = 0;
        setStagedSenderForTests(async () => { sends++; return okResult; });
        const { ctx, dialogs, notices, flushActions } = localQuestion();
        handleAnswerQuestion(ctx);
        const d = assertDialog(dialogs[0]!, "textarea");
        d.onSubmit("yes");
        await flushActions();
        expect(sends).toBe(1);
        expect(ctx.dialog).toBe(d);
        expect(notices).toEqual(["Answered agent-1, but acknowledge failed: No questions file found"]);

        // The draft is edited to name a file; an acknowledge would now succeed.
        await writeQuestion();
        const edited = `Read ${file}`;
        d.onSubmit(edited);
        const picker = assertDialog(await pathDialogAfterSubmit(ctx, d), "multi-select");
        expect(picker.prompt).toBe("Copy paths to /tmp:");
        expect(picker.items).toEqual([file]);
        picker.onCancel!();
        await flushActions();
        expect(notices.at(-1)).toBe("Answer cancelled");
        expect(await questionStatus()).toBe("pending");

        d.onSubmit(edited);
        await assertDialog(await pathDialogAfterSubmit(ctx, d), "multi-select").onSubmit([0]);
        await flushActions();
        expect(sends).toBe(1);
        expect(await questionStatus()).toBe("acknowledged");
        expect(notices.at(-1)).toBe("Answered agent-1");
      });
    });

    // Plan Phase 5's one deliberate notice change: a thrown local acknowledge
    // was `Failed to copy attachments: <reason>` after a confirmed path dialog
    // (and `Error: …` without one); it now reads as a failed acknowledge.
    test.skipIf(process.getuid?.() === 0)("local: an acknowledge that throws after the path dialog is confirmed reads as a failed acknowledge, for the retry too", async () => {
      await withAttachableFile(async (file) => {
        await writeQuestion();
        // Readable, so the question is found, but not writable: acknowledgeQuestion's write throws.
        await chmod(questionsFile(), 0o444);
        let sends = 0;
        setStagedSenderForTests(async () => { sends++; return okResult; });
        const { ctx, dialogs, notices, flushActions } = localQuestion();
        handleAnswerQuestion(ctx);
        const d = assertDialog(dialogs[0]!, "textarea");
        const answer = `See ${file}`;
        const submitConfirmingPaths = async () => {
          d.onSubmit(answer);
          await assertDialog(await pathDialogAfterSubmit(ctx, d), "multi-select").onSubmit([0]);
          await flushActions();
        };

        await submitConfirmingPaths();
        expect(sends).toBe(1);
        const failed = notices.at(-1)!;
        expect(failed).toStartWith("Answered agent-1, but acknowledge failed: ");
        expect(failed).toContain("EACCES");
        expect(await questionStatus()).toBe("pending");

        await submitConfirmingPaths();
        expect(sends).toBe(1);
        expect(notices.at(-1)).toBe(failed);

        await chmod(questionsFile(), 0o644);
        await submitConfirmingPaths();
        expect(sends).toBe(1);
        expect(await questionStatus()).toBe("acknowledged");
        expect(notices.at(-1)).toBe("Answered agent-1");
        expect(notices.filter((n) => n.startsWith("Failed to copy attachments") || n.startsWith("Error:"))).toEqual([]);
      });
    });

    test("peer: Esc cancels the answer until it is written; a failed send keeps the draft and acknowledges nothing", async () => {
      const { ctx, dialogs, notices, row, calls, acks, flushActions } = peerQuestion();
      handleAnswerQuestion(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      expect(d.prompt).toBe("Answer Laptop B/worker-abc's question:");
      typeDraft(d, "yes");
      d.onSubmit("yes");
      expect(calls.map(call => [call.remote, call.text])).toEqual([[row, "yes"]]);
      expect(d.inFlight).toBe(true);
      d.onSubmit("yes");
      expect(calls).toHaveLength(1);
      // The answer dialog stays frozen while the send is pending.
      calls[0]!.hooks.onPending!();
      expect(ctx.dialog).toBe(d);
      d.onCancelInFlight!();
      expect(calls[0]!.controller.signal.aborted).toBe(true);
      await flushActions();
      expect(d.inFlight).toBe(false);
      expect(d.onCancelInFlight).toBeUndefined();
      expect(ctx.dialog).toBe(d);
      expect(d.buffer.getText()).toBe("yes");
      expect(acks).toEqual([]);

      d.onSubmit("yes");
      calls[1]!.settle(false);
      await flushActions();
      expect(ctx.dialog).toBe(d);
      expect(acks).toEqual([]);
      expect(notices).toEqual([]);
    });

    test("peer: once written it waits for the peer and cannot be cancelled; accepted, it is acknowledged there and never resent", async () => {
      const { ctx, dialogs, notices, calls, acks, ackFailures, flushActions } = peerQuestion();
      handleAnswerQuestion(ctx);
      const d = assertDialog(dialogs[0]!, "textarea");
      d.onSubmit("yes");
      calls[0]!.hooks.onSent!();
      expect(d.inFlightNote).toBe("Waiting for Laptop B to confirm…");
      d.onCancelInFlight!();
      expect(calls[0]!.controller.signal.aborted).toBe(false);
      expect(notices).toEqual(["Cannot cancel: waiting for Laptop B to confirm"]);

      ackFailures.push("Laptop B is disconnected");
      calls[0]!.settle(true);
      await flushActions();
      expect(d.inFlight).toBe(false);
      expect(d.inFlightNote).toBeUndefined();
      expect(d.onCancelInFlight).toBeUndefined();
      expect(ctx.dialog).toBe(d);
      expect(notices.at(-1)).toBe("Answered Laptop B/worker-abc, but acknowledge failed: Laptop B is disconnected");

      // A resend would start at once, and wait on a send nobody settles: check before waiting.
      d.onSubmit("yes");
      expect(calls).toHaveLength(1);
      await flushActions();
      expect(acks).toEqual([[{ id: "peer-b", name: "Laptop B", repo: "itsybitsy" }, "q-peer"], [{ id: "peer-b", name: "Laptop B", repo: "itsybitsy" }, "q-peer"]]);
      expect(ctx.dialog).toBeNull();
      expect(notices.at(-1)).toBe("Answered Laptop B/worker-abc");
    });

    test("an asker missing from the tree opens no dialog, local or peer", () => {
      const local = makeMockCtx({ questions: [{ id: "q1", agent: "agent-1", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending", repoPath: repoDir }] });
      handleAnswerQuestion(local.ctx);
      expect(local.dialogs).toEqual([]);
      expect(local.notices).toEqual(["Agent agent-1 not found"]);

      const peer = peerQuestion();
      peer.ctx.agentTree.remoteAgentRow = () => null;
      handleAnswerQuestion(peer.ctx);
      expect(peer.dialogs).toEqual([]);
      expect(peer.notices).toEqual(["Agent Laptop B/worker-abc not found"]);
    });

    test("A acknowledges a local and a peer question through the same acknowledge, with the same notices", async () => {
      const local = localQuestion();
      handleAcknowledgeQuestion(local.ctx);
      await local.flushActions();
      expect(local.notices).toEqual(["Acknowledge failed: No questions file found"]);
      await writeQuestion();
      handleAcknowledgeQuestion(local.ctx);
      await local.flushActions();
      expect(local.notices.at(-1)).toBe("Acknowledged q1");
      expect(await questionStatus()).toBe("acknowledged");

      const peer = peerQuestion();
      peer.ackFailures.push("Laptop B is disconnected");
      handleAcknowledgeQuestion(peer.ctx);
      await peer.flushActions();
      expect(peer.notices).toEqual(["Acknowledge failed: Laptop B is disconnected"]);
      handleAcknowledgeQuestion(peer.ctx);
      await peer.flushActions();
      expect(peer.notices.at(-1)).toBe("Acknowledged q-peer");
      expect(peer.acks.map(([, id]) => id)).toEqual(["q-peer", "q-peer"]);
      expect(peer.calls).toEqual([]);
    });
  });
});
