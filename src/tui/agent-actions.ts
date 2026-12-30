import { sameRepoPath } from "../repo-identity";
import * as runtimeNames from "../runtime-names";
/**
 * Agent action handlers — extracted from DashboardComponent.
 * Each function takes a context object that provides access to dashboard state.
 */

import { stat, readdir, rm } from "node:fs/promises";
import { basename } from "node:path";
import { agentWorktreePath } from "../agents";
import type { Agent, FlatEntry, PendingQuestion, RemoteEntry } from "../agents";
import type { RepoEntry } from "../registry";
import { addRepo, listRepos, renameRepo, removeRepo, repoDisplayName } from "../registry";
import { canonicalizeSandboxPath } from "../sandbox";
import { createRepo } from "../create-repo";
import { checkCloneUrl, cloneDestination, cloneRepo, resolveCloneRoot } from "../clone-repo";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import {
  nukeAllAgents, resumeAgent,
  newAgent,
  hooksStatus, interceptHooksStatus,
  installSafetyHooks, uninstallSafetyHooks,
  installInterceptHook, uninstallInterceptHook,
  teamCreate, teamAdd, teamDelete, teamRemove, teamRemoveStoredMember,
} from "../ib-commands";
import { approveDenials, INVALID_PERMISSION_ENTRY, type PermissionChangeResult } from "../agent-permissions";
import { approvalLabel, opensHome, type Approval } from "../denial-groups";
import { singleLine } from "../peers/single-line";
import { localDenialsKey, type DenialsPane } from "./denials-pane";
import { repoNameFromFolder, sanitizeAgentNameInput } from "../validation";
import type { NewAgentOptions, IbCommandResult } from "../ib-commands";
import { killTmuxSession } from "../tmux-poller";
import { openInGhostty, openPathInGhostty } from "../ghostty";
import { buildFolderItems } from "./folder-browser";
import { truncatePeerField } from "./peer-repos";
import { listSpawnableTypeNamesSync } from "../agent-types";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { resolveDefaultAgentType } from "./default-agent-type";
import type { DialogState, SetupItem, ConfigDialogItem } from "./dialog-handler";
import { cleanRemoteText } from "../peers/peer-link";
import { cleanPeerName } from "../peers/store";
import { newPeersDialog, type PeersDialogService } from "./peers-dialog";
import { sendStagedMessage } from "./message-send";
import type { StagedTeamSendOptions, TeamSendResult } from "./message-send";
import { choosePaths, peerAttachmentPrompt, promptAndStageAttachmentsIfNeeded } from "./attachment-prompt";
import { peerAttachmentCandidates, stagePeerAttachments, type PeerAttachmentCandidate, type StagedPeerAttachments } from "../peers/dashboard-attachments";
import { TextBuffer } from "./text-buffer";
import { newSendTargetField } from "./send-target";
import {
  FanOutLedger, fanOutNotice, fanOutRecipients, noRecipientsNotice, PendingFanOut, startFanOut,
  type FanOutChoice, type FanOutRecipient,
} from "./send-fanout";
import { prepareFanOutAttachments, type FanOutAttachments, type FanOutPicker } from "./fanout-attachments";
import { remoteMessageTarget } from "./peer-repos";
import { textHeader } from "../peers/peer-outbox";
import { remoteSendDenial } from "../peers/remote-start-caller";
import { readConfig, writeConfig, CONFIG_KEYS, defaultUserConfigPath } from "../config";
import { attachmentSettingKey, TRANSFER_SETTING_BOUNDS } from "../peers/transfer-limits";
import type { ConfigResult } from "../config";
import { DIALOG_WIDTH, PEERS_TAB, SCHEDULED_TAB, syncNewAgentMachine, fuzzyFilterIndices, dialogTitleMaxWidth, elideLeft } from "./dialog-handler";
import { openScheduledTab, type ScheduledTabOptions } from "./scheduled-dialog";
import { displayState, computeStateColWidth, remoteRowFields, AGE_COL_WIDTH } from "./agent-tree";
import type { RemoteMessageEntry } from "./peer-repos";
import {
  localAgentHandle, questionAsker, remoteAgentHandle, selectedAgentHandle, selectedRemoteRow, showCoordinatorResetResult, showTeardownResult,
  type AgentHandle, type RemoteAgentEntry, type SendControls, type SendDialogControls,
} from "./agent-handle";
import { fullyQualifiedAgentId } from "./row-keys";
import type { PaneMode, TailLogMode } from "./pane-manager";
import { isTailLogMode } from "./pane-manager";
import { RESET, BOLD, DIM, RED } from "./colors";
import { clampLeftWidthAbsolute } from "./widths";
import type { RepoHealthReport } from "../health-check";
import { getResolvableWarnings, resolveHealthWarnings } from "../health-check";
import { IB_COORDINATOR_SESSION, sanitizeTmuxInput, restartSystemCoordinator, restartSystemCoordinatorFresh, isCoordinatorRestartCommand, checkCoordinatorExists, discardSystemCoordinator, sendSystemCoordinatorEscape } from "../coordinator";
import { BOUNCE_COMMAND, BOUNCE_STARTED_NOTICE, requestWatchBounceCtx } from "../coordinator";
import { isValidRepoName, isValidToolList } from "../validation";
import { listTeams, getTeam } from "../teams";
import type { Team } from "../teams";
import { collectorHealthDetail, type CollectorHealth } from "../sandbox-collector-light";
import { remoteControlDetail, type RemoteControlStatus } from "../remote-control-light";
import { telegramHelpDetail, type TelegramConnectionView } from "../channels/connection-view";
// An import cycle: action-table.ts calls the handlers here. Neither module reads the other at load time.
import { helpSections } from "./action-table";

export const SCROLL_STEP = 10;

/** Track active diff tool process so we can kill it before relaunching */
let activeDiffProc: { proc: ReturnType<typeof Bun.spawn>; agentId: string } | null = null;

let diffToolLaunching = false;

/**
 * UI-layer in-flight guard for the per-repo coordinator SPAWN path only.
 * Keyed on `repo:${repo.path}`. WHY this exists despite the durable op-guard:
 * when no coordinator exists yet, there is no agent dir (and no
 * meta.transient.json) to mark, so acquireAgentOperation() structurally can't
 * cover the spawn — two rapid 'R' presses both async-resolve `exists:false`
 * and both call newAgent() at the same deterministic dir, producing a
 * partial/failed duplicate spawn. This small set serializes that one path
 * within the process. The reset case is already covered by resumeAgent()'s
 * durable guard; this is intentionally NOT the old broad resumingAgentIds set.
 */
const coordinatorSpawnsInFlight = new Set<string>();

/** Test helpers for activeDiffProc */
export function getActiveDiffProc() { return activeDiffProc; }
export function setActiveDiffProc(v: typeof activeDiffProc) { activeDiffProc = v; }
export function getDiffToolLaunching() { return diffToolLaunching; }
export function setDiffToolLaunching(v: boolean) { diffToolLaunching = v; }

/** Test helpers for coordinatorSpawnsInFlight */
export function getCoordinatorSpawnsInFlight() { return coordinatorSpawnsInFlight; }
export function clearCoordinatorSpawnsInFlight() { coordinatorSpawnsInFlight.clear(); }

/** Kill any active diff process (used during shutdown to prevent orphans) */
export function killActiveDiffProc() {
  if (activeDiffProc) {
    try { activeDiffProc.proc.kill(); } catch {}
    activeDiffProc = null;
  }
}

/** Set once the dashboard is quitting: an `o`/`O` still getting its copy ready (a remote diff's pull) then opens no tool. */
let diffToolsStopped = false;

/**
 * Shutdown: kill the active diff process and open no further one, so a diff
 * whose copy gets ready while the dashboard finishes quitting does not leave
 * an orphan tool behind.
 */
export function stopDiffTools() {
  diffToolsStopped = true;
  killActiveDiffProc();
}

/** Test helper: undo {@link stopDiffTools}. */
export function resetDiffToolsStopped() { diffToolsStopped = false; }

/**
 * A peer request's header status (SPEC §20.5): the bytes written to the link,
 * then, once `sent`, the wait for the peer's reply. Written bytes can still be
 * in flight, so only the reply means the peer has them.
 */
export interface TransferProgress {
  peerName: string;
  bytes: number;
  total?: number;
  sent: boolean;
}

/** A remote send's milestones, for the dialog that started it (SPEC §20.5). */
export interface RemoteSendHooks {
  /** The send is pending in the header alert, after any path dialog. */
  onPending?(): void;
  /** The request is written: aborting it now would only leave its outcome unknown. */
  onSent?(): void;
}

/** Context interface — DashboardComponent satisfies this structurally */
export interface ActionCtx {
  readonly dialog: DialogState;
  /**
   * `C` opened the selected row's tmux session in a terminal: poll its
   * attach state every 3 s while the row stays selected (SPEC §13.8, §20.5).
   */
  watchOpenedTerminal?(): void;
  /** Send to a remote row (SPEC §20.5); true once the peer accepts. Aborting `controller` cancels. */
  submitRemoteMessage(remote: RemoteMessageEntry, text: string, controller?: AbortController, hooks?: RemoteSendHooks): Promise<boolean>;
  remoteStartPending: boolean;
  /**
   * The pending remote start, which may carry attachments: dashboard shutdown
   * aborts it and waits for its cleanup. `progress` is set once the start is
   * handed off, and shows in the header alert.
   */
  remoteStart?: { controller: AbortController; done: Promise<void>; progress?: TransferProgress } | null;
  /** Add a line to the errors list. */
  addError?(message: string): void;
  peerService: PeersDialogService | null;
  remoteSelection: RemoteEntry | null;
  runRemoteRowCommand(row: Extract<RemoteEntry, { kind: "remote-agent" }>, options: Pick<import("../peers/remote-lifecycle").RemoteLifecycleRequest, "action" | "checkOnly" | "keep">): Promise<string>;
  /** `M`'s move, from this ib watch (`DashboardComponent.runMove`): `machine` null is this machine. */
  runMove?(address: string, label: string, machine: string | null): Promise<IbCommandResult>;
  /** `b` on a remote agent: read (no change) or change its permissions on its machine (SPEC §20.4). */
  runRemotePermissions(row: Extract<RemoteEntry, { kind: "remote-agent" }>, change: Pick<import("../peers/remote-permissions").RemotePermissionRequest, "allow" | "canSpawnChildren">): Promise<import("../peers/remote-permissions").RemotePermissionOutcome>;
  /** [Send Esc] in the selected peer recipient's dialog (SPEC §20.4 "Remote Esc"). */
  runRemoteEsc(row: RemoteMessageEntry): Promise<void>;
  /** `N`, `!` or `r` on a remote agent: the change on its machine, with no notice (SPEC §20.4 "Remote nickname, nuke and reassign"). */
  runRemoteRowChange(row: Extract<RemoteEntry, { kind: "remote-agent" }>, change: import("../peers/remote-lifecycle").RemoteRowChange): Promise<import("../peers/remote-lifecycle").RemoteLifecycleOutcome>;
  /** `r` on a remote agent: the managers its machine's picker offers, in its order. */
  readRemoteReassignCandidates(row: Extract<RemoteEntry, { kind: "remote-agent" }>): Promise<string[]>;
  /** `S` on a remote agent: its machine saves the snapshot, wrapped at `width` (SPEC §20.4 "Remote snapshots"). */
  runRemoteSnapshot(row: Extract<RemoteEntry, { kind: "remote-agent" }>, width: number): Promise<import("../peers/remote-snapshot").RemoteSnapshotReply>;
  /** `S`'s note on a remote agent's snapshot `name`, written on its machine. */
  runRemoteSnapshotNote(row: Extract<RemoteEntry, { kind: "remote-agent" }>, name: string, note: string): Promise<void>;
  /**
   * `o` or `O` on a remote agent whose merge base this machine's `local` lacks:
   * `ib pull` it, showing `pulling <repo>…` first in the header alert (SPEC
   * §20.4 "Remote agent diffs"). Null, pulling nothing, when it has no remote
   * or its name matches more than one repo here; else whether the pull
   * worked, and its report.
   */
  pullForRemoteDiff(local: RepoEntry): Promise<{ ok: boolean; report: string } | null>;
  /** Acknowledge a peer question on its machine (SPEC §20.5); it leaves the list at once. */
  acknowledgePeerQuestion(peer: NonNullable<PendingQuestion["peer"]>, id: string): Promise<void>;
  agentTree: {
    selectedAgent: Agent | null;
    selectedRepoHeader: string | null;
    selectedRepoPath: string | null;
    isSystemCoordinatorSelected: boolean;
    flatList: FlatEntry[];
    /** Every row the tree shows with no V filter and no Favorites view: the `@` jump's list (SPEC §17.3). */
    unfilteredList: FlatEntry[];
    /** This machine's name: the first segment of a local agent's fully qualified id (SPEC §17.1). */
    machineName: string;
    selectAgent(agent: Agent): boolean;
    selectAgentByKey(key: string): boolean;
    selectByRepoPath(repoPath: string): boolean;
    selectSystemCoordinator(): boolean;
    remoteAgentRow(peerId: string, repo: string, id: string): Extract<RemoteEntry, { kind: "remote-agent" }> | null;
    /** Every remote agent row, shown or not: the remote side of the `s` dialog's fan-out (send-fanout.ts). */
    remoteAgentRows(): Extract<RemoteEntry, { kind: "remote-agent" }>[];
  };
  /**
   * Hold a fan-out (plan Phase 12, SPEC §20.5) from Send until its `done`
   * settles, shown or not: dashboard shutdown stops it and waits for it up to
   * the 2 s quit bound (`shutdownPeerTransfers`). Once it is `visible`, it is
   * one pending entry in the header alert, and Esc acts on the newest visible
   * one.
   */
  trackFanOut(fanOut: PendingFanOut): void;
  /**
   * §17.3a / §17.3: handlers that need to gate on the FOCUSED PANEL (the
   * team-send branch, the `@`-jump's "always force-select in Agents" rule) read
   * focus through this handle. Structurally satisfied by the dashboard's
   * `FocusManager`. The `setFocus`/`current` surface is intentionally narrow —
   * the handlers only need to know "is the Teams panel focused?" and how to
   * jump to the Agents panel.
   */
  focusManager: {
    current(): import("./focus").FocusTarget;
    setFocus(target: import("./focus").FocusTarget): void;
  };
  /**
   * §17.1 (Phase 1 three-axis model): which tab the sidebar currently shows.
   * Independent of focus and of the active selection. The source of truth for
   * "is the Teams panel visible in the sidebar?". The `@`-fuzzy jump writes
   * this back to "agents" when the Teams tab is showing, so the user sees the
   * agent it just jumped to (the Favorites tab already shows the Agents tree).
   */
  sidebarMode: import("./sidebar").SidebarMode;
  /**
   * §17.1 (Phase 2 three-axis model): which tree owns the GLOBAL selection.
   * Independent of `sidebarMode`. `handleSend`'s team-target branch reads
   * this — only a team that is the active selection counts as a `@<team>`
   * target. The `@`-fuzzy jump writes this back to "agents" so the jumped-to
   * agent becomes the active selection.
   */
  activeSelectionSource: import("./sidebar").SelectionSource;
  /**
   * §17.1 Phase 2: setter — flips `activeSelectionSource` on the host
   * dashboard. The `@`-fuzzy jump uses this; tests inject a recording stub.
   */
  setActiveSelectionSource: (source: import("./sidebar").SelectionSource) => void;
  /**
   * §17.1 Phase 2: setter — flips `sidebarMode` on the host dashboard. Used by
   * the `@`-fuzzy jump (switches the Teams tab to "agents" so the user sees
   * the jumped-to agent in the visible tree). Tests inject a recording stub.
   */
  setSidebarMode: (mode: import("./sidebar").SidebarMode) => void;
  /**
   * §17.1 Favorites tab: mark the agent with this fully qualified id
   * (`<machine>/<repo>/<agent>`) as a favorite (no toggle) and persist it. The
   * new-agent form calls it for an agent made from the Favorites tab.
   */
  addFavorite(key: string): void;
  /**
   * §17.3 / §17.3a: the Teams-tree handle. Lets `handleSend` read the team
   * anchor (`{ kind: "team", teamName }`) selected in the Teams panel, since
   * the team-target dialog and `teamSend` fan-out only fire on that selection.
   */
  teamsTree: {
    selection: import("./selection").Selection;
  };
  /**
   * §16.4 fan-out from the dashboard's `s`-key when a team is selected. We
   * accept `teamSend` as a function-typed ctx field so tests can inject a
   * stub without dragging in `ib-commands.ts`'s real I/O. The dashboard wires
   * the real `teamSend`.
   *
   * The opts carry the send-time attachment staging + retry bookkeeping
   * (`stageAttachments`, `skipRecipientIds`, `attachmentBaseDir`) and the result
   * carries `acceptedRecipientIds` (see ./message-send). `skipRecipientIds` lets
   * an identical-draft retry after a partial failure resend only the members
   * that have not yet accepted.
   */
  teamSend: (
    teamName: string,
    members: Agent[],
    message: string,
    opts: StagedTeamSendOptions | undefined,
  ) => Promise<TeamSendResult>;
  rightPane: {
    mode: PaneMode;
    agent: Agent | null;
    denials: Pick<DenialsPane, "cycle" | "refusal" | "selectedFor" | "selectedTools" | "deselect" | "applying">;
    moveDenialCursor(delta: number): void;
    repoCoordinatorAgent: Agent | null;
    filteredQuestions: PendingQuestion[];
    questionsSelectedIndex: number;
    scrollOffset: number;
    scrollBy(delta: number): void;
    scrollRepoCoordinator(delta: number): void;
    errors: string[];
    orphanedTmuxSessions: string[];
    updateContent(): void;
  };
  tmuxPane: { scrollUp(n?: number): void; scrollDown(n?: number): void };
  coordinatorPane: { scrollUp(n?: number): void; scrollDown(n?: number): void; resetForAgent(): void };
  /**
   * §17.4: the main-area channel chat box. The shared scroll keys (`;`/`l`)
   * scroll it alongside tmuxPane/coordinatorPane/right-pane so a team-channel
   * selection scrolls naturally.
   */
  channelPane: { scrollUp(n?: number): void; scrollDown(n?: number): void };
  /**
   * §17.4 companion: the right-side team log pane. Scrolled alongside the chat
   * box so the side-by-side Teams view stays in sync.
   */
  teamLogPane: { scrollUp(n?: number): void; scrollDown(n?: number): void };
  systemDashboard: { scrollUp(n?: number): void; scrollDown(n?: number): void };
  splitPane: { getLeftWidth(): number; setLeftWidth(w: number): void };
  tui: { requestRender(): void } | null;
  repos: RepoEntry[];
  /**
   * Hand the host a reloaded repo list. The dashboard re-reads each repo's
   * clone info for the peer snapshot (SPEC §20.4); tests may omit it.
   */
  setRepos?(repos: RepoEntry[]): void;
  watcher: { refresh(): void; updateRepos(repos: RepoEntry[]): void; recheckHealth(): void; lastAgents: Agent[] } | null;
  diffTool: string | undefined;
  /**
   * Notify the host that a config key changed via the 'h' settings menu, so
   * display-only preferences (e.g. `tree.groupByParent`) can take effect LIVE
   * without an `ib watch` restart. Called after a successful writeConfig. The
   * dashboard implements it; tests may inject a recording stub or omit it.
   */
  onConfigChange?: (key: string, value: unknown) => void;
  /** Latest shared sandbox denial collector probe; the help panel shows it. */
  collectorStatus?: CollectorHealth | null;
  /** Latest system coordinator Remote Control probe; the help panel shows it. */
  remoteControlStatus?: RemoteControlStatus | null;
  /** Latest Telegram connection view; null without a bot token. The help
   *  panel shows it. */
  telegramConnection?: TelegramConnectionView | null;
  pendingSelectNewestInRepo: string | null;
  showDialog(dialog: NonNullable<DialogState>): void;
  closeDialog(): void;
  setNotice(text: string, kind: "info" | "error"): void;
  executeAndRefresh(fn: () => Promise<void>): Promise<void>;
  syncSelectedAgent(): void;
  jumpToMode(mode: PaneMode, forceRefresh?: boolean): void;
  /**
   * Reload a tail-log mode's window (AGENT LOG / WATCHDOG LOG / PROXY LOG) for
   * the currently selected agent if the cached window no longer covers the
   * visible area (after scrolling, agent change, or terminal resize). Cache
   * hits short-circuit without I/O.
   */
  loadTailLogIfNeeded(mode: TailLogMode): void;
  setQuestionsFocused(value: boolean): void;
  healthReport: RepoHealthReport | undefined;
  /**
   * The width the center tmux pane currently renders at (its left-pane width in
   * the split). Used by the `S` snapshot to word-wrap the captured output to the
   * same width the user sees on screen. Implemented on the dashboard as
   * getLiveLeftPaneWidth(liveLayout()).
   */
  getSnapshotPaneWidth(): number;
}

/** `x` on an agent, local or remote: the retire confirm. */
export function handleRetire(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  if (handle) retireDialog(ctx, handle);
}

/**
 * The retire flow for one agent: a confirm dialog, then the handle's retire.
 * Shared by `x` on an agent (`handleRetire`) and the "Retire" row of the
 * team-member picker (`handleManageTeamMember`).
 */
function retireDialog(ctx: ActionCtx, handle: AgentHandle) {
  ctx.showDialog({
    type: "confirm",
    prompt: `Retire agent ${handle.label}?`,
    confirmLabel: "Retire",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(() => handle.retire());
    },
  });
}

/**
 * Kill the system coordinator and write the cleared marker so the next
 * launch ignores its transcripts and starts fresh. Distinct from `R`
 * (which resumes).
 */
export function handleKillSystemCoordinator(ctx: ActionCtx) {
  ctx.showDialog({
    type: "confirm",
    prompt: "Discard saved session and kill system coordinator? (will not auto-relaunch)",
    confirmLabel: "Kill",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        await discardSystemCoordinator();
        ctx.setNotice("System coordinator killed (next launch will be fresh)", "info");
      });
    },
  });
}

/**
 * Restart the system coordinator: kill the tmux session and respawn. The
 * respawn resumes a saved conversation when available and can fall back to
 * a fresh launch.
 *
 * Single source of truth for the `R`-on-coordinator flow — both the dashboard
 * key handler and `handleResume`'s system-coordinator branch delegate here so
 * the notice text and tmux pane reset stay in sync.
 */
export function handleRestartSystemCoordinator(ctx: ActionCtx) {
  ctx.setNotice("Restarting system coordinator…", "info");
  ctx.executeAndRefresh(async () => {
    const mode = await restartSystemCoordinator();
    if (mode === null) {
      ctx.setNotice("System coordinator restart did not reach readiness", "error");
      return;
    }
    ctx.coordinatorPane.resetForAgent();
    ctx.setNotice(
      mode === "resumed"
        ? "System coordinator resumed"
        : "System coordinator restarted (fresh)",
      "info",
    );
  });
}

export function handleNuke(ctx: ActionCtx) {
  if (ctx.agentTree.isSystemCoordinatorSelected) return;
  const handle = selectedAgentHandle(ctx);
  if (!handle) {
    // A remote row without an agent (a remote-only header, a peer
    // coordinator) has no `!` (the guard refuses it): never this machine's nuke-all.
    if (selectedRemoteRow(ctx)) return;
    // No agent selected — offer nuke-all (emergency stop for entire repo)
    handleNukeAll(ctx);
    return;
  }
  ctx.showDialog({
    type: "confirm",
    prompt: `${RED}FORCE KILL ${handle.label}? This cannot be undone.${RESET}`,
    confirmLabel: "Nuke",
    focusedButton: "cancel",
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(() => handle.nuke());
    },
  });
}

export function handleNukeAll(ctx: ActionCtx) {
  if (ctx.repos.length === 0) { ctx.setNotice("No repos registered", "error"); return; }
  if (ctx.repos.length === 1) {
    const repo = ctx.repos[0]!;
    ctx.showDialog({
      type: "confirm",
      prompt: `${RED}NUKE ALL agents in ${repoDisplayName(repo)}? This cannot be undone.${RESET}`,
      confirmLabel: "Nuke All",
      focusedButton: "cancel",
      confirmColor: RED,
      onYes: () => {
        ctx.closeDialog();
        ctx.executeAndRefresh(async () => {
          const result = await nukeAllAgents(repo.path);
          if (result.ok) showTeardownResult(ctx, `Nuked all agents in ${repoDisplayName(repo)}`, result.stderr);
          else ctx.setNotice(`Nuke-all failed: ${result.stderr || result.stdout}`, "error");
        });
      },
    });
    return;
  }
  // Multiple repos — show picker first
  ctx.showDialog({
    type: "select",
    prompt: "Nuke ALL agents in which repo?",
    items: ctx.repos.map((r) => `${repoDisplayName(r)} (${r.path})`),
    selectedIndex: 0,
    onSelect: (repoIndex: number) => {
      const repo = ctx.repos[repoIndex]!;
      ctx.showDialog({
        type: "confirm",
        prompt: `${RED}NUKE ALL agents in ${repoDisplayName(repo)}? This cannot be undone.${RESET}`,
        confirmLabel: "Nuke All",
        focusedButton: "cancel",
        confirmColor: RED,
        onYes: () => {
          ctx.closeDialog();
          ctx.executeAndRefresh(async () => {
            const result = await nukeAllAgents(repo.path);
            if (result.ok) showTeardownResult(ctx, `Nuked all agents in ${repoDisplayName(repo)}`, result.stderr);
            else ctx.setNotice(`Nuke-all failed: ${result.stderr || result.stdout}`, "error");
          });
        },
      });
    },
  });
}

export function handleResume(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  if (handle) {
    ctx.executeAndRefresh(() => handle.resume());
    return;
  }
  if (ctx.agentTree.isSystemCoordinatorSelected) {
    handleRestartSystemCoordinator(ctx);
    return;
  }

  // Repo header selected: spawn or reset per-repo coordinator
  const repoPath = ctx.agentTree.selectedRepoPath;
  if (repoPath) {
    const repoName = ctx.agentTree.selectedRepoHeader ?? basename(repoPath);

    // UI-layer in-flight guard for the SPAWN path. The durable op-guard inside
    // resumeAgent() covers the reset case, but a first-time coordinator spawn
    // has no agent dir / meta.transient.json yet, so nothing durable can mark
    // it. Without this, two rapid 'R' presses both see `exists:false` and both
    // newAgent() into the same deterministic dir → partial/duplicate spawn.
    // Keyed per-repo and released in the finally below; intentionally narrow.
    const spawnKey = `repo:${repoPath}`;
    if (coordinatorSpawnsInFlight.has(spawnKey)) {
      ctx.setNotice(`Coordinator action already in progress for ${repoName}…`, "error");
      return;
    }
    coordinatorSpawnsInFlight.add(spawnKey);

    ctx.setNotice(`Resetting coordinator for ${repoName}…`, "info");
    ctx.executeAndRefresh(async () => {
      try {
        const coordStatus = await checkCoordinatorExists(repoPath);
        if (coordStatus.exists) {
          // Coordinator exists — full reset (kill + respawn). Allowed regardless
          // of state: a running coordinator with stale permissions/hooks is the
          // primary case this command is for. resumeAgent() detects coordinators
          // and routes to the reset path. The durable op-guard inside
          // resumeAgent() (kind `restarting`) refuses a concurrent reset and
          // surfaces "Agent is currently restarting…" as the failure stderr.
          const canonicalRepoPath = canonicalizeSandboxPath(repoPath);
          const agent = (ctx.watcher?.lastAgents ?? [])
            .find(a => a.id === coordStatus.agentId && canonicalizeSandboxPath(a.repoPath) === canonicalRepoPath);
          if (agent) {
            const result = await resumeAgent(agent);
            showCoordinatorResetResult(ctx, agent, result);
          } else {
            ctx.setNotice(`Coordinator ${coordStatus.agentId} not found in agent tree`, "error");
          }
        } else {
          // No coordinator — spawn one
          const result = await newAgent(repoPath, "You are the per-repo coordinator. Await instructions.", { type: REPO_COORDINATOR_TYPE });
          if (result.ok) ctx.setNotice(`Spawned coordinator ${result.stdout}`, "info");
          else ctx.setNotice(`Spawn failed: ${result.stderr || result.stdout}`, "error");
        }
      } finally {
        coordinatorSpawnsInFlight.delete(spawnKey);
      }
    });
  }
}

const PAUSE_STOPPED_NOTICE = "Can only pause running, waiting, or complete agents";

/**
 * `M` — move the selected agent to another machine (SPEC §20.4 "Moving an
 * agent"). One end of a move is this machine: an agent here can go to each
 * connected paired machine, a paired machine's agent only here. The dialog
 * picks the machine; [ Move ] runs `ib move` from this ib watch, and its
 * outcome is a notice, with the whole text in a dialog when it has more
 * (the check's problems, or warnings).
 */
export function handleMove(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  const local = handle?.where === "local" ? ctx.agentTree.selectedAgent : null;
  if (!handle || (handle.where === "local" && !local)) {
    ctx.setNotice("No agent selected", "error");
    return;
  }
  const address = local ? `@${local.repoRegistryName}/${local.id}` : handle.label;
  const machines = local
    ? (ctx.peerService?.view().links ?? []).filter(link => link.connected).map(link => {
      const name = cleanPeerName({ id: link.id, name: link.name });
      return { name, label: name };
    })
    : [{ name: null, label: "This machine" }];
  if (!machines.length) {
    ctx.setNotice("No paired machine is connected", "error");
    return;
  }
  ctx.showDialog({
    type: "move-agent", agentLabel: handle.label, machines, machine: 0, focused: "machine",
    onMove: (machine, label) => {
      ctx.closeDialog();
      void moveFromDashboard(ctx, address, handle.label, machine, label);
    },
  });
}

/** Run `M`'s move and show its outcome. */
async function moveFromDashboard(ctx: ActionCtx, address: string, agentLabel: string, machine: string | null, machineLabel: string) {
  if (!ctx.runMove) {
    ctx.setNotice("Moving agents is unavailable", "error");
    return;
  }
  const result = await ctx.runMove(address, agentLabel, machine);
  const text = [result.stdout, result.stderr].map(part => part.trim()).filter(Boolean).join("\n");
  const first = (result.ok ? result.stdout : result.stderr).trim().split("\n")[0] || `Could not move ${agentLabel} to ${machineLabel}`;
  ctx.setNotice(first, result.ok ? "info" : "error");
  if (text.includes("\n")) ctx.showDialog({ type: "cleanup-warnings", title: "Move", text, offset: 0 });
}

export function handlePause(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  if (!handle) return;
  if (!handle.canPause) {
    ctx.setNotice(PAUSE_STOPPED_NOTICE, "error");
    return;
  }
  ctx.showDialog({
    type: "confirm",
    prompt: `Pause agent ${handle.label}?`,
    confirmLabel: "Pause",
    focusedButton: "cancel",
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(() => handle.pause());
    },
  });
}

const NO_PARENT_LABEL = "(No parent - make root)";

/**
 * 'r' — pick the selected agent's new manager, local or remote (SPEC §8.7):
 * "(No parent)" first, then the candidates its handle reads (the local
 * picker's rule, on this machine or the agent's own), in their order.
 */
export function handleReassign(ctx: ActionCtx) {
  if (ctx.agentTree.isSystemCoordinatorSelected) return;
  const handle = selectedAgentHandle(ctx);
  if (!handle) return;
  handle.reassignCandidates((candidates) => {
    // Asked here, with nothing between it and showDialog: a peer's answer
    // opens nothing once another dialog is open or another row is selected.
    if (!handle.canOpenResult()) return;
    // Build display items: "(No parent)" first, then candidate agents
    const allItems = [NO_PARENT_LABEL, ...candidates];
    ctx.showDialog({
      type: "fuzzy",
      prompt: `Reassign ${handle.label} to:`,
      query: "",
      allItems,
      filteredIndices: allItems.map((_, i) => i),
      filteredItems: [...allItems],
      selectedIndex: 0,
      onSelect: (originalIndex: number) => {
        ctx.closeDialog();
        const newManager = originalIndex === 0 ? null : candidates[originalIndex - 1]!;
        ctx.executeAndRefresh(() => handle.reassign(newManager));
      },
    });
  });
}

/**
 * 'N' — set or clear the selected agent's nickname, local or remote. Mirrors
 * handleRenameRepo: an input dialog pre-filled with the current nickname (or
 * empty when none is set). Submitting empty clears the nickname; a value sets
 * it. Selection is id-keyed and unaffected by the nickname change, so no
 * re-selection is needed.
 */
export function handleRename(ctx: ActionCtx) {
  if (ctx.agentTree.isSystemCoordinatorSelected) return;
  const handle = selectedAgentHandle(ctx);
  if (!handle) return;
  ctx.showDialog({
    type: "input",
    prompt: `Nickname for ${handle.label} (empty to clear):`,
    // Pre-fill the current nickname (so it can be edited), or EMPTY when none
    // is set. Empty is deliberate: the field is for a NEW nickname, and an
    // empty Enter already means "clear" (a no-op when none exists) — pre-filling
    // the id would make Enter-unchanged submit nickname==id, which is rejected.
    value: handle.nickname ?? "",
    sanitize: sanitizeAgentNameInput,
    onSubmit: (value: string) => {
      ctx.closeDialog();
      const trimmed = value.trim();
      // Empty submission clears; a value sets. The agent's machine runs the
      // full validation + global collision checks (renameAgent).
      const nickname: string | null = trimmed.length === 0 ? null : trimmed;
      ctx.executeAndRefresh(() => handle.setNickname(nickname));
    },
  });
}

/**
 * 'T' — prompt for a name and create a new team (§16). The notice loop is
 * intentionally light: validate the name client-side (allowlist + reserved-word
 * collision), then call `createTeam`. On success the notice quotes the
 * @-prefixed name so the user can read it back. On failure (rare — only the
 * already-exists race makes it past validation) the notice surfaces the error.
 *
 * `createdBy` is the SELECTED agent's id when one is selected (mirroring
 * `ib team create --created-by <agent>` from a worker), else the literal
 * `"user"` to match how the CLI's audit log records human creations.
 */
export function handleCreateTeam(ctx: ActionCtx) {
  runCreateTeam(ctx, /*initialValue*/ "", /*preCheckAgent*/ null);
}

/**
 * 't' — add the selected agent to a team, or remove it from one. If teams
 * exist, open the team picker (`showTeamPicker`). If no teams exist, skip the
 * picker and go straight to the create-team input dialog (which will also add
 * the selected agent to the new team on success). Coordinator-selected and
 * no-agent states are both no-ops.
 *
 * `memberRowAgent` is the agent of the team-member row selected in the Teams
 * tree, passed by the dashboard when that tree owns the selection. The picker
 * is then for that row's agent, even when the Agents tree has no row for it.
 * Without it, the agent is the Agents tree's selection.
 */
export function handleAddAgentToTeam(ctx: ActionCtx, memberRowAgent?: Agent) {
  if (!memberRowAgent && ctx.agentTree.isSystemCoordinatorSelected) return;
  const agent = memberRowAgent ?? ctx.agentTree.selectedAgent;
  if (!agent) return;
  // Load teams asynchronously, then show the appropriate dialog. Errors here
  // are non-fatal — fall back to the create-team flow so the user still has a
  // path forward without first having to debug `teams.json`.
  listTeams().then((teams) => {
    if (teams.length === 0) {
      runCreateTeam(ctx, "", agent);
      return;
    }
    showTeamPicker(ctx, agent, teams);
  }).catch((err) => {
    ctx.setNotice(`Failed to list teams: ${(err as Error).message}`, "error");
  });
}

/**
 * Whether `agent` is the agent a team's roster entry stands for.
 *
 * `team.members` holds BARE agent ids (§16.2), and an id is unique only inside
 * its repo, so two repos can each have an agent with the same id. A roster
 * cannot tell those two apart. The Teams tree (`refreshTeamsTree`),
 * `handleManageTeam`'s labels and the `ib send @<team>` resolver each resolve
 * a member id to ONE live agent through an `id → Agent` map in which the last
 * agent with that id wins. This uses the same rule over the same list the
 * Teams tree is built from, so the picker calls an agent a member exactly when
 * the Teams tree shows it under that team. Manage roster checks the same
 * live member. The create wizard prechecks the selected repo and id.
 *
 * When the id is not in `live` at all (no watcher update yet), the bare id is
 * all there is to go by.
 */
function isRosterMember(team: Team, agent: Agent, live: Agent[]): boolean {
  if (!team.members.includes(agent.id)) return false;
  let resolved: Agent | undefined;
  for (const a of live) {
    if (a.id === agent.id) resolved = a;
  }
  return !resolved || sameRepoPath(resolved.repoPath, agent.repoPath);
}

/**
 * The fuzzy team picker for one agent. Its entries, in order:
 *   1. each team the agent is NOT on — selecting one adds the agent (`teamAdd`);
 *   2. "Remove from @<team>" for each team the agent IS on — selecting one
 *      opens a confirm dialog, then removes the agent (`teamRemove`);
 *   3. "+ Create new team…" — the same input dialog 'T' uses, which joins the
 *      agent to the new team on success.
 * Teams keep their registry order inside each group.
 */
function showTeamPicker(ctx: ActionCtx, agent: Agent, teams: Array<{ name: string } & Team>) {
  const live = ctx.watcher?.lastAgents ?? [];
  const joined = teams.filter((t) => isRosterMember(t, agent, live));
  const joinable = teams.filter((t) => !joined.includes(t));
  // Each entry carries its own action, so a choice is never matched by its
  // label. The picker is fuzzy-filterable: typing a team name narrows to that
  // team's one entry (a team is in exactly one of the first two groups).
  const entries: Array<{ label: string; run: () => void }> = [
    ...joinable.map((t) => ({ label: t.name, run: () => runAddMember(ctx, agent, t.name) })),
    ...joined.map((t) => ({
      label: `Remove from @${t.name}`,
      run: () => confirmRemoveMember(ctx, t.name, agent, `${agent.repoName}/${agent.id}`),
    })),
    { label: "+ Create new team…", run: () => runCreateTeam(ctx, "", agent) },
  ];
  const items = entries.map((e) => e.label);
  ctx.showDialog({
    type: "fuzzy",
    prompt: `Team for ${agent.id}:`,
    query: "",
    allItems: items,
    filteredIndices: items.map((_, i) => i),
    filteredItems: [...items],
    selectedIndex: 0,
    onSelect: (originalIndex: number) => {
      ctx.closeDialog();
      entries[originalIndex]?.run();
    },
  });
}

/**
 * Confirm, then remove one member with the shared audit and notice flow
 * (§16.4.2). A live row carries its selected repo. An unresolved roster row
 * carries the exact stored id and needs no address lookup.
 * Shared by the manage-team picker, the agent's team picker and the
 * team-member picker.
 */
function confirmRemoveMember(ctx: ActionCtx, teamName: string, member: Agent | string, label: string) {
  ctx.showDialog({
    type: "confirm",
    prompt: `Remove ${label} from @${teamName}?`,
    confirmLabel: "Remove",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        const result = typeof member === "string"
          ? await teamRemoveStoredMember(teamName, member, ctx.repos)
          : await teamRemove(teamName, member, ctx.repos);
        if (result.ok) ctx.setNotice(result.stdout || `Removed ${label} from @${teamName}`, "info");
        else ctx.setNotice(result.stderr || result.stdout || `Remove failed`, "error");
      });
    },
  });
}

/**
 * Shared helper for the 'T' create flow and the 't' "create new team…" branch.
 * Drives the 3-step wizard: name → member multi-select → optional first
 * message. Members get ONE inbound message (the user's first message, if any),
 * NOT N join notices — see `teamAdd`'s `suppressJoinNotice` opt.
 *
 * Step 1 (name): an `input` dialog seeded with `initialValue`. Empty submit
 *   silently aborts. Routes through `teamCreate` so the audit log + channel
 *   system record fire exactly as the CLI does.
 * Step 2 (members): a `multi-select` dialog over the watcher's live agents
 *   formatted as `<repo>/<id> (<state>)`. `preCheckAgent` (the agent 't' was
 *   pressed on; null for 'T') is pre-checked. Each checked member is
 *   added via `teamAdd` with `suppressJoinNotice: true` so members do NOT
 *   receive an inbound "joined the team" message — the audit + channel
 *   system records still fire. Esc rolls back step 1 via `teamDelete`. If
 *   there are no live agents at all, the picker is skipped.
 * Step 3 (first message): a `textarea` dialog. Submitting with a non-empty
 *   buffer fans out via `ctx.teamSend` to every live member. Esc here does
 *   NOT roll back — the team and its members persist with no inbound message.
 */
function runCreateTeam(ctx: ActionCtx, initialValue: string, preCheckAgent: Agent | null) {
  // `preCheckAgent` is the agent 't' was pressed on (null for 'T'). The caller
  // captured it at key time, so step 2's pre-check targets the agent the user
  // intended at the start of the wizard, even if they navigate the tree
  // between steps — and it is the Teams-tree member row's agent when 't' came
  // from one, which the Agents tree may have no row for.
  const createdBy = preCheckAgent?.id ?? ctx.agentTree.selectedAgent?.id ?? "user";

  ctx.showDialog({
    type: "input",
    prompt: "Team name:",
    value: initialValue,
    sanitize: sanitizeAgentNameInput,
    onSubmit: (value: string) => {
      ctx.closeDialog();
      const trimmed = value.trim();
      if (!trimmed) return; // empty → no-op
      ctx.executeAndRefresh(async () => {
        const createResult = await teamCreate(trimmed, { createdBy });
        if (!createResult.ok) {
          // teamCreate already produced a user-readable message (invalid name,
          // reserved-word collision, or already-exists). Surface it verbatim.
          ctx.setNotice(createResult.stderr || createResult.stdout || "Create team failed", "error");
          return;
        }
        // Hand off to step 2 (member picker). The picker takes ownership of
        // status-bar notice production from here on so we can emit a single
        // combined notice at the END of the full wizard.
        openMemberPicker(ctx, trimmed, preCheckAgent);
      });
    },
  });
}

/**
 * Step 2 of the team-creation wizard: a multi-select over live agents. Esc
 * rolls back step 1 via `teamDelete`. If there are no live agents, skips
 * straight to step 3.
 */
function openMemberPicker(ctx: ActionCtx, teamName: string, preCheckAgent: Agent | null) {
  const liveAgents = ctx.watcher?.lastAgents ?? [];
  if (liveAgents.length === 0) {
    // No agents available — skip the picker entirely and hand off straight to
    // step 3, which still opens the textarea so the user can decide whether to
    // type a first message (it'll fan out to zero recipients, but the team
    // exists and the user might want to type the message anyway).
    openFirstMessagePrompt(ctx, teamName, /*addedCount*/ 0, /*addFailures*/ 0);
    return;
  }

  const items = liveAgents.map((a) => `${a.repoName}/${a.id} (${displayState(a.state)})`);
  const checked = liveAgents.map((a) => preCheckAgent?.id === a.id && sameRepoPath(a.repoPath, preCheckAgent.repoPath));

  ctx.showDialog({
    type: "multi-select",
    prompt: `Add members to @${teamName}:`,
    items,
    checked,
    selectedIndex: 0,
    onCancel: () => {
      // Roll back: delete the team we just created so a cancelled wizard
      // leaves no orphan. Emit a notice in both branches so the user can see
      // the cancel actually happened — the dialog vanishing alone is silent.
      //
      // NOTE on rollback race: this is fire-and-forget under executeAndRefresh.
      // If a user re-opens the wizard and recreates a team with the SAME name
      // before this teamDelete commits, the rollback could silently nuke the
      // recreated team. The window is sub-second (one syscall) and the
      // recreate path is at least three keypresses — extremely unlikely in
      // practice. Awaiting before close was rejected as a UI block. Document,
      // don't fix.
      ctx.executeAndRefresh(async () => {
        const delResult = await teamDelete(teamName);
        if (delResult.ok) {
          ctx.setNotice(`Cancelled — team @${teamName} rolled back`, "info");
        } else {
          ctx.setNotice(`Cancelled; rollback failed: ${delResult.stderr || delResult.stdout}`, "error");
        }
      });
    },
    onSubmit: (checkedIndices: number[]) => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        let addedCount = 0;
        let addFailures = 0;
        for (const i of checkedIndices) {
          const agent = liveAgents[i];
          if (!agent) continue;
          const addResult = await teamAdd(teamName, agent, ctx.repos, { suppressJoinNotice: true });
          if (addResult.ok) addedCount++;
          else addFailures++;
        }
        // Hand off to step 3 (optional first message). It owns the final
        // notice so all three steps roll up into one status line.
        openFirstMessagePrompt(ctx, teamName, addedCount, addFailures);
      });
    },
  });
}

/**
 * Step 3 of the team-creation wizard: an optional `textarea` for the first
 * message. Esc / empty submit skip the send. The single combined notice for
 * the whole wizard is emitted from here.
 *
 * NOTE on lastAgents snapshot: step 2 and step 3 each read
 * `ctx.watcher?.lastAgents` independently — if an agent is killed between
 * step-2 add and step-3 send, the recipient count we surface could be lower
 * than the added count. Acceptable for now; the watcher tick is ~1s and the
 * user spends much longer reading the textarea.
 */
function openFirstMessagePrompt(ctx: ActionCtx, teamName: string, addedCount: number, addFailures: number) {
  // The notice for steps 1 + 2 only — appended to in step 3 if a message gets
  // sent. Each branch below sets it as the final status-bar line.
  const memberPlural = addedCount === 1 ? "member" : "members";
  const baseNotice = addedCount > 0
    ? `created team @${teamName} with ${addedCount} ${memberPlural}`
    : `created team @${teamName}`;
  const withFailures = (suffix: string = "") =>
    addFailures > 0
      ? `${baseNotice}${suffix} (${addFailures} add failure${addFailures === 1 ? "" : "s"})`
      : `${baseNotice}${suffix}`;

  ctx.showDialog({
    type: "textarea",
    prompt: `First message to @${teamName}:`,
    buffer: new TextBuffer(),
    focusedButton: "text",
    // Esc on this textarea — treat as "skip the send" rather than silently
    // vanishing. Without this hook the global Esc handler just closes the
    // dialog and the user sees no confirmation that the team + members were
    // actually saved.
    onCancel: () => {
      ctx.setNotice(withFailures(), addFailures > 0 ? "error" : "info");
    },
    onSubmit: (message: string) => {
      ctx.closeDialog();
      const trimmed = message.trim();
      if (!trimmed) {
        // Empty submit — treat like skip; team stays, no send.
        ctx.setNotice(withFailures(), addFailures > 0 ? "error" : "info");
        return;
      }
      // Fan-out via teamSend to every live member of the team. The snapshot
      // is the watcher's last batch (same source we used to populate the
      // multi-select), consistent with what the user saw a moment ago.
      const live = ctx.watcher?.lastAgents ?? [];
      ctx.executeAndRefresh(async () => {
        const sendResult = await ctx.teamSend(teamName, live, trimmed, undefined);
        if (sendResult.ok) {
          // teamSend's stdout typically reads "Sent to N member(s) of @<team>".
          // We surface a recipient count if we can parse it; otherwise we fall
          // back to the addedCount (the wizard's own tally).
          const match = sendResult.stdout.match(/Sent to (\d+) member/);
          const recipients = match?.[1] ?? String(addedCount);
          // Numeric compare so a leading-zero match (e.g. "01") still pluralizes.
          const recipientPlural = Number(recipients) === 1 ? "recipient" : "recipients";
          ctx.setNotice(`${withFailures("")}, sent first message to ${recipients} ${recipientPlural}`, "info");
        } else {
          ctx.setNotice(`${withFailures("")} (send failed: ${sendResult.stderr || sendResult.stdout})`, "error");
        }
      });
    },
  });
}

/**
 * Add an agent to an existing team via `teamAdd` (the CLI path). Routing
 * through teamAdd ensures the join notice fan-out + audit-log entry fire,
 * matching `ib team add <name> <agent-id>` exactly (§16.4.1).
 */
function runAddMember(ctx: ActionCtx, agent: Agent, teamName: string) {
  ctx.executeAndRefresh(async () => {
    const result = await teamAdd(teamName, agent, ctx.repos);
    if (result.ok) ctx.setNotice(result.stdout || `Added ${agent.id} to @${teamName}`, "info");
    else ctx.setNotice(result.stderr || result.stdout || `Add to team failed`, "error");
  });
}

/**
 * 't' on a TEAM anchor in the Teams panel — open a multi-select roster
 * editor listing every live agent. Members already in `team.members` are
 * pre-toggled ON; others OFF. On confirm we diff the new selection against
 * the current roster and call `teamAdd`/`teamRemove` for each change.
 *
 * Routes through `teamAdd`/`teamRemove` so the audit log (§17.4 <team>.log),
 * the channel SYSTEM record (§17.4 channel.jsonl), the §16.4.1 @system
 * reply-protocol onboarding instruction to the newly-added agent, and the
 * per-existing-member join/leave fan-out all fire — same effective behavior
 * as running `ib team add`/`ib team remove` once per change. A batch edit
 * is a UI ergonomic over the dialog, NOT a way to silence notices: a user
 * who toggles N members on should still expect each new member to receive
 * onboarding and each existing member to receive a join notice.
 *
 * Roster constraint: only ids that appear in the dialog (live agents) are
 * eligible for removal. A stale id in `team.members` that has no live
 * Agent record (archived-but-not-pruned, missing meta dir) won't be shown,
 * won't be checked, and must NOT be force-removed on confirm — that would
 * confuse "user did not check" with "row didn't exist."
 */
export function handleManageRoster(ctx: ActionCtx, teamName: string) {
  ctx.executeAndRefresh(async () => {
    const team = await getTeam(teamName);
    if (!team) {
      ctx.setNotice(`team @${teamName} no longer exists`, "error");
      return;
    }
    const liveAgents = ctx.watcher?.lastAgents ?? [];
    if (liveAgents.length === 0) {
      ctx.setNotice("No agents to manage", "error");
      return;
    }
    const items = liveAgents.map((a) => `${a.repoName}/${a.id} (${displayState(a.state)})`);
    const initialChecked = liveAgents.map((a) => isRosterMember(team, a, liveAgents));

    ctx.showDialog({
      type: "multi-select",
      prompt: `Manage roster: @${teamName}`,
      items,
      checked: [...initialChecked],
      selectedIndex: 0,
      onSubmit: (checkedIndices: number[]) => {
        ctx.closeDialog();
        const nextChecked = new Set(checkedIndices);
        const toAdd = liveAgents.filter((_, i) => !initialChecked[i] && nextChecked.has(i));
        const toRemove = liveAgents.filter((_, i) => initialChecked[i] && !nextChecked.has(i));
        if (toAdd.length === 0 && toRemove.length === 0) {
          ctx.setNotice(`Roster unchanged for @${teamName}`, "info");
          return;
        }
        ctx.executeAndRefresh(async () => {
          let added = 0;
          let removed = 0;
          let failures = 0;
          let teamGone = false;
          // The team-gone wrapper signal is the literal `Error: team @<n> not
          // found` stderr line from ib-commands.ts:2727/2755/2763. Detect it
          // explicitly so the disband-mid-dialog race surfaces as "team gone"
          // instead of silently rolling up into the failure count.
          const isTeamGone = (stderr: string): boolean =>
            stderr.includes(`team @${teamName} not found`);
          for (const agent of toAdd) {
            const r = await teamAdd(teamName, agent, ctx.repos);
            if (r.ok) {
              if (r.added) added++;
            } else if (isTeamGone(r.stderr)) { teamGone = true; break; }
            else failures++;
          }
          if (!teamGone) {
            for (const agent of toRemove) {
              const r = await teamRemove(teamName, agent, ctx.repos);
              if (r.ok) {
                if (r.removed) removed++;
              } else if (isTeamGone(r.stderr)) { teamGone = true; break; }
              else failures++;
            }
          }
          if (teamGone) {
            ctx.setNotice(`team @${teamName} no longer exists`, "error");
            return;
          }
          const parts: string[] = [];
          if (added > 0) parts.push(`+${added}`);
          if (removed > 0) parts.push(`-${removed}`);
          const summary = parts.length > 0 ? parts.join(" ") : "no changes";
          const failSuffix = failures > 0 ? ` (${failures} failure${failures === 1 ? "" : "s"})` : "";
          ctx.setNotice(`Updated @${teamName}: ${summary}${failSuffix}`, failures > 0 ? "error" : "info");
        });
      },
    });
  });
}

/**
 * 'x' on a TEAM anchor in the Teams panel — show a manage-team picker. The
 * first option disbands the team (falls through to `handleDisbandTeam`); the
 * remaining options remove a single member each. Per-member labels are
 * `<repo>/<id>` (cross-repo disambiguated, matching the Teams-tree row form,
 * §17.2) when the member's live Agent record is resolvable, falling back to
 * the bare member id otherwise. Each destructive choice is gated by a second
 * confirm dialog before any state change.
 *
 * Reads the team via `getTeam` so an empty team (no members) just shows the
 * "Disband team @<name>" option with no remove rows. If the team vanished
 * between display and selection, the underlying handlers (`handleDisbandTeam`
 * for disband and the team removal helpers) surface the not-found state
 * exactly as if it had vanished mid-`x`.
 *
 * Note on `x` on a team MEMBER row in the Teams tree: that path is NOT routed
 * here. It opens the team-member picker (`handleManageTeamMember`), which
 * offers removing that member from the row's team or retiring the agent (no
 * retire for a per-repo coordinator).
 */
export function handleManageTeam(ctx: ActionCtx, teamName: string) {
  ctx.executeAndRefresh(async () => {
    const team = await getTeam(teamName);
    if (!team) {
      ctx.setNotice(`team @${teamName} no longer exists`, "error");
      return;
    }
    const live = ctx.watcher?.lastAgents ?? [];
    const byId = new Map(live.map((a) => [a.id, a] as const));
    const memberItems = team.members.map((id) => {
      const agent = byId.get(id);
      const label = agent ? `${agent.repoName}/${id}` : id;
      return { member: agent ?? id, label };
    });
    const items = [
      `Disband team @${teamName}`,
      ...memberItems.map((m) => `Remove ${m.label}`),
    ];
    ctx.showDialog({
      type: "select",
      prompt: `Manage team @${teamName}`,
      items,
      selectedIndex: 0,
      onSelect: (index: number) => {
        ctx.closeDialog();
        if (index === 0) {
          handleDisbandTeam(ctx, teamName);
          return;
        }
        const member = memberItems[index - 1]!;
        confirmRemoveMember(ctx, teamName, member.member, member.label);
      },
    });
  });
}

/**
 * 'x' on a team MEMBER row in the Teams tab — show the team-member picker.
 * The first option removes the agent from the team its row sits under (an
 * agent on several teams has one row per team; `teamName` is that row's
 * team), behind a confirm dialog. The second option goes into the retire flow
 * `x` uses on an agent, with its own confirm dialog. Before this picker, `x`
 * here opened the retire confirm straight away, one key press from retiring an
 * agent the user meant to drop from a team.
 *
 * A per-repo coordinator's row gets no Retire option: retiring a repo
 * coordinator is not reachable from a team-member row. Its picker still opens,
 * with the Remove option alone, so `x` behaves the same on every member row.
 *
 * Synchronous (no registry read): the row already names the team and the
 * agent. If the team or the membership is gone by the time the user confirms,
 * `teamRemove` reports it.
 */
export function handleManageTeamMember(ctx: ActionCtx, teamName: string, agent: Agent) {
  const label = `${agent.repoName}/${agent.id}`;
  const canRetire = agent.meta.agentType !== REPO_COORDINATOR_TYPE;
  ctx.showDialog({
    type: "select",
    prompt: `${label} in @${teamName}`,
    items: canRetire
      ? [`Remove ${label} from @${teamName}`, `Retire ${label}…`]
      : [`Remove ${label} from @${teamName}`],
    selectedIndex: 0,
    onSelect: (index: number) => {
      ctx.closeDialog();
      if (index === 0) confirmRemoveMember(ctx, teamName, agent, label);
      else if (index === 1 && canRetire) retireDialog(ctx, localAgentHandle(ctx, agent));
    },
  });
}

/**
 * Disband flow — fans out a closure notice via `teamSend` (so members get the
 * same delivery prefix/audit treatment as any other team broadcast), then
 * deletes the team via the `teamDelete` CLI wrapper. Order matters: the fan-out
 * reads the roster from `teams.json`, so it MUST happen before the delete.
 *
 * Reached from `handleManageTeam` (the `x`-on-team-anchor entry point) when the
 * user picks the "Disband team @<name>" option, OR from any future call site
 * that wants the bare disband flow. Shows a confirm dialog before the
 * destructive action.
 *
 * Uses the `teamDelete` CLI wrapper (not the bare `deleteTeam` registry
 * primitive) so the registry delete + channel/log cleanup (§17.4 cleanup
 * default) match `ib team delete` exactly — a later `ib team create` of the
 * same name starts with a clean channel rather than inheriting the disbanded
 * predecessor's history (including the closure notice teamSend just appended
 * to the channel file).
 */
export function handleDisbandTeam(ctx: ActionCtx, teamName: string) {
  ctx.showDialog({
    type: "confirm",
    prompt: `Disband team @${teamName}? Members will be notified.`,
    confirmLabel: "Disband",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        const team = await getTeam(teamName);
        if (!team) {
          ctx.setNotice(`team @${teamName} no longer exists`, "error");
          return;
        }
        const members = team.members;
        const closureMessage = `team @${teamName} has been disbanded`;
        // Fan out BEFORE deleting — `teamSend` re-reads the roster from
        // `teams.json` under its own lock and would find an empty roster (or
        // a not-found error) if we deleted first. The `live` list is a hint
        // set; `teamSend`'s lazy-prune resolves the canonical recipients.
        // opts is left undefined to match the 's'-key team-send call shape —
        // resolveTeamSenderId tags a falsy fromAgent with the configured
        // user.name (the CLI/human send path).
        const live = ctx.watcher?.lastAgents ?? [];
        const sendResult = await ctx.teamSend(teamName, live, closureMessage, undefined);
        const deleteResult = await teamDelete(teamName);
        if (!deleteResult.ok) {
          // Team vanished between getTeam and teamDelete — race with another
          // mutator. The fan-out already ran against the live roster, so just
          // surface the unusual state.
          ctx.setNotice(`team @${teamName} no longer exists`, "error");
          return;
        }
        const sendOk = sendResult.ok;
        const sendNote = sendOk ? "" : ` (notify failed: ${sendResult.stderr || sendResult.stdout})`;
        ctx.setNotice(`disbanded team @${teamName} (${members.length} members notified)${sendNote}`, "info");
      });
    },
  });
}

/** `m` on an agent, local or remote: the merge check, then the merge confirm with its keep checkbox. */
export function handleMerge(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  if (!handle) return;
  ctx.executeAndRefresh(async () => {
    const output = await handle.mergeCheck();
    // Asked here, with no await before showDialog: a peer's check opens
    // nothing once another dialog is open or another row is selected.
    if (output === null || !handle.canOpenResult()) return;
    const checkbox = { label: "Keep agent after merge", checked: false };
    ctx.showDialog({
      type: "confirm",
      prompt: `Merge ${handle.label}?\n${output}`,
      confirmLabel: "Merge",
      focusedButton: "cancel",
      checkbox,
      onYes: () => {
        ctx.closeDialog();
        ctx.executeAndRefresh(() => handle.merge(checkbox.checked));
      },
    });
  });
}

/**
 * What the send dialog sends to (plan Phases 5 and 12): a local agent, a
 * per-repo coordinator, or a remote agent or peer coordinator, and for an
 * agent the fan-out its `To:` field can pick instead.
 */
interface SendDialogTarget {
  allowSchedule?: boolean;
  /** The dialog's title: `Send message to <target>:`. */
  title: string;
  /**
   * Send the trimmed draft and show the outcome as a notice, calling
   * `controls.accepted()` once the recipient accepts it. The dialog stays
   * frozen until the returned promise settles; returning nothing means the
   * send ended at once.
   */
  send(text: string, controls: SendDialogControls): Promise<unknown> | void;
  /**
   * When set, the dialog has the `To:` field (send-target.ts), and a choice
   * other than this agent sends with this instead of `send`, under the same
   * contract.
   */
  fanOut?(choice: FanOutChoice, text: string, controls: SendDialogControls): Promise<unknown> | void;
  /** When set, the dialog has [Send Esc], which runs this. */
  sendEsc?: () => void;
}

export async function handleWatchBounce(ctx: Pick<ActionCtx, "setNotice">): Promise<void> {
  try {
    const result = await requestWatchBounceCtx.fn();
    ctx.setNotice(result.ok ? BOUNCE_STARTED_NOTICE : result.stderr, result.ok ? "info" : "error");
  } catch (err) {
    ctx.setNotice(`Bounce failed: ${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

/**
 * The one send dialog, local and remote. Send with an empty draft closes it
 * with `Send cancelled`, so no attachment is copied. While a send is in
 * flight the dialog is frozen: a second Send is ignored, the `To:` field does
 * not move, and Esc does only what the send set. It closes when the
 * recipients accept and keeps the draft otherwise. A send that is pending in
 * the header alert (a remote one, or a fan-out with remote recipients, SPEC
 * §20.5) closes it at once instead, since it waits on whole transfers; when
 * that send then fails or is cancelled, the dialog comes back with its draft,
 * its `To:` choice and its fan-out ledger, unless another dialog is open by
 * then.
 */
function showSendDialog(ctx: ActionCtx, target: SendDialogTarget) {
  const dialog: Extract<NonNullable<DialogState>, { type: "textarea" }> = {
    type: "textarea",
    prompt: target.title,
    allowSchedule: target.allowSchedule,
    buffer: new TextBuffer(),
    focusedButton: "text",
    ...(target.fanOut ? { target: newSendTargetField() } : {}),
    ...(target.sendEsc ? { onSendEsc: target.sendEsc } : {}),
    onSubmit: (message: string, delayMinutes?: number) => {
      if (dialog.inFlight) return;
      const trimmed = message.trim();
      if (!trimmed) { ctx.closeDialog(); ctx.setNotice("Send cancelled", "info"); return; }
      if (trimmed === BOUNCE_COMMAND) {
        if (delayMinutes) { ctx.setNotice("Cannot schedule a dashboard restart", "error"); return; }
        ctx.closeDialog();
        void handleWatchBounce(ctx);
        return;
      }
      let pending = false;
      let accepted = false;
      const controls: SendDialogControls = {
        delayMinutes,
        setCancel: (cancel) => { dialog.onCancelInFlight = cancel; },
        setNote: (note) => { dialog.inFlightNote = note; },
        pending: () => {
          pending = true;
          if (ctx.dialog === dialog) ctx.closeDialog();
        },
        accepted: () => {
          accepted = true;
          // A pending send's dialog has closed already, and another may be open now.
          if (!pending) ctx.closeDialog();
        },
      };
      const choice = dialog.target?.choice ?? "agent";
      dialog.inFlight = true;
      const running = choice !== "agent" && target.fanOut ? target.fanOut(choice, trimmed, controls) : target.send(trimmed, controls);
      if (!running) { dialog.inFlight = false; return; }
      void running.finally(() => {
        dialog.inFlight = false;
        dialog.onCancelInFlight = undefined;
        dialog.inFlightNote = undefined;
        if (pending && !accepted && !ctx.dialog) ctx.showDialog(dialog);
        ctx.tui?.requestRender();
      });
    },
  };
  ctx.showDialog(dialog);
}

/** The busy pause's timer (send-fanout.ts); tests replace it with setFanOutTimerForTests. */
let fanOutTimer = (ms: number, fn: () => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

/** Replace the fan-out's busy-pause timer; returns a function that restores it. */
export function setFanOutTimerForTests(timer: typeof fanOutTimer): () => void {
  const previous = fanOutTimer;
  fanOutTimer = timer;
  return () => { fanOutTimer = previous; };
}

/**
 * The one picker of a fan-out (fanout-attachments.ts) in place of the frozen
 * `s` dialog, which comes back when it closes, as a remote send's path dialog
 * does. Aborting `signal` closes it.
 */
function chooseFanOutPaths(ctx: ActionCtx, picker: FanOutPicker, signal: AbortSignal): Promise<Set<string> | null> {
  const previous = ctx.dialog;
  return choosePaths({
    ...picker, signal, openDialog: () => ctx.dialog,
    showDialog: (dialog) => ctx.showDialog(dialog),
    closeDialog: () => {
      ctx.closeDialog();
      if (previous) ctx.showDialog(previous);
    },
  });
}

/**
 * An `s` dialog's fan-out (plan Phase 12, SPEC §20.5): a send to all, local
 * or remote agents, with the ledger of the dialog's draft. `checkout` is the
 * selected agent's repo on this machine, which attachment paths resolve
 * against; undefined for a remote agent whose repo is not registered here.
 *
 * - The startup caller decision refuses All and Remote before anything else,
 *   local recipients included, and the dialog keeps its draft.
 * - A choice that reaches nobody closes the dialog with its notice.
 * - A Send that finds every recipient already in the ledger (accepted or
 *   unknown) sends nothing, closes the dialog and shows the notice.
 */
function fanOutSend(ctx: ActionCtx, checkout: string | undefined): NonNullable<SendDialogTarget["fanOut"]> {
  const ledger = new FanOutLedger();
  return (choice, text, controls) => {
    const denial = choice === "local" ? null : ctx.peerService?.remoteStartDenial ?? null;
    if (denial !== null) { ctx.setNotice(remoteSendDenial(denial), "error"); return; }
    ledger.useDraft(text);
    const recipients = fanOutRecipients(choice, {
      flatList: ctx.agentTree.flatList, machineName: ctx.agentTree.machineName, remoteRows: ctx.agentTree.remoteAgentRows(),
    });
    if (!recipients.length) { ctx.closeDialog(); ctx.setNotice(noRecipientsNotice(choice), "error"); return; }
    const unsent = ledger.unsent(recipients);
    if (!unsent.length) {
      controls.accepted();
      const notice = fanOutNotice(ledger);
      ctx.setNotice(notice.text, notice.kind);
      return;
    }
    return ctx.executeAndRefresh(() => runFanOut(ctx, { text, checkout, recipients: unsent, ledger, controls }));
  };
}

/**
 * One Send of a fan-out: the one attachment decision, then the round, then
 * its notice. It is registered with the dashboard at once (`trackFanOut`),
 * so shutdown stops it from Send on and waits for its cleanup up to the 2 s
 * quit bound (`shutdownPeerTransfers`); past the bound the process exits, the
 * remote staging is left to the next startup's sweep and an unaccepted local
 * copy to OS cleanup. With remote recipients it shows as one pending entry in
 * the header alert from when the picker closes (the dialog closes then, as a
 * remote send's does); a local-only one never shows and keeps the dialog
 * frozen, where Esc cancels its remainder. Every recipient accepted closes
 * the dialog. The remote staging is released once, after the round, and on
 * every early return. The local copy stays once a local recipient of this
 * round has accepted a message that refers to it; otherwise it is removed
 * after the round's last delivery has ended, or on an early return after
 * preparation, since each Send copies for itself.
 */
async function runFanOut(ctx: ActionCtx, send: {
  text: string; checkout: string | undefined; recipients: FanOutRecipient[]; ledger: FanOutLedger; controls: SendDialogControls;
}) {
  const { text, checkout, recipients, ledger, controls } = send;
  const remoteCount = recipients.filter((r) => r.kind === "remote").length;
  const fanOut = new PendingFanOut(recipients.length);
  ctx.trackFanOut(fanOut);
  const staging = fanOut.controller;
  const showPending = () => {
    if (!remoteCount || fanOut.visible) return;
    fanOut.show();
    controls.pending();
    ctx.tui?.requestRender();
  };
  // Esc in the frozen dialog cancels, once, and its hint goes: every fan-out while
  // it looks for attachments (as a single remote send does), and a local-only one
  // until it ends. One with remote recipients closes the dialog once its entry shows.
  const cancelOnce = (cancel: () => void) => controls.setCancel(() => {
    cancel();
    controls.setCancel(undefined);
    ctx.tui?.requestRender();
  });
  cancelOnce(() => staging.abort(new Error("Send cancelled")));
  let attachments: FanOutAttachments | null = null;
  try {
    try {
      attachments = await prepareFanOutAttachments({
        text, checkout, localCount: recipients.length - remoteCount, remoteCount, signal: staging.signal,
        choose: async (picker) => {
          const selected = await chooseFanOutPaths(ctx, picker, staging.signal);
          // Staging what was checked can take a while: show it as pending meanwhile.
          if (selected?.size) showPending();
          return selected;
        },
        onCleanupError: (err) => ctx.addError?.(`Outgoing attachment cleanup failed: ${err}`),
      });
    } catch (err) {
      if (staging.signal.aborted) ctx.setNotice("Send cancelled", "info");
      else ctx.setNotice(err instanceof Error ? err.message : String(err), "error");
      return;
    }
    if (!attachments || staging.signal.aborted) { ctx.setNotice("Send cancelled", "info"); return; }
    showPending();
    const { localText, remote } = attachments;
    const round = startFanOut(recipients, ledger, {
      sendLocal: async (r) => (await sendStagedMessage(r.agent, localText, { cwd: "/", attachmentBaseDir: r.agent.repoPath })).ok,
      sendRemote: (r, transfer) => {
        const service = ctx.peerService;
        if (!service) throw new Error("Remote messaging is unavailable");
        // A fresh header (a new UUID) per recipient, all streaming from the one staging.
        const header = textHeader(remoteMessageTarget(r.row), remote.text, { kind: "user" });
        header.files = remote.files;
        if (remote.noPassthrough) header.noPassthrough = true;
        return service.sendRemoteMessage(r.peerId, header, "dashboard", { filesDir: remote.filesDir, ...transfer });
      },
      setTimer: fanOutTimer,
      onChange: () => ctx.tui?.requestRender(),
    }, remote.totalBytes);
    fanOut.round = round;
    if (!remoteCount) cancelOnce(() => round.cancel());
    const summary = await round.done;
    const notice = fanOutNotice(ledger, summary);
    ctx.setNotice(notice.text, notice.kind);
    // The dialog closes only once no recipient is failed or cancelled.
    if (!summary.failed && !summary.cancelled) controls.accepted();
  } finally {
    // Once the round is done (it never rejects), its last local delivery has ended.
    if (fanOut.round) await fanOut.round.done;
    if (!fanOut.round?.acceptedCount("local")) await attachments?.discardLocalCopy();
    await attachments?.release();
    fanOut.finish();
  }
}

/** The repo of this machine with `registryName`, which matches across machines ignoring case (SPEC §20.5). */
function localRepoNamed(ctx: ActionCtx, registryName: string): RepoEntry | undefined {
  return ctx.repos.find((r) => r.name.toLowerCase() === registryName.toLowerCase());
}

export function handleSend(ctx: ActionCtx) {
  // A remote agent or peer coordinator (SPEC §20.5); a remote-only header takes no message.
  const remote = selectedRemoteRow(ctx);
  if (remote) {
    if (!remote.recipient) return;
    const { sendLabel, send, sendEsc } = remote.recipient;
    // A remote agent's dialog has the `To:` field; a peer coordinator's does not.
    const row = ctx.remoteSelection?.kind === "remote-agent" && remote.agent && ctx.remoteSelection.remote.agentType !== REPO_COORDINATOR_TYPE
      ? ctx.remoteSelection : null;
    showSendDialog(ctx, {
      title: `Send message to ${sendLabel}:`,
      send,
      sendEsc,
      ...(row ? { fanOut: fanOutSend(ctx, localRepoNamed(ctx, row.remote.repoRegistryName)?.path) } : {}),
    });
    return;
  }
  // §17.3a: team-target branch — when the Teams tree OWNS THE ACTIVE
  // SELECTION (Phase 2, §17.1) AND a team anchor is selected, open a
  // `Send message to @<team>:` dialog and route through `teamSend` (§16.4
  // fan-out). A team MEMBER selection (kind:"agent") is INTENTIONALLY NOT
  // routed here — it falls through to the point-to-point agent-send path
  // below (§17.3 child-agent-indistinguishable). Phase 2 (§17.1) keys this
  // off `activeSelectionSource`, matching the dashboard's effective-selection
  // resolver (`syncSelectedAgent`).
  const teamsActive = ctx.activeSelectionSource === "teams";
  const teamSel = teamsActive ? ctx.teamsTree.selection : null;
  if (teamSel?.kind === "team") {
    handleSendToTeam(ctx, teamSel.teamName);
    return;
  }
  // System coordinator: send via tmux send-keys with sanitizeTmuxInput
  if (ctx.agentTree.isSystemCoordinatorSelected) {
    handleSendToCoordinator(ctx);
    return;
  }
  // Per-repo coordinator: when a repo header is selected and has a coordinator agent
  const repoCoord = ctx.rightPane.repoCoordinatorAgent;
  if (ctx.agentTree.selectedRepoHeader && repoCoord) {
    if (repoCoord.state === "stopped") {
      ctx.setNotice(`Coordinator ${repoCoord.id} is not running`, "error");
      return;
    }
    handleSendToRepoCoordinator(ctx, repoCoord);
    return;
  }
  // §17.3 child-agent-indistinguishable: a team-member selection from the
  // Teams panel is `{ kind: "agent" }` — let it fall through to the same
  // point-to-point send path as an Agents-panel selection. The dashboard's
  // effective-selection resolver (activeSelectionSource-aware after Phase 2,
  // §17.1) has already populated `rightPane.agent`/`tmuxPane.agent`/
  // `infoPanel.agent` from the Teams-tree member selection when the Teams
  // tree is the active source; here we read it back through `teamSel` so the
  // send target is correct without going through the agentTree.
  const agent = teamSel?.kind === "agent" ? teamSel.agent : ctx.agentTree.selectedAgent;
  if (!agent) return;
  const handle = localAgentHandle(ctx, agent);
  showSendDialog(ctx, {
    title: `Send message to ${handle.sendLabel}:`,
    allowSchedule: true,
    send: handle.send,
    fanOut: fanOutSend(ctx, agent.repoPath),
    sendEsc: handle.sendEsc,
  });
}

/**
 * §17.3a: open a `Send message to @<team>:` dialog. On submit, resolve the
 * team's members from the dashboard's `lastAgents` (the same source the
 * Teams tree already uses) and call `ctx.teamSend` (the fan-out path, §16.4).
 * The `To:` target field is intentionally omitted — a team send already
 * fans out, so the all-agents broadcast is a separate, repo-wide concern.
 *
 * fromAgent is left undefined: a `s`-key send from the dashboard is a CLI/
 * human send (resolveTeamSenderId in `teamSend` will tag it with `user.name`
 * when configured). This matches `ib send @<team>` from a non-agent shell.
 */
function handleSendToTeam(ctx: ActionCtx, teamName: string) {
  // The dialog is frozen while a send is in flight (no re-submit, no cancel) and
  // the draft is kept on failure. `acceptedRecipients` accumulates the members
  // that have accepted across identical-draft retries so a partial failure
  // resends only the members that have not yet accepted (fed back to `teamSend`
  // as `skipRecipientIds`). It is scoped to `acceptedKey` (the exact message) and
  // reset when the draft text changes, so an EDITED message goes to EVERY member.
  const acceptedRecipients = new Set<string>();
  let acceptedKey = "";
  const dialog: Extract<NonNullable<DialogState>, { type: "textarea" }> = {
    type: "textarea",
    prompt: `Send message to @${teamName}:`,
    buffer: new TextBuffer(),
    focusedButton: "text",
    onSubmit: (message: string) => {
      if (dialog.inFlight) return;
      const trimmed = message.trim();
      if (!trimmed) { ctx.closeDialog(); ctx.setNotice("Send cancelled", "info"); return; }
      if (trimmed === BOUNCE_COMMAND) {
        ctx.closeDialog();
        void handleWatchBounce(ctx);
        return;
      }
      // A changed draft is a new message — resend to everyone, never skip
      // recipients accepted for a different text.
      if (trimmed !== acceptedKey) { acceptedRecipients.clear(); acceptedKey = trimmed; }
      // Resolve member ids → live Agent records from the watcher's last batch
      // (the same source that fed flattenTeamsTree, so the set is consistent
      // with what the user just saw in the Teams panel). `teamSend` re-prunes
      // dead members under its own lock — this is a hint set, not authoritative.
      const live = ctx.watcher?.lastAgents ?? [];
      dialog.inFlight = true;
      void ctx.executeAndRefresh(async () => {
        const result = await ctx.teamSend(teamName, live, trimmed, {
          stageAttachments: true,
          skipRecipientIds: acceptedRecipients.size > 0 ? [...acceptedRecipients] : undefined,
        });
        // Remember who accepted this round so a retry never resends them.
        for (const id of result.acceptedRecipientIds ?? []) acceptedRecipients.add(id);
        if (result.ok) {
          // Close only when the whole fan-out accepted.
          ctx.closeDialog();
          ctx.setNotice((result.stdout || `Sent to @${teamName}`), "info");
        } else {
          // Keep the draft; the accepted set makes a retry resend only the rest.
          ctx.setNotice(`Send failed: ${result.stderr || result.stdout}`, "error");
        }
      }).finally(() => { dialog.inFlight = false; });
    },
  };
  ctx.showDialog(dialog);
}

function handleSendToCoordinator(ctx: ActionCtx) {
  showSendDialog(ctx, {
    title: "Send message to coordinator:",
    allowSchedule: true,
    sendEsc: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        const ok = await sendSystemCoordinatorEscape();
        if (ok) ctx.setNotice("Sent Esc to coordinator", "info");
        else ctx.setNotice("Failed to send Esc to coordinator", "error");
      });
    },
    send: (trimmed, controls) => {
      const { delayMinutes } = controls;
      // /restart and /respawn tear down and rebuild the system coordinator with
      // a FRESH session (cleared marker) rather than being typed into Claude's
      // prompt — parity with the Telegram dispatch and the coordinator chat box.
      if (isCoordinatorRestartCommand(trimmed)) {
        if (delayMinutes) { ctx.setNotice("Cannot schedule a coordinator restart", "error"); return; }
        controls.accepted();
        ctx.setNotice("Restarting coordinator (fresh)…", "info");
        ctx.executeAndRefresh(async () => {
          const ready = await restartSystemCoordinatorFresh();
          ctx.coordinatorPane.resetForAgent();
          ctx.setNotice(
            ready
              ? "Coordinator restarted with a fresh session"
              : "Coordinator restart did not reach ready marker",
            ready ? "info" : "error",
          );
        });
        return;
      }
      const sanitized = sanitizeTmuxInput(trimmed);
      // Keep immediate sends closed even on failure. An inline drain can
      // fail after enqueue, leaving the coordinator poll to retry delivery.
      if (!delayMinutes) controls.accepted();
      return ctx.executeAndRefresh(async () => {
        const { sendToSystemCoordinator } = await import("../index");
        const sendResult = await sendToSystemCoordinator(sanitized, {
          fromAgent: "", cwd: "/",
          ...(delayMinutes && { deliverAtMs: Date.now() + delayMinutes * 60_000 }),
        });
        if (!sendResult.ok) { ctx.setNotice("Failed to send to coordinator", "error"); return; }
        if (delayMinutes) controls.accepted();
        ctx.setNotice(delayMinutes ? `Scheduled for coordinator in ${delayMinutes} min` : "Sent to coordinator", "info");
      });
    },
  });
}

/**
 * The send dialog for a per-repo coordinator, `Send message to <id>
 * (coordinator):`. A repo coordinator is a normal repository agent (not the
 * global @system coordinator), so its human sends stage like any other. It has
 * [Send Esc] but no `To:` target field.
 */
function handleSendToRepoCoordinator(ctx: ActionCtx, agent: Agent) {
  const handle = localAgentHandle(ctx, agent);
  showSendDialog(ctx, {
    title: `Send message to ${handle.sendLabel} (coordinator):`,
    allowSchedule: true,
    send: handle.send,
    sendEsc: handle.sendEsc,
  });
}

/**
 * 'b' — add an entry to the selected agent's settings.local.json allow list,
 * or (Tab) flip its sub-agent spawning. A remote agent gets the same dialog,
 * and its machine makes the change (SPEC §20.4 "Remote permissions").
 */
export function handleAddPermission(ctx: ActionCtx) {
  const handle = permissionTarget(ctx);
  if (!handle) return;
  // Read the target's current effective spawn capability for the toggle label,
  // then open the dialog with the text input focused by default.
  void handle.readSpawnCapability().then((canSpawn) => {
    // Asked here, in the continuation that opens the dialog: a peer's read
    // opens nothing once another dialog is open or another row is selected.
    if (canSpawn === null || !handle.canOpenResult()) return;
    showAddPermissionDialog(ctx, handle.label, canSpawn, (change) => handle.changePermission(change));
  });
}

/**
 * Whose permissions `b` changes: the selected agent, local or remote, or the
 * coordinator of a selected local repo header (`No coordinator for this repo`
 * without one). Null for anything else.
 */
function permissionTarget(ctx: ActionCtx): AgentHandle | null {
  const handle = selectedAgentHandle(ctx);
  if (handle || ctx.agentTree.isSystemCoordinatorSelected || !ctx.agentTree.selectedRepoHeader) return handle;
  const coordinator = ctx.rightPane.repoCoordinatorAgent;
  if (!coordinator) {
    ctx.setNotice("No coordinator for this repo", "error");
    return null;
  }
  return localAgentHandle(ctx, coordinator);
}

/**
 * The 'b' dialog for `label`, local or remote: Enter adds the typed entry,
 * the toggle flips `canSpawn`. `change` makes one change, and its outcome
 * becomes the notice.
 */
function showAddPermissionDialog(
  ctx: ActionCtx,
  label: string,
  canSpawn: boolean,
  change: (change: { allow: string } | { canSpawnChildren: boolean }) => Promise<PermissionChangeResult>,
) {
  const report = (outcome: Promise<PermissionChangeResult>, done: string, changed: string) => {
    outcome.then((result) => {
      if (!result.ok) ctx.setNotice(result.error, "error");
      else if (result.notifyError !== undefined) ctx.setNotice(`${changed}, but notify failed: ${result.notifyError}`, "error");
      else ctx.setNotice(done, "info");
    }).catch((err) => {
      ctx.setNotice(`Failed: ${(err as Error).message}`, "error");
    });
  };
  ctx.showDialog({
    type: "add-permission",
    prompt: `Add permission to ${label}:`,
    value: "",
    focused: "input",
    canSpawnChildren: canSpawn,
    onSubmit: (value) => {
      ctx.closeDialog();
      const entry = value.trim();
      if (!entry) { ctx.setNotice("Permission add cancelled", "info"); return; }
      if (!isValidToolList(entry)) {
        ctx.setNotice(INVALID_PERMISSION_ENTRY, "error");
        return;
      }
      report(change({ allow: entry }), `Added ${entry} to ${label} allow list`, `Added ${entry}`);
    },
    onToggleSpawn: () => {
      // Flip the current effective capability and persist as a per-agent override.
      const next = !canSpawn;
      ctx.closeDialog();
      report(
        change({ canSpawnChildren: next }),
        next ? `Enabled sub-agent spawning for ${label}` : `Disabled sub-agent spawning for ${label}`,
        `Toggled spawn for ${label}`,
      );
    },
  });
}

/**
 * 'a' — infer repo from current selection, fallback to first repo. A remote
 * agent or a remote-only header opens the form for its repo (SPEC §20.5).
 */
export function handleNewAgent(ctx: ActionCtx) {
  const remote = selectedRemoteRow(ctx)?.newAgentRepo;
  if (remote) {
    showNewAgentFormDialog(ctx, remote.local, remote.registryName, remote.displayName);
    return;
  }
  const path = ctx.agentTree.selectedAgent?.repoPath ?? ctx.agentTree.selectedRepoPath;
  const repo = ctx.repos.find(r => r.path === path)
    ?? ctx.repos.find(r => repoDisplayName(r) === ctx.agentTree.selectedRepoHeader)
    ?? ctx.repos[0];
  if (!repo) { ctx.setNotice("No repos registered", "error"); return; }
  showNewAgentFormDialog(ctx, repo, repo.name, repoDisplayName(repo));
}

/**
 * Order the new-agent form's Type cycle: alphabetical, except the per-repo
 * coordinator type goes last. A coordinator is one per repo, so a Space press
 * that lands on it by accident makes the form a no-op when one already exists
 * ("Coordinator already exists"). Keeping it last also keeps the built-in
 * cycle from `manager` as manager → worker → repo-coordinator. Applies to the
 * TUI form only; `ib list-types` and the other users of the list keep the
 * alphabetical order.
 */
export function newAgentFormTypeOrder(typeNames: string[]): string[] {
  const others = typeNames.filter((name) => name !== REPO_COORDINATOR_TYPE);
  return others.length === typeNames.length ? others : [...others, REPO_COORDINATOR_TYPE];
}

function showNewAgentFormDialog(ctx: ActionCtx, repo: RepoEntry | null, registryName: string, displayName: string) {
  const service = ctx.peerService;
  const machines = () => {
    const peers = (service?.view().links ?? []).filter(link => link.connected &&
      link.repos?.some(r => r.registryName.toLowerCase() === registryName.toLowerCase()));
    return [
      ...(repo ? [{ id: null, name: "This machine" }] : []),
      ...peers.map(({ id, name }) => ({ id, name })),
    ];
  };
  const machine = machines()[0];
  if (!machine) {
    ctx.setNotice(`No connected machine has ${displayName}`, "error");
    return;
  }
  // Read the names of available spawnable agent types synchronously so the
  // dialog can open immediately. Layer-only types (e.g. `_all`, `_non_coordinator`)
  // are filtered out — they act only as permission/prompt layers. Falls back to
  // embedded defaults when the on-disk types directory is missing.
  const availableTypes = newAgentFormTypeOrder(listSpawnableTypeNamesSync());
  const defaultType = resolveDefaultAgentType(repo?.defaultAgentType, availableTypes);
  // An agent made from the Favorites tab becomes a favorite, so it stays in
  // that view (SPEC §17.1). Read when the form opens: the tab the user was
  // looking at when they pressed `a`.
  const favoriteOnCreate = ctx.sidebarMode === "favorites";

  const form: Extract<DialogState, { type: "new-agent-form" }> = {
    type: "new-agent-form",
    repoName: displayName,
    get remoteStartDenial() { return service?.remoteStartDenial ?? null; },
    get otherRemoteStartPending() { return ctx.remoteStartPending && !this.inFlight; },
    machines,
    machine,
    name: "",
    agentType: defaultType,
    availableTypes,
    buffer: new TextBuffer(),
    focused: "name",
    onSubmit: async (name, agentType, prompt) => {
      if (form.inFlight) return;
      if (syncNewAgentMachine(form) || !form.machine) {
        ctx.tui?.requestRender();
        return;
      }
      const target = form.machine;
      if (target.id !== null && service) {
        if (form.remoteStartDenial !== null) return;
        if (ctx.remoteStartPending) return;
        // Held through the path dialog, so no other start slips in while it is open.
        ctx.remoteStartPending = true;
        form.inFlight = target.name;
        form.error = undefined;
        ctx.tui?.requestRender();
        const controller = new AbortController();
        const done = Promise.withResolvers<void>();
        const pending: NonNullable<ActionCtx["remoteStart"]> = { controller, done: done.promise };
        ctx.remoteStart = pending;
        let staged: StagedPeerAttachments | undefined;
        let failure: string | undefined;
        try {
          // This machine's checkout of the same registry name, if any (SPEC §20.5).
          const { candidates } = await peerAttachmentCandidates(prompt, repo?.path);
          controller.signal.throwIfAborted();
          let paths: PeerAttachmentCandidate[] = [];
          if (candidates.length) {
            // A form dismissed while the paths were found has nothing to come back to.
            const selected = ctx.dialog === form ? await choosePeerStartPaths(ctx, candidates, target.name, controller.signal) : null;
            if (!selected) {
              ctx.setNotice("New agent cancelled", "info");
              return;
            }
            paths = candidates.filter(candidate => selected.has(candidate.argument));
          }
          // Handed off: the header alert carries the start, and a failure brings the form back.
          const progress: TransferProgress = pending.progress = { peerName: target.name, bytes: 0, sent: false };
          if (ctx.dialog === form) ctx.closeDialog();
          ctx.tui?.requestRender();
          if (paths.length) {
            staged = await stagePeerAttachments(paths, {
              signal: controller.signal, onCleanupError: err => ctx.addError?.(`Outgoing attachment cleanup failed: ${err}`),
            });
            progress.total = staged.files.reduce((sum, file) => sum + file.size, 0);
          }
          const id = await service.startRemoteAgent(target.id, {
            repo: registryName, type: agentType, name: name.trim() || undefined, prompt, files: staged?.files,
          }, {
            filesDir: staged?.filesDir, signal: controller.signal,
            onProgress: bytes => { progress.bytes = bytes; ctx.tui?.requestRender(); },
            onSent: () => { progress.sent = true; ctx.tui?.requestRender(); },
          });
          ctx.setNotice(`Created agent ${cleanRemoteText(id)} on ${target.name}`, "info");
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          failure = `Remote start on ${target.name}: ${detail}`;
        } finally {
          try { await staged?.cleanup(); }
          finally {
            ctx.remoteStart = null;
            done.resolve();
            ctx.remoteStartPending = false;
            form.inFlight = undefined;
            if (failure !== undefined) {
              if (ctx.dialog === form) form.error = failure;
              // Handed off: the form comes back with its draft, unless another dialog took its place.
              else if (pending.progress && !ctx.dialog) { form.error = failure; ctx.showDialog(form); }
              else ctx.setNotice(failure, "error");
            }
            ctx.tui?.requestRender();
          }
        }
        return;
      }
      if (!repo) return;
      const opts: NewAgentOptions = {};
      if (name.trim()) opts.name = name.trim();
      if (agentType) opts.type = agentType;
      form.error = undefined;
      form.inFlight = repoDisplayName(repo);
      ctx.executeAndRefresh(async () => {
        await promptAndStageAttachmentsIfNeeded({
          text: prompt,
          baseDir: repo.path,
          showDialog: (dialog) => ctx.showDialog(dialog),
          closeDialog: () => ctx.showDialog(form),
          setNotice: (text, kind) => ctx.setNotice(text, kind),
          onConfirm: async (processedPrompt, stagedDirectory) => {
            const result = await newAgent(repo.path, processedPrompt, opts);
            if (result.ok) {
              if (ctx.dialog === form) ctx.closeDialog();
              // newAgent's stdout is the new agent's id; its row is keyed by the
              // repo's registry name (SPEC §17.1). A coordinator has no row in
              // the Agents tree, so `.` could never unfavorite it.
              if (favoriteOnCreate && agentType !== REPO_COORDINATOR_TYPE) {
                ctx.addFavorite(fullyQualifiedAgentId(ctx.agentTree.machineName, repo.name, result.stdout.trim()));
              }
              ctx.pendingSelectNewestInRepo = repo.path;
              ctx.setNotice(`Created new agent in ${repoDisplayName(repo)}`, "info");
            } else {
              const failure = `New agent failed: ${result.stderr || result.stdout}`;
              if (ctx.dialog === form) form.error = failure;
              else ctx.setNotice(failure, "error");
              if (stagedDirectory) {
                await rm(stagedDirectory, { recursive: true, force: true }).catch(err => {
                  ctx.addError?.(`Could not remove staged attachments: ${err}`);
                });
              }
            }
          },
          onCancel: () => {
            ctx.setNotice("New agent cancelled", "info");
          },
        }).finally(() => { form.inFlight = undefined; });
      });
    },
  };
  ctx.showDialog(form);
}

/**
 * The path dialog of a remote start (SPEC §20.5), every path unchecked at
 * first. It takes the frozen form's place, and the form comes back with its
 * draft when it closes. The checked paths, or null when the user cancels or
 * `signal` (the start's, which dashboard shutdown aborts) is aborted.
 */
function choosePeerStartPaths(ctx: ActionCtx, candidates: readonly PeerAttachmentCandidate[], peerName: string, signal: AbortSignal): Promise<Set<string> | null> {
  const previous = ctx.dialog;
  return choosePaths({
    paths: candidates.map(candidate => candidate.argument),
    prompt: peerAttachmentPrompt(peerName),
    signal, openDialog: () => ctx.dialog,
    showDialog: dialog => ctx.showDialog(dialog),
    closeDialog: () => {
      ctx.closeDialog();
      if (previous) ctx.showDialog(previous);
    },
  });
}

/**
 * What the answer dialog needs from the machine that asked (plan Phase 5):
 * the asking agent on this machine or on a paired one (SPEC §20.5).
 */
interface AnswerTarget {
  /** The asker as the dialog and its notices name it: `<id>`, or `<machine>/<id>` for a peer's question. */
  label: string;
  /**
   * Run on every submit, a retry that only acknowledges included: get the
   * draft ready, then run `answer` with the text to send. A local question's
   * path dialog opens here, and cancelling it shows `Answer cancelled` and
   * runs nothing. A peer's question runs `answer` at once, since its `send`
   * asks for attachments itself.
   */
  prepare(text: string, answer: (text: string) => Promise<void>): Promise<unknown>;
  /** Send the prepared answer and show why it failed; resolves true once the recipient accepts it. */
  send(text: string, controls: SendControls): Promise<boolean>;
  /** Acknowledge the question where it was asked; resolves to the failure's reason, or undefined. */
  acknowledge(): Promise<string | undefined>;
}

/**
 * The answer dialog for a local or a peer question, `Answer <label>'s
 * question:`. An empty answer closes it with `Answer cancelled`. The dialog is
 * frozen while in flight (no re-submit; Esc does only what the send set) and
 * keeps the draft on failure. The answer is delivered BEFORE the question is
 * acknowledged: acknowledging first would permanently remove the question even
 * when a missing or cancelled attachment meant the answer never went out.
 * `answered` records that the answer was ACCEPTED for delivery, so it is never
 * resent: when the acknowledge fails, by its result or by throwing, the dialog
 * stays open with `Answered <label>, but acknowledge failed: <reason>`, and a
 * retry only acknowledges. `answered` guards the delivery alone: a retry still
 * runs `prepare`, so a local draft edited to name a file opens the path dialog.
 */
function showAnswerDialog(ctx: ActionCtx, target: AnswerTarget) {
  let answered = false;
  const dialog: Extract<NonNullable<DialogState>, { type: "textarea" }> = {
    type: "textarea",
    prompt: `Answer ${target.label}'s question:`,
    buffer: new TextBuffer(),
    focusedButton: "text",
    onSubmit: (answer: string) => {
      if (dialog.inFlight) return;
      const trimmed = answer.trim();
      if (!trimmed) { ctx.closeDialog(); ctx.setNotice("Answer cancelled", "info"); return; }
      const controls: SendControls = {
        setCancel: (cancel) => { dialog.onCancelInFlight = cancel; },
        setNote: (note) => { dialog.inFlightNote = note; },
        // The answer dialog stays frozen while a remote send waits (SPEC §20.5).
        pending: () => {},
      };
      dialog.inFlight = true;
      void ctx.executeAndRefresh(async () => {
        await target.prepare(trimmed, async (text) => {
          if (!answered) {
            // On failure keep the draft and DO NOT acknowledge: the question must
            // remain until the answer is accepted.
            if (!await target.send(text, controls)) return;
            answered = true;
            dialog.onCancelInFlight = undefined;
            dialog.inFlightNote = undefined;
          }
          let failure: string | undefined;
          try {
            failure = await target.acknowledge();
          } catch (err) {
            // A thrown acknowledge (an unwritable questions file) is a failed one.
            failure = err instanceof Error ? err.message : String(err);
          }
          if (failure !== undefined) {
            ctx.setNotice(`Answered ${target.label}, but acknowledge failed: ${failure}`, "error");
            return;
          }
          ctx.closeDialog();
          ctx.setNotice(`Answered ${target.label}`, "info");
        });
      }).finally(() => {
        dialog.inFlight = false;
        dialog.onCancelInFlight = undefined;
        dialog.inFlightNote = undefined;
        ctx.tui?.requestRender();
      });
    },
  };
  ctx.showDialog(dialog);
}

/**
 * Where `q` is answered: the asking agent on this machine, or on the paired
 * machine that asked (SPEC §20.5), whose answer goes out as `s` sends (the
 * caller gate, attachments, the pending entry, Esc to cancel until written).
 * Null, with a notice, when the asker is not in the tree.
 */
function answerTarget(ctx: ActionCtx, q: PendingQuestion): AnswerTarget | null {
  const { label, handle, acknowledge } = questionAsker(ctx, q);
  if (!handle || !acknowledge) { ctx.setNotice(`Agent ${label} not found`, "error"); return null; }
  return { label, prepare: handle.prepareAnswer, send: handle.sendAnswer, acknowledge };
}

export function handleAnswerQuestion(ctx: ActionCtx) {
  const questions = ctx.rightPane.filteredQuestions;
  const idx = ctx.rightPane.questionsSelectedIndex;
  if (idx < 0 || idx >= questions.length) return;
  const target = answerTarget(ctx, questions[idx]!);
  if (target) showAnswerDialog(ctx, target);
}

export function handleAcknowledgeQuestion(ctx: ActionCtx) {
  const questions = ctx.rightPane.filteredQuestions;
  const idx = ctx.rightPane.questionsSelectedIndex;
  if (idx < 0 || idx >= questions.length) return;
  const q = questions[idx]!;
  // Where it was asked: a peer's on its machine (SPEC §20.5).
  const { label, acknowledge } = questionAsker(ctx, q);
  if (!acknowledge) { ctx.setNotice(`Agent ${label} not found`, "error"); return; }
  ctx.executeAndRefresh(async () => {
    const failure = await acknowledge();
    if (failure === undefined) ctx.setNotice(`Acknowledged ${q.id}`, "info");
    else ctx.setNotice(`Acknowledge failed: ${failure}`, "error");
  });
}

export function handleGoToQuestionAgent(ctx: ActionCtx) {
  const questions = ctx.rightPane.filteredQuestions;
  const idx = ctx.rightPane.questionsSelectedIndex;
  if (idx < 0 || idx >= questions.length) return;
  // A peer's question goes to its remote agent row (SPEC §20.5).
  const { label, handle } = questionAsker(ctx, questions[idx]!);
  if (handle?.select()) {
    // §17.1 Phase 2: jumping from the QUESTIONS pane to an agent is an
    // Agents-panel operation — make the Agents tree the active source and
    // ensure the sidebar shows it (parallel to the @-fuzzy jump). The
    // Favorites tab already shows the Agents tree (its selected-row carve-out
    // keeps a non-favorite target visible), so only Teams switches.
    ctx.setActiveSelectionSource("agents");
    if (ctx.sidebarMode === "teams") ctx.setSidebarMode("agents");
    ctx.syncSelectedAgent();
    ctx.jumpToMode("AGENT LOG");
    ctx.tui?.requestRender();
  } else {
    ctx.setNotice(`Agent ${label} not found in tree`, "error");
  }
}

/**
 * The widest name a remote agent's `@` item shows, in cells: its
 * `<peer>/<repo>/<id>` and nickname. The wire cleans the repo, id and
 * nickname but does not cap them (SPEC §20.4), so this does. It caps the
 * drawn item only: the query is matched against the uncut fields.
 */
const JUMP_REMOTE_NAME_MAX_CELLS = 80;

/**
 * A remote agent as the `@` jump names it: `<peer>/<repo>/<id>`, as the other
 * remote dialogs name it (the repo by its registry name), so a local and a
 * remote agent with the same id read differently.
 */
function remoteJumpLabel(row: RemoteAgentEntry): string {
  return fullyQualifiedAgentId(row.peerName, row.remote.repoRegistryName, row.remote.id);
}

/** One `@` item: the line drawn, and the text the query is matched against. */
interface JumpItem { label: string; search: string }

/**
 * A remote agent's `@` item, in the local item's columns, from the tree's own
 * row fields (remoteRowFields). The label draws the name and nickname cut
 * together to JUMP_REMOTE_NAME_MAX_CELLS, the state cut to the shared state
 * column and padded by cells (the column is at most 16 cells for a remote
 * state, computeStateColWidth), the age and the one-line summary the wire
 * capped. The search text has the same fields as the wire cleaned them,
 * uncut: the `<peer>/<repo>/<id>`, the nickname, the state and the summary,
 * so a cut name is still found by its id or nickname.
 */
function remoteJumpItem(row: RemoteAgentEntry, stateColWidth: number): JumpItem {
  const fields = remoteRowFields(row);
  const nick = row.remote.nickname ? `  ${row.remote.nickname}` : "";
  const fullName = `${remoteJumpLabel(row)}${nick}`;
  const fullState = displayState(fields.state);
  const name = truncatePeerField(fullName, JUMP_REMOTE_NAME_MAX_CELLS);
  const state = truncatePeerField(fullState, stateColWidth);
  const statePad = " ".repeat(Math.max(0, stateColWidth - visibleWidth(state)));
  return {
    label: `${name}  ${state}${statePad}  ${fields.age.padStart(AGE_COL_WIDTH)}  ${fields.summary}`,
    search: `${fullName}  ${fullState}  ${fields.summary}`,
  };
}

export function handleFuzzyAgent(ctx: ActionCtx) {
  // The jump searches every row, whatever the V filter or the Favorites view
  // hides (SPEC §17.3): choosing a hidden row selects it, and the tree's
  // selected-row carve-out shows it. unfilteredList includes remote rows
  // (SPEC §20.5). The jump lists the agents of both kinds, in tree order,
  // but only the local repo headers and the local system coordinator: not
  // the remote-only headers or the peer coordinators.
  const visible = ctx.agentTree.unfilteredList;
  const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> | RemoteAgentEntry =>
    f.kind === "agent" || f.kind === "remote-agent");
  const repoEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "repo-header" }> => f.kind === "repo-header");
  const coordEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "system-coordinator" }> => f.kind === "system-coordinator");
  if (agentEntries.length === 0 && repoEntries.length === 0 && coordEntries.length === 0) { ctx.setNotice("No agents to search", "error"); return; }
  const fuzzyStateColWidth = computeStateColWidth([...coordEntries, ...agentEntries]);
  // Build a mixed list: the system coordinator first (the tree's top row), then repo headers, then agents
  type FuzzyEntry =
    | { kind: "agent"; entry: Extract<FlatEntry, { kind: "agent" }> }
    | { kind: "remote-agent"; entry: RemoteAgentEntry }
    | { kind: "repo"; entry: Extract<FlatEntry, { kind: "repo-header" }> }
    | { kind: "coordinator"; entry: Extract<FlatEntry, { kind: "system-coordinator" }> };
  const entries: FuzzyEntry[] = [
    ...coordEntries.map((e) => ({ kind: "coordinator" as const, entry: e })),
    ...repoEntries.map((e) => ({ kind: "repo" as const, entry: e })),
    ...agentEntries.map((e): FuzzyEntry => e.kind === "agent" ? { kind: "agent", entry: e } : { kind: "remote-agent", entry: e }),
  ];
  /** A local item is drawn uncut, so it is searched as drawn. */
  const asDrawn = (label: string): JumpItem => ({ label, search: label });
  const items = entries.map((e): JumpItem => {
    if (e.kind === "repo") {
      return asDrawn(`${e.entry.repoName}/  (repo)`);
    }
    if (e.kind === "coordinator") {
      const state = displayState(e.entry.state);
      return asDrawn(`coordinator  ${state.padEnd(fuzzyStateColWidth)}  ${e.entry.age.padStart(AGE_COL_WIDTH)}  (system coordinator)`);
    }
    if (e.kind === "remote-agent") return remoteJumpItem(e.entry, fuzzyStateColWidth);
    const promptText = (e.entry.agent.meta.summary ?? e.entry.agent.meta.prompt).replace(/\n/g, " ");
    const state = displayState(e.entry.agent.state);
    // Include the nickname in the searchable string so `@` can jump by it —
    // otherwise nicknames would be un-findable in the very place they help.
    const nick = e.entry.agent.meta.nickname ? `  ${e.entry.agent.meta.nickname}` : "";
    return asDrawn(`${e.entry.agent.repoName}/${e.entry.agent.id}${nick}  ${state.padEnd(fuzzyStateColWidth)}  ${e.entry.agent.age.padStart(AGE_COL_WIDTH)}  ${promptText}`);
  });
  const allItems = items.map((item) => item.label);
  ctx.showDialog({
    type: "fuzzy",
    prompt: "Jump to agent, repo, or coordinator",
    query: "",
    allItems,
    searchItems: items.map((item) => item.search),
    filteredIndices: allItems.map((_, i) => i),
    filteredItems: [...allItems],
    selectedIndex: 0,
    onSelect: (originalIndex: number) => {
      ctx.closeDialog();
      const selected = entries[originalIndex]!;
      if (selected.kind === "remote-agent") {
        // Polls replace the remote rows while the dialog is open: select the
        // agent's current row, through its handle (SPEC §20.5), or say it is
        // gone and change nothing, as `g` does for a question's agent.
        const { peerId, remote } = selected.entry;
        const row = ctx.agentTree.remoteAgentRow(peerId, remote.repoRegistryName, remote.id);
        if (!row || !remoteAgentHandle(ctx, row).select()) {
          ctx.setNotice(`Agent ${remoteJumpLabel(selected.entry)} not found in tree`, "error");
          return;
        }
      }
      // §17.3: the @-jump ALWAYS lands in the Agents panel — even when the
      // user is currently focused on the Teams panel and the agent they jump
      // to happens to be a team member. This is the ONLY thing that force-
      // selects in the Agents tree from no-selection.
      ctx.focusManager.setFocus("agent-tree");
      // §17.1 Phase 2: the @-jump is the canonical Agents-panel operation —
      // it makes the Agents tree the active selection source AND flips the
      // sidebar from Teams to "agents" so the user sees the agent it just
      // jumped to (the user spec: "yes, flip sidebarMode to agents on
      // @-jump"). The Favorites tab already shows the Agents tree, so it stays.
      ctx.setActiveSelectionSource("agents");
      if (ctx.sidebarMode === "teams") ctx.setSidebarMode("agents");
      if (selected.kind === "coordinator") {
        // syncSelectedAgent switches the main area to the coordinator's own
        // full-width view, so no pane mode is set here.
        ctx.agentTree.selectSystemCoordinator();
        ctx.syncSelectedAgent();
        ctx.tui?.requestRender();
      } else if (selected.kind === "repo") {
        ctx.agentTree.selectByRepoPath(selected.entry.repoPath);
        ctx.syncSelectedAgent();
        ctx.jumpToMode("REPO");
        ctx.tui?.requestRender();
      } else if (selected.kind === "remote-agent") {
        // Selected above, before the Agents panel took focus.
        ctx.syncSelectedAgent();
        ctx.jumpToMode("AGENT LOG");
        ctx.tui?.requestRender();
      } else {
        ctx.agentTree.selectAgent(selected.entry.agent);
        ctx.syncSelectedAgent();
        ctx.jumpToMode("AGENT LOG");
        ctx.tui?.requestRender();
      }
    },
  });
}

/** Space in DENIALS: step the row's approval, or say why it has none. */
export function handleSelectDenial(ctx: ActionCtx) {
  const refusal = ctx.rightPane.denials.cycle();
  if (refusal) ctx.setNotice(refusal, "error");
  // The row can now be longer: scroll to what it says would be approved.
  else ctx.rightPane.moveDenialCursor(0);
  ctx.tui?.requestRender();
}

/** The confirm dialog lists this many approvals, one row each, so that its buttons fit the smallest terminal. */
const MAX_LISTED_APPROVALS = 10;

/** Enter in DENIALS: approve the selected denials for the agent, then refresh its sandbox. */
export function handleConfirmDenials(ctx: ActionCtx) {
  const { denials } = ctx.rightPane;
  const agent = ctx.rightPane.agent ?? ctx.rightPane.repoCoordinatorAgent;
  // Asked for by agent: the list on screen may still be the last selected agent's.
  const key = agent ? localDenialsKey(agent) : "";
  const approvals = denials.selectedFor(key);
  const coordinatorTools = agent?.meta.agentType === REPO_COORDINATOR_TYPE ? denials.selectedTools(key) : null;
  if (!agent || denials.refusal || approvals.length === 0) {
    ctx.setNotice(denials.refusal ?? "Select a denial with Space first", "error");
    return;
  }
  if (denials.applying.has(key)) {
    ctx.setNotice(`Still refreshing the sandbox of ${agent.id}`, "error");
    return;
  }
  // Widening a path can reach the home folder: say so, on a row that is always listed.
  const wide = (approval: Approval) => approval.kind === "path" && opensHome(approval.path);
  const listed = [...approvals.filter(wide), ...approvals.filter(approval => !wide(approval))].slice(0, MAX_LISTED_APPROVALS)
    .map(approval => truncateToWidth(`  ${wide(approval) ? "your whole home folder: " : ""}${approvalLabel(approval)}`, dialogTitleMaxWidth(DIALOG_WIDTH), "…"));
  if (approvals.length > listed.length) listed.push(`  and ${approvals.length - listed.length} more, marked [x] in the pane`);
  ctx.showDialog({
    type: "confirm",
    prompt: `Approve for ${agent.id}, then refresh its sandbox? The agent restarts and resumes its conversation.\n\n${listed.join("\n")}`,
    confirmLabel: "Confirm",
    // As in every other dialog. It also keeps a held Enter from approving what it opened.
    focusedButton: "cancel",
    onYes: () => {
      ctx.closeDialog();
      ctx.setNotice(`Refreshing the sandbox of ${agent.id}…`, "info");
      denials.applying.add(key);
      ctx.executeAndRefresh(async () => {
        const refresh = coordinatorTools ? approveDenials(agent, approvals, coordinatorTools) : approveDenials(agent, approvals);
        const result = await refresh.finally(() => denials.applying.delete(key));
        if (!result.ok) {
          const error = result.stderr || result.stdout;
          ctx.setNotice(error, "error");
          // The notice is one row and goes away; the agent may be left stopped.
          ctx.addError?.(singleLine(`Approving denials for ${agent.id}: ${error}`));
          return;
        }
        denials.deselect(key, approvals);
        ctx.setNotice(`Approved ${approvals.length} for ${agent.id}; sandbox refreshed`, "info");
      });
    },
  });
}

export function handleScrollUp(ctx: ActionCtx) {
  ctx.tmuxPane.scrollUp(SCROLL_STEP);
  ctx.coordinatorPane.scrollUp(SCROLL_STEP);
  ctx.channelPane.scrollUp(SCROLL_STEP);
  ctx.teamLogPane.scrollUp(SCROLL_STEP);
  ctx.rightPane.scrollBy(SCROLL_STEP);
  ctx.rightPane.scrollRepoCoordinator(SCROLL_STEP);
  ctx.systemDashboard.scrollUp(SCROLL_STEP);
  ctx.rightPane.updateContent();
  // In a tail-log mode, scrolling up may reveal lines beyond the cached window.
  // The loader's cache check short-circuits when no read is needed.
  const mode = ctx.rightPane.mode;
  if (isTailLogMode(mode)) {
    ctx.loadTailLogIfNeeded(mode);
  }
  ctx.tui?.requestRender();
}

export function handleScrollDown(ctx: ActionCtx) {
  ctx.tmuxPane.scrollDown(SCROLL_STEP);
  ctx.coordinatorPane.scrollDown(SCROLL_STEP);
  ctx.channelPane.scrollDown(SCROLL_STEP);
  ctx.teamLogPane.scrollDown(SCROLL_STEP);
  ctx.rightPane.scrollBy(-SCROLL_STEP);
  ctx.rightPane.scrollRepoCoordinator(-SCROLL_STEP);
  ctx.systemDashboard.scrollDown(SCROLL_STEP);
  ctx.rightPane.updateContent();
  // Scrolling down typically uses cached content but call for symmetry —
  // cache hit makes this free.
  const mode = ctx.rightPane.mode;
  if (isTailLogMode(mode)) {
    ctx.loadTailLogIfNeeded(mode);
  }
  ctx.tui?.requestRender();
}

async function resolveAgentDirPath(agent: Agent): Promise<string> {
  const worktreePath = agentWorktreePath(agent);
  try {
    const s = await stat(worktreePath);
    if (!s.isDirectory()) return agent.repoPath;
  } catch {
    return agent.repoPath;
  }
  return worktreePath;
}

export function handleOpenWorktree(ctx: ActionCtx) {
  const agent = ctx.agentTree.selectedAgent;
  if (!agent) {
    const repo = findRepoByHeader(ctx);
    if (repo) {
      (async () => {
        try {
          await Bun.$`open ${repo.path}`.quiet();
          ctx.setNotice(`Opened ${repo.path}`, "info");
        } catch (err) {
          ctx.setNotice(`Failed to open repo: ${err}`, "error");
        }
      })();
    } else {
      ctx.setNotice("No agent selected", "error");
    }
    return;
  }
  (async () => {
    const pathToOpen = await resolveAgentDirPath(agent);
    try {
      await Bun.$`open ${pathToOpen}`.quiet();
      ctx.setNotice(`Opened ${pathToOpen}`, "info");
    } catch (err) {
      ctx.setNotice(`Failed to open worktree: ${err}`, "error");
    }
  })();
}

/**
 * 'o' — diff the agent's worktree against its merge-base with the repo's merge
 * base branch. A remote agent's diff comes from its machine (SPEC §20.4).
 */
export async function handleOpenDiffTool(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  await openDiffTool(ctx, handle && { id: handle.id, prepare: () => handle.diffDirectory() });
}

/**
 * 'O' — diff the agent's worktree against its manager's current ref. Shows the
 * worker's changes alongside the inverse of whatever the manager's checkout
 * has accumulated since the worker was spawned, so you
 * can compare the worker's in-flight work with the manager's current state.
 * A remote agent's worktree and manager's branch come from its machine
 * (SPEC §20.4).
 */
export async function handleOpenDiffToolVsManager(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  await openDiffTool(ctx, handle && {
    id: handle.id,
    prepare: () => handle.diffVsManager(),
  });
}

/**
 * What the diff tool opens: the agent's id, and `prepare`, which gets the
 * directory ready and names the ref to diff against. When there is nothing
 * to diff, `prepare` throws or rejects with the notice to show; a throw shows
 * it before the key returns, as before any await.
 */
interface DiffTarget {
  id: string;
  prepare(): Promise<{ cwd: string; ref: string; label: string }>;
}

/** Shared launcher for the external diff tool; `target` is null when no agent is selected. */
async function openDiffTool(ctx: ActionCtx, target: DiffTarget | null) {
  // Kill previous diff process before doing anything else
  killActiveDiffProc();

  if (diffToolLaunching) { ctx.setNotice("Diff tool is already launching", "error"); return; }

  if (!target) { ctx.setNotice("No agent selected", "error"); return; }
  if (!ctx.diffTool) { ctx.setNotice("No diff tool configured — set externalDiffTool in ~/.itsybitsy/config.json", "error"); return; }
  const tool = ctx.diffTool;

  diffToolLaunching = true;
  try {
    launchDiffTool(ctx, tool, target.id, await target.prepare());
  } catch (err) {
    ctx.setNotice(err instanceof Error ? err.message : String(err), "error");
  } finally { diffToolLaunching = false; }
}

function launchDiffTool(ctx: ActionCtx, tool: string, agentId: string, { cwd, ref, label }: { cwd: string; ref: string; label: string }) {
  if (diffToolsStopped) return;
  // Run diff tool in the worktree against the resolved base ref.
  // 'exec' replaces bash so kill signals reach the actual process tree.
  // WEBDIFF_RUN_IN_PROCESS=1 prevents webdiff from forking/detaching, keeping
  // the HTTP server under ib's control (harmless for other diff tools).
  const proc = Bun.spawn(
    ["/bin/bash", "-c", 'exec $1 $2', "--", tool, ref],
    { cwd, stdout: "ignore", stderr: "pipe", env: { ...process.env, WEBDIFF_RUN_IN_PROCESS: "1" } },
  );
  activeDiffProc = { proc, agentId };
  ctx.setNotice(`Opened diff vs ${label} in ${tool}`, "info");

  // Report errors asynchronously, stripping newlines for single-line status bar display
  (async () => {
    try {
      const exitCode = await proc.exited;
      if (activeDiffProc?.proc === proc) activeDiffProc = null;
      if (exitCode !== 0) {
        const stderr = await new Response(proc.stderr).text();
        const msg = (stderr || `exit code ${exitCode}`).split("\n")[0]!.trim();
        ctx.setNotice(`Diff tool error: ${msg}`, "error");
      }
    } catch (err) {
      if (activeDiffProc?.proc === proc) activeDiffProc = null;
      const msg = String(err).split("\n")[0]!.trim();
      ctx.setNotice(`Diff tool error: ${msg}`, "error");
    }
  })();
}

export function handleHelp(ctx: ActionCtx) {
  const pad = (key: string, w: number) => key + " ".repeat(Math.max(0, w - key.length));
  const kw = 18;
  const row = (key: string, desc: string) => `  ${BOLD}${pad(key, kw)}${RESET}${desc}`;
  const header = (title: string) => `${BOLD}${title}${RESET}`;
  // The top-bar lights' details, first so a short terminal never clips them,
  // in header order. Remote Control has a row only while its indicator is
  // shown, Telegram only with a bot token; a long detail continues on rows
  // with an empty key.
  const statusRows = [
    ...(ctx.collectorStatus ? [row("Collector", collectorHealthDetail(ctx.collectorStatus))] : []),
    ...(ctx.remoteControlStatus
      ? remoteControlDetail(ctx.remoteControlStatus).map((line, i) => row(i === 0 ? "Remote Control" : "", line))
      : []),
    ...(ctx.telegramConnection
      ? telegramHelpDetail(ctx.telegramConnection, Date.now()).map((line, i) => row(i === 0 ? "Telegram" : "", line))
      : []),
  ];
  ctx.showDialog({
    type: "help",
    lines: [
      ...(statusRows.length > 0 ? [header("Status"), ...statusRows, ""] : []),
      // The key sections come from the action table (action-table.ts).
      ...helpSections().flatMap(({ section, rows }) => [header(section), ...rows.map((r) => row(r.key, r.text)), ""]),
      `${DIM}Press any key to dismiss${RESET}`,
    ],
  });
}

/**
 * `h`: the setup dialog on `initialTab`. `scheduled` applies when that is the
 * Scheduled tab (the task to select, a delete to wait for).
 */
export function handleSetup(ctx: ActionCtx, initialTab = 0, scheduled?: ScheduledTabOptions) {
  const repoPath = ctx.repos[0]?.path ?? "";
  let pending: ReturnType<typeof loadSetupSettings> | undefined;
  let loaded: Awaited<ReturnType<typeof loadSetupSettings>> | undefined;

  const showSetupDialogForTab = (tab: number, scheduledOptions?: ScheduledTabOptions) => {
    const dialog: Extract<DialogState, { type: "setup" }> = {
      type: "setup",
      tab,
      items: [],
      selectedIndex: 0,
      onAction: handleSetupItemAction(ctx, repoPath),
      onTabChange: (next) => showSetupDialogForTab(next),
    };
    if (tab === SCHEDULED_TAB) {
      // The task form and the delete confirmation come back here through a new setup dialog.
      dialog.scheduled = openScheduledTab(ctx, options => handleSetup(ctx, SCHEDULED_TAB, options), scheduledOptions);
      ctx.showDialog(dialog);
      return;
    }
    if (tab === PEERS_TAB) {
      if (!ctx.peerService) {
        ctx.setNotice("Peering is not available here", "error");
        return;
      }
      dialog.peers = newPeersDialog(ctx.peerService, ctx.agentTree.machineName);
      ctx.showDialog(dialog);
      return;
    }

    const fill = ({ items, config }: Awaited<ReturnType<typeof loadSetupSettings>>) => {
      delete dialog.settingsMessage;
      dialog.items = items;
      if (tab === 1) {
        dialog.configItems = CONFIG_KEYS.map(def => ({ ...def, ...config[def.key]!, ...config[def.key]?.repair }));
        dialog.configSelectedIndex = 0;
        dialog.onConfigAction = handleConfigItemAction(ctx, tab, config, () => {
          if (ctx.dialog === dialog) showSetupDialogForTab(tab);
        });
      }
    };
    if (loaded) {
      fill(loaded);
    } else {
      dialog.settingsMessage = "Loading settings…";
      pending ??= loadSetupSettings(repoPath);
      pending.then(data => {
        loaded = data;
        if (ctx.dialog !== dialog) return;
        fill(data);
        ctx.tui?.requestRender();
      }).catch(err => {
        pending = undefined;
        if (ctx.dialog !== dialog) return;
        dialog.settingsMessage = `Setup error: ${err}`;
        ctx.setNotice(dialog.settingsMessage, "error");
      });
    }
    ctx.showDialog(dialog);
  };
  showSetupDialogForTab(initialTab, scheduled);
}

async function loadSetupSettings(repoPath: string) {
  // Fetch hook statuses in parallel
  const [safetyResult, interceptResult] = await Promise.all([
    repoPath ? hooksStatus(repoPath) : Promise.resolve({ ok: false, stdout: "", stderr: "" }),
    repoPath ? interceptHooksStatus(repoPath) : Promise.resolve({ ok: false, stdout: "", stderr: "" }),
  ]);

  // "installed" or "partial" both have hooks present; only "not-installed" means fully absent
  const safetyStatus = safetyResult.ok ? safetyResult.stdout : "not-installed";
  const safetyInstalled = safetyStatus === "installed";
  const safetyPartial = safetyStatus === "partial";
  const interceptInstalled = interceptResult.ok && (interceptResult.stdout === "installed");

  const hooksActionable = repoPath !== "";
  const items: SetupItem[] = [
    {
      label: "Safety hooks",
      description: "Block cd into worktrees + inject status + session context",
      value: safetyInstalled ? "installed" : safetyPartial ? "partial" : "not installed",
      actionable: hooksActionable,
      kind: "safety-hooks",
    },
    {
      label: "Task interception",
      description: "Redirect Task tool calls to spawn ib agents",
      value: interceptInstalled ? "installed" : "not installed",
      actionable: hooksActionable,
      kind: "intercept-hook",
    },
  ];

  return { items, config: await readConfig() };
}

/** Toggle a hook install/uninstall and update the setup item in-place */
function toggleHook(
  ctx: ActionCtx,
  item: SetupItem,
  repoPath: string,
  installFn: (p: string) => Promise<IbCommandResult>,
  uninstallFn: (p: string) => Promise<IbCommandResult>,
  label: string,
) {
  const shouldInstall = item.value !== "installed";
  const fn = shouldInstall ? installFn : uninstallFn;
  fn(repoPath).then((res) => {
    if (res.ok) {
      item.value = shouldInstall ? "installed" : "not installed";
      ctx.setNotice(`${shouldInstall ? "Installed" : "Uninstalled"} ${label}`, "info");
    } else {
      ctx.setNotice(`Failed: ${res.stderr || res.stdout}`, "error");
    }
    ctx.tui?.requestRender();
  });
}

function handleSetupItemAction(ctx: ActionCtx, repoPath: string) {
  return (item: SetupItem) => {
    if (item.kind === "safety-hooks") {
      toggleHook(ctx, item, repoPath, installSafetyHooks, uninstallSafetyHooks, "safety hooks");
    } else if (item.kind === "intercept-hook") {
      toggleHook(ctx, item, repoPath, installInterceptHook, uninstallInterceptHook, "task interception");
    } else if (item.kind === "difftool") {
      ctx.closeDialog();
      ctx.showDialog({
        type: "input",
        prompt: "Diff tool command:",
        value: ctx.diffTool ?? "",
        onSubmit: (value: string) => {
          ctx.closeDialog();
          const newTool = value.trim() || undefined;
          ctx.diffTool = newTool;
          writeConfig(defaultUserConfigPath(), "externalDiffTool", newTool).then(() => {
            ctx.setNotice(newTool ? `Diff tool set to: ${newTool}` : "Diff tool cleared", "info");
          }).catch((err) => {
            ctx.setNotice(`Failed to save: ${err}`, "error");
          });
        },
      });
    }
  };
}

function handleConfigItemAction(
  ctx: ActionCtx,
  tab: number,
  config: ConfigResult,
  showSetupDialogForTab: (tab: number) => void,
) {
  const configFilePath = defaultUserConfigPath();

  return (item: ConfigDialogItem) => {
    if (item.type === "boolean") {
      // Toggle immediately
      const newValue = !item.value;
      writeConfig(configFilePath, item.key, newValue).then(() => {
        // Update in-memory config and refresh dialog
        config[item.key] = { value: newValue, source: "user" };
        // Notify the host so display-only preferences take effect live
        // (e.g. tree.groupByParent re-flattens the tree without a restart).
        ctx.onConfigChange?.(item.key, newValue);
        showSetupDialogForTab(tab);
        ctx.setNotice(`${item.key} = ${newValue}`, "info");
      }).catch((err) => {
        ctx.setNotice(`Failed to save: ${err}`, "error");
      });
    } else if (item.type === "string[]" && item.key.startsWith("permissions.")) {
      // Open permissions editor for allow/deny lists
      // Derive the role key (e.g., "permissions.repo") from "permissions.repo.allow"
      const parts = item.key.split(".");
      const roleKey = parts.slice(0, 2).join("."); // e.g. "permissions.all", "permissions.repo"
      const allowKey = `${roleKey}.allow`;
      const denyKey = `${roleKey}.deny`;
      const allowEntry = config[allowKey];
      const denyEntry = config[denyKey];
      const allowList = Array.isArray(allowEntry?.value) ? [...(allowEntry.value as string[])] : [];
      const denyList = Array.isArray(denyEntry?.value) ? [...(denyEntry.value as string[])] : [];
      const initialTab = item.key.endsWith(".deny") ? 1 : 0;

      ctx.closeDialog();
      ctx.showDialog({
        type: "permissions-editor",
        roleKey,
        tab: initialTab as 0 | 1,
        allowList,
        denyList,
        focus: 0,
        inputMode: false,
        inputValue: "",
        scrollOffset: 0,
        onSave: (newAllow: string[], newDeny: string[]) => {
          ctx.closeDialog();
          writeConfig(configFilePath, allowKey, newAllow).then(() =>
            writeConfig(configFilePath, denyKey, newDeny),
          ).then(() => {
            config[allowKey] = { value: newAllow, source: "user" };
            config[denyKey] = { value: newDeny, source: "user" };
            ctx.setNotice(`${roleKey} permissions updated`, "info");
            handleSetup(ctx, tab);
          }).catch((err) => {
            ctx.setNotice(`Failed to save: ${err}`, "error");
          });
        },
      });
    } else {
      // Open input dialog for number, string, or non-permission string[]
      const currentStr = item.sensitive
        ? ""
        : item.type === "string[]"
        ? (item.value as string[] ?? []).join(", ")
        : String(item.value ?? "");
      const setting = attachmentSettingKey(item.key);
      ctx.closeDialog();
      ctx.showDialog({
        type: "input",
        ...(setting && { hint: [item.issue, item.companionHint, `Integer ${TRANSFER_SETTING_BOUNDS[setting].join("–")}. 0 = attachments disabled`].filter(Boolean).join("  ") }),
        prompt: setting ? `${setting} (${setting === "maxFiles" ? "files" : "MB"})` : item.sensitive
          ? `${item.key} (${item.type}; leave blank to keep current value):`
          : `${item.key} (${item.type}):`,
        value: currentStr,
        onSubmit: (value: string) => {
          if (!setting) ctx.closeDialog();
          if (item.sensitive && value === "") {
            handleSetup(ctx, tab);
            return;
          }
          let parsed: unknown;
          if (item.type === "number") {
            const num = Number(value);
            if (value.trim() === "" || isNaN(num)) {
              ctx.setNotice(setting ? `${setting} must be an integer` : "Invalid number", "error");
              return;
            }
            parsed = num;
          } else if (item.type === "string[]") {
            parsed = value.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
          } else {
            parsed = value;
          }
          writeConfig(configFilePath, item.key, parsed).then(() => {
            config[item.key] = { value: parsed, source: "user" };
            if (item.key === "externalDiffTool") {
              ctx.diffTool = typeof parsed === "string" && parsed ? parsed : undefined;
            }
            // As for the boolean toggle: e.g. repos.cloneRoot re-reads the peer snapshot's clone info.
            ctx.onConfigChange?.(item.key, parsed);
            ctx.setNotice(`${item.key} updated`, "info");
            // Re-open setup dialog on the same tab
            handleSetup(ctx, tab);
          }).catch((err) => {
            ctx.setNotice(`Failed to save: ${err}`, "error");
          });
        },
      });
    }
  };
}

export function handleResizeLeft(ctx: ActionCtx, delta: number) {
  const current = ctx.splitPane.getLeftWidth();
  // Pre-existing behavior: clamps to absolute MIN/MAX_LEFT_WIDTH only. On a narrow
  // terminal the user can momentarily drag past the visible cap; the dashboard
  // render path re-clamps via `clampLeftWidth(mainWidth, …)`.
  const newWidth = clampLeftWidthAbsolute(current + delta);
  if (newWidth === current) return;
  // splitPaneLeftWidth is purely the DISPLAY split position. Dragging the middle
  // divider must NOT touch any tmux window — every agent + coordinator window is
  // pinned to PINNED_TMUX_WIDTH and the center pane reflows the captured logical
  // lines to newWidth at render time via WordWrapCache. Resizing the tmux window
  // on every divider drag is exactly what baked duplicate/wrong-width repaint
  // frames into scrollback; it's gone.
  ctx.splitPane.setLeftWidth(newWidth);
  ctx.tui?.requestRender();
}

// G and C share the system-coordinator branch: it has no worktree path, so
// "open repo" and "open Claude tmux" both attach to the coordinator's tmux.
function openSystemCoordinatorInGhostty(ctx: ActionCtx) {
  openInGhostty(IB_COORDINATOR_SESSION).then((result) => {
    ctx.setNotice(result.message, result.ok ? "info" : "error");
  }).catch((err) => {
    ctx.setNotice(`Ghostty error: ${err}`, "error");
  });
}

export function handleOpenGhostty(ctx: ActionCtx) {
  if (ctx.agentTree.isSystemCoordinatorSelected) {
    openSystemCoordinatorInGhostty(ctx);
    return;
  }
  const agent = ctx.agentTree.selectedAgent;
  if (agent) {
    (async () => {
      const pathToOpen = await resolveAgentDirPath(agent);
      openPathInGhostty(pathToOpen).then((result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
      }).catch((err) => {
        ctx.setNotice(`Ghostty error: ${err}`, "error");
      });
    })();
    return;
  }
  const repoPath = ctx.agentTree.selectedRepoPath;
  if (repoPath) {
    openPathInGhostty(repoPath).then((result) => {
      ctx.setNotice(result.message, result.ok ? "info" : "error");
    }).catch((err) => {
      ctx.setNotice(`Ghostty error: ${err}`, "error");
    });
    return;
  }
  ctx.setNotice("No agent or repo selected", "error");
}

export function handleOpenGhosttyTmux(ctx: ActionCtx) {
  // An agent, local or remote: its session in a terminal, watched while the row
  // stays selected (a remote agent's is a local `ib peer attach` session, SPEC §20.5).
  const handle = selectedAgentHandle(ctx);
  if (handle) {
    if (handle.openTerminal()) ctx.watchOpenedTerminal?.();
    return;
  }
  if (ctx.agentTree.isSystemCoordinatorSelected) {
    openSystemCoordinatorInGhostty(ctx);
    ctx.watchOpenedTerminal?.();
    return;
  }
  // No agent selected — for repo header, open the per-repo coordinator's tmux
  // (parallel to G opening the repo's directory). Its REPO-mode section's
  // client check is already running, so there is nothing to watch.
  const coordAgent = ctx.rightPane.repoCoordinatorAgent;
  if (coordAgent && coordAgent.meta.tmux_session) {
    localAgentHandle(ctx, coordAgent).openTerminal();
    return;
  }
  if (ctx.agentTree.selectedRepoHeader) {
    ctx.setNotice("No coordinator tmux for this repo", "error");
    return;
  }
  ctx.setNotice("No agent selected", "error");
}

/**
 * `S` on an agent, local or remote: the handle saves the snapshot (the local
 * snapshot code, src/agent-snapshot.ts, on whichever machine runs the agent),
 * then this shows the saved notice and the note dialog. A remote agent's
 * answer opens the dialog only while nothing else did and its row is still
 * selected (`canOpenResult`); its files are written either way.
 */
export function handleSnapshot(ctx: ActionCtx) {
  const handle = selectedAgentHandle(ctx);
  if (!handle) { ctx.setNotice("No agent selected", "error"); return; }
  // Capture the pane width up front (synchronously, before the async capture)
  // so the wrapped snapshot matches exactly what the center pane renders now.
  const paneWidth = Math.max(1, ctx.getSnapshotPaneWidth());
  void handle.snapshot(paneWidth).then((saved) => {
    if (!saved) return;
    try {
      ctx.setNotice(`Snapshot saved: ${saved.name} (state: ${saved.state})`, "info");
      if (!handle.canOpenResult()) return;
      ctx.showDialog({
        type: "textarea",
        prompt: `Note for ${saved.name} (empty to skip):`,
        buffer: new TextBuffer(),
        focusedButton: "text",
        onSubmit: (note: string) => {
          ctx.closeDialog();
          const trimmed = note.trim();
          if (!trimmed) { ctx.setNotice(`Snapshot saved: ${saved.name} (no note)`, "info"); return; }
          ctx.executeAndRefresh(async () => {
            const failure = await saved.saveNote(trimmed);
            if (failure === null) ctx.setNotice(`Snapshot + note saved: ${saved.name}`, "info");
            else ctx.setNotice(failure, "error");
          });
        },
      });
    } catch (err) {
      ctx.setNotice(`Snapshot error: ${err}`, "error");
    }
  });
}

export function handleKillOrphanedSessions(ctx: ActionCtx) {
  const sessions = ctx.rightPane.orphanedTmuxSessions;
  if (sessions.length === 0) return;
  if (sessions.length === 1) {
    handleKillOrphanedSession(ctx, sessions[0]!);
    return;
  }
  ctx.showDialog({
    type: "select",
    prompt: "Kill orphaned tmux session:",
    items: sessions,
    selectedIndex: 0,
    onSelect: (index: number) => {
      handleKillOrphanedSession(ctx, sessions[index]!);
    },
  });
}

export function handleKillOrphanedSession(ctx: ActionCtx, session: string) {
  ctx.showDialog({
    type: "confirm",
    prompt: `Kill orphaned tmux session "${session}"?`,
    confirmLabel: "Kill",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        const ok = await killTmuxSession(session);
        if (ok) ctx.setNotice(`Killed session: ${session}`, "info");
        else ctx.setNotice(`Failed to kill session: ${session}`, "error");
      });
    },
  });
}

export function handleCrossRepoSend(ctx: ActionCtx) {
  // Collect repos that have at least one non-archived agent
  const reposWithAgents = ctx.repos.filter((repo) =>
    ctx.agentTree.flatList.some(
      (f) => f.kind === "agent" && f.agent.repoPath === repo.path && !f.agent.archived
    )
  );

  // Need at least 2 repos with agents for cross-repo to make sense
  if (reposWithAgents.length < 2) {
    ctx.setNotice("Cross-repo send requires 2+ repos with active agents", "error");
    return;
  }

  // Exclude the selected agent's own repo if there are other options
  const selectedAgent = ctx.agentTree.selectedAgent;
  const otherRepos = selectedAgent
    ? reposWithAgents.filter((r) => r.path !== selectedAgent.repoPath)
    : reposWithAgents;
  const candidateRepos = otherRepos.length > 0 ? otherRepos : reposWithAgents;

  const showAgentSelect = (repo: RepoEntry) => {
    const agents = ctx.agentTree.flatList
      .filter((f): f is Extract<FlatEntry, { kind: "agent" }> =>
        f.kind === "agent" && f.agent.repoPath === repo.path && !f.agent.archived
      )
      .map((f) => f.agent);
    if (agents.length === 0) { ctx.setNotice("No active agents in that repo", "error"); return; }
    const items = agents.map((a) => `${a.id}  (${a.state})`);
    ctx.showDialog({
      type: "select",
      prompt: `Send to agent in ${repoDisplayName(repo)}:`,
      items,
      selectedIndex: 0,
      onSelect: (agentIndex: number) => {
        const destAgent = agents[agentIndex]!;
        showMessageInput(ctx, repo, destAgent);
      },
    });
  };

  // Step 1: repo select (skip if only 1 candidate)
  if (candidateRepos.length === 1) {
    showAgentSelect(candidateRepos[0]!);
  } else {
    ctx.showDialog({
      type: "select",
      prompt: "Send to agent in which repo?",
      items: candidateRepos.map((r) => `${repoDisplayName(r)} (${r.path})`),
      selectedIndex: 0,
      onSelect: (repoIndex: number) => {
        showAgentSelect(candidateRepos[repoIndex]!);
      },
    });
  }
}

function showMessageInput(ctx: ActionCtx, repo: RepoEntry, destAgent: Agent) {
  const dialog: Extract<NonNullable<DialogState>, { type: "input" }> = {
    type: "input",
    prompt: `Send message to ${destAgent.id}:`,
    value: "",
    onSubmit: (message: string) => {
      if (dialog.inFlight) return;
      if (!message.trim()) { ctx.closeDialog(); ctx.setNotice("Send cancelled", "info"); return; }
      const trimmed = message.trim();
      if (trimmed === BOUNCE_COMMAND) {
        ctx.closeDialog();
        void handleWatchBounce(ctx);
        return;
      }
      dialog.inFlight = true;
      void ctx.executeAndRefresh(async () => {
        await promptAndStageAttachmentsIfNeeded({
          text: trimmed,
          baseDir: destAgent.repoPath,
          showDialog: (dialog) => ctx.showDialog(dialog),
          closeDialog: () => ctx.closeDialog(),
          setNotice: (text, kind) => ctx.setNotice(text, kind),
          onConfirm: async (processedText) => {
            const result = await sendStagedMessage(destAgent, processedText, { cwd: "/", attachmentBaseDir: destAgent.repoPath });
            if (result.ok) {
              ctx.closeDialog();
              ctx.setNotice(`Sent to ${destAgent.id} in ${repoDisplayName(repo)}`, "info");
            } else {
              ctx.setNotice(`Send failed: ${result.stderr || result.stdout}`, "error");
            }
          },
          onCancel: () => {
            ctx.setNotice("Send cancelled", "info");
          },
        });
      }).finally(() => { dialog.inFlight = false; });
    },
  };
  ctx.showDialog(dialog);
}

/** Find the repo matching the currently selected repo header */
function findRepoByHeader(ctx: ActionCtx): RepoEntry | null {
  const header = ctx.agentTree.selectedRepoHeader;
  if (!header) return null;
  return ctx.repos.find((r) => repoDisplayName(r) === header) ?? null;
}

export function handleRenameRepo(ctx: ActionCtx) {
  const repo = findRepoByHeader(ctx);
  if (!repo) { ctx.setNotice("No repo selected", "error"); return; }
  ctx.showDialog({
    type: "input",
    prompt: `Rename ${repoDisplayName(repo)}:`,
    value: repo.nickname ?? "",
    onSubmit: (value: string) => {
      ctx.closeDialog();
      renameRepo(repo.path, value).then((result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
        if (result.ok) {
          // Update in-memory state so the UI reflects the change immediately
          const trimmed = value.trim();
          if (trimmed) { repo.nickname = trimmed; } else { delete repo.nickname; }
          ctx.watcher?.refresh();
        }
      }).catch((err) => {
        ctx.setNotice(`Error renaming: ${err}`, "error");
      });
    },
  });
}

function handleRemoveRepo(ctx: ActionCtx, repo?: RepoEntry) {
  const resolved = repo ?? findRepoByHeader(ctx);
  if (!resolved) { ctx.setNotice("No repo selected", "error"); return; }
  ctx.showDialog({
    type: "confirm",
    prompt: `Remove ${repoDisplayName(resolved)} from registry?\n(${resolved.path})`,
    confirmLabel: "Remove",
    focusedButton: "cancel",
    confirmColor: RED,
    onYes: () => {
      ctx.closeDialog();
      removeRepo(resolved.path).then((result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
        if (result.ok) {
          // Remove from in-memory repos so the UI reflects the change immediately
          const idx = ctx.repos.findIndex((r) => r.path === resolved.path);
          if (idx !== -1) { ctx.repos.splice(idx, 1); }
          ctx.watcher?.updateRepos(ctx.repos);
          ctx.watcher?.refresh();
        }
      }).catch((err) => {
        ctx.setNotice(`Error removing: ${err}`, "error");
      });
    },
  });
}

/** 'A' — add repo via folder browser (alias for handleFolderBrowser) */
export async function handleAddRepo(ctx: ActionCtx) {
  return handleFolderBrowser(ctx);
}

/** Count live agent directories under .itsybitsy/agents/ (archived agents do not block removal) */
async function countAgentDirs(repoPath: string): Promise<{ count: number; error?: string }> {
  const dir = runtimeNames.agentsDir(repoPath);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return { count: entries.filter((e) => e.isDirectory()).length };
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return { count: 0 };
    }
    return { count: 0, error: `Cannot read ${dir}: ${(err as Error).message}` };
  }
}

/** 'D' / 'x' on repo header — remove repo with safety check: must have zero agent directories */
export async function handleRemoveRepoSafe(ctx: ActionCtx) {
  const repo = findRepoByHeader(ctx);
  if (!repo) { ctx.setNotice("No repo selected", "error"); return; }

  const { count, error } = await countAgentDirs(repo.path);
  if (error) { ctx.setNotice(error, "error"); return; }
  if (count > 0) {
    ctx.setNotice(`Cannot remove: ${count} agent dir${count > 1 ? "s" : ""} still exist in ${repoDisplayName(repo)}`, "error");
    return;
  }

  handleRemoveRepo(ctx, repo);
}

export async function handleFolderBrowser(ctx: ActionCtx) {
  const startPath = process.cwd();
  const items = await buildFolderItems(startPath);
  const currentIdx = items.findIndex((i) => i.isCurrent);
  ctx.showDialog({
    type: "folder-browser",
    currentPath: startPath,
    items,
    selectedIndex: currentIdx !== -1 ? currentIdx : 0,
    focused: "list",
    scrollOffset: Math.max(0, (currentIdx !== -1 ? currentIdx : 0) - 7),
    onSelect: (path: string) => {
      const raw = basename(path);
      const sanitized = repoNameFromFolder(raw);
      if (!sanitized) {
        ctx.setNotice(`Cannot derive a valid name from ${raw}`, "error");
        return;
      }
      addRepo(path, sanitized).then(async (result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
        if (result.ok) { await reloadRepos(ctx); }
      }).catch((err) => {
        ctx.setNotice(`Error adding repo: ${err}`, "error");
      });
    },
    onNewRepo: (parentPath: string) => {
      ctx.showDialog({
        type: "input",
        prompt: newRepoPrompt(parentPath),
        value: "",
        onSubmit: (folderName: string) => {
          ctx.closeDialog();
          createRepo(parentPath, folderName).then(async (result) => {
            ctx.setNotice(result.message, result.ok ? "info" : "error");
            if (result.ok) { await reloadRepos(ctx); }
          }).catch((err) => {
            ctx.setNotice(`Error creating repo: ${err}`, "error");
          });
        },
      });
    },
  });
}

/**
 * Prompt of the New Repo folder-name dialog. The input dialog draws its prompt
 * as the title, so a long parent path loses its start ("New repo in
 * …/Developer/bun:") to keep the title inside the box.
 */
export function newRepoPrompt(parentPath: string): string {
  const prefix = "New repo in ";
  const suffix = ":";
  const room = dialogTitleMaxWidth() - prefix.length - suffix.length;
  return `${prefix}${elideLeft(parentPath, room)}${suffix}`;
}

/** A name this wide or narrower is never cut; a longer one keeps at least three characters and "…". */
const MIN_NAME = 4;
/**
 * The host's floor: a host this wide or narrower is not cut at the floor, and
 * when the floor fits a longer one keeps at least "…" and its last 23
 * characters. Without room for the floor the host can be cut further.
 */
const MIN_HOST_TAIL = 24;

/**
 * Title of the Clone here dialog, `Clone <name> from <host> (<path>) via
 * <peer> into:`, built at each render for the overlay's `max` title width
 * (pi-tui narrows the overlay with the terminal and cuts any longer line).
 * `<host>` is the host git will connect to and `<path>` the URL's path
 * (`owner/repo.git`: no scheme, user or host). The URL is untrusted peer
 * data, and its owner (the first path segment) is what tells a fork or a
 * stale remote apart.
 *
 * The columns are allocated, not shrunk step by step. The floor is
 * `Clone <name> from <host> (<owner>…) into:` with the name cut to
 * {@link MIN_NAME} and the host cut from the left to {@link MIN_HOST_TAIL}
 * (each only if longer). When the floor fits, the spare columns go, in this
 * order and each part up to its full width, to the host (a smaller left-cut),
 * the name, the rest of the path (cut from the right), and last
 * ` via <peer>`, which is shown whole or not at all. So whenever the floor
 * fits, the owner shows and an original and a fork with another owner get
 * different titles. When it does not, the owner is left out and the host
 * gets whatever is left beside the floor name and ` into:` (so it can keep
 * fewer than 23 characters), then the name; only when that leaves the host
 * fewer than 2 columns is the whole title cut at its end. The result is
 * never wider than `max`.
 */
export function clonePrompt(name: string, path: string, host: string, peer: string, max: number): string {
  const width = visibleWidth;
  const ownerEnd = path.indexOf("/", Math.max(0, path.search(/[^/]/)));
  const owner = ownerEnd === -1 ? path : path.slice(0, ownerEnd);
  const nameFloor = Math.min(width(name), MIN_NAME);
  const hostFloor = Math.min(width(host), MIN_HOST_TAIL);
  const pathFloor = Math.min(width(path), width(owner) + 1);
  const viaPeer = ` via ${peer}`;
  const title = (nameWidth: number, hostWidth: number, pathWidth: number | null, withPeer: boolean) =>
    `Clone ${truncatePeerField(name, nameWidth)} from ${elideLeft(host, hostWidth)}`
    + `${pathWidth === null ? "" : ` (${truncatePeerField(path, pathWidth)})`}${withPeer ? viaPeer : ""} into:`;

  let spare = max - width("Clone  from  () into:") - nameFloor - hostFloor - pathFloor;
  /** Up to `want` more columns from what is spare. */
  const take = (want: number) => {
    const given = Math.max(0, Math.min(spare, want));
    spare -= given;
    return given;
  };
  if (spare >= 0) {
    const hostWidth = hostFloor + take(width(host) - hostFloor);
    const nameWidth = nameFloor + take(width(name) - nameFloor);
    const pathWidth = pathFloor + take(width(path) - pathFloor);
    return title(nameWidth, hostWidth, pathWidth, spare >= width(viaPeer));
  }
  // No room for the owner: the host, then the name, share what is beside the floor name.
  spare = max - width("Clone  from  into:") - nameFloor;
  if (spare >= 2) {
    const hostWidth = take(width(host));
    return title(nameFloor + take(width(name) - nameFloor), hostWidth, null, false);
  }
  return truncatePeerField(title(nameFloor, width(host), null, false), max);
}

/** Registry names, lowercased, with a "Clone here" in flight: one clone per name at a time. */
const clonesInFlight = new Set<string>();

/**
 * 'c' on a remote-only repo header: clone the repo from the remote URL a peer
 * reports into an editable folder under `repos.cloneRoot`, then register it
 * under the peer's registry name, so the header becomes a shared local one on
 * the next refresh (SPEC §20.5). Resolves once the dialog is open; the clone
 * itself runs after submit.
 */
export async function handleCloneHere(ctx: ActionCtx): Promise<void> {
  const header = selectedRemoteRow(ctx)?.cloneSource;
  if (!header) {
    ctx.setNotice("Clone here works on a repo header that only a peer has", "error");
    return;
  }
  const { repoRegistryName: name, remoteUrl: url } = header;
  // The name goes into the title and the destination path: only a valid one.
  if (!isValidRepoName(name)) {
    ctx.setNotice(`Will not clone: ${header.peerName} reports a repo name that is not valid here`, "error");
    return;
  }
  if (url === null) {
    ctx.setNotice(`${header.peerName} reports no remote for ${header.repoName}`, "error");
    return;
  }
  const checked = checkCloneUrl(url);
  if ("refusal" in checked) {
    ctx.setNotice(checked.refusal, "error");
    return;
  }
  const key = name.toLowerCase();
  if (clonesInFlight.has(key)) {
    ctx.setNotice(`Already cloning ${name}`, "info");
    return;
  }
  const root = await resolveCloneRoot();
  const { host, path } = checked.parts;
  const peer = header.remoteUrlPeer ?? header.peerName;
  ctx.showDialog({
    type: "input",
    prompt: (maxWidth) => clonePrompt(name, path, host, peer, maxWidth),
    value: cloneDestination(root, name, header.relPath),
    onSubmit: (dest: string) => {
      ctx.closeDialog();
      if (!dest.trim()) { ctx.setNotice("Clone cancelled", "info"); return; }
      if (clonesInFlight.has(key)) { ctx.setNotice(`Already cloning ${name}`, "info"); return; }
      clonesInFlight.add(key);
      ctx.setNotice(`Cloning ${name}…`, "info");
      cloneRepo({ url, dest, registryName: name, cloneRoot: root }).then(async (result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
        if (result.ok) await reloadRepos(ctx);
      }).catch((err) => {
        ctx.setNotice(`Error cloning: ${err}`, "error");
      }).finally(() => clonesInFlight.delete(key));
    },
  });
}

/** Reload the registry into ctx.repos and point the host and the watcher at the new list. Also run after Telegram's /clone. */
export async function reloadRepos(ctx: ActionCtx) {
  const freshRepos = await listRepos();
  ctx.repos.length = 0;
  ctx.repos.push(...freshRepos);
  ctx.setRepos?.(ctx.repos);
  ctx.watcher?.updateRepos(ctx.repos);
  ctx.watcher?.refresh();
}

export function handleResolveHealth(ctx: ActionCtx) {
  if (ctx.rightPane.mode !== "REPO" || !ctx.agentTree.selectedRepoHeader) {
    ctx.setNotice("Fix is only available in REPO mode", "error");
    return;
  }
  const report = ctx.healthReport;
  if (!report || report.warnings.length === 0) {
    ctx.setNotice("No health issues to fix", "info");
    return;
  }
  const resolvable = getResolvableWarnings(report.warnings);
  if (resolvable.length === 0) {
    ctx.setNotice("No auto-resolvable issues", "info");
    return;
  }

  const lines = resolvable.map((w) => {
    const icon = w.severity === "error" ? "🔴" : w.severity === "warning" ? "⚠️" : "ℹ️";
    return `${icon} ${w.fix || w.message}`;
  });

  ctx.showDialog({
    type: "confirm",
    prompt: `Auto-fix ${resolvable.length} issue(s)?\n${lines.join("\n")}`,
    confirmLabel: "Fix",
    focusedButton: "cancel",
    width: 80,
    onYes: () => {
      ctx.closeDialog();
      ctx.executeAndRefresh(async () => {
        const result = await resolveHealthWarnings(resolvable);
        const msg = result.failed > 0
          ? `Fixed ${result.resolved}, failed ${result.failed}`
          : `Fixed ${result.resolved} issue(s)`;
        ctx.setNotice(msg, result.failed > 0 ? "error" : "info");
        ctx.watcher?.recheckHealth();
      });
    },
  });
}
