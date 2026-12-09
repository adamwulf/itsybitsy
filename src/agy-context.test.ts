import { describe, expect, test } from "bun:test";
import { hasReadyAgyAutopromptComposer, parseAgyContextRemaining } from "./agy-context";

const idle = await Bun.file(new URL("./fixtures/agy-idle-prompt.txt", import.meta.url)).text();
const background = await Bun.file(new URL("./fixtures/agy-background-task.txt", import.meta.url)).text();
const survey = await Bun.file(new URL("./fixtures/agy-survey-overlay.txt", import.meta.url)).text();
const working = await Bun.file(new URL("./fixtures/agy-working-spinner.txt", import.meta.url)).text();
const customFooter = background.trimEnd().split("\n").at(-1)!;

function withCustomFooter(pane: string): string {
  return pane.replace(/^(?:\? for shortcuts|esc to cancel).*$/m, customFooter);
}

describe("agy context measurement", () => {
  test("converts the captured custom footer's context used into context remaining", () => {
    expect(parseAgyContextRemaining(background)).toBe(79);
    expect(parseAgyContextRemaining(background.replace("21%", "0%"))).toBe(100);
    expect(parseAgyContextRemaining(background.replace("21%", "100%"))).toBe(0);
    expect(parseAgyContextRemaining(background.replace("21%", "\x1b[32m21%\x1b[0m"))).toBe(79);
  });

  test("requires a valid context gauge in the footer of the latest composer", () => {
    expect(parseAgyContextRemaining(idle)).toBeNull();
    expect(parseAgyContextRemaining(`${customFooter}\n\n${idle}`)).toBeNull();
    expect(parseAgyContextRemaining(`${customFooter}\n`)).toBeNull();
    expect(parseAgyContextRemaining(background.replace("21%", "-%"))).toBeNull();
    expect(parseAgyContextRemaining(background.replace("21%", "101%"))).toBeNull();
  });
});

describe("agy autoprompt composer", () => {
  test("accepts the empty idle composer with a custom footer, including when stacked", () => {
    expect(hasReadyAgyAutopromptComposer(withCustomFooter(idle))).toBe(true);
    expect(hasReadyAgyAutopromptComposer(`${idle.trimEnd()}\n${customFooter}\n`)).toBe(true);
  });

  test("rejects drafts, the startup placeholder, background tasks, and active generation", () => {
    const pane = withCustomFooter(idle);
    expect(hasReadyAgyAutopromptComposer(pane.replace("\n>\n", "\n> draft\n"))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(pane.replace("\n>\n", "\n>\n  draft continuation\n"))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(pane.replace("\n>\n", "\n> Accept-edits mode: file edits auto-approved (shift+tab to cycle)\n"))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(background)).toBe(false);
    expect(hasReadyAgyAutopromptComposer(withCustomFooter(working))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(`${working.trimEnd()}\n${customFooter}\n`)).toBe(false);
  });

  test("rejects the survey overlay and a missing measurement", () => {
    expect(hasReadyAgyAutopromptComposer(withCustomFooter(survey))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(withCustomFooter(survey).replace("[1] Good", "\n[1] Good"))).toBe(false);
    expect(hasReadyAgyAutopromptComposer(idle)).toBe(false);
  });
});
