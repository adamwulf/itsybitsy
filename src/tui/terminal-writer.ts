/**
 * `ib watch`'s terminal output, written without blocking until the process
 * exits (SPEC §8.16).
 *
 * In Bun, `process.stdout.write` on a TTY blocks the whole JS event loop once
 * the pty buffer is full. A terminal that stops reading (Ghostty while the
 * display is off) then freezes everything that shares the loop: the peering
 * accept loop, request answers, the poller, every timer. On the CI Mac a 1 s
 * timer ran 384 s late and the peer link dropped. `Bun.stdout.writer()`
 * blocks the same way.
 *
 * So the dashboard writes to its own fd, opened `O_NONBLOCK` on the device
 * node of the terminal fd 1 is on. fd 1 itself is never made non-blocking:
 * its open file description is shared with the user's shell, and
 * `O_NONBLOCK` set there would outlive `ib watch` and break the shell. The
 * node is found by matching fd 1's identity (st_dev, st_ino, st_rdev) in
 * /dev, and the opened fd's identity must match again. `/dev/tty` is not used: it is the controlling
 * terminal, which need not be fd 1's (a launcher using openpty() without a
 * new session), and fstat on a `/dev/tty` fd reports `/dev/tty`'s own device
 * (2,0 on macOS), so it cannot be checked against fd 1. The one exception:
 * when stdout is itself redirected to `/dev/tty`, fd 1's identity is the
 * alias's, so the scan matches that node; it is never a generic fallback.
 * When stdout is not a TTY, or its node is not found or does not open, the
 * output falls back to `process.stdout.write`, which blocks.
 *
 * The writer:
 * - never blocks on its own fd while ib watch runs, shutdown included (the
 *   stdout fallback does, and setRawMode can wait: see WatchTerminal): a
 *   write the terminal cannot take now (EAGAIN, EWOULDBLOCK, EINTR, or a
 *   partial write) leaves its exact unwritten bytes queued, in order, and a
 *   retry is scheduled. Any other write error (EIO on a hangup) turns the
 *   output off. Bytes are only ever trimmed off the head of the queue, so an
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
 * - delivers the restores at exit. stop() and the quit path only queue them,
 *   so the shutdown (peers, Telegram, the coordinator release) never waits on
 *   a write to the terminal through this fd, and the [exit] record comes
 *   before the exit drain. The early setRawMode restore and the stdout
 *   fallback can still wait (WatchTerminal). drainForExit(), from the
 *   listener installExitDrain adds after every terminal-writing "exit"
 *   listener, waits up to EXIT_FLUSH_MS for the queue without blocking. If the terminal still has not taken it, the
 *   queued frames are dropped (one the terminal took part of is finished, so
 *   no sequence is cut) and the rest goes out with blocking writes on fd 1:
 *   the exit waits for the terminal, as it did before. A lost restore is
 *   worse than a slow exit. The Kitty keyboard flags are a stack, so a lost
 *   pop leaves an entry pushed, the next `ib watch` pops only its own, and
 *   the shell then gets Ctrl-C as `\x1b[99;5u`. fd 1 is still blocking, and
 *   the pty keeps the order of writes across its fds, so these bytes land
 *   after what the non-blocking fd wrote. A closed terminal fails such a
 *   write at once (EIO). Restoring the terminal mode waits for the drain
 *   too (atExitDrain) when output is backlogged: setRawMode is tcsetattr
 *   with TCSADRAIN, which waits for the terminal to read what is queued.
 *   With nothing backlogged the terminal is reading, and WatchTerminal
 *   restores it at once.
 */

import { closeSync, constants, fstatSync, openSync, readdirSync, statSync, writeSync } from "node:fs";
import { isatty } from "node:tty";
import { logToWatchLog, setWatchRunning } from "../watch-log";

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
/** The exit drain's non-blocking wait for the terminal; after it, writes block. */
export const EXIT_FLUSH_MS = 1000;
/** Poll step of that wait, after an attempt the terminal took nothing more of. */
const EXIT_POLL_MS = 1;
/**
 * Ignored from the start of the exit drain: their default action would kill
 * the process in the middle of the blocking write. Closing the window then
 * gets that write EIO instead, and the exit goes on.
 */
export const EXIT_DRAIN_SIGNALS = ["SIGHUP", "SIGTERM", "SIGINT"] as const;

export interface TerminalOutput {
  /** `tty`: the non-blocking writer. `stdout`: the blocking `process.stdout.write` fallback. */
  readonly kind: "tty" | "stdout";
  /** Bytes are queued that the terminal has not taken, or a stall is on. Always false for the fallback. */
  readonly backlogged: boolean;
  /** Screen content. Dropped while the terminal is stalled; one full redraw replaces it. */
  writeFrame(data: string): void;
  /** Mode changes, the title, restore sequences. Never dropped. */
  writeControl(data: string): void;
  /**
   * The last step before the process exits (installExitDrain calls it):
   * wait up to `maxWaitMs` for the terminal to take what is queued, without
   * blocking. If it has not, drop the queued frames (finishing one it took
   * part of) and write the rest with blocking writes on fd 1. Every later
   * write waits within the same deadline, then blocks.
   */
  drainForExit(maxWaitMs?: number): void;
  /**
   * Run `fn` at the end of the exit drain, once everything queued is
   * written (or the terminal failed); at once if the drain is over. For a
   * step that waits for the terminal to read: restoring the terminal mode
   * (setRawMode) is tcsetattr with TCSADRAIN, which blocked 3 s on a full
   * pty (measured). Exceptions from `fn` are swallowed.
   */
  atExitDrain(fn: () => void): void;
  /** Called when a stall that dropped frames has drained. */
  setRedrawHandler(handler: () => void): void;
}

function runQuietly(fn: () => void): void {
  try {
    fn();
  } catch {
    /* an exit step must not stop the exit */
  }
}

/** The blocking fallback: exactly the old `process.stdout.write` behaviour. */
export class StdoutTerminalOutput implements TerminalOutput {
  readonly kind = "stdout";
  readonly backlogged = false;
  constructor(private readonly write: (data: string) => void = (data) => { process.stdout.write(data); }) {}
  writeFrame(data: string): void { this.write(data); }
  writeControl(data: string): void { this.write(data); }
  drainForExit(): void { /* process.stdout.write has already written everything */ }
  /** At once: writes here block anyway, as they always did. */
  atExitDrain(fn: () => void): void { runQuietly(fn); }
  setRedrawHandler(): void { /* never drops a frame */ }
}

export interface NonBlockingWriterDeps {
  /** Write some of `bytes` now and return how many were taken. Throws an `EAGAIN` error when none can be. */
  write(bytes: Uint8Array): number;
  /** The exit drain's last resort: a blocking write to the same terminal (fd 1). Returns how many were taken. */
  writeBlocking(bytes: Uint8Array): number;
  now(): number;
  /** Run `fn` after `ms` (0: on the next event-loop turn). Returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  /** Synchronous sleep, used only by the exit drain. */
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
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  /** Set by drainForExit: the end of its non-blocking wait. */
  private exitDeadline: number | null = null;
  /** The exit drain's wait ran out: writes now block (see the file comment). */
  private blockingExit = false;
  /** drainForExit has finished; atExitDrain runs its step at once. */
  private exitDrained = false;
  private afterExitDrain: (() => void)[] = [];
  private failed = false;
  private redrawHandler: (() => void) | null = null;

  constructor(private readonly deps: NonBlockingWriterDeps) {}

  /** Bytes accepted but not yet taken by the terminal. */
  get pendingBytes(): number { return this.queuedBytes; }
  get isStalled(): boolean { return this.stalled; }
  get backlogged(): boolean { return this.queue.length > 0 || this.stalled; }

  setRedrawHandler(handler: () => void): void {
    this.redrawHandler = handler;
  }

  writeFrame(data: string): void {
    if (this.failed) return;
    // Once writes block at exit, no frame is worth waiting for.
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

  drainForExit(maxWaitMs = EXIT_FLUSH_MS): void {
    if (this.exitDeadline === null) this.exitDeadline = this.deps.now() + maxWaitMs;
    this.flush(true);
    this.exitDrained = true;
    const steps = this.afterExitDrain;
    this.afterExitDrain = [];
    for (const step of steps) runQuietly(step);
  }

  atExitDrain(fn: () => void): void {
    if (this.exitDrained) runQuietly(fn);
    else this.afterExitDrain.push(fn);
  }

  private enqueue(data: string, control: boolean): void {
    const bytes = Buffer.from(data, "utf8");
    if (bytes.length === 0) return;
    this.queue.push({ bytes, control });
    this.queuedBytes += bytes.length;
    this.flush(this.exitDeadline !== null);
  }

  /** Write what the terminal takes now; in the exit drain, keep trying until the deadline, then block. */
  private flush(waitForDeadline: boolean): void {
    if (this.blockingExit) {
      this.writeAllBlocking();
      return;
    }
    this.writeAvailable();
    if (waitForDeadline && this.exitDeadline !== null) {
      while (this.queue.length > 0 && !this.failed) {
        const left = this.exitDeadline - this.deps.now();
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
   * The exit drain's wait ran out with bytes pending. Drop the queued frames
   * (but finish the head if the terminal took part of it) and write the
   * rest, blocking until the terminal takes it.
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
    const remaining = this.queuedBytes;
    const head = `terminal: output still backlogged after the exit wait; dropped ${size(framesDropped)} of queued frames`;
    if (remaining === 0) {
      this.deps.log(`${head}, nothing else to write`);
      return;
    }
    this.deps.log(`${head}, blocking until it takes the remaining ${size(remaining)}`);
    const startedAt = this.deps.now();
    this.writeAllBlocking();
    // Only once every one of those bytes is written.
    if (!this.failed) this.deps.log(`terminal: it took the remaining ${size(remaining)} after ${seconds(this.deps.now() - startedAt)}`);
  }

  /** Write the whole queue with blocking writes. A closed terminal fails at once. */
  private writeAllBlocking(): void {
    while (this.queue.length > 0 && !this.failed) {
      let written: number;
      try {
        written = this.deps.writeBlocking(this.queue[0]!.bytes);
      } catch (err) {
        // fd 1 shares its file description with the parent; should someone
        // have made it non-blocking, keep waiting. EINTR: a signal arrived.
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
        `terminal: output backlog drained after ${seconds(now - since)}; dropped ${dropped} frame writes (${size(droppedBytes)})`
        + (dropped > 0 ? ", full redraw" : ""),
      );
      if (dropped > 0) this.redrawHandler?.();
      return;
    }
    if (this.backlogSince === null) this.backlogSince = now;
    // Two triggers: the queue has not emptied for STALL_AFTER_MS (a terminal
    // that stopped reading, or one that reads slower than ib watch draws:
    // bytes may still be moving), or it holds over MAX_BACKLOG_BYTES, at once.
    const age = now - this.backlogSince;
    const trigger = this.queuedBytes > MAX_BACKLOG_BYTES
      ? `over the ${size(MAX_BACKLOG_BYTES)} cap after ${seconds(age)}`
      : age >= STALL_AFTER_MS ? `not drained for ${seconds(age)}` : null;
    if (!this.stalled && trigger !== null) {
      this.stalled = true;
      this.deps.log(`terminal: output backlog of ${size(this.queuedBytes)} (${trigger}); dropping frames until it drains`);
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

/** The process surface installExitDrain attaches to. Tests pass an EventEmitter. */
export interface ExitDrainTarget {
  on(event: string, listener: (...args: any[]) => void): unknown;
}

function ignoreSignal(): void {
  /* EXIT_DRAIN_SIGNALS: ignored while the exit drain runs */
}

/**
 * Run `output.drainForExit()` as the process exits, from an "exit" listener,
 * then clear the watch-running flag (watch-log.ts): until the drain is done,
 * stderr is a terminal that may not be reading, so warnings stay on
 * watch.log. Install it after every "exit" listener that writes to the
 * terminal (terminal-cleanup's, the dashboard's mouse-off one; EventEmitter
 * runs them in order), so the [exit] record and those restores come first.
 * In `ib watch` the [crash] record and the quit's awaited shutdown come
 * before process.exit runs the listeners; a step the quit raced against a
 * deadline (the peer endpoint close and lock release) can still be in
 * flight. The listener ignores EXIT_DRAIN_SIGNALS before it drains.
 */
export function installExitDrain(output: TerminalOutput, target: ExitDrainTarget = process): void {
  target.on("exit", () => {
    for (const signal of EXIT_DRAIN_SIGNALS) target.on(signal, ignoreSignal);
    output.drainForExit();
    setWatchRunning(false);
  });
}

/**
 * Which terminal a fd or node is: the device (st_rdev) and the node that
 * names it (st_dev, st_ino). st_rdev alone could collide across Linux devpts
 * mounts, so all three must match. On macOS, fstat on a pty fd, stat on its
 * /dev/ttysNNN node and fstat on a fd opened there agree on all three
 * (measured, for ptys from Python's pty.fork and from Bun.Terminal).
 */
export interface TerminalIdentity {
  dev: number;
  ino: number;
  rdev: number;
}

export function sameTerminal(a: TerminalIdentity, b: TerminalIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.rdev === b.rdev;
}

function identityOf(stat: TerminalIdentity): TerminalIdentity {
  return { dev: stat.dev, ino: stat.ino, rdev: stat.rdev };
}

/** fd is a TTY and the same terminal as fd 1 (launchDashboard asks it of stderr). */
export function sameTerminalAsStdout(fd: number): boolean {
  try {
    return isatty(fd) && isatty(1) && sameTerminal(fstatSync(fd), fstatSync(1));
  } catch {
    return false;
  }
}

export interface OpenTerminalOutputDeps {
  /** fd 1's identity, or null when fd 1 is not a TTY. */
  stdoutTerminal(): TerminalIdentity | null;
  /** The character device under /dev (or /dev/pts) with this identity; null if none. */
  findDevice(identity: TerminalIdentity): string | null;
  /** Open a terminal device for non-blocking writes. */
  openDevice(path: string): number;
  /** The identity of an open fd. */
  fdTerminal(fd: number): TerminalIdentity;
  closeFd(fd: number): void;
  writeFd(fd: number, bytes: Uint8Array): number;
  log(line: string): void;
}

/** Scan /dev (tty*) and /dev/pts for the character device with this identity (about 0.6 ms on macOS). */
export function findDeviceNode(identity: TerminalIdentity): string | null {
  for (const dir of ["/dev", "/dev/pts"]) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (dir === "/dev" && !name.startsWith("tty")) continue;
      const path = `${dir}/${name}`;
      try {
        const stat = statSync(path);
        if (stat.isCharacterDevice() && sameTerminal(stat, identity)) return path;
      } catch {
        /* a node that went away or cannot be read: not ours */
      }
    }
  }
  return null;
}

function defaultOpenDeps(): OpenTerminalOutputDeps {
  return {
    stdoutTerminal: () => (isatty(1) ? identityOf(fstatSync(1)) : null),
    findDevice: findDeviceNode,
    openDevice: (path) => openSync(path, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY),
    fdTerminal: (fd) => identityOf(fstatSync(fd)),
    closeFd: (fd) => closeSync(fd),
    writeFd: (fd, bytes) => writeSync(fd, bytes),
    log: logToWatchLog,
  };
}

const FALLBACK = "drawing through process.stdout, which blocks when the terminal stops reading";

/**
 * The output `ib watch` draws through: the non-blocking writer on a fd of
 * its own for fd 1's terminal, else the `process.stdout.write` fallback.
 * Logs which one, once.
 */
export function openTerminalOutput(overrides: Partial<OpenTerminalOutputDeps> = {}): TerminalOutput {
  const deps = { ...defaultOpenDeps(), ...overrides };
  const stdout = deps.stdoutTerminal();
  if (stdout === null) {
    deps.log("terminal: stdout is not a TTY; drawing through process.stdout");
    return new StdoutTerminalOutput();
  }
  const path = deps.findDevice(stdout);
  if (path === null) {
    deps.log(`terminal: no device node under /dev for stdout's terminal; ${FALLBACK}`);
    return new StdoutTerminalOutput();
  }
  let fd: number;
  try {
    fd = deps.openDevice(path);
  } catch (err) {
    deps.log(`terminal: cannot open ${path} (${errorCode(err)}); ${FALLBACK}`);
    return new StdoutTerminalOutput();
  }
  // The same terminal as fd 1, checked on the open fd itself.
  if (!sameTerminal(deps.fdTerminal(fd), stdout)) {
    try { deps.closeFd(fd); } catch { /* nothing more to do with it */ }
    deps.log(`terminal: ${path} is not stdout's terminal; ${FALLBACK}`);
    return new StdoutTerminalOutput();
  }
  deps.log(`terminal: drawing through ${path} without blocking`);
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
