/**
 * Colors the `[sent by <sender>]:` prefix that `deliverMessage`
 * (src/ib-commands.ts) puts on each message it types into an agent's CLI, so
 * a person scrolling back through a captured pane can see where each message
 * arrived and who sent it.
 *
 * Only a prefix that starts a message is colored: at the start of a line,
 * after optional indentation and an optional one- or two-character prompt
 * marker, such as Claude's `❯`, Codex's `›` and agy's `>`. The same words
 * inside an agent's prose, code or a diff are left alone.
 *
 * The capture has no other styling (keepAllowedLinks drops it), so a full
 * reset after the prefix restores nothing else. A prefix that wraps keeps its
 * color on each row: the word wrap closes a style at the end of a row and
 * opens it again on the next (balanceStyleRows in wrap.ts).
 */

import { BOLD, BRIGHT_BLUE, BRIGHT_MAGENTA, CYAN, RESET } from "./colors";

/** Who a delivered message came from, as its prefix says. */
export type SenderKind = "user" | "agent" | "system";

/**
 * The colors match the team chat box's sender prefixes (channel-pane.ts):
 * the person blue, agents cyan, and senders that are neither magenta.
 */
const SENDER_COLORS: Record<SenderKind, string> = {
  user: BRIGHT_BLUE,
  agent: CYAN,
  system: BRIGHT_MAGENTA,
};

/**
 * Group 1 is the line's lead (indent and prompt marker), group 2 the label.
 * `[^\S\n]` is whitespace other than a newline, so a match never starts on an
 * earlier line.
 */
const SENDER_PREFIX = /^([^\S\n]*(?:[^\w\s[\]]{1,2}[^\S\n]+)?)\[sent by ([^[\]\n]+)\]:/gm;

/**
 * Classify a prefix label by deliverMessage's grammar: `user` or
 * `user <name>` for the person, `agent <id>` for an agent, a bare `<id>` for
 * an agent in a team send (`<id> in @<team>`), and anything else (`watchdog`,
 * `@system`, a peer's system sender) as a system sender.
 */
export function senderKind(label: string): SenderKind {
  const team = label.match(/^(.*) in @\S+$/);
  const sender = team ? team[1]! : label;
  if (sender === "user" || sender.startsWith("user ")) return "user";
  if (sender.startsWith("agent ")) return "agent";
  if (sender.startsWith("@") || sender === "watchdog") return "system";
  return team ? "agent" : "system";
}

/** Color each message's `[sent by <sender>]:` prefix in a capture's logical lines. */
export function highlightSenderPrefixes(text: string): string {
  if (!text.includes("[sent by ")) return text;
  return text.replace(SENDER_PREFIX, (_match, lead: string, label: string) =>
    `${lead}${BOLD}${SENDER_COLORS[senderKind(label)]}[sent by ${label}]:${RESET}`);
}
