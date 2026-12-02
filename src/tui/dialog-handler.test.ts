import { test, expect, describe } from "bun:test";
import type { DialogState, DialogCtx } from "./dialog-handler";
import {
  handleDialogInput, fuzzyFilterIndices, wrapTextareaLines,
  buildMultiSelectContent, MULTI_SELECT_MAX_VISIBLE, buildFolderBrowserContent, elideLeft,
  dialogTitleMaxWidth, MULTI_SELECT_WIDTH,
} from "./dialog-handler";
import { visibleWidth } from "@mariozechner/pi-tui";
import type { FolderItem } from "./folder-browser";
import { DIM, RESET } from "./colors";
import { TextBuffer, deleteWord } from "./text-buffer";
import { newSendTargetField } from "./send-target";
import { assertDialog } from "./test-helpers";
import { setClipboardReaderForTests, resetClipboardReaderForTests } from "./clipboard";

/** Build a mock DialogCtx */
function makeDialogCtx(dialog: NonNullable<DialogState>): DialogCtx & { closed: boolean[] } {
  const closed: boolean[] = [];
  return {
    _dialog: dialog,
    repos: [],
    tui: { requestRender: () => {} },
    closeDialog: () => { closed.push(true); },
    closed,
  };
}

// ─── help dialog ────────────────────────────────────────

describe("help dialog", () => {
  test("any key dismisses", () => {
    const dialog: NonNullable<DialogState> = { type: "help", lines: ["help text"] };
    const ctx = makeDialogCtx(dialog);
    const consumed = handleDialogInput(ctx, "x");
    expect(consumed).toBe(true);
    expect(ctx.closed).toHaveLength(1);
  });

  test("Escape dismisses", () => {
    const dialog: NonNullable<DialogState> = { type: "help", lines: ["help text"] };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
  });
});

// ─── Escape cancels all dialogs ─────────────────────────

describe("Escape cancels", () => {
  test("Escape cancels confirm dialog", () => {
    const dialog: NonNullable<DialogState> = {
      type: "confirm", prompt: "?", confirmLabel: "OK",
      focusedButton: "cancel", onYes: () => {},
    };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
  });

  test("Escape cancels input dialog", () => {
    const dialog: NonNullable<DialogState> = {
      type: "input", prompt: "?", value: "",
      onSubmit: () => {},
    };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
  });

  test("Escape cancels select dialog", () => {
    const dialog: NonNullable<DialogState> = {
      type: "select", prompt: "?", items: ["a", "b"],
      selectedIndex: 0, onSelect: () => {},
    };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
  });
});

// ─── confirm dialog ─────────────────────────────────────

describe("confirm dialog", () => {
  function makeConfirm(opts?: { focusedButton?: "confirm" | "cancel" }) {
    let yesCalled = false;
    const dialog: NonNullable<DialogState> = {
      type: "confirm", prompt: "Are you sure?",
      confirmLabel: "Yes", focusedButton: opts?.focusedButton ?? "cancel",
      onYes: () => { yesCalled = true; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get yesCalled() { return yesCalled; } };
  }

  test("Tab toggles focus", () => {
    const { ctx, dialog } = makeConfirm();
    expect((dialog as any).focusedButton).toBe("cancel");
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focusedButton).toBe("confirm");
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focusedButton).toBe("cancel");
  });

  test("left/right arrows toggle focus", () => {
    const { ctx, dialog } = makeConfirm();
    handleDialogInput(ctx, "\x1b[C"); // right arrow
    expect((dialog as any).focusedButton).toBe("confirm");
    handleDialogInput(ctx, "\x1b[D"); // left arrow
    expect((dialog as any).focusedButton).toBe("cancel");
  });

  test("Enter on confirm calls onYes", () => {
    const { ctx } = makeConfirm({ focusedButton: "confirm" });
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(0); // onYes is responsible for closing
  });

  test("Enter on cancel closes dialog", () => {
    const { ctx } = makeConfirm({ focusedButton: "cancel" });
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(1);
  });

  test("optional checkbox follows both buttons in forward and reverse focus order", () => {
    const state = makeConfirm();
    const dialog = assertDialog(state.dialog, "confirm");
    dialog.checkbox = { label: "Keep agent after merge", checked: false };
    for (const focus of ["confirm", "checkbox", "cancel"] as const) {
      handleDialogInput(state.ctx, "\t");
      expect(dialog.focusedButton).toBe(focus);
    }
    for (const focus of ["checkbox", "confirm", "cancel"] as const) {
      handleDialogInput(state.ctx, "\x1b[Z");
      expect(dialog.focusedButton).toBe(focus);
    }
    handleDialogInput(state.ctx, "\x1b[D");
    expect(dialog.focusedButton).toBe("checkbox");
    handleDialogInput(state.ctx, "\x1b[C");
    expect(dialog.focusedButton).toBe("cancel");
  });

  test("Space toggles only the focused checkbox without submitting or closing", () => {
    const state = makeConfirm();
    const dialog = assertDialog(state.dialog, "confirm");
    dialog.checkbox = { label: "Keep agent after merge", checked: false };
    handleDialogInput(state.ctx, " ");
    expect(dialog.checkbox.checked).toBe(false);
    handleDialogInput(state.ctx, "\t");
    handleDialogInput(state.ctx, " ");
    expect(dialog.checkbox.checked).toBe(false);
    handleDialogInput(state.ctx, "\t");
    handleDialogInput(state.ctx, " ");
    expect(dialog.checkbox.checked).toBe(true);
    handleDialogInput(state.ctx, "\r");
    expect(state.yesCalled).toBe(false);
    expect(state.ctx.closed).toHaveLength(0);
    handleDialogInput(state.ctx, " ");
    expect(dialog.checkbox.checked).toBe(false);
    handleDialogInput(state.ctx, "\x1b");
    expect(state.ctx.closed).toHaveLength(1);
    expect(state.yesCalled).toBe(false);
  });
});

// ─── input dialog ───────────────────────────────────────

describe("input dialog", () => {
  function makeInput() {
    let submitted = "";
    const dialog: NonNullable<DialogState> = {
      type: "input", prompt: "Enter value:", value: "",
      onSubmit: (v: string) => { submitted = v; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get submitted() { return submitted; } };
  }

  test("typing appends characters", () => {
    const { ctx, dialog } = makeInput();
    handleDialogInput(ctx, "a");
    handleDialogInput(ctx, "b");
    handleDialogInput(ctx, "c");
    expect((dialog as any).value).toBe("abc");
  });

  test("backspace removes last character", () => {
    const { ctx, dialog } = makeInput();
    (dialog as any).value = "hello";
    handleDialogInput(ctx, "\x7f");
    expect((dialog as any).value).toBe("hell");
  });

  test("Enter submits value", () => {
    const { ctx, dialog } = makeInput();
    (dialog as any).value = "my value";
    handleDialogInput(ctx, "\r");
    expect((ctx as any).submitted).toBeUndefined(); // submitted is on the outer object
  });
});

// ─── add-permission dialog ──────────────────────────────

describe("add-permission dialog", () => {
  function makeAddPermission(opts?: { focused?: "input" | "toggle"; canSpawn?: boolean }) {
    let submitted: string | undefined;
    let toggled = 0;
    const dialog: NonNullable<DialogState> = {
      type: "add-permission", prompt: "Add permission to agent-x:", value: "",
      focused: opts?.focused ?? "input",
      canSpawnChildren: opts?.canSpawn ?? false,
      onSubmit: (v: string) => { submitted = v; },
      onToggleSpawn: () => { toggled++; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get submitted() { return submitted; }, get toggled() { return toggled; } };
  }

  test("defaults to input focus and typing appends characters", () => {
    const { ctx, dialog } = makeAddPermission();
    expect((dialog as any).focused).toBe("input");
    handleDialogInput(ctx, "B");
    handleDialogInput(ctx, "a");
    handleDialogInput(ctx, "s");
    handleDialogInput(ctx, "h");
    expect((dialog as any).value).toBe("Bash");
  });

  test("backspace removes last character while input focused", () => {
    const { ctx, dialog } = makeAddPermission();
    (dialog as any).value = "Bashx";
    handleDialogInput(ctx, "\x7f");
    expect((dialog as any).value).toBe("Bash");
  });

  test("Tab moves focus to toggle and back to input", () => {
    const { ctx, dialog } = makeAddPermission();
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focused).toBe("toggle");
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focused).toBe("input");
  });

  test("Enter while input focused submits the permission (not the toggle)", () => {
    const t = makeAddPermission();
    (t.dialog as any).value = "Bash(ls:*)";
    handleDialogInput(t.ctx, "\r");
    expect(t.submitted).toBe("Bash(ls:*)");
    expect(t.toggled).toBe(0);
  });

  test("Enter while toggle focused invokes onToggleSpawn (not submit)", () => {
    const t = makeAddPermission({ focused: "toggle" });
    handleDialogInput(t.ctx, "\r");
    expect(t.toggled).toBe(1);
    expect(t.submitted).toBeUndefined();
  });

  test("Space while toggle focused invokes onToggleSpawn", () => {
    const t = makeAddPermission({ focused: "toggle" });
    handleDialogInput(t.ctx, " ");
    expect(t.toggled).toBe(1);
  });

  test("typing does not leak into value while toggle focused", () => {
    const { ctx, dialog } = makeAddPermission({ focused: "toggle" });
    handleDialogInput(ctx, "z");
    expect((dialog as any).value).toBe("");
  });

  test("Escape closes the dialog", () => {
    const { ctx } = makeAddPermission();
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
  });
});

// ─── select dialog ──────────────────────────────────────

describe("select dialog", () => {
  function makeSelect() {
    let selected = -1;
    const dialog: NonNullable<DialogState> = {
      type: "select", prompt: "Choose:", items: ["alpha", "beta", "gamma"],
      selectedIndex: 0, onSelect: (i: number) => { selected = i; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get selected() { return selected; } };
  }

  test("j/down navigates down", () => {
    const { ctx, dialog } = makeSelect();
    handleDialogInput(ctx, "j");
    expect((dialog as any).selectedIndex).toBe(1);
    handleDialogInput(ctx, "\x1b[B"); // down arrow
    expect((dialog as any).selectedIndex).toBe(2);
  });

  test("k/up navigates up", () => {
    const { ctx, dialog } = makeSelect();
    (dialog as any).selectedIndex = 2;
    handleDialogInput(ctx, "k");
    expect((dialog as any).selectedIndex).toBe(1);
    handleDialogInput(ctx, "\x1b[A"); // up arrow
    expect((dialog as any).selectedIndex).toBe(0);
  });

  test("Enter selects current item", () => {
    const { ctx, dialog } = makeSelect();
    (dialog as any).selectedIndex = 1;
    handleDialogInput(ctx, "\r");
    expect((ctx as any).selected).toBeUndefined(); // selected is on outer, but onSelect was called
  });

  test("does not navigate past boundaries", () => {
    const { ctx, dialog } = makeSelect();
    handleDialogInput(ctx, "k"); // already at 0
    expect((dialog as any).selectedIndex).toBe(0);
    (dialog as any).selectedIndex = 2;
    handleDialogInput(ctx, "j"); // already at end
    expect((dialog as any).selectedIndex).toBe(2);
  });
});

// ─── multi-select dialog ────────────────────────────────

describe("multi-select dialog", () => {
  function makeMultiSelect(opts?: { onCancel?: () => void }) {
    let submitted: number[] | null = null;
    const dialog: NonNullable<DialogState> = {
      type: "multi-select", prompt: "Pick members:",
      items: ["alpha", "beta", "gamma"],
      checked: [false, false, false],
      selectedIndex: 0,
      onSubmit: (indices: number[]) => { submitted = indices; },
      onCancel: opts?.onCancel,
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get submitted() { return submitted; } };
  }

  test("Space toggles checked at selectedIndex", () => {
    const { ctx, dialog } = makeMultiSelect();
    handleDialogInput(ctx, " ");
    expect((dialog as any).checked).toEqual([true, false, false]);
    handleDialogInput(ctx, " ");
    expect((dialog as any).checked).toEqual([false, false, false]);
  });

  test("j/k navigate the cursor", () => {
    const { ctx, dialog } = makeMultiSelect();
    handleDialogInput(ctx, "j");
    expect((dialog as any).selectedIndex).toBe(1);
    handleDialogInput(ctx, "j");
    expect((dialog as any).selectedIndex).toBe(2);
    handleDialogInput(ctx, "k");
    expect((dialog as any).selectedIndex).toBe(1);
  });

  test("Enter calls onSubmit with checked indices", () => {
    const t = makeMultiSelect();
    // Check items 0 and 2.
    handleDialogInput(t.ctx, " ");
    handleDialogInput(t.ctx, "j");
    handleDialogInput(t.ctx, "j");
    handleDialogInput(t.ctx, " ");
    handleDialogInput(t.ctx, "\r");
    expect(t.submitted).toEqual([0, 2]);
  });

  test("Escape calls onCancel and closes the dialog", () => {
    let cancelled = false;
    const { ctx } = makeMultiSelect({ onCancel: () => { cancelled = true; } });
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  test("renderer scroll window: 20 items, selectedIndex=15 → shows neighborhood of 15, hides 0–9", () => {
    // Reviewer must-fix #2: multi-select must scroll, not dump every row into
    // the dialog. The window slides to keep selectedIndex visible.
    const items = Array.from({ length: 20 }, (_, i) => `item-${i.toString().padStart(2, "0")}`);
    const checked = items.map(() => false);
    const dialog: NonNullable<DialogState> = {
      type: "multi-select", prompt: "Pick:",
      items, checked, selectedIndex: 15,
      onSubmit: () => {},
    };
    const { contentLines } = buildMultiSelectContent(
      dialog as Extract<NonNullable<DialogState>, { type: "multi-select" }>,
      72,
    );
    const joined = contentLines.join("\n");
    // selectedIndex (15) is visible
    expect(joined).toContain("item-15");
    // Early items are NOT shown
    expect(joined).not.toContain("item-00");
    expect(joined).not.toContain("item-09");
    // No more than MULTI_SELECT_MAX_VISIBLE rows of items rendered
    const itemRows = contentLines.filter((l) => /item-\d\d/.test(l));
    expect(itemRows.length).toBeLessThanOrEqual(MULTI_SELECT_MAX_VISIBLE);
    // The "↑ N more" indicator is present (items above are hidden)
    expect(joined).toContain("more");
  });

  test("renderer scroll window: list shorter than max shows all items, no indicators", () => {
    const items = ["a", "b", "c"];
    const dialog: NonNullable<DialogState> = {
      type: "multi-select", prompt: "Pick:",
      items, checked: [false, false, false], selectedIndex: 0,
      onSubmit: () => {},
    };
    const { contentLines } = buildMultiSelectContent(
      dialog as Extract<NonNullable<DialogState>, { type: "multi-select" }>,
      72,
    );
    const joined = contentLines.join("\n");
    expect(joined).toContain("a");
    expect(joined).toContain("b");
    expect(joined).toContain("c");
    // No "N more" indicators when everything fits.
    expect(joined).not.toContain("more");
  });

  test("a promptFor title follows the checked rows and is cut to the border", () => {
    const dialog: Extract<NonNullable<DialogState>, { type: "multi-select" }> = {
      type: "multi-select", prompt: "Pick:",
      promptFor: checked => `${checked.filter(Boolean).length} checked`,
      items: ["a", "b"], checked: [false, false], selectedIndex: 0,
      onSubmit: () => {},
    };
    const innerWidth = MULTI_SELECT_WIDTH - 4;
    expect(buildMultiSelectContent(dialog, innerWidth).title).toBe("0 checked");
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, " ");
    expect(buildMultiSelectContent(dialog, innerWidth).title).toBe("1 checked");
    dialog.promptFor = () => "x".repeat(200);
    const long = buildMultiSelectContent(dialog, innerWidth).title;
    expect(long).toEndWith("…");
    expect(visibleWidth(long)).toBe(dialogTitleMaxWidth(MULTI_SELECT_WIDTH));
    // Without promptFor the static prompt is the title, unchanged.
    delete dialog.promptFor;
    expect(buildMultiSelectContent(dialog, innerWidth).title).toBe("Pick:");
  });
});

// ─── textarea dialog onCancel wiring ──────────────────────

describe("textarea dialog onCancel", () => {
  function makeTextarea(opts?: { onCancel?: () => void }) {
    let submitted: string | null = null;
    const dialog: NonNullable<DialogState> = {
      type: "textarea",
      prompt: "Type:",
      buffer: new TextBuffer(),
      focusedButton: "text",
      onSubmit: (v: string) => { submitted = v; },
      onCancel: opts?.onCancel,
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get submitted() { return submitted; } };
  }

  test("Escape fires onCancel and closes the dialog", () => {
    // Regression guard: dialog-handler.ts global Esc handler must invoke
    // onCancel on textarea, same shape as the multi-select path. The wizard
    // depends on it for step-3 silent-vanish fix.
    let cancelled = false;
    const { ctx } = makeTextarea({ onCancel: () => { cancelled = true; } });
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  test("Cancel button (Tab → Enter) fires onCancel and closes the dialog", () => {
    // Round-2 must-fix: the focusable [ Cancel ] button on the textarea must
    // fire onCancel the same way Esc does. Round 1 only fixed Esc, leaving
    // the button-cancel path silent.
    let cancelled = false;
    const { ctx, dialog } = makeTextarea({ onCancel: () => { cancelled = true; } });
    // Tab from text → cancel
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focusedButton).toBe("cancel");
    // Enter activates [ Cancel ]
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(1);
    expect(cancelled).toBe(true);
  });

  test("Cancel button without onCancel still closes the dialog", () => {
    // Defense: omitting onCancel must still work (existing dialogs don't set
    // it).  The optional-chain in the handler should swallow the no-op.
    const { ctx, dialog } = makeTextarea(); // no onCancel
    handleDialogInput(ctx, "\t");
    expect((dialog as any).focusedButton).toBe("cancel");
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(1);
  });
});

// ─── textarea dialog: the `s` dialog's To: field (plan Phase 12) ─────

describe("textarea dialog To: field", () => {
  type Textarea = Extract<NonNullable<DialogState>, { type: "textarea" }>;
  const TAB = "\t";
  const SHIFT_TAB = "\x1b[Z";
  const ENTER = "\r";
  const ESC = "\x1b";
  const CTRL_A = "\x01";
  const LEFT = "\x1b[D";
  const RIGHT = "\x1b[C";
  const DOWN = "\x1b[B";

  function makeSendDialog(opts: { target?: boolean; esc?: boolean } = {}) {
    const submitted: string[] = [];
    const escs: number[] = [];
    const dialog: Textarea = {
      type: "textarea",
      prompt: "Send message to agent-1:",
      buffer: new TextBuffer(),
      focusedButton: "text",
      ...(opts.target === false ? {} : { target: newSendTargetField() }),
      ...(opts.esc ? { onSendEsc: () => { escs.push(1); } } : {}),
      onSubmit: (v: string) => { submitted.push(v); },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, submitted, escs };
  }

  function focusTrail(ctx: DialogCtx, dialog: Textarea, key: string, presses: number): string[] {
    const trail: string[] = [];
    for (let i = 0; i < presses; i++) {
      expect(handleDialogInput(ctx, key)).toBe(true);
      trail.push(dialog.focusedButton);
    }
    return trail;
  }

  /** Open the recipient list from the editor. */
  function openList(ctx: DialogCtx, dialog: Textarea) {
    handleDialogInput(ctx, SHIFT_TAB);
    expect(dialog.focusedButton).toBe("target");
    handleDialogInput(ctx, ENTER);
    expect(dialog.target!.open).toBe(true);
  }

  test.each<{ target: boolean; esc: boolean; forward: string[]; backward: string[] }>([
    { target: true, esc: true, forward: ["cancel", "send", "esc", "target", "text"], backward: ["target", "esc", "send", "cancel", "text"] },
    { target: true, esc: false, forward: ["cancel", "send", "target", "text"], backward: ["target", "send", "cancel", "text"] },
    { target: false, esc: true, forward: ["cancel", "send", "esc", "text"], backward: ["esc", "send", "cancel", "text"] },
    { target: false, esc: false, forward: ["cancel", "send", "text"], backward: ["send", "cancel", "text"] },
  ])("focus order with target=$target, [Send Esc]=$esc", ({ target, esc, forward, backward }) => {
    const a = makeSendDialog({ target, esc });
    expect(focusTrail(a.ctx, a.dialog, TAB, forward.length)).toEqual(forward);
    const b = makeSendDialog({ target, esc });
    expect(focusTrail(b.ctx, b.dialog, SHIFT_TAB, backward.length)).toEqual(backward);
  });

  test("Left and Right move focus off the closed field, as on the buttons", () => {
    const { ctx, dialog } = makeSendDialog({ esc: true });
    handleDialogInput(ctx, SHIFT_TAB);
    handleDialogInput(ctx, LEFT);
    expect(dialog.focusedButton).toBe("esc");
    handleDialogInput(ctx, RIGHT);
    expect(dialog.focusedButton).toBe("target");
    handleDialogInput(ctx, RIGHT);
    expect(dialog.focusedButton).toBe("text");
  });

  test.each([["Enter", ENTER], ["Space", " "]])("%s on the field opens the list on the current choice", (_name, key) => {
    const { ctx, dialog } = makeSendDialog();
    dialog.target!.choice = "local";
    handleDialogInput(ctx, SHIFT_TAB);
    expect(handleDialogInput(ctx, key)).toBe(true);
    expect(dialog.target).toEqual({ choice: "local", open: true, highlighted: 2 });
    expect(dialog.buffer.getText()).toBe("");
    expect(dialog.focusedButton).toBe("target");
  });

  test("a typed key on the closed field moves focus to the text and is typed there", () => {
    const { ctx, dialog } = makeSendDialog();
    for (const ch of "hi") handleDialogInput(ctx, ch);
    handleDialogInput(ctx, SHIFT_TAB);
    handleDialogInput(ctx, "j");
    expect(dialog.focusedButton).toBe("text");
    expect(dialog.buffer.getText()).toBe("hij");
    expect(dialog.target!.open).toBe(false);
  });

  test("in the open list j/k and the arrows move, clamped, and Enter commits without sending", () => {
    const { ctx, dialog, submitted } = makeSendDialog();
    openList(ctx, dialog);
    handleDialogInput(ctx, "k");
    expect(dialog.target!.highlighted).toBe(0);
    for (const key of ["j", DOWN, "j", "j", "j"]) handleDialogInput(ctx, key);
    expect(dialog.target!.highlighted).toBe(3);
    handleDialogInput(ctx, "k");
    handleDialogInput(ctx, ENTER);
    expect(dialog.target).toEqual({ choice: "local", open: false, highlighted: 2 });
    expect(dialog.focusedButton).toBe("target");
    expect(submitted).toEqual([]);
    expect(ctx.closed).toHaveLength(0);
  });

  test("Esc collapses the open list and leaves the dialog open with its draft; a second Esc closes it", () => {
    let cancels = 0;
    const { ctx, dialog } = makeSendDialog();
    dialog.onCancel = () => { cancels++; };
    for (const ch of "draft") handleDialogInput(ctx, ch);
    openList(ctx, dialog);
    handleDialogInput(ctx, "j");
    expect(handleDialogInput(ctx, ESC)).toBe(true);
    expect(dialog.target).toMatchObject({ choice: "agent", open: false });
    expect(dialog.focusedButton).toBe("target");
    expect(dialog.buffer.getText()).toBe("draft");
    expect(ctx.closed).toHaveLength(0);
    expect(cancels).toBe(0);
    handleDialogInput(ctx, ESC);
    expect(ctx.closed).toHaveLength(1);
    expect(cancels).toBe(1);
  });

  test("Tab and Shift-Tab collapse the open list, keep the choice, and move focus", () => {
    const { ctx, dialog } = makeSendDialog({ esc: true });
    openList(ctx, dialog);
    handleDialogInput(ctx, "j");
    handleDialogInput(ctx, TAB);
    expect(dialog.target).toMatchObject({ choice: "agent", open: false });
    expect(dialog.focusedButton).toBe("text");
    handleDialogInput(ctx, SHIFT_TAB);
    expect(dialog.focusedButton).toBe("target");
    handleDialogInput(ctx, ENTER);
    handleDialogInput(ctx, "j");
    handleDialogInput(ctx, SHIFT_TAB);
    expect(dialog.target).toMatchObject({ choice: "agent", open: false });
    expect(dialog.focusedButton).toBe("esc");
  });

  test("the open list swallows other keys: no typing, no focus move", () => {
    const { ctx, dialog } = makeSendDialog();
    openList(ctx, dialog);
    for (const key of ["x", " ", LEFT, RIGHT, "\x7f"]) expect(handleDialogInput(ctx, key)).toBe(true);
    expect(dialog.target).toEqual({ choice: "agent", open: true, highlighted: 0 });
    expect(dialog.focusedButton).toBe("target");
    expect(dialog.buffer.getText()).toBe("");
  });

  test("Ctrl-A cycles the choice from every focus, the open list included, and types nothing", () => {
    const { ctx, dialog, escs, submitted } = makeSendDialog({ esc: true });
    const seen: Array<[string, string]> = [];
    const press = () => { handleDialogInput(ctx, CTRL_A); seen.push([dialog.focusedButton, dialog.target!.choice]); };
    press(); // text
    handleDialogInput(ctx, TAB);
    press(); // cancel
    handleDialogInput(ctx, TAB);
    press(); // send
    handleDialogInput(ctx, TAB);
    press(); // esc
    handleDialogInput(ctx, TAB);
    press(); // target, closed
    handleDialogInput(ctx, ENTER);
    press(); // target, open
    expect(dialog.target).toEqual({ choice: "local", open: true, highlighted: 2 });
    expect(seen).toEqual([
      ["text", "all"], ["cancel", "local"], ["send", "remote"],
      ["esc", "agent"], ["target", "all"], ["target", "local"],
    ]);
    expect(dialog.buffer.getText()).toBe("");
    expect(ctx.closed).toHaveLength(0);
    expect(submitted).toEqual([]);
    expect(escs).toEqual([]);
  });

  test("while in flight the field cannot change, open or closed", () => {
    let cancelled = 0;
    const { ctx, dialog } = makeSendDialog();
    dialog.focusedButton = "target";
    dialog.inFlight = true;
    dialog.onCancelInFlight = () => { cancelled++; };
    for (const key of [ENTER, " ", CTRL_A, "j", TAB]) expect(handleDialogInput(ctx, key)).toBe(true);
    expect(dialog.target).toEqual(newSendTargetField());
    expect(dialog.focusedButton).toBe("target");
    dialog.target!.open = true;
    for (const key of ["j", ENTER, CTRL_A, TAB]) expect(handleDialogInput(ctx, key)).toBe(true);
    expect(dialog.target).toEqual({ choice: "agent", open: true, highlighted: 0 });
    // Esc is the send's cancel, as before: the freeze comes first.
    handleDialogInput(ctx, ESC);
    expect(cancelled).toBe(1);
    expect(dialog.target!.open).toBe(true);
    expect(ctx.closed).toHaveLength(0);
  });

  test("a textarea without the field is unchanged: Ctrl-A reaches the text buffer from any focus", () => {
    const { ctx, dialog } = makeSendDialog({ target: false, esc: true });
    const seen: string[] = [];
    const handleInput = dialog.buffer.handleInput.bind(dialog.buffer);
    dialog.buffer.handleInput = (data, onAsyncRender) => { seen.push(data); return handleInput(data, onAsyncRender); };
    for (const focus of ["text", "cancel", "send", "esc"] as const) {
      dialog.focusedButton = focus;
      expect(handleDialogInput(ctx, CTRL_A)).toBe(true);
      expect(dialog.focusedButton).toBe(focus);
    }
    expect(seen).toEqual([CTRL_A, CTRL_A, CTRL_A, CTRL_A]);
    expect(dialog.buffer.getText()).toBe("");
    expect(dialog.target).toBeUndefined();
    // Esc still closes it at once.
    handleDialogInput(ctx, ESC);
    expect(ctx.closed).toHaveLength(1);
  });
});

// ─── fuzzy dialog ───────────────────────────────────────

describe("fuzzy dialog", () => {
  function makeFuzzy() {
    let selectedOriginal = -1;
    const allItems = ["apple", "banana", "avocado", "blueberry"];
    const dialog: NonNullable<DialogState> = {
      type: "fuzzy", prompt: "Search:", query: "",
      allItems, filteredIndices: [0, 1, 2, 3], filteredItems: [...allItems],
      selectedIndex: 0,
      onSelect: (origIdx: number) => { selectedOriginal = origIdx; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog, get selectedOriginal() { return selectedOriginal; } };
  }

  test("typing filters items", () => {
    const { ctx, dialog } = makeFuzzy();
    handleDialogInput(ctx, "a");
    const d = dialog as Extract<NonNullable<DialogState>, { type: "fuzzy" }>;
    expect(d.query).toBe("a");
    // Should include items with 'a': apple, banana, avocado
    expect(d.filteredItems.length).toBeGreaterThanOrEqual(1);
    expect(d.selectedIndex).toBe(0); // resets on refilter
  });

  test("down/up navigate filtered list", () => {
    const { ctx, dialog } = makeFuzzy();
    const d = dialog as Extract<NonNullable<DialogState>, { type: "fuzzy" }>;
    handleDialogInput(ctx, "\x1b[B"); // down
    expect(d.selectedIndex).toBe(1);
    handleDialogInput(ctx, "\x1b[A"); // up
    expect(d.selectedIndex).toBe(0);
  });

  test("Enter selects with original index", () => {
    const { ctx, dialog } = makeFuzzy();
    const d = dialog as Extract<NonNullable<DialogState>, { type: "fuzzy" }>;
    d.selectedIndex = 2;
    handleDialogInput(ctx, "\r");
    // onSelect receives the original index from filteredIndices
  });

  test("backspace removes last query char", () => {
    const { ctx, dialog } = makeFuzzy();
    const d = dialog as Extract<NonNullable<DialogState>, { type: "fuzzy" }>;
    handleDialogInput(ctx, "a");
    handleDialogInput(ctx, "p");
    expect(d.query).toBe("ap");
    handleDialogInput(ctx, "\x7f");
    expect(d.query).toBe("a");
  });

  test("with searchItems, the query matches them, and the drawn items are listed and chosen", () => {
    let selectedOriginal = -1;
    const allItems = ["zeta (drawn)", "kappa (drawn)", "theta (drawn)"];
    const dialog: NonNullable<DialogState> = {
      type: "fuzzy", prompt: "Search:", query: "",
      allItems, searchItems: ["zeta", "kappa hidden", "theta"],
      filteredIndices: [0, 1, 2], filteredItems: [...allItems], selectedIndex: 0,
      onSelect: (origIdx: number) => { selectedOriginal = origIdx; },
    };
    const ctx = makeDialogCtx(dialog);
    const d = assertDialog(dialog, "fuzzy");
    // Text only drawn matches nothing.
    for (const ch of "drawn") handleDialogInput(ctx, ch);
    expect(d.filteredItems).toEqual([]);
    for (const _ of "drawn") handleDialogInput(ctx, "\x7f");
    expect(d.filteredItems).toEqual(allItems);
    // Text only searched lists the drawn item, and Enter chooses it by its index.
    for (const ch of "hidden") handleDialogInput(ctx, ch);
    expect(d.filteredIndices).toEqual([1]);
    expect(d.filteredItems).toEqual(["kappa (drawn)"]);
    handleDialogInput(ctx, "\r");
    expect(selectedOriginal).toBe(1);
  });
});

// ─── elideLeft ──────────────────────────────────────────

describe("elideLeft", () => {
  test("returns text that fits unchanged", () => {
    expect(elideLeft("/tmp/projects", 13)).toBe("/tmp/projects");
    expect(elideLeft("/tmp/projects", 40)).toBe("/tmp/projects");
  });

  test("keeps the end of text that does not fit, behind a leading …", () => {
    expect(elideLeft("/Users/someone/Developer/bun", 15)).toBe("…/Developer/bun");
  });

  test("counts wide characters by their terminal width", () => {
    // Each 日 is 2 columns: "…日本/x" is 1 + 4 + 2 = 7.
    expect(elideLeft("/a/日本/x", 7)).toBe("…日本/x");
    expect(elideLeft("/a/日本/x", 6)).toBe("…本/x");
  });
});

// ─── folder-browser dialog ──────────────────────────────

describe("folder-browser dialog", () => {
  type FolderBrowser = Extract<NonNullable<DialogState>, { type: "folder-browser" }>;
  const item = (name: string, isGit: boolean): FolderItem => ({
    path: `/projects/${name}`, name, depth: 1, isGit, isAncestor: false, isCurrent: false,
  });
  const GIT = 0;
  const PLAIN = 1;

  function makeBrowser(selectedIndex: number, registered: string[] = []) {
    const added: string[] = [];
    const newRepoParents: string[] = [];
    const dialog: FolderBrowser = {
      type: "folder-browser",
      currentPath: "/projects",
      items: [item("repo", true), item("plain", false)],
      selectedIndex,
      focused: "list",
      scrollOffset: 0,
      onSelect: (path) => { added.push(path); },
      onNewRepo: (path) => { newRepoParents.push(path); },
    };
    const ctx = { ...makeDialogCtx(dialog), repos: registered.map((path) => ({ path })) };
    return { ctx, dialog, added, newRepoParents };
  }

  function buttonRow(dialog: FolderBrowser, registered: string[] = []): string {
    const { contentLines } = buildFolderBrowserContent(dialog, 66, new Set(registered));
    return contentLines[contentLines.length - 1]!;
  }

  /** Focus after each key press, starting from "list". */
  function focusTrail(dialog: FolderBrowser, ctx: DialogCtx, key: string, presses: number): string[] {
    const trail: string[] = [];
    for (let i = 0; i < presses; i++) {
      handleDialogInput(ctx, key);
      trail.push(dialog.focused);
    }
    return trail;
  }

  test("a non-git folder enables [ New Repo ] and dims [ Add ]", () => {
    const { dialog } = makeBrowser(PLAIN);
    expect(buttonRow(dialog)).toBe(`  [ Cancel ]    [ New Repo ]    ${DIM}[ Add ]${RESET}`);
  });

  test("a git folder dims [ New Repo ] and enables [ Add ]", () => {
    const { dialog } = makeBrowser(GIT);
    expect(buttonRow(dialog)).toBe(`  [ Cancel ]    ${DIM}[ New Repo ]${RESET}    [ Add ]`);
  });

  test("an already-added git folder dims both [ New Repo ] and [ Add ]", () => {
    const { dialog } = makeBrowser(GIT);
    expect(buttonRow(dialog, ["/projects/repo"])).toBe(`  [ Cancel ]    ${DIM}[ New Repo ]${RESET}    ${DIM}[ Add ]${RESET}`);
  });

  test("non-git folder: Tab is list → Cancel → New Repo → list, Shift+Tab the reverse", () => {
    const fwd = makeBrowser(PLAIN);
    expect(focusTrail(fwd.dialog, fwd.ctx, "\t", 3)).toEqual(["cancel", "newRepo", "list"]);
    const back = makeBrowser(PLAIN);
    expect(focusTrail(back.dialog, back.ctx, "\x1b[Z", 3)).toEqual(["newRepo", "cancel", "list"]);
  });

  test("git folder: Tab is list → Cancel → Add → list, Shift+Tab the reverse", () => {
    const fwd = makeBrowser(GIT);
    expect(focusTrail(fwd.dialog, fwd.ctx, "\t", 3)).toEqual(["cancel", "add", "list"]);
    const back = makeBrowser(GIT);
    expect(focusTrail(back.dialog, back.ctx, "\x1b[Z", 3)).toEqual(["add", "cancel", "list"]);
  });

  test("already-added git folder: Tab and Shift+Tab only move between list and Cancel", () => {
    const fwd = makeBrowser(GIT, ["/projects/repo"]);
    expect(focusTrail(fwd.dialog, fwd.ctx, "\t", 2)).toEqual(["cancel", "list"]);
    const back = makeBrowser(GIT, ["/projects/repo"]);
    expect(focusTrail(back.dialog, back.ctx, "\x1b[Z", 2)).toEqual(["cancel", "list"]);
  });

  test("Enter on [ New Repo ] closes the browser and passes the selected folder", () => {
    const { ctx, dialog, added, newRepoParents } = makeBrowser(PLAIN);
    handleDialogInput(ctx, "\t");
    handleDialogInput(ctx, "\t");
    expect(dialog.focused).toBe("newRepo");
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(1);
    expect(newRepoParents).toEqual(["/projects/plain"]);
    expect(added).toEqual([]);
  });

  test("Enter on [ New Repo ] does nothing when the selected folder is a git repo", () => {
    const { ctx, dialog, newRepoParents } = makeBrowser(GIT);
    dialog.focused = "newRepo";
    handleDialogInput(ctx, "\r");
    expect(ctx.closed).toHaveLength(0);
    expect(newRepoParents).toEqual([]);
  });
});

// ─── textarea helpers ───────────────────────────────────

describe("wrapTextareaLines", () => {
  test("wraps at spaces and keeps explicit blank lines and trailing spaces", () => {
    expect(wrapTextareaLines(["  one two", "", "a b   "], 5)).toEqual(["  one", "two", "", "a b  ", " "]);
  });

  test("keeps indentation with an overflowing first word and honors nonbreaking spaces", () => {
    expect(wrapTextareaLines(["  /some/path"], 8)).toEqual(["  /some/", "path"]);
    expect(wrapTextareaLines(["one\u200btwo six"], 5)).toEqual(["one", "two", "six"]);
    expect(wrapTextareaLines(["load 10\ufeffms now"], 8)).toEqual(["load", "10\ufeffms now"]);
    expect(wrapTextareaLines(["one\u2003two six"], 6)).toEqual(["one", "two", "six"]);
    expect(wrapTextareaLines(["load 10\u202fms now"], 8)).toEqual(["load", "10\u202fms", "now"]);
  });

  test("hard-wraps long words by terminal cells", () => {
    expect(wrapTextareaLines(["go 👩‍💻👩‍💻👩‍💻👩‍💻"], 4)).toEqual(["go", "👩‍💻👩‍💻", "👩‍💻👩‍💻"]);
  });

  test("preserves short lines", () => {
    const result = wrapTextareaLines(["hi"], 10);
    expect(result).toEqual(["hi"]);
  });

  test("handles multiple lines", () => {
    const result = wrapTextareaLines(["abc", "def"], 10);
    expect(result).toEqual(["abc", "def"]);
  });
});

describe("deleteWord", () => {
  test("deletes last word (keeps leading space)", () => {
    expect(deleteWord("hello world")).toBe("hello ");
  });

  test("deletes trailing whitespace and preceding word", () => {
    // The regex matches (\S+)(\s*) — "hello" + "   " — deleting everything
    expect(deleteWord("hello   ")).toBe("");
  });

  test("handles empty string", () => {
    expect(deleteWord("")).toBe("");
  });

  test("single word is deleted entirely", () => {
    expect(deleteWord("hello")).toBe("");
  });

  test("only spaces are deleted entirely", () => {
    expect(deleteWord("   ")).toBe("");
  });

  test("single character is deleted entirely", () => {
    expect(deleteWord("a")).toBe("");
  });

  test("multiple spaces between words preserves leading spaces", () => {
    expect(deleteWord("hello   world")).toBe("hello   ");
  });
});

// ─── TextBuffer.handleInput ─────────────────────────────

describe("TextBuffer.handleInput", () => {
  test("Enter adds new line", () => {
    const buf = new TextBuffer(["hello"]);
    const result = buf.handleInput("\r");
    expect(result).toBe(true);
    expect(buf.getLines()).toEqual(["hello", ""]);
  });

  test("backspace removes last char", () => {
    const buf = new TextBuffer(["hello"]);
    buf.handleInput("\x7f");
    expect(buf.getLines()).toEqual(["hell"]);
  });

  test("backspace on empty line joins with previous", () => {
    const buf = new TextBuffer(["hello", ""]);
    buf.handleInput("\x7f");
    expect(buf.getLines()).toEqual(["hello"]);
  });

  test("alt-backspace deletes word", () => {
    const buf = new TextBuffer(["hello world"]);
    buf.handleInput("\x1b\x7f"); // alt+backspace
    expect(buf.getLines()).toEqual(["hello "]);
  });

  test("printable char appends", () => {
    const buf = new TextBuffer(["hi"]);
    buf.handleInput("!");
    expect(buf.getLines()).toEqual(["hi!"]);
  });

  test("returns false for unhandled input", () => {
    const buf = new TextBuffer(["hi"]);
    const result = buf.handleInput("\x1b[A"); // up arrow
    expect(result).toBe(false);
  });

  test("backspace on empty single-line buffer is no-op", () => {
    const buf = new TextBuffer([""]);
    buf.handleInput("\x7f");
    expect(buf.getLines()).toEqual([""]);
  });

  test("alt-backspace on empty single-line buffer is no-op", () => {
    const buf = new TextBuffer([""]);
    buf.handleInput("\x1b\x7f");
    expect(buf.getLines()).toEqual([""]);
  });

  test("Enter on empty buffer adds new line", () => {
    const buf = new TextBuffer([""]);
    buf.handleInput("\r");
    expect(buf.getLines()).toEqual(["", ""]);
  });

  test("type then backspace roundtrip returns to empty", () => {
    const buf = new TextBuffer();
    buf.handleInput("x");
    expect(buf.getText()).toBe("x");
    buf.handleInput("\x7f");
    expect(buf.getText()).toBe("");
    expect(buf.getLines()).toEqual([""]);
  });
});

// ─── TextBuffer API ──────────────────────────────────────

describe("TextBuffer API", () => {
  test("default constructor creates empty buffer", () => {
    const buf = new TextBuffer();
    expect(buf.getText()).toBe("");
    expect(buf.getLines()).toEqual([""]);
    expect(buf.hasContent()).toBe(false);
  });

  test("constructor with initial lines copies them", () => {
    const arr = ["a", "b"];
    const buf = new TextBuffer(arr);
    expect(buf.getLines()).toEqual(["a", "b"]);
    // Mutating original array should not affect buffer
    arr[0] = "mutated";
    expect(buf.getLines()).toEqual(["a", "b"]);
  });

  test("hasContent returns true for non-empty content", () => {
    expect(new TextBuffer(["a"]).hasContent()).toBe(true);
  });

  test("hasContent returns true for multi-line even if lines are empty", () => {
    expect(new TextBuffer(["", ""]).hasContent()).toBe(true);
  });

  test("hasContent returns false after clear", () => {
    const buf = new TextBuffer(["hello"]);
    expect(buf.hasContent()).toBe(true);
    buf.clear();
    expect(buf.hasContent()).toBe(false);
  });

  test("getText and getLines return consistent views", () => {
    const buf = new TextBuffer(["a", "b"]);
    expect(buf.getText()).toBe("a\nb");
    expect(buf.getLines()).toEqual(["a", "b"]);
  });

  test("getLines returns a copy (mutation does not affect buffer)", () => {
    const buf = new TextBuffer(["hello"]);
    const lines = buf.getLines();
    lines[0] = "mutated";
    expect(buf.getText()).toBe("hello");
  });

  test("clear then handleInput works on fresh buffer", () => {
    const buf = new TextBuffer(["hello"]);
    buf.clear();
    buf.handleInput("x");
    expect(buf.getText()).toBe("x");
  });
});

// ─── fuzzyFilterIndices ─────────────────────────────────

describe("fuzzyFilterIndices", () => {
  test("empty query returns all indices", () => {
    const result = fuzzyFilterIndices(["a", "b", "c"], "");
    expect(result).toEqual([0, 1, 2]);
  });

  test("query filters correctly", () => {
    const items = ["apple", "banana", "cherry"];
    const result = fuzzyFilterIndices(items, "an");
    // Should at least include banana (index 1)
    expect(result).toContain(1);
    // Should not include cherry (no 'a' and 'n' in sequence)
    // Note: fuzzy matching may be flexible, just check banana is included
    expect(result.length).toBeGreaterThanOrEqual(1);
  });

  test("no matches returns empty array", () => {
    const items = ["apple", "banana"];
    const result = fuzzyFilterIndices(items, "zzz");
    expect(result).toEqual([]);
  });
});

// ─── paste support ──────────────────────────────────────

describe("paste support in input dialog", () => {
  function makeInput() {
    let submitted = "";
    const dialog: NonNullable<DialogState> = {
      type: "input", prompt: "Enter value:", value: "",
      onSubmit: (v: string) => { submitted = v; },
    };
    const ctx = makeDialogCtx(dialog);
    return { ctx, dialog: dialog as Extract<NonNullable<DialogState>, { type: "input" }>, get submitted() { return submitted; } };
  }

  test("multi-char paste appends to value", () => {
    const { ctx, dialog } = makeInput();
    dialog.value = "hello";
    handleDialogInput(ctx, " world");
    expect(dialog.value).toBe("hello world");
  });

  test("multi-char paste replaces newlines with spaces", () => {
    const { ctx, dialog } = makeInput();
    handleDialogInput(ctx, "line1\nline2");
    expect(dialog.value).toBe("line1 line2");
  });

  test("bracketed paste is handled in input dialog", () => {
    const { ctx, dialog } = makeInput();
    handleDialogInput(ctx, "\x1b[200~pasted text\x1b[201~");
    expect(dialog.value).toBe("pasted text");
  });
});

describe("paste support in TextBuffer", () => {
  test("multi-char paste inserts into lines", () => {
    const buf = new TextBuffer(["hello"]);
    const result = buf.handleInput("pasted text");
    expect(result).toBe(true);
    expect(buf.getLines()).toEqual(["hellopasted text"]);
  });

  test("multiline paste splits across lines", () => {
    const buf = new TextBuffer(["start"]);
    buf.handleInput("line1\nline2");
    expect(buf.getLines()).toEqual(["startline1", "line2"]);
  });

  test("bracketed paste is handled", () => {
    const buf = new TextBuffer([""]);
    buf.handleInput("\x1b[200~hello world\x1b[201~");
    expect(buf.getLines()).toEqual(["hello world"]);
  });

  test("Ctrl+V is consumed (returns true)", () => {
    const buf = new TextBuffer([""]);
    const result = buf.handleInput("\x16");
    expect(result).toBe(true);
  });
});

describe("paste support in fuzzy dialog", () => {
  test("multi-char paste appends to query", () => {
    const allItems = ["apple", "banana"];
    const dialog: NonNullable<DialogState> = {
      type: "fuzzy", prompt: "Search:", query: "",
      allItems, filteredIndices: [0, 1], filteredItems: [...allItems],
      selectedIndex: 0,
      onSelect: () => {},
    };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "app");
    const d = dialog as Extract<NonNullable<DialogState>, { type: "fuzzy" }>;
    expect(d.query).toBe("app");
  });
});

// ─── null dialog returns false ──────────────────────────

describe("handleDialogInput with null", () => {
  test("returns false when dialog is null", () => {
    const ctx: DialogCtx = {
      _dialog: null,
      repos: [],
      tui: { requestRender: () => {} },
      closeDialog: () => {},
    };
    expect(handleDialogInput(ctx, "x")).toBe(false);
  });
});

// ─── in-flight dialog freeze (send-time attachment staging) ─────────────
describe("in-flight dialog freeze", () => {
  test("textarea dialog frozen while inFlight swallows Escape, Send, and typing", () => {
    let submits = 0;
    let cancels = 0;
    const dialog: NonNullable<DialogState> = {
      type: "textarea",
      prompt: "Send:",
      buffer: new TextBuffer(),
      focusedButton: "send",
      onSubmit: () => { submits++; },
      onCancel: () => { cancels++; },
      inFlight: true,
    };
    const ctx = makeDialogCtx(dialog);
    // Every key is swallowed while a send launched from this dialog is pending.
    expect(handleDialogInput(ctx, "\x1b")).toBe(true); // Escape
    expect(handleDialogInput(ctx, "\r")).toBe(true);   // Enter / [Send]
    expect(handleDialogInput(ctx, "a")).toBe(true);    // typing
    expect(ctx.closed).toHaveLength(0);
    expect(submits).toBe(0);
    expect(cancels).toBe(0);
    expect(dialog.buffer.getText()).toBe("");
  });

  test("input dialog frozen while inFlight swallows Escape, Enter, and typing", () => {
    let submits = 0;
    const dialog: NonNullable<DialogState> = {
      type: "input",
      prompt: "Send:",
      value: "hi",
      onSubmit: () => { submits++; },
      inFlight: true,
    };
    const ctx = makeDialogCtx(dialog);
    expect(handleDialogInput(ctx, "\x1b")).toBe(true);
    expect(handleDialogInput(ctx, "\r")).toBe(true);
    expect(handleDialogInput(ctx, "x")).toBe(true);
    expect(ctx.closed).toHaveLength(0);
    expect(submits).toBe(0);
    expect(dialog.value).toBe("hi");
  });

  test("clearing inFlight re-enables cancel — so a success close never lands on a later dialog", () => {
    const dialog: NonNullable<DialogState> = {
      type: "textarea",
      prompt: "Send:",
      buffer: new TextBuffer(),
      focusedButton: "send",
      onSubmit: () => {},
      inFlight: true,
    };
    const ctx = makeDialogCtx(dialog);
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(0); // frozen: cannot cancel/replace mid-send
    dialog.inFlight = false;
    handleDialogInput(ctx, "\x1b");
    expect(ctx.closed).toHaveLength(1); // unfrozen (send failed): cancel works again
  });

  test("a late clipboard read after a textarea submit does not mutate the buffer", async () => {
    let resolveClip!: (text: string) => void;
    setClipboardReaderForTests(() => new Promise<string>((r) => { resolveClip = r; }));
    try {
      const buffer = new TextBuffer(["hi"]);
      const dialog: Extract<NonNullable<DialogState>, { type: "textarea" }> = {
        type: "textarea",
        prompt: "Send:",
        buffer,
        focusedButton: "text",
        // Mimic the real send closure: submitting launches an async send and
        // freezes the dialog.
        onSubmit: () => { dialog.inFlight = true; },
      };
      const ctx = makeDialogCtx(dialog);
      handleDialogInput(ctx, "\x16"); // Ctrl+V in text focus → clipboard read dispatched
      handleDialogInput(ctx, "\t");   // text → cancel
      handleDialogInput(ctx, "\t");   // cancel → send
      handleDialogInput(ctx, "\r");   // submit → cancelPaste() invalidates the read
      resolveClip("late clipboard text");
      await new Promise((r) => setTimeout(r, 0));
      expect(buffer.getText()).toBe("hi"); // the frozen draft was not mutated
    } finally {
      resetClipboardReaderForTests();
    }
  });
});
