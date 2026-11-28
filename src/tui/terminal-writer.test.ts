import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isWatchRunning, setWatchRunning } from "../watch-log";
import {
  EXIT_FLUSH_MS,
  MAX_BACKLOG_BYTES,
  RETRY_MS,
  SPIN_MS,
  STALL_AFTER_MS,
  STALLED_RETRY_MS,
  StdoutTerminalOutput,
  findDeviceNode,
  installExitDrain,
  openTerminalOutput,
  sameTerminal,
  sameTerminalAsStdout,
  type OpenTerminalOutputDeps,
} from "./terminal-writer";
import { FAKE_TURN_MS, FakeTty } from "./test-fake-tty";

const EIO = () => Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });

/**
 * TypeScript source as Bun's own transpiler prints it: comments gone, every
 * call in one form (no whitespace or trailing comma inside the parentheses),
 * strings untouched. A hand-written comment stripper fails both ways: a
 * string such as "refs/*" opens a fake block comment and hides real code.
 */
function printed(source: string): string {
  return new Bun.Transpiler({ loader: "ts" }).transformSync(source);
}

/** Each `setWatchRunning(` call that is not exactly `setWatchRunning(true)` once printed. */
function watchRunningCallsNotTrue(source: string): string[] {
  return (printed(source).match(/setWatchRunning\s*\([^)]*\)?/g) ?? []).filter((call) => call !== "setWatchRunning(true)");
}

describe("NonBlockingTerminalWriter", () => {
  test("a terminal that keeps up takes every write at once, in order, with no timer and no log", () => {
    const tty = new FakeTty();
    tty.writer.writeFrame("\x1b[?2026hframe one\x1b[?2026l");
    tty.writer.writeControl("\x1b]0;title\x07");
    tty.writer.writeFrame("\x1b[?25l");
    expect(tty.text).toBe("\x1b[?2026hframe one\x1b[?2026l\x1b]0;title\x07\x1b[?25l");
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    expect(tty.logs).toEqual([]);
  });

  test("partial writes keep the exact unwritten bytes, in order, and retry soon", () => {
    const tty = new FakeTty();
    // Multi-byte characters and escape sequences, so a cut anywhere would show.
    const frame = "\x1b[?2026h\x1b[2K┌─ agents ─┐ ✓ résumé\r\n\x1b[38;5;214m● running\x1b[0m\x1b[?2026l";
    const cursor = "\x1b[3A\x1b[12G";
    const control = "\x1b]0;ib: agent-1\x07";
    tty.room = 7;
    tty.writer.writeFrame(frame);
    tty.writer.writeFrame(cursor);
    tty.writer.writeControl(control);
    expect(tty.text).toBe(Buffer.from(frame).subarray(0, 7).toString("utf8"));
    expect(tty.writer.pendingBytes).toBe(Buffer.byteLength(frame + cursor + control) - 7);
    // The terminal just took bytes: each attempt retries on the next turn.
    expect(tty.timerDelays).toEqual([0, 0, 0]);
    // Drain a few bytes per retry: odd sizes land inside sequences and characters.
    for (let i = 0; i < 100 && tty.writer.pendingBytes > 0; i++) {
      tty.room = 5;
      tty.advance(RETRY_MS);
    }
    expect(Buffer.concat(tty.received).equals(Buffer.from(frame + cursor + control))).toBe(true);
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    // Short backpressure is not a stall: nothing dropped, nothing logged.
    expect(tty.writer.isStalled).toBe(false);
    expect(tty.logs).toEqual([]);
  });

  test("retries run on the next turn while the terminal takes bytes, and on the timer once it stops", () => {
    const tty = new FakeTty();
    tty.room = 1024;
    tty.writer.writeFrame("y".repeat(5000));
    expect(tty.timerDelays).toEqual([0]);
    // A reader that keeps up frees 1 KB a turn: the frame is through in four
    // more turns, not four RETRY_MS waits.
    while (tty.writer.pendingBytes > 0) {
      tty.room = 1024;
      tty.advance(FAKE_TURN_MS);
    }
    expect(tty.now).toBe(4 * FAKE_TURN_MS);
    expect(tty.timerDelays).toEqual([0, 0, 0, 0]);
    expect(tty.text).toBe("y".repeat(5000));
    expect(tty.pendingTimers).toBe(0);
    // The reader stops: next-turn retries until SPIN_MS after the last
    // bytes were taken, then RETRY_MS.
    tty.room = 1024;
    tty.writer.writeFrame("z".repeat(2000));
    tty.room = 0;
    tty.advance(SPIN_MS + RETRY_MS);
    expect(tty.timerDelays.slice(4)).toEqual([0, 0, 0, 0, 0, 0, RETRY_MS, RETRY_MS]);
    // Once it is a stall, STALLED_RETRY_MS.
    tty.advance(STALL_AFTER_MS);
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.timerDelays.at(-1)).toBe(STALLED_RETRY_MS);
    // A retry that finds the terminal taking bytes again switches back to
    // next-turn retries at once (here it takes only 100 bytes, then stops).
    const mark = tty.timerDelays.length;
    tty.room = 100;
    tty.advance(STALLED_RETRY_MS + SPIN_MS);
    expect(tty.timerDelays.slice(mark, mark + 7)).toEqual([0, 0, 0, 0, 0, 0, STALLED_RETRY_MS]);
  });

  test("a stall coalesces frames, keeps control writes, logs its start and end once, and asks for one full redraw", () => {
    const tty = new FakeTty();
    let redraws = 0;
    tty.writer.setRedrawHandler(() => { redraws += 1; });
    tty.room = 4;
    tty.writer.writeFrame("first-frame|");
    tty.room = 0;
    // A young backlog still queues frames: the terminal may only be slow.
    tty.advance(100);
    tty.writer.writeFrame("second-frame|");
    expect(tty.writer.isStalled).toBe(false);
    tty.advance(STALL_AFTER_MS);
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.logs).toEqual(["terminal: output backlog of 21 B (not drained for 0.5 s); dropping frames until it drains"]);
    const queued = tty.writer.pendingBytes;
    // While stalled, frames are dropped instead of queued: the queue stays bounded.
    for (let i = 0; i < 1000; i++) tty.writer.writeFrame(`stale frame ${i} `.repeat(20));
    expect(tty.writer.pendingBytes).toBe(queued);
    // A control write is still queued, after what was already pending.
    tty.writer.writeControl("\x1b]0;title\x07");
    expect(tty.writer.pendingBytes).toBe(queued + "\x1b]0;title\x07".length);
    // A long stall retries slowly and logs nothing more.
    tty.advance(60_000);
    expect(tty.logs).toHaveLength(1);
    expect(tty.timerDelays.at(-1)).toBe(STALLED_RETRY_MS);
    // The reader resumes: the queue drains at the next retry, in order, with no stale frame in it.
    tty.room = Infinity;
    tty.advance(STALLED_RETRY_MS);
    expect(tty.text).toBe("first-frame|second-frame|\x1b]0;title\x07");
    expect(tty.writer.isStalled).toBe(false);
    expect(redraws).toBe(1);
    expect(tty.logs).toHaveLength(2);
    expect(tty.logs[1]).toBe("terminal: output backlog drained after 60.7 s; dropped 1000 frame writes (310.4 KB), full redraw");
    // Back to normal: the next frame (the full redraw) is written at once.
    tty.writer.writeFrame("full redraw");
    expect(tty.text.endsWith("full redraw")).toBe(true);
    expect(tty.pendingTimers).toBe(0);
    expect(redraws).toBe(1);
    expect(tty.logs).toHaveLength(2);
  });

  test("a stall that dropped nothing logs its end but needs no redraw", () => {
    const tty = new FakeTty();
    let redraws = 0;
    tty.writer.setRedrawHandler(() => { redraws += 1; });
    tty.room = 0;
    tty.writer.writeFrame("only frame");
    tty.advance(STALL_AFTER_MS + RETRY_MS);
    expect(tty.writer.isStalled).toBe(true);
    tty.room = Infinity;
    tty.advance(STALLED_RETRY_MS);
    expect(tty.text).toBe("only frame");
    expect(redraws).toBe(0);
    expect(tty.logs[1]).toBe("terminal: output backlog drained after 0.6 s; dropped 0 frame writes (0 B)");
  });

  test("a backlog over the cap is a stall at once", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("x".repeat(MAX_BACKLOG_BYTES + 1));
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.logs).toEqual(["terminal: output backlog of 1.0 MB (over the 1.0 MB cap after 0.0 s); dropping frames until it drains"]);
    tty.writer.writeFrame("dropped");
    expect(tty.writer.pendingBytes).toBe(MAX_BACKLOG_BYTES + 1);
  });

  test("a terminal that keeps taking bytes but never empties the queue is a stall too", () => {
    const tty = new FakeTty();
    // A slow reader: 1 KB a 10 ms retry, while 4 KB frames come every 20 ms.
    for (let t = 0; t < 2 * STALL_AFTER_MS && !tty.writer.isStalled; t += 20) {
      tty.writer.writeFrame("f".repeat(4096));
      for (let i = 0; i < 2; i++) {
        tty.room = 1024;
        tty.advance(RETRY_MS);
      }
    }
    // Bytes kept moving the whole time, but the queue never emptied.
    expect(tty.received.length).toBeGreaterThan(20);
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.logs).toHaveLength(1);
    expect(tty.logs[0]).toMatch(/^terminal: output backlog of \d+\.\d KB \(not drained for 0\.5 s\); dropping frames until it drains$/);
  });
});

describe("NonBlockingTerminalWriter exit drain", () => {
  test("a drain that succeeds within its wait makes no blocking write, and later writes go straight out", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("last frame|");
    tty.advance(STALL_AFTER_MS + RETRY_MS);
    tty.writer.writeFrame("dropped frame|");
    // The reader comes back 40 ms into the drain's wait.
    tty.onSleep = () => { if (tty.slept >= 40) tty.room = Infinity; };
    tty.writer.drainForExit();
    expect(tty.text).toBe("last frame|");
    expect(tty.slept).toBe(40);
    tty.writer.writeControl("\x1b[?2004l");
    tty.writer.writeControl("\x1b[?25h");
    expect(tty.text).toBe("last frame|\x1b[?2004l\x1b[?25h");
    expect(tty.slept).toBe(40);
    expect(tty.blockingCalls).toEqual([]);
  });

  test("after the drain, a write that meets a full buffer waits for the reader, without blocking writes", () => {
    const tty = new FakeTty();
    tty.writer.drainForExit();
    tty.room = 3;
    tty.onSleep = () => { if (tty.slept >= 10) tty.room = Infinity; };
    tty.writer.writeControl("Quitting ib watch…\n");
    expect(tty.text).toBe("Quitting ib watch…\n");
    expect(tty.slept).toBe(10);
    expect(tty.blockingCalls).toEqual([]);
  });

  test("when the wait runs out, queued frames are dropped and the rest blocks until the terminal takes it", () => {
    const tty = new FakeTty();
    tty.room = 5;
    tty.writer.writeFrame("FRAME-ONE|");
    tty.room = 0;
    tty.writer.writeFrame("FRAME-TWO|");
    tty.writer.writeControl("\x1b[=24;3u");
    // Each blocking write waits 4 s for the reader to come back.
    tty.blockingWaitMs = 4000;
    tty.writer.drainForExit();
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    // The frame the terminal took part of is finished (no cut sequence), the
    // untouched frame is dropped, and the control write is kept.
    expect(tty.text).toBe("FRAME-ONE|\x1b[=24;3u");
    expect(tty.blockingText).toBe("-ONE|\x1b[=24;3u");
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    expect(tty.logs).toEqual([
      "terminal: output still backlogged after the exit wait; dropped 10 B of queued frames, blocking until it takes the remaining 13 B",
      "terminal: it took the remaining 13 B after 8.0 s",
    ]);
    // Every later write blocks too, with no new wait; a frame is dropped.
    tty.blockingWaitMs = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.writer.writeControl("\x1b[<u");
    tty.writer.writeFrame("\x1b[2K late frame");
    tty.writer.drainForExit();
    expect(tty.text).toBe("FRAME-ONE|\x1b[=24;3u\x1b[?2004l\x1b[<u");
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    expect(tty.logs).toHaveLength(2);
    expect(tty.pendingTimers).toBe(0);
  });

  test("when only untouched frames were pending, the log says nothing else was written", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("untouched frame");
    tty.writer.drainForExit();
    expect(tty.blockingCalls).toEqual([]);
    expect(tty.text).toBe("");
    expect(tty.logs).toEqual([
      "terminal: output still backlogged after the exit wait; dropped 15 B of queued frames, nothing else to write",
    ]);
    // A restore written after that still blocks until the terminal takes it.
    tty.writer.writeControl("\x1b[<u");
    expect(tty.blockingText).toBe("\x1b[<u");
    expect(tty.logs).toHaveLength(1);
  });

  test("a short blocking write is followed by one for exactly the bytes it left", () => {
    const tty = new FakeTty();
    const restores = "\x1b[?2004l\x1b[<u\x1b[?25h";
    tty.room = 0;
    tty.writer.writeControl(restores);
    tty.blockingChunk = 5;
    tty.writer.drainForExit();
    expect(tty.blockingCalls.map((call) => call.toString())).toEqual([
      restores, restores.slice(5), restores.slice(10), restores.slice(15),
    ]);
    expect(tty.blockingText).toBe(restores);
    expect(tty.writer.pendingBytes).toBe(0);
  });

  test("a step for the end of the drain (the terminal-mode restore) runs after the last write, and at once after the drain", () => {
    const tty = new FakeTty();
    const order: string[] = [];
    tty.onBlockingWrite = () => order.push("blocking write");
    tty.room = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.writer.atExitDrain(() => order.push("restore terminal mode"));
    tty.writer.atExitDrain(() => { throw new Error("a failing step"); });
    tty.writer.atExitDrain(() => order.push("next step"));
    // Nothing runs before the drain: the shutdown never waits for the terminal.
    tty.advance(5000);
    expect(order).toEqual([]);
    tty.writer.drainForExit();
    expect(order).toEqual(["blocking write", "restore terminal mode", "next step"]);
    tty.writer.atExitDrain(() => order.push("late step"));
    expect(order.at(-1)).toBe("late step");
  });

  test("a blocking write that meets EAGAIN keeps waiting", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.blockingEagains = 3;
    tty.writer.drainForExit();
    expect(tty.text).toBe("\x1b[?2004l");
    expect(tty.slept).toBe(EXIT_FLUSH_MS + 3);
  });

  test("a closed terminal fails at once: no wait, no blocking write", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("frame");
    tty.writer.writeControl("\x1b[?2004l");
    tty.error = EIO();
    tty.blockingError = tty.error;
    tty.writer.drainForExit();
    tty.writer.writeControl("Quitting ib watch…\n");
    expect(tty.slept).toBe(0);
    expect(tty.blockingCalls).toEqual([]);
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.logs).toEqual(["terminal: writing to the terminal failed (EIO); ib watch stops drawing"]);
  });

  test("a terminal closed during the wait fails the blocking write at once", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.blockingError = EIO();
    tty.writer.drainForExit();
    tty.writer.writeControl("\x1b[<u");
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    expect(tty.blockingCalls).toHaveLength(1);
    expect(tty.text).toBe("");
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.logs.at(-1)).toBe("terminal: writing to the terminal failed (EIO); ib watch stops drawing");
    expect(tty.logs.some((line) => line.startsWith("terminal: it took the remaining"))).toBe(false);
  });

  test("a write error other than EAGAIN stops the output and logs once", () => {
    const tty = new FakeTty();
    tty.error = EIO();
    tty.writer.writeFrame("frame");
    tty.writer.writeControl("control");
    tty.writer.drainForExit();
    expect(tty.writeCalls).toBe(1);
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    expect(tty.logs).toEqual(["terminal: writing to the terminal failed (EIO); ib watch stops drawing"]);
  });
});

describe("installExitDrain", () => {
  afterEach(() => setWatchRunning(false));

  test("clears the watch-running flag only after the drain, so warnings stay on watch.log until then", () => {
    const tty = new FakeTty();
    const target = new EventEmitter();
    installExitDrain(tty.writer, target);
    const during: boolean[] = [];
    tty.writer.atExitDrain(() => during.push(isWatchRunning()));
    setWatchRunning(true);
    tty.writer.writeControl("\x1b[?2004l");
    target.emit("exit", 0);
    expect(during).toEqual([true]);
    expect(isWatchRunning()).toBe(false);
  });

  test("the dashboard never clears the watch-running flag itself; its exit drain does", async () => {
    // An early reset in quitDashboard or the crash teardown would send a
    // shutdown warning to stderr, this terminal, where it can block.
    const source = await Bun.file(join(import.meta.dir, "dashboard.ts")).text();
    expect(watchRunningCallsNotTrue(source)).toEqual([]);
    expect(printed(source)).toContain("setWatchRunning(true)");
    expect(source).toContain("installExitDrain(terminalOutput)");
  });

  test("that check sees past whitespace, line breaks, trailing commas, comments and strings", () => {
    const head = `import { setWatchRunning } from "../watch-log";\n`;
    // The transpiler keeps the identifier and prints a multiline call with a
    // trailing comma (dashboard.ts's own style) in one form.
    expect(printed(`${head}setWatchRunning(\n  true,\n);`)).toContain("setWatchRunning(true);");
    expect(watchRunningCallsNotTrue(`${head}setWatchRunning(\n  true,\n);`)).toEqual([]);
    expect(watchRunningCallsNotTrue(`${head}setWatchRunning( true );\nsetWatchRunning(\n  true\n);`)).toEqual([]);
    expect(watchRunningCallsNotTrue(`${head}setWatchRunning(\n  false\n);`)).toEqual(["setWatchRunning(false)"]);
    // A glob-like string no longer opens a fake comment over a real call.
    expect(watchRunningCallsNotTrue(`${head}const glob = "refs/*";\nsetWatchRunning(false);\nconst tail = "*/";`)).toEqual(["setWatchRunning(false)"]);
    expect(watchRunningCallsNotTrue(`${head}fetch("http://x"); setWatchRunning(false);`)).toEqual(["setWatchRunning(false)"]);
    expect(watchRunningCallsNotTrue(`${head}setWatchRunning (false);`)).toEqual(["setWatchRunning(false)"]);
    expect(watchRunningCallsNotTrue(`${head}setWatchRunning(/* off */ false);`)).toEqual(["setWatchRunning(false)"]);
    expect(watchRunningCallsNotTrue(`${head}declare const running: boolean;\nsetWatchRunning(running);`)).toEqual(["setWatchRunning(running)"]);
    expect(watchRunningCallsNotTrue(`${head}// setWatchRunning(false)\n/* setWatchRunning(false) */\nsetWatchRunning(true);`)).toEqual([]);
    expect(watchRunningCallsNotTrue(head)).toEqual([]);
  });

  test("a quit's writes never block; the drain runs last, after the [exit] record, with the exit signals ignored", () => {
    const tty = new FakeTty();
    const target = new EventEmitter();
    const order: string[] = [];
    // watch-crash.ts's [exit] record is the first "exit" listener; the drain is installed last.
    target.on("exit", () => order.push("[exit] record"));
    installExitDrain(tty.writer, target);
    tty.onBlockingWrite = () => {
      order.push(`blocking write (SIGHUP ${target.listenerCount("SIGHUP")}, SIGTERM ${target.listenerCount("SIGTERM")}, SIGINT ${target.listenerCount("SIGINT")})`);
    };
    // The terminal has stopped reading. The TUI stops (its restores are
    // queued), the quit writes the title and its message, and its shutdown
    // runs while retries keep trying: nothing sleeps or blocks.
    tty.room = 0;
    tty.writer.writeFrame("last frame");
    tty.writer.writeControl("\x1b[?2004l\x1b[<u\x1b[?25h");
    tty.writer.writeControl("\x1b]0;\x07");
    tty.writer.writeControl("Quitting ib watch…\n");
    tty.advance(10_000);
    order.push("peer endpoint closed and lock released");
    order.push("Telegram stopped, coordinator released");
    expect(tty.slept).toBe(0);
    expect(tty.blockingCalls).toEqual([]);
    // process.exit(0): the "exit" listeners run in order.
    target.emit("exit", 0);
    expect(order.slice(0, 4)).toEqual([
      "peer endpoint closed and lock released",
      "Telegram stopped, coordinator released",
      "[exit] record",
      "blocking write (SIGHUP 1, SIGTERM 1, SIGINT 1)",
    ]);
    // The queued frame was dropped; every restore reached the terminal.
    expect(tty.text).toBe("\x1b[?2004l\x1b[<u\x1b[?25h\x1b]0;\x07Quitting ib watch…\n");
  });
});

describe("openTerminalOutput", () => {
  /** fd 1's terminal in these tests: its node's st_dev and st_ino, and its st_rdev. */
  const STDOUT = { dev: 864263966, ino: 7147, rdev: 268435465 };

  function deps(overrides: Partial<OpenTerminalOutputDeps> = {}): { deps: Partial<OpenTerminalOutputDeps>; logs: string[]; writes: { fd: number; text: string }[]; closed: number[] } {
    const logs: string[] = [];
    const writes: { fd: number; text: string }[] = [];
    const closed: number[] = [];
    return {
      logs, writes, closed,
      deps: {
        stdoutTerminal: () => STDOUT,
        findDevice: (identity) => (sameTerminal(identity, STDOUT) ? "/dev/ttys007" : null),
        openDevice: () => 42,
        fdTerminal: () => STDOUT,
        closeFd: (fd) => { closed.push(fd); },
        writeFd: (fd, bytes) => { writes.push({ fd, text: Buffer.from(bytes).toString() }); return bytes.length; },
        log: (line) => { logs.push(line); },
        ...overrides,
      },
    };
  }

  test("uses a non-blocking fd of its own on stdout's device node when that fd is stdout's terminal", () => {
    const run = deps();
    const output = openTerminalOutput(run.deps);
    expect(output.kind).toBe("tty");
    output.writeFrame("frame");
    output.writeControl("control");
    expect(run.writes).toEqual([{ fd: 42, text: "frame" }, { fd: 42, text: "control" }]);
    expect(run.logs).toEqual(["terminal: drawing through /dev/ttys007 without blocking"]);
  });

  for (const [what, other] of [
    ["another device (st_rdev)", { ...STDOUT, rdev: STDOUT.rdev + 1 }],
    // The same st_rdev on another node: separate Linux devpts mounts can do that.
    ["the same st_rdev on another node (st_ino)", { ...STDOUT, ino: STDOUT.ino + 1 }],
    ["the same st_rdev on another filesystem (st_dev)", { ...STDOUT, dev: STDOUT.dev + 1 }],
  ] as const) {
    test(`falls back to process.stdout, closing the fd, when the opened node is ${what}`, () => {
      const run = deps({ fdTerminal: () => other });
      const output = openTerminalOutput(run.deps);
      expect(output).toBeInstanceOf(StdoutTerminalOutput);
      expect(run.closed).toEqual([42]);
      expect(run.logs).toEqual([
        "terminal: /dev/ttys007 is not stdout's terminal; drawing through process.stdout, which blocks when the terminal stops reading",
      ]);
    });
  }

  test("falls back to process.stdout when stdout's device node is not found", () => {
    const run = deps({ findDevice: () => null });
    expect(openTerminalOutput(run.deps).kind).toBe("stdout");
    expect(run.logs).toEqual([
      "terminal: no device node under /dev for stdout's terminal; drawing through process.stdout, which blocks when the terminal stops reading",
    ]);
  });

  test("falls back to process.stdout when the node cannot be opened", () => {
    const run = deps({ openDevice: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); } });
    expect(openTerminalOutput(run.deps).kind).toBe("stdout");
    expect(run.logs).toEqual([
      "terminal: cannot open /dev/ttys007 (EACCES); drawing through process.stdout, which blocks when the terminal stops reading",
    ]);
  });

  test("falls back to process.stdout without looking further when stdout is not a TTY", () => {
    let looked = false;
    const run = deps({ stdoutTerminal: () => null, findDevice: () => { looked = true; return "/dev/ttys007"; } });
    expect(openTerminalOutput(run.deps).kind).toBe("stdout");
    expect(looked).toBe(false);
    expect(run.logs).toEqual(["terminal: stdout is not a TTY; drawing through process.stdout"]);
  });

  test("the exit drain's blocking writes go to fd 1 itself", () => {
    let stuck = false;
    const run = deps({
      writeFd: (fd, bytes) => {
        if (fd === 42 && stuck) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
        run.writes.push({ fd, text: Buffer.from(bytes).toString() });
        return bytes.length;
      },
    });
    const output = openTerminalOutput(run.deps);
    stuck = true;
    output.writeControl("\x1b[?2004l");
    // A zero wait runs out at once.
    output.drainForExit(0);
    output.writeControl("\x1b[<u");
    expect(run.writes).toEqual([{ fd: 1, text: "\x1b[?2004l" }, { fd: 1, text: "\x1b[<u" }]);
  });

  test("the fallback passes every write through, has nothing to drain, and runs exit steps at once", () => {
    const written: string[] = [];
    const output = new StdoutTerminalOutput((data) => { written.push(data); });
    output.writeFrame("frame");
    output.writeControl("control");
    output.atExitDrain(() => written.push("restore terminal mode"));
    output.drainForExit();
    expect(written).toEqual(["frame", "control", "restore terminal mode"]);
  });
});

describe("findDeviceNode", () => {
  test("finds a tty device node in /dev by its identity, and nothing when st_dev or st_ino differ", () => {
    const stat = statSync("/dev/tty");
    const identity = { dev: stat.dev, ino: stat.ino, rdev: stat.rdev };
    expect(findDeviceNode(identity)).toBe("/dev/tty");
    // The same device under another node is not it.
    expect(findDeviceNode({ ...identity, ino: identity.ino + 1_000_000 })).toBeNull();
    expect(findDeviceNode({ ...identity, dev: identity.dev === 0 ? 1 : 0 })).toBeNull();
    expect(findDeviceNode({ ...identity, rdev: -1 })).toBeNull();
  });

  test("sameTerminalAsStdout is false for a fd that is not a TTY", () => {
    // fd 999 is not open, so not a TTY. The true case runs on a real pty in terminal-writer-pty.test.ts.
    expect(sameTerminalAsStdout(999)).toBe(false);
  });
});
