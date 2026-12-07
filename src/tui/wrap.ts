/**
 * ANSI-aware line wrapping for terminal output.
 * Wraps long lines at a given visible width, preserving ANSI escape codes.
 *
 * The word wrap is written as resumable steps (src/cooperative.ts) so that a
 * snapshot of a large capture can wrap it while sharing the event loop
 * (`wordWrapLinesSteps`, SPEC §20.4 "Remote snapshots"). Every synchronous
 * function here runs those same steps to their end at once, with a meter that
 * never yields, so its result is what it always was.
 */

import { visibleWidth, truncateToWidth } from "@mariozechner/pi-tui";
import { stripAnsi, isCodexStatusLine, findAgyInputBox } from "../parse-state";
import { balanceLinkRowsSteps, closeOsc8 } from "../hyperlinks";
import { NEVER_YIELD, ROW_UNITS, runSteps, STEP_UNITS, type Steps, type WorkMeter } from "../cooperative";
import { RESET } from "./colors";

/**
 * A "separator" line is a full-width visual divider, not prose — Claude's
 * input-box separators and codex's content dividers between output blocks. At
 * the pinned tmux width these are single ~1000-col logical lines, and
 * word-wrapping one would explode it into ~N/width full-width separator rows that
 * swallow the pane. Truncating a divider to the pane width is semantically
 * correct at any width, so the word-wrap path special-cases them (see
 * wordWrapSingleLine).
 *
 * Three shapes qualify:
 *
 *  1. A bare rule — the entire visible content is a run of light (`─`) or heavy
 *     (`━`) box-drawing chars. Codex uses the heavy form for table header rules.
 *  2. A segmented heavy rule — heavy runs separated by the two spaces Codex
 *     uses between table columns (`━━━━  ━━━━━`).
 *  3. A titled light rule — a run of ─ on each side with a short inline label
 *     between them (`─ Worked for 3m 50s ────…`). Codex emits these after each
 *     turn. Because the middle breaks the pure run, the bare-rule test alone
 *     lets the line fall through to word-wrapping and it explodes into many rows
 *     at narrow display widths.
 *
 * Heavy rules deliberately accept only runs and two-space column gaps; unlike
 * the light rule, they do not accept inline labels. That keeps heavy-bar prose
 * visible instead of misclassifying and truncating it.
 */
function isSeparatorLine(line: string): boolean {
  const stripped = stripAnsi(line).trim();
  if (stripped.length === 0) return false;
  // Bare light or heavy rule.
  if (/^─+$/.test(stripped) || /^━+$/.test(stripped)) return true;
  // Heavy table-header rule: one run per column, separated by two spaces.
  if (/^━+(?: {2}━+)+$/.test(stripped)) return true;
  // Titled light rule: ─-run … short label … ─-run.
  return (
    stripped.startsWith("─") &&
    stripped.endsWith("─") &&
    /─{4,}/.test(stripped)
  );
}

/**
 * A box-chrome line is one physical edge of a box-drawing frame: the bordered
 * welcome box Claude prints at session start (`╭─── Claude Code … ───╮`, `│ … │`
 * rows, `╰───…───╯`) and the table frames it renders for markdown tables
 * (`┌──┬──┐`, `├──┼──┤`, `│ … │`, `└──┴──┘`). Like the ─ separators above,
 * these are single ~pinned-width logical lines that word-wrap would explode
 * into many garbled rows. Unlike a bare rule, they carry a closing border char
 * that plain truncation would cut off — so the wrap path clips them to the pane
 * width and re-attaches that closing char, keeping the frame's right edge
 * straight at the pane edge (a horizontal viewport onto the box).
 *
 * Returns the border char to re-attach (counted inside the width and preceded by
 * a reset so styling can't leak into it), or null when the line is not box chrome.
 *
 * Two shapes qualify:
 *
 *  1. A border rule — opens with a corner/tee (╭ ╰ ┌ └ ├), closes with one
 *     (╮ ╯ ┐ ┘ ┤), and carries a 4+ run of ─ (same structural signal as the
 *     titled-rule test above; prose never opens AND closes with box-drawing
 *     chars while also carrying a 4+ ─ run).
 *  2. A content row — opens and closes with │. Prose essentially never starts
 *     and ends with │; boxes and tables always do.
 */
function boxClipSuffix(line: string): string | null {
  const stripped = stripAnsi(line).trim();
  if (stripped.length < 2) return null;
  const first = stripped[0]!;
  const last = stripped[stripped.length - 1]!;
  if ("╭╰┌└├".includes(first) && "╮╯┐┘┤".includes(last) && /─{4,}/.test(stripped)) {
    return last;
  }
  if (first === "│" && last === "│") return "│";
  return null;
}

/**
 * Check if a byte is a CSI sequence terminator (0x40-0x7E per ECMA-48).
 * This includes letters (A-Z, a-z) and symbols like @, [, \, ], ^, _, `, {, |, }, ~.
 */
function isCsiTerminator(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

/**
 * Text at least this long is measured and cut by {@link widthUpTo} and
 * {@link truncateToWidthUpTo} reading only its first columns; shorter text by
 * pi-tui's own functions, with their cache.
 */
const LONG_TEXT = 4096;

/**
 * `Math.min(visibleWidth(text), cap + 1)`: the width while it is at most
 * `cap`, read only until it passes `cap`, so a long line costs what its first
 * columns cost, not a whole-line measure (pi-tui takes over a second for one
 * 8 MiB line of non-ASCII text). pi-tui's `visibleWidth` is a printable ASCII
 * string's length, and otherwise the sum of its graphemes' widths once tabs
 * are three spaces and escape sequences are gone; a grapheme that starts with
 * a printable ASCII character is at least one column. Short text, and text
 * with an escape sequence, is measured by `visibleWidth` itself.
 */
export function widthUpTo(text: string, cap: number): number {
  if (text.length < LONG_TEXT) return Math.min(visibleWidth(text), cap + 1);
  let ascii = 0;
  while (ascii <= cap && ascii < text.length) {
    const code = text.charCodeAt(ascii);
    if (code < 0x20 || code > 0x7e) break;
    ascii++;
  }
  // Its first cap + 1 characters are printable ASCII, each a grapheme of its own.
  if (ascii > cap) return cap + 1;
  if (text.includes("\x1b")) return Math.min(visibleWidth(text), cap + 1);
  const clean = text.includes("\t") ? text.replace(/\t/g, "   ") : text;
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(clean)) {
    width += visibleWidth(segment);
    if (width > cap) return cap + 1;
  }
  return width;
}

/**
 * `truncateToWidth(text, maxWidth, "")`, reading only as far as fits: for long
 * text with no escape sequence, its graphemes while they fit, then `\x1b[0m`,
 * as pi-tui builds it; text that fits is returned as it is. Short text, and
 * text with an escape sequence, is cut by `truncateToWidth` itself.
 */
export function truncateToWidthUpTo(text: string, maxWidth: number): string {
  if (text.length < LONG_TEXT || text.includes("\x1b")) return truncateToWidth(text, maxWidth, "");
  if (widthUpTo(text, maxWidth) <= maxWidth) return text;
  if (maxWidth <= 0) return "";
  let end = 0;
  let width = 0;
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    const segmentWidth = visibleWidth(segment);
    if (width + segmentWidth > maxWidth) break;
    width += segmentWidth;
    end = index + segment.length;
  }
  return `${text.slice(0, end)}\x1b[0m`;
}

/**
 * Wrap a single line to the given width, preserving ANSI codes.
 * Handles wide characters (CJK, emoji) by measuring each character's
 * visible width rather than assuming width 1.
 * Returns an array of wrapped line segments.
 */
export function wrapSingleLine(line: string, width: number): string[] {
  return runSteps(wrapSingleLineSteps(line, width, NEVER_YIELD));
}

/** {@link wrapSingleLine} as resumable steps, reporting its work to `meter` (src/cooperative.ts). */
function* wrapSingleLineSteps(line: string, width: number, meter: WorkMeter): Steps<string[]> {
  if (width <= 0) return [line];
  if (widthUpTo(line, width) <= width) return [line];
  if (meter.spend(width)) yield;

  const chunks: string[] = [];
  let current = "";
  let visWidth = 0;

  // Measure whole graphemes so a variation selector or joiner stays with its
  // emoji: the line's grapheme segments, gathered one step at a time.
  const segments: string[] = [];
  let units = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(line)) {
    segments.push(segment);
    if (++units >= STEP_UNITS) {
      units = 0;
      if (meter.spend(STEP_UNITS)) yield;
    }
  }
  let i = 0;

  while (i < segments.length) {
    if (++units >= STEP_UNITS) {
      units = 0;
      if (meter.spend(STEP_UNITS)) yield;
    }
    // Check for ANSI escape sequence: ESC [ ... terminator
    // ANSI sequences are pure ASCII, so each byte is a separate segment.
    if (segments[i] === "\x1b" && i + 1 < segments.length && segments[i + 1] === "[") {
      let j = i + 2;
      while (j < segments.length && !isCsiTerminator(segments[j]!.codePointAt(0)!)) {
        j++;
      }
      if (j < segments.length) j++; // include terminating byte
      current += segments.slice(i, j).join("");
      i = j;
      continue;
    }

    // OSC sequence (hyperlinks): ESC ] ... BEL or ESC ] ... ESC \. Zero width and
    // never split. An unterminated one falls through and is measured as text,
    // which is how visibleWidth treats it too.
    if (segments[i] === "\x1b" && segments[i + 1] === "]") {
      let j = i + 2;
      while (j < segments.length && segments[j] !== "\x07" && !(segments[j] === "\x1b" && segments[j + 1] === "\\")) {
        j++;
      }
      if (j < segments.length) {
        j += segments[j] === "\x07" ? 1 : 2;
        current += segments.slice(i, j).join("");
        i = j;
        continue;
      }
    }

    // Measure the visible width of this grapheme
    const char = segments[i]!;
    const charWidth = visibleWidth(char);

    // Check if adding this character would exceed the width
    if (visWidth + charWidth > width) {
      chunks.push(current);
      current = "";
      visWidth = 0;
    }

    current += char;
    visWidth += charWidth;
    i++;
  }

  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Wrap all lines in a multi-line string to the given width.
 * Splits on newlines first, then wraps each line individually.
 */
export function wrapLines(text: string, width: number): string[] {
  const result: string[] = [];
  for (const line of text.split("\n")) {
    result.push(...wrapSingleLine(line, width));
  }
  return result;
}

/** Soft-wrap editable text, keeping indentation and the spaces up to the cursor. */
function wrapDraftLine(line: string, width: number): string[] {
  if (widthUpTo(line, width) <= width) return [line];

  const rows: string[] = [];
  let row = "";
  let rowWidth = 0;
  let gap = "";
  // Unicode whitespace and zero-width space allow breaks, except the three
  // nonbreaking space characters. Captured gaps alternate with words.
  const tokens = line.split(/([[\p{White_Space}\u200b]--[\u00a0\u2007\u202f]]+)/v);
  for (const [i, token] of tokens.entries()) {
    if (!token) continue;
    if (i % 2 === 1 && tokens[i - 1] && tokens[i + 1]) {
      // An inter-word gap is displayed only if both words fit on this row.
      gap = token;
      continue;
    }
    const tokenWidth = widthUpTo(token, width);
    const nextWidth = rowWidth + visibleWidth(gap) + tokenWidth;
    if (gap && nextWidth > width) {
      rows.push(row);
      row = token;
      rowWidth = tokenWidth;
    } else {
      row += gap + token;
      rowWidth = nextWidth;
    }
    gap = "";
    if (rowWidth > width) {
      // An indented first word shares the first row with its indentation.
      const parts = wrapSingleLine(row, width);
      row = parts.pop()!;
      rowWidth = visibleWidth(row);
      for (const part of parts) rows.push(part);
    }
  }
  rows.push(row);
  return rows;
}

/** Physical rows for a multi-line editor at the available text width. */
export function wrapTextareaLines(lines: string[], width: number): string[] {
  return lines.flatMap(line => wrapDraftLine(line, Math.max(1, width)));
}

/**
 * Word-wrap a single line to the given width, breaking at spaces when possible.
 * Falls back to character-level wrapping for words longer than width.
 * ANSI-aware: escape sequences don't count toward visible width.
 */
export function wordWrapSingleLine(line: string, width: number): string[] {
  return runSteps(wordWrapSingleLineSteps(line, width, NEVER_YIELD));
}

/** {@link wordWrapSingleLine} as resumable steps, reporting its work to `meter` (src/cooperative.ts). */
function* wordWrapSingleLineSteps(line: string, width: number, meter: WorkMeter): Steps<string[]> {
  if (width <= 0) return [line];
  if (widthUpTo(line, width) <= width) return [line];

  // A full-width ─ separator/divider is a visual element, not prose — truncate
  // it to the pane width (one row) instead of word-wrapping it into many rows.
  // This one rule collapses every over-width separator on every display surface:
  // untrimmed system/repo coordinator panes, the center agent pane's native
  // chrome, and codex's content dividers inside the (trimmed) main transcript.
  if (isSeparatorLine(line)) return [closeOsc8(truncateToWidthUpTo(line, width))];

  // A box-drawing frame line (welcome box border/row, table border/row) is
  // likewise a visual element — clip it to the pane width and re-attach its
  // closing border char so the frame's right edge stays straight. Content past
  // the pane edge is clipped, exactly like a narrow terminal viewport.
  const borderSuffix = boxClipSuffix(line);
  if (borderSuffix !== null) {
    // A link cut here closes before the border, so the border isn't clickable.
    return [closeOsc8(truncateToWidthUpTo(line, width - visibleWidth(borderSuffix))) + borderSuffix];
  }
  if (meter.spend(line.length)) yield;

  const chunks: string[] = [];
  // Split into tokens: sequences of non-space chars and individual spaces.
  // A run of non-space chars is the line's slice between two spaces, not a
  // string built a char at a time, which for one long token is millions of
  // rope nodes and a long flatten on first use.
  const tokens: string[] = [];
  let tokenStart = 0;
  let index = 0;
  let units = 0;
  for (const ch of line) {
    if (++units >= STEP_UNITS) {
      units = 0;
      if (meter.spend(STEP_UNITS)) yield;
    }
    if (ch === " ") {
      if (index > tokenStart) tokens.push(line.slice(tokenStart, index));
      tokens.push(" ");
      tokenStart = index + 1;
    }
    index += ch.length;
  }
  if (index > tokenStart) tokens.push(line.slice(tokenStart, index));

  let lineStr = "";
  let lineWidth = 0;

  for (const token of tokens) {
    units += token.length;
    if (units >= STEP_UNITS) {
      if (meter.spend(units)) yield;
      units = 0;
    }
    // Its width while it fits, else width + 1: every test below then reads
    // as the exact width would, and a token wider than the line is hard-wrapped.
    const tokenW = widthUpTo(token, width);

    // Skip spaces at the start of a CONTINUATION line (after a wrap point).
    // On the FIRST physical row (chunks.length === 0) we do NOT skip leading
    // spaces, so row 1 preserves its original leading indent WHEN the indent
    // plus the first word fit the width. (Dropping the indent would strip the
    // left margin off indented code and Claude's "  ⎿ " tool-result lines — the
    // panes this reflow set out to fix; those short-prefix lines always fit.)
    // This is not an absolute guarantee: if the indent plus a first token wider
    // than the width overflows row 1, that token still hard-wraps from the left
    // (below) and the indent is not carried onto its wrapped rows — the same
    // behavior as the pre-reflow code. An all-spaces line, or an indent >= width,
    // falls out the same way.
    if (token === " " && lineWidth === 0 && chunks.length > 0) continue;

    // If adding this token would exceed width
    if (lineWidth + tokenW > width) {
      // If this is a space, just skip it (acts as the break point)
      if (token === " ") {
        if (lineStr) { chunks.push(lineStr.trimEnd()); lineStr = ""; lineWidth = 0; }
        continue;
      }
      // Flush current line if it has content
      if (lineStr) { chunks.push(lineStr.trimEnd()); lineStr = ""; lineWidth = 0; }
      // If the word itself is wider than width, hard-wrap it
      if (tokenW > width) {
        const hardWrapped = yield* wrapSingleLineSteps(token, width, meter);
        for (let i = 0; i < hardWrapped.length - 1; i++) {
          chunks.push(hardWrapped[i]!);
          if (++units >= STEP_UNITS) {
            units = 0;
            if (meter.spend(STEP_UNITS)) yield;
          }
        }
        lineStr = hardWrapped[hardWrapped.length - 1]!;
        lineWidth = visibleWidth(lineStr);
        continue;
      }
    }

    lineStr += token;
    lineWidth += tokenW;
  }
  if (lineStr || chunks.length === 0) chunks.push(lineStr.trimEnd());
  // Balanced per logical line, so no row can carry a style or a link past its own line.
  return yield* balanceLinkRowsSteps(yield* balanceStyleRowsSteps(chunks, meter), meter);
}

/** An SGR sequence (CSI parameters ending in `m`); group 1 is its parameters. */
const SGR_SEQUENCE = /\x1b\[([0-9;:]*)m/g;

/**
 * Make each wrapped row a self-contained run of styles. A style still set at
 * the end of a row is reset there and set again at the start of the next, so
 * a colored span that wraps keeps its color on every row and can't spill into
 * the column drawn to the right of the pane. An empty row is left empty.
 */
export function balanceStyleRows(rows: string[]): string[] {
  return runSteps(balanceStyleRowsSteps(rows, NEVER_YIELD));
}

/** {@link balanceStyleRows} as resumable steps, reporting each row to `meter` (src/cooperative.ts). */
export function* balanceStyleRowsSteps(rows: string[], meter: WorkMeter): Steps<string[]> {
  // The sequences set since the last reset, replayed in order to restore them.
  let open: string[] = [];
  const balanced: string[] = [];
  for (const row of rows) {
    if (row === "") {
      balanced.push(row);
      continue;
    }
    const prefix = open.join("");
    if (row.includes("\x1b[")) {
      for (const match of row.matchAll(SGR_SEQUENCE)) {
        const params = match[1]!;
        if (params === "" || params === "0") open = [];
        else if (params.startsWith("0;")) open = [match[0]];
        else open.push(match[0]);
      }
    }
    balanced.push(prefix + row + (open.length > 0 ? RESET : ""));
    if (meter.spend(row.length + ROW_UNITS)) yield;
  }
  return balanced;
}

// ── Table reflow ──────────────────────────────────────────────────────────────
//
// Claude Code renders markdown tables as box-drawing frames sized to their
// content — at the pinned tmux width nothing forces cell wrapping, so a table
// with long cells becomes a set of ~pinned-width logical lines. The clip rule
// above keeps such a table readable (straight right edge) but hides everything
// past the pane edge. Reflow does better: it re-lays the table out at the pane
// width — shrinking the widest columns and word-wrapping their cell text into
// multi-row cells — so all cell content stays visible.
//
// Reflow only runs when the table overflows the pane; a fitting table passes
// through byte-identical (colors and all). A reflowed table is re-rendered from
// ANSI-stripped cell text — acceptable, since the alternative is a clipped or
// exploded frame. Malformed blocks (a │ inside cell text, mismatched column
// counts) bail out to the per-line clip rule.

const TABLE_TOP_RE = /^┌[─┬]+┐$/;
const TABLE_MID_RE = /^├[─┼]+┤$/;
const TABLE_BOT_RE = /^└[─┴]+┘$/;

/** Narrowest a shrunken column's text area may get before reflow gives up. */
const MIN_CELL_WIDTH = 3;

function strippedTrimmed(line: string): string {
  return stripAnsi(line).trim();
}

/**
 * If lines[start] opens a table frame (┌──┬──┐), scan forward for the matching
 * bottom rule. Every line between them must be a row (│…│) or an inner rule
 * (├──┼──┤), and at least one row must be present. Returns the bottom-rule
 * index, or -1 when the block is not a well-formed table.
 */
export function matchTableBlockEnd(lines: string[], start: number): number {
  return runSteps(matchTableBlockEndSteps(lines, start, NEVER_YIELD));
}

function* matchTableBlockEndSteps(lines: string[], start: number, meter: WorkMeter): Steps<number> {
  if (!TABLE_TOP_RE.test(strippedTrimmed(lines[start]!))) return -1;
  let sawRow = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (meter.spend(lines[i]!.length + ROW_UNITS)) yield;
    const s = strippedTrimmed(lines[i]!);
    if (TABLE_BOT_RE.test(s)) return sawRow ? i : -1;
    if (TABLE_MID_RE.test(s)) continue;
    if (s.length >= 2 && s.startsWith("│") && s.endsWith("│")) {
      sawRow = true;
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * Distribute `avail` columns of text width across `natural` column widths.
 * Columns already narrower than a fair share keep their natural width; the
 * remaining (wide) columns split what's left evenly. Returns null when the
 * split would drive a shrunken column below MIN_CELL_WIDTH.
 */
function shrinkColumnWidths(
  natural: number[],
  avail: number,
  minimum = MIN_CELL_WIDTH,
): number[] | null {
  const n = natural.length;
  const widths: number[] = new Array(n).fill(0);
  const fixed: boolean[] = new Array(n).fill(false);
  let remaining = avail;
  let flexible = n;
  // Iteratively fix columns whose natural width fits under the current fair
  // share — each fix frees width, which can let further columns fit whole.
  let changed = true;
  while (changed && flexible > 0) {
    changed = false;
    const share = Math.floor(remaining / flexible);
    for (let i = 0; i < n; i++) {
      if (!fixed[i] && natural[i]! <= share) {
        widths[i] = natural[i]!;
        fixed[i] = true;
        remaining -= natural[i]!;
        flexible--;
        changed = true;
      }
    }
  }
  if (flexible > 0) {
    const share = Math.floor(remaining / flexible);
    if (share < minimum) return null;
    let extra = remaining - share * flexible;
    for (let i = 0; i < n; i++) {
      if (!fixed[i]) {
        widths[i] = share + (extra > 0 ? 1 : 0);
        if (extra > 0) extra--;
      }
    }
  }
  return widths;
}

/**
 * Re-lay a table block out at the pane width. `lines` spans the top rule
 * through the bottom rule inclusive. Returns the re-rendered physical rows, or
 * null when the block can't be parsed confidently or the pane is too narrow —
 * callers then fall back to per-line wrapping (whose clip rule keeps the frame
 * one row per line).
 */
export function reflowTable(lines: string[], width: number): string[] | null {
  return runSteps(reflowTableSteps(lines, width, NEVER_YIELD));
}

function* reflowTableSteps(lines: string[], width: number, meter: WorkMeter): Steps<string[] | null> {
  const top = strippedTrimmed(lines[0]!);
  // Column count from the top rule's ┬ positions.
  const ncols = top.slice(1, -1).split("┬").length;

  // Preserve the frame's left indent (Claude indents tables two spaces).
  const indent = /^[ \t]*/.exec(stripAnsi(lines[0]!))![0];

  // Parse into rule / cells-group entries. Adjacent │…│ lines group together:
  // when a table's NATURAL width exceeds the pinned tmux width, Claude Code
  // wraps cell text itself, so one logical row spans several adjacent physical
  // lines with rules only between logical rows. What a group means is decided
  // after the parse (below).
  type Group = { kind: "rule" } | { kind: "cells"; fragments: string[][] };
  const groups: Group[] = [];
  let innerRules = 0;
  for (const line of lines.slice(1, -1)) {
    if (meter.spend(line.length + ROW_UNITS)) yield;
    const s = strippedTrimmed(line);
    if (TABLE_MID_RE.test(s)) {
      if (s.slice(1, -1).split("┼").length !== ncols) return null;
      groups.push({ kind: "rule" });
      innerRules++;
      continue;
    }
    // Split the row into cells on │. A mismatched count means a │ inside cell
    // text or a misaligned frame — bail rather than re-render wrong data.
    const parts = s.slice(1, -1).split("│");
    if (parts.length !== ncols) return null;
    const cells = parts.map((c) => c.trim());
    const last = groups[groups.length - 1];
    if (last && last.kind === "cells") last.fragments.push(cells);
    else groups.push({ kind: "cells", fragments: [cells] });
  }

  // Decide what an adjacent-line group means. With rules between every logical
  // row (Claude Code's own table style — ≥2 inner rules), adjacent lines are
  // wrap FRAGMENTS of one logical row: merge them column-wise (space-joined)
  // so each cell re-wraps as one flowing text. With a single inner rule
  // (console.table style: one rule after the header, all body rows adjacent),
  // adjacent lines are DISTINCT data rows — merging would fuse them, so they
  // stay separate. A one-logical-row Claude table that wrapped has the same
  // shape as the latter and also stays unmerged: its fragments still render
  // adjacently and aligned, just without re-flowing text across the fragment
  // boundary. (The space join can split a token Claude hard-broke mid-word at
  // the pinned width — harmless next to the alternative of gluing two words
  // together.)
  const mergeFragments = innerRules >= 2;
  type Row = { kind: "rule" } | { kind: "cells"; cells: string[] };
  const rows: Row[] = [];
  for (const group of groups) {
    if (group.kind === "rule") {
      rows.push({ kind: "rule" });
      continue;
    }
    if (meter.spend(group.fragments.length * ncols + ROW_UNITS)) yield;
    if (mergeFragments && group.fragments.length > 1) {
      const cells = group.fragments[0]!.map((_, i) =>
        group.fragments
          .map((f) => f[i]!)
          .filter((c) => c.length > 0)
          .join(" "),
      );
      rows.push({ kind: "cells", cells });
    } else {
      for (const cells of group.fragments) rows.push({ kind: "cells", cells });
    }
  }
  const bottom = strippedTrimmed(lines[lines.length - 1]!);
  if (bottom.slice(1, -1).split("┴").length !== ncols) return null;

  // Frame overhead: indent + ncols+1 border chars + a space of padding on each
  // side of every cell.
  const overhead = indent.length + (ncols + 1) + 2 * ncols;
  const avail = width - overhead;

  // Natural width per column = widest trimmed cell text in that column. A
  // width past `avail` is read as avail + 1: it is only ever compared with
  // shares of `avail`, so the result is the one its exact width gives.
  const natural: number[] = new Array(ncols).fill(1);
  for (const row of rows) {
    if (row.kind !== "cells") continue;
    let units = ROW_UNITS;
    for (let i = 0; i < ncols; i++) {
      natural[i] = Math.max(natural[i]!, widthUpTo(row.cells[i]!, avail));
      units += row.cells[i]!.length;
    }
    if (meter.spend(units)) yield;
  }

  if (avail < ncols * MIN_CELL_WIDTH) return null;

  const widths =
    natural.reduce((a, b) => a + b, 0) <= avail ? natural : shrinkColumnWidths(natural, avail);
  if (!widths) return null;

  const rule = (left: string, mid: string, right: string): string =>
    indent + left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right;

  const out: string[] = [];
  out.push(rule("┌", "┬", "┐"));
  for (const row of rows) {
    if (row.kind === "rule") {
      out.push(rule("├", "┼", "┤"));
      continue;
    }
    // Word-wrap each cell to its column width; the row's height is its tallest
    // cell, and shorter cells pad with blank rows.
    const cellLines: string[][] = [];
    for (let i = 0; i < row.cells.length; i++) {
      const c = row.cells[i]!;
      cellLines.push(c === "" ? [""] : yield* wordWrapSingleLineSteps(c, widths[i]!, meter));
    }
    const height = Math.max(...cellLines.map((ls) => ls.length));
    for (let r = 0; r < height; r++) {
      let line = indent + "│";
      for (let i = 0; i < ncols; i++) {
        const txt = cellLines[i]![r] ?? "";
        line += " " + txt + " ".repeat(Math.max(0, widths[i]! - visibleWidth(txt))) + " │";
      }
      out.push(line);
      if (meter.spend(line.length + ROW_UNITS)) yield;
    }
  }
  out.push(rule("└", "┴", "┘"));
  return out;
}

// ── Borderless Codex table reflow ───────────────────────────────────────────
//
// Codex renders markdown tables without an outer frame. Each column is marked
// by a heavy header-rule segment and logical body rows are separated by matching
// light-rule segments:
//
//    Header A      Header B
//   ━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━
//    short         long cell text
//   ───────────  ─────────────────
//
// At the pinned tmux width, those rows are much wider than a dashboard pane.
// Treating a row as prose moves wrapped text back to column zero. The helpers
// below recover the column geometry from the rule, then reuse the same fair
// width allocation as framed tables so every cell wraps within its own column.

interface BorderlessRuleLayout {
  indent: string;
  indentWidth: number;
  widths: number[];
  starts: number[];
  totalWidth: number;
}

interface BorderlessTableBlock {
  end: number;
  layout: BorderlessRuleLayout;
  rows: string[][];
  dividerBefore: boolean[];
  alignments: CellAlignment[];
}

type CellAlignment = "left" | "center" | "right";

interface ParsedBorderlessRow {
  cells: string[];
  alignmentHints: Array<CellAlignment | null>;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MIN_BORDERLESS_CELL_WIDTH = 2;

function parseBorderlessRule(line: string, ruleChar: "━" | "─"): BorderlessRuleLayout | null {
  const plain = stripAnsi(line);
  const indent = /^ */.exec(plain)![0];
  const body = plain.slice(indent.length).trimEnd();
  const segments = body.split("  ");
  if (
    segments.length < 2 ||
    segments.some((segment) => segment.length < 3 || Array.from(segment).some((c) => c !== ruleChar))
  ) {
    return null;
  }

  const indentWidth = visibleWidth(indent);
  const widths = segments.map((segment) => visibleWidth(segment));
  const starts: number[] = [];
  let column = indentWidth;
  for (const segmentWidth of widths) {
    starts.push(column);
    column += segmentWidth + 2;
  }
  return {
    indent,
    indentWidth,
    widths,
    starts,
    totalWidth: column - 2,
  };
}

function sameBorderlessLayout(
  left: BorderlessRuleLayout,
  right: BorderlessRuleLayout,
): boolean {
  return (
    left.indent === right.indent &&
    left.widths.length === right.widths.length &&
    left.widths.every((width, i) => width === right.widths[i])
  );
}

/**
 * Resolve terminal-column boundaries to UTF-16 string indices in one
 * grapheme-aware pass. Returns null when a requested table boundary cuts
 * through a grapheme cluster, which means the line cannot match the rule's
 * column geometry safely.
 */
function visibleBoundaryIndices(text: string, boundaries: number[]): Map<number, number> | null {
  const pending = [...new Set(boundaries)].sort((a, b) => a - b);
  const indices = new Map<number, number>();
  let boundaryIndex = 0;
  let column = 0;
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    while (boundaryIndex < pending.length && pending[boundaryIndex]! <= column) {
      if (pending[boundaryIndex]! < column) return null;
      indices.set(pending[boundaryIndex]!, part.index);
      boundaryIndex++;
    }
    const nextColumn = column + visibleWidth(part.segment);
    if (
      boundaryIndex < pending.length &&
      pending[boundaryIndex]! > column &&
      pending[boundaryIndex]! < nextColumn
    ) {
      return null;
    }
    column = nextColumn;
  }
  while (boundaryIndex < pending.length) {
    if (pending[boundaryIndex]! < column) return null;
    indices.set(pending[boundaryIndex]!, text.length);
    boundaryIndex++;
  }
  return indices;
}

function inferCellAlignment(rawCell: string): CellAlignment | null {
  if (rawCell.trim().length === 0) return null;
  const leading = rawCell.length - rawCell.trimStart().length;
  const trailing = rawCell.length - rawCell.trimEnd().length;
  if (leading === 0 && trailing === 0) return null;
  if (leading > trailing) return "right";
  if (leading > 0 && trailing > 0 && Math.abs(leading - trailing) <= 1) return "center";
  return "left";
}

function parseBorderlessCells(
  line: string,
  layout: BorderlessRuleLayout,
): ParsedBorderlessRow | null {
  const plain = stripAnsi(line);
  const boundaries = [0, layout.indentWidth, layout.totalWidth, visibleWidth(plain)];
  for (let i = 0; i < layout.widths.length; i++) {
    const start = layout.starts[i]!;
    const segmentWidth = layout.widths[i]!;
    boundaries.push(start, start + 1, start + segmentWidth - 1, start + segmentWidth);
    if (i + 1 < layout.widths.length) boundaries.push(layout.starts[i + 1]!);
  }
  const indices = visibleBoundaryIndices(plain, boundaries);
  if (!indices) return null;
  const slice = (start: number, end: number) =>
    plain.slice(indices.get(start)!, indices.get(end)!);

  const leading = slice(0, layout.indentWidth);
  const outside = slice(layout.totalWidth, visibleWidth(plain));
  if (leading.trim().length > 0 || outside.trim().length > 0) return null;

  const cells: string[] = [];
  const alignmentHints: Array<CellAlignment | null> = [];
  for (let i = 0; i < layout.widths.length; i++) {
    const start = layout.starts[i]!;
    const segmentWidth = layout.widths[i]!;
    const leftPad = slice(start, start + 1);
    const rightPad = slice(start + segmentWidth - 1, start + segmentWidth);
    const gap =
      i + 1 < layout.widths.length
        ? slice(start + segmentWidth, layout.starts[i + 1]!)
        : "";
    if (leftPad.trim().length > 0 || rightPad.trim().length > 0 || gap.trim().length > 0) {
      return null;
    }
    const rawCell = slice(start + 1, start + segmentWidth - 1);
    cells.push(rawCell.trim());
    alignmentHints.push(inferCellAlignment(rawCell));
  }
  return cells.some((cell) => cell.length > 0) ? { cells, alignmentHints } : null;
}

/**
 * Match a complete borderless Codex table beginning at its header row. The
 * heavy rule is the unambiguous anchor; matching light rules split body rows.
 * Source-wrapped cell fragments remain separate physical rows. This retains
 * their exact word boundaries without guessing whether the renderer wrapped at
 * whitespace or in the middle of a token. Light rules are recorded separately
 * and reproduced only where Codex placed them.
 */
function* matchBorderlessTableBlockSteps(lines: string[], start: number, meter: WorkMeter): Steps<BorderlessTableBlock | null> {
  if (start + 2 >= lines.length) return null;
  const layout = parseBorderlessRule(lines[start + 1]!, "━");
  if (!layout) return null;
  const header = parseBorderlessCells(lines[start]!, layout);
  if (!header) return null;
  if (meter.spend(lines[start]!.length + lines[start + 1]!.length + ROW_UNITS)) yield;

  const rows = [header.cells];
  const dividerBefore = [false];
  // A rendered markdown header is commonly left-aligned even when its body
  // column is numeric/right-aligned, so prefer the first body-row signal over
  // a merely left-aligned header. Explicit centered/right headers still win.
  const alignmentHints: Array<CellAlignment | null> = header.alignmentHints.map((hint) =>
    hint === "left" ? null : hint,
  );
  let end = start + 1;
  let cursor = start + 2;
  let nextHasDivider = false;
  while (cursor < lines.length) {
    if (meter.spend(lines[cursor]!.length + ROW_UNITS)) yield;
    if (stripAnsi(lines[cursor]!).trim().length === 0) break;
    const divider = parseBorderlessRule(lines[cursor]!, "─");
    if (divider && sameBorderlessLayout(layout, divider)) {
      if (rows.length === 1 || nextHasDivider) return null;
      nextHasDivider = true;
      end = cursor;
      cursor++;
      continue;
    }
    const row = parseBorderlessCells(lines[cursor]!, layout);
    if (!row) break;
    const onlyFirstColumn = row.cells.slice(1).every((cell) => cell.length === 0);
    // An undivided first-column-only line is indistinguishable from ordinary
    // indented prose after the table. Stop conservatively once a body row has
    // already been captured; explicit divider rows remain unambiguous.
    if (rows.length > 1 && !nextHasDivider && onlyFirstColumn) break;
    rows.push(row.cells);
    dividerBefore.push(nextHasDivider);
    nextHasDivider = false;
    for (let column = 0; column < alignmentHints.length; column++) {
      alignmentHints[column] ??= row.alignmentHints[column] ?? null;
    }
    end = cursor;
    cursor++;
  }
  if (rows.length < 2 || nextHasDivider) return null;
  return {
    end,
    layout,
    rows,
    dividerBefore,
    alignments: alignmentHints.map((hint) => hint ?? "left"),
  };
}

function* reflowBorderlessTableSteps(block: BorderlessTableBlock, width: number, meter: WorkMeter): Steps<string[] | null> {
  const ncols = block.layout.widths.length;
  // Each column has one space of padding per side; neighboring columns have a
  // two-space gutter. The source indent sits outside that table geometry.
  const overhead = block.layout.indentWidth + 2 * ncols + 2 * (ncols - 1);
  const avail = width - overhead;

  // A width past `avail` is read as avail + 1, as in reflowTable.
  const natural: number[] = new Array(ncols).fill(1);
  for (const row of block.rows) {
    let units = ROW_UNITS;
    for (let i = 0; i < ncols; i++) {
      natural[i] = Math.max(natural[i]!, widthUpTo(row[i]!, avail));
      units += row[i]!.length;
    }
    if (meter.spend(units)) yield;
  }

  if (avail < ncols * MIN_BORDERLESS_CELL_WIDTH) return null;
  const widths =
    natural.reduce((sum, value) => sum + value, 0) <= avail
      ? natural
      : shrinkColumnWidths(natural, avail, MIN_BORDERLESS_CELL_WIDTH);
  if (!widths) return null;

  const rule = (char: "━" | "─") =>
    block.layout.indent + widths.map((cellWidth) => char.repeat(cellWidth + 2)).join("  ");
  const renderRow = function* (cells: string[]): Steps<string[]> {
    const cellLines: string[][] = [];
    for (let i = 0; i < cells.length; i++) cellLines.push(yield* wordWrapSingleLineSteps(cells[i]!, widths[i]!, meter));
    const height = Math.max(...cellLines.map((cell) => cell.length));
    const rendered: string[] = [];
    for (let row = 0; row < height; row++) {
      const columns = cellLines.map((cell, i) => {
        const text = cell[row] ?? "";
        const extra = Math.max(0, widths[i]! - visibleWidth(text));
        const alignment = block.alignments[i]!;
        const left =
          alignment === "right"
            ? extra
            : alignment === "center"
              ? Math.floor(extra / 2)
              : 0;
        return " " + " ".repeat(left) + text + " ".repeat(extra - left + 1);
      });
      rendered.push(block.layout.indent + columns.join("  "));
      if (meter.spend(rendered[rendered.length - 1]!.length + ROW_UNITS)) yield;
    }
    return rendered;
  };

  const output = [...(yield* renderRow(block.rows[0]!)), rule("━")];
  for (let i = 1; i < block.rows.length; i++) {
    if (block.dividerBefore[i]) output.push(rule("─"));
    yield* appendSteps(output, yield* renderRow(block.rows[i]!), meter);
  }
  return output;
}

/**
 * `result.push(...rows)`, as steps: a run of rows at a time past
 * STEP_UNITS rows, since one spread of hundreds of thousands of rows (an
 * 8 MiB line or table wrapped narrow) overflows the call stack.
 */
function* appendSteps(result: string[], rows: readonly string[], meter: WorkMeter): Steps<void> {
  if (rows.length <= STEP_UNITS) {
    result.push(...rows);
    return;
  }
  for (let start = 0; start < rows.length; start += STEP_UNITS) {
    result.push(...rows.slice(start, start + STEP_UNITS));
    if (meter.spend(STEP_UNITS)) yield;
  }
}

/**
 * Word-wrap all lines in a multi-line string.
 * Splits on newlines first, then word-wraps each line — except framed and
 * borderless tables, which reflow as blocks (see the table sections above).
 */
export function wordWrapLines(text: string, width: number): string[] {
  return runSteps(wordWrapLinesSteps(text, width, NEVER_YIELD));
}

/** Whether every line of `block` fits `width`: `block.every(...)` as steps. */
function* allFitSteps(block: string[], width: number, meter: WorkMeter): Steps<boolean> {
  for (const line of block) {
    if (meter.spend(line.length + ROW_UNITS)) yield;
    if (widthUpTo(line, width) > width) return false;
  }
  return true;
}

/**
 * {@link wordWrapLines} as resumable steps (src/cooperative.ts): the same
 * rows, reporting its work to `meter` and yielding wherever it asks, so a
 * snapshot's wrap of a large capture shares the event loop (agent-snapshot.ts).
 */
export function* wordWrapLinesSteps(text: string, width: number, meter: WorkMeter): Steps<string[]> {
  const lines = text.split("\n");
  if (meter.spend(text.length)) yield;
  const result: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (meter.spend(line.length + ROW_UNITS)) yield;
    // A borderless Codex markdown table is anchored by the segmented heavy
    // rule immediately after its header. Reflow the whole block so continuation
    // text stays inside its originating cell instead of returning to column 0.
    const borderless = yield* matchBorderlessTableBlockSteps(lines, i, meter);
    if (borderless) {
      const block = lines.slice(i, borderless.end + 1);
      if (yield* allFitSteps(block, width, meter)) {
        yield* appendSteps(result, block, meter);
      } else {
        const reflowed = yield* reflowBorderlessTableSteps(borderless, width, meter);
        if (reflowed) {
          // Reflow is geometry-first. Parsing above already strips ANSI, so an
          // overflowing styled table becomes plain text instead of attempting
          // to reconstruct terminal state across newly-created physical rows.
          yield* appendSteps(result, reflowed, meter);
        } else {
          for (const candidate of block) {
            yield* appendSteps(result, yield* wordWrapSingleLineSteps(candidate, width, meter), meter);
          }
        }
      }
      i = borderless.end + 1;
      continue;
    }
    // Cheap pre-filter: only a line containing ┌ can open a table frame.
    if (line.includes("┌")) {
      const end = yield* matchTableBlockEndSteps(lines, i, meter);
      if (end > i) {
        const block = lines.slice(i, end + 1);
        if (yield* allFitSteps(block, width, meter)) {
          // The whole table fits — pass it through untouched (colors intact).
          yield* appendSteps(result, block, meter);
        } else {
          const reflowed = yield* reflowTableSteps(block, width, meter);
          if (reflowed) {
            yield* appendSteps(result, reflowed, meter);
          } else {
            for (const l of block) yield* appendSteps(result, yield* wordWrapSingleLineSteps(l, width, meter), meter);
          }
        }
        i = end + 1;
        continue;
      }
    }
    yield* appendSteps(result, yield* wordWrapSingleLineSteps(line, width, meter), meter);
    i++;
  }
  return result;
}

/**
 * Small memoized word-wrap cache shared by the tmux panes (the center
 * TmuxPaneComponent and the per-repo coordinator pane). rawOutput is the
 * UNWRAPPED logical capture (tmux -J); word-wrapping it to the pane width is
 * the per-poll cost. Render passes run several times between polls, so we
 * cache the wrapped form keyed on (raw identity, width). Each poll assigns a
 * fresh string to the source, so an identity check on `raw` is a correct
 * cache-invalidation key.
 *
 * `prepare` rewrites the raw text before it is wrapped, such as to color it,
 * and runs only on a cache miss. The cache is still keyed on the raw text.
 */
export class WordWrapCache {
  private cache: { raw: string; width: number; wrapped: string[] } | null = null;

  constructor(private readonly prepare: (raw: string) => string = (raw) => raw) {}

  /**
   * Word-wrap `raw` to `width`, reusing the memoized result when neither the
   * raw output nor the width changed since the last call. Uses word-wrap (break
   * at spaces, hard-wrap over-width tokens) so the whole -J logical buffer
   * renders at one consistent width — the same path as the center pane.
   */
  get(raw: string, width: number): string[] {
    const cache = this.cache;
    if (cache && cache.raw === raw && cache.width === width) {
      return cache.wrapped;
    }
    const wrapped = wordWrapLines(this.prepare(raw), width);
    this.cache = { raw, width, wrapped };
    return wrapped;
  }

  /** Drop the memoized result (call when the source is reset/cleared). */
  reset(): void {
    this.cache = null;
  }
}

/**
 * Find the last two ─ separator lines from the bottom of wrapped tmux output.
 * Returns indices of the upper (first found going up) and lower (last found) separators.
 * Both are -1 if fewer than two separators are found.
 */
export function findLastTwoSeparators(wrapped: string[]): { upperIndex: number; lowerIndex: number } {
  let separatorCount = 0;
  let upperIndex = -1;
  let lowerIndex = -1;
  for (let i = wrapped.length - 1; i >= 0; i--) {
    const stripped = stripAnsi(wrapped[i]!).trim();
    if (stripped.length > 0 && /^─+$/.test(stripped)) {
      separatorCount++;
      if (separatorCount === 1) {
        lowerIndex = i;
      }
      upperIndex = i;
      if (separatorCount >= 2) break;
    }
  }
  if (separatorCount < 2) return { upperIndex: -1, lowerIndex: -1 };
  return { upperIndex, lowerIndex };
}

/** Pad or trim a lines array to an exact height by appending empty strings or slicing. */
export function padLines(lines: string[], height: number): string[] {
  while (lines.length < height) {
    lines.push("");
  }
  return lines.slice(0, height);
}

/**
 * Result of slicing a CLI's input-box chrome off a tmux capture.
 *
 * `transcriptRaw` is the transcript above the input box, re-joined with `\n` so
 * it can be word-wrapped to the display width. `statusLines` are the CLI's chrome
 * BELOW the input separator (Claude's status bar, or codex's status bar + prompt
 * block) as UNWRAPPED logical lines — the caller truncates them to width, never
 * word-wraps them (a wrapped status bar would overflow the reserved overlay
 * rows).
 */
export interface ChromeSlice {
  transcriptRaw: string;
  statusLines: string[];
}

/**
 * Locate codex's input-box chrome within UNWRAPPED logical lines.
 * Anchors on the `›` prompt and the status bar (which together unambiguously
 * identify the interactive input area), returning the prompt line index plus the
 * status-bar..end span. Mirrors the previous wrapped-line detector, but operates
 * on logical lines so a pinned-width status bar / divider doesn't wrap into many
 * rows and confuse the anchors. Returns null when the chrome isn't present.
 */
export function findCodexInputChromeLogical(
  lines: string[],
): { promptIndex: number; statusIndex: number; endIndex: number } | null {
  let endIndex = lines.length - 1;
  while (endIndex >= 0 && stripAnsi(lines[endIndex]!).trim() === "") {
    endIndex--;
  }
  if (endIndex < 0) return null;

  let promptIndex = -1;
  for (let i = endIndex; i >= 0; i--) {
    if (/^›(?:\s|$)/.test(stripAnsi(lines[i]!).trimStart())) {
      promptIndex = i;
      break;
    }
  }
  if (promptIndex < 0) return null;

  let statusIndex = -1;
  for (let i = endIndex; i > promptIndex; i--) {
    if (isCodexStatusLine(stripAnsi(lines[i]!), true)) {
      statusIndex = i;
      break;
    }
  }
  if (statusIndex < 0) return null;

  return { promptIndex, statusIndex, endIndex };
}

/**
 * Locate agy's input-box chrome within UNWRAPPED logical lines
 * (SPEC-ANTIGRAVITY-CLI.md §4.6). agy's input box is a `>` prompt line between
 * two `────` separators with a bottom status line below them carrying the
 * `? for shortcuts` (idle) / `esc to cancel` (working) hint and the
 * `accept-edits · <model> · <effort>` segment or model/context footer. Anchor on
 * the latest `>` so a background-task section's third separator is not mistaken
 * for the input box. We ADDITIONALLY require an agy
 * status line in the tail so an unrelated pair of separators inside the
 * transcript (e.g. a markdown table) can't be mistaken for the input box; when
 * that guard or the separators are absent, returns null and the caller trims
 * nothing. Returns the upper/lower separator indices.
 */
export function findAgyInputChromeLogical(
  lines: string[],
): { upperIndex: number; lowerIndex: number } | null {
  return findAgyInputBox(lines);
}

/**
 * Split a tmux capture into its transcript and the CLI's input-box chrome,
 * detecting the chrome on the UNWRAPPED logical lines (NOT on wrapped rows).
 *
 * This is the crux of the pinned-width design: at the pinned tmux width an
 * input-box separator is a single ~1000-col logical line, but word-wrapping it
 * to a narrow display pane explodes it into many consecutive full-width
 * separator rows. Detecting chrome AFTER wrapping therefore mis-counts
 * separators (findLastTwoSeparators) or loses the `›`/status anchors
 * (findCodexInputChrome). Detecting on logical lines is width-independent and
 * exact.
 *
 * - Codex: anchor on the `›` prompt + status bar; transcript = everything above
 *   the prompt, statusLines = status-bar..end.
 * - agy: the `─` separators bracketing the latest `>` prompt, guarded by an
 *   agy status line; transcript = above the upper separator, statusLines = below
 *   the lower separator. Falls back to no trimming when not detectable.
 * - Claude: find the last two `─` separators; transcript = everything above the
 *   upper separator, statusLines = everything below the lower separator (trailing
 *   blank padding stripped).
 * - No chrome found: the whole capture is the transcript, no status lines.
 *
 * `isCodex` / `isAgy` are mutually exclusive (an agent is exactly one CLI); when
 * both are false the claude detector runs. Only the flag matching the agent is
 * set by callers.
 */
export function computeChromeSlice(raw: string, isCodex: boolean, isAgy = false): ChromeSlice {
  const lines = raw.split("\n");

  if (isCodex) {
    const chrome = findCodexInputChromeLogical(lines);
    if (!chrome) return { transcriptRaw: raw, statusLines: [] };
    return {
      transcriptRaw: lines.slice(0, chrome.promptIndex).join("\n"),
      statusLines: lines.slice(chrome.statusIndex, chrome.endIndex + 1),
    };
  }

  if (isAgy) {
    const chrome = findAgyInputChromeLogical(lines);
    if (!chrome) return { transcriptRaw: raw, statusLines: [] };
    const { upperIndex, lowerIndex } = chrome;
    const statusLines = lowerIndex >= 0 && lowerIndex < lines.length - 1
      ? lines.slice(lowerIndex + 1)
      : [];
    while (statusLines.length > 0 && stripAnsi(statusLines[statusLines.length - 1]!).trim() === "") {
      statusLines.pop();
    }
    return { transcriptRaw: lines.slice(0, upperIndex).join("\n"), statusLines };
  }

  const { upperIndex, lowerIndex } = findLastTwoSeparators(lines);
  if (upperIndex < 0) return { transcriptRaw: raw, statusLines: [] };
  const statusLines = lowerIndex >= 0 && lowerIndex < lines.length - 1
    ? lines.slice(lowerIndex + 1)
    : [];
  // Strip trailing blank padding tmux appends below the live chrome.
  while (statusLines.length > 0 && stripAnsi(statusLines[statusLines.length - 1]!).trim() === "") {
    statusLines.pop();
  }
  return {
    transcriptRaw: lines.slice(0, upperIndex).join("\n"),
    statusLines,
  };
}
