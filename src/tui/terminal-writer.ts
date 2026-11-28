/**
 * `ib watch`'s terminal output, written without blocking until the exit
 * (SPEC §8.16).
 *
 * In Bun, `process.stdout.write` on a TTY blocks the whole JS event loop once
 * the pty buffer is full. A terminal that stops reading (Ghostty while the
 * display is off) then freezes everything that shares the loop: the peering
 * accept loop, request answers, the poller, every timer. On the CI Mac a 1 s
 * timer ran 384 s late and the peer link dropped. `Bun.stdout.writer()`
 * blocks the same way.
 *
 * So the dashboard writes to its own fd on `/dev/tty`, opened `O_NONBLOCK`.
 * fd 1 is never made non-blocking: its open file description is shared with
 * the user's shell, and `O_NONBLOCK` set there would outlive `ib watch` and
 * break the shell. Without a usable `/dev/tty` (stdout not a TTY, no
 * controlling terminal: tests, pipes) the output falls back to
 * `process.stdout.write`.
 *
 * The writer:
 * - never blocks while ib watch runs: a write the terminal cannot take now
 *   (EAGAIN, or a partial write) leaves its exact unwritten bytes queued, in
 *   order, and a retry is scheduled. Bytes are only ever trimmed off the head
 *   of the queue, so an escape sequence is never cut or reordered.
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
 * - on exit, beginShutdown() waits up to EXIT_FLUSH_MS for what is pending.
 *   If the terminal still has not taken it, the queued frames are dropped
 *   (the one write the terminal already took part of is finished, so no
 *   sequence is cut) and the control writes, then every later write, go out
 *   with a blocking write on fd 1: the exit waits for the terminal, as it
 *   did before. A lost restore is worse than a slow exit. The Kitty keyboard
 *   flags are a stack, so a lost pop leaves an entry pushed, the next
 *   `ib watch` pops only its own, and the shell then gets Ctrl-C as
 *   `\x1b[99;5u`. fd 1 is still blocking, and the pty keeps the order of
 *   writes across its fds, so these bytes land after what the `/dev/tty` fd
 *   wrote. A closed terminal fails such a write at once (EIO).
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
/** The exit's non-blocking wait for the terminal; after it, writes block. */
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
   * Start the exit: wait up to `maxWaitMs` for what is pending, writing
   * without blocking. Each later write waits within the same deadline. Once
   * it has passed with bytes still pending, queued frames are dropped and
   * control writes block until the terminal takes them. Idempotent: a second
   * call keeps the first deadline.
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
  /** The exit's last resort: a blocking write to the same terminal (fd 1). Returns how many were taken. */
  writeBlocking(bytes: Uint8Array): number;
  now(): number;
  /** Run `fn` after `ms` (0: on the next event-loop turn). Returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  /** Synchronous sleep, used only on the exit path. */
  sleepSync(ms: number): void;
  log(line: string): void;
}

interface QueuedWrite {
  bytes: Uint8Array;
  /** A control write is never dropped; a frame may be. */
  control: boolean;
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
  /** Accepted writes the terminal has not taken yet, oldest first. Only the head is ever trimmed. */
  private queue: QueuedWrite[] = [];
  private queuedBytes = 0;
  /** The terminal has taken part of the head write: it must be finished, never dropped. */
  private headStarted = false;
  /** When a write first left bytes unwritten since the queue was last empty; null while it is empty. */
  private backlogSince: number | null = null;
  private stalled = false;
  private droppedWrites = 0;
  private droppedBytes = 0;
  /** When the terminal last took bytes. */
  private lastProgressAt = -Infinity;
  private cancelRetry: (() => void) | null = null;
  private shutdownDeadline: number | null = null;
  /** The exit's non-blocking wait ran out: writes now block (see the file comment). */
  private blockingExit = false;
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
    // After the exit wait ran out, the screen is about to be cleared: no frame is worth blocking for.
    if (this.stalled || this.blockingExit) {
      this.droppedWrites += 1;
      this.droppedBytes += Buffer.byteLength(data, "utf8");
      return;
    }
    this.enqueue(data, false);
  }

  writeControl(data: string): void {
    if (this.failed) return;
    this.enqueue(data, true);
  }

  beginShutdown(maxWaitMs = EXIT_FLUSH_MS): void {
    if (this.shutdownDeadline === null) this.shutdownDeadline = this.deps.now() + maxWaitMs;
    this.flush(true);
  }

  private enqueue(data: string, control: boolean): void {
    const bytes = Buffer.from(data, "utf8");
    if (bytes.length === 0) return;
    this.queue.push({ bytes, control });
    this.queuedBytes += bytes.length;
    this.flush(this.shutdownDeadline !== null);
  }

  /** Write what the terminal takes now; during shutdown, keep trying until the deadline, then block. */
  private flush(waitForDeadline: boolean): void {
    if (this.blockingExit) {
      this.writeAllBlocking();
      return;
    }
    this.writeAvailable();
    if (waitForDeadline && this.shutdownDeadline !== null) {
      while (this.queue.length > 0 && !this.failed) {
        const left = this.shutdownDeadline - this.deps.now();
        if (left <= 0) {
          this.startBlockingExit();
          return;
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
        written = this.deps.write(head.bytes);
      } catch (err) {
        if (!isWouldBlock(err)) this.fail(err);
        break;
      }
      if (written <= 0) break;
      progressed = true;
      this.takeFromHead(written);
    }
    if (progressed) this.lastProgressAt = this.deps.now();
  }

  /** The terminal took `written` bytes of the head write. */
  private takeFromHead(written: number): void {
    const head = this.queue[0]!;
    this.queuedBytes -= written;
    if (written >= head.bytes.length) {
      this.queue.shift();
      this.headStarted = false;
    } else {
      head.bytes = head.bytes.subarray(written);
      this.headStarted = true;
    }
  }

  /**
   * The exit wait ran out with bytes pending. Drop the queued frames (but
   * finish the head if the terminal took part of it) and write the rest,
   * blocking until the terminal takes it.
   */
  private startBlockingExit(): void {
    this.blockingExit = true;
    this.cancelPendingRetry();
    let framesDropped = 0;
    this.queue = this.queue.filter((entry, index) => {
      if (entry.control || (index === 0 && this.headStarted)) return true;
      framesDropped += entry.bytes.length;
      return false;
    });
    this.queuedBytes -= framesDropped;
    const startedAt = this.deps.now();
    this.deps.log(
      `terminal: still not reading after the exit wait; dropped ${size(framesDropped)} of queued frames, now blocking until it takes the remaining ${size(this.queuedBytes)}, the restores among them`,
    );
    this.writeAllBlocking();
    if (!this.failed) this.deps.log(`terminal: took the restores after ${seconds(this.deps.now() - startedAt)} more`);
  }

  /** Write the whole queue with blocking writes. A closed terminal fails at once. */
  private writeAllBlocking(): void {
    while (this.queue.length > 0 && !this.failed) {
      let written: number;
      try {
        written = this.deps.writeBlocking(this.queue[0]!.bytes);
      } catch (err) {
        // fd 1 shares its file description with the parent; should someone have made it non-blocking, keep waiting.
        if (isWouldBlock(err)) {
          this.deps.sleepSync(EXIT_POLL_MS);
          continue;
        }
        this.fail(err);
        return;
      }
      if (written > 0) this.takeFromHead(written);
      else this.deps.sleepSync(EXIT_POLL_MS);
    }
    this.backlogSince = null;
    this.stalled = false;
    this.droppedWrites = 0;
    this.droppedBytes = 0;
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
    this.headStarted = false;
    this.cancelPendingRetry();
    this.deps.log(`terminal: writing to the terminal failed (${errorCode(err)}); ib watch stops drawing`);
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
    // fd 1 itself, not process.stdout, which keeps a buffer of its own.
    writeBlocking: (bytes) => deps.writeFd(1, bytes),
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
