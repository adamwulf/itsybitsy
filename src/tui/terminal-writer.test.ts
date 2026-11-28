import { describe, expect, test } from "bun:test";
import {
  EXIT_FLUSH_MS,
  MAX_BACKLOG_BYTES,
  RETRY_MS,
  SPIN_MS,
  STALL_AFTER_MS,
  STALLED_RETRY_MS,
  StdoutTerminalOutput,
  openTerminalOutput,
} from "./terminal-writer";
import { FAKE_TURN_MS, FakeTty } from "./test-fake-tty";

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
    expect(tty.logs).toHaveLength(1);
    expect(tty.logs[0]).toMatch(/^terminal: stopped reading \(0\.0 KB unwritten for 0\.5 s\); dropping frames until it reads again$/);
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
    expect(tty.logs[1]).toMatch(/^terminal: reading again after 60\.7 s; dropped 1000 frame writes \(\d+\.\d KB\), full redraw$/);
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
    expect(tty.logs[1]).toMatch(/^terminal: reading again after 0\.\d s; dropped 0 frame writes \(0\.0 KB\)$/);
  });

  test("a backlog over the cap is a stall at once", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("x".repeat(MAX_BACKLOG_BYTES + 1));
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.logs).toHaveLength(1);
    expect(tty.logs[0]).toContain("1.0 MB unwritten for 0.0 s");
    tty.writer.writeFrame("dropped");
    expect(tty.writer.pendingBytes).toBe(MAX_BACKLOG_BYTES + 1);
  });

  test("the exit wait flushes what is pending, then the restore writes go straight out", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("last frame|");
    tty.advance(STALL_AFTER_MS + RETRY_MS);
    tty.writer.writeFrame("dropped frame|");
    // The reader comes back 40 ms into the exit wait.
    tty.onSleep = () => { if (tty.slept >= 40) tty.room = Infinity; };
    tty.writer.beginShutdown();
    expect(tty.text).toBe("last frame|");
    expect(tty.slept).toBe(40);
    tty.writer.writeControl("\x1b[?2004l");
    tty.writer.writeControl("\x1b[?25h");
    expect(tty.text).toBe("last frame|\x1b[?2004l\x1b[?25h");
    expect(tty.slept).toBe(40);
    expect(tty.logs.some((line) => line.startsWith("terminal: exit flush gave up"))).toBe(false);
  });

  test("during the exit wait, a write that meets a full buffer waits for the reader", () => {
    const tty = new FakeTty();
    tty.writer.beginShutdown();
    tty.room = 3;
    tty.onSleep = () => { if (tty.slept >= 10) tty.room = Infinity; };
    tty.writer.writeControl("Quitting ib watch…\n");
    expect(tty.text).toBe("Quitting ib watch…\n");
    expect(tty.slept).toBe(10);
  });

  test("when the exit wait runs out, queued frames are dropped and the restores block until the terminal takes them", () => {
    const tty = new FakeTty();
    tty.room = 5;
    tty.writer.writeFrame("FRAME-ONE|");
    tty.room = 0;
    tty.writer.writeFrame("FRAME-TWO|");
    tty.writer.writeControl("\x1b[=24;3u");
    // Each blocking write waits 4 s for the reader to come back.
    tty.blockingWaitMs = 4000;
    tty.writer.beginShutdown();
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    // The frame the terminal took part of is finished (no cut sequence), the
    // untouched frame is dropped, and the control write is kept.
    expect(tty.text).toBe("FRAME-ONE|\x1b[=24;3u");
    expect(tty.blockingText).toBe("-ONE|\x1b[=24;3u");
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    expect(tty.logs).toEqual([
      "terminal: still not reading after the exit wait; dropped 0.0 KB of queued frames, now blocking until it takes the remaining 0.0 KB, the restores among them",
      "terminal: took the restores after 8.0 s more",
    ]);
    // Every later write blocks too, with no new wait; a frame is dropped.
    tty.blockingWaitMs = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.writer.writeControl("\x1b[<u");
    tty.writer.writeFrame("\x1b[2K late frame");
    tty.writer.beginShutdown();
    expect(tty.text).toBe("FRAME-ONE|\x1b[=24;3u\x1b[?2004l\x1b[<u");
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    expect(tty.logs).toHaveLength(2);
    expect(tty.pendingTimers).toBe(0);
  });

  test("a blocking exit write that meets EAGAIN keeps waiting", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.blockingEagains = 3;
    tty.writer.beginShutdown();
    expect(tty.text).toBe("\x1b[?2004l");
    expect(tty.slept).toBe(EXIT_FLUSH_MS + 3);
  });

  test("a closed terminal fails at once: no exit wait, no blocking write", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeFrame("frame");
    tty.writer.writeControl("\x1b[?2004l");
    tty.error = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    tty.blockingError = tty.error;
    tty.writer.beginShutdown();
    tty.writer.writeControl("Quitting ib watch…\n");
    expect(tty.slept).toBe(0);
    expect(tty.blocking).toEqual([]);
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.logs).toEqual(["terminal: writing to the terminal failed (EIO); ib watch stops drawing"]);
  });

  test("a terminal closed during the exit wait fails the blocking write at once", () => {
    const tty = new FakeTty();
    tty.room = 0;
    tty.writer.writeControl("\x1b[?2004l");
    tty.blockingError = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    tty.writer.beginShutdown();
    tty.writer.writeControl("\x1b[<u");
    expect(tty.slept).toBe(EXIT_FLUSH_MS);
    expect(tty.text).toBe("");
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.logs.at(-1)).toBe("terminal: writing to the terminal failed (EIO); ib watch stops drawing");
    expect(tty.logs.some((line) => line.startsWith("terminal: took the restores"))).toBe(false);
  });

  test("a write error other than EAGAIN stops the output and logs once", () => {
    const tty = new FakeTty();
    tty.error = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    tty.writer.writeFrame("frame");
    tty.writer.writeControl("control");
    tty.writer.beginShutdown();
    expect(tty.writeCalls).toBe(1);
    expect(tty.writer.pendingBytes).toBe(0);
    expect(tty.pendingTimers).toBe(0);
    expect(tty.logs).toEqual(["terminal: writing to the terminal failed (EIO); ib watch stops drawing"]);
  });
});

describe("openTerminalOutput", () => {
  test("uses the non-blocking /dev/tty writer when stdout is a TTY and /dev/tty opens", () => {
    const logs: string[] = [];
    const writes: { fd: number; text: string }[] = [];
    const output = openTerminalOutput({
      stdoutIsTTY: () => true,
      openTty: () => 42,
      writeFd: (fd, bytes) => { writes.push({ fd, text: Buffer.from(bytes).toString() }); return bytes.length; },
      log: (line) => { logs.push(line); },
    });
    expect(output.kind).toBe("tty");
    output.writeFrame("frame");
    output.writeControl("control");
    expect(writes).toEqual([{ fd: 42, text: "frame" }, { fd: 42, text: "control" }]);
    expect(logs).toEqual(["terminal: drawing through /dev/tty without blocking"]);
  });

  test("the exit's blocking writes go to fd 1 itself", () => {
    const writes: { fd: number; text: string }[] = [];
    let stuck = false;
    const output = openTerminalOutput({
      stdoutIsTTY: () => true,
      openTty: () => 42,
      writeFd: (fd, bytes) => {
        if (fd === 42 && stuck) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
        writes.push({ fd, text: Buffer.from(bytes).toString() });
        return bytes.length;
      },
      log: () => {},
    });
    stuck = true;
    output.writeControl("\x1b[?2004l");
    // A zero wait runs out at once.
    output.beginShutdown(0);
    output.writeControl("\x1b[<u");
    expect(writes).toEqual([{ fd: 1, text: "\x1b[?2004l" }, { fd: 1, text: "\x1b[<u" }]);
  });

  test("falls back to process.stdout when /dev/tty cannot be opened", () => {
    const logs: string[] = [];
    const output = openTerminalOutput({
      stdoutIsTTY: () => true,
      openTty: () => { throw Object.assign(new Error("ENXIO: no such device or address, open '/dev/tty'"), { code: "ENXIO" }); },
      log: (line) => { logs.push(line); },
    });
    expect(output.kind).toBe("stdout");
    expect(output).toBeInstanceOf(StdoutTerminalOutput);
    expect(logs).toEqual([
      "terminal: cannot open /dev/tty (ENXIO); drawing through process.stdout, which blocks when the terminal stops reading",
    ]);
  });

  test("falls back to process.stdout without trying /dev/tty when stdout is not a TTY", () => {
    let opened = false;
    const logs: string[] = [];
    const output = openTerminalOutput({
      stdoutIsTTY: () => false,
      openTty: () => { opened = true; return 42; },
      log: (line) => { logs.push(line); },
    });
    expect(output.kind).toBe("stdout");
    expect(opened).toBe(false);
    expect(logs).toEqual(["terminal: stdout is not a TTY; drawing through process.stdout"]);
  });

  test("the fallback passes every write through and has nothing to flush", () => {
    const written: string[] = [];
    const output = new StdoutTerminalOutput((data) => { written.push(data); });
    output.writeFrame("frame");
    output.writeControl("control");
    output.beginShutdown();
    expect(written).toEqual(["frame", "control"]);
  });
});
