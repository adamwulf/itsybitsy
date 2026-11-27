/**
 * The `s` dialog's `To:` field (plan Phase 12): who a send reaches, picked
 * from a four-choice dropdown. This module holds the field's state, its keys
 * and its lines; `handleTextareaDialog` (dialog-handler.ts) gives it focus,
 * and the textarea case of `DialogOverlayComponent.buildContent`
 * (dashboard.ts) draws it.
 */

import { matchesKey, Key, truncateToWidth } from "@mariozechner/pi-tui";
import { RESET, BOLD, GREEN } from "./colors";

export type SendTargetChoice = "agent" | "all" | "local" | "remote";
/** In the order the list shows them and Ctrl-A cycles them. */
export const SEND_TARGET_CHOICES: readonly SendTargetChoice[] = ["agent", "all", "local", "remote"];
export const SEND_TARGET_LABELS: Readonly<Record<SendTargetChoice, string>> = {
  agent: "this agent", all: "all agents", local: "local agents", remote: "remote agents",
};

/** The `s` dialog's `To:` field (plan Phase 12). */
export interface SendTargetField {
  /** The committed choice; "agent" by default. */
  choice: SendTargetChoice;
  /** Whether the list is open. */
  open: boolean;
  /** The highlighted row while open: an index into SEND_TARGET_CHOICES. */
  highlighted: number;
}

export function newSendTargetField(): SendTargetField {
  return { choice: "agent", open: false, highlighted: 0 };
}

/** Ctrl-A: commit the next choice, wrapping. The highlight follows it, so an open list stays on the new choice. */
export function cycleSendTarget(field: SendTargetField): void {
  const next = (SEND_TARGET_CHOICES.indexOf(field.choice) + 1) % SEND_TARGET_CHOICES.length;
  field.choice = SEND_TARGET_CHOICES[next]!;
  field.highlighted = next;
}

/**
 * A key for the focused field. Closed, Enter or Space opens the list on the
 * committed choice. Open, j/k and Up/Down move the highlight (clamped), Enter
 * commits it, Esc collapses the list, and every other key is swallowed, except
 * Tab and Shift-Tab, which collapse the list and are left to the dialog to
 * move focus. Returns true when the field consumed the key; false leaves the
 * key to the dialog, as for any button (focus movement, or typing into the text).
 */
export function handleSendTargetKey(field: SendTargetField, data: string): boolean {
  if (!field.open) {
    if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
      field.open = true;
      field.highlighted = SEND_TARGET_CHOICES.indexOf(field.choice);
      return true;
    }
    return false;
  }
  if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
    field.open = false;
    return false;
  }
  if (data === "j" || matchesKey(data, Key.down)) {
    field.highlighted = Math.min(field.highlighted + 1, SEND_TARGET_CHOICES.length - 1);
  } else if (data === "k" || matchesKey(data, Key.up)) {
    field.highlighted = Math.max(field.highlighted - 1, 0);
  } else if (matchesKey(data, Key.enter)) {
    field.choice = SEND_TARGET_CHOICES[field.highlighted]!;
    field.open = false;
  } else if (matchesKey(data, Key.escape)) {
    field.open = false;
  }
  return true;
}

/**
 * The field's lines: `To: <label> ▾`, with `<label> ▾` drawn as a focused
 * button is when `focused`. While the list is open, the four choices follow,
 * indented, the highlighted one marked `> ` in green as the select dialogs
 * mark theirs and the committed one marked `✓`. Pass `open: false` to draw an
 * open list closed (a frozen dialog). Each line is cut to `innerWidth`.
 */
export function renderSendTargetLines(
  field: SendTargetField,
  focused: boolean,
  innerWidth: number,
  open = field.open,
): string[] {
  const control = `${SEND_TARGET_LABELS[field.choice]} ▾`;
  const lines = [`To: ${focused ? `${BOLD}${GREEN}${control}${RESET}` : control}`];
  if (open) {
    SEND_TARGET_CHOICES.forEach((choice, i) => {
      const check = choice === field.choice ? "✓ " : "  ";
      const row = `${check}${SEND_TARGET_LABELS[choice]}`;
      lines.push(i === field.highlighted ? `  ${GREEN}> ${row}${RESET}` : `    ${row}`);
    });
  }
  return lines.map(line => truncateToWidth(line, innerWidth, ""));
}
