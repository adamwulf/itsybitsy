import * as runtimeNames from "./runtime-names";
/**
 * System coordinator configuration, prompt, permissions, and lifecycle.
 * Per-repo coordinator settings, prompt, and lifecycle.
 * See SPEC.md §12.1 (system) and §12.2 (per-repo) for the full specification.
 */

import { join, basename, dirname, isAbsolute } from "path";
import { accountHome, userHome } from "./home";
import { closeSync, openSync, readFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { readConfig } from "./config";
import { botNameStatusNeedsUpdate, syncBotNameStatus } from "./channels/bot-name-status";
import { COORDINATOR_PANE_ID, COORDINATOR_PANE_COMMAND, captureDisplayPane, captureTmuxOutput, displayCaptureArgs, isDeliveryPaneLive, runCoordinatorCommand, sendTmuxEscape, spawnCtx as tmuxCaptureCtx, tmuxCaptureCommand } from "./tmux-poller";
import { clearSystemTurnState, overlaySystemTurnState, readSystemTurnState } from "./system-coordinator-state";
import { computeAge, hasBackgroundTasks, isCompacting, isRateLimited, isPidAliveCtx, killPidCtx, isApiError, isApiSafeguard, isApiTerms, processStartEpochSecondsCtx } from "./agents";
import { STARTUP_MARKERS, claudeLoginCodePrompt, codexFolderTrustSelection, isCodexTmuxOutput, parseState, stripAnsi, stripTrailingBlanks } from "./parse-state";
import { logToWatchLog, getWatchLogPath } from "./watch-log";
import { InjectionContext, SpawnContext } from "./types";
import { getTmuxWidthForAgent } from "./tui/widths";
import { isValidSessionId, isValidModel, sanitizeTmuxInput, tmuxSessionTarget, shellQuote } from "./validation";
import { mapEffortForCodex, parseModel, type AgentCli } from "./agent-cli";
import { resolveLmStudioModel, detectLmStudioContextWindow } from "./lmstudio";
import { buildCodexLaunchArgs, SYSTEM_CODEX_REGISTERED_EVENTS, codexHookSubcommand, coordinatorCodexEnvironment, isCodexSafeBinaryPath, preflightCoordinatorCodexConfig, preflightCoordinatorCodexVersion } from "./codex-config";
import { ensureAgentTypesDir, loadAgentType, type AgentType } from "./agent-types";
import { checkSystemCoordinatorAutoprompt, deleteCoordinatorAutopromptState, type AutopromptDeliveryMeta } from "./autoprompt-core";
import { deleteClaudeContext } from "./claude-context";
import { hasClaudeDraft, hasReadyClaudeComposer, hasReadyCodexComposer, parseCodexContextRemaining } from "./autoprompt-pane";
import { REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "./coordinator-type-names";
import { flock, LOCK_EX, LOCK_NB } from "./file-lock";
import {
  buildHooksBlock,
  buildLayeredPermissions,
  buildStatusLine,
  COORDINATOR_INTERCEPT_MATCHER,
  resolveUserStatusLine,
} from "./settings-builder";

/**
 * Encode an absolute path into Claude's project-directory naming scheme:
 * replace both `/` and `.` with `-`. Inlined here (rather than importing from
 * auto-compact) because both modules need the same encoding without a
 * cross-domain dependency.
 */
function encodeClaudeProjectPath(p: string): string {
  return p.replace(/[/.]/g, "-");
}

export const IB_COORDINATOR_SESSION = "ib-coordinator";

/**
 * Default session name passed with `--remote-control` when `system-coordinator.md`
 * sets `remoteControl: true` — the name the session is listed under in
 * claude.ai/code and the Claude mobile app. Used when coordinator.remoteControlName is empty. It is
 * shell-quoted on the launch line, which bash interprets in the tmux pane.
 */
export const COORDINATOR_REMOTE_CONTROL_NAME = "itsybitsy coordinator";

/** Spawn context for coordinator operations — injectable for testing. */
export const coordinatorSpawnCtx = new SpawnContext();

/** Sleep function — injectable for testing. */
let sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));

export function setCoordinatorSleepFn(fn: (ms: number) => Promise<void>): void {
  sleepFn = fn;
}

export function resetCoordinatorSleepFn(): void {
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms));
}

/** Override the itsybitsy home directory for testing. */
let overrideHome: string | undefined;

export function setCoordinatorHome(path: string): void {
  overrideHome = path;
}

export function resetCoordinatorHome(): void {
  overrideHome = undefined;
}

function itsybitsyHome(): string {
  return overrideHome ?? join(userHome(), ".itsybitsy");
}

/**
 * Public accessor for the system coordinator's home directory (`~/.itsybitsy/`).
 * Used with verified pane ancestry when attributing system coordinator actions.
 * Honors the test override set via `setCoordinatorHome`.
 */
export function getCoordinatorHome(): string {
  return itsybitsyHome();
}

/**
 * The system coordinator's Claude settings file,
 * `~/.itsybitsy/.claude/settings.local.json`. Written at every launch by
 * `writeCoordinatorFiles()` and left alone while the session is alive, so it
 * records how the LAST launch was configured. It is also left in place when
 * the coordinator stops (`x`, an external `tmux kill-session`), so it says
 * nothing about whether a coordinator is running now. The `ib watch` Remote
 * Control light reads it and combines it with the coordinator's watcher state
 * (src/remote-control-light.ts). Honors the test override set via
 * `setCoordinatorHome`.
 */
export function systemCoordinatorSettingsPath(): string {
  return join(itsybitsyHome(), ".claude", "settings.local.json");
}

function refsPath(): string {
  return join(itsybitsyHome(), "coordinator.refs");
}

function clearedMarkerPath(): string {
  return join(itsybitsyHome(), "coordinator-session.cleared");
}

/** Read and deleted by the @system SessionStart hook (src/hooks/session-start.ts). */
function bounceMarkerPath(): string {
  return join(itsybitsyHome(), "coordinator-bounce.json");
}

function coordinatorTranscriptDir(): string {
  const home = userHome();
  return join(home, ".claude", "projects", encodeClaudeProjectPath(itsybitsyHome()));
}

/**
 * Cleared-marker timestamp (ms epoch). Transcripts with mtime <= this value
 * are ignored when resuming — that's how `x` says "everything before now
 * is dead." Returns 0 when no marker exists.
 */
async function readClearedMarker(): Promise<number> {
  try {
    const file = Bun.file(clearedMarkerPath());
    if (!(await file.exists())) return 0;
    const raw = (await file.text()).trim();
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Marker every headless task-summarizer transcript begins with. `ib new-agent`
 * spawns a `claude -p` summarizer (see `src/generate-summary.ts`) that — when
 * driven by the system coordinator — writes its transcript into the
 * coordinator's own `~/.claude/projects/<encoded>/` dir. Those stubs start with
 * a `{"type":"queue-operation"...}` record, NOT a real coordinator session, and
 * used to get picked as the newest transcript to resume (a 15s dead-resume +
 * coordinator amnesia — see project_watch_slow_startup_coordinator_resume).
 */
const QUEUE_OPERATION_PREFIX = '{"type":"queue-operation"';

/**
 * Scan the coordinator transcript dir and return one entry per `*.jsonl` file
 * whose basename parses as a valid session id. Each entry is
 * `{ id, mtimeMs, isStub }`, where `isStub` flags a headless summarizer stub
 * (first bytes match {@link QUEUE_OPERATION_PREFIX}) — classified by reading
 * only a small 256-byte prefix, never the whole transcript.
 *
 * Returns `[]` when the dir is missing, unreadable, or contains no valid-id
 * transcripts. Per-file `stat` OR prefix-read failures are silently skipped so
 * a single unreadable file doesn't poison the whole scan.
 *
 * Two callers share this:
 *   - `writeClearedMarker` reduces the entries to the max mtime so it can
 *     stamp the cleared marker past any post-kill flush (stub or not).
 *   - `findLatestCoordinatorTranscriptId` filters by `mtimeMs > clearedAt`,
 *     drops stubs, sorts desc, and returns the newest non-cleared id.
 */
async function scanCoordinatorTranscripts(): Promise<{ id: string; mtimeMs: number; isStub: boolean }[]> {
  const dir = coordinatorTranscriptDir();
  try {
    const { readdir, stat } = await import("fs/promises");
    const names = await readdir(dir);
    const entries: { id: string; mtimeMs: number; isStub: boolean }[] = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (!isValidSessionId(id)) continue;
      const full = join(dir, name);
      try {
        const s = await stat(full);
        // Read only the first 256 bytes to classify — a stat failure OR a
        // prefix-read failure skips this file (same as the pre-existing
        // stat-failure handling), never the whole scan.
        const prefix = await Bun.file(full).slice(0, 256).text();
        const isStub = prefix.trimStart().startsWith(QUEUE_OPERATION_PREFIX);
        entries.push({ id, mtimeMs: s.mtimeMs, isStub });
      } catch { /* skip */ }
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Write the cleared-marker so subsequent resumes ignore prior transcripts.
 *
 * Subtle: `tmux kill-session` returns as soon as tmux destroys the pane, but
 * the SIGHUP cascade gives Claude ~500–700ms to flush a final batch of lines
 * to its transcript JSONL. If we stamped the marker with `Date.now()`
 * immediately, that post-kill flush would write a transcript whose `mtimeMs`
 * is *later* than the marker — and `findLatestCoordinatorTranscriptId` would
 * happily resume it on the next launch (the exact race that broke /restart
 * and /respawn).
 *
 * Fix: sleep ~1s to let the flush complete, then set the marker to
 * `max(now, newestTranscriptMtime + 1)` so any straggler is guaranteed to be
 * <= the marker and therefore filtered out on resume.
 */
async function writeClearedMarker(generation = launchGeneration): Promise<void> {
  await deleteClaudeContext(getCoordinatorHome()).catch(() => {});
  await deleteCoordinatorAutopromptState(getCoordinatorHome()).catch(() => {});
  await sleepFn(1000);
  const entries = await scanCoordinatorTranscripts();
  const newestMtime = entries.reduce((max, e) => Math.max(max, e.mtimeMs), 0);
  const stamp = Math.max(Date.now(), newestMtime + 1);
  if (generation !== launchGeneration) return;
  const path = clearedMarkerPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, String(stamp) + "\n");
}

/** Result of the coordinator resume scan — the chosen id plus counts for logging. */
interface CoordinatorResumeScan {
  /** Newest non-cleared, non-stub transcript id, or null when there is none. */
  id: string | null;
  /** Number of non-stub candidates the id was chosen from (post cleared-marker). */
  candidateCount: number;
  /** Number of headless-summarizer stubs filtered out (post cleared-marker). */
  stubCount: number;
}

/**
 * Returns the session id of the newest non-cleared, non-stub transcript (or
 * null), along with the candidate/stub counts for logging. Headless
 * task-summarizer stubs (see {@link scanCoordinatorTranscripts}) are excluded
 * so `claude --resume` never targets a `claude -p` summarizer transcript.
 *
 * Picking the newest each time (rather than persisting an id) sidesteps
 * Claude's mid-conversation session-id rotation.
 */
async function findLatestCoordinatorTranscriptId(): Promise<CoordinatorResumeScan> {
  const clearedAt = await readClearedMarker();
  const live = (await scanCoordinatorTranscripts())
    .filter((e) => e.mtimeMs > clearedAt);
  const candidates = live
    .filter((e) => !e.isStub)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    id: candidates.length > 0 ? candidates[0]!.id : null,
    candidateCount: candidates.length,
    stubCount: live.length - candidates.length,
  };
}

/**
 * Read the coordinator session id recorded by the SessionStart hook in
 * `~/.itsybitsy/coordinator-session.json` (shape: `{ session_id, captured_at }`).
 * Returns null when the file is missing, malformed, or holds an invalid id.
 *
 * Used to identify the conversation for Telegram commands and cross-check
 * the transcript-scan resume choice.
 */
function readRecordedCoordinatorSession(home = itsybitsyHome()): { sessionId: string; capturedAt: number } | null {
  const record = readCoordinatorRecord(join(home, "coordinator-session.json"));
  const id = record?.session_id;
  if (typeof id !== "string" || !isValidSessionId(id)) return null;
  return { sessionId: id, capturedAt: readConversationTimestamp(record?.captured_at) };
}

/**
 * Hardcoded allow floor for the system coordinator: ib commands and
 * ToolSearch. The `_all.md` / `system-coordinator.md` layers add more (the
 * shipped system-coordinator.md adds the ScheduleWakeup/Cron check-in tools); see
 * buildSystemCoordinatorSettings.
 */
const SYSTEM_COORDINATOR_ALLOW = ["Bash(ib:*)", "ToolSearch"];

/**
 * Hardcoded deny list for the system coordinator.
 * Blocks all file access, web access, and agent spawning tools.
 * Note: unqualified "Bash" is NOT denied here — Claude Code's permission
 * resolution removes the entire Bash tool when "Bash" appears in deny,
 * which prevents the qualified "Bash(ib:*)" allow from working. Instead,
 * only Bash(ib:*) is in the allow list, so non-ib commands require manual
 * approval (which effectively blocks them in the unattended tmux session).
 */
const SYSTEM_COORDINATOR_DENY = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "TaskCreate",
  "TaskOutput",
  "Agent",
  "KillShell",
  "EnterPlanMode",
  "ExitPlanMode",
];

/**
 * Build the settings.local.json content for the system coordinator.
 *
 * Layer merge: the hardcoded SYSTEM_COORDINATOR_ALLOW/DENY constants are the
 * floor. The `_all.md` and `system-coordinator.md` agent-type layer files
 * contribute additional allow/deny entries via their frontmatter; any allow
 * entry that appears in SYSTEM_COORDINATOR_DENY is silently dropped so a layer
 * can never override the hardcoded denies. Deny lists are unioned. The result
 * is deduplicated via Set.
 *
 * Per-repo coordinator permissions live in
 * ~/.itsybitsy/agent-types/repo-coordinator.md and are not read here.
 */
export async function buildSystemCoordinatorSettings(): Promise<{
  permissions: { allow: string[]; deny: string[] };
}> {
  const permissions = await buildLayeredPermissions({
    hardcodedAllow: SYSTEM_COORDINATOR_ALLOW,
    hardcodedDeny: SYSTEM_COORDINATOR_DENY,
    layerNames: ["_all", SYSTEM_COORDINATOR_TYPE],
  });
  return { permissions };
}

export { sanitizeTmuxInput };

/** Check if the ib-coordinator tmux session exists. */
async function tmuxSessionExists(): Promise<boolean> {
  const { exitCode } = await coordinatorSpawnCtx.run([
    "tmux", "has-session", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION),
  ]);
  return exitCode === 0;
}

// ---------------------------------------------------------------------------
// Continuous permission-prompt auto-accept for the system coordinator.
//
// Every NORMAL agent gets its startup permission prompts (workspace trust,
// external CLAUDE.md imports, new MCP servers) dismissed continuously by its
// per-agent watchdog (see src/watchdog.ts ~1673). The system coordinator has
// NO per-agent watchdog, so before this it got nothing — a startup trust/MCP
// modal would sit unanswered and the coordinator would wedge until a manual
// restart. The helpers below mirror the watchdog's gating EXACTLY and run on
// both the launch poll (waitForCoordinatorReady) and the periodic state poll
// (pollSystemCoordinator, called from the watcher's getCoordinatorInfo).
// ---------------------------------------------------------------------------

/**
 * True when the pane shows ANY "Enter to confirm" permission prompt. Broad on
 * purpose — used only for DIAGNOSTIC logging (co-presence with the ready
 * marker, and the periodic-poll condition log), never to decide an auto-accept.
 * The auto-accept decision uses the far narrower {@link isCoordinatorAutoAcceptablePrompt}.
 */
export function isPermissionPrompt(output: string): boolean {
  return /enter to confirm/i.test(output);
}

/**
 * The tmux key sequence that ACCEPTS a Claude Code startup permission prompt,
 * plus which prompt was recognised. Shared by the coordinator auto-accept, the
 * per-agent watchdog, and the resume / new-agent trust helpers so all four
 * apply the SAME binary-confirmed sequences.
 */
export interface ClaudeStartupPromptAccept {
  /** Which prompt was recognised. `legacy` = the pre-2.1.259 layout, where the
   *  accept option is already the default and a bare Enter accepts. */
  kind: "trust" | "external-import" | "mcp-single" | "mcp-multi" | "legacy";
  /** tmux key names to send, in order, to accept — e.g. ["Down","Enter"]. */
  keys: string[];
}

/**
 * Upper bound on the "N new MCP servers" checklist navigation. A realistic N is
 * a handful; a wildly larger parsed value is treated as unrecognised (returns
 * null) rather than injecting an absurd run of Down keys.
 */
const MAX_MCP_MULTI_OPTIONS = 25;

/**
 * Classify a captured Claude Code pane and return the exact tmux key sequence
 * that ACCEPTS the startup permission prompt shown (workspace trust, external
 * CLAUDE.md imports, or new MCP server(s)), or null when the pane shows no such
 * auto-acceptable startup prompt.
 *
 * Every sequence is binary-confirmed against Claude Code 2.1.259's bundled UI:
 *
 *  - Workspace trust and external-import both render the shared confirmation
 *    component with `cancelFirst:true` + `focus:"cancel"`, which builds options
 *    as `[cancel, confirm]` and puts the cursor on the cancel option. A bare
 *    Enter therefore picks the CANCEL action — for trust that is "No, exit",
 *    which QUITS Claude. `Down,Enter` moves to and selects the confirm action.
 *  - The single new-MCP prompt is a select of `[Use this MCP server=yes, Use
 *    this and all future...=yes_all, Continue without...=no]` with
 *    `defaultFocusValue:"no"` (the LAST option). `Up,Up,Enter` selects only the
 *    first option ("yes" — enable just this server).
 *  - The multi new-MCP prompt is a checklist of N preselected servers plus a
 *    separate "Enable selected" submit button; initial focus is the first
 *    option and Down from the last option moves focus onto the submit button, so
 *    N Downs then Enter submits with every server still selected.
 *
 * The NEW layouts are matched by their distinctive visible strings BEFORE the
 * legacy fallback, so a 2.1.259 prompt never falls through to a bare Enter. A
 * generic tool / Bash permission prompt matches none of these and returns null
 * — it must never be auto-accepted (permission-escalation vector). Detection
 * fails SAFE: if a trust prompt is present but not fully recognised, the result
 * is null (send nothing and retry) rather than a bare Enter that would exit.
 *
 * NOTE: the agy trust card also shows "Yes, I trust this folder" / "No, exit"
 * but its guide reads "enter Confirm" (no "to"), so requiring the literal
 * "Enter to confirm" excludes it here — agy trust is handled on its own path.
 */
export function classifyClaudeStartupPrompt(output: string): ClaudeStartupPromptAccept | null {
  // NEW single-MCP: the exact header AND both distinctive option labels, so
  // ordinary assistant text quoting one label cannot trigger navigation. Focus
  // defaults to the last option ("no"); Up,Up,Enter selects the first ("yes").
  if (
    /New MCP server found in this project/i.test(output) &&
    /Use this MCP server/.test(output) &&
    /Continue without using this MCP server/.test(output)
  ) {
    return { kind: "mcp-single", keys: ["Up", "Up", "Enter"] };
  }

  // NEW multi-MCP: "N new MCP servers found" + an "Enable selected" submit.
  const multi = output.match(/(\d+)\s+new MCP servers?\s+found/i);
  if (multi && /Enable selected/.test(output)) {
    const n = parseInt(multi[1]!, 10);
    if (Number.isFinite(n) && n > 0 && n <= MAX_MCP_MULTI_OPTIONS) {
      return { kind: "mcp-multi", keys: [...Array<string>(n).fill("Down"), "Enter"] };
    }
  }

  // NEW workspace trust: both new choices AND the "Enter to confirm" guide (per
  // spec — the co-presence the agy card, whose guide reads "enter Confirm",
  // cannot satisfy).
  if (
    /Yes, I trust this folder/.test(output) &&
    /No, exit/.test(output) &&
    /enter to confirm/i.test(output)
  ) {
    return { kind: "trust", keys: ["Down", "Enter"] };
  }

  // NEW external CLAUDE.md imports: the exact title AND both distinctive Yes/No
  // labels of the same cancelFirst + focus:"cancel" component, so prose quoting
  // one label alone cannot trigger navigation.
  if (
    /Allow external CLAUDE\.md file imports/i.test(output) &&
    /Yes, allow external imports/.test(output) &&
    /No, disable external imports/.test(output)
  ) {
    return { kind: "external-import", keys: ["Down", "Enter"] };
  }

  // LEGACY (pre-2.1.259): the accept option was the default, so a bare Enter
  // accepts. Gated on "Enter to confirm" co-present with an EXPLICIT trust /
  // import / MCP marker (the old trust format is specifically "Do you trust the
  // files in this folder", not any prose containing "trust"); a generic tool or
  // Bash permission prompt matches none of these → null (never auto-accepted).
  if (/enter to confirm/i.test(output)) {
    if (
      /Do you trust the files in this folder/i.test(output) ||
      /Allow external CLAUDE\.md file imports/i.test(output) ||
      /New MCP server found/i.test(output) ||
      /\d+ new MCP servers? found/i.test(output)
    ) {
      return { kind: "legacy", keys: ["Enter"] };
    }
  }

  return null;
}

/**
 * True ONLY for the permission prompts that are safe to auto-accept for the
 * coordinator — trust, the external CLAUDE.md-import prompt, or a new-MCP-server
 * prompt (single or the multi "N new MCP servers found" variant), in either the
 * 2.1.259 or the legacy layout. Delegates to {@link classifyClaudeStartupPrompt}
 * so the coordinator uses the SAME detection as the watchdog and the resume /
 * new-agent trust helpers.
 *
 * Deliberately NARROW: a generic tool-permission or Bash prompt must NOT match.
 * Auto-accepting those would be a permission-escalation vector — and the
 * coordinator denies every file/web/spawn tool anyway (SYSTEM_COORDINATOR_DENY),
 * so a generic prompt should stay unanswered (it is effectively blocked in the
 * unattended tmux session) rather than be blindly confirmed.
 *
 * The caller checks the active CLI before applying Claude startup handling.
 */
export function isCoordinatorAutoAcceptablePrompt(output: string): boolean {
  return classifyClaudeStartupPrompt(output) !== null;
}

/** Capture the CURRENT VISIBLE pane of the coordinator session (`-S 0 -E -`,
 *  no history) for the authoritative pre-send re-check. A dismissed prompt that
 *  scrolled into the history buffer must NOT be re-detected as live, so this
 *  deliberately excludes scrollback — unlike the history-window capture the
 *  poll/ready detectors use. Routed through the tmux-poller spawn context so the
 *  coordinator tests inject it via the same `tmuxSpawnCtx`. */
async function captureCoordinatorVisiblePane(provider?: CoordinatorTmux): Promise<string | null> {
  if (provider) return captureBoundClaudePane(provider, 0);
  try {
    const { stdout, exitCode } = await tmuxCaptureCtx.run([
      "tmux", "capture-pane", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION),
      "-p", "-J", "-S", "0", "-E", "-",
    ]);
    return exitCode === 0 ? stdout : null;
  } catch {
    return null;
  }
}

/** Send a key sequence to the ib-coordinator tmux session to accept a dialog.
 *  The whole sequence goes out in ONE `send-keys` call (e.g. `Down Enter`) so the
 *  keys arrive in order with no other write interleaved between them. Note this
 *  does NOT guarantee every key lands on the same side of Claude's ~150ms
 *  input-refusal window — tmux still delivers distinct key events — but the
 *  authoritative visible-pane re-check just before the send, plus the caller's
 *  >=500ms poll interval before the next attempt, provide the settling. Arrow
 *  keys are unambiguous CSI sequences, so (unlike the bare-ESC compact cancel)
 *  they are not coalesced when sent together.
 *  Routed through coordinatorSpawnCtx — the coordinator's established tmux-send
 *  mechanism (the direct analogue of the watchdog's private sendTmuxEnter),
 *  which every other tmux write in this module already uses and which the
 *  coordinator tests inject via coordinatorSpawnCtx.set(). */
async function sendCoordinatorKeys(keys: string[], provider?: CoordinatorTmux): Promise<boolean> {
  if (provider) {
    const result = await runBoundCoordinatorTmux(provider, [
      "if-shell", "-F", "-t", provider.paneId, originalCoordinatorPaneCondition(provider, ["#{==:#{pane_in_mode},0}"]),
      `send-keys -t ${provider.paneId} ${keys.join(" ")} ; display-message -p ib-input-sent`,
    ]);
    return result.code === 0 && result.text.trim() === "ib-input-sent";
  }
  const { exitCode } = await coordinatorSpawnCtx.run([
    "tmux", "send-keys", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION), ...keys,
  ]);
  return exitCode === 0;
}

/**
 * If the coordinator pane shows an auto-acceptable permission prompt (trust /
 * external CLAUDE.md import / new MCP server — see
 * {@link classifyClaudeStartupPrompt}), send the prompt-specific accept sequence
 * to dismiss it. Returns true when a sequence was sent, false otherwise.
 *
 * STALE-SCROLLBACK / INTERLEAVED-DRAIN GUARD: the `output` passed in was
 * captured OUTSIDE the delivery lock; between that capture and acquiring the
 * lock a cross-process `ib send @system` drain could deliver a message and
 * change the pane. A bare Enter tolerated that, but a navigation sequence
 * (Down/Up before Enter) fired against a changed pane could mis-navigate. So we
 * RE-CAPTURE and RE-CLASSIFY under the lock and send the FRESH sequence — if the
 * prompt is gone or has changed, we send nothing (or the newly-correct keys).
 *
 * CONCURRENCY — why a bare Enter here is safe: the system coordinator has no
 * in-process watchdog, so the watchdog's in-process runSessionExclusive mutex
 * does NOT apply. Coordinator tmux writes are instead serialized CROSS-PROCESS
 * by the outbox DELIVERY LOCK (`.outbox.lock` in the coordinator home — see
 * src/outbox.ts and sendToSystemCoordinator in src/index.ts): every coordinator
 * send (CLI `ib send @system`, watchdog `@system` notifications, the dashboard
 * send dialog) drains inline under that file lock. This auto-accept runs in the
 * `ib watch` process while a drain runs in a DIFFERENT `ib` process, so an
 * in-process mutex could never serialize them — we hold the SAME cross-process
 * file lock around the Enter. A drain in flight blocks us until it finishes, and
 * a drain that wants to start blocks until we release — the identical both-
 * directions guarantee the watchdog gets from runSessionExclusive, but at the
 * process boundary that actually separates these two writers. `steal: true`
 * matches the inline-drain fallback so a crashed lock holder can't wedge us.
 *
 * If the lock CANNOT be acquired (5s timeout — reachable when a real
 * `ib send @system` drain legitimately holds it, since deliverMessage sleeps
 * ~3s per message), we do NOT send the Enter: firing it unlocked would race the
 * drain's chunked send-keys and risk a half-typed message landing in the
 * coordinator, exactly the interleave the lock exists to prevent. We skip and
 * return false — both callers (the 2s watcher refresh and the 500ms ready-poll)
 * retry, so a dropped tick is harmless and the prompt is re-attempted next tick.
 */
export async function autoAcceptCoordinatorPrompt(output: string, provider?: CoordinatorTmux): Promise<boolean> {
  const initial = classifyClaudeStartupPrompt(output);
  if (!initial) return false;
  logToWatchLog(`[coordinator] permission prompt detected (${initial.kind}) — will accept under the delivery lock`);
  const home = getCoordinatorHome();
  const { acquireOutboxLock, releaseOutboxLock } = await import("./outbox");
  const lock = await acquireOutboxLock(home, { steal: true });
  if (!lock) {
    // A drain (or another accepter) holds the session-delivery lock. Skip the
    // send rather than interleave it — the next poll tick retries.
    logToWatchLog("[coordinator] permission prompt: could not acquire delivery lock — skipping accept (will retry next poll)");
    return false;
  }
  try {
    // Re-capture the CURRENT VISIBLE pane under the lock so the navigation keys
    // match the TRUE live pane — not the pre-lock snapshot a concurrent drain may
    // have superseded, and not a prompt that has since scrolled into history.
    const fresh = await captureCoordinatorVisiblePane(provider);
    const decision = fresh === null ? null : classifyClaudeStartupPrompt(fresh);
    if (!decision) {
      logToWatchLog("[coordinator] permission prompt not present in the live pane before accept (stale capture) — sending nothing");
      return false;
    }
    logToWatchLog(`[coordinator] accepting ${decision.kind} prompt — sending [${decision.keys.join(" ")}]`);
    return await sendCoordinatorKeys(decision.keys, provider);
  } finally {
    await releaseOutboxLock(lock);
  }
}

// Edge-triggered logging state for the periodic pane-condition log. The watcher
// refresh runs every ~2s; a persistent api-error / safeguard banner would flood the
// watch log if logged level-triggered, so each condition is logged only on its
// false→true transition and re-armed when it clears (or the session stops).
let coordPromptConditionLogged = false;
let coordSafeguardConditionLogged = false;
let coordApiErrorConditionLogged = false;
let coordAutopromptInFlight: Promise<void> | null = null;

/** Reset the edge-triggered pane-condition log flags. Exported for tests so each
 *  case starts from a known (re-armed) state. */
export function resetCoordinatorPollLogState(): void {
  coordPromptConditionLogged = false;
  coordSafeguardConditionLogged = false;
  coordApiErrorConditionLogged = false;
}

/** Await any in-flight asynchronous system-coordinator autoprompt check (for tests). */
export async function flushCoordinatorAutoprompt(): Promise<void> {
  if (coordAutopromptInFlight) {
    await coordAutopromptInFlight;
  }
}

/** Injectable sender for system-coordinator autoprompts (routes through the coordinator outbox). */
export const coordinatorAutopromptSendCtx = new InjectionContext<
  (message: string, meta?: AutopromptDeliveryMeta) => Promise<{ ok: boolean; stderr: string }>
>(async (message, meta) => {
  const { sendToSystemCoordinator } = await import("./index");
  const { WATCHDOG_SENTINEL } = await import("./watchdog");
  return sendToSystemCoordinator(message, {
    fromAgent: WATCHDOG_SENTINEL,
    autoprompt: meta ?? {},
  });
});

/**
 * Injectable drainer for any pending @system outbox records (e.g. a
 * coordinator autoprompt whose inline drain failed transiently). Runs off the
 * dashboard refresh critical path when the coordinator pane is ready.
 */
export const coordinatorOutboxDrainCtx = new InjectionContext<(coordinatorHome: string) => Promise<void>>(
  async (coordinatorHome) => {
    const { readOutbox } = await import("./outbox");
    const pending = await readOutbox(coordinatorHome);
    if (pending.length === 0) return;
    const { drainOutbox } = await import("./ib-commands");
    const { buildSystemCoordinatorAgent } = await import("./index");
    const agent = buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION, coordinatorHome);
    agent.meta.model = await getActiveSystemCoordinatorModel();
    await drainOutbox(agent, coordinatorHome, {
      recheckQueue: true,
    });
  },
);

/**
 * True when a captured Claude pane (used for both @system and per-agent
 * Claude delivery checks) is ready to accept an autonomous prompt: no active
 * /login, startup, or permission dialog, no unsent user draft in the
 * composer, no API error/safeguard/terms banner, not compacting/rate-limited,
 * and a live Claude composer or active turn is confirmed.
 */
export function isCoordinatorReadyForAutoprompt(output: string): boolean {
  if (isCompacting(output) || isRateLimited(output)) return false;
  if (isApiError(output, "claude") || isApiSafeguard(output) || isApiTerms(output)) return false;
  if (claudeLoginCodePrompt(output)) return false;
  const lines = stripTrailingBlanks(stripAnsi(output).split("\n"));
  if (lines.length === 0) return false;
  const recentTail = lines.slice(-15).join("\n");
  if (isPermissionPrompt(recentTail)) return false;
  if (classifyClaudeStartupPrompt(recentTail) !== null) return false;
  if (hasClaudeDraft(output)) return false;
  const parsed = parseState(output);
  if (parsed.state === "running" || parsed.state === "waiting") return true;
  return hasReadyClaudeComposer(lines);
}

/**
 * Edge-triggered diagnostic logging of notable coordinator-pane conditions on
 * the periodic state poll: a permission prompt, a Fable-style model-safeguard
 * rejection, and a (recovery-eligible) api-error. Reuses the shared detectors
 * (`isApiError`, `isApiSafeguard` from src/agents.ts). Logs each only when it
 * first appears and re-arms when it clears, so a banner that persists for many
 * ticks logs once, not every 2s.
 */
function logCoordinatorPaneConditions(output: string): void {
  const prompt = isPermissionPrompt(output);
  if (prompt && !coordPromptConditionLogged) {
    logToWatchLog("[coordinator] pane shows a permission prompt ('Enter to confirm')");
  }
  coordPromptConditionLogged = prompt;

  const safeguard = isApiSafeguard(output);
  if (safeguard && !coordSafeguardConditionLogged) {
    logToWatchLog("[coordinator] pane shows a model-safeguard rejection (api_safeguard)");
  }
  coordSafeguardConditionLogged = safeguard;

  const apiError = isApiError(output, "claude");
  if (apiError && !coordApiErrorConditionLogged) {
    logToWatchLog("[coordinator] pane shows an API error (api_error)");
  }
  coordApiErrorConditionLogged = apiError;
}

/**
 * Poll the ib-coordinator tmux session until its UI is ready. Codex backends
 * use the launch-bound composer check. Claude uses the shared startup markers
 * or an idle composer box in the pane tail.
 * Mirrors the readiness pattern used by autoAcceptWorkspaceTrustForNewAgent in
 * ib-commands.ts: capture the pane every 500ms and look for any of the shared
 * startup markers (`STARTUP_MARKERS` in src/parse-state.ts — the plain Claude
 * logo line, the boxed logo line, the injected `[USER TASK]` marker, or
 * `[AGENT CONTEXT]`). A resumed session can show its composer without any of
 * these markers. Recognize that prompt so the launch still registers the pane
 * for peer capture.
 *
 * Returns true once readiness is detected, false if the poll exhausts
 * its attempt budget (30 × 500ms ≈ 15s). On exhaustion a single diagnostic
 * line is written to watch.log with the tail of the final captured pane, so we
 * can tell whether the marker set is still too narrow, AND the FULL raw pane is
 * dumped to a timestamped file under the itsybitsy home so a blank/wedged
 * resume is fully diagnosable, not just its 5-line tail.
 *
 * On every poll the pane is also run through {@link autoAcceptCoordinatorPrompt}
 * so a startup trust/import/MCP prompt is cleared DURING launch — the boxed
 * logo marker often renders in the SAME frame as the prompt, and returning
 * "ready" while that modal is still up would leave the coordinator wedged.
 */
export async function waitForCoordinatorReady(generation = launchGeneration, provider?: CoordinatorTmux): Promise<boolean> {
  if (hasSystemCodexLaunchRecord(itsybitsyHome())) return waitForSystemCodexReady(generation);
  const POLL_INTERVAL_MS = 500;
  const maxAttempts = 30;
  let lastOutput: string | null = null;
  for (let i = 0; i < maxAttempts; i++) {
    await sleepFn(POLL_INTERVAL_MS);
    if (generation !== launchGeneration) return false;
    const output = provider ? await captureBoundClaudePane(provider, 200) : await captureTmuxOutput(IB_COORDINATOR_SESSION, 200);
    if (generation !== launchGeneration) return false;
    lastOutput = output;
    if (output === null) continue;
    if (STARTUP_MARKERS.some((m) => output.includes(m))) {
      // The boxed logo and a permission prompt commonly render in one frame.
      // Log the co-presence (so a "ready but wedged behind a prompt" launch is
      // diagnosable) and clear the co-present prompt before returning ready.
      if (isPermissionPrompt(output)) {
        logToWatchLog("[coordinator] ready marker found WITH a co-present permission prompt ('Enter to confirm') in the same pane");
        await autoAcceptCoordinatorPrompt(output, provider);
      }
      return generation === launchGeneration;
    }
    const lines = stripTrailingBlanks(stripAnsi(output).split("\n"));
    if (hasReadyClaudeComposer(lines)) {
      const tail = lines.slice(-15).join("\n");
      if (!isPermissionPrompt(tail) && !classifyClaudeStartupPrompt(tail)) return true;
    }
    // A prompt that appears BEFORE the ready marker — dismiss it so launch can
    // proceed to the marker instead of wedging behind an unanswered modal.
    await autoAcceptCoordinatorPrompt(output, provider);
  }

  if (generation !== launchGeneration) return false;
  // Poll exhausted — record one diagnostic line so the failure leaves a trace.
  // Append the last 5 non-empty lines of the final capture: that tail is the
  // signal that tells us whether STARTUP_MARKERS is still too narrow.
  const budgetMs = maxAttempts * POLL_INTERVAL_MS;
  let tail: string;
  if (lastOutput === null) {
    tail = "(final capture returned null)";
  } else {
    tail = lastOutput
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-5)
      .join("\n");
  }
  logToWatchLog(`[coordinator] ready-poll exhausted after ${budgetMs}ms; pane tail:\n${tail}`);

  // Dump the FULL raw captured pane to a timestamped file so a blank-pane /
  // wedged-resume failure is diagnosable beyond the 5-line tail. Best-effort:
  // a write failure must not change the return value. Placed alongside the
  // watch log (dirname(getWatchLogPath()) === the itsybitsy home in production,
  // and the redirected temp dir under test) so it is never written to the real
  // ~/.itsybitsy while testing.
  if (lastOutput !== null) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dumpPath = join(dirname(getWatchLogPath()), `coordinator-ready-fail-${stamp}.log`);
      await Bun.write(dumpPath, lastOutput);
      logToWatchLog(`[coordinator] full pane dumped to ${dumpPath}`);
    } catch (err) {
      logToWatchLog(`[coordinator] failed to dump full pane: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return false;
}

/**
 * Ensure ~/.itsybitsy/ exists and is a git repo.
 * Creates directory, runs git init, writes .gitignore with '*'.
 */
async function ensureHomeRepo(): Promise<void> {
  const home = itsybitsyHome();
  const { mkdir } = await import("fs/promises");
  await mkdir(home, { recursive: true });

  // Check if already a git repo
  const { exitCode } = await coordinatorSpawnCtx.run([
    "git", "-C", home, "rev-parse", "--git-dir",
  ]);
  if (exitCode !== 0) {
    await coordinatorSpawnCtx.run(["git", "init", home]);
  }

  // Write .gitignore with '*' to prevent accidental commits
  const gitignorePath = join(home, ".gitignore");
  await Bun.write(gitignorePath, "*\n");
}

/**
 * Write settings.local.json to ~/.itsybitsy/.
 *
 * The settings file includes the four agent hooks (path-check, intercept-task,
 * permission-denied, session-start), all keyed to the `@system` sentinel agent
 * ID. The Stop hook only records the `waiting` turn state for `ib watch`; the
 * pane-derived states still come from `detectSystemCoordinatorState()`.
 *
 * `spinnerTipsEnabled: false` matches per-repo coordinators (see
 * `src/ib-commands.ts`, the `coordinatorMode` branch).
 *
 * `remoteControl` is `system-coordinator.md`'s `remoteControl` frontmatter
 * value, resolved by the caller (SPEC.md §15). `false` writes
 * `disableRemoteControl: true`, the settings key that reliably keeps Claude
 * Code Remote Control off. `true` omits the key so it cannot block the
 * `--remote-control` launch flag the caller adds; omitting it alone would not
 * turn Remote Control on, because auto-start without the flag depends on a
 * server-side gate.
 *
 * The system coordinator's prompt body is delivered via the SessionStart hook
 * (see `src/hooks/session-start.ts`'s `@system` branch), same as every other
 * agent type. No prompt file is written.
 */
async function writeCoordinatorFiles(remoteControl: boolean): Promise<void> {
  const home = itsybitsyHome();
  const { mkdir } = await import("fs/promises");

  // Write .claude/settings.local.json
  const settingsPath = systemCoordinatorSettingsPath();
  await mkdir(dirname(settingsPath), { recursive: true });
  const baseSettings = await buildSystemCoordinatorSettings();
  // The literal "@system" appears in the hook command strings on purpose: the
  // settings file is consumed by Claude Code (which invokes these as
  // command-line args), not by TS code that could read SYSTEM_AGENT_ID. Both
  // values must stay in sync — see `src/hooks/shared.ts` (SYSTEM_AGENT_ID),
  // `src/index.ts` (hook-check-path / hook-permission-denied entry points),
  // and `src/hooks/session-start.ts` (agentIdArg branch).
  const settings = {
    ...baseSettings,
    // Omitted only when system-coordinator.md turns Remote Control on.
    ...(remoteControl ? {} : { disableRemoteControl: true }),
    spinnerTipsEnabled: false,
    hooks: buildHooksBlock({
      agentId: "@system",
      // The Stop hook only records `waiting` (src/system-coordinator-state.ts);
      // the system coordinator is never nudged to finish.
      includeStop: true,
      interceptMatcher: COORDINATOR_INTERCEPT_MATCHER,
      sessionStartIncludesAgentId: true,
      // Telegram "typing..." indicator: fires on every user prompt and after
      // every tool use so the chat shows the coordinator is still working.
      // Re-arms ~5s of indicator visibility; decays naturally on idle (the Stop hook
      // only records the turn state and does not touch the indicator).
      includeTelegramTyping: true,
    }),
    // Records Claude plan usage for `ib watch`, then runs the user's statusline.
    statusLine: buildStatusLine("@system", await resolveUserStatusLine(home)),
  };
  await Bun.write(settingsPath, JSON.stringify(settings, null, 2) + "\n");
}

/**
 * - "existing": the tmux session was already alive — nothing was launched.
 * - "resumed": the selected CLI resumed its saved session and became ready.
 * - "fresh": a fresh session was launched.
 *
 * The prompt is never passed on the command line. On fresh AND resume, the
 * SessionStart hook delivers `system-coordinator.md`'s markdown body via
 * `additionalContext` (same path every other agent type uses).
 */
export type CoordinatorSpawnMode = "existing" | "resumed" | "fresh";
let lastSpawnMode: CoordinatorSpawnMode = "existing";
export function getLastCoordinatorSpawnMode(): CoordinatorSpawnMode {
  return lastSpawnMode;
}

// A launch can also come from a restart or Telegram. The dashboard's status
// tick delivers the warning once, after any local restart-success notice.
let coordinatorPaneWarning: string | null = null;
export function takeCoordinatorPaneWarning(): string | null {
  const warning = coordinatorPaneWarning;
  coordinatorPaneWarning = null;
  return warning;
}

let launchGeneration = 0;
let coordinatorBotNameUpdate: Promise<void> | null = null;
let paneRegistration: Promise<void> = Promise.resolve();
export function waitForCoordinatorPaneRegistration(): Promise<void> {
  return paneRegistration;
}

interface CoordinatorTmux {
  executable: string;
  socket: string;
  paneId: string;
  panePid?: number;
  model?: string;
}

const CODEX_PANE_LAUNCH = "@ib-system-codex-launch";
const CODEX_PANE_NATIVE = "@ib-system-codex-native";
const CODEX_PANE_SUBMITTED = "@ib-system-codex-submitted";
const CODEX_STARTUP_SHELL = [
  "/usr/bin/env", "-u", "BASH_ENV", "-u", "ENV",
  "/bin/bash", "--noprofile", "--norc", "-c",
  'IFS= read -r ib_startup_script && exec /bin/bash -i "$ib_startup_script"',
];
type SystemCodexModel = `codex:${string}` | `lmstudio:${string}`;

export interface SystemCodexPane extends CoordinatorTmux {
  model: SystemCodexModel;
  ibBinaryPath: string;
  launchId: string;
  panePid: number;
  startedAt: number;
  resumeId?: string;
}

export interface SystemCodexLaunch extends SystemCodexPane {
  nativePid: number;
  nativeStartedAt: number;
}

interface SystemCodexSession {
  model: SystemCodexModel;
  launchId: string;
  sessionId: string;
  hookReady: boolean;
  capturedAt: number;
}

function codexLaunchPath(home = itsybitsyHome()): string {
  return join(home, "coordinator-codex-launch.json");
}

function codexSessionPath(home = itsybitsyHome()): string {
  return join(home, "coordinator-codex-session.json");
}

function systemCommandClearPath(): string {
  return join(itsybitsyHome(), "coordinator-command-clear.json");
}

const SYSTEM_COMMAND_CLEAR_SETTLE_MS = 15_000;
const SYSTEM_PANE_CONVERSATION = "@ib-system-conversation";

// A SessionStart hook and an outbox drainer can run in different processes.
// Serialize publication with the final disk check and paste, including when
// the hook can save a new session but cannot update the pane option.
async function withSystemConversationLock<T>(home: string, run: () => Promise<T>): Promise<T> {
  const fd = openSync(join(home, ".coordinator-conversation.lock"), "a", 0o600);
  const deadline = performance.now() + 6000;
  try {
    while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (performance.now() >= deadline) throw new Error("System conversation is busy");
      await Bun.sleep(10);
    }
    return await run();
  } finally {
    closeSync(fd);
  }
}

/** A submitted clear invalidates queued commands even before SessionStart records the new conversation. */
export function isClearedSystemCommandTarget(target: string, enqueuedAtMs = Date.now()): boolean {
  const record = readCoordinatorRecord(systemCommandClearPath());
  return record?.target === target && (record.expiresAt === null ||
    (typeof record.expiresAt === "number" && enqueuedAtMs <= record.expiresAt));
}

export function recordClearedSystemCommandTarget(target: string): void {
  // Codex can wait until the first prompt to publish the new conversation.
  const expiresAt = target.startsWith("codex:") ? null : Date.now() + SYSTEM_COMMAND_CLEAR_SETTLE_MS;
  writeCoordinatorRecord(systemCommandClearPath(), { target, expiresAt });
}

export function observeSystemCodexPrompt(launch: SystemCodexLaunch, sessionId: string): void {
  const target = codexCommandTarget(launch, sessionId);
  const path = systemCommandClearPath();
  const record = readCoordinatorRecord(path);
  if (record?.target === target && record.expiresAt === null) {
    try {
      writeCoordinatorRecord(path, { target, expiresAt: Date.now() });
    } catch {
      // Preserve the restriction on slash commands if the marker is unwritable.
    }
  }
}

function writeCoordinatorRecord(path: string, record: object): void {
  writePrivateCoordinatorFile(path, JSON.stringify(record));
}

function writePrivateCoordinatorFile(path: string, text: string): void {
  const temp = `${path}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readCoordinatorRecord(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isSystemCodexModel(value: unknown): value is SystemCodexModel {
  return typeof value === "string" && /^(?:codex|lmstudio):.+$/.test(value) &&
    isValidModel(value) && !value.includes(",");
}

function readSystemCodexLaunch(home = itsybitsyHome()): SystemCodexPane | null {
  const record = readCoordinatorRecord(codexLaunchPath(home));
  if (!record) return null;
  const { model, ibBinaryPath, launchId, panePid, startedAt, resumeId, executable, socket, paneId } = record;
  if (!isSystemCodexModel(model) || typeof launchId !== "string" || !isValidSessionId(launchId) ||
      typeof ibBinaryPath !== "string" || !isAbsolute(ibBinaryPath) || !isCodexSafeBinaryPath(ibBinaryPath) ||
      typeof panePid !== "number" || !Number.isSafeInteger(panePid) || panePid <= 1 ||
      typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
      typeof executable !== "string" || !isAbsolute(executable) || typeof socket !== "string" || !isAbsolute(socket) ||
      typeof paneId !== "string" || !/^%\d+$/.test(paneId) ||
      (resumeId !== undefined && (typeof resumeId !== "string" || !isValidSessionId(resumeId)))) return null;
  return { model, ibBinaryPath, launchId, panePid, startedAt, resumeId, executable, socket, paneId };
}

function readSystemCodexSession(home = itsybitsyHome()): SystemCodexSession | null {
  const record = readCoordinatorRecord(codexSessionPath(home));
  if (!record) return null;
  const { model, launchId, sessionId, hookReady } = record;
  if (!isSystemCodexModel(model) || typeof launchId !== "string" || !isValidSessionId(launchId) ||
      typeof sessionId !== "string" || !isValidSessionId(sessionId) || typeof hookReady !== "boolean") return null;
  return { model, launchId, sessionId, hookReady, capturedAt: readConversationTimestamp(record.capturedAt) };
}

function readConversationTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

const CODEX_PANE_FORMAT = `#{session_name}\t#{pane_id}\t#{pane_dead}\t#{pane_pid}\t#{pane_current_command}\t#{${CODEX_PANE_LAUNCH}}\t#{${CODEX_PANE_NATIVE}}`;

// The packaged JavaScript launcher stays alive while its Codex child runs.
const SYSTEM_CODEX_PANE_COMMANDS = new Set(["codex", "node", "bun"]);

/** The enqueue probe permits a starting coordinator to accept messages. The
 * drain separately verifies the pane, process and composer before input. */
export function systemCoordinatorSessionProbeArgs(session: string): string[] {
  return [...systemCoordinatorTmuxClient(session), "has-session", "-t", tmuxSessionTarget(session)];
}

function systemCoordinatorTmuxClient(session: string): string[] {
  const launch = session === IB_COORDINATOR_SESSION ? readSystemCodexLaunch() : null;
  return launch ? [launch.executable, "-S", launch.socket] : ["tmux"];
}

function runBoundCoordinatorTmux(binding: CoordinatorTmux, args: string[], stdin?: string) {
  const runner = stdin === undefined ? coordinatorSpawnCtx.runner : (cmd: string[]) => {
    const proc = coordinatorSpawnCtx.runner(cmd, { stdout: "pipe", stderr: "pipe", stdin: "pipe" });
    void (async () => {
      if (!proc.stdin?.end) throw new Error("Could not open tmux stdin");
      await proc.stdin.write(stdin);
      await proc.stdin.end();
    })().catch(() => proc.kill?.("SIGKILL"));
    return proc;
  };
  return runCoordinatorCommand([binding.executable, "-S", binding.socket, "-u", ...args], 2000, runner);
}

/** A peer can enqueue while the bound pane is starting or busy. */
export async function isSystemCoordinatorDeliveryPaneLive(): Promise<boolean> {
  const launch = readSystemCodexLaunch();
  if (!launch) return !hasSystemCodexLaunchRecord(itsybitsyHome()) && await isDeliveryPaneLive(IB_COORDINATOR_SESSION);
  const result = await runBoundCoordinatorTmux(launch, ["display-message", "-p", "-t", launch.paneId, CODEX_PANE_FORMAT]);
  const [session, pane, dead, pid, , launchId] = result.text.trimEnd().split("\t");
  return result.code === 0 && session === IB_COORDINATOR_SESSION && pane === launch.paneId && dead === "0" &&
    pid === String(launch.panePid) && launchId === launch.launchId;
}

function originalCoordinatorPaneCondition(binding: CoordinatorTmux, checks: string[] = [], allowDead = false): string {
  return [
    `#{==:#{pane_id},${binding.paneId}}`,
    `#{==:#{session_name},${IB_COORDINATOR_SESSION}}`,
    ...(allowDead ? [] : ["#{==:#{pane_dead},0}"]),
    ...(binding.panePid === undefined ? [] : [`#{==:#{pane_pid},${binding.panePid}}`]),
    ...checks,
  ].reduce((left, right) => `#{&&:${left},${right}}`);
}

function registeredClaudePaneChecks(binding: CoordinatorTmux): string[] {
  const command = `#{${COORDINATOR_PANE_COMMAND}}`;
  return [
    `#{==:#{${COORDINATOR_PANE_ID}},${binding.paneId}}`,
    `#{!=:${command},}`,
    `#{==:#{pane_current_command},${command}}`,
  ];
}

function codexPaneCondition(launch: SystemCodexPane, checks: string[] = []): string {
  return originalCoordinatorPaneCondition(launch, [`#{==:#{${CODEX_PANE_LAUNCH}},${launch.launchId}}`, ...checks]);
}

function codexStartupPaneCondition(binding: CoordinatorTmux | SystemCodexPane): string {
  const checks = "launchId" in binding ? [`#{==:#{${CODEX_PANE_LAUNCH}},${binding.launchId}}`] : [];
  return originalCoordinatorPaneCondition(binding, checks, true);
}

async function captureBoundClaudePane(binding: CoordinatorTmux, lines: number | "beginning", registered = false): Promise<string | null> {
  const checks = registered ? registeredClaudePaneChecks(binding) : [];
  try {
    const result = await runBoundCoordinatorTmux(binding, [
      "if-shell", "-F", "-t", binding.paneId, originalCoordinatorPaneCondition(binding, checks),
      displayCaptureArgs(binding.paneId, lines).join(" "),
    ]);
    return result.code === 0 && result.text !== "" ? result.text : null;
  } catch {
    return null;
  }
}

async function verifySystemCodexPane(launch: SystemCodexPane, allowPin = true): Promise<SystemCodexLaunch | null> {
  try {
    const result = await runBoundCoordinatorTmux(launch, ["display-message", "-p", "-t", launch.paneId, CODEX_PANE_FORMAT]);
    const [session, pane, dead, pid, command, launchId, pinned] = result.text.trimEnd().split("\t");
    if (result.code !== 0 || session !== IB_COORDINATOR_SESSION || pane !== launch.paneId || dead !== "0" ||
        pid !== String(launch.panePid) || !SYSTEM_CODEX_PANE_COMMANDS.has(command ?? "") || launchId !== launch.launchId) return null;
    const { readSystemCodexNativeProcess } = await import("./peers/remote-start-caller");
    const native = await readSystemCodexNativeProcess(launch);
    if (!native) return null;
    const current = `${native.nativePid}:${native.nativeStartedAt}`;
    if (pinned) return current === pinned ? { ...launch, ...native } : null;
    if (!allowPin) return null;

    // SessionStart and the watcher may both observe the native process first.
    // Let tmux publish one identity for the life of this pane, then read back
    // the winner before granting either hook or delivery authority.
    const pin = await runBoundCoordinatorTmux(launch, [
      "if-shell", "-F", "-t", launch.paneId, codexPaneCondition(launch),
      `set-option -p -oq -t ${launch.paneId} ${CODEX_PANE_NATIVE} ${current} ; display-message -p -t ${launch.paneId} ${shellQuote(CODEX_PANE_FORMAT)}`,
    ]);
    const fields = pin.text.trimEnd().split("\t");
    return pin.code === 0 && fields[1] === launch.paneId && fields[5] === launch.launchId && fields[6] === current
      ? { ...launch, ...native } : null;
  } catch {
    return null;
  }
}

/** Read the launch binding shared by all watchers and verify it against its original pane. */
export async function getVerifiedSystemCodexLaunch(home = itsybitsyHome()): Promise<SystemCodexLaunch | null> {
  const launch = readSystemCodexLaunch(home);
  return launch && await verifySystemCodexPane(launch, !readySystemCodexSession(launch, home));
}

/** A stale or starting Codex pane must not borrow legacy Claude pane authority. */
export function hasSystemCodexLaunchRecord(home = localCoordinatorHome()): boolean {
  return existsSync(codexLaunchPath(home));
}

export function getLocalVerifiedSystemCodexLaunch(): Promise<SystemCodexLaunch | null> {
  return getVerifiedSystemCodexLaunch(localCoordinatorHome());
}

export async function recordSystemCodexSession(
  launch: SystemCodexLaunch,
  sessionId: string,
  home = itsybitsyHome(),
  source?: unknown,
): Promise<boolean> {
  if (!isValidSessionId(sessionId) || readSystemCodexLaunch(home)?.launchId !== launch.launchId) return false;
  return withSystemConversationLock(home, async () => {
    const saved = readSystemCodexSession(home);
    if (saved?.launchId !== launch.launchId && launch.resumeId && launch.resumeId !== sessionId && source !== "clear") return false;
    const hookReady = saved?.launchId === launch.launchId && saved.hookReady;
    const capturedAt = Math.max(Date.now(), (saved?.capturedAt ?? 0) + 1);
    const value = paneConversation(codexCommandTarget(launch, sessionId), capturedAt);
    await publishSystemPaneConversation(launch, codexPaneCondition(launch, [canPublishPaneConversation(value)]), value);
    if (readSystemCodexLaunch(home)?.launchId !== launch.launchId) return false;
    writeCoordinatorRecord(codexSessionPath(home), { model: launch.model, launchId: launch.launchId, sessionId, hookReady, capturedAt });
    return true;
  });
}

export function systemCodexStartupPrompt(launchId: string): string {
  return `ItsyBitsy system startup check ${launchId}. Do not use tools. Reply with only READY.`;
}

export function acknowledgeSystemCodexStartup(launch: SystemCodexLaunch, sessionId: string, home = itsybitsyHome()): boolean {
  const saved = readSystemCodexSession(home);
  if (readSystemCodexLaunch(home)?.launchId !== launch.launchId || !saved ||
      saved.launchId !== launch.launchId || saved.model !== launch.model || saved.sessionId !== sessionId) return false;
  writeCoordinatorRecord(codexSessionPath(home), { ...saved, hookReady: true });
  return true;
}

function readySystemCodexSession(launch: SystemCodexPane, home = itsybitsyHome()): SystemCodexSession | null {
  const saved = readSystemCodexSession(home);
  return saved?.hookReady && saved.launchId === launch.launchId && saved.model === launch.model ? saved : null;
}

export function isSystemCodexSession(launch: SystemCodexLaunch, sessionId: string, home = itsybitsyHome()): boolean {
  return readySystemCodexSession(launch, home)?.sessionId === sessionId;
}

/** The live backend is independent of the current agent-type frontmatter. */
export async function getActiveSystemCoordinatorCli(): Promise<AgentCli> {
  const launch = await getVerifiedSystemCodexLaunch();
  return launch?.model.startsWith("lmstudio:") ? "lmstudio" : launch ? "codex" : "claude";
}

export async function getActiveSystemCoordinatorModel(): Promise<string> {
  const codex = await getVerifiedSystemCodexLaunch();
  if (codex) return codex.model;
  const binding = readCoordinatorRecord(coordinatorTmuxPath());
  if (typeof binding?.model === "string" && binding.model.startsWith("claude:") &&
      isValidModel(binding.model) && await coordinatorSenderPanePid().catch(() => null)) return binding.model;
  return "claude:opus";
}

/** ID observed through the authenticated SessionStart of the live Codex session. */
export async function getActiveSystemCoordinatorSessionId(): Promise<string | null> {
  const launch = await getVerifiedSystemCodexLaunch();
  if (!launch) return null;
  return readySystemCodexSession(launch)?.sessionId ?? null;
}

async function captureVerifiedSystemCodexPane(launch: SystemCodexPane, { allowPin = false, lines = 50 }: {
  allowPin?: boolean;
  lines?: number | "beginning";
} = {}) {
  try {
    const marker = `ib-pane:#{${CODEX_PANE_SUBMITTED}}:#{pane_in_mode}:#{pane_input_off}`;
    const result = await runBoundCoordinatorTmux(launch, [
      "if-shell", "-F", "-t", launch.paneId, codexPaneCondition(launch),
      `display-message -p -t ${launch.paneId} ${shellQuote(marker)} ; ${displayCaptureArgs(launch.paneId, lines).join(" ")}`,
    ]);
    const header = /^ib-pane:([a-f0-9]*):([01]):([01])\n/.exec(result.text);
    if (!header) return null;
    const verified = result.code === 0 ? await verifySystemCodexPane(launch, allowPin) : null;
    if (!verified || readSystemCodexLaunch()?.launchId !== launch.launchId) return null;
    return { output: result.text.slice(header[0].length), launch: verified, submitted: header[1], acceptsInput: header[2] === "0" && header[3] === "0" };
  } catch {
    return null;
  }
}

/** Read the authenticated launch pane, including while Codex is busy. */
export async function captureSystemCodexCoordinator(lines: number | "beginning" = 50): Promise<{
  output: string; cli: "codex" | "lmstudio"; launchId: string; commandTarget: string;
} | null> {
  const launch = readSystemCodexLaunch();
  if (!launch || !readySystemCodexSession(launch)) return null;
  const pane = await captureVerifiedSystemCodexPane(launch, { lines });
  const session = readySystemCodexSession(launch);
  return pane && session ? {
    output: pane.output, cli: launch.model.startsWith("lmstudio:") ? "lmstudio" : "codex", launchId: launch.launchId,
    commandTarget: codexCommandTarget(launch, session.sessionId),
  } : null;
}

function codexCommandTarget(launch: SystemCodexPane, sessionId: string): string {
  return systemCommandTarget("codex", `${launch.launchId}:${sessionId}`);
}

function systemCommandTarget(cli: "claude" | "codex", identity: string): string {
  return `${cli}:${Bun.SHA256.hash(identity, "hex")}`;
}

function paneConversationCondition(target: string): string {
  return `#{==:#{${SYSTEM_PANE_CONVERSATION}},${target}}`;
}

async function publishSystemPaneConversation(binding: CoordinatorTmux, condition: string, target: string): Promise<boolean> {
  try {
    const result = await runBoundCoordinatorTmux(binding, [
      "if-shell", "-F", "-t", binding.paneId, condition,
      `set-option -p -t ${binding.paneId} ${SYSTEM_PANE_CONVERSATION} ${target} ; display-message -p ib-conversation-set`,
    ]);
    return result.code === 0 && result.text.trim() === "ib-conversation-set";
  } catch {
    return false;
  }
}

function readClaudeCommandPane(home = itsybitsyHome()): CoordinatorTmux | null {
  if (hasSystemCodexLaunchRecord(home)) return null;
  const record = readCoordinatorRecord(coordinatorTmuxPath(home));
  if (!record || typeof record.executable !== "string" || !isAbsolute(record.executable) ||
      typeof record.socket !== "string" || !isAbsolute(record.socket) ||
      typeof record.paneId !== "string" || !/^%\d+$/.test(record.paneId) ||
      typeof record.panePid !== "number" || !Number.isSafeInteger(record.panePid) || record.panePid <= 1) return null;
  return { executable: record.executable, socket: record.socket, paneId: record.paneId, panePid: record.panePid };
}

function claudeCommandTarget(binding: CoordinatorTmux, sessionId: string): string {
  return systemCommandTarget("claude", JSON.stringify({ ...binding, sessionId }));
}

function paneConversation(target: string, capturedAt: number): string {
  return `${String(capturedAt).padStart(16, "0")}:${target}`;
}

function canPublishPaneConversation(value: string): string {
  const generation = value.split(":", 1)[0];
  return `#{||:${paneConversationCondition(value)},#{<:#{${SYSTEM_PANE_CONVERSATION}},${generation}}}`;
}

// The Claude SessionStart hook may run before the first registration. Once a
// pane is registered, publish the new conversation there before saving it to disk.
export async function recordSystemClaudeSession(home: string, sessionId: string): Promise<void> {
  mkdirSync(home, { recursive: true });
  await withSystemConversationLock(home, async () => {
    const previous = readRecordedCoordinatorSession(home);
    const capturedAt = Math.max(Date.now(), (previous?.capturedAt ?? 0) + 1);
    const binding = readClaudeCommandPane(home);
    if (binding && process.env.TMUX_PANE === binding.paneId && process.env.TMUX?.split(",")[0] === binding.socket) {
      const value = paneConversation(claudeCommandTarget(binding, sessionId), capturedAt);
      await publishSystemPaneConversation(binding, originalCoordinatorPaneCondition(binding, [canPublishPaneConversation(value)]), value);
    }
    writeCoordinatorRecord(join(home, "coordinator-session.json"), { session_id: sessionId, captured_at: capturedAt });
  });
}

function readClaudeCommandBinding(): { binding: CoordinatorTmux; target: string; paneConversation: string } | null {
  const binding = readClaudeCommandPane();
  if (!binding) return null;
  const session = readRecordedCoordinatorSession();
  if (!session || hasSystemCodexLaunchRecord(itsybitsyHome())) return null;
  const target = claudeCommandTarget(binding, session.sessionId);
  return { binding, target, paneConversation: paneConversation(target, session.capturedAt) };
}

export async function getSystemClaudeCommandTarget(): Promise<string | null> {
  const command = readClaudeCommandBinding();
  if (!command || !await captureBoundClaudePane(command.binding, 0, true)) return null;
  // Recover a failed SessionStart publication from its saved generation. A
  // reader with an older file may not overwrite a newer live pane generation.
  const condition = originalCoordinatorPaneCondition(command.binding, [
    ...registeredClaudePaneChecks(command.binding), canPublishPaneConversation(command.paneConversation),
  ]);
  if (!await publishSystemPaneConversation(command.binding, condition, command.paneConversation)) return null;
  return readClaudeCommandBinding()?.paneConversation === command.paneConversation ? command.target : null;
}

/** Only a Telegram command with its original Claude pane and conversation can receive input. */
export async function sendBoundSystemClaudeInput(target: string, text: string): Promise<string | null> {
  const unavailable = "System Claude conversation changed or cannot receive input";
  const command = readClaudeCommandBinding();
  if (!command || command.target !== target) return unavailable;
  const { binding } = command;
  const buffer = `ib-claude-command-${crypto.randomUUID()}`;
  let pasted = false;
  try {
    const pasteFlags = await stageSystemCoordinatorDraft(binding, buffer, sanitizeTmuxInput(text, { multiline: true }));
    const output = await captureBoundClaudePane(binding, 0, true);
    if (!output || !hasReadyClaudeComposer(stripAnsi(output).split("\n")) ||
        !isCoordinatorReadyForAutoprompt(output) || parseState(output).state === "running") return unavailable;
    return await withSystemConversationLock(itsybitsyHome(), async () => {
      if (readClaudeCommandBinding()?.paneConversation !== command.paneConversation) return unavailable;
      const checks = [...registeredClaudePaneChecks(binding), paneConversationCondition(command.paneConversation), "#{==:#{pane_in_mode},0}", "#{==:#{pane_input_off},0}"];
      const result = await runBoundCoordinatorTmux(binding, [
        "if-shell", "-F", "-t", binding.paneId, originalCoordinatorPaneCondition(binding, checks),
        `paste-buffer ${pasteFlags} -b ${buffer} -t ${binding.paneId} ; display-message -p ib-input-sent`,
      ]);
      pasted = result.code === 0 && result.text.trim() === "ib-input-sent";
      return pasted ? null : result.error.trim() || unavailable;
    });
  } catch {
    return unavailable;
  } finally {
    if (!pasted) await runBoundCoordinatorTmux(binding, ["delete-buffer", "-b", buffer]).catch(() => {});
  }
}

export async function captureSystemCoordinatorDisplay(session: string, lines: number | "beginning"): Promise<string | null> {
  const home = itsybitsyHome();
  if (hasSystemCodexLaunchRecord(home)) return (await captureSystemCodexCoordinator(lines))?.output ?? null;
  const path = coordinatorTmuxPath(home);
  const binding = readCoordinatorRecord(path);
  let output: string | null;
  if (binding && typeof binding.executable === "string" && isAbsolute(binding.executable) &&
      typeof binding.socket === "string" && isAbsolute(binding.socket) && typeof binding.paneId === "string" &&
      /^%\d+$/.test(binding.paneId) && (binding.panePid === undefined || (typeof binding.panePid === "number" &&
        Number.isSafeInteger(binding.panePid) && binding.panePid > 1))) {
    output = await captureBoundClaudePane({
      executable: binding.executable, socket: binding.socket, paneId: binding.paneId, panePid: binding.panePid,
    }, lines, true);
  } else {
    output = existsSync(path) ? null : await captureDisplayPane(session, lines);
  }
  return hasSystemCodexLaunchRecord(home) ? null : output;
}

/** Recheck the same launch immediately before each write. The server-side
 * condition also covers a respawn or socket replacement between the check and
 * input. A skipped command must not be reported as a successful delivery. */
async function runSystemCodexInput(launch: SystemCodexLaunch, input: string, receipt?: string, commandTarget?: string): Promise<string | null> {
  const unavailable = "System Codex pane changed or cannot receive input";
  try {
    const live = await verifySystemCodexPane(launch, false);
    if (!live || live.nativePid !== launch.nativePid || live.nativeStartedAt !== launch.nativeStartedAt ||
        readSystemCodexLaunch()?.launchId !== launch.launchId) return unavailable;
    const submit = async (): Promise<string | null> => {
      const native = `${launch.nativePid}:${launch.nativeStartedAt}`;
      const checks = [`#{==:#{${CODEX_PANE_NATIVE}},${native}}`, "#{==:#{pane_in_mode},0}", "#{==:#{pane_input_off},0}"];
      if (commandTarget !== undefined) {
        const session = readySystemCodexSession(launch);
        if (!session || codexCommandTarget(launch, session.sessionId) !== commandTarget) return unavailable;
        const conversation = paneConversation(commandTarget, session.capturedAt);
        const condition = codexPaneCondition(launch, [...checks, canPublishPaneConversation(conversation)]);
        if (!await publishSystemPaneConversation(launch, condition, conversation)) return unavailable;
        checks.push(paneConversationCondition(conversation));
      }
      if (receipt) checks.push(`#{!=:#{${CODEX_PANE_SUBMITTED}},${receipt}}`);
      const result = await runBoundCoordinatorTmux(launch, [
        "if-shell", "-F", "-t", launch.paneId, codexPaneCondition(launch, checks),
        `${input} ; display-message -p -t ${launch.paneId} ib-input-sent`,
      ]);
      return result.code === 0 && result.text.trim() === "ib-input-sent" ? null : result.error.trim() || unavailable;
    };
    return await (commandTarget === undefined ? submit() : withSystemConversationLock(itsybitsyHome(), submit));
  } catch {
    return unavailable;
  }
}

function systemCodexDraftReceipt(id: string): string {
  return Bun.SHA256.hash(id, "hex");
}

export async function sendSystemCoordinatorEscape(): Promise<boolean> {
  if (!hasSystemCodexLaunchRecord(itsybitsyHome())) return sendTmuxEscape(IB_COORDINATOR_SESSION);
  const launch = await getVerifiedSystemCodexLaunch();
  return !!launch && !!readySystemCodexSession(launch) &&
    (await runSystemCodexInput(launch, `send-keys -t ${launch.paneId} Escape`)) === null;
}

async function stageSystemCoordinatorDraft(binding: CoordinatorTmux, buffer: string, draft: string): Promise<string> {
  const load = await runBoundCoordinatorTmux(binding, [
    "load-buffer", "-b", buffer, "-", ";", "list-commands", "-F", "#{command_list_usage}", "paste-buffer",
  ], `\x1b[200~${draft}\x1b[201~\r`);
  if (load.code !== 0) throw new Error(load.error.trim() || "Could not stage the system coordinator draft");
  // tmux through 3.6a passes the raw buffer. Newer tmux escapes control
  // bytes by default and advertises -S to preserve them.
  const flags = /^\[-([dprS]+)\]/.exec(load.text)?.[1];
  if (!flags?.includes("r")) throw new Error("Could not determine tmux paste-buffer support");
  return flags.includes("S") ? "-drS" : "-dr";
}

/** Stage the exact draft and Enter in one private buffer. Codex handles the
 * bracketed paste event before the following Enter. Both reach the PTY before
 * a tmux after-paste-buffer hook can run.
 * A mode change or pane replacement can reject the entire operation before
 * either write. The receipt lets a retry recognize an already submitted ID. */
export async function sendSystemCodexDraft(launch: SystemCodexLaunch, message: string, id: string, commandTarget?: string): Promise<string | null> {
  const draft = sanitizeTmuxInput(message, { multiline: true });
  if (!draft) return null;
  const buffer = `ib-system-paste-${crypto.randomUUID()}`;
  const receipt = systemCodexDraftReceipt(id);
  let submitted = false;
  try {
    const pasteFlags = await stageSystemCoordinatorDraft(launch, buffer, draft);
    const pane = await captureVerifiedSystemCodexPane(launch, { lines: 0 });
    if (pane?.submitted === receipt) return null;
    if (!pane?.acceptsInput || !codexComposerReady(pane.output)) return "System Codex composer changed before delivery";
    const error = await runSystemCodexInput(launch,
      `paste-buffer ${pasteFlags} -b ${buffer} -t ${launch.paneId} ; ` +
      `set-option -p -t ${launch.paneId} ${CODEX_PANE_SUBMITTED} ${receipt}`,
      receipt, commandTarget,
    );
    submitted = error === null || (await captureVerifiedSystemCodexPane(launch, { lines: 0 }))?.submitted === receipt;
    if (submitted) return null;
    return error;
  } catch (error) {
    return error instanceof Error ? error.message : "Could not stage the system Codex draft";
  } finally {
    if (!submitted) await runBoundCoordinatorTmux(launch, ["delete-buffer", "-b", buffer]).catch(() => {});
  }
}

function codexComposerReady(output: string | null): boolean {
  return output !== null && hasReadyCodexComposer(output, { allowCompletedTurn: true });
}

export type SystemCoordinatorDeliveryTarget = "claude" | (SystemCodexLaunch & { output: string; submitted: boolean; commandTarget: string });

/** Check at delivery time while holding the system outbox lock. */
export async function systemCoordinatorDeliveryTarget(id?: string): Promise<SystemCoordinatorDeliveryTarget | null> {
  const launch = readSystemCodexLaunch();
  if (launch) {
    if (!readySystemCodexSession(launch)) return null;
    const pane = await captureVerifiedSystemCodexPane(launch);
    if (!pane) return null;
    const session = readySystemCodexSession(launch);
    if (!session) return null;
    const commandTarget = codexCommandTarget(launch, session.sessionId);
    const submitted = id !== undefined && pane.submitted === systemCodexDraftReceipt(id);
    return submitted || (pane.acceptsInput && codexComposerReady(pane.output)) ? { ...pane.launch, output: pane.output, submitted, commandTarget } : null;
  }
  if (hasSystemCodexLaunchRecord(itsybitsyHome())) return null;
  // A watcher can see tmux create bash before the launch owner publishes the
  // binding. A shell or unknown pane must not inherit Claude delivery.
  const output = await captureTmuxOutput(IB_COORDINATOR_SESSION, 50);
  if (output === null || hasSystemCodexLaunchRecord(itsybitsyHome()) || isCodexTmuxOutput(output)) return null;
  const lines = stripTrailingBlanks(stripAnsi(output).split("\n"));
  return STARTUP_MARKERS.some(marker => output.includes(marker)) ||
    hasReadyClaudeComposer(lines) || claudeLoginCodePrompt(output) ? "claude" : null;
}

export async function shouldDeferSystemCoordinatorDelivery(): Promise<boolean> {
  return await systemCoordinatorDeliveryTarget() === null;
}

export async function isSystemCoordinatorReady(): Promise<boolean> {
  return !await shouldDeferSystemCoordinatorDelivery();
}

function coordinatorTmuxPath(home = itsybitsyHome()): string {
  return join(home, "peer", "coordinator-tmux.json");
}

export async function coordinatorSenderPanePid(bindingPath = coordinatorTmuxPath()): Promise<number | null> {
  const binding: CoordinatorTmux = await Bun.file(bindingPath).json();
  if (!isAbsolute(binding.executable) || !isAbsolute(binding.socket) || !/^%\d+$/.test(binding.paneId)) return null;
  // The scrubbed env leaves tmux without a UTF-8 locale, and such a client gets
  // the tab separators back as `_`. `-u` keeps them.
  const result = await runCoordinatorCommand([
    binding.executable, "-S", binding.socket, "-u", "display-message", "-p", "-t",
    binding.paneId, `#{session_name}\t#{pane_id}\t#{pane_dead}\t#{${COORDINATOR_PANE_ID}}\t#{pane_pid}`,
  ], 2000, cmd => coordinatorSpawnCtx.runner(cmd, { stdout: "pipe", stderr: "pipe", env: { LC_ALL: "C" } }));
  const [session, pane, dead, markedPane, pid] = result.text.trimEnd().split("\t");
  if (result.code !== 0 || session !== IB_COORDINATOR_SESSION || pane !== binding.paneId ||
      dead !== "0" || markedPane !== pane || !pid || !/^[1-9]\d*$/.test(pid)) return null;
  return Number(pid) > 1 ? Number(pid) : null;
}

function localCoordinatorHome(): string {
  return overrideHome ?? join(accountHome(), ".itsybitsy");
}

export function localRegisteredCoordinatorPanePid(): Promise<number | null> {
  return coordinatorSenderPanePid(coordinatorTmuxPath(localCoordinatorHome()));
}

const LOCAL_COORDINATOR_PANE_FORMAT = "#{session_name}\t#{pane_id}\t#{pane_dead}\t#{pane_start_command}\t#{pane_start_path}\t#{pane_pid}";

/** Locate the unique original launch pane on the account's standard tmux server. */
export async function localCoordinatorLaunchPanePid(
  executable = Bun.which("tmux", { PATH: "/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/usr/bin:/bin" }),
  socketDir?: string,
): Promise<number | null> {
  const uid = process.getuid?.();
  if (!executable || uid === undefined) return null;
  const dirPath = socketDir ?? join("/tmp", `tmux-${uid}`);
  const socket = join(dirPath, "default");
  try {
    const dir = await lstat(dirPath);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) return null;
    const entry = await lstat(socket);
    if (!entry.isSocket() || entry.uid !== uid) return null;
    const result = await runCoordinatorCommand([
      executable, "-S", socket, "-u", "list-panes", "-s", "-t",
      tmuxSessionTarget(IB_COORDINATOR_SESSION), "-F", LOCAL_COORDINATOR_PANE_FORMAT,
    ], 2000, cmd => coordinatorSpawnCtx.runner(cmd, { stdout: "pipe", stderr: "pipe", env: { LC_ALL: "C" } }));
    if (result.code !== 0) return null;
    const home = localCoordinatorHome();
    const pids = result.text.trimEnd().split("\n").flatMap(row => {
      const [session, pane, dead, command, start, rawPid, extra] = row.split("\t");
      const pid = Number(rawPid);
      return session === IB_COORDINATOR_SESSION && pane && /^%\d+$/.test(pane) &&
        dead === "0" && command === "bash" && start === home && rawPid && /^[1-9]\d*$/.test(rawPid) &&
        Number.isSafeInteger(pid) && pid > 1 && extra === undefined ? [pid] : [];
    });
    return pids.length === 1 ? pids[0]! : null;
  } catch {
    return null;
  }
}

function startCoordinatorPaneRegistration(paneId: string | null, generation: number, provider: CoordinatorTmux | null): void {
  paneRegistration = recordCoordinatorPane(paneId, generation, provider).then(
    () => null,
    err => `Remote coordinator capture disabled: ${err instanceof Error ? err.message : String(err)}`,
  ).then(warning => {
    // A newer launch owns the dashboard warning if two restarts overlapped.
    if (generation !== launchGeneration) return;
    coordinatorPaneWarning = warning;
    if (warning) logToWatchLog(`[coordinator] ${warning}`);
  });
}

async function recordCoordinatorPane(paneId: string | null, generation: number, provider: CoordinatorTmux | null): Promise<void> {
  if (!paneId) throw new Error("tmux did not report the launched pane id");
  const deadline = performance.now() + 5_000;
  const run = (args: string[]) => {
    const remaining = deadline - performance.now();
    const timeout = "coordinator pane registration timed out";
    if (remaining <= 0) throw new Error(timeout);
    const prefix = provider ? [provider.executable, "-S", provider.socket] : ["tmux"];
    return runCoordinatorCommand([...prefix, ...args], remaining, coordinatorSpawnCtx.runner, timeout);
  };
  const foreground = await run(["display-message", "-p", "-t", paneId, "#{pane_current_command}"]);
  if (generation !== launchGeneration) return;
  if (foreground.code !== 0) throw new Error(foreground.error.trim() || "could not read the foreground command");
  const command = foreground.text.trim();
  // Readiness text can outlive Claude. Never record the launcher's bash as the CLI.
  if (!command || command === "bash") throw new Error("coordinator CLI is not in the foreground");
  // Publish the id last. A partial record in the new session cannot enable capture.
  const record = await run([
    "set-option", "-t", paneId, COORDINATOR_PANE_COMMAND, command,
    ";", "set-option", "-t", paneId, COORDINATOR_PANE_ID, paneId,
  ]);
  if (record.code !== 0) throw new Error(record.error.trim() || "tmux could not save the pane binding");
  if (!provider || generation !== launchGeneration) return;
  const path = coordinatorTmuxPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeCoordinatorRecord(path, provider);
}

/**
 * Ensure the system coordinator tmux session is running. If alive, returns
 * immediately unless a Codex launch still needs to reach readiness. A new
 * launch selects the configured backend and checks for a resumable session.
 *
 * The system coordinator boots like every other agent type: the prompt body
 * from `~/.itsybitsy/agent-types/system-coordinator.md` is delivered via the SessionStart
 * hook's `additionalContext` on every session start (fresh and resume). The
 * `claude` command therefore takes no positional prompt arg, and no
 * `coordinator-prompt.txt` is written to disk.
 *
 * A resume that never reaches the ready prompt is replaced by one fresh launch.
 *
 * When `ib bounce` left its marker, a launched session is sent
 * {@link BOUNCE_RESTART_NOTICE} once it is ready.
 */
export async function ensureSystemCoordinator(): Promise<string> {
  await ensurePreparedSystemCoordinator();
  return IB_COORDINATOR_SESSION;
}

interface ReadyCoordinatorLaunch {
  generation: number;
  mode: "resumed" | "fresh";
  provider: CoordinatorTmux | null;
  codex?: SystemCodexPane;
}

async function ensurePreparedSystemCoordinator(prepared?: PreparedSystemLaunch): Promise<ReadyCoordinatorLaunch | null> {
  // Read before the launch: the launched session's SessionStart hook deletes it.
  const bounced = existsSync(bounceMarkerPath());
  const launched = await ensureSystemCoordinatorImpl(false, prepared);
  if (launched) publishReadyCoordinatorBotName(launched.generation);
  if (bounced && launched?.generation === launchGeneration) {
    const result = await bounceNoticeCtx.fn(BOUNCE_RESTART_NOTICE);
    if (!result.ok) logToWatchLog(`[coordinator] bounce restart notice not sent: ${result.stderr}`);
  }
  return launched;
}

function publishReadyCoordinatorBotName(generation: number): void {
  const home = itsybitsyHome();
  void syncBotNameStatus(() => liveCoordinatorBotName(generation, home, true), home);
}

async function coordinatorSessionPresentForBotName(): Promise<boolean> {
  const session = await runCoordinatorCommand(systemCoordinatorSessionProbeArgs(IB_COORDINATOR_SESSION), 1_000, coordinatorSpawnCtx.runner);
  return session.code === 0;
}

async function liveCoordinatorBotName(generation: number, home: string, ready: boolean) {
  if (generation !== launchGeneration || !await coordinatorSessionPresentForBotName() || generation !== launchGeneration) return null;
  const turn = readSystemTurnState(home);
  if (turn !== null || !ready) return turn;
  // The observed prompt may belong to a predecessor launched by another
  // process. Confirm the current pane is idle before using the fallback.
  const idle = await coordinatorIdleForBotName(home);
  return generation === launchGeneration ? readSystemTurnState(home) ?? (idle ? "waiting" : null) : null;
}

function claudeIdleForBotName(output: string): boolean {
  return isCoordinatorReadyForAutoprompt(output) && parseState(output).state !== "running";
}

async function coordinatorIdleForBotName(home: string): Promise<boolean> {
  const codex = readSystemCodexLaunch(home);
  if (codex) {
    if (!readySystemCodexSession(codex, home)) return false;
    const pane = await captureVerifiedSystemCodexPane(codex);
    return !!pane?.acceptsInput && classifySystemCodexState(pane.output) === "running" && codexComposerReady(pane.output);
  }
  if (hasSystemCodexLaunchRecord(home)) return false;
  const pane = await runCoordinatorCommand(tmuxCaptureCommand(IB_COORDINATOR_SESSION, 50), 1_000, tmuxCaptureCtx.runner);
  return pane.code === 0 && claudeIdleForBotName(stripAnsi(pane.text));
}

function reconcileCoordinatorBotName(generation: number, ready: boolean): void {
  if (generation !== launchGeneration || coordinatorBotNameUpdate) return;
  const home = itsybitsyHome();
  const desired = readSystemTurnState(home) ?? (ready ? "waiting" : null);
  if (desired === null || !botNameStatusNeedsUpdate(desired, home)) return;
  coordinatorBotNameUpdate = syncBotNameStatus(() => liveCoordinatorBotName(generation, home, ready), home)
    .finally(() => { coordinatorBotNameUpdate = null; });
}

type PreparedSystemLaunch =
  | { cli: "claude"; model: string; remoteControl: boolean }
  | { cli: "codex" | "lmstudio"; model: SystemCodexModel; executable: string; ibBinaryPath: string; args: string[] };

async function waitForSystemCodexReady(generation: number, expected?: SystemCodexPane): Promise<boolean> {
  let submittedProbe = false;
  for (let i = 0; i < 30 && generation === launchGeneration; i++) {
    await sleepFn(500);
    const launch = readSystemCodexLaunch();
    if (!launch || (expected && launch.launchId !== expected.launchId)) return false;
    const pane = await captureVerifiedSystemCodexPane(launch, { allowPin: !readySystemCodexSession(launch) });
    const output = pane?.output ?? null;
    if (generation !== launchGeneration) return false;
    if (pane && readySystemCodexSession(launch) && (!expected || codexComposerReady(output))) return true;
    if (pane?.acceptsInput && codexComposerReady(output)) {
      if (expected && !submittedProbe) {
        const submitError = await sendSystemCodexDraft(pane.launch, systemCodexStartupPrompt(launch.launchId), launch.launchId);
        if (generation !== launchGeneration) return false;
        if (submitError) throw new Error(`Could not check the system Codex live hooks: ${submitError}`);
        submittedProbe = true;
      }
    }
    if (expected && pane && codexFolderTrustSelection(stripAnsi(pane.output))) {
      throw new Error("System Codex showed an unexpected folder trust prompt. Check the coordinator launch configuration.");
    }
    const paneState = await runBoundCoordinatorTmux(launch, ["display-message", "-p", "-t", launch.paneId, "#{pane_dead}"]);
    if (paneState.code !== 0 || paneState.text.trim() !== "0") return false;
  }
  return false;
}

async function adoptSystemCoordinator(): Promise<void> {
  const generation = launchGeneration;
  if (hasSystemCodexLaunchRecord(itsybitsyHome())) {
    if (!await captureSystemCodexCoordinator() && !await waitForSystemCodexReady(generation)) {
      if (generation !== launchGeneration) return;
      throw new Error("The system Codex coordinator did not provide a verified session. Restart the coordinator to start a new pane.");
    }
  }
  if (generation !== launchGeneration) return;
  lastSpawnMode = "existing";
  logToWatchLog("[coordinator] adopted existing tmux session");
}

async function systemCodexStartupSnapshot(binding: CoordinatorTmux): Promise<string> {
  const format = ["ib-startup", "#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}",
    "#{pane_current_command}", `#{${CODEX_PANE_NATIVE}}`].join("\t");
  const result = await runBoundCoordinatorTmux(binding, [
    "if-shell", "-F", "-t", binding.paneId, codexStartupPaneCondition(binding),
    `display-message -p -t ${binding.paneId} ${shellQuote(format)} ; capture-pane -p -J -S -200 -t ${binding.paneId}`,
  ]);
  const [header, ...output] = result.text.split("\n");
  const [marker, dead, exitStatus, exitSignal, command, native] = header!.split("\t");
  if (result.code !== 0 || marker !== "ib-startup") {
    return `Pane output unavailable${result.error.trim() ? ` (${result.error.trim()})` : ""}.`;
  }
  return [
    `Pane state: ${dead === "1" ? "exited" : "running"}`,
    `Foreground command: ${command || "unknown"}`,
    `Exit status: ${exitStatus || "unavailable"}`,
    `Exit signal: ${exitSignal || "unavailable"}`,
    `Native process pinned: ${native ? "yes" : "no"}`,
    "",
    "Pane output",
    stripAnsi(output.join("\n")).trimEnd() || "(empty)",
  ].join("\n");
}

async function recordSystemCodexStartupFailure(
  model: SystemCodexModel,
  binding: CoordinatorTmux | null,
  launch: SystemCodexPane | undefined,
  resumeId: string | undefined,
  error: unknown,
): Promise<string | null> {
  const mode = resumeId ? "resume" : "fresh";
  const reason = error instanceof Error ? error.message : String(error);
  const summary = `[coordinator] Codex ${mode} startup failed for ${model}: ${reason}`;
  const saved = readSystemCodexSession();
  const session = saved && launch && saved.launchId === launch.launchId ? saved : null;
  let snapshot = "Pane output unavailable because the launch could not be bound.";
  if (binding?.panePid !== undefined) {
    try {
      snapshot = await systemCodexStartupSnapshot(binding);
    } catch (captureError) {
      snapshot = `Pane output unavailable (${String(captureError)}).`;
    }
  }
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = join(dirname(getWatchLogPath()), `coordinator-codex-startup-fail-${stamp}-${mode}-${crypto.randomUUID().slice(0, 8)}.log`);
    const diagnostics = [
      summary,
      `Matching SessionStart record: ${session ? "present" : "unavailable"}`,
      `Startup check acknowledged: ${session ? (session.hookReady ? "yes" : "no") : "unknown"}`,
      snapshot,
      "",
    ].join("\n");
    writePrivateCoordinatorFile(path, launch ? diagnostics.replaceAll(launch.launchId, "[redacted]") : diagnostics);
    logToWatchLog(`${summary}. Diagnostics saved to ${path}`);
    return null;
  } catch (writeError) {
    const warning = `Could not save Codex startup diagnostics: ${writeError instanceof Error ? writeError.message : String(writeError)}`;
    logToWatchLog(`${summary}. ${warning}`);
    return warning;
  }
}

async function launchSystemCodex(
  selection: Extract<PreparedSystemLaunch, { cli: "codex" | "lmstudio" }>,
  generation: number,
  provider: CoordinatorTmux | null,
  retryAfterResumeFailure: boolean,
  creationError?: string,
): Promise<ReadyCoordinatorLaunch | null> {
  const saved = readSystemCodexSession();
  const resumeId = !retryAfterResumeFailure && saved?.hookReady && saved.model === selection.model ? saved.sessionId : undefined;
  const launchId = crypto.randomUUID();
  let launch: SystemCodexPane | undefined;
  let scriptPath: string | undefined;
  try {
    if (creationError) throw new Error(creationError);
    if (!provider?.panePid) throw new Error("tmux did not report the original system Codex pane, socket, and process");
    const bound = await runBoundCoordinatorTmux(provider, [
      "if-shell", "-F", "-t", provider.paneId, originalCoordinatorPaneCondition(provider),
      [
        `set-option -p -t ${provider.paneId} remain-on-exit on`,
        `set-option -w -t ${provider.paneId} history-limit 50000`,
        `set-option -w -t ${provider.paneId} window-size manual`,
        `set-option -p -t ${provider.paneId} ${CODEX_PANE_LAUNCH} ${launchId}`,
        "display-message -p ib-startup-bound",
      ].join(" ; "),
    ]);
    if (bound.code !== 0 || bound.text.trim() !== "ib-startup-bound") {
      throw new Error(`Could not bind the original system Codex pane${bound.error.trim() ? `: ${bound.error.trim()}` : ""}`);
    }
    const startedAt = processStartEpochSecondsCtx.fn(provider.panePid);
    if (!startedAt) throw new Error("Could not read the original system Codex pane process start time");
    if (generation !== launchGeneration) return null;
    launch = {
      ...provider,
      panePid: provider.panePid,
      startedAt,
      model: selection.model,
      ibBinaryPath: selection.ibBinaryPath,
      launchId,
      resumeId,
    };
    rmSync(coordinatorTmuxPath(), { force: true });
    writeCoordinatorRecord(codexLaunchPath(), launch);
    const argv = [selection.executable, ...(resumeId ? ["resume", resumeId] : []), ...selection.args];
    const { SYSTEM_CODEX_LAUNCH_ENV } = await import("./peers/remote-start-caller");
    const { LM_STUDIO_LOOPBACK_ENV } = await import("./codex-spawn");
    const environment = Object.entries(coordinatorCodexEnvironment(selection.cli));
    const unset = environment.flatMap(([name, value]) => value === undefined ? [`-u ${name}`] : []);
    const assignments = environment.flatMap(([name, value]) => value === undefined ? [] : [`${name}=${shellQuote(value)}`]);
    const exec = [
      "exec /usr/bin/env -u BASH_ENV -u ENV", ...unset, ...assignments,
      `${SYSTEM_CODEX_LAUNCH_ENV}=${shellQuote(launchId)}`, "SHELL=/bin/bash", `PATH=${shellQuote(dirname(selection.ibBinaryPath))}:"$PATH"`,
      ...argv.map(shellQuote),
    ].join(" ");
    // The bootstrap reads only the path. Sending the full command through a
    // terminal still in canonical mode can truncate startup flags.
    const script = selection.cli === "lmstudio" ? `${LM_STUDIO_LOOPBACK_ENV.trim()}\n${exec}` : exec;
    scriptPath = join(itsybitsyHome(), `coordinator-codex-start-${crypto.randomUUID()}.sh`);
    writePrivateCoordinatorFile(scriptPath, script + "\n");
    const input = await runBoundCoordinatorTmux(launch, [
      "if-shell", "-F", "-t", launch.paneId, codexPaneCondition(launch),
      `send-keys -l -t ${launch.paneId} ${shellQuote(scriptPath)} ; send-keys -t ${launch.paneId} Enter ; display-message -p ib-startup-sent`,
    ]);
    if (input.code !== 0 || input.text.trim() !== "ib-startup-sent") {
      throw new Error(`Could not send startup input to the original Codex pane${input.error.trim() ? `: ${input.error.trim()}` : ""}`);
    }
    const ready = await waitForSystemCodexReady(generation, launch);
    if (generation !== launchGeneration) return null;
    if (!ready) throw new Error("System Codex coordinator did not reach a verified ready prompt. Check the Codex CLI login, model, and support for its inline hooks.");
    if (!await verifySystemCodexPane(launch, false)) throw new Error("Could not verify the native Codex process at startup handoff");
    if (generation !== launchGeneration) return null;
    const restored = await runBoundCoordinatorTmux(launch, [
      "if-shell", "-F", "-t", launch.paneId, codexPaneCondition(launch),
      `set-option -pu -t ${launch.paneId} remain-on-exit ; display-message -p ib-startup-ready`,
    ]);
    if (generation !== launchGeneration) return null;
    if (restored.code !== 0 || restored.text.trim() !== "ib-startup-ready") {
      throw new Error(`Could not finish system Codex startup in the original pane${restored.error.trim() ? `: ${restored.error.trim()}` : ""}`);
    }
    if (!await verifySystemCodexPane(launch, false)) throw new Error("Could not verify the native Codex process at startup handoff");
    if (generation !== launchGeneration) return null;
    lastSpawnMode = resumeId ? "resumed" : "fresh";
    startCoordinatorPaneRegistration(provider.paneId, generation, provider);
    logToWatchLog(`[coordinator] ready mode=${lastSpawnMode} model=${selection.model}`);
    return { generation, mode: lastSpawnMode, provider, codex: launch };
  } catch (error) {
    if (generation !== launchGeneration) return null;
    const binding = launch ?? provider;
    let warning = await recordSystemCodexStartupFailure(selection.model, binding, launch, resumeId, error);
    if (generation !== launchGeneration) return null;
    function noteCleanupError(operation: string, reason: unknown): void {
      const detail = `Could not ${operation}: ${reason instanceof Error ? reason.message : String(reason)}`;
      logToWatchLog(`[coordinator] ${detail}`);
      warning = warning ? `${warning}. ${detail}` : detail;
    }
    let preserveLaunchError = false;
    if (binding?.panePid !== undefined) {
      try {
        const cleanup = await runBoundCoordinatorTmux(binding, [
          "if-shell", "-F", "-t", binding.paneId, codexStartupPaneCondition(binding),
          `kill-pane -t ${binding.paneId}`,
        ]);
        if (cleanup.code !== 0) throw new Error(cleanup.error.trim() || `tmux exited with status ${cleanup.code}`);
      } catch (cleanupError) {
        preserveLaunchError = true;
        noteCleanupError("remove the failed Codex startup pane", cleanupError);
      }
    }
    if (generation !== launchGeneration) return null;
    let failure = error;
    if (resumeId) {
      logToWatchLog(`[coordinator] Codex resume of ${resumeId} failed: ${String(error)}. Starting a fresh session.`);
      try {
        rmSync(codexSessionPath(), { force: true });
      } catch (clearError) {
        preserveLaunchError = true;
        noteCleanupError("clear the failed Codex resume record", clearError);
      }
      try {
        const replacement = await ensureSystemCoordinatorImpl(true, selection);
        if (warning && replacement) {
          await paneRegistration;
          if (replacement.generation === launchGeneration) {
            coordinatorPaneWarning = [coordinatorPaneWarning, warning].filter(Boolean).join(". ");
          }
        }
        return replacement;
      } catch (retryError) {
        if (preserveLaunchError) {
          logToWatchLog(`[coordinator] Fresh Codex retry failed after startup cleanup failed: ${String(retryError)}`);
        } else {
          failure = retryError;
        }
      }
    } else if (readSystemCodexSession()?.launchId === launchId) {
      try {
        if (saved) writeCoordinatorRecord(codexSessionPath(), saved);
        else rmSync(codexSessionPath(), { force: true });
      } catch (restoreError) {
        noteCleanupError("restore the Codex session record after startup failed", restoreError);
      }
    }
    if (warning) throw new Error(`${failure instanceof Error ? failure.message : String(failure)}. ${warning}`, { cause: failure });
    throw failure;
  } finally {
    if (scriptPath) {
      try {
        rmSync(scriptPath, { force: true });
      } catch (error) {
        logToWatchLog(`[coordinator] Could not remove the Codex startup script: ${String(error)}`);
      }
    }
  }
}

async function prepareSystemLaunch(): Promise<PreparedSystemLaunch> {

  // Load the agent-type layers before writing settings: system-coordinator.md's
  // `remoteControl` decides both the settings file written next and the launch
  // flag below, and its `model` (falling back to _all.md) picks the model.
  // ensureAgentTypesDir() runs first so a first run reads the embedded default
  // files it writes. Errors are routed through logToWatchLog rather than
  // console.error (unlike ib-commands.ts) to avoid corrupting the TUI.
  try {
    await ensureAgentTypesDir();
  } catch (err) {
    logToWatchLog(`[coordinator] failed to ensure the agent-types dir: ${err instanceof Error ? err.message : String(err)}`);
  }
  let systemLayer: AgentType | undefined;
  let allLayer: AgentType | undefined;
  try {
    systemLayer = await loadAgentType(SYSTEM_COORDINATOR_TYPE);
  } catch (err) {
    logToWatchLog(`[coordinator] failed to load ${SYSTEM_COORDINATOR_TYPE} agent type layer: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    allLayer = await loadAgentType("_all");
  } catch (err) {
    logToWatchLog(`[coordinator] failed to load _all agent type layer: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Model precedence (most-specific wins, first non-empty value wins):
  //   system-coordinator.md > _all.md > "claude:opus"
  // using the layers loaded above. config.model is intentionally skipped — it
  // would let a user's global setting clobber the coordinator agent-type.
  // _non_coordinator.md is by definition not consulted.
  // Track which layer actually supplied the model so the log below reveals when
  // the value FELL BACK off system-coordinator.md — that fall-through (to
  // _all.md, or to the hardcoded default) is exactly how an unexpected model
  // (e.g. Opus) reaches the coordinator.
  let agentTypeModel: string | undefined;
  let modelSource: "system-coordinator.md" | "_all.md" | "default(claude:opus)";
  if (systemLayer?.model) {
    agentTypeModel = systemLayer.model;
    modelSource = "system-coordinator.md";
  } else if (allLayer?.model) {
    agentTypeModel = allLayer.model;
    modelSource = "_all.md";
  } else {
    modelSource = "default(claude:opus)";
  }
  const rawModel = agentTypeModel ?? "claude:opus";
  // Reject malformed model names — they would otherwise be interpolated into
  // the shell command below. Fall back to the qualified default if shell-unsafe.
  const safeModel = isValidModel(rawModel) ? rawModel : "claude:opus";
  logToWatchLog(
    `[coordinator] model resolved to '${safeModel}' from ${modelSource}` +
    (safeModel !== rawModel ? ` (raw '${rawModel}' was rejected as shell-unsafe, using default)` : ""),
  );
  const parsed = parseModel(safeModel);
  if (parsed.cli === "claude") {
    return { cli: parsed.cli, model: parsed.model, remoteControl: systemLayer?.remoteControl === true };
  }
  if (parsed.cli !== "codex" && parsed.cli !== "lmstudio") {
    throw new Error(
      `Unsupported system coordinator model '${safeModel}'. Use claude:<model>, codex:<model>, or lmstudio:<model-id>.`,
    );
  }
  const executable = Bun.which("codex");
  if (!executable || !isAbsolute(executable)) throw new Error("Install the Codex CLI on PATH to launch the system coordinator");
  await preflightCoordinatorCodexVersion(executable, coordinatorSpawnCtx.runner);
  const { resolveIbBinaryPath } = await import("./codex-spawn");
  const ibBinaryPath = resolveIbBinaryPath();
  if (!ibBinaryPath || !isAbsolute(ibBinaryPath)) throw new Error("Install ib on PATH to register the system coordinator's Codex hooks");
  let model = parsed.model;
  if (parsed.cli === "lmstudio") {
    const resolved = await resolveLmStudioModel(model);
    if ("error" in resolved) throw new Error(resolved.error);
    model = resolved.model;
  }
  const qualified = `${parsed.cli}:${model}`;
  if (!isSystemCodexModel(qualified)) throw new Error(`Invalid system coordinator model '${qualified}'`);
  const args = buildCodexLaunchArgs({
    cli: parsed.cli,
    contextWindow: parsed.cli === "lmstudio" ? await detectLmStudioContextWindow(model) : undefined,
    ibBinaryPath,
    agentId: "@system",
    agentDir: itsybitsyHome(),
    effort: mapEffortForCodex(systemLayer?.effort || allLayer?.effort || "xhigh"),
  }).args;
  await (await import("fs/promises")).mkdir(itsybitsyHome(), { recursive: true });
  await preflightCoordinatorCodexConfig(executable, itsybitsyHome(), args, coordinatorSpawnCtx.runner, SYSTEM_CODEX_REGISTERED_EVENTS);
  for (const event of SYSTEM_CODEX_REGISTERED_EVENTS) {
    const hook = codexHookSubcommand(event);
    const result = await runCoordinatorCommand(
      [ibBinaryPath, "hooks", hook, "@system", "--dry-run"], 5000,
      cmd => coordinatorSpawnCtx.runner(cmd, { stdout: "pipe", stderr: "pipe", cwd: itsybitsyHome() }),
      `System coordinator ${hook} preflight timed out`,
    );
    if (result.code !== 0 || result.text.trim() !== "") {
      const detail = result.error.trim() || (result.text.trim() ? "the installed ib does not support the system hook dry run" : `exit ${result.code}`);
      throw new Error(`System coordinator ${hook} preflight failed: ${detail}`);
    }
  }
  const modelArgs = parsed.cli === "lmstudio" ? [`--model=${model}`] : ["-m", model];
  return { cli: parsed.cli, model: qualified, executable, ibBinaryPath, args: [...modelArgs, "-a", "never", "-s", "danger-full-access", ...args] };
}

/** The generation this call launched, or null for an existing or superseded launch. */
async function ensureSystemCoordinatorImpl(retryAfterResumeFailure: boolean, prepared?: PreparedSystemLaunch): Promise<ReadyCoordinatorLaunch | null> {
  const beforeLaunch = launchGeneration;
  const priorCodex = readSystemCodexLaunch();
  if (priorCodex) {
    const probe = await runBoundCoordinatorTmux(priorCodex, ["has-session", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION)]).catch(() => null);
    if (beforeLaunch !== launchGeneration) return null;
    if (probe?.code === 0) {
      await adoptSystemCoordinator();
      return null;
    }
  }
  if (await tmuxSessionExists()) {
    await adoptSystemCoordinator();
    return null;
  }

  const selection = prepared ?? await prepareSystemLaunch();
  const home = itsybitsyHome();
  if (selection.cli === "claude") {
    await ensureHomeRepo();
    await writeCoordinatorFiles(selection.remoteControl);
  }
  // One-shot cleanup of the retired file-based coordinator inbox.
  await (await import("fs/promises")).rm(join(home, "coordinator-inbox"), { recursive: true, force: true }).catch(() => {});
  const coordTmuxWidth = await getTmuxWidthForAgent(true);
  if (beforeLaunch !== launchGeneration) return null;
  const executable = Bun.which("tmux", { PATH: process.env.PATH });
  // Codex waits for the private launcher path before running any shell startup
  // files. That lets us arm retention on the exact pane returned here.
  const command = selection.cli === "claude" ? ["bash"] : CODEX_STARTUP_SHELL;
  const paneFields = "#{pane_id}\t#{socket_path}\t#{pane_pid}";
  const marker = "ib-startup-created\t";
  const { exitCode, stdout: created, stderr } = await coordinatorSpawnCtx.run([
    executable ?? "tmux", "-u", "new-session", "-P", "-F", selection.cli === "claude" ? paneFields : marker + paneFields, "-d", "-x", String(coordTmuxWidth), "-s", IB_COORDINATOR_SESSION, "-c", home, ...command,
  ]);
  // after-new-session hooks may write to stdout too. Only parse our report.
  const report = selection.cli === "claude" ? created : created.split("\n").find(line => line.startsWith(marker))?.slice(marker.length) ?? "";
  const [createdPane, socket, rawPid] = report.split("\t");
  const paneId = createdPane && /^%\d+$/.test(createdPane) ? createdPane : null;
  const pid = Number(rawPid);
  const provider = executable && isAbsolute(executable) && socket && isAbsolute(socket) && paneId
    ? { executable, socket, paneId, panePid: Number.isSafeInteger(pid) && pid > 1 ? pid : undefined } : null;
  if (exitCode !== 0 && (selection.cli === "claude" || !provider?.panePid)) {
    if (await tmuxSessionExists()) {
      await adoptSystemCoordinator();
      return null;
    }
    throw new Error("Failed to create system coordinator tmux session");
  }
  if (beforeLaunch !== launchGeneration) return null;
  const generation = ++launchGeneration;
  clearSystemTurnState(home);
  coordinatorPaneWarning = null;
  paneRegistration = Promise.resolve();
  if (selection.cli !== "claude") {
    // A tmux hook can fail after new-session has created and identified the
    // pane. Preserve that failure instead of adopting our waiting bootstrap.
    const creationError = exitCode !== 0
      ? `tmux failed after creating the Codex pane: ${stderr.trim() || `exit ${exitCode}`}` : undefined;
    return await launchSystemCodex(selection, generation, provider, retryAfterResumeFailure, creationError);
  }
  rmSync(coordinatorTmuxPath(), { force: true });
  await coordinatorSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION), "history-limit", "50000"]);
  await coordinatorSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION), "window-size", "manual"]);
  if (hasSystemCodexLaunchRecord(home)) {
    await writeClearedMarker();
    if (generation !== launchGeneration) return null;
    rmSync(codexLaunchPath(), { force: true });
  }
  const { model, remoteControl } = selection;
  const config = await readConfig();
  const imessage = config["coordinator.imessage"]?.value === true;

  // Resume the newest non-cleared, non-stub transcript. Skip the scan on the
  // post-failure retry so a single bad transcript can't trap us in a loop.
  const scanStart = Date.now();
  const scan: CoordinatorResumeScan = retryAfterResumeFailure
    ? { id: null, candidateCount: 0, stubCount: 0 }
    : await findLatestCoordinatorTranscriptId();
  const scanMs = Date.now() - scanStart;
  const resumeId = scan.id;

  if (resumeId) {
    logToWatchLog(
      `[coordinator] resume id=${resumeId} (found in ${scanMs}ms, newest of ${scan.candidateCount} candidates, ${scan.stubCount} stub(s) filtered)`,
    );
    // Cross-check only: the SessionStart hook records Claude's real session id
    // in coordinator-session.json. A mismatch with the scan choice is logged
    // for observability — the scan still wins (recorded id may become
    // authoritative in a later change).
    const recordedId = readRecordedCoordinatorSession()?.sessionId;
    if (recordedId && recordedId !== resumeId) {
      logToWatchLog(
        `[coordinator] recorded session id=${recordedId} differs from scan choice ${resumeId} (using scan choice)`,
      );
    }
  } else {
    logToWatchLog(`[coordinator] fresh launch (no resume candidate, scan took ${scanMs}ms)`);
  }

  const channels: string[] = [];
  if (imessage) channels.push("plugin:imessage@claude-plugins-official");
  // The prompt is delivered via the SessionStart hook's additionalContext on
  // both fresh and resume — see `src/hooks/session-start.ts`'s @system branch.
  // No positional arg is passed to claude.
  const baseCmd = resumeId
    ? `claude --resume ${resumeId} --model ${model}`
    : `claude --model ${model}`;
  // `--remote-control <name>` is what turns Remote Control on: without the
  // flag, auto-start depends on a server-side gate. It goes on the fresh AND
  // the resume line so a resumed session keeps it, ahead of the variadic
  // --channels list so that list stays last. writeCoordinatorFiles() left
  // `disableRemoteControl` out of the settings so nothing blocks it.
  const remoteControlName = (config["coordinator.remoteControlName"]?.value as string)
    || COORDINATOR_REMOTE_CONTROL_NAME;
  const remoteControlArg = remoteControl
    ? ` --remote-control ${shellQuote(remoteControlName)}`
    : "";
  const channelsArg = channels.length > 0
    ? ` --channels ${channels.join(" ")}`
    : "";
  const claudeCmd = `${baseCmd}${remoteControlArg}${channelsArg}`;
  logToWatchLog(
    `[coordinator] launch cmd (${resumeId ? "resume" : "fresh"}): ${claudeCmd}`,
  );
  if (generation !== launchGeneration) return null;
  const launch = await coordinatorSpawnCtx.run([
    ...(provider ? [provider.executable, "-S", provider.socket] : ["tmux"]),
    "send-keys", "-t", paneId ?? tmuxSessionTarget(IB_COORDINATOR_SESSION), claudeCmd, "Enter",
  ]);
  if (generation !== launchGeneration) return null;
  if (launch.exitCode !== 0) throw new Error(`Failed to launch system coordinator: ${launch.stderr}`);

  // Wait for Claude's UI to be ready so the resume-failure fallback below
  // can detect the case where `claude --resume` never reaches the marker
  // (corrupt or version-mismatched transcript) and recover with a fresh
  // launch. The prompt body itself is delivered by the SessionStart hook
  // on both fresh and resume; this poll only watches for the UI marker.
  const readyStart = Date.now();
  const ready = await waitForCoordinatorReady(generation, provider ?? undefined);
  if (generation !== launchGeneration) return null;
  const readyMs = Date.now() - readyStart;

  if (resumeId && !ready) {
    const args = ["display-message", "-p", "-t", paneId ?? tmuxSessionTarget(IB_COORDINATOR_SESSION), "#{pane_current_command}"];
    const foreground = provider
      ? await runBoundCoordinatorTmux(provider, args)
      : await runCoordinatorCommand(["tmux", ...args], 2_000, coordinatorSpawnCtx.runner);
    if (generation !== launchGeneration) return null;
    if (foreground.code === 0 && foreground.text.trim() && foreground.text.trim() !== "bash") {
      lastSpawnMode = "resumed";
      logToWatchLog(`[coordinator] Claude is still running after the resume readiness timeout (${readyMs}ms)`);
      return null;
    }
    // Resume failed (likely a corrupt or version-mismatched transcript). Kill
    // the dead session, write the cleared marker so this transcript is
    // skipped, and retry once as a fresh launch.
    logToWatchLog(
      `[coordinator] resume of ${resumeId} not ready after ${readyMs}ms — killing session, clearing prior transcripts`,
    );
    await coordinatorSpawnCtx.run(["tmux", "kill-session", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION)]);
    if (generation !== launchGeneration) return null;
    await writeClearedMarker();
    if (generation !== launchGeneration) return null;
    return await ensureSystemCoordinatorImpl(true, selection);
  }

  // The SessionStart hook delivers `system-coordinator.md`'s markdown body via
  // additionalContext on both fresh and resume — no special-case work here.
  lastSpawnMode = resumeId ? "resumed" : "fresh";
  if (ready) {
    rmSync(codexSessionPath(), { force: true });
    startCoordinatorPaneRegistration(paneId, generation, provider && { ...provider, model: `claude:${model}` });
    logToWatchLog(`[coordinator] ready mode=${lastSpawnMode} after ${readyMs}ms`);
  } else {
    coordinatorPaneWarning = "remote capture disabled: coordinator did not become ready";
    logToWatchLog(`[coordinator] readiness timed out mode=fresh after ${readyMs}ms — ${coordinatorPaneWarning}`);
    return null;
  }

  return { generation, mode: lastSpawnMode, provider };
}

/**
 * Read live PIDs from the coordinator.refs file.
 * Returns an array of PIDs that are currently alive.
 *
 * Liveness is checked via the canonical {@link isPidAliveCtx} in src/agents.ts
 * — which treats EPERM as "alive but unsignal-able" so PIDs owned by another
 * sandbox (e.g. external codex agents) are NOT incorrectly pruned. Without
 * that distinction every external PID would look dead from inside a sandbox
 * and the coordinator refcount would collapse to zero.
 *
 * Stale PIDs that get pruned are recorded in watch.log as a single
 * `[coordinator-prune]` line listing the dropped PIDs (observability only —
 * the pruning behaviour is unchanged).
 */
async function readLivePids(): Promise<number[]> {
  const path = refsPath();
  try {
    const file = Bun.file(path);
    if (!(await file.exists())) return [];
    const content = await file.text();
    const pids = content
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((l) => parseInt(l, 10))
      .filter((n) => !isNaN(n));

    const live: number[] = [];
    const pruned: number[] = [];
    for (const pid of pids) {
      if (isPidAliveCtx.fn(pid)) live.push(pid);
      else pruned.push(pid);
    }
    if (pruned.length > 0) {
      logToWatchLog(
        `[coordinator-prune] dropped=${pruned.join(",")} kept=${live.length} ` +
        `refs=${path}`
      );
    }
    return live;
  } catch {
    return [];
  }
}

/**
 * Atomically write PIDs to the refs file (write temp → rename).
 */
async function writePidsAtomic(pids: number[]): Promise<void> {
  const path = refsPath();
  const tmpPath = path + ".tmp." + process.pid;
  const content = pids.map((p) => String(p)).join("\n") + "\n";
  await Bun.write(tmpPath, content);
  const { rename } = await import("fs/promises");
  await rename(tmpPath, path);
}

/**
 * Acquire a reference to the system coordinator.
 * Appends the current process PID to coordinator.refs after pruning stale PIDs.
 */
export async function acquireSystemCoordinator(): Promise<void> {
  const livePids = await readLivePids();
  const myPid = process.pid;
  if (!livePids.includes(myPid)) {
    livePids.push(myPid);
  }
  await writePidsAtomic(livePids);
}

/**
 * Release a reference to the system coordinator.
 * Removes the current process PID from coordinator.refs.
 * If no live PIDs remain, calls onLastRef (if provided) then kills the tmux session.
 */
export async function releaseSystemCoordinator(
  onLastRef?: () => Promise<void>
): Promise<void> {
  const livePids = await readLivePids();
  const myPid = process.pid;
  const remaining = livePids.filter((pid) => pid !== myPid);
  await writePidsAtomic(remaining);

  if (remaining.length === 0) {
    if (onLastRef) {
      await onLastRef();
    }
    await stopSystemCoordinator({ waitForBotName: true });
  }
}

/** The signal `ib bounce` sends to make a running `ib watch` quit the way Ctrl+C does. */
export const BOUNCE_SIGNAL = "SIGUSR2";

/**
 * How long `ib watch` waits after BOUNCE_SIGNAL before it quits and stops the
 * system coordinator. `ib bounce` is a tool call in the coordinator's Claude
 * session, and Claude Code records its result only after it returns; quitting
 * at once killed the session before that reached the transcript.
 */
export const BOUNCE_QUIT_DELAY_MS = 5_000;

/** Sent to the system coordinator once the relaunched `ib watch` has resumed it. */
export const BOUNCE_RESTART_NOTICE = "ib watch has restarted after a bounce";

/** Sends {@link BOUNCE_RESTART_NOTICE}: the `ib send @system` path, labelled as the watchdog. */
export const bounceNoticeCtx = new InjectionContext<(message: string) => Promise<{ ok: boolean; stderr: string }>>(
  async (message) => {
    // Dynamic: index and watchdog import this module.
    const { sendToSystemCoordinator } = await import("./index");
    const { WATCHDOG_SENTINEL } = await import("./watchdog");
    return sendToSystemCoordinator(message, { fromAgent: WATCHDOG_SENTINEL });
  },
);

/** True when a `ps` command line is the bash process running bounce.sh. */
export function isBounceScriptProcess(command: string): boolean {
  return /(?:^|[\s/])bounce\.sh(?:\s|$)/.test(command);
}

/**
 * True when a `ps` command line runs an `ib` binary as `ib watch`. Anchored
 * at the start: an agent's claude process carries its whole spawn prompt in
 * argv, and a prompt that mentions "ib watch" must not count as a dashboard.
 */
function isIbWatchCommand(command: string): boolean {
  return /^(?:\S*\/)?ib\s+watch(?:\s|$)/.test(command);
}

/**
 * `ib bounce`: ask the running `ib watch` to quit the way Ctrl+C does, so
 * bounce.sh rebuilds ib and relaunches it. `ib watch` quits
 * BOUNCE_QUIT_DELAY_MS after the signal, which stops the system coordinator
 * as usual, and the relaunched `ib watch` resumes its newest transcript.
 * Writes `coordinator-bounce.json` first so the resumed session's
 * SessionStart hook can tell the coordinator it was bounced, and the relaunch
 * sends it BOUNCE_RESTART_NOTICE.
 *
 * The watchers come from the process table, not coordinator.refs: the
 * dashboard's own `x` and /restart (discardSystemCoordinator) drop its refs
 * entry, so the refs file can miss a running `ib watch`. Refuses unless there
 * is exactly one watcher and bounce.sh is its parent. Two watchers releasing
 * coordinator.refs at once can each write back the other's PID, so neither
 * stops the coordinator and the bounce never restarts it. And nothing
 * relaunches an `ib watch` that bounce.sh did not start, so a bounce would
 * leave it, the coordinator and Telegram down.
 */
export async function bounceWatch(): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  const refuse = (stderr: string) => ({ ok: false, exitCode: 1, stdout: "", stderr });
  const ps = async (field: string, pid: number): Promise<string> => {
    const result = await coordinatorSpawnCtx.run(["ps", "-o", `${field}=`, "-p", String(pid)]);
    return result.exitCode === 0 ? result.stdout.trim() : "";
  };
  // Dynamic: state-command imports this module.
  const { parsePsLines } = await import("./state-command");
  const table = await coordinatorSpawnCtx.run(["ps", "-o", "pid=,command=", "-A"]);
  const watchers = (table.exitCode === 0 ? parsePsLines(table.stdout) : [])
    .filter((proc) => isIbWatchCommand(proc.command))
    .map((proc) => proc.pid);
  if (watchers.length === 0) return refuse("ib watch is not running");
  if (watchers.length > 1) {
    return refuse(`ib bounce needs exactly one ib watch, but ${watchers.length} are running (pid ${watchers.join(", ")}). Quit the others first.`);
  }
  const pid = watchers[0]!;
  const parent = parseInt(await ps("ppid", pid), 10);
  if (!Number.isInteger(parent) || !isBounceScriptProcess(await ps("command", parent))) {
    return refuse(`ib watch (pid ${pid}) was not started by bounce.sh, so nothing would relaunch it. Start ib watch with ./bounce.sh to use ib bounce.`);
  }

  await Bun.write(bounceMarkerPath(), JSON.stringify({ bounced_at: Date.now() }));
  if (!killPidCtx.fn(pid, BOUNCE_SIGNAL)) {
    const { rm } = await import("fs/promises");
    await rm(bounceMarkerPath(), { force: true });
    return refuse(`Could not signal ib watch (pid ${pid})`);
  }
  return {
    ok: true,
    exitCode: 0,
    stdout:
      `Asked ib watch (pid ${pid}) to quit in ${BOUNCE_QUIT_DELAY_MS / 1000} seconds. That stops the system ` +
      `coordinator; bounce.sh then rebuilds ib and relaunches ib watch, which resumes it and sends ` +
      `"${BOUNCE_RESTART_NOTICE}". Per-repo coordinators keep running.`,
    stderr: "",
  };
}

/** Return the mode of this restart only when its own launch reached readiness. */
export async function restartSystemCoordinator(): Promise<ReadyCoordinatorLaunch["mode"] | null> {
  const prepared = await prepareSystemLaunch();
  const stopped = await stopSystemCoordinator();
  return await finishCoordinatorRestart(stopped, prepared);
}

async function stopSystemCoordinator(options: { waitForBotName?: boolean } = {}): Promise<number> {
  const generation = ++launchGeneration;
  const home = itsybitsyHome();
  const client = systemCoordinatorTmuxClient(IB_COORDINATOR_SESSION);
  const target = tmuxSessionTarget(IB_COORDINATOR_SESSION);
  const result = await coordinatorSpawnCtx.run([...client, "kill-session", "-t", target]);
  if (generation === launchGeneration && result.exitCode !== 0 &&
      (await coordinatorSpawnCtx.run([...client, "has-session", "-t", target])).exitCode === 0 && generation === launchGeneration) {
    throw new Error(`Failed to stop the system coordinator: ${result.stderr}`);
  }
  if (generation !== launchGeneration) return generation;
  clearSystemTurnState(home);
  const rename = syncBotNameStatus(async () => {
    // A different watcher can start a replacement while this request is
    // queued. Check the shared tmux session after acquiring the rename lock.
    if (generation !== launchGeneration || await coordinatorSessionPresentForBotName()) return null;
    return generation === launchGeneration ? "stopped" : null;
  }, home, { shuttingDown: options.waitForBotName });
  // The last dashboard exits as soon as releaseSystemCoordinator resolves.
  if (options.waitForBotName) await rename;
  return generation;
}

async function clearSystemCoordinatorSession(): Promise<number> {
  const generation = await stopSystemCoordinator();
  if (generation !== launchGeneration) return generation;
  rmSync(codexLaunchPath(), { force: true });
  rmSync(codexSessionPath(), { force: true });
  await writeClearedMarker(generation);
  return generation;
}

/**
 * Discard the system coordinator: kill its tmux session, write the cleared
 * marker so prior transcripts are ignored on the next launch, and remove the
 * current process PID from coordinator.refs (so a stale ref doesn't keep the
 * tmux session "logically alive" for the next acquire).
 *
 * Used by the dashboard `x` action on the system coordinator. Distinct from
 * `restartSystemCoordinator` (which resumes the prior session).
 */
export async function discardSystemCoordinator(): Promise<void> {
  await clearSystemCoordinatorSession();
  const livePids = await readLivePids();
  const remaining = livePids.filter((pid) => pid !== process.pid);
  await writePidsAtomic(remaining);
}

/** Fresh-restart the system coordinator: clear the current session and keep
 *  the dashboard references, spawn a
 *  new one, and wait for it to reach the ready marker. Returns true when the
 *  new session is ready, false if it never reached the marker. Single source
 *  of truth shared by the Telegram `/restart`/`/respawn` dispatch and the TUI
 *  coordinator chat box / `s`-dialog so both produce identical FRESH restarts.
 *  Contrast `restartSystemCoordinator`, which RESUMES the prior transcript. */
export async function restartSystemCoordinatorFresh(): Promise<boolean> {
  const prepared = await prepareSystemLaunch();
  const stopped = await clearSystemCoordinatorSession();
  return (await finishCoordinatorRestart(stopped, prepared)) !== null;
}

async function finishCoordinatorRestart(stopped: number, prepared: PreparedSystemLaunch): Promise<ReadyCoordinatorLaunch["mode"] | null> {
  if (stopped !== launchGeneration) return null;
  const launched = await ensurePreparedSystemCoordinator(prepared);
  if (!launched || launched.generation !== launchGeneration) return null;
  let live: boolean;
  if (launched.codex) {
    const launch = await verifySystemCodexPane(launched.codex, false);
    live = launch !== null && readSystemCodexLaunch()?.launchId === launch.launchId && readySystemCodexSession(launch) !== null;
  } else if (launched.provider) {
    const binding = launched.provider;
    const pane = await runBoundCoordinatorTmux(binding, [
      "if-shell", "-F", "-t", binding.paneId, originalCoordinatorPaneCondition(binding, [
        "#{!=:#{pane_current_command},}", "#{!=:#{pane_current_command},bash}",
      ]), "display-message -p ib-pane-live",
    ]);
    live = pane.code === 0 && pane.text.trim() === "ib-pane-live";
  } else {
    live = await tmuxSessionExists();
  }
  return live && launched.generation === launchGeneration ? launched.mode : null;
}

/** Slash commands that must tear down and rebuild the system coordinator
 *  rather than being forwarded to its Claude Code prompt. `/restart` and
 *  `/respawn` are NOT commands the coordinator's Claude session acts on —
 *  forwarding them was unreliable — so every entry point (Telegram dispatch,
 *  TUI chat box, TUI `s`-dialog) intercepts them and calls
 *  `restartSystemCoordinatorFresh()`. Exact, case-sensitive match on the
 *  trimmed body, matching the Telegram recognizer. */
export const COORDINATOR_RESTART_COMMANDS: ReadonlySet<string> = new Set(["/restart", "/respawn"]);
export function isCoordinatorRestartCommand(trimmed: string): boolean {
  return COORDINATOR_RESTART_COMMANDS.has(trimmed);
}

export type CoordinatorState = "stopped" | "compacting" | "rate_limited" | "running";

/** What `ib watch` shows: the pane state, plus `waiting` once a Stop hook has fired. */
export type DisplayedCoordinatorState = CoordinatorState | "waiting";

/**
 * Pure classifier: derive the coordinator state from a captured pane (or null
 * when the session is gone / capture failed). Extracted so the state-detection
 * priority order lives in ONE place and both the query-only
 * {@link detectSystemCoordinatorState} and the side-effecting
 * {@link pollSystemCoordinator} share it off a SINGLE capture each.
 * See SPEC.md §12.1.6 for the priority order.
 */
export function classifyCoordinatorState(output: string | null): CoordinatorState {
  if (output === null) {
    // No session (or capture failed) → stopped.
    return "stopped";
  }
  // Compacting in last 5 lines
  if (isCompacting(output)) {
    return "compacting";
  }
  // Rate limited in last 15 lines
  if (isRateLimited(output)) {
    return "rate_limited";
  }
  return "running";
}

/**
 * Detect the system coordinator's current state from tmux output. Pure query —
 * no side effects. See SPEC.md §12.1.6 for priority order.
 */
export async function detectSystemCoordinatorState(): Promise<CoordinatorState> {
  return (await detectSystemCoordinatorPane()).state;
}

/** The pane-derived state, with the capture it came from (null when none was taken). */
async function detectSystemCoordinatorPane(): Promise<{ state: CoordinatorState; output: string | null }> {
  const codex = readSystemCodexLaunch();
  if (codex) {
    const output = (await captureSystemCodexCoordinator())?.output ?? null;
    return { state: classifySystemCodexState(output), output };
  }
  if (hasSystemCodexLaunchRecord(itsybitsyHome())) return { state: "stopped", output: null };
  // Capture tmux output — only the last 50 lines are inspected (compacting:
  // last 5, rate_limited: last 15), so request just 50 to avoid the default
  // 5000-line capture cost.
  //
  // A separate `tmux has-session` existence probe is intentionally NOT run
  // here: `captureTmuxOutput` already returns null on a non-zero `tmux
  // capture-pane` exit (the session is gone), which is exactly the
  // existence signal we need. Collapsing the two spawns into one halves the
  // per-refresh tmux spawn cost on the coordinator state path (this runs on
  // every `ib watch` watcher refresh — see src/watcher.ts).
  const output = await captureTmuxOutput(IB_COORDINATOR_SESSION, 50);
  return { state: classifyCoordinatorState(output), output };
}

/** The system coordinator as `ib list` and `ib tree` show it. */
export interface SystemCoordinatorListing {
  /** Always the `@system` sentinel, the ID other agents see in listings. */
  id: "@system";
  /** The pane state, or `waiting` once a Stop hook has fired (same as `ib watch`). */
  state: DisplayedCoordinatorState;
  /** Time since its tmux session was created; empty when it is not running. */
  age: string;
  /** The active model, e.g. `claude:opus` or `lmstudio:...`. */
  model: string;
}

/**
 * Read-only snapshot for the command-line listings. Unlike `pollSystemCoordinator`
 * it never queues autoprompts or accepts prompts, so it is safe for any caller.
 */
export async function readSystemCoordinatorListing(): Promise<SystemCoordinatorListing> {
  const pane = await detectSystemCoordinatorPane();
  if (pane.state === "stopped") return { id: "@system", state: "stopped", age: "", model: "" };
  const state = overlayDisplayedState(pane.state, pane.output);
  const model = await getActiveSystemCoordinatorModel().catch(() => "claude:opus");
  let age = "";
  try {
    const proc = tmuxCaptureCtx.runner(
      ["tmux", "display-message", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION), "-p", "#{session_created}"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const text = (await new Response(proc.stdout).text()).trim();
    const epoch = parseInt(text, 10);
    if (await proc.exited === 0 && !isNaN(epoch)) age = computeAge(epoch);
  } catch { /* age stays empty */ }
  return { id: "@system", state, age, model };
}

function classifySystemCodexState(output: string | null): CoordinatorState {
  if (output === null) return "stopped";
  return isRateLimited(stripAnsi(output)) ? "rate_limited" : "running";
}

/**
 * Periodic coordinator poll for the watcher (called from getCoordinatorInfo,
 * ~every 2s). Captures the pane ONCE and, off that single capture:
 *   1. classifies the state (same result as detectSystemCoordinatorState),
 *   2. edge-logs notable pane conditions — a permission prompt, a model-
 *      safeguard rejection, an api-error (Phase 1 diagnostics), and
 *   3. runs the continuous permission-prompt auto-accept so a trust/import/MCP
 *      prompt that appears AFTER the ready marker still gets dismissed (Phase 2).
 *
 * Returns the classified state so the caller can keep rendering the tree. Using
 * one capture keeps the coordinator state path at a single tmux spawn per tick
 * (the same cost detectSystemCoordinatorState was tuned for) rather than adding
 * a second capture just for the prompt scan.
 */
export async function pollSystemCoordinator(updateTelegramName = false): Promise<DisplayedCoordinatorState> {
  const generation = launchGeneration;
  const codex = readSystemCodexLaunch();
  if (codex) {
    const saved = readySystemCodexSession(codex);
    if (!saved) return "stopped";
    const pane = await captureVerifiedSystemCodexPane(codex);
    const output = pane?.output ?? null;
    const state = classifySystemCodexState(output);
    const ready = !!pane?.acceptsInput && codexComposerReady(pane.output);
    if (ready && state === "running") {
      queueSystemAutoprompt(state, { sessionId: saved.sessionId, remainingPct: parseCodexContextRemaining(pane.output) });
    }
    if (updateTelegramName && state !== "stopped") reconcileCoordinatorBotName(generation, state === "running" && ready);
    return displayedCoordinatorState(state, output);
  }
  if (hasSystemCodexLaunchRecord(itsybitsyHome())) return "stopped";
  const output = await captureTmuxOutput(IB_COORDINATOR_SESSION, 50);
  const state = classifyCoordinatorState(output);
  if (output === null) {
    // Session gone — re-arm the edge-triggered condition logs so the next live
    // session's first occurrence of each condition logs again.
    resetCoordinatorPollLogState();
    clearSystemTurnState(itsybitsyHome());
    return state;
  }
  logCoordinatorPaneConditions(output);
  await autoAcceptCoordinatorPrompt(output);
  // Autoprompts and the outbox key off the pane state, so a `waiting` display
  // never changes when they fire.
  const ready = state === "running" && isCoordinatorReadyForAutoprompt(output);
  if (ready) queueSystemAutoprompt(state);
  if (updateTelegramName) reconcileCoordinatorBotName(generation, ready && parseState(output).state !== "running");
  return displayedCoordinatorState(state, output);
}

/** Refine a live pane's `running` with the turn state the hooks recorded. */
function displayedCoordinatorState(state: CoordinatorState, output: string | null): DisplayedCoordinatorState {
  if (state === "stopped") {
    clearSystemTurnState(itsybitsyHome());
    return state;
  }
  return overlayDisplayedState(state, output);
}

/** Pure read of the recorded turn state: no clearing, safe for the command-line listings. */
function overlayDisplayedState(state: CoordinatorState, output: string | null): DisplayedCoordinatorState {
  if (state !== "running") return state;
  return overlaySystemTurnState(state, readSystemTurnState(itsybitsyHome()), output !== null && hasBackgroundTasks(output));
}

function queueSystemAutoprompt(state: CoordinatorState, context?: { sessionId: string; remainingPct: number | null } | null): void {
  if (coordAutopromptInFlight) return;
  const coordinatorHome = getCoordinatorHome();
  coordAutopromptInFlight = (async () => {
    await coordinatorOutboxDrainCtx.fn(coordinatorHome);
    await checkSystemCoordinatorAutoprompt(state, {
      coordinatorHome,
      context,
      send: (message, meta) => coordinatorAutopromptSendCtx.fn(message, meta),
    });
  })()
    .then(() => {}, () => {})
    .finally(() => {
      coordAutopromptInFlight = null;
    });
}

// resizeCoordinatorTmux was removed with the pinned-tmux-width change: the system
// coordinator's window is pinned to PINNED_TMUX_WIDTH (via getTmuxWidthForAgent
// at spawn + the one-time re-pin migration) and never follows mainWidth. Its
// pane reflows to mainWidth at display time via WordWrapCache. See SPEC.md §13.8.

// ---------------------------------------------------------------------------
// Per-repo coordinator support (SPEC §12.2)
// ---------------------------------------------------------------------------

/**
 * Hardcoded allow list for per-repo coordinators (SPEC §12.2.4).
 * Read-only file access + ib commands + read-only git commands.
 */
const PER_REPO_COORDINATOR_ALLOW = [
  "Bash(ib:*)",
  "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)",
  "Bash(git show:*)", "Bash(git ls-files:*)",
  "Bash(pwd:*)", "Bash(ls:*)",
  "Read", "Glob", "Grep",
  "TodoWrite", "ToolSearch",
];

/**
 * Hardcoded deny list for per-repo coordinators (SPEC §12.2.4).
 * Blocks all file writes, web access, and agent spawning via built-in tools.
 * Note: unqualified "Bash" is NOT denied — see SYSTEM_COORDINATOR_DENY comment.
 */
const PER_REPO_COORDINATOR_DENY = [
  "Write", "Edit", "NotebookEdit",
  "WebFetch", "WebSearch", "Task", "TaskCreate", "TaskOutput", "Agent", "KillShell",
  "EnterPlanMode", "ExitPlanMode",
];

/**
 * Build the settings permissions for a per-repo coordinator.
 * Coordinators can read the codebase and run ib commands, but cannot write code.
 * See SPEC §12.2.4 for the full specification.
 *
 * Layer merge: the hardcoded PER_REPO_COORDINATOR_ALLOW/DENY constants are the
 * floor. The `_all.md` and `repo-coordinator.md` agent-type layer files
 * contribute additional allow/deny entries via their frontmatter; any allow
 * entry that appears in PER_REPO_COORDINATOR_DENY is silently dropped so a
 * layer can never override the hardcoded denies. Deny lists are unioned. The
 * result is deduplicated via Set.
 *
 * Note: `_non_coordinator.md` is intentionally NOT merged — per-repo
 * coordinators are coordinators.
 */
export async function buildPerRepoCoordinatorSettings(): Promise<{
  permissions: { allow: string[]; deny: string[] };
}> {
  const permissions = await buildLayeredPermissions({
    hardcodedAllow: PER_REPO_COORDINATOR_ALLOW,
    hardcodedDeny: PER_REPO_COORDINATOR_DENY,
    layerNames: ["_all", REPO_COORDINATOR_TYPE],
  });
  return { permissions };
}

/**
 * Per-repo coordinator session start prompt (SPEC §12.2.6).
 * Parameterized with the repo name.
 */
export function perRepoCoordinatorPrompt(repoName: string): string {
  return `You are a per-repo coordinator for the \`${repoName}\` repository. Your agent ID is \`${repoName}\`. You can read files and code in this repo using Read, Glob, Grep, and Bash(ls:*). You coordinate work by spawning and managing worker agents using \`ib\` commands. You do NOT write code directly — instead, spawn worker agents with \`ib new-agent --type worker "task"\` to implement changes. Review their work with \`ib diff <id>\` and merge with \`ib merge <id>\`. To send messages to the system coordinator, use \`ib send @system "message"\`. Workers send messages to you with \`ib send @coordinator "message"\`. When sending messages that contain shell metacharacters like \`$(...)\`, backticks, or \`$VAR\`, use single quotes (\`ib send <id> 'literal $(foo)'\`), escape with backslash, or pipe via a quoted heredoc (\`ib send <id> <<'EOF'\\n...\\nEOF\`) — the shell expands these inside double quotes before \`ib\` receives them.`;
}

/**
 * The coordinator agent ID a repo folder name gives: every character outside
 * `[A-Za-z0-9_-]` becomes `_`, case kept ("adamwulf.me" → "adamwulf_me",
 * "My Repo" → "My_Repo"). A name that is already a valid agent ID is returned
 * unchanged. tmux makes the same `.` → `_` change to a session name itself.
 */
export function coordinatorIdFromFolderName(folderName: string): string {
  return folderName.replace(/[^A-Za-z0-9_-]/gu, "_");
}

/**
 * Determine the coordinator agent ID for a repo: its folder name through
 * {@link coordinatorIdFromFolderName} (e.g., "muse-ios" for
 * /Users/adam/Developer/muse-ios). This enables `ib send muse-ios "message"`.
 */
export function getCoordinatorAgentId(repoPath: string): string {
  return coordinatorIdFromFolderName(basename(repoPath));
}

/**
 * Check if a coordinator already exists for a repo.
 * Scans all agents in the repo for one whose meta.json agentType is REPO_COORDINATOR_TYPE.
 * Also checks whether a non-coordinator agent already has the repo's coordinator ID (collision).
 *
 * Returns:
 *   { exists: true, isCoordinator: true, agentId: string } — coordinator found
 *   { exists: false, collision: true } — no coordinator, but a non-coordinator agent has its ID
 *   { exists: false, collision: false } — no coordinator and no collision
 */
export async function checkCoordinatorExists(repoPath: string): Promise<
  | { exists: true; isCoordinator: true; agentId: string }
  | { exists: false; collision: boolean }
> {
  const agentsDir = runtimeNames.agentsDir(repoPath);

  if (!existsSync(agentsDir)) {
    return { exists: false, collision: false };
  }

  const coordinatorId = getCoordinatorAgentId(repoPath);
  let hasCollision = false;

  try {
    const { readdirSync } = await import("node:fs");
    const entries = readdirSync(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaPath = join(agentsDir, entry.name, "meta.json");
      if (!existsSync(metaPath)) continue;
      try {
        const raw = readFileSync(metaPath, "utf8");
        const meta = JSON.parse(raw);
        if (meta.agentType === REPO_COORDINATOR_TYPE) {
          return { exists: true, isCoordinator: true, agentId: entry.name };
        }
        // Check for name collision with the coordinator ID
        if (entry.name === coordinatorId) {
          hasCollision = true;
        }
      } catch {
        // Can't parse — check name collision only
        if (entry.name === coordinatorId) {
          hasCollision = true;
        }
      }
    }
  } catch {
    return { exists: false, collision: false };
  }

  return { exists: false, collision: hasCollision };
}

/**
 * Get the repo basename from a repo path.
 */
export function getRepoBasename(repoPath: string): string {
  return basename(repoPath);
}
