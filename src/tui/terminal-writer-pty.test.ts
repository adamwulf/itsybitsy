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

const STALL_MS = 1500;

const script = `
  import { TUI } from "@mariozechner/pi-tui";
  import { openTerminalOutput } from ${JSON.stringify(`${import.meta.dir}/terminal-writer.ts`)};
  import { WatchTerminal } from ${JSON.stringify(`${import.meta.dir}/watch-terminal.ts`)};
  const logs = [];
  const output = openTerminalOutput({ log: (line) => logs.push(line) });
  const tui = new TUI(new WatchTerminal(output));
  let frame = 0;
  let final = false;
  let redrawFrame = -1;
  output.setRedrawHandler(() => { redrawFrame = frame; tui.requestRender(true); });
  // 40 lines that all change every frame: about 4 KB per render.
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
  // Finish five frames after the stall ended (or give up after 8 s).
  let lastFrame = -1;
  const check = setInterval(() => {
    if (lastFrame < 0 && logs.some((line) => line.startsWith("terminal: reading again"))) lastFrame = frame + 5;
    if ((lastFrame >= 0 && frame >= lastFrame) || performance.now() > 8000) finish();
  }, 20);
  function finish() {
    clearInterval(render);
    clearInterval(check);
    clearTimeout(tickTimer);
    final = true;
    tui.requestRender();
    process.nextTick(() => {
      output.beginShutdown();
      const result = { kind: output.kind, logs, maxLate: Math.round(maxLate), redrawFrame, frames: frame };
      output.writeControl("\\r\\nRESULT " + JSON.stringify(result) + "\\r\\n");
      process.exit(0);
    });
  }
`;

test("on a real pty, a reader that stops does not hold the event loop, and one full redraw catches the screen up", async () => {
  const decoder = new TextDecoder();
  let screen = "";
  const child = Bun.spawn([process.execPath, "--eval", script], {
    cwd: import.meta.dir,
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
    Bun.sleepSync(STALL_MS);
    await waitFor(() => screen.includes("RESULT "), { timeoutMs: 10_000, message: "the child's result" });
    await child.exited;
    const result = JSON.parse(screen.match(/RESULT (\{.*\})/)![1]!);
    expect(result.kind).toBe("tty");
    // Blocking writes would have held the child's timer for the whole stall.
    expect(result.maxLate).toBeLessThan(STALL_MS / 3);
    expect(result.logs.filter((line: string) => line.startsWith("terminal: stopped reading"))).toHaveLength(1);
    const ends = result.logs.filter((line: string) => line.startsWith("terminal: reading again"));
    expect(ends).toHaveLength(1);
    expect(ends[0]).toEndWith(", full redraw");
    // After the stall: the queued bytes, then one full redraw (a cleared
    // screen) showing the frame that was current when it was requested,
    // then the final frame.
    const after = screen.slice(stalledAt);
    const clear = after.indexOf("\x1b[2J\x1b[H");
    expect(clear).toBeGreaterThan(-1);
    expect(after.indexOf("\x1b[2J\x1b[H", clear + 1)).toBe(-1);
    expect(after.slice(clear)).toContain(`frame=${result.redrawFrame} line=0 `);
    expect(after.slice(clear)).toContain(`FINAL frame=${result.frames} line=0 `);
  } finally {
    child.kill();
    await child.exited;
  }
}, 20_000);
