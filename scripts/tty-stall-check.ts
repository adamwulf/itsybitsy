/**
 * The renderer half of the terminal-stall check (SPEC §8.16). Run it through
 * scripts/tty-stall-check.py, which gives it a pty as its controlling
 * terminal and stops reading that pty for a while. It is not `ib watch`: it
 * draws with pi-tui's TUI through the same WatchTerminal and terminal output
 * the dashboard uses, measures how late a 1 s timer runs, and writes its
 * measurements as JSON to the file named by --results.
 *
 *   bun scripts/tty-stall-check.ts --results out.json [--mode writer|stdout]
 *     [--duration-ms 16000] [--interval-ms 100] [--lines 40]
 *
 * --mode stdout draws through process.stdout.write (the old, blocking path)
 * for comparison.
 */

import { TUI, type Component } from "@mariozechner/pi-tui";
import { openTerminalOutput, StdoutTerminalOutput, type TerminalOutput } from "../src/tui/terminal-writer";
import { WatchTerminal } from "../src/tui/watch-terminal";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1]! : fallback;
}

const resultsPath = arg("results", "");
const mode = arg("mode", "writer");
const durationMs = Number(arg("duration-ms", "16000"));
const intervalMs = Number(arg("interval-ms", "100"));
const lineCount = Number(arg("lines", "40"));
if (!resultsPath) throw new Error("--results <path> is required");
/** Written as a control write after the exit wait; tty-stall-check.py looks for it. */
const RESTORE_MARKER = "[tty-stall-check restore marker]";

const t0 = performance.now();
const elapsed = (): number => Math.round(performance.now() - t0);
const events: { t: number; event: string }[] = [];
const record = (event: string): void => { events.push({ t: elapsed(), event }); };

const output: TerminalOutput = mode === "stdout"
  ? new StdoutTerminalOutput()
  : openTerminalOutput({ log: record });
const terminal = new WatchTerminal(output);
const tui = new TUI(terminal);

let frame = 0;
let bytesRendered = 0;
output.setRedrawHandler(() => {
  record(`redraw requested at frame ${frame}`);
  tui.requestRender(true);
});

/** Every line changes every frame, so each render rewrites the whole block (about 4 KB at 100 columns). */
class Screen implements Component {
  final = false;
  render(width: number): string[] {
    const lines: string[] = [];
    for (let i = 0; i < lineCount; i++) {
      const head = this.final && i === 0 ? `FINAL frame=${frame} ` : `frame=${frame} line=${i} `;
      lines.push((head + "#".repeat(width)).slice(0, width - 1));
    }
    bytesRendered += lines.reduce((sum, line) => sum + line.length + 2, 0);
    return lines;
  }
  invalidate(): void {}
}
const screen = new Screen();
tui.addChild(screen);
tui.requestRender();

// The measurement: a 1 s timer, as peering's (src/peers/service.ts).
const ticks: { t: number; lateMs: number }[] = [];
let tickTimer: ReturnType<typeof setTimeout>;
const scheduleTick = (): void => {
  const due = performance.now() + 1000;
  tickTimer = setTimeout(() => {
    ticks.push({ t: elapsed(), lateMs: Math.round(performance.now() - due) });
    scheduleTick();
  }, 1000);
};
scheduleTick();

const renderTimer = setInterval(() => {
  frame += 1;
  tui.requestRender();
}, intervalMs);

setTimeout(() => {
  clearInterval(renderTimer);
  clearTimeout(tickTimer);
  screen.final = true;
  tui.requestRender();
  process.nextTick(() => {
    // Stands in for the restore sequences: queued like them, it must reach
    // the terminal even when the exit drain's wait runs out (then the drain
    // blocks until the reader is back). The drain is ib watch's last step
    // before exiting (installExitDrain); here it is called directly so its
    // time can go in the results.
    output.writeControl(`\r\n${RESTORE_MARKER}\r\n`);
    const flushStart = performance.now();
    output.drainForExit();
    const exitFlushMs = Math.round(performance.now() - flushStart);
    const cpu = process.cpuUsage();
    const results = {
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      mode,
      outputKind: output.kind,
      durationMs,
      intervalMs,
      frames: frame,
      bytesRendered,
      columns: terminal.columns,
      rows: terminal.rows,
      fullRedraws: tui.fullRedraws,
      exitFlushMs,
      maxLateMs: Math.max(0, ...ticks.map((tick) => tick.lateMs)),
      ticks,
      events,
    };
    Bun.write(resultsPath, JSON.stringify(results, null, 2)).then(() => process.exit(0));
  });
}, durationMs);
