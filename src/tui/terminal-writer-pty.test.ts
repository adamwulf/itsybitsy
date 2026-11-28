import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSandboxedProcess } from "../sandbox-detect";
import { reapChild, waitFor } from "../test-utils";

/**
 * The writer on a real pty, with no Python: Bun.spawn's `terminal` option
 * makes the pty the child's controlling terminal (stdin, stdout and stderr),
 * and the test's own event loop reads it. A synchronous wait here stops those
 * reads: a terminal that stopped reading. Measured: a child drawing through
 * blocking process.stdout.write has its timers held for the whole wait (a
 * 100 ms timer ran 1493 ms late during a 1500 ms sleep). While the reads are
 * stopped the child reports through a marks file instead.
 * scripts/tty-stall-check.py is the longer manual check.
 */

/**
 * The child runs pi-tui's TUI on WatchTerminal and the real output, wired as
 * launchDashboard wires them: the crash handlers first (their [exit] record
 * is the first "exit" listener), the terminal cleanup, the crash teardown,
 * the exit drain (which clears the watch-running flag after it), the crash
 * text routed through the output when stderr is the same terminal, and the
 * flag set before tui.start(). watch.log is IB_WATCH_LOG_PATH in its temp
 * dir. It draws about 4 KB every 20 ms. TTY_CHECK_FINISH:
 * - `after-stall`: quit five frames after a stall ended: the cleanup, then
 *   50 ms later (an async shutdown step) a logWarning and process.exit(0);
 * - `during-stall`: quit the same way as soon as a stall started;
 * - `crash-during-stall`: as soon as a stall started, draw a line wider than
 *   the terminal: pi-tui's width exception stops the TUI and throws;
 * - `stop-and-linger`: after a few frames, stop drawing, write `IDLE-MARK`,
 *   and once the parent answers `ACK-IDLE`, run the cleanup and stay up.
 * Marks (one per line in TTY_CHECK_MARKS): `stall`, `tick <ms late>` for
 * each 100 ms timer tick during a stall, `stopped`, the first line of each
 * crash-handler record (`[crash] ...`, `[exit] ...`), `blocking` (logged
 * just before the drain's first blocking write), `failed ...`,
 * `drained <Date.now()>` and `flag during the drain <bool>` (an atExitDrain
 * step, so they prove the drain ran), and `flag after the drain <bool>` (an
 * "exit" listener after it).
 */
const script = `
  import { appendFileSync } from "node:fs";
  import { TUI } from "@mariozechner/pi-tui";
  import { installWatchCrashHandlers } from ${JSON.stringify(`${import.meta.dir}/watch-crash.ts`)};
  import { installTerminalCleanup } from ${JSON.stringify(`${import.meta.dir}/terminal-cleanup.ts`)};
  import { installExitDrain, openTerminalOutput, sameTerminalAsStdout } from ${JSON.stringify(`${import.meta.dir}/terminal-writer.ts`)};
  import { WatchTerminal } from ${JSON.stringify(`${import.meta.dir}/watch-terminal.ts`)};
  import { isWatchRunning, logWarning, setWatchRunning } from ${JSON.stringify(`${import.meta.dir}/../watch-log.ts`)};
  const finishWhen = process.env.TTY_CHECK_FINISH;
  // Its own deadline: in a sandboxed agent the test cannot kill it.
  setTimeout(() => process.exit(97), 30000).unref();
  const mark = (text) => appendFileSync(process.env.TTY_CHECK_MARKS, text + "\\n");
  const crash = installWatchCrashHandlers({ log: (entry) => mark(entry.split("\\n")[0]) });
  const logs = [];
  let inStall = false;
  const output = openTerminalOutput({ log: (line) => {
    logs.push(line);
    if (line.startsWith("terminal: output backlog of")) { inStall = true; mark("stall"); }
    if (line.startsWith("terminal: output backlog drained")) inStall = false;
    if (line.startsWith("terminal: output still backlogged after the exit wait")) mark("blocking");
    if (line.startsWith("terminal: writing to the terminal failed")) mark("failed " + line);
  } });
  const terminal = new WatchTerminal(output);
  const tui = new TUI(terminal);
  const stopTerminal = installTerminalCleanup(() => { if (!terminal.isStopped) tui.stop(); });
  crash.setRestoreTerminal(() => { stopTerminal(); output.writeControl("\\x1b[2J\\x1b[H"); });
  installExitDrain(output);
  if (output.kind === "tty" && sameTerminalAsStdout(2)) crash.setCrashOutput((text) => output.writeControl(text));
  // Through the drain itself, so the mark proves the drain ran.
  output.atExitDrain(() => {
    mark("drained " + Date.now());
    mark("flag during the drain " + isWatchRunning());
  });
  process.on("exit", () => mark("flag after the drain " + isWatchRunning()));
  let frame = 0;
  let final = false;
  let tooWide = false;
  let redrawFrame = -1;
  output.setRedrawHandler(() => { redrawFrame = frame; tui.requestRender(true); });
  tui.addChild({
    render: (width) => Array.from({ length: 40 }, (_, i) =>
      ((final && i === 0 ? "FINAL " : "") + "frame=" + frame + " line=" + i + " ").padEnd(tooWide && i === 0 ? width + 5 : width - 1, "#")),
    invalidate() {},
  });
  setWatchRunning(true);
  tui.start();
  let due = performance.now() + 100;
  const tick = () => {
    const late = Math.round(performance.now() - due);
    if (inStall) mark("tick " + late);
    due = performance.now() + 100;
    tickTimer = setTimeout(tick, 100);
  };
  let tickTimer = setTimeout(tick, 100);
  const render = setInterval(() => { frame += 1; tui.requestRender(); }, 20);
  let lastFrame = -1;
  let stoppedOnAck = false;
  const check = setInterval(() => {
    if (finishWhen === "stop-and-linger") {
      // Not before the Kitty negotiation is done: the parent answers the
      // query, then waits for the push. Then stop drawing and write a last
      // marker. The parent answers ACK-IDLE once it has read it, so nothing
      // is unread in the pty, not even in the kernel's queue: the case where
      // stop() restores cooked mode at once.
      if (!terminal.kittyProtocolActive || frame < 5) return;
      clearInterval(check);
      clearInterval(render);
      process.stdin.on("data", (data) => {
        if (stoppedOnAck || !String(data).includes("ACK-IDLE")) return;
        stoppedOnAck = true;
        stopTerminal();
        mark("stopped backlogged=" + output.backlogged);
      });
      output.writeControl("\\r\\nIDLE-MARK\\r\\n");
      return;
    }
    if (finishWhen === "crash-during-stall") {
      if (inStall && !tooWide) { tooWide = true; tui.requestRender(); }
      return;
    }
    if (finishWhen === "during-stall") {
      if (inStall) finish();
    } else {
      if (lastFrame < 0 && logs.some((line) => line.startsWith("terminal: output backlog drained"))) lastFrame = frame + 5;
      if (lastFrame >= 0 && frame >= lastFrame) finish();
    }
  }, 20);
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    clearInterval(render);
    clearInterval(check);
    clearTimeout(tickTimer);
    final = true;
    tui.requestRender();
    process.nextTick(() => {
      stopTerminal();
      const result = { kind: output.kind, logs, redrawFrame, frames: frame };
      output.writeControl("\\r\\nRESULT " + JSON.stringify(result) + "\\r\\n");
      // A later step of the shutdown warns, as a failed transfer cancel would.
      // On stderr (this terminal, maybe not reading) it could block; it must
      // go to watch.log.
      setTimeout(() => {
        logWarning("[tty-check] warning during the shutdown");
        process.exit(0);
      }, 50);
    });
  }
`;

interface ChildResult {
  kind: string;
  logs: string[];
  redrawFrame: number;
  frames: number;
}

type Finish = "after-stall" | "during-stall" | "crash-during-stall" | "stop-and-linger";

/** Count non-overlapping occurrences. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Resolve when the child exits; fail, rather than hang, past `ms`. */
async function exitWithin(child: { exited: Promise<number> }, ms: number, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the child did not exit within ${ms} ms (${what})`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A child on a pty, drawn and Kitty-negotiated. */
async function startChild(finish: Finish) {
  const dir = mkdtempSync(join(tmpdir(), "tty-writer-pty-"));
  const marksPath = join(dir, "marks");
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn([process.execPath, "--eval", script], {
    cwd: import.meta.dir,
    // HOME: pi-tui's width exception writes ~/.pi/agent/pi-crash.log.
    env: { ...process.env, HOME: dir, IB_WATCH_LOG_PATH: join(dir, "watch.log"), TTY_CHECK_FINISH: finish, TTY_CHECK_MARKS: marksPath },
    terminal: {
      cols: 100,
      rows: 50,
      data(_terminal, data) { screen += decoder.decode(data, { stream: true }); },
    },
  });
  const marks = (): string[] => {
    try {
      return readFileSync(marksPath, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const watchLog = (): string => {
    try {
      return readFileSync(join(dir, "watch.log"), "utf8");
    } catch {
      return "";
    }
  };
  const cleanup = async (): Promise<void> => {
    // Closing the pty hangs the child up without a signal from us (Bun also
    // keeps a pty's fds open until GC unless it is closed). Then SIGKILL,
    // which a sandboxed agent may not send; the child's own deadline covers
    // that. SIGKILL rather than SIGTERM: the child ignores SIGTERM while it drains.
    if (child.terminal && !child.terminal.closed) child.terminal.close();
    await reapChild(child);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    // WatchTerminal.start() asks for the Kitty protocol; answer as Ghostty would.
    await waitFor(() => screen.includes("\x1b[?u"), { message: "the Kitty query" });
    child.terminal!.write("\x1b[?0u");
    await waitFor(() => screen.includes("\x1b[>7u") && screen.includes("frame=3 "), { message: "the Kitty push and the first frames" });
  } catch (err) {
    await cleanup();
    throw err;
  }
  return {
    child,
    screen: () => screen,
    marks,
    watchLog,
    /**
     * Stop reading the pty until the marks satisfy `done` (a synchronous
     * wait: no event-loop turn reads the pty meanwhile). A generous deadline,
     * for a loaded machine.
     */
    stopReadingUntil(what: string, done: (marks: string[]) => boolean): string[] {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const now = marks();
        if (done(now)) return now;
        if (Date.now() > deadline) throw new Error(`no ${what} within 15 s; marks: ${JSON.stringify(now)}`);
        Bun.sleepSync(5);
      }
    },
    async result(): Promise<ChildResult> {
      await waitFor(() => /RESULT \{.*\}/.test(screen), { timeoutMs: 10_000, message: "the child's result" });
      await exitWithin(child, 5_000, "after its result");
      return JSON.parse(screen.match(/RESULT (\{.*\})/)![1]!) as ChildResult;
    },
    cleanup,
  };
}

const has = (marks: string[], prefix: string): boolean => marks.some((line) => line.startsWith(prefix));
const at = (marks: string[], prefix: string): number => marks.findIndex((line) => line.startsWith(prefix));

test("on a real pty, a reader that stops does not hold the event loop, and one full redraw catches the screen up", async () => {
  const run = await startChild("after-stall");
  try {
    const stalledAt = run.screen().length;
    // The reader stops, and stays stopped until the child's 100 ms timer has
    // ticked ten times since it saw the stall. Blocking writes would hold
    // that timer (no tick at all) until the reader came back.
    const marks = run.stopReadingUntil("ten timer ticks during the stall", (now) => now.filter((line) => line.startsWith("tick ")).length >= 10);
    const lates = marks.filter((line) => line.startsWith("tick ")).map((line) => Number(line.slice("tick ".length)));
    expect(Math.max(...lates)).toBeLessThan(1000);
    const result = await run.result();
    const afterStall = run.screen().slice(stalledAt);
    expect(result.kind).toBe("tty");
    expect(result.logs.filter((line) => line.startsWith("terminal: output backlog of"))).toHaveLength(1);
    const ends = result.logs.filter((line) => line.startsWith("terminal: output backlog drained"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toEndWith(", full redraw");
    // After the stall: the queued bytes, then one full redraw (a cleared
    // screen) showing the frame that was current when it was requested,
    // then the final frame, then the restores.
    const clear = afterStall.indexOf("\x1b[2J\x1b[H");
    expect(clear).toBeGreaterThan(-1);
    expect(afterStall.indexOf("\x1b[2J\x1b[H", clear + 1)).toBe(-1);
    expect(afterStall.slice(clear)).toContain(`frame=${result.redrawFrame} line=0 `);
    expect(afterStall.slice(clear)).toContain(`FINAL frame=${result.frames} line=0 `);
    expect(afterStall.indexOf("\x1b[?2004l\x1b[<u\x1b[?25h")).toBeGreaterThan(afterStall.indexOf("FINAL frame="));
    expect(count(run.screen(), "\x1b[>7u")).toBe(1);
    expect(count(run.screen(), "\x1b[<u")).toBe(1);
    expect(has(run.marks(), "blocking")).toBe(false);
    expect(run.child.exitCode).toBe(0);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("on a real pty, quitting while the reader is stopped records the exit first, then waits for the reader to take the restores", async () => {
  const run = await startChild("during-stall");
  try {
    const stalledAt = run.screen().length;
    // The child sees the stall and quits; its exit drain polls 1 s without
    // blocking, then blocks. Read again only once it has.
    run.stopReadingUntil("the blocking mark", (now) => has(now, "blocking"));
    const resumedAt = Date.now();
    await run.result();
    const marks = run.marks();
    // The [exit] record came before the drain blocked; the drain ended only once the reader was back.
    expect(at(marks, "stall")).toBeLessThan(at(marks, "[exit] ib watch exiting with code 0"));
    expect(at(marks, "[exit] ib watch exiting with code 0")).toBeLessThan(at(marks, "blocking"));
    const drained = marks.find((line) => line.startsWith("drained "));
    expect(Number(drained!.slice("drained ".length))).toBeGreaterThanOrEqual(resumedAt - 5);
    // The warning raised during the shutdown went to watch.log, not to this
    // terminal (where it would have blocked before [exit]). The flag was
    // still set during the drain and clear after it.
    expect(run.watchLog()).toContain("[tty-check] warning during the shutdown");
    expect(run.screen()).not.toContain("[tty-check] warning during the shutdown");
    expect(marks).toContain("flag during the drain true");
    expect(marks).toContain("flag after the drain false");
    // Exactly one Kitty push and one pop reached the terminal, the pop after the stall.
    const afterStall = run.screen().slice(stalledAt);
    expect(count(run.screen(), "\x1b[>7u")).toBe(1);
    expect(count(run.screen(), "\x1b[<u")).toBe(1);
    const restores = afterStall.indexOf("\x1b[?2004l\x1b[<u\x1b[?25h");
    expect(restores).toBeGreaterThan(-1);
    expect(afterStall.indexOf("RESULT ")).toBeGreaterThan(restores);
    // The queued frames were dropped: the final frame never drew.
    expect(afterStall).not.toContain("FINAL frame=");
    expect(run.child.exitCode).toBe(0);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("on a real pty, pi-tui's width-exception crash during a stall records [crash] and [exit] before the reader is back, stops once, and queues the crash text behind the restores", async () => {
  const run = await startChild("crash-during-stall");
  try {
    const stalledAt = run.screen().length;
    // Nothing is read until the child has written its [exit] record.
    run.stopReadingUntil("the [exit] record", (now) => has(now, "[exit] "));
    await exitWithin(run.child, 10_000, "after the crash");
    expect(run.child.exitCode).toBe(1);
    const marks = run.marks();
    expect(at(marks, "[crash] ib watch died: uncaughtException")).toBeGreaterThan(-1);
    expect(at(marks, "[crash] ib watch died: uncaughtException")).toBeLessThan(at(marks, "[exit] ib watch exiting with code 1, crashed (uncaughtException)"));
    await waitFor(() => run.screen().includes("Rendered line 0 exceeds terminal width"), { message: "the crash text" });
    const screen = run.screen();
    const afterStall = screen.slice(stalledAt);
    // pi-tui stopped the TUI before throwing and the crash teardown stopped
    // it again: the restores went out once.
    expect(count(screen, "\x1b[?2004l")).toBe(1);
    expect(count(screen, "\x1b[<u")).toBe(1);
    // The crash text went through the output, behind the restores and the
    // teardown's clear, not straight to stderr in the middle of them.
    const restores = afterStall.indexOf("\x1b[?2004l\x1b[<u\x1b[?25h");
    const clear = afterStall.lastIndexOf("\x1b[2J\x1b[H");
    const text = afterStall.indexOf("ib watch crashed (uncaughtException)");
    expect(restores).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(restores);
    expect(text).toBeGreaterThan(clear);
    expect(count(screen, "ib watch crashed (uncaughtException)")).toBe(1);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("on a real pty, closing the window during the exit's blocking write fails it fast, and the exit goes on", async () => {
  const run = await startChild("during-stall");
  try {
    // The blocking mark is logged just before the drain's first blocking write.
    run.stopReadingUntil("the blocking mark", (now) => has(now, "blocking"));
    // Still not reading: 300 ms later the drain has not finished, so the child is in that write.
    Bun.sleepSync(300);
    expect(has(run.marks(), "drained ")).toBe(false);
    // Close the window while the child is blocked: no event-loop turn has read the pty since.
    run.child.terminal!.close();
    const closedAt = Date.now();
    await exitWithin(run.child, 5_000, "after the window closed");
    // The hangup did not kill it (SIGHUP is ignored during the drain); the write got EIO and the exit went on.
    expect(run.child.signalCode).toBeNull();
    expect(run.child.exitCode).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(2000);
    const marks = run.marks();
    expect(at(marks, "[exit] ib watch exiting with code 0")).toBeLessThan(at(marks, "blocking"));
    expect(has(marks, "failed terminal: writing to the terminal failed (EIO)")).toBe(true);
    expect(has(marks, "drained ")).toBe(true);
  } finally {
    await run.cleanup();
  }
}, 40_000);

// It sends SIGTERM, which a sandboxed agent may not do.
test.skipIf(isSandboxedProcess())("on a real pty, stopping with nothing backlogged gives cooked mode back at once, and a SIGTERM during the shutdown still runs the exit drain", async () => {
  const run = await startChild("stop-and-linger");
  try {
    // The child's last marker is read: nothing it wrote is unread. Say so.
    await waitFor(() => run.screen().includes("IDLE-MARK"), { message: "the child's last marker" });
    run.child.terminal!.write("ACK-IDLE");
    await waitFor(() => has(run.marks(), "stopped"), { message: "the child's stop" });
    // The case under test: the restores went straight out.
    expect(run.marks()).toContain("stopped backlogged=false");
    // Cooked mode: the tty echoes what is typed, though nothing reads it.
    run.child.terminal!.write("echo-check");
    await waitFor(() => run.screen().includes("echo-check"), { message: "the echo of typed input" });
    // The child is still up (its shutdown would be running); a SIGTERM now
    // exits through the exit listeners: the [exit] record and the drain.
    run.child.kill("SIGTERM");
    await exitWithin(run.child, 5_000, "after SIGTERM");
    expect(run.child.signalCode).toBeNull();
    expect(run.child.exitCode).toBe(143);
    const marks = run.marks();
    expect(has(marks, "[exit] ib watch exiting with code 143")).toBe(true);
    expect(has(marks, "drained ")).toBe(true);
    expect(count(run.screen(), "\x1b[<u")).toBe(1);
  } finally {
    await run.cleanup();
  }
}, 40_000);
