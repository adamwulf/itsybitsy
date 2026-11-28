/**
 * Peer text cleaned for drawing or writing: the replies' fields and lines
 * (peer-link.ts), and the host snapshot's reply and note (remote-snapshot.ts).
 */

import { expandTabs } from "../tmux-poller";

/**
 * Strip control and format characters from a field the other side sent, so it
 * is safe to draw in the TUI: \p{Cc} (escape sequences, newlines, tabs) and
 * \p{Cf} (bidi overrides that reorder the rest of the row, zero-width marks).
 */
export const cleanField = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "");

/** {@link cleanField} for multi-line text: newlines are kept and tabs become spaces. */
export const cleanLines = (text: string): string => expandTabs(text).replace(/[^\P{Cc}\n]|\p{Cf}/gu, "");
