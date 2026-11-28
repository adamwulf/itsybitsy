import { test, expect, describe } from "bun:test";
import { visibleWidth } from "@mariozechner/pi-tui";
import { stripAnsi } from "../parse-state";
import { BOLD, GREEN, RESET } from "./colors";
import {
  SEND_TARGET_CHOICES, SEND_TARGET_LABELS, newSendTargetField, cycleSendTarget,
  handleSendTargetKey, renderSendTargetLines, type SendTargetField,
} from "./send-target";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

describe("the send target field", () => {
  test("starts on this agent, closed, and lists the four choices in order", () => {
    expect(newSendTargetField()).toEqual({ choice: "agent", open: false, highlighted: 0 });
    expect(SEND_TARGET_CHOICES.map(choice => SEND_TARGET_LABELS[choice]))
      .toEqual(["this agent", "all agents", "local agents", "remote agents"]);
  });

  test("Ctrl-A's cycle wraps and the highlight follows the choice", () => {
    const field = newSendTargetField();
    const seen: Array<[string, number]> = [];
    for (let i = 0; i < 5; i++) {
      cycleSendTarget(field);
      seen.push([field.choice, field.highlighted]);
    }
    expect(seen).toEqual([["all", 1], ["local", 2], ["remote", 3], ["agent", 0], ["all", 1]]);
    expect(field.open).toBe(false);
  });

  test("Ctrl-A's cycle keeps an open list open, on the new choice", () => {
    const field: SendTargetField = { choice: "local", open: true, highlighted: 0 };
    cycleSendTarget(field);
    expect(field).toEqual({ choice: "remote", open: true, highlighted: 3 });
  });

  test.each([["Enter", ENTER], ["Space", " "]])("%s opens the closed list on the committed choice", (_name, key) => {
    const field: SendTargetField = { choice: "local", open: false, highlighted: 0 };
    expect(handleSendTargetKey(field, key)).toBe(true);
    expect(field).toEqual({ choice: "local", open: true, highlighted: 2 });
  });

  test("the closed field leaves every other key to the dialog", () => {
    for (const key of [TAB, SHIFT_TAB, LEFT, RIGHT, UP, DOWN, "j", "k", "x", ESC]) {
      const field = newSendTargetField();
      expect(handleSendTargetKey(field, key)).toBe(false);
      expect(field).toEqual(newSendTargetField());
    }
  });

  test("j/k and the arrows move the open highlight, clamped at both ends", () => {
    const field: SendTargetField = { choice: "agent", open: true, highlighted: 0 };
    const trail = (key: string, presses: number) => {
      const out: number[] = [];
      for (let i = 0; i < presses; i++) {
        expect(handleSendTargetKey(field, key)).toBe(true);
        out.push(field.highlighted);
      }
      return out;
    };
    expect(trail("k", 1)).toEqual([0]);
    expect(trail(UP, 1)).toEqual([0]);
    expect(trail("j", 4)).toEqual([1, 2, 3, 3]);
    expect(trail(DOWN, 1)).toEqual([3]);
    expect(trail(UP, 2)).toEqual([2, 1]);
    expect(trail(DOWN, 1)).toEqual([2]);
    expect(field.choice).toBe("agent");
    expect(field.open).toBe(true);
  });

  test("Enter commits the highlighted choice and closes the list", () => {
    const field: SendTargetField = { choice: "agent", open: true, highlighted: 3 };
    expect(handleSendTargetKey(field, ENTER)).toBe(true);
    expect(field).toEqual({ choice: "remote", open: false, highlighted: 3 });
  });

  test("Esc closes the list and keeps the choice", () => {
    const field: SendTargetField = { choice: "all", open: true, highlighted: 3 };
    expect(handleSendTargetKey(field, ESC)).toBe(true);
    expect(field.open).toBe(false);
    expect(field.choice).toBe("all");
  });

  test.each([["Tab", TAB], ["Shift-Tab", SHIFT_TAB]])("%s closes the list, keeps the choice, and is left to the dialog", (_name, key) => {
    const field: SendTargetField = { choice: "all", open: true, highlighted: 3 };
    expect(handleSendTargetKey(field, key)).toBe(false);
    expect(field.open).toBe(false);
    expect(field.choice).toBe("all");
  });

  test("the open list swallows every other key", () => {
    for (const key of [LEFT, RIGHT, " ", "x", "\x7f", "\x01"]) {
      const field: SendTargetField = { choice: "all", open: true, highlighted: 2 };
      expect(handleSendTargetKey(field, key)).toBe(true);
      expect(field).toEqual({ choice: "all", open: true, highlighted: 2 });
    }
  });
});

describe("the send target field's lines", () => {
  test("closed, unfocused: one plain To: line", () => {
    expect(renderSendTargetLines(newSendTargetField(), false, 60)).toEqual(["To: this agent ▾"]);
  });

  test("closed, focused: the control is drawn as a focused button", () => {
    const field: SendTargetField = { choice: "remote", open: false, highlighted: 3 };
    expect(renderSendTargetLines(field, true, 60)).toEqual([`To: ${BOLD}${GREEN}remote agents ▾${RESET}`]);
  });

  test("open: the four choices, the highlighted one marked > in green and the committed one ✓", () => {
    const field: SendTargetField = { choice: "local", open: true, highlighted: 1 };
    const lines = renderSendTargetLines(field, true, 60);
    expect(lines.map(stripAnsi)).toEqual([
      "To: local agents ▾",
      "      this agent",
      "  >   all agents",
      "    ✓ local agents",
      "      remote agents",
    ]);
    expect(lines[2]).toBe(`  ${GREEN}>   all agents${RESET}`);
  });

  test("open on the committed row: both marks on one row", () => {
    const field: SendTargetField = { choice: "agent", open: true, highlighted: 0 };
    expect(renderSendTargetLines(field, false, 60).map(stripAnsi)[1]).toBe("  > ✓ this agent");
  });

  test("an open list can be drawn closed", () => {
    const field: SendTargetField = { choice: "all", open: true, highlighted: 1 };
    expect(renderSendTargetLines(field, true, 60, false).map(stripAnsi)).toEqual(["To: all agents ▾"]);
  });

  test("every line is cut to a narrow width", () => {
    const field: SendTargetField = { choice: "remote", open: true, highlighted: 1 };
    const lines = renderSendTargetLines(field, true, 10);
    expect(lines.map(line => visibleWidth(line))).toEqual([10, 10, 10, 10, 10]);
    expect(lines.map(stripAnsi)).toEqual([
      "To: remote",
      "      this",
      "  >   all ",
      "      loca",
      "    ✓ remo",
    ]);
  });
});
