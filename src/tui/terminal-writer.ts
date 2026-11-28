/**
 * `ib watch`'s terminal output, written without ever blocking (SPEC §8.16).
 *
 * In Bun, `process.stdout.write` on a TTY blocks the whole JS event loop once
 * the pty buffer is full. A terminal that stops reading (Ghostty while the
 * display is off) then freezes everything that shares the loop: the peering
 * accept loop, request answers, the poller, every timer. On the CI Mac a 1 s
 * timer ran 384 s late and the peer link dropped. `Bun.stdout.writer()`
 * blocks the same way.
 *
 * So the dashboard writes to its own fd on `/dev/tty`, opened `O_NONBLOCK`.
 * fd 1 is left alone: its open file description is shared with the user's
 * shell, and `O_NONBLOCK` set there would outlive `ib watch` and break the
 * shell. Without a usable `/dev/tty` (stdout not a TTY, no controlling
 * terminal: tests, pipes) the output falls back to `process.stdout.write`.
 *
 * The writer:
 * - never blocks: a write the terminal cannot take now (EAGAIN, or a partial
 *   write) leaves its exact unwritten bytes queued, in order, and a retry is
 *   scheduled. Bytes are only ever trimmed off the head of the queue, so an
 *   escape sequence is never cut or reordered.
 * - retries on the next event-loop turn while the terminal is taking bytes
 *   (it took some in the last SPIN_MS), and on a timer once it is not. A
 *   macOS pty takes at most 1 KB per write(2), and with output processing
 *   (`\n` to `\r\n`) about a third of writes meet a full buffer even while
 *   the reader keeps up (measured): waiting RETRY_MS after each of those
 *   capped a reading terminal near 200 KB/s, where a blocking write
 *   delivered 320 KB/s.
 * - declares a stall when the queue has not drained for STALL_AFTER_MS (or
 *   holds more than MAX_BACKLOG_BYTES). While stalled, frame writes are
 *   dropped instead of queued (the TUI only needs its latest state); control
 *   writes (modes, the title, restore sequences) are still queued. When the
 *   queue drains after frames were dropped, the redraw handler asks the TUI
 *   for one full redraw, which puts pi-tui's differential renderer back in
 *   step with the screen.
 * - logs one watch.log line when a stall starts and one when it ends, with
 *   its length and the frames dropped. Single EAGAINs are not logged.
 * - on exit, beginShutdown() waits a bounded time for what is pending, and
 *   every later write (the restore sequences) waits for the terminal within
 *   that same deadline, so a stuck terminal cannot hang the exit.
 */

import { constants, openSync, writeSync } from "node:fs";
import { isatty } from "node:tty";
import { logToWatchLog } from "../watch-log";

/** After the terminal last took bytes, retry on the next event-loop turn for this long. */
export const SPIN_MS = 3;
/** Retry delay once the terminal stopped taking bytes, before a stall. */
export const RETRY_MS = 10;
/** Retry delay once a stall is declared: a locked screen can last all night. */
export const STALLED_RETRY_MS = 100;
/** A queue that has not drained for this long is a stall. */
export const STALL_AFTER_MS = 500;
/** A queue over this many bytes is a stall at once, however young. */
export const MAX_BACKLOG_BYTES = 1024 * 1024;
/** The exit paths' total wait for the terminal to take what is pending. */
export const EXIT_FLUSH_MS = 1000;
/** Poll step of that wait, after an attempt the terminal took nothing more of. */
const EXIT_POLL_MS = 1;

export interface TerminalOutput {
  /** `tty`: the non-blocking `/dev/tty` writer. `stdout`: the blocking `process.stdout.write` fallback. */
  readonly kind: "tty" | "stdout";
  /** Screen content. Dropped while the terminal is stalled; one full redraw replaces it. */
  writeFrame(data: string): void;
  /** Mode changes, the title, restore sequences. Never dropped. */
  writeControl(data: string): void;
  /**
   * Start the exit: wait up to `maxWaitMs` for what is pending. From then on
   * each write also waits for the terminal to take it, within the same
   * deadline. Idempotent: a second call keeps the first deadline.
   */
  beginShutdown(maxWaitMs?: number): void;
  /** Called when a stall that dropped frames has drained. */
  setRedrawHandler(handler: () => void): void;
}

/** The blocking fallback: exactly the old `process.stdout.write` behaviour. */
export class StdoutTerminalOutput implements TerminalOutput {
  readonly kind = "stdout";
  constructor(private readonly write: (data: string) => void = (data) => { process.stdout.write(data); }) {}
  writeFrame(data: string): void { this.write(data); }
  writeControl(data: string): void { this.write(data); }
  beginShutdown(): void { /* process.stdout.write has already written everything */ }
  setRedrawHandler(): void { /* never drops a frame */ }
}

export interface NonBlockingWriterDeps {
  /** Write some of `bytes` now and return how many were taken. Throws an `EAGAIN` error when none can be. */
  write(bytes: Uint8Array): number;
  now(): number;
  /** Run `fn` after `ms` (0: on the next event-loop turn). Returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  /** Synchronous sleep, used only by the bounded exit wait. */
  sleepSync(ms: number): void;
  log(line: string): void;
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : String(err);
}

/** The terminal cannot take bytes right now; try again later. */
function isWouldBlock(err: unknown): boolean {
  const code = errorCode(err);
  return code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EINTR";
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export class NonBlockingTerminalWriter implements TerminalOutput {
  readonly kind = "tty";
  /** Accepted bytes the terminal has not taken yet, oldest first. Only the head is ever trimmed. */
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  /** When a write first left bytes unwritten since the queue was last empty; null while it is empty. */
  private backlogSince: number | null = null;
  private stalled = false;
  private droppedWrites = 0;
  private droppedBytes = 0;
  /** When the terminal last took bytes. */
  private lastProgressAt = -Infinity;
  private cancelRetry: (() => void) | null = null;
  private shutdownDeadline: number | null = null;
  private shutdownGaveUp = false;
  private failed = false;
  private redrawHandler: (() => void) | null = null;

  constructor(private readonly deps: NonBlockingWriterDeps) {}

  /** Bytes accepted but not yet taken by the terminal. */
  get pendingBytes(): number { return this.queuedBytes; }
  get isStalled(): boolean { return this.stalled; }

  setRedrawHandler(handler: () => void): void {
    this.redrawHandler = handler;
  }

  writeFrame(data: string): void {
    if (this.failed) return;
    if (this.stalled) {
      this.droppedWrites += 1;
      this.droppedBytes += Buffer.byteLength(data, "utf8");
      return;
    }
    this.enqueue(data);
  }

  writeControl(data: string): void {
    if (this.failed) return;
    this.enqueue(data);
  }

  beginShutdown(maxWaitMs = EXIT_FLUSH_MS): void {
    if (this.shutdownDeadline === null) this.shutdownDeadline = this.deps.now() + maxWaitMs;
    this.flush(true);
  }

  private enqueue(data: string): void {
    const bytes = Buffer.from(data, "utf8");
    if (bytes.length === 0) return;
    this.queue.push(bytes);
    this.queuedBytes += bytes.length;
    this.flush(this.shutdownDeadline !== null);
  }

  /** Write what the terminal takes now; during shutdown, keep trying until the deadline. */
  private flush(waitForDeadline: boolean): void {
    this.writeAvailable();
    if (waitForDeadline && this.shutdownDeadline !== null) {
      while (this.queue.length > 0 && !this.failed) {
        const left = this.shutdownDeadline - this.deps.now();
        if (left <= 0) {
          if (!this.shutdownGaveUp) {
            this.shutdownGaveUp = true;
            this.deps.log(`terminal: exit flush gave up with ${size(this.queuedBytes)} unwritten; the terminal is not reading`);
          }
          break;
        }
        this.deps.sleepSync(Math.min(EXIT_POLL_MS, left));
        this.writeAvailable();
      }
    }
    this.settle();
  }

  /** Write queued bytes, oldest first, until the terminal stops taking them. */
  private writeAvailable(): void {
    let progressed = false;
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      let written: number;
      try {
        written = this.deps.write(head);
      } catch (err) {
        if (!isWouldBlock(err)) this.fail(err);
        break;
      }
      if (written <= 0) break;
      progressed = true;
      this.queuedBytes -= written;
      if (written >= head.length) this.queue.shift();
      else this.queue[0] = head.subarray(written);
    }
    if (progressed) this.lastProgressAt = this.deps.now();
  }

  /** After a write attempt: end or declare a stall, and keep a retry pending while bytes remain. */
  private settle(): void {
    if (this.failed) return;
    const now = this.deps.now();
    this.cancelPendingRetry();
    if (this.queue.length === 0) {
      const since = this.backlogSince ?? now;
      this.backlogSince = null;
      if (!this.stalled) return;
      this.stalled = false;
      const dropped = this.droppedWrites;
      const droppedBytes = this.droppedBytes;
      this.droppedWrites = 0;
      this.droppedBytes = 0;
      this.deps.log(
        `terminal: reading again after ${seconds(now - since)}; dropped ${dropped} frame writes (${size(droppedBytes)})`
        + (dropped > 0 ? ", full redraw" : ""),
      );
      if (dropped > 0) this.redrawHandler?.();
      return;
    }
    if (this.backlogSince === null) this.backlogSince = now;
    if (!this.stalled && (now - this.backlogSince >= STALL_AFTER_MS || this.queuedBytes > MAX_BACKLOG_BYTES)) {
      this.stalled = true;
      this.deps.log(
        `terminal: stopped reading (${size(this.queuedBytes)} unwritten for ${seconds(now - this.backlogSince)}); dropping frames until it reads again`,
      );
    }
    // Rescheduled after every attempt, so a slow timer left from a stuck
    // moment never delays a terminal that is taking bytes again.
    const delay = now - this.lastProgressAt < SPIN_MS ? 0 : this.stalled ? STALLED_RETRY_MS : RETRY_MS;
    this.cancelRetry = this.deps.schedule(() => {
      this.cancelRetry = null;
      this.flush(false);
    }, delay);
  }

  private cancelPendingRetry(): void {
    if (this.cancelRetry === null) return;
    this.cancelRetry();
    this.cancelRetry = null;
  }

  /** A write error other than "not now": the terminal is gone. Stop writing. */
  private fail(err: unknown): void {
    this.failed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.cancelPendingRetry();
    this.deps.log(`terminal: writing to /dev/tty failed (${errorCode(err)}); ib watch stops drawing`);
  }
}

export interface OpenTerminalOutputDeps {
  stdoutIsTTY(): boolean;
  /** Open `/dev/tty` for non-blocking writes; throws without a controlling terminal. */
  openTty(): number;
  writeFd(fd: number, bytes: Uint8Array): number;
  log(line: string): void;
}

function defaultOpenDeps(): OpenTerminalOutputDeps {
  return {
    stdoutIsTTY: () => isatty(1),
    openTty: () => openSync("/dev/tty", constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY),
    writeFd: (fd, bytes) => writeSync(fd, bytes),
    log: logToWatchLog,
  };
}

/**
 * The output `ib watch` draws through: the non-blocking `/dev/tty` writer when
 * stdout is a TTY and `/dev/tty` opens, else the `process.stdout.write`
 * fallback. Logs which one, once.
 */
export function openTerminalOutput(overrides: Partial<OpenTerminalOutputDeps> = {}): TerminalOutput {
  const deps = { ...defaultOpenDeps(), ...overrides };
  if (!deps.stdoutIsTTY()) {
    deps.log("terminal: stdout is not a TTY; drawing through process.stdout");
    return new StdoutTerminalOutput();
  }
  let fd: number;
  try {
    fd = deps.openTty();
  } catch (err) {
    deps.log(`terminal: cannot open /dev/tty (${errorCode(err)}); drawing through process.stdout, which blocks when the terminal stops reading`);
    return new StdoutTerminalOutput();
  }
  deps.log("terminal: drawing through /dev/tty without blocking");
  return new NonBlockingTerminalWriter({
    write: (bytes) => deps.writeFd(fd, bytes),
    now: () => Date.now(),
    // A retry must not keep a finished process alive, hence unref.
    schedule: (fn, ms) => {
      if (ms === 0) {
        const immediate = setImmediate(fn);
        immediate.unref?.();
        return () => clearImmediate(immediate);
      }
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    sleepSync: (ms) => Bun.sleepSync(ms),
    log: deps.log,
  });
}
