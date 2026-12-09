/**
 * Pure, cycle-free live-pane helpers for autoprompting across Codex-backed and
 * Claude CLIs. Imports ONLY `./parse-state` so `autoprompt.ts`,
 * `coordinator.ts`, and `ib-commands.ts` can all share the exact same footer
 * and draft/composer detectors without introducing circular dependencies.
 */

import { isCodexStatusLine, stripAnsi, stripTrailingBlanks } from "./parse-state";

/** Codex v0.174+ secondary hint line that appears directly beneath the main status bar. */
export const CODEX_SECONDARY_HINT_LINE = /^(?:←\s*for agents\b|\?\s*for shortcuts\b|esc to interrupt\b)/i;

/** Codex queued-message composer footer carrying the right-aligned context gauge (indicates an unsent draft). */
const CODEX_QUEUED_CONTEXT_LINE = /^tab to queue message\s+(\d{1,3})%\s+context left$/i;

/** Known Codex idle composer placeholder strings shown dimmed/plain when the composer is empty. */
const CODEX_EMPTY_PLACEHOLDER = /^(?:Ask Codex to do anything|Improve documentation in @filename|Write tests for @filename|Explain this codebase|Summarize recent commits|Find and fix a bug in @filename|Implement \{feature\})$/i;

/** True when the raw (ANSI-intact) text after a prompt glyph is styled dim/muted (placeholder, not user draft). */
function isDimmedPlaceholder(rawAfterPrompt: string): boolean {
  const trimmedStart = rawAfterPrompt.trimStart();
  // SGR dim (\x1b[2m) or bright-black/gray (\x1b[90m, \x1b[38;5;240..250m, \x1b[38;2;...)
  return /^\x1b\[(?:2|90|0;2|0;90)m/.test(trimmedStart);
}

/**
 * Recognizes a bottom status bar for ANY known Codex-backed CLI (Codex, Fugu,
 * LM Studio), even when the model label is not `gpt-`/`codex-` and no
 * directory segment is present (e.g. `fugu high · Context 28% left` or
 * `fugu-ultra high · weekly 46% left`). Never matches transcript bullet lines
 * (`•`, `●`, `■`) or prompt lines (`›`).
 */
export function isCodexBackedFooterLine(trimmed: string): boolean {
  if (isCodexStatusLine(trimmed, true)) return true;
  if (!trimmed || /^[›•●■]/.test(trimmed) || !trimmed.includes("·")) return false;
  return (
    /\s·\s+Context\s+\d{1,3}%\s+left(?:\s+·\s+.*|\s{2,}.*)?$/i.test(trimmed) ||
    /\s·\s+(?:weekly\b.*\bleft\b|\d+[hm]\b.*\bleft\b)/i.test(trimmed)
  );
}

/**
 * Locate the index of the bottom Codex-backed status bar (or queued-message
 * footer) in stripped, trailing-blank-trimmed lines, or -1 if none is present.
 */
export function findCodexFooterIndex(lines: string[]): number {
  if (lines.length === 0) return -1;
  const lastIdx = lines.length - 1;
  const lastTrimmed = lines[lastIdx]!.trim();

  if (CODEX_QUEUED_CONTEXT_LINE.test(lastTrimmed) || /^tab to queue message\b/i.test(lastTrimmed)) {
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

/**
 * True when a Codex/Fugu/LM Studio pane currently has an unsent draft in its
 * composer — either during an active turn (`tab to queue message ...`) or in
 * an idle composer (`› <draft text>` or multiline continuation lines between
 * `›` and the bottom status bar).
 */
export function hasCodexDraft(tmuxOutput: string): boolean {
  if (!tmuxOutput) return false;
  const rawLines = stripTrailingBlanks(tmuxOutput.split("\n"));
  if (rawLines.length === 0) return false;
  const plainLines = rawLines.map(stripAnsi);

  const lastTrimmed = plainLines[plainLines.length - 1]!.trim();
  if (/^tab to queue message\b/i.test(lastTrimmed)) return true;

  const footerIdx = findCodexFooterIndex(plainLines);
  if (footerIdx < 0) return false;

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
  if (plainAfter !== "" && !CODEX_EMPTY_PLACEHOLDER.test(plainAfter) && !isDimmedPlaceholder(rawAfter)) {
    return true;
  }

  // Check multiline draft lines between `›` and the footer (ignoring blank lines and divider bars).
  for (let i = promptIdx + 1; i < footerIdx; i++) {
    const trimmed = plainLines[i]!.trim();
    if (!trimmed || /^─{3,}$/.test(trimmed)) continue;
    return true;
  }

  return false;
}

/**
 * Parse remaining context percentage (0-100) from a Codex / Fugu / LM Studio
 * tmux capture's status footer. Anchored strictly to the real bottom footer
 * (never draft or transcript lines above it or above the `›` prompt).
 */
export function parseCodexContextRemaining(tmuxOutput: string): number | null {
  if (!tmuxOutput) return null;
  const lines = stripTrailingBlanks(stripAnsi(tmuxOutput).split("\n"));
  if (lines.length === 0) return null;

  let lastPromptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^›(?:\s|$)/.test(lines[i]!.trimStart())) {
      lastPromptIdx = i;
      break;
    }
  }

  const lastIdx = lines.length - 1;
  const lastTrimmed = lines[lastIdx]!.trim();

  // Case 1: busy/queued composer footer on the very last line
  const queuedMatch = CODEX_QUEUED_CONTEXT_LINE.exec(lastTrimmed);
  if (queuedMatch) {
    if (lastPromptIdx >= 0 && lastIdx <= lastPromptIdx) return null;
    const n = Number(queuedMatch[1]);
    return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
  }

  const statusIdx = findCodexFooterIndex(lines);
  if (statusIdx < 0) return null;
  if (lastPromptIdx >= 0 && statusIdx <= lastPromptIdx) return null;

  const statusLine = lines[statusIdx]!.trim();
  const barMatch = /\s·\s+Context\s+(\d{1,3})%\s+left\b/i.exec(statusLine);
  if (!barMatch) return null;

  const n = Number(barMatch[1]);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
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
