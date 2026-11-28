/**
 * Test helper: a NonBlockingTerminalWriter on a simulated pty, for
 * terminal-writer.test.ts and watch-terminal.test.ts.
 */

import { NonBlockingTerminalWriter } from "./terminal-writer";

export function eagain(): Error {
  return Object.assign(new Error("EAGAIN: resource temporarily unavailable, write"), { code: "EAGAIN" });
}

/** How far the fake clock moves for a next-turn (0 ms) retry. */
export const FAKE_TURN_MS = 0.5;

/**
 * A pty as the writer sees it: `room` bytes fit now (Infinity: a reader that
 * keeps up; 0: one that stopped). Time, retries and the exit wait's sleeps
 * are all on one fake clock; a next-turn retry runs FAKE_TURN_MS later.
 */
export class FakeTty {
  now = 0;
  room = Infinity;
  /** Bytes the terminal took, in order. */
  received: Buffer[] = [];
  writeCalls = 0;
  logs: string[] = [];
  /** Delay of every retry the writer scheduled (0: next turn). */
  timerDelays: number[] = [];
  /** Total time the exit wait slept. */
  slept = 0;
  /** Called after each exit-wait sleep (a test can make the reader resume). */
  onSleep: (() => void) | null = null;
  error: Error | null = null;
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private nextId = 1;

  readonly writer = new NonBlockingTerminalWriter({
    write: (bytes) => {
      this.writeCalls += 1;
      if (this.error) throw this.error;
      if (this.room <= 0) throw eagain();
      const n = Math.min(this.room, bytes.length);
      this.room -= n;
      this.received.push(Buffer.from(bytes.subarray(0, n)));
      return n;
    },
    now: () => this.now,
    schedule: (fn, ms) => {
      this.timerDelays.push(ms);
      const id = this.nextId++;
      this.timers.push({ at: this.now + (ms === 0 ? FAKE_TURN_MS : ms), fn, id });
      return () => { this.timers = this.timers.filter((t) => t.id !== id); };
    },
    sleepSync: (ms) => {
      this.now += ms;
      this.slept += ms;
      this.onSleep?.();
    },
    log: (line) => { this.logs.push(line); },
  });

  /** Everything the terminal took, decoded. */
  get text(): string {
    return Buffer.concat(this.received).toString("utf8");
  }

  get pendingTimers(): number {
    return this.timers.length;
  }

  /** Move the clock forward, firing due timers in order (a timer may schedule the next). */
  advance(ms: number): void {
    const end = this.now + ms;
    while (true) {
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.now = next.at;
      next.fn();
    }
    this.now = end;
  }
}
