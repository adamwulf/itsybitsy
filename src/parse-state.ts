/**
 * Port of ib's parse_state bash function to TypeScript.
 * Pure string matching — no side effects.
 */

import { isCodexBackedCli, type AgentCli } from "./agent-cli";

/** Claude startup markers that indicate the session has progressed past initial creation */
export const STARTUP_MARKERS = ["Claude Code v", "[USER TASK]", "╭─ Claude Code", "[AGENT CONTEXT]"];

export type AgentState =
  | "creating"
  | "running"
  | "waiting"
  | "complete"
  | "compacting"
  | "rate_limited"
  | "api_error"
  | "api_terms"
  | "api_safeguard"
  | "stopped"
  | "merging" // render label for both merge_check and merging op kinds
  | "restarting" // resume / coordinator-reset in flight
  | "op_stuck" // op present, holder dead OR started_at older than OP_STUCK_TIMEOUT_MS
  | "unknown";

export interface ParseStateResult {
  state: AgentState;
  reason: string;
}

// Window sizes for line-based pattern matching.
//
// NOTE ON UNITS (tmux -J): captures now pass `-J`, so these windows count
// LOGICAL lines, not physical terminal rows. One logical line can carry the
// content of several old physical rows. The generic windows below (RECENT /
// STANDARD / BROAD) size the running / waiting / complete / tool-waiting
// checks and are left at their historical values — shrinking them risks
// FALSE NEGATIVES on those non-stale detectors (e.g. a spinner or WAITING
// marker sitting a few lines up would drop out of range).
const RECENT_WINDOW = 5;
const STANDARD_WINDOW = 15;
const BROAD_WINDOW = 20;

// Stale-marker windows (F1): rate-limit and compacting banners are STICKY —
// once a banner is on screen it lingers as the agent scrolls past it. Under
// -J each logical line holds more than an old physical row, so the same
// last-N-line window now spans MORE content and a recovered banner lingers
// in range longer, which can re-nudge an already-resumed agent. These checks
// therefore use tighter, dedicated windows than the historical 15 so a
// recovered banner leaves the window sooner.
//
// CRUCIAL SIZING CONSTRAINT (F1 follow-up): a CURRENT banner does not render at
// the very tail — it renders ABOVE the live TUI chrome. In a `-J -E -` capture
// the tail below a current banner is, after `lastNLines`/`stripTrailingBlanks`
// removes the padding rows, SEVEN non-blank logical lines: an interior blank
// separator + the input box (top border, `❯` prompt, bottom border) + the
// three status-bar lines. A single-line banner therefore sits at [-8] and a
// two-line banner box at [-9]. The window must clear (chrome + separator +
// banner) so a current banner is NEVER missed — a MISSED rate limit / compaction
// is far worse than re-nudging a recovered agent. We size with a small margin
// for banner boxes / an extra chrome line, staying comfortably under the old 15.
const COMPACTING_STALE_WINDOW = 10; // was RECENT_WINDOW (5); 7 chrome + 1-line banner + margin
const RATE_LIMIT_STALE_WINDOW = 12; // was STANDARD_WINDOW (15); 7 chrome + multi-line banner box + margin

/**
 * Claude Code's limit banner: "You've hit your <name> · resets <time>", where the
 * name is "weekly limit", "5-hour limit", "Opus limit", "Sonnet limit", "Fable
 * limit" or "usage credit limit", and the reset part can be missing. It renders
 * with a "⎿", "⏺" or "●" marker, or none.
 *
 * The whole line has to look like the banner, at the banner's own indent. That
 * rejects limit text inside a sentence, a quote, `file:line:` grep output, and
 * another agent's pane shown indented inside a tool result. It can't reject a copy
 * on the first line of a tool result, or at column 0 of a message.
 */
const CLAUDE_LIMIT_BANNER = /^ {0,2}(?:[⎿⏺●] +)?you['’]ve hit your [^\n·]*\blimit[ \t]*(?:·|$)/i;

/** A line that only appears once a later turn has started below a banner. */
const NEWER_CLAUDE_TURN = /^\s*(?:❯\s*\S|[⏺●]\s)|\b(?:esc|ctrl\+c) to interrupt\b/i;

/**
 * True when `text` (ANSI-stripped) has Claude Code's limit banner and it is still
 * current. A banner stays in the pane after recovery, so a later prompt, response
 * or running turn below it means it no longer applies. The last prompt is the
 * composer, which can hold an unsent draft, so it does not count.
 */
export function hasClaudeLimitBanner(text: string): boolean {
  const lines = text.split("\n");
  const bannerIndex = lines.findLastIndex((line) => CLAUDE_LIMIT_BANNER.test(line));
  if (bannerIndex < 0) return false;
  const composerIndex = lines.findLastIndex((line) => /^\s*❯/.test(line));
  const end = composerIndex > bannerIndex ? composerIndex : lines.length;
  return !lines.slice(bannerIndex + 1, end).some((line) => NEWER_CLAUDE_TURN.test(line));
}

/** Strip ANSI escape sequences from text */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\].*?(\x07|\x1b\\)|\x1b_.*?\x07|\x1b[()][AB012]/g, "");
}

/**
 * Strip trailing blank/whitespace-only lines from an array of lines.
 *
 * Exported so `src/agents.ts`'s sticky-banner detectors share this ONE
 * implementation rather than each re-deriving a trailing-blank strip. tmux
 * `capture-pane -J -E -` appends blank padding rows below the live TUI chrome
 * (input box + status bar), so a last-N-line slice taken WITHOUT this strip
 * spends its window on trailing blanks and can miss a current banner that
 * renders above the chrome. Keep this the single source of truth for both
 * files so the two paths can't drift.
 */
export function stripTrailingBlanks(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? "").trim() === "") {
    end--;
  }
  return lines.slice(0, end);
}

/** Get the last N lines from text, ignoring trailing blank lines */
function lastNLines(text: string, n: number): string {
  const lines = stripTrailingBlanks(text.split("\n"));
  return lines.slice(-n).join("\n");
}

/** Filter out hook spinner lines (spinner char at start + "hook" in the line) */
function filterHookSpinners(text: string): string {
  const spinnerChars = "✽✶✢·✻✳";
  return text
    .split("\n")
    .filter((line) => {
      if (spinnerChars.includes(line.charAt(0)) && line.includes("hook")) {
        return false;
      }
      return true;
    })
    .join("\n");
}

/** Read the selected option from Codex's folder menu, even when its title is offscreen. */
export function codexFolderTrustSelection(output: string): "trust" | "back" | null {
  const menu = /(?:^|\n)[ \t]*(› )?1\. Trust and continue[ \t]*\n[ \t]*(› )?2\. Back to Agent Command Center[ \t]*\n\s*enter continue · esc back\s*$/.exec(output);
  if (!menu || Boolean(menu[1]) === Boolean(menu[2])) return null;
  return menu[1] ? "trust" : "back";
}

/** How many of the screen's last non-blank lines may hold the login code label. */
const LOGIN_CODE_PROMPT_WINDOW = 10;

/**
 * True when Claude Code's `/login` dialog is waiting for the OAuth code: a line
 * that begins "Paste code here if prompted" is among the last non-blank lines
 * of the visible screen, and no `❯` prompt line follows it. The dialog takes
 * the place of the prompt box, so a transcript that only quotes the label
 * (with the prompt below it) does not match.
 */
export function claudeLoginCodePrompt(screen: string): boolean {
  const lines = screen.split("\n").map(line => line.trim()).filter(Boolean).slice(-LOGIN_CODE_PROMPT_WINDOW);
  const label = lines.findLastIndex(line => /^(?:│\s*)?Paste code here if prompted\b/.test(line));
  return label >= 0 && !lines.slice(label + 1).some(line => line.startsWith("❯"));
}

/**
 * Detect whether the tmux output came from a codex agent rather than a claude agent.
 * Two complementary signals (either is enough):
 *   1. The codex banner ("OpenAI Codex (v") appears near the top of the pane.
 *   2. The codex-shaped status bar appears near the very end of the pane.
 *
 * The banner check is the strongest signal (it scrolls out after enough output,
 * so we also check the status bar as a fallback for long-running sessions).
 */
export function isCodexTmuxOutput(input: string): boolean {
  if (!input) return false;
  const lines = input.split("\n");

  // Banner check — first 15 lines (codex's box layout occupies ~7 lines after blank space).
  const head = lines.slice(0, 15).join("\n");
  if (head.includes("OpenAI Codex (v")) return true;

  // Status-bar check — last 5 non-blank lines. Codex's bottom status line can be
  // path-shaped ("<model> default · <path>") or telemetry-shaped
  // ("<model> default · Context ... · ... left").
  const tail = stripTrailingBlanks(lines).slice(-5).join("\n");
  if (tail.split("\n").some((line) => isCodexStatusLine(line))) return true;

  return false;
}

/**
 * Detect whether the tmux output came from an Antigravity CLI (`agy`) agent
 * rather than claude or codex (SPEC-ANTIGRAVITY-CLI.md §4.6). Only agy-UNIQUE
 * signals are used (any one is enough):
 *   1. The trust card's unique question, present anywhere.
 *   2. The literal `Antigravity CLI` welcome banner near the top.
 *   3. The bottom status bar's agy-only segment `accept-edits · <model>` (or
 *      `plan · <model>`) — the mode word followed by `·` and a model label.
 *
 * DELIBERATELY NOT signals (they false-positive claude panes — proven in review):
 *   - `? for shortcuts` — recent claude builds render this in their idle footer.
 *   - `esc to cancel` — claude's permission modal shows "Esc to cancel".
 *   - a bare "Antigravity" substring — a claude agent working on THIS feature has
 *     "Antigravity" all over its transcript/prompt; only the exact `Antigravity
 *     CLI` banner counts.
 * Claude renders "accept edits on" (no hyphen, no `·`), so the `accept-edits · `
 * segment is agy-only. These strings are also disjoint from codex's
 * (`OpenAI Codex (v`, `gpt-/codex-` + `·` status line), so the detectors don't
 * collide.
 */
export function isAgyTmuxOutput(input: string): boolean {
  if (!input) return false;
  if (agyQuotaScreen(input)) return true;
  const lines = input.split("\n");

  // Trust card — agy-unique and unambiguous.
  if (input.includes("Do you trust the contents of this project?")) return true;

  // Welcome banner — the literal "Antigravity CLI" text near the top.
  const head = lines.slice(0, 12).join("\n");
  if (head.includes("Antigravity CLI")) return true;

  // Status-bar segment — last few non-blank lines. Require the agy-only
  // `accept-edits ·`/`plan ·` mode word FOLLOWED BY a model label (a non-space
  // token after the `·`) ON THE SAME LINE (horizontal whitespace only, so a
  // line-ending `accept-edits ·` plus content on the next line can't match), so
  // a lone `accept-edits ·` echoed in prose can't match.
  const tail = stripTrailingBlanks(lines).slice(-8).join("\n");
  if (/\b(?:accept-edits|plan)[ \t]+·[ \t]+\S/.test(tail)) return true;

  return hasAgyBackgroundTasks(input);
}

/**
 * Parse Antigravity CLI (`agy`) agent state from tmux output
 * (SPEC-ANTIGRAVITY-CLI.md §4.6). Like codex, agy's PRIMARY state is written to
 * meta.json by its hooks; this tmux parser is the fallback / override path.
 *
 * agy's TUI: a `>` input line between `────` separators, `? for shortcuts`
 * bottom-left when idle and `esc to cancel` when a turn is running, a right-side
 * `accept-edits · <model> · <effort>` status, and Braille-spinner activity lines
 * (`⢿  Running command...`, `⣯  Generating...`, `⣻  Reading file...`).
 *
 * Priority order (mirrors codex's intent):
 *   1. Active work — `esc to cancel` bottom-left OR a Braille-spinner activity
 *      line in the last 15 lines → running.
 *   2. Completion sentinel ("I HAVE COMPLETED THE GOAL", unquoted) → complete.
 *      Otherwise a live background task below the input box → running.
 *   3. Standalone WAITING marker → waiting.
 *   4. Trust card ("Do you trust the contents of this project?") → creating.
 *   5. Idle at the input prompt (`? for shortcuts`, or a bare `>` between
 *      `────` separators) → waiting (defers to the meta state the hooks write).
 *   6. Default → unknown.
 *
 * A current individual-quota warning at the idle prompt overrides transcript markers.
 */
export function parseAgyState(input: string): ParseStateResult {
  if (!input || input.trim() === "") {
    return { state: "unknown", reason: "empty input" };
  }

  const last15 = lastNLines(input, STANDARD_WINDOW);
  const quota = agyQuotaScreen(input);
  if (quota) return quota;

  // 1. Active work. `esc to cancel` is agy's bottom-left hint while a turn runs;
  // the Braille-spinner activity line (⢀-⣿ range, U+2800–U+28FF) leads
  // "Running command..." / "Generating..." / "Reading file..." and similar.
  if (/(^|\n)\s*esc to cancel\b/i.test(last15)) {
    return { state: "running", reason: "agy 'esc to cancel' hint in last 15 lines" };
  }
  if (/(^|\n)[ \t]*[⠀-⣿][ \t]+(Running|Generating|Reading|Thinking|Working|Searching|Editing|Analyzing|Planning)/.test(last15)) {
    return { state: "running", reason: "agy Braille spinner activity line in last 15 lines" };
  }

  // 2. Completion sentinel — exclude quoted occurrences (watchdog nudge prompts).
  const unquoted15 = last15.replace(/'I HAVE COMPLETED THE GOAL'/g, "");
  if (unquoted15.includes("I HAVE COMPLETED THE GOAL")) {
    return { state: "complete", reason: "I HAVE COMPLETED THE GOAL in last 15 lines (agy)" };
  }

  // A live background task beats WAITING/idle, but preserves intentional completion.
  if (hasAgyBackgroundTasks(input)) {
    return { state: "running", reason: "agy background task below input prompt" };
  }

  // 3. Explicit WAITING — standalone on its own line (agy doesn't use ⏺).
  const waitingRegex = /(^|\n)\s*WAITING\s*($|\n)/;
  if (waitingRegex.test(last15)) {
    return { state: "waiting", reason: "WAITING in last 15 lines (agy)" };
  }

  // 4. Trust card — startup screen before the first turn.
  if (input.includes("Do you trust the contents of this project?")) {
    return { state: "creating", reason: "agy trust card" };
  }

  // 5. Idle at the input prompt. `? for shortcuts` is the bottom-left hint only
  // rendered when idle; a bare `>` between the two input-box `────` separators is
  // the secondary signal. Defers to the meta state (waiting/complete) the hooks
  // write on the primary path.
  if (/(^|\n)\s*\? for shortcuts\b/.test(last15)) {
    return { state: "waiting", reason: "idle at agy input prompt (? for shortcuts)" };
  }
  if (hasAgyBarePromptBetweenSeparators(input)) {
    return { state: "waiting", reason: "idle at agy input prompt (bare > between separators)" };
  }

  return { state: "unknown", reason: "no agy patterns matched" };
}

/**
 * Recognizable agy status chrome, including the model/context footer captured
 * in current Gemini builds. Caller must also validate the surrounding input box;
 * the shortcut/cancel hints alone are shared with other CLIs.
 *
 * The footer comes from the user's custom statusline script
 * (`~/.gemini/antigravity-cli/statusline.sh`), which prints `Context: -%` when
 * agy gave it no payload (stdin held open / empty). That footer can be the ONLY
 * status line in the capture (see fixtures/agy-background-task.txt), so the
 * unknown marker must be accepted too or the whole input box goes undetected.
 */
export function isAgyStatusLine(line: string): boolean {
  const text = stripAnsi(line).trim();
  return /^(?:\? for shortcuts|esc to cancel)\b/.test(text)
    || /\b(?:accept-edits|plan)[ \t]+·[ \t]+\S/.test(text)
    || /^\S[^\n]*[ \t]+\|[ \t]+Context:[ \t]*(?:\d{1,3}|-)%$/.test(text);
}

/** Locate the latest agy input box, even when a task section adds a third divider. */
export function findAgyInputBox(lines: string[]): { upperIndex: number; lowerIndex: number } | null {
  const plain = stripTrailingBlanks(lines.map(stripAnsi));
  if (!plain.slice(-2).some(isAgyStatusLine)) return null;
  const isSep = (line: string): boolean => /^─+$/.test(line.trim());
  const prompt = plain.findLastIndex((line) => /^>(\s|$)/.test(line.trimStart()));
  if (prompt < 1 || !isSep(plain[prompt - 1]!)) return null;
  const belowPrompt = plain.slice(prompt + 1);
  const bottom = belowPrompt.findIndex(isSep);
  if (bottom < 0) return null;
  return { upperIndex: prompt - 1, lowerIndex: prompt + 1 + bottom };
}

/** Gemini prints the countdown once with the error. A later turn clears the
 * override as soon as it separates the error from the current idle input box. */
export function agyQuotaScreen(input: string): ParseStateResult | null {
  if (!input.includes("Individual quota reached.")) return null;
  const lines = stripTrailingBlanks(stripAnsi(input).split("\n"));
  const box = findAgyInputBox(lines);
  if (!box) return null;
  if (lines.slice(-2).some(line => /^\s*esc to cancel\b/i.test(line))) return null;
  // Task rows can extend below the input box. Measure from the reply boundary.
  const transcript = lines.slice(Math.max(0, box.upperIndex - 12), box.upperIndex).join("\n").trimEnd();
  const match = /(?:^|\n)[ \t]*⚠\s+Individual quota reached\.\s+Please\s+upgrade\s+your\s+subscription\s+to\s+increase\s+your\s+limits\.(?:\s+Resets\s+in\s+((?:\d+[hms])+)\.)?\s+Error ID: [\w-]+$/.exec(transcript);
  if (!match) return null;
  const reset = match[1] ? ` (reported reset in ${match[1]})` : "";
  return { state: "rate_limited", reason: `Gemini individual quota reached${reset}` };
}

/**
 * Detect agy's live background-task section below its input box. Captured from
 * sub-builder on 2026-09-08; see fixtures/agy-background-task.txt.
 */
export function hasAgyBackgroundTasks(input: string): boolean {
  const lines = stripTrailingBlanks(stripAnsi(input).split("\n"));
  const isSep = (line: string): boolean => /^─+$/.test(line.trim());
  // Only inspect the latest input box. A task row in transcript/scrollback must
  // not keep a finished agent running. Unlike Claude's fixed footer window, this
  // section can grow with the number of tasks.
  const box = findAgyInputBox(lines);
  if (!box) return false;
  const belowInput = lines.slice(box.lowerIndex + 1);
  const tasksBottom = belowInput.findIndex(isSep);
  if (tasksBottom < 1) return false;
  // The task section is followed only by the status footer (at most two lines).
  const footer = belowInput.slice(tasksBottom + 1);
  if (footer.length > 2 || !footer.some(isAgyStatusLine)) return false;
  return belowInput.slice(0, tasksBottom).some((line) =>
    /^[ \t]*●[ \t]+\[\d{2}:\d{2}:\d{2}\][ \t]+\S.*[ \t]running[ \t]*$/.test(line),
  );
}

/** True when the tail carries agy's `── > ──` input-box chrome. */
function hasAgyBarePromptBetweenSeparators(input: string): boolean {
  const lines = stripTrailingBlanks(input.split("\n"));
  // Find the last bare `>` prompt line (optionally followed by placeholder text).
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^>(\s|$)/.test((lines[i] ?? "").trimStart())) { promptIdx = i; break; }
  }
  if (promptIdx < 0) return false;
  const isSep = (s: string): boolean => /^─+$/.test(stripAnsi(s).trim());
  const hasSepAbove = lines.slice(0, promptIdx).some(isSep);
  const hasSepBelow = lines.slice(promptIdx + 1).some(isSep);
  return hasSepAbove && hasSepBelow;
}

/**
 * Parse codex agent state from tmux output. Codex's TUI differs from claude's — different
 * glyphs (› for input prompt, • for output bullets), no surrounding box, and a status
 * bar that may show either cwd or context/quota telemetry on the last line.
 *
 * Priority order (mirrors claude's intent):
 *   0. Current API-error banner with Codex footer → api_error (newer activity clears it).
 *   1. Active work marker ("Working (... esc to interrupt)") in last 15 lines → running.
 *   2. Queue-message footer ("tab to queue message ...") on the last non-blank line → running.
 *   3. Completion sentinel ("I HAVE COMPLETED THE GOAL") in last 15 lines (excluding quoted) → complete.
 *   4. Standalone WAITING marker in last 15 lines → waiting.
 *   5. Idle at codex input prompt (a line starting with "›" near the tail AND a status-bar
 *      line at the very end) → waiting.
 *   6. Default → unknown.
 */
export function parseCodexState(input: string): ParseStateResult {
  if (!input || input.trim() === "") {
    return { state: "unknown", reason: "empty input" };
  }

  const last15 = lastNLines(input, STANDARD_WINDOW);

  // A failed turn can leave older WAITING/completion text on screen. The
  // shared detector checks ordering, so a current error wins over that text.
  if (isCodexApiError(input, true)) {
    return { state: "api_error", reason: "codex API error in last 15 lines" };
  }

  // Codex keeps its native input chrome visible while work is active. The
  // "Working (... esc to interrupt)" line must therefore win over the trailing
  // "›" prompt/status bar, otherwise active agents are misclassified as idle.
  if (/\bWorking\s*\([^)]*(?:esc|ctrl\+c) to interrupt/i.test(last15)) {
    return { state: "running", reason: "codex Working interrupt marker in last 15 lines" };
  }

  // Codex shows the "tab to queue message" footer only while a turn runs with a
  // draft in the composer. A long multi-line draft (a multi-line `ib send` that
  // is not yet submitted) pushes the Working line out of the last-15 window, so
  // this footer is the only running signal left.
  const tailLines = stripTrailingBlanks(input.split("\n"));
  const last = tailLines[tailLines.length - 1] ?? "";
  if (/^tab to queue message\b/i.test(last.trim())) {
    return { state: "running", reason: "codex queue-message footer (turn running with a draft)" };
  }

  // Completion signal — exclude quoted occurrences (in watchdog nudge prompts)
  const unquoted15 = last15.replace(/'I HAVE COMPLETED THE GOAL'/g, "");
  if (unquoted15.includes("I HAVE COMPLETED THE GOAL")) {
    return { state: "complete", reason: "I HAVE COMPLETED THE GOAL in last 15 lines (codex)" };
  }

  // Explicit WAITING — standalone on its own line (codex agents emit this verbatim
  // per the standby-agent instruction). Codex doesn't use ⏺, so no marker variant.
  const waitingRegex = /(^|\n)\s*WAITING\s*($|\n)/;
  if (waitingRegex.test(last15)) {
    return { state: "waiting", reason: "WAITING in last 15 lines (codex)" };
  }

  // Idle at codex input prompt — walk from the bottom to the last "›" prompt,
  // then inspect the tail block after it. Codex can wrap long typed prompts
  // across many terminal lines, so fixed "last 5 lines" prompt lookbacks are
  // brittle.
  const hasStatusBar = isCodexStatusLine(last, true);
  if (hasStatusBar) {
    const promptIndex = findLastCodexPromptIndex(tailLines);
    if (promptIndex >= 0) {
      return { state: "waiting", reason: "idle at codex input prompt" };
    }
    // Even without a "›" in the last 5 lines, a trailing status bar alone is a
    // strong signal of idle. The one footer codex shows only during a turn (the
    // queue-message hint) already returned running above. Fall through to a
    // softer waiting verdict.
    return { state: "waiting", reason: "codex status bar at tail (no visible › in last 5)" };
  }

  return { state: "unknown", reason: "no codex patterns matched" };
}

/**
 * Codex's observed terminal API-error banners:
 *   ■ exceeded retry limit, last status: 429 Too Many Requests
 *   ■ Selected model is at capacity. Please try a different model.
 * The error remains in scrollback after recovery. Only match a recent banner
 * with no newer turn/response/state signal below it; idle composer chrome does
 * not clear it. Shared with the watchdog/dashboard override in agents.ts so
 * detection does not depend on a Stop hook firing after the failed turn.
 */
export function isCodexApiError(input: string, codexPane = false): boolean {
  const lines = stripTrailingBlanks(stripAnsi(input).split("\n")).slice(-STANDARD_WINDOW);
  const last = lines[lines.length - 1] ?? "";
  // This predicate also runs on Claude panes, where a displayed Codex error
  // sample must not activate Claude's automatic retry handler. Codex v0.174+
  // can place a secondary shortcut hint below the status bar.
  const hasFooter =
    isCodexStatusLine(last, codexPane) ||
    (/^\s*(?:\u2190\s*for agents\b|\?\s*for shortcuts\b)/i.test(last) &&
      lines.length >= 2 &&
      isCodexStatusLine(lines[lines.length - 2]!, codexPane));
  if (!hasFooter) return false;
  let errorIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*■\s+(?:exceeded retry limit\b|Selected model is at capacity\.)/i.test(lines[i]!)) errorIndex = i;
  }
  if (errorIndex < 0) return false;

  if (/^\s*tab to queue message\b/i.test(last)) return false;
  // The last prompt above the status footer is the composer: it may contain
  // placeholder text or an unsent draft. Only transcript prompts supersede an
  // error. Exclude the composer block, including any wrapped draft lines.
  const promptIndex = findLastCodexPromptIndex(lines);
  const end = promptIndex > errorIndex ? promptIndex : lines.length;
  return !lines.slice(errorIndex + 1, end).some((line) =>
    // Submitted prompts and assistant/tool output mark a newer turn.
    /^\s*(?:›\s*\S|[•●■]\s|WAITING\s*$|I HAVE COMPLETED THE GOAL\s*$)/.test(line)
    || /\b(?:esc|ctrl\+c) to interrupt\b/i.test(line)
    || /^\s*tab to queue message\b/i.test(line)
  );
}

function findLastCodexPromptIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^›(?:\s|$)/.test((lines[i] ?? "").trimStart())) return i;
  }
  return -1;
}

/**
 * Recognise codex's bottom footer line. Examples:
 *   - "gpt-6-astra high · Context 66% left · weekly 46% left" — the status line.
 *   - "GPT-6.1-Sol high · Context 48% left · weekly 46% left   ⚠ 5 warnings · f2 to view"
 *     — newer codex display-cases the model name and right-aligns a warnings
 *     segment, so the model prefix is matched case-insensitively.
 *   - "tab to queue message      29% context left" — while a turn runs with a
 *     draft in the composer, a key hint replaces the status line and the context
 *     gauge moves to the right edge. There is no model name and no "·" here, so
 *     the right-aligned "<n>% context left" is the anchor.
 *   - "qwen/qwen4-35b-a3b high · ~/worktree" — local model aliases can be
 *     arbitrary, so require independent evidence of a Codex pane before
 *     accepting that shape. Claude can show a similar custom footer.
 */
export function isCodexStatusLine(line: string, codexPane = false): boolean {
  const trimmed = line.trim();
  if (/(?:^|\s{2})\d{1,3}%\s+context left$/i.test(trimmed)) return true;
  if (!trimmed.includes("·")) return false;
  if (codexPane && /^.+\s+·\s+(?:~(?:\/|\s|$)|\/)/.test(trimmed)) return true;
  if (!/^(?:gpt|codex)-[A-Za-z0-9._-]+(?:\s+\S+)?\s+·\s+/i.test(trimmed)) return false;
  if (/\s·\s+(?:~|\/)/.test(trimmed)) return true;
  return /\bContext\s+\d+%|\b\d+[hm]\b.*\bleft\b|\bweekly\b.*\bleft\b/.test(trimmed);
}

export function parseStateForCli(input: string, cli: AgentCli): ParseStateResult {
  if (!input || input.trim() === "") {
    return { state: "unknown", reason: "empty input" };
  }
  if (isCodexBackedCli(cli)) return parseCodexState(input);
  if (cli === "agy") return parseAgyState(input);
  return parseClaudeState(input);
}

/**
 * Parse agent state from tmux output text.
 *
 * Originally a direct port of ib's parse_state() bash function. It has since
 * diverged materially from the bash reference: captures now use `tmux
 * capture-pane -J`, so the input is LOGICAL lines (soft-wrapped rows rejoined,
 * trailing spaces preserved) rather than physical terminal rows, and the
 * stale-sensitive windows were tightened accordingly (compacting via
 * COMPACTING_STALE_WINDOW=10, rate-limit via RATE_LIMIT_STALE_WINDOW=12 — both
 * still wide enough to clear the TUI chrome below a current banner; the generic
 * running/waiting/complete windows stay at RECENT/STANDARD/BROAD).
 * See SPEC.md §1.3 "Capture unit — logical lines (-J)".
 *
 * @deprecated Legacy — no longer used for primary state detection. State is now determined
 * deterministically by the stop hook writing to meta.json (Phase 42). This function is retained
 * for backward compatibility with the bash ib reference implementation and for the rate limit
 * bypass retry loop in the watchdog (which checks tmux output after sending Enter).
 *
 * Note: "stopped" state is NOT detected here — the caller must check
 * whether the tmux session exists before calling parseState.
 */
export function parseState(input: string): ParseStateResult {
  if (!input || input.trim() === "") {
    return { state: "unknown", reason: "empty input" };
  }

  // Codex agents have a different TUI shape — dispatch to the codex parser early
  // so the claude-shaped patterns below don't accidentally match (or fail to match)
  // against codex output. The detector checks for the codex banner ("OpenAI Codex (v")
  // OR the codex status-bar shape at the tail.
  if (isCodexTmuxOutput(input)) {
    return parseCodexState(input);
  }

  // agy agents have their own TUI shape too — dispatch to the agy parser before
  // the claude-shaped patterns below. The detector keys ONLY on agy-unique
  // signals: the trust card question, the literal "Antigravity CLI" banner, and
  // the `accept-edits ·`/`plan ·` + model-label status segment — all disjoint
  // from codex and claude (see isAgyTmuxOutput for why the shared strings
  // `? for shortcuts` / `esc to cancel` / bare "Antigravity" are excluded).
  if (isAgyTmuxOutput(input)) {
    return parseAgyState(input);
  }

  return parseClaudeState(input);
}

export function parseClaudeState(input: string): ParseStateResult {
  // Check for 'creating' state — permission screens before Claude starts
  // Only if Claude logo/[USER TASK] is NOT present
  if (!STARTUP_MARKERS.some((m) => input.includes(m))) {
    if (input.includes("Enter to confirm")) {
      if (
        input.includes("Do you trust the files") ||
        input.includes("trust this folder") ||
        input.includes("Allow external CLAUDE.md file imports") ||
        input.includes("New MCP server found") ||
        /\d+ new MCP servers? found/i.test(input)
      ) {
        return { state: "creating", reason: "permission prompt (workspace trust, external imports, or MCP server)" };
      }
    }
  }

  const last15 = lastNLines(input, STANDARD_WINDOW);
  const last5 = lastNLines(input, RECENT_WINDOW);

  // Compacting — highest priority among running states
  // Checked before running since compacting also shows "(esc to interrupt)"
  // Uses the tighter COMPACTING_STALE_WINDOW (F1) so a finished "Compacting
  // conversation" banner leaves the window quickly and doesn't keep the agent
  // pinned to compacting after it has resumed — but the window is still wide
  // enough to clear the input-box + status-bar chrome below a CURRENT banner
  // (see the COMPACTING_STALE_WINDOW sizing note).
  const compactingWindow = lastNLines(input, COMPACTING_STALE_WINDOW);
  if (compactingWindow.includes("Compacting conversation")) {
    return { state: "compacting", reason: "Compacting conversation in compacting window" };
  }

  // Active running indicators in last 5 lines — checked BEFORE tool waiting
  // because if agent resumed running (showing Esc to interrupt in last 5),
  // a stale ⎿ Waiting in lines 6-15 should not override it.
  if (/\([Ee]sc to interrupt|\(ctrl\+c to interrupt|⎿  Running/.test(last5)) {
    return { state: "running", reason: "active execution indicator in last 5 lines" };
  }

  // Tool waiting: "⎿  Waiting" means a tool is executing
  if (/⎿\s*Waiting/.test(last15)) {
    return { state: "waiting", reason: "tool waiting (⎿ Waiting)" };
  }

  // Rate limit checks — uses the tighter RATE_LIMIT_STALE_WINDOW (F1). The
  // window still clears the input-box + status-bar chrome below a CURRENT
  // usage-limit banner (single- or multi-line box) so a current banner is
  // never missed, while letting a recovered one age out of range faster than
  // the old 15-line window did (see the RATE_LIMIT_STALE_WINDOW sizing note).
  const rateLimitWindow = lastNLines(input, RATE_LIMIT_STALE_WINDOW);
  if (rateLimitWindow.includes("rate_limit_error")) {
    return { state: "rate_limited", reason: "rate_limit_error in output" };
  }
  const lowerRate = rateLimitWindow.toLowerCase();
  if (
    hasClaudeLimitBanner(rateLimitWindow) ||
    lowerRate.includes("usage limit reached") ||
    lowerRate.includes("limit will reset at") ||
    lowerRate.includes("hit your limit") ||
    lowerRate.includes("/upgrade to increase your usage limit")
  ) {
    return { state: "rate_limited", reason: "usage limit pattern in output" };
  }

  // Completion signal — exclude quoted occurrences (in watchdog nudge prompts)
  const unquoted15 = last15.replace(/'I HAVE COMPLETED THE GOAL'/g, "");
  if (unquoted15.includes("I HAVE COMPLETED THE GOAL")) {
    return { state: "complete", reason: "I HAVE COMPLETED THE GOAL in last 15 lines" };
  }

  // Explicit WAITING — standalone on its own line
  const waitingRegex = /(^|\n)\s*WAITING\s*($|\n)/;
  const waitingMarkerRegex = /(^|\n)⏺\s*WAITING\s*($|\n)/;
  if (waitingRegex.test(last15) || waitingMarkerRegex.test(last15)) {
    // Stale WAITING check: if ⏺ appears after the last WAITING, agent has resumed
    const afterWaiting = last15.split("WAITING").pop() ?? "";
    if (afterWaiting.includes("⏺")) {
      return { state: "running", reason: "agent output ⏺ after stale WAITING" };
    }
    return { state: "waiting", reason: "WAITING in last 15 lines" };
  }

  // Other running indicators: ctrl+b ctrl+b, thinking)
  if (/ctrl\+b ctrl\+b|thinking\)/.test(last15)) {
    return { state: "running", reason: "ctrl+b ctrl+b or thinking) in last 15 lines" };
  }

  // Thinking spinners at start of line
  const spinnerRegex = /(^|\n)[✽✶✢·✻✳]\s/;
  const filtered15 = filterHookSpinners(last15);

  if (spinnerRegex.test(filtered15)) {
    // With interrupt marker = actively thinking
    if (/(?:Esc|ctrl\+c)\s+to\s+interrupt/.test(filtered15)) {
      return { state: "running", reason: "thinking spinner with interrupt marker" };
    }
    // Token transfer arrows = actively processing
    if (/(^|\n)[✽✶✢·✻✳].*[↑↓]/.test(filtered15)) {
      return { state: "running", reason: "thinking spinner with active token transfer" };
    }
    // Not a completion time indicator = active spinner
    const completionOld = /(^|\n)[✽✶✢·✻✳]\s+[A-Za-z]+\s+for/;
    const completionNew = /(^|\n)[✽✶✢·✻✳].*thought\s+for/;
    if (!completionOld.test(filtered15) && !completionNew.test(filtered15)) {
      return { state: "running", reason: "active thinking spinner (not completion timer)" };
    }
  }

  // Permission prompts in last 15 lines (after Claude has started)
  if (last15.includes("Enter to confirm")) {
    if (
      last15.includes("Do you trust the files") ||
      last15.includes("trust this folder") ||
      last15.includes("Allow external CLAUDE.md file imports") ||
      last15.includes("New MCP server found") ||
      /\d+ new MCP servers? found/i.test(last15)
    ) {
      return { state: "creating", reason: "permission prompt in last 15 lines" };
    }
  }

  // Broader window for active spinners with interrupt markers
  const last20 = lastNLines(input, BROAD_WINDOW);
  const filtered20 = filterHookSpinners(last20);
  if (spinnerRegex.test(filtered20)) {
    if (/(?:Esc|ctrl\+c)\s+to\s+interrupt/.test(filtered20)) {
      return { state: "running", reason: "active spinner in broader 20-line window" };
    }
  }

  // Background tasks in status bar
  if (/⏵⏵.*·\s[0-9]+\s/.test(last15)) {
    return { state: "running", reason: "background tasks in status bar" };
  }

  // Race condition: Stop hook fired before terminal rendered Claude's response
  if (last15.includes("running stop hook") && !last15.includes("⏺")) {
    return { state: "creating", reason: "hook fired before terminal rendered response (race condition)" };
  }

  // Idle at input prompt — bare ❯ line (no text after it) with status bar visible
  // This means the agent finished its work and is sitting at the prompt waiting for input
  if (/(^|\n)❯\s*($|\n)/.test(last15) && last15.includes("⏵⏵")) {
    return { state: "waiting", reason: "idle at input prompt" };
  }

  return { state: "unknown", reason: "no patterns matched" };
}
