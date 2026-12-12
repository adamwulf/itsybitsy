/**
 * Polls tmux capture-pane for the selected agent (~1s interval).
 * Separate concern from watcher.ts: this handles live output capture
 * for display, while watcher handles structural agent changes.
 */

import type { ReadableStreamDefaultReader } from "node:stream/web";
import { keepAllowedLinks, linkifyMessageUrls } from "./hyperlinks";
import { stripAnsi } from "./parse-state";
import { SpawnContext } from "./types";
import { logToWatchLog } from "./watch-log";
import { tmuxSessionTarget } from "./validation";

/** Spawn context for tmux poller operations */
export const spawnCtx = new SpawnContext();

export interface TmuxPollerEvents {
  /**
   * Tmux output for display: plain text with tabs expanded, plus OSC 8 hyperlinks
   * for allowed link targets and bare message:// URLs (src/hyperlinks.ts).
   * Called only when the text or links differ from the last delivery for the
   * current session — the first capture after
   * setAgent()/start()/resume()/redeliverNext() is always delivered. A failed
   * capture is delivered as ("", "").
   */
  onOutput: (raw: string, stripped: string) => void;
  /** Optional capture for panes whose identity is stronger than a session name. */
  capture?: (session: string, lines: number | "beginning") => Promise<string | null>;
  onWidth?: (width: number) => void;
  onError?: (error: Error) => void;
}

/** Capture text, null for an unavailable or stale target, or undefined for a failed read. */
export type BeginningCaptureResult = string | null | undefined;

export type TmuxCaptureResult =
  | { status: "ok"; output: string }
  | { status: "error"; error: string; exitCode: number | null };

export type TmuxSessionProbeResult =
  | { status: "live" }
  | { status: "missing"; error: string }
  | { status: "unknown"; error: string; exitCode: number | null };

export type TmuxPaneProbeResult =
  | { status: "live" }
  | { status: "dead" }
  | { status: "unknown"; error: string; exitCode: number | null };

/** A capture plus the pane-dead probe that goes with it. `pane` is null when
 *  the capture failed: the probe is then not run (or not usable). */
export type TmuxCaptureWithPaneResult =
  | { capture: { status: "error"; error: string; exitCode: number | null }; pane: null }
  | { capture: { status: "ok"; output: string }; pane: TmuxPaneProbeResult };

// pi-tui v0.56.0's visibleWidth() expands \t to 3 spaces but its slicing
// helpers (sliceWithWidth/sliceByColumn/extractSegments) measure \t as 0
// columns via graphemeWidth (its leadingNonPrintingRegex strips control
// chars). The mismatch causes lines to exceed terminal width and crash the
// TUI when tmux capture-pane output contains literal tabs (e.g. codex agents
// editing .pbxproj). Pre-expand tabs to 3 spaces here so every TmuxPoller
// consumer gets tab-safe output without having to remember to expand at the
// callback site.
export function expandTabs(s: string): string {
  return s.includes("\t") ? s.replace(/\t/g, "   ") : s;
}

/** Capture logical lines with link targets for a dashboard pane. */
export async function captureDisplayPane(session: string, lines: number | "beginning" = 200): Promise<string | null> {
  const target = tmuxSessionTarget(session);
  if (lines === "beginning") {
    const result = await runCoordinatorCommand(["tmux", ...displayCaptureArgs(target, lines)], 5_000, spawnCtx.runner, "Agent capture timed out");
    return result.code === 0 ? result.text : null;
  }
  const proc = spawnCtx.runner(["tmux", ...displayCaptureArgs(target, lines)], { stdout: "pipe", stderr: "pipe" });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited, new Response(proc.stderr).text()]);
  return code === 0 ? text : null;
}

export function displayCaptureArgs(target: string, lines: number | "beginning"): string[] {
  // -J joins tmux's soft-wrapped continuation lines back into one logical
  // line (it preserves program-emitted \n, only rejoining lines tmux itself
  // wrapped). We reflow ourselves in the display path (wordWrapLines) so the
  // whole scrollback renders at ONE width — capture-pane -p alone returns
  // older lines hard-wrapped at the width the session had when they scrolled
  // in, which mixes wrap widths within a single buffer after resizeTmuxWindow.
  // -e is the only way to read a hyperlink's target: without it a Markdown
  // link captures as just its label. keepAllowedLinks removes everything else
  // -e adds.
  // A lone '-' starts at the oldest row tmux still retains in this pane.
  const start = lines === "beginning" ? "-" : `-${lines}`;
  return ["capture-pane", "-t", target, "-p", "-e", "-J", "-S", start, "-E", "-"];
}

/** Read the same exact session as the local dashboard. Check pane_dead in the
 * same tmux command queue so a remain-on-exit pane is reported as unavailable. */
export async function captureLiveDisplayPane(session: string, lines: number): Promise<string | null> {
  const target = tmuxSessionTarget(session);
  const result = await runCoordinatorCommand(["tmux", "display-message", "-p", "-t", target, "#{pane_dead}",
    ";", ...displayCaptureArgs(target, lines)], 5_000, spawnCtx.runner, "Agent capture timed out");
  return result.code === 0 && result.text.startsWith("0\n") ? result.text.slice(2) : null;
}

export const COORDINATOR_PANE_ID = "@ib-system-coordinator-pane-id";
export const COORDINATOR_PANE_COMMAND = "@ib-system-coordinator-command";

/** Capture the launch pane only while its recorded CLI is still in the foreground. */
export async function captureMarkedCoordinatorPane(
  session: string, machine: string, { timeoutMs = 5_000, lines = 200, log = logToWatchLog } = {},
): Promise<string | null> {
  const capture = await prepareMarkedPaneCommand(session, machine, "capture", id => displayCaptureArgs(id, lines).join(" "), timeoutMs, log);
  return capture ? capture() : null;
}

/** Look up the launch pane now. Revalidate its foreground in tmux when the paired caller sends Escape. */
export async function prepareCoordinatorEscape(session: string, machine: string, log = logToWatchLog): Promise<() => Promise<boolean>> {
  const send = await prepareMarkedPaneCommand(session, machine, "Escape", id => {
    const sendKey = `send-keys -t ${id} Escape ; display-message -p sent`;
    return `if-shell -F -t ${id} '#{pane_in_mode}' 'display-message -p in-mode' '${sendKey}'`;
  }, 5_000, log);
  if (!send) throw new Error("No active coordinator session");
  return async () => {
    const result = (await send()).trim();
    if (result === "in-mode") throw new Error("Exit tmux mode on the coordinator pane and retry");
    return result === "sent";
  };
}

async function prepareMarkedPaneCommand(
  session: string, machine: string, action: "capture" | "Escape", command: (paneId: string) => string,
  timeoutMs: number, log: (line: string) => void,
) {
  const failed = (detail: unknown) => {
    log(`[coordinator] Peer pane ${action} failed: ${detail instanceof Error ? detail.message : detail}`);
    return new Error(`Coordinator ${action} failed`);
  };
  const run = (cmd: string[]) => runCoordinatorCommand(cmd, timeoutMs).catch(err => { throw failed(err); });
  const target = tmuxSessionTarget(session);
  const record = await run(["tmux", "show-options", "-qv", "-t", target, COORDINATOR_PANE_ID]);
  if (record.code !== 0) {
    if (/^can't find session:/i.test(record.error.trim())) return null;
    throw failed(record.error.trim() || `show-options exited ${record.code}`);
  }
  const unverified = `Unverified coordinator pane; restart the system coordinator on ${machine}`;
  const id = record.text.trim();
  if (!/^%\d+$/.test(id)) throw new Error(unverified);
  // Evaluate the conditions in the same tmux command queue as the action.
  const recordedCommand = `#{${COORDINATOR_PANE_COMMAND}}`;
  const matches = `#{==:#{pane_id}:#{pane_dead}:#{pane_current_command},#{${COORDINATOR_PANE_ID}}:0:${recordedCommand}}`;
  return async () => {
    const result = await run(["tmux", "if-shell", "-F", "-t", id,
      `#{&&:#{!=:${recordedCommand},},${matches}}`, command(id)]);
    if (result.code !== 0 && !/^can't find pane:/i.test(result.error.trim())) {
      throw failed(result.error.trim() || `if-shell exited ${result.code}`);
    }
    if (result.code !== 0 || !result.text) throw new Error(unverified);
    return result.text;
  };
}

export async function runCoordinatorCommand(
  cmd: string[], timeoutMs: number, spawn = spawnCtx.runner, timeoutMessage = "Coordinator capture timed out",
) {
  const proc = spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout?.getReader();
  const stderr = proc.stderr?.getReader();
  const read = Promise.all([readPipe(stdout), proc.exited, readPipe(stderr)])
    .then(([text, code, error]) => ({ text, code, error }));
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(timeoutMessage)), timeoutMs);
  try {
    return await Promise.race([read, deadline.promise]);
  } catch (err) {
    proc.kill?.("SIGKILL");
    await Promise.allSettled([stdout?.cancel(), stderr?.cancel(), proc.exited]);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function readPipe(reader?: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export class TmuxPoller {
  private tmuxSession: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private events: TmuxPollerEvents;
  private lines: number;
  private generation = 0;
  private pollSequence = 0;
  private deliveredSequence = 0;
  /**
   * Filtered capture last delivered to onOutput for the current session (after
   * keepAllowedLinks, before linkifying), or null when nothing has been delivered
   * since the session was set or polling (re)started.
   * poll() skips onOutput when a filtered capture equals it: every delivery costs
   * the dashboard a full render, and an idle pane captures the same text every tick.
   */
  private lastDelivered: string | null = null;

  constructor(events: TmuxPollerEvents, lines = 200) {
    this.events = events;
    this.lines = lines;
  }

  /**
   * Update the scrollback length captured per poll. Triggers an immediate
   * poll if the value changed AND a session is set AND the poller is running,
   * so the next render reflects the new buffer size without waiting up to 1s
   * for the next tick.
   */
  setLines(n: number): void {
    if (n === this.lines) return;
    this.lines = n;
    if (this.tmuxSession && this.running) {
      this.poll();
    }
  }

  /** Set the agent to poll. Pass null to pause polling. */
  setAgent(tmuxSession: string | null): void {
    // Short-circuit when the session hasn't changed — the dashboard calls
    // setAgent() on every onUpdate (~2s), so without this guard we'd fire a
    // redundant poll() and getTmuxWindowWidth() every state-poll tick even
    // when the user hasn't switched agents.
    if (this.tmuxSession === tmuxSession) return;
    this.tmuxSession = tmuxSession;
    this.redeliverNext();
    // Immediately poll on agent change, and query the tmux window width once
    // for this session. Width only changes on terminal resize or our own
    // resizeTmuxWindow() calls, so polling it every tick wastes posix_spawn.
    if (tmuxSession && this.running) {
      this.poll();
      if (this.events.onWidth) {
        const target = tmuxSession;
        getTmuxWindowWidth(target).then((w) => {
          if (w !== null && this.tmuxSession === target) {
            this.events.onWidth!(w);
          }
        }).catch(() => {
          // Silently ignore — width query is best-effort
        });
      }
    }
  }

  start(): void {
    this.running = true;
    // The consumer may have dropped its copy while polling was stopped, so the
    // first capture after a (re)start is always delivered.
    this.lastDelivered = null;
    this.timer = setInterval(() => {
      if (this.running && this.tmuxSession) {
        this.poll();
      }
    }, 1000);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** True while the interval timer is active (i.e. between start() and stop()). */
  isRunning(): boolean {
    return this.running;
  }

  /**
   * Resume polling after a stop(). Starts the interval timer and, if a session
   * is already set, fires an immediate poll so the pane isn't stale for up to
   * 1s after becoming visible again. No-op if already running.
   */
  resume(): void {
    if (this.running) return;
    this.start();
    if (this.tmuxSession) {
      this.poll();
    }
  }

  /**
   * Deliver the next capture even if it equals the last one. Call this when the
   * consumer clears its copy of the output while the session stays the same
   * (e.g. a pane reset after a coordinator restart) — otherwise an unchanged
   * capture would never refill it.
   */
  redeliverNext(): void {
    this.generation++;
    this.lastDelivered = null;
  }

  /** Follow the live tail now, disregarding polls that started before the jump. */
  refresh(lines: number): void {
    this.lines = lines;
    if (!this.running || !this.tmuxSession) return;
    this.redeliverNext();
    void this.poll();
  }

  /** A one-time read of retained tmux history, independent of the live tail. */
  async captureBeginning(current: () => boolean): Promise<BeginningCaptureResult> {
    if (!this.running || !this.tmuxSession || !current()) return null;
    const target = tmuxSessionTarget(this.tmuxSession);
    const generation = this.generation;
    const sequence = ++this.pollSequence;
    try {
      if (this.events.capture) {
        const capture = await this.events.capture(this.tmuxSession, "beginning");
        if (generation !== this.generation || !current()) return null;
        if (capture === null) {
          if (sequence >= this.deliveredSequence) {
            this.deliveredSequence = sequence;
            this.deliverMissing();
          }
          return null;
        }
        return linkifyMessageUrls(keepAllowedLinks(expandTabs(capture)));
      }
      const capture = await runCoordinatorCommand(["tmux", ...displayCaptureArgs(target, "beginning")],
        5_000, spawnCtx.runner, "Agent capture timed out");
      if (generation !== this.generation || !current()) return null;
      if (capture.code !== 0) {
        if (sequence >= this.deliveredSequence && /^can't find session:/i.test(capture.error.trim())) {
          this.deliveredSequence = sequence;
          this.deliverMissing();
        }
        return null;
      }
      return linkifyMessageUrls(keepAllowedLinks(expandTabs(capture.text)));
    } catch (err) {
      if (generation !== this.generation || !current()) return null;
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      return undefined;
    }
  }

  private async poll(): Promise<void> {
    // Snapshot the session before async work to detect agent switches
    const targetSession = this.tmuxSession;
    if (!targetSession) return;
    const generation = this.generation;
    const sequence = ++this.pollSequence;
    const current = () => generation === this.generation && sequence >= this.deliveredSequence;

    try {
      const raw = await (this.events.capture ?? captureDisplayPane)(targetSession, this.lines);

      if (!current()) return;
      this.deliveredSequence = sequence;

      if (raw === null) {
        this.deliverMissing();
        return;
      }

      // Compared after filtering, so a pane that only changed color (a shimmering
      // spinner label) costs no render, the same as before -e.
      const expanded = keepAllowedLinks(expandTabs(raw));
      if (expanded === this.lastDelivered) return;
      this.lastDelivered = expanded;
      const stripped = stripAnsi(expanded);
      this.events.onOutput(linkifyMessageUrls(expanded), stripped);
      // Note: window width is queried once in setAgent() rather than on every
      // poll tick — it only changes on terminal resize or resizeTmuxWindow()
      // calls, so per-tick polling wasted ~1 posix_spawn/sec.
    } catch (err) {
      // Discard errors for stale polls too
      if (!current()) return;
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private deliverMissing(): void {
    if (this.lastDelivered === "") return;
    this.lastDelivered = "";
    this.events.onOutput("", "");
  }
}

/** Get the width of a tmux window for a session */
export async function getTmuxWindowWidth(tmuxSession: string): Promise<number | null> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "display-message", "-t", tmuxSessionTarget(tmuxSession), "-p", "#{window_width}"],
      { stdout: "pipe", stderr: "pipe" }
    );
    const raw = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return null;
    const width = parseInt(raw.trim(), 10);
    return isNaN(width) ? null : width;
  } catch { /* expected: tmux not running or session gone */
    return null;
  }
}

/** Resize a tmux window to a given width */
export async function resizeTmuxWindow(tmuxSession: string, width: number): Promise<boolean> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "resize-window", "-t", tmuxSessionTarget(tmuxSession), "-x", String(width)],
      { stdout: "pipe", stderr: "pipe" }
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/**
 * Clear the manual size override on a tmux window, switching to automatic
 * client-driven sizing. Call this before attaching a new client (e.g. Ghostty)
 * so the client's terminal dimensions take effect instead of the fixed width
 * set by `tmux new-session -d -x 60`.
 */
export async function clearTmuxWindowSizeOverride(tmuxSession: string): Promise<boolean> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "resize-window", "-A", "-t", tmuxSessionTarget(tmuxSession)],
      { stdout: "pipe", stderr: "pipe" }
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/**
 * List all tmux session names. Returns empty array if tmux is not running.
 */
export async function listTmuxSessions(): Promise<string[]> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "list-sessions", "-F", "#{session_name}"],
      { stdout: "pipe", stderr: "pipe" }
    );
    const raw = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return [];
    return raw.trim().split("\n").filter((s) => s.length > 0);
  } catch { /* expected: tmux server not running */
    return [];
  }
}

export interface TmuxInfoInventory {
  sessions: Set<string>;
  panePids: ReadonlyMap<string, number>;
}

/** Observe session names and unambiguous live pane launchers in one tmux query. */
export async function readTmuxInfoInventory(): Promise<TmuxInfoInventory | null> {
  try {
    const result = await runCoordinatorCommand(
      ["tmux", "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}\t#{pane_dead}"],
      250, spawnCtx.runner, "Tmux Info inventory timed out",
    );
    const pids = new Map<string, number>();
    const sessions = new Set<string>();
    if (result.code !== 0) {
      // A server on the default exit-empty setting disappears when its last
      // session is removed. A transport or permission failure is still unknown.
      const noServer = /^(?:no sessions|no server running on .+|error connecting to .+ \(No such file or directory\))$/;
      return noServer.test(result.error.trim()) ? { sessions, panePids: pids } : null;
    }
    for (const line of result.text.split("\n")) {
      const [session, pid, dead] = line.split("\t");
      if (!session) continue;
      if (sessions.has(session)) {
        pids.delete(session);
        continue;
      }
      sessions.add(session);
      if (dead === "0" && /^[1-9]\d*$/.test(pid ?? "") && Number(pid) <= 2147483647) {
        pids.set(session, Number(pid));
      }
    }
    return { sessions, panePids: pids };
  } catch { /* tmux server unavailable */ return null; }
}

/**
 * Kill a tmux session by name.
 */
export interface TmuxKillResult {
  ok: boolean;
  error?: string;
  exitCode: number | null;
}

/** Kill a tmux session while preserving diagnostics for lifecycle audit logs. */
export async function killTmuxSessionResult(sessionName: string): Promise<TmuxKillResult> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "kill-session", "-t", tmuxSessionTarget(sessionName)],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode === 0) return { ok: true, exitCode };
    return {
      ok: false,
      error: stderr.trim() || `tmux kill-session exited ${exitCode}`,
      exitCode,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      exitCode: null,
    };
  }
}

/** Backward-compatible boolean wrapper for non-diagnostic callers. */
export async function killTmuxSession(sessionName: string): Promise<boolean> {
  return (await killTmuxSessionResult(sessionName)).ok;
}

/**
 * Check if a tmux session has any attached clients (e.g. opened in Ghostty/Terminal.app).
 * Returns true if at least one client is attached.
 */
export async function hasAttachedClient(tmuxSession: string): Promise<boolean> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "list-clients", "-t", tmuxSessionTarget(tmuxSession), "-F", "#{client_name}"],
      { stdout: "pipe", stderr: "pipe" }
    );
    const raw = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return false;
    return raw.trim().split("\n").some((s) => s.length > 0);
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/**
 * Capture tmux output for a single agent (one-shot).
 * Used by watcher to detect agent state.
 */
export async function captureTmuxOutput(tmuxSession: string, lines = 5000): Promise<string | null> {
  const result = await captureTmuxOutputResult(tmuxSession, lines);
  return result.status === "ok" ? result.output : null;
}

/** Newer tmux escapes control bytes unless paste-buffer receives -S. */
export function tmuxRawPasteFlags(usage: string): string | undefined {
  const flags = /^\[-([dprS]+)\]/.exec(usage)?.[1];
  if (flags?.includes("r")) return flags.includes("S") ? "-drS" : "-dr";
}

/**
 * The command {@link captureTmuxOutputResult} runs: the last `lines` logical
 * lines of the session's pane. A peer's `S` runs the same command on its host
 * (src/peers/remote-snapshot.ts), through a bounded runner.
 *
 * -J joins tmux's soft-wrapped continuation lines back into single logical
 * lines (program-emitted \n are preserved). State detection consumes these
 * UNWRAPPED logical lines so a marker never straddles a physical wrap
 * boundary and the last-N-line windows measure real content, not the pane's
 * former wrap width. See parse-state.ts windows (RECENT/STANDARD/BROAD).
 */
export function tmuxCaptureCommand(tmuxSession: string, lines = 5000, styled = false): string[] {
  return ["tmux", "capture-pane", "-t", tmuxSessionTarget(tmuxSession), "-p", ...(styled ? ["-e"] : []), "-J", `-S`, `-${lines}`, "-E", "-"];
}

/**
 * Capture tmux output without collapsing every failure into "session missing".
 *
 * A failed capture is an unavailable observation, not proof that the session
 * disappeared. Lifecycle callers use this result to avoid reaping a live
 * agent after a transient spawn/tmux error; the legacy nullable wrapper above
 * remains for display-only callers.
 */
export async function captureTmuxOutputResult(
  tmuxSession: string,
  lines = 5000,
  styled = false,
): Promise<TmuxCaptureResult> {
  try {
    const proc = spawnCtx.runner(tmuxCaptureCommand(tmuxSession, lines, styled), { stdout: "pipe", stderr: "pipe" });
    const [raw, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      return {
        status: "error",
        error: stderr.trim() || `tmux capture-pane exited ${exitCode}`,
        exitCode,
      };
    }
    return { status: "ok", output: styled ? raw : stripAnsi(raw) };
  } catch (error) {
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      exitCode: null,
    };
  }
}

/**
 * Probe one exact tmux session and distinguish confirmed absence from an
 * unavailable observation. Only `missing` is safe evidence for lifecycle
 * teardown; permission errors and unexpected tmux failures are `unknown`.
 */
export async function probeTmuxSession(tmuxSession: string): Promise<TmuxSessionProbeResult> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode === 0) return { status: "live" };

    const detail = stderr.trim() || `tmux has-session exited ${exitCode}`;
    // Only a response from a reachable tmux server that names the exact
    // missing session is affirmative absence. Socket/server visibility
    // failures remain unknown: a sandbox may simply be unable to see the
    // authoritative server.
    if (/^can't find session:/i.test(detail)) {
      return { status: "missing", error: detail };
    }
    return { status: "unknown", error: detail, exitCode };
  } catch (error) {
    return {
      status: "unknown",
      error: error instanceof Error ? error.message : String(error),
      exitCode: null,
    };
  }
}

/** Probe the current pane addressed by local send-keys. */
export async function isDeliveryPaneLive(session: string, timeoutMs = 2_000): Promise<boolean> {
  const result = await runCoordinatorCommand(
    ["tmux", "display-message", "-p", "-t", tmuxSessionTarget(session), "#{pane_dead}"],
    timeoutMs, spawnCtx.runner, "Delivery pane probe timed out",
  );
  return result.code === 0 && result.text.trim() === "0";
}

/**
 * Ask tmux for authoritative pane-dead metadata. Pane contents are not safe
 * lifecycle evidence because an agent can quote tmux's "Pane is dead" banner
 * while inspecting source or tests.
 */
export async function probeTmuxPane(tmuxSession: string): Promise<TmuxPaneProbeResult> {
  try {
    const proc = spawnCtx.runner(
      // -s covers every window in the session. Without it, list-panes only
      // reports the selected window and can falsely call a multi-window
      // session dead while another window still has a live pane.
      ["tmux", "list-panes", "-s", "-t", tmuxSessionTarget(tmuxSession), "-F", "#{pane_dead}"],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return {
        status: "unknown",
        error: stderr.trim() || `tmux list-panes exited ${exitCode}`,
        exitCode,
      };
    }

    const states = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return classifyPaneDead(states, stdout, exitCode);
  } catch (error) {
    return {
      status: "unknown",
      error: error instanceof Error ? error.message : String(error),
      exitCode: null,
    };
  }
}

/** Classify `#{pane_dead}` values, one per pane across every window. The
 *  session is dead only when every pane is; anything but 0/1 is unknown. */
function classifyPaneDead(states: string[], rawOutput: string, exitCode: number): TmuxPaneProbeResult {
  if (states.length === 0 || states.some((state) => state !== "0" && state !== "1")) {
    return {
      status: "unknown",
      error: `unexpected tmux pane_dead output: ${rawOutput.trim() || "<empty>"}`,
      exitCode,
    };
  }
  return states.every((state) => state === "1") ? { status: "dead" } : { status: "live" };
}

/**
 * The per-agent watchdog's tick observation in ONE tmux client: the
 * all-window pane-dead probe ({@link probeTmuxPane}) and the history capture
 * ({@link captureTmuxOutputResult}) run as one tmux command sequence:
 *
 *   list-panes -s -t =S: -F "<nonce> #{pane_dead}" ;
 *   display-message -p -t =S: "<nonce> end" ;
 *   capture-pane -t =S: -p -J -S -<lines> -E -
 *
 * stdout is one "<nonce> 0|1" line per pane, the "<nonce> end" line, then the
 * pane text. Pane contents are never lifecycle evidence, so pane-dead values
 * are read only from the lines BEFORE the first end marker. tmux writes those
 * before capture-pane runs, so nothing the agent prints can be read as a pane
 * line, even if it prints the nonce. The nonce is a fresh random value per
 * call; a line without it is not ours and makes the pane state unknown.
 *
 * Measured with real tmux 3.6a on a private `-L` server (2026-10-12):
 * - live session: exit 0, stdout "N 0\nN end\n<pane>".
 * - remain-on-exit dead pane: exit 0, "N 1\nN end\n<pane>…Pane is dead (status 3, …)".
 * - two windows, the current one dead, the other live: exit 0,
 *   "N 1\nN 0\nN end\n<the dead window's pane>" → live, as `list-panes -s` was.
 * - two windows, both dead: exit 0, "N 1\nN 1\nN end\n…" → dead.
 * - missing session: exit 1, stdout "", stderr "can't find session: S". The
 *   first failing command stops the sequence: nothing after it runs.
 * - a later command failing (capture-pane of a missing window): exit 1, stdout
 *   keeps the earlier commands' lines, stderr is the failing command's error.
 * - no tmux server: exit 1, stderr "error connecting to …", no command ran.
 * - pane text "N 1\nN end" (forged with the nonce): exit 0, read as pane text
 *   after the real end marker; the pane state stays live.
 * So exit 0 means every command ran. Any other exit is reported as a capture
 * failure carrying tmux's stderr, so the caller runs the same exact
 * has-session probe that a failed capture always got.
 */
export async function captureTmuxWithPaneState(
  tmuxSession: string,
  lines = 5000
): Promise<TmuxCaptureWithPaneResult> {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const target = tmuxSessionTarget(tmuxSession);
  try {
    // `;` as its own argv element separates tmux commands; no argument here
    // ends in `;` (session names are allowlisted), so none is split by accident.
    const proc = spawnCtx.runner(
      [
        "tmux",
        "list-panes", "-s", "-t", target, "-F", `${nonce} #{pane_dead}`, ";",
        "display-message", "-p", "-t", target, `${nonce} end`, ";",
        "capture-pane", "-t", target, "-p", "-J", "-S", `-${lines}`, "-E", "-",
      ],
      { stdout: "pipe", stderr: "pipe" }
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return {
        capture: {
          status: "error",
          error: stderr.trim() || `tmux list-panes/capture-pane exited ${exitCode}`,
          exitCode,
        },
        pane: null,
      };
    }

    const states: string[] = [];
    let pos = 0;
    while (true) {
      const eol = stdout.indexOf("\n", pos);
      const line = eol < 0 ? null : stdout.slice(pos, eol);
      if (line === null || !line.startsWith(`${nonce} `)) {
        // No end marker, or a line that is not ours: the pane state is
        // unknown, and the capture cannot be located (callers do not read it).
        return {
          capture: { status: "ok", output: "" },
          pane: {
            status: "unknown",
            error: `unexpected tmux pane_dead output: ${stdout.slice(0, 200).trim() || "<empty>"}`,
            exitCode,
          },
        };
      }
      pos = eol + 1;
      const value = line.slice(nonce.length + 1);
      if (value === "end") break;
      states.push(value);
    }
    return {
      capture: { status: "ok", output: stripAnsi(stdout.slice(pos)) },
      pane: classifyPaneDead(states, stdout.slice(0, pos), exitCode),
    };
  } catch (error) {
    return {
      capture: {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        exitCode: null,
      },
      pane: null,
    };
  }
}

/**
 * Send the Escape key to a tmux session. Used to interrupt a stuck/long-running
 * agent without closing it.
 */
export async function sendTmuxEscape(tmuxSession: string): Promise<boolean> {
  try {
    const proc = spawnCtx.runner(
      ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), "Escape"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch {
    return false;
  }
}
