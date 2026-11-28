import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "../test-utils";

/**
 * The writer on a real pty, with no Python: Bun.spawn's `terminal` option
 * makes the pty the child's controlling terminal, and the test's own event
 * loop reads it. A synchronous wait here stops those reads: a terminal that
 * stopped reading. Measured: a child drawing through blocking
 * process.stdout.write has its timers held for the whole wait (a 100 ms
 * timer ran 1493 ms late during a 1500 ms sleep). While the reads are
 * stopped the child reports through a marks file instead.
 * scripts/tty-stall-check.py is the longer manual check.
 */

/**
 * The child runs pi-tui's TUI on WatchTerminal and the real output, wired as
 * launchDashboard wires them: an "exit" listener standing in for the [exit]
 * record, then installExitDrain. It draws about 4 KB every 20 ms and
 * measures how late a 100 ms timer runs. It quits through tui.stop() and
 * process.exit(0), after queueing `RESULT <json>`. TTY_CHECK_FINISH says
 * when: `after-stall` five frames after a stall ended, `during-stall` as
 * soon as one started. Marks (one per line in TTY_CHECK_MARKS): `stall`,
 * `exit-record <code>`, `blocking` (the drain's wait ran out), `failed ...`,
 * `drained <Date.now()>` (an "exit" listener after the drain).
 */
const script = `
  import { appendFileSync } from "node:fs";
  import { TUI } from "@mariozechner/pi-tui";
  import { installExitDrain, openTerminalOutput } from ${JSON.stringify(`${import.meta.dir}/terminal-writer.ts`)};
  import { WatchTerminal } from ${JSON.stringify(`${import.meta.dir}/watch-terminal.ts`)};
  const finishWhen = process.env.TTY_CHECK_FINISH;
  const mark = (text) => appendFileSync(process.env.TTY_CHECK_MARKS, text + "\\n");
  const logs = [];
  const output = openTerminalOutput({ log: (line) => {
    logs.push(line);
    if (line.startsWith("terminal: stopped reading")) mark("stall");
    if (line.startsWith("terminal: still not reading after the exit wait")) mark("blocking");
    if (line.startsWith("terminal: writing to the terminal failed")) mark("failed " + line);
  } });
  const tui = new TUI(new WatchTerminal(output));
  process.on("exit", (code) => mark("exit-record " + code));
  installExitDrain(output);
  process.on("exit", () => mark("drained " + Date.now()));
  let frame = 0;
  let final = false;
  let redrawFrame = -1;
  output.setRedrawHandler(() => { redrawFrame = frame; tui.requestRender(true); });
  tui.addChild({
    render: (width) => Array.from({ length: 40 }, (_, i) =>
      ((final && i === 0 ? "FINAL " : "") + "frame=" + frame + " line=" + i + " ").padEnd(width - 1, "#")),
    invalidate() {},
  });
  tui.start();
  let maxLate = 0;
  let due = performance.now() + 100;
  const tick = () => {
    maxLate = Math.max(maxLate, performance.now() - due);
    due = performance.now() + 100;
    tickTimer = setTimeout(tick, 100);
  };
  let tickTimer = setTimeout(tick, 100);
  const render = setInterval(() => { frame += 1; tui.requestRender(); }, 20);
  let lastFrame = -1;
  const check = setInterval(() => {
    if (finishWhen === "during-stall") {
      if (logs.some((line) => line.startsWith("terminal: stopped reading"))) finish();
    } else {
      if (lastFrame < 0 && logs.some((line) => line.startsWith("terminal: reading again"))) lastFrame = frame + 5;
      if (lastFrame >= 0 && frame >= lastFrame) finish();
    }
    if (performance.now() > 15000) finish();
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
      tui.stop();
      const result = { kind: output.kind, logs, maxLate: Math.round(maxLate), redrawFrame, frames: frame };
      output.writeControl("\\r\\nRESULT " + JSON.stringify(result) + "\\r\\n");
      process.exit(0);
    });
  }
`;

interface ChildResult {
  kind: string;
  logs: string[];
  maxLate: number;
  redrawFrame: number;
  frames: number;
}

/** Count non-overlapping occurrences. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * A child on a pty, drawn and Kitty-negotiated. `stopReading(until)` holds
 * the test's event loop, so nothing reads the pty, until a mark appears.
 */
async function startChild(finish: "after-stall" | "during-stall") {
  const dir = mkdtempSync(join(tmpdir(), "tty-writer-pty-"));
  const marksPath = join(dir, "marks");
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn([process.execPath, "--eval", script], {
    cwd: import.meta.dir,
    env: { ...process.env, TTY_CHECK_FINISH: finish, TTY_CHECK_MARKS: marksPath },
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
  const cleanup = async (): Promise<void> => {
    // Bun keeps a pty's fds open until GC unless it is closed.
    if (child.terminal && !child.terminal.closed) child.terminal.close();
    child.kill();
    await child.exited;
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
    /** Stop reading the pty until `mark` appears (a synchronous wait: no event-loop turn reads it). */
    stopReadingUntil(mark: string): void {
      const deadline = Date.now() + 10_000;
      while (!marks().some((line) => line.startsWith(mark))) {
        if (Date.now() > deadline) throw new Error(`no "${mark}" mark within 10 s; marks: ${JSON.stringify(marks())}`);
        Bun.sleepSync(5);
      }
    },
    async result(): Promise<ChildResult> {
      await waitFor(() => /RESULT \{.*\}/.test(screen), { timeoutMs: 10_000, message: "the child's result" });
      await child.exited;
      return JSON.parse(screen.match(/RESULT (\{.*\})/)![1]!) as ChildResult;
    },
    cleanup,
  };
}

test("on a real pty, a reader that stops does not hold the event loop, and one full redraw catches the screen up", async () => {
  const run = await startChild("after-stall");
  try {
    const stalledAt = run.screen().length;
    // The reader stops; it stays stopped 1 s past the moment the child saw it.
    run.stopReadingUntil("stall");
    Bun.sleepSync(1000);
    const result = await run.result();
    const afterStall = run.screen().slice(stalledAt);
    expect(result.kind).toBe("tty");
    // The stall lasted 1.5 s or more; blocking writes would have held the child's timer that long.
    expect(result.maxLate).toBeLessThan(500);
    expect(result.logs.filter((line) => line.startsWith("terminal: stopped reading"))).toHaveLength(1);
    const ends = result.logs.filter((line) => line.startsWith("terminal: reading again"));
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
    expect(run.marks().some((line) => line === "blocking")).toBe(false);
    expect(run.child.exitCode).toBe(0);
  } finally {
    await run.cleanup();
  }
}, 30_000);

test("on a real pty, quitting while the reader is stopped records the exit first, then waits for the reader to take the restores", async () => {
  const run = await startChild("during-stall");
  try {
    const stalledAt = run.screen().length;
    // The child sees the stall and quits; its exit drain waits 1 s without
    // blocking, then blocks. Read again only once it has.
    run.stopReadingUntil("blocking");
    const resumedAt = Date.now();
    await run.result();
    const marks = run.marks();
    // The [exit] record came before the drain blocked; the drain ended only once the reader was back.
    expect(marks.slice(0, 3)).toEqual(["stall", "exit-record 0", "blocking"]);
    const drained = marks.find((line) => line.startsWith("drained "));
    expect(Number(drained!.slice("drained ".length))).toBeGreaterThanOrEqual(resumedAt - 5);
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
}, 30_000);

test("on a real pty, closing the window during the exit's blocking write fails it fast, and the exit goes on", async () => {
  const run = await startChild("during-stall");
  try {
    run.stopReadingUntil("blocking");
    // Close the window while the child is blocked: no event-loop turn has read the pty since.
    run.child.terminal!.close();
    const closedAt = Date.now();
    await run.child.exited;
    // The hangup did not kill it (SIGHUP is ignored during the drain); the write got EIO and the exit went on.
    expect(run.child.signalCode).toBeNull();
    expect(run.child.exitCode).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(2000);
    const marks = run.marks();
    expect(marks.slice(0, 3)).toEqual(["stall", "exit-record 0", "blocking"]);
    expect(marks.some((line) => line.startsWith("failed terminal: writing to the terminal failed (EIO)"))).toBe(true);
    expect(marks.some((line) => line.startsWith("drained "))).toBe(true);
  } finally {
    await run.cleanup();
  }
}, 30_000);
