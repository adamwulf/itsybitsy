/**
 * Pane mode management, RightPaneComponent, and async content loading.
 * Extracted from dashboard.ts.
 */

import type { Component } from "@mariozechner/pi-tui";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import type { InputFieldComponent } from "./input-field";
import type { Agent, FlatEntry, PendingQuestion, DenialEntry, RemoteEntry, LogWindow } from "../agents";
import type { RepoHealthReport } from "../health-check";
import { getResolvableWarnings } from "../health-check";
import { readAgentLog, readAgentFileWindow, statAgentFileSize, statAgentLogSize, readAgentPrompt, parseDenials, resolveAgentIcon, readLogTail } from "../agents";
import { join } from "node:path";
import { getCoordinatorHome } from "../coordinator";
import { suggestedAddress } from "../resolve-target";
import { diffAgent, statusAgent } from "../ib-commands";
import { approvalRefusal, readAgentPolicy } from "../agent-permissions";
import { DEFAULT_MERGE_BASE, mergeBaseHashLabel } from "../merge-base";
import { isCollectorAlert } from "../peers/agent-reads";
import { wrapLines, wordWrapLines } from "./wrap";
import { CaptureView } from "./capture-view";
import { closeOsc8 } from "../hyperlinks";
import { metadataCliOrClaude } from "../agent-cli";
import { getStateColors } from "./color-scheme";
import { displayState, computeStateColWidth, AGE_COL_WIDTH, favoriteStar } from "./agent-tree";
import { buildFocusSeparator } from "./focus";
import { RESET, BOLD, DIM, RED, GREEN, CYAN, REVERSE, DIM_GRAY, YELLOW } from "./colors";
import { formatSandboxDisplay } from "./sandbox-format";
import { DenialsPane, localDenialsKey, REMOTE_DENIALS_POLICY, type DenialsPolicy, type DenialsView } from "./denials-pane";
import { localAgentKey } from "./row-keys";
import { ScheduledMessages } from "./scheduled-messages";
import { FALLBACK_MACHINE_NAME } from "../machine-name";

// From AGENT LOG, `n` steps back to SCHEDULED MESSAGES (when available)
// or WATCHDOG LOG. `p` steps forward to INITIAL PROMPT.
export const PANE_MODES = [
  "PROXY LOG", "WATCHDOG LOG", "SCHEDULED MESSAGES", "AGENT LOG", "INITIAL PROMPT", "DENIALS", "TREE", "ERRORS", "DIFF", "QUESTIONS", "STATUS", "REPO",
] as const;
export type PaneMode = (typeof PANE_MODES)[number];

// Both coordinators lack a private Git worktree. Only repo coordinators
// have prompt.txt, a per-agent watchdog and a sandbox proxy.
export type CoordinatorView = "TMUX" | "DASHBOARD" | PaneMode;
export const SYSTEM_VIEWS: readonly CoordinatorView[] = [
  "TMUX", "DASHBOARD", "AGENT LOG", "DENIALS", "TREE", "ERRORS", "QUESTIONS", "SCHEDULED MESSAGES",
];
export const REPO_VIEWS: readonly PaneMode[] = [
  "REPO", "SCHEDULED MESSAGES", "AGENT LOG", "INITIAL PROMPT", "DENIALS", "TREE", "ERRORS", "QUESTIONS", "PROXY LOG", "WATCHDOG LOG",
];
const AGENT_VIEWS = PANE_MODES.filter(mode => mode !== "REPO");

/** modeIndex of the startup pane (AGENT LOG). */
export const DEFAULT_MODE_INDEX: number = PANE_MODES.indexOf("AGENT LOG");

export const FULL_WIDTH_MODES: Set<PaneMode> = new Set(["DENIALS", "ERRORS", "DIFF", "QUESTIONS", "REPO"]);
export const TOP_ANCHORED_MODES: Set<PaneMode> = new Set(["DIFF", "ERRORS", "STATUS", "QUESTIONS", "REPO", "DENIALS"]);
const AGENT_SPECIFIC_MODES: Set<PaneMode> = new Set(["AGENT LOG", "WATCHDOG LOG", "PROXY LOG", "INITIAL PROMPT", "DENIALS", "DIFF", "STATUS"]);

/**
 * A tail-windowed log pane mode: the file it shows and the RightPaneComponent
 * fields that hold its loaded window. Each mode has its own fields so the log
 * modes never show each other's content.
 */
interface TailLogSlot {
  /** File name in the agent's storage dir */
  fileName: string;
  contentKey: "agentLogContent" | "watchdogLogContent" | "proxyLogContent";
  windowKey: "loadedLogWindow" | "loadedWatchdogLogWindow" | "loadedProxyLogWindow";
  loadingKey: "agentLogLoading" | "watchdogLogLoading" | "proxyLogLoading";
}

/** Bottom-anchored, word-wrapped log modes that share loadTailLog. */
export type TailLogMode = "AGENT LOG" | "WATCHDOG LOG" | "PROXY LOG";

const TAIL_LOG_SLOTS: Record<TailLogMode, TailLogSlot> = {
  "AGENT LOG": {
    fileName: "agent.log",
    contentKey: "agentLogContent",
    windowKey: "loadedLogWindow",
    loadingKey: "agentLogLoading",
  },
  "WATCHDOG LOG": {
    fileName: "watchdog.log",
    contentKey: "watchdogLogContent",
    windowKey: "loadedWatchdogLogWindow",
    loadingKey: "watchdogLogLoading",
  },
  "PROXY LOG": {
    fileName: "sandbox-proxy.log",
    contentKey: "proxyLogContent",
    windowKey: "loadedProxyLogWindow",
    loadingKey: "proxyLogLoading",
  },
};

export function isTailLogMode(mode: PaneMode): mode is TailLogMode {
  return Object.hasOwn(TAIL_LOG_SLOTS, mode);
}

function wrapsPaneLines(mode: PaneMode): boolean {
  return isTailLogMode(mode) || mode === "INITIAL PROMPT" || mode === "QUESTIONS" || mode === "ERRORS";
}

/** The window a tail-log load asks for, with an optional request for the oldest rows. */
export interface PaneWindowRequest {
  rows: number;
  scrollOffset: number;
  bufferRows: number;
  /** Read through to the oldest rows the reader can provide. */
  oldest?: true;
}

/**
 * DENIALS as a reader returns them. `counts` is the whole log's when `entries`
 * may hold only its newest entries (a remote read, SPEC §20.4); null means
 * `entries` is every entry, and the pane counts them itself.
 */
export interface PaneDenials {
  entries: DenialEntry[];
  counts: { total: number; alerts: number } | null;
}

/** A local agent's policy; a failed read still lists the denials, with nothing to approve. */
async function localDenialsPolicy(agent: Agent): Promise<DenialsPolicy> {
  const refusal = approvalRefusal(agent);
  if (refusal) return { policy: null, refusal };
  try {
    return { policy: await readAgentPolicy(agent), refusal: null };
  } catch (err) {
    return { policy: null, refusal: `Could not read the agent's policy: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * A reader's answer to a request it did not start: nothing was read. A
 * remote reader checks, as each request starts, that the mode it serves still
 * shows (SPEC §20.5). A loader that meets it shows and caches nothing, keeps
 * the mode's content, and clears its loading flag, so the mode's next load
 * reads again.
 */
export class PaneReadSkipped extends Error {
  constructor() {
    super("Read skipped");
    this.name = "PaneReadSkipped";
  }
}

/**
 * Where the right pane's agent modes read from (plan Phase 8): a local agent's
 * files and git (localPaneReader), or a paired machine's agent over the peer
 * link (remote-pane-reader.ts). loadDiff, loadStatus, loadTailLog and
 * loadDenials run against one, so a local and a remote agent share the mode
 * code, and no loader is given a remote target as an `Agent`. Each request
 * serves one mode; a reader may decline to start one ({@link PaneReadSkipped}).
 */
export interface PaneReader {
  /** The agent's fully qualified id: `currentAgentKey` while it is selected. */
  readonly key: string;
  /** A local log can be read all the way to its first line. */
  readonly isLocal?: true;
  /** DIFF's text before colouring: `diffAgent`'s stdout, else its stderr, else `(no output)`. */
  diff(): Promise<string>;
  /** STATUS's text, the same way from `statusAgent`. */
  status(): Promise<string>;
  /** The size of `mode`'s log file, or null when it does not exist. */
  fileSize(mode: TailLogMode): Promise<number | null>;
  /** The tail window of `mode`'s log file, as `readAgentFileWindow` reads it. */
  readWindow(mode: TailLogMode, request: PaneWindowRequest): Promise<LogWindow>;
  /** DENIALS' read of agent.log's size, by which it decides whether to read the denials again; null when it does not exist. */
  denialsLogSize(): Promise<number | null>;
  /** `parseDenials` over the whole agent.log. */
  denials(): Promise<PaneDenials>;
  /** A local agent's policy. It can change while agent.log does not, so each DENIALS load reads it. */
  denialsPolicy?(): Promise<DenialsPolicy>;
}

/** A command's display text, as the DIFF and STATUS panes show it. */
function commandText(result: { stdout: string; stderr: string }): string {
  return result.stdout || result.stderr || "(no output)";
}

/** A local agent's reader: exactly the calls its loaders made before readers existed. `key` is its full id. */
export function localPaneReader(agent: Agent, key: string): PaneReader {
  return {
    key,
    isLocal: true,
    diff: async () => commandText(await diffAgent(agent)),
    status: async () => commandText(await statusAgent(agent)),
    fileSize: (mode) => statAgentFileSize(agent, TAIL_LOG_SLOTS[mode].fileName),
    readWindow: (mode, request) => readAgentFileWindow(agent, TAIL_LOG_SLOTS[mode].fileName, request),
    denialsLogSize: () => statAgentLogSize(agent),
    denials: async () => ({ entries: parseDenials(await readAgentLog(agent)), counts: null }),
    denialsPolicy: () => localDenialsPolicy(agent),
  };
}

// @system has a hook log in its home, but no repository agent record, worktree
// or frozen sandbox policy. Never resolve its reads through a selected repo.
export const SYSTEM_PANE_KEY = "__coordinator__";
export function systemPaneReader(): PaneReader {
  const log = Bun.file(join(getCoordinatorHome(), "agent.log"));
  const size = async () => await log.exists() ? log.size : null;
  return {
    key: SYSTEM_PANE_KEY,
    isLocal: true,
    diff: async () => "The system coordinator has no worktree",
    status: async () => "The system coordinator has no worktree",
    fileSize: size,
    readWindow: async (_, request) => readLogTail("agent.log", request, await size(), (a, b) => log.slice(a, b).text()),
    denialsLogSize: size,
    denials: async () => ({ entries: await log.exists() ? parseDenials((await log.text()).split("\n")) : [], counts: null }),
    denialsPolicy: async () => ({ policy: null, refusal: "@system has no sandbox to refresh. Review system-coordinator.md and _all.md for its hook permissions." }),
  };
}

/** A failed read's reason, drawn in red where the mode had nothing to show (RemotePrompt's rule). */
function readFailure(err: unknown, fallback: string): string[] {
  const reason = err instanceof Error ? err.message : String(err);
  return [`${RED}${reason || fallback}${RESET}`];
}

/** Colorize diff output lines */
export function colorizeDiff(lines: string[]): string[] {
  return lines.map((line) => {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")) {
      return `${DIM}${line}${RESET}`;
    } else if (line.startsWith("+")) {
      return `${GREEN}${line}${RESET}`;
    } else if (line.startsWith("-")) {
      return `${RED}${line}${RESET}`;
    }
    return line;
  });
}

/** Colorize agent log lines — dim timestamps, cyan bracket markers */
export function colorizeLog(lines: string[]): string[] {
  return lines.map((line) => {
    const sandbox = /^(\[\d{4}-[^\]]*\]) (\[Sandbox(?:Proxy)?\] .*)$/.exec(line);
    if (sandbox) return `${DIM}${sandbox[1]}${RESET} ${formatSandboxDisplay(sandbox[2]!)}`;
    const timestamp = /^\[\d{4}-[^\]]*\]/.exec(line)?.[0];
    if (!timestamp) return line;
    let result = DIM + timestamp + RESET;
    let start = timestamp.length;
    // Commands in denial entries can be many kilobytes. Scan forward once,
    // including when a command contains a run of unmatched opening brackets.
    for (let open = line.indexOf("[", start); open !== -1; open = line.indexOf("[", start)) {
      const close = line.indexOf("]", open + 1);
      if (close === -1) break;
      const marker = line.slice(open, close + 1);
      result += line.slice(start, open) + (marker === "[]" ? marker : CYAN + marker + RESET);
      start = close + 1;
    }
    return result + line.slice(start);
  });
}

/** Format a single agent row for TREE/REPO display. A favorite gets the
 *  yellow ★ between its icon and id (`<icon> ★ <id>`). */
export function formatAgentRow(
  agent: Agent, connector: string, stateColWidth: number, isFavorite: boolean = false, scheduled = false,
): string {
  const icon = resolveAgentIcon(agent.meta);
  const state = displayState(agent.state);
  const stateColor = getStateColors()[state] ?? getStateColors().unknown;
  const promptText = (agent.meta.summary ?? agent.meta.prompt).replace(/\n/g, " ");
  const coloredState = `${stateColor}${state}${RESET}${" ".repeat(Math.max(0, stateColWidth - state.length))}`;
  const paddedAge = agent.age.padStart(AGE_COL_WIDTH);
  return `${connector}${icon} ${favoriteStar(isFavorite)}${agent.id}${scheduled ? " ⏱" : ""}  ${coloredState}  ${paddedAge}  ${agent.meta.model}  ${promptText}`;
}

/**
 * Tracks the tail-window of a log file currently loaded into RightPaneComponent
 * (agent.log → agentLogContent, watchdog.log → watchdogLogContent,
 * sandbox-proxy.log → proxyLogContent).
 * Used by loadTailLog() to skip re-reads when the cached window already covers the requested view.
 */
export interface LoadedLogWindow {
  /** The agent's fully qualified id (SPEC §17.1): the same id in another repo is another agent. */
  agentKey: string;
  /**
   * Total file size at the time of the last read (cache invalidation key);
   * null when the cached content is the "No <file> found" placeholder.
   */
  fileSize: number | null;
  /** True if the read started at byte 0 — entire file is in memory, no further reads needed */
  atTop: boolean;
  /** Number of lines currently held in the matching content field */
  loadedLineCount: number;
  /** displayHeight at the time of the last read (used to detect resize-driven reloads) */
  displayHeight: number;
  /** scrollOffset at the time of the last read */
  scrollOffset: number;
  /** bufferRows used at the time of the last read (used to size the safety margin) */
  bufferRows: number;
  /** This read already reached the reader's oldest available rows. */
  oldest?: true;
}

/** Right pane content component */
export class RightPaneComponent implements Component {
  readonly scheduled = new ScheduledMessages();
  scheduledFocused = false;
  mode: PaneMode = "AGENT LOG";
  agent: Agent | null = null;
  selectedRepo: Extract<import("./selection").Selection, { kind: "repo-header" }> | null = null;
  questions: PendingQuestion[] = [];
  allAgents: FlatEntry[] = [];
  /** Fully qualified ids of the favorite agents — the TREE/REPO rows show a ★
   *  for these (no filtering here). The dashboard hands over the Agents tree's set. */
  favoriteAgentIds: ReadonlySet<string> = new Set();
  /** This machine's name, as the Agents tree's (the dashboard sets both). */
  machineName: string = FALLBACK_MACHINE_NAME;

  private agentRow(agent: Agent, connector: string, stateWidth: number): string {
    const key = localAgentKey(this.machineName, agent);
    return formatAgentRow(agent, connector, stateWidth, this.favoriteAgentIds.has(key), this.scheduled.keys.has(key));
  }
  scrollOffset = 0;
  displayHeight = 20;
  agentLogContent: string[] | null = null;
  /**
   * Bookkeeping for the tail-window currently loaded into agentLogContent.
   * Used by loadAgentLog() to decide whether a re-read is needed.
   */
  loadedLogWindow: LoadedLogWindow | null = null;
  /** Guard so concurrent loadAgentLog calls don't stomp on each other */
  agentLogLoading = false;
  /** WATCHDOG LOG counterparts of agentLogContent / loadedLogWindow / agentLogLoading (watchdog.log) */
  watchdogLogContent: string[] | null = null;
  loadedWatchdogLogWindow: LoadedLogWindow | null = null;
  watchdogLogLoading = false;
  /** PROXY LOG counterparts of agentLogContent / loadedLogWindow / agentLogLoading (sandbox-proxy.log) */
  proxyLogContent: string[] | null = null;
  loadedProxyLogWindow: LoadedLogWindow | null = null;
  proxyLogLoading = false;
  promptContent: string[] | null = null;
  denialsContent: DenialEntry[] | null = null;
  /** The whole log's counts when denialsContent may be only its newest entries (PaneDenials); null: count denialsContent. */
  denialsCounts: PaneDenials["counts"] = null;
  denialsPolicy: DenialsPolicy = REMOTE_DENIALS_POLICY;
  /** The list DENIALS draws from denialsContent, with its cursor and selection. */
  readonly denials = new DenialsPane();
  /** What the next render does first: scroll to the cursor (j/k), or bring the cursor along (a scroll). */
  private denialsNext: "reveal" | "follow" | null = null;
  /** A failed DENIALS read's reason, in red, shown only while denialsContent is null. */
  denialsError: string[] | null = null;
  denialsLoading = false;
  loadedDenialsLog: { agentKey: string; fileSize: number } | null = null;
  errors: string[] = [];
  orphanedTmuxSessions: string[] = [];
  healthReport: RepoHealthReport | undefined = undefined;
  /** Full hash of the selected repo's merge base branch (§8.11); null draws no row. */
  repoMainHead: string | null = null;
  /** The selected repo's merge base branch (§3.8), which labels the hash. */
  repoMergeBase: string = DEFAULT_MERGE_BASE;
  diffContent: string[] | null = null;
  diffLoading = false;
  statusContent: string[] | null = null;
  statusLoading = false;
  questionsSelectedIndex = 0;
  questionsFocused = false;
  // Per-repo coordinator state. Although these fields live on
  // RightPaneComponent, REPO mode is a full-width pane mode (see
  // FULL_WIDTH_MODES) — its render call receives the full main width
  // (`mainWidth`), and the per-repo coordinator's tmux session is sized to
  // `mainWidth`, matching the system coordinator. The fields are colocated
  // here because the existing render call site is `rightPane.render(...)`,
  // not because the coordinator is right-pane-scoped.
  /**
   * The per-repo coordinator's capture with its memoized chrome slice and
   * word-wrap, the same view as the center tmux pane's (capture-view.ts).
   * Word-wrap (not char-wrap) keeps this pane consistent with the center pane
   * and avoids mid-word breaks. The chrome slice is used when our input overlay
   * is shown, to trim the coordinator's own input box and surface its status
   * bar below our input — matching the system coordinator's behavior.
   */
  readonly repoCoordinatorView = new CaptureView();

  /** The REPO pane's displayed capture, including the history snapshot while browsing. */
  get repoCoordinatorOutput(): string | null {
    return this.repoCoordinatorView.raw;
  }

  set repoCoordinatorOutput(raw: string | null) {
    this.repoCoordinatorView.raw = raw || null;
  }
  /**
   * Status lines (the coordinator's chrome below its input separator) surfaced
   * when our input overlay is shown; the caller (renderRepoWithCoordinator)
   * appends these below the input field, exactly like the system coordinator.
   * Empty when the input overlay isn't shown.
   */
  repoCoordinatorStatusLines: string[] = [];
  /** Whether the per-repo coordinator poller has completed at least one poll */
  repoCoordinatorHasPolled = false;
  /** Height offset for the coordinator split in REPO mode (positive = more coordinator). Splits the full main area vertically between repo info and coordinator tmux. */
  repoCoordinatorHeightOffset = 0;
  scrollRepoCoordinator(delta: number): void {
    this.repoCoordinatorView.scrollBy(delta);
  }
  /** The coordinator agent for the selected repo (if any) */
  repoCoordinatorAgent: Agent | null = null;
  systemCoordinatorSelected = false;

  get hasDenialsTarget(): boolean {
    return !!(this.agent || this.repoCoordinatorAgent || this.remoteAgent || this.systemCoordinatorSelected);
  }

  /** Input field for sending messages to the per-repo coordinator */
  repoCoordinatorInputField: InputFieldComponent | null = null;
  /** Whether the per-repo coordinator panel is focused */
  repoCoordinatorFocused = false;
  private content: string[] = [];

  /**
   * The selected remote agent row (SPEC §20.5); `agent` is then null. The
   * agent modes draw it as they draw `agent`, from what its reader (PaneCtx)
   * or the dashboard's RemotePrompt fills in, and QUESTIONS lists its questions.
   */
  remoteAgent: Extract<RemoteEntry, { kind: "remote-agent" }> | null = null;

  /**
   * Return questions filtered by the currently selected agent (by repo and id:
   * the same id in another repo is another agent). A local agent never gets a
   * peer's question, even with the same path and id; a remote agent gets its
   * own peer's. If no agent, return all.
   */
  get filteredQuestions(): PendingQuestion[] {
    const agent = this.agent;
    const remote = this.remoteAgent;
    if (remote) {
      return this.questions.filter((q) => q.peer?.id === remote.peerId
        && q.peer.repo === remote.remote.repoRegistryName && q.agent === remote.remote.id);
    }
    if (!agent) return this.questions;
    return this.questions.filter((q) => !q.peer && q.agent === agent.id && q.repoPath === agent.repoPath);
  }

  /**
   * Clear all per-repo coordinator display state (output, poll flag, scrollback,
   * and the memoized word-wrap). Called when the selected repo/coordinator
   * changes so a stale wrap can't survive into the next coordinator's pane.
   */
  resetRepoCoordinator(): void {
    this.repoCoordinatorView.reset();
    this.repoCoordinatorHasPolled = false;
    this.repoCoordinatorStatusLines = [];
  }

  /**
   * The tail-log modes whose content is a failed read's reason, shown because
   * nothing had loaded yet (loadTailLogFrom). Such a mode has loaded nothing,
   * so its next load reads again, AGENT LOG's included.
   */
  readonly tailLogFailures = new Set<TailLogMode>();
  readonly tailLogLoads = new Map<TailLogMode, Promise<void>>();
  private pendingLogJump: { oldest: boolean; steps: number[] } | null = null;
  private browsingLocalLog = false;
  /** An edge follows content and layout updates. Subsequent steps use known bounds. */
  private scrollIntent: { position: "min" | "max" | "steps"; repoPath: string | undefined } | null = null;
  private scrollWidth = 0;

  /** Clear every tail-log mode's content, cached window, loading flag and failure (agent selection changed). */
  resetTailLogs(): void {
    for (const slot of Object.values(TAIL_LOG_SLOTS)) {
      this[slot.contentKey] = null;
      this[slot.windowKey] = null;
      this[slot.loadingKey] = false;
    }
    this.tailLogFailures.clear();
    this.tailLogLoads.clear();
    this.pendingLogJump = null;
    this.browsingLocalLog = false;
    this.scrollIntent = null;
  }

  /** Drop a tail-log mode's cached window when a different viewport may need more rows. */
  invalidateTailLogWindow(mode: TailLogMode): void {
    const slot = TAIL_LOG_SLOTS[mode];
    // A resize cannot expose older rows once the read reached the reader's limit.
    if (!this[slot.windowKey]?.oldest && !this.holdsLocalLogWindow(mode)) this[slot.windowKey] = null;
  }

  /**
   * The per-repo coordinator's capture view, sliced by the detector for its
   * CLI. agy coordinators are rejected (D11), so the CLI is never agy in
   * practice; it is taken from the model anyway so a future agy coordinator
   * can't silently mis-slice.
   */
  private repoCoordinatorCapture(): CaptureView {
    this.repoCoordinatorView.cli = metadataCliOrClaude(this.repoCoordinatorAgent?.meta.model);
    return this.repoCoordinatorView;
  }

  invalidate(): void {}

  setMode(mode: PaneMode) {
    // The dashboard reselects REPO when refreshing the same header. Preserve
    // the intent there and on a refresh of any other still-selected mode.
    if (!this.scrollIntent || mode !== this.mode || this.scrollIntent.repoPath !== this.selectedRepo?.repoPath) {
      this.pendingLogJump = null;
      this.browsingLocalLog = false;
      this.scrollIntent = null;
      this.scrollOffset = 0;
    }
    this.mode = mode;
    this.updateContent();
  }

  scrollBy(delta: number): void {
    if (delta === 0) return;
    this.denialsNext = "follow";
    if (this.pendingLogJump?.oldest) {
      // Replay against the final window, whose bounds may differ from the current one's.
      this.pendingLogJump.steps.push(delta);
    } else if (delta > 0) {
      this.pendingLogJump = null;
    }
    const limit = this.scrollStepLimit();
    if (limit !== null) this.scrollOffset = this.resolveScrollOffset(limit);
    const position = this.scrollIntent?.position;
    if (this.scrollIntent && ((position === "max" && delta < 0) || (position === "min" && delta > 0))) {
      this.scrollIntent.position = "steps";
    }
    this.scrollOffset = Math.min(limit ?? Infinity, Math.max(0, this.scrollOffset + delta));
    if (this.scrollOffset === 0) this.browsingLocalLog = false;
  }

  private scrollStepLimit(): number | null {
    if (this.scrollIntent === null) return null;
    if (isTailLogMode(this.mode)) {
      const loaded = this[TAIL_LOG_SLOTS[this.mode].windowKey];
      // Ordinary scrolling can ask the reader for rows beyond a partial tail window.
      if (!loaded?.atTop && !loaded?.oldest) return null;
    }
    return this.maxScrollOffset(this.scrollWidth);
  }

  private resolveScrollOffset(limit: number): number {
    if (this.scrollIntent?.position === "max") return limit;
    if (this.scrollIntent?.position === "min") return 0;
    return Math.min(this.scrollOffset, limit);
  }

  holdsLocalLogWindow(mode: TailLogMode): boolean {
    return this.mode === mode && this.browsingLocalLog && this.scrollOffset > 0;
  }

  /** Move to the same offset limit as repeated presses of the scroll key. */
  async jumpToEdge(ctx: PaneCtx, up: boolean, width: number): Promise<void> {
    this.pendingLogJump = null;
    this.browsingLocalLog = false;
    const mode = this.mode;
    this.updateContent();
    this.scrollIntent = { position: up ? "max" : "min", repoPath: this.selectedRepo?.repoPath };
    this.scrollWidth = width;
    this.denialsNext = "follow";
    this.scrollOffset = up ? this.maxScrollOffset(width) : 0;
    ctx.tui?.requestRender();

    if (!isTailLogMode(mode)) return;
    const reader = selectedPaneReader(ctx);
    if (!reader || reader.key !== ctx.currentAgentKey) return;

    // Finish any outstanding read before checking the file size for this jump.
    const jump = { oldest: up, steps: [] as number[] };
    this.pendingLogJump = jump;
    const current = () => this.pendingLogJump === jump && this.mode === mode && ctx.currentAgentKey === reader.key;
    let active = this.tailLogLoads.get(mode);
    while (active && current()) {
      await active;
      active = this.tailLogLoads.get(mode);
    }
    if (!current()) return;
    if (!up) {
      this.pendingLogJump = null;
      await loadTailLogFrom(ctx, reader, mode);
      return;
    }
    await loadTailLogFrom(ctx, reader, mode, true);
    if (!current()) return;
    this.pendingLogJump = null;
    const limit = this.maxScrollOffset(this.scrollWidth);
    this.scrollOffset = jump.steps.reduce((offset, step) => Math.max(0, Math.min(limit, offset + step)), limit);
    // Keep the local snapshot stable while browsing it, even as the file grows.
    const loaded = this[TAIL_LOG_SLOTS[mode].windowKey];
    this.browsingLocalLog = !!(reader.isLocal && loaded?.agentKey === reader.key && loaded.atTop && this.scrollOffset > 0);
    ctx.tui?.requestRender();
    if (jump.steps.length > 0 && this.scrollOffset === 0) await loadTailLogFrom(ctx, reader, mode);
  }

  private maxScrollOffset(width: number): number {
    if (this.mode === "DENIALS") {
      const view = this.denialsView(width);
      return Math.max(0, view.rows.length - this.denialsListHeight(view));
    }
    const height = this.mode === "REPO" ? this.computeRepoCoordinatorSplit().repoHeight : Math.max(1, this.displayHeight);
    return Math.max(0, this.content.length - height);
  }

  /** The selected repo's merge base hash. A name longer than `Main` gets its own row, so the hash is not cut. */
  private repoHashRows(): string[] {
    if (!this.repoMainHead) return [];
    const name = mergeBaseHashLabel(this.repoMergeBase);
    const label = `${DIM}${name}:${RESET}`;
    return name.length > "Main".length ? [label, this.repoMainHead] : [`${label} ${this.repoMainHead}`];
  }

  private buildRepoSummary(): string[] {
    const { repoName, repoPath } = this.selectedRepo!;
    const repoAgents = this.allAgents.filter(
      (f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent" && f.agent.repoPath === repoPath
    );
    const stateCounts = new Map<string, number>();
    for (const { agent } of repoAgents) {
      stateCounts.set(agent.state, (stateCounts.get(agent.state) ?? 0) + 1);
    }
    const lines: string[] = [];
    const triangle = repoAgents.length ? "▾" : "▸";
    lines.push(`${BOLD}${triangle} ${repoName}${RESET}`);
    lines.push("");
    if (repoPath) {
      const encodedPath = repoPath.replace(/%/g, "%25").replace(/ /g, "%20").replace(/#/g, "%23").replace(/\?/g, "%3F");
      const hyperlink = `\x1b]8;;file://${encodedPath}\x07${repoPath}\x1b]8;;\x07`;
      lines.push(`${DIM}Path:${RESET} ${hyperlink}`);
      lines.push(...this.repoHashRows());
      lines.push("");
    }
    lines.push(`${BOLD}Agents: ${repoAgents.length}${RESET}`);
    if (stateCounts.size > 0) {
      for (const [state, count] of stateCounts) {
        const stateColor = getStateColors()[state] ?? getStateColors().unknown;
        lines.push(`  ${stateColor}${state}${RESET}: ${count}`);
      }
    }
    return lines;
  }

  updateContent() {
    // When a repo header is selected, show repo summary for agent-specific modes
    const local = this.agent ?? this.repoCoordinatorAgent;
    if (this.selectedRepo && !local) {
      if (AGENT_SPECIFIC_MODES.has(this.mode)) {
        this.content = this.buildRepoSummary();
        return;
      }
    }

    // A local or a remote agent: the agent modes draw either one with the same code (plan Phase 8).
    const hasAgent = this.hasDenialsTarget;
    switch (this.mode) {
      case "AGENT LOG":
      case "WATCHDOG LOG":
      case "PROXY LOG": {
        const slot = TAIL_LOG_SLOTS[this.mode];
        this.content = this[slot.contentKey]
          ?? (hasAgent
            ? [`${DIM}Loading ${slot.fileName}...${RESET}`]
            : [`${DIM}No agent selected${RESET}`]);
        break;
      }
      case "INITIAL PROMPT":
        if (!hasAgent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (this.promptContent) { this.content = [`${BOLD}Prompt:${RESET}`, "", ...this.promptContent]; }
        else { this.content = [`${DIM}Loading prompt.txt...${RESET}`]; }
        break;
      case "DENIALS":
        if (!hasAgent || !this.denialsContent) this.denials.clear();
        if (!hasAgent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (!this.denialsContent) { this.content = this.denialsError ?? [`${DIM}Loading denials...${RESET}`]; }
        else {
          // denialsView draws the list itself.
          this.content = [];
          const key = this.systemCoordinatorSelected ? SYSTEM_PANE_KEY
            : local ? localDenialsKey(local) : `\0${this.remoteAgent!.peerId}\0${this.remoteAgent!.remote.id}`;
          this.denials.setDenials(key, this.denialsContent, this.denialsPolicy);
        }
        break;
      case "TREE": {
        const treeStateColWidth = computeStateColWidth(this.allAgents);
        this.content = this.allAgents
          .filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent")
          .map(({ agent, connector }) => this.agentRow(agent, connector, treeStateColWidth));
        if (this.content.length === 0) this.content = [`${DIM}No agents${RESET}`];
        break;
      }
      case "ERRORS": {
        const totalErrors = this.errors.length + this.orphanedTmuxSessions.length;
        if (totalErrors === 0) { this.content = [`${DIM}No errors${RESET}`]; }
        else {
          const hints: string[] = [];
          if (this.errors.length > 0) hints.push("'c' to clear");
          if (this.orphanedTmuxSessions.length > 0) hints.push("Enter to kill orphan");
          this.content = [`${DIM}${totalErrors} error(s) — ${hints.join(", ")}${RESET}`, ""];
          this.content.push(...this.errors);
          if (this.orphanedTmuxSessions.length > 0) {
            if (this.errors.length > 0) this.content.push("");
            this.content.push(`${BOLD}Orphaned tmux sessions:${RESET}`);
            for (const session of this.orphanedTmuxSessions) {
              this.content.push(`  ${RED}⚠${RESET} ${session} ${DIM}(no matching agent)${RESET}`);
            }
          }
        }
        break;
      }
      case "DIFF":
        if (!hasAgent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (this.diffLoading) { this.content = [`${DIM}Loading diff...${RESET}`]; }
        else if (this.diffContent) { this.content = this.diffContent; }
        else { this.content = [`${DIM}Loading diff...${RESET}`]; }
        break;
      case "SCHEDULED MESSAGES":
        this.content = []; // Render the selection window at the live pane height.
        break;
      case "STATUS":
        if (!hasAgent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (this.statusLoading) { this.content = [`${DIM}Loading status...${RESET}`]; }
        else if (this.statusContent) { this.content = this.statusContent; }
        else { this.content = [`${DIM}Loading status...${RESET}`]; }
        break;
      case "REPO": {
        if (!this.selectedRepo) { this.content = [`${DIM}No repo selected${RESET}`]; break; }
        const { repoPath } = this.selectedRepo;
        this.content = [];
        if (repoPath) {
          const encodedPath = repoPath.replace(/%/g, "%25").replace(/ /g, "%20").replace(/#/g, "%23").replace(/\?/g, "%3F");
          const hyperlink = `\x1b]8;;file://${encodedPath}\x07${repoPath}\x1b]8;;\x07`;
          this.content.push(`${DIM}Path:${RESET} ${hyperlink}`);
          this.content.push(...this.repoHashRows());
          this.content.push("");
        }
        const repoAgents = this.allAgents.filter(
          (f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent" && f.agent.repoPath === repoPath
        );
        if (repoAgents.length === 0) {
          this.content.push(`${DIM}No agents${RESET}`);
        } else {
          const repoStateColWidth = computeStateColWidth(this.allAgents);
          for (const { agent, connector } of repoAgents) {
            this.content.push(this.agentRow(agent, connector, repoStateColWidth));
          }
        }
        // Health check section
        this.content.push("");
        this.content.push(`${DIM}─── Health ───${RESET}`);
        if (this.healthReport && this.healthReport.warnings.length > 0) {
          // Sort: errors first, then warnings, then info
          const severityOrder: Record<string, number> = { error: 0, warning: 1, info: 2 };
          const sorted = [...this.healthReport.warnings].sort(
            (a, b) => (severityOrder[a.severity] ?? 3) - (severityOrder[b.severity] ?? 3)
          );
          for (const w of sorted) {
            const icon = w.severity === "error" ? "🔴" : w.severity === "warning" ? "⚠️" : "ℹ️";
            this.content.push(`${icon} ${w.message}`);
            if (w.fix) {
              this.content.push(`${DIM}   Fix: ${w.fix}${RESET}`);
            }
          }
        } else {
          this.content.push("✅ No configuration issues detected");
        }
        this.content.push("");
        const fixHint = this.healthReport && getResolvableWarnings(this.healthReport.warnings).length > 0 ? "    f: fix" : "";
        this.content.push(`${DIM}  w: open folder    G: open in terminal    D: remove repo${fixHint}${RESET}`);
        break;
      }
      case "QUESTIONS": {
        const filtered = this.filteredQuestions;
        if (filtered.length === 0) {
          const remote = this.remoteAgent;
          const label = remote
            ? `${DIM}No pending questions for ${remote.peerName}/${remote.remote.id}${RESET}`
            : this.agent
              ? `${DIM}No pending questions for ${this.agent.id}${RESET}`
              : `${DIM}No pending questions${RESET}`;
          this.content = [label];
        } else {
          this.content = [];
          for (let i = 0; i < filtered.length; i++) {
            const q = filtered[i]!;
            const isSel = i === this.questionsSelectedIndex;
            const showHighlight = isSel && this.questionsFocused;
            const sel = isSel ? (showHighlight ? `${REVERSE}> ` : `${GREEN}> `) : "  ";
            const selEnd = isSel ? RESET : "";
            // A peer's question names its machine too (SPEC §20.5).
            const asker = q.peer ? `${q.peer.name}/${q.agent}` : q.agent;
            const prefix = showHighlight
              ? `${sel}${BOLD}${asker}:${RESET}${REVERSE} `
              : `${sel}${BOLD}${asker}:${RESET} `;
            const indent = "    ";
            const selStart = showHighlight ? REVERSE : (isSel ? GREEN : "");
            const fullText = `${prefix}${q.question}${selEnd}`;
            const textLines = fullText.split("\n");
            this.content.push(textLines[0]!);
            for (let j = 1; j < textLines.length; j++) {
              this.content.push(`${selStart}${indent}${textLines[j]}${selEnd}`);
            }
          }
          this.content.push("", `${DIM}Tab:focus tree  Enter:answer  Esc:acknowledge  g:go to agent${RESET}`);
        }
        break;
      }
    }
  }

  /**
   * Render the per-repo coordinator section for the REPO-mode vertical split.
   * REPO mode renders at full main width; this function produces the bottom
   * (coordinator tmux) portion of that full-width view.
   * Returns lines for the coordinator portion.
   */
  renderRepoCoordinatorSection(width: number, height: number, coordinatorFocused: boolean, trimChrome = false): string[] {
    // When our input overlay is shown (trimChrome), trim the coordinator's own
    // input box and surface its status bar below our input — same as the system
    // coordinator. repoCoordinatorStatusLines is consumed by the caller
    // (renderRepoWithCoordinator). Recompute every render so a stale value can't
    // linger once the overlay is hidden.
    this.repoCoordinatorStatusLines = trimChrome && this.repoCoordinatorHasPolled && this.repoCoordinatorOutput
      ? this.repoCoordinatorCapture().statusLines(width)
      : [];
    const lines: string[] = [];
    // Separator
    lines.push(buildFocusSeparator("Coordinator", width, coordinatorFocused));

    const contentHeight = height - 1; // subtract separator line
    if (contentHeight <= 0) return lines;

    if (!this.repoCoordinatorAgent) {
      // No coordinator for this repo
      const padLines: string[] = [];
      while (padLines.length < contentHeight - 1) padLines.push(" ");
      padLines.push(truncateToWidth(` ${DIM}No coordinator for this repo${RESET}`, width, ""));
      lines.push(...padLines);
      return lines;
    }

    const view = this.repoCoordinatorCapture();
    const geometry = { width, height: contentHeight, trimChrome, pin: "bottom" } as const;
    view.rememberGeometry(geometry);

    if (!this.repoCoordinatorHasPolled && !this.repoCoordinatorView.hasHistory) {
      const padLines: string[] = [];
      while (padLines.length < contentHeight - 1) padLines.push(" ");
      padLines.push(truncateToWidth(` ${DIM}Starting coordinator...${RESET}`, width, ""));
      lines.push(...padLines);
      return lines;
    }

    if (this.repoCoordinatorHasPolled && !this.repoCoordinatorOutput) {
      // Coordinator stopped
      const { repoRegistryName, id } = this.repoCoordinatorAgent;
      const resume = ` ib sandbox refresh ${suggestedAddress(`@${repoRegistryName}/${id}`)}`;
      const contentLines = [
        truncateToWidth(` ${YELLOW}Coordinator stopped${RESET}`, width, ""),
        truncateToWidth(` ${DIM}R resets to a fresh session${RESET}`, width, ""),
      ];
      if (!approvalRefusal(this.repoCoordinatorAgent) && contentHeight >= 3 && visibleWidth(resume) <= width) {
        contentLines.push(`${DIM}${resume}${RESET}`);
      }
      const padLines: string[] = [];
      const padCount = Math.max(0, contentHeight - contentLines.length);
      for (let i = 0; i < padCount; i++) padLines.push(" ");
      padLines.push(...contentLines);
      lines.push(...padLines);
      return lines;
    }

    // Render coordinator tmux output (bottom-pinned: trailing blank rows dropped
    // and padding above, with optional scrollback). The poller delivers -J
    // logical lines. When our input overlay is shown, wrap the chrome-SLICED
    // transcript (coordinator input box trimmed on the logical lines first) and
    // surface its status bar via repoCoordinatorStatusLines; otherwise wrap the
    // full capture (over-width ─ separators/dividers collapse to one row in the
    // wrap path either way). The stored offset is clamped to what it can show.
    const body = view.renderBody(geometry);
    lines.push(...body.lines);
    return lines;
  }

  /**
   * Compute the vertical height split for REPO mode with a per-repo
   * coordinator. The split is between the repo info (top) and the coordinator
   * tmux (bottom) within the full main area — the `width` passed to the
   * render path is `mainWidth`, not a right-pane width. Returns
   * `{ repoHeight, coordinatorHeight }` where `coordinatorHeight` includes
   * the separator line.
   */
  computeRepoCoordinatorSplit(): { repoHeight: number; coordinatorHeight: number } {
    const available = Math.max(1, this.displayHeight);
    if (!this.repoCoordinatorAgent) {
      return { repoHeight: available, coordinatorHeight: 0 };
    }
    // Default: 60% repo, 40% coordinator
    const baseCoordinatorHeight = Math.max(5, Math.floor(available * 0.4));
    const coordinatorHeight = Math.max(3, Math.min(available - 3, baseCoordinatorHeight + this.repoCoordinatorHeightOffset));
    // BUG-10 render-path clamping: normalize offset so it stays valid for the current terminal
    // size (mirrors BUG-3 fix in sidebar.ts).
    this.repoCoordinatorHeightOffset = coordinatorHeight - baseCoordinatorHeight;
    const repoHeight = available - coordinatorHeight;
    return { repoHeight, coordinatorHeight };
  }

  private denialsView(width: number): DenialsView {
    const entries = this.denialsContent;
    if (!entries || !this.hasDenialsTarget) {
      const rows = this.content.flatMap(line => wordWrapLines(line, Math.max(1, width - 1))).map(row => ` ${row}`);
      return { header: [], rows, entries: [] };
    }
    // The header counts the whole log: a remote reply's counts, else this list's.
    return this.denials.view(width, this.denialsCounts
      ?? { total: entries.length, alerts: entries.filter(d => isCollectorAlert(d.line)).length });
  }

  private denialsListHeight(view: DenialsView): number {
    return Math.max(1, this.displayHeight - view.header.length);
  }

  /** j/k in a focused DENIALS, with ±Infinity J/K, and with 0 Space, which can lengthen the cursor's row. */
  moveDenialCursor(delta: number): void {
    if (!this.denials.move(delta)) return;
    this.scrollIntent = null;
    this.denialsNext = "reveal";
  }

  private wrappedRows(page: string[], innerWidth: number, fromEnd: boolean): string[] {
    const questions = this.mode === "QUESTIONS";
    const rows: string[] = [];
    for (const line of fromEnd ? page.toReversed() : page) {
      if (rows.length >= this.displayHeight) break;
      // Questions retain character wrapping and a hanging indent. Other prose
      // word-wraps to match the team log and center TMUX pane.
      const wrapped = questions ? wrapLines(line, innerWidth - 2) : wordWrapLines(line, innerWidth);
      const count = Math.min(wrapped.length, this.displayHeight - rows.length);
      for (let i = 0; i < count; i++) {
        const index = fromEnd ? wrapped.length - 1 - i : i;
        const continuation = questions && index > 0;
        const prefix = continuation ? "   " : " ";
        const width = continuation ? innerWidth - 2 : innerWidth;
        rows.push(closeOsc8(prefix + truncateToWidth(wrapped[index]!, width, "")));
      }
    }
    return fromEnd ? rows.reverse() : rows;
  }

  render(width: number): string[] {
    this.scrollWidth = width;
    if (this.mode === "SCHEDULED MESSAGES") {
      return this.scheduled.render(width, this.displayHeight, this.scheduledFocused);
    }
    // In REPO mode with a per-repo coordinator, render the vertical split
    // (repo info on top, coordinator tmux on bottom). REPO is in
    // FULL_WIDTH_MODES, so `width` here is `mainWidth` — the full main area,
    // matching the system coordinator's width.
    if (this.mode === "REPO" && this.repoCoordinatorAgent) {
      return this.renderRepoWithCoordinator(width);
    }

    if (this.mode === "DENIALS") {
      // The list scrolls in physical rows under its pinned header.
      const view = this.denialsView(width);
      const available = this.denialsListHeight(view);
      let offset = this.resolveScrollOffset(Math.max(0, view.rows.length - available));
      if (this.denialsNext === "follow") this.denials.followScroll(view, offset, offset + available);
      // Space acts on the cursor's row, so a focused list always shows it: new denials and resizes move it too.
      const cursor = this.denials.cursorEntry(view);
      const hidden = cursor && (cursor.end <= offset || cursor.start >= offset + available);
      if (cursor && (this.denialsNext === "reveal" || (hidden && this.denials.focused))) {
        const shown = Math.min(cursor.top, Math.max(offset, cursor.end - available));
        // A jump to an edge ends here, or the next ; or l would start from that edge.
        if (shown !== offset) this.scrollIntent = null;
        offset = shown;
      }
      this.denialsNext = null;
      this.scrollOffset = offset;
      const lines = [...view.header, ...this.denials.shownRows(view, offset, offset + available)]
        .map(row => closeOsc8(truncateToWidth(row, Math.max(1, width), ""))).slice(0, this.displayHeight);
      while (lines.length < this.displayHeight) lines.push(" ");
      return lines;
    }

    const mode = this.mode;
    const innerWidth = width - 1;
    const available = Math.max(1, this.displayHeight);
    const maxOffset = Math.max(0, this.content.length - available);
    const topAnchored = TOP_ANCHORED_MODES.has(mode);
    this.scrollOffset = this.resolveScrollOffset(maxOffset);
    if (this.scrollOffset === 0) this.browsingLocalLog = false;
    const start = topAnchored ? this.scrollOffset : Math.max(0, this.content.length - available - this.scrollOffset);
    const page = this.content.slice(start, start + available);
    // Large local snapshots keep raw rows. Colorize only the page being drawn.
    const visible = isTailLogMode(mode) && this.content === this[TAIL_LOG_SLOTS[mode].contentKey]
      ? colorizeLog(page)
      : page;
    const fromEnd = this.scrollIntent?.position === (topAnchored ? "max" : "min");
    const lines = wrapsPaneLines(mode)
      ? this.wrappedRows(visible, innerWidth, fromEnd)
      : visible.map(line => closeOsc8(" " + truncateToWidth(line, innerWidth, "")));
    while (lines.length < this.displayHeight) { lines.push(" "); }
    return lines;
  }

  /**
   * Render REPO mode at full main width, with a vertical split: repo info on
   * top, per-repo coordinator tmux on bottom. Both halves render at the full
   * `width` argument (which is `mainWidth` — REPO is a full-width mode).
   */
  private renderRepoWithCoordinator(width: number): string[] {
    const { repoHeight, coordinatorHeight } = this.computeRepoCoordinatorSplit();
    const innerWidth = width - 1;
    const lines: string[] = [];

    // Top section: repo info (using this.content from updateContent)
    const maxOffset = Math.max(0, this.content.length - repoHeight);
    this.scrollOffset = this.resolveScrollOffset(maxOffset);
    const start = this.scrollOffset;
    const visible = this.content.slice(start, start + repoHeight);
    for (const line of visible) {
      lines.push(closeOsc8(" " + truncateToWidth(line, innerWidth, "")));
    }
    while (lines.length < repoHeight) { lines.push(" "); }

    // Bottom section: coordinator tmux output + optional input field + status.
    // When our input overlay is shown we trim the coordinator's own input box
    // and surface its status bar below our input — mirroring the system
    // coordinator (dashboard.ts). Pre-compute the status-line count up front so
    // the coordinator content height leaves room for both our input field and
    // the surfaced status lines (the chrome slice is memoized, so the section's
    // recompute is a cache hit).
    if (coordinatorHeight > 0) {
      const showInputField = this.repoCoordinatorFocused && this.repoCoordinatorInputField?.active === true;
      const statusLineCount = showInputField && this.repoCoordinatorOutput
        ? this.repoCoordinatorCapture().chromeSlice().statusLines.length
        : 0;
      const inputFieldHeight = showInputField
        ? this.repoCoordinatorInputField!.getHeight(width) + statusLineCount
        : 0;
      const coordContentHeight = coordinatorHeight - inputFieldHeight;
      const coordLines = this.renderRepoCoordinatorSection(width, coordContentHeight, this.repoCoordinatorFocused, showInputField);
      lines.push(...coordLines);
      if (showInputField) {
        const availableRows = coordinatorHeight - coordLines.length;
        lines.push(...this.repoCoordinatorInputField!.renderWithStatus(width, availableRows, this.repoCoordinatorStatusLines));
      }
    }

    while (lines.length < this.displayHeight) { lines.push(" "); }
    return lines.slice(0, this.displayHeight);
  }
}

// --- Pane mode cycling and async loading ---

/** Context for pane management functions */
export interface PaneCtx {
  rightPane: RightPaneComponent;
  /** `agentKey` gives an agent's fully qualified id (SPEC §17.1), as `currentAgentKey` holds it. */
  agentTree: { selectedAgent: Agent | null; agentKey(agent: Agent): string };
  splitPane: { fullWidth: boolean };
  modeIndex: number;
  savedModeIndex: number;
  /**
   * The selected agent's fully qualified id (`"__coordinator__"` for the system
   * coordinator, null for none). An async load checks it before writing, so a
   * load for another agent — also one with the same bare id in another repo —
   * never lands in the pane.
   */
  currentAgentKey: string | null;
  tui: { requestRender(): void } | null;
  setQuestionsFocused(value: boolean): void;
  /**
   * The selection's reader: a local agent's, a remote agent's, or null, which
   * reads nothing (a remote agent while a dialog is open or the expanded tree
   * shows). The dashboard always sets it; left out, the selected local agent's
   * reader is used.
   */
  readonly paneReader?: PaneReader | null;
}

/** The reader the selection's loads go through (PaneCtx.paneReader). */
function selectedPaneReader(ctx: PaneCtx): PaneReader | null {
  if (ctx.paneReader !== undefined) return ctx.paneReader;
  const agent = ctx.agentTree.selectedAgent;
  return agent ? localPaneReader(agent, ctx.agentTree.agentKey(agent)) : null;
}

export function nextPane<T extends CoordinatorView>(pane: RightPaneComponent, views: readonly T[], current: CoordinatorView, delta: number): T {
  // Keep a now-empty pane in place until the user cycles away from it.
  const available = views.filter(mode => mode === current || !(
    (mode === "SCHEDULED MESSAGES" && !pane.scheduled.available) ||
    (mode === "ERRORS" && !pane.errors.length && !pane.orphanedTmuxSessions.length) ||
    (mode === "QUESTIONS" && !pane.questions.length)
  ));
  const index = available.findIndex(mode => mode === current);
  const start = index < 0 && delta < 0 ? 0 : index;
  return available[(start + available.length + delta) % available.length]!;
}

export function cyclePaneMode(ctx: PaneCtx, delta: number) {
  jumpToMode(ctx, nextPane(ctx.rightPane, AGENT_VIEWS, PANE_MODES[ctx.modeIndex]!, delta));
}

export function jumpToMode(ctx: PaneCtx, mode: PaneMode, forceRefresh = false) {
  const idx = PANE_MODES.indexOf(mode);
  if (idx !== -1) {
    ctx.modeIndex = idx;
    ctx.rightPane.setMode(mode);
    ctx.splitPane.fullWidth = FULL_WIDTH_MODES.has(mode);
    if (mode !== "QUESTIONS") ctx.setQuestionsFocused(false);
    triggerAsyncLoadIfNeeded(ctx, forceRefresh);
  }
}

export function triggerAsyncLoadIfNeeded(ctx: PaneCtx, forceRefresh = false) {
  const reader = selectedPaneReader(ctx);
  if (!reader) return;
  const mode = PANE_MODES[ctx.modeIndex]!;
  if (mode === "DIFF" && (forceRefresh || (!ctx.rightPane.diffContent && !ctx.rightPane.diffLoading))) {
    void loadDiffFrom(ctx, reader, forceRefresh);
  } else if (mode === "STATUS" && (forceRefresh || (!ctx.rightPane.statusContent && !ctx.rightPane.statusLoading))) {
    void loadStatusFrom(ctx, reader, forceRefresh);
  } else if (mode === "DENIALS") {
    void loadDenialsFrom(ctx, reader, forceRefresh);
  } else if (mode === "WATCHDOG LOG" || mode === "PROXY LOG") {
    // Entering the mode, selection changes and every dashboard sync land here;
    // the stat-based cache in loadTailLog makes repeat calls free until the
    // log grows (same live-growth path as DENIALS).
    void loadTailLogFrom(ctx, reader, mode);
  } else if (mode === "AGENT LOG" && (ctx.rightPane.agentLogContent === null || ctx.rightPane.tailLogFailures.has("AGENT LOG"))
    && reader.key === ctx.currentAgentKey) {
    // AGENT LOG does not follow growth: a local agent's is loaded directly on
    // selection change (in flight by the time this runs, so this call returns
    // at its loading guard). A remote agent's is read only while it shows, so
    // its selection-change load waits for the mode to show. A mode jump made
    // while the selection is still changing (its key not yet current) waits
    // for that change. One that shows only a failed read's reason has loaded
    // nothing, so it reads again; a log that loaded keeps the rule above.
    void loadTailLogFrom(ctx, reader, "AGENT LOG");
  }
}

/**
 * Decide whether the currently-cached tail-log window is still adequate for
 * the requested view, or whether a fresh tail-read is required.
 *
 * `currentFileSize` is the live size of the log file on disk, or null if the
 * caller could not stat it. When the file has grown since the last read, the
 * cache is invalidated so that newly-appended lines from active agents are
 * picked up. A cached missing (null) or empty (0) placeholder stays a hit
 * until the stat result changes.
 *
 * Returns true when the cache is up-to-date and covers the requested window
 * with no need for new I/O.
 */
function logCacheCovers(
  loaded: LoadedLogWindow | null,
  agentKey: string,
  displayHeight: number,
  scrollOffset: number,
  bufferRows: number,
  currentFileSize: number | null,
): boolean {
  if (!loaded) return false;
  if (loaded.agentKey !== agentKey) return false;
  // The file has changed on disk (appeared, grew, shrank, or vanished) —
  // re-read so active agents see new lines and orphaned-file errors surface
  // promptly.
  if (currentFileSize !== loaded.fileSize) return false;
  // If we already have the whole file or the reader's largest window, there
  // are no more rows to fetch, even when a scroll step goes past the limit.
  if (loaded.atTop || loaded.oldest) return true;
  // Resize → reload (need to compute a different window size)
  if (loaded.displayHeight !== displayHeight) return false;
  // The buffer was sized with the previous bufferRows. If a new caller needs a
  // bigger buffer, we should re-read.
  if (bufferRows > loaded.bufferRows) return false;
  // The visible window extends from `scrollOffset` to `scrollOffset+displayHeight`
  // back from the bottom. As long as our cache covers that range we're fine.
  const requiredCoverage = scrollOffset + displayHeight;
  return requiredCoverage <= loaded.loadedLineCount;
}

/** Load the AGENT LOG tail-window (agent.log) into agentLogContent. */
export function loadAgentLog(ctx: PaneCtx, agent: Agent): Promise<void> {
  return loadTailLog(ctx, agent, "AGENT LOG");
}

/**
 * Read the tail-window of `mode`'s log file that the right pane needs, or skip
 * the read when the mode's cached window still covers the view (see
 * logCacheCovers). Writes only that mode's own slot fields (TAIL_LOG_SLOTS).
 */
export function loadTailLog(ctx: PaneCtx, agent: Agent, mode: TailLogMode): Promise<void> {
  return loadTailLogFrom(ctx, localPaneReader(agent, ctx.agentTree.agentKey(agent)), mode);
}

/**
 * loadTailLog against any reader. A failed read keeps what the mode shows;
 * with nothing shown yet, the mode shows the reason in red. Nothing is
 * cached then, so the next load reads again. A request the reader did not
 * start ({@link PaneReadSkipped}) shows nothing and caches nothing.
 */
export async function loadTailLogFrom(ctx: PaneCtx, reader: PaneReader, mode: TailLogMode, oldest = false): Promise<void> {
  const pane = ctx.rightPane;
  const slot = TAIL_LOG_SLOTS[mode];
  if (!oldest && reader.isLocal && pane[slot.windowKey]?.agentKey === reader.key && pane.holdsLocalLogWindow(mode)) return;
  // Share the in-flight read. An edge jump can then wait for it without racing
  // a second request for the same mode.
  const active = pane.tailLogLoads.get(mode);
  if (active) return active;
  if (pane[slot.loadingKey]) return;
  const done = Promise.withResolvers<void>();
  pane.tailLogLoads.set(mode, done.promise);
  pane[slot.loadingKey] = true;
  const isCurrent = () => pane.tailLogLoads.get(mode) === done.promise && ctx.currentAgentKey === reader.key;

  try {
    const displayHeight = Math.max(1, pane.displayHeight);
    const scrollOffset = Math.max(0, pane.scrollOffset);
    const bufferRows = displayHeight * 2;

    // Stat the file before deciding on cache coverage so growing logs from
    // active agents trigger a re-read instead of being served stale forever.
    const currentFileSize = await reader.fileSize(mode);
    if (!isCurrent()) return;

    const loaded = pane[slot.windowKey];
    if (loaded && (!oldest || loaded.atTop || loaded.oldest) &&
      logCacheCovers(loaded, reader.key, displayHeight, scrollOffset, bufferRows, currentFileSize)) {
      if (oldest) loaded.oldest = true;
      return;
    }

    // An ordinary remote request can be too short for an offset in a capped window.
    const readOldest = oldest || (!reader.isLocal && scrollOffset > 0 && loaded?.agentKey === reader.key && loaded.oldest);
    const window = await reader.readWindow(mode, {
      rows: displayHeight,
      scrollOffset,
      bufferRows,
      ...(readOldest && { oldest: true }),
    });
    if (!isCurrent()) return;
    pane[slot.contentKey] = window.lines;
    pane.tailLogFailures.delete(mode);
    // Cache real content and the missing/empty placeholders (keyed on the
    // stat result null / 0, so the file appearing or growing re-reads). Never
    // cache a read-error or "line too long" placeholder.
    pane[slot.windowKey] = window.isPlaceholder && !window.fileState ? null : {
      agentKey: reader.key,
      fileSize: window.fileState === "missing" ? null : window.fileSize,
      atTop: window.atTop,
      loadedLineCount: window.lines.length,
      displayHeight,
      scrollOffset,
      bufferRows,
      ...(readOldest && { oldest: true }),
    };
    pane.updateContent();
    ctx.tui?.requestRender();
  } catch (err) {
    if (!(err instanceof PaneReadSkipped) && isCurrent() && pane[slot.contentKey] === null) {
      pane[slot.contentKey] = readFailure(err, `${slot.fileName} read failed`);
      pane.tailLogFailures.add(mode);
      pane.updateContent();
      ctx.tui?.requestRender();
    }
  } finally {
    if (pane.tailLogLoads.get(mode) === done.promise) {
      pane.tailLogLoads.delete(mode);
      if (ctx.currentAgentKey === reader.key) pane[slot.loadingKey] = false;
    }
    done.resolve();
  }
}

/**
 * Load DENIALS for the entire agent.log. Unlike AGENT LOG this needs the full
 * file so the all-time denial count is correct.
 */
export function loadDenials(ctx: PaneCtx, agent: Agent, forceRefresh = false): Promise<void> {
  return loadDenialsFrom(ctx, localPaneReader(agent, ctx.agentTree.agentKey(agent)), forceRefresh);
}

/**
 * loadDenials against any reader. A failed read keeps the list it shows; with
 * none shown yet, the mode shows the reason in red. A request the reader did
 * not start ({@link PaneReadSkipped}) shows nothing and caches nothing.
 */
export async function loadDenialsFrom(ctx: PaneCtx, reader: PaneReader, forceRefresh = false): Promise<void> {
  if (ctx.rightPane.denialsLoading) return;
  if (forceRefresh) ctx.rightPane.denialsContent = null;
  // Capture the agent's full id we started with — when we resolve we must NOT
  // touch shared state (denialsLoading) on behalf of a different agent's load,
  // otherwise we'd clobber the new agent's in-flight load flag.
  const startedForAgentKey = reader.key;
  ctx.rightPane.denialsLoading = true;
  let didRead = false;
  try {
    const fileSize = await reader.denialsLogSize();
    if (ctx.currentAgentKey !== startedForAgentKey) return;
    const policy = await reader.denialsPolicy?.() ?? REMOTE_DENIALS_POLICY;
    if (ctx.currentAgentKey !== startedForAgentKey) return;
    // The same policy keeps its object, which spares the pane a rebuild.
    if (JSON.stringify(policy) !== JSON.stringify(ctx.rightPane.denialsPolicy)) {
      ctx.rightPane.denialsPolicy = policy;
      didRead = true;
    }
    const cached = ctx.rightPane.loadedDenialsLog;
    if (!forceRefresh && ctx.rightPane.denialsContent && fileSize !== null
      && cached?.agentKey === startedForAgentKey && cached.fileSize === fileSize) return;
    didRead = true;
    ctx.rightPane.updateContent();
    ctx.tui?.requestRender();
    const denials = await reader.denials();
    if (ctx.currentAgentKey === startedForAgentKey) {
      ctx.rightPane.denialsContent = denials.entries;
      ctx.rightPane.denialsCounts = denials.counts;
      ctx.rightPane.denialsError = null;
      ctx.rightPane.loadedDenialsLog = fileSize === null ? null : { agentKey: startedForAgentKey, fileSize };
    }
  } catch (err) {
    if (!(err instanceof PaneReadSkipped) && ctx.currentAgentKey === startedForAgentKey && ctx.rightPane.denialsContent === null) {
      ctx.rightPane.denialsError = readFailure(err, "Denials read failed");
      didRead = true;
    }
  } finally {
    // Only clear the loading flag if this load is still the active one for
    // the currently-selected agent — otherwise leave it alone so we don't
    // clobber a newer load's denialsLoading=true.
    if (ctx.currentAgentKey === startedForAgentKey) {
      ctx.rightPane.denialsLoading = false;
      if (didRead) {
        ctx.rightPane.updateContent();
        ctx.tui?.requestRender();
      }
    }
  }
}

export async function loadAgentPrompt(ctx: PaneCtx, agent: Agent, key = ctx.agentTree.agentKey(agent)) {
  const content = await readAgentPrompt(agent);
  if (ctx.currentAgentKey === key) {
    ctx.rightPane.promptContent = content;
    ctx.rightPane.updateContent();
    ctx.tui?.requestRender();
  }
}

export function loadDiff(ctx: PaneCtx, agent: Agent, forceRefresh = false): Promise<void> {
  return loadDiffFrom(ctx, localPaneReader(agent, ctx.agentTree.agentKey(agent)), forceRefresh);
}

/** loadDiff against any reader. A request the reader did not start ({@link PaneReadSkipped}) writes no error text. */
export async function loadDiffFrom(ctx: PaneCtx, reader: PaneReader, forceRefresh = false): Promise<void> {
  if (ctx.rightPane.diffLoading) return;
  if (forceRefresh) ctx.rightPane.diffContent = null;
  ctx.rightPane.diffLoading = true;
  ctx.rightPane.updateContent();
  ctx.tui?.requestRender();
  const key = reader.key;
  try {
    const output = await reader.diff();
    if (ctx.currentAgentKey === key) {
      ctx.rightPane.diffContent = colorizeDiff(output.split("\n"));
      ctx.rightPane.diffLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  } catch (err) {
    if (ctx.currentAgentKey === key) {
      if (!(err instanceof PaneReadSkipped)) ctx.rightPane.diffContent = [`Error loading diff: ${err}`];
      ctx.rightPane.diffLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  }
}

export function loadStatus(ctx: PaneCtx, agent: Agent, forceRefresh = false): Promise<void> {
  return loadStatusFrom(ctx, localPaneReader(agent, ctx.agentTree.agentKey(agent)), forceRefresh);
}

/** loadStatus against any reader. A request the reader did not start ({@link PaneReadSkipped}) writes no error text. */
export async function loadStatusFrom(ctx: PaneCtx, reader: PaneReader, forceRefresh = false): Promise<void> {
  if (ctx.rightPane.statusLoading) return;
  if (forceRefresh) ctx.rightPane.statusContent = null;
  ctx.rightPane.statusLoading = true;
  ctx.rightPane.updateContent();
  ctx.tui?.requestRender();
  const key = reader.key;
  try {
    const output = await reader.status();
    if (ctx.currentAgentKey === key) {
      ctx.rightPane.statusContent = output.split("\n");
      ctx.rightPane.statusLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  } catch (err) {
    if (ctx.currentAgentKey === key) {
      if (!(err instanceof PaneReadSkipped)) ctx.rightPane.statusContent = [`Error loading status: ${err}`];
      ctx.rightPane.statusLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  }
}
