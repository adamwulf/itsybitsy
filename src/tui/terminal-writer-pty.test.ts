import { expect, test } from "bun:test";
import { waitFor } from "../test-utils";

/**
 * The writer on a real pty, with no Python: Bun.spawn's `terminal` option
 * makes the pty the child's controlling terminal (so its /dev/tty is that
 * pty), and the test's own event loop reads it. A synchronous sleep here
 * stops those reads: a terminal that stopped reading. Measured: a child
 * drawing through blocking process.stdout.write has its timers held for the
 * whole sleep (a 100 ms timer ran 1493 ms late during a 1500 ms sleep).
 * scripts/tty-stall-check.py is the longer manual check.
 */

/**
 * The child draws about 4 KB every 20 ms through WatchTerminal and the real
 * output, and measures how late a 100 ms timer runs. It quits through
 * tui.stop() (the real exit path) and then writes `RESULT <json>` as a
 * control write. TTY_CHECK_FINISH says when: `after-stall` five frames after
 * a stall ended, `during-stall` as soon as one started.
 */
const script = `
  import { TUI } from "@mariozechner/pi-tui";
  import { openTerminalOutput } from ${JSON.stringify(`${import.meta.dir}/terminal-writer.ts`)};
  import { WatchTerminal } from ${JSON.stringify(`${import.meta.dir}/watch-terminal.ts`)};
  const finishWhen = process.env.TTY_CHECK_FINISH;
  const logs = [];
  const output = openTerminalOutput({ log: (line) => logs.push(line) });
  const tui = new TUI(new WatchTerminal(output));
  let frame = 0;
  let final = false;
  let redrawFrame = -1;
  output.setRedrawHandler(() => { redrawFrame = frame; tui.requestRender(true); });
  tui.addChild({
    render: (width) => Array.from({ length: 40 }, (_, i) =>
      ((final && i === 0 ? "FINAL " : "") + "frame=" + frame + " line=" + i + " ").padEnd(width - 1, "#")),
    invalidate() {},
  });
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
    if (performance.now() > 8000) finish();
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
      const restoredAt = Date.now();
      const result = { kind: output.kind, logs, maxLate: Math.round(maxLate), redrawFrame, frames: frame, restoredAt };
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
  restoredAt: number;
}

/** Run the child on a pty, stop reading it for `stallMs` once it draws, and return what came through. */
async function runStall(finish: "after-stall" | "during-stall", stallMs: number): Promise<{
  result: ChildResult; afterStall: string; resumedAt: number;
}> {
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn([process.execPath, "--eval", script], {
    cwd: import.meta.dir,
    env: { ...process.env, TTY_CHECK_FINISH: finish },
    terminal: {
      cols: 100,
      rows: 50,
      data(_terminal, data) { screen += decoder.decode(data, { stream: true }); },
    },
  });
  try {
    await waitFor(() => screen.includes("frame=3 "), { message: "the child's first frames" });
    const stalledAt = screen.length;
    // The reader stops reading.
    Bun.sleepSync(stallMs);
    const resumedAt = Date.now();
    await waitFor(() => /RESULT \{.*\}/.test(screen), { timeoutMs: 10_000, message: "the child's result" });
    await child.exited;
    const result = JSON.parse(screen.match(/RESULT (\{.*\})/)![1]!) as ChildResult;
    return { result, afterStall: screen.slice(stalledAt), resumedAt };
  } finally {
    child.kill();
    await child.exited;
  }
}

test("on a real pty, a reader that stops does not hold the event loop, and one full redraw catches the screen up", async () => {
  const stallMs = 1500;
  const { result, afterStall } = await runStall("after-stall", stallMs);
  expect(result.kind).toBe("tty");
  // Blocking writes would have held the child's timer for the whole stall.
  expect(result.maxLate).toBeLessThan(stallMs / 3);
  expect(result.logs.filter((line) => line.startsWith("terminal: stopped reading"))).toHaveLength(1);
  const ends = result.logs.filter((line) => line.startsWith("terminal: reading again"));
  expect(ends).toHaveLength(1);
  expect(ends[0]).toEndWith(", full redraw");
  // After the stall: the queued bytes, then one full redraw (a cleared
  // screen) showing the frame that was current when it was requested,
  // then the final frame.
  const clear = afterStall.indexOf("\x1b[2J\x1b[H");
  expect(clear).toBeGreaterThan(-1);
  expect(afterStall.indexOf("\x1b[2J\x1b[H", clear + 1)).toBe(-1);
  expect(afterStall.slice(clear)).toContain(`frame=${result.redrawFrame} line=0 `);
  expect(afterStall.slice(clear)).toContain(`FINAL frame=${result.frames} line=0 `);
  // The exit's restores, after the final frame.
  expect(afterStall.indexOf("\x1b[?2004l\x1b[?25h")).toBeGreaterThan(afterStall.indexOf("FINAL frame="));
  expect(result.logs.some((line) => line.startsWith("terminal: still not reading after the exit wait"))).toBe(false);
}, 20_000);

test("on a real pty, quitting while the reader is stopped still delivers the restores, by waiting for the reader", async () => {
  // The child sees the stall 0.5 s in and quits; its 1 s exit wait runs out
  // 1.5 s in, and its restores then wait for the reader, back at 2.5 s.
  const { result, afterStall, resumedAt } = await runStall("during-stall", 2500);
  expect(result.kind).toBe("tty");
  const blocked = result.logs.filter((line) => line.startsWith("terminal: still not reading after the exit wait"));
  expect(blocked).toHaveLength(1);
  expect(result.logs.filter((line) => line.startsWith("terminal: took the restores after"))).toHaveLength(1);
  // tui.stop() returned only once the reader was back.
  expect(result.restoredAt).toBeGreaterThanOrEqual(resumedAt - 5);
  // The restores reached the terminal (bracketed paste off, cursor shown),
  // before the result line written after them.
  const restores = afterStall.indexOf("\x1b[?2004l\x1b[?25h");
  expect(restores).toBeGreaterThan(-1);
  expect(afterStall.indexOf("RESULT ")).toBeGreaterThan(restores);
  // The queued frames were dropped: the final frame never drew.
  expect(afterStall).not.toContain("FINAL frame=");
}, 20_000);
