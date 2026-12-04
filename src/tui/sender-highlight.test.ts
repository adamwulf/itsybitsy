import { describe, expect, test } from "bun:test";
import { highlightSenderPrefixes, senderKind } from "./sender-highlight";
import { wordWrapLines } from "./wrap";
import { BOLD, BRIGHT_BLUE, BRIGHT_MAGENTA, CYAN, RESET } from "./colors";
import { stripAnsi } from "../parse-state";

/** `[sent by <label>]:` as highlightSenderPrefixes draws it. */
function styled(label: string, color: string): string {
  return `${BOLD}${color}[sent by ${label}]:${RESET}`;
}

describe("senderKind", () => {
  test.each([
    ["user", "user"],
    ["user Adam", "user"],
    ["user Adam Wulf", "user"],
    ["user Adam in @crew", "user"],
    ["user Adam [Work]", "user"],
    ["user Adam [Work] in @crew", "user"],
    ["agent agent-b5067cab", "agent"],
    ["agent-z in @crew", "agent"],
    ["agent agent-z in @crew", "agent"],
    // A team send drops the word "agent", and the watchdog never sends to a team.
    ["watchdog in @crew", "agent"],
    ["watchdog", "system"],
    ["@system", "system"],
    ["@telegram", "system"],
    ["@my-repo", "system"],
    ["@system in @crew", "system"],
  ])("%s → %s", (label, kind) => {
    expect(senderKind(label)).toBe(kind as ReturnType<typeof senderKind>);
  });
});

describe("highlightSenderPrefixes", () => {
  test("colors the prefix after each CLI's prompt marker, by sender", () => {
    // Claude, Codex and agy, as they appear in captured panes (src/fixtures).
    expect(highlightSenderPrefixes("❯ [sent by agent agent-b5067cab]: Review G complete."))
      .toBe(`❯ ${styled("agent agent-b5067cab", CYAN)} Review G complete.`);
    expect(highlightSenderPrefixes("› [sent by user Adam]: try agin"))
      .toBe(`› ${styled("user Adam", BRIGHT_BLUE)} try agin`);
    expect(highlightSenderPrefixes("> [sent by watchdog]: Your subtask recently started waiting"))
      .toBe(`> ${styled("watchdog", BRIGHT_MAGENTA)} Your subtask recently started waiting`);
  });

  test("colors a prefix at column 0 or after the two-space indent of a turn that joins several messages", () => {
    const text = ["❯ [sent by agent a1]: first", "  [sent by watchdog]: second", "[sent by @system]: third"].join("\n");
    expect(highlightSenderPrefixes(text)).toBe([
      `❯ ${styled("agent a1", CYAN)} first`,
      `  ${styled("watchdog", BRIGHT_MAGENTA)} second`,
      `${styled("@system", BRIGHT_MAGENTA)} third`,
    ].join("\n"));
  });

  test("a non-breaking space after the marker counts as the space", () => {
    expect(highlightSenderPrefixes("❯\u00a0[sent by user]: hi")).toBe(`❯\u00a0${styled("user", BRIGHT_BLUE)} hi`);
  });

  test("a configured user name may hold brackets: the label ends at the first ]:", () => {
    expect(highlightSenderPrefixes("❯ [sent by user Adam [Work]]: hi [not a label]: x"))
      .toBe(`❯ ${styled("user Adam [Work]", BRIGHT_BLUE)} hi [not a label]: x`);
  });

  test("team sends are colored by who spoke", () => {
    expect(highlightSenderPrefixes("❯ [sent by agent-z in @crew]: hi"))
      .toBe(`❯ ${styled("agent-z in @crew", CYAN)} hi`);
    expect(highlightSenderPrefixes("❯ [sent by user Adam in @crew]: hi"))
      .toBe(`❯ ${styled("user Adam in @crew", BRIGHT_BLUE)} hi`);
  });

  test("leaves the words alone inside prose, code and diffs", () => {
    const text = [
      "⏺ The agent got [sent by user]: hello and replied.",
      // Output markers: a Claude reply, a Codex bullet, a nested bullet.
      "⏺ [sent by user]: is the prefix an agent quotes",
      "• [sent by user Adam]: example from the log",
      "  ● [sent by watchdog]: example output",
      // Diff additions, unindented and indented.
      "+ [sent by watchdog]: an added line",
      "  + [sent by user]: an added line",
      // A quote inside a reply, indented code, an indented prompt marker.
      "  > [sent by @system]: quoted",
      "    [sent by user]: indented code",
      "   ❯ [sent by user]: not where a CLI draws its prompt",
      "      fullMessage = `[sent by ${label}${teamClause}]: ${message}`;",
      '+    expect(sent).toBe("[sent by user]: hi");',
      "   12 +  [sent by watchdog]: nudge",
      "❯ please check [sent by user]: handling",
      "[sent by user] without a colon",
    ].join("\n");
    expect(highlightSenderPrefixes(text)).toBe(text);
  });

  test("returns the same string when there is no prefix", () => {
    const text = "❯ hello\nno message here";
    expect(highlightSenderPrefixes(text)).toBe(text);
  });

  test("keeps the text and every line's lead exactly, blank lines included", () => {
    const text = "\n\n❯ [sent by user]: a\n\n  [sent by agent x]: b\n";
    const out = highlightSenderPrefixes(text);
    expect(out).not.toBe(text);
    expect(stripAnsi(out)).toBe(text);
  });

  test("a prefix that wraps keeps its color on each row, and no row leaves a style open", () => {
    // At 16 columns the team name is wider than a row and is cut mid-word.
    const line = "❯ [sent by user Adam Wulf in @a-long-team-name]: the message body";
    const style = BOLD + BRIGHT_BLUE;
    expect(wordWrapLines(highlightSenderPrefixes(line), 16)).toEqual([
      `❯ ${style}[sent by user${RESET}`,
      `${style}Adam Wulf in${RESET}`,
      `${style}@a-long-team-nam${RESET}`,
      `${style}e]:${RESET} the message`,
      "body",
    ]);
  });
});
