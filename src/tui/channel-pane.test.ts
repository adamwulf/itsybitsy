/**
 * Tests for ChannelPaneComponent — the main-area team chat box (SPEC §17.4).
 *
 * Seeds a real `<team>.channel.jsonl` via `appendChannelMessage` under a tmpdir
 * coordinator home (`setCoordinatorHome`), so `load()` reads genuine records. The
 * human-form prefix depends on `user.name`, isolated via `setUserConfigPath`.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { ChannelPaneComponent, formatChannelLine, formatChannelSystemLine } from "./channel-pane";
import { setCoordinatorHome, resetCoordinatorHome } from "../coordinator";
import { setUserConfigPath, resetUserConfigPath } from "../config";
import { appendChannelMessage } from "../team-channel";
import { stripAnsi } from "../parse-state";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "channel-pane-test-"));
  setCoordinatorHome(home);
  // Default: no user.name configured (bare-user human form). Tests that want a
  // name write the config file and re-point. Point at a path that does not exist
  // yet so readConfig falls back to defaults (user.name = "").
  setUserConfigPath(join(home, "config.json"));
});

afterEach(async () => {
  resetCoordinatorHome();
  resetUserConfigPath();
  await rm(home, { recursive: true, force: true });
});

describe("ChannelPaneComponent", () => {
  test("teamName null → 'Select a team' placeholder", async () => {
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 5;
    pane.teamName = null;
    await pane.load();
    const lines = pane.render(60);
    expect(lines.length).toBe(5);
    expect(stripAnsi(lines[0]!)).toContain("Select a team to view its channel");
  });

  test("teamName set + empty channel → 'No messages' placeholder", async () => {
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 5;
    pane.teamName = "backend";
    await pane.load(); // no channel file yet → readChannel returns []
    const lines = pane.render(60);
    expect(lines.length).toBe(5);
    expect(stripAnsi(lines[0]!)).toContain("No messages in @backend yet");
  });

  test("renders seeded messages newest-at-bottom", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "agent-aaa", message: "first" });
    await appendChannelMessage("backend", { ts: 200, fromAgent: "agent-bbb", message: "second" });

    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;
    pane.teamName = "backend";
    await pane.load();
    const text = pane.render(80).map(stripAnsi);
    const firstIdx = text.findIndex((l) => l.includes("first"));
    const secondIdx = text.findIndex((l) => l.includes("second"));
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(secondIdx).toBeGreaterThanOrEqual(0);
    // Newest ("second") is below the oldest ("first").
    expect(secondIdx).toBeGreaterThan(firstIdx);
  });

  test("agent-sender line renders without the word 'agent'", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "agent-aaa", message: "hi team" });
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;
    pane.teamName = "backend";
    await pane.load();
    const text = pane.render(80).map(stripAnsi).join("\n");
    expect(text).toContain("[sent by agent-aaa]: hi team");
    expect(text).not.toContain("[sent by agent agent-aaa");
    // §17.4 in-pane form drops the ` in @<team>` clause — the team is the panel context.
    expect(text).not.toContain("in @backend");
  });

  test("@system-sender line keeps the sentinel verbatim", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "@system", message: "deploy now" });
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;
    pane.teamName = "backend";
    await pane.load();
    const text = pane.render(80).map(stripAnsi).join("\n");
    expect(text).toContain("[sent by @system]: deploy now");
  });

  test("human sender with NO user.name → bare 'user' form", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "", message: "ping" });
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;
    pane.teamName = "backend";
    await pane.load(); // config path points at a missing file → user.name = ""
    const text = pane.render(80).map(stripAnsi).join("\n");
    expect(text).toContain("[sent by user]: ping");
    // The bare form has NO name token after "user" — i.e. no `user <name>` form.
    expect(text).not.toMatch(/\[sent by user \S+\]/);
  });

  test("human sender WITH user.name configured → 'user <name>' form", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "", message: "ping" });
    // Configure user.name via the isolated config path.
    await Bun.write(join(home, "config.json"), JSON.stringify({ user: { name: "Adam" } }, null, 2));

    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;
    pane.teamName = "backend";
    await pane.load();
    const text = pane.render(80).map(stripAnsi).join("\n");
    expect(text).toContain("[sent by user Adam]: ping");
  });

  test("scrollBack shifts which lines render (older lines come into view)", async () => {
    // Seed more messages than the pane height so some scroll off the top.
    for (let i = 0; i < 10; i++) {
      await appendChannelMessage("backend", {
        ts: 100 + i,
        fromAgent: "agent-x",
        message: `msg-${i}`,
      });
    }
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 4;
    pane.teamName = "backend";
    await pane.load();

    // At scrollBack 0 (follow newest): the newest message is visible, the oldest is not.
    const atBottom = pane.render(80).map(stripAnsi).join("\n");
    expect(atBottom).toContain("msg-9");
    expect(atBottom).not.toContain("msg-0");

    // Ten messages and their blank separators occupy 19 display rows.
    pane.scrollUp(15);
    const scrolled = pane.render(80).map(stripAnsi).join("\n");
    expect(scrolled).toContain("msg-1");
    expect(scrolled).not.toContain("msg-9");
    expect(scrolled).toContain("lines below"); // scroll indicator present
    pane.jumpToEdge(true);
    expect(stripAnsi(pane.render(80)[0]!)).toContain("msg-0");
    const startOffset = pane.scrollBack;
    pane.scrollUp(10);
    pane.scrollDown(10);
    expect(pane.scrollBack).toBe(startOffset - 10);
    pane.jumpToEdge(false);
    expect(pane.render(80).map(stripAnsi).join("\n")).toBe(atBottom);
  });

  test("render pads to displayHeight for vertical alignment", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "agent-x", message: "only" });
    const pane = new ChannelPaneComponent();
    pane.displayHeight = 12;
    pane.teamName = "backend";
    await pane.load();
    const lines = pane.render(80);
    expect(lines.length).toBe(12);
  });

  test("resetForTeam clears the cache and scroll", async () => {
    await appendChannelMessage("backend", { ts: 100, fromAgent: "agent-x", message: "hi" });
    const pane = new ChannelPaneComponent();
    pane.teamName = "backend";
    await pane.load();
    pane.scrollUp(3);
    expect(pane.messages.length).toBe(1);
    pane.resetForTeam();
    expect(pane.messages.length).toBe(0);
    expect(pane.scrollBack).toBe(0);
  });

  // Corr-N1: a fast team-switch A→B must not leave team A's messages cached
  // under team B's header even when A's readChannel resolves AFTER B's. The
  // load() snapshot-and-discard guard mirrors TmuxPoller's pattern.
  test("stale load for old team is discarded after switch (Corr-N1)", async () => {
    await appendChannelMessage("alpha", { ts: 100, fromAgent: "agent-a", message: "from-alpha" });
    await appendChannelMessage("beta", { ts: 200, fromAgent: "agent-b", message: "from-beta" });

    const pane = new ChannelPaneComponent();
    pane.displayHeight = 10;

    // Start the "slow" load for alpha but don't await yet. Switching teamName
    // mid-await simulates a user navigating to beta before alpha's read settles.
    pane.teamName = "alpha";
    const loadAlpha = pane.load();

    // Switch to beta synchronously, then trigger and await its load.
    pane.teamName = "beta";
    await pane.load();
    // Now let the alpha load settle. Its guard must see teamName !== "alpha"
    // and discard its result instead of overwriting beta's messages.
    await loadAlpha;

    expect(pane.teamName).toBe("beta");
    expect(pane.messages.length).toBe(1);
    expect(pane.messages[0]!.message).toBe("from-beta");
  });

  describe("formatChannelLine grammar", () => {
    test("agent id drops 'agent' word; omits ` in @<team>` clause (in-pane form)", () => {
      const line = formatChannelLine({ ts: 0, fromAgent: "agent-z", message: "m" }, "backend", null);
      expect(stripAnsi(line)).toBe("[sent by agent-z]: m");
    });
    test("@-sentinel kept verbatim; omits ` in @<team>` clause", () => {
      const line = formatChannelLine({ ts: 0, fromAgent: "@system", message: "m" }, "backend", null);
      expect(stripAnsi(line)).toBe("[sent by @system]: m");
    });
    test("human with no user.name → bare user; omits ` in @<team>` clause", () => {
      const line = formatChannelLine({ ts: 0, fromAgent: "", message: "m" }, "backend", null);
      expect(stripAnsi(line)).toBe("[sent by user]: m");
    });
    test("human with user.name → user <name>; omits ` in @<team>` clause", () => {
      const line = formatChannelLine({ ts: 0, fromAgent: "", message: "m" }, "backend", "Adam");
      expect(stripAnsi(line)).toBe("[sent by user Adam]: m");
    });
    test("sender prefix carries BOLD + color ANSI", () => {
      const line = formatChannelLine({ ts: 0, fromAgent: "agent-z", message: "m" }, "backend", null);
      // BOLD = \x1b[1m, CYAN = \x1b[36m, RESET = \x1b[0m
      expect(line).toContain("\x1b[1m");
      expect(line).toContain("\x1b[36m");
      expect(line).toContain("\x1b[0m");
    });
    // Repo-prefix: when the optional id → repoName map has an entry for the
    // sender, the rendered label is `<repoName>/<agentId>`; map miss falls
    // through to the bare id. `@`-sentinel and human-sender branches are NOT
    // affected.
    test("real-agent id WITH map hit → repoName/id label", () => {
      const line = formatChannelLine(
        { ts: 0, fromAgent: "agent-z", message: "m" },
        "backend",
        null,
        new Map([["agent-z", "my-repo"]]),
      );
      expect(stripAnsi(line)).toBe("[sent by my-repo/agent-z]: m");
    });
    test("real-agent id with map MISS → bare id (graceful fallback)", () => {
      const line = formatChannelLine(
        { ts: 0, fromAgent: "agent-z", message: "m" },
        "backend",
        null,
        new Map([["agent-other", "their-repo"]]),
      );
      expect(stripAnsi(line)).toBe("[sent by agent-z]: m");
    });
    test("@-sentinel line is NOT affected by the repo map", () => {
      const line = formatChannelLine(
        { ts: 0, fromAgent: "@system", message: "m" },
        "backend",
        null,
        new Map([["@system", "should-not-prepend"]]),
      );
      expect(stripAnsi(line)).toBe("[sent by @system]: m");
    });
    test("human sender line is NOT affected by the repo map", () => {
      const line = formatChannelLine(
        { ts: 0, fromAgent: "", message: "m" },
        "backend",
        null,
        new Map([["", "should-not-prepend"]]),
      );
      expect(stripAnsi(line)).toBe("[sent by user]: m");
    });
  });

  // ChannelPaneComponent end-to-end: seeding agentRepoById on the component
  // (the dashboard's wire-up) makes the render pass thread the lookup map into
  // formatChannelLine, producing `<repoName>/<id>` labels for real-agent chat.
  describe("ChannelPaneComponent agentRepoById integration", () => {
    test("seeded agentRepoById renders chat lines with the repo prefix", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-aaa",
        message: "hi team",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      pane.agentRepoById = new Map([["agent-aaa", "backend-repo"]]);
      await pane.load();
      const text = pane.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("[sent by backend-repo/agent-aaa]: hi team");
    });
  });

  // -------------------------------------------------------------------------
  // System (lifecycle) record rendering (§17.4 design update). Lifecycle
  // notices (join/leave/team-create) are written to channel.jsonl with
  // kind: "system" and rendered as a dimmed `── … ──` separator line so they
  // read distinctly from chat without disappearing from the room history.
  // -------------------------------------------------------------------------
  describe("formatChannelSystemLine", () => {
    test("agent actor prepends the id to the message", () => {
      const line = formatChannelSystemLine({
        ts: 0,
        fromAgent: "agent-abc123",
        message: "joined the team",
        kind: "system",
      });
      expect(stripAnsi(line)).toBe("── agent-abc123 joined the team ──");
    });
    test("@system actor renders the message bare (sentinel dropped)", () => {
      const line = formatChannelSystemLine({
        ts: 0,
        fromAgent: "@system",
        message: "team created",
        kind: "system",
      });
      expect(stripAnsi(line)).toBe("── team created ──");
    });
    test("system line is wrapped in DIM/RESET so the chat box renders it dimmed", () => {
      const line = formatChannelSystemLine({
        ts: 0,
        fromAgent: "@system",
        message: "team created",
        kind: "system",
      });
      // The DIM SGR ("\x1b[2m") opens the line and the universal RESET closes
      // it — both must be present for the dim styling to render correctly.
      expect(line.startsWith("\x1b[2m")).toBe(true);
      expect(line.endsWith("\x1b[0m")).toBe(true);
    });
    test("coalesced-leave actor (@system) still renders bare even with a count phrase", () => {
      const line = formatChannelSystemLine({
        ts: 0,
        fromAgent: "@system",
        message: "3 members left",
        kind: "system",
      });
      expect(stripAnsi(line)).toBe("── 3 members left ──");
    });
  });

  describe("render dispatch by kind", () => {
    test("system records render as `── … ──` (NOT the `[sent by …]` chat grammar)", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-joiner",
        message: "joined the team",
        kind: "system",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      await pane.load();
      const text = pane.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("── agent-joiner joined the team ──");
      // Crucially, the system render branch does NOT produce the chat-grammar
      // bracket prefix — that would conflate lifecycle notices with chat.
      expect(text).not.toContain("[sent by agent-joiner");
    });

    test("@system actor renders bare (no actor token); chat-grammar prefix is NOT emitted", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "@system",
        message: "team created",
        kind: "system",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      await pane.load();
      const text = pane.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("── team created ──");
      expect(text).not.toContain("[sent by @system");
    });

    test("rendered system line carries DIM/RESET ANSI in the visible output", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "@system",
        message: "team created",
        kind: "system",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      await pane.load();
      const joined = pane.render(80).join("\n");
      // Expect both the DIM SGR open and the RESET close present in the raw
      // ANSI output (the system line is wrapped end-to-end in DIM/RESET).
      expect(joined).toContain("\x1b[2m");
      expect(joined).toContain("\x1b[0m");
    });

    test("mixed chat + system records: chat keeps its grammar, system gets the separator form", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-a",
        message: "hello",
      });
      await appendChannelMessage("backend", {
        ts: 200,
        fromAgent: "agent-b",
        message: "joined the team",
        kind: "system",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      await pane.load();
      const text = pane.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("[sent by agent-a]: hello");
      expect(text).toContain("── agent-b joined the team ──");
    });

    test("a record with no `kind` field still renders as chat (back-compat)", async () => {
      // Hand-seed a legacy record shape (no kind) to confirm the render branch
      // treats undefined as chat — the on-disk back-compat contract.
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-legacy",
        message: "still chat",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 10;
      pane.teamName = "backend";
      await pane.load();
      const text = pane.render(80).map(stripAnsi).join("\n");
      expect(text).toContain("[sent by agent-legacy]: still chat");
      expect(text).not.toContain("── agent-legacy");
    });
  });

  // -------------------------------------------------------------------------
  // 2-space hanging indent for wrapped continuation lines: the FIRST wrapped
  // line of each message stays flush-left (so a reader can spot where each
  // message starts); SUBSEQUENT wrapped lines are prefixed with two spaces.
  // Short messages that don't wrap render unchanged. The blank visual
  // separator between messages stays empty (not "  ").
  // -------------------------------------------------------------------------
  describe("hanging indent for wrapped continuation lines", () => {
    test("long chat message: first line flush-left, continuations 2-space indented", async () => {
      // A long message that will need to wrap at a narrow width.
      const longMsg = "the quick brown fox jumps over the lazy dog and then keeps running across the field";
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-x",
        message: longMsg,
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 20;
      pane.teamName = "backend";
      await pane.load();
      const lines = pane.render(30).map(stripAnsi);
      // Find the message lines (the ones with content, skipping pad/empty rows).
      const contentLines = lines.filter((l) => l.trim().length > 0);
      // We expect more than one line of content (the message wrapped).
      expect(contentLines.length).toBeGreaterThan(1);
      // First wrapped line MUST be flush-left (starts with the clock-time digit).
      expect(contentLines[0]!.startsWith(" ")).toBe(false);
      // All subsequent wrapped lines MUST start with exactly two spaces.
      for (let i = 1; i < contentLines.length; i++) {
        expect(contentLines[i]!.startsWith("  ")).toBe(true);
      }
    });

    test("word-boundary wrap: long chat message breaks at spaces (no mid-word split)", async () => {
      // Every word is shorter than the wrap width, so word-wrap keeps each one
      // whole on a single row — a character-wrap (the old wrapLines) would break
      // a word straddling the width boundary, so at least one word would fail to
      // appear intact on any single line.
      const words = [
        "correctness",
        "readability",
        "maintainability",
        "performance",
        "reliability",
        "observability",
        "documentation",
        "consistency",
        "resilience",
        "portability",
      ];
      const longMsg = words.join(" ");
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-x",
        message: longMsg,
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 30;
      pane.teamName = "backend";
      await pane.load();
      const lines = pane.render(30).map(stripAnsi);
      const contentLines = lines.filter((l) => l.trim().length > 0);
      // The message wrapped across several rows.
      expect(contentLines.length).toBeGreaterThan(1);
      // First wrapped line flush-left; continuations keep the 2-space indent.
      expect(contentLines[0]!.startsWith(" ")).toBe(false);
      for (let i = 1; i < contentLines.length; i++) {
        expect(contentLines[i]!.startsWith("  ")).toBe(true);
      }
      // Word-boundary proof: every whole word survives intact on ONE row.
      for (const word of words) {
        expect(contentLines.some((l) => l.includes(word))).toBe(true);
      }
    });

    test("short chat message that does NOT wrap renders as a single flush-left line", async () => {
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-x",
        message: "hi",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 20;
      pane.teamName = "backend";
      await pane.load();
      const lines = pane.render(80).map(stripAnsi);
      const contentLines = lines.filter((l) => l.trim().length > 0);
      expect(contentLines.length).toBe(1);
      // The single line must not start with whitespace — no indent applied.
      expect(contentLines[0]!.startsWith(" ")).toBe(false);
    });

    test("blank separator between messages stays empty (not two spaces)", async () => {
      await appendChannelMessage("backend", { ts: 100, fromAgent: "agent-a", message: "first" });
      await appendChannelMessage("backend", { ts: 200, fromAgent: "agent-b", message: "second" });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 20;
      pane.teamName = "backend";
      await pane.load();
      const lines = pane.render(80).map(stripAnsi);
      const firstIdx = lines.findIndex((l) => l.includes("first"));
      const secondIdx = lines.findIndex((l) => l.includes("second"));
      expect(firstIdx).toBeGreaterThanOrEqual(0);
      expect(secondIdx).toBeGreaterThan(firstIdx);
      // The line between the two messages should be the blank separator —
      // exactly empty (or all-whitespace would be wrong here: we explicitly
      // pushed "" not "  ").
      const between = lines[firstIdx + 1]!;
      expect(between).toBe("");
    });

    test("long system message wraps with the same 2-space hanging indent", async () => {
      const longMsg = "joined the team after a very long initialization sequence that should definitely wrap at narrow widths";
      await appendChannelMessage("backend", {
        ts: 100,
        fromAgent: "agent-sysactor",
        message: longMsg,
        kind: "system",
      });
      const pane = new ChannelPaneComponent();
      pane.displayHeight = 20;
      pane.teamName = "backend";
      await pane.load();
      const lines = pane.render(30).map(stripAnsi);
      const contentLines = lines.filter((l) => l.trim().length > 0);
      expect(contentLines.length).toBeGreaterThan(1);
      expect(contentLines[0]!.startsWith(" ")).toBe(false);
      for (let i = 1; i < contentLines.length; i++) {
        expect(contentLines[i]!.startsWith("  ")).toBe(true);
      }
    });
  });
});
