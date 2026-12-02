/**
 * NotesEditorComponent — multi-line notes editor for the Info panel.
 *
 * Reuses TextBuffer for editing (Enter = newline, Backspace, Alt+Backspace,
 * paste). Renders wrapped lines with append-only cursor at the end, scrolling
 * when content exceeds visibleLines. No [Send] button — saves are blur-driven
 * by the dashboard.
 */

import { truncateToWidth, matchesKey, Key } from "@mariozechner/pi-tui";
import type { Component } from "@mariozechner/pi-tui";
import { RESET, DIM } from "./colors";
import { wrapTextareaLines } from "./wrap";
import { TextBuffer } from "./text-buffer";

/** Default maximum number of visible content lines before scrolling. */
const DEFAULT_VISIBLE_LINES = 5;

export class NotesEditorComponent implements Component {
  private buffer = new TextBuffer();
  /** Whether the editor is the focused sub-field (drives cursor visibility/styling). */
  active = false;
  /** Maximum visible content lines before vertical scrolling kicks in. */
  visibleLines = DEFAULT_VISIBLE_LINES;
  /** Optional callback fired when the buffer changes asynchronously (e.g. paste). */
  onAsyncRender?: () => void;

  invalidate(): void {}

  /** Replace the buffer's contents. Used when switching repos or reverting on Escape. */
  setText(text: string): void {
    this.buffer = new TextBuffer(text === "" ? [""] : text.split("\n"));
  }

  /** Get the current text content. */
  getText(): string {
    return this.buffer.getText();
  }

  /**
   * Handle keyboard input. Returns true if consumed.
   * Tab and Escape are NOT consumed — the dashboard handles blur/cancel.
   */
  handleInput(data: string): boolean {
    // Don't swallow Tab / Shift-Tab — dashboard owns sub-field cycling.
    if (data === "\t" || matchesKey(data, Key.tab)) return false;
    if (data === "\x1b[Z" || matchesKey(data, Key.shift("tab"))) return false;
    // Don't swallow Escape — dashboard handles revert.
    if (matchesKey(data, Key.escape) || data === "\x1b") return false;

    return this.buffer.handleInput(data, this.onAsyncRender);
  }

  /** Number of rendered lines for the current text and width. Caller pads/clips. */
  getHeight(width: number): number {
    return Math.min(this.wrappedRows(width).length, this.visibleLines);
  }

  render(width: number): string[] {
    const rows = this.wrappedRows(width);
    const offset = Math.max(0, rows.length - this.visibleLines);
    return rows.slice(offset).map((text, i) => {
      if (!this.active && rows.length === 1 && text === "") {
        return truncateToWidth(`│ ${DIM}(no notes)${RESET}`, width, "");
      }
      const cursor = this.active && offset + i === rows.length - 1 ? "█" : "";
      return truncateToWidth("│ " + text + cursor, width, "");
    });
  }

  private wrappedRows(width: number): string[] {
    // Two prefix columns and one for the cursor, even when the last word fits exactly.
    return wrapTextareaLines(this.buffer.getLines(), width - 3);
  }
}
