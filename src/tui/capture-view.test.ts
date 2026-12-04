import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@mariozechner/pi-tui";
import { CaptureView, captureBudget, noSessionPanel, openedInTerminalPanel } from "./capture-view";
import { stripAnsi } from "../parse-state";
import { BOLD, BRIGHT_BLUE, RESET } from "./colors";

function view(raw: string | null, cli: CaptureView["cli"] = "claude"): CaptureView {
  const v = new CaptureView();
  v.raw = raw;
  v.cli = cli;
  return v;
}

const rows = (lines: string[]) => lines.map(stripAnsi);
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
const sep = "─".repeat(1000);
const claudeCapture = ["reply", sep, "❯ draft", sep, "  ⏵⏵ status bar", ""].join("\n");

test("captureBudget is what the pane shows at its offset plus ten, at least 200", () => {
  expect(captureBudget(20, 0)).toBe(200);
  expect(captureBudget(150, 40)).toBe(200);
  expect(captureBudget(150, 41)).toBe(201);
  expect(captureBudget(60, 900)).toBe(970);
});

describe("body", () => {
  test("top-pinned: short output is padded below, long output shows its newest rows", () => {
    expect(view("a\nb").body({ width: 10, height: 4, scrollBack: 0, trimChrome: false }))
      .toEqual({ lines: ["a", "b", "", ""], offset: 0, maxOffset: 0 });
    const body = view(numbered(10)).body({ width: 10, height: 3, scrollBack: 0, trimChrome: false });
    expect(rows(body.lines)).toEqual(["line 8", "line 9", "line 10"]);
    expect(body.maxOffset).toBe(8);
  });

  test("scrolled back: the last row counts the lines below, and the offset is clamped to the output", () => {
    const v = view(numbered(10));
    const back = v.body({ width: 10, height: 4, scrollBack: 2, trimChrome: false });
    expect(rows(back.lines)).toEqual(["line 6", "line 7", "line 8", "── ↓ 2 lines below ──".slice(0, 10)]);
    // Count the indicator's row when clamping so the oldest line stays visible.
    const top = v.body({ width: 30, height: 4, scrollBack: 99, trimChrome: false });
    expect(top.offset).toBe(7);
    expect(rows(top.lines)).toEqual(["line 1", "line 2", "line 3", "── ↓ 7 lines below ──"]);
    expect(v.body({ width: 30, height: 1, scrollBack: 99, trimChrome: false }).lines).toEqual(["line 1"]);
  });

  test("bottom-pinned: trailing blank rows are dropped, without touching the cached wrap, and padding goes above", () => {
    const v = view("one\ntwo\n\n\n");
    const cached = v.wrapped(10, false);
    const length = cached.length;
    expect(v.body({ width: 10, height: 4, scrollBack: 0, trimChrome: false, pin: "bottom" }).lines).toEqual([" ", " ", "one", "two"]);
    expect(v.wrapped(10, false)).toBe(cached);
    expect(cached).toHaveLength(length);
    const back = view("one\ntwo\nthree\n\n").body({ width: 30, height: 2, scrollBack: 1, trimChrome: false, pin: "bottom" });
    expect(rows(back.lines)).toEqual(["two", "── ↓ 1 lines below ──"]);
  });

  test("the error line takes the last row, below the indicator, and stays while scrolled back", () => {
    const v = view(numbered(6));
    expect(rows(v.body({ width: 30, height: 3, scrollBack: 0, trimChrome: false, error: "down" }).lines))
      .toEqual(["line 5", "line 6", "down"]);
    const back = v.body({ width: 30, height: 4, scrollBack: 1, trimChrome: false, error: "down" });
    expect(rows(back.lines)).toEqual(["line 4", "line 5", "── ↓ 1 lines below ──", "down"]);
    expect(back.maxOffset).toBe(4);
    // A one-row pane shows only the error; a pane with no rows shows nothing.
    expect(rows(v.body({ width: 30, height: 1, scrollBack: 0, trimChrome: false, error: "down" }).lines)).toEqual(["down"]);
    expect(v.body({ width: 30, height: 0, scrollBack: 0, trimChrome: false, error: "down" }).lines).toEqual([]);
    // No capture yet: blank rows above the error.
    expect(rows(view(null).body({ width: 30, height: 3, scrollBack: 0, trimChrome: true, error: "down" }).lines)).toEqual(["", "", "down"]);
  });

  test("below a height of one, top-pinned output keeps the old center pane's rows, which the dashboard still places", () => {
    // Height -2, scrolled back past the output: the slice end goes negative and
    // counts from the end, then padLines' slice(0, -2) trims two rows.
    const body = view(numbered(10)).body({ width: 30, height: -2, scrollBack: 11, trimChrome: false });
    expect(body.offset).toBe(11);
    expect(rows(body.lines)).toEqual(["line 3", "line 4", "line 5", "line 6", "line 7", "line 8"]);
  });

  test("a logical line joined by tmux -J wraps into rows at the pane width, and the offset counts rows", () => {
    const joined = Array.from({ length: 6 }, (_, i) => `word${i}`).join(" ");
    const v = view(`first\n${joined}`);
    const body = v.body({ width: 11, height: 2, scrollBack: 1, trimChrome: false });
    expect(v.wrapped(11, false)).toEqual(["first", "word0 word1", "word2 word3", "word4 word5"]);
    expect(body.maxOffset).toBe(3);
    expect(rows(body.lines)).toEqual(["word2 word3", "── ↓ 1 line"]);
  });

  test("a resize while scrolled back rewraps and clamps the offset to the new width", () => {
    const v = view(["a".repeat(20), "b".repeat(20), "c".repeat(20)].join("\n"));
    const narrow = v.body({ width: 10, height: 3, scrollBack: 3, trimChrome: false });
    expect(narrow.offset).toBe(3);
    expect(rows(narrow.lines)).toEqual(["aaaaaaaaaa", "bbbbbbbbbb", "── ↓ 3 lin"]);
    const wide = v.body({ width: 20, height: 3, scrollBack: 3, trimChrome: false });
    expect(wide.offset).toBe(0);
    expect(rows(wide.lines)).toEqual(["a".repeat(20), "b".repeat(20), "c".repeat(20)]);
  });

  test("trimChrome wraps the transcript above the CLI's input box; rows never exceed the width", () => {
    const v = view(claudeCapture);
    expect(rows(v.body({ width: 40, height: 2, scrollBack: 0, trimChrome: true }).lines)).toEqual(["reply", ""]);
    for (const row of v.body({ width: 7, height: 6, scrollBack: 0, trimChrome: false }).lines) {
      expect(visibleWidth(row)).toBeLessThanOrEqual(7);
    }
  });
});

test("a delivered message's [sent by ...]: prefix is colored in the pane, and the chrome slice still finds the input box", () => {
  const v = view(["❯ [sent by user Adam]: hello", "reply", sep, "❯ draft", sep, "  ⏵⏵ status bar", ""].join("\n"));
  const lines = v.body({ width: 40, height: 2, scrollBack: 0, trimChrome: true }).lines;
  expect(rows(lines)).toEqual(["❯ [sent by user Adam]: hello", "reply"]);
  expect(lines[0]).toBe(`❯ ${BOLD}${BRIGHT_BLUE}[sent by user Adam]:${RESET} hello`);
  expect(lines[1]).toBe("reply");
  expect(v.statusLines(40)).toEqual(["  ⏵⏵ status bar"]);
});

test("the chrome slice follows the CLI: the same capture re-slices when the CLI changes", () => {
  const codexStatus = "gpt-5-codex · ~/proj · Context 42% · 3h left";
  const v = view(["codex reply", "› draft", codexStatus].join("\n"));
  expect(v.statusLines(80)).toEqual([]);
  v.cli = "codex";
  expect(v.chromeSlice().transcriptRaw).toBe("codex reply");
  expect(v.statusLines(80)).toEqual([codexStatus]);
});

test("statusLines are truncated to the width with any cut link closed, and empty without a capture", () => {
  const link = "\x1b]8;;https://example.com/a-long-path\x07https://example.com/a-long-path\x1b]8;;\x07";
  const v = view(["reply", sep, "❯ ", sep, `  ${link}`].join("\n"));
  const [line] = v.statusLines(12);
  expect(stripAnsi(line!)).toBe("  https://ex");
  expect(line!.endsWith("\x1b]8;;\x07")).toBe(true);
  expect(view(null).statusLines(40)).toEqual([]);
  expect(view("").statusLines(40)).toEqual([]);
});

test("reset drops the capture and both caches", () => {
  const v = view(claudeCapture);
  const before = v.wrapped(20, true);
  v.reset();
  expect(v.raw).toBeNull();
  expect(v.wrapped(20, true)).toEqual([]);
  v.raw = claudeCapture;
  expect(v.wrapped(20, true)).not.toBe(before);
  expect(v.wrapped(20, true)).toEqual(before);
});

test("a history jump supports scrolling before repaint and keeps the newest live tail ready", async () => {
  const v = view("old tail");
  const geometry = { width: 30, height: 3, trimChrome: false };
  v.rememberGeometry(geometry);
  expect(await v.jumpToBeginning(async () => numbered(300), () => true)).toBe(true);
  v.raw = "new tail";
  v.scrollBy(-1);
  expect(rows(v.renderBody(geometry).lines)).toEqual(["line 2", "line 3", "── ↓ 297 lines below ──"]);
  expect(v.captureLines(3)).toBe(200);
  v.scrollBy(-300);
  expect(v.renderBody(geometry).lines).toEqual(["new tail", "", ""]);
});

test.each([
  { deltas: [-20, 2], firstRow: "line 8", hasHistory: true },
  { deltas: [-20], firstRow: "live tail", hasHistory: false },
])("queued movement clamps at the tail with deltas $deltas", async ({ deltas, firstRow, hasHistory }) => {
  const v = view("live tail");
  const geometry = { width: 30, height: 4, trimChrome: false };
  const reply = Promise.withResolvers<string>();
  const jump = v.jumpToBeginning(() => reply.promise, () => true);
  for (const delta of deltas) v.scrollBy(delta);
  reply.resolve(numbered(12));
  expect(await jump).toBe(true);
  expect(v.renderBody(geometry).lines[0]).toBe(firstRow);
  expect(v.hasHistory).toBe(hasHistory);
});

test("a failed beginning read replays queued movement against the current capture", async () => {
  const v = view(numbered(100));
  const geometry = { width: 30, height: 10, trimChrome: false };
  expect(v.renderBody(geometry).lines[0]).toBe("line 91");

  const reply = Promise.withResolvers<undefined>();
  const jump = v.jumpToBeginning(() => reply.promise, () => true);
  v.scrollBy(10);
  reply.resolve(undefined);
  expect(await jump).toBe(true);
  expect(v.renderBody(geometry).lines[0]).toBe("line 82");
  expect(v.hasHistory).toBe(false);
});

test("a local timeout replay reverses from the displayed oldest row", async () => {
  const v = view(numbered(300));
  const geometry = { width: 30, height: 10, trimChrome: false };
  v.scrollBack = 300;
  expect(v.renderBody(geometry).lines[0]).toBe("line 1");

  const reply = Promise.withResolvers<undefined>();
  const jump = v.jumpToBeginning(() => reply.promise, () => true);
  v.scrollBy(10);
  v.scrollBy(-10);
  reply.resolve(undefined);
  expect(await jump).toBe(true);
  expect(v.renderBody(geometry).lines[0]).toBe("line 11");

  v.scrollBy(10);
  expect(v.renderBody(geometry).lines[0]).toBe("line 1");
  const retry = v.jumpToBeginning(async () => undefined, () => true);
  v.scrollBy(10);
  expect(await retry).toBe(true);
  expect(v.captureLines(geometry.height)).toBe(321);
});

test.each(["hidden", "missing", "tail"] as const)("a failed beginning read discards queued movement once the capture is %s", async canceledBy => {
  const v = view(numbered(100));
  const geometry = { width: 30, height: 10, trimChrome: false };
  let visible = true;
  const reply = Promise.withResolvers<undefined>();
  const jump = v.jumpToBeginning(() => reply.promise, () => visible);
  v.scrollBy(10);
  if (canceledBy === "hidden") visible = false;
  if (canceledBy === "missing") {
    v.raw = null;
    v.raw = numbered(100);
  }
  if (canceledBy === "tail") v.scrollBack = 0;

  reply.resolve(undefined);
  expect(await jump).toBe(false);
  expect(v.renderBody(geometry).lines[0]).toBe("line 91");
});

test("history keeps its transcript while the status lines and their count come from the live capture", async () => {
  const v = view(claudeCapture);
  const history = claudeCapture.replace("reply", "historical reply").replace("status bar", "historical status");
  expect(await v.jumpToBeginning(async () => history, () => true)).toBe(true);
  expect(v.wrapped(80, true)).toEqual(["historical reply"]);

  v.raw = claudeCapture.replace("status bar", "current status\n  live detail");
  expect(v.statusLines(80)).toEqual(["  ⏵⏵ current status", "  live detail"]);
  expect(v.chromeSlice().statusLines).toHaveLength(2);
  expect(v.wrapped(80, true)).toEqual(["historical reply"]);

  v.raw = null;
  expect(v.hasHistory).toBe(false);
  expect(v.statusLines(80)).toEqual([]);
  expect(v.wrapped(80, true)).toEqual([]);
});

test("a missing session cancels a history read already in flight", async () => {
  const v = view("live tail");
  const reply = Promise.withResolvers<string>();
  const jump = v.jumpToBeginning(() => reply.promise, () => true);
  v.scrollBy(-10);
  v.raw = null;
  v.raw = "new session tail";
  reply.resolve("old session history");
  expect(await jump).toBe(false);
  expect(v.raw).toBe("new session tail");
});

test("changing capture targets discards the old jump and its queued movement", async () => {
  const v = view("old tail");
  const reply = Promise.withResolvers<string>();
  const jump = v.jumpToBeginning(() => reply.promise, () => true);
  v.scrollBy(-10);
  v.reset("new tail");
  expect(await v.jumpToBeginning(async () => numbered(20), () => true)).toBe(true);
  reply.resolve("old history");
  expect(await jump).toBe(false);
  expect(v.renderBody({ width: 30, height: 4, trimChrome: false }).lines[0]).toBe("line 1");
});

describe("panels", () => {
  test("opened in terminal: id, session and the notice centered around the middle row", () => {
    const lines = rows(openedInTerminalPanel(30, 6, "worker", "ib-remote-x"));
    expect(lines).toHaveLength(6);
    expect(lines[2]!.trim()).toBe("worker");
    expect(lines[3]!.trim()).toBe("ib-remote-x");
    expect(lines[4]).toBe(" ".repeat(5) + "[opened in terminal]");
  });

  test("no session: the stopped note for a stopped agent, else the detail when there is one", () => {
    const panel = (state: string, detail?: string) => rows(noSessionPanel(40, 6, { id: "worker", state, stateColor: "", detail }));
    expect(panel("stopped", "Session: s")).toEqual(["worker", "stopped", "", "No active tmux session", "Agent has stopped or been archived.", ""]);
    expect(panel("waiting", "Session: s")).toEqual(["worker", "waiting", "", "No active tmux session", "Session: s", ""]);
    expect(panel("waiting")).toEqual(["worker", "waiting", "", "No active tmux session", "", ""]);
  });
});
