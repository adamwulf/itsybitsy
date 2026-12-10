/**
 * Pure, cycle-free live-pane helpers for autoprompting across Codex-backed and
 * Claude CLIs. Imports ONLY `./parse-state` so `autoprompt.ts`,
 * `coordinator.ts`, and `ib-commands.ts` can all share the exact same footer
 * and draft/composer detectors without introducing circular dependencies.
 */

import { isCodexStatusLine, parseCodexState, stripAnsi, stripTrailingBlanks } from "./parse-state";

/** Codex v0.174+ secondary hint line that appears directly beneath the main status bar. */
export const CODEX_SECONDARY_HINT_LINE = /^(?:←\s*for agents\b|\?\s*for shortcuts\b|(?:esc|ctrl\+c) (?:twice )?to interrupt\b)/i;

// Match the gauge as a whole footer item. Codex separates items with a dot
// or column padding. Key bindings, mode labels and warnings are configurable.
const CODEX_NATIVE_GAUGE = /(?:^|\s)(\d{1,3})%\s+context left(?=$|\s)/i;
const CODEX_CONTEXT_ITEM = /(?:^|\s·\s+|\s{2,})Context\s+(\d{1,3})%\s+left(?=$|\s+·\s|\s{2,})/i;

/** Known Codex idle composer placeholder strings shown dimmed/plain when the composer is empty. */
const CODEX_EMPTY_PLACEHOLDER = /^(?:Ask Codex to do anything|Improve documentation in @filename|Write tests for @filename|Explain this codebase|Summarize recent commits|Find and fix a bug in @filename|Implement \{feature\}|Run \/review on my current changes)$/i;

/** tmux can emit a reset and a space between the prompt glyph and the dim text. */
function isDimmedPlaceholder(rawAfterPrompt: string): boolean {
  const prefix = /^(?:\s|\x1b\[[\d;]*m)*/.exec(rawAfterPrompt)![0];
  let dim = false;
  for (const [, sgr] of prefix.matchAll(/\x1b\[([\d;]*)m/g)) {
    if (/^(?:0|22)?(?:;|$)/.test(sgr!)) dim = false;
    if (/^(?:0;)?(?:2|90)(?:;|$)/.test(sgr!)) dim = true;
  }
  return dim;
}

/**
 * Recognizes a bottom status bar for ANY known Codex-backed CLI (Codex, Fugu,
 * LM Studio), even when the model label is not `gpt-`/`codex-` and no
 * directory segment is present (e.g. `fugu high · Context 28% left` or
 * `fugu-ultra high · weekly 46% left`). Never matches transcript bullet lines
 * (`•`, `●`, `■`) or prompt lines (`›`).
 */
export function isCodexBackedFooterLine(trimmed: string): boolean {
  if (!trimmed || /^[›•●■]/.test(trimmed)) return false;
  if (CODEX_CONTEXT_ITEM.test(trimmed) || CODEX_NATIVE_GAUGE.test(trimmed)) return true;
  if (isCodexStatusLine(trimmed, true)) return true;
  return /\s·\s+(?:weekly\b.*\bleft\b|\d+[hm]\b.*\bleft\b)/i.test(trimmed);
}

/**
 * Locate the index of the bottom Codex-backed status bar (or queued-message
 * footer) in stripped, trailing-blank-trimmed lines, or -1 if none is present.
 */
export function findCodexFooterIndex(lines: string[]): number {
  if (lines.length === 0) return -1;
  const lastIdx = lines.length - 1;
  const lastTrimmed = lines[lastIdx]!.trim();

  if (/^tab to queue message\b/i.test(lastTrimmed)) {
    return lastIdx;
  }
  if (isCodexBackedFooterLine(lastTrimmed)) {
    return lastIdx;
  }
  if (CODEX_SECONDARY_HINT_LINE.test(lastTrimmed) && lastIdx >= 1) {
    const aboveTrimmed = lines[lastIdx - 1]!.trim();
    if (isCodexBackedFooterLine(aboveTrimmed)) {
      return lastIdx - 1;
    }
  }
  return -1;
}

/** A recognized, empty Codex composer is safe for queued input. */
export function hasReadyCodexComposer(tmuxOutput: string, options?: { allowCompletedTurn?: boolean }): boolean {
  const rawLines = tmuxOutput.split("\n");
  const plainLines = stripTrailingBlanks(rawLines.map(stripAnsi));
  if (plainLines.length === 0) return false;

  const paneState = parseCodexState(plainLines.join("\n")).state;
  if (paneState === "running" || (paneState === "complete" && !options?.allowCompletedTurn)) return false;
  const footerIdx = findCodexFooterIndex(plainLines);
  if (footerIdx < 0) return false;
  if (plainLines.slice(footerIdx).some(line => /\bto (?:queue message|interrupt)\b/i.test(line))) return false;

  // Locate the last `›` composer prompt above the footer.
  let promptIdx = -1;
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (/^›(?:\s|$)/.test(plainLines[i]!.trimStart())) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return false;

  // Check text on the `›` line itself.
  const rawPromptLine = rawLines[promptIdx]!;
  const glyphAt = rawPromptLine.indexOf("›");
  const rawAfter = glyphAt >= 0 ? rawPromptLine.slice(glyphAt + 1) : "";
  const plainAfter = stripAnsi(rawAfter).trim();
  if (plainAfter !== "" && !(CODEX_EMPTY_PLACEHOLDER.test(plainAfter) && isDimmedPlaceholder(rawAfter))) {
    return false;
  }

  // Check multiline draft lines between `›` and the footer (ignoring blank lines and divider bars).
  for (let i = promptIdx + 1; i < footerIdx; i++) {
    const trimmed = plainLines[i]!.trim();
    if (!trimmed || /^─{3,}$/.test(trimmed)) continue;
    return false;
  }

  return true;
}

/**
 * Parse remaining context percentage (0-100) from a Codex / Fugu / LM Studio
 * tmux capture's status footer. Anchored strictly to the real bottom footer
 * (never draft or transcript lines above it or above the `›` prompt).
 */
export function parseCodexContextRemaining(tmuxOutput: string): number | null {
  const lines = stripTrailingBlanks(stripAnsi(tmuxOutput).split("\n"));
  const footerIdx = findCodexFooterIndex(lines);
  if (footerIdx < 1 || !lines.slice(0, footerIdx).some(line => /^›(?:\s|$)/.test(line.trimStart()))) return null;
  const footer = lines[footerIdx]!.trim();
  const hint = CODEX_NATIVE_GAUGE.exec(footer);
  // The built-in hint can show 100% before Codex has its first usage sample.
  if (hint?.[1] === "100") return null;
  const match = hint ?? CODEX_CONTEXT_ITEM.exec(footer);
  if (!match) return null;
  const pct = Number(match[1]);
  return pct <= 100 ? pct : null;
}

/**
 * Locate Claude's idle composer box (`─{3,}` divider, `❯` prompt, `─{3,}`
 * divider) in the recent tail of a pane. Returns the indices in `plainLines`,
 * or `null` if no composer box is present.
 */
export function findClaudeComposerBox(
  plainLines: string[],
): { upperIdx: number; promptIdx: number; lowerIdx: number } | null {
  const start = Math.max(0, plainLines.length - 15);
  const isDivider = (line: string) => /^─{3,}$/.test(line.trim());

  let promptIdx = -1;
  for (let i = plainLines.length - 1; i >= start; i--) {
    if (/^❯(?:\s|$)/.test(plainLines[i]!.trimStart())) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 1) return null;

  let upperIdx = -1;
  for (let i = promptIdx - 1; i >= start; i--) {
    if (isDivider(plainLines[i]!)) {
      upperIdx = i;
      break;
    }
  }
  if (upperIdx < 0) return null;

  let lowerIdx = -1;
  for (let i = promptIdx + 1; i < plainLines.length; i++) {
    if (isDivider(plainLines[i]!)) {
      lowerIdx = i;
      break;
    }
  }
  if (lowerIdx < 0) return null;

  return { upperIdx, promptIdx, lowerIdx };
}

/**
 * True when the tail of a Claude pane shows an idle composer box (`─` divider,
 * `❯` prompt, `─` divider).
 */
export function hasReadyClaudeComposer(plainLines: string[]): boolean {
  return findClaudeComposerBox(plainLines) !== null;
}

/**
 * True when Claude's composer box currently contains unsent user draft text
 * (single-line text after `❯` that is not a dimmed placeholder, or multiline
 * text between `❯` and the bottom divider).
 */
export function hasClaudeDraft(tmuxOutput: string): boolean {
  if (!tmuxOutput) return false;
  const rawLines = stripTrailingBlanks(tmuxOutput.split("\n"));
  if (rawLines.length === 0) return false;
  const plainLines = rawLines.map(stripAnsi);

  const box = findClaudeComposerBox(plainLines);
  if (!box) return false;

  const rawPromptLine = rawLines[box.promptIdx]!;
  const glyphAt = rawPromptLine.indexOf("❯");
  const rawAfter = glyphAt >= 0 ? rawPromptLine.slice(glyphAt + 1) : "";
  const plainAfter = stripAnsi(rawAfter).trim();

  // Claude's empty composer shows either nothing or a dimmed `Try "..."` suggestion.
  if (plainAfter !== "" && !isDimmedPlaceholder(rawAfter) && !/^Try ".*"$/.test(plainAfter)) {
    return true;
  }

  for (let i = box.promptIdx + 1; i < box.lowerIdx; i++) {
    if (plainLines[i]!.trim() !== "") return true;
  }

  return false;
}
