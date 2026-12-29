/**
 * Dialog state types, input handling, and shared text-editing helpers.
 * Extracted from dashboard.ts — handles all dialog-type input routing.
 */

import { matchesKey, Key, fuzzyFilter, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { wrapTextareaLines, wordWrapLines } from "./wrap";
import { buildFolderItems } from "./folder-browser";
import type { FolderItem } from "./folder-browser";
import { RESET, BOLD, DIM, REVERSE, GREEN, RED, DIM_GRAY } from "./colors";
import { resolvePasteText, isPasteInProgress, cancelPaste, sanitizePasteForSingleLine } from "./clipboard";
import { TextBuffer, deleteWord } from "./text-buffer";
import { sanitizeAgentNameInput } from "../validation";
import { cycleSendTarget, handleSendTargetKey, type SendTargetField } from "./send-target";
import { buildPeersDialogContent, handlePeersDialogInput, peersDialogConfirmingPublish, peersDialogEditing, type PeersDialogState } from "./peers-dialog";
import {
  buildScheduledTabContent, handleScheduledTabInput, handleScheduledTaskFormInput,
  type ScheduledTabState, type ScheduledTaskFormDialog,
} from "./scheduled-dialog";

export const TEXTAREA_VISIBLE_HEIGHT = 5;
export const SEND_DELAYS_MINUTES = [1, 5, 10, 15, 30, 60, 120, 240] as const;
export const FOLDER_BROWSER_HEIGHT = 15;
/** Width of a dialog whose type has no width of its own (input, confirm, ...). */
export const DIALOG_WIDTH = 80;
/** Width of the multi-select dialog. */
export const MULTI_SELECT_WIDTH = 70;

/**
 * Widest title a `width`-column dialog can draw. The overlay draws the title
 * in the top border as `┌─ <title> ─…┐`, so 5 columns are border and spaces;
 * a longer title pushes the border past the box.
 */
export function dialogTitleMaxWidth(width: number = DIALOG_WIDTH): number {
  return width - 5;
}

/**
 * `text` unchanged if it fits in `maxWidth` (>= 1) columns, otherwise "…"
 * followed by as much of its END as fits. Used for paths, whose tail is the
 * part worth keeping.
 */
export function elideLeft(text: string, maxWidth: number): string {
  if (visibleWidth(text) <= maxWidth) return text;
  const chars = Array.from(text);
  let tail = "";
  for (let i = chars.length - 1; i >= 0; i--) {
    const next = chars[i] + tail;
    if (visibleWidth(next) + 1 > maxWidth) break;
    tail = next;
  }
  return `…${tail}`;
}

// Common optional properties shared across all dialog types
type DialogCommon = { width?: number };

// Dialog types for agent actions
export type DialogState =
  | ({ type: "confirm"; prompt: string; confirmLabel: string; focusedButton: "confirm" | "cancel" | "checkbox"; confirmColor?: string; checkbox?: { label: string; checked: boolean }; onYes: () => void;
      /** Optional: invoked after Esc or [ Cancel ] closes the dialog, e.g. to return to the dialog it was opened from. */
      onCancel?: () => void } & DialogCommon)
  | ({ type: "input";
      /** The title, or a function that builds it for the title width the overlay has at this render
       *  (the overlay narrows with the terminal), for a title that must shrink to fit. */
      prompt: string | ((maxWidth: number) => string);
      hint?: string; value: string; onSubmit: (value: string) => void; sanitize?: (text: string) => string;
      /** Set true while an acceptance-gated send launched from this dialog is in
       *  flight. The dialog is frozen (no re-submit, no cancel) until the send
       *  resolves — cleared on failure so the draft can be corrected, or the
       *  dialog is closed on success. */
      inFlight?: boolean } & DialogCommon)
  | ({
      type: "add-permission";
      prompt: string;
      /** The permission-entry text being edited (same role as the plain input value). */
      value: string;
      /** Which control has focus. Defaults to "input" so typing works immediately. */
      focused: "input" | "toggle";
      /** Target agent's CURRENT effective spawn capability — drives the toggle button label. */
      canSpawnChildren: boolean;
      /** Enter while the input is focused: add the permission (mirrors the plain "input" dialog). */
      onSubmit: (value: string) => void;
      /** Enter/Space while the toggle button is focused: flip the agent's spawn capability. */
      onToggleSpawn: () => void;
    } & DialogCommon)
  | ({ type: "select"; prompt: string; items: string[]; selectedIndex: number; onSelect: (index: number) => void } & DialogCommon)
  | ({
      type: "multi-select";
      prompt: string;
      /** When set, builds the title in place of `prompt` from the rows checked now, so it
       *  follows each toggle; cut to the overlay's title width. */
      promptFor?: (checked: readonly boolean[]) => string;
      items: string[];
      /** Parallel to `items`, same length. true = checked. */
      checked: boolean[];
      selectedIndex: number;
      onSubmit: (checkedIndices: number[]) => void;
      /** Optional callback fired when the dialog is cancelled via Escape (used to
       *  roll back side effects already committed by an earlier wizard step). */
      onCancel?: () => void;
    } & DialogCommon)
  | ({
      type: "fuzzy"; prompt: string; query: string; allItems: string[];
      /** Optional: parallel to `allItems`, same length. The text the query
       *  is matched against, in place of the drawn item; unset, the drawn
       *  items are searched. The `@` jump sets it so a remote agent's
       *  uncapped name stays searchable when its drawn item is cut. */
      searchItems?: string[];
      filteredIndices: number[]; filteredItems: string[]; selectedIndex: number; onSelect: (originalIndex: number) => void;
    } & DialogCommon)
  | ({ type: "cleanup-warnings"; text: string; offset: number;
      /** Its title: "Cleanup warnings" unless another use names it (`M`'s outcome: "Move"). */
      title?: string } & DialogCommon)
  | ({
      /** `M`: the machine to move an agent to (SPEC §20.4 "Moving an agent"). */
      type: "move-agent";
      /** The agent as the dialog names it: its id here, `<peer>/<repo>/<id>` on a paired machine. */
      agentLabel: string;
      /** Where it can go: each connected paired machine for an agent here, this machine (name null) for a paired machine's. */
      machines: { name: string | null; label: string }[];
      /** The index of the chosen machine. */
      machine: number;
      focused: "machine" | "cancel" | "move";
      onMove: (machine: string | null, label: string) => void;
    } & DialogCommon)
  | ({ type: "help"; lines: string[] } & DialogCommon)
  | ({
      type: "textarea";
      prompt: string;
      buffer: TextBuffer;
      focusedButton: "text" | "target" | "send" | "cancel" | "schedule" | "esc";
      allowSchedule?: boolean;
      submitLabel?: string;
      /** The highlighted delay while the Schedule menu is open. */
      scheduleIndex?: number;
      /** Optional: the `s` dialog's `To:` field (plan Phase 12,
       *  `src/tui/send-target.ts`). It joins the focus order after the action buttons. */
      target?: SendTargetField;
      onSubmit: (value: string, delayMinutes?: number) => void;
      /** Optional: when set, an extra right-aligned "[ Send Esc ]" button is
       *  rendered. Activating it (Enter while focused) invokes this callback,
       *  which typically sends the Escape key to the agent's tmux session to
       *  interrupt a stuck task. */
      onSendEsc?: () => void;
      /** Optional: invoked when the dialog is cancelled via Escape. Used by
       *  multi-step wizards that need to emit a final status notice on cancel
       *  (the wizard's step-3 "first message" textarea is silent on Esc
       *  otherwise, leaving the user wondering whether the team persisted). */
      onCancel?: () => void;
      /** Set true while an acceptance-gated send launched from this dialog is in
       *  flight. The dialog is frozen (no re-submit, no cancel, no [Send Esc])
       *  until the send resolves — cleared on failure so the draft can be
       *  corrected, or the dialog is closed on success. A remote row's `s`
       *  dialog closes once its send is pending instead, and comes back with
       *  the draft on failure. */
      inFlight?: boolean;
      /** Optional: when set, Escape while `inFlight` invokes this to cancel the
       *  send (a remote send can wait on a long transfer). The send's failure
       *  path then unfreezes the dialog with the draft kept. */
      onCancelInFlight?: () => void;
      /** Optional: shown while `inFlight` in place of `Sending… Esc: cancel`,
       *  e.g. once a remote send is written and can no longer be cancelled. */
      inFlightNote?: string;
    } & DialogCommon)
  | ({
      type: "folder-browser";
      currentPath: string;
      items: FolderItem[];
      selectedIndex: number;
      focused: FolderBrowserFocus;
      scrollOffset: number;
      /** [ Add ]: register the selected git folder. */
      onSelect: (path: string) => void;
      /** [ New Repo ]: the selected non-git folder becomes the parent of a new repo. */
      onNewRepo: (parentPath: string) => void;
    } & DialogCommon)
  | ({
      type: "new-agent-form";
      repoName: string;
      name: string;
      agentType: string;
      availableTypes: string[];
      remoteStartDenial: string | null;
      readonly otherRemoteStartPending: boolean;
      machines(): { id: string | null; name: string }[];
      machine: { id: string | null; name: string } | null;
      machineChanged?: boolean;
      inFlight?: string;
      error?: string;
      buffer: TextBuffer;
      focused: "name" | "machine" | "agentType" | "prompt" | "create" | "cancel";
      onSubmit: (name: string, agentType: string, prompt: string) => void;
    } & DialogCommon)
  | (ScheduledTaskFormDialog & DialogCommon)
  | ({
      type: "setup";
      tab: number; // 0=Hooks, 1=Config, 2=Peers, 3=Scheduled
      /** Present only on the visible Peers tab. */
      peers?: PeersDialogState;
      /** Present only on the visible Scheduled tab. */
      scheduled?: ScheduledTabState;
      settingsMessage?: string;
      items: SetupItem[];
      selectedIndex: number;
      configItems?: ConfigDialogItem[];
      configSelectedIndex?: number;
      onAction: (item: SetupItem) => void;
      onTabChange: (tab: number) => void;
      onConfigAction?: (item: ConfigDialogItem) => void;
    } & DialogCommon)
  | ({
      type: "permissions-editor";
      roleKey: string; // e.g., "permissions.repo"
      tab: 0 | 1; // 0=Allow, 1=Deny
      allowList: string[];
      denyList: string[];
      focus: number; // index in current list; list.length = Add btn; list.length+1 = Done
      inputMode: boolean;
      inputValue: string;
      scrollOffset: number;
      onSave: (allowList: string[], denyList: string[]) => void;
    } & DialogCommon)
  | null;

/** Folder-browser focus targets, in visual (Tab) order. */
const FOLDER_BROWSER_FOCUS_ORDER = ["list", "cancel", "newRepo", "add"] as const;
export type FolderBrowserFocus = (typeof FOLDER_BROWSER_FOCUS_ORDER)[number];

/**
 * Which folder-browser buttons the selected folder enables. The key handler
 * and the renderer both use it, so focus never lands on a dimmed button.
 * [ Add ] needs a git folder that is not registered yet; [ New Repo ] needs a
 * folder that is not a git repo.
 */
function folderBrowserButtons(
  d: Extract<NonNullable<DialogState>, { type: "folder-browser" }>,
  registeredPaths: ReadonlySet<string>,
): { add: boolean; newRepo: boolean } {
  const item = d.items[d.selectedIndex];
  return {
    add: item !== undefined && item.isGit && !registeredPaths.has(item.path),
    newRepo: item !== undefined && !item.isGit,
  };
}

export type SetupItem = {
  label: string;
  description: string;
  value: string;
  actionable: boolean;
  kind: "safety-hooks" | "intercept-hook";
};

export type ConfigDialogItem = {
  key: string;
  issue?: string;
  companionHint?: string;
  type: "number" | "boolean" | "string" | "string[]";
  value: unknown;
  source: "user" | "default";
  default: unknown;
  sensitive?: boolean;
};

export { wrapTextareaLines } from "./wrap";

/** Wraps items with original indices, filters via pi-tui fuzzyFilter, returns original indices */
type IndexedItem = { text: string; index: number };
export function fuzzyFilterIndices(items: string[], query: string): number[] {
  if (!query) return items.map((_, i) => i);
  const indexed: IndexedItem[] = items.map((text, index) => ({ text, index }));
  const filtered = fuzzyFilter(indexed, query, (item) => item.text);
  return filtered.map((item) => item.index);
}

export type DialogViewport = { columns: number; rows: number };

/** Minimal context interface for dialog input handling */
export interface DialogCtx {
  _dialog: DialogState;
  repos: ReadonlyArray<{ path: string }>;
  tui: { requestRender(): void; terminal?: DialogViewport } | null;
  closeDialog(): void;
}

/** Handle input when a dialog is active. Returns true if input was consumed. */
export function handleDialogInput(ctx: DialogCtx, data: string): boolean {
  const dialog = ctx._dialog;
  if (!dialog) return false;

  // While an acceptance-gated send launched from this dialog is in flight, freeze
  // it: swallow every key so the send cannot be re-fired (which would re-stage
  // attachments) and the dialog cannot be cancelled or replaced out from under
  // the pending send. The submit closure clears `inFlight` on failure (re-enabling
  // the draft) or closes the dialog on success (a remote row's `s` dialog and the
  // New Agent form's peer start: once pending), and closes only THIS dialog,
  // never a later one.
  if (dialog.type === "new-agent-form" && dialog.inFlight && !matchesKey(data, Key.escape)) return true;
  // A Save writing the scheduled-task store: no second Save, and no Cancel to a list that has not seen it.
  if (dialog.type === "scheduled-task-form" && dialog.saving) return true;
  if ((dialog.type === "input" || dialog.type === "textarea") && dialog.inFlight) {
    if (dialog.type === "textarea" && matchesKey(data, Key.escape)) dialog.onCancelInFlight?.();
    return true;
  }

  if (dialog.type === "cleanup-warnings") {
    if (data === "j" || matchesKey(data, Key.down)) dialog.offset++;
    else if (data === "k" || matchesKey(data, Key.up)) dialog.offset = Math.max(0, dialog.offset - 1);
    else if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) ctx.closeDialog();
    ctx.tui?.requestRender();
    return true;
  }

  if (dialog.type === "help") {
    // Any key dismisses help
    ctx.closeDialog();
    return true;
  }

  // The Peers tab owns Escape for pairing, removal, and publishing.
  if (matchesKey(data, Key.escape) && dialog.type === "setup" && dialog.peers) {
    return handlePeersDialogInput(ctx, dialog.peers, data);
  }

  // Escape: permissions-editor in input mode exits input mode first.
  // Discard any in-progress chunked paste so its prefix can't leak.
  if (matchesKey(data, Key.escape) && dialog.type === "permissions-editor" && dialog.inputMode) {
    cancelPaste();
    dialog.inputMode = false;
    dialog.inputValue = "";
    ctx.tui?.requestRender();
    return true;
  }

  // Commit the delay and submit in one step. Escape keeps the draft.
  if (dialog.type === "textarea" && dialog.scheduleIndex !== undefined) {
    const index = dialog.scheduleIndex;
    const count = SEND_DELAYS_MINUTES.length;
    if (matchesKey(data, Key.escape)) dialog.scheduleIndex = undefined;
    else if (matchesKey(data, Key.up) || data === "k") dialog.scheduleIndex = (index + count - 1) % count;
    else if (matchesKey(data, Key.down) || data === "j") dialog.scheduleIndex = (index + 1) % count;
    else if (matchesKey(data, Key.enter)) {
      dialog.scheduleIndex = undefined;
      cancelPaste();
      dialog.onSubmit(dialog.buffer.getText(), SEND_DELAYS_MINUTES[index]);
    }
    ctx.tui?.requestRender();
    return true;
  }

  // An open `To:` list owns Escape: it collapses the list and keeps the dialog.
  if (matchesKey(data, Key.escape) && dialog.type === "textarea" && dialog.target?.open) {
    handleSendTargetKey(dialog.target, data);
    ctx.tui?.requestRender();
    return true;
  }

  // Escape cancels any dialog. Discard any in-progress chunked bracketed paste
  // so its buffered prefix can't leak into the next dialog or input field.
  if (matchesKey(data, Key.escape)) {
    cancelPaste();
    // multi-select / textarea support an optional onCancel callback so a
    // wizard step can roll back side effects already committed by an earlier
    // step (the team-creation wizard deletes the just-created team on Esc
    // from step 2) or emit a final status notice on Esc (step 3 textarea —
    // otherwise the wizard vanishes silently after a save the user can't
    // observe). The scheduled-task form and the Scheduled tab's delete
    // confirmation return to the Scheduled tab.
    if (dialog.type === "multi-select" || dialog.type === "textarea" || dialog.type === "confirm" || dialog.type === "scheduled-task-form") {
      const onCancel = dialog.onCancel;
      ctx.closeDialog();
      onCancel?.();
      return true;
    }
    ctx.closeDialog();
    return true;
  }

  if (dialog.type === "confirm") {
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
      const controls = dialog.checkbox
        ? ["cancel", "confirm", "checkbox"] as const
        : ["cancel", "confirm"] as const;
      const backwards = matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left);
      const index = controls.findIndex(control => control === dialog.focusedButton);
      dialog.focusedButton = controls[(index + (backwards ? -1 : 1) + controls.length) % controls.length]!;
      ctx.tui?.requestRender();
    } else if (data === " " && dialog.focusedButton === "checkbox" && dialog.checkbox) {
      dialog.checkbox.checked = !dialog.checkbox.checked;
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.enter)) {
      if (dialog.focusedButton === "confirm") {
        dialog.onYes();
      } else if (dialog.focusedButton === "cancel") {
        ctx.closeDialog();
        dialog.onCancel?.();
      }
    }
    return true;
  }

  if (dialog.type === "input") {
    if (matchesKey(data, Key.enter)) {
      // Flush any in-flight paste before submit so a late Ctrl+V clipboard read
      // cannot append to `dialog.value` after the send is launched and frozen.
      cancelPaste();
      dialog.onSubmit(dialog.value);
    } else if (matchesKey(data, Key.alt("backspace"))) {
      dialog.value = deleteWord(dialog.value);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.backspace) || data === "\x7f") {
      dialog.value = dialog.value.slice(0, -1);
      ctx.tui?.requestRender();
    } else {
      const sanitize = dialog.sanitize;
      const pasteApply = (text: string) => {
        const cleaned = sanitizePasteForSingleLine(text);
        dialog.value += sanitize ? sanitize(cleaned) : cleaned;
        ctx.tui?.requestRender();
      };
      const pasteText = resolvePasteText(data, pasteApply);
      if (pasteText !== null) {
        pasteApply(pasteText);
      } else if (data.length === 1 && data >= " ") {
        dialog.value += sanitize ? sanitize(data) : data;
        ctx.tui?.requestRender();
      }
    }
    return true;
  }

  if (dialog.type === "add-permission") {
    // Tab (or shift-Tab) moves focus between the text input and the toggle button.
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
      dialog.focused = dialog.focused === "input" ? "toggle" : "input";
      ctx.tui?.requestRender();
      return true;
    }
    if (dialog.focused === "toggle") {
      // Enter or Space activates the toggle button.
      if (matchesKey(data, Key.enter) || data === " ") {
        dialog.onToggleSpawn();
      }
      return true;
    }
    // focused === "input": behave exactly like the plain "input" dialog.
    if (matchesKey(data, Key.enter)) {
      dialog.onSubmit(dialog.value);
    } else if (matchesKey(data, Key.alt("backspace"))) {
      dialog.value = deleteWord(dialog.value);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.backspace) || data === "\x7f") {
      dialog.value = dialog.value.slice(0, -1);
      ctx.tui?.requestRender();
    } else {
      const pasteApply = (text: string) => {
        dialog.value += sanitizePasteForSingleLine(text);
        ctx.tui?.requestRender();
      };
      const pasteText = resolvePasteText(data, pasteApply);
      if (pasteText !== null) {
        pasteApply(pasteText);
      } else if (data.length === 1 && data >= " ") {
        dialog.value += data;
        ctx.tui?.requestRender();
      }
    }
    return true;
  }

  if (dialog.type === "select") {
    if (matchesKey(data, Key.down) || data === "j") {
      dialog.selectedIndex = Math.min(dialog.items.length - 1, dialog.selectedIndex + 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.up) || data === "k") {
      dialog.selectedIndex = Math.max(0, dialog.selectedIndex - 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.enter)) {
      dialog.onSelect(dialog.selectedIndex);
    }
    return true;
  }

  if (dialog.type === "multi-select") {
    if (matchesKey(data, Key.down) || data === "j") {
      dialog.selectedIndex = Math.min(dialog.items.length - 1, dialog.selectedIndex + 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.up) || data === "k") {
      dialog.selectedIndex = Math.max(0, dialog.selectedIndex - 1);
      ctx.tui?.requestRender();
    } else if (data === " ") {
      if (dialog.checked.length > dialog.selectedIndex) {
        dialog.checked[dialog.selectedIndex] = !dialog.checked[dialog.selectedIndex];
        ctx.tui?.requestRender();
      }
    } else if (matchesKey(data, Key.enter)) {
      const indices: number[] = [];
      for (let i = 0; i < dialog.checked.length; i++) {
        if (dialog.checked[i]) indices.push(i);
      }
      dialog.onSubmit(indices);
    }
    return true;
  }

  if (dialog.type === "textarea") {
    return handleTextareaDialog(ctx, dialog, data);
  }

  if (dialog.type === "new-agent-form") {
    return handleNewAgentFormDialog(ctx, dialog, data);
  }

  if (dialog.type === "move-agent") {
    return handleMoveAgentDialog(ctx, dialog, data);
  }

  if (dialog.type === "scheduled-task-form") {
    return handleScheduledTaskFormInput(ctx, dialog, data);
  }

  if (dialog.type === "folder-browser") {
    return handleFolderBrowserDialog(ctx, dialog, data);
  }

  if (dialog.type === "fuzzy") {
    return handleFuzzyDialog(ctx, dialog, data);
  }

  if (dialog.type === "setup") {
    return handleSetupDialog(ctx, dialog, data);
  }

  if (dialog.type === "permissions-editor") {
    return handlePermissionsEditorDialog(ctx, dialog, data);
  }

  return false;
}

// --- Textarea dialog ---

export function canSchedule(d: Extract<DialogState, { type: "textarea" }>): boolean {
  return !!d.allowSchedule && (!d.target || d.target.choice === "agent");
}

function handleTextareaDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "textarea" }>,
  data: string
): boolean {
  // Ctrl+A cycles the `To:` field's choice from any focus position, open list included
  if (d.target && matchesKey(data, Key.ctrl("a"))) {
    cycleSendTarget(d.target);
    if (d.focusedButton === "schedule" && !canSchedule(d)) d.focusedButton = "send";
    ctx.tui?.requestRender();
    return true;
  }

  const onAsyncRender = () => ctx.tui?.requestRender();

  const cycleForward: Array<typeof d.focusedButton> = [
    "text",
    "cancel",
    "send",
    ...(canSchedule(d) ? ["schedule" as const] : []),
    ...(d.onSendEsc ? ["esc" as const] : []),
    ...(d.target ? ["target" as const] : []),
  ];
  const nextFocus = (current: typeof d.focusedButton, dir: 1 | -1): typeof d.focusedButton => {
    const idx = cycleForward.indexOf(current);
    const len = cycleForward.length;
    return cycleForward[((idx + dir) % len + len) % len]!;
  };

  if (d.focusedButton === "text") {
    if (matchesKey(data, Key.tab)) {
      d.focusedButton = nextFocus("text", 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.shift("tab"))) {
      d.focusedButton = nextFocus("text", -1);
      ctx.tui?.requestRender();
    } else if (d.buffer.handleInput(data, onAsyncRender)) {
      ctx.tui?.requestRender();
    }
  } else if (d.focusedButton === "target") {
    // The field takes its own keys (open, move, commit, collapse) and swallows the
    // rest while its list is open; a key it leaves acts as on the buttons.
    if (d.target && handleSendTargetKey(d.target, data)) {
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      d.focusedButton = nextFocus("target", 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      d.focusedButton = nextFocus("target", -1);
      ctx.tui?.requestRender();
    } else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focusedButton = "text";
      ctx.tui?.requestRender();
    }
  } else if (d.focusedButton === "send") {
    if (matchesKey(data, Key.enter)) {
      // Flush any in-flight paste before submit so a late Ctrl+V clipboard read
      // cannot mutate the textarea buffer after the send is launched and frozen.
      cancelPaste();
      d.onSubmit(d.buffer.getText());
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      d.focusedButton = nextFocus("send", 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      d.focusedButton = nextFocus("send", -1);
      ctx.tui?.requestRender();
    } else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focusedButton = "text";
      ctx.tui?.requestRender();
    }
  } else if (d.focusedButton === "cancel") {
    if (matchesKey(data, Key.enter)) {
      // Same shape as the global Esc branch — close first, THEN invoke
      // onCancel. Required so a wizard step (e.g. step-3 textarea) can emit
      // a final notice on user cancel instead of vanishing silently.
      const onCancel = d.onCancel;
      ctx.closeDialog();
      onCancel?.();
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      d.focusedButton = nextFocus("cancel", 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      d.focusedButton = nextFocus("cancel", -1);
      ctx.tui?.requestRender();
    } else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focusedButton = "text";
      ctx.tui?.requestRender();
    }
  } else if (d.focusedButton === "schedule" || d.focusedButton === "esc") {
    if (d.focusedButton === "schedule" && (matchesKey(data, Key.enter) || matchesKey(data, Key.down) || data === " ")) {
      d.scheduleIndex = 0;
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.enter)) {
      d.onSendEsc?.();
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      d.focusedButton = nextFocus(d.focusedButton, 1);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      d.focusedButton = nextFocus(d.focusedButton, -1);
      ctx.tui?.requestRender();
    } else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focusedButton = "text";
      ctx.tui?.requestRender();
    }
  }
  return true;
}

// --- New agent form dialog ---

/** Keep an open draft on its selected peer id. A new target needs a fresh Create action. */
export function syncNewAgentMachine(form: Extract<DialogState, { type: "new-agent-form" }>): boolean {
  const machines = form.machines();
  const selected = machines.find(machine => machine.id === form.machine?.id) ?? machines[0] ?? null;
  const changed = selected?.id !== form.machine?.id;
  form.machine = selected;
  const hasPicker = machines.some(machine => machine.id !== null);
  if (changed) {
    form.machineChanged = true;
    form.focused = hasPicker ? "machine" : "agentType";
  } else if (!hasPicker && form.focused === "machine") {
    form.focused = "agentType";
  }
  return changed;
}

function canCreateAgent(form: Extract<DialogState, { type: "new-agent-form" }>): boolean {
  return !!form.machine && (form.machine.id === null || (form.remoteStartDenial === null && !form.otherRemoteStartPending)) && !!form.buffer.getText().trim();
}

/**
 * `M`'s dialog: the machine (←/→, Space, Shift+Space or ↑/↓ to change it),
 * then [ Cancel ] and [ Move ]; Tab moves between them, Esc cancels.
 */
function handleMoveAgentDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "move-agent" }>,
  data: string,
): boolean {
  const order: Array<typeof d.focused> = ["machine", "cancel", "move"];
  const focus = (delta: 1 | -1) => {
    d.focused = order[(order.indexOf(d.focused) + delta + order.length) % order.length]!;
  };
  const count = d.machines.length;
  if (matchesKey(data, Key.escape)) { ctx.closeDialog(); return true; }
  if (matchesKey(data, Key.tab)) focus(1);
  else if (matchesKey(data, Key.shift("tab"))) focus(-1);
  else if (d.focused === "machine") {
    if (matchesKey(data, Key.left) || matchesKey(data, Key.up) || matchesKey(data, Key.shift("space"))) d.machine = (d.machine - 1 + count) % count;
    else if (matchesKey(data, Key.right) || matchesKey(data, Key.down) || matchesKey(data, Key.space)) d.machine = (d.machine + 1) % count;
    else if (matchesKey(data, Key.enter)) d.focused = "move";
  } else if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
    d.focused = d.focused === "move" ? "cancel" : "move";
  } else if (matchesKey(data, Key.enter)) {
    if (d.focused === "cancel") ctx.closeDialog();
    else {
      const chosen = d.machines[d.machine]!;
      d.onMove(chosen.name, chosen.label);
    }
  }
  ctx.tui?.requestRender();
  return true;
}

/** The content of `M`'s dialog. */
export function buildMoveAgentContent(dialog: Extract<NonNullable<DialogState>, { type: "move-agent" }>, innerWidth: number): DialogContent {
  const chosen = dialog.machines[dialog.machine]!;
  const focused = dialog.focused === "machine";
  const cycle = dialog.machines.length > 1 ? ` ${DIM}[←/→ to change]${RESET}` : "";
  const machine = focused ? `${BOLD}${GREEN}To: ‹ ${chosen.label} ›${RESET}${cycle}` : `${DIM}To:${RESET} ‹ ${chosen.label} ›`;
  const cancel = dialog.focused === "cancel" ? `${BOLD}${GREEN}[ Cancel ]${RESET}` : `[ Cancel ]`;
  const move = dialog.focused === "move" ? `${BOLD}${GREEN}[ Move ]${RESET}` : `[ Move ]`;
  return {
    title: `Move ${dialog.agentLabel}`,
    contentLines: [truncateToWidth(machine, innerWidth, ""), "", `  ${cancel}   ${move}`],
  };
}

function handleNewAgentFormDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "new-agent-form" }>,
  data: string
): boolean {
  const focusOrder: Array<typeof d.focused> = ["name", "agentType", "prompt", "cancel", "create"];
  const machines = d.machines();
  if (machines.some(m => m.id !== null)) focusOrder.splice(1, 0, "machine");
  const createDisabled = () => !canCreateAgent(d);
  const onAsyncRender = () => ctx.tui?.requestRender();
  const nextFocus = () => {
    const idx = focusOrder.indexOf(d.focused);
    let next = (idx + 1) % focusOrder.length;
    if (focusOrder[next] === "create" && createDisabled()) next = (next + 1) % focusOrder.length;
    d.focused = focusOrder[next]!;
    ctx.tui?.requestRender();
  };
  const prevFocus = () => {
    const idx = focusOrder.indexOf(d.focused);
    let prev = (idx - 1 + focusOrder.length) % focusOrder.length;
    if (focusOrder[prev] === "create" && createDisabled()) prev = (prev - 1 + focusOrder.length) % focusOrder.length;
    d.focused = focusOrder[prev]!;
    ctx.tui?.requestRender();
  };

  if (d.focused === "name") {
    if (matchesKey(data, Key.tab)) { nextFocus(); }
    else if (matchesKey(data, Key.shift("tab"))) { prevFocus(); }
    else if (matchesKey(data, Key.enter)) { nextFocus(); }
    else if (matchesKey(data, Key.alt("backspace"))) {
      d.name = deleteWord(d.name);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.backspace) || data === "\x7f") {
      d.name = d.name.slice(0, -1);
      ctx.tui?.requestRender();
    } else {
      const namePasteApply = (text: string) => {
        d.name += sanitizeAgentNameInput(text.replace(/[\r\n]/g, "-"));
        ctx.tui?.requestRender();
      };
      const namePaste = resolvePasteText(data, namePasteApply);
      if (namePaste !== null) {
        namePasteApply(namePaste);
      } else if (data.length === 1 && data >= " ") {
        d.name += sanitizeAgentNameInput(data);
        ctx.tui?.requestRender();
      }
    }
  } else if (d.focused === "machine" || d.focused === "agentType") {
    const cycle = (delta: 1 | -1) => {
      const isMachine = d.focused === "machine";
      const n = isMachine ? machines.length : d.availableTypes.length;
      if (!n) return;
      const index = isMachine ? machines.findIndex(m => m.id === d.machine?.id) : d.availableTypes.indexOf(d.agentType);
      const next = index < 0 ? (delta > 0 ? 0 : n - 1) : (index + delta + n) % n;
      if (isMachine) {
        d.machine = machines[next]!;
        d.machineChanged = false;
      } else {
        d.agentType = d.availableTypes[next]!;
      }
      ctx.tui?.requestRender();
    };
    if (matchesKey(data, Key.tab)) { nextFocus(); }
    else if (matchesKey(data, Key.shift("tab"))) { prevFocus(); }
    // Left/Right also work on terminals that cannot distinguish Shift+Space.
    else if (matchesKey(data, Key.shift("space")) || matchesKey(data, Key.left)) { cycle(-1); }
    else if (matchesKey(data, Key.enter) || matchesKey(data, Key.space) || matchesKey(data, Key.right)) { cycle(1); }
  } else if (d.focused === "prompt") {
    if (matchesKey(data, Key.tab)) { nextFocus(); }
    else if (matchesKey(data, Key.shift("tab"))) { prevFocus(); }
    else if (d.buffer.handleInput(data, onAsyncRender)) {
      ctx.tui?.requestRender();
    }
  } else if (d.focused === "create") {
    if (matchesKey(data, Key.enter)) {
      const promptText = d.buffer.getText().trim();
      if (!createDisabled()) {
        d.onSubmit(d.name, d.agentType, promptText);
      }
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) { nextFocus(); }
    else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) { prevFocus(); }
    else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focused = "prompt";
      ctx.tui?.requestRender();
    }
  } else if (d.focused === "cancel") {
    if (matchesKey(data, Key.enter)) { ctx.closeDialog(); }
    else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) { nextFocus(); }
    else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) { prevFocus(); }
    else if (d.buffer.handleInput(data, onAsyncRender)) {
      d.focused = "prompt";
      ctx.tui?.requestRender();
    }
  }
  return true;
}

// --- Folder browser dialog ---

function handleFolderBrowserDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "folder-browser" }>,
  data: string
): boolean {
  const registeredPaths = new Set(ctx.repos.map((r) => r.path));
  const selectedItem = d.items[d.selectedIndex];
  const enabled = folderBrowserButtons(d, registeredPaths);
  const isEnabled = (focus: FolderBrowserFocus): boolean =>
    focus === "add" ? enabled.add : focus === "newRepo" ? enabled.newRepo : true;
  // Tab / Shift+Tab step through FOLDER_BROWSER_FOCUS_ORDER and skip disabled
  // buttons. "list" and "cancel" are always enabled, so the loop ends.
  const moveFocus = (dir: 1 | -1) => {
    const order = FOLDER_BROWSER_FOCUS_ORDER;
    let idx = order.indexOf(d.focused);
    do {
      idx = (idx + dir + order.length) % order.length;
    } while (!isEnabled(order[idx]!));
    d.focused = order[idx]!;
  };

  if (matchesKey(data, Key.down) || data === "j") {
    if (d.focused === "list") {
      d.selectedIndex = Math.min(d.items.length - 1, d.selectedIndex + 1);
      const maxVisible = FOLDER_BROWSER_HEIGHT;
      if (d.selectedIndex >= d.scrollOffset + maxVisible) {
        d.scrollOffset = d.selectedIndex - maxVisible + 1;
      }
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.up) || data === "k") {
    if (d.focused === "list") {
      d.selectedIndex = Math.max(0, d.selectedIndex - 1);
      if (d.selectedIndex < d.scrollOffset) {
        d.scrollOffset = d.selectedIndex;
      }
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.tab)) {
    moveFocus(1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.shift("tab"))) {
    moveFocus(-1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.enter)) {
    if (d.focused === "cancel") {
      ctx.closeDialog();
    } else if (d.focused === "add") {
      if (selectedItem && enabled.add) {
        ctx.closeDialog();
        d.onSelect(selectedItem.path);
      }
    } else if (d.focused === "newRepo") {
      if (selectedItem && enabled.newRepo) {
        ctx.closeDialog();
        d.onNewRepo(selectedItem.path);
      }
    } else {
      // Navigate into selected folder
      if (selectedItem) {
        buildFolderItems(selectedItem.path).then((newItems) => {
          const newIdx = newItems.findIndex((i) => i.path === selectedItem.path);
          d.currentPath = selectedItem.path;
          d.items = newItems;
          d.selectedIndex = newIdx !== -1 ? newIdx : 0;
          d.focused = "list";
          d.scrollOffset = Math.max(0, d.selectedIndex - 7);
          ctx.tui?.requestRender();
        });
      }
    }
  }
  return true;
}

// --- Setup dialog ---

function handleSetupDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "setup" }>,
  data: string
): boolean {
  if (d.peers && (peersDialogConfirmingPublish(d.peers) || isPasteInProgress())) return handlePeersDialogInput(ctx, d.peers, data);

  const count = SETUP_TAB_NAMES.length;
  if (matchesKey(data, Key.tab)) { d.onTabChange((d.tab + 1) % count); return true; }
  if (matchesKey(data, Key.shift("tab"))) { d.onTabChange((d.tab + count - 1) % count); return true; }

  // The Peers tab's id, code and name inputs take digits while focused; no other tab has a text field.
  const editing = d.peers !== undefined && peersDialogEditing(d.peers);
  if (!editing && data.length === 1 && data >= "1" && data <= String(count) && Number(data) - 1 !== d.tab) {
    d.onTabChange(Number(data) - 1);
    return true;
  }
  if (d.tab === PEERS_TAB) return d.peers ? handlePeersDialogInput(ctx, d.peers, data) : true;
  if (d.tab === SCHEDULED_TAB) return d.scheduled ? handleScheduledTabInput(ctx, d.scheduled, data) : true;

  // Tab 0: existing setup behavior
  if (d.tab === 0) {
    return handleSetupTab0(ctx, d, data);
  }

  // Tab 1: config editing
  return handleSetupConfigTab(ctx, d, data);
}

function handleSetupTab0(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "setup" }>,
  data: string
): boolean {
  const actionableIndices = d.items.map((item, i) => item.actionable ? i : -1).filter((i) => i !== -1);
  if (actionableIndices.length === 0) return true;

  // Find nearest actionable index when current selection isn't actionable
  const snapToNearest = (): number => {
    let best = actionableIndices[0]!;
    for (const idx of actionableIndices) {
      if (Math.abs(idx - d.selectedIndex) < Math.abs(best - d.selectedIndex)) best = idx;
    }
    return best;
  };

  if (matchesKey(data, Key.down) || data === "j") {
    const currentPos = actionableIndices.indexOf(d.selectedIndex);
    if (currentPos === -1) {
      d.selectedIndex = snapToNearest();
    } else if (currentPos < actionableIndices.length - 1) {
      d.selectedIndex = actionableIndices[currentPos + 1]!;
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.up) || data === "k") {
    const currentPos = actionableIndices.indexOf(d.selectedIndex);
    if (currentPos === -1) {
      d.selectedIndex = snapToNearest();
    } else if (currentPos > 0) {
      d.selectedIndex = actionableIndices[currentPos - 1]!;
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.enter)) {
    const item = d.items[d.selectedIndex];
    if (item && item.actionable) {
      d.onAction(item);
    }
  }
  return true;
}

function handleSetupConfigTab(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "setup" }>,
  data: string
): boolean {
  const items = d.configItems ?? [];
  if (items.length === 0) return true;
  const idx = d.configSelectedIndex ?? 0;

  if (matchesKey(data, Key.down) || data === "j") {
    d.configSelectedIndex = Math.min(items.length - 1, idx + 1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.up) || data === "k") {
    d.configSelectedIndex = Math.max(0, idx - 1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.enter)) {
    const item = items[idx];
    if (item) {
      d.onConfigAction?.(item);
    }
  }
  return true;
}

// --- Fuzzy dialog ---

export type FuzzyDialog = Extract<NonNullable<DialogState>, { type: "fuzzy" }>;

/** Match the items against the query again, after either changed, and select the first match. */
export function refilterFuzzyDialog(d: FuzzyDialog): void {
  const indices = fuzzyFilterIndices(d.searchItems ?? d.allItems, d.query);
  d.filteredIndices = indices;
  d.filteredItems = indices.map((i) => d.allItems[i]!);
  d.selectedIndex = 0;
}

function handleFuzzyDialog(
  ctx: DialogCtx,
  d: FuzzyDialog,
  data: string
): boolean {
  const refilter = () => refilterFuzzyDialog(d);
  if (matchesKey(data, Key.enter)) {
    if (d.filteredItems.length > 0) {
      const originalIndex = d.filteredIndices[d.selectedIndex] ?? 0;
      d.onSelect(originalIndex);
    }
  } else if (matchesKey(data, Key.down)) {
    if (d.filteredItems.length > 0) {
      d.selectedIndex = Math.min(d.filteredItems.length - 1, d.selectedIndex + 1);
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.up)) {
    d.selectedIndex = Math.max(0, d.selectedIndex - 1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.alt("backspace"))) {
    d.query = deleteWord(d.query);
    refilter();
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.backspace) || data === "\x7f") {
    d.query = d.query.slice(0, -1);
    refilter();
    ctx.tui?.requestRender();
  } else {
    const fuzzyPasteApply = (text: string) => {
      d.query += sanitizePasteForSingleLine(text);
      refilter();
      ctx.tui?.requestRender();
    };
    const fuzzyPaste = resolvePasteText(data, fuzzyPasteApply);
    if (fuzzyPaste !== null) {
      fuzzyPasteApply(fuzzyPaste);
    } else if (data.length === 1 && data >= " ") {
      d.query += data;
      refilter();
      ctx.tui?.requestRender();
    }
  }
  return true;
}

// --- Permissions editor dialog ---

const PERMS_VISIBLE_ROWS = 8;

function handlePermissionsEditorDialog(
  ctx: DialogCtx,
  d: Extract<NonNullable<DialogState>, { type: "permissions-editor" }>,
  data: string
): boolean {
  const currentList = d.tab === 0 ? d.allowList : d.denyList;
  const listCount = currentList.length;
  const maxFocus = listCount + 1; // items + Add + Done

  if (d.inputMode) {
    // Input mode: typing a new tool name
    if (matchesKey(data, Key.enter)) {
      if (d.inputValue.trim()) {
        currentList.push(d.inputValue.trim());
        d.inputValue = "";
      }
      d.inputMode = false;
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.alt("backspace"))) {
      d.inputValue = deleteWord(d.inputValue);
      ctx.tui?.requestRender();
    } else if (matchesKey(data, Key.backspace) || data === "\x7f") {
      d.inputValue = d.inputValue.slice(0, -1);
      ctx.tui?.requestRender();
    } else {
      const permPasteApply = (text: string) => {
        d.inputValue += sanitizePasteForSingleLine(text);
        ctx.tui?.requestRender();
      };
      const permPaste = resolvePasteText(data, permPasteApply);
      if (permPaste !== null) {
        permPasteApply(permPaste);
      } else if (data.length === 1 && data >= " ") {
        d.inputValue += data;
        ctx.tui?.requestRender();
      }
    }
    return true;
  }

  // List/navigation mode
  if (matchesKey(data, Key.left)) {
    // Switch to Allow tab
    if (d.tab !== 0) {
      d.tab = 0;
      d.focus = 0;
      d.scrollOffset = 0;
      ctx.tui?.requestRender();
    }
  } else if (matchesKey(data, Key.right)) {
    // Switch to Deny tab
    if (d.tab !== 1) {
      d.tab = 1;
      d.focus = 0;
      d.scrollOffset = 0;
      ctx.tui?.requestRender();
    }
  } else if (matchesKey(data, Key.down) || data === "j") {
    d.focus = Math.min(maxFocus, d.focus + 1);
    // Scroll if needed
    if (d.focus < listCount && d.focus >= d.scrollOffset + PERMS_VISIBLE_ROWS) {
      d.scrollOffset = d.focus - PERMS_VISIBLE_ROWS + 1;
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.up) || data === "k") {
    d.focus = Math.max(0, d.focus - 1);
    if (d.focus < d.scrollOffset) {
      d.scrollOffset = d.focus;
    }
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.enter)) {
    if (d.focus < listCount) {
      // Delete item
      currentList.splice(d.focus, 1);
      if (d.focus > 0 && d.focus >= currentList.length) {
        d.focus = Math.max(0, d.focus - 1);
      }
      // Clamp scroll offset after deletion
      d.scrollOffset = Math.min(d.scrollOffset, Math.max(0, currentList.length - PERMS_VISIBLE_ROWS));
      ctx.tui?.requestRender();
    } else if (d.focus === listCount) {
      // Add button — switch to input mode
      d.inputMode = true;
      d.inputValue = "";
      ctx.tui?.requestRender();
    } else {
      // Done button — save and close
      d.onSave(d.allowList, d.denyList);
    }
  } else if (matchesKey(data, Key.tab)) {
    d.focus = (d.focus + 1) % (maxFocus + 1);
    ctx.tui?.requestRender();
  } else if (matchesKey(data, Key.shift("tab"))) {
    d.focus = (d.focus - 1 + maxFocus + 1) % (maxFocus + 1);
    ctx.tui?.requestRender();
  }
  return true;
}

// --- Dialog rendering helpers (used by DialogOverlayComponent) ---

type DialogContent = { title: string; contentLines: string[] };

/** Render the textarea portion shared by textarea and new-agent-form dialogs. */
export function renderTextareaBlock(
  buffer: TextBuffer, innerWidth: number, showCursor: boolean
): { outputLines: string[]; hasScrollIndicator: boolean } {
  const lines = buffer.getLines();
  const visibleHeight = TEXTAREA_VISIBLE_HEIGHT;
  const textWidth = innerWidth - 2;
  const visualLines = wrapTextareaLines(lines, textWidth);
  const scrollOffset = Math.max(0, visualLines.length - visibleHeight);
  const outputLines: string[] = [];

  for (let i = 0; i < visibleHeight; i++) {
    const vlIdx = scrollOffset + i;
    if (vlIdx >= visualLines.length) {
      outputLines.push(" ".repeat(innerWidth));
      continue;
    }
    let lineText = visualLines[vlIdx]!;
    if (vlIdx === visualLines.length - 1 && showCursor) {
      lineText = lineText + "█";
    }
    lineText = truncateToWidth(lineText, innerWidth, "");
    const pad = Math.max(0, innerWidth - visibleWidth(lineText));
    outputLines.push(lineText + " ".repeat(pad));
  }

  return { outputLines, hasScrollIndicator: scrollOffset > 0 };
}

/** Max visible rows in the multi-select sliding window. Chosen larger than the
 *  fuzzy dialog's 5 because the user must navigate the full list here, but
 *  small enough that the dialog still fits a typical terminal even with the
 *  scroll indicators. */
export const MULTI_SELECT_MAX_VISIBLE = 10;

/** Build content for the multi-select dialog. Mirrors the `select` rendering
 *  but adds a `[x]` / `[ ]` checkbox prefix to each row so the user can see
 *  which entries are toggled. The highlighted row uses the same `> ` arrow
 *  prefix `select` does so the navigation cue is identical.
 *
 *  A sliding window of at most MULTI_SELECT_MAX_VISIBLE rows is shown, keeping
 *  the selectedIndex visible. When items are hidden above/below, dimmed
 *  `↑ N more` / `↓ N more` indicators render in their place — mirrors the
 *  folder-browser convention. */
export function buildMultiSelectContent(
  dialog: Extract<NonNullable<DialogState>, { type: "multi-select" }>,
  innerWidth: number
): DialogContent {
  const lines: string[] = [`${DIM}(j/k, Space toggles, Enter submits, Esc cancels)${RESET}`];
  const total = dialog.items.length;
  const maxVisible = MULTI_SELECT_MAX_VISIBLE;
  // Sliding window: clamp start so selectedIndex stays in range, and so we
  // don't waste rows past the end when the list is shorter than the window.
  let start = 0;
  if (total > maxVisible) {
    start = Math.max(0, Math.min(dialog.selectedIndex - Math.floor(maxVisible / 2), total - maxVisible));
  }
  const end = Math.min(total, start + maxVisible);
  if (start > 0) {
    lines.push(`${DIM}  ↑ ${start} more${RESET}`);
  }
  for (let i = start; i < end; i++) {
    const selected = i === dialog.selectedIndex;
    const arrow = selected ? `${GREEN}> ` : "  ";
    const reset = selected ? RESET : "";
    const box = dialog.checked[i] ? "[x]" : "[ ]";
    lines.push(truncateToWidth(`${arrow}${box} ${dialog.items[i]}${reset}`, innerWidth, ""));
  }
  const remaining = total - end;
  if (remaining > 0) {
    lines.push(`${DIM}  ↓ ${remaining} more${RESET}`);
  }
  const title = dialog.promptFor
    ? truncateToWidth(dialog.promptFor(dialog.checked), dialogTitleMaxWidth(innerWidth + 4), "…")
    : dialog.prompt;
  return { title, contentLines: lines };
}

/** Build content for the folder-browser dialog */
export function buildFolderBrowserContent(
  dialog: Extract<NonNullable<DialogState>, { type: "folder-browser" }>,
  innerWidth: number,
  registeredPaths: Set<string>
): DialogContent {
  const lines: string[] = [];
  const { items, selectedIndex, focused, scrollOffset } = dialog;

  const maxVisible = FOLDER_BROWSER_HEIGHT;
  let start = scrollOffset;
  if (selectedIndex < start) start = selectedIndex;
  if (selectedIndex >= start + maxVisible) start = selectedIndex - maxVisible + 1;
  let end = Math.min(items.length, start + maxVisible);
  if (start === 1) { start = 0; }
  if (items.length - end === 1 && end - start < maxVisible) { end = items.length; }

  if (start > 0) { lines.push(`${DIM}  ▲ ${start} more${RESET}`); }

  for (let i = start; i < end; i++) {
    const item = items[i]!;
    const isSelected = i === selectedIndex && focused === "list";
    let prefix: string;
    if (item.isAncestor) {
      prefix = item.depth === 0 ? "" : `${DIM}${"    ".repeat(item.depth - 1)}└── ${RESET}`;
    } else if (item.isCurrent) {
      prefix = item.depth === 0 ? "" : `${"    ".repeat(item.depth - 1)}└── `;
    } else {
      const isLast = i === items.length - 1;
      prefix = `${"    ".repeat(item.depth - 1)}${isLast ? "└── " : "├── "}`;
    }
    const isRegistered = registeredPaths.has(item.path);
    const gitSuffix = isRegistered
      ? ` ${DIM}(added)${RESET} ${DIM}✓${RESET}`
      : item.isGit ? ` ${DIM}(git)${RESET} ${GREEN}✓${RESET}` : "";
    const displayName = item.name + "/";
    const nameStr = item.isAncestor ? `${DIM}${displayName}${RESET}` : displayName;
    const line = `${prefix}${nameStr}${gitSuffix}`;

    if (isSelected) {
      const raw = truncateToWidth(`${BOLD} ${line} `, innerWidth, "");
      const pad = Math.max(0, innerWidth - visibleWidth(raw));
      const highlighted = raw.replaceAll(RESET, RESET + REVERSE);
      lines.push(`${REVERSE}${highlighted}${" ".repeat(pad)}${RESET}`);
    } else {
      lines.push(truncateToWidth(` ${line}`, innerWidth, ""));
    }
  }

  const remaining = items.length - end;
  if (remaining > 0) { lines.push(`${DIM}  ▼ ${remaining} more${RESET}`); }
  while (lines.length < FOLDER_BROWSER_HEIGHT + (start > 0 ? 1 : 0) + (remaining > 0 ? 1 : 0)) { lines.push(""); }

  const enabled = folderBrowserButtons(dialog, registeredPaths);
  const button = (label: string, focus: FolderBrowserFocus, isEnabled: boolean): string =>
    focused === focus
      ? `${BOLD}${GREEN}[ ${label} ]${RESET}`
      : isEnabled ? `[ ${label} ]` : `${DIM}[ ${label} ]${RESET}`;
  lines.push("");
  lines.push(`  ${button("Cancel", "cancel", true)}    ${button("New Repo", "newRepo", enabled.newRepo)}    ${button("Add", "add", enabled.add)}`);
  return { title: "Add Repository", contentLines: lines };
}

/** Build content for the new-agent-form dialog */
export function buildNewAgentFormContent(
  dialog: Extract<NonNullable<DialogState>, { type: "new-agent-form" }>,
  innerWidth: number
): DialogContent {
  const lines: string[] = [];

  const nameLabel = dialog.focused === "name" ? `${BOLD}Name:${RESET}` : `${DIM}Name:${RESET}`;
  const nameValue = dialog.focused === "name" ? `${dialog.name}█` : (dialog.name || `${DIM}(optional)${RESET}`);
  lines.push(`${nameLabel}  ${truncateToWidth(nameValue, innerWidth - 8, "")}`);

  const machines = dialog.machines();
  const cycleText = ` ${DIM}[Space/Enter/→ next, Shift+Space/← prev]${RESET}`;
  if (dialog.machine && machines.some(m => m.id !== null)) {
    const focused = dialog.focused === "machine";
    const line = focused ? `${BOLD}${GREEN}Machine: ${dialog.machine.name}${RESET}` : `${DIM}Machine:${RESET} ${dialog.machine.name}`;
    lines.push(truncateToWidth(line + (focused && machines.length > 1 ? cycleText : ""), innerWidth, ""));
  }
  if (!dialog.machine) {
    lines.push(...wordWrapLines(`No connected machine has ${dialog.repoName}`, innerWidth));
  } else if (dialog.machineChanged) {
    lines.push(...wordWrapLines(`Machine changed to ${dialog.machine.name}. Review before creating the agent.`, innerWidth));
  }
  const cycleHint = dialog.availableTypes.length > 1
    ? cycleText
    : "";
  const typeValue = dialog.agentType || "manager";
  const typeLabel = dialog.focused === "agentType"
    ? `${BOLD}${GREEN}Type: ${typeValue}${RESET}${cycleHint}`
    : `${DIM}Type:${RESET} ${typeValue}`;
  lines.push(truncateToWidth(typeLabel, innerWidth, ""));
  if (dialog.machine && dialog.machine.id !== null) {
    if (dialog.otherRemoteStartPending) lines.push(...wordWrapLines("A remote agent start is already pending", innerWidth));
    if (dialog.remoteStartDenial) lines.push(...wordWrapLines(dialog.remoteStartDenial, innerWidth));
  }
  lines.push("");

  const promptLabel = dialog.focused === "prompt" ? `${BOLD}Prompt:${RESET} ${DIM}(required)${RESET}` : `${DIM}Prompt: (required)${RESET}`;
  lines.push(promptLabel);

  const { outputLines, hasScrollIndicator } = renderTextareaBlock(dialog.buffer, innerWidth, dialog.focused === "prompt");
  lines.push(...outputLines);
  if (hasScrollIndicator) { lines.push(`${DIM}↑${RESET}`); }

  const createEnabled = canCreateAgent(dialog);
  const createLabel = dialog.focused === "create"
    ? (createEnabled ? `${BOLD}${GREEN}[ Create ]${RESET}` : `${BOLD}${DIM}[ Create ]${RESET}`)
    : (createEnabled ? `[ Create ]` : `${DIM}[ Create ]${RESET}`);
  const cancelLabel = dialog.focused === "cancel" ? `${BOLD}${GREEN}[ Cancel ]${RESET}` : `[ Cancel ]`;
  lines.push(`  ${cancelLabel}   ${createLabel}`);

  if (dialog.inFlight) lines.push(...wordWrapLines(`Starting agent on ${dialog.inFlight}… (Esc to dismiss)`, innerWidth));
  if (dialog.error) lines.push(...wordWrapLines(dialog.error, innerWidth).map(line => `${RED}${line}${RESET}`));
  return { title: `New Agent (${dialog.repoName})`, contentLines: lines };
}

const SETUP_TAB_NAMES = ["Hooks", "Config", "Peers", "Scheduled"];
export const PEERS_TAB = 2;
export const SCHEDULED_TAB = 3;

/** Build the tab bar for the setup dialog */
function buildTabBar(activeTab: number, innerWidth: number): string {
  const parts: string[] = [];
  for (let i = 0; i < SETUP_TAB_NAMES.length; i++) {
    const name = SETUP_TAB_NAMES[i]!;
    if (i === activeTab) {
      parts.push(`${BOLD}${GREEN}[${name}]${RESET}`);
    } else {
      parts.push(`${DIM}[${name}]${RESET}`);
    }
  }
  return truncateToWidth(parts.join("  "), innerWidth, "");
}

/** Build content for the setup dialog */
export function buildSetupContent(
  dialog: Extract<NonNullable<DialogState>, { type: "setup" }>,
  innerWidth: number,
  viewport: DialogViewport = process.stdout,
): DialogContent {
  const lines: string[] = [];
  lines.push(buildTabBar(dialog.tab, innerWidth));
  const hint = dialog.tab === PEERS_TAB ? "Tab/Shift+Tab: switch tabs"
    : dialog.tab === SCHEDULED_TAB ? "1-4/Tab: tabs, j/k: move, a: add, Enter: edit, x: delete"
    : "1-4/Tab: tabs, j/k: move, Enter: toggle/edit, Esc: close";
  if (!dialog.peers || !peersDialogConfirmingPublish(dialog.peers)) {
    lines.push(...wordWrapLines(`(${hint})`, innerWidth).map(line => `${DIM}${line}${RESET}`));
  }
  lines.push("");

  if (dialog.settingsMessage) {
    lines.push(...wordWrapLines(dialog.settingsMessage, innerWidth));
  } else if (dialog.tab === 0) {
    buildSetupTab0Content(dialog, lines, innerWidth);
  } else if (dialog.tab === PEERS_TAB) {
    const room = (viewport.rows || 24) - 2 - lines.length;
    lines.push(...(dialog.peers ? buildPeersDialogContent(dialog.peers, innerWidth, room, viewport) : ["Peering is not available here"]));
  } else if (dialog.tab === SCHEDULED_TAB) {
    if (dialog.scheduled) lines.push(...buildScheduledTabContent(dialog.scheduled, innerWidth, (process.stdout.rows || 24) - 2 - lines.length));
  } else {
    buildConfigTabContent(dialog, lines, innerWidth);
  }

  return { title: SETUP_TAB_NAMES[dialog.tab] ?? "Setup", contentLines: lines };
}

function buildSetupTab0Content(
  dialog: Extract<NonNullable<DialogState>, { type: "setup" }>,
  lines: string[],
  innerWidth: number
): void {
  for (let i = 0; i < dialog.items.length; i++) {
    const item = dialog.items[i]!;
    const isSelected = i === dialog.selectedIndex;

    // Checkbox items (safety-hooks, intercept-hook)
    const installed = item.value === "installed";
    const partial = item.value === "partial";
    const checkbox = installed ? "[x]" : partial ? "[~]" : "[ ]";
    const label = `${checkbox} ${item.label}`;
    if (isSelected) {
      lines.push(truncateToWidth(`${GREEN}> ${BOLD}${label}${RESET}`, innerWidth, ""));
    } else {
      lines.push(truncateToWidth(`  ${label}`, innerWidth, ""));
    }
    lines.push(truncateToWidth(`  ${DIM}${item.description}${RESET}`, innerWidth, ""));
    lines.push("");
  }
}

function buildConfigTabContent(
  dialog: Extract<NonNullable<DialogState>, { type: "setup" }>,
  lines: string[],
  innerWidth: number
): void {
  const items = dialog.configItems ?? [];
  const selectedIdx = dialog.configSelectedIndex ?? 0;

  if (items.length === 0) {
    lines.push(`${DIM}No configuration keys found${RESET}`);
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const isSelected = i === selectedIdx;

    let valueStr: string;
    if (item.sensitive) {
      valueStr = item.value ? `${DIM}(configured)${RESET}` : `${DIM}(not set)${RESET}`;
    } else if (item.value === undefined || item.value === null) {
      valueStr = `${DIM}(not set)${RESET}`;
    } else if (item.type === "boolean") {
      valueStr = item.value ? `${GREEN}true${RESET}` : "false";
    } else if (item.type === "string[]") {
      const arr = item.value as string[];
      valueStr = arr.length > 0 ? arr.join(", ") : `${DIM}[]${RESET}`;
    } else {
      valueStr = String(item.value);
    }

    const sourceStr = item.issue ? "(needs repair)" : item.source !== "default"
      ? `${DIM}(${item.source})${RESET}`
      : `${DIM}(default)${RESET}`;

    const label = `${item.key}: ${valueStr} ${sourceStr}`;
    if (isSelected) {
      lines.push(truncateToWidth(`${GREEN}> ${BOLD}${item.key}${RESET}: ${valueStr} ${sourceStr}`, innerWidth, ""));
    } else {
      lines.push(truncateToWidth(`  ${label}`, innerWidth, ""));
    }
  }
}

/** Build content for the permissions editor dialog */
export function buildPermissionsEditorContent(
  dialog: Extract<NonNullable<DialogState>, { type: "permissions-editor" }>,
  innerWidth: number
): DialogContent {
  const lines: string[] = [];

  // Title from roleKey: "permissions.repo" → "Repo Permissions"
  const roleName = dialog.roleKey.split(".").pop() ?? "";
  const title = `${roleName.charAt(0).toUpperCase()}${roleName.slice(1)} Permissions`;

  // Tab bar: Allow / Deny
  const allowTab = dialog.tab === 0
    ? `${BOLD}${GREEN}[Allow]${RESET}`
    : `${DIM}[Allow]${RESET}`;
  const denyTab = dialog.tab === 1
    ? `${BOLD}${GREEN}[Deny]${RESET}`
    : `${DIM}[Deny]${RESET}`;
  lines.push(truncateToWidth(`  ${allowTab}    ${denyTab}    ${DIM}(←/→: switch)${RESET}`, innerWidth, ""));
  lines.push(`${DIM}${"─".repeat(innerWidth)}${RESET}`);

  const currentList = dialog.tab === 0 ? dialog.allowList : dialog.denyList;
  const listCount = currentList.length;

  // Visible window of list items
  let start = dialog.scrollOffset;
  const end = Math.min(listCount, start + PERMS_VISIBLE_ROWS);

  for (let i = start; i < end; i++) {
    const item = currentList[i]!;
    const isFocused = !dialog.inputMode && dialog.focus === i;
    const maxItemWidth = innerWidth - 8;
    const displayItem = item.length > maxItemWidth ? item.slice(0, maxItemWidth - 2) + ".." : item;
    const pad = Math.max(0, innerWidth - displayItem.length - 10);
    if (isFocused) {
      lines.push(truncateToWidth(`${GREEN}> ${BOLD}${displayItem}${RESET}${" ".repeat(pad)}${DIM}[Del]${RESET}`, innerWidth, ""));
    } else {
      lines.push(truncateToWidth(`  ${displayItem}${" ".repeat(pad + 2)}${DIM}[Del]${RESET}`, innerWidth, ""));
    }
  }

  // Pad empty rows
  for (let i = end - start; i < PERMS_VISIBLE_ROWS; i++) {
    lines.push("");
  }

  // Add input field
  const addFocused = !dialog.inputMode && dialog.focus === listCount;
  if (dialog.inputMode) {
    const displayInput = `${dialog.inputValue}█`;
    lines.push(truncateToWidth(`  Add: ${BOLD}${displayInput}${RESET}`, innerWidth, ""));
  } else {
    const addLabel = addFocused
      ? `${GREEN}> ${BOLD}Add:${RESET} ${DIM}(press Enter to type)${RESET}  ${GREEN}${BOLD}[+]${RESET}`
      : `  Add: ${DIM}(press Enter to type)${RESET}  [+]`;
    lines.push(truncateToWidth(addLabel, innerWidth, ""));
  }

  lines.push("");

  // Done button
  const doneFocused = !dialog.inputMode && dialog.focus === listCount + 1;
  const doneLabel = doneFocused
    ? `${BOLD}${GREEN}[ Done ]${RESET}`
    : `[ Done ]`;
  const donePad = Math.max(0, Math.floor((innerWidth - 8) / 2));
  lines.push(`${" ".repeat(donePad)}${doneLabel}`);

  return { title, contentLines: lines };
}
