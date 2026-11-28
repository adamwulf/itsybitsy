/**
 * pi-tui's Terminal for `ib watch`: pi-tui 0.56's ProcessTerminal with every
 * write sent through a TerminalOutput (terminal-writer.ts, SPEC §8.16)
 * instead of `process.stdout.write`, which blocks the event loop when the
 * terminal stops reading.
 *
 * Input, raw mode, resize and the Kitty keyboard negotiation follow
 * ProcessTerminal (node_modules/@mariozechner/pi-tui/dist/terminal.js) step
 * for step. It is reimplemented rather than subclassed because ProcessTerminal
 * writes to process.stdout from start(), stop(), drainInput() and its private
 * Kitty handler, which TypeScript does not let a subclass override. Left out:
 * Windows VT input (ib runs on macOS and Linux) and the PI_TUI_WRITE_LOG
 * debug copy.
 *
 * Screen writes (write, cursor moves, cursor visibility, clears) are frames:
 * a stalled terminal drops them and gets one full redraw later. Mode changes,
 * the title and everything stop() writes are control writes and never
 * dropped. stop() only queues them, without blocking: the exit drain
 * (installExitDrain) delivers what is still queued as the process exits, and
 * only then restores the terminal mode, which waits for the terminal. With
 * the non-blocking output, the drain must be installed, or raw mode is never
 * restored. stop() also shows the cursor: TUI.stop()'s own showCursor() is a
 * frame write that a stall may have dropped.
 */

import { setKittyProtocolActive, StdinBuffer, type Terminal } from "@mariozechner/pi-tui";
import type { TerminalOutput } from "./terminal-writer";

export class WatchTerminal implements Terminal {
  private wasRaw = false;
  private inputHandler?: (data: string) => void;
  private resizeHandler?: () => void;
  private kittyActive = false;
  private stdinBuffer?: StdinBuffer;
  private stdinDataHandler?: (data: string) => void;

  constructor(readonly output: TerminalOutput) {}

  get kittyProtocolActive(): boolean {
    return this.kittyActive;
  }

  /**
   * This terminal with write() as a control write, for TypePickerKeyboard:
   * its writes change Kitty flags, which a full redraw does not restore, so
   * a stall must not drop them.
   */
  controlView(): Pick<Terminal, "write" | "kittyProtocolActive"> {
    const terminal = this;
    return {
      write: (data: string) => terminal.output.writeControl(data),
      get kittyProtocolActive() { return terminal.kittyActive; },
    };
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
    this.wasRaw = process.stdin.isRaw || false;
    if (process.stdin.setRawMode) process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    // Bracketed paste: the terminal wraps a paste in \x1b[200~ ... \x1b[201~.
    this.output.writeControl("\x1b[?2004h");
    process.stdout.on("resize", this.resizeHandler);
    // Dimensions may be stale after a suspend/resume (SIGWINCH is lost while stopped).
    process.kill(process.pid, "SIGWINCH");
    this.queryAndEnableKittyProtocol();
  }

  /**
   * Split batched stdin into single sequences, and turn on the Kitty keyboard
   * protocol when the terminal answers the query (the answer may arrive split
   * across stdin events, so it is matched after the buffer reassembles it).
   */
  private setupStdinBuffer(): void {
    this.stdinBuffer = new StdinBuffer({ timeout: 10 });
    const kittyResponsePattern = /^\x1b\[\?(\d+)u$/;
    this.stdinBuffer.on("data", (sequence) => {
      if (!this.kittyActive && kittyResponsePattern.test(sequence)) {
        this.kittyActive = true;
        setKittyProtocolActive(true);
        // Push flags 1|2|4: disambiguate escapes, report event types, report alternate keys.
        this.output.writeControl("\x1b[>7u");
        return;
      }
      this.inputHandler?.(sequence);
    });
    // Re-wrap paste content in bracketed-paste markers for the editors.
    this.stdinBuffer.on("paste", (content) => {
      this.inputHandler?.(`\x1b[200~${content}\x1b[201~`);
    });
    this.stdinDataHandler = (data: string) => {
      this.stdinBuffer?.process(data);
    };
  }

  private queryAndEnableKittyProtocol(): void {
    this.setupStdinBuffer();
    process.stdin.on("data", this.stdinDataHandler!);
    this.output.writeControl("\x1b[?u");
  }

  async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
    if (this.kittyActive) {
      // Pop the Kitty flags first so late key releases do not arrive as Kitty sequences.
      this.output.writeControl("\x1b[<u");
      this.kittyActive = false;
      setKittyProtocolActive(false);
    }
    const previousHandler = this.inputHandler;
    this.inputHandler = undefined;
    let lastDataTime = Date.now();
    const onData = () => { lastDataTime = Date.now(); };
    process.stdin.on("data", onData);
    const endTime = Date.now() + maxMs;
    try {
      while (true) {
        const now = Date.now();
        const timeLeft = endTime - now;
        if (timeLeft <= 0) break;
        if (now - lastDataTime >= idleMs) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, timeLeft)));
      }
    } finally {
      process.stdin.removeListener("data", onData);
      this.inputHandler = previousHandler;
    }
  }

  stop(): void {
    // Queued behind whatever is pending, never blocking here (SPEC §8.16).
    this.output.writeControl("\x1b[?2004l");
    if (this.kittyActive) {
      this.output.writeControl("\x1b[<u");
      this.kittyActive = false;
      setKittyProtocolActive(false);
    }
    this.output.writeControl("\x1b[?25h");
    if (this.stdinBuffer) {
      this.stdinBuffer.destroy();
      this.stdinBuffer = undefined;
    }
    if (this.stdinDataHandler) {
      process.stdin.removeListener("data", this.stdinDataHandler);
      this.stdinDataHandler = undefined;
    }
    this.inputHandler = undefined;
    if (this.resizeHandler) {
      process.stdout.removeListener("resize", this.resizeHandler);
      this.resizeHandler = undefined;
    }
    // Pause stdin so buffered input (a Ctrl+D) is not read after raw mode is off.
    process.stdin.pause();
    // setRawMode is tcsetattr with TCSADRAIN: it waits until the terminal
    // has read what is queued, and blocked 3 s on a full pty (measured). So
    // it is a step of the exit drain, after the restores are written, not
    // of the shutdown (SPEC §8.16). Until then the terminal stays raw, and
    // a Ctrl-C during the shutdown is input, not SIGINT.
    const wasRaw = this.wasRaw;
    this.output.atExitDrain(() => {
      if (process.stdin.setRawMode) process.stdin.setRawMode(wasRaw);
    });
  }

  write(data: string): void {
    this.output.writeFrame(data);
  }

  get columns(): number {
    return process.stdout.columns || 80;
  }

  get rows(): number {
    return process.stdout.rows || 24;
  }

  moveBy(lines: number): void {
    if (lines > 0) this.output.writeFrame(`\x1b[${lines}B`);
    else if (lines < 0) this.output.writeFrame(`\x1b[${-lines}A`);
  }

  hideCursor(): void {
    this.output.writeFrame("\x1b[?25l");
  }

  showCursor(): void {
    this.output.writeFrame("\x1b[?25h");
  }

  clearLine(): void {
    this.output.writeFrame("\x1b[K");
  }

  clearFromCursor(): void {
    this.output.writeFrame("\x1b[J");
  }

  clearScreen(): void {
    this.output.writeFrame("\x1b[2J\x1b[H");
  }

  setTitle(title: string): void {
    this.output.writeControl(`\x1b]0;${title}\x07`);
  }
}
