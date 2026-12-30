import { InputFieldComponent } from "./input-field";
import { test, expect, describe, beforeEach, afterEach, mock } from "bun:test";
import { join } from "path";
import { mkdtemp, rm, mkdir, chmod } from "fs/promises";
import { tmpdir } from "os";
import { makeAgent } from "../test-utils";
import type { Agent, FlatEntry, LogWindow, PendingQuestion } from "../agents";
import {
  RightPaneComponent, PANE_MODES, FULL_WIDTH_MODES, TOP_ANCHORED_MODES, DEFAULT_MODE_INDEX,
  cyclePaneMode, jumpToMode, triggerAsyncLoadIfNeeded,
  colorizeDiff, colorizeLog,
  loadAgentLog, loadTailLog, loadTailLogFrom, loadDenials, localPaneReader,
} from "./pane-manager";
import type { PaneCtx, PaneMode, PaneReader, PaneWindowRequest, TailLogMode } from "./pane-manager";
import { SCROLL_STEP } from "./agent-actions";
import { closeOsc8, OSC8_OPEN, OSC8_CLOSE } from "../hyperlinks";
import { stripAnsi } from "../parse-state";
import { visibleWidth } from "@mariozechner/pi-tui";
import { parseDenials } from "../agents";
import { approvalLabel, withApprovals } from "../denial-groups";
import { prepareAccessTable } from "../sandbox";
import { localDenialsKey, REMOTE_DENIALS_POLICY, type DenialsPolicy } from "./denials-pane";
import { CYAN, YELLOW, RESET } from "./colors";
import { localAgentKey } from "./row-keys";
import { FOREST_REPO, FOREST_ROWS, managerForest } from "./test-manager-forest";

/** Build a mock PaneCtx with a real RightPaneComponent */
function makePaneCtx(overrides?: {
  agent?: Agent | null;
  errors?: string[];
  questions?: PendingQuestion[];
  orphanedTmuxSessions?: string[];
}): PaneCtx & { renderCalls: number[] } {
  const renderCalls: number[] = [];
  const rp = new RightPaneComponent();
  rp.errors = overrides?.errors ?? [];
  rp.questions = overrides?.questions ?? [];
  rp.orphanedTmuxSessions = overrides?.orphanedTmuxSessions ?? [];
  return {
    rightPane: rp,
    agentTree: { selectedAgent: overrides?.agent ?? null, agentKey: (a: Agent) => localAgentKey("studio", a) },
    splitPane: { fullWidth: false },
    modeIndex: DEFAULT_MODE_INDEX,
    savedModeIndex: DEFAULT_MODE_INDEX,
    currentAgentKey: overrides?.agent ? localAgentKey("studio", overrides.agent) : null,
    tui: { requestRender: () => renderCalls.push(1) },
    setQuestionsFocused: () => {},
    renderCalls,
  };
}

describe("cyclePaneMode", () => {
  /** Put ctx on `mode` without triggering loads. */
  function setCtxMode(ctx: PaneCtx, mode: PaneMode) {
    ctx.modeIndex = PANE_MODES.indexOf(mode);
    ctx.rightPane.setMode(mode);
  }

  test("a fresh ctx and RightPaneComponent start on AGENT LOG", () => {
    // AGENT LOG is not index 0 (the log modes sit before it so `n` reaches
    // them), so the startup index must come from DEFAULT_MODE_INDEX.
    expect(PANE_MODES[DEFAULT_MODE_INDEX]).toBe("AGENT LOG");
    const ctx = makePaneCtx();
    expect(PANE_MODES[ctx.modeIndex]).toBe("AGENT LOG");
    expect(PANE_MODES[ctx.savedModeIndex]).toBe("AGENT LOG");
    expect(ctx.rightPane.mode).toBe("AGENT LOG");
  });

  test("n (delta -1) from AGENT LOG goes to WATCHDOG LOG, then PROXY LOG", () => {
    const ctx = makePaneCtx();
    cyclePaneMode(ctx, -1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("WATCHDOG LOG");
    expect(ctx.rightPane.mode).toBe("WATCHDOG LOG");
    cyclePaneMode(ctx, -1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("PROXY LOG");
    expect(ctx.rightPane.mode).toBe("PROXY LOG");
  });

  test("p (delta +1) from AGENT LOG goes to INITIAL PROMPT, then DENIALS", () => {
    const ctx = makePaneCtx({ errors: ["err"], questions: [{ id: "q1", agent: "a", question: "?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" }] });
    expect(PANE_MODES[ctx.modeIndex]).toBe("AGENT LOG");
    cyclePaneMode(ctx, 1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("INITIAL PROMPT");
    cyclePaneMode(ctx, 1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("DENIALS");
  });

  test("p (delta +1) walks PROXY LOG -> WATCHDOG LOG -> AGENT LOG", () => {
    const ctx = makePaneCtx();
    setCtxMode(ctx, "PROXY LOG");
    cyclePaneMode(ctx, 1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("WATCHDOG LOG");
    cyclePaneMode(ctx, 1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("AGENT LOG");
  });

  test("cycles backward through modes", () => {
    const ctx = makePaneCtx({ errors: ["err"], questions: [{ id: "q1", agent: "a", question: "?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" }] });
    setCtxMode(ctx, "DENIALS");
    cyclePaneMode(ctx, -1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("INITIAL PROMPT");
  });

  test("skips ERRORS when no errors", () => {
    const ctx = makePaneCtx({ errors: [], questions: [{ id: "q1", agent: "a", question: "?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" }] });
    // ERRORS follows TREE — cycle to it
    setCtxMode(ctx, "TREE");
    cyclePaneMode(ctx, 1);
    // Should skip ERRORS and land on DIFF
    expect(PANE_MODES[ctx.modeIndex]).toBe("DIFF");
  });

  test("skips QUESTIONS when no questions", () => {
    const ctx = makePaneCtx({ errors: ["err"], questions: [] });
    // QUESTIONS follows DIFF — cycle to it
    setCtxMode(ctx, "DIFF");
    cyclePaneMode(ctx, 1);
    // Should skip QUESTIONS and land on STATUS
    expect(PANE_MODES[ctx.modeIndex]).toBe("STATUS");
  });

  test("wraps around forward (STATUS -> skips REPO -> PROXY LOG)", () => {
    const ctx = makePaneCtx({ errors: ["err"], questions: [{ id: "q1", agent: "a", question: "?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" }] });
    setCtxMode(ctx, "STATUS");
    cyclePaneMode(ctx, 1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("PROXY LOG");
  });

  test("wraps around backward (PROXY LOG -> skips REPO -> STATUS)", () => {
    const ctx = makePaneCtx({ errors: ["err"], questions: [{ id: "q1", agent: "a", question: "?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" }] });
    setCtxMode(ctx, "PROXY LOG");
    cyclePaneMode(ctx, -1);
    expect(PANE_MODES[ctx.modeIndex]).toBe("STATUS");
  });
});

describe("right pane edge jumps", () => {
  test.each(["DIFF", "STATUS", "QUESTIONS", "ERRORS", "REPO", "INITIAL PROMPT", "TREE", "DENIALS"] as const)(
    "%s jumps to the same rows as ordinary scrolling",
    async mode => {
      const agent = makeAgent({ id: "agent-edges", repoPath: "/repos/app" });
      const ctx = makePaneCtx({ agent });
      const pane = ctx.rightPane;
      const rows = Array.from({ length: 24 }, (_, i) => `row ${i}`);
      const width = 100;
      pane.displayHeight = 7;
      pane.agent = agent;
      pane.diffContent = rows;
      pane.statusContent = rows;
      pane.promptContent = rows;
      pane.errors = rows;
      pane.questions = [{
        id: "q1", agent: agent.id, question: rows.join("\n"), timestamp: "t", status: "pending", repoPath: agent.repoPath,
      }];
      pane.denialsContent = [{ line: rows.map(row => `${row} additional denial details`).join(" "), timestamp: "t", epoch: 0 }];
      pane.allAgents = rows.map(id => ({ kind: "agent", agent: { ...agent, id }, depth: 0, connector: "" }));
      if (mode === "REPO") {
        pane.selectedRepo = { kind: "repo-header", repoName: "app", repoPath: agent.repoPath };
        pane.repoCoordinatorAgent = agent;
      }
      pane.setMode(mode);
      const initial = pane.render(width);
      let ordinary = initial;
      for (let i = 0; i < 10; i++) {
        const previous = pane.scrollOffset;
        pane.scrollBy(SCROLL_STEP);
        expect(pane.scrollOffset).toBe(previous + SCROLL_STEP);
        ordinary = pane.render(width);
      }
      const endOffset = pane.scrollOffset;
      expect(endOffset).toBeGreaterThan(0);
      expect(ordinary).not.toEqual(initial);

      await pane.jumpToEdge(ctx, false, width);
      expect(pane.scrollOffset).toBe(0);
      expect(pane.render(width)).toEqual(initial);
      await pane.jumpToEdge(ctx, true, width);
      expect(pane.scrollOffset).toBe(endOffset);
      expect(pane.render(width)).toEqual(ordinary);
      pane.scrollBy(SCROLL_STEP);
      expect(pane.scrollOffset).toBe(endOffset);
      pane.scrollBy(-SCROLL_STEP);
      expect(pane.scrollOffset).toBe(Math.max(0, endOffset - SCROLL_STEP));
    },
  );

  test.each([
    [64, [-SCROLL_STEP], SCROLL_STEP],
    [18, [-SCROLL_STEP, -SCROLL_STEP, SCROLL_STEP], 4],
  ] as const)("replays the pending scroll steps in a %i-entry peer log", async (entryCount, steps, firstEntry) => {
    const ctx = makePaneCtx({ agent: makeAgent({ id: "agent-edges" }) });
    const pane = ctx.rightPane;
    pane.displayHeight = 4;
    const firstWindow = Promise.withResolvers<LogWindow>();
    const entries = Array.from({ length: entryCount }, (_, i) => `entry ${i}`);
    const readWindow = mock(async (_mode: TailLogMode, request: PaneWindowRequest): Promise<LogWindow> => request.oldest
      ? { lines: entries, fileSize: 2_000_000, atTop: false, isPlaceholder: false }
      : firstWindow.promise);
    const reader: PaneReader = {
      key: ctx.currentAgentKey!,
      fileSize: async () => 2_000_000,
      readWindow,
      diff: async () => "",
      status: async () => "",
      denialsLogSize: async () => null,
      denials: async () => ({ entries: [], counts: null }),
    };
    const sharedCtx = { ...ctx, paneReader: reader };
    const initialRead = loadTailLogFrom(sharedCtx, reader, "AGENT LOG");
    const jump = pane.jumpToEdge(sharedCtx, true, 80);
    for (const step of steps) pane.scrollBy(step);
    firstWindow.resolve({ lines: entries.slice(-8), fileSize: 2_000_000, atTop: false, isPlaceholder: false });
    await initialRead;
    await jump;

    expect(readWindow.mock.calls.map(([, request]) => request.oldest)).toEqual([undefined, true]);
    expect(pane.render(80)[0]).toBe(` entry ${firstEntry}`);
    await pane.jumpToEdge(sharedCtx, true, 80);
    const oldest = entryCount - pane.displayHeight;
    expect(pane.scrollOffset).toBe(oldest);
    expect(pane.render(80)[0]).toBe(" entry 0");
    pane.scrollBy(SCROLL_STEP);
    expect(pane.scrollOffset).toBe(oldest);
    pane.scrollBy(-SCROLL_STEP);
    await loadTailLogFrom(sharedCtx, reader, "AGENT LOG");
    expect(pane.render(80)[0]).toBe(" entry 10");
    await pane.jumpToEdge(sharedCtx, false, 80);
    expect(pane.render(80).at(-1)).toBe(` entry ${entryCount - 1}`);
    expect(readWindow).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["INITIAL PROMPT", "none"],
    ["DIFF", "none"],
    ["DIFF", "refresh"],
    ["DIFF", "scroll"],
    ["DIFF", "mode change"],
    ["DIFF", "selection change"],
  ] as const)("an edge jump before %s loads with %s", async (mode, change) => {
    const agent = makeAgent({ id: "agent-late-content" });
    const ctx = makePaneCtx({ agent });
    const pane = ctx.rightPane;
    pane.agent = agent;
    pane.displayHeight = 4;
    pane.setMode(mode);
    const ready = Promise.withResolvers<string[]>();
    const response = ready.promise.then(rows => {
      if (mode === "INITIAL PROMPT") pane.promptContent = rows;
      else pane.diffContent = rows;
      pane.updateContent();
    });

    await pane.jumpToEdge(ctx, true, 80);
    expect(stripAnsi(pane.render(80)[0]!)).toContain("Loading");
    if (change === "scroll") pane.scrollBy(-SCROLL_STEP);
    if (change === "refresh") pane.setMode(mode);
    if (change === "mode change") {
      pane.setMode("STATUS");
      pane.setMode(mode);
    }
    if (change === "selection change") pane.resetTailLogs();
    const rows = Array.from({ length: 18 }, (_, i) => `row ${i}`);
    ready.resolve(rows);
    await response;

    const lines = pane.render(80).map(stripAnsi);
    if (change === "none" || change === "refresh") {
      if (mode === "INITIAL PROMPT") expect(lines[0]).toBe(" Prompt:");
      else expect(lines.at(-1)).toBe(" row 17");
      expect(pane.scrollOffset).toBe(mode === "INITIAL PROMPT" ? 16 : 14);
    } else {
      expect(lines[0]).toBe(" row 0");
      expect(pane.scrollOffset).toBe(0);
    }
  });

  test.each(["QUESTIONS", "ERRORS"] as const)("%s keeps the physical end after resizing", async mode => {
    const ctx = makePaneCtx();
    const pane = ctx.rightPane;
    const rows = Array.from({ length: 24 }, (_, i) => `row ${i}`);
    rows.push("last line with enough words to wrap and show the last physical row");
    pane.errors = rows;
    pane.questions = [{
      id: "q1", agent: "worker", question: rows.join("\n"), timestamp: "t", status: "pending", repoPath: "/app",
    }];
    pane.displayHeight = 8;
    pane.setMode(mode);
    await pane.jumpToEdge(ctx, true, 45);
    const originalOffset = pane.scrollOffset;
    pane.render(45);

    pane.displayHeight = 4;
    const resized = pane.render(22);
    expect(pane.scrollOffset).toBe(originalOffset + 4);
    await pane.jumpToEdge(ctx, true, 22);
    expect(resized).toEqual(pane.render(22));
  });

  test.each([
    ["the log remains visible", "none"],
    ["the mode changes", "mode"],
    ["ordinary scrolling changes the target", "scroll"],
  ] as const)(
    "a newest jump waits for an older read when %s",
    async (_case, change) => {
      const agent = makeAgent({ id: "agent-tail-after-read" });
      const ctx = makePaneCtx({ agent });
      const pane = ctx.rightPane;
      pane.agent = agent;
      pane.displayHeight = 2;
      const oldestRead = Promise.withResolvers<LogWindow>();
      const started = Promise.withResolvers<void>();
      let size = 12;
      const fileSize = mock(async () => size);
      const readWindow = mock(async (_mode: TailLogMode, request: PaneWindowRequest): Promise<LogWindow> => {
        if (request.oldest) {
          started.resolve();
          return oldestRead.promise;
        }
        return { lines: ["old tail", "new tail"], fileSize: size, atTop: true, isPlaceholder: false };
      });
      const reader = { ...localPaneReader(agent, ctx.currentAgentKey!), fileSize, readWindow };
      const sharedCtx = { ...ctx, paneReader: reader };
      const oldest = pane.jumpToEdge(sharedCtx, true, 80);
      await started.promise;
      const newest = pane.jumpToEdge(sharedCtx, false, 80);
      if (change === "mode") pane.setMode("INITIAL PROMPT");
      if (change === "scroll") pane.scrollBy(SCROLL_STEP);
      size = 24;
      oldestRead.resolve({ lines: ["old head", "old tail"], fileSize: 12, atTop: true, isPlaceholder: false });
      await Promise.all([oldest, newest]);

      if (change === "none") {
        expect(fileSize).toHaveBeenCalledTimes(2);
        expect(readWindow.mock.calls.map(([, request]) => request.oldest)).toEqual([true, undefined]);
        expect(pane.render(80).at(-1)).toBe(" new tail");
      } else {
        expect(fileSize).toHaveBeenCalledTimes(1);
        expect(readWindow).toHaveBeenCalledTimes(1);
      }
    },
  );

  test("the newest edge shows the final wrapped row and the next ordinary scroll keeps its usual step", async () => {
    const ctx = makePaneCtx();
    const pane = ctx.rightPane;
    const width = 16;
    pane.displayHeight = 3;
    pane.agentLogContent = [
      ...Array.from({ length: 30 }, (_, i) => `entry ${i}`),
      "newest-start more words and still more words before newest-end",
    ];
    pane.updateContent();
    pane.scrollOffset = SCROLL_STEP;
    const ordinaryStep = pane.render(width);

    await pane.jumpToEdge(ctx, false, width);
    expect(pane.render(width).at(-1)).toBe(" newest-end");
    pane.scrollBy(SCROLL_STEP);
    expect(pane.render(width)).toEqual(ordinaryStep);
  });

  test("both edges of one heavily wrapped log entry are reachable", async () => {
    const ctx = makePaneCtx();
    const pane = ctx.rightPane;
    const width = 16;
    pane.displayHeight = 3;
    pane.agentLogContent = ["oldest-start long enough to wrap before the final newest-end"];
    await pane.jumpToEdge(ctx, false, width);
    expect(pane.render(width).at(-1)).toBe(" newest-end");
    await pane.jumpToEdge(ctx, true, width);
    expect(pane.render(width)[0]).toBe(" oldest-start");
  });

  test.each([
    ["INITIAL PROMPT", false, "Prompt:"],
    ["ERRORS", true, "1 error(s)"],
  ] as const)("%s shows the final physical row of one long final entry", async (mode, upToEnd, title) => {
    const agent = makeAgent({ id: "agent-wrapped-end" });
    const ctx = makePaneCtx({ agent });
    const pane = ctx.rightPane;
    pane.agent = agent;
    pane.displayHeight = mode === "ERRORS" ? 4 : 3;
    const entry = "oldest-start long enough to wrap before the final newest-end";
    pane.promptContent = [entry];
    pane.errors = [entry];
    pane.setMode(mode);
    const width = 16;

    await pane.jumpToEdge(ctx, !upToEnd, width);
    const beginning = pane.render(width);
    expect(stripAnsi(beginning[0]!)).toContain(title);
    expect(beginning.at(-1)).toBe(" oldest-start");
    await pane.jumpToEdge(ctx, upToEnd, width);
    const ending = pane.render(width);
    expect(ending.at(-1)).toBe(" newest-end");
    pane.scrollBy(upToEnd ? SCROLL_STEP : -SCROLL_STEP);
    expect(pane.render(width)).toEqual(ending);
    pane.scrollBy(upToEnd ? -SCROLL_STEP : SCROLL_STEP);
    expect(pane.render(width)).toEqual(beginning);
  });

  test("QUESTIONS keeps the hanging indent when jumping to the last physical rows", async () => {
    const ctx = makePaneCtx();
    const pane = ctx.rightPane;
    const width = 26;
    const rowWidth = width - 3;
    const opening = "question-start ";
    const filler = "x".repeat(rowWidth * 9 - "> a: ".length - opening.length);
    pane.displayHeight = 7;
    pane.questions = [{
      id: "q1", agent: "a", question: `${opening}${filler}question-end`, timestamp: "t", status: "pending", repoPath: "/app",
    }];
    pane.setMode("QUESTIONS");
    const beginning = pane.render(width);
    expect(stripAnsi(beginning[0]!)).toContain("question-start");

    await pane.jumpToEdge(ctx, true, width);
    const ending = pane.render(width);
    expect(ending.map(stripAnsi)).toContain("   question-end");
    pane.scrollBy(SCROLL_STEP);
    expect(pane.render(width)).toEqual(ending);
    pane.scrollBy(-SCROLL_STEP);
    expect(pane.render(width)).toEqual(beginning);
  });
});

describe("jumpToMode", () => {
  test("sets modeIndex and mode", () => {
    const ctx = makePaneCtx();
    jumpToMode(ctx, "DIFF");
    expect(ctx.modeIndex).toBe(PANE_MODES.indexOf("DIFF"));
    expect(ctx.rightPane.mode).toBe("DIFF");
  });

  test("sets fullWidth for FULL_WIDTH_MODES", () => {
    const ctx = makePaneCtx();
    jumpToMode(ctx, "DIFF");
    expect(ctx.splitPane.fullWidth).toBe(true);
    jumpToMode(ctx, "AGENT LOG");
    expect(ctx.splitPane.fullWidth).toBe(false);
  });
});

describe("triggerAsyncLoadIfNeeded", () => {
  test("does nothing when no agent", () => {
    const ctx = makePaneCtx({ agent: null });
    ctx.modeIndex = PANE_MODES.indexOf("DIFF");
    // Should not throw
    triggerAsyncLoadIfNeeded(ctx);
  });

  test("triggers load for DIFF mode", () => {
    const agent = makeAgent({ id: "agent-1" });
    const ctx = makePaneCtx({ agent });
    ctx.modeIndex = PANE_MODES.indexOf("DIFF");
    // diffContent is null and not loading, so it should set diffLoading
    triggerAsyncLoadIfNeeded(ctx);
    expect(ctx.rightPane.diffLoading).toBe(true);
  });

  test("triggers load for STATUS mode", () => {
    const agent = makeAgent({ id: "agent-1" });
    const ctx = makePaneCtx({ agent });
    ctx.modeIndex = PANE_MODES.indexOf("STATUS");
    triggerAsyncLoadIfNeeded(ctx);
    expect(ctx.rightPane.statusLoading).toBe(true);
  });

  test("does not reload DIFF if already loading", () => {
    const agent = makeAgent({ id: "agent-1" });
    const ctx = makePaneCtx({ agent });
    ctx.modeIndex = PANE_MODES.indexOf("DIFF");
    ctx.rightPane.diffLoading = true;
    // Should not reset or re-trigger
    triggerAsyncLoadIfNeeded(ctx);
    expect(ctx.rightPane.diffLoading).toBe(true);
  });
});

describe("RightPaneComponent", () => {
  test("setMode resets scrollOffset", () => {
    const rp = new RightPaneComponent();
    rp.scrollOffset = 15;
    rp.setMode("DIFF");
    expect(rp.scrollOffset).toBe(0);
    expect(rp.mode).toBe("DIFF");
  });

  test("render pads to displayHeight", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 10;
    rp.setMode("AGENT LOG");
    const lines = rp.render(40);
    expect(lines).toHaveLength(10);
  });

  test("render wraps for AGENT LOG mode", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.agentLogContent = ["short line", "another line"];
    rp.setMode("AGENT LOG");
    const lines = rp.render(40);
    expect(lines).toHaveLength(20);
    expect(stripAnsi(lines[0]!).trim()).toBe("short line");
  });

  test("AGENT LOG word-wraps at word boundaries (no mid-token split)", () => {
    // AGENT LOG (like INITIAL PROMPT / ERRORS) is agent prose — the non-QUESTIONS
    // branch word-wraps via wordWrapLines: it breaks at spaces so words aren't
    // split mid-token, hard-wrapping only over-width tokens. Every word below is
    // shorter than the wrap width, so each must appear whole on a single row — a
    // character-wrap would break a word straddling the boundary.
    const words = [
      "antidisestablish",
      "reflow",
      "keeps",
      "whole",
      "words",
      "intact",
      "across",
      "boundaries",
      "reliably",
      "everywhere",
    ];
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.agentLogContent = [words.join(" ")];
    rp.setMode("AGENT LOG");
    const width = 24;
    const rows = rp.render(width).map(stripAnsi);
    const contentRows = rows.filter((r) => r.trim().length > 0);
    // The single logical line wrapped across several rows.
    expect(contentRows.length).toBeGreaterThan(1);
    // Every whole word survives intact on ONE row (no mid-word split).
    for (const word of words) {
      expect(contentRows.some((r) => r.includes(word))).toBe(true);
    }
    // No rendered row exceeds the pane width.
    for (const r of rows) {
      expect(visibleWidth(r)).toBeLessThanOrEqual(width);
    }
  });

  test("WATCHDOG LOG / PROXY LOG are agent-specific, bottom-anchored, split-width modes", () => {
    for (const mode of ["WATCHDOG LOG", "PROXY LOG"] as const) {
      expect(FULL_WIDTH_MODES.has(mode)).toBe(false);
      expect(TOP_ANCHORED_MODES.has(mode)).toBe(false);
      // Agent-specific: with a repo header (no agent) selected the pane shows
      // the repo summary instead of the log.
      const rp = new RightPaneComponent();
      rp.selectedRepo = { kind: "repo-header", repoName: "my-repo", repoPath: "/repos/my-repo" };
      rp.setMode(mode);
      expect(rp.render(40).map(stripAnsi).join("\n")).toContain("my-repo");
    }
  });

  for (const [mode, field] of [["WATCHDOG LOG", "watchdogLogContent"], ["PROXY LOG", "proxyLogContent"]] as const) {
    test(`${mode} word-wraps at word boundaries like AGENT LOG`, () => {
      const words = ["antidisestablish", "reflow", "keeps", "whole", "words", "intact", "across", "boundaries"];
      const rp = new RightPaneComponent();
      rp.displayHeight = 20;
      rp[field] = [words.join(" ")];
      rp.setMode(mode);
      const width = 24;
      const rows = rp.render(width).map(stripAnsi);
      const contentRows = rows.filter((r) => r.trim().length > 0);
      expect(contentRows.length).toBeGreaterThan(1);
      for (const word of words) {
        expect(contentRows.some((r) => r.includes(word))).toBe(true);
      }
      for (const r of rows) {
        expect(visibleWidth(r)).toBeLessThanOrEqual(width);
      }
    });

    test(`${mode} is bottom-anchored (newest line on the last row)`, () => {
      const rp = new RightPaneComponent();
      rp.displayHeight = 5;
      rp[field] = Array.from({ length: 12 }, (_, i) => `entry${i}`);
      rp.setMode(mode);
      const rows = rp.render(40).map((r) => stripAnsi(r).trim());
      expect(rows).toEqual(["entry7", "entry8", "entry9", "entry10", "entry11"]);
    });

    test(`${mode} shows a loading placeholder naming its file before the first read`, () => {
      const rp = new RightPaneComponent();
      rp.agent = makeAgent({ id: "agent-placeholder" });
      rp.setMode(mode);
      const fileName = mode === "WATCHDOG LOG" ? "watchdog.log" : "sandbox-proxy.log";
      expect(rp.render(60).map(stripAnsi).join("\n")).toContain(`Loading ${fileName}...`);
    });
  }

  const allowing = ({ allow = [], deny = [], denyPaths = [] }: { allow?: string[]; deny?: string[]; denyPaths?: string[] }): DenialsPolicy => ({
    policy: {
      allow, deny, sandboxed: true, domains: [], agentsDir: "/repo/.itsybitsy/agents",
      access: prepareAccessTable({ allowRead: [], allowWrite: [], deny: denyPaths, runtimeRoots: [], runtimeDenyRoots: [] }),
    },
    refusal: null,
  });
  const selected = (rp: RightPaneComponent) => rp.denials.selectedFor(localDenialsKey(rp.agent!)).map(approvalLabel);
  /** DENIALS over `lines`, with an agent whose policy allows only Bash(ls:*). */
  function denialsPane(lines: string[], policy?: DenialsPolicy): RightPaneComponent {
    const rp = new RightPaneComponent();
    rp.agent = makeAgent({ id: "agent-denials" });
    rp.displayHeight = 20;
    rp.denialsPolicy = policy ?? allowing({ allow: ["Bash(ls:*)"] });
    rp.denialsContent = parseDenials(lines);
    rp.denials.focused = true;
    rp.setMode("DENIALS");
    return rp;
  }
  const bashDenial = (command: string, second = 0) =>
    `[2026-12-28 16:00:${String(second).padStart(2, "0")}] [PreToolUse] Permission denied: Bash — Tool not in allow list: Bash(${JSON.stringify(command)})`;
  const proxyDenial = (host: string, second = 0) =>
    `[2026-12-28 16:00:${String(second).padStart(2, "0")}] [SandboxProxy] denied network-outbound target="${host}:443"`;
  const shown = (rp: RightPaneComponent, width = 120) => rp.render(width).map(stripAnsi).map(row => row.trimEnd());

  test("DENIALS lists each unique denial once with its count, in a section for its kind, the last first denied on top", () => {
    const rp = denialsPane([
      bashDenial("git push", 1), bashDenial("ls -la", 2), proxyDenial("a.example", 3), bashDenial("git push", 4),
      '[2026-12-28 16:00:05] [Sandbox] file-read-data process="x" pid=1 target="/opt/x" launch=l boot=b mach=1',
      '[2026-12-28 16:00:05] [Sandbox] mach-lookup process="x" pid=1 target="com.apple.y" launch=l boot=b mach=1',
      "[2026-12-28 16:00:06] [SandboxCollector] ERROR: launch=sandbox-log.ABC collector unavailable",
    ]);
    expect(shown(rp).filter(Boolean)).toEqual([
      " 6 denial(s), 1 collector alert(s) · 6 unique · 3 still denied · 1 approved since · 2 cannot be approved here · 0",
      " selected for the next refresh",
      " [ Confirm 0 approval(s) & refresh sandbox ]  j/k/J/K: move · Space: select, again to widen · Enter: confirm",
      " Paths",
      " ▸ [ ] 1× 12-28 16:00 read /opt/x",
      " Domains",
      "   [ ] 1× 12-28 16:00 a.example",
      " Terminal commands",
      "    ✓  1× 12-28 16:00 Bash(ls -la)",
      "   [ ] 2× 12-28 16:00 Bash(git push)",
      " Other",
      "    –  1× 12-28 16:00 [SandboxCollector] ERROR: collector unavailable (collector alert)",
      "    –  1× 12-28 16:00 mach-lookup com.apple.y (x) (not a tool, path or domain)",
    ]);
    // Selected for the next refresh, and then approved by it: the row stays where it is.
    rp.moveDenialCursor(3);
    const at = shown(rp).indexOf(" ▸ [ ] 2× 12-28 16:00 Bash(git push)");
    rp.denials.cycle();
    expect(shown(rp, 160)[0]).toContain("3 still denied · 1 approved since · 2 cannot be approved here · 1 selected for the next refresh");
    expect(shown(rp)).toContain(" ▸ [x] 2× 12-28 16:00 Bash(git push)");
    rp.denialsPolicy = allowing({ allow: ["Bash(ls:*)", "Bash(git push)"] });
    rp.updateContent();
    expect(shown(rp, 160)[0]).toContain("2 still denied · 2 approved since · 2 cannot be approved here · 0 selected for the next refresh");
    expect(shown(rp).indexOf(" ▸  ✓  2× 12-28 16:00 Bash(git push)")).toBe(at);
  });

  test("DENIALS: the header counts denials as the rows do, duplicate reports included", () => {
    const line = '[2026-12-28 16:00:05] [Sandbox] file-read-data process="x" pid=1 target="/opt/x" launch=l boot=b mach=1';
    const rows = shown(denialsPane([line, `${line} duplicates=29`]));
    expect(rows[0]).toContain("30 denial(s) · 1 unique");
    expect(rows.join("\n")).toContain("[ ] 30× 12-28 16:00 read /opt/x");
  });

  test("DENIALS: Space steps a command from exact to its program, then off, and a wide approval marks the rows it covers", () => {
    const rp = denialsPane([bashDenial("git pull", 1), bashDenial("git push origin main", 2)]);
    const row = (text: string) => shown(rp).find(line => line.includes(text));
    const steps = Array.from({ length: 4 }, () => {
      expect(rp.denials.cycle()).toBeNull();
      return selected(rp);
    });
    expect(steps).toEqual([["Bash(git push origin main)"], ["Bash(git push:*)"], ["Bash(git:*)"], []]);
    for (let i = 0; i < 3; i++) rp.denials.cycle();
    expect(row("Bash(git push origin main)")).toContain("[x] 1× 12-28 16:00 Bash(git push origin main) → Bash(git:*)");
    expect(row("Bash(git pull)")).toContain("[+] 1× 12-28 16:00 Bash(git pull) → Bash(git:*)");
    // Two rows with the same approval: both are selected, and one is approved.
    rp.moveDenialCursor(1);
    for (let i = 0; i < 3; i++) rp.denials.cycle();
    expect(shown(rp)[0]).toContain("2 selected for the next refresh");
    expect(shown(rp)[1]).toContain("[ Confirm 1 approval(s) & refresh sandbox ]");
  });

  test("DENIALS: Space takes a path up one folder at a time to its first, then off", () => {
    const write = `[2026-12-28 16:00:01] [Sandbox] file-write-create process="x" pid=1 target="/opt/a/b/c.txt" launch=l boot=b mach=1`;
    const rp = denialsPane([write]);
    const steps = Array.from({ length: 6 }, () => {
      expect(rp.denials.cycle()).toBeNull();
      return selected(rp);
    });
    expect(steps).toEqual([["write /opt/a/b/c.txt"], ["write /opt/a/b"], ["write /opt/a"], ["write /opt"], [], ["write /opt/a/b/c.txt"]]);
    rp.denials.cycle();
    // A reload keeps the step it is on.
    rp.denialsContent = parseDenials([write, bashDenial("make", 2)]);
    rp.updateContent();
    expect(shown(rp).join("\n")).toContain("[x] 1× 12-28 16:00 write /opt/a/b/c.txt → write /opt/a/b");
  });

  test("DENIALS: Space widens a domain to all names under each parent, then off, and marks the other rows it covers", () => {
    const rp = denialsPane([proxyDenial("api.mumble.com", 1), proxyDenial("foo.bar.mumble.com", 2)]);
    const steps = Array.from({ length: 4 }, () => {
      expect(rp.denials.cycle()).toBeNull();
      return selected(rp);
    });
    expect(steps).toEqual([["foo.bar.mumble.com"], ["*.bar.mumble.com"], ["*.mumble.com"], []]);
    for (let i = 0; i < 3; i++) rp.denials.cycle();
    expect(shown(rp)).toContain(" ▸ [x] 1× 12-28 16:00 foo.bar.mumble.com → *.mumble.com");
    expect(shown(rp)).toContain("   [+] 1× 12-28 16:00 api.mumble.com → *.mumble.com");
  });

  test("DENIALS: a path selected for reading and, with its folder, for writing is one approval for writing", () => {
    const read = `[2026-12-28 16:00:02] [Sandbox] file-read-data process="x" pid=1 target="/opt/a/b" launch=l boot=b mach=1`;
    const write = `[2026-12-28 16:00:01] [Sandbox] file-write-create process="x" pid=1 target="/opt/a/b" launch=l boot=b mach=1`;
    const rp = denialsPane([read, write]);
    rp.denials.cycle();
    rp.moveDenialCursor(1);
    rp.denials.cycle();
    rp.denials.cycle();
    expect(selected(rp)).toEqual(["write /opt/a"]);
    expect(shown(rp).join("\n")).toContain("2 selected for the next refresh");
    // The read's row names what is approved for it, after its own selection.
    expect(shown(rp).join("\n")).toContain("read /opt/a/b → write /opt/a");
    rp.moveDenialCursor(-1);
    rp.denials.cycle();
    expect(shown(rp).join("\n")).toContain("read /opt/a/b → read /opt/a → write /opt/a");
    rp.denials.deselect(localDenialsKey(rp.agent!), [{ kind: "path", op: "write", path: "/opt/a" }]);
    expect(shown(rp).join("\n")).toContain("0 selected for the next refresh");
  });

  test("DENIALS: a reload drops a selected folder that no longer opens its row", () => {
    const rp = denialsPane([`[2026-12-28 16:00:01] [Sandbox] file-write-create process="x" pid=1 target="/opt/a/b" launch=l boot=b mach=1`]);
    rp.denials.cycle();
    rp.denials.cycle();
    expect(selected(rp)).toEqual(["write /opt/a"]);
    const { policy } = rp.denialsPolicy;
    rp.denialsPolicy = { policy: withApprovals([{ kind: "path", op: "read", path: "/opt/a/b" }], policy!), refusal: null };
    rp.updateContent();
    expect(selected(rp)).toEqual([]);
  });

  test("DENIALS: J and K go to the last and the first row", () => {
    const rp = denialsPane(Array.from({ length: 9 }, (_, i) => bashDenial(`tool${i}`, i)));
    const cursor = () => shown(rp).find(row => row.includes("▸"));
    rp.moveDenialCursor(Infinity);
    expect(cursor()).toContain("Bash(tool0)");
    rp.moveDenialCursor(1);
    expect(cursor()).toContain("Bash(tool0)");
    rp.moveDenialCursor(-Infinity);
    expect(cursor()).toContain("Bash(tool8)");
  });

  test("DENIALS: two commands whose labels look alike are two approvals", () => {
    const rp = denialsPane([bashDenial('printf "a\tb"', 1), bashDenial('printf "a\\tb"', 2)]);
    rp.denials.cycle();
    rp.moveDenialCursor(1);
    rp.denials.cycle();
    expect(rp.denials.selectedFor(localDenialsKey(rp.agent!))).toHaveLength(2);
  });

  test("DENIALS: a row with no approval of its own is marked when another row's approval covers it", () => {
    const read = (path: string, second: number) => `[2026-12-28 16:00:0${second}] [Sandbox] file-read-data process="x" pid=1 target="${path}" launch=l boot=b mach=1`;
    const rp = denialsPane([read("/opt/x/Notes?.md", 1), read("/opt/x", 2)]);
    const notes = () => shown(rp).find(row => row.includes("Notes"));
    expect(notes()).toStartWith("    –  ");
    rp.denials.cycle();
    expect(notes()).toBe("   [+] 1× 12-28 16:00 read /opt/x/Notes?.md → read /opt/x");
  });

  test("DENIALS: the selection survives new log lines and another agent's view, and drops once approved", () => {
    const lines = [bashDenial("git push", 1)];
    const rp = denialsPane(lines);
    rp.denials.cycle();
    rp.denialsContent = parseDenials([...lines, bashDenial("make", 2)]);
    rp.updateContent();
    expect(selected(rp)).toEqual(["Bash(git push)"]);
    const [first, content] = [rp.agent, rp.denialsContent];
    rp.agent = makeAgent({ id: "agent-other" });
    rp.updateContent();
    expect(selected(rp)).toEqual([]);
    rp.agent = first;
    rp.denialsContent = content;
    rp.updateContent();
    expect(selected(rp)).toHaveLength(1);
    // No row shows it any more, so Enter must not approve it.
    rp.denialsContent = parseDenials([bashDenial("make", 2)]);
    rp.updateContent();
    expect(selected(rp)).toEqual([]);
    rp.denialsContent = content;
    rp.updateContent();
    rp.denials.cycle();
    expect(selected(rp)).toHaveLength(1);
    rp.denialsPolicy = allowing({ allow: ["Bash(make)"] });
    rp.updateContent();
    expect(selected(rp)).toEqual([]);
    expect(shown(rp).find(line => line.includes("make"))).toContain("✓");
  });

  test("DENIALS: rows that cannot be selected say why", () => {
    expect(denialsPane([bashDenial("ls")]).denials.cycle()).toBe("Already approved for this agent");
    expect(denialsPane(['[2026-12-28 16:00:05] [Sandbox] mach-lookup process="x" pid=1 target="y" launch=l boot=b mach=1']).denials.cycle())
      .toBe("Cannot be approved here: not a tool, path or domain");
    // What the policy denies now decides, not what the log says denied it then.
    const path = "[2026-12-28 16:00:05] [PreToolUse] Permission denied: Read — Access denied: read /opt/x/a matches a paths.deny entry \"/opt/x\"";
    expect(denialsPane([path], allowing({ denyPaths: ["/opt/x"] })).denials.cycle()).toBe("Cannot be approved here: a deny rule covers it");
    expect(denialsPane([path]).denials.cycle()).toBeNull();
    expect(denialsPane([bashDenial("git push")], allowing({ deny: ["Bash(git:*)"] })).denials.cycle()).toBe("Cannot be approved here: a deny rule covers it");
    const remote = denialsPane([bashDenial("make")], REMOTE_DENIALS_POLICY);
    expect(remote.denials.cycle()).toBe("Approve a remote agent's denials on its own machine");
    expect(shown(remote).join("\n")).not.toContain("Confirm");
    expect(shown(remote)[1]).toBe(" Approve a remote agent's denials on its own machine");
    expect(shown(remote)).toContain(" Terminal commands");
  });

  test("DENIALS: the cursor scrolls into view under the pinned header, and ; and l take it along", () => {
    const rp = denialsPane(Array.from({ length: 30 }, (_, i) => proxyDenial(`host-${i}.example`, i)));
    rp.displayHeight = 8;
    const hosts = () => shown(rp).flatMap(row => /host-(\d+)/.exec(row)?.[1] ?? []).map(Number);
    const heading = () => shown(rp).includes(" Domains");
    expect(hosts()).toEqual([29, 28, 27, 26]);
    for (let i = 0; i < 6; i++) rp.moveDenialCursor(1);
    expect(heading()).toBe(false);
    expect(hosts()).toEqual([27, 26, 25, 24, 23]);
    expect(shown(rp).at(-1)).toContain("▸");
    rp.scrollBy(10);
    expect(hosts()).toEqual([17, 16, 15, 14, 13]);
    expect(shown(rp)[0]).toContain("30 denial(s)");
    // The cursor came along, so Space acts on a row that shows.
    const cursor = () => shown(rp).find(row => row.includes("▸"));
    expect(cursor()).toContain("host-17.");
    rp.moveDenialCursor(1);
    expect(cursor()).toContain("host-16.");
    expect(hosts()).toEqual([17, 16, 15, 14, 13]);
    // Back at the top, the section's heading shows again.
    for (let i = 0; i < 13; i++) rp.moveDenialCursor(-1);
    expect(hosts()).toEqual([29, 28, 27, 26]);
    expect(heading()).toBe(true);
  });

  test("DENIALS: a command longer than the pane keeps its cursor and state on the first row that shows", () => {
    const rp = denialsPane([bashDenial(`echo ${"x".repeat(3000)}`)]);
    rp.displayHeight = 8;
    rp.denials.cycle();
    expect(shown(rp)[4]).toStartWith(" ▸ [x] 1×");
    rp.scrollBy(10);
    const rows = shown(rp);
    expect(rows[3]).toStartWith(" ▸ [x] xxx");
    expect(rows.slice(4).every(row => row.startsWith("       xxx"))).toBe(true);
    for (const row of rp.render(120)) expect(visibleWidth(row)).toBeLessThanOrEqual(120);
    // Without the cursor the state still shows.
    rp.denials.focused = false;
    expect(shown(rp)[3]).toStartWith("   [x] xxx");
  });

  test("DENIALS: after a jump to the top, new denials above the cursor's row take the view along for good", async () => {
    const lines = Array.from({ length: 45 }, (_, i) => proxyDenial(`host-${i}.example`, i));
    const rp = denialsPane(lines);
    rp.displayHeight = 10;
    const cursor = () => shown(rp).find(row => row.includes("▸"));
    await rp.jumpToEdge({} as PaneCtx, false, 120);
    expect(cursor()).toContain("host-44.");
    rp.denialsContent = parseDenials([...lines, ...Array.from({ length: 15 }, (_, i) => proxyDenial(`new-${i}.example`, 45 + i))]);
    rp.updateContent();
    expect(cursor()).toContain("host-44.");
    // One row up from there, not from the old edge.
    rp.scrollBy(-1);
    expect(cursor()).toContain("new-0.");
  });

  test("DENIALS: a list cut short counts log lines, since the lines left out may stand for several denials", () => {
    const rp = denialsPane([proxyDenial("a.example")]);
    rp.denialsCounts = { total: 7, alerts: 0 };
    expect(shown(rp)[0]).toContain("7 denial log line(s) · 1 unique");
    expect(shown(rp)).toContain(" Showing the newest 1 of 7 log lines");
  });

  test("DENIALS: a focused cursor stays on its row, and on screen, as denials arrive and the pane shrinks", () => {
    const lines = Array.from({ length: 10 }, (_, i) => proxyDenial(`host-${i}.example`, i));
    const rp = denialsPane(lines);
    rp.displayHeight = 8;
    const cursor = () => shown(rp).find(row => row.includes("▸"));
    expect(cursor()).toContain("host-9.");
    rp.denialsContent = parseDenials([...lines, ...Array.from({ length: 10 }, (_, i) => proxyDenial(`new-${i}.example`, 20 + i))]);
    rp.updateContent();
    expect(cursor()).toContain("host-9.");
    rp.displayHeight = 5;
    expect(cursor()).toContain("host-9.");
  });

  test("DENIALS keeps a command's spaces across wrapped rows, and no row exceeds the pane", () => {
    const command = `printf 'a${" ".repeat(24)}b ❤️'`;
    const rp = denialsPane([bashDenial(command)]);
    for (let width = 34; width <= 64; width++) {
      const rows = rp.render(width).map(stripAnsi);
      for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
      const first = rows.findIndex(row => row.includes("▸"));
      const text = rows.slice(first).filter(row => row !== " ").map((row, i) => row.slice(i === 0 ? 1 : 7)).join("");
      expect(text).toContain(`Bash(${command})`);
    }
  });

  test("filteredQuestions returns all when no agent", () => {
    const rp = new RightPaneComponent();
    rp.questions = [
      { id: "q1", agent: "a1", question: "Q1?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
      { id: "q2", agent: "a2", question: "Q2?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
    ];
    rp.agent = null;
    expect(rp.filteredQuestions).toHaveLength(2);
  });

  test("filteredQuestions filters by agent ID when agent is set", () => {
    const rp = new RightPaneComponent();
    rp.questions = [
      { id: "q1", agent: "a1", question: "Q1?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
      { id: "q2", agent: "a2", question: "Q2?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
      { id: "q3", agent: "a1", question: "Q3?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
    ];
    rp.agent = makeAgent({ id: "a1" });
    const filtered = rp.filteredQuestions;
    expect(filtered).toHaveLength(2);
    expect(filtered.every((q) => q.agent === "a1")).toBe(true);
  });

  test("filteredQuestions leaves out a question from the same agent id in another repo", () => {
    const rp = new RightPaneComponent();
    rp.questions = [
      { id: "q1", agent: "a1", question: "here?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/test" },
      { id: "q2", agent: "a1", question: "there?", timestamp: "t", status: "pending" as const, repoPath: "/tmp/other" },
    ];
    rp.agent = makeAgent({ id: "a1" });
    expect(rp.filteredQuestions.map((q) => q.id)).toEqual(["q1"]);
  });

  test("ERRORS mode shows errors and orphaned sessions", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.errors = ["some error"];
    rp.orphanedTmuxSessions = ["orphan-1"];
    rp.setMode("ERRORS");
    const lines = rp.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("2 error(s)");
    expect(text).toContain("orphan-1");
  });

  test("ERRORS mode shows 'No errors' when empty", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 10;
    rp.errors = [];
    rp.orphanedTmuxSessions = [];
    rp.setMode("ERRORS");
    const lines = rp.render(40);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("No errors");
  });

  test("DIFF mode shows loading when diffLoading", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 10;
    rp.agent = makeAgent({ id: "a1" });
    rp.diffLoading = true;
    rp.setMode("DIFF");
    const lines = rp.render(40);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Loading diff");
  });

  test("STATUS mode shows status content", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 10;
    rp.agent = makeAgent({ id: "a1" });
    rp.statusContent = ["On branch main", "nothing to commit"];
    rp.setMode("STATUS");
    const lines = rp.render(60);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("On branch main");
  });
});

describe("colorizeDiff", () => {
  test("colorizes + lines green", () => {
    const result = colorizeDiff(["+added"]);
    expect(result[0]).toContain("\x1b[32m");
    expect(stripAnsi(result[0]!)).toBe("+added");
  });

  test("colorizes - lines red", () => {
    const result = colorizeDiff(["-removed"]);
    expect(result[0]).toContain("\x1b[31m");
  });

  test("colorizes @@ lines dim", () => {
    const result = colorizeDiff(["@@ -1,3 +1,4 @@"]);
    expect(result[0]).toContain("\x1b[2m");
  });

  test("colorizes diff header dim", () => {
    const result = colorizeDiff(["diff --git a/f b/f"]);
    expect(result[0]).toContain("\x1b[2m");
  });

  test("leaves context lines unchanged", () => {
    const result = colorizeDiff(["  unchanged line"]);
    expect(result[0]).toBe("  unchanged line");
  });
});

describe("colorizeLog", () => {
  test("dims timestamps", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26] Some event"]);
    expect(result[0]).toContain("\x1b[2m");
    expect(stripAnsi(result[0]!)).toBe("[2026-03-05 15:37:26] Some event");
  });

  test("cyan-izes bracket markers after timestamps", () => {
    const result = colorizeLog(["[2026-03-05 15:37:26] [PreToolUse] Permission denied"]);
    expect(result[0]).toContain("\x1b[36m");
    expect(stripAnsi(result[0]!)).toBe("[2026-03-05 15:37:26] [PreToolUse] Permission denied");
  });

  test("colors markers in a long denial and preserves empty and unclosed brackets", () => {
    const timestamp = "[2026-12-08 22:28:05]";
    const command = "tool argument ".repeat(3000);
    const suffix = "[".repeat(2048);
    const line = `${timestamp} [PreToolUse] Permission denied: ${command}[] [[arg]] ${suffix}`;
    const start = performance.now();
    const [colored] = colorizeLog([line]);
    expect(performance.now() - start).toBeLessThan(500);
    expect(colored).toBe(`\x1b[2m${timestamp}\x1b[0m \x1b[36m[PreToolUse]\x1b[0m Permission denied: ${command}[] \x1b[36m[[arg]\x1b[0m] ${suffix}`);
  });
});

describe("REPO mode with coordinator", () => {
  test("computeRepoCoordinatorSplit returns full height for repo when no coordinator", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 30;
    rp.repoCoordinatorAgent = null;
    const { repoHeight, coordinatorHeight } = rp.computeRepoCoordinatorSplit();
    expect(repoHeight).toBe(30);
    expect(coordinatorHeight).toBe(0);
  });

  test("computeRepoCoordinatorSplit splits height when coordinator exists", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 30;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    const { repoHeight, coordinatorHeight } = rp.computeRepoCoordinatorSplit();
    expect(repoHeight + coordinatorHeight).toBe(30);
    expect(coordinatorHeight).toBeGreaterThanOrEqual(5);
    expect(repoHeight).toBeGreaterThanOrEqual(3);
  });

  test("computeRepoCoordinatorSplit respects height offset", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 30;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHeightOffset = 3;
    const { repoHeight: rh1, coordinatorHeight: ch1 } = rp.computeRepoCoordinatorSplit();

    rp.repoCoordinatorHeightOffset = 0;
    const { repoHeight: rh2, coordinatorHeight: ch2 } = rp.computeRepoCoordinatorSplit();

    // With positive offset, coordinator should be larger
    expect(ch1).toBeGreaterThan(ch2);
    expect(rh1).toBeLessThan(rh2);
  });

  test("computeRepoCoordinatorSplit normalizes offset when it exceeds valid range (BUG-10)", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    // Set a grossly large offset that would push coordinator beyond available space
    rp.repoCoordinatorHeightOffset = 9999;
    const { repoHeight, coordinatorHeight } = rp.computeRepoCoordinatorSplit();
    // Both panes must stay >= 3
    expect(repoHeight).toBeGreaterThanOrEqual(3);
    expect(coordinatorHeight).toBeGreaterThanOrEqual(3);
    // Offset must be normalized (not 9999 anymore)
    expect(rp.repoCoordinatorHeightOffset).not.toBe(9999);
    // Re-calling with normalized offset gives the same result
    const { repoHeight: rh2, coordinatorHeight: ch2 } = rp.computeRepoCoordinatorSplit();
    expect(rh2).toBe(repoHeight);
    expect(ch2).toBe(coordinatorHeight);
  });

  test("computeRepoCoordinatorSplit normalizes large negative offset (BUG-10)", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    // Set a large negative offset that would shrink coordinator below minimum
    rp.repoCoordinatorHeightOffset = -9999;
    const { repoHeight, coordinatorHeight } = rp.computeRepoCoordinatorSplit();
    // Both panes must stay >= 3
    expect(repoHeight).toBeGreaterThanOrEqual(3);
    expect(coordinatorHeight).toBeGreaterThanOrEqual(3);
    // Offset must be normalized
    expect(rp.repoCoordinatorHeightOffset).not.toBe(-9999);
    // Re-calling gives stable result
    const { repoHeight: rh2, coordinatorHeight: ch2 } = rp.computeRepoCoordinatorSplit();
    expect(rh2).toBe(repoHeight);
    expect(ch2).toBe(coordinatorHeight);
  });

  test("renderRepoCoordinatorSection shows 'No coordinator' when no coordinator agent", () => {
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = null;
    const lines = rp.renderRepoCoordinatorSection(40, 10, false);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("No coordinator for this repo");
  });

  test("renderRepoCoordinatorSection shows stopped message when polled with no output", () => {
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1" });
    Object.assign(rp.repoCoordinatorAgent.meta, { agentType: "repo-coordinator", worktree: false });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = null;
    const lines = rp.renderRepoCoordinatorSection(40, 10, false);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Coordinator stopped");
    expect(text).toContain("R resets to a fresh session");
    expect(text).toContain("ib sandbox refresh @");
    rp.repoCoordinatorAgent.meta.session_id = "";
    expect(rp.renderRepoCoordinatorSection(40, 10, false).join("\n")).not.toContain("ib sandbox refresh");
  });

  test("renderRepoCoordinatorSection shows loading when not yet polled", () => {
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = false;
    const lines = rp.renderRepoCoordinatorSection(40, 10, false);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Starting coordinator");
  });

  test("renderRepoCoordinatorSection shows tmux output when available", () => {
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = "coordinator output line 1\ncoordinator output line 2";
    const lines = rp.renderRepoCoordinatorSection(60, 10, false);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("coordinator output line 1");
    expect(text).toContain("coordinator output line 2");
  });

  test("a short coordinator pane keeps the end of a wrapped draft and Send visible", () => {
    const rp = new RightPaneComponent();
    rp.mode = "REPO";
    rp.displayHeight = 19;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1" });
    rp.repoCoordinatorFocused = true;
    rp.repoCoordinatorInputField = new InputFieldComponent();
    rp.repoCoordinatorInputField.handleInput("coordination ".repeat(29) + "end");
    const lines = rp.render(100).map(stripAnsi);
    expect(lines.at(-2)).toContain("end█");
    expect(lines.at(-1)).toContain("[Send]");
  });

  test("keeps the status below an exact-fit draft and gives editing priority at minimum height", () => {
    const rp = new RightPaneComponent();
    rp.mode = "REPO";
    rp.displayHeight = 19;
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1" });
    rp.repoCoordinatorFocused = true;
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = ["work", "────────", "❯ ", "────────", "accept edits"].join("\n");
    const field = rp.repoCoordinatorInputField = new InputFieldComponent();
    field.handleInput("x".repeat(3 * 97));
    expect(rp.render(100).slice(-3).map(stripAnsi)).toEqual([
      "  " + "x".repeat(97) + "█", expect.stringContaining("[Send]"), "accept edits",
    ]);

    rp.repoCoordinatorOutput += "\noption two\noption three\noption four";
    const crowded = rp.render(100).slice(-7).map(stripAnsi);
    expect(crowded.filter(row => row.includes("x".repeat(97)))).toHaveLength(3);
    expect(crowded.at(-3)).toContain("[Send]");
    expect(crowded.slice(-2)).toEqual(["accept edits", "option two"]);

    rp.repoCoordinatorHeightOffset = -10;
    expect(rp.render(100).slice(-2).map(stripAnsi)).toEqual([
      "  " + "x".repeat(97) + "█", expect.stringContaining("[Send]"),
    ]);
  });

  test("renderRepoCoordinatorSection with trimChrome trims the coordinator input box + surfaces status lines (Claude)", () => {
    // Fix 1: when our input overlay is shown (trimChrome=true), the coordinator's
    // own input box is trimmed on the logical lines and its status bar is surfaced
    // via repoCoordinatorStatusLines — mirroring the system coordinator.
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = [
      "⏺ coordinator finished a task",
      "────────────────────",
      "❯ ",
      "────────────────────",
      "  ⏵⏵ accept edits on",
    ].join("\n");
    const lines = rp.renderRepoCoordinatorSection(60, 10, true, /* trimChrome */ true);
    const text = lines.map(stripAnsi).join("\n");
    // Transcript kept; the coordinator's own input box is gone from the pane body.
    expect(text).toContain("coordinator finished a task");
    expect(text).not.toContain("accept edits on");
    // Status bar surfaced for the caller to render below our input field.
    expect(rp.repoCoordinatorStatusLines.map(stripAnsi).join("\n")).toContain("accept edits on");
  });

  test("renderRepoCoordinatorSection closes a link cut from a status line", () => {
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = [
      "⏺ coordinator finished a task",
      "────────────────────",
      "❯ ",
      "────────────────────",
      `  ${OSC8_OPEN}https://example.com/pull/1\x07${"x".repeat(100)}${OSC8_CLOSE}`,
    ].join("\n");
    rp.renderRepoCoordinatorSection(40, 10, true, /* trimChrome */ true);
    expect(rp.repoCoordinatorStatusLines).toHaveLength(1);
    expect(rp.repoCoordinatorStatusLines[0]!).toContain(`${OSC8_OPEN}https://example.com/pull/1\x07`);
    expect(rp.repoCoordinatorStatusLines[0]!.endsWith(OSC8_CLOSE)).toBe(true);
  });

  test("renderRepoCoordinatorSection collapses a PINNED-width ─ separator to one row (untrimmed/unfocused)", () => {
    // Even without chrome trimming (unfocused pane), an over-width ─ separator
    // from the coordinator's TUI must NOT explode into ~N/width rows that swallow
    // the pane — the wrap-path separator-collapse rule handles it.
    const sep = "─".repeat(1000);
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = ["coord line above", sep, "coord line below"].join("\n");
    const width = 50;
    const rows = rp.renderRepoCoordinatorSection(width, 12, false).map(stripAnsi);
    // Exactly one ─ row (collapsed), and no row exceeds the pane width.
    expect(rows.filter((r) => /^─+$/.test(r.trim())).length).toBe(1);
    for (const r of rows) expect(visibleWidth(r)).toBeLessThanOrEqual(width);
  });

  test("renderRepoCoordinatorSection WORD-wraps an over-width -J logical line (no mid-word break)", () => {
    // F3: the coordinator poller delivers -J logical lines. An over-width line
    // must break at spaces (word-wrap), matching the center pane — not char-wrap
    // that splits mid-word.
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    const width = 24;
    rp.repoCoordinatorOutput =
      "supercalifragilistic reflow keeps whole words intact across the wrap boundary here";
    const lines = rp.renderRepoCoordinatorSection(width, 12, false);
    const rows = lines.map(stripAnsi);
    // The first word "supercalifragilistic" (20 chars) fits within width 24, so
    // it must appear whole on a single row — a char-wrap would have split it.
    expect(rows.some((r) => r.includes("supercalifragilistic reflow") || /\bsupercalifragilistic\b/.test(r))).toBe(true);
    // No visible content row exceeds the width.
    for (const r of rows) {
      expect(visibleWidth(r)).toBeLessThanOrEqual(width);
    }
  });

  test("renderRepoCoordinatorSection memoizes the wrap (same raw+width → cached array)", () => {
    // F3: repeated renders between polls must reuse the memoized wrap. We assert
    // the cache is keyed on (raw, width) via the shared WordWrapCache by checking
    // that rendering twice with unchanged input is stable and correct.
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = "a moderately long coordinator status line that will reflow at this width";
    const first = rp.renderRepoCoordinatorSection(30, 12, false).map(stripAnsi);
    const second = rp.renderRepoCoordinatorSection(30, 12, false).map(stripAnsi);
    expect(second).toEqual(first);
    // resetRepoCoordinator clears both the output and the memo.
    rp.resetRepoCoordinator();
    expect(rp.repoCoordinatorOutput).toBeNull();
  });

  test("renderRepoCoordinatorSection does NOT mutate the cached wrap array (trailing-blank trim copies first)", () => {
    // CLEANUP 2: the coordinator pane trims trailing blank lines with pop(). It
    // must copy the array WordWrapCache hands back before popping — otherwise it
    // truncates the cached buffer in place, and a later render at the same width
    // sees a buffer that is already missing its trailing rows.
    const rp = new RightPaneComponent();
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    // Output with trailing blank rows (as tmux -E - pads the capture).
    rp.repoCoordinatorOutput = "coordinator line one\ncoordinator line two\n\n\n";
    const width = 30;

    // Reach into the shared cache (private) to observe the memoized array length.
    const cache = (rp as any).repoCoordinatorView.wrapCache as { get(raw: string, w: number): string[] };

    rp.renderRepoCoordinatorSection(width, 12, false);
    const cachedAfterFirst = cache.get(rp.repoCoordinatorOutput!, width);
    const lenAfterFirst = cachedAfterFirst.length;

    // Render again at the same width — if the first render popped the cached
    // array in place, this would keep shrinking it.
    rp.renderRepoCoordinatorSection(width, 12, false);
    const cachedAfterSecond = cache.get(rp.repoCoordinatorOutput!, width);

    // The cached array must still carry its trailing blank rows (not popped).
    expect(cachedAfterSecond.length).toBe(lenAfterFirst);
    expect(cachedAfterSecond[cachedAfterSecond.length - 1]!.trim()).toBe("");
  });

  test("REPO mode renders split view when coordinator exists", () => {
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.selectedRepo = { kind: "repo-header", repoName: "my-repo", repoPath: "/repos/my-repo" };
    rp.repoCoordinatorAgent = makeAgent({ id: "coord-1", repoName: "my-repo", meta: { agentType: "repo-coordinator" } as any });
    rp.repoCoordinatorHasPolled = true;
    rp.repoCoordinatorOutput = "coordinator output";
    rp.allAgents = [];
    rp.setMode("REPO");
    const lines = rp.render(60);
    expect(lines).toHaveLength(20);
    const text = lines.map(stripAnsi).join("\n");
    // Should contain both repo info and coordinator section
    expect(text).toContain("Coordinator");
    expect(text).toContain("coordinator output");
  });
});

describe("formatAgentRow uses coordinator icon", () => {
  const { formatAgentRow: pmFormatAgentRow } = require("./pane-manager");
  test("coordinator agent gets ◇ icon", () => {
    const agent = makeAgent({ id: "coord-1" });
    agent.meta.agentType = "repo-coordinator";
    const row = pmFormatAgentRow(agent, "", 8);
    expect(row).toContain("◇");
  });

  test("regular agent gets ◆ icon", () => {
    const agent = makeAgent({ id: "regular-1" });
    const row = pmFormatAgentRow(agent, "", 8);
    expect(row).toContain("◆");
  });

  test("worker agent gets ⚙ icon", () => {
    const agent = makeAgent({ id: "worker-1" });
    agent.meta.worker = true;
    const row = pmFormatAgentRow(agent, "", 8);
    expect(row).toContain("⚙");
  });
});

describe("formatAgentRow favorite star", () => {
  const { formatAgentRow: pmFormatAgentRow } = require("./pane-manager");

  test("a favorite gets a yellow ★ between the icon and the id", () => {
    const row: string = pmFormatAgentRow(makeAgent({ id: "fav-1" }), "├── ", 8, true);
    expect(stripAnsi(row).startsWith("├── ◆ ★ fav-1  ")).toBe(true);
    expect(row).toContain(`${YELLOW}★${RESET} fav-1`);
  });

  test("a non-favorite has no star", () => {
    const row: string = pmFormatAgentRow(makeAgent({ id: "plain-1" }), "", 8);
    expect(stripAnsi(row).startsWith("◆ plain-1  ")).toBe(true);
    expect(row).not.toContain("★");
  });

  test("TREE and REPO rows star the favorites only (no filtering)", () => {
    const fav = makeAgent({ id: "fav-1", repoName: "my-repo", repoPath: "/repos/my-repo" });
    const plain = makeAgent({ id: "plain-1", repoName: "my-repo", repoPath: "/repos/my-repo" });
    const rp = new RightPaneComponent();
    rp.displayHeight = 20;
    rp.allAgents = [
      { kind: "repo-header", repoName: "my-repo", repoRegistryName: "my-repo", repoPath: "/repos/my-repo", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: fav, depth: 0, connector: "├── " },
      { kind: "agent", agent: plain, depth: 0, connector: "└── " },
    ];
    rp.machineName = "studio";
    rp.favoriteAgentIds = new Set([localAgentKey("studio", fav)]);
    rp.selectedRepo = { kind: "repo-header", repoName: "my-repo", repoPath: "/repos/my-repo" };
    for (const mode of ["TREE", "REPO"] as const) {
      rp.setMode(mode);
      const text = rp.render(80).map(stripAnsi);
      expect(text.some((l) => l.includes("◆ ★ fav-1"))).toBe(true);
      expect(text.some((l) => l.includes("◆ plain-1"))).toBe(true);
      expect(text.some((l) => l.includes("★ plain-1"))).toBe(false);
    }
  });
});

describe("TREE and REPO panes over the tree pipeline's cycle, self-managed and coordinator rows (plan Phase 11)", () => {
  // rightPane.allAgents is the watcher's flat list (buildAgentTree →
  // flattenAgentTree), which now holds the agents it used to drop.
  /** The agent rows a rendered pane shows: id and depth (after the pane's one-column margin, four columns per level before the branch). */
  function paneRows(lines: string[]): { id: string; depth: number }[] {
    return lines.map(stripAnsi).flatMap((line) => {
      const match = /^ ([│ ]*)[├└]── \S+ (agent-[\w-]+)/.exec(line);
      return match ? [{ id: match[2]!, depth: match[1]!.length / 4 }] : [];
    });
  }

  function paneWith(mode: "TREE" | "REPO"): RightPaneComponent {
    const rp = new RightPaneComponent();
    rp.displayHeight = 30;
    rp.allAgents = managerForest().flatList;
    rp.selectedRepo = { kind: "repo-header", repoName: FOREST_REPO, repoPath: "/repos/forest" };
    rp.setMode(mode);
    return rp;
  }

  const FOREST_DEPTHS = [0, 1, 2, 0, 0, 1];

  test("TREE lists the cycle from its entry, the self-managed agent, and a hidden coordinator's children at the root", () => {
    const rows = paneRows(paneWith("TREE").render(100));
    expect(rows).toEqual([
      ...FOREST_ROWS.map((id, i) => ({ id, depth: FOREST_DEPTHS[i]! })),
      { id: "agent-other", depth: 0 },
    ]);
  });

  test("REPO lists the repo's cycle, self-managed agent and coordinator's children, and not the coordinator", () => {
    const lines = paneWith("REPO").render(100);
    expect(paneRows(lines)).toEqual(FOREST_ROWS.map((id, i) => ({ id, depth: FOREST_DEPTHS[i]! })));
    expect(lines.map(stripAnsi).join("\n")).not.toContain("agent-hub");
  });
});

describe("closeOsc8", () => {
  test("returns line unchanged when no OSC 8 present", () => {
    expect(closeOsc8("hello world")).toBe("hello world");
  });

  test("returns line unchanged when OSC 8 is properly closed", () => {
    const line = `${OSC8_OPEN}file:///tmp\x07click here${OSC8_CLOSE}`;
    expect(closeOsc8(line)).toBe(line);
  });

  test("appends close tag when hyperlink text is truncated", () => {
    // Simulates truncation after the BEL but before the close tag
    const line = `${OSC8_OPEN}file:///tmp\x07click he`;
    expect(closeOsc8(line)).toBe(line + OSC8_CLOSE);
  });

  test("strips partial OSC sequence when truncated mid-URI", () => {
    // Simulates truncation inside the URI (no BEL terminator after open)
    const line = `prefix ${OSC8_OPEN}file:///Us`;
    expect(closeOsc8(line)).toBe(`prefix ${OSC8_CLOSE}`);
  });

  test("handles line with text before and after hyperlink", () => {
    const line = `Path: ${OSC8_OPEN}file:///tmp\x07/tmp${OSC8_CLOSE} suffix`;
    expect(closeOsc8(line)).toBe(line);
  });

  test("handles multiple hyperlinks with last one closed", () => {
    const line = `${OSC8_OPEN}file:///a\x07a${OSC8_CLOSE} ${OSC8_OPEN}file:///b\x07b${OSC8_CLOSE}`;
    expect(closeOsc8(line)).toBe(line);
  });

  test("handles multiple hyperlinks with last one truncated", () => {
    const line = `${OSC8_OPEN}file:///a\x07a${OSC8_CLOSE} ${OSC8_OPEN}file:///b\x07b_trunc`;
    expect(closeOsc8(line)).toBe(line + OSC8_CLOSE);
  });

  test("returns empty string with close tag when only partial OSC open", () => {
    const line = OSC8_OPEN;
    expect(closeOsc8(line)).toBe(OSC8_CLOSE);
  });

  test("handles ANSI SGR codes mixed with OSC 8", () => {
    const line = `\x1b[2mPath:\x1b[0m ${OSC8_OPEN}file:///tmp\x07/tmp`;
    expect(closeOsc8(line)).toBe(line + OSC8_CLOSE);
  });
});

describe("loadAgentLog (windowed)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-loadlog-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Build a Bun.file shim that counts reads via a wrapper around Bun.file. */
  function makeBigLog(agentId: string, lineCount: number): Promise<Agent> {
    return (async () => {
      const agentDir = join(tmpDir, ".itsybitsy", "agents", agentId);
      await mkdir(agentDir, { recursive: true });
      const filler = "x".repeat(240);
      const lines: string[] = [];
      for (let i = 0; i < lineCount; i++) lines.push(`line${String(i).padStart(5, "0")}-${filler}`);
      await Bun.write(join(agentDir, "agent.log"), lines.join("\n"));
      return makeAgent({ id: agentId, repoPath: tmpDir, archived: false });
    })();
  }

  test("populates loadedLogWindow + agentLogContent on first read", async () => {
    // Small log that comfortably fits within the 8KB minimum tail read.
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-pm-1");
    await mkdir(agentDir, { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) lines.push(`line${i}`);
    await Bun.write(join(agentDir, "agent.log"), lines.join("\n"));
    const agent = makeAgent({ id: "agent-pm-1", repoPath: tmpDir });

    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    ctx.rightPane.scrollOffset = 0;

    expect(ctx.rightPane.agentLogContent).toBeNull();
    expect(ctx.rightPane.loadedLogWindow).toBeNull();

    await loadAgentLog(ctx, agent);

    expect(ctx.rightPane.agentLogContent).not.toBeNull();
    expect(ctx.rightPane.loadedLogWindow).not.toBeNull();
    expect(ctx.rightPane.loadedLogWindow!.agentKey).toBe(ctx.agentTree.agentKey(agent));
    expect(ctx.rightPane.loadedLogWindow!.atTop).toBe(true);
  });

  test("does not parse denials during AGENT LOG load", async () => {
    const agent = await makeBigLog("agent-pm-denials", 20);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    await loadAgentLog(ctx, agent);
    expect(ctx.rightPane.denialsContent).toBeNull();
    expect(ctx.rightPane.denialsLoading).toBe(false);
  });

  test("cache hit: re-calling loadAgentLog with same params does not change loaded window", async () => {
    const agent = await makeBigLog("agent-pm-cache", 50);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    ctx.rightPane.scrollOffset = 0;

    await loadAgentLog(ctx, agent);
    const firstWindow = ctx.rightPane.loadedLogWindow;
    const firstContent = ctx.rightPane.agentLogContent;

    // Re-call with identical state — should be a cache hit (atTop=true means we have the whole file)
    await loadAgentLog(ctx, agent);
    // Cache hit: the loadedLogWindow object reference should be unchanged
    expect(ctx.rightPane.loadedLogWindow).toBe(firstWindow);
    expect(ctx.rightPane.agentLogContent).toBe(firstContent);
  });

  test("scroll past loaded window triggers a re-read with larger buffer", async () => {
    // Big enough that small reads don't reach atTop.
    const agent = await makeBigLog("agent-pm-scroll", 5000);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    ctx.rightPane.scrollOffset = 0;

    await loadAgentLog(ctx, agent);
    const firstLoaded = ctx.rightPane.loadedLogWindow!;
    expect(firstLoaded.atTop).toBe(false); // file is too big to fit in initial window
    const firstCount = firstLoaded.loadedLineCount;

    // Now scroll way past the buffer — beyond loadedLineCount.
    ctx.rightPane.scrollOffset = firstCount + 50;
    await loadAgentLog(ctx, agent);

    const secondLoaded = ctx.rightPane.loadedLogWindow!;
    // A second read happened: either a new object or larger lineCount.
    expect(secondLoaded).not.toBe(firstLoaded);
    expect(secondLoaded.loadedLineCount).toBeGreaterThan(firstCount);
  });

  test("scroll within buffer is a cache hit (no re-read)", async () => {
    const agent = await makeBigLog("agent-pm-buf", 5000);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    ctx.rightPane.scrollOffset = 0;

    await loadAgentLog(ctx, agent);
    const firstLoaded = ctx.rightPane.loadedLogWindow!;

    // Scroll a small amount — well within the 2*displayHeight buffer.
    ctx.rightPane.scrollOffset = 5;
    await loadAgentLog(ctx, agent);

    expect(ctx.rightPane.loadedLogWindow).toBe(firstLoaded);
  });

  test("displayHeight change forces a re-read", async () => {
    const agent = await makeBigLog("agent-pm-resize", 5000);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;

    await loadAgentLog(ctx, agent);
    const firstLoaded = ctx.rightPane.loadedLogWindow!;
    expect(firstLoaded.atTop).toBe(false);

    // Simulate terminal resize.
    ctx.rightPane.displayHeight = 40;
    await loadAgentLog(ctx, agent);

    const secondLoaded = ctx.rightPane.loadedLogWindow!;
    expect(secondLoaded).not.toBe(firstLoaded);
    expect(secondLoaded.displayHeight).toBe(40);
  });

  test("agent change forces a re-read", async () => {
    const agentA = await makeBigLog("agent-pm-A", 50);
    const agentB = await makeBigLog("agent-pm-B", 80);
    const ctx = makePaneCtx({ agent: agentA });
    ctx.rightPane.displayHeight = 10;

    await loadAgentLog(ctx, agentA);
    const firstLoaded = ctx.rightPane.loadedLogWindow!;
    expect(firstLoaded.agentKey).toBe(ctx.agentTree.agentKey(agentA));

    // Switch to agentB
    ctx.currentAgentKey = ctx.agentTree.agentKey(agentB);
    await loadAgentLog(ctx, agentB);
    const secondLoaded = ctx.rightPane.loadedLogWindow!;
    expect(secondLoaded.agentKey).toBe(ctx.agentTree.agentKey(agentB));
    expect(secondLoaded).not.toBe(firstLoaded);
  });

  test("stale agent (currentAgentKey changed during await) does not write content", async () => {
    const agent = await makeBigLog("agent-pm-stale", 50);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    ctx.currentAgentKey = "studio/test/different-agent";

    await loadAgentLog(ctx, agent);
    expect(ctx.rightPane.agentLogContent).toBeNull();
    expect(ctx.rightPane.loadedLogWindow).toBeNull();
  });

  test("a load for the same bare id in another repo is stale too", async () => {
    const agent = await makeBigLog("agent-pm-twin", 50);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    // The selection moved to the agent with this id in another repo.
    ctx.currentAgentKey = localAgentKey("studio", { repoRegistryName: "other-repo", id: agent.id });
    await loadAgentLog(ctx, agent);
    expect(ctx.rightPane.agentLogContent).toBeNull();
    expect(ctx.rightPane.loadedLogWindow).toBeNull();
  });

  test("a window cached for one agent never serves the same bare id in another repo", async () => {
    const agent = await makeBigLog("agent-pm-twin2", 50);
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    await loadAgentLog(ctx, agent);
    const cached = ctx.rightPane.loadedLogWindow!;
    expect(cached.agentKey).toBe(ctx.agentTree.agentKey(agent));
    const twin = { ...agent, repoRegistryName: "other-repo" };
    ctx.currentAgentKey = ctx.agentTree.agentKey(twin);
    await loadAgentLog(ctx, twin);
    expect(ctx.rightPane.loadedLogWindow).not.toBe(cached);
    expect(ctx.rightPane.loadedLogWindow!.agentKey).toBe("studio/other-repo/agent-pm-twin2");
  });

  test("file growth (active agent appending) invalidates cache", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-pm-grow");
    await mkdir(agentDir, { recursive: true });
    const logPath = join(agentDir, "agent.log");
    // Initial small log
    const initial = ["line0", "line1", "line2"].join("\n");
    await Bun.write(logPath, initial);
    const agent = makeAgent({ id: "agent-pm-grow", repoPath: tmpDir });

    const ctx = makePaneCtx({ agent });
    ctx.rightPane.displayHeight = 10;
    await loadAgentLog(ctx, agent);
    const firstLoaded = ctx.rightPane.loadedLogWindow!;
    expect(firstLoaded.fileSize).toBe(initial.length);
    const firstContent = ctx.rightPane.agentLogContent;

    // Simulate the agent appending more content.
    const grown = initial + "\nline3\nline4\nline5";
    await Bun.write(logPath, grown);

    await loadAgentLog(ctx, agent);
    const secondLoaded = ctx.rightPane.loadedLogWindow!;
    // Cache must have been invalidated and a fresh read taken.
    expect(secondLoaded).not.toBe(firstLoaded);
    expect(secondLoaded.fileSize).toBe(grown.length);
    expect(ctx.rightPane.agentLogContent).not.toBe(firstContent);
  });
});

describe("loadTailLog (WATCHDOG LOG / PROXY LOG)", () => {
  // chmod 000 does not stop root from reading.
  const unreadableTest = process.getuid?.() === 0 ? test.skip : test;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-taillog-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Create the agent's storage dir and return [agent, agentDir]. */
  async function makeAgentDir(agentId: string): Promise<[Agent, string]> {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", agentId);
    await mkdir(agentDir, { recursive: true });
    return [makeAgent({ id: agentId, repoPath: tmpDir }), agentDir];
  }

  /** Poll (bounded) until `done()` holds — for fire-and-forget loads. */
  async function waitFor(done: () => boolean) {
    for (let i = 0; i < 50 && !done(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  const MODES = [
    { mode: "WATCHDOG LOG", fileName: "watchdog.log", content: "watchdogLogContent", window: "loadedWatchdogLogWindow", loading: "watchdogLogLoading" },
    { mode: "PROXY LOG", fileName: "sandbox-proxy.log", content: "proxyLogContent", window: "loadedProxyLogWindow", loading: "proxyLogLoading" },
  ] as const;

  for (const m of MODES) {
    test(`${m.mode}: missing ${m.fileName} shows a placeholder naming the file`, async () => {
      const [agent] = await makeAgentDir(`agent-missing-${m.fileName}`);
      const ctx = makePaneCtx({ agent });
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]).toEqual([`No ${m.fileName} found`]);
      // The missing state is cached keyed on fileSize null (see the
      // "unchanged missing file" test below).
      expect(ctx.rightPane[m.window]!.fileSize).toBeNull();
      expect(ctx.rightPane[m.loading]).toBe(false);
      ctx.rightPane.agent = agent;
      ctx.rightPane.setMode(m.mode);
      expect(ctx.rightPane.render(60).map(stripAnsi).join("\n")).toContain(`No ${m.fileName} found`);
    });

    test(`${m.mode}: empty ${m.fileName} shows "${m.fileName} is empty"`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-empty-${m.fileName}`);
      await Bun.write(join(agentDir, m.fileName), "");
      const ctx = makePaneCtx({ agent });
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]).toEqual([`${m.fileName} is empty`]);
    });

    test(`${m.mode}: reads only the tail window of a large ${m.fileName}`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-tail-${m.fileName}`);
      const filler = "x".repeat(240);
      const lines = Array.from({ length: 5000 }, (_, i) => `line${String(i).padStart(5, "0")}-${filler}`);
      await Bun.write(join(agentDir, m.fileName), lines.join("\n"));
      const ctx = makePaneCtx({ agent });
      ctx.rightPane.displayHeight = 10;
      await loadTailLog(ctx, agent, m.mode);
      const loaded = ctx.rightPane[m.window]!;
      expect(loaded.agentKey).toBe(ctx.agentTree.agentKey(agent));
      expect(loaded.atTop).toBe(false);
      expect(loaded.loadedLineCount).toBeLessThan(lines.length);
      const content = ctx.rightPane[m.content]!.map(stripAnsi);
      expect(content.length).toBe(loaded.loadedLineCount);
      expect(content[content.length - 1]).toBe(lines[lines.length - 1]!);
      expect(content).not.toContain(lines[0]!);
    });

    test(`${m.mode}: growth of ${m.fileName} invalidates the cache`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-grow-${m.fileName}`);
      const logPath = join(agentDir, m.fileName);
      const initial = ["line0", "line1", "line2"].join("\n");
      await Bun.write(logPath, initial);
      const ctx = makePaneCtx({ agent });
      ctx.rightPane.displayHeight = 10;
      await loadTailLog(ctx, agent, m.mode);
      const firstLoaded = ctx.rightPane[m.window]!;
      expect(firstLoaded.fileSize).toBe(initial.length);

      // Unchanged file: cache hit, same window object.
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.window]).toBe(firstLoaded);

      const grown = initial + "\nline3\nline4";
      await Bun.write(logPath, grown);
      await loadTailLog(ctx, agent, m.mode);
      const secondLoaded = ctx.rightPane[m.window]!;
      expect(secondLoaded).not.toBe(firstLoaded);
      expect(secondLoaded.fileSize).toBe(grown.length);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toContain("line4");
    });

    test(`${m.mode}: triggerAsyncLoadIfNeeded loads on mode entry and picks up growth while viewed`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-trigger-${m.fileName}`);
      const logPath = join(agentDir, m.fileName);
      await Bun.write(logPath, "first entry");
      const ctx = makePaneCtx({ agent });
      ctx.rightPane.agent = agent;

      jumpToMode(ctx, m.mode);
      await waitFor(() => ctx.rightPane[m.content] !== null && !ctx.rightPane[m.loading]);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toEqual(["first entry"]);

      // A dashboard sync calls triggerAsyncLoadIfNeeded again; the stat-based
      // cache re-reads only because the file grew.
      await Bun.write(logPath, "first entry\nsecond entry");
      triggerAsyncLoadIfNeeded(ctx);
      await waitFor(() => (ctx.rightPane[m.content]?.length ?? 0) > 1 && !ctx.rightPane[m.loading]);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toEqual(["first entry", "second entry"]);
      expect(ctx.rightPane.render(60).map(stripAnsi).join("\n")).toContain("second entry");
    });

    test(`${m.mode}: unchanged missing ${m.fileName} is a cache hit (no re-read, no re-render) until the file appears`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-cache-missing-${m.fileName}`);
      const ctx = makePaneCtx({ agent });
      ctx.rightPane.agent = agent;
      jumpToMode(ctx, m.mode);
      await waitFor(() => ctx.rightPane[m.content] !== null && !ctx.rightPane[m.loading]);
      expect(ctx.rightPane[m.content]).toEqual([`No ${m.fileName} found`]);
      const cachedWindow = ctx.rightPane[m.window];
      const cachedContent = ctx.rightPane[m.content];
      const renders = ctx.renderCalls.length;

      // Dashboard syncs while the file is still missing: every one is a hit.
      for (let i = 0; i < 3; i++) {
        triggerAsyncLoadIfNeeded(ctx);
        await waitFor(() => !ctx.rightPane[m.loading]);
      }
      expect(ctx.rightPane[m.window]).toBe(cachedWindow);
      expect(ctx.rightPane[m.content]).toBe(cachedContent);
      expect(ctx.renderCalls.length).toBe(renders);

      // The file appears: the next sync's stat no longer matches, so it loads.
      await Bun.write(join(agentDir, m.fileName), "now it exists");
      triggerAsyncLoadIfNeeded(ctx);
      await waitFor(() => ctx.rightPane[m.content] !== cachedContent && !ctx.rightPane[m.loading]);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toEqual(["now it exists"]);
      expect(ctx.rightPane[m.window]!.fileSize).toBe("now it exists".length);
      expect(ctx.renderCalls.length).toBeGreaterThan(renders);
    });

    test(`${m.mode}: unchanged empty ${m.fileName} is a cache hit until it grows`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-cache-empty-${m.fileName}`);
      const logPath = join(agentDir, m.fileName);
      await Bun.write(logPath, "");
      const ctx = makePaneCtx({ agent });
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]).toEqual([`${m.fileName} is empty`]);
      const cachedWindow = ctx.rightPane[m.window]!;
      expect(cachedWindow.fileSize).toBe(0);
      const renders = ctx.renderCalls.length;

      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.window]).toBe(cachedWindow);
      expect(ctx.renderCalls.length).toBe(renders);

      await Bun.write(logPath, "first line");
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toEqual(["first line"]);
      expect(ctx.rightPane[m.window]!.fileSize).toBe("first line".length);
    });

    test(`${m.mode}: cached content re-reads when ${m.fileName} vanishes`, async () => {
      // Real content cached, then the file is deleted: stat null !== cached
      // size, so the placeholder replaces the stale lines.
      const [agent, agentDir] = await makeAgentDir(`agent-vanish-${m.fileName}`);
      const logPath = join(agentDir, m.fileName);
      await Bun.write(logPath, "here for now");
      const ctx = makePaneCtx({ agent });
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]!.map(stripAnsi)).toEqual(["here for now"]);
      await rm(logPath);
      await loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.content]).toEqual([`No ${m.fileName} found`]);
      expect(ctx.rightPane[m.window]!.fileSize).toBeNull();
    });

    unreadableTest(`${m.mode}: a "Failed to read" placeholder is never cached`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-unreadable-${m.fileName}`);
      const logPath = join(agentDir, m.fileName);
      await Bun.write(logPath, "secret");
      await chmod(logPath, 0o000);
      try {
        const ctx = makePaneCtx({ agent });
        await loadTailLog(ctx, agent, m.mode);
        expect(ctx.rightPane[m.content]).toEqual([`Failed to read ${m.fileName}`]);
        expect(ctx.rightPane[m.window]).toBeNull();
        const renders = ctx.renderCalls.length;
        // Not cached: the next load reads (and renders) again.
        await loadTailLog(ctx, agent, m.mode);
        expect(ctx.rightPane[m.window]).toBeNull();
        expect(ctx.renderCalls.length).toBe(renders + 1);
      } finally {
        await chmod(logPath, 0o644);
      }
    });

    test(`${m.mode}: stale load (agent switched mid-await) writes nothing and keeps the new load's flag`, async () => {
      const [agent, agentDir] = await makeAgentDir(`agent-stale-${m.fileName}`);
      await Bun.write(join(agentDir, m.fileName), "stale line");
      const ctx = makePaneCtx({ agent });
      const p = loadTailLog(ctx, agent, m.mode);
      expect(ctx.rightPane[m.loading]).toBe(true);
      ctx.currentAgentKey = "studio/test/agent-other";
      await p;
      expect(ctx.rightPane[m.content]).toBeNull();
      expect(ctx.rightPane[m.window]).toBeNull();
      expect(ctx.rightPane[m.loading]).toBe(true);
    });
  }

  test("triggerAsyncLoadIfNeeded in AGENT LOG mode loads neither watchdog.log nor sandbox-proxy.log", async () => {
    const [agent, agentDir] = await makeAgentDir("agent-trigger-agentlog");
    await Bun.write(join(agentDir, "watchdog.log"), "wd");
    await Bun.write(join(agentDir, "sandbox-proxy.log"), "px");
    const ctx = makePaneCtx({ agent });
    jumpToMode(ctx, "AGENT LOG");
    await new Promise((r) => setTimeout(r, 50));
    expect(ctx.rightPane.watchdogLogContent).toBeNull();
    expect(ctx.rightPane.proxyLogContent).toBeNull();
  });

  test.each([
    ["AGENT LOG", "agent.log"],
    ["WATCHDOG LOG", "watchdog.log"],
    ["PROXY LOG", "sandbox-proxy.log"],
  ] as const)("%s jumps past the cached tail to the local file's first row", async (mode, fileName) => {
    const [agent, agentDir] = await makeAgentDir("agent-jump");
    const width = 300;
    const rows = Array.from({ length: 200 }, (_, i) => `entry ${i} ${"x".repeat(240)}`);
    await Bun.write(join(agentDir, fileName), rows.join("\n"));
    const ctx = makePaneCtx({ agent });
    const pane = ctx.rightPane;
    pane.displayHeight = 5;
    pane.agent = agent;
    pane.setMode(mode);
    await loadTailLog(ctx, agent, mode);
    expect(pane.render(width).at(-1)).toBe(` ${rows.at(-1)}`);

    await pane.jumpToEdge(ctx, true, width);
    expect(pane.render(width)[0]).toBe(` ${rows[0]}`);
    pane.scrollBy(-SCROLL_STEP);
    await loadTailLog(ctx, agent, mode);
    expect(pane.render(width)[0]).toBe(` ${rows[SCROLL_STEP]}`);

    await pane.jumpToEdge(ctx, false, width);
    expect(pane.render(width).at(-1)).toBe(` ${rows.at(-1)}`);
    pane.scrollBy(SCROLL_STEP);
    await loadTailLog(ctx, agent, mode);
    expect(pane.render(width).at(-1)).toBe(` ${rows.at(-1 - SCROLL_STEP)}`);
  });

  test.each([
    ["WATCHDOG LOG", "watchdog.log", ` ${"x".repeat(240)}`],
    ["PROXY LOG", "sandbox-proxy.log", ""],
  ] as const)("%s holds the local browsing window until an ordinary scroll reaches the live tail", async (mode, fileName, filler) => {
    const [agent, agentDir] = await makeAgentDir("agent-browse-log");
    const path = join(agentDir, fileName);
    const rows = Array.from({ length: 50 }, (_, i) => `[2026-12-02 10:00:00] [Example] entry ${i}${filler}`);
    await Bun.write(path, rows.join("\n"));
    const ctx = makePaneCtx({ agent });
    const pane = ctx.rightPane;
    pane.displayHeight = 5;
    pane.agent = agent;
    pane.setMode(mode);
    await loadTailLog(ctx, agent, mode);

    await pane.jumpToEdge(ctx, true, 300);
    const firstPage = pane.render(300);
    expect(stripAnsi(firstPage[0]!)).toBe(` ${rows[0]}`);
    expect(firstPage[0]).toContain(CYAN);
    const readContent = () => mode === "WATCHDOG LOG" ? pane.watchdogLogContent : pane.proxyLogContent;
    const browsingWindow = readContent();
    expect(browsingWindow?.[0]).toBe(rows[0]);
    await Bun.write(path, [...rows, "new arrival", "latest arrival"].join("\n"));
    await loadTailLog(ctx, agent, mode);
    expect(readContent()).toBe(browsingWindow);
    expect(pane.render(300)).toEqual(firstPage);

    const oldestOffset = pane.scrollOffset;
    pane.scrollBy(SCROLL_STEP);
    expect(pane.scrollOffset).toBe(oldestOffset);
    pane.scrollBy(-SCROLL_STEP);
    await loadTailLog(ctx, agent, mode);
    expect(readContent()).toBe(browsingWindow);
    expect(stripAnsi(pane.render(300)[0]!)).toBe(` ${rows[SCROLL_STEP]}`);
    while (pane.scrollOffset > 0) pane.scrollBy(-SCROLL_STEP);
    await loadTailLog(ctx, agent, mode);
    expect(readContent()).not.toBe(browsingWindow);
    expect(pane.render(300).at(-1)).toBe(" latest arrival");

    const liveWindow = readContent();
    pane.scrollBy(SCROLL_STEP);
    await Bun.write(path, [...rows, "new arrival", "latest arrival", "another arrival"].join("\n"));
    await loadTailLog(ctx, agent, mode);
    expect(readContent()).not.toBe(liveWindow);
  });

  test("the three log modes keep separate content — switching modes never mixes files", async () => {
    const [agent, agentDir] = await makeAgentDir("agent-nomix");
    await Bun.write(join(agentDir, "agent.log"), "from agent.log");
    await Bun.write(join(agentDir, "watchdog.log"), "from watchdog.log");
    await Bun.write(join(agentDir, "sandbox-proxy.log"), "from sandbox-proxy.log");
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.agent = agent;

    const expected: Record<TailLogMode, string> = {
      "AGENT LOG": "from agent.log",
      "WATCHDOG LOG": "from watchdog.log",
      "PROXY LOG": "from sandbox-proxy.log",
    };
    // Load in an interleaved order, then flip between the modes twice.
    for (const mode of ["WATCHDOG LOG", "AGENT LOG", "PROXY LOG"] as const) {
      await loadTailLog(ctx, agent, mode);
    }
    expect(ctx.rightPane.agentLogContent!.map(stripAnsi)).toEqual(["from agent.log"]);
    expect(ctx.rightPane.watchdogLogContent!.map(stripAnsi)).toEqual(["from watchdog.log"]);
    expect(ctx.rightPane.proxyLogContent!.map(stripAnsi)).toEqual(["from sandbox-proxy.log"]);
    for (const mode of ["AGENT LOG", "WATCHDOG LOG", "PROXY LOG", "WATCHDOG LOG", "AGENT LOG"] as const) {
      ctx.rightPane.setMode(mode);
      const shown = ctx.rightPane.render(60).map(stripAnsi).join("\n");
      expect(shown).toContain(expected[mode]);
      for (const other of Object.values(expected).filter((t) => t !== expected[mode])) {
        expect(shown).not.toContain(other);
      }
    }
  });

  test("resetTailLogs clears every log mode's content, window and loading flag", async () => {
    const [agent, agentDir] = await makeAgentDir("agent-reset");
    for (const f of ["agent.log", "watchdog.log", "sandbox-proxy.log"]) {
      await Bun.write(join(agentDir, f), `from ${f}`);
    }
    const ctx = makePaneCtx({ agent });
    for (const mode of ["AGENT LOG", "WATCHDOG LOG", "PROXY LOG"] as const) {
      await loadTailLog(ctx, agent, mode);
    }
    ctx.rightPane.agentLogLoading = true;
    ctx.rightPane.watchdogLogLoading = true;
    ctx.rightPane.proxyLogLoading = true;
    ctx.rightPane.resetTailLogs();
    const rp = ctx.rightPane;
    expect([rp.agentLogContent, rp.watchdogLogContent, rp.proxyLogContent]).toEqual([null, null, null]);
    expect([rp.loadedLogWindow, rp.loadedWatchdogLogWindow, rp.loadedProxyLogWindow]).toEqual([null, null, null]);
    expect([rp.agentLogLoading, rp.watchdogLogLoading, rp.proxyLogLoading]).toEqual([false, false, false]);
  });

  test("invalidateTailLogWindow drops only that mode's cached window", async () => {
    const [agent, agentDir] = await makeAgentDir("agent-invalidate");
    for (const f of ["agent.log", "watchdog.log", "sandbox-proxy.log"]) {
      await Bun.write(join(agentDir, f), `from ${f}`);
    }
    const ctx = makePaneCtx({ agent });
    for (const mode of ["AGENT LOG", "WATCHDOG LOG", "PROXY LOG"] as const) {
      await loadTailLog(ctx, agent, mode);
    }
    ctx.rightPane.invalidateTailLogWindow("WATCHDOG LOG");
    expect(ctx.rightPane.loadedWatchdogLogWindow).toBeNull();
    expect(ctx.rightPane.loadedLogWindow).not.toBeNull();
    expect(ctx.rightPane.loadedProxyLogWindow).not.toBeNull();
    // Content stays on screen until the re-read replaces it.
    expect(ctx.rightPane.watchdogLogContent).not.toBeNull();
  });
});

describe("loadDenials (lazy)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "itsybitsy-denials-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("populates denialsContent from full agent.log", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-d");
    await mkdir(agentDir, { recursive: true });
    const log = [
      "[2025-01-01 10:00:00] [PreToolUse] Permission denied: Bash(rm:*)",
      "[2025-01-01 10:00:01] [Hook] something else",
      "[2025-01-01 10:00:02] [PreToolUse] Permission denied: Write(/etc/*)",
      '[2026-09-05 23:01:34.988314-0500] [Sandbox] file-read-data process="cat" pid=42 birth=1000:1 target="/private/tmp/denied"',
      "[2026-09-05T23:02:00Z] [SandboxCollector] ERROR: log stream unavailable",
    ].join("\n");
    await Bun.write(join(agentDir, "agent.log"), log);

    const agent = makeAgent({ id: "agent-d", repoPath: tmpDir });
    const ctx = makePaneCtx({ agent });
    expect(ctx.rightPane.denialsContent).toBeNull();

    await loadDenials(ctx, agent);
    expect(ctx.rightPane.denialsLoading).toBe(false);
    expect(ctx.rightPane.denialsContent).not.toBeNull();
    expect(ctx.rightPane.denialsContent!.length).toBe(4);
    ctx.rightPane.agent = agent;
    ctx.rightPane.mode = "DENIALS";
    ctx.rightPane.updateContent();
    const displayed = ctx.rightPane.render(500).map(stripAnsi).join("\n");
    expect(displayed).toContain("read /private/tmp/denied");
    expect(displayed).toContain("[SandboxCollector] ERROR:");
    expect(displayed).toContain("3 denial(s), 1 collector alert(s)");
    expect(displayed).toContain("09-05 23:01");
  });

  test("refreshes growing denial logs while retaining cached content between reads", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-growing");
    await mkdir(agentDir, { recursive: true });
    const logPath = join(agentDir, "agent.log");
    const initial = '[2026-09-06 16:58:14.229856-0500] [Sandbox] file-read-data process="security" target="/Users/adamwulf"\n';
    await Bun.write(logPath, initial);
    const agent = makeAgent({ id: "agent-growing", repoPath: tmpDir });
    const ctx = makePaneCtx({ agent });
    ctx.rightPane.agent = agent;
    ctx.modeIndex = PANE_MODES.indexOf("DENIALS");
    ctx.rightPane.setMode("DENIALS");
    await loadDenials(ctx, agent);
    const cached = ctx.rightPane.denialsContent;
    const renderCount = ctx.renderCalls.length;
    await loadDenials(ctx, agent);
    expect(ctx.rightPane.denialsContent).toBe(cached);
    expect(ctx.renderCalls.length).toBe(renderCount);

    await Bun.write(logPath, initial + '[2026-09-06T21:58:15.485Z] [SandboxProxy] denied network-outbound target="registry.npmjs.org:443"\n');
    triggerAsyncLoadIfNeeded(ctx);
    expect(ctx.rightPane.denialsLoading).toBe(true);
    ctx.rightPane.updateContent();
    expect(ctx.rightPane.render(500).map(stripAnsi).join("\n")).toContain("read /Users/adamwulf");
    for (let i = 0; i < 50 && ctx.rightPane.denialsLoading; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(ctx.rightPane.denialsLoading).toBe(false);
    expect(ctx.rightPane.denialsContent).toHaveLength(2);
    expect(ctx.rightPane.render(500).map(stripAnsi).join("\n")).toContain("registry.npmjs.org");
  });

  test("triggerAsyncLoadIfNeeded triggers loadDenials when DENIALS mode is active", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-d2");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(
      join(agentDir, "agent.log"),
      "[2025-01-01 10:00:00] [PreToolUse] Permission denied: Bash(rm:*)",
    );
    const agent = makeAgent({ id: "agent-d2", repoPath: tmpDir });
    const ctx = makePaneCtx({ agent });
    ctx.modeIndex = PANE_MODES.indexOf("DENIALS");
    ctx.rightPane.mode = "DENIALS";

    triggerAsyncLoadIfNeeded(ctx);
    // loadDenials runs async — wait for it.
    // denialsLoading flips true synchronously, then false after the read.
    // Polling loop instead of arbitrary sleep:
    for (let i = 0; i < 50 && ctx.rightPane.denialsContent === null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(ctx.rightPane.denialsContent).not.toBeNull();
    expect(ctx.rightPane.denialsContent!.length).toBe(1);
  });

  test("triggerAsyncLoadIfNeeded does NOT load denials when not in DENIALS mode", async () => {
    const agentDir = join(tmpDir, ".itsybitsy", "agents", "agent-d3");
    await mkdir(agentDir, { recursive: true });
    await Bun.write(
      join(agentDir, "agent.log"),
      "[2025-01-01 10:00:00] [PreToolUse] Permission denied: Bash(rm:*)",
    );
    const agent = makeAgent({ id: "agent-d3", repoPath: tmpDir });
    const ctx = makePaneCtx({ agent });
    ctx.modeIndex = PANE_MODES.indexOf("AGENT LOG");
    ctx.rightPane.mode = "AGENT LOG";

    triggerAsyncLoadIfNeeded(ctx);
    // Give any spurious async work a chance to run
    await new Promise((r) => setTimeout(r, 50));
    expect(ctx.rightPane.denialsContent).toBeNull();
    expect(ctx.rightPane.denialsLoading).toBe(false);
  });

  test("stale loadDenials (agent switched mid-await) does not clobber denialsLoading after switch", async () => {
    const agentDirA = join(tmpDir, ".itsybitsy", "agents", "agent-race-A");
    await mkdir(agentDirA, { recursive: true });
    await Bun.write(
      join(agentDirA, "agent.log"),
      "[2025-01-01 10:00:00] [PreToolUse] Permission denied: Bash(rm:*)",
    );
    const agentA = makeAgent({ id: "agent-race-A", repoPath: tmpDir });

    const ctx = makePaneCtx({ agent: agentA });
    const aPromise = loadDenials(ctx, agentA);
    expect(ctx.rightPane.denialsLoading).toBe(true);

    // Simulate dashboard agent-switch: a different agent is now selected,
    // and the new agent's load has set denialsLoading=true again.
    ctx.currentAgentKey = "studio/test/agent-race-B";
    ctx.rightPane.denialsLoading = true; // B's load is in flight

    // Now A's stale promise resolves. Because startedForAgentId !==
    // currentAgentKey, A's finally must NOT touch denialsLoading.
    await aPromise;
    expect(ctx.rightPane.denialsLoading).toBe(true);
    // A's stale read must also NOT have populated denials for the new agent.
    expect(ctx.rightPane.denialsContent).toBeNull();
  });
});
