/**
 * One view of a captured terminal, shared by every capture pane in `ib watch`:
 * a local agent's center pane and the system coordinator (TmuxPaneComponent),
 * the per-repo coordinator section (RightPaneComponent), and a remote agent or
 * peer coordinator (RemotePane).
 *
 * It holds the capture's raw text (tmux `-J` logical lines with allowed
 * links), the CLI whose input box is sliced off it, and the chrome-slice and
 * wrap caches. `body()` draws the scroll window with its `── ↓ N lines below
 * ──` indicator; `statusLines()` reads the current CLI status from the live
 * tail. Each pane keeps its own placeholder states. A remote pane can hold
 * its requested offset until a larger capture arrives (SPEC §20.5). Each
 * delivered message's `[sent by ...]:` prefix is colored as it is wrapped
 * (sender-highlight.ts).
 */

import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { isCodexBackedCli, type AgentCli } from "../agent-cli";
import { closeOsc8 } from "../hyperlinks";
import type { BeginningCaptureResult } from "../tmux-poller";
import { BOLD, DIM, RED, RESET } from "./colors";
import { highlightSenderPrefixes } from "./sender-highlight";
import { computeChromeSlice, padLines, WordWrapCache, type ChromeSlice } from "./wrap";

/**
 * Lines of history to capture for a pane `height` rows tall, scrolled back
 * `scrollBack` rows: what it shows, ten more for the CLI's input box, and
 * at least 200 so input-box detection has context. A remote pane clamps this
 * to the wire's 200–5,000 (clampPaneLines).
 */
export function captureBudget(height: number, scrollBack: number): number {
  return Math.max(200, height + scrollBack + 10);
}

interface BeginningScroll {
  /** Ordinary scroll inputs received while waiting for the oldest rows. */
  deltas: number[];
}

export interface CaptureBodyOptions {
  width: number;
  /** Rows to fill, the error line included. */
  height: number;
  /** Rows back from the live tail, or movement relative to the oldest retained row. */
  scrollBack: number | BeginningScroll;
  /** Slice the CLI's input box off before wrapping. */
  trimChrome: boolean;
  /**
   * `top` (the default) pads below short output. `bottom` drops trailing blank
   * rows and pads above, so the newest output sits on the last row (the
   * per-repo coordinator).
   */
  pin?: "top" | "bottom";
  /** A red line below the output that stays while scrolling (a failed remote read). */
  error?: string | null;
}

export interface CaptureBody {
  /** `height` rows. Below one row, top-pinned: whatever the old center pane's arithmetic leaves (body()). */
  lines: string[];
  /** The offset shown: `scrollBack` clamped to `maxOffset`. */
  offset: number;
  /** The largest offset this output allows at this width and height. */
  maxOffset: number;
}

export class CaptureView {
  /** Undefined before the first live reply, null when the session is unavailable. */
  private liveRaw: string | null | undefined;
  /** Retain a large read while browsing it. Regular polls keep the live tail ready. */
  private history: string | null = null;
  /** Use the oldest row as the anchor until the first ordinary movement is drawn. */
  private beginning: BeginningScroll | null = null;
  private pendingJump: BeginningScroll | null = null;
  private offset = 0;
  private maxOffset = 0;
  private lastGeometry: Omit<CaptureBodyOptions, "scrollBack"> | null = null;
  /** The CLI whose input box `chromeSlice()` looks for. */
  cli: AgentCli = "claude";
  /** Keyed on (raw, width); `get` hands back the array it memoizes. */
  private wrapCache = new WordWrapCache(highlightSenderPrefixes);
  /**
   * Width-independent: chrome is detected on the UNWRAPPED logical lines,
   * since a pinned-width separator wrapped to a narrow pane becomes many
   * separator rows (SPEC §13.8). Keyed on the raw text and the CLI.
   */
  private chromeCache: Partial<Record<"live" | "history", { raw: string; cli: AgentCli; slice: ChromeSlice }>> = {};

  get raw(): string | null { return this.history ?? this.liveRaw ?? null; }
  set raw(raw: string | null) {
    this.liveRaw = raw;
    if (raw === null) {
      this.scrollBack = 0;
      this.maxOffset = 0;
      this.wrapCache.reset();
      delete this.chromeCache.live;
    }
  }

  get hasHistory(): boolean { return this.history !== null; }

  get scrollBack(): number {
    if (this.beginning && this.lastGeometry) {
      return this.body({ ...this.lastGeometry, scrollBack: this.beginning }).offset;
    }
    return this.offset;
  }

  set scrollBack(offset: number) {
    this.cancelJump();
    this.beginning = null;
    this.offset = offset;
    if (offset === 0) this.clearHistory();
  }

  scrollBy(lines: number, clampDownToDisplayed = false): void {
    // Resolve these inputs together against the actual wrapped history.
    const beginning = this.pendingJump ?? this.beginning;
    if (beginning) {
      beginning.deltas.push(lines);
      return;
    }

    if (this.hasHistory) {
      this.scrollBack = clampScrollBack(this.offset + lines, this.maxOffset);
      return;
    }
    // Keep upward requests for more history, but start downward steps from
    // the visible edge when the requested offset exceeded the capture.
    const from = lines < 0 && clampDownToDisplayed ? Math.min(this.offset, this.maxOffset) : this.offset;
    this.scrollBack = Math.max(0, from + lines);
  }

  captureLines(height: number): number {
    return captureBudget(height, this.hasHistory ? 0 : this.offset);
  }

  cancelJump(): void {
    this.pendingJump = null;
  }

  private clearHistory(): void {
    if (!this.hasHistory) return;
    this.history = null;
    this.beginning = null;
    this.wrapCache.reset();
    delete this.chromeCache.history;
  }

  /** Report whether the reply applied history or replayed input on the current capture. */
  async jumpToBeginning(read: (current: () => boolean) => Promise<BeginningCaptureResult>, visible: () => boolean): Promise<boolean> {
    if (this.pendingJump !== null || this.liveRaw === null) return false;
    const jump: BeginningScroll = { deltas: [] };
    this.pendingJump = jump;
    const current = () => this.pendingJump === jump && visible();
    try {
      const raw = await read(current);
      if (raw === null || !current()) return false;
      if (raw === undefined) {
        if (!this.raw || jump.deltas.length === 0) return false;
        this.cancelJump();
        for (const delta of jump.deltas) this.scrollBy(delta, true);
        return true;
      }
      this.history = raw;
      this.beginning = jump;
      return true;
    } finally {
      if (this.pendingJump === jump) this.cancelJump();
    }
  }
  /** Drop the capture and both caches. */
  reset(raw: string | null = null): void {
    this.scrollBack = 0;
    this.maxOffset = 0;
    this.lastGeometry = null;
    this.liveRaw = raw ?? undefined;
    this.wrapCache.reset();
    this.chromeCache = {};
  }

  /** The live capture or history split at its own CLI input box. */
  chromeSlice(source: "live" | "history" = "live"): ChromeSlice {
    const raw = (source === "live" ? this.liveRaw : this.history) ?? "";
    const cached = this.chromeCache[source];
    if (cached && cached.raw === raw && cached.cli === this.cli) return cached.slice;
    const slice = computeChromeSlice(raw, isCodexBackedCli(this.cli), this.cli === "agy");
    this.chromeCache[source] = { raw, cli: this.cli, slice };
    return slice;
  }

  /** The CLI's status lines from below its input box, each truncated to `width`, never wrapped. */
  statusLines(width: number): string[] {
    if (!this.liveRaw) return [];
    return this.chromeSlice().statusLines.map((line) => closeOsc8(truncateToWidth(line, width, "")));
  }

  /** The transcript (above the input box when `trimChrome`) word-wrapped to `width`. */
  wrapped(width: number, trimChrome: boolean): string[] {
    const raw = this.raw;
    if (raw === null) return [];
    const transcript = trimChrome ? this.chromeSlice(this.hasHistory ? "history" : "live").transcriptRaw : raw;
    return this.wrapCache.get(transcript, width);
  }

  /** Save the viewport even while a placeholder is drawn, for input before the next paint. */
  rememberGeometry(options: Omit<CaptureBodyOptions, "scrollBack">): void {
    this.lastGeometry = options;
  }

  renderBody(options: Omit<CaptureBodyOptions, "scrollBack">, keepRequestedOffset = false): CaptureBody {
    this.rememberGeometry(options);
    const beginning = this.beginning;
    let body = this.body({ ...options, scrollBack: beginning ?? this.offset });
    if (beginning?.deltas.length) {
      this.beginning = null;
      if (body.offset === 0 && this.liveRaw) {
        this.clearHistory();
        body = this.body({ ...options, scrollBack: 0 });
      }
    }
    this.maxOffset = body.maxOffset;
    if (!keepRequestedOffset || this.hasHistory || beginning !== null) this.offset = body.offset;
    if (this.offset === 0) this.clearHistory();
    return body;
  }

  /**
   * The scroll window: the newest rows, or older ones when scrolled back,
   * with `── ↓ N lines below ──` on the last row above the error line.
   *
   * Top-pinned, the arithmetic is the center pane's as it has always been,
   * including a height below zero: the dashboard gives the center pane one
   * when the CLI's status lines outnumber the rows (a long `/` menu), and the
   * rows that come out are what SplitPane and the input overlay place.
   */
  body(options: CaptureBodyOptions): CaptureBody {
    const { width, height, scrollBack, trimChrome, pin = "top", error = null } = options;
    const rows = this.wrapped(width, trimChrome);
    let length = rows.length;
    if (pin === "bottom") {
      while (length > 0 && rows[length - 1]!.trim() === "") length--;
    }
    const room = height - (error === null ? 0 : 1);
    const hasIndicator = room > 1;
    const maxOffset = length <= room ? 0 : length - room + Number(hasIndicator);
    const offset = typeof scrollBack === "number"
      ? Math.min(scrollBack, maxOffset)
      : scrollBack.deltas.reduce((from, delta) => clampScrollBack(from + delta, maxOffset), maxOffset);
    const showIndicator = offset > 0 && (hasIndicator || room <= 0);
    const shown = showIndicator ? room - 1 : room;
    const end = length - offset;
    // Below one row, `end` can be negative, and slice() then counts it from the end.
    const lines = rows.slice(Math.max(0, end - shown), end).map((row) => truncateToWidth(row, width, ""));
    if (showIndicator) lines.push(truncateToWidth(`${DIM}── ↓ ${offset} lines below ──${RESET}`, width, ""));
    const body = pin === "bottom"
      ? [...Array<string>(Math.max(0, room - lines.length)).fill(" "), ...lines]
      : padLines(lines, room);
    if (error !== null && height > 0) body.push(captureErrorLine(error, width));
    return { lines: body, offset, maxOffset };
  }
}

function clampScrollBack(offset: number, maxOffset: number): number {
  return Math.max(0, Math.min(offset, maxOffset));
}

/** The red line a capture pane shows below its rows for a failed read. */
export function captureErrorLine(error: string, width: number): string {
  return truncateToWidth(`${RED}${error}${RESET}`, width, "…");
}

/** `text` centered in `width` (left padding only), truncated to it. */
function centered(text: string, width: number): string {
  const pad = Math.max(0, Math.floor((width - visibleWidth(text)) / 2));
  return truncateToWidth(" ".repeat(pad) + text, width, "");
}

/**
 * The panel a local agent's pane shows while its tmux session has an attached
 * client: the agent id, the session and `[opened in terminal]`, centered.
 */
export function openedInTerminalPanel(width: number, height: number, id: string, session: string): string[] {
  const lines: string[] = [];
  const mid = Math.floor(height / 2);
  for (let i = 0; i < height; i++) {
    if (i === mid - 1) lines.push(centered(`${DIM}${id}${RESET}`, width));
    else if (i === mid) lines.push(centered(`${DIM}${session}${RESET}`, width));
    else if (i === mid + 1) lines.push(centered(`${DIM}[opened in terminal]${RESET}`, width));
    else lines.push("");
  }
  return lines;
}

/**
 * The panel a local agent's pane shows when it has no live tmux session: the
 * id, the state in `stateColor`, `No active tmux session`, then the stopped
 * note for a stopped agent or else `detail` (the local pane's `Session: <name>`;
 * none for a remote agent, whose session name stays on its machine).
 */
export function noSessionPanel(width: number, height: number, agent: { id: string; state: string; stateColor: string; detail?: string }): string[] {
  const lines = [
    truncateToWidth(`${BOLD}${agent.id}${RESET}`, width, ""),
    truncateToWidth(`${agent.stateColor}${agent.state}${RESET}`, width, ""),
    "",
    truncateToWidth(`${DIM}No active tmux session${RESET}`, width, ""),
  ];
  if (agent.state === "stopped") {
    lines.push(truncateToWidth(`${DIM}Agent has stopped or been archived.${RESET}`, width, ""));
  } else if (agent.detail !== undefined) {
    lines.push(truncateToWidth(`${DIM}${agent.detail}${RESET}`, width, ""));
  }
  return padLines(lines, height);
}
