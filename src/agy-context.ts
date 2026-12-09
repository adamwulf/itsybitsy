import { findAgyInputBox, hasAgyBackgroundTasks, parseAgyState, stripAnsi, stripTrailingBlanks } from "./parse-state";

// The opt-in footer captured in fixtures/agy-background-task.txt prints the
// rounded context_window.used_percentage from agy's custom statusLine JSON.
// The number is used context. '-' means agy did not supply a measurement.
const CONTEXT_FOOTER = /^\S.*[ \t]+\|[ \t]+Context:[ \t]*(\d{1,3}|-)%$/;
const NATIVE_FOOTER = /^(?:\? for shortcuts|esc to cancel)\b/i;

function readAgyContextPane(output: string) {
  const lines = stripTrailingBlanks(stripAnsi(output).split("\n"));
  const box = findAgyInputBox(lines);
  if (!box) return null;

  const footer = lines.slice(box.lowerIndex + 1).slice(-2).map(line => line.trim());
  const last = footer[footer.length - 1] ?? "";
  const previous = footer[footer.length - 2] ?? "";
  const stacked = NATIVE_FOOTER.test(last) || NATIVE_FOOTER.test(previous);
  const custom = NATIVE_FOOTER.test(last) ? previous : last;
  const used = Number(CONTEXT_FOOTER.exec(custom)?.[1]);
  if (!Number.isFinite(used) || used > 100) return null;

  const footerStart = lines.length - (stacked ? 2 : 1);
  const directlyBelowComposer = footerStart === box.lowerIndex + 1;
  if (!directlyBelowComposer && !hasAgyBackgroundTasks(output)) return null;

  return { remainingPct: 100 - used, directlyBelowComposer, lines, box };
}

/** Read the latest visible agy custom footer's reported remaining context. */
export function parseAgyContextRemaining(output: string): number | null {
  return readAgyContextPane(output)?.remainingPct ?? null;
}

/** Require an empty idle composer and a valid footer before autoprompt delivery. */
export function hasReadyAgyAutopromptComposer(output: string): boolean {
  const pane = readAgyContextPane(output);
  if (!pane?.directlyBelowComposer) return false;
  const { lines, box } = pane;
  if (box.lowerIndex !== box.upperIndex + 2 || lines[box.upperIndex + 1]?.trim() !== ">") return false;

  // Survey choices and trust prompts can wrap before the input box.
  if (lines.slice(0, box.upperIndex).some(line =>
    /^\s*(?:How's the CLI experience so far\?|Do you trust the contents of this project\?)/i.test(line),
  )) {
    return false;
  }

  return parseAgyState(output).state === "waiting";
}
