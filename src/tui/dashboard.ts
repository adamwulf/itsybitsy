import {
  peerAttachmentCandidates, stagePeerAttachments, type PeerAttachmentCandidate, type StagedPeerAttachments,
} from "../peers/dashboard-attachments";
import { repoRowKey } from "./row-keys";
import { lifecyclePast, type RemoteLifecycleOutcome, type RemoteLifecycleRequest, type RemoteRowChange } from "../peers/remote-lifecycle";
import type { RemoteEscRequest } from "../peers/remote-esc";
import type { RemotePermissionOutcome, RemotePermissionRequest } from "../peers/remote-permissions";
import { pushFailedNotice, pushRetryHint } from "../push-failure";
import { singleLine } from "../peers/single-line";
import { remoteLifecycleDenial, remotePermissionDenial, remoteSendDenial, remoteSnapshotDenial } from "../peers/remote-start-caller";
import { saveRemoteSnapshotNote, takeRemoteSnapshot, type RemoteSnapshotReply } from "../peers/remote-snapshot";
/**
 * Main TUI dashboard — agent tree + live tmux pane + all keybindings.
 * Composes AgentTree, TmuxPane, RightPane, StatusBar, and dialog system.
 *
 * Sub-modules:
 *   agent-tree.ts     — AgentTreeComponent + formatAgentRow
 *   color-scheme.ts   — terminal color scheme detection + getStateColors
 *   dialog-handler.ts — DialogState type + dialog input routing
 *   agent-actions.ts  — agent action handlers (retire, merge, send, etc.)
 *   pane-manager.ts   — RightPaneComponent + pane mode cycling + async loading
 */

import {
  TUI,
  matchesKey,
  Key,
  truncateToWidth,
  visibleWidth,
  isKeyRelease,
} from "@mariozechner/pi-tui";
import type { Component, OverlayHandle } from "@mariozechner/pi-tui";
import { listRepos, loadRegistry, setRepoDefaultAgentType, setRepoMergeBase, setRepoNotes } from "../registry";
import { claimScheduledRun, readScheduledTasks, recordScheduledRunResult } from "../scheduled-tasks";
import { Scheduler, startLocalScheduledAgent } from "../scheduler";
import { scanAndKillOrphans } from "../agent-lifecycle";
import { startOrphanScanTimer, type OrphanScanTimer } from "../orphan-scan-timer";
import { shortPeerId } from "../peers/store";
import { readConfig, checkDeprecatedConfigKeys } from "../config";
import { validateAllAgentTypes, ensureAgentTypesDir, listSpawnableTypeNamesSync } from "../agent-types";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { peerSnapshot } from "../peers/peer-link";
import type { RepoEntry } from "../registry";
import { readRepoCloneInfo, resolveCloneRoot, type RepoCloneInfo } from "../clone-repo";
import { AgentWatcher } from "../watcher";
import { TmuxPoller, hasAttachedClient, resizeTmuxWindow, expandTabs } from "../tmux-poller";
import { metadataCliOrClaude } from "../agent-cli";
import {
  BOUNCE_COMMAND,
  BOUNCE_QUIT_DELAY_MS,
  BOUNCE_SIGNAL,
  IB_COORDINATOR_SESSION,
  acquireSystemCoordinator,
  takeCoordinatorPaneWarning,
  ensureSystemCoordinator,
  captureSystemCoordinatorDisplay,
  releaseSystemCoordinator,
  sanitizeTmuxInput,
  isCoordinatorRestartCommand,
  restartSystemCoordinatorFresh,
} from "../coordinator";
import type { Agent, FlatEntry, RemoteEntry, PendingQuestion } from "../agents";
import { agentWorktreePath } from "../agents";
import { captureAgentDiff } from "../peers/agent-diff";
import { DEFAULT_MERGE_BASE, listMergeBaseChoices, savedMergeBase } from "../merge-base";
import { GIT_STATUS_PROBE_MS, getBranchHead, gitStatusSpawnCtx, probeWorktreeGitStatus, type WorktreeCleanliness } from "../git-status";
import { SplitPane } from "./split-pane";
import { TypePickerKeyboard } from "./type-picker-keyboard";
import { installTerminalCleanup } from "./terminal-cleanup";
import { installWatchCrashHandlers, type WatchCrashHandlers } from "./watch-crash";
import { wrapSingleLine, wordWrapLines, wordWrapSingleLine, padLines } from "./wrap";
import { CaptureView, noSessionPanel, openedInTerminalPanel } from "./capture-view";
import { RemotePane } from "./remote-pane";
import { PeerPanePoller, type PeerPaneSource } from "./peer-pane-poller";
import { RemotePrompt } from "./remote-prompt";
import { RemoteInfoProbe, sameAgentProbe } from "./remote-info-probe";
import { closeOsc8 } from "../hyperlinks";
import { codexUsageResult, fetchGeminiUsage, newerCodexReading, passedCodexResets, readCodexLogUsage } from "../usage";
import type { CodexUsageReading, UsageData } from "../usage";
import { fetchCodexLiveUsage } from "../codex-live-usage";
import { LM_STUDIO_POLL_MS, pollLmStudioModels } from "../lmstudio";
import { readClaudeUsage } from "../claude-rate-limits";
import { InjectionContext } from "../types";
import { getStateColors, setupColorSchemeDetection } from "./color-scheme";
import { installExitDrain, openTerminalOutput, sameTerminalAsStdout } from "./terminal-writer";
import { WatchTerminal } from "./watch-terminal";
import { AgentTreeComponent, nextRepoFilter, SYSTEM_COORDINATOR_ID } from "./agent-tree";
import { TeamsTreeComponent, flattenTeamsTree } from "./teams-tree";
import { ChannelPaneComponent } from "./channel-pane";
import { TeamLogPaneComponent } from "./team-log-pane";
import { SidebarComponent, SIDEBAR_WIDTH } from "./sidebar";
import type { SidebarMode, SelectionSource } from "./sidebar";
import { InfoPanelComponent } from "./info-panel";
import { listTeams, getTeam } from "../teams";
import type { Team } from "../teams";
import type { DialogState, DialogViewport, FuzzyDialog } from "./dialog-handler";
import {
  DIALOG_WIDTH, MULTI_SELECT_WIDTH, dialogTitleMaxWidth,
  handleDialogInput, syncNewAgentMachine, renderTextareaBlock, buildFolderBrowserContent, buildMoveAgentContent, buildNewAgentFormContent,
  canSchedule, SEND_DELAYS_MINUTES,
  buildSetupContent, buildPermissionsEditorContent, buildMultiSelectContent, refilterFuzzyDialog,
} from "./dialog-handler";
import { renderSendTargetLines } from "./send-target";
import type { PendingFanOut } from "./send-fanout";
import {
  RightPaneComponent, colorizeDiff, colorizeLog,
  PANE_MODES, FULL_WIDTH_MODES, DEFAULT_MODE_INDEX, SYSTEM_VIEWS, REPO_VIEWS, nextPane, type CoordinatorView,
  cyclePaneMode, jumpToMode, triggerAsyncLoadIfNeeded,
  loadAgentLog, loadTailLogFrom, isTailLogMode, loadAgentPrompt, localPaneReader, systemPaneReader, SYSTEM_PANE_KEY,
} from "./pane-manager";
import type { PaneMode, PaneReader, TailLogMode } from "./pane-manager";
import { localDenialsKey, REMOTE_DENIALS_POLICY } from "./denials-pane";
import { INFO_PANEL, RemotePaneReaders } from "./remote-pane-reader";
import * as agentActions from "./agent-actions";
import { RESET, BOLD, DIM, RED, GREEN, YELLOW, DIM_GRAY, REVERSE } from "./colors";
import { FocusManager } from "./focus";
import type { FocusTarget, SubFocus } from "./focus";
import { SystemDashboardComponent } from "./system-dashboard";
import { loadLayout, saveLayoutDebounced, cancelPendingSave, flushPendingSave } from "./layout";
import { cleanMachineName, initializeMachineName } from "../machine-name";
import {
  DEFAULT_TMUX_WIDTH, PINNED_TMUX_WIDTH,
  getLiveMainWidth, getLiveLeftPaneWidth, getLiveRightPaneWidth,
  clampLeftWidthAbsolute, clampSidebarWidth,
} from "./widths";
import { cancelPaste } from "./clipboard";
import type { LayoutState } from "./layout";
import { textHeader } from "../peers/peer-outbox";
import type { SendTarget } from "../peers/send-frame";
import { InputFieldComponent } from "./input-field";
import { newAgent, pauseAgent, pullRepo, repoHasRemotes, stopBackgroundPulls, teamSend as ibTeamSend, type IbCommandResult } from "../ib-commands";
import { sendStagedMessage } from "./message-send";
import type { StagedTeamSendOptions, TeamSendResult } from "./message-send";
import { choosePaths, peerAttachmentPrompt, promptAndStageAttachmentsIfNeeded } from "./attachment-prompt";
import { getResolvableWarnings } from "../health-check";
import { logToWatchLog, logWarning, setWatchRunning } from "../watch-log";
import { notifyBounceCompleted, notifyBounceStarted, recordBounceShutdown } from "./watch-bounce";
import { sandboxCollectorHealth, type CollectorHealth } from "../sandbox-collector-light";
import { SANDBOX_DENIAL_COLLECTOR_ENABLED } from "../sandbox-log-launch";
import {
  readRemoteControlFiles, remoteControlStatus,
  type RemoteControlFiles, type RemoteControlFilesOptions, type RemoteControlStatus,
} from "../remote-control-light";
import { telegramLight, type TelegramConnectionView } from "../channels/connection-view";
import { syncPeersDialog, type PeersDialogService } from "./peers-dialog";
import { buildScheduledTaskFormContent } from "./scheduled-dialog";
import { captureAgentPane, readAgentPromptText } from "../peers/agent-pane";
import { readAgentDenials, readAgentDiffText, readAgentLogWindow, readAgentProbe, readAgentStatusText } from "../peers/agent-reads";
import { listReassignCandidates } from "../peers/remote-reassign";
import { PeerService, defaultPeerServiceDeps, type PeerServiceView } from "../peers/service";
import { localTerminalHost } from "../peers/terminal-host";
import { remoteTerminalSessionFor } from "../peers/terminal-window";
import { peerLinkStatus, type PeerLinkState } from "../peers/poller";
import { peerEntryKey, remoteMessageTarget, remoteTitle, type RemoteMessageEntry } from "./peer-repos";
import { actionCapability, footerHints, footerShows, paletteActions, resolveKeyAction, type FooterLayout, type KeyAction } from "./action-table";
import { localAgentHandle, selectedAgentHandle, selectedRowAccess } from "./agent-handle";

// Re-export for test compatibility
export { AgentTreeComponent, formatAgentRow } from "./agent-tree";
export { RightPaneComponent, colorizeDiff, colorizeLog } from "./pane-manager";
export { SidebarComponent, SIDEBAR_WIDTH } from "./sidebar";
export { InfoPanelComponent } from "./info-panel";
export { FocusManager } from "./focus";
export type { FocusTarget } from "./focus";
export { InputFieldComponent } from "./input-field";
export { SystemDashboardComponent } from "./system-dashboard";
export type { Selection } from "./selection";
export { REMOTE_READ_ONLY_NOTICE } from "./row-access";

const LEFT_WIDTH_STEP = 5;

/**
 * The usage fetchers behind the status-bar poll. Tests swap them so that a
 * dashboard test never runs `agy` or `codex app-server`, or reads the real
 * ~/.itsybitsy and ~/.codex.
 */
export const usageFetchCtx = new InjectionContext({
  readClaudeUsage,
  fetchGeminiUsage,
  readCodexLogUsage,
  fetchCodexLiveUsage,
});

/** How often `ib watch` probes live Codex usage (`codex app-server`) after the probe at start. */
export const CODEX_LIVE_PROBE_INTERVAL_MS = 8 * 60 * 60_000;

// findLastTwoSeparators moved to wrap.ts — re-exported for external consumers
export { findLastTwoSeparators } from "./wrap";

/**
 * Tmux output pane — shows live tmux capture for the selected agent.
 * Wraps long lines to pane width, supports scroll-back from bottom.
 * The capture, its chrome slice and its wrap live in a CaptureView
 * (capture-view.ts), shared with the per-repo coordinator and remote panes.
 */
export class TmuxPaneComponent implements Component {
  agent: Agent | null = null;
  /** Whether at least one poll has completed for the current agent */
  hasPolled = false;
  /** Lines scrolled back from the bottom. 0 = following newest output. */
  get scrollBack(): number { return this.captureView.scrollBack; }
  set scrollBack(offset: number) { this.captureView.scrollBack = offset; }
  /** Available display height, set by dashboard before render */
  displayHeight = 20;
  /** Whether the agent's tmux session has an attached external client */
  clientAttached = false;
  /** Whether to trim Claude's input separator from the bottom of output */
  trimInputSeparator = false;
  /** Lines below the last separator (status line), populated by parseStatusLines() */
  statusLines: string[] = [];
  /** When true, render output without requiring an agent (used for coordinator) */
  agentless = false;
  agentlessModel?: string;
  /**
   * Called by resetForAgent(). The dashboard points it at the feeding poller's
   * redeliverNext(): the poller only delivers changed output, so after a reset
   * on the same session it must re-deliver an unchanged capture.
   */
  onReset?: () => void;
  /**
   * The capture and its memoized chrome slice and word-wrap. The wrap is of
   * the chrome-SLICED transcript when trimInputSeparator is set (input-box
   * chrome removed on the UNWRAPPED logical lines first), so wrapping never
   * sees the input separators. render() and parseStatusLines() run several
   * times between polls (input-field height, status-line count, then the
   * actual render); the caches keep repeated renders O(1).
   */
  readonly captureView = new CaptureView();

  /** The displayed capture, including the history snapshot while browsing. */
  get rawOutput(): string {
    return this.captureView.raw ?? "";
  }

  set rawOutput(raw: string) {
    this.captureView.raw = raw || null;
  }

  invalidate(): void {}

  /** The capture as the agent's CLI draws it, so the view slices the right input box. */
  private syncCli(): void {
    this.captureView.cli = metadataCliOrClaude(this.agent?.meta.model ?? this.agentlessModel);
  }

  /**
   * Word-wrap the transcript to `width`: the chrome-sliced transcript when
   * trimInputSeparator is set, else the full capture. Reuses the memoized
   * result when neither the (sliced) raw nor the width changed.
   */
  getWrapped(width: number): string[] {
    this.syncCli();
    return this.captureView.wrapped(width, this.trimInputSeparator);
  }

  /** Reset state when switching agents */
  resetForAgent() {
    this.captureView.reset("");
    this.hasPolled = false;
    this.clientAttached = false;
    this.onReset?.();
  }

  scrollUp(amount = 1) {
    this.captureView.scrollBy(amount);
  }

  scrollDown(amount = 1) {
    this.captureView.scrollBy(-amount);
  }

  /**
   * Pre-compute status lines from rawOutput without rendering: the CLI's
   * chrome below its input separator (Claude's status bar, or codex's status
   * bar + prompt), each truncated to width, never wrapped (a wrapped status
   * bar would spill onto rows the overlay didn't reserve). Call before
   * render() so the dashboard can account for statusLines height.
   */
  parseStatusLines(width: number): void {
    this.statusLines = [];
    if (!this.trimInputSeparator || !this.rawOutput) return;
    this.syncCli();
    this.statusLines = this.captureView.statusLines(width);
  }

  render(width: number): string[] {
    if (!this.agent && !this.agentless) {
      return padLines([truncateToWidth(`${DIM}No agent selected${RESET}`, width, "")], this.displayHeight);
    }
    const geometry = { width, height: this.displayHeight, trimChrome: this.trimInputSeparator };
    this.captureView.rememberGeometry(geometry);

    // Agentless mode: simplified state handling (no clientAttached/stopped display)
    if (this.agentless) {
      if (!this.hasPolled && !this.captureView.hasHistory) {
        return padLines([
          truncateToWidth(`${DIM}Waiting for output...${RESET}`, width, ""),
        ], this.displayHeight);
      }
      if (!this.rawOutput) {
        return padLines([
          truncateToWidth(`${YELLOW}Session stopped${RESET}`, width, ""),
          truncateToWidth(`${DIM}Press R to restart${RESET}`, width, ""),
        ], this.displayHeight);
      }
      // Fall through to normal output rendering below
    }

    // Show centered message when agent's tmux session is opened in an external terminal
    if (this.clientAttached && this.agent) {
      return openedInTerminalPanel(width, this.displayHeight, this.agent.id, this.agent.meta.tmux_session);
    }

    // Graceful display for stopped/orphaned agents (no tmux session)
    if (this.hasPolled && !this.rawOutput && this.agent) {
      return noSessionPanel(width, this.displayHeight, {
        id: this.agent.id,
        state: this.agent.state,
        stateColor: getStateColors()[this.agent.state] ?? getStateColors().unknown!,
        detail: `Session: ${this.agent.meta.tmux_session}`,
      });
    }

    if (!this.rawOutput && this.agent) {
      return padLines([
        truncateToWidth(`${BOLD}${this.agent.id}${RESET} ${DIM}(${this.agent.meta.tmux_session})${RESET}`, width, ""),
        truncateToWidth(`${DIM}Waiting for tmux output...${RESET}`, width, ""),
      ], this.displayHeight);
    }

    // rawOutput is tmux -J output (soft-wrapped continuation rows already
    // rejoined), so the view's wrap is the single place the whole transcript
    // gets word-wrapped to the current width. The stored offset is clamped to
    // what this output can show.
    this.syncCli();
    const body = this.captureView.renderBody(geometry);
    return body.lines;
  }
}

/**
 * Whether the agent is an agy agent that is not stopped or archived — the
 * only case in which the status bar polls `agy -p /usage`.
 */
function isLiveAgyAgent(agent: Agent): boolean {
  return !agent.archived && agent.state !== "stopped" && metadataCliOrClaude(agent.meta.model) === "agy";
}
// Codex input-chrome detection moved to wrap.ts (findCodexInputChromeLogical,
// used by computeChromeSlice) — it now runs on UNWRAPPED logical lines.

/** Merge sidebar lines and main area lines side by side with a separator */
function mergeSidebarAndMain(
  sidebarLines: string[],
  mainLines: string[],
  height: number,
  mainWidth: number,
  sidebarWidth = SIDEBAR_WIDTH,
): string[] {
  const result: string[] = [];
  const count = Math.max(sidebarLines.length, mainLines.length, height);
  for (let i = 0; i < count; i++) {
    const sl = i < sidebarLines.length ? sidebarLines[i]! : "";
    const ml = i < mainLines.length ? mainLines[i]! : "";
    const leftPadded = padToWidth(sl, sidebarWidth);
    result.push(leftPadded + `${DIM_GRAY}│${RESET}` + truncateToWidth(ml, mainWidth, ""));
  }
  return result;
}

/** Pad a string to exact visible width, inserting RESET before padding if it has ANSI */
function padToWidth(str: string, width: number): string {
  const vw = visibleWidth(str);
  if (vw >= width) return truncateToWidth(str, width, "");
  const needsReset = str.includes("\x1b[");
  return str + (needsReset ? RESET : "") + " ".repeat(width - vw);
}

/** The right pane's text for a selected remote-only repo header, in every mode but TREE (SPEC §20.5). */
export const REMOTE_RIGHT_PANE_TEXT = "Not available for remote agents";

/** The header's red notice for a Ctrl+C with a move of an agent under way ({@link Dashboard.ctrlC}). */
export const MOVE_IN_PROGRESS_NOTICE = "Move in progress (Ctrl+C again to force quit)";

/** How long quitting waits for its peer step (`shutdownPeerTransfers`): the 2 s its Telegram and scheduler steps get too. */
export const PEER_QUIT_BOUND_MS = 2_000;

function quitBoundTimer(ms: number, fn: () => void): () => void {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
}

/**
 * A pending peer request's header status after its `…` (SPEC §20.5): the
 * bytes written to the link for attachments, then, once all are written, the
 * wait for the peer's reply, since written bytes can still be in flight.
 */
function transferStatus(progress: agentActions.TransferProgress): string {
  if (progress.sent) return ` waiting for ${progress.peerName} to confirm`;
  return progress.total === undefined ? "" : ` ${progress.bytes} / ${progress.total} bytes`;
}

/** A remote agent's key: `currentAgentKey` and its draft while it is selected. */
function remoteAgentKey(row: Extract<RemoteEntry, { kind: "remote-agent" }>): string {
  return `${row.peerId}/${row.remote.repoRegistryName}/${row.remote.id}`;
}

/**
 * The selected remote agent's capture (or a repo header's placeholder)
 * and the right pane, side by side on the split layout's seam, `height` rows.
 * `center` is the center column's width and the rows above the editor
 * (DashboardComponent.remoteCaptureSize). `input` renders the message editor
 * and the CLI's status lines at that width; they sit at the bottom of the
 * center pane, as on a local agent's tmux pane. `rightPane`, given for a
 * remote agent, renders its split mode; without it the right pane is the
 * "not available" placeholder. Each placeholder is word-wrapped to its pane
 * (the right pane is often narrow), and a word longer than the pane is broken.
 */
function renderRemotePanes(entry: RemoteEntry, pane: RemotePane, mainWidth: number, center: { width: number; height: number }, height: number, input?: (width: number) => string[], rightPane?: (width: number, rows: number) => string[]): string[] {
  const lw = center.width;
  const rw = Math.max(1, mainWidth - lw - 1);
  const editor = input?.(lw) ?? [];
  const placeholder = (text: string, width: number, rows: number) =>
    padLines(wordWrapSingleLine(text, width).map((line) => `${DIM}${truncateToWidth(line, width, "")}${RESET}`), rows);
  const body = entry.kind === "remote-repo-header" ? placeholder(`Remote repo on ${entry.peerName} (read-only)`, lw, center.height) : pane.render(lw, center.height);
  // Clamped like the coordinator's view: the peer's status lines can be long (a `/` menu).
  const column = [...body, ...editor].slice(0, height);
  const right = rightPane?.(rw, height) ?? placeholder(REMOTE_RIGHT_PANE_TEXT, rw, height);
  const sep = `${DIM_GRAY}│${RESET}`;
  return column.map((line, i) => closeOsc8(padToWidth(line, lw)) + sep + (right[i] ?? ""));
}

/**
 * Footer clock format: 24-hour HH:MM. Built once and reused — toLocaleTimeString()
 * builds a new formatter on every call, which was ~5% of an idle `ib watch`
 * profile. No seconds, so the clock only needs a render once a minute
 * (DashboardComponent.scheduleClockRender). hourCycle "h23" keeps midnight at 00.
 */
const FOOTER_CLOCK_FORMAT = new Intl.DateTimeFormat("en-US", {
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

/** Footer clock text for `date` (HH:MM, 24-hour). */
export function formatFooterClock(date: Date): string {
  return FOOTER_CLOCK_FORMAT.format(date);
}

/** True when two usage readings render the same status-bar text. */
function sameUsage(a: UsageData | null, b: UsageData | null): boolean {
  if (a === null || b === null) return a === b;
  return a.sessionPct === b.sessionPct && a.weeklyPct === b.weeklyPct
    && a.sessionReset === b.sessionReset && a.weeklyReset === b.weeklyReset
    && a.sessionWindowEnded === b.sessionWindowEnded;
}

/** Status bar component */
class StatusBarComponent implements Component {
  pendingQuestions = 0;
  errorCount = 0;
  claudeUsage: UsageData | null = null;
  claudeUsageError = false;
  geminiUsage: UsageData | null = null;
  geminiUsageError = false;
  /** An agy usage run looked like a login prompt; gemini polling is off until restart. */
  geminiLoginNeeded = false;
  codexUsage: UsageData | null = null;
  codexUsageError = false;
  version = "";
  /** The footer layout of the effective selection: "header" on a local or remote-only repo header. */
  layout: FooterLayout = "agent";
  /**
   * The test for whether the footer lists an action's hint (footerShows),
   * taken once per render. The dashboard sets it, so the footer filters by
   * the same capabilities the read-only guard checks (SPEC §20.5).
   */
  hintFilter: () => (action: KeyAction) => boolean = () => () => true;
  hasResolvableWarnings = false;
  denialsFocused = false;

  invalidate(): void {}

  render(width: number): string[] {
    const errBadge = this.errorCount > 0
      ? `  ${BOLD}${RED}[${this.errorCount} errors]${RESET}${DIM}`
      : "";
    const claudeUsageStr = this.formatUsage("claude", this.claudeUsage, this.claudeUsageError);
    const geminiUsageStr = this.geminiLoginNeeded
      ? `${YELLOW}⚠️  gemini: agy login needed${RESET}`
      : this.formatUsage("gemini", this.geminiUsage, this.geminiUsageError);
    const codexUsageStr = this.formatUsage("codex", this.codexUsage, this.codexUsageError);
    const timeStr = formatFooterClock(new Date());
    const versionStr = this.version ? `v${this.version}` : "";
    const rightUsage = this.composeRight(geminiUsageStr, codexUsageStr);
    const row2Right = this.composeRight(rightUsage, versionStr ? `${DIM}${versionStr}${RESET}` : "");

    // The hints come from the action table, filtered by the selected row's
    // capabilities: a remote row's footer is the local footer of its layout
    // without the keys it refuses (SPEC §20.5).
    const [hints1, hints2] = footerHints(this.layout, this.hintFilter(), this);
    const row1Left = `${DIM}${hints1.join("    ")}${errBadge}${RESET}`;
    const row2Left = `${DIM}${timeStr}  ${hints2.join("    ")}${RESET}`;

    const row1 = this.composeLine(row1Left, claudeUsageStr, width);
    const row2 = this.composeLine(row2Left, row2Right, width);

    return [row1, row2];
  }

  private composeLine(left: string, right: string, width: number): string {
    if (!right) return truncateToWidth(left, width, "");
    const leftW = visibleWidth(left);
    const rightW = visibleWidth(right);
    const gap = Math.max(2, width - leftW - rightW - 1);
    return truncateToWidth(left + " ".repeat(gap) + right, width, "");
  }

  private composeRight(primary: string, secondary: string): string {
    if (primary && secondary) return `${primary}  ${secondary}`;
    return primary || secondary;
  }

  private formatUsage(label: "claude" | "codex" | "gemini", usage: UsageData | null, usageError: boolean): string {
    const prefix = usageError ? "⚠️  " : "";
    if (!usage) {
      return usageError ? `${YELLOW}⚠️  ${label} usage unavailable${RESET}` : "";
    }
    const parts: string[] = [];
    if (usage.sessionPct !== null && !usage.sessionWindowEnded) {
      const pct = usage.sessionPct;
      const color = pct > 90 ? RED : pct > 80 ? YELLOW : DIM;
      const reset = usage.sessionReset ? ` (${usage.sessionReset})` : "";
      parts.push(`${color}session:${pct}%${reset}${RESET}`);
    }
    if (usage.weeklyPct !== null) {
      const pct = usage.weeklyPct;
      const color = pct > 90 ? RED : pct > 80 ? YELLOW : DIM;
      const reset = usage.weeklyReset ? ` (${usage.weeklyReset})` : "";
      parts.push(`${color}weekly:${pct}%${reset}${RESET}`);
    }
    if (parts.length === 0) return "";
    return `${prefix}${label} ${parts.join("  ")}`;
  }
}

/** Draws the current dialog as a centered bordered box overlay */
class DialogOverlayComponent implements Component {
  constructor(
    private readonly getDialog: () => DialogState,
    private readonly getRepoPaths: () => Set<string>,
    private readonly getViewport: () => DialogViewport,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const dialog = this.getDialog();
    if (!dialog) return [];

    const innerWidth = width - 4; // 2 border + 2 padding
    const { title, contentLines } = this.buildContent(dialog, innerWidth);

    const lines: string[] = [];
    const titleStr = ` ${title} `;
    const topPadding = Math.max(0, width - 3 - visibleWidth(titleStr));
    lines.push(`┌─${BOLD}${titleStr}${RESET}${"─".repeat(topPadding)}┐`);

    for (const cl of contentLines) {
      const pad = Math.max(0, innerWidth - visibleWidth(cl));
      lines.push(`│  ${cl}${" ".repeat(pad)}│`);
    }

    lines.push(`└${"─".repeat(width - 2)}┘`);
    // The dialog is the overlay itself; see DashboardComponent.render's return.
    return lines.map(expandTabs);
  }

  private buildContent(dialog: NonNullable<DialogState>, innerWidth: number): { title: string; contentLines: string[] } {
    switch (dialog.type) {
      case "confirm": {
        const wrapped = wordWrapLines(dialog.prompt, innerWidth);
        const btnColor = dialog.confirmColor ?? GREEN;
        const confirmBtn = dialog.focusedButton === "confirm" ? `${BOLD}${btnColor}[ ${dialog.confirmLabel} ]${RESET}` : `[ ${dialog.confirmLabel} ]`;
        const cancelBtn = dialog.focusedButton === "cancel" ? `${BOLD}${GREEN}[ Cancel ]${RESET}` : `[ Cancel ]`;
        const contentLines = [...wrapped, "", `  ${cancelBtn}   ${confirmBtn}`];
        if (dialog.checkbox) {
          const label = `[${dialog.checkbox.checked ? "x" : " "}] ${dialog.checkbox.label}`;
          const checkbox = dialog.focusedButton === "checkbox" ? `${BOLD}${REVERSE}${label}${RESET}` : label;
          contentLines.push("", `  ${checkbox}  ${DIM}(Space to toggle)${RESET}`);
        }
        return { title: "Confirm", contentLines };
      }
      case "input": {
        return {
          // A built title gets this render's width: the overlay narrows with the terminal.
          title: typeof dialog.prompt === "string" ? dialog.prompt : dialog.prompt(dialogTitleMaxWidth(innerWidth + 4)),
          contentLines: [...(dialog.hint ? wordWrapLines(dialog.hint, innerWidth) : []), truncateToWidth(`> ${dialog.value}█`, innerWidth, "")],
        };
      }
      case "add-permission": {
        const inputLine = dialog.focused === "input"
          ? truncateToWidth(`> ${dialog.value}█`, innerWidth, "")
          : truncateToWidth(`> ${dialog.value}`, innerWidth, "");
        const toggleText = dialog.canSpawnChildren
          ? "[ Turn OFF subagent spawning ]"
          : "[ Turn ON subagent spawning ]";
        const toggleBtn = dialog.focused === "toggle"
          ? `${BOLD}${GREEN}${toggleText}${RESET}`
          : toggleText;
        return {
          title: dialog.prompt,
          contentLines: [
            inputLine,
            `${DIM}(Tab to toggle spawn permission)${RESET}`,
            "",
            `  ${toggleBtn}`,
          ],
        };
      }
      case "select": {
        const lines: string[] = [`${DIM}(j/k, Enter, Esc)${RESET}`];
        for (let i = 0; i < dialog.items.length; i++) {
          const prefix = i === dialog.selectedIndex ? `${GREEN}> ` : "  ";
          const suffix = i === dialog.selectedIndex ? RESET : "";
          lines.push(truncateToWidth(`${prefix}${dialog.items[i]}${suffix}`, innerWidth, ""));
        }
        return { title: dialog.prompt, contentLines: lines };
      }
      case "multi-select": {
        return buildMultiSelectContent(dialog, innerWidth);
      }
      case "fuzzy": {
        const matchCount = dialog.filteredItems.length;
        const headerLine = `${DIM}[${matchCount} matches]${RESET}`;
        const queryLine = truncateToWidth(`> ${dialog.query}█`, innerWidth, "");
        const maxVisible = 5;
        const start = Math.max(0, Math.min(dialog.selectedIndex - maxVisible + 1, dialog.filteredItems.length - maxVisible));
        const visible = dialog.filteredItems.slice(start, start + maxVisible);
        const itemLines = visible.map((item, i) => {
          const actualIndex = start + i;
          const prefix = actualIndex === dialog.selectedIndex ? `${GREEN}> ` : "  ";
          const suffix = actualIndex === dialog.selectedIndex ? RESET : "";
          return truncateToWidth(`${prefix}${item}${suffix}`, innerWidth, "");
        });
        return { title: `${dialog.prompt}`, contentLines: [headerLine, queryLine, ...itemLines] };
      }
      case "cleanup-warnings": {
        const rows = dialog.text.split("\n").flatMap(line => wrapSingleLine(line, innerWidth));
        const height = Math.max(1, (process.stdout.rows || 24) - 4);
        dialog.offset = Math.min(dialog.offset, Math.max(0, rows.length - height));
        const content = rows.slice(dialog.offset, dialog.offset + height);
        const hint = rows.length > height ? "↑/↓ scroll · Esc close" : "Esc close";
        content.push(`${DIM}${truncateToWidth(hint, innerWidth, "")}${RESET}`);
        return { title: dialog.title ?? "Cleanup warnings", contentLines: content };
      }
      case "help": {
        const lines = dialog.lines.map((line) => truncateToWidth(line, innerWidth, ""));
        return { title: "Help", contentLines: lines };
      }
      case "textarea": {
        const lines: string[] = [];
        // The `To:` field; a frozen dialog draws its list closed.
        if (dialog.target) lines.push(...renderSendTargetLines(dialog.target, dialog.focusedButton === "target", innerWidth, dialog.target.open && !dialog.inFlight));
        const { outputLines, hasScrollIndicator } = renderTextareaBlock(dialog.buffer, innerWidth, dialog.focusedButton === "text");
        lines.push(...outputLines);
        if (hasScrollIndicator) { lines.push(`${DIM}↑${RESET}`); }
        const submit = `[ ${dialog.submitLabel ?? "Send"} ]`;
        const sendLabel = dialog.focusedButton === "send" ? `${BOLD}${GREEN}${submit}${RESET}` : submit;
        const cancelLabel = dialog.focusedButton === "cancel" ? `${BOLD}${GREEN}[ Cancel ]${RESET}` : `[ Cancel ]`;
        const leftSide = `  ${cancelLabel}   ${sendLabel}`;
        if (dialog.onSendEsc || canSchedule(dialog)) {
          const escLabel = dialog.focusedButton === "esc" ? `${BOLD}${GREEN}[ Send Esc ]${RESET}` : `[ Send Esc ]`;
          const schedule = dialog.focusedButton === "schedule" ? `${BOLD}${GREEN}[ Schedule ]${RESET}` : "[ Schedule ]";
          const rightSide = [canSchedule(dialog) && schedule, dialog.onSendEsc && escLabel].filter(Boolean).join("   ");
          const start = Math.max(0, innerWidth - visibleWidth(rightSide) - 2);
          const gap = start - visibleWidth(leftSide);
          if (gap < 1) lines.push(leftSide);
          lines.push(`${gap < 1 ? "" : leftSide}${" ".repeat(gap < 1 ? start : gap)}${rightSide}`);
          if (dialog.scheduleIndex !== undefined) {
            SEND_DELAYS_MINUTES.forEach((minutes, i) => {
              const label = minutes < 60 ? `in ${minutes} min` : `in ${minutes / 60} hr`;
              const item = i === dialog.scheduleIndex ? `${BOLD}${GREEN}▶ ${label}${RESET}` : `  ${label}`;
              lines.push(" ".repeat(start) + item);
            });
          }
        } else {
          lines.push(leftSide);
        }
        if (dialog.inFlight && (dialog.inFlightNote || dialog.onCancelInFlight)) lines.push(`${DIM}${dialog.inFlightNote ?? "Sending… Esc: cancel"}${RESET}`);
        return { title: dialog.prompt, contentLines: lines };
      }
      case "folder-browser": {
        return buildFolderBrowserContent(dialog, innerWidth, this.getRepoPaths());
      }
      case "new-agent-form": {
        return buildNewAgentFormContent(dialog, innerWidth);
      }
      case "move-agent": {
        return buildMoveAgentContent(dialog, innerWidth);
      }
      case "scheduled-task-form": {
        return buildScheduledTaskFormContent(dialog, innerWidth);
      }
      case "setup": {
        return buildSetupContent(dialog, innerWidth, this.getViewport());
      }
      case "permissions-editor": {
        return buildPermissionsEditorContent(dialog, innerWidth);
      }
    }
  }
}

/**
 * Each line of git's output as a terminal ends up showing it. A `\r\n` line
 * end (ssh writes its errors that way, `ssh: Could not resolve hostname …`)
 * is a plain line end; any other carriage return keeps only the text after
 * the line's last one, with the line's indent. A rebase prints its progress
 * as `Rebasing (1/3)\rRebasing (2/3)\r…` even on a pipe, and a raw `\r` would
 * move the cursor in the dashboard's header and in a viewer of watch.log.
 */
function lastCarriageReturnLine(text: string): string {
  return text.replace(/\r+\n/g, "\n").replace(/^( *)[^\n]*\r/gm, "$1");
}

/**
 * An `ib pull` result as a one-row header notice shows it: after a peer
 * merge, and after a remote diff's failed pull. A failed pull lists each
 * `✗` remote's whole entry first, so the reason follows `pull failed:`,
 * then each `✓` remote's status line alone. A pull
 * that worked lists each `✓` status line, and under `pulled <branch>` (a
 * fast-forward) git's first detail line too: `Updating <a>..<b>`, or
 * `Already up to date.` when it brought nothing. The rest (`Fast-forward`,
 * the diffstat, a rebase's output) stays out. Then stderr.
 */
function pullNoticeReport({ ok, stdout, stderr }: Pick<IbCommandResult, "ok" | "stdout" | "stderr">): string {
  const entries: string[][] = [];
  for (const line of stdout.split("\n")) {
    if (line.startsWith("  ") && entries.length > 0) entries.at(-1)!.push(line);
    else if (line) entries.push([line]);
  }
  const failed = entries.filter(([status]) => !status!.startsWith("✓")).flat();
  const pulled = entries.filter(([status]) => status!.startsWith("✓")).flatMap(([status, detail]) =>
    ok && detail && /: pulled \S+$/.test(status!) ? [status!, detail] : [status!]);
  return [...failed, ...pulled, stderr].filter(Boolean).join("\n");
}

/** Minimum terminal width for sidebar layout */
export const MIN_TERMINAL_WIDTH = 140;
/** Minimum terminal height */
export const MIN_TERMINAL_HEIGHT = 24;

function dashboardFits(width: number, rows: number): boolean {
  return width >= MIN_TERMINAL_WIDTH && rows >= MIN_TERMINAL_HEIGHT;
}

interface PendingCommand {
  unavailable: string;
  denial: (reason: string) => string;
  action: string;
}

/** Main dashboard component that composes everything */
export class DashboardComponent implements Component {
  agentTree: AgentTreeComponent;
  /**
   * Teams tree component (§17.1) — shares the sidebar tree region with the
   * Agents tree, chosen by the current focus. Owns its OWN selection state
   * independent of the Agents tree (§17.1 independent-selection invariant).
   */
  teamsTree: TeamsTreeComponent;
  /**
   * Channel pane (§17.4) — the main-area chat box rendered when a team anchor
   * is the effective selection. `teamName` is null until selection-sync sets
   * it; the dashboard calls `channelPane.load()` on the refresh tick to keep
   * the chat current while the team stays selected.
   */
  channelPane: ChannelPaneComponent;
  /**
   * Team log pane — the right-side companion to `channelPane` in the Teams
   * view. Renders `<team>.log` (lifecycle/audit) while the chat box renders
   * `<team>.channel.jsonl`. Refreshed on the same tick as `channelPane`.
   */
  teamLogPane: TeamLogPaneComponent;
  rightPane: RightPaneComponent;
  tmuxPane: TmuxPaneComponent;
  splitPane: SplitPane;
  sidebar: SidebarComponent;
  infoPanel: InfoPanelComponent;
  private statusBar: StatusBarComponent;
  tui: TUI | null = null;
  modeIndex = DEFAULT_MODE_INDEX;
  savedModeIndex = DEFAULT_MODE_INDEX;
  private tmuxPoller: TmuxPoller;
  coordinatorPane: TmuxPaneComponent;
  private coordinatorPoller: TmuxPoller;
  /** Poller for per-repo coordinator tmux output. Active when a repo header is selected (REPO mode), captures into `rightPane.repoCoordinatorOutput` for full-main-width rendering. */
  private repoCoordinatorPoller: TmuxPoller;
  /** The tmux session currently being polled for repo coordinator */
  repoCoordinatorSession: string | null = null;
  /**
   * The effective selection's agent as its fully qualified id (SPEC §17.1),
   * `"__coordinator__"` for the system coordinator, null otherwise. A change of
   * it is a selection change (syncSelectedAgent), so moving between two agents
   * with the same bare id in two repos resets and reloads the panes.
   */
  currentAgentKey: string | null = null;
  /** Repo path whose notes are currently loaded into the info-panel notes editor. */
  private notesEditorRepoPath: string | null = null;
  /** Snapshot of notes text taken when the user entered the notes sub-field — used to revert on Escape. */
  private notesEditorOriginal: string = "";
  _dialog: DialogState = null;
  private pendingCleanupWarnings: Array<Extract<DialogState, { type: "cleanup-warnings" }>> = [];
  private overlayHandle: OverlayHandle | null = null;
  private dialogOverlay: DialogOverlayComponent;
  /**
   * The iroh endpoint service behind the Peers tab (`I`). launchDashboard
   * sets the real one (src/peers/service.ts); a dashboard built in a test has
   * none unless the test sets a fake, so no test can bind a real endpoint.
   */
  remoteStartPending = false;
  /** The pending remote start (agent-actions.ts): shutdown aborts it with the pending sends. */
  remoteStart: NonNullable<agentActions.ActionCtx["remoteStart"]> | null = null;
  peerService: PeersDialogService | null = null;
  /** The poller state the Agents tree's remote rows were last built from. */
  private peerLinks: readonly PeerLinkState[] = [];
  private pairedPeers: PeerServiceView["peers"] = [];
  /** The watcher's questions from its last update, and their agents' keys (the red names). */
  private localQuestions: PendingQuestion[] = [];
  private localQuestionKeys = new Set<string>();
  /**
   * `<peer id>\0<question id>` of each peer question acknowledged from here: it
   * leaves the list at once, not at the next poll, and is forgotten once no
   * snapshot lists it.
   */
  private readonly acknowledgedPeerQuestions = new Set<string>();
  /** The selected remote agent's or peer coordinator's capture, fed by remotePanePoller as tmuxPane is by tmuxPoller. */
  private readonly remotePane = new RemotePane();
  private readonly remotePanePoller = new PeerPanePoller(
    (peerId, target, lines) => this.peerService!.fetchPane(peerId, target, lines),
    {
      onOutput: (pane) => { this.remotePane.setPane(pane); this.tui?.requestRender(); },
      onError: (message) => { this.remotePane.setError(message); this.tui?.requestRender(); },
    },
  );
  private readonly remotePrompt = new RemotePrompt(
    // In the agent's right-pane queue, with its start check (mode INITIAL
    // PROMPT): one request at a time per agent, whatever mode asks.
    (target) => this.remotePaneReaders.prompt(target),
    (key, lines) => {
      // As in loadAgentPrompt: a read for an agent no longer selected is only cached.
      if (key !== this.currentAgentKey) return;
      this.rightPane.promptContent = lines;
      this.rightPane.updateContent();
      this.tui?.requestRender();
    },
  );

  /**
   * The selected remote agent's info-panel lights, Git Status and Paths
   * (remote-info-probe.ts), polled while syncRemotePane selects it. Each
   * probe goes through the agent's right-pane queue and starts only while
   * the agent is still selected with no dialog and the sidebar draws its
   * info panel.
   */
  private readonly remoteInfoProbe = new RemoteInfoProbe(
    (target) => this.remotePaneReaders.probe(target),
    (key, probe) => {
      // As in refreshGitStatus: a probe for an agent no longer selected is dropped.
      if (key !== this.currentAgentKey || sameAgentProbe(this.infoPanel.remoteProbe, probe)) return;
      this.infoPanel.remoteProbe = probe;
      this.tui?.requestRender();
    },
  );

  /**
   * Remote agents' right-pane readers (remote-pane-reader.ts): one request at
   * a time per agent, the info panel's probes included. Each request starts
   * only if its agent may still read and the right pane still shows the mode
   * it serves, or for a probe the sidebar still draws the info panel; this is
   * checked as it starts, also after it waited in the queue or followed a
   * size read.
   */
  private readonly remotePaneReaders = new RemotePaneReaders(
    () => this.peerService,
    (key, serves) => serves === INFO_PANEL
      ? this.selectedRemoteAgent?.key === key && this.sidebar.infoPanelDrawn
      : this.readableRemoteAgent?.key === key && this.rightPane.mode === serves,
  );

  /**
   * The selected remote agent while its machine may be read: polling runs,
   * no dialog is open, and the selection has switched to it
   * (`currentAgentKey`). Null otherwise. The info panel's probe needs only
   * this; the right pane also needs the expanded tree hidden
   * (readableRemoteAgent), since in TREE the info panel still shows.
   */
  private get selectedRemoteAgent(): { row: Extract<RemoteEntry, { kind: "remote-agent" }>; key: string } | null {
    const remote = this.remoteSelection;
    if (remote?.kind !== "remote-agent" || !this.peerService || !this.tmuxPoller.isRunning()) return null;
    const key = remoteAgentKey(remote);
    if (this._dialog !== null || key !== this.currentAgentKey) return null;
    return { row: remote, key };
  }

  /**
   * The selected remote agent while its right pane may read its machine:
   * polling runs, no dialog is open, the expanded tree is not showing, and the
   * selection has switched to it (`currentAgentKey`). Null otherwise.
   */
  private get readableRemoteAgent(): { row: Extract<RemoteEntry, { kind: "remote-agent" }>; key: string } | null {
    const selected = this.selectedRemoteAgent;
    return selected && !this.expandedAgentsTreeVisible ? selected : null;
  }

  /**
   * The selection's right-pane reader (PaneCtx.paneReader): the selected local
   * agent's, or the remote agent's. A remote agent has none while a dialog is
   * open, the expanded tree shows, or before the selection has switched to it
   * (`currentAgentKey`), so then nothing is read from its machine; closing the
   * dialog loads again (closeDialog).
   */
  get paneReader(): PaneReader | null {
    const remote = this.remoteSelection;
    if (!remote) {
      if (this.rightPane.systemCoordinatorSelected) return this.rightPaneVisible ? systemPaneReader() : null;
      const coordinator = this.rightPane.repoCoordinatorAgent;
      if (coordinator) return localPaneReader(coordinator, localDenialsKey(coordinator));
      const agent = this.agentTree.selectedAgent;
      return agent ? localPaneReader(agent, this.agentTree.agentKey(agent)) : null;
    }
    const readable = this.readableRemoteAgent;
    if (!readable) return null;
    const { row, key } = readable;
    return this.remotePaneReaders.reader({ key, peerId: row.peerId, repo: row.remote.repoRegistryName, id: row.remote.id });
  }

  private syncRemotePane(): void {
    const row = this.remoteSelection;
    const visible = this._dialog === null && !this.expandedAgentsTreeVisible;
    if (row && row.kind !== "remote-repo-header" && this.tmuxPoller.isRunning() && this.peerService) {
      const source: PeerPaneSource = row.kind === "remote-agent"
        ? { peerId: row.peerId, target: { op: "agent-pane", repo: row.remote.repoRegistryName, id: row.remote.id } }
        : { peerId: row.peerId, target: { op: "coordinator-pane" } };
      const denial = this.peerService.remoteStartDenial;
      const dropped = this.remotePane.select({ ...source, model: row.kind === "remote-agent" ? row.remote.model : null }, denial);
      // The height render() gives the capture, so re-syncing the same
      // selection asks for the lines it already reads.
      this.remotePane.displayHeight = this.remoteCaptureSize(row).height;
      // One change: the target, whether it is read, and how much. A denial
      // sends no request. A dialog, the expanded tree or a full-width mode
      // (the agent's questions, DIFF, DENIALS, ERRORS) cover the pane: reads
      // pause, and a late result is discarded.
      this.remotePanePoller.setTarget(
        denial === null && visible && !this.remoteFullWidthVisible ? source : null, this.remotePane.captureLines());
      // A new model on the same source: the pane dropped its capture, so read again now.
      if (dropped) this.remotePanePoller.refresh();
    } else {
      this.remotePanePoller.setTarget(null, this.remotePane.captureLines());
      this.remotePane.select(null);
    }
    const capture = this.visibleCapture;
    if (capture !== "agent") this.tmuxPane.captureView.cancelJump();
    if (capture !== "system") this.coordinatorPane.captureView.cancelJump();
    if (capture !== "repo") this.rightPane.repoCoordinatorView.cancelJump();
    if (capture !== "remote") this.remotePane.captureView.cancelJump();
    // Read a remote agent's prompt only while INITIAL PROMPT shows it.
    this.remotePrompt.select(row?.kind === "remote-agent" && this.rightPane.mode === "INITIAL PROMPT" && visible
      && this.tmuxPoller.isRunning() && this.peerService
      ? { key: remoteAgentKey(row), peerId: row.peerId, repo: row.remote.repoRegistryName, id: row.remote.id }
      : null);
    // Probe a remote agent's lights, Git Status and Paths while it is selected with
    // no dialog open; a denial sends no request. The expanded tree does not
    // stop it: there the info panel takes the whole sidebar. Each probe's
    // start check also needs the sidebar to have drawn the info panel.
    this.remoteInfoProbe.select(row?.kind === "remote-agent" && this._dialog === null
      && this.tmuxPoller.isRunning() && this.peerService && this.peerService.remoteStartDenial === null
      ? { key: remoteAgentKey(row), peerId: row.peerId, repo: row.remote.repoRegistryName, id: row.remote.id }
      : null);
  }

  /**
   * The remote pane's capture width and body height, as render() lays them
   * out: a peer coordinator at the main width, a remote agent (or a header's
   * placeholder) in the split's center column. The rows are what is left above
   * the message editor and the CLI's status lines; a header has neither.
   * `termWidth` is render()'s width; without it, the terminal's.
   */
  private remoteCaptureSize(row: RemoteEntry, termWidth?: number): { width: number; height: number } {
    const layout = this.liveLayout(termWidth);
    const mainWidth = getLiveMainWidth(layout);
    const width = row.kind === "remote-coordinator" ? mainWidth : Math.max(1, Math.min(getLiveLeftPaneWidth(layout), mainWidth - 2));
    const editor = row.kind === "remote-repo-header" ? 0 : this.inputField.getHeight(width) + this.remotePane.statusLines(width).length;
    return { width, height: Math.max(0, this.availableMainHeight() - editor) };
  }
  watcher: AgentWatcher | null = null;
  repos: RepoEntry[] = [];
  /**
   * Each registered repo's origin URL and clone-root-relative path, by repo
   * path: what the peer snapshot sends with it (SPEC §20.4). setRepos re-reads
   * it in the background, so answering a peer costs no IO.
   */
  repoCloneInfo: ReadonlyMap<string, RepoCloneInfo> = new Map();
  /** Bumped by each re-read: only the newest one's result is kept. */
  private repoCloneInfoGeneration = 0;
  private noticeCounter = 0;
  diffTool: string | undefined;
  /**
   * Local copy of the `tree.groupByParent` display preference. The watcher owns
   * the authoritative flag; this mirror lets setWatcher() re-apply the value if
   * the startup config read happened before the watcher was wired.
   */
  private groupByParent = false;
  /** Health report for the currently selected repo — used by ActionCtx */
  get healthReport(): import("../health-check").RepoHealthReport | undefined {
    const repoPath = this.agentTree.selectedRepoPath ?? (this.agentTree.selectedAgent?.repoPath ?? null);
    return repoPath && this.watcher ? this.watcher.healthReports.get(repoPath) : undefined;
  }
  private selectedReceipt: string | undefined;
  private pendingLifecycle = new Map<string | symbol, string>();
  /** Pending entries the header alert lists first, ahead of the notice and the transfers: a remote diff's `pulling <repo>…`. */
  private readonly leadingPending = new Map<string | symbol, string>();
  private readonly remotePulls = new Map<string, Promise<void>>();
  private pendingRemoteSends = new Map<string, agentActions.TransferProgress & { id: string; peerId: string; target: SendTarget; label: string; controller: AbortController; done: Promise<void> }>();
  /** The pending fan-outs with remote recipients (plan Phase 12), oldest first: one header entry each. */
  private pendingFanOuts: PendingFanOut[] = [];
  private lastSentNotice: string | null = null;
  private lastSentNoticeKind: "info" | "error" = "info";
  private usageTimer: ReturnType<typeof setInterval> | null = null;
  /** Whether the latest agent update had a live agy agent; gates the agy usage poll. */
  private hasLiveAgyAgent = false;
  /**
   * Set when an agy usage run looks like a login prompt. Each such run opens
   * another browser login window, so agy usage polling stays off until
   * `ib watch` restarts. Per process only.
   */
  private agyUsageAuthLatched = false;
  private geminiUsageInFlight = false;
  /** Newest Codex usage record in the session logs, read on every usage tick. */
  private codexLogReading: CodexUsageReading | null = null;
  /** Last successful live Codex probe. A failed probe leaves it as it was. */
  private codexLiveReading: CodexUsageReading | null = null;
  /** The 8-hour live Codex probe timer; set while polling runs. */
  private codexLiveTimer: ReturnType<typeof setInterval> | null = null;
  private codexLiveProbeInFlight = false;
  private lmStudioOnline: boolean | null = null;
  private lmStudioPoll: AbortController | null = null;
  private lmStudioTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Reset times (epoch ms) that already triggered a live probe. A shown reset
   * time that has passed probes once, so a probe that still reports the same
   * reset cannot start another.
   */
  private codexResetsProbed = new Set<number>();
  /**
   * Periodic channel-pane refresh timer (§17.4). Mirrors the TmuxPoller cadence
   * (~1s): when a team is selected (channelPane.teamName !== null) the timer
   * re-reads `<team>.channel.jsonl` + user.name and requests a render. Driving
   * this off a timer — NOT off render() — is what keeps the render path pure;
   * a load() inside render() would call requestRender on completion and spin.
   */
  private channelRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Periodic "Git Status" stoplight refresh (SPEC §11.4). Every tick probes
   * the SELECTED agent's worktree via `refreshGitStatus` with three git
   * processes — `status --porcelain`, `rev-parse --short HEAD`, and
   * `rev-list --count <parent>..HEAD` — and writes the answers to
   * `infoPanel.gitCleanliness` / `gitHead` / `gitCommitCount`.
   * Driven off a timer (plus a one-shot on selection change) — NOT off
   * render() — for the same reason as `channelRefreshTimer`: a probe inside
   * render() would call requestRender on completion and spin.
   */
  private gitStatusTimer: ReturnType<typeof setInterval> | null = null;
  /** In-flight guard so a slow `git status` never stacks up behind itself. */
  private gitStatusInFlight = false;
  /** The repo whose merge base hash the panes show, and the repo and branch a probe is running for. */
  private mainHeadRepoPath: string | null = null;
  private mainHeadInFlight: string | null = null;
  /**
   * One-shot timer for the next wall-clock minute boundary (see
   * scheduleClockRender). Renders are otherwise driven only by input and data
   * changes, so without it the HH:MM footer clock would stall while idle.
   */
  private clockTimer: ReturnType<typeof setTimeout> | null = null;
  private telegramStatus: "red" | "yellow" | "green" | null = null;
  /** Latest Telegram connection view (header light + help panel); null when
   *  no bot token is configured. Set through `setTelegramConnection`. */
  telegramConnection: TelegramConnectionView | null = null;
  /** 5 s backstop tick that re-derives the Telegram connection state. */
  telegramStatusTimer: ReturnType<typeof setInterval> | null = null;
  /** Latest shared sandbox denial collector probe (top bar + help panel). */
  collectorStatus: CollectorHealth | null = null;
  /** Latest system coordinator Remote Control light (top bar + help panel). */
  remoteControlStatus: RemoteControlStatus | null = null;
  /** The last read of the Remote Control files; null until the first read. */
  private remoteControlFiles: RemoteControlFiles | null = null;
  /** Where `refreshRemoteControlStatus` reads the files; a test seam. */
  remoteControlProbe: RemoteControlFilesOptions = {};
  /** A read in flight, and whether another was asked for meanwhile. */
  private remoteControlInFlight = false;
  private remoteControlQueued = false;
  /** Watcher updates in a row that reported the system coordinator stopped
   *  (see isSystemCoordinatorStopped). */
  private coordinatorStoppedUpdates = 0;
  /** The 5s tick that refreshes the Collector and Remote Control lights. */
  statusLightTimer: ReturnType<typeof setInterval> | null = null;
  /** Tracks in-flight executeAndRefresh promises — used by tests to await completion */
  private _pendingActions: Set<Promise<void>> = new Set();
  pendingSelectNewestInRepo: string | null = null;
  /**
   * Focus manager — public so structural-typed callers (the agent-actions
   * `ActionCtx` team-send branch and `@`-jump's `setFocus("agent-tree")`) can
   * read/write it through ctx without going through dashboard internals.
   */
  focusManager = new FocusManager("agent-tree", () => this.onePaneVisible);
  inputField: InputFieldComponent;
  coordinatorInputField: InputFieldComponent;
  repoCoordinatorInputField: InputFieldComponent;
  systemDashboard: SystemDashboardComponent;
  /** Which view to show in the main area when coordinator is selected */
  coordinatorViewMode: CoordinatorView = "TMUX";
  /** Dynamic sidebar width — adjustable via [ ] when sidebar panel is focused */
  sidebarWidth = SIDEBAR_WIDTH;
  /**
   * Which tab the sidebar renders in its tree region — Phase 1 of the
   * three-axis model (see SPEC §17.1). Independent of focus and of the global
   * selection (Phase 2). Switched by the `1` (agents), `2` (teams) and `3`
   * (favorites) keys; Tab cycling never changes it. Write it through
   * `setSidebarMode`, which also mirrors it into `focusManager.sidebarMode`
   * (Phase 3: Tab cycling depends on it) and turns the Agents tree's
   * Favorites view on or off.
   */
  sidebarMode: SidebarMode = "agents";
  /**
   * Which tree owns the GLOBAL selection — Phase 2 of the three-axis model
   * (see SPEC §17.1). Independent of `sidebarMode`. Updated whenever the user
   * navigates the visible tree (j/k/J/K) so that the navigated tree becomes
   * the active source (the Favorites tab navigates the Agents tree, so it
   * sets `"agents"`). `1`/`2`/`3` (sidebar tabs) NEVER change this — the
   * global selection persists across visibility flips.
   *
   * `syncSelectedAgent` reads selection from whichever tree this names; the
   * info / main / right panes therefore follow the global selection rather
   * than the visible tree.
   *
   * Mirroring: on a tab switch, the dashboard tries to mirror the agent
   * selection across trees for visual continuity (see
   * `mirrorSelectionToVisibleTree`). That is a VISUAL mirror only — it does
   * NOT change `activeSelectionSource`. The active source flips only when
   * the user navigates the visible tree.
   */
  activeSelectionSource: SelectionSource = "agents";
  /**
   * When true, run the one-time re-pin migration on the next populated onUpdate:
   * resize every existing agent + coordinator tmux window to PINNED_TMUX_WIDTH.
   * Live agents spawned before the pin (or by an older binary) may still be at an
   * old narrow width; this brings them up to the pin once. New spawns/resumes
   * already start at PINNED_TMUX_WIDTH via tmuxWidthForAgent.
   */
  private pendingTmuxResize = false;

  /**
   * Arm the one-time re-pin migration so the next populated onUpdate resizes
   * every existing agent + coordinator tmux window to PINNED_TMUX_WIDTH. Called
   * from the boot path (and implicitly by applyLayout) so pre-pin sessions are
   * brought up to the pin regardless of whether a saved layout was restored.
   */
  requestTmuxRepin(): void {
    this.pendingTmuxResize = true;
  }
  /**
   * One-time guard for the startup auto-select (§17.1, user-confirmed startup
   * behavior). On the FIRST populate where the flat list is non-empty, the
   * dashboard selects the first row (the old `ib watch` behavior). After it
   * fires once this stays true forever, so later refreshes never re-assert a
   * selection, and a panel focus toggle (Agents<->Teams) — which is NOT a
   * populate and does not call onUpdate — never trips it. The no-selection
   * state (§17.1) remains reachable via the panel toggle / @-jump.
   */
  private hasAutoSelectedFirstAgent = false;
  private _questionsFocused = false;
  /** Cache of which agents have an attached tmux client, by fully qualified id (SPEC §17.1) */
  private _clientAttached: Map<string, boolean> = new Map();
  private clientCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** The selected agent's client re-check interval; tests shorten it. */
  clientCheckIntervalMs = 3_000;
  /** How long a header notice stays up; tests shorten it. */
  noticeMs = 3_000;
  /** Bumped by each watchClientAttached, so a check from an earlier watch cannot stop a later watch's timer. */
  private clientWatchGeneration = 0;
  /**
   * `C` opened the system coordinator's session while its row is selected:
   * its client check runs even when its pane is not shown (DASHBOARD view),
   * until the row is left.
   */
  private systemCoordinatorTerminalOpened = false;
  /**
   * Coordinator-session attach cache (session name → attached), separate from the
   * agent cache. Coordinators (system + per-repo) can be opened in Ghostty too;
   * on the attached→detached transition we re-pin their window to
   * PINNED_TMUX_WIDTH, mirroring the agent mechanism. Coordinator panes render
   * agentless, so this drives no display state — only the re-pin side-effect.
   */
  private _coordClientAttached: Map<string, boolean> = new Map();
  private coordClientCheckTimer: ReturnType<typeof setInterval> | null = null;

  /** Read-only access to current focus target (for testing) */
  get focus(): FocusTarget {
    return this.focusManager.current();
  }

  /** Read-only access to current sub-focus state (for testing) */
  get subFocus(): SubFocus {
    return this.focusManager.subFocus;
  }

  /** Read-only access to whether questions list has focus (for testing) */
  get questionsFocused(): boolean {
    return this._questionsFocused;
  }

  /** Read-only access to whether the system-coordinator poller is running (for testing) */
  get coordinatorPollerRunning(): boolean {
    return this.coordinatorPoller.isRunning();
  }

  /** Read-only access to whether the per-repo coordinator poller is running (for testing) */
  get repoCoordinatorPollerRunning(): boolean {
    return this.repoCoordinatorPoller.isRunning();
  }

  /**
   * Inputs for the widths module — built fresh on each call so every field stays
   * current. Pass `termWidth` from `render(width)` so a TUI test that overrides
   * the width drives the same computation.
   */
  liveLayout(termWidth?: number): import("./widths").LayoutWidths {
    return {
      terminalWidth: termWidth ?? process.stdout.columns ?? 80,
      sidebarWidth: this.sidebarWidth,
      splitPaneLeftWidth: this.splitPane.getLeftWidth(),
    };
  }

  /** Width of the main area (middle + inner-separator + right). */
  getMainWidth(): number {
    return getLiveMainWidth(this.liveLayout());
  }

  /**
   * Width the center tmux pane renders at — the split's left-pane width. The `S`
   * snapshot (agentActions.handleSnapshot) uses this to word-wrap the captured
   * output to the same width the user sees on screen.
   */
  getSnapshotPaneWidth(): number {
    return getLiveLeftPaneWidth(this.liveLayout());
  }

  setQuestionsFocused(value: boolean) {
    this._questionsFocused = value;
    this.agentTree.suppressSelection = value;
    this.rightPane.questionsFocused = value;
  }

  /** Read-only access to dialog state (for testing) */
  get dialog(): DialogState {
    return this._dialog;
  }

  /** Read-only access to header notice (for testing) */
  get notice(): string | null {
    return this.lastSentNotice;
  }

  /** Read-only access to errors (for testing) */
  get errors(): string[] {
    return this.rightPane.errors;
  }

  /** Read-only access to current pane mode (for testing) */
  get currentMode(): PaneMode {
    return this.rightPane.mode;
  }

  /** Read-only access to questions selected index (for testing) */
  get questionsSelectedIndex(): number {
    return this.rightPane.questionsSelectedIndex;
  }

  /** Read-only access to selected agent (for testing) */
  get selectedAgent(): Agent | null {
    return this.agentTree.selectedAgent;
  }

  /** Read-only access to client-attached cache (for testing) */
  get clientAttachedCache(): Map<string, boolean> {
    return this._clientAttached;
  }

  constructor() {
    this.agentTree = new AgentTreeComponent();
    this.teamsTree = new TeamsTreeComponent();
    this.channelPane = new ChannelPaneComponent();
    this.teamLogPane = new TeamLogPaneComponent();
    this.rightPane = new RightPaneComponent();
    this.tmuxPane = new TmuxPaneComponent();
    this.infoPanel = new InfoPanelComponent();
    this.statusBar = new StatusBarComponent();
    this.statusBar.hintFilter = () => {
      const access = selectedRowAccess(this);
      return (action) => footerShows(this, access, action);
    };
    this.dialogOverlay = new DialogOverlayComponent(
      () => this._dialog,
      () => new Set(this.repos.map((r) => r.path)),
      () => this.tui?.terminal ?? process.stdout,
    );

    this.coordinatorPane = new TmuxPaneComponent();
    this.systemDashboard = new SystemDashboardComponent();
    this.sidebar = new SidebarComponent(this.agentTree, this.infoPanel, this.teamsTree);
    this.sidebar.coordinatorPane = this.coordinatorPane;
    this.splitPane = new SplitPane(this.tmuxPane, this.rightPane, DEFAULT_TMUX_WIDTH, `${DIM_GRAY}│${RESET}`);
    this.inputField = new InputFieldComponent();
    this.inputField.onSubmit = (text: string) => {
      const agent = this.agentTree.selectedAgent;
      const trimmed = text.trim();
      const remote = this.remoteSelection;
      if (remote && remote.kind !== "remote-repo-header" && trimmed) {
        return this.submitRemoteMessage(remote, trimmed);
      }
      if (!agent || !trimmed) return;
      return this.sendToLocalAgent(agent, trimmed);
    };
    this.inputField.onCancel = () => {
      // clear() already called by InputFieldComponent before firing onCancel
      this.focusManager.setFocus("agent-tree");
      this.tui?.requestRender();
    };
    this.inputField.onAsyncRender = () => {
      this.tui?.requestRender();
    };

    this.coordinatorInputField = new InputFieldComponent();
    this.coordinatorInputField.onSubmit = (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (trimmed === BOUNCE_COMMAND) {
        void agentActions.handleWatchBounce(this);
        return;
      }
      // /restart and /respawn tear down and rebuild the system coordinator with
      // a FRESH session (cleared marker) rather than being typed into Claude's
      // prompt — parity with the Telegram dispatch. Intercept before the
      // verbatim send. (The resume-based `R` key is intentionally separate.)
      if (isCoordinatorRestartCommand(trimmed)) {
        this.setNotice("Restarting coordinator (fresh)…", "info");
        this.executeAndRefresh(async () => {
          const ready = await restartSystemCoordinatorFresh();
          this.coordinatorPane.resetForAgent();
          this.setNotice(
            ready
              ? "Coordinator restarted with a fresh session"
              : "Coordinator restart did not reach ready marker",
            ready ? "info" : "error",
          );
        });
        return;
      }
      const sanitized = sanitizeTmuxInput(trimmed);
      this.executeAndRefresh(async () => {
        // Share the coordinator outbox and use the standard user attribution
        // and command passthrough. An empty sender identifies the human user.
        const { sendToSystemCoordinator } = await import("../index");
        const sendResult = await sendToSystemCoordinator(sanitized, { fromAgent: "", cwd: "/" });
        if (sendResult.ok) this.setNotice("Sent to coordinator", "info");
        else this.setNotice("Failed to send to coordinator", "error");
      });
    };
    this.coordinatorInputField.onCancel = () => {
      this.focusManager.setFocus("agent-tree");
      this.tui?.requestRender();
    };
    this.coordinatorInputField.onAsyncRender = () => {
      this.tui?.requestRender();
    };
    this.sidebar.coordinatorInputField = this.coordinatorInputField;

    this.repoCoordinatorInputField = new InputFieldComponent();
    this.repoCoordinatorInputField.onSubmit = (text: string) => {
      const agent = this.rightPane.repoCoordinatorAgent;
      const trimmed = text.trim();
      if (!agent || !trimmed) return;
      return this.sendToLocalAgent(agent, trimmed);
    };
    this.repoCoordinatorInputField.onCancel = () => {
      this.focusManager.setFocus("agent-tree");
      this.tui?.requestRender();
    };
    this.repoCoordinatorInputField.onAsyncRender = () => {
      this.tui?.requestRender();
    };
    this.infoPanel.notesEditor.onAsyncRender = () => {
      this.tui?.requestRender();
    };

    // No onWidth handler: tmux windows are pinned to PINNED_TMUX_WIDTH and never
    // follow the display pane, so a tmux-reported width must never mutate
    // splitPaneLeftWidth or layout.json. splitPaneLeftWidth is purely the DISPLAY
    // split position now (divider drag + persistence). Omitting onWidth also
    // stops the poller from querying window width every agent switch.
    this.tmuxPoller = new TmuxPoller({
      onOutput: (raw, _stripped) => {
        this.tmuxPane.rawOutput = raw;
        this.tmuxPane.hasPolled = true;
        this.tui?.requestRender();
      },
    });

    // System Codex capture follows the authenticated launch pane even when
    // someone selects a different pane in tmux.
    this.coordinatorPoller = new TmuxPoller({
      capture: captureSystemCoordinatorDisplay,
      onOutput: (raw, _stripped) => {
        this.coordinatorPane.rawOutput = raw;
        this.coordinatorPane.hasPolled = true;
        this.tui?.requestRender();
      },
    });
    this.coordinatorPoller.setAgent(IB_COORDINATOR_SESSION);

    // Per-repo coordinator poller — polls the coordinator agent's tmux session
    // when a repo header is selected (REPO mode). The captured output renders
    // at full main width, same as the system coordinator (not right-pane-only).
    this.repoCoordinatorPoller = new TmuxPoller({
      onOutput: (raw, _stripped) => {
        this.rightPane.repoCoordinatorOutput = raw;
        this.rightPane.repoCoordinatorHasPolled = true;
        this.tui?.requestRender();
      },
    });

    // The pollers deliver only changed output. A pane reset that keeps the same
    // session (e.g. resetForAgent() after a coordinator restart) must still get
    // the next capture, or the pane waits until the output changes. The repo
    // coordinator pane is only reset together with a session change.
    this.tmuxPane.onReset = () => this.tmuxPoller.redeliverNext();
    this.coordinatorPane.onReset = () => this.coordinatorPoller.redeliverNext();
  }

  setTui(tui: TUI) {
    this.tui = tui;
  }

  /** Apply a saved layout state to restore panel sizes, clamping the widths to valid ranges. */
  applyLayout(layout: LayoutState) {
    this.sidebarWidth = clampSidebarWidth(layout.sidebarWidth);
    // No coordinator tmux resize here: the system coordinator's window is pinned
    // to PINNED_TMUX_WIDTH and never follows mainWidth. Its pane reflows to
    // mainWidth at display time via WordWrapCache. The one-time re-pin migration
    // (pendingTmuxResize below) brings any pre-pin coordinator window up to the pin.
    this.splitPane.setLeftWidth(clampLeftWidthAbsolute(layout.splitPaneLeftWidth));
    this.sidebar.heightOffsets = { ...layout.heightOffsets };
    if (layout.repoCoordinatorHeightOffset !== undefined) {
      this.rightPane.repoCoordinatorHeightOffset = layout.repoCoordinatorHeightOffset;
    }
    if (layout.pinnedRepoPaths !== undefined) {
      this.agentTree.pinnedRepoPaths = new Set(layout.pinnedRepoPaths);
    }
    if (layout.pinnedRemoteRepoNames !== undefined) {
      this.agentTree.pinnedRemoteRepoNames = new Set(layout.pinnedRemoteRepoNames.map(name => name.toLowerCase()));
    }
    if (layout.favoriteAgentIds !== undefined) {
      // A local favorite saved under this machine's display name ("MacBook
      // Pro/…") moves to its clean name, the one local keys now use.
      const machine = this.agentTree.machineName;
      this.agentTree.favoriteAgentIds = new Set(layout.favoriteAgentIds.map((key) => {
        const [first, ...rest] = key.split("/");
        return first !== machine && cleanMachineName(first!) === machine ? [machine, ...rest].join("/") : key;
      }));
    }
    // No load-time clamp of heightOffsets: the base heights are not known yet
    // (they depend on the tab's row count), and a clamp against a guess would
    // undo a saved tree shrink. The sidebar render and the `{`/`}` resize
    // both use a clamped copy (SidebarComponent.clampedHeights), so an offset
    // from layout.json never drops a panel below 1 row.
    this.pendingTmuxResize = true;
  }

  /**
   * This machine's name (src/machine-name.ts), the first segment of every
   * local row key (SPEC §17.1). launchDashboard sets it before the first list
   * arrives; every component that keys or shows a local agent gets it.
   */
  setMachineName(name: string) {
    this.agentTree.machineName = name;
    this.teamsTree.machineName = name;
    this.rightPane.machineName = name;
    this.infoPanel.machineName = name;
  }

  /**
   * Mark the agent with this fully qualified id as a favorite (no toggle). The
   * new-agent form calls this for an agent made while the Favorites tab shows
   * (SPEC §17.1).
   */
  addFavorite(key: string) {
    this.agentTree.addFavorite(key);
    this.favoritesChanged();
  }

  /** Follow-up after the favorites set changed (the `.` key, addFavorite). */
  private favoritesChanged() {
    // The REPO/TREE pane rows carry the ★ too — rebuild them now rather
    // than on the next refresh tick.
    this.rightPane.favoriteAgentIds = this.agentTree.favoriteAgentIds;
    this.rightPane.updateContent();
    // Persist so favorites survive an `ib watch` restart.
    this.persistLayout();
    this.tui?.requestRender();
  }

  /** Persist current layout via debounced write. */
  persistLayout() {
    saveLayoutDebounced({
      sidebarWidth: this.sidebarWidth,
      splitPaneLeftWidth: this.splitPane.getLeftWidth(),
      heightOffsets: { ...this.sidebar.heightOffsets },
      repoCoordinatorHeightOffset: this.rightPane.repoCoordinatorHeightOffset,
      pinnedRepoPaths: Array.from(this.agentTree.pinnedRepoPaths),
      pinnedRemoteRepoNames: Array.from(this.agentTree.pinnedRemoteRepoNames),
      favoriteAgentIds: Array.from(this.agentTree.favoriteAgentIds),
    });
  }

  /**
   * Where the title's control sequence goes. launchDashboard points it at the
   * non-blocking terminal output (terminal-writer.ts, SPEC §8.16).
   */
  writeTerminalControl: (data: string) => void = (data) => { process.stdout.write(data); };

  /** Set the terminal window title via OSC 0. Extracted for testability. */
  setTerminalTitle(title: string) {
    this.writeTerminalControl(`\x1b]0;${title}\x07`);
  }

  startPolling() {
    // The selected-agent poller is always running — its output drives the main
    // tmux pane in normal mode (and the coordinator session when the system
    // coordinator is selected, via setAgent in syncSelectedAgent).
    this.tmuxPoller.start();
    // The coordinator and repo-coordinator pollers only spawn `tmux capture-pane`
    // when their panes are actually visible. updatePaneVisibility() starts the
    // ones that should be live now and leaves the rest stopped (saves a tmux
    // spawn/sec per hidden pane).
    this.updatePaneVisibility();
    this.refreshUsage();
    this.usageTimer = setInterval(() => this.refreshUsage(), 240_000);
    // Live Codex usage (SPEC.md §6.6.3): the session logs go stale when a
    // window resets and no codex session runs, so ask the account directly at
    // start and every 8 hours.
    this.probeCodexLiveUsage();
    this.codexLiveTimer = setInterval(() => this.probeCodexLiveUsage(), CODEX_LIVE_PROBE_INTERVAL_MS);
    // §17.4 channel-pane refresh tick (~1s, matches TmuxPoller cadence). Only
    // does work when a team is selected (refreshChannel returns immediately on
    // null teamName), so the cost when not on the Teams tab is one no-op call.
    this.channelRefreshTimer = setInterval(() => {
      void this.refreshChannel();
    }, 1000);
    // "Git Status" stoplight tick (§11.4). Only does work when an agent is
    // selected (refreshGitStatus returns immediately otherwise). 3s matches
    // the client-attached check cadence — three short git processes (status,
    // rev-parse, rev-list) for the selected agent every few seconds is cheap,
    // and selection changes probe immediately.
    this.gitStatusTimer = setInterval(() => {
      void this.refreshGitStatus();
      void this.refreshRepoMainHead();
    }, GIT_STATUS_PROBE_MS);
    this.scheduleClockRender();
  }

  /**
   * Render once at the next wall-clock minute boundary, then re-arm. The footer
   * clock shows HH:MM, so this is the only render it needs. One timeout per
   * minute instead of an interval: each delay is measured from the real clock,
   * so the render cannot drift away from the boundary.
   */
  private scheduleClockRender(): void {
    const msToNextMinute = 60_000 - (Date.now() % 60_000);
    this.clockTimer = setTimeout(() => {
      this.tui?.requestRender();
      this.scheduleClockRender();
    }, msToNextMinute);
  }

  stopPolling() {
    this.tmuxPoller.stop();
    this.remotePanePoller.setTarget(null, this.remotePane.captureLines());
    this.remotePane.select(null);
    this.remotePrompt.select(null);
    this.remoteInfoProbe.select(null);
    this.coordinatorPoller.stop();
    this.repoCoordinatorPoller.stop();
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
    if (this.codexLiveTimer) {
      clearInterval(this.codexLiveTimer);
      this.codexLiveTimer = null;
    }
    this.lmStudioPoll?.abort();
    this.lmStudioPoll = null;
    if (this.lmStudioTimer) {
      clearTimeout(this.lmStudioTimer);
      this.lmStudioTimer = null;
    }
    if (this.channelRefreshTimer) {
      clearInterval(this.channelRefreshTimer);
      this.channelRefreshTimer = null;
    }
    if (this.gitStatusTimer) {
      clearInterval(this.gitStatusTimer);
      this.gitStatusTimer = null;
    }
    if (this.clockTimer) {
      clearTimeout(this.clockTimer);
      this.clockTimer = null;
    }
    if (this.clientCheckTimer) {
      clearInterval(this.clientCheckTimer);
      this.clientCheckTimer = null;
    }
    // A client check still waiting on tmux belongs to a watch that has ended:
    // its answer must not restart the timer or change a pane.
    this.clientWatchGeneration++;
    if (this.coordClientCheckTimer) {
      clearInterval(this.coordClientCheckTimer);
      this.coordClientCheckTimer = null;
    }
    if (this.telegramStatusTimer) {
      clearInterval(this.telegramStatusTimer);
      this.telegramStatusTimer = null;
    }
    if (this.statusLightTimer) {
      clearInterval(this.statusLightTimer);
      this.statusLightTimer = null;
    }
    // Watchdog runs as standalone process — do NOT stop it when TUI closes
  }

  /**
   * Pause/resume the coordinator pollers based on whether their panes are
   * actually on screen. Each TmuxPoller spawns `tmux capture-pane` every ~1s
   * while running, so a poller whose output isn't visible is pure waste — it
   * burns a posix_spawn/sec for a pane the user can't see.
   *
   * - The system-coordinator pane (`coordinatorPoller`) is only shown when the
   *   system coordinator is selected AND its view mode is TMUX (the DASHBOARD
   *   view renders a static agent table, not tmux output).
   * - The per-repo coordinator pane (`repoCoordinatorPoller`) is only shown in
   *   REPO mode when the selected repo has a coordinator agent.
   *
   * resume() fires an immediate poll, so a pane that just became visible is not
   * stale for up to 1s. The always-on selected-agent `tmuxPoller` is untouched.
   */
  private updatePaneVisibility() {
    this.syncRemotePane();
    const peerCoordinator = this.remoteSelection?.kind === "remote-coordinator";
    if (peerCoordinator) {
      this.focusManager.skipTargets.add("right-pane");
      const focus = this.focusManager.current();
      if (focus === "right-pane") this.focusManager.setFocus("active-agent");
    } else {
      this.focusManager.skipTargets.delete("right-pane");
    }
    // §17.1 Phase 2: gate the system coordinator poller on the active source
    // matching the render path. A stale coord pointer in the (inactive)
    // Agents tree must not keep the coordinator tmux poller running while
    // the Teams tree is driving the main area — the coordinator pane is not
    // visible, so polling it is wasted work (and would also fight the team
    // channel for the main area in the render-aware paths).
    const coordinatorVisible =
      this.activeSelectionSource === "agents"
      && this.agentTree.isSystemCoordinatorSelected
      && this.coordinatorViewMode === "TMUX";
    if (coordinatorVisible) {
      this.coordinatorPoller.resume();
    } else if (this.coordinatorPoller.isRunning()) {
      this.coordinatorPoller.stop();
    }

    const repoCoordinatorVisible =
      this.rightPane.mode === "REPO" && this.rightPane.repoCoordinatorAgent != null;
    if (repoCoordinatorVisible) {
      this.repoCoordinatorPoller.resume();
    } else if (this.repoCoordinatorPoller.isRunning()) {
      this.repoCoordinatorPoller.stop();
    }

    // Coordinator windows can be opened in Ghostty (handleOpenGhosttyTmux covers
    // IB_COORDINATOR_SESSION + the per-repo coordinator). Run a client-attach
    // check for whichever coordinator session is currently displayed (or, for
    // the system coordinator, opened with `C` from its selected row) so we
    // re-pin it to PINNED_TMUX_WIDTH on the attached→detached transition — the
    // agent checkClientAttached path never covers coordinators.
    this.updateCoordinatorClientCheck(this.systemCoordinatorClientChecked(), repoCoordinatorVisible);
  }

  /**
   * Whether the system coordinator's session gets the 3 s client check: its
   * TMUX view shows, or `C` opened it and its row is still selected.
   */
  private systemCoordinatorClientChecked(): boolean {
    const selected = this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected;
    return selected && (this.coordinatorViewMode === "TMUX" || this.systemCoordinatorTerminalOpened);
  }

  /** Whether the per-repo coordinator's session gets the 3 s client check: its REPO-mode section shows. */
  private repoCoordinatorClientChecked(): boolean {
    return this.rightPane.mode === "REPO" && this.rightPane.repoCoordinatorAgent != null;
  }

  /**
   * Sessions of the coordinator panes currently displayed in the main area
   * (system coordinator and/or per-repo coordinator). These are the only
   * coordinator windows a Ghostty attach/detach can affect while visible.
   */
  private visibleCoordinatorSessions(coordinatorVisible: boolean, repoCoordinatorVisible: boolean): string[] {
    const sessions: string[] = [];
    if (coordinatorVisible) sessions.push(IB_COORDINATOR_SESSION);
    if (repoCoordinatorVisible && this.repoCoordinatorSession) {
      sessions.push(this.repoCoordinatorSession);
    }
    return sessions;
  }

  /**
   * Start/stop a 3s client-attach check for the visible coordinator session(s),
   * mirroring the agent clientCheckTimer. On the attached→detached transition,
   * re-pin the window to PINNED_TMUX_WIDTH (attaching in Ghostty dropped the pin
   * so the window followed the client). Stops the timer when no coordinator pane
   * is visible.
   */
  private updateCoordinatorClientCheck(coordinatorVisible: boolean, repoCoordinatorVisible: boolean): void {
    const anyVisible = coordinatorVisible || repoCoordinatorVisible;
    if (!anyVisible) {
      if (this.coordClientCheckTimer) {
        clearInterval(this.coordClientCheckTimer);
        this.coordClientCheckTimer = null;
      }
      return;
    }
    if (!this.coordClientCheckTimer) {
      this.coordClientCheckTimer = setInterval(() => this.checkCoordinatorClients(), 3000);
      // Fire one check immediately when a coordinator pane becomes visible
      // (mirrors checkClientAttached on agent re-selection). If the user
      // navigated away, detached Ghostty, and came back, this re-pins on return
      // instead of waiting up to 3s for the first interval tick.
      void this.checkCoordinatorClients();
    }
  }

  /**
   * One tick of the coordinator client-attach check: for each currently-visible
   * coordinator session, re-pin to PINNED_TMUX_WIDTH on the attached→detached
   * transition. Recomputes the visible set each tick so a selection change
   * between ticks is handled. Public for testing (drive one tick directly).
   */
  async checkCoordinatorClients(): Promise<void> {
    const sessions = this.visibleCoordinatorSessions(this.systemCoordinatorClientChecked(), this.repoCoordinatorClientChecked());
    // Do NOT drop attach state for sessions that are momentarily not visible.
    // The last-observed state must persist across visibility changes, exactly
    // like the agent path (_clientAttached is never deleted on switch-away).
    // Otherwise: open a coordinator in Ghostty (observed attached) → navigate
    // away (delete + timer stop) → detach Ghostty while away → navigate back →
    // wasAttached would read false and the attached→detached transition is never
    // observed, leaving the window stuck at the Ghostty width forever (window-size
    // latest persists after detach). Preserving the state means the next live
    // check on return sees wasAttached=true, attached=false → one re-pin. The
    // guard is safe: `attached` is from the LIVE check, so a still-attached
    // session can't spuriously re-pin, and re-pin is idempotent.
    for (const session of sessions) {
      const attached = await hasAttachedClient(session);
      const wasAttached = this._coordClientAttached.get(session) ?? false;
      this._coordClientAttached.set(session, attached);
      if (wasAttached && !attached) {
        resizeTmuxWindow(session, PINNED_TMUX_WIDTH);
      }
    }
  }

  private refreshUsage() {
    const fetchers = usageFetchCtx.fn;
    // Each update renders only when the status bar would change.
    fetchers.readClaudeUsage()
      .then((result) => {
        if (sameUsage(this.statusBar.claudeUsage, result.data) && this.statusBar.claudeUsageError === result.error) return;
        this.statusBar.claudeUsage = result.data;
        this.statusBar.claudeUsageError = result.error;
        this.tui?.requestRender();
      })
      .catch(() => {
        if (this.statusBar.claudeUsageError) return;
        this.statusBar.claudeUsageError = true;
        this.tui?.requestRender();
      });

    this.refreshGeminiUsage();

    fetchers.readCodexLogUsage()
      .then((reading) => {
        this.codexLogReading = reading;
        this.showCodexUsage();
      })
      .catch(() => {
        if (this.statusBar.codexUsageError) return;
        this.statusBar.codexUsageError = true;
        this.tui?.requestRender();
      });
  }

  /**
   * Show the newer of the session-log and live Codex readings, with reset
   * times formatted against the clock now (the readings keep raw reset
   * times). Renders only when the status bar would change. When a shown reset
   * time has passed, the footer would read "(now)" from a stale reading, so
   * probe once for that reset.
   */
  private showCodexUsage(): void {
    const nowMs = Date.now();
    const reading = newerCodexReading(this.codexLogReading, this.codexLiveReading);
    const result = codexUsageResult(reading, new Date(nowMs));
    if (!sameUsage(this.statusBar.codexUsage, result.data) || this.statusBar.codexUsageError !== result.error) {
      this.statusBar.codexUsage = result.data;
      this.statusBar.codexUsageError = result.error;
      this.tui?.requestRender();
    }
    this.probeCodexAfterReset(reading, nowMs);
  }

  /**
   * Probe live Codex usage once per passed reset time of the shown reading.
   * Only while polling runs, and never while a probe is in flight: that probe
   * answers first, and a reset it still reports gets its own probe later.
   */
  private probeCodexAfterReset(reading: CodexUsageReading | null, nowMs: number): void {
    if (!this.codexLiveTimer || this.codexLiveProbeInFlight) return;
    const unprobed = passedCodexResets(reading, nowMs).filter((resetMs) => !this.codexResetsProbed.has(resetMs));
    if (unprobed.length === 0) return;
    for (const resetMs of unprobed) this.codexResetsProbed.add(resetMs);
    this.probeCodexLiveUsage();
  }

  /**
   * Ask the account for its Codex windows (`codex app-server`). At most one
   * probe runs at a time. A failed probe keeps the previous reading and adds
   * no warning; the session-log reading still shows as before.
   */
  private probeCodexLiveUsage(): void {
    if (this.codexLiveProbeInFlight) return;
    this.codexLiveProbeInFlight = true;
    usageFetchCtx.fn.fetchCodexLiveUsage()
      .then((result) => {
        if (!result.reading) return;
        this.codexLiveReading = result.reading;
        this.showCodexUsage();
      })
      .catch(() => {})
      .finally(() => {
        this.codexLiveProbeInFlight = false;
      });
  }

  /**
   * Poll agy usage, but only while a live agy agent exists: each `agy -p /usage`
   * run can open a browser login window when agy cannot read its stored token.
   * After a run that looks like a login prompt, the auth latch stops all later
   * polls and the status bar shows "agy login needed" until `ib watch` restarts.
   */
  private refreshGeminiUsage() {
    if (this.agyUsageAuthLatched) return;
    if (!this.hasLiveAgyAgent) {
      if (this.statusBar.geminiUsage === null && !this.statusBar.geminiUsageError) return;
      this.statusBar.geminiUsage = null;
      this.statusBar.geminiUsageError = false;
      this.tui?.requestRender();
      return;
    }
    if (this.geminiUsageInFlight) return;
    this.geminiUsageInFlight = true;
    usageFetchCtx.fn.fetchGeminiUsage()
      .then((result) => {
        if (result.authFailed) {
          this.agyUsageAuthLatched = true;
          this.statusBar.geminiUsage = null;
          this.statusBar.geminiUsageError = false;
          this.statusBar.geminiLoginNeeded = true;
        } else if (this.hasLiveAgyAgent) {
          if (sameUsage(this.statusBar.geminiUsage, result.data) && this.statusBar.geminiUsageError === result.error) return;
          this.statusBar.geminiUsage = result.data;
          this.statusBar.geminiUsageError = result.error;
        }
        this.tui?.requestRender();
      })
      .catch(() => {
        if (!this.hasLiveAgyAgent || this.statusBar.geminiUsageError) return;
        this.statusBar.geminiUsageError = true;
        this.tui?.requestRender();
      })
      .finally(() => {
        this.geminiUsageInFlight = false;
      });
  }

  setWatcher(watcher: AgentWatcher) {
    this.watcher = watcher;
    // Re-apply the parent-grouping preference in case the startup config read
    // ran before the watcher was wired (setGroupByParent is a no-op on a null
    // watcher). The watcher's own default is false, so this only matters when
    // the persisted value is true.
    watcher.setGroupByParent(this.groupByParent);
  }

  setRepos(repos: RepoEntry[]) {
    this.repos = repos;
    this.agentTree.registeredRepos = repos;
    void this.refreshRepoCloneInfo();
  }

  /** Re-read {@link repoCloneInfo} for the current repos. A re-read that a newer one overtook is dropped. */
  async refreshRepoCloneInfo(): Promise<void> {
    const generation = ++this.repoCloneInfoGeneration;
    const repos = [...this.repos];
    try {
      const root = await resolveCloneRoot();
      const entries = await Promise.all(repos.map(async (repo) => [repo.path, await readRepoCloneInfo(repo.path, root)] as const));
      if (generation === this.repoCloneInfoGeneration) this.repoCloneInfo = new Map(entries);
    } catch (err) {
      logToWatchLog(`[peers] could not read the repos' remote URLs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  setDiffTool(tool: string | undefined) {
    this.diffTool = tool;
  }

  /**
   * Push the `tree.groupByParent` display preference down to the watcher, which
   * owns the flag and re-flattens the tree on change (LIVE — no `ib watch`
   * restart). Called once at startup with the persisted config value and again
   * from the 'h' settings-menu toggle via onConfigChange(). Safe to call before
   * the watcher exists (setWatcher runs after the startup read); the value is
   * re-applied whenever the watcher is (re)wired below.
   */
  setGroupByParent(value: boolean): void {
    this.groupByParent = value;
    this.watcher?.setGroupByParent(value);
  }

  /**
   * ActionCtx hook: the 'h' settings menu calls this after a successful
   * writeConfig so config keys take effect live. `tree.groupByParent`
   * re-flattens the tree; `repos.cloneRoot` re-reads each repo's `relPath`
   * for the peer snapshot. Other keys are read at their own use sites.
   */
  onConfigChange(key: string, value: unknown): void {
    if (key === "tree.groupByParent") {
      this.setGroupByParent(value === true);
    } else if (key === "repos.cloneRoot") {
      void this.refreshRepoCloneInfo();
    }
  }

  setVersion(version: string) {
    this.statusBar.version = version;
  }

  startLmStudioPolling(probe: (signal: AbortSignal) => Promise<boolean> = pollLmStudioModels): void {
    if (this.lmStudioPoll) return;
    const controller = new AbortController();
    this.lmStudioPoll = controller;

    const refresh = async () => {
      const online = await probe(controller.signal);
      if (controller.signal.aborted) return;
      // Wait until each poll settles before arming the next one.
      this.lmStudioTimer = setTimeout(() => void refresh(), LM_STUDIO_POLL_MS);
      if (this.lmStudioOnline !== online) {
        this.lmStudioOnline = online;
        this.tui?.requestRender();
      }
    };
    void refresh();
  }

  setTelegramStatus(status: "red" | "yellow" | "green" | null): void {
    // The 5s health tick re-sends the same status; only a change needs a render.
    if (this.telegramStatus === status) return;
    this.telegramStatus = status;
    this.tui?.requestRender();
  }

  /** Apply a Telegram connection view (src/channels/connection-view.ts): the
   *  header light from `telegramLight`, and the view itself for the `?` help
   *  row. Null hides both. */
  setTelegramConnection(view: TelegramConnectionView | null): void {
    this.telegramConnection = view;
    this.setTelegramStatus(view ? telegramLight(view) : null);
  }

  setCollectorStatus(status: CollectorHealth): void {
    // The 5s probe re-sends the same light (its heartbeat age always moves);
    // only a new color needs a render. The label never changes.
    const changed = this.collectorStatus?.light !== status.light;
    this.collectorStatus = status;
    if (changed) this.tui?.requestRender();
  }

  setRemoteControlStatus(status: RemoteControlStatus): void {
    // The 5s probe re-sends the same light; only a new color, or the indicator
    // appearing or disappearing, needs a render. Before the first probe the
    // indicator is hidden, the same as a hidden light.
    const changed = (this.remoteControlStatus?.light ?? null) !== status.light;
    this.remoteControlStatus = status;
    if (changed) this.tui?.requestRender();
  }

  /** Re-read the Remote Control files (src/remote-control-light.ts) and apply
   *  the light. Every call reads them again, so the tick after a coordinator
   *  restart shows the settings file that relaunch wrote. A call while a read
   *  is in flight makes that read run once more when it ends, so a read that
   *  began before a settings rewrite is never the last one. */
  async refreshRemoteControlStatus(): Promise<void> {
    if (this.remoteControlInFlight) {
      this.remoteControlQueued = true;
      return;
    }
    this.remoteControlInFlight = true;
    try {
      do {
        this.remoteControlQueued = false;
        this.remoteControlFiles = await readRemoteControlFiles(this.remoteControlProbe);
      } while (this.remoteControlQueued);
    } finally {
      this.remoteControlInFlight = false;
    }
    this.applyRemoteControlStatus();
  }

  /** Refresh the light once `launch` (the not-awaited startup
   *  `ensureSystemCoordinator()`) settles: a launch rewrites the settings file,
   *  and the first read may have run before it did. */
  async refreshRemoteControlAfterLaunch(launch: Promise<unknown>): Promise<void> {
    await launch.catch(() => {});
    await this.refreshRemoteControlStatus();
  }

  /** Combine the last file read with the coordinator's state. No IO, so every
   *  watcher update can run it; a no-op before the first read. */
  private applyRemoteControlStatus(): void {
    if (!this.remoteControlFiles) return;
    this.setRemoteControlStatus(remoteControlStatus(this.remoteControlFiles, this.isSystemCoordinatorStopped()));
  }

  /** Feed one watcher update's system coordinator state to the light. */
  private noteSystemCoordinatorState(state: string | undefined): void {
    this.coordinatorStoppedUpdates = state === "stopped" ? this.coordinatorStoppedUpdates + 1 : 0;
    this.applyRemoteControlStatus();
  }

  /**
   * Whether the Remote Control light treats the system coordinator as
   * stopped: two watcher updates in a row reported it "stopped" (no tmux
   * session). An absent watcher entry or any other state resets the count.
   * A launch leaves no session for well under a second (a restart kills the
   * old one first; a first launch has not created it yet), and watcher passes
   * run on a 2 s tick, so two stopped updates in a row mean it really is stopped.
   * A stale stopped pass that finishes after a launch is followed by a running
   * pass, which resets the count. This holds for a launch from any process,
   * `ib respawn @system` included.
   */
  isSystemCoordinatorStopped(): boolean {
    return this.coordinatorStoppedUpdates >= 2;
  }

  /** Add an error to the errors list (called from watcher onError).
   *  Deduplicates: if the same message already exists, updates its timestamp instead of adding a new entry. */
  addError(message: string) {
    const ts = new Date().toLocaleTimeString();
    // Check if this message already exists (ignoring timestamp prefix).
    // Match against the RESET+space separator to avoid false suffix matches.
    const suffix = `${RESET} ${message}`;
    const existingIndex = this.rightPane.errors.findIndex((e) => e.endsWith(suffix));
    if (existingIndex !== -1) {
      // Update the timestamp on the existing error
      this.rightPane.errors[existingIndex] = `${DIM}[${ts}]${RESET} ${message}`;
    } else {
      this.rightPane.errors.push(`${DIM}[${ts}]${RESET} ${message}`);
    }
    this.statusBar.errorCount = this.rightPane.errors.length + this.rightPane.orphanedTmuxSessions.length;
    this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  /** Clear all errors */
  clearErrors() {
    this.rightPane.errors = [];
    this.statusBar.errorCount = this.rightPane.orphanedTmuxSessions.length;
    this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  /** A peer's request ran here; `kind` is "error" for a merge whose push then failed. */
  remoteAgentStarted(message: string, kind: "info" | "error" = "info"): void {
    this.setNotice(message, kind);
    if (kind === "error") this.addError(singleLine(message));
    void this.watcher?.refresh();
  }

  /** Poll updates can affect the unified tree, a remote selection, and the Peers tab. */
  setPeerService(service: PeersDialogService): void {
    this.peerService = service;
    let receipts = JSON.stringify(service.view().incoming ?? []);
    service.onChange(() => {
      const next = JSON.stringify(service.view().incoming ?? []);
      const receiptsChanged = next !== receipts;
      receipts = next;
      const changed = this.refreshPeerRepos();
      this.syncRemotePane();
      const dialog = this._dialog;
      if (dialog?.type === "setup" && dialog.peers) {
        syncPeersDialog(dialog.peers);
        this.tui?.requestRender();
      } else if (receiptsChanged || changed || this.remoteSelection?.kind === "remote-coordinator" || dialog?.type === "new-agent-form" || dialog?.type === "scheduled-task-form") {
        if (dialog?.type === "new-agent-form") syncNewAgentMachine(dialog);
        this.tui?.requestRender();
      }
    });
    this.refreshPeerRepos();
  }

  private refreshPeerRepos(): boolean {
    const view = this.peerService?.view();
    const links = view?.links ?? [];
    const peers = view?.peers ?? [];
    const samePeers = this.pairedPeers.length === peers.length && peers.every((peer, i) =>
      this.pairedPeers[i]!.id === peer.id && this.pairedPeers[i]!.name === peer.name);
    // Stable snapshot references from the poller make dialog-only changes cheap.
    if (samePeers && links.length === this.peerLinks.length && links.every((link, i) => {
      const old = this.peerLinks[i]!;
      return link.id === old.id && link.name === old.name && link.repos === old.repos && link.agents === old.agents
        && link.questions === old.questions && peerLinkStatus(link) === peerLinkStatus(old) && link.coordinator?.state === old.coordinator?.state
        && link.connectedAt === old.connectedAt && (link.connected || link.lastOkAt === old.lastOkAt);
    })) return false;
    this.peerLinks = links;
    this.pairedPeers = peers;
    const treeVisible = this.sidebarMode !== "teams" || this.rightPane.mode === "TREE";
    const width = this.rightPane.mode === "TREE" ? this.getMainWidth() : this.sidebarWidth;
    const before = treeVisible ? this.agentTree.render(width) : [];
    const previous = this.remoteSelection;
    this.agentTree.setPeerLinks(links, peers);
    const questionsChanged = this.syncQuestions();
    const selected = this.remoteSelection;
    // The connector can change when another root appears. Only the tree displays
    // it. The orphan flag shows in the info panel too, so it counts.
    const details = (entry: RemoteEntry | null) => entry?.kind === "remote-agent"
      ? [entry.peerName, entry.remote, entry.linkStatus, entry.orphaned] : entry;
    const selectionChanged = JSON.stringify(details(previous)) !== JSON.stringify(details(selected));
    if (selectionChanged) this.syncSelectedAgent();
    else if (questionsChanged) this.rightPane.updateContent();
    if (selectionChanged || questionsChanged || !treeVisible) return selectionChanged || questionsChanged;
    const after = this.agentTree.render(width);
    return before.length !== after.length || before.some((line, i) => line !== after[i]);
  }

  /**
   * The QUESTIONS list (SPEC §20.5): the local questions, then each connected
   * peer's in peers.json order, only for an agent with a remote row and not
   * acknowledged from here. Also the footer count and the red names. Returns
   * whether the list changed.
   */
  private syncQuestions(): boolean {
    const listed = new Set<string>();
    const peerQuestions: PendingQuestion[] = [];
    const askers = new Set(this.localQuestionKeys);
    for (const link of this.peerLinks) {
      for (const q of link.questions ?? []) {
        const key = `${link.id}\0${q.id}`;
        listed.add(key);
        const row = link.connected && !this.acknowledgedPeerQuestions.has(key)
          ? this.agentTree.remoteAgentRow(link.id, q.repoRegistryName, q.agent) : null;
        if (!row) continue;
        peerQuestions.push({
          id: q.id, agent: q.agent, question: q.question, timestamp: q.timestamp, status: "pending",
          repoPath: row.remote.repoPath, peer: { id: link.id, name: link.name, repo: q.repoRegistryName },
        });
        askers.add(peerEntryKey(row));
      }
    }
    for (const key of this.acknowledgedPeerQuestions) if (!listed.has(key)) this.acknowledgedPeerQuestions.delete(key);
    const questions = [...this.localQuestions, ...peerQuestions];
    const changed = JSON.stringify(questions) !== JSON.stringify(this.rightPane.questions);
    this.rightPane.questions = questions;
    this.statusBar.pendingQuestions = questions.length;
    this.agentTree.questionAgentKeys = askers;
    const filtered = this.rightPane.filteredQuestions;
    if (this.rightPane.questionsSelectedIndex >= filtered.length) {
      this.rightPane.questionsSelectedIndex = Math.max(0, filtered.length - 1);
    }
    return changed;
  }

  /** A remote agent's QUESTIONS show: its questions list, not the tree, takes j/k, g, Enter and Esc (SPEC §20.5). */
  get remoteQuestionsVisible(): boolean {
    return this.remoteSelection?.kind === "remote-agent" && this.rightPane.mode === "QUESTIONS";
  }

  /**
   * A remote agent in a full-width mode (FULL_WIDTH_MODES: DIFF, DENIALS,
   * ERRORS, QUESTIONS): as on a local agent, the normal full-width pane
   * replaces its split view, its capture is not read, and `;`/`l` scroll the
   * right pane (SPEC §20.5).
   */
  get remoteFullWidthVisible(): boolean {
    return this.remoteSelection?.kind === "remote-agent" && FULL_WIDTH_MODES.has(this.rightPane.mode);
  }

  /** Acknowledge a peer question on the machine that owns it. It leaves the list and the red name at once. */
  async acknowledgePeerQuestion(peer: NonNullable<PendingQuestion["peer"]>, id: string): Promise<void> {
    if (!this.peerService) throw new Error("Remote questions are unavailable");
    await this.peerService.acknowledgeRemoteQuestion(peer.id, peer.repo, id);
    this.acknowledgedPeerQuestions.add(`${peer.id}\0${id}`);
    this.syncQuestions();
    this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  private get teamChannelVisible(): boolean {
    return this.activeSelectionSource === "teams" && (this.channelPane.teamName !== null || this.teamsTree.selection === null);
  }

  /** The system coordinator shares the right pane outside its two dedicated views. */
  get rightPaneVisible(): boolean {
    if (this.teamChannelVisible) return false;
    if (this.rightPane.systemCoordinatorSelected) {
      return this.coordinatorViewMode !== "TMUX" && this.coordinatorViewMode !== "DASHBOARD";
    }
    return !this.remoteSelection || this.remoteSelection.kind === "remote-agent";
  }

  /** Coordinator panes fill the main area, including modes normally shown beside an agent. */
  private get onePaneVisible(): boolean {
    const { mode, repoCoordinatorAgent } = this.rightPane;
    return this.expandedAgentsTreeVisible
      || (this.rightPaneVisible && (FULL_WIDTH_MODES.has(mode) || repoCoordinatorAgent !== null));
  }

  /** Whether TREE draws the Agents tree in the main area; the sidebar then hides its own. */
  get expandedAgentsTreeVisible(): boolean {
    return this.rightPane.mode === "TREE" && !this.teamChannelVisible
      && (!this.rightPane.systemCoordinatorSelected || this.coordinatorViewMode === "TREE");
  }

  private get visibleNavigationTree(): "teams-tree" | "agent-tree" {
    return this.sidebarMode === "teams" && !this.expandedAgentsTreeVisible ? "teams-tree" : "agent-tree";
  }

  /** Only the Agents tree can own a remote selection. */
  get remoteSelection(): RemoteEntry | null {
    return this.activeSelectionSource === "agents" ? this.agentTree.selectedRemote : null;
  }

  /** The transfers arriving from peers, each a `receiving …` entry in the header alert (SPEC §20.5). */
  get incomingTransfers() {
    return this.peerService?.view().incoming ?? [];
  }

  /** Ctrl-T: select the next incoming transfer, which Esc then cancels. */
  selectNextReceipt(): void {
    const incoming = this.incomingTransfers;
    if (!incoming.length) return;
    const index = incoming.findIndex(row => row.id === this.selectedReceipt);
    this.selectedReceipt = incoming[(index + 1) % incoming.length]!.id;
    this.invalidate();
    this.tui?.requestRender();
  }

  private escapeSend() {
    if (!this.pendingRemoteSends.size || this._dialog) return;
    if (this.selectedReceipt && this.peerService?.view().incoming?.some(row => row.id === this.selectedReceipt)) return;
    const selected = this.remoteSelection;
    const target = remoteMessageTarget(selected);
    if (!selected || selected.kind === "remote-repo-header" || !target) return;
    return [...this.pendingRemoteSends.values()].reverse().find(send =>
      send.peerId === selected.peerId && JSON.stringify(send.target) === JSON.stringify(target));
  }

  /**
   * The fan-out Esc acts on (SPEC §20.5), on any row, once neither a selected
   * receipt nor a single send for the selected row takes it: the newest
   * visible one, when it has an unwritten remainder to cancel or, for the
   * notice, a written request waiting for its peer to confirm. Esc never
   * reaches past it to an older one: when the newest has neither (only a
   * local send in flight), Esc acts on no fan-out. No dialog may be open.
   */
  private escapeFanOut() {
    if (!this.pendingFanOuts.length || this._dialog) return;
    if (this.selectedReceipt && this.peerService?.view().incoming?.some(row => row.id === this.selectedReceipt)) return;
    if (this.escapeSend()) return;
    const newest = this.pendingFanOuts.findLast(fanOut => fanOut.visible);
    return newest && (newest.cancellable || newest.waitingFor !== null) ? newest : undefined;
  }

  /**
   * Hold a fan-out from Send until it is done, shown or not, so shutdown
   * stops it (`stopRemoteSends`) and waits for it up to the quit bound
   * (`shutdownPeerTransfers`). The header alert and Esc look only at the
   * visible ones.
   */
  trackFanOut(fanOut: PendingFanOut): void {
    this.pendingFanOuts.push(fanOut);
    void fanOut.done.finally(() => {
      this.pendingFanOuts = this.pendingFanOuts.filter(entry => entry !== fanOut);
      this.invalidate();
      this.tui?.requestRender();
    });
    this.invalidate();
    this.tui?.requestRender();
  }

  /**
   * Abort every pending single send and remote start, stop every fan-out, and
   * resolve once all of them are done, cleanup included. This wait has no
   * bound of its own: the quit path bounds it (`shutdownPeerTransfers`).
   */
  async stopRemoteSends() {
    const sends = [...this.pendingRemoteSends.values(), ...this.remoteStart ? [this.remoteStart] : []];
    const reason = new Error("Dashboard shutting down");
    for (const { controller } of sends) controller.abort(reason);
    // Every fan-out, shown or not: one still looking for attachments, and a local-only one.
    const fanOuts = [...this.pendingFanOuts];
    for (const fanOut of fanOuts) fanOut.stop(reason);
    await Promise.allSettled([...sends.map(send => send.done), ...fanOuts.map(fanOut => fanOut.done)]);
  }

  /**
   * The quit path's peer step. First a move of an agent under way finishes or
   * undoes itself, with the link up (`drainMoves`, up to 120 s; `say` tells
   * the terminal it waits): cut off half way, a move can leave its agent
   * retired on both machines. Then `stopRemoteSends()` and the service's
   * shutdown, waited for up to {@link PEER_QUIT_BOUND_MS}, after which `quitDashboard`
   * exits. A send or fan-out still delivering or cleaning up then is cut off:
   * the remote staging it leaves (owned by this process) is removed by the
   * next startup's transfer recovery (`sweepOutgoingDirectories`), and a
   * fan-out's unaccepted local copy under /tmp is left to OS cleanup, as a
   * published snapshot is (SPEC §4.1.2). `setTimer` is a test seam.
   */
  async shutdownPeerTransfers(service: Pick<PeerService, "shutdown"> & Partial<Pick<PeerService, "drainMoves">>, setTimer = quitBoundTimer,
    say?: (line: string) => void, force = false) {
    // A forced quit (a second Ctrl+C, {@link ctrlC}) does not wait for a move.
    if (!force) await service.drainMoves?.(say).catch(() => {});
    let clear: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.allSettled([this.stopRemoteSends(), service.shutdown(force)]),
        new Promise<void>(resolve => { clear = setTimer(PEER_QUIT_BOUND_MS, resolve); }),
      ]);
    } finally { clear?.(); }
  }

  /**
   * Run `run` as the pending command on remote agent `row` (SPEC §20.5). It
   * refuses, by throwing, without a peer service (`command.unavailable`),
   * under the startup caller's denial (`command.denial`), and while another
   * command is pending for the same agent. Until `run` settles the header
   * alert shows `<command.action> <peer>/<repo>/<id>…`.
   */
  private withPendingCommand<T>(
    row: Extract<RemoteEntry, { kind: "remote-agent" }>,
    command: PendingCommand,
    run: (service: PeersDialogService, agent: { id: string; repo: string; label: string }) => Promise<T>,
  ): Promise<T> {
    const { id, repoRegistryName: repo } = row.remote;
    const label = `${row.peerName}/${repo}/${id}`;
    return this.withPendingPeerCommand(label, command, service => run(service, { id, repo, label }));
  }

  private async withPendingPeerCommand<T>(
    label: string, command: PendingCommand, run: (service: PeersDialogService) => Promise<T>, key = label,
  ): Promise<T> {
    const service = this.peerService;
    if (!service) throw new Error(command.unavailable);
    if (service.remoteStartDenial !== null) throw new Error(command.denial(service.remoteStartDenial));
    if (this.pendingLifecycle.has(key)) throw new Error(`A remote command is already pending for ${label}`);
    this.pendingLifecycle.set(key, `${command.action} ${label}…`);
    this.invalidate();
    this.tui?.requestRender();
    try {
      return await run(service);
    } finally {
      this.pendingLifecycle.delete(key);
      this.invalidate();
      this.tui?.requestRender();
    }
  }

  async runRemoteRowCommand(row: Extract<RemoteEntry, { kind: "remote-agent" }>, options: Pick<RemoteLifecycleRequest, "action" | "checkOnly" | "keep">): Promise<string> {
    const { output, followPush } = await this.withPendingCommand(row, {
      unavailable: "Remote lifecycle commands are unavailable",
      denial: reason => remoteLifecycleDenial(reason, options.action),
      action: options.checkOnly ? "merge-check" : options.action,
    }, async (service, { id, repo, label }) => {
      const { output, pushFailure, warnings, cleanupError, backgroundPush } = await service.runRemoteLifecycle(row.peerId, { ...options, id, repo });
      if (options.checkOnly) return { output };
      const done = `${label} ${lifecyclePast[options.action]}`;
      const cleanupWarnings = warnings ?? (options.action === "merge" && !options.keep && !pushFailure && !cleanupError ? output : "");
      const notice = cleanupError ? `${done} · cleanup failed: ${cleanupError}`
        : pushFailure ? pushFailedNotice(done, pushFailure)
        : options.keep ? `${label}: ${output}` : `${done}${output && !cleanupWarnings ? ": " + output : ""}`;
      if (cleanupError) this.recordRemoteMergeError(notice);
      else this.setNotice(notice, pushFailure ? "error" : "info");
      if (cleanupWarnings) this.showDialog({ type: "cleanup-warnings", text: `${notice}\n\n${cleanupWarnings}`, offset: 0 });
      if (options.action !== "merge" || pushFailure || !backgroundPush) return { output };
      return {
        output,
        followPush: async () => {
          const result = await backgroundPush;
          if (result.status === "pushed") await this.pullAfterRemoteMerge(label, repo);
          else if (result.status === "failed") {
            this.recordRemoteMergeError(pushFailedNotice(done, result.failure), `${done} · push failed: ${result.failure}\n${pushRetryHint(repo, row.peerName)}`);
          } else {
            const unavailable = `${done} · push result unavailable`;
            this.recordRemoteMergeError(unavailable, `${unavailable}. Check ${row.peerName} for the push result.`);
          }
        },
      };
    });
    // A fast result can already be buffered. Release the lifecycle command
    // before handling it, just as when the notification arrives later.
    void followPush?.();
    return output;
  }

  private recordRemoteMergeError(notice: string, details = notice): void {
    const message = singleLine(details);
    logToWatchLog(`[peers] ${message}`);
    this.addError(message);
    this.setNotice(notice, "error");
  }

  /**
   * After a paired machine confirms a successful push, pull this machine's repo registered
   * under the same name, if there is one with a remote, so it has what that
   * machine pushed. While it runs, the notice is the short `<label> merged`,
   * as for a failed push, and the row's pending command reads
   * `pull <repo>…`: the merge's own notice (a `--keep` merge's output) would
   * push that entry past the header's cut. Then the notice is
   * `<label> merged · <report>` ({@link pullNoticeReport}), an alert when
   * the pull failed. watch.log gets the whole report.
   */
  private async pullAfterRemoteMerge(label: string, repo: string): Promise<void> {
    const key = repoRowKey(repo);
    await this.serializeRepoPull(key, async () => {
      const matches = this.repos.filter(entry => repoRowKey(entry.name) === key);
      const [local] = matches;
      if (!local || matches.length !== 1) return;
      const pull = await this.pullLocalRepo(local, `pull ${local.name}…`, `after ${label} merged`,
        () => this.setNotice(`${label} merged`, "info"));
      if (pull) this.setNotice(`${label} merged · ${pull.ok ? "" : "pull failed: "}${pull.report}`, pull.ok ? "info" : "error");
    });
  }

  /**
   * `o` or `O` on a remote agent whose merge base this machine's `local`
   * lacks (SPEC §20.4 "Remote agent diffs"): `ib pull` it, after any pull
   * already running there, with `pulling <repo>…` in yellow first in the
   * header alert until it ends, so no notice or transfer pushes it past the
   * header's cut. Null, pulling nothing, when `local` has no remote or, as
   * for a pull after a peer merge, its registry name matches more than one
   * repo here.
   */
  pullForRemoteDiff(local: RepoEntry): Promise<{ ok: boolean; report: string } | null> {
    const key = repoRowKey(local.name);
    return this.serializeRepoPull(key, async () => {
      if (this.repos.filter(entry => repoRowKey(entry.name) === key).length !== 1) return null;
      return this.pullLocalRepo(local, `pulling ${local.name}…`, "for a remote agent's diff", undefined, this.leadingPending);
    });
  }

  /**
   * Run `pull` once every pull already queued for repo row `key` has settled.
   * Two agents can finish pushing into the same repo, and `o` can pull while
   * a merge's pull runs: each pull sees the one before it finished, and none
   * overlaps git work in the clone.
   */
  private async serializeRepoPull<T>(key: string, pull: () => Promise<T>): Promise<T> {
    const previous = this.remotePulls.get(key);
    const run = (async () => {
      await previous;
      return pull();
    })();
    const settled = run.then(() => {}, () => {});
    this.remotePulls.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.remotePulls.get(key) === settled) this.remotePulls.delete(key);
    }
  }

  /**
   * `ib pull` in `local`, with `entry` as a pending command in the header
   * alert while it runs (in `entries`: `pendingLifecycle`, or
   * `leadingPending` to list it first), `started` called once it shows; a
   * throw is a failed pull. It runs as a background pull ({@link pullRepo}'s `background`), so
   * a credential or host-key prompt fails it instead of waiting on the
   * dashboard's terminal. Null when `local` has no remote, and then nothing
   * shows. watch.log gets `ib pull <path> <reason> succeeded|failed:
   * <report>` with git's whole output; the result's `report` is the one-row
   * notice form ({@link pullNoticeReport}).
   */
  private async pullLocalRepo(
    local: RepoEntry, entry: string, reason: string, started?: () => void, entries = this.pendingLifecycle,
  ): Promise<{ ok: boolean; report: string } | null> {
    const pending = Symbol();
    let result: IbCommandResult;
    try {
      if (!(await repoHasRemotes(local.path))) return null;
      entries.set(pending, entry);
      this.invalidate();
      this.tui?.requestRender();
      started?.();
      result = await pullRepo(local.path, false, { background: true });
    } catch (err) {
      result = { ok: false, exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    } finally {
      if (entries.delete(pending)) {
        this.invalidate();
        this.tui?.requestRender();
      }
    }
    const shown = { ok: result.ok, stdout: lastCarriageReturnLine(result.stdout), stderr: lastCarriageReturnLine(result.stderr) };
    const report = [shown.stdout, shown.stderr].filter(Boolean).join("\n");
    logToWatchLog(`[peers] ib pull ${local.path} ${reason} ${result.ok ? "succeeded" : "failed"}: ${report.replace(/\s*\n\s*/g, " · ")}`);
    return { ok: result.ok, report: pullNoticeReport(shown) };
  }

  /**
   * `b` on a remote agent (SPEC §20.4 "Remote permissions"): with no change,
   * read its spawn capability for the dialog. Pending like a lifecycle command.
   */
  runRemotePermissions(row: Extract<RemoteEntry, { kind: "remote-agent" }>, change: Pick<RemotePermissionRequest, "allow" | "canSpawnChildren">): Promise<RemotePermissionOutcome> {
    return this.withPendingCommand(row, {
      unavailable: "Remote permissions are unavailable",
      denial: remotePermissionDenial,
      action: "permissions",
    }, (service, { id, repo }) => service.remotePermissions(row.peerId, { ...change, repo, id }));
  }

  /**
   * [Send Esc] on a remote agent or coordinator (SPEC §20.4 "Remote Esc"): Escape to its
   * session on its machine. Pending like a lifecycle command, and refused
   * under the startup caller's denial as a remote send is.
   */
  runRemoteEsc(row: RemoteMessageEntry): Promise<void> {
    const target: RemoteEscRequest = row.kind === "remote-coordinator"
      ? { id: "@system" } : { repo: row.remote.repoRegistryName, id: row.remote.id };
    const label = target.repo === undefined ? remoteTitle(row) : `${row.peerName}/${target.repo}/${target.id}`;
    return this.withPendingPeerCommand(label, {
      unavailable: "Remote Esc is unavailable",
      denial: remoteSendDenial,
      action: "send-esc",
    }, service => service.sendRemoteEsc(row.peerId, target), row.kind === "remote-coordinator" ? peerEntryKey(row) : label);
  }

  /**
   * `N`, `!` or `r` on a remote agent (plan Phase 10, SPEC §20.4 "Remote
   * nickname, nuke and reassign"): the change on its machine, pending like a
   * lifecycle command. It shows no notice: the handle shows the local ones.
   */
  runRemoteRowChange(row: Extract<RemoteEntry, { kind: "remote-agent" }>, change: RemoteRowChange): Promise<RemoteLifecycleOutcome> {
    return this.withPendingCommand(row, {
      unavailable: "Remote lifecycle commands are unavailable",
      denial: reason => remoteLifecycleDenial(reason, change.action),
      action: change.action,
    }, (service, { id, repo }) => service.runRemoteLifecycle(row.peerId, { ...change, id, repo }));
  }

  /** `r` on a remote agent: the managers its machine's picker offers, pending as `reassign` like the change itself. */
  readRemoteReassignCandidates(row: Extract<RemoteEntry, { kind: "remote-agent" }>): Promise<string[]> {
    return this.withPendingCommand(row, {
      unavailable: "Remote lifecycle commands are unavailable",
      denial: reason => remoteLifecycleDenial(reason, "reassign"),
      action: "reassign",
    }, (service, { id, repo }) => service.fetchReassignCandidates(row.peerId, repo, id));
  }

  /**
   * `S` on a remote agent (SPEC §20.4 "Remote snapshots"): its machine saves
   * the snapshot, wrapped at `width`, and answers with what the viewer's copy
   * needs. Pending like a lifecycle command.
   */
  runRemoteSnapshot(row: Extract<RemoteEntry, { kind: "remote-agent" }>, width: number): Promise<RemoteSnapshotReply> {
    return this.withPendingCommand(row, {
      unavailable: "Remote snapshots are unavailable",
      denial: remoteSnapshotDenial,
      action: "snapshot",
    }, (service, { id, repo }) => service.takeRemoteSnapshot(row.peerId, repo, id, width));
  }

  /** `S`'s note on a remote agent's snapshot `name`, written on its machine. Pending like a lifecycle command. */
  runRemoteSnapshotNote(row: Extract<RemoteEntry, { kind: "remote-agent" }>, name: string, note: string): Promise<void> {
    return this.withPendingCommand(row, {
      unavailable: "Remote snapshots are unavailable",
      denial: remoteSnapshotDenial,
      action: "snapshot-note",
    }, (service, { id, repo }) => service.saveRemoteSnapshotNote(row.peerId, repo, id, name, note));
  }

  /**
   * Send `text` from an inline input field to a local agent: when `text` names
   * files, the path dialog asks which to copy as attachments first; then
   * `sendStagedMessage` sends it and the result shows as a notice. Resolves
   * true on acceptance, so the field clears its draft, and false on failure or
   * when the path dialog is cancelled, so the field keeps it.
   */
  private sendToLocalAgent(agent: Agent, text: string): Promise<boolean> {
    return promptAndStageAttachmentsIfNeeded({
      text,
      baseDir: agent.repoPath,
      showDialog: (d) => this.showDialog(d),
      closeDialog: () => this.closeDialog(),
      setNotice: (msg, kind) => this.setNotice(msg, kind),
      onConfirm: (processedText) => {
        return this.executeSendAndRefresh(async () => {
          const result = await sendStagedMessage(agent, processedText, { cwd: "/", attachmentBaseDir: agent.repoPath });
          if (result.ok) { this.setNotice(`Sent to ${agent.id}`, "info"); return true; }
          this.setNotice(`Send failed: ${result.stderr || result.stdout}`, "error");
          return false;
        });
      },
    });
  }

  /**
   * Send `text` from the user to a remote row (SPEC §20.5), shown as a pending
   * `sending to <target>…` entry in the header alert until the peer accepts it. Resolves true on
   * acceptance; on failure it shows the reason and resolves false. Aborting
   * `controller` cancels the send. When `text` names files the peer can take
   * as attachments, the path dialog asks which to attach first; cancelling it
   * sends nothing and resolves false. `hooks.onPending` runs once the entry
   * shows, and `hooks.onSent` once the request is written and can no longer be
   * cancelled.
   */
  async submitRemoteMessage(remote: RemoteMessageEntry, text: string, controller = new AbortController(), hooks: agentActions.RemoteSendHooks = {}): Promise<boolean> {
    const service = this.peerService;
    const header = textHeader(remoteMessageTarget(remote), text, { kind: "user" });
    const label = remoteTitle(remote);
    const done = Promise.withResolvers<void>();
    const pending = { id: header.id, peerId: remote.peerId, peerName: remote.peerName, target: header.target, label, controller, done: done.promise,
      bytes: 0, total: undefined as number | undefined, sent: false };
    let staged: StagedPeerAttachments | undefined;
    try {
      if (!service) throw new Error("Remote messaging is unavailable");
      if (service.remoteStartDenial !== null) throw new Error(remoteSendDenial(service.remoteStartDenial));
      const repo = remote.kind === "remote-agent" ? remote.remote : undefined;
      const local = repo && this.repos.find(entry => repoRowKey(entry.name) === repoRowKey(repo.repoRegistryName));
      const { candidates, noPassthrough } = await peerAttachmentCandidates(text, local?.path);
      if (noPassthrough) header.noPassthrough = true;
      controller.signal.throwIfAborted();
      let paths: PeerAttachmentCandidate[] = [];
      if (candidates.length) {
        const selected = await this.choosePeerAttachments(candidates, remote.peerName);
        if (!selected) {
          this.setNotice("Send cancelled", "info");
          return false;
        }
        paths = candidates.filter(candidate => selected.has(candidate.argument));
      }
      this.pendingRemoteSends.set(header.id, pending);
      this.invalidate();
      this.tui?.requestRender();
      hooks.onPending?.();
      if (paths.length) {
        staged = await stagePeerAttachments(paths, {
          signal: controller.signal, onCleanupError: err => this.addError(`Outgoing attachment cleanup failed: ${err}`),
        });
        header.files = staged.files;
        pending.total = header.files.reduce((sum, file) => sum + file.size, 0);
      }
      await service.sendRemoteMessage(remote.peerId, header, "dashboard", {
        filesDir: staged?.filesDir, signal: controller.signal, onProgress: bytes => {
          pending.bytes = bytes;
          this.invalidate();
          this.tui?.requestRender();
        }, onSent: () => {
          pending.sent = true;
          hooks.onSent?.();
          this.invalidate();
          this.tui?.requestRender();
        },
      });
      this.setNotice(`Sent to ${label}`, "info");
      return true;
    } catch (err) {
      this.setNotice(err instanceof Error ? err.message : String(err), "error");
      return false;
    } finally {
      try { await staged?.cleanup(); }
      finally { this.pendingRemoteSends.delete(header.id); done.resolve(); }
      this.invalidate();
      this.tui?.requestRender();
    }
  }

  /**
   * The path dialog of a send to `peerName` (SPEC §20.5), every path
   * unchecked at first. The checked paths, or null when the user cancels. It takes the place of the open dialog (the frozen send
   * dialog), which comes back when it closes.
   */
  private choosePeerAttachments(candidates: readonly PeerAttachmentCandidate[], peerName: string): Promise<Set<string> | null> {
    const previous = this._dialog;
    return choosePaths({
      paths: candidates.map(candidate => candidate.argument),
      prompt: peerAttachmentPrompt(peerName),
      showDialog: dialog => this.showDialog(dialog),
      closeDialog: () => {
        this.closeDialog();
        if (previous) this.showDialog(previous);
      },
    });
  }

  /**
   * The read-only guard (SPEC §20.5): refuse `action` unless the effective
   * selection's capabilities (selectedRowAccess) have its capability, `input`
   * for a key that names no action. A refused action shows the row's refusal
   * notice. Returns true when it refused. A local row has every capability, so
   * only a remote row ever refuses. The key dispatch (handleInput) and the
   * command palette both go through it, ahead of the action.
   */
  refuseAction(action: KeyAction | null): boolean {
    const capability = actionCapability(action);
    const access = selectedRowAccess(this);
    if (access.capabilities.has(capability)) return false;
    const notice = access.refusal(capability);
    if (notice) this.setNotice(notice.text, notice.kind);
    return true;
  }

  /** The read-only guard for a key: refuseAction of the action `key` runs now (resolveKeyAction). */
  refuseKey(key: string): boolean {
    return this.refuseAction(resolveKeyAction(this, key));
  }

  jumpScrollToEdge(up: boolean): void {
    if (this.teamChannelVisible) {
      this.channelPane.jumpToEdge(up);
      this.teamLogPane.jumpToEdge(up);
    } else if (!this.expandedAgentsTreeVisible) {
      void this.jumpCaptureToEdge(up);
      if (this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected) {
        if (this.coordinatorViewMode === "DASHBOARD") this.systemDashboard.jumpToEdge(up);
        else if (this.rightPaneVisible) void this.jumpRightPaneToEdge(up);
      } else if (!this.remoteSelection || this.remoteSelection.kind === "remote-agent") {
        void this.jumpRightPaneToEdge(up);
      }
    }
    this.tui?.requestRender();
  }

  /** Below the minimum terminal size render() draws only its resize warning. */
  private get terminalTooSmall(): boolean {
    return !dashboardFits(process.stdout.columns || MIN_TERMINAL_WIDTH,
      process.stdout.rows || MIN_TERMINAL_HEIGHT);
  }

  private get visibleCapture(): "agent" | "system" | "repo" | "remote" | null {
    if (this._dialog || this.teamChannelVisible || this.expandedAgentsTreeVisible) return null;
    if (this.terminalTooSmall) return null;
    if (this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected) {
      return this.coordinatorViewMode === "TMUX" && this.coordinatorPane.displayHeight > 0 ? "system" : null;
    }
    const remote = this.remoteSelection;
    if (remote) {
      return remote.kind !== "remote-repo-header" && !this.remoteFullWidthVisible
        && !this.remotePane.clientAttached && this.remotePane.displayHeight > 0 ? "remote" : null;
    }
    if (this.rightPane.mode === "REPO" && this.rightPane.repoCoordinatorAgent) return "repo";
    return this.tmuxPane.agent && !this.tmuxPane.clientAttached && this.tmuxPane.displayHeight > 0
      && !FULL_WIDTH_MODES.has(this.rightPane.mode)
      ? "agent" : null;
  }

  /** Jump the displayed terminal capture to its oldest available row or the live tail. */
  async jumpCaptureToEdge(up: boolean): Promise<void> {
    const target = this.visibleCapture;
    if (target === null) return;
    const { view, poller, height } = target === "remote"
      ? { view: this.remotePane.captureView, poller: this.remotePanePoller, height: this.remotePane.displayHeight }
      : target === "system"
        ? { view: this.coordinatorPane.captureView, poller: this.coordinatorPoller, height: this.coordinatorPane.displayHeight }
        : target === "repo"
          ? { view: this.rightPane.repoCoordinatorView, poller: this.repoCoordinatorPoller,
            height: this.rightPane.computeRepoCoordinatorSplit().coordinatorHeight }
          : { view: this.tmuxPane.captureView, poller: this.tmuxPoller, height: this.tmuxPane.displayHeight };
    if (up) {
      const applied = await view.jumpToBeginning(current => poller.captureBeginning(current), () => this.visibleCapture === target);
      if (!applied) return;
    } else {
      view.scrollBack = 0;
      poller.refresh(view.captureLines(height));
    }
    this.tui?.requestRender();
  }

  scrollOutput(up: boolean): void {
    // A remote agent's full-width modes hide its capture: scroll the right pane, as for a local agent.
    if (this.rightPaneVisible && (this.rightPane.systemCoordinatorSelected ||
      (this.rightPane.repoCoordinatorAgent && this.rightPane.mode !== "REPO"))) {
      this.rightPane.scrollBy(up ? agentActions.SCROLL_STEP : -agentActions.SCROLL_STEP);
      this.rightPane.updateContent();
      if (isTailLogMode(this.rightPane.mode)) this.loadTailLogIfNeeded(this.rightPane.mode);
      this.tui?.requestRender();
    } else if (remoteMessageTarget(this.remoteSelection) && !this.remoteFullWidthVisible) {
      this.remotePane.scroll(up ? agentActions.SCROLL_STEP : -agentActions.SCROLL_STEP);
      this.remotePanePoller.setLines(this.remotePane.captureLines());
      // As on a local agent, a remote agent's right pane scrolls with the
      // output, and a tail log reads the lines the scroll needs
      // (handleScrollUp). A peer coordinator has no right pane.
      if (this.remoteSelection?.kind === "remote-agent") {
        this.rightPane.scrollBy(up ? agentActions.SCROLL_STEP : -agentActions.SCROLL_STEP);
        this.rightPane.updateContent();
        const mode = this.rightPane.mode;
        if (isTailLogMode(mode)) this.loadTailLogIfNeeded(mode);
      }
      this.tui?.requestRender();
    } else if (up) agentActions.handleScrollUp(this);
    else agentActions.handleScrollDown(this);
  }

  showDialog(dialog: NonNullable<DialogState>) {
    if (dialog.type === "cleanup-warnings" && (this._dialog || this.pendingCleanupWarnings.length > 0)) {
      this.pendingCleanupWarnings.push(dialog);
      return;
    }
    this.openDialog(dialog);
  }

  private openDialog(dialog: NonNullable<DialogState>) {
    const previous = this._dialog;
    this._dialog = dialog;
    this.syncRemotePane();
    const width = dialog.width
      ?? (dialog.type === "help" ? 72
        : dialog.type === "multi-select" ? MULTI_SELECT_WIDTH
        : (dialog.type === "folder-browser" || dialog.type === "new-agent-form" || dialog.type === "scheduled-task-form" || dialog.type === "setup" || dialog.type === "permissions-editor") ? 70
        : DIALOG_WIDTH);
    if (width !== DIALOG_WIDTH && this.overlayHandle) {
      this.overlayHandle.hide();
      this.overlayHandle = null;
    }
    if (!this.overlayHandle && this.tui) {
      this.overlayHandle = this.tui.showOverlay(this.dialogOverlay, {
        width,
        anchor: "center",
        visible: dashboardFits,
      });
    }
    this.tui?.requestRender();
    this.updatePeersTabVisibility(previous);
  }

  private updatePeersTabVisibility(previous: DialogState): void {
    const before = previous?.type === "setup" ? previous.peers?.service : undefined;
    const after = this._dialog?.type === "setup" ? this._dialog.peers?.service : undefined;
    if (before === after) return;
    if (before) {
      cancelPaste();
      before.closeDialog();
    }
    after?.openDialog();
  }

  closeDialog() {
    const previous = this._dialog;
    this._dialog = null;
    this.syncRemotePane();
    // A remote agent's right pane read nothing under the dialog: load it now.
    // A dialog can hand off to another as it closes, so this waits a
    // microtask, when the reader is null again if one opened.
    queueMicrotask(() => {
      if (this.remoteSelection?.kind === "remote-agent") triggerAsyncLoadIfNeeded(this);
    });
    this.updatePeersTabVisibility(previous);
    this.overlayHandle?.hide();
    this.overlayHandle = null;
    this.tui?.requestRender();
    if (this.pendingCleanupWarnings.length > 0) {
      // A dialog may synchronously hand off to another dialog as it closes.
      queueMicrotask(() => {
        if (this._dialog) return;
        const next = this.pendingCleanupWarnings.shift();
        if (next) this.openDialog(next);
      });
    }
  }

  /**
   * `M`'s move (SPEC §20.4 "Moving an agent"): `ib move <address> <machine>`
   * run from this ib watch, as the CLI runs it (its check, then the move), with
   * `moving <label> to <machine>…` in the header while it runs. `machine` null
   * is this machine. The dashboard is the user's own: no caller is refused.
   */
  async runMove(address: string, label: string, machine: string | null): Promise<IbCommandResult> {
    const key = Symbol("move");
    try {
      const [{ runMove, localMoveCliDeps }, { readMachineName }] = await Promise.all([import("../peers/cli-move"), import("../machine-name")]);
      const target = machine ?? await readMachineName();
      this.pendingLifecycle.set(key, `moving ${label} to ${target}…`);
      this.invalidate();
      this.tui?.requestRender();
      return await runMove([address, target], { ...await localMoveCliDeps(), denial: async () => null });
    } catch (err) {
      return { ok: false, exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    } finally {
      this.pendingLifecycle.delete(key);
      this.invalidate();
      this.tui?.requestRender();
    }
  }

  /** What a Ctrl+C runs in `ib watch`; startDashboard sets it. */
  onQuit: (() => void) | null = null;

  /** The palette's quit: what a Ctrl+C does, the notice of a move under way included. */
  quit(): void {
    this.onQuit?.();
  }

  /** Until when a second Ctrl+C forces the quit: while the move-in-progress notice shows. */
  private forceQuitUntil = 0;

  /**
   * What a Ctrl+C does. With a move of an agent under way, in either
   * direction (`moving`), the first only says so, in red in the header, and
   * quits nothing; a second while that notice shows forces the quit, without
   * waiting for the move. With none, it quits.
   */
  ctrlC(moving: boolean, now = Date.now()): "warn" | "quit" | "force" {
    if (!moving) return "quit";
    if (now < this.forceQuitUntil) return "force";
    this.forceQuitUntil = now + this.noticeMs;
    this.setNotice(MOVE_IN_PROGRESS_NOTICE, "error");
    return "warn";
  }

  setNotice(text: string, kind: "info" | "error") {
    const id = ++this.noticeCounter;
    // The notice shares the header's single row; a newline (multi-line git
    // output, such as a failed pull before `ib merge`) would spill onto the
    // next row and shift the layout, so the lines are joined.
    this.lastSentNotice = text.trim().replace(/\s*\n\s*/g, " · ");
    this.lastSentNoticeKind = kind;
    this.invalidate();
    this.tui?.requestRender();
    setTimeout(() => {
      if (this.noticeCounter === id) {
        this.lastSentNotice = null;
        this.lastSentNoticeKind = "info";
        this.tui?.requestRender();
      }
    }, this.noticeMs);
  }

  async executeAndRefresh(fn: () => Promise<void>) {
    const p = (async () => {
      try {
        await fn();
      } catch (err) {
        this.setNotice(`Error: ${err}`, "error");
      }
      this.watcher?.refresh();
    })();
    this._pendingActions.add(p);
    p.finally(() => this._pendingActions.delete(p));
    await p;
  }

  /**
   * Acceptance-gated variant of {@link executeAndRefresh} for inline send paths.
   * The body reports whether the send was ACCEPTED (ok); that flag flows back to
   * the input field so it clears the draft only on acceptance and keeps it on
   * failure. Errors are surfaced as a notice and reported as NOT accepted, so a
   * throwing send never silently discards the user's draft. Registered with
   * `_pendingActions` (as a void view) so tests can await it via
   * {@link flushPendingActions}.
   */
  executeSendAndRefresh(fn: () => Promise<boolean>): Promise<boolean> {
    const run = (async () => {
      let accepted = false;
      try {
        accepted = await fn();
      } catch (err) {
        this.setNotice(`Error: ${err}`, "error");
        accepted = false;
      }
      this.watcher?.refresh();
      return accepted;
    })();
    const tracked = run.then(() => {});
    this._pendingActions.add(tracked);
    tracked.finally(() => this._pendingActions.delete(tracked));
    return run;
  }

  /** Wait for all in-flight executeAndRefresh calls to complete. For use in tests. */
  async flushPendingActions(): Promise<void> {
    while (this._pendingActions.size > 0) {
      await Promise.allSettled(this._pendingActions);
    }
  }

  // --- Pane management (delegates to pane-manager.ts) ---

  jumpRightPaneToEdge(up: boolean): Promise<void> {
    return this.rightPane.jumpToEdge(this, up, this.getMainWidth());
  }

  jumpToMode(mode: PaneMode, forceRefresh = false) {
    if (this.remoteSelection?.kind === "remote-coordinator") return;
    if (mode === "SCHEDULED MESSAGES" && this.remoteSelection) return;
    const system = this.rightPane.systemCoordinatorSelected;
    if (system || this.rightPane.repoCoordinatorAgent) {
      if (!(system ? SYSTEM_VIEWS : REPO_VIEWS).includes(mode)) {
        this.setNotice(`${mode} is unavailable for this coordinator`, "info");
        return;
      }
      if (system) this.coordinatorViewMode = mode;
    }
    jumpToMode(this, mode, forceRefresh);
    if (mode === "SCHEDULED MESSAGES") this.focusManager.setFocus(system ? "coordinator" : "right-pane");
    this.syncRepoCoordinatorFocus();
    // Entering/leaving REPO mode changes whether the per-repo coordinator pane
    // is visible — pause/resume its poller to match.
    this.updatePaneVisibility();
  }

  private syncRepoCoordinatorFocus(): void {
    if (this.rightPane.mode === "REPO" && this.rightPane.repoCoordinatorAgent) {
      this.focusManager.skipTargets.delete("repo-coordinator");
    } else {
      this.focusManager.skipTargets.add("repo-coordinator");
      if (this.focus === "repo-coordinator") {
        this.focusManager.setFocus(this.rightPane.repoCoordinatorAgent ? "right-pane" : "agent-tree");
      }
    }
  }

  /** Reload a tail-log mode's window (or skip via cache) through the selection's reader — called from scroll/resize handlers. */
  loadTailLogIfNeeded(mode: TailLogMode) {
    const reader = this.paneReader;
    if (!reader) return;
    void loadTailLogFrom(this, reader, mode);
  }

  private cyclePaneMode(delta: number) {
    cyclePaneMode(this, delta);
    // cyclePaneMode skips REPO (only entered via repo-header selection), but
    // keep the visibility sync here for symmetry with jumpToMode in case the
    // active mode changed.
    this.updatePaneVisibility();
  }

  // --- Command palette ---

  /**
   * `/`: the command palette, the action table's palette entries in
   * PALETTE_ORDER (action-table.ts). A command runs its action directly, with
   * no key resolution, after the same read-only guard as its key, or shows why
   * it is unavailable here.
   */
  handleCommandPalette() {
    const commands = paletteActions();
    const allItems = commands.map((c) => c.label);
    this.showDialog({
      type: "fuzzy",
      prompt: "Command palette",
      query: "",
      allItems,
      filteredIndices: allItems.map((_, i) => i),
      filteredItems: [...allItems],
      selectedIndex: 0,
      onSelect: (originalIndex: number) => {
        this.closeDialog();
        const { action } = commands[originalIndex]!;
        // The palette is a second way to press a key: the same read-only guard.
        if (this.refuseAction(action)) return;
        // The list names every command, so one that cannot run here says what it needs.
        const unavailable = action.unavailable?.(this);
        if (unavailable) {
          this.setNotice(unavailable, "info");
          return;
        }
        action.run(this);
        this.tui?.requestRender();
      },
    });
  }

  // --- Data update + agent sync ---

  private hasLoggedFirstOnUpdate = false;
  private scheduleAgents: Agent[] = [];

  async refreshScheduledMessages() {
    const { scheduled } = this.rightPane;
    const system = this.rightPane.allAgents.some(row => row.kind === "system-coordinator");
    if (!await scheduled.refresh(this.scheduleAgents, this.agentTree.machineName, system)) return;
    this.agentTree.scheduledAgentKeys = scheduled.keys;
    this.teamsTree.scheduledAgentKeys = scheduled.keys;
    this.agentTree.scheduledRepoPaths = new Set(this.scheduleAgents
      .filter(a => a.meta.agentType === REPO_COORDINATOR_TYPE && scheduled.keys.has(this.agentTree.agentKey(a)))
      .map(a => a.repoPath));
    if (this.rightPane.mode === "TREE" || this.rightPane.mode === "REPO") this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  onUpdate(agents: Agent[], flatList: FlatEntry[], questions: PendingQuestion[], orphanedTmuxSessions: string[] = []) {
    if (!this.hasLoggedFirstOnUpdate) {
      this.hasLoggedFirstOnUpdate = true;
      logToWatchLog(
        `[startup] first onUpdate received: ${flatList.length} rows, ${agents.length} agents, ` +
        `${questions.length} questions, ${orphanedTmuxSessions.length} orphans`,
      );
    }
    this.agentTree.setFlatList(flatList);
    const coordinator = flatList.find(entry => entry.kind === "system-coordinator");
    this.noteSystemCoordinatorState(coordinator?.state);
    this.coordinatorPane.agentlessModel = coordinator?.model;
    this.infoPanel.systemCoordinatorModel = coordinator?.model;
    // §17.1 (user-confirmed startup behavior): on the VERY FIRST populate with a
    // non-empty list, auto-select the first row — the old `ib watch` default.
    // One-time guard: after it fires, later refreshes preserve the user's
    // selection (or no-selection), and a panel focus toggle (Agents<->Teams) —
    // which is not a populate — never auto-selects.
    if (!this.hasAutoSelectedFirstAgent && flatList.length > 0) {
      this.agentTree.selectFirstRow();
      this.hasAutoSelectedFirstAgent = true;
    }
    this.systemDashboard.flatList = flatList;
    this.rightPane.allAgents = flatList;
    this.scheduleAgents = agents;
    void this.refreshScheduledMessages();
    this.rightPane.favoriteAgentIds = this.agentTree.favoriteAgentIds;
    this.rightPane.orphanedTmuxSessions = orphanedTmuxSessions;
    this.statusBar.errorCount = this.rightPane.errors.length + orphanedTmuxSessions.length;

    // §17.2: rebuild the Teams tree's flat list from the already-state-detected
    // agents (reuse the watcher's pass — no second detect). listTeams() is async;
    // schedule the load and apply when ready (selection-sync still runs sync).
    void this.refreshTeamsTree(agents);

    // §17.4: feed channel-pane the current id → repoName map so chat lines
    // render `[sent by <repoName>/<agentId>]:` for real-agent senders. Built
    // from `agents` (not `flatList`, which interleaves repo-header rows) so the
    // lookup is uniform across teams. Agents absent from the map (archived,
    // cross-coordinator, unknown) fall through to the bare-id form in the
    // pane's renderer — no crash, no stray slash.
    const repoByAgent = new Map<string, string>();
    for (const agent of agents) repoByAgent.set(agent.id, agent.repoName);
    this.channelPane.agentRepoById = repoByAgent;

    // The agy usage poll runs only while a live agy agent exists. startPolling()
    // fires its first usage poll before the watcher's first update, so on a
    // change re-poll now instead of on the next 4-minute tick (and clear the
    // gemini status as soon as the last agy agent goes away).
    const hasLiveAgyAgent = agents.some(isLiveAgyAgent);
    if (hasLiveAgyAgent !== this.hasLiveAgyAgent) {
      this.hasLiveAgyAgent = hasLiveAgyAgent;
      if (this.usageTimer) this.refreshGeminiUsage();
    }

    // Wire health reports and running pushes/pulls to agent tree
    if (this.watcher) {
      this.agentTree.healthReports = this.watcher.healthReports;
      this.agentTree.repoSync = this.watcher.repoSync;
    }

    // The red name: the full ids of the agents with a pending question. A
    // question names its agent by repo and id; the same id in another repo is
    // another agent.
    const askers = new Set(questions.map((q) => `${q.repoPath}\0${q.agent}`));
    const qKeys = new Set<string>();
    for (const agent of agents) {
      if (askers.has(`${agent.repoPath}\0${agent.id}`)) qKeys.add(this.agentTree.agentKey(agent));
    }
    this.localQuestions = questions;
    this.localQuestionKeys = qKeys;
    // Peer questions follow the local ones (SPEC §20.5).
    this.syncQuestions();

    // Auto-select newly created agent if pending
    if (this.pendingSelectNewestInRepo) {
      const repoPath = this.pendingSelectNewestInRepo;
      this.pendingSelectNewestInRepo = null;
      const agentEntries = flatList.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent" && f.agent.repoPath === repoPath);
      const newest = agentEntries.reduce<Extract<FlatEntry, { kind: "agent" }> | null>((best, f) => {
        if (!best || f.agent.meta.created_epoch > best.agent.meta.created_epoch) return f;
        return best;
      }, null);
      if (newest) {
        this.agentTree.selectAgent(newest.agent);
      }
    }

    // One-time re-pin migration: bring every existing agent + coordinator tmux
    // window up to PINNED_TMUX_WIDTH. New spawns/resumes already start pinned via
    // tmuxWidthForAgent, but agents/coordinators that were running before the pin
    // (or spawned by an older binary) may still sit at an old narrow width —
    // resize them once so their reflow matches the pinned world. Runs on the
    // FIRST onUpdate regardless of whether any agents exist: an upgrade with a
    // running coordinator but ZERO agents must still re-pin the coordinator
    // windows. Idempotent: resizing an already-pinned (or dead) window is a
    // caught+ignored no-op.
    if (this.pendingTmuxResize) {
      this.pendingTmuxResize = false;
      for (const entry of flatList) {
        if (entry.kind === "agent" && entry.agent.meta.tmux_session) {
          resizeTmuxWindow(entry.agent.meta.tmux_session, PINNED_TMUX_WIDTH);
        }
      }
      // flatList filters out coordinators — re-pin per-repo coordinators from the
      // full agent list, plus the system coordinator's fixed session. These run
      // even when flatList is empty (no agents yet).
      for (const a of this.watcher?.lastAgents ?? []) {
        if (a.meta.agentType === REPO_COORDINATOR_TYPE && a.meta.tmux_session) {
          resizeTmuxWindow(a.meta.tmux_session, PINNED_TMUX_WIDTH);
        }
      }
      resizeTmuxWindow(IB_COORDINATOR_SESSION, PINNED_TMUX_WIDTH);
    }

    this.syncSelectedAgent();
    this.tui?.requestRender();
  }

  syncSelectedAgent() {
    // §17.1 Phase 2 (refined): before the effective-selection resolver runs,
    // push the active source's selection into the INACTIVE tree (or deselect
    // it when there's no counterpart). This keeps both trees pointing at the
    // same effective selection whenever possible, so the render layer can
    // highlight matched-mirror rows in BOTH trees without a separate
    // suppression flag. Called here (the single dashboard-wide "selection
    // changed" chokepoint) so every entry point — j/k, 1/2/3, @-fuzzy, g-go-
    // to-question — re-mirrors automatically.
    this.mirrorSelectionToVisibleTree();
    // §17.3: effective-selection resolver. Phase 2 of the three-axis model
    // (SPEC §17.1): the EFFECTIVE selection is sourced from whichever tree
    // owns the GLOBAL selection (`activeSelectionSource === "teams"` → Teams
    // tree, otherwise the Agents tree). This is INDEPENDENT of `sidebarMode`
    // (which tree is currently visible). Switching tabs (`1`/`2`/`3`) flips visibility but
    // not selection; navigating the visible tree (j/k) flips active source to
    // that tree. The downstream routing runs on this single effective
    // selection — so a `{ kind: "agent" }` selected in the Teams tree (a team
    // member) behaves identically to selecting that same agent in the Agents
    // tree (§17.3 child-agent-indistinguishable). The Agents-tree-only
    // concepts (repo header, system coordinator) are routed from the Agents
    // tree only — they are not reachable through the Teams tree.
    const teamsActive = this.activeSelectionSource === "teams";
    const teamSelection = teamsActive ? this.teamsTree.selection : null;
    const teamAnchor = teamSelection?.kind === "team" ? teamSelection.teamName : null;
    const teamMemberAgent = teamSelection?.kind === "agent" ? teamSelection.agent : null;
    // The Agents-tree-only properties (repo header, system coordinator) are
    // unreachable from the Teams panel. When the Teams tree owns the active
    // selection we suppress them so a leftover repo-header selection in the
    // (inactive) Agents tree doesn't bleed into the main area.
    const selection = teamsActive ? null : this.agentTree.selection;
    const selected = selection?.kind === "agent" ? selection.agent : teamMemberAgent;
    const isCoordinator = selection?.kind === "system-coordinator";
    const repo = selection?.kind === "repo-header" ? selection : null;
    const selectedRepoHeader = repo?.repoName ?? null;
    const selectedRepoPath = repo?.repoPath ?? null;
    // A remote row (SPEC §20.5). It is none of the above: `selected`,
    // `isCoordinator` and the repo header are all empty for it, so every local
    // path below (tmux pollers, git probe, the local loaders, the per-repo
    // coordinator) sees no selection. Only the info panel, render(), the
    // remote pane, prompt and info-panel probe readers (syncRemotePane) and
    // the right pane's remote reader (paneReader) use it.
    const remote = this.remoteSelection;
    const peerCoordinator = remote?.kind === "remote-coordinator";
    const leftPeerCoordinator = !peerCoordinator && this.infoPanel.remote?.kind === "remote-coordinator";
    const remoteDraft = remote?.kind === "remote-agent" ? remoteAgentKey(remote)
      : peerCoordinator ? remote.peerId + "/@system" : null;
    const enteredFromTree = this.rightPane.mode === "TREE" && (peerCoordinator || (remoteDraft !== null && remoteDraft !== this.currentAgentKey));
    if (enteredFromTree || (peerCoordinator && this.modeIndex !== DEFAULT_MODE_INDEX)) {
      jumpToMode(this, PANE_MODES[DEFAULT_MODE_INDEX]!);
    }

    // Update focus cycling for coordinator mode
    this.focusManager.coordinatorMode = isCoordinator;
    // A `C` on the system coordinator watches its session only while its row stays selected.
    if (!isCoordinator) this.systemCoordinatorTerminalOpened = false;

    // When entering coordinator mode (transition, not every tick), reset view and focus
    const wasCoordinator = this.currentAgentKey === SYSTEM_PANE_KEY;
    const previousRepo = this.rightPane.selectedRepo;
    const previousRepoCoordinator = this.rightPane.repoCoordinatorAgent;
    const visibleTree = this.sidebarMode === "teams" ? "teams-tree" : "agent-tree";
    if (leftPeerCoordinator || enteredFromTree || (!isCoordinator && this.focusManager.current() === "coordinator")) {
      this.focusManager.setFocus(visibleTree);
    }
    if (isCoordinator && !wasCoordinator) {
      this.coordinatorViewMode = "TMUX";
      const focus = this.focusManager.current();
      if (focus !== visibleTree && focus !== "info" && focus !== "coordinator") {
        this.focusManager.setFocus(visibleTree);
      }
      // No resize on coordinator selection: the ib-coordinator tmux window is
      // pinned to PINNED_TMUX_WIDTH and never follows mainWidth. The startup
      // re-pin migration corrects any pre-pin drift once; there is no display
      // width for it to chase, so selection no longer repaints its TUI.
    }

    this.rightPane.agent = selected;
    this.rightPane.systemCoordinatorSelected = isCoordinator;
    this.rightPane.remoteAgent = remote?.kind === "remote-agent" ? remote : null;
    this.rightPane.selectedRepo = repo;
    this.tmuxPane.agent = selected;
    this.statusBar.layout = (!selected && !isCoordinator && selectedRepoHeader !== null) || remote?.kind === "remote-repo-header"
      ? "header" : "agent";

    // Wire info panel
    this.infoPanel.agent = selected;
    this.infoPanel.remote = remote;
    this.infoPanel.isSystemCoordinatorSelected = isCoordinator;
    this.infoPanel.selectedRepoHeader = selectedRepoHeader;
    this.infoPanel.selectedRepoPath = selectedRepoPath;
    this.infoPanel.allAgents = this.agentTree.flatList;
    if (this.watcher) {
      this.infoPanel.liveTmuxSessions = this.watcher.lastLiveTmuxSessions;
      this.infoPanel.tmuxPanePids = this.watcher.lastTmuxPanePids;
    }

    // §17.3c / §17.4 team-mode wiring. On a team-anchor effective selection
    // (only reachable via the Teams panel) populate `infoPanel.selectedTeam`
    // and `channelPane.teamName` from the Team record; on ANY non-team
    // effective selection (agent, repo header, system coord, null) clear both
    // so no stale team metadata or channel lingers.
    if (teamAnchor) {
      const previousTeam = this.channelPane.teamName;
      this.channelPane.teamName = teamAnchor;
      this.teamLogPane.teamName = teamAnchor;
      if (previousTeam !== teamAnchor) {
        this.channelPane.resetForTeam();
        this.teamLogPane.resetForTeam();
        // Fire an immediate channel refresh so the chat box appears instantly
        // on selection rather than waiting up to one channelRefreshTimer tick.
        // The same refresh tick reloads the team log via refreshChannel().
        void this.refreshChannel();
      }
      // Async fetch the Team record for the info panel. Fire-and-forget so the
      // sync path stays sync; on completion we set the field and request a
      // render. If the team is gone between the tree build and here, clear.
      void this.refreshSelectedTeamInfo(teamAnchor);
    } else {
      this.infoPanel.selectedTeam = null;
      this.channelPane.teamName = null;
      this.teamLogPane.teamName = null;
    }

    // Wire default-agent-type
    this.infoPanel.availableAgentTypes = listSpawnableTypeNamesSync();
    const repoForDefault = selectedRepoPath
      ? this.repos.find((r) => r.path === selectedRepoPath)
      : undefined;
    this.infoPanel.selectedRepoDefaultAgentType = repoForDefault?.defaultAgentType;

    // Wire notes editor — if the selected repo changed, flush any pending edits
    // for the previous repo, then load the new repo's notes.
    const newNotesRepoPath = selectedRepoPath ?? null;
    if (newNotesRepoPath !== this.notesEditorRepoPath) {
      if (this.notesEditorRepoPath) {
        const pending = this.infoPanel.notesEditor.getText();
        if (pending !== this.notesEditorOriginal) {
          void this.persistNotes(this.notesEditorRepoPath, pending);
        }
      }
      this.notesEditorRepoPath = newNotesRepoPath;
      const initial = repoForDefault?.notes ?? "";
      this.infoPanel.notesEditor.setText(initial);
      this.notesEditorOriginal = initial;
      // If the new selection isn't a repo header, drop notes sub-focus.
      if (!newNotesRepoPath && this.infoPanel.subField === "notes") {
        this.infoPanel.subField = "default-type";
      }
    }

    // Wire health data to info panel and right pane
    const healthRepoPath = selectedRepoPath ?? (selected?.repoPath ?? null);
    const healthReport = healthRepoPath && this.watcher ? this.watcher.healthReports.get(healthRepoPath) : undefined;
    this.infoPanel.healthReport = healthReport;
    this.rightPane.healthReport = healthReport;

    this.syncRepoMergeBase(selectedRepoPath, savedMergeBase(repoForDefault) ?? DEFAULT_MERGE_BASE);
    this.statusBar.hasResolvableWarnings = !!(healthReport && getResolvableWarnings(healthReport.warnings).length > 0);

    // Find and wire per-repo coordinator for the selected repo
    const repoPathForCoordinator = selectedRepoPath;
    if (repoPathForCoordinator && !selected && !isCoordinator) {
      // Repo header is selected — find coordinator agent from the full agent list
      // Coordinators are filtered out of flatList. Use the completed refresh
      // that also published the Info panel's tmux session and pane inventory.
      const coordAgent = this.watcher?.lastDetectedAgents?.find(
        a => a.repoPath === repoPathForCoordinator && a.meta.agentType === REPO_COORDINATOR_TYPE
      );
      this.rightPane.repoCoordinatorAgent = coordAgent ?? null;
      this.infoPanel.repoCoordinatorAgent = coordAgent ?? null;
      const tmuxSession = coordAgent?.meta.tmux_session ?? null;
      if (tmuxSession !== this.repoCoordinatorSession) {
        this.repoCoordinatorSession = tmuxSession;
        this.rightPane.resetRepoCoordinator();
        this.repoCoordinatorPoller.setAgent(tmuxSession);
        // No resize: the per-repo coordinator's tmux window is pinned to
        // PINNED_TMUX_WIDTH like every other TUI session. REPO mode reflows its
        // captured logical lines to mainWidth at display time via WordWrapCache,
        // so selecting a repo header never repaints the coordinator TUI at a new
        // width.
      }
    } else {
      // Not a repo header — clear coordinator state
      this.rightPane.repoCoordinatorAgent = null;
      this.infoPanel.repoCoordinatorAgent = null;
      if (this.repoCoordinatorSession) {
        this.repoCoordinatorSession = null;
        this.rightPane.resetRepoCoordinator();
        this.repoCoordinatorPoller.setAgent(null);
      }
    }

    const recipient = selected ?? this.rightPane.repoCoordinatorAgent;
    this.rightPane.scheduled.select(isCoordinator ? SYSTEM_COORDINATOR_ID : recipient ? this.agentTree.agentKey(recipient) : null);
    const newKey = remoteDraft ?? (isCoordinator ? SYSTEM_PANE_KEY
      : selected ? this.agentTree.agentKey(selected) : recipient ? localDenialsKey(recipient) : null);
    const selectionChanged = newKey !== this.currentAgentKey;

    // setMode synchronously binds loaded denials to the current selection.
    // Drop old content first so it cannot prune another session’s selections.
    if (selectionChanged) {
      this.rightPane.denials.clear();
      this.rightPane.resetTailLogs();
      this.rightPane.promptContent = null;
      this.rightPane.denialsContent = null;
      this.rightPane.denialsCounts = null;
      this.rightPane.denialsPolicy = REMOTE_DENIALS_POLICY;
      this.rightPane.denialsError = null;
      this.rightPane.loadedDenialsLog = null;
      this.rightPane.denialsLoading = false;
      this.rightPane.diffContent = null;
      this.rightPane.diffLoading = false;
      this.rightPane.statusContent = null;
      this.rightPane.statusLoading = false;
      this.rightPane.scrollOffset = 0;
      this.rightPane.questionsSelectedIndex = 0;
    }

    // Keep a coordinator's chosen pane across watcher ticks. Enter each repo
    // on REPO, and keep the agent's previous mode separate from either cycle.
    const currentMode = this.rightPane.mode;
    if ((repo || isCoordinator) && !previousRepo && !wasCoordinator) {
      this.savedModeIndex = currentMode === "SCHEDULED MESSAGES" ? DEFAULT_MODE_INDEX : this.modeIndex;
    }
    if (isCoordinator && !wasCoordinator) {
      jumpToMode(this, "AGENT LOG");
    } else if (repo && currentMode !== "TREE" &&
      (repo.repoPath !== previousRepo?.repoPath || !this.rightPane.repoCoordinatorAgent || !previousRepoCoordinator)) {
      jumpToMode(this, "REPO");
    } else if (!repo && !isCoordinator && !peerCoordinator && !enteredFromTree && currentMode !== "TREE"
      && (wasCoordinator || previousRepoCoordinator || currentMode === "REPO")) {
      // Fall back to AGENT LOG if saved mode would be empty (ERRORS/QUESTIONS with no content)
      const savedMode = PANE_MODES[this.savedModeIndex]!;
      const wouldSkip =
        (savedMode === "ERRORS" && this.rightPane.errors.length === 0 && this.rightPane.orphanedTmuxSessions.length === 0) ||
        (savedMode === "QUESTIONS" && this.rightPane.questions.length === 0);
      jumpToMode(this, wouldSkip ? "AGENT LOG" : savedMode);
    } else if (currentMode === "SCHEDULED MESSAGES" && !recipient && !isCoordinator) {
      jumpToMode(this, "AGENT LOG");
    }

    this.syncRepoCoordinatorFocus();
    // Switch repo coordinator input field agent. Its draft is keyed by full id
    // (SPEC §17.1): a per-repo coordinator's id comes from its folder's name
    // (getCoordinatorAgentId), so two repos whose folder names give one id
    // have coordinators with one id.
    const repoCoordinator = this.rightPane.repoCoordinatorAgent;
    this.repoCoordinatorInputField.switchAgent(
      repoCoordinator ? this.agentTree.agentKey(repoCoordinator) : null
    );

    // Determine the effective key for change detection: the agent's fully
    // qualified id, so the same bare id in another repo is a change too.
    if (selectionChanged) {
      this.currentAgentKey = newKey;
      this.setTerminalTitle(isCoordinator ? "ib: coordinator" : (selected ? `ib: ${selected.id}` : "ib"));
      this.tmuxPane.resetForAgent();
      // Drafts are kept per agent, by full id.
      this.inputField.switchAgent(repoCoordinator ? null : newKey);
      this.coordinatorInputField.switchAgent(isCoordinator ? SYSTEM_PANE_KEY : null);
      if (this.rightPane.filteredQuestions.length === 0) {
        this.setQuestionsFocused(false);
      }
      if (selected) loadAgentLog(this, selected);
      if (recipient && newKey) loadAgentPrompt(this, recipient, newKey);

      // "Git Status" stoplight (§11.4): drop the previous agent's answer so the
      // light goes grey (unknown) rather than showing a stale colour for the
      // new selection, then probe the new agent's worktree right away instead
      // of waiting up to one gitStatusTimer tick.
      this.infoPanel.gitCleanliness = null;
      this.infoPanel.gitHead = null;
      this.infoPanel.gitCommitCount = null;
      // A remote agent's lights the same way: grey until its first probe answers (syncRemotePane).
      this.infoPanel.remoteProbe = null;
      void this.refreshGitStatus();

      // Client detection: clear previous timer, check new agent
      if (this.clientCheckTimer) {
        clearInterval(this.clientCheckTimer);
        this.clientCheckTimer = null;
      }
      if (remote?.kind === "remote-agent" && newKey !== null) {
        this.checkRemoteClientAttached(remote, newKey);
      } else if (selected?.meta.tmux_session) {
        this.checkClientAttached(selected);
        // No resize on selection: the agent's tmux window stays pinned to
        // PINNED_TMUX_WIDTH regardless of which agent is selected or how wide the
        // middle pane is. The center pane reflows the captured logical lines to
        // its display width via WordWrapCache, so selection never repaints the
        // TUI at a new width.
      }
    }

    // On a remote row outside its QUESTIONS no questions list shows, so j/k
    // must move the tree, never a hidden QUESTIONS cursor.
    if (remote && !this.remoteQuestionsVisible) this.setQuestionsFocused(false);

    this.rightPane.updateContent();
    triggerAsyncLoadIfNeeded(this);
    this.tmuxPoller.setAgent(isCoordinator ? null : (selected?.meta.tmux_session ?? null));
    // Selection (and the REPO-mode auto-switch above) may have changed which
    // coordinator pane is visible — pause/resume those pollers accordingly so
    // we don't spawn `tmux capture-pane` for off-screen panes.
    this.updatePaneVisibility();
  }

  /**
   * §17.3a `teamSend` ctx field — bound to the dashboard's `this.repos`. This
   * is the function the `s`-send team-target branch in agent-actions calls; we
   * wrap `ibTeamSend` so handlers don't need a repos handle of their own. Use
   * an arrow property so `this` is preserved when invoked through the ctx.
   */
  teamSend = (
    teamName: string,
    members: Agent[],
    message: string,
    opts: StagedTeamSendOptions | undefined,
  ): Promise<TeamSendResult> => {
    // Forward the send-time staging + retry opts (stageAttachments /
    // skipRecipientIds / attachmentBaseDir) through to the team fan-out.
    return ibTeamSend(teamName, members, message, opts, this.repos);
  };

  /**
   * §17.1 Phase 2: ctx setters bound to the dashboard. Arrow properties so
   * `this` is preserved when invoked through the ctx. They write to the
   * dashboard's `activeSelectionSource` / `sidebarMode` fields and are used
   * by the `@`-fuzzy jump and `g`-go-to-question-agent handlers (which need
   * to force the Agents tree into the active-selection role + visible — the
   * Favorites tab already shows the Agents tree, so it is kept). The
   * `1`/`2`/`3` keys also write `sidebarMode` through `setSidebarMode`.
   */
  setActiveSelectionSource = (source: SelectionSource): void => {
    this.activeSelectionSource = source;
  };

  setSidebarMode = (mode: SidebarMode): void => {
    this.sidebarMode = mode;
    // §17.1 Phase 3: keep the FocusManager's sidebarMode in sync so Tab
    // cycling picks the correct order. Every writer goes through this setter:
    // the `1`/`2`/`3` keys, the `@`-fuzzy jump and `g`-go-to-question-agent.
    this.focusManager.sidebarMode = mode;
    // The Favorites tab is a view of the Agents tree. Flip the filter here
    // (not at render time) so j/k right after the key press already walk the
    // filtered list; setFavoritesOnly re-resolves the selection.
    this.agentTree.setFavoritesOnly(mode === "favorites");
  };

  /**
   * §17.1 Phase 2 mirror — visual continuity across a sidebar toggle.
   *
   * When the user switches `sidebarMode` (`1`/`2`/`3`), the global selection
   * (`activeSelectionSource`) is preserved unchanged. To keep the user
   * oriented, we ALSO try to mirror the active agent into the newly visible
   * tree so it lights up the same row visually. The active selection itself
   * still lives in the original tree — this is a *visual* mirror, not a
   * source-of-truth change.
   *
   * Rules (per the user's Phase 2 spec, refined):
   *  - Active selection is an AGENT:
   *      * The ACTIVE tree already holds the canonical selection (j/k set it).
   *      * The INACTIVE tree: try to find the SAME agent and select it there
   *        too (so both trees light up the same row when possible). When the
   *        agent has no counterpart row (e.g. it's not a member of any team
   *        on the Teams side, or its row hasn't been built on the Agents side
   *        yet), `deselect()` the inactive tree so no stale highlight lingers.
   *      * Visually: BOTH trees highlight the same agent when it appears in
   *        both; only the active tree highlights when it appears in just one.
   *  - Active selection is a TEAM anchor: the Agents tree has no team-anchor
   *    row, so the inactive Agents tree is `deselect()`ed.
   *  - Active selection is a REPO HEADER or SYSTEM COORDINATOR: lives only in
   *    the Agents tree; the inactive Teams tree is `deselect()`ed.
   *  - Null active selection: deselect the inactive tree too.
   *
   * Called from BOTH the `1`/`2`/`3` sidebar-tab handlers AND the j/k/J/K
   * navigation handlers — every path that changes the effective selection
   * re-mirrors so the inactive tree never holds a stale pointer (which used
   * to be papered over by suppressing its highlight; now we keep the trees
   * actually in sync instead).
   */
  private mirrorSelectionToVisibleTree(): void {
    if (this.activeSelectionSource === "agents") {
      // Agents tree owns the active selection; mirror into the Teams tree.
      const sel = this.agentTree.selection;
      if (sel?.kind === "agent") {
        if (!this.teamsTree.selectMemberByKey(this.agentTree.agentKey(sel.agent))) {
          this.teamsTree.deselect();
        }
      } else {
        // Repo header, system coordinator, or null — no Teams counterpart.
        this.teamsTree.deselect();
      }
      return;
    }
    // activeSelectionSource === "teams" — Teams tree owns selection.
    const sel = this.teamsTree.selection;
    if (sel?.kind === "agent") {
      if (!this.agentTree.selectAgent(sel.agent)) {
        this.agentTree.deselect();
      }
    } else {
      // Team anchor or null — no Agents counterpart.
      this.agentTree.deselect();
    }
  }

  /**
   * The team-member row `x` opens the team-member picker for (§17.3): the
   * member row selected in the Teams tree, while the Teams tab is showing.
   *
   * When the Teams tree owns the selection, that row IS the selection. When
   * the Agents tree owns it, the row is only the mirror's highlight
   * (`selectMemberByKey`, by fully qualified id), which can be stale: the
   * Teams list is rebuilt asynchronously and a failed mirror leaves the old
   * row. So a mirrored row counts only when it is the very agent the Agents
   * tree has selected (same id AND repo). Otherwise this returns null and `x`
   * acts on the Agents-tree selection, as it did before the picker existed.
   */
  teamMemberRowForX(): { teamName: string; agent: Agent } | null {
    if (this.sidebarMode !== "teams") return null;
    const row = this.teamsTree.selectedMember;
    if (!row || this.activeSelectionSource === "teams") return row;
    const active = this.agentTree.selectedAgent;
    return active && active.id === row.agent.id && active.repoPath === row.agent.repoPath ? row : null;
  }

  /**
   * §17.2: rebuild the Teams tree from the team registry + the already-state-
   * detected agents passed to onUpdate (no second detect pass — the watcher
   * already ran it). listTeams() is async, so this is fire-and-forget; on
   * completion it sets the flat list and triggers a re-render.
   */
  private async refreshTeamsTree(agents: Agent[]): Promise<void> {
    try {
      const teams = await listTeams();
      const agentsById = new Map<string, Agent>();
      for (const a of agents) agentsById.set(a.id, a);
      const list = flattenTeamsTree(teams, agentsById);
      this.teamsTree.setFlatList(list);
      // Render only when the Teams tree can be on screen: the Teams tab is
      // visible, or the Teams tree owns the selection (the main area reads its
      // selection). Otherwise nothing visible changed — this runs after every
      // watcher update — and switching to the Teams tab renders the new list.
      if (this.sidebarMode === "teams" || this.activeSelectionSource === "teams") {
        this.tui?.requestRender();
      }
    } catch {
      // Best-effort: a teams-registry read failure must never break the dashboard
      // refresh loop. Leave the tree's last list in place.
    }
  }

  /**
   * §17.3c: async-fetch the Team record for a team-anchor selection and populate
   * `infoPanel.selectedTeam`. Fire-and-forget from syncSelectedAgent so the
   * sync path stays sync. If the team has vanished by the time the read lands,
   * clears the field — but only if the user is still on the same team anchor
   * (a fast-toggle race shouldn't blow away a freshly-selected team's metadata).
   */
  private async refreshSelectedTeamInfo(teamName: string): Promise<void> {
    let team: Team | null = null;
    try {
      team = await getTeam(teamName);
    } catch {
      // ignore — leave stale (or absent) team info untouched
      return;
    }
    // Race guard: if the user has navigated away from this team, do nothing.
    if (this.channelPane.teamName !== teamName) return;
    if (team) {
      // §17.2/§17.3c: show the LIVE (resolvable) member count, matching the
      // tree badge. team.members is the raw roster (which can include
      // not-yet-pruned dead ids); the teams-tree header row already carries the
      // live count via flattenTeamsTree, so reuse it. Fall back to the raw
      // count only if the team isn't in the tree (transient, between rebuilds).
      let liveCount = team.members.length;
      for (const row of this.teamsTree.flatList) {
        if (row.kind === "team-header" && row.teamName === teamName) {
          liveCount = row.memberCount;
          break;
        }
      }
      // This runs after every watcher update while a team is selected; skip
      // the render when the info panel would show the same values.
      const prev = this.infoPanel.selectedTeam;
      if (prev && prev.name === teamName && prev.createdEpoch === team.created_epoch &&
          prev.createdBy === team.created_by && prev.memberCount === liveCount) return;
      this.infoPanel.selectedTeam = {
        name: teamName,
        createdEpoch: team.created_epoch,
        createdBy: team.created_by,
        memberCount: liveCount,
      };
    } else {
      if (this.infoPanel.selectedTeam === null) return;
      this.infoPanel.selectedTeam = null;
    }
    this.tui?.requestRender();
  }

  /**
   * Refresh the channel pane's cached messages + user.name (§17.4). Driven off
   * `channelRefreshTimer` (and a one-shot on team-selection change) — NOT off
   * render(), which would create a load→requestRender→render loop. No-op when
   * no team is selected. Snapshots `teamName` at entry so a fast team-switch
   * during the await won't request a render that no longer matches the user's
   * selection (the channelPane.load itself also race-guards internally).
   */
  private async refreshChannel(): Promise<void> {
    const teamName = this.channelPane.teamName;
    if (!teamName) return;
    try {
      // Load chat + log in parallel — both feed the side-by-side Teams view.
      await Promise.all([
        this.channelPane.load(),
        this.teamLogPane.load(),
      ]);
    } catch {
      return;
    }
    if (this.channelPane.teamName !== teamName) return;
    this.tui?.requestRender();
  }

  /**
   * Refresh the info panel's "Git Status" stoplight for the SELECTED agent
   * (§11.4). Driven off `gitStatusTimer` and a one-shot on selection change —
   * NOT off render(). No-op when no agent is selected or a probe is already in
   * flight. Reads the effective selection from `infoPanel.agent` (set by
   * `syncSelectedAgent`, so a team-member selection works the same as an
   * Agents-tree one) and snapshots the id so a selection change during the
   * await discards the result instead of colouring the wrong agent's light.
   */
  private async refreshGitStatus(): Promise<void> {
    const agent = this.infoPanel.agent;
    if (!agent || this.gitStatusInFlight) return;
    this.gitStatusInFlight = true;
    let cleanliness: WorktreeCleanliness;
    let head: string | null;
    let commitCount: number | null;
    try {
      // Same parent rule as `ib status` / `ib diff`.
      ({ cleanliness, head, commits: commitCount } = await probeWorktreeGitStatus(agentWorktreePath(agent), agent));
    } finally {
      this.gitStatusInFlight = false;
    }
    // The same id in another repo has another worktree, so this is per agent.
    if (this.infoPanel.agent?.id !== agent.id ||
        agentWorktreePath(this.infoPanel.agent) !== agentWorktreePath(agent)) return;
    if (this.infoPanel.gitCleanliness === cleanliness && this.infoPanel.gitHead === head &&
        this.infoPanel.gitCommitCount === commitCount) return;
    this.infoPanel.gitCleanliness = cleanliness;
    this.infoPanel.gitHead = head;
    this.infoPanel.gitCommitCount = commitCount;
    this.tui?.requestRender();
  }

  /**
   * Show the merge base branch (§3.8) of the selected repo header, and its
   * hash (§8.11) once probed: never one repo's or branch's hash for another.
   */
  private syncRepoMergeBase(repoPath: string | null, branch: string): void {
    if (repoPath === this.mainHeadRepoPath && branch === this.infoPanel.repoMergeBase) return;
    this.mainHeadRepoPath = repoPath;
    this.infoPanel.repoMergeBase = branch;
    this.rightPane.repoMergeBase = branch;
    this.infoPanel.repoMainHead = null;
    this.rightPane.repoMainHead = null;
    void this.refreshRepoMainHead();
  }

  /**
   * Refresh the merge base hash of the selected repo header (§8.11), on
   * selection change and on each `gitStatusTimer` tick. A result for a repo or
   * branch no longer shown is dropped.
   */
  private async refreshRepoMainHead(): Promise<void> {
    const repoPath = this.mainHeadRepoPath;
    const branch = this.infoPanel.repoMergeBase;
    const probe = `${branch}:${repoPath}`;
    if (!repoPath || this.mainHeadInFlight === probe) return;
    this.mainHeadInFlight = probe;
    let head: string | null;
    try {
      head = await getBranchHead(repoPath, branch);
    } finally {
      if (this.mainHeadInFlight === probe) this.mainHeadInFlight = null;
    }
    if (this.mainHeadRepoPath !== repoPath || this.infoPanel.repoMergeBase !== branch || this.infoPanel.repoMainHead === head) return;
    this.infoPanel.repoMainHead = head;
    this.rightPane.repoMainHead = head;
    this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  /**
   * Check whether `session` has an attached client now, then every 3s while
   * it has one, for as long as `isCurrent()` says its row is still selected.
   * Each result for the current row goes to `onResult`. One timer
   * (clientCheckTimer) serves the selected row, local or remote.
   */
  private watchClientAttached(session: string, isCurrent: () => boolean, onResult: (attached: boolean) => void, untilDeselected = false) {
    const generation = ++this.clientWatchGeneration;
    const stop = () => {
      if (this.clientCheckTimer) {
        clearInterval(this.clientCheckTimer);
        this.clientCheckTimer = null;
      }
    };
    const start = () => {
      this.clientCheckTimer = setInterval(() => {
        if (!isCurrent()) {
          // Agent switched away, stop polling
          stop();
          return;
        }
        doCheck();
      }, this.clientCheckIntervalMs);
    };
    const doCheck = async () => {
      const attached = await hasAttachedClient(session);

      // Discard result if the agent changed while we were awaiting, or a later
      // watch (a new selection, or `C`) owns the timer now.
      if (generation !== this.clientWatchGeneration || !isCurrent()) return;

      if (attached && !this.clientCheckTimer) {
        // Start polling every 3s to detect disconnect
        start();
      } else if (!attached && this.clientCheckTimer && !untilDeselected) {
        // Client disconnected, stop polling
        stop();
      }

      onResult(attached);
    };

    // After `C`, poll from now on, attached or not, so the client is seen
    // when it attaches.
    if (untilDeselected) {
      stop();
      start();
    }
    doCheck();
  }

  /** Check if the selected agent's tmux session has an attached client, start/stop polling accordingly */
  private checkClientAttached(agent: Agent, untilDeselected = false) {
    // By fully qualified id: the same bare id in another repo is another agent.
    const agentKey = this.agentTree.agentKey(agent);
    const session = agent.meta.tmux_session;
    const isCurrent = () => {
      const current = this.agentTree.selectedAgent;
      return !!current && this.agentTree.agentKey(current) === agentKey;
    };

    this.watchClientAttached(session, isCurrent, (attached) => {
      const wasAttached = this._clientAttached.get(agentKey) ?? false;
      this._clientAttached.set(agentKey, attached);

      if (attached !== wasAttached) {
        this.tmuxPane.clientAttached = attached;
        if (attached) this.tmuxPane.captureView.cancelJump();
        // When an external client (e.g. Ghostty) DETACHES, re-pin the window to
        // PINNED_TMUX_WIDTH. openInGhostty attaches with `tmux set-option
        // window-size latest` (src/ghostty.ts), so tmux re-fit the window to the
        // client's terminal size while attached; on detach we must restore the
        // pin, otherwise the window would stay at the client's width and the
        // dashboard's reflow (which assumes a wide pinned window) would see a
        // too-narrow capture.
        if (wasAttached && !attached) {
          resizeTmuxWindow(session, PINNED_TMUX_WIDTH);
        }
        this.tui?.requestRender();
      }
    }, untilDeselected);
  }

  /**
   * The remote agent's counterpart (SPEC §20.5): while this machine's
   * `ib-remote-…` session for it (`C`) has an attached client, its pane
   * shows the local `[opened in terminal]` panel, since the remote window
   * keeps that client's size. That session is not an agent's, so it is not
   * re-pinned on detach.
   */
  private checkRemoteClientAttached(row: Extract<RemoteEntry, { kind: "remote-agent" }>, key: string, untilDeselected = false) {
    const session = remoteTerminalSessionFor({ peerId: row.peerId, repo: row.remote.repoRegistryName, agent: row.remote.id });
    if (session === null) return;
    this.watchClientAttached(session, () => this.currentAgentKey === key, (attached) => {
      // The pane may not have taken the new selection yet; it does before the next check.
      if (this.remotePane.terminalSession !== session || this.remotePane.clientAttached === attached) return;
      this.remotePane.clientAttached = attached;
      if (attached) this.remotePane.captureView.cancelJump();
      this.tui?.requestRender();
    }, untilDeselected);
  }

  /**
   * `C` opened the selected row's tmux session in a terminal (agentActions
   * handleOpenGhosttyTmux). Its client attaches after Ghostty starts, so poll
   * the attach state every 3 s while the row stays selected, attached or not:
   * a local or remote agent's pane then shows `[opened in terminal]` once the
   * client attaches, without the row being selected again. The system
   * coordinator's re-pin check runs even outside its TMUX view meanwhile. The
   * per-repo coordinator's `C` acts from its repo header in REPO mode, where its
   * check already runs.
   */
  watchOpenedTerminal(): void {
    const remote = this.remoteSelection;
    if (remote?.kind === "remote-agent") {
      this.checkRemoteClientAttached(remote, remoteAgentKey(remote), true);
      return;
    }
    if (this.agentTree.isSystemCoordinatorSelected) {
      this.systemCoordinatorTerminalOpened = true;
      this.updateCoordinatorClientCheck(this.systemCoordinatorClientChecked(), this.repoCoordinatorClientChecked());
      return;
    }
    const agent = this.agentTree.selectedAgent;
    if (agent?.meta.tmux_session) this.checkClientAttached(agent, true);
  }

  /** The info panel's latest registry write, settled or not. */
  private registryWrite: Promise<unknown> = Promise.resolve();

  /** Run an info panel field's registry write after the one before it: each rewrites the whole file, so two at once would lose one. */
  private saveRepoField(write: () => Promise<{ ok: boolean; message: string }>): Promise<{ ok: boolean; message: string }> {
    const result = this.registryWrite.then(write).catch((err: Error) => ({ ok: false, message: err.message }));
    this.registryWrite = result;
    return result;
  }

  /** Persist a new default-agent-type for the currently selected repo header. */
  private async persistDefaultAgentType(newType: string | null): Promise<void> {
    const repoPath = this.agentTree.selectedRepoPath;
    if (!repoPath) return;
    const repo = this.repos.find((r) => r.path === repoPath);
    if (!repo) return;
    const result = await this.saveRepoField(() => setRepoDefaultAgentType(repoPath, newType));
    if (!result.ok) {
      this.setNotice(result.message, "error");
      return;
    }
    if (newType && newType.trim()) {
      repo.defaultAgentType = newType.trim();
    } else {
      delete repo.defaultAgentType;
    }
    this.infoPanel.selectedRepoDefaultAgentType = repo.defaultAgentType;
    this.tui?.requestRender();
  }

  /** Persist the merge base branch of the repo at `repoPath`; the default is stored as no setting. */
  private async persistMergeBase(repoPath: string, branch: string): Promise<void> {
    const repo = this.repos.find((r) => r.path === repoPath);
    if (!repo) return;
    const saved = branch === DEFAULT_MERGE_BASE ? null : branch;
    const result = await this.saveRepoField(() => setRepoMergeBase(repoPath, saved));
    if (!result.ok) {
      this.setNotice(result.message, "error");
      return;
    }
    if (saved !== null) {
      repo.mergeBase = saved;
    } else {
      delete repo.mergeBase;
    }
    if (this.agentTree.selectedRepoPath === repoPath) this.syncRepoMergeBase(repoPath, branch);
    this.rightPane.updateContent();
    this.tui?.requestRender();
  }

  /** Space or Enter on the info panel's Merge Base field: pick one of the repo's branches. */
  private async openMergeBasePicker(): Promise<void> {
    const repoPath = this.agentTree.selectedRepoPath;
    if (!repoPath) return;
    const current = this.infoPanel.repoMergeBase;
    // Open before git answers, so the next keys go to the picker and not to the dashboard.
    const dialog: FuzzyDialog = {
      type: "fuzzy",
      prompt: "Merge base branch (loading…):",
      query: "",
      allItems: [],
      filteredIndices: [],
      filteredItems: [],
      selectedIndex: 0,
      onSelect: (index) => {
        this.closeDialog();
        void this.persistMergeBase(repoPath, dialog.allItems[index]!);
      },
    };
    this.showDialog(dialog);
    let branches: string[] = [];
    let problem = "No branches to choose from";
    try {
      branches = await listMergeBaseChoices(repoPath, cmd => gitStatusSpawnCtx.run(cmd));
    } catch (err) {
      problem = `Could not list branches: ${err instanceof Error ? err.message : String(err)}`;
    }
    // The user closed the picker meanwhile.
    if (this.dialog !== dialog) return;
    if (branches.length === 0) {
      this.closeDialog();
      this.setNotice(problem, "error");
      return;
    }
    dialog.prompt = "Merge base branch:";
    dialog.allItems = branches;
    refilterFuzzyDialog(dialog);
    if (dialog.query === "") dialog.selectedIndex = Math.max(0, branches.indexOf(current));
    this.tui?.requestRender();
  }

  /** Save notes for a repo to the registry and update the in-memory copy. */
  private async persistNotes(repoPath: string, notes: string): Promise<void> {
    const repo = this.repos.find((r) => r.path === repoPath);
    if (!repo) return;
    const result = await this.saveRepoField(() => setRepoNotes(repoPath, notes));
    if (!result.ok) {
      this.setNotice(result.message, "error");
      return;
    }
    if (this.notesEditorRepoPath === repoPath) this.notesEditorOriginal = notes;
    if (notes.length > 0) {
      repo.notes = notes;
    } else {
      delete repo.notes;
    }
  }

  /**
   * If the notes editor's text differs from its original snapshot, persist
   * the change. Updates the snapshot so subsequent blurs are no-ops.
   */
  private commitNotesIfChanged(): void {
    if (!this.notesEditorRepoPath) return;
    const current = this.infoPanel.notesEditor.getText();
    if (current === this.notesEditorOriginal) return;
    const repoPath = this.notesEditorRepoPath;
    void this.persistNotes(repoPath, current);
  }

  /** Revert notes editor to its original value (used by Escape inside notes). */
  private revertNotes(): void {
    this.infoPanel.notesEditor.setText(this.notesEditorOriginal);
  }

  /** Cycle the info-panel Default Agent Type field to the next available type. */
  private handleInfoCycleAgentType(): void {
    const next = this.infoPanel.computeNextAgentType();
    if (next === null) {
      this.setNotice("No agent types available", "error");
      return;
    }
    void this.persistDefaultAgentType(next);
  }

  /** Clear the info-panel Default Agent Type field back to '(default)'. */
  private handleInfoClearAgentType(): void {
    void this.persistDefaultAgentType(null);
  }

  // --- Input handling ---

  handleInput(data: string): void {
    // Text editors and shortcuts should receive the same printable characters
    // whether the terminal sends them literally or as modified key sequences.
    if (data.startsWith("\x1b[")) {
      if (matchesKey(data, Key.shift(";"))) data = ":";
      else if (matchesKey(data, Key.shift("l"))) data = "L";
    }
    // Dialog input takes priority
    if (this._dialog && handleDialogInput(this, data)) return;

    if (this.scheduledMessagesFocused && !this.terminalTooSmall) {
      if (this.rightPane.scheduled.handleInput(this, data)) return;
      if (matchesKey(data, Key.escape)) {
        this.focusManager.setFocus(this.visibleNavigationTree);
        this.tui?.requestRender();
        return;
      }
    }

    const incoming = this.incomingTransfers;
    if (incoming.length && matchesKey(data, Key.ctrl("t"))) {
      this.selectNextReceipt();
      return;
    }
    if (incoming.some(row => row.id === this.selectedReceipt) && matchesKey(data, Key.escape)) {
      this.peerService?.cancelReceipt?.(this.selectedReceipt!);
      this.selectedReceipt = undefined;
      return;
    }
    this.selectedReceipt = undefined;
    if (matchesKey(data, Key.escape)) {
      const send = this.escapeSend();
      if (send) {
        // A written request cannot be cancelled: aborting it would only leave its outcome unknown.
        if (send.sent) this.setNotice(`Cannot cancel: waiting for ${send.peerName} to confirm`, "info");
        else send.controller.abort(new Error("Send cancelled"));
        return;
      }
      const fanOut = this.escapeFanOut();
      if (fanOut) {
        // Its written requests run to their outcome; only the unwritten remainder stops.
        if (fanOut.cancellable) fanOut.cancel();
        else this.setNotice(`Cannot cancel: waiting for ${fanOut.waitingFor} to confirm`, "info");
        this.tui?.requestRender();
        return;
      }
    }

    // In a view that cannot show the focused panel's editor, the panel has only
    // its pane stop (§13.4). Drop an input/send sub-focus left from before the
    // view changed (`p` from [Send] to the coordinator's DASHBOARD, `d` to
    // DIFF), so going back to that view never finds the hidden draft armed.
    // The draft itself is kept.
    if (this.focusManager.subFocus !== "pane" && !this.editorInView(this.focusManager.current())) {
      this.focusManager.setSubFocus("pane");
    }

    // When active-agent panel is focused, use three-level sub-focus: pane → input → send.
    // In 'pane' sub-focus, dashboard shortcuts work normally. In 'input', the input field
    // captures all input. In 'send', Enter submits and other keys fall through. (SPEC §13.4)
    if (this.focusManager.current() === "active-agent" && this.hasSubFocusEditor("active-agent")) {
      const sf = this.focusManager.subFocus;

      // Tab navigation through sub-focus states
      if (data === "\t" || matchesKey(data, Key.tab)) {
        if (sf === "pane") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("send"); }
        else { this.movePanelFocus(1); } // send → next panel
        this.tui?.requestRender();
        return;
      }
      if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab"))) {
        if (sf === "send") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("pane"); }
        else { this.movePanelFocus(-1); } // pane → prev panel
        this.tui?.requestRender();
        return;
      }

      // Input sub-focus: capture everything
      if (sf === "input") {
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          // Discard any in-progress chunked paste so its prefix can't leak
          // into the next input context.
          cancelPaste();
          this.inputField.clear();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        this.inputField.handleInput(data);
        this.tui?.requestRender();
        return;
      }

      // Send sub-focus: Enter submits
      if (sf === "send") {
        if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
          if (this.inputField.getText().trim()) {
            this.focusManager.setSubFocus("pane");
            // Acceptance-gated: submit() keeps the draft on screen until the send
            // is accepted (so a staged-attachment failure preserves it for
            // correction) and guards a duplicate submit while one is in flight.
            // The draft is cleared only on acceptance — never before the send.
            this.inputField.submit();
          }
          this.tui?.requestRender();
          return;
        }
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        // Fall through to normal dashboard handling (resize, scroll, etc.)
      }

      // Pane sub-focus and Send sub-focus: fall through to normal dashboard key handling
    }

    // Editor keystrokes above are consumed as text. Every action, including the
    // fallthrough from Send sub-focus, must still pass the remote-row guard.
    // The key resolves once, here: the guard checks the very action the
    // dispatch at the end runs (the editors in between only consume keys).
    const action = resolveKeyAction(this, data);
    if (this.refuseAction(action)) return;

    // The coordinator editor belongs only to the effective local coordinator selection.
    if (this.focusManager.current() === "coordinator" && this.hasSubFocusEditor("coordinator")) {
      const sf = this.focusManager.subFocus;

      // Tab navigation through sub-focus states
      if (data === "\t" || matchesKey(data, Key.tab)) {
        if (sf === "pane") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("send"); }
        else { this.movePanelFocus(1); } // send → next panel
        this.tui?.requestRender();
        return;
      }
      if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab"))) {
        if (sf === "send") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("pane"); }
        else { this.movePanelFocus(-1); } // pane → prev panel
        this.tui?.requestRender();
        return;
      }

      // Input sub-focus: capture everything
      if (sf === "input") {
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.coordinatorInputField.clear();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        this.coordinatorInputField.handleInput(data);
        this.tui?.requestRender();
        return;
      }

      // Send sub-focus: Enter submits. The GLOBAL @system coordinator is
      // deliberately excluded from send-time attachment staging (Adam's rule:
      // auto-copy only for human submissions to repository agents), so this path
      // keeps the legacy clear-then-submit flow rather than the acceptance-gated
      // submit() used by the agent and repo-coordinator chat boxes above.
      if (sf === "send") {
        if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
          const text = this.coordinatorInputField.getText();
          if (text.trim()) {
            this.coordinatorInputField.clear();
            this.focusManager.setSubFocus("pane");
            this.coordinatorInputField.onSubmit?.(text);
          }
          this.tui?.requestRender();
          return;
        }
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        // Fall through to normal dashboard handling
      }

      // Pane sub-focus and Send sub-focus: fall through to normal dashboard key handling
    }

    // When repo-coordinator panel is focused, use same three-level sub-focus as coordinator.
    // Only active when in REPO mode with a coordinator agent.
    if (this.focusManager.current() === "repo-coordinator" && this.hasSubFocusEditor("repo-coordinator")) {
      const sf = this.focusManager.subFocus;

      // Tab navigation through sub-focus states
      if (data === "\t" || matchesKey(data, Key.tab)) {
        if (sf === "pane") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("send"); }
        else { this.movePanelFocus(1); } // send → next panel
        this.tui?.requestRender();
        return;
      }
      if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab"))) {
        if (sf === "send") { this.focusManager.setSubFocus("input"); }
        else if (sf === "input") { this.focusManager.setSubFocus("pane"); }
        else { this.movePanelFocus(-1); } // pane → prev panel
        this.tui?.requestRender();
        return;
      }

      // Input sub-focus: capture everything
      if (sf === "input") {
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.repoCoordinatorInputField.clear();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        this.repoCoordinatorInputField.handleInput(data);
        this.tui?.requestRender();
        return;
      }

      // Send sub-focus: Enter submits
      if (sf === "send") {
        if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
          if (this.repoCoordinatorInputField.getText().trim()) {
            this.focusManager.setSubFocus("pane");
            // Acceptance-gated like the agent chat box: the draft survives a
            // failed staged send and clears only once the send is accepted.
            this.repoCoordinatorInputField.submit();
          }
          this.tui?.requestRender();
          return;
        }
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.focusManager.setSubFocus("pane");
          this.tui?.requestRender();
          return;
        }
        // Fall through to normal dashboard handling
      }

      // Pane sub-focus and Send sub-focus: fall through to normal dashboard key handling
    }

    // Info panel: when a repo header is selected, Tab cycles between
    // sub-fields (default-type → merge-base → notes → next panel). Shift-Tab cycles back.
    // When the notes sub-field is leaving focus, save any edits.
    if (
      this.focusManager.current() === "info"
      && this.agentTree.selectedRepoHeader != null
    ) {
      if (data === "\t" || matchesKey(data, Key.tab)) {
        if (this.infoPanel.subField !== "notes") {
          this.infoPanel.subField = this.infoPanel.subField === "default-type" ? "merge-base" : "notes";
          this.tui?.requestRender();
          return;
        }
        // notes → leave panel: save then cycle to next panel
        this.commitNotesIfChanged();
        this.infoPanel.subField = "default-type";
        this.movePanelFocus(1);
        this.tui?.requestRender();
        return;
      }
      if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab"))) {
        if (this.infoPanel.subField === "notes") {
          this.commitNotesIfChanged();
          this.infoPanel.subField = "merge-base";
          this.tui?.requestRender();
          return;
        }
        if (this.infoPanel.subField === "merge-base") {
          this.infoPanel.subField = "default-type";
          this.tui?.requestRender();
          return;
        }
        // default-type → leave panel backwards
        this.movePanelFocus(-1);
        this.tui?.requestRender();
        return;
      }
    }

    // Tab / Shift-Tab past the sub-focus editors cycle focus between panels:
    // the table's focus-next / focus-prev, dispatched below. The notes editor
    // never sees them: the info-panel Tab handling above takes them first.

    // Info panel: Default Agent Type cycle/clear, or Merge Base choose/reset,
    // when the row is the focused sub-field. selectedRepoHeader != null implies neither agent nor
    // system-coordinator is selected (discriminated union in agent-tree).
    if (
      this.focusManager.current() === "info"
      && this.agentTree.selectedRepoHeader != null
    ) {
      // Notes sub-field: Escape reverts to the last saved notes,
      // any other key is routed to the multi-line editor.
      if (this.infoPanel.subField === "notes") {
        if (matchesKey(data, Key.escape) || data === "\x1b") {
          cancelPaste();
          this.revertNotes();
          this.infoPanel.subField = "default-type";
          this.tui?.requestRender();
          return;
        }
        if (this.infoPanel.notesEditor.handleInput(data)) {
          this.tui?.requestRender();
          return;
        }
        // Editor didn't consume — fall through to normal dashboard handling.
      } else if (this.infoPanel.subField === "merge-base") {
        if (data === " " || matchesKey(data, Key.enter)) {
          void this.openMergeBasePicker();
          return;
        }
        if (matchesKey(data, Key.backspace) || data === "\x7f" || matchesKey(data, Key.delete)) {
          const repoPath = this.agentTree.selectedRepoPath;
          if (repoPath) void this.persistMergeBase(repoPath, DEFAULT_MERGE_BASE);
          return;
        }
      } else {
        if (data === " ") {
          this.handleInfoCycleAgentType();
          return;
        }
        if (matchesKey(data, Key.backspace) || data === "\x7f" || matchesKey(data, Key.delete)) {
          this.handleInfoClearAgentType();
          return;
        }
      }
    }

    // Every other key runs the action it resolved to above (action-table.ts).
    // It runs after the editors, so digits typed into repo notes reach the
    // notes editor before `1` / `2` / `3` switch the sidebar tab.
    action?.run(this);
  }

  // --- Key actions: the bodies the action table (action-table.ts) runs ---

  /**
   * `1` / `2` / `3` (§17.1, Phase 3 three-axis model): switch the sidebar tab
   * (`sidebarMode`: Agents / Teams / Favorites). They do NOT change the GLOBAL
   * selection (`activeSelectionSource`, set by j/k navigation). Focus moves
   * only when the current focus target would not exist in the new cycle:
   * entering teams moves `agent-tree` and `repo-coordinator` (agents-only) to
   * `teams-tree`; entering agents or favorites (both use the agents cycle)
   * moves `teams-tree` to `agent-tree`. Other targets (`info` /
   * `active-agent` / `right-pane`) are present in BOTH orders, so focus stays
   * where it is. We also mirror the active selection into the newly-visible
   * tree (visual only — `activeSelectionSource` is unchanged) and re-run
   * selection sync so the info / main / right panes update immediately
   * instead of waiting a tmux-poll tick.
   */
  switchSidebarTab(tabMode: SidebarMode): void {
    this.setSidebarMode(tabMode);
    const focus = this.focusManager.current();
    if (focus === "agent-tree" || focus === "teams-tree" || (focus === "repo-coordinator" && tabMode === "teams")) {
      this.focusManager.setFocus(this.visibleNavigationTree);
    }
    // syncSelectedAgent() runs the inactive-tree mirror at its top.
    this.syncSelectedAgent();
    this.tui?.requestRender();
  }

  /**
   * Navigation. §17.1 (Phase 2 three-axis model): j/k and shift+j/k navigate
   * whichever tree is currently VISIBLE in the sidebar (`sidebarMode`; the
   * Favorites tab shows the Agents tree). After any navigation, the
   * navigated tree becomes the active selection source — the user just
   * declared what they are selecting by moving the cursor in this tree.
   * QUESTIONS-mode j/k retains its agent-tree-only special case in
   * navigateRow and does NOT touch activeSelectionSource (it's a right-pane
   * question selector, not a sidebar-tree navigation).
   *
   * `J` / `K`: the next or previous repo (team anchor in the Teams tree).
   */
  navigateRepo(delta: 1 | -1): void {
    const navigatesTeams = this.visibleNavigationTree === "teams-tree";
    if (navigatesTeams) {
      this.teamsTree.navigateAnchor(delta);
    } else {
      this.agentTree.moveToRepo(delta);
    }
    this.activeSelectionSource = navigatesTeams ? "teams" : "agents";
    this.syncSelectedAgent();
    this.tui?.requestRender();
  }

  /** `j` / `k` and the arrows: the next or previous row, or question in QUESTIONS (see navigateRepo). */
  navigateRow(delta: 1 | -1): void {
    if (this.rightPane.mode === "QUESTIONS" && this._questionsFocused && this.rightPane.filteredQuestions.length > 0) {
      this.rightPane.questionsSelectedIndex = delta > 0
        ? Math.min(this.rightPane.filteredQuestions.length - 1, this.rightPane.questionsSelectedIndex + 1)
        : Math.max(0, this.rightPane.questionsSelectedIndex - 1);
      this.rightPane.updateContent();
      this.tui?.requestRender();
      return;
    }
    // Also while the list is loading or empty: j must not leave the agent the user is waiting on.
    if (this.denialsFocused) {
      this.rightPane.moveDenialCursor(delta);
      this.tui?.requestRender();
      return;
    }
    const navigatesTeams = this.visibleNavigationTree === "teams-tree";
    if (navigatesTeams) {
      this.teamsTree.navigate(delta);
    } else {
      this.agentTree.moveSelection(delta);
    }
    this.activeSelectionSource = navigatesTeams ? "teams" : "agents";
    this.syncSelectedAgent();
    this.tui?.requestRender();
  }

  /** Tab / Shift-Tab: cycle focus between panels (the sub-focus editors in handleInput take it first). */
  cycleFocus(delta: 1 | -1): void {
    this.movePanelFocus(delta);
    this.tui?.requestRender();
  }

  /**
   * Move focus to the next (+1) or previous (-1) panel. Tab walks a panel with
   * an editor pane → input → [Send] → next panel, so Shift-Tab into such a panel
   * lands on its last stop, [Send], and retraces that path exactly (§13.4).
   * Never under the too-small warning, which hides every editor: Enter must
   * not submit a draft the user cannot see. That check stays out of
   * hasSubFocusEditor, so typing on through a resize still fills the draft
   * instead of firing dashboard shortcuts.
   */
  private movePanelFocus(delta: 1 | -1): void {
    this.focusManager.cycle(delta);
    if (delta === -1 && !this.terminalTooSmall && this.hasSubFocusEditor(this.focusManager.current())) {
      this.focusManager.setSubFocus("send");
    }
  }

  /**
   * Whether `target`'s pane → input → [Send] sub-focus editor (§13.4) takes
   * keys: the current view can show it (editorInView) and, for the system
   * coordinator, its session has polled. handleInput routes keys to an editor
   * only while this holds, and movePanelFocus enters a panel backward at
   * [Send] only then.
   */
  private hasSubFocusEditor(target: FocusTarget): boolean {
    return this.editorInView(target) && (target !== "coordinator" || this.coordinatorPane.hasPolled);
  }

  /**
   * Whether the current view can show `target`'s input field and it accepts
   * text. (The coordinators draw their field only past pane sub-focus; the
   * view still counts as showing it.) Mirrors render(): a local agent's field
   * is hidden in TREE, in the full-width modes and under a team channel; a
   * peer agent's in TREE and its full-width modes; the system coordinator's
   * outside its TMUX view; the repo coordinator's outside REPO. In such a view
   * handleInput drops a leftover input/send sub-focus to pane, so returning
   * finds no hidden draft armed. A not-yet-polled coordinator session is not
   * a view change: `/restart` resets it while the field stays on screen, and
   * the user stays in the input.
   */
  private editorInView(target: FocusTarget): boolean {
    switch (target) {
      case "active-agent":
        if (this.teamChannelVisible || this.expandedAgentsTreeVisible) return false;
        if (this.remoteSelection) return !!remoteMessageTarget(this.remoteSelection) && !this.remoteFullWidthVisible;
        return !!this.agentTree.selectedAgent && !FULL_WIDTH_MODES.has(this.rightPane.mode);
      case "coordinator":
        return this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected
          && this.coordinatorViewMode === "TMUX";
      case "repo-coordinator":
        return this.rightPane.mode === "REPO" && !!this.rightPane.repoCoordinatorAgent;
      default:
        return false;
    }
  }

  /** DENIALS is on screen and focused: j/k move in its list, Space selects and Enter confirms. */
  get denialsFocused(): boolean {
    const pane = this.rightPane;
    return pane.mode === "DENIALS" && this.rightPaneVisible && pane.hasDenialsTarget
      && this.focus === (pane.systemCoordinatorSelected ? "coordinator" : "right-pane");
  }

  /** `J` / `K` in a focused DENIALS: its last or first row. */
  jumpDenials(end: "last" | "first"): void {
    this.rightPane.moveDenialCursor(end === "last" ? Infinity : -Infinity);
    this.tui?.requestRender();
  }

  private get scheduledMessagesFocused(): boolean {
    if (this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected) {
      return this.coordinatorViewMode === "SCHEDULED MESSAGES" && this.focus === "coordinator";
    }
    return this.rightPane.mode === "SCHEDULED MESSAGES" && this.focus === "right-pane" && !this.teamChannelVisible && !this.remoteSelection;
  }

  /**
   * `p` / `n` and ←/→: cycle the right pane, or the system coordinator's view.
   * Suppressed entirely when a team is the GLOBAL selection
   * (`activeSelectionSource === "teams"` + a team in channelPane) — the team
   * view fixes the right pane to the team log, and cycling here would silently
   * mutate the underlying right-pane mode that re-appears when the active
   * selection returns to an agent. Phase 2 (§17.1): keyed on the active
   * source, not on sidebar visibility.
   */
  cyclePane(delta: 1 | -1): void {
    if (this.activeSelectionSource === "teams" && this.channelPane.teamName !== null) {
      // no-op in teams view
    } else if (this.rightPane.systemCoordinatorSelected || this.rightPane.repoCoordinatorAgent) {
      const pane = this.rightPane;
      const system = pane.systemCoordinatorSelected;
      const current = system ? this.coordinatorViewMode : pane.mode;
      const next = nextPane(pane, system ? SYSTEM_VIEWS : REPO_VIEWS, current, delta);
      if (next === "TMUX" || next === "DASHBOARD") {
        this.coordinatorViewMode = next;
        // Disarm any list actions while the dedicated view covers the pane.
        jumpToMode(this, "AGENT LOG");
        this.updatePaneVisibility();
      } else {
        this.jumpToMode(next);
      }
    } else {
      this.cyclePaneMode(delta);
      if (this.rightPane.mode === "SCHEDULED MESSAGES") this.focusManager.setFocus("right-pane");
    }
    this.tui?.requestRender();
  }

  /** `[` / `]`: width resize, focus-aware (SPEC §13.3.1). `]` is +1. */
  resizeWidth(direction: 1 | -1): void {
    const delta = direction * LEFT_WIDTH_STEP;
    const focus = this.focusManager.current();
    if (focus === "agent-tree" || focus === "teams-tree" || focus === "info" || focus === "coordinator") {
      // Sidebar panel focused: adjust sidebar width.
      // teams-tree shares the sidebar region with agent-tree (§17.3), so width
      // changes apply to the sidebar exactly as they do when agent-tree is focused.
      this.sidebarWidth = clampSidebarWidth(this.sidebarWidth + delta);
      // No tmux resize on sidebar-width change: both the system coordinator and
      // per-repo coordinator windows stay pinned to PINNED_TMUX_WIDTH. Their
      // panes reflow to the new mainWidth at display time via WordWrapCache, so
      // resizing the sidebar never repaints a coordinator TUI at a new width.
      this.tui?.requestRender();

    } else if (focus === "right-pane") {
      // Right pane focused: ] grows right (shrinks middle) = negative delta to handleResizeLeft
      agentActions.handleResizeLeft(this, -delta);
    } else {
      // active-agent: ] grows middle (shrinks right) = positive delta
      agentActions.handleResizeLeft(this, delta);
    }
    this.persistLayout();
  }

  /** What `{` / `}` resize in the current focus: the focused sidebar panel, the repo coordinator's part of REPO, or nothing. */
  get heightResizeTarget(): "sidebar" | "repo-coordinator" | null {
    const focus = this.focusManager.current();
    if (focus === "agent-tree" || focus === "teams-tree" || focus === "info") return "sidebar";
    return (focus === "right-pane" || focus === "repo-coordinator") && this.rightPane.mode === "REPO" && this.rightPane.repoCoordinatorAgent
      ? "repo-coordinator" : null;
  }

  /** `{` / `}`: height resize of heightResizeTarget (SPEC §13.3.1). `}` is +1. */
  resizeHeight(delta: 1 | -1): void {
    const focus = this.focusManager.current();
    const target = this.heightResizeTarget;
    if (target === "sidebar") {
      // `}` grows the focused panel by one row taken from the other, `{`
      // gives one back. teams-tree shares the sidebar tree region (and
      // heightOffsets.tree) with agent-tree (§17.3).
      const treeDelta = focus === "info" ? -delta : delta;
      // Guards and the stored result use the clamped copy the render lays
      // out from, so a keypress always moves the rendered height, and a key
      // the guard stops leaves the stored offsets alone.
      const { base, offsets } = this.sidebar.clampedHeights(this.sidebarMode);
      // §7.7 guard: the donor (info when the tree grows, else the tree) must stay ≥ 1.
      const donorHeight = treeDelta > 0 ? base.infoHeight + offsets.info : base.treeHeight + offsets.tree;
      if (donorHeight > 1) {
        this.sidebar.heightOffsets = { ...offsets, tree: offsets.tree + treeDelta, info: offsets.info - treeDelta };
      }
      this.tui?.requestRender();
    }
    else if (target === "repo-coordinator") {
      // Resize repo coordinator split: } grows coordinator, { shrinks it.
      // computeRepoCoordinatorSplit() normalizes the offset in-place to the clamped value (BUG-10),
      // so no separate revert check is needed — the render path enforces valid bounds.
      this.rightPane.repoCoordinatorHeightOffset += delta;
      this.rightPane.computeRepoCoordinatorSplit();
      this.tui?.requestRender();
    }
    this.persistLayout();
  }

  /** `V`: cycle the repo filter: all → non-empty → running-only → all. */
  cycleRepoFilter(): void {
    const next = nextRepoFilter(this.agentTree.repoFilter);
    this.agentTree.setRepoFilter(next);
    const notice =
      next === "all" ? "Showing all repos"
      : next === "non-empty" ? "Hiding empty repos"
      : "Hiding stopped agents";
    this.setNotice(notice, "info");
    this.tui?.requestRender();
  }

  /** `H`: re-check repo health. */
  recheckHealth(): void {
    this.setNotice("Re-checking repo health...", "info");
    this.watcher?.recheckHealth();
  }

  /**
   * The repo header `.` pins: the EFFECTIVE selection's (`activeSelectionSource`)
   * local or remote-only header, or null. The Teams tree has no headers.
   */
  get pinTarget() {
    const selection = this.activeSelectionSource === "teams"
      ? this.teamsTree.selection
      : this.agentTree.selection;
    const sel = selection?.kind === "remote" ? selection.entry : selection;
    return sel?.kind === "repo-header" || sel?.kind === "remote-repo-header" ? sel : null;
  }

  /** `.` on a repo header: toggle its pin (pinned repos stay visible under V). */
  togglePin(): void {
    const sel = this.pinTarget;
    if (!sel) return;
    const nowPinned = sel.kind === "repo-header"
      ? this.agentTree.togglePinnedRepo(sel.repoPath)
      : this.agentTree.togglePinnedRemoteRepo(sel.repoRegistryName);
    this.setNotice(nowPinned ? `Pinned ${sel.repoName}` : `Unpinned ${sel.repoName}`, "info");
    // Persist the pin change so it survives an `ib watch` restart.
    this.persistLayout();
    this.tui?.requestRender();
  }

  /**
   * `.` on an agent: toggle it as a favorite (★, Favorites tab). Acts on the
   * EFFECTIVE selection (`activeSelectionSource`), so a team member selected
   * in the Teams tree is favorited too.
   */
  toggleFavorite(): void {
    const team = this.activeSelectionSource === "teams" ? this.teamsTree.selection : null;
    const handle = this.activeSelectionSource === "teams"
      ? team?.kind === "agent" ? localAgentHandle(this, team.agent) : null
      : selectedAgentHandle(this);
    if (!handle) {
      this.setNotice("Select an agent or repo header", "info");
      return;
    }
    const nowFavorite = this.agentTree.toggleFavorite(handle.key);
    this.setNotice(nowFavorite ? `Favorited ${handle.name}` : `Unfavorited ${handle.name}`, "info");
    this.favoritesChanged();
  }

  // --- Rendering ---


  private availableMainHeight(): number {
    return Math.max(5, (process.stdout.rows || 24) - 5);
  }

  invalidate(): void {
    this.agentTree.invalidate();
    this.splitPane.invalidate();
    this.sidebar.invalidate();
    this.statusBar.invalidate();
  }

  render(width: number): string[] {
    // Minimum terminal size check
    const termRows = process.stdout.rows || MIN_TERMINAL_HEIGHT;
    if (!dashboardFits(width, termRows)) {
      // No sidebar is drawn, so no info panel shows: a remote agent's probe waits.
      this.sidebar.infoPanelDrawn = false;
      const minimum = `${MIN_TERMINAL_WIDTH}×${MIN_TERMINAL_HEIGHT}`;
      let warning = `[Terminal too small — resize to at least ${minimum}]`;
      if (visibleWidth(warning) > width) warning = `[Too small — min ${minimum}]`;
      if (visibleWidth(warning) > width) warning = `Resize to ${minimum}`;
      if (visibleWidth(warning) > width) warning = minimum;
      return [`${BOLD}${YELLOW}${truncateToWidth(warning, width, "…")}${RESET}`];
    }

    const lines: string[] = [];
    // §17.1 Phase 2: a leftover system-coordinator selection in the (inactive)
    // Agents tree must NOT bleed into the team-active render path. When the
    // Teams tree owns the global selection the main area renders the team
    // channel, regardless of what the Agents tree's pointer happens to be on.
    // Mirrors the same gate `syncSelectedAgent` uses (`!teamsActive &&
    // agentTree.isSystemCoordinatorSelected`).
    const isCoordinatorView =
      this.activeSelectionSource === "agents" && this.agentTree.isSystemCoordinatorSelected;
    const isTreeMode = this.expandedAgentsTreeVisible;
    // A selected remote row (SPEC §20.5) draws its peer content in the
    // split layout, whatever the right-pane mode, except TREE: that mode draws
    // the tree itself in the main area (the sidebar hides its own), and it must
    // stay on screen while j/k move through the tree. A remote agent's
    // full-width modes (DIFF, DENIALS, ERRORS, QUESTIONS) use the normal
    // full-width pane, as a local agent's do.
    const remote = this.remoteSelection;
    const remoteView = remote !== null && !isTreeMode && !this.remoteFullWidthVisible;
    const remoteCoordinator = remoteView && remote.kind === "remote-coordinator" ? remote : null;
    const isFullWidth = remoteCoordinator !== null || (!remoteView &&
      (isCoordinatorView || this.rightPane.repoCoordinatorAgent !== null || FULL_WIDTH_MODES.has(this.rightPane.mode)));
    this.rightPane.scheduledFocused = this.scheduledMessagesFocused;
    this.rightPane.denials.focused = this.statusBar.denialsFocused = this.denialsFocused;

    // Header. Its alert shows a remote diff's pull (leadingPending), the
    // transient notice, then each peer transfer in flight (SPEC §20.5), then
    // each pending remote lifecycle command, so none of them adds a row and
    // shifts the layout. Among the transfers, the one Esc acts on goes first,
    // so its hint survives a cut header; the pull's short entry leaves room.
    const cancellableSend = this.escapeSend();
    const escFanOut = this.escapeFanOut();
    const incoming = this.peerService?.view().incoming ?? [];
    const start = this.remoteStart?.progress;
    const transfers = [
      ...[...this.pendingRemoteSends.values()].map((send) => {
        const esc = send === cancellableSend;
        return { esc, text: `sending to ${send.label}…${transferStatus(send)}${esc && !send.sent ? "  Esc: cancel" : ""}` };
      }),
      // A fan-out is one entry, whatever its recipients (plan Phase 12); a local-only one never shows.
      ...this.pendingFanOuts.filter((fanOut) => fanOut.visible).map((fanOut) => {
        const esc = fanOut === escFanOut;
        return { esc, text: fanOut.entry(esc) };
      }),
      ...start ? [{ esc: false, text: `starting agent on ${start.peerName}…${transferStatus(start)}` }] : [],
      ...incoming.map((row) => {
        const esc = row.id === this.selectedReceipt;
        return { esc, text: `${esc ? "› " : ""}receiving ${row.label}  ${row.bytes} / ${row.total} bytes  ${esc ? "Esc: cancel" : "Ctrl-T: select"}` };
      }),
    ].sort((a, b) => Number(b.esc) - Number(a.esc)).map((transfer) => transfer.text);
    const noticeColor = this.lastSentNoticeKind === "error" ? RED : YELLOW;
    const alerts = [
      ...[...this.leadingPending.values()].map((pending) => `${YELLOW}${pending}${RESET}`),
      ...(this.lastSentNotice ? [`${noticeColor}${this.lastSentNotice}${RESET}`] : []),
      ...transfers.map((transfer) => `${YELLOW}${transfer}${RESET}`),
      ...[...this.pendingLifecycle.values()].map((pending) => `${YELLOW}${pending}${RESET}`),
    ];
    const subtitle = alerts.length > 0
      ? `${DIM}—${RESET} ${alerts.join(`${DIM}  ·  ${RESET}`)}`
      : `${DIM}— agent dashboard${RESET}`;
    const left = `${BOLD}ib${RESET} ${subtitle}`;
    const indicators: string[] = [];
    if (this.lmStudioOnline !== null) {
      indicators.push(`${this.lmStudioOnline ? GREEN : RED}●${RESET} LM Studio`);
    }
    if (this.collectorStatus) {
      // Shared sandbox denial collector (src/sandbox-collector-light.ts). Grey
      // (off or idle) dims the whole indicator.
      const light = this.collectorStatus.light;
      indicators.push(light === "grey"
        ? `${DIM_GRAY}●${RESET} ${DIM}Collector${RESET}`
        : `${light === "green" ? GREEN : light === "yellow" ? YELLOW : RED}●${RESET} Collector`);
    }
    if (this.remoteControlStatus?.light) {
      // System coordinator Remote Control (src/remote-control-light.ts): green
      // when on, yellow when system-coordinator.md and the coordinator disagree
      // (launched the other way, or stopped) until it is (re)started, hidden
      // when both are off.
      indicators.push(`${this.remoteControlStatus.light === "green" ? GREEN : YELLOW}●${RESET} Remote Control`);
    }
    if (this.telegramStatus) {
      const tgColor =
        this.telegramStatus === "green" ? GREEN
        : this.telegramStatus === "yellow" ? YELLOW
        : RED;
      indicators.push(`${tgColor}●${RESET} Telegram`);
    }
    if (indicators.length > 0) {
      const right = indicators.join("  ");
      // A long alert ends in "…" before the indicators rather than cutting them off.
      const fitted = truncateToWidth(left, Math.max(0, width - visibleWidth(right) - 2), "…");
      const pad = Math.max(1, width - visibleWidth(fitted) - visibleWidth(right) - 1);
      lines.push(truncateToWidth(fitted + " ".repeat(pad) + right, width, ""));
    } else {
      lines.push(truncateToWidth(left, width, "…"));
    }

    // Compute available height for the main content area.
    // Chrome lines: header(1) + main title separator(1) +
    //               bottom separator(1) + status bar(2) = 5.
    const availableHeight = this.availableMainHeight();

    // Width math comes from the widths module — never inline.
    const renderLayout = this.liveLayout(width);
    const sidebarW = renderLayout.sidebarWidth;
    const mainWidth = getLiveMainWidth(renderLayout);
    this.sidebar.displayHeight = availableHeight + 1; // sidebar gets the title separator row too

    // Build main area title separator (agent-id left, pane-mode right).
    // Pass leftPaneWidth so the junction lines up with the SplitPane's seam.
    const leftPaneW = getLiveLeftPaneWidth(renderLayout);
    // §17.1 Phase 2: main-area title-bar follows the GLOBAL selection
    // (`activeSelectionSource`), not sidebar visibility. The title belongs to
    // whatever drives the main pane (agent vs team channel); that's the active
    // selection, not whichever tree the sidebar happens to be showing.
    const teamsActiveForTitle = this.activeSelectionSource === "teams";
    const teamSelectedForTitle =
      teamsActiveForTitle && !isCoordinatorView && this.channelPane.teamName !== null;
    const mainTitleSep = isCoordinatorView || remoteCoordinator
      ? this.buildCoordinatorTitleSeparator(mainWidth, remoteCoordinator?.peerName)
      : teamSelectedForTitle
        ? this.buildTeamTitleSeparator(mainWidth, leftPaneW, this.channelPane.teamName!)
        : remoteView
          ? this.buildSplitTitleSeparator(
            mainWidth, leftPaneW,
            ` ${truncateToWidth(remoteTitle(remote), Math.max(1, leftPaneW - 8), "…")} `,
            ` ${this.rightPane.mode} `,
          )
          : this.buildMainTitleSeparator(mainWidth, leftPaneW, isTreeMode, isFullWidth);

    let mainLines: string[];
    // Reset agentless before branching; only the TMUX branch sets it true
    this.coordinatorPane.agentless = false;
    this.coordinatorInputField.active = false;
    // The repo coordinator's input field draws inside the right pane (REPO
    // mode), so its state must be set before any branch below renders it.
    const isRepoCoordFocused = this.focusManager.current() === "repo-coordinator";
    const repoCoordSf = this.focusManager.subFocus;
    this.repoCoordinatorInputField.active = isRepoCoordFocused && repoCoordSf !== "pane";
    this.repoCoordinatorInputField.setFocusState(isRepoCoordFocused && repoCoordSf === "send" ? "send" : "text");
    this.rightPane.repoCoordinatorInputField = this.repoCoordinatorInputField;
    this.rightPane.repoCoordinatorFocused = isRepoCoordFocused;
    // §17.3 / §17.4: when a team anchor is the EFFECTIVE selection (Teams panel
    // focused + a team header selected), the main area renders the team CHAT on
    // the left and the team LOG on the right — using the existing split-pane
    // seam math so the title separator junction lines up. The user's normal
    // right-pane mode (AGENT LOG / DENIALS / etc.) is preserved; only the
    // visual is overridden while the team is selected. Also covers the Teams
    // no-selection state (channelPane.teamName === null + teams sidebar mode),
    // which renders the channel pane's placeholder full-width.
    // §17.1 Phase 2: main-area branching follows the GLOBAL selection
    // (`activeSelectionSource`), not sidebar visibility. The main area shows
    // the team channel when a team is the active selection (regardless of
    // which sidebar tree is currently rendered); for any other active
    // selection (agent, repo header, system coord, or null in the Agents
    // tree) the main area falls through to the agent / coordinator / repo
    // branches below.
    if (this.teamChannelVisible) {
      // §17.4 refresh cadence: the chat box + log are refreshed by
      // `channelRefreshTimer` (set up in startPolling) and by a one-shot
      // `refreshChannel()` on team-selection change. render() is PURE here — it
      // must NOT call load(), because load completes by calling requestRender(),
      // which would re-enter render() and spin a load→render loop.
      if (this.channelPane.teamName === null) {
        // Teams no-selection placeholder: full main width, channel pane only.
        this.channelPane.displayHeight = availableHeight;
        mainLines = [mainTitleSep, ...this.channelPane.render(mainWidth)];
      } else {
        // Team selected → side-by-side chat | log using the split-pane geometry.
        const sepWidth = 1;
        const lw = Math.max(1, Math.min(leftPaneW, mainWidth - sepWidth - 1));
        const rw = Math.max(1, mainWidth - lw - sepWidth);
        this.channelPane.displayHeight = availableHeight;
        this.teamLogPane.displayHeight = availableHeight;
        const leftLines = this.channelPane.render(lw);
        const rightLines = this.teamLogPane.render(rw);
        const sepChar = `${DIM_GRAY}│${RESET}`;
        const merged: string[] = [];
        const maxLines = Math.max(leftLines.length, rightLines.length);
        for (let i = 0; i < maxLines; i++) {
          const ll = i < leftLines.length ? leftLines[i]! : "";
          const rl = i < rightLines.length ? rightLines[i]! : "";
          const leftVisible = visibleWidth(ll);
          const needsReset = ll.includes("\x1b[");
          const leftPadded = leftVisible >= lw
            ? truncateToWidth(ll, lw, "")
            : ll + (needsReset ? RESET : "") + " ".repeat(lw - leftVisible);
          merged.push(leftPadded + sepChar + truncateToWidth(rl, rw, ""));
        }
        mainLines = [mainTitleSep, ...merged];
      }
    } else if (isCoordinatorView && this.coordinatorViewMode === "TMUX") {
      // System coordinator TMUX view: full-width coordinator tmux output in main area.
      // Reuses coordinatorPane (agentless TmuxPaneComponent) for rendering.
      const isCoordFocused = this.focusManager.current() === "coordinator";
      const coordSf = this.focusManager.subFocus;
      const showCoordInput = isCoordFocused && coordSf !== "pane";

      // Set coordinator input field state for main area rendering
      this.coordinatorInputField.active = showCoordInput;
      this.coordinatorInputField.setFocusState(isCoordFocused && coordSf === "send" ? "send" : "text");

      // Configure coordinatorPane for main area rendering
      this.coordinatorPane.agentless = true;
      this.coordinatorPane.trimInputSeparator = showCoordInput;
      if (showCoordInput) {
        this.coordinatorPane.parseStatusLines(mainWidth);
      } else {
        this.coordinatorPane.statusLines = [];
      }

      const statusLinesCount = this.coordinatorPane.statusLines.length;
      const inputFieldHeight = showCoordInput ? this.coordinatorInputField.getHeight(mainWidth) + statusLinesCount : 0;
      this.coordinatorPane.displayHeight = Math.max(0, availableHeight - inputFieldHeight);
      this.coordinatorPoller.setLines(this.coordinatorPane.captureView.captureLines(this.coordinatorPane.displayHeight));

      const tmuxLines = this.coordinatorPane.render(mainWidth);

      if (showCoordInput) {
        const inputLines = this.coordinatorInputField.render(mainWidth);
        tmuxLines.push(...inputLines, ...this.coordinatorPane.statusLines);
      }

      // Pad to available height
      while (tmuxLines.length < availableHeight) tmuxLines.push("");

      mainLines = [mainTitleSep, ...tmuxLines.slice(0, availableHeight)];
    } else if (isCoordinatorView && this.coordinatorViewMode === "DASHBOARD") {
      // System coordinator DASHBOARD view: full-width agent overview table
      this.systemDashboard.displayHeight = availableHeight;
      mainLines = [mainTitleSep, ...this.systemDashboard.render(mainWidth)];
    } else if (remoteView) {
      const acceptsText = remote.kind !== "remote-repo-header";
      const focused = this.focusManager.current() === "active-agent";
      this.inputField.active = acceptsText && focused && this.focusManager.subFocus !== "pane";
      this.inputField.setFocusState(focused && this.focusManager.subFocus === "send" ? "send" : "text");
      // The geometry syncRemotePane sizes the reads from.
      const captureSize = this.remoteCaptureSize(remote, width);
      if (remoteCoordinator) {
        // Full width, like the local coordinator's TMUX view: the capture with
        // its input box sliced off, this input field, then the CLI's status lines.
        // Clamped like the local view: the peer's status lines can be long (a `/` menu).
        const input = [...this.inputField.render(mainWidth), ...this.remotePane.statusLines(mainWidth)];
        const body = this.remotePane.render(captureSize.width, captureSize.height);
        mainLines = [mainTitleSep, ...[...body, ...input].slice(0, availableHeight)];
      } else {
        // As on a local agent: the input field, then the CLI's status lines sliced off the capture.
        const input = acceptsText
          ? (width: number) => [...this.inputField.render(width), ...this.remotePane.statusLines(width)]
          : undefined;
        // A remote agent's split mode (the three logs, INITIAL PROMPT, STATUS)
        // beside its capture, as a local agent's beside its tmux pane.
        const rightPane = remote.kind === "remote-agent"
          ? (width: number, rows: number) => {
            this.rightPane.displayHeight = rows;
            return this.rightPane.render(width);
          }
          : undefined;
        mainLines = [mainTitleSep, ...renderRemotePanes(remote, this.remotePane, mainWidth, captureSize, availableHeight, input, rightPane)];
      }
      // As tmuxPoller.setLines: capture what the pane shows at its scroll offset.
      this.remotePanePoller.setLines(this.remotePane.captureLines());
    } else if (isTreeMode) {
      // TREE mode: full-height tree in the main area. The sidebar hides its
      // tree in this mode (sidebar.hideTree), so this tall maxHeight stays set
      // until a later sidebar render sets the compact height. The maxHeight
      // setter re-runs the selection scroll then, so the sidebar shows the
      // selected row again.
      this.agentTree.maxHeight = availableHeight;
      mainLines = [mainTitleSep, ...this.agentTree.render(mainWidth)];
    } else {
      // Normal/full-width mode: split-pane(tmux | right-pane)
      const showInputField = this.agentTree.selectedAgent != null && !isFullWidth;

      // Compute leftW early — needed for input field height calculation
      const leftW = getLiveLeftPaneWidth(renderLayout);

      // Set active state on input field based on focus and sub-focus. [Send]
      // stays highlighted only while this panel holds focus on it.
      const isAgentFocused = this.focusManager.current() === "active-agent";
      const agentSf = this.focusManager.subFocus;
      this.inputField.active = isAgentFocused && agentSf !== "pane";
      this.inputField.setFocusState(isAgentFocused && agentSf === "send" ? "send" : "text");

      // Pre-compute status lines from tmux output before rendering
      this.tmuxPane.trimInputSeparator = showInputField;
      if (showInputField) {
        this.tmuxPane.parseStatusLines(leftW);
      } else {
        this.tmuxPane.statusLines = [];
      }

      let overlayLines: string[] = [];
      if (showInputField) {
        // While composing, keep the draft visible above a long CLI menu.
        overlayLines = this.inputField.active
          ? this.inputField.renderWithStatus(leftW, availableHeight, this.tmuxPane.statusLines)
          : [...this.inputField.render(leftW), ...this.tmuxPane.statusLines];
      }
      const inputFieldHeight = overlayLines.length;
      this.tmuxPane.displayHeight = showInputField ? availableHeight - inputFieldHeight : availableHeight;
      this.rightPane.displayHeight = availableHeight;
      this.tmuxPoller.setLines(this.tmuxPane.captureView.captureLines(this.tmuxPane.displayHeight));
      // Per-repo coordinator capture: size scrollback to the coordinator
      // section's height in REPO mode. The section renders within the
      // full-main-width REPO view (vertical split: repo info on top,
      // coordinator tmux on bottom).
      if (this.rightPane.repoCoordinatorAgent) {
        const { coordinatorHeight } = this.rightPane.computeRepoCoordinatorSplit();
        this.repoCoordinatorPoller.setLines(this.rightPane.repoCoordinatorView.captureLines(coordinatorHeight));
      }
      this.splitPane.fullWidth = isFullWidth;
      const splitLines = this.splitPane.render(mainWidth);

      if (showInputField) {
        // Replace the last N lines' left portion with input field + status lines.
        // The tmux pane rendered N fewer lines, so the split pane padded the
        // left side with empty strings for those positions. We rebuild those
        // lines with input field content on the left + right pane content on
        // the right.
        const sepChar = `${DIM_GRAY}│${RESET}`;
        const rw = getLiveRightPaneWidth(renderLayout);
        // Re-render right pane at the correct width to get the last N lines
        const rightLines = this.rightPane.render(rw);

        for (let i = 0; i < inputFieldHeight; i++) {
          const splitIdx = splitLines.length - inputFieldHeight + i;
          if (splitIdx < 0) continue;
          const overlayLine = overlayLines[i] ?? "";
          const rightIdx = availableHeight - inputFieldHeight + i;
          const rightLine = rightIdx >= 0 && rightIdx < rightLines.length
            ? truncateToWidth(rightLines[rightIdx]!, rw, "")
            : "";
          // Pad overlay line to left width
          const overlayVW = visibleWidth(overlayLine);
          const needsReset = overlayLine.includes("\x1b[");
          const leftPadded = overlayVW >= leftW
            ? truncateToWidth(overlayLine, leftW, "")
            : overlayLine + (needsReset ? RESET : "") + " ".repeat(leftW - overlayVW);
          splitLines[splitIdx] = leftPadded + sepChar + rightLine;
        }
      }

      mainLines = [mainTitleSep, ...splitLines];
    }

    // Render sidebar and merge with main area
    this.sidebar.focusTarget = this.focusManager.current();
    // §17.1 Phase 1: sidebar visibility is a separate axis from focus.
    this.sidebar.sidebarMode = this.sidebarMode;
    // §17.1 Phase 2 (updated): the visible tree highlights its selection
    // unconditionally, whether or not it owns the active source. When the
    // user toggles sidebarMode, `mirrorSelectionToVisibleTree` already
    // points the inactive tree at the same effective selection (or
    // `deselect()`s it when there's no counterpart — e.g. a team anchor
    // has no row in the Agents tree). Highlighting the mirror gives the
    // user a clear "same agent" visual cue across both trees. The
    // `suppressSelection` flag remains as the dimming hook for QUESTIONS
    // mode on the Agents tree; the Teams tree has no question-focused
    // sub-state.
    this.agentTree.suppressSelection = this._questionsFocused;
    this.teamsTree.suppressSelection = false;
    // Team-member rows show the ★ for favorites; the Agents tree owns the set.
    this.teamsTree.favoriteAgentIds = this.agentTree.favoriteAgentIds;
    // In TREE mode the full tree renders in the main area, so hide the
    // sidebar tree to avoid duplication and let the info panel take all space.
    this.sidebar.hideTree = isTreeMode;
    // Info-panel focus must follow Tab navigation, which changes focus without
    // calling syncSelectedAgent.
    const wasInfoFocused = this.infoPanel.focused;
    const wasNotesSubField = this.infoPanel.subField === "notes";
    this.infoPanel.focused = this.focusManager.current() === "info";
    if (wasInfoFocused && !this.infoPanel.focused && wasNotesSubField) {
      // Lost info focus while editing notes (e.g. focus jumped via shortcut).
      // Save edits and reset to the default sub-field.
      this.commitNotesIfChanged();
      this.infoPanel.subField = "default-type";
    } else if (!this.infoPanel.focused) {
      this.infoPanel.subField = "default-type";
    }
    // Coordinator input field activation is handled in the TMUX render branch above
    // when the coordinator view is in the main area. Outside that view, it is
    // active only while the coordinator panel has focus past its pane sub-focus.
    if (!isCoordinatorView) {
      const isCoordFocused = this.focusManager.current() === "coordinator";
      const coordSf = this.focusManager.subFocus;
      this.coordinatorInputField.active = isCoordFocused && coordSf !== "pane";
      this.coordinatorInputField.setFocusState(isCoordFocused && coordSf === "send" ? "send" : "text");
    }

    const sidebarLines = this.sidebar.render(sidebarW);
    lines.push(...mergeSidebarAndMain(sidebarLines, mainLines, availableHeight + 1, mainWidth, sidebarW));

    // Bottom separator with junction characters
    const rightPaneW = getLiveRightPaneWidth(renderLayout);
    const bottomSep = this.buildBottomSeparator(mainWidth, sidebarW, leftPaneW, rightPaneW, isTreeMode, isFullWidth);
    lines.push(truncateToWidth(`${DIM_GRAY}${bottomSep}${RESET}`, width, ""));

    // Status bar
    const statusLines = this.statusBar.render(width);
    lines.push(...statusLines);

    // Text from files, logs and prompts can carry tabs. pi-tui's visibleWidth()
    // counts a tab as 3 columns, but the slicing that composites an overlay onto
    // a row counts it as 0, so a row with a tab under an overlay comes out wider
    // than the terminal and doRender throws. visibleWidth() measures a tab as
    // exactly 3 spaces, so expanding here, after layout, changes no width.
    // This and DialogOverlayComponent.render are the only roots pi-tui draws.
    return lines.map(expandTabs);
  }

  /** Build titled separator at the top of the main area showing agent-id and pane-mode */
  private buildMainTitleSeparator(mainWidth: number, leftPaneW: number, isTreeMode: boolean, isFullWidth: boolean): string {
    const selAgent = this.agentTree.selectedAgent;
    const repoHeader = this.agentTree.selectedRepoHeader;
    const isRepoMode = this.rightPane.mode === "REPO" || !!this.rightPane.repoCoordinatorAgent;
    // A remote agent (its full-width modes, TREE) is named as a local agent's
    // id is, by the split title's text and cut (SPEC §20.5).
    const remote = this.remoteSelection;
    const agentTitle = selAgent ? ` ${selAgent.id} `
      : remote?.kind === "remote-agent" ? ` ${truncateToWidth(remoteTitle(remote), Math.max(1, leftPaneW - 8), "…")} `
      : "";
    const leftTitle = isRepoMode ? ` ${repoHeader ?? ""} ` : agentTitle;
    const rightTitle = isRepoMode ? ` ${this.rightPane.mode} `
      : isTreeMode ? " TREE "
      : repoHeader ? ` ${repoHeader} `
      : ` ${this.rightPane.mode} `;

    const leftPad = 3;
    const rightPad = 3;
    const currentFocus = this.focusManager.current();
    const leftFocused = currentFocus === "active-agent";
    const rightFocused = currentFocus === "right-pane";

    // Dash color is always DIM_GRAY — never reverse (Bug 3)
    const leftDashColor = DIM_GRAY;
    const rightDashColor = DIM_GRAY;
    const leftTitleStyle = leftFocused ? `${REVERSE}${BOLD}` : BOLD;
    const rightTitleStyle = rightFocused ? `${REVERSE}${BOLD}` : BOLD;

    if (!isTreeMode && !isFullWidth && leftTitle) {
      // Show junction at inner split position (one beyond the left pane).
      const splitAt = leftPaneW + 1;
      const leftHalfDashes = Math.max(1, splitAt - leftPad - leftTitle.length);
      const rightHalfDashes = Math.max(1, mainWidth - splitAt - rightTitle.length - rightPad);
      const leftDashStr = "─".repeat(Math.max(0, leftHalfDashes - 1)) + "┬";
      const sep =
        `${leftDashColor}${"─".repeat(leftPad)}${RESET}${leftTitleStyle}${leftTitle}${RESET}` +
        `${leftDashColor}${leftDashStr}${RESET}` +
        `${rightTitleStyle}${rightTitle}${RESET}` +
        `${rightDashColor}${"─".repeat(rightHalfDashes)}${"─".repeat(rightPad)}${RESET}`;
      return truncateToWidth(sep, mainWidth, "");
    }

    const fixedChars = leftPad + leftTitle.length + rightTitle.length + rightPad;
    const fillCount = Math.max(1, mainWidth - fixedChars);
    // One pane, so one title: both names highlight together.
    const sep = `${leftDashColor}${"─".repeat(leftPad)}${RESET}${rightTitleStyle}${leftTitle}${rightTitle}${RESET}${leftDashColor}${"─".repeat(fillCount)}${RESET}${rightDashColor}${"─".repeat(rightPad)}${RESET}`;
    return truncateToWidth(sep, mainWidth, "");
  }

  /**
   * Build the team-mode title separator: `@<team> CHAT  ┬  @<team> LOG`. Uses
   * the same split-pane junction math as `buildMainTitleSeparator` so the `┬`
   * lines up with the chat | log seam.
   */
  private buildTeamTitleSeparator(mainWidth: number, leftPaneW: number, teamName: string): string {
    return this.buildSplitTitleSeparator(mainWidth, leftPaneW, ` @${teamName} CHAT `, ` @${teamName} LOG `);
  }

  /**
   * A title separator over the split layout: `leftTitle` over the left pane and
   * `rightTitle` over the right, with the `┬` on the seam. The team view (chat
   * | log) and a remote row's placeholders (SPEC §20.5) use it.
   */
  private buildSplitTitleSeparator(mainWidth: number, leftPaneW: number, leftTitle: string, rightTitle: string): string {
    const leftPad = 3;
    const rightPad = 3;
    const leftDashColor = DIM_GRAY;
    const rightDashColor = DIM_GRAY;
    // Focus-aware highlight, mirroring buildMainTitleSeparator: the LEFT pane
    // is the "active-agent" focus target and the RIGHT pane the "right-pane"
    // target (in the team view, TEAMS_FOCUS_ORDER in focus.ts). The focused
    // tab gets the REVERSE highlight; the other stays plain BOLD.
    const currentFocus = this.focusManager.current();
    const leftFocused = currentFocus === "active-agent";
    const rightFocused = currentFocus === "right-pane";
    const leftTitleStyle = leftFocused ? `${REVERSE}${BOLD}` : BOLD;
    const rightTitleStyle = rightFocused ? `${REVERSE}${BOLD}` : BOLD;

    const splitAt = leftPaneW + 1;
    const leftHalfDashes = Math.max(1, splitAt - leftPad - visibleWidth(leftTitle));
    const rightHalfDashes = Math.max(1, mainWidth - splitAt - visibleWidth(rightTitle) - rightPad);
    const leftDashStr = "─".repeat(Math.max(0, leftHalfDashes - 1)) + "┬";
    const sep =
      `${leftDashColor}${"─".repeat(leftPad)}${RESET}${leftTitleStyle}${leftTitle}${RESET}` +
      `${leftDashColor}${leftDashStr}${RESET}` +
      `${rightTitleStyle}${rightTitle}${RESET}` +
      `${rightDashColor}${"─".repeat(rightHalfDashes)}${"─".repeat(rightPad)}${RESET}`;
    return truncateToWidth(sep, mainWidth, "");
  }

  /** Build title separator for system coordinator full-width view */
  private buildCoordinatorTitleSeparator(mainWidth: number, peer?: string): string {
    const leftTitle = peer === undefined ? " System Coordinator " : ` ${peer}/@system `;
    const rightTitle = peer !== undefined ? " TMUX " : ` ${this.coordinatorViewMode} `;
    const leftPad = 3;
    const rightPad = 3;
    const currentFocus = this.focusManager.current();
    const coordFocused = currentFocus === (peer === undefined ? "coordinator" : "active-agent");
    const leftTitleStyle = coordFocused ? `${REVERSE}${BOLD}` : BOLD;
    const fillCount = Math.max(1, mainWidth - leftPad - visibleWidth(leftTitle) - visibleWidth(rightTitle) - rightPad);
    return truncateToWidth(
      `${DIM_GRAY}${"─".repeat(leftPad)}${RESET}${leftTitleStyle}${leftTitle}${RESET}` +
      `${BOLD}${rightTitle}${RESET}` +
      `${DIM_GRAY}${"─".repeat(fillCount)}${"─".repeat(rightPad)}${RESET}`,
      mainWidth,
      "",
    );
  }

  /** Build bottom separator with appropriate junction characters */
  private buildBottomSeparator(mainWidth: number, sidebarW: number, leftPaneW: number, rightPaneW: number, isTreeMode: boolean, isFullWidth: boolean): string {
    // Sidebar junction at position sidebarWidth
    const sidebarJunction = "┴";
    const leftPart = "─".repeat(sidebarW) + sidebarJunction;

    if (!isTreeMode && !isFullWidth) {
      // Add inner split-pane junction at the left pane boundary, then right pane width.
      const innerSep = "─".repeat(leftPaneW) + "┴" + "─".repeat(Math.max(0, rightPaneW));
      return leftPart + innerSep;
    }

    return leftPart + "─".repeat(Math.max(0, mainWidth));
  }
}

export function installDashboardInput(tui: TUI, handlers: {
  onInput(data: string): void;
  onQuit(): void;
  filterTerminalResponse(data: string): boolean;
  typePickerKeyboard: TypePickerKeyboard;
}): void {
  tui.addInputListener((data) => {
    if (matchesKey(data, Key.ctrl("c"))) {
      handlers.onQuit();
      return undefined;
    }
    if (handlers.filterTerminalResponse(data)) return undefined;
    // Skip dashboard dispatch but let pi-tui process its terminal replies.
    if (!dashboardFits(tui.terminal.columns, tui.terminal.rows)) return undefined;
    if (isKeyRelease(data)) return undefined;
    handlers.typePickerKeyboard.handleInput(data, handlers.onInput);
    return undefined;
  });
}

export function resizeDashboard(tui: TUI, dashboard: DashboardComponent): void {
  // displayHeight is recomputed inside render(). Invalidate the tail log's
  // cached window now and reload it after the render updates displayHeight.
  const logMode = dashboard.rightPane.mode;
  if (isTailLogMode(logMode)) {
    dashboard.rightPane.invalidateTailLogWindow(logMode);
    setImmediate(() => {
      if (dashboard.rightPane.mode === logMode) {
        dashboard.loadTailLogIfNeeded(logMode);
      }
    });
  }
  // Clear pi-tui's previous viewport height so a hidden dialog cannot pad
  // the warning off-screen after a height-only shrink.
  tui.requestRender(!dashboardFits(tui.terminal.columns, tui.terminal.rows));
}

export async function launchDashboard(): Promise<void> {
  const bootStart = Date.now();
  logToWatchLog("[startup] launchDashboard initiated");
  // `ib watch` only (SPEC §8.14): a JS crash writes a [crash] entry to
  // watch.log before exiting, and every JS-level exit writes an [exit] line.
  const crashHandlers = installWatchCrashHandlers();
  try {
    await startDashboard(crashHandlers, bootStart);
  } catch (err) {
    // A startup failure (anything startDashboard awaits) goes on to
    // main().catch, which prints it and exits 1 as before. The TUI may hide
    // that print, so record it in watch.log first.
    crashHandlers.recordFatal("startup", err);
    throw err;
  }
}

/** launchDashboard's body: everything until the TUI is up and the watcher's first scan is done. */
async function startDashboard(crashHandlers: WatchCrashHandlers, bootStart: number): Promise<void> {
  const machine = await initializeMachineName();
  const registry = await loadRegistry();
  const repos = registry.repos;
  logToWatchLog(`[startup] registry loaded: ${repos.length} repos (+${Date.now() - bootStart}ms)`);
  if (repos.length === 0) {
    console.log("No repos registered. Use 'ib add <path>' to add one.");
    process.exit(1);
  }

  // Every byte ib watch draws goes through terminalOutput: a non-blocking fd
  // of its own on stdout's device node, so a terminal that stops reading
  // cannot freeze the event loop that peering shares (SPEC §8.16). After a
  // stall that dropped frames it asks for one full redraw.
  const terminalOutput = openTerminalOutput();
  const terminal = new WatchTerminal(terminalOutput);
  const tui = new TUI(terminal);
  terminalOutput.setRedrawHandler(() => tui.requestRender(true));

  let version = "";
  try {
    const pkgFile = Bun.file(new URL("../../package.json", import.meta.url).pathname);
    const pkg = await pkgFile.json();
    version = pkg.version ?? "";
  } catch {
    // Ignore
  }

  await acquireSystemCoordinator();
  // agent-types dir must exist before ensureSystemCoordinator() — it reads system-coordinator.md to resolve its model.
  await ensureAgentTypesDir();
  // Kept so the Remote Control light can re-read the settings file this launch writes.
  const dashboard = new DashboardComponent();
  dashboard.writeTerminalControl = (data) => terminalOutput.writeControl(data);
  const coordinatorStartup = ensureSystemCoordinator().catch((err) => {
    // Fires asynchronously — may resolve after the TUI has mounted, so
    // route through logWarning to avoid corrupting the dashboard.
    const message = `System coordinator startup failed: ${err instanceof Error ? err.message : String(err)}`;
    logWarning(message);
    dashboard.setNotice(message, "error");
  });
  logToWatchLog(`[startup] coordinator ref acquired and agent types ensured (+${Date.now() - bootStart}ms)`);

  // Validate all agent type files before starting
  const typeErrors = await validateAllAgentTypes();
  if (typeErrors.length > 0) {
    console.error("Agent type validation failed:");
    for (const err of typeErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  // Warn about deprecated config keys (non-blocking)
  const deprecationWarnings = await checkDeprecatedConfigKeys();
  for (const warning of deprecationWarnings) {
    console.error(`Warning: ${warning}`);
  }

  const config = await readConfig();
  logToWatchLog(`[startup] agent types validated and config read (+${Date.now() - bootStart}ms)`);

  // macOS sleep, display, lock, session and keychain events, as `system: ...`
  // lines in watch.log (src/system-events.ts, SPEC §8.15). Stopped in
  // quitDashboard; its helper also exits on its own when ib watch dies.
  const { SystemEventMonitor } = await import("../system-events");
  const systemEvents = new SystemEventMonitor({ log: logToWatchLog });
  systemEvents.start();

  // Telegram subsystem: three-step boot. Token check → connect probe →
  // resolve chat id from inbound inference → construct dispatcher + outbox.
  // Each step gates the next; on failure we log a single line and continue
  // with the rest of the dashboard (agents, watcher, TUI) running normally.
  // The boot itself is kicked off as a background promise AFTER the TUI is
  // mounted (see below) — a hung Telegram API call must never delay the
  // dashboard from appearing.
  const tgTokenEntry = config["channels.telegram.bot_token"];
  const tgToken = typeof tgTokenEntry?.value === "string" ? tgTokenEntry.value : "";
  const { TelegramClient, logCtx: telegramClientLogCtx } = await import("../channels/telegram-client");
  const { TelegramDispatcher, logCtx: telegramDispatcherLogCtx } = await import("../channels/dispatcher");
  const { TelegramOutbox, defaultOutboxDir } = await import("../channels/outbox");
  const { readAccess } = await import("../channels/access");
  const { bootTelegramSubsystem } = await import("../channels/boot");
  const { restoreBotNameOnLaunch } = await import("../channels/bot-name-status");
  const { startCoordinatorTyping } = await import("../channels/coordinator-typing");
  const { TelegramConnectionMonitor } = await import("../channels/connection-monitor");
  const { WakeDetector } = await import("../channels/wake-detector");
  // Redirect telegram-client and dispatcher logs (which default to stderr)
  // into watch.log so they don't corrupt the TUI rendering. Must run BEFORE
  // the telegram boot IIFE so no `getUpdates` retry line can leak in between.
  telegramClientLogCtx.set(logToWatchLog);
  telegramDispatcherLogCtx.set(logToWatchLog);
  const access = await readAccess();
  // One-time cleanup of the Phase A chat-id state file. Phase B holds the
  // chat id in memory only; the on-disk artifact is no longer used. Best
  // effort — ignore ENOENT and any other failure.
  try {
    const { join } = await import("path");
    const { userHome } = await import("../home");
    const { unlink } = await import("fs/promises");
    const stalePath = join(userHome(), ".itsybitsy", "channels", "telegram", "chat-id");
    await unlink(stalePath).catch(() => { /* file already absent */ });
  } catch {
    /* best effort — never block boot on cleanup */
  }
  let telegramDispatcher: import("../channels/dispatcher").TelegramDispatcher | null = null;
  let telegramOutbox: import("../channels/outbox").TelegramOutbox | null = null;
  /** Aborted on quit: a boot still retrying a transient failure gives up. */
  const telegramBootAbort = new AbortController();
  /** Wake-from-sleep detector (src/channels/wake-detector.ts), only with a
   *  token: on a wake the poll loop and a retrying boot reconnect at once. */
  const telegramWake = tgToken !== "" ? new WakeDetector({ log: logToWatchLog }) : null;

  // The first segment of every local agent key (SPEC §17.1): read from
  // ~/.itsybitsy/machine-name, or set once from the computer name. Before the
  // layout, so favorites and the first selection use it.
  dashboard.setMachineName(machine);
  const savedLayout = await loadLayout();
  if (savedLayout) {
    dashboard.applyLayout(savedLayout);
  }
  logToWatchLog(`[startup] layout applied (+${Date.now() - bootStart}ms)`);
  // Always run the one-time re-pin migration on the first populated onUpdate,
  // whether or not a saved layout existed. applyLayout sets pendingTmuxResize
  // when a layout is restored; set it here too so a first-run user (no saved
  // layout) still gets pre-pin agent + coordinator windows re-pinned to
  // PINNED_TMUX_WIDTH. New spawns already start pinned via tmuxWidthForAgent.
  dashboard.requestTmuxRepin();
  dashboard.setTui(tui);
  dashboard.setRepos(repos);
  const diffToolValue = config["externalDiffTool"]?.value;
  dashboard.setDiffTool(typeof diffToolValue === "string" && diffToolValue ? diffToolValue : undefined);
  // Parent-directory grouping preference (tree.groupByParent). The dashboard
  // stores it and re-applies it to the watcher in setWatcher() below, so the
  // ordering of this read vs. watcher construction doesn't matter.
  const groupByParentValue = config["tree.groupByParent"]?.value;
  dashboard.setGroupByParent(groupByParentValue === true);
  dashboard.setVersion(version);
  // Telegram connection state (src/channels/connection-monitor.ts): one view
  // from the boot, the poll loop and the outbox, pushed on every change to
  // the header light + `?` help row (only with a token) and to
  // ~/.itsybitsy/channels/telegram/status.json (always, so `ib tgsend` can
  // tell "no token" from "ib watch is not running"). The 5 s tick re-derives
  // it as a backstop for a change that fired no event.
  const telegramMonitor = new TelegramConnectionMonitor({
    log: logToWatchLog,
    wake: telegramWake ?? undefined,
    onChange: (view) => {
      if (tgToken !== "") dashboard.setTelegramConnection(view);
    },
  });
  if (tgToken !== "") {
    // Show yellow "connecting" until the background boot below reports.
    // Without a token the boot's "disabled" is the first state published.
    telegramMonitor.refresh();
    telegramWake?.start();
    dashboard.telegramStatusTimer = setInterval(() => telegramMonitor.refresh(), 5_000);
  }
  // Peering (src/peers/service.ts): nothing is loaded or bound here. The
  // endpoint binds at boot when peers.json lists a peer (bootIfPaired, started
  // at the end of this function once the watcher's first scan is done), or
  // else the first time the Peers tab (`I`) opens, and stays up until
  // quitDashboard shuts it down; after a failed bind or accept loop the
  // service rebinds on its own with backoff (SPEC §20.3). Logs go to watch.log. That first bind stalls
  // the UI once, for about a third of a second: the dynamic import in
  // src/peers/iroh.ts evaluates the napi addon synchronously on the event loop.
  // The trusted link answers peers from the watcher's last fully detected
  // agents (lastDetectedAgents, what the tree shows), the pending questions
  // of the same refresh and the repos' cached clone info (repoCloneInfo,
  // re-read by setRepos), so an answer costs no IO and never carries a state
  // that detection has not filled in yet.
  const peerDeps = defaultPeerServiceDeps(machine, logToWatchLog, () =>
    peerSnapshot(dashboard.repos, dashboard.watcher?.lastDetectedAgents ?? [], dashboard.watcher?.lastQuestions ?? [],
      dashboard.agentTree.flatList.find(row => row.kind === "system-coordinator")?.state, dashboard.repoCloneInfo),
    (message, kind) => dashboard.remoteAgentStarted(message, kind));
  peerDeps.captureAgent = (repo, id, lines) => captureAgentPane(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, lines);
  // `o` and `O` (SPEC §20.4 "Remote agent diffs"): bounded git, stopped by the connection's signal.
  peerDeps.captureDiff = (repo, id, base, signal) => captureAgentDiff(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, base, { signal });
  peerDeps.readPrompt = (repo, id) => readAgentPromptText(dashboard.watcher?.lastDetectedAgents ?? [], repo, id);
  // The right-pane reads (SPEC §20.4 "Agent right-pane reads") serve the agents the link reports.
  peerDeps.readDiffText = (repo, id, signal) => readAgentDiffText(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, { signal });
  peerDeps.readStatus = (repo, id, signal) => readAgentStatusText(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, { signal });
  peerDeps.readLog = (repo, id, file, window, signal) => readAgentLogWindow(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, file, window, { signal });
  peerDeps.readDenials = (repo, id, signal) => readAgentDenials(dashboard.watcher?.lastDetectedAgents ?? [], repo, id, { signal });
  // The Info panel's probe reads the agent records and tmux observations from one completed refresh.
  peerDeps.readProbe = (repo, id, signal) =>
    readAgentProbe(() => ({
      agents: dashboard.watcher?.lastDetectedAgents ?? [],
      liveTmuxSessions: dashboard.watcher?.lastLiveTmuxSessions ?? new Set(),
      tmuxPanePids: dashboard.watcher?.lastTmuxPanePids,
    }), repo, id, { signal });
  // `r` on a paired dashboard (SPEC §20.4 "Remote nickname, nuke and reassign"):
  // this machine's own picker, over the tree's rows of the same refresh as
  // the agents the link reports, in memory.
  peerDeps.reassignCandidates = (request) => listReassignCandidates(dashboard.watcher?.lastDetectedAgents ?? [],
    dashboard.agentTree.flatList.flatMap((row) => row.kind === "agent" ? [row.agent] : []), dashboard.repos, request);
  // `S` from a paired dashboard (SPEC §20.4 "Remote snapshots") on the agents the link reports: logged and shown here.
  const snapshotOptions = (signal: AbortSignal, readPeerName: () => Promise<string | null>) =>
    ({ signal, readPeerName, log: logToWatchLog, notice: (message: string) => dashboard.setNotice(message, "info") });
  peerDeps.takeSnapshot = (request, signal, readPeerName) =>
    takeRemoteSnapshot(dashboard.watcher?.lastDetectedAgents ?? [], request, snapshotOptions(signal, readPeerName));
  peerDeps.saveSnapshotNote = (request, signal, readPeerName) =>
    saveRemoteSnapshotNote(dashboard.watcher?.lastDetectedAgents ?? [], request, snapshotOptions(signal, readPeerName));
  // Remote terminals (SPEC §20.4) attach to the same agents the link reports.
  peerDeps.terminal = localTerminalHost(() => dashboard.watcher?.lastDetectedAgents ?? []);
  const peerService = new PeerService(peerDeps);
  dashboard.setPeerService(peerService);
  // Top-bar status lights, both read in process, never by spawning:
  // - the shared sandbox denial collector: lock probes and a heartbeat read
  //   (src/sandbox-collector-light.ts), not `ib sandbox-collector status`.
  //   While collection is switched off in this build nothing can change, so it
  //   stays grey and the tick skips it.
  // - the system coordinator's Remote Control: system-coordinator.md and the
  //   coordinator's settings.local.json (src/remote-control-light.ts), re-read
  //   every tick so a coordinator restart shows on the next one, and again as
  //   soon as the startup launch above ends, since it may rewrite the settings
  //   file after the first read. Watcher updates add the coordinator's stopped
  //   state (onUpdate).
  dashboard.setCollectorStatus(sandboxCollectorHealth());
  void dashboard.refreshRemoteControlStatus();
  void dashboard.refreshRemoteControlAfterLaunch(coordinatorStartup);
  dashboard.startLmStudioPolling();
  dashboard.statusLightTimer = setInterval(() => {
    const warning = takeCoordinatorPaneWarning();
    if (warning) dashboard.setNotice(warning, "error");
    if (SANDBOX_DENIAL_COLLECTOR_ENABLED) {
      dashboard.setCollectorStatus(sandboxCollectorHealth({ previous: dashboard.collectorStatus }));
    }
    void dashboard.refreshRemoteControlStatus();
  }, 5_000);
  tui.addChild(dashboard);

  const watcher = new AgentWatcher(repos, {
    onUpdate: (agents: Agent[], flatList: FlatEntry[], questions: PendingQuestion[], orphanedTmuxSessions: string[]) => {
      dashboard.onUpdate(agents, flatList, questions, orphanedTmuxSessions);
    },
    onError: (err) => {
      dashboard.addError(err.message);
    },
  });

  dashboard.setWatcher(watcher);

  // Telegram three-step boot — kicked off after the TUI is mounted and the
  // watcher exists. Fire-and-forget: we only `await` it during shutdown (and
  // even then with a short timeout) so a hung Telegram API call cannot stall
  // dashboard startup. Boot diagnostics route through ~/.itsybitsy/watch.log
  // rather than stderr (which would render the dashboard unreadable). A
  // transient probe failure (outage, timeout, 5xx, 429) is retried inside
  // the boot until it connects or quit aborts it; the light stays yellow
  // "connecting" meanwhile.
  const telegramBootPromise: Promise<void> = (async () => {
    try {
      const bootResult = await bootTelegramSubsystem({
        token: tgToken,
        access,
        buildClient: (token) => {
          const client = new TelegramClient({ token });
          void restoreBotNameOnLaunch(client, telegramBootAbort.signal);
          return client;
        },
        buildDispatcher: (opts) => new TelegramDispatcher({ ...opts, onRepoAdded: () => agentActions.reloadRepos(dashboard) }),
        buildOutbox: (opts) => new TelegramOutbox({ ...opts, log: logToWatchLog }),
        log: logToWatchLog,
        signal: telegramBootAbort.signal,
        wake: telegramWake ?? undefined,
        onRetry: (info) => telegramMonitor.bootRetry(info.reason),
      });
      // Quit while the last probe was in flight: start nothing.
      if (telegramBootAbort.signal.aborted) return;
      if (bootResult.ok) {
        telegramDispatcher = bootResult.dispatcher;
        telegramOutbox = bootResult.outbox;
        // Attach before starting so no transition is missed. The monitor
        // logs the dispatcher's transitions (disconnected / reconnected),
        // kicks the outbox when the poll loop recovers, and reconnects both
        // on a wake from sleep.
        telegramMonitor.attach(telegramDispatcher, telegramOutbox);
        // Don't await — start() runs the loop in the background.
        telegramDispatcher.start()
          .then(() => {
            if (bootResult.dispatcher.isRunning() && !telegramBootAbort.signal.aborted) {
              startCoordinatorTyping(bootResult.client, bootResult.chatId, telegramBootAbort.signal);
            }
          })
          .catch((err) => {
            logToWatchLog(`Telegram dispatcher failed to start: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => telegramMonitor.dispatcherStartSettled());
        // Outbox start() awaits the sweep + watcher install. We let it run in
        // the background so a stuck filesystem can't block the dashboard.
        telegramOutbox.start().catch((err) => {
          logToWatchLog(`Telegram outbox failed to start at ${defaultOutboxDir()}: ${err instanceof Error ? err.message : String(err)}`);
        });
      } else {
        // The boot helper already wrote the failure reason to watch.log via
        // the injected `log`; publish it (light, help row, status file).
        telegramMonitor.bootDisabled(bootResult.message);
      }
    } catch (err) {
      // bootTelegramSubsystem itself shouldn't throw — but if a future change
      // adds a path that does, we don't want it to take down launchDashboard.
      logToWatchLog(`Telegram routing disabled: boot threw (${err instanceof Error ? err.message : String(err)})`);
      // A fixed label: the status file must stay token-safe, and a raw
      // exception message carries no such guarantee.
      telegramMonitor.bootDisabled("boot threw unexpectedly (see watch.log)");
    }
  })();

  const colorDetection = setupColorSchemeDetection(() => {
    tui.requestRender();
  }, (data) => terminalOutput.writeControl(data));

  // Its writes set Kitty flags, so they go as control writes: never dropped.
  const typePickerKeyboard = new TypePickerKeyboard(terminal.controlView(), () =>
    (dashboard.dialog?.type === "new-agent-form" && (dashboard.dialog.focused === "agentType" || dashboard.dialog.focused === "machine"))
    || (dashboard.dialog?.type === "scheduled-task-form" && ["machine", "repo", "agentType"].includes(dashboard.dialog.focused)));
  // Every exit runs this once (a quit, a crash, a handled signal, any
  // process.exit), so each restore is in it: color-scheme notifications off,
  // the Type picker's Kitty flags, pi-tui's stop (cursor, bracketed paste,
  // the Kitty pop) and the title. They are only queued here; the exit drain
  // installed at the end of this function delivers them (SPEC §8.16).
  const stopTerminal = installTerminalCleanup(() => {
    colorDetection.cleanup();
    typePickerKeyboard.stop();
    // pi-tui's width-exception crash has already stopped the TUI before the
    // crash teardown gets here; a second TUI.stop() would move the cursor
    // and write its frames again. WatchTerminal.stop() itself runs once.
    if (!terminal.isStopped) tui.stop();
    dashboard.setTerminalTitle("");
  });
  // A crash's terminal teardown: the synchronous terminal steps of
  // quitDashboard below, in its order. The async rest (Telegram, peers, the
  // coordinator release) is skipped, as it was when Bun killed the process.
  crashHandlers.setRestoreTerminal(() => {
    // Warnings keep going to watch.log until the exit drain is done (below).
    agentActions.killActiveDiffProc();
    stopTerminal();
    terminalOutput.writeControl("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[2J\x1b[H");
  });
  // Ctrl+C and `ib bounce` (BOUNCE_SIGNAL) both quit through here. bounce.sh
  // relaunches ib watch within seconds, so a bounce leaves per-repo
  // coordinators running instead of pausing them. The flag keeps a signal
  // that arrives during shutdown from starting a second one.
  let quitting = false;
  let bounceStarted: Promise<void> | null = null;
  const watchParentPid = process.ppid;
  /** Scheduled tasks (SPEC §21.2): started at the end of this function, once the watcher and peer service are up. */
  let scheduler: Scheduler | null = null;
  /** The startup + hourly orphan scan (SPEC §8.3): started at the end of this function. */
  let orphanScanTimer: OrphanScanTimer | null = null;
  /** `force`: a second Ctrl+C with a move of an agent under way, which the quit does not wait for. */
  const quitDashboard = (pauseRepoCoordinators: boolean, force = false): void => {
    if (quitting) return;
    quitting = true;
    const finishBounce = !pauseRepoCoordinators && tgToken && bounceStarted
      ? bounceStarted.then(() => recordBounceShutdown(watchParentPid))
      : Promise.resolve();
    // The [exit] line process.exit(0) writes below says this was a quit.
    crashHandlers.noteQuit(pauseRepoCoordinators ? "Ctrl+C" : "ib bounce");
    // Warnings stay on watch.log through the whole shutdown: stderr is this
    // terminal, which may not be reading, and a direct write there could
    // block before the exit drain. The flag clears after the drain (below).
    // A diff still getting ready (a remote diff's pull) opens no tool now.
    // An automatic pull's fetch is stopped with what it started (git runs it
    // in its own process group, so nothing else would end it), and a pull
    // past its fetch gets up to five seconds to finish its local steps, so a
    // conflicted rebase normally gets its abort.
    agentActions.stopDiffTools();
    const stopPulls = stopBackgroundPulls();
    dashboard.stopPolling();
    watcher.stop();
    // No orphan scan starts from here on; one already running is not waited out.
    orphanScanTimer?.stop();
    // No scheduled run starts from here on; a remote start in flight is
    // aborted. Raced like Telegram: a local spawn in flight is not waited out.
    const stopScheduler = scheduler
      ? Promise.race([scheduler.stop(), new Promise<void>((resolve) => setTimeout(resolve, 2_000))])
      : Promise.resolve();
    stopTerminal();
    // stopTerminal() dropped the SIGINT handler. The terminal stays raw until
    // the exit drain restores it (SPEC §8.16), so a Ctrl-C is input until
    // then, but a SIGINT can still arrive (`kill -INT`, a Ctrl-C after a
    // fallback output's restore). Under bounce.sh that is the natural way to
    // stop the loop, but dying here would skip the release below and orphan
    // the coordinator. Ignore it; bounce.sh stops at its countdown, and
    // SIGTERM still ends a stuck shutdown.
    process.on("SIGINT", () => {});
    // Queued, never blocking: the event loop writes them while the shutdown
    // below runs, and the exit drain delivers any left (SPEC §8.16). The
    // title was reset by stopTerminal().
    terminalOutput.writeControl("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[2J\x1b[H");
    terminalOutput.writeControl("Quitting ib watch…\n");
    // Telegram connection: a boot still retrying gives up, the wake detector
    // stops, and the monitor stops listening and publishing BEFORE the
    // dispatcher stops, so the stop's → down transition neither logs nor
    // writes "disabled". dispose() then waits for queued status writes and
    // removes the status file (a clean quit; a crash leaves it for readers
    // to discard by pid).
    telegramBootAbort.abort();
    telegramWake?.stop();
    systemEvents.stop();
    const disposeTelegramMonitor = Promise.race([
      telegramMonitor.dispose(),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    // Stop the Telegram dispatcher if it was started. Race against a 2s
    // timeout so a hung getUpdates abort cannot block exit. We don't
    // process.exit() synchronously — give shutdown a chance to flush.
    // The race is a safety net, not a kill: the dispatcher loop is
    // supposed to unwind via AbortController within ~1s, and the timeout
    // just keeps a misbehaving loop from blocking the TUI exit. If the
    // loop somehow ignored the AbortSignal it will keep running until
    // the process actually exits below — but the TUI gets out of the way.
    const stopTelegram = telegramDispatcher
      ? Promise.race([
          telegramDispatcher.stop(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ])
      : Promise.resolve();
    const stopOutbox = telegramOutbox
      ? Promise.race([
          telegramOutbox.stop(),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ])
      : Promise.resolve();
    // If the user hits Ctrl+C before the background boot resolves, race it
    // out with a short timeout so the dashboard exits promptly even when
    // the Telegram API is hung (the abort above normally ends it at once).
    // After this race resolves the boot promise is "released" — any
    // handlers it has chained will still run, but they won't block process
    // exit because of the .finally(process.exit) below.
    const finishBoot = Promise.race([
      telegramBootPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    // Stop the peer poller, close the iroh endpoint (if boot or the Peers
    // dialog bound it) and release the endpoint lock, and stop every pending
    // send and fan-out. Raced like Telegram: under the n0 preset
    // close() can take about a second, and a stuck one must not hold up the
    // exit. What a send or fan-out cut off at the bound leaves behind is
    // described at shutdownPeerTransfers.
    const stopPeers = dashboard.shutdownPeerTransfers(peerService, undefined, line => terminalOutput.writeControl(`${line}\n`), force);
    // Flush layout save to disk before exiting, then release coordinator
    Promise.all([
      finishBounce,
      flushPendingSave().catch(() => { /* ignore write errors on exit */ }),
      stopTelegram.catch(() => { /* ignore — already raced */ }),
      stopOutbox.catch(() => { /* ignore — already raced */ }),
      finishBoot.catch(() => { /* ignore — boot was best effort */ }),
      disposeTelegramMonitor.catch(() => { /* ignore — already raced */ }),
      stopPeers.catch(() => { /* ignore — already raced */ }),
      stopScheduler.catch(() => { /* ignore — already raced */ }),
      stopPulls.catch(() => { /* ignore — bounded inside stopBackgroundPulls */ }),
    ]).then(() => {
      // Release coordinator ref — if last ref, kills the tmux session
      // and pauses all per-repo coordinators
      return releaseSystemCoordinator(pauseRepoCoordinators ? async () => {
        // Pause all per-repo coordinators when last watcher exits
        const agents = dashboard.watcher?.lastAgents ?? [];
        const coordinators = agents.filter(a => a.meta.agentType === REPO_COORDINATOR_TYPE);
        await Promise.all(coordinators.map(a => pauseAgent(a).catch(() => {})));
      } : undefined);
    }).finally(() => {
      process.exit(0);
    });
  };
  // `ib bounce` is a tool call in the coordinator's Claude session. Waiting
  // lets it return and Claude Code record the result before quitting kills
  // that session.
  process.on(BOUNCE_SIGNAL, () => {
    if (quitting || bounceStarted) return;
    bounceStarted = tgToken ? notifyBounceStarted() : Promise.resolve();
    logToWatchLog(`[bounce] quitting ib watch in ${BOUNCE_QUIT_DELAY_MS}ms`);
    setTimeout(() => quitDashboard(false), BOUNCE_QUIT_DELAY_MS);
  });
  // A move under way: the first Ctrl+C only says so; a second forces the quit.
  const onQuit = () => {
    const action = dashboard.ctrlC(peerService.movesUnderWay());
    if (action !== "warn") quitDashboard(true, action === "force");
  };
  dashboard.onQuit = onQuit;
  installDashboardInput(tui, {
    onInput: (data) => dashboard.handleInput(data),
    onQuit,
    filterTerminalResponse: colorDetection.inputFilter,
    typePickerKeyboard,
  });

  // Handle terminal resize. No tmux resize here: every agent + coordinator tmux
  // window is pinned to PINNED_TMUX_WIDTH and never follows the terminal. The
  // display panes reflow to the new terminal/pane width at render time via
  // WordWrapCache, so a SIGWINCH only needs a re-render (+ a log-cache refresh).
  process.stdout.on("resize", () => resizeDashboard(tui, dashboard));

  // Disable terminal mouse reporting so the emulator handles clicks natively
  // (drag-select, double-click word, ⌘C) and we never see mouse bytes on stdin.
  // Without this, a previously-running program can leave Ghostty in a legacy
  // mouse mode that streams \x1b[D (left-arrow) floods on every click.
  // Sequences: ?1000 (X10), ?1002 (button-event), ?1003 (any-event), ?1006 (SGR).
  terminalOutput.writeControl("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l");
  // Re-assert on exit in case anything inside the session re-enabled mouse mode.
  process.on("exit", () => {
    terminalOutput.writeControl("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l");
  });
  // The exit drain: the only terminal write through the writer that may
  // block, after every terminal "exit" listener. It runs after the [exit]
  // record (watch-crash.ts), terminal-cleanup's restores and the mouse-off
  // above, all of them after the quit's shutdown or the [crash] record, and
  // only then clears the watch-running flag, so warnings stay on watch.log
  // until the drain is done (SPEC §8.16). Nothing else here clears it.
  installExitDrain(terminalOutput);
  // A crash's text goes to stderr. When stderr is this same terminal, queue
  // it behind the restores instead: a direct write could block before
  // [exit] or land inside a part-written escape sequence. bounce.sh tees
  // stderr, so under it the text still goes straight to stderr.
  if (terminalOutput.kind === "tty" && sameTerminalAsStdout(2)) {
    crashHandlers.setCrashOutput((text) => terminalOutput.writeControl(text));
  }

  // From here on, any stderr/console.error write would corrupt the TUI.
  // logWarning() consults this flag to route warnings to watch.log instead.
  setWatchRunning(true);
  tui.start();
  typePickerKeyboard.start();
  logToWatchLog(`[startup] tui.start() called (+${Date.now() - bootStart}ms)`);
  colorDetection.queryColorScheme();
  dashboard.startPolling();
  logToWatchLog(`[startup] dashboard.startPolling() called, starting watcher (+${Date.now() - bootStart}ms)`);
  await watcher.start();
  logToWatchLog(`[startup] watcher.start() resolved (+${Date.now() - bootStart}ms)`);
  if (!quitting && !bounceStarted) void notifyBounceCompleted(watchParentPid);
  // Peering at boot, in the background like Telegram, once the first agent
  // tree has been drawn: a paired install binds the endpoint (taking the
  // endpoint lock first) and starts polling its peers. Starting it here keeps
  // the one-time addon-load stall out of the watcher's first scan, and means
  // the trusted link never answers with the empty pre-scan list. It never
  // throws; shutdown waits for the bind.
  void peerService.bootIfPaired();
  // Scheduled tasks (SPEC §21.2), once the watcher and the peer service are
  // up. The first tick, 30 s from now, also fires a run due in about the 90 s
  // before this moment (the grace before that tick; the gap of an
  // `ib bounce`), unless the previous `ib watch` claimed it. There is no tick
  // at once, so peer links can reconnect before a remote run. A remote task
  // starts through
  // the peer service as the New Agent form's start does (its human-caller
  // decision and connection checks), but outside the form's one-start slot,
  // so it neither waits for nor blocks a user's remote start.
  if (!quitting) {
    scheduler = new Scheduler({
      now: () => Date.now(),
      readTasks: readScheduledTasks,
      claimRun: claimScheduledRun,
      recordResult: recordScheduledRunResult,
      startLocal: (task, prompt) => startLocalScheduledAgent(task, prompt, { listRepos, newAgent }),
      startRemote: (task, prompt, signal) => peerService.startRemoteAgent(task.machine!, {
        repo: task.repo, type: task.agentType, prompt, autoRetire: task.autoRetire,
      }, { signal }),
      // From the last endpoint-lock outcome, not the status: the 30 s lock
      // poll's bind reads `starting` while it asks the owner's lock again.
      remoteRunsHere: () => !peerService.endpointOwnedElsewhere,
      machineName: machine,
      targetName: (id) => {
        if (id === null) return machine;
        const view = peerService.view();
        return [...view.links, ...view.peers].find(peer => peer.id === id)?.name ?? shortPeerId(id);
      },
      log: logToWatchLog,
      notice: (text, kind) => dashboard.setNotice(text, kind),
      refresh: () => { void dashboard.watcher?.refresh(); },
    });
    scheduler.start();
    // The orphan scan (SPEC §8.3), once 5 s from now and then hourly. One
    // timer for the whole process, not one per repo: the scan reads the whole
    // process table. Off the render path; a failure is logged, never thrown.
    orphanScanTimer = startOrphanScanTimer({ scan: () => scanAndKillOrphans(), log: logToWatchLog });
  }
}
