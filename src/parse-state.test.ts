import { test, expect, describe } from "bun:test";
import { claudeLoginCodePrompt, parseState, parseStateForCli, isAgyTmuxOutput, isCodexStatusLine, stripAnsi, STARTUP_MARKERS } from "./parse-state";

describe("Antigravity background tasks", () => {
  test("UI-shaped task quotes without an agy footer do not select the agy parser", () => {
    const block = "────\n> quoted fixture\n────\n  ● [23:31:06] sleep 120 running\n────";
    for (const footer of ["", "\nplain text", "\n⏵⏵ accept edits on", "\ngpt-5.6-sol high · Context 73% left"]) {
      expect(isAgyTmuxOutput(block + footer)).toBe(false);
      expect(parseState(block + footer).reason).not.toContain("agy");
    }
  });

  test("CLI-specific and auto-detected parsers recognize the live task below WAITING", async () => {
    const output = await Bun.file(new URL("fixtures/agy-background-task.txt", import.meta.url)).text();
    expect(parseStateForCli(output, "agy").state).toBe("running");
    expect(parseState(output).state).toBe("running");
    expect(parseStateForCli(output.replace(" running", " completed"), "agy").state).toBe("waiting");
    expect(parseStateForCli(output.replace("WAITING", "I HAVE COMPLETED THE GOAL"), "agy").state).toBe("complete");
  });
});

describe("STARTUP_MARKERS", () => {
  test("has exactly 4 markers", () => {
    expect(STARTUP_MARKERS.length).toBe(4);
  });
  test("contains 'Claude Code v'", () => {
    expect(STARTUP_MARKERS).toContain("Claude Code v");
  });
  test("contains '[USER TASK]'", () => {
    expect(STARTUP_MARKERS).toContain("[USER TASK]");
  });
  test("contains '╭─ Claude Code'", () => {
    expect(STARTUP_MARKERS).toContain("╭─ Claude Code");
  });
  test("contains '[AGENT CONTEXT]'", () => {
    expect(STARTUP_MARKERS).toContain("[AGENT CONTEXT]");
  });
});

describe("stripAnsi", () => {
  test("strips color codes", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });
  test("strips OSC sequences", () => {
    expect(stripAnsi("\x1b]0;title\x07text")).toBe("text");
  });
  test("returns plain text unchanged", () => {
    expect(stripAnsi("hello world")).toBe("hello world");
  });
});

describe("parseState", () => {
  test("empty input → unknown", () => {
    expect(parseState("")).toEqual({ state: "unknown", reason: "empty input" });
    expect(parseState("   ")).toEqual({ state: "unknown", reason: "empty input" });
  });

  describe("creating", () => {
    test("workspace trust prompt (old format)", () => {
      const input = "Do you trust the files in this folder?\nEnter to confirm";
      expect(parseState(input).state).toBe("creating");
    });
    test("workspace trust prompt (new format)", () => {
      const input = "I trust this folder\nEnter to confirm";
      expect(parseState(input).state).toBe("creating");
    });
    test("external imports prompt", () => {
      const input = "Allow external CLAUDE.md file imports?\nEnter to confirm";
      expect(parseState(input).state).toBe("creating");
    });
    test("MCP server prompt", () => {
      const input = "New MCP server found in .mcp.json: activepieces\n\nMCP servers may execute code or access system resources.\n\n❯ 1. Use this and all future MCP servers\n  2. Use this MCP server\n  3. Continue without using\n\nEnter to confirm · Esc to cancel";
      expect(parseState(input).state).toBe("creating");
    });
    test("NOT creating at top if Claude Code v is present (falls through to later check)", () => {
      // The first creating check skips if "Claude Code v" is in full input,
      // but the second check (in last 15 lines) still catches it as creating
      const input = "Claude Code v1.0\nDo you trust the files\nEnter to confirm\nsome other text";
      expect(parseState(input).state).toBe("creating");
    });
    test("NOT creating at top if [USER TASK] is present (falls through to later check)", () => {
      const input = "[USER TASK]\nDo you trust the files\nEnter to confirm";
      expect(parseState(input).state).toBe("creating");
    });
    test("permission prompt in last 15 lines after Claude started", () => {
      // Claude has started (has Claude Code v), but permission prompt appears in recent lines
      const lines = Array(10).fill("some output");
      lines.push("Claude Code v1.0");
      lines.push("Do you trust the files");
      lines.push("Enter to confirm");
      const input = lines.join("\n");
      expect(parseState(input).state).toBe("creating");
    });
    test("MCP server prompt in last 15 lines after Claude started", () => {
      const lines = Array(10).fill("some output");
      lines.push("Claude Code v1.0");
      lines.push("New MCP server found in .mcp.json: activepieces");
      lines.push("Enter to confirm");
      const input = lines.join("\n");
      expect(parseState(input).state).toBe("creating");
    });
    test("multi-MCP server prompt (3 servers, multi-select)", () => {
      const input = "3 new MCP servers found in .mcp.json\nSelect any you wish to enable.\n\nMCP servers may execute code or access system resources.\n\n❯ [✔] granola\n  [✔] activepieces\n  [✔] essential-mcp\n Space to select · Enter to confirm · Esc to reject all";
      expect(parseState(input).state).toBe("creating");
    });
    test("multi-MCP server prompt (2 servers)", () => {
      const input = "2 new MCP servers found in .mcp.json\nSelect any you wish to enable.\n\n❯ [✔] granola\n  [✔] activepieces\n Space to select · Enter to confirm · Esc to reject all";
      expect(parseState(input).state).toBe("creating");
    });
    test("multi-MCP server prompt in last 15 lines after Claude started", () => {
      const lines = Array(10).fill("some output");
      lines.push("Claude Code v1.0");
      lines.push("3 new MCP servers found in .mcp.json");
      lines.push("Enter to confirm");
      const input = lines.join("\n");
      expect(parseState(input).state).toBe("creating");
    });
  });

  describe("compacting", () => {
    test("Compacting conversation in last 5 lines", () => {
      const input = "line1\nline2\nline3\nCompacting conversation\nline5";
      expect(parseState(input).state).toBe("compacting");
    });
    test("compacting takes priority over running indicators", () => {
      const input = "line1\n(Esc to interrupt)\nCompacting conversation\nline4\nline5";
      expect(parseState(input).state).toBe("compacting");
    });
  });

  describe("waiting", () => {
    test("tool waiting (⎿ Waiting)", () => {
      const input = "line1\nline2\n⎿  Waiting\nline4\nline5";
      expect(parseState(input).state).toBe("waiting");
    });
    test("WAITING on its own line", () => {
      const input = "some output\n  WAITING\n";
      expect(parseState(input).state).toBe("waiting");
    });
    test("⏺ WAITING format", () => {
      const input = "some output\n⏺ WAITING\n";
      expect(parseState(input).state).toBe("waiting");
    });
    test("stale WAITING — ⏺ after WAITING means running", () => {
      const input = "some output\n  WAITING\n⏺ Some new output";
      expect(parseState(input).state).toBe("running");
      expect(parseState(input).reason).toContain("stale WAITING");
    });
  });

  describe("running", () => {
    test("(Esc to interrupt) in last 5 lines", () => {
      const input = "line1\nline2\nline3\n(Esc to interrupt)\nline5";
      expect(parseState(input).state).toBe("running");
    });
    test("(esc to interrupt) lowercase", () => {
      const input = "line1\nline2\nline3\n(esc to interrupt)\nline5";
      expect(parseState(input).state).toBe("running");
    });
    test("(ctrl+c to interrupt)", () => {
      const input = "line1\nline2\nline3\n(ctrl+c to interrupt)\nline5";
      expect(parseState(input).state).toBe("running");
    });
    test("⎿  Running indicator", () => {
      const input = "line1\nline2\nline3\n⎿  Running something\nline5";
      expect(parseState(input).state).toBe("running");
    });
    test("modern format with extra content", () => {
      const input = "line1\nline2\nline3\n(Esc to interrupt · 31s · thought for 1s)\nline5";
      expect(parseState(input).state).toBe("running");
    });
    test("ctrl+b ctrl+b indicator", () => {
      const lines = Array(14).fill("line");
      lines.push("ctrl+b ctrl+b for tmux");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("thinking) indicator", () => {
      const lines = Array(14).fill("line");
      lines.push("some thinking)");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("active spinner with interrupt marker", () => {
      const lines = Array(13).fill("line");
      lines.push("✽ Processing… (Esc to interrupt)");
      lines.push("more");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("active spinner with token transfer arrows", () => {
      const lines = Array(13).fill("line");
      lines.push("· Smooshing… (6m 14s · ↑ 16.7k tokens)");
      lines.push("more");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("active spinner (not completion timer)", () => {
      const lines = Array(13).fill("line");
      lines.push("✽ Processing something");
      lines.push("more");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("completion timer spinner is NOT running", () => {
      // "✻ Cogitated for 4m 4s" = completion timer, not running
      const lines = Array(13).fill("line");
      lines.push("✻ Cogitated for 4m 4s");
      lines.push("more");
      const result = parseState(lines.join("\n"));
      expect(result.state).not.toBe("running");
    });
    test("thought for spinner is NOT running", () => {
      const lines = Array(13).fill("line");
      lines.push("· Photosynthesizing… (10m 57s · thought for 254s)");
      lines.push("more");
      const result = parseState(lines.join("\n"));
      expect(result.state).not.toBe("running");
    });
    test("hook spinners are filtered out", () => {
      const lines = Array(13).fill("line");
      lines.push("✽ running stop hook");
      lines.push("more");
      const result = parseState(lines.join("\n"));
      expect(result.state).not.toBe("running");
    });
    test("broader 20-line window catches active spinners", () => {
      const lines = Array(16).fill("queued message");
      // Put spinner beyond 15-line window but within 20
      lines[2] = "✽ Processing… (Esc to interrupt)";
      lines.push("more");
      lines.push("more");
      lines.push("more");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("background tasks in status bar", () => {
      const lines = Array(14).fill("line");
      lines.push("⏵⏵ accept edits on · 2 bashes");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
  });

  describe("rate_limited", () => {
    test("rate_limit_error", () => {
      const lines = Array(14).fill("line");
      lines.push('Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}');
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });
    test("usage limit reached (case insensitive)", () => {
      const lines = Array(14).fill("line");
      lines.push("Claude Usage Limit Reached. Your limit will reset at 3pm");
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });
    test("hit your limit", () => {
      const lines = Array(14).fill("line");
      lines.push("You've hit your limit · resets 1am");
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });
    test.each(["weekly", "5-hour", "Opus", "Sonnet", "Fable"])("hit your %s limit", (name) => {
      const lines = Array(14).fill("line");
      lines.push(`  ⎿  You've hit your ${name} limit · resets 7am (America/Chicago)`);
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });
    test("named limit text inside a sentence is not a stop", () => {
      const lines = Array(14).fill("line");
      lines.push("The banner reads You've hit your weekly limit · resets 7am");
      expect(parseState(lines.join("\n")).state).not.toBe("rate_limited");
    });
    test("codex out-of-usage — wins over idle-at-prompt (real captured sample)", () => {
      // Real codex out-of-usage capture: the "■ You've hit your usage limit …"
      // message sits ABOVE a still-visible "›" input prompt + status bar. The
      // trailing status bar routes this through parseCodexState; the usage-limit
      // check must beat the idle-at-prompt fallback so the agent isn't misread
      // as `waiting`.
      const output = [
        "› Improve documentation in @filename",
        "",
        "■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit",
        "https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:29 AM.",
        "",
        "  gpt-5.5 high · Context 88% left · 5h 0% left · weekly 78% left",
      ].join("\n");
      expect(parseState(output).state).toBe("rate_limited");
    });
    test("codex out-of-usage — Plus tier variant (cross-tier stem)", () => {
      // A different tier renders a different upsell ("Upgrade to Plus", no
      // "purchase more credits") but the same stem "hit your usage limit". Locks
      // in that the anchor is the stable cross-tier stem, not over-fit to Pro.
      const output = [
        "› do the thing",
        "",
        "■ You've hit your usage limit. Upgrade to Plus to continue using Codex",
        "(https://chatgpt.com/explore/plus), or try again at Jun 6th, 2026 6:01 PM.",
        "",
        "  gpt-5.5 default · ~/Developer/bun/itsybitsy",
      ].join("\n");
      expect(parseState(output).state).toBe("rate_limited");
    });
    test("codex out-of-usage is a FALLBACK — a fresher WAITING below it wins", () => {
      // The usage-limit line is a scrollback transcript line, not a dismissable
      // modal, so a recovered agent can still have a stale copy inside the
      // last-15 window after it moved on. A fresher WAITING (or complete) must
      // win so the agent doesn't flicker to rate_limited after recovering.
      const output = [
        "■ You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit",
        "https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:29 AM.",
        "",
        "› [sent by user Adam]: try again",
        "",
        "• Recovered and finished the task.",
        "",
        "WAITING",
        "",
        "  gpt-5.5 default · ~/Developer/bun/itsybitsy",
      ].join("\n");
      expect(parseState(output).state).toBe("waiting");
    });
  });

  describe("complete", () => {
    test("I HAVE COMPLETED THE GOAL", () => {
      const lines = Array(10).fill("line");
      lines.push("I HAVE COMPLETED THE GOAL");
      expect(parseState(lines.join("\n")).state).toBe("complete");
    });
    test("quoted occurrence is excluded", () => {
      const lines = Array(10).fill("line");
      lines.push("Signal 'I HAVE COMPLETED THE GOAL' when done");
      // Only quoted version, no actual signal
      expect(parseState(lines.join("\n")).state).not.toBe("complete");
    });
    test("both quoted and unquoted — unquoted wins", () => {
      const lines = Array(10).fill("line");
      lines.push("Signal 'I HAVE COMPLETED THE GOAL' when done");
      lines.push("I HAVE COMPLETED THE GOAL");
      expect(parseState(lines.join("\n")).state).toBe("complete");
    });
  });

  describe("race condition", () => {
    test("stop hook without output = creating", () => {
      const lines = Array(14).fill("line");
      lines.push("running stop hook");
      // No ⏺ in last 15 lines
      const input = lines.join("\n");
      expect(parseState(input).state).toBe("creating");
    });
    test("stop hook WITH output = not creating", () => {
      const lines = Array(13).fill("line");
      lines.push("⏺ Some output");
      lines.push("running stop hook");
      const input = lines.join("\n");
      // Has ⏺, so not the race condition
      expect(parseState(input).state).not.toBe("creating");
    });
  });

  describe("trailing blank lines", () => {
    test("WAITING detected despite trailing blank lines pushing it out of last-15 window", () => {
      // Simulate real tmux output: agent content ending with WAITING,
      // followed by many trailing blank lines (terminal height padding).
      // Without stripping, the blanks push WAITING out of the last-15 window.
      const content = Array(10).fill("some agent output");
      content.push("⏺ WAITING");
      // Trailing blank lines from terminal padding
      for (let i = 0; i < 30; i++) {
        content.push("");
      }
      const input = content.join("\n");
      const result = parseState(input);
      expect(result.state).toBe("waiting");
      expect(result.reason).toContain("WAITING");
    });

    test("WAITING with status bar and trailing blanks is detected", () => {
      // More realistic: content + status bar + terminal padding
      const content = Array(5).fill("some agent output");
      content.push("⏺ WAITING");
      // Claude Code status bar (~8 lines)
      content.push("─────────────────────────────────────");
      content.push("❯ ");
      content.push("─────────────────────────────────────");
      content.push("/Users/user/repo");
      content.push("agent-abc12345");
      content.push("ctx: 45% ····················");
      content.push("⏵⏵ accept edits on (shift+tab to cycle)");
      content.push("");
      // Terminal height padding
      for (let i = 0; i < 30; i++) {
        content.push("");
      }
      const input = content.join("\n");
      const result = parseState(input);
      // WAITING should be in the last-15 window (6 content + 8 status bar = 14 lines)
      expect(result.state).toBe("waiting");
    });

    test("WAITING with trailing whitespace-only lines is still detected", () => {
      const lines = Array(5).fill("output");
      lines.push("WAITING");
      // Add whitespace-only trailing lines
      lines.push("   ");
      lines.push("\t");
      lines.push("  \t  ");
      for (let i = 0; i < 20; i++) {
        lines.push("");
      }
      expect(parseState(lines.join("\n")).state).toBe("waiting");
    });

    test("blank lines within content are preserved (not stripped)", () => {
      // Ensure internal blank lines don't get stripped
      const lines = [
        "line1",
        "",
        "line3",
        "",
        "⎿  Waiting",
        "",
        "line7",
        "line8",
        "line9",
      ];
      expect(parseState(lines.join("\n")).state).toBe("waiting");
    });
  });

  describe("idle at prompt", () => {
    test("bare ❯ prompt with status bar → waiting", () => {
      const lines = Array(10).fill("some output");
      lines.push("────────────────────────────────────");
      lines.push("❯ ");
      lines.push("────────────────────────────────────");
      lines.push("  repo | Model: Son...");
      lines.push("⏵⏵ accept edits on (shift+tab to cycle)");
      expect(parseState(lines.join("\n")).state).toBe("waiting");
      expect(parseState(lines.join("\n")).reason).toContain("idle at input prompt");
    });

    test("❯ with text after it is NOT idle prompt", () => {
      const lines = Array(10).fill("some output");
      lines.push("❯ what does HDA mean");
      lines.push("────────────────────────────────────");
      lines.push("⏵⏵ accept edits on (shift+tab to cycle)");
      expect(parseState(lines.join("\n")).state).not.toBe("waiting");
    });

    test("bare ❯ without status bar is not detected as idle", () => {
      const lines = Array(10).fill("some output");
      lines.push("❯ ");
      lines.push("some other text");
      expect(parseState(lines.join("\n")).state).toBe("unknown");
    });

    test("fixture snapshot-idle-prompt-1 → waiting", async () => {
      const fixture = await Bun.file(
        new URL("fixtures/snapshot-idle-prompt-1.txt", import.meta.url),
      ).text();
      const result = parseState(fixture);
      expect(result.state).toBe("waiting");
    });

    test("fixture snapshot-idle-prompt-2 → waiting", async () => {
      const fixture = await Bun.file(
        new URL("fixtures/snapshot-idle-prompt-2.txt", import.meta.url),
      ).text();
      const result = parseState(fixture);
      expect(result.state).toBe("waiting");
    });
  });

  describe("priority", () => {
    test("compacting beats running", () => {
      const input = "line1\n(Esc to interrupt)\nCompacting conversation\nline4\nline5";
      expect(parseState(input).state).toBe("compacting");
    });
    test("running in last 5 beats tool waiting in last 15", () => {
      // Order: compacting (5) → running (5) → tool waiting (15)
      // Active running in last 5 takes priority over stale tool waiting
      const lines = Array(10).fill("line");
      lines.push("⎿  Waiting");
      lines.push("(Esc to interrupt)");
      lines.push("line");
      lines.push("line");
      lines.push("line");
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
    test("tool waiting wins when no running indicator in last 5", () => {
      const lines = Array(10).fill("line");
      lines.push("⎿  Waiting");
      lines.push("line");
      lines.push("line");
      lines.push("line");
      lines.push("line");
      expect(parseState(lines.join("\n")).state).toBe("waiting");
    });
    test("active running in last 5 beats WAITING further up", () => {
      const lines = Array(8).fill("line");
      lines.push("WAITING");
      lines.push("line");
      lines.push("line");
      lines.push("line");
      lines.push("(Esc to interrupt)");
      lines.push("line");
      lines.push("line");
      // WAITING is in last 15 but (Esc to interrupt) is in last 5
      // Running check in last 5 comes before WAITING check in last 15
      expect(parseState(lines.join("\n")).state).toBe("running");
    });
  });

  // With tmux -J, captures are LOGICAL lines: soft-wrapped continuation rows are
  // rejoined into one long line. State detection now consumes these unwrapped
  // buffers. A marker that used to span 2+ physical rows is now a single logical
  // line, so the last-N-line windows measure real content (not the old wrap
  // width). These tests feed realistic -J-shaped (long, unwrapped) lines.
  describe("-J logical-line captures", () => {
    test("rate-limit banner on one long logical line still classifies rate_limited", () => {
      // At a narrow width this banner would have wrapped across 2-3 physical
      // rows; -J keeps it on one logical line at the tail.
      const lines = Array(10).fill(
        "some earlier agent output that in physical captures would have soft-wrapped into several rows but is one logical line under -J",
      );
      lines.push(
        "Claude Usage Limit Reached — your limit will reset at 3pm; run /upgrade to increase your usage limit and continue working right now",
      );
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });

    test("completion sentinel on a wide logical line classifies complete", () => {
      const lines = Array(8).fill(
        "a wide logical line of agent narration that would previously have wrapped across the pane but is now unwrapped by -J",
      );
      lines.push(
        "Everything is finished and verified end to end — I HAVE COMPLETED THE GOAL",
      );
      expect(parseState(lines.join("\n")).state).toBe("complete");
    });

    test("running interrupt marker on a wide logical line classifies running", () => {
      const lines = Array(6).fill("narration that is quite wide and unwrapped under -J ".repeat(3));
      lines.push(
        "Editing the project file across many modules and rebuilding the whole workspace (Esc to interrupt)",
      );
      expect(parseState(lines.join("\n")).state).toBe("running");
    });

    test("standalone WAITING survives when preceding lines are wide logical lines", () => {
      // The wide preceding lines don't consume extra window slots the way
      // physical wrapping did — WAITING stays comfortably inside last-15.
      const lines = Array(12).fill(
        "a very wide logical line ".repeat(6),
      );
      lines.push("WAITING");
      expect(parseState(lines.join("\n")).state).toBe("waiting");
    });

    test("codex idle-at-prompt detected from a -J capture with a wide queued prompt", () => {
      // Codex can wrap a long typed prompt across many rows; -J rejoins it into
      // one line. The trailing › prompt + status bar must still read as waiting.
      const input = [
        "• Standing by for the next instruction.",
        "",
        "› " + "this is a long queued prompt that tmux would have soft-wrapped ".repeat(4),
        "",
        "  gpt-5.5 default · /repo",
      ].join("\n");
      expect(parseState(input).state).toBe("waiting");
    });

    test("codex idle-at-prompt with a display-cased model and right-aligned warnings (real captured sample)", () => {
      // Newer codex renders "GPT-6.1-Sol" (not "gpt-6.1-sol") and right-aligns a
      // warnings segment at the pinned pane width.
      const footer = "  GPT-6.1-Sol high · Context 48% left · weekly 46% left" + " ".repeat(900) + "⚠ 5 warnings · f2 to view";
      expect(isCodexStatusLine(footer)).toBe(true);
      const input = [
        "• Four moves are ready for manual review.",
        "",
        "  Worked for 1m 56s • 11:08 AM",
        " ",
        " ",
        "› Ask Codex to do anything",
        " ",
        footer,
      ].join("\n");
      expect(parseState(input).state).toBe("waiting");
    });

    test("codex draft-in-composer footer is a status line (real captured sample)", () => {
      // While a turn runs with text in the composer, a key hint replaces the
      // status line: no model name and no "·", only the right-aligned gauge.
      const footer = "  tab to queue message" + " ".repeat(900) + "29% context left";
      expect(isCodexStatusLine(footer)).toBe(true);
      expect(isCodexStatusLine("29% context left")).toBe(true);
      // Prose that only mentions the gauge is not a footer.
      expect(isCodexStatusLine("• The agent has 29% context left")).toBe(false);
      const input = [
        "• Working (3m 32s • esc to interrupt)",
        " ",
        " ",
        "› [sent by agent muse-build-helper]: not running this one.",
        " ",
        footer,
      ].join("\n");
      expect(parseState(input).state).toBe("running");
    });

    test("codex draft-in-composer footer reads running when a long draft hides the Working line", () => {
      // A multi-line `ib send` sits in the composer as one logical line per
      // newline until Enter. 12 draft lines push the Working line out of the
      // last-15 window; the queue-message footer must still read as running.
      const input = [
        "• Working (3m 32s • esc to interrupt)",
        " ",
        " ",
        "› [sent by agent package-audit]: first line of a long message",
        ...Array.from({ length: 11 }, (_, i) => `  draft line ${i + 2}`),
        " ",
        "  tab to queue message" + " ".repeat(900) + "29% context left",
      ].join("\n");
      expect(parseState(input).state).toBe("running");
    });

    // F1 (false-positive direction): a recovered agent whose stale banner has
    // scrolled far enough back must NOT keep classifying as rate_limited /
    // compacting. The stale windows are tighter than the historical 15 so a
    // recovered banner ages out of range sooner under -J. The F1 follow-up
    // re-sized them (rate-limit → 12, compacting → 10) so they also clear the
    // input-box + status-bar chrome below a CURRENT banner — a missed current
    // rate limit / compaction is far worse than a stale re-nudge.
    test("recovered agent: usage-limit banner past the 12-line window is NOT rate_limited", () => {
      // Banner, then 12 fresh logical lines of ordinary output → banner is the
      // 13th-from-last line, outside the rate-limit window.
      const lines = [
        "Claude Usage Limit Reached — your limit will reset at 3pm; run /upgrade to increase your usage limit",
        ...Array.from({ length: 12 }, (_, i) => `fresh work output line ${i} after the agent resumed`),
      ];
      expect(parseState(lines.join("\n")).state).not.toBe("rate_limited");
    });

    test("recovered agent: usage-limit banner still inside the 12-line window IS rate_limited", () => {
      // Only 11 fresh lines → banner is the 12th-from-last → still current.
      const lines = [
        "Claude Usage Limit Reached — your limit will reset at 3pm; run /upgrade to increase your usage limit",
        ...Array.from({ length: 11 }, (_, i) => `output line ${i}`),
      ];
      expect(parseState(lines.join("\n")).state).toBe("rate_limited");
    });

    test("recovered agent: compaction banner past the 10-line window is NOT compacting", () => {
      // Banner, then 10 fresh logical lines → banner is 11th-from-last, outside
      // the compacting window.
      const lines = [
        "Compacting conversation across a large context window",
        ...Array.from({ length: 10 }, (_, i) => `fresh output line ${i} after compaction finished`),
      ];
      expect(parseState(lines.join("\n")).state).not.toBe("compacting");
    });

    // F1 follow-up (false-NEGATIVE direction): a CURRENT banner rendered above
    // the live TUI chrome must still be caught by the deprecated parseState path
    // (used by the watchdog's rate-limit bypass retry loop). parseState already
    // strips trailing blanks via lastNLines, but the stale windows must be wide
    // enough to clear the ~7 non-blank chrome lines below a current banner.
    test("current banner behind TUI chrome: parseState → rate_limited", () => {
      const input = [
        "╭─ Claude Code ─╮", // startup marker so it is not classified as 'creating'
        ...Array.from({ length: 20 }, (_, i) => `earlier line ${i}`),
        "Claude Usage Limit Reached — your limit will reset at 3pm; run /upgrade to increase your usage limit",
        "", // blank separator
        "────────────────────────────────────────────────────────────",
        "❯ ",
        "────────────────────────────────────────────────────────────",
        "  repo | Model: Sonnet 4.6",
        "  agent/agent-ac7b5633",
        "  ⏵⏵ accept edits on (shift+tab to cycle)",
        "", "", // trailing padding
      ].join("\n");
      expect(parseState(input).state).toBe("rate_limited");
    });

    test("current banner behind TUI chrome: parseState → compacting", () => {
      const input = [
        "╭─ Claude Code ─╮",
        ...Array.from({ length: 20 }, (_, i) => `earlier line ${i}`),
        "Compacting conversation",
        "",
        "────────────────────────────────────────────────────────────",
        "❯ ",
        "────────────────────────────────────────────────────────────",
        "  repo | Model: Sonnet 4.6",
        "  agent/agent-ac7b5633",
        "  ⏵⏵ accept edits on (shift+tab to cycle)",
        "", "",
      ].join("\n");
      expect(parseState(input).state).toBe("compacting");
    });
  });
});

describe("claudeLoginCodePrompt", () => {
  const dialog = [
    "  Login",
    "",
    "  Browser didn't open? Use the url below to sign in (c to copy)",
    "",
    "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y",
    "",
    "  Paste code here if prompted",
    "  ╭────────────╮",
    "  │            │",
    "  ╰────────────╯",
    "",
    "  Esc to cancel",
  ];

  test("matches the dialog, with or without an error line or trailing blank lines", () => {
    expect(claudeLoginCodePrompt(dialog.join("\n"))).toBe(true);
    const withError = [...dialog.slice(0, 10), "  ✘ That doesn't look like the full code.", "", "  Esc to cancel", "", ""];
    expect(claudeLoginCodePrompt(withError.join("\n"))).toBe(true);
  });

  test("matches the older inline label", () => {
    expect(claudeLoginCodePrompt("  Login\n\n  Paste code here if prompted > \n")).toBe(true);
  });

  test("does not match once a prompt line is below the label", () => {
    const quoted = ["⏺ Claude asks: Paste code here if prompted", "  Paste code here if prompted", "", "────", "❯ ", "────"];
    expect(claudeLoginCodePrompt(quoted.join("\n"))).toBe(false);
  });

  test("does not match the label mid-sentence or far above the bottom", () => {
    expect(claudeLoginCodePrompt("⏺ It shows Paste code here if prompted and waits.\n")).toBe(false);
    const scrolled = ["  Paste code here if prompted", ...Array.from({ length: 12 }, (_, i) => `line ${i}`)];
    expect(claudeLoginCodePrompt(scrolled.join("\n"))).toBe(false);
  });
});
