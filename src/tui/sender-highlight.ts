/**
 * Colors the `[sent by <sender>]:` prefix that `deliverMessage`
 * (src/ib-commands.ts) puts on each message it types into an agent's CLI, so
 * a person scrolling back through a captured pane can see where each message
 * arrived and who sent it.
 *
 * Only a prefix where a CLI draws the start of a message is colored, in one
 * of three line starts:
 *   - at column 0 after the prompt marker of a user turn (Claude `❯`, Codex
 *     `›`, agy `>`);
 *   - after the two-space indent of a turn's later lines, where a turn that
 *     joins several queued messages starts the next one;
 *   - at column 0 with no marker.
 * A CLI's own output is drawn behind other markers (`⏺`, `•`, a diff's `+`)
 * or indented further (quotes, code, diffs), so the same words there stay
 * plain. The one exception is a reply paragraph that itself starts with the
 * prefix: CLIs draw those at the same two-space indent.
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
 * Group 1 is the line's lead (a prompt marker and its spaces, or a two-space
 * indent), group 2 the label. The label ends at the first `]:`, so a
 * configured `user.name` may itself hold brackets (`user Adam [Work]`).
 */
const SENDER_PREFIX = /^((?:[❯›>][ \u00a0]+| {2})?)\[sent by ([^\n]+?)\]:/gm;

/**
 * Classify a prefix label by deliverMessage's grammar: `user` or
 * `user <name>` for the person and `agent <id>` for an agent. A team send
 * (`<sender> in @<team>`) drops the word `agent`, so there a bare id is an
 * agent, even one named `watchdog`, and only an `@` sentinel is a system
 * sender. Outside a team, anything else (`watchdog`, `@system`, a peer's
 * system sender) is a system sender.
 */
export function senderKind(label: string): SenderKind {
  const team = label.match(/^(.*) in @\S+$/);
  const sender = team ? team[1]! : label;
  if (sender === "user" || sender.startsWith("user ")) return "user";
  if (sender.startsWith("agent ")) return "agent";
  if (team) return sender.startsWith("@") ? "system" : "agent";
  return "system";
}

/** Color each message's `[sent by <sender>]:` prefix in a capture's logical lines. */
export function highlightSenderPrefixes(text: string): string {
  if (!text.includes("[sent by ")) return text;
  return text.replace(SENDER_PREFIX, (_match, lead: string, label: string) =>
    `${lead}${BOLD}${SENDER_COLORS[senderKind(label)]}[sent by ${label}]:${RESET}`);
}
