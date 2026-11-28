import { describe, expect, test } from "bun:test";
import { Text, TUI } from "@mariozechner/pi-tui";
import { STALL_AFTER_MS, STALLED_RETRY_MS, type TerminalOutput } from "./terminal-writer";
import { FakeTty } from "./test-fake-tty";
import { WatchTerminal } from "./watch-terminal";

class RecordingOutput implements TerminalOutput {
  readonly kind = "tty";
  calls: string[] = [];
  writeFrame(data: string): void { this.calls.push(`frame ${JSON.stringify(data)}`); }
  writeControl(data: string): void { this.calls.push(`control ${JSON.stringify(data)}`); }
  drainForExit(): void { this.calls.push("drain"); }
  atExitDrain(fn: () => void): void { fn(); }
  setRedrawHandler(): void {}
}

/** TUI.requestRender() renders on process.nextTick; this resolves after it. */
function afterRender(): Promise<void> {
  return new Promise((resolve) => process.nextTick(resolve));
}

describe("WatchTerminal", () => {
  // start() and stop() touch process.stdin and signals; terminal-cleanup.test.ts runs them in a subprocess.
  test("screen writes are frames; the title and the Type picker's Kitty flags are control writes", () => {
    const output = new RecordingOutput();
    const terminal = new WatchTerminal(output);
    terminal.write("abc");
    terminal.moveBy(2);
    terminal.moveBy(-3);
    terminal.moveBy(0);
    terminal.hideCursor();
    terminal.showCursor();
    terminal.clearLine();
    terminal.clearFromCursor();
    terminal.clearScreen();
    terminal.setTitle("ib: agent-1");
    const control = terminal.controlView();
    control.write("\x1b[=24;2u");
    expect(control.kittyProtocolActive).toBe(false);
    expect(output.calls).toEqual([
      `frame "abc"`,
      `frame "\\u001b[2B"`,
      `frame "\\u001b[3A"`,
      `frame "\\u001b[?25l"`,
      `frame "\\u001b[?25h"`,
      `frame "\\u001b[K"`,
      `frame "\\u001b[J"`,
      `frame "\\u001b[2J\\u001b[H"`,
      `control "\\u001b]0;ib: agent-1\\u0007"`,
      `control "\\u001b[=24;2u"`,
    ]);
  });

  test("with pi-tui: a stall drops renders, then one full redraw shows the latest state", async () => {
    const tty = new FakeTty();
    const terminal = new WatchTerminal(tty.writer);
    const tui = new TUI(terminal);
    tty.writer.setRedrawHandler(() => tui.requestRender(true));
    const text = new Text("count 0");
    tui.addChild(text);
    tui.requestRender();
    await afterRender();
    expect(tty.text).toContain("count 0");
    const fullRedrawsBefore = tui.fullRedraws;

    // The reader stops. The first change is queued; once the backlog is
    // STALL_AFTER_MS old, renders are dropped.
    tty.room = 0;
    for (let i = 1; i <= 5; i++) {
      text.setText(`count ${i}`);
      tui.requestRender();
      await afterRender();
      tty.advance(STALL_AFTER_MS / 2);
    }
    expect(tty.writer.isStalled).toBe(true);
    expect(tty.text).not.toContain("count 1");

    // The reader resumes: the queued bytes drain, then the TUI redraws everything.
    tty.room = Infinity;
    const seen = tty.text.length;
    tty.advance(STALLED_RETRY_MS);
    await afterRender();
    const after = tty.text.slice(seen);
    expect(after.indexOf("count 1")).toBeGreaterThanOrEqual(0);
    // The redraw clears the screen and draws the newest text, after the stale queued change.
    const clear = after.indexOf("\x1b[2J\x1b[H");
    expect(clear).toBeGreaterThan(after.indexOf("count 1"));
    expect(after.slice(clear)).toContain("count 5");
    expect(tui.fullRedraws).toBe(fullRedrawsBefore + 1);
    expect(tty.logs).toHaveLength(2);
    expect(tty.logs[1]).toContain(", full redraw");
  });
});
