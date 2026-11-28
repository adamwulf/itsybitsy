/**
 * Pane mode management, RightPaneComponent, and async content loading.
 * Extracted from dashboard.ts.
 */

import type { Component } from "@mariozechner/pi-tui";
import { truncateToWidth } from "@mariozechner/pi-tui";
import type { InputFieldComponent } from "./input-field";
import type { Agent, FlatEntry, PendingQuestion, DenialEntry, RemoteEntry } from "../agents";
import type { RepoHealthReport } from "../health-check";
import { getResolvableWarnings } from "../health-check";
import { readAgentLog, readAgentFileWindow, statAgentLogSize, statAgentFileSize, readAgentPrompt, parseDenials, resolveAgentIcon } from "../agents";
import { diffAgent, statusAgent } from "../ib-commands";
import { wrapLines, wordWrapLines, WordWrapCache, computeChromeSlice } from "./wrap";
import type { ChromeSlice } from "./wrap";
import { closeOsc8 } from "../hyperlinks";
import { isCodexBackedCli, parseModel } from "../agent-cli";
import { getStateColors } from "./color-scheme";
import { displayState, computeStateColWidth, AGE_COL_WIDTH, favoriteStar } from "./agent-tree";
import { buildFocusSeparator } from "./focus";
import { RESET, BOLD, DIM, RED, GREEN, CYAN, REVERSE, DIM_GRAY, YELLOW } from "./colors";
import { formatSandboxDisplay } from "./sandbox-format";
import { localAgentKey } from "./row-keys";
import { FALLBACK_MACHINE_NAME } from "../machine-name";

// Right pane modes. `p` cycles forward (+1) and `n` backward (-1), so from the
// startup AGENT LOG pane `n` reaches WATCHDOG LOG then PROXY LOG and `p`
// reaches INITIAL PROMPT. AGENT LOG is therefore NOT index 0 — start from
// DEFAULT_MODE_INDEX, never a literal 0.
export const PANE_MODES = [
  "PROXY LOG", "WATCHDOG LOG", "AGENT LOG", "INITIAL PROMPT", "DENIALS", "TREE", "ERRORS", "DIFF", "QUESTIONS", "STATUS", "REPO",
] as const;
export type PaneMode = (typeof PANE_MODES)[number];

/** modeIndex of the startup pane (AGENT LOG). */
export const DEFAULT_MODE_INDEX: number = PANE_MODES.indexOf("AGENT LOG");

export const FULL_WIDTH_MODES: Set<PaneMode> = new Set(["DENIALS", "ERRORS", "DIFF", "QUESTIONS", "REPO"]);
export const TOP_ANCHORED_MODES: Set<PaneMode> = new Set(["DIFF", "ERRORS", "STATUS", "QUESTIONS", "REPO"]);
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

/** Escape a string for use in a RegExp */
function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    let result = line.replace(/^(\[\d{4}-[^\]]*\])/, `${DIM}$1${RESET}`);
    result = result.replace(new RegExp(`(?<=${escapeForRegex(RESET)}.*)(\\[[^\\]]+\\])`, "g"), `${CYAN}$1${RESET}`);
    return result;
  });
}

/** Format a single agent row for TREE/REPO display. A favorite gets the
 *  yellow ★ between its icon and id (`<icon> ★ <id>`). */
export function formatAgentRow(
  agent: Agent, connector: string, stateColWidth: number, isFavorite: boolean = false,
): string {
  const icon = resolveAgentIcon(agent.meta);
  const state = displayState(agent.state);
  const stateColor = getStateColors()[state] ?? getStateColors().unknown;
  const promptText = (agent.meta.summary ?? agent.meta.prompt).replace(/\n/g, " ");
  const coloredState = `${stateColor}${state}${RESET}${" ".repeat(Math.max(0, stateColWidth - state.length))}`;
  const paddedAge = agent.age.padStart(AGE_COL_WIDTH);
  return `${connector}${icon} ${favoriteStar(isFavorite)}${agent.id}  ${coloredState}  ${paddedAge}  ${agent.meta.model}  ${promptText}`;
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
}

/** Right pane content component */
export class RightPaneComponent implements Component {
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

  /** Whether the local agent is a favorite (by its fully qualified id, SPEC §17.1). */
  private isFavorite(agent: Agent): boolean {
    return this.favoriteAgentIds.has(localAgentKey(this.machineName, agent));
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
  denialsLoading = false;
  loadedDenialsLog: { agentKey: string; fileSize: number } | null = null;
  private denialsRowsCache: { content: string; width: number; rows: string[] } | null = null;
  errors: string[] = [];
  orphanedTmuxSessions: string[] = [];
  healthReport: RepoHealthReport | undefined = undefined;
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
  /** Per-repo coordinator tmux output (raw) for REPO mode */
  repoCoordinatorOutput: string | null = null;
  /**
   * Memoized word-wrap of repoCoordinatorOutput, mirroring TmuxPaneComponent.
   * The coordinator poller assigns a fresh string each poll, so the (raw, width)
   * identity key invalidates correctly. Word-wrap (not char-wrap) keeps this
   * pane consistent with the center tmux pane and avoids mid-word breaks; the
   * memo keeps repeated renders between polls O(1).
   */
  private repoCoordinatorWrapCache = new WordWrapCache();
  /**
   * Memoized chrome slice of repoCoordinatorOutput (width-independent), mirroring
   * TmuxPaneComponent.chromeSlice. Used when our input overlay is shown to trim
   * the coordinator's own input box and surface its status bar below our input —
   * matching the system coordinator's behavior. Keyed on raw identity.
   */
  private repoCoordinatorChromeCache: { raw: string; slice: ChromeSlice } | null = null;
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
  /** Lines scrolled back from the bottom of the per-repo coordinator tmux output. 0 = follow newest. */
  repoCoordinatorScrollBack = 0;
  /** The coordinator agent for the selected repo (if any) */
  repoCoordinatorAgent: Agent | null = null;
  /** Input field for sending messages to the per-repo coordinator */
  repoCoordinatorInputField: InputFieldComponent | null = null;
  /** Whether the per-repo coordinator panel is focused */
  repoCoordinatorFocused = false;
  private content: string[] = [];

  /**
   * The selected remote agent row (SPEC §20.5); `agent` is then null. The
   * dashboard fills `promptContent` from the peer, and QUESTIONS lists its questions.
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
    this.repoCoordinatorOutput = null;
    this.repoCoordinatorHasPolled = false;
    this.repoCoordinatorScrollBack = 0;
    this.repoCoordinatorWrapCache.reset();
    this.repoCoordinatorChromeCache = null;
    this.repoCoordinatorStatusLines = [];
  }

  /** Clear every tail-log mode's content, cached window and loading flag (agent selection changed). */
  resetTailLogs(): void {
    for (const slot of Object.values(TAIL_LOG_SLOTS)) {
      this[slot.contentKey] = null;
      this[slot.windowKey] = null;
      this[slot.loadingKey] = false;
    }
  }

  /** Drop a tail-log mode's cached window so its next load re-reads (e.g. after a resize). */
  invalidateTailLogWindow(mode: TailLogMode): void {
    this[TAIL_LOG_SLOTS[mode].windowKey] = null;
  }

  /**
   * Split the per-repo coordinator capture into transcript + input-box chrome,
   * detecting on the UNWRAPPED logical lines (see wrap.ts computeChromeSlice).
   * Width-independent; memoized on raw identity. Mirrors
   * TmuxPaneComponent.chromeSlice.
   */
  private repoCoordinatorChromeSlice(raw: string): ChromeSlice {
    const cached = this.repoCoordinatorChromeCache;
    if (cached && cached.raw === raw) return cached.slice;
    const isCodex = this.isRepoCoordinatorCodex();
    // agy coordinators are rejected (D11), so this is effectively always false;
    // computed anyway so a future agy-coordinator can't silently mis-slice.
    const isAgy = this.isRepoCoordinatorAgy();
    const slice = computeChromeSlice(raw, isCodex, isAgy);
    this.repoCoordinatorChromeCache = { raw, slice };
    return slice;
  }

  /** Whether the per-repo coordinator agent is codex-backed (for chrome detection). */
  private isRepoCoordinatorCodex(): boolean {
    const agent = this.repoCoordinatorAgent;
    if (!agent) return false;
    try {
      return isCodexBackedCli(parseModel(agent.meta.model).cli);
    } catch {
      return false;
    }
  }

  /** Whether the per-repo coordinator agent is an Antigravity CLI (`agy`) agent. */
  private isRepoCoordinatorAgy(): boolean {
    const agent = this.repoCoordinatorAgent;
    if (!agent) return false;
    try {
      return parseModel(agent.meta.model).cli === "agy";
    } catch {
      return false;
    }
  }

  invalidate(): void {}

  setMode(mode: PaneMode) {
    this.mode = mode;
    this.scrollOffset = 0;
    this.updateContent();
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
    if (this.selectedRepo && !this.agent) {
      if (AGENT_SPECIFIC_MODES.has(this.mode)) {
        this.content = this.buildRepoSummary();
        return;
      }
    }

    switch (this.mode) {
      case "AGENT LOG":
      case "WATCHDOG LOG":
      case "PROXY LOG": {
        const slot = TAIL_LOG_SLOTS[this.mode];
        this.content = this[slot.contentKey]
          ?? (this.agent
            ? [`${DIM}Loading ${slot.fileName}...${RESET}`]
            : [`${DIM}No agent selected${RESET}`]);
        break;
      }
      case "INITIAL PROMPT":
        if (!this.agent && !this.remoteAgent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (this.promptContent) { this.content = [`${BOLD}Prompt:${RESET}`, "", ...this.promptContent]; }
        else { this.content = [`${DIM}Loading prompt.txt...${RESET}`]; }
        break;
      case "DENIALS":
        if (!this.agent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (!this.denialsContent) { this.content = [`${DIM}Loading denials...${RESET}`]; }
        else {
          const denials = this.denialsContent;
          const alerts = denials.filter(d => /^\[[^\]]+\] \[SandboxCollector\]/.test(d.line)).length;
          this.content = [`${DIM}${denials.length - alerts} denial(s)${alerts ? `, ${alerts} collector alert(s)` : ""}${RESET}`];
          if (denials.length === 0) { this.content.push(`${DIM}No denials found${RESET}`); }
          else { for (const d of denials) {
            const stripped = formatSandboxDisplay(d.line.replace(/^\[.*?\] /, ""));
            this.content.push(`${DIM}[${d.timestamp}]${RESET} ${stripped}`);
          } }
        }
        break;
      case "TREE": {
        const treeStateColWidth = computeStateColWidth(this.allAgents);
        this.content = this.allAgents
          .filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent")
          .map(({ agent, connector }) => formatAgentRow(agent, connector, treeStateColWidth, this.isFavorite(agent)));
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
        if (!this.agent) { this.content = [`${DIM}No agent selected${RESET}`]; }
        else if (this.diffLoading) { this.content = [`${DIM}Loading diff...${RESET}`]; }
        else if (this.diffContent) { this.content = this.diffContent; }
        else { this.content = [`${DIM}Loading diff...${RESET}`]; }
        break;
      case "STATUS":
        if (!this.agent) { this.content = [`${DIM}No agent selected${RESET}`]; }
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
            this.content.push(formatAgentRow(agent, connector, repoStateColWidth, this.isFavorite(agent)));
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
    this.repoCoordinatorStatusLines = [];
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

    if (!this.repoCoordinatorHasPolled) {
      const padLines: string[] = [];
      while (padLines.length < contentHeight - 1) padLines.push(" ");
      padLines.push(truncateToWidth(` ${DIM}Starting coordinator...${RESET}`, width, ""));
      lines.push(...padLines);
      return lines;
    }

    if (this.repoCoordinatorHasPolled && !this.repoCoordinatorOutput) {
      // Coordinator stopped
      const contentLines = [
        truncateToWidth(` ${YELLOW}Coordinator stopped${RESET}`, width, ""),
        truncateToWidth(` ${DIM}Press R to resume${RESET}`, width, ""),
      ];
      const padLines: string[] = [];
      const padCount = Math.max(0, contentHeight - contentLines.length);
      for (let i = 0; i < padCount; i++) padLines.push(" ");
      padLines.push(...contentLines);
      lines.push(...padLines);
      return lines;
    }

    // Render coordinator tmux output (bottom-pinned, with optional scrollback).
    // The poller delivers -J logical lines. When our input overlay is shown, wrap
    // the chrome-SLICED transcript (coordinator input box trimmed on the logical
    // lines first) and surface its status bar via repoCoordinatorStatusLines;
    // otherwise wrap the full capture (over-width ─ separators/dividers collapse
    // to one row in the wrap path either way). Word-wrap (same path as the center
    // TmuxPaneComponent) breaks at spaces, memoized on (raw, width) so re-renders
    // between polls are O(1). WordWrapCache.get() hands back the SAME array it
    // memoizes, so copy it before trimming — the trailing-blank pop() below must
    // not mutate the cached array. The center TmuxPaneComponent copies via
    // slice() for the same reason; keep both consumers non-mutating.
    let rawForWrap = this.repoCoordinatorOutput!;
    if (trimChrome) {
      const slice = this.repoCoordinatorChromeSlice(this.repoCoordinatorOutput!);
      rawForWrap = slice.transcriptRaw;
      this.repoCoordinatorStatusLines = slice.statusLines.map((line) => closeOsc8(truncateToWidth(line, width, "")));
    }
    const wrapped = this.repoCoordinatorWrapCache.get(rawForWrap, width).slice();
    // Trim trailing blank lines (operates on the copy, not the cached array)
    while (wrapped.length > 0 && wrapped[wrapped.length - 1]!.trim() === "") {
      wrapped.pop();
    }

    // Clamp scrollBack to valid range
    const maxScrollBack = Math.max(0, wrapped.length - contentHeight);
    if (this.repoCoordinatorScrollBack > maxScrollBack) {
      this.repoCoordinatorScrollBack = maxScrollBack;
    }

    // Reserve a row for the scroll indicator when scrolled back
    const visibleHeight = this.repoCoordinatorScrollBack > 0 ? contentHeight - 1 : contentHeight;
    const end = wrapped.length - this.repoCoordinatorScrollBack;
    const start = Math.max(0, end - visibleHeight);
    const visible = wrapped.slice(start, end);
    const contentLines = visible.map((line) => truncateToWidth(line, width, ""));

    if (this.repoCoordinatorScrollBack > 0) {
      contentLines.push(truncateToWidth(
        `${DIM}── ↓ ${this.repoCoordinatorScrollBack} lines below ──${RESET}`,
        width,
        ""
      ));
    }

    // Bottom-pin: pad at the top so content sticks to the bottom
    const padCount = Math.max(0, contentHeight - contentLines.length);
    for (let i = 0; i < padCount; i++) lines.push(" ");
    lines.push(...contentLines);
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

  render(width: number): string[] {
    // In REPO mode with a per-repo coordinator, render the vertical split
    // (repo info on top, coordinator tmux on bottom). REPO is in
    // FULL_WIDTH_MODES, so `width` here is `mainWidth` — the full main area,
    // matching the system coordinator's width.
    if (this.mode === "REPO" && this.repoCoordinatorAgent) {
      return this.renderRepoWithCoordinator(width);
    }

    if (this.mode === "DENIALS") {
      // Scroll in physical rows: slicing entries before wrapping can fill the
      // screen with older entries and permanently hide the newest denials.
      const content = this.content.join("\n");
      if (this.denialsRowsCache?.content !== content || this.denialsRowsCache.width !== width) {
        const rows = this.content.flatMap(line => {
          // Shell arguments can contain significant spaces at the wrap boundary.
          const wrap = /\[PreToolUse\] Permission denied: (?:Bash|Monitor|run_command)\b/.test(line)
            ? wrapLines : wordWrapLines;
          return wrap(line, Math.max(1, width - 3))
            .map((row, index) => closeOsc8(truncateToWidth((index === 0 ? " " : "   ") + row, Math.max(1, width), "")));
        });
        this.denialsRowsCache = { content, width, rows };
      }
      const rows = this.denialsRowsCache.rows;
      const available = Math.max(1, this.displayHeight);
      this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, rows.length - available));
      const start = Math.max(0, rows.length - available - this.scrollOffset);
      const visible = rows.slice(start, start + available);
      while (visible.length < this.displayHeight) visible.push(" ");
      return visible;
    }

    const lines: string[] = [];
    const innerWidth = width - 1;
    const available = Math.max(1, this.displayHeight);
    const maxOffset = Math.max(0, this.content.length - available);
    if (this.scrollOffset > maxOffset) { this.scrollOffset = maxOffset; }
    let start: number;
    if (TOP_ANCHORED_MODES.has(this.mode)) {
      start = this.scrollOffset;
    } else {
      start = Math.max(0, this.content.length - available - this.scrollOffset);
    }
    const visible = this.content.slice(start, start + available);
    if (this.mode === "QUESTIONS" || isTailLogMode(this.mode) || this.mode === "INITIAL PROMPT" || this.mode === "ERRORS") {
      for (const line of visible) {
        if (lines.length >= this.displayHeight) break;
        const isQ = this.mode === "QUESTIONS";
        // QUESTIONS keeps character-wrap (wrapLines): it carries OSC8 hyperlink
        // handling and a 3-space continuation indent (below). The tail-log
        // modes (AGENT LOG / WATCHDOG LOG / PROXY LOG) / INITIAL PROMPT /
        // ERRORS are agent prose — word-wrap them (break at spaces, hard-wrap
        // only over-width tokens) so words aren't split mid-token, matching
        // the team-log / center tmux pane.
        const wrapped = isQ ? wrapLines(line, innerWidth - 2) : wordWrapLines(line, innerWidth);
        for (let wi = 0; wi < wrapped.length; wi++) {
          if (lines.length >= this.displayHeight) break;
          if (isQ && wi > 0) {
            lines.push(closeOsc8("   " + truncateToWidth(wrapped[wi]!, innerWidth - 2, "")));
          } else {
            lines.push(closeOsc8(" " + truncateToWidth(wrapped[wi]!, innerWidth, "")));
          }
        }
      }
    } else {
      for (const line of visible) {
        lines.push(closeOsc8(" " + truncateToWidth(line, innerWidth, "")));
      }
    }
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
    if (this.scrollOffset > maxOffset) { this.scrollOffset = maxOffset; }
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
        ? this.repoCoordinatorChromeSlice(this.repoCoordinatorOutput).statusLines.length
        : 0;
      const inputFieldHeight = showInputField
        ? this.repoCoordinatorInputField!.getHeight(width) + statusLineCount
        : 0;
      const coordContentHeight = coordinatorHeight - inputFieldHeight;
      const coordLines = this.renderRepoCoordinatorSection(width, coordContentHeight, this.repoCoordinatorFocused, showInputField);
      lines.push(...coordLines);
      if (showInputField) {
        const inputLines = this.repoCoordinatorInputField!.render(width);
        lines.push(...inputLines, ...this.repoCoordinatorStatusLines);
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
}

export function cyclePaneMode(ctx: PaneCtx, delta: number) {
  const startIndex = ctx.modeIndex;
  let nextIndex = (ctx.modeIndex + PANE_MODES.length + delta) % PANE_MODES.length;

  const maxSteps = PANE_MODES.length;
  for (let i = 0; i < maxSteps; i++) {
    const candidate = PANE_MODES[nextIndex]!;
    const skip =
      candidate === "REPO" ||
      (candidate === "ERRORS" && ctx.rightPane.errors.length === 0 && ctx.rightPane.orphanedTmuxSessions.length === 0) ||
      (candidate === "QUESTIONS" && ctx.rightPane.questions.length === 0);
    if (!skip || nextIndex === startIndex) break;
    nextIndex = (nextIndex + PANE_MODES.length + delta) % PANE_MODES.length;
  }

  ctx.modeIndex = nextIndex;
  const mode = PANE_MODES[ctx.modeIndex]!;
  ctx.rightPane.setMode(mode);
  ctx.splitPane.fullWidth = FULL_WIDTH_MODES.has(mode);
  if (mode !== "QUESTIONS") ctx.setQuestionsFocused(false);
  triggerAsyncLoadIfNeeded(ctx);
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
  const agent = ctx.agentTree.selectedAgent;
  if (!agent) return;
  const mode = PANE_MODES[ctx.modeIndex]!;
  if (mode === "DIFF" && (forceRefresh || (!ctx.rightPane.diffContent && !ctx.rightPane.diffLoading))) {
    loadDiff(ctx, agent, forceRefresh);
  } else if (mode === "STATUS" && (forceRefresh || (!ctx.rightPane.statusContent && !ctx.rightPane.statusLoading))) {
    loadStatus(ctx, agent, forceRefresh);
  } else if (mode === "DENIALS") {
    loadDenials(ctx, agent, forceRefresh);
  } else if (mode === "WATCHDOG LOG" || mode === "PROXY LOG") {
    // Entering the mode, selection changes and every dashboard sync land here;
    // the stat-based cache in loadTailLog makes repeat calls free until the
    // log grows (same live-growth path as DENIALS). AGENT LOG is loaded
    // directly on selection change instead.
    loadTailLog(ctx, agent, mode);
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
  // If we already have the whole file, nothing more to read.
  if (loaded.atTop) return true;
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
export async function loadTailLog(ctx: PaneCtx, agent: Agent, mode: TailLogMode) {
  const slot = TAIL_LOG_SLOTS[mode];
  // Avoid concurrent reads stomping on each other. Set the guard
  // synchronously BEFORE the stat — otherwise two callers can both pass the
  // early-exit before either flips it true, and we pay duplicate I/O.
  if (ctx.rightPane[slot.loadingKey]) return;
  ctx.rightPane[slot.loadingKey] = true;

  // Capture the agent's full id we started with so a stale finally can detect
  // that a newer load owns the flag and decline to clear it.
  const startedForAgentKey = ctx.agentTree.agentKey(agent);

  try {
    const displayHeight = Math.max(1, ctx.rightPane.displayHeight);
    const scrollOffset = Math.max(0, ctx.rightPane.scrollOffset);
    const bufferRows = displayHeight * 2;

    // Stat the file before deciding on cache coverage so growing logs from
    // active agents trigger a re-read instead of being served stale forever.
    const currentFileSize = await statAgentFileSize(agent, slot.fileName);
    if (ctx.currentAgentKey !== startedForAgentKey) return;

    // Cache hit: the loaded window already covers the visible area for this agent.
    if (logCacheCovers(ctx.rightPane[slot.windowKey], startedForAgentKey, displayHeight, scrollOffset, bufferRows, currentFileSize)) {
      return;
    }

    const window = await readAgentFileWindow(agent, slot.fileName, {
      rows: displayHeight,
      scrollOffset,
      bufferRows,
    });
    if (ctx.currentAgentKey !== startedForAgentKey) return;
    ctx.rightPane[slot.contentKey] = colorizeLog(window.lines);
    // Cache real content and the missing/empty placeholders (keyed on the
    // stat result null / 0, so the file appearing or growing re-reads). Never
    // cache a read-error or "line too long" placeholder.
    ctx.rightPane[slot.windowKey] = window.isPlaceholder && !window.fileState ? null : {
      agentKey: startedForAgentKey,
      fileSize: window.fileState === "missing" ? null : window.fileSize,
      atTop: window.atTop,
      loadedLineCount: window.lines.length,
      displayHeight,
      scrollOffset,
      bufferRows,
    };
    ctx.rightPane.updateContent();
    ctx.tui?.requestRender();
  } finally {
    // Only clear the loading flag if this load is still the active one for
    // the currently-selected agent — otherwise leave it alone so we don't
    // clobber a newer load's loading=true (mirrors loadDenials).
    if (ctx.currentAgentKey === startedForAgentKey) {
      ctx.rightPane[slot.loadingKey] = false;
    }
  }
}

/**
 * Load DENIALS for the entire agent.log. Unlike AGENT LOG this needs the full
 * file so the all-time denial count is correct.
 */
export async function loadDenials(ctx: PaneCtx, agent: Agent, forceRefresh = false) {
  if (ctx.rightPane.denialsLoading) return;
  if (forceRefresh) ctx.rightPane.denialsContent = null;
  // Capture the agent's full id we started with — when we resolve we must NOT
  // touch shared state (denialsLoading) on behalf of a different agent's load,
  // otherwise we'd clobber the new agent's in-flight load flag.
  const startedForAgentKey = ctx.agentTree.agentKey(agent);
  ctx.rightPane.denialsLoading = true;
  let didRead = false;
  try {
    const fileSize = await statAgentLogSize(agent);
    if (ctx.currentAgentKey !== startedForAgentKey) return;
    const cached = ctx.rightPane.loadedDenialsLog;
    if (!forceRefresh && ctx.rightPane.denialsContent && fileSize !== null
      && cached?.agentKey === startedForAgentKey && cached.fileSize === fileSize) return;
    didRead = true;
    ctx.rightPane.updateContent();
    ctx.tui?.requestRender();
    const lines = await readAgentLog(agent);
    if (ctx.currentAgentKey === startedForAgentKey) {
      ctx.rightPane.denialsContent = parseDenials(lines);
      ctx.rightPane.loadedDenialsLog = fileSize === null ? null : { agentKey: startedForAgentKey, fileSize };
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

export async function loadAgentPrompt(ctx: PaneCtx, agent: Agent) {
  const key = ctx.agentTree.agentKey(agent);
  const content = await readAgentPrompt(agent);
  if (ctx.currentAgentKey === key) {
    ctx.rightPane.promptContent = content;
    ctx.rightPane.updateContent();
    ctx.tui?.requestRender();
  }
}

export async function loadDiff(ctx: PaneCtx, agent: Agent, forceRefresh = false) {
  if (ctx.rightPane.diffLoading) return;
  if (forceRefresh) ctx.rightPane.diffContent = null;
  ctx.rightPane.diffLoading = true;
  ctx.rightPane.updateContent();
  ctx.tui?.requestRender();
  const key = ctx.agentTree.agentKey(agent);
  try {
    const result = await diffAgent(agent);
    if (ctx.currentAgentKey === key) {
      const output = result.stdout || result.stderr || "(no output)";
      ctx.rightPane.diffContent = colorizeDiff(output.split("\n"));
      ctx.rightPane.diffLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  } catch (err) {
    if (ctx.currentAgentKey === key) {
      ctx.rightPane.diffContent = [`Error loading diff: ${err}`];
      ctx.rightPane.diffLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  }
}

export async function loadStatus(ctx: PaneCtx, agent: Agent, forceRefresh = false) {
  if (ctx.rightPane.statusLoading) return;
  if (forceRefresh) ctx.rightPane.statusContent = null;
  ctx.rightPane.statusLoading = true;
  ctx.rightPane.updateContent();
  ctx.tui?.requestRender();
  const key = ctx.agentTree.agentKey(agent);
  try {
    const result = await statusAgent(agent);
    if (ctx.currentAgentKey === key) {
      const output = result.stdout || result.stderr || "(no output)";
      ctx.rightPane.statusContent = output.split("\n");
      ctx.rightPane.statusLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  } catch (err) {
    if (ctx.currentAgentKey === key) {
      ctx.rightPane.statusContent = [`Error loading status: ${err}`];
      ctx.rightPane.statusLoading = false;
      ctx.rightPane.updateContent();
      ctx.tui?.requestRender();
    }
  }
}
