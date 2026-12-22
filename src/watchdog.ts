import * as runtimeNames from "./runtime-names";
/**
 * Built-in watchdog for itsybitsy.
 * Monitors agents, detects state transitions, and notifies managers.
 *
 * Per-agent watchdog: runs as a standalone background process (`ib watchdog <id>`).
 * Each agent gets its own watchdog process — no global lock file needed.
 *
 * Phase 15-A: Core loop + waiting/unknown handler with exponential backoff.
 * Phase 15-B: complete/running/creating/compacting/stopped/rate_limited handlers.
 */

import { sameRepoPath } from "./repo-identity";
import { join } from "path";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "fs";
import { tmpdir } from "os";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { readRepoAgents, readAgentsOfRepos, isCompacting, isRateLimited, isApiError, isApiErrorRateLimited, isApiTerms, isApiSafeguard, readAgentState, hasBackgroundTasks, anyChildActive, readAgentTransient, updateAgentTransient, mutateAgentMeta, readAgentAck, agentStorageDir, selfProcessStartEpochSeconds } from "./agents";
import type { Agent, AgentAck } from "./agents";
import { agentWorktreePath } from "./agents";
import {
  captureTmuxOutput,
  captureTmuxOutputResult,
  captureTmuxWithPaneState,
  probeTmuxPane,
  probeTmuxSession,
} from "./tmux-poller";
import type {
  TmuxCaptureResult,
  TmuxCaptureWithPaneResult,
  TmuxPaneProbeResult,
  TmuxSessionProbeResult,
} from "./tmux-poller";
import { logAgent } from "./agent-lifecycle";
import { codexFolderTrustSelection, parseState } from "./parse-state";
import type { AgentState } from "./parse-state";
import type { MetaState } from "./agents";
import { sendMessage } from "./ib-commands";
import { readClaudeUsage } from "./claude-rate-limits";
import type { UsageData, UsageResult } from "./usage";
import { InjectionContext, SpawnContext } from "./types";
import type { SpawnFn } from "./types";
import { checkAndCompact } from "./auto-compact";
import type { CompactState } from "./auto-compact";
import { checkAndAutoprompt, createAutopromptState, evaluateAutopromptThresholds, flushAutopromptPersistence } from "./autoprompt";
import type { AutopromptState, ClaimAutopromptFn, ClaimAutopromptResult } from "./autoprompt";
import { readConfig } from "./config";
import { isValidTmuxSession, tmuxSessionTarget } from "./validation";
import { listRepos } from "./registry";
import { OUTBOX_FILENAME, agentOutboxDir, readOutbox } from "./outbox";
import type { ChildNotice, LocalQueueGuard } from "./outbox";
import { logToWatchLog } from "./watch-log";
import { isCodexBackedCli, metadataCliOrClaude, type AgentCli } from "./agent-cli";
import { CodexShellCompletionReader } from "./codex-shell-wakeup";
import { AGY_HEARTBEAT_FILENAME } from "./hooks/agy-pre-invocation";
import { classifyClaudeStartupPrompt } from "./coordinator";
import { isSandboxProxyHealthy, launchSandboxProxyDetached } from "./sandbox-proxy";
import { acquireWatchdogOwnership, readWatchdogRuntime } from "./watchdog-ownership";

/** Per-agent tracking state managed by the watchdog */
export interface AgentTracker {
  previousState: AgentState | null;
  waitCounter: number;
  notifyInterval: number; // in ticks (each tick = POLL_INTERVAL_MS)
  /**
   * Number of reminders already counted for the CURRENT
   * waiting/unknown episode. Capped at MAX_MANAGER_NOTIFICATIONS: once the
   * cap is reached the watchdog goes silent for that episode. Reset to 0
   * whenever the agent leaves the backoff states (same reset points as
   * waitCounter / notifyInterval). `waiting` and `unknown` deliberately SHARE
   * this counter (both are BACKOFF_STATES), so an agent flapping between the
   * two does not earn a fresh reminder budget.
   */
  notifyCount: number;
  completionNotified: boolean;
  /**
   * Number of consecutive ticks the agent has been observed in `complete`
   * state without the watchdog fallback notification having fired yet.
   *
   * `complete` is NOT a BACKOFF_STATE, so `waitCounter` is reset to 0 on every
   * complete tick and cannot be used to time the fallback. This dedicated
   * counter is only advanced while `completionNotified` is false, and gates the
   * watchdog's "recently completed" notification: it fires only once the agent
   * has been continuously complete for `COMPLETE_FALLBACK_DELAY_TICKS`. Reset
   * to 0 on entry to `running` and for a new `completedAt` (both alongside
   * `completionNotified`), and on a fresh entry into `complete`.
   */
  completeCounter: number;
  /**
   * The `state_updated_at` of the completion that `completionNotified` and
   * `completeCounter` are about. Another value is a new completion, even when
   * the agent ran and completed again between two ticks. The recipient can have
   * dropped the notice about the first one because it saw the agent running.
   */
  completedAt: number | undefined;
  /**
   * The `state_updated_at` of the complete episode whose auto-retire has run
   * (SPEC §21.3), whatever its result, so a failed retire is not repeated
   * every tick; null before any attempt. A complete with another
   * `state_updated_at` is a new episode with its own attempt, even when the
   * agent ran and completed again between two ticks, so no tick saw it
   * `running`.
   */
  autoRetireAttemptedAt: number | null;
  /**
   * True when the last waiting/complete tick saw a current `ib ack`
   * (SPEC §8.5.2). If a later waiting/complete tick finds the ack gone, the
   * state changed in between — maybe between two polls — so the episode's
   * notification schedule restarts (see ackSuppresses).
   */
  acked: boolean;
  rateLimitBypassed: boolean;
  /** "Usage has refreshed" nudges sent in the current rate_limited episode */
  rateLimitNudges: number;
  /** Wall-clock ms when the current nudge gap began (0 = no episode yet) */
  rateLimitGapStartMs: number;
  /** Highest session reading since the last nudge; cleared by any tick outside rate_limited */
  rateLimitHighSessionPct: number | null;
  /** Highest weekly reading since the last nudge; cleared by any tick outside rate_limited */
  rateLimitHighWeeklyPct: number | null;
  compactState: CompactState;
  lastCompactCheckMs: number;
  autopromptState: AutopromptState;
  /** Number of "please retry" nudges sent for the current api_error episode */
  apiErrorRetries: number;
  /** Wall-clock ms of the last "please retry" nudge (0 = never sent) */
  apiErrorLastAtMs: number;
  /** True if the current api_error episode was first observed as the
   *  server-side rate-limit variant. Reset when the agent leaves api_error. */
  apiErrorRateLimited: boolean;
}

/**
 * Sentinel sender ID for watchdog-originated messages. Recipients see
 * `[sent by watchdog]: ...` so they can distinguish auto-injected nudges
 * (rate-limit recovery, api_error retries, manager/spawner notifications)
 * from human user sends, which would otherwise look identical because the
 * watchdog's cwd is the agent's root repo (not an agent worktree) and so
 * falls through to the user-prefix branch in sendMessage.
 *
 * The constant value retains the `@` prefix because sendMessage's prefix
 * formatter uses `startsWith("@")` to discriminate sentinels from real agent
 * IDs (so the literal word "agent" is omitted). The displayed `@` is then
 * stripped via the `BARE_RENDERED_SENTINELS` allow-list in ib-commands.ts —
 * `@watchdog` deliberately renders without the `@` to avoid being misread as
 * the routable `@<repo-name>` coordinator namespace.
 */
export const WATCHDOG_SENTINEL = "@watchdog";

/** How often the watchdog polls, in milliseconds */
export const POLL_INTERVAL_MS = 5_000;

type SandboxProxyHealthFn = (port: number) => Promise<boolean>;
type SandboxProxyRestartFn = (agentDir: string, port: number) => Promise<number>;
let sandboxProxyHealthFn: SandboxProxyHealthFn = isSandboxProxyHealthy;
let sandboxProxyRestartFn: SandboxProxyRestartFn = async (agentDir, port) => {
  return await launchSandboxProxyDetached({
    port,
    domainsFile: join(agentDir, "sandbox-domains.txt"),
    logFile: join(agentDir, "sandbox-proxy.log"),
    agentLogFile: join(agentDir, "agent.log"),
    pidFile: join(agentDir, "sandbox-proxy.pid"),
    readyFile: join(agentDir, "sandbox-proxy.ready"),
  });
};

export function setWatchdogSandboxProxyFns(
  health: SandboxProxyHealthFn,
  restart: SandboxProxyRestartFn,
): void {
  sandboxProxyHealthFn = health;
  sandboxProxyRestartFn = restart;
}

export function resetWatchdogSandboxProxyFns(): void {
  sandboxProxyHealthFn = isSandboxProxyHealthy;
  sandboxProxyRestartFn = async (agentDir, port) => await launchSandboxProxyDetached({
    port,
    domainsFile: join(agentDir, "sandbox-domains.txt"),
    logFile: join(agentDir, "sandbox-proxy.log"),
    agentLogFile: join(agentDir, "agent.log"),
    pidFile: join(agentDir, "sandbox-proxy.pid"),
    readyFile: join(agentDir, "sandbox-proxy.ready"),
  });
}

/** Minimum interval between auto-compact checks per agent, in milliseconds (60s) */
export const COMPACT_CHECK_COOLDOWN_MS = 60_000;

/** Window after restart where a detected Claude compaction is treated as restart-triggered. */
export const RESTART_COMPACT_CANCEL_WINDOW_MS = 10_000;

/**
 * Grace period after an agy agent's spawn (measured from meta.created_epoch)
 * within which the PreInvocation hook must have touched `agy-hook-heartbeat`.
 * Past this with no heartbeat, the hooks are not firing (usually API-key auth,
 * issue #893) and the watchdog warns once (SPEC-ANTIGRAVITY-CLI.md D10 / §5.4).
 */
export const AGY_HEARTBEAT_GRACE_MS = 60_000;

/**
 * Settle gap between the three compact-cancel Escape keystrokes, in ms.
 *
 * The three Escapes cancel a just-started compaction (1st) and clear the
 * leftover `/compact` from the input box (2nd + 3rd). They MUST be sent as
 * separate `send-keys` calls with a gap between them: Claude Code's TUI needs
 * a short timeout after a bare ESC (\x1b) to disambiguate it from the start of
 * an escape sequence (arrow keys are ESC [ A, etc.). Three ESC bytes fired in
 * one `send-keys` arrive with zero inter-byte delay, fall inside each other's
 * disambiguation window, and get coalesced — the 1st cancels compaction but
 * the follow-ups are swallowed, leaving `/compact` in the box. A per-keystroke
 * gap makes each ESC land as its own discrete key event. Mirrors the
 * discrete-keystroke settle-gap idiom used by the outbox drainer.
 */
export const COMPACT_CANCEL_ESCAPE_GAP_MS = 250;

/** Initial waiting-reminder threshold in ticks (48 ticks * 5s = 4 minutes) */
export const INITIAL_NOTIFY_TICKS = 48;

/** Ticks the watchdog waits in `complete` state before sending its
 *  "recently completed" fallback (see handleComplete): 3 ticks * 5s = 15
 *  seconds. Keep it well below CHILD_NOTICE_HOLD_MS, so the fallback joins the
 *  Stop hook's notice in the manager's queue and the two go out as one. */
export const COMPLETE_FALLBACK_DELAY_TICKS = 3;

/** Maximum notification interval in ticks (768 ticks * 5s = 3840s = 64 minutes) */
export const MAX_NOTIFY_TICKS = 768;

/** Max manager/spawner reminders sent per waiting/unknown episode before the
 *  watchdog goes silent (avoids overnight spam the manager cannot act on). */
export const MAX_MANAGER_NOTIFICATIONS = 5;

/** Recovery threshold for rate limits — matches ib bash's recovery_threshold (5%) */
const RATE_LIMIT_RECOVERY_THRESHOLD = 5;

/** A window at this percentage is full, so its limit is still in force. */
const FULL_WINDOW_PCT = 100;

/**
 * Gap before each "Usage has refreshed" nudge when the usage reading looks clear
 * but no window was seen to reset: 1m, 2m, 5m, 10m, 20m, 40m, then hourly. The
 * Nth nudge of an episode (1-indexed) waits BACKOFF_MS[min(N-1, len-1)].
 *
 * The reading can't show everything that stops an agent: Opus, Sonnet and Fable
 * limits have no window in it, and limit text in an agent's own output sets
 * rate_limited with no limit in force. So nudging continues, but slowly. The
 * first gap means a passing false match usually gets no nudge at all.
 */
export const RATE_LIMIT_NUDGE_BACKOFF_MS: readonly number[] = [
  60_000, 120_000, 300_000, 600_000, 1_200_000, 2_400_000, 3_600_000,
];

/**
 * Lazy thunk so handlers that don't need allAgents skip the disk read;
 * per-tick memoized + TTL-cached (ALL_AGENTS_TTL_MS).
 */
export type GetAllAgents = () => Promise<Agent[]>;

/**
 * State handler function signature — called on each tick for each agent.
 * `tickOutput` is the pane capture the per-agent loop took THIS tick; a
 * handler reads it instead of starting another tmux client. It is undefined
 * on the test-only global `tick()` path, which takes no capture.
 */
export type StateHandler = (
  agent: Agent,
  tracker: AgentTracker,
  getAllAgents: GetAllAgents,
  tickOutput?: string,
) => Promise<void>;

/** Registry of state handlers keyed by AgentState */
const stateHandlers = new Map<AgentState, StateHandler>();

/** Register a handler for a given agent state */
export function registerStateHandler(state: AgentState, handler: StateHandler): void {
  stateHandlers.set(state, handler);
}

// ---------------------------------------------------------------------------
// Test injection
// ---------------------------------------------------------------------------

/** Spawn context for watchdog operations */
export const spawnCtx = new SpawnContext();

/** Override spawn runner for testing (used by rate limit bypass). */
export function setWatchdogSpawnRunner(runner: SpawnFn): void {
  spawnCtx.set(runner);
}

/** Reset spawn runner to default. */
export function resetWatchdogSpawnRunner(): void {
  spawnCtx.reset();
}

/** Overridable Claude usage reader (readClaudeUsage) for testing. */
let fetchUsageFn: () => Promise<UsageResult> = () => readClaudeUsage();

/** Override the Claude usage reader for testing. */
export function setWatchdogFetchUsage(fn: () => Promise<UsageResult>): void {
  fetchUsageFn = fn;
}

/** Reset the Claude usage reader to default. */
export function resetWatchdogFetchUsage(): void {
  fetchUsageFn = () => readClaudeUsage();
}

/** Overridable readConfig for testing. */
type ReadConfigFn = typeof readConfig;
let readConfigFn: ReadConfigFn = readConfig;

/** Override readConfig for testing. */
export function setWatchdogReadConfig(fn: ReadConfigFn): void {
  readConfigFn = fn;
}

/** Reset readConfig to default. */
export function resetWatchdogReadConfig(): void {
  readConfigFn = readConfig;
}

/** Overridable ack reader for testing. */
let readAckFn: (agentDir: string) => Promise<AgentAck | null> = readAgentAck;

/** Override the `ib ack` reader for testing. */
export function setWatchdogReadAck(fn: (agentDir: string) => Promise<AgentAck | null>): void {
  readAckFn = fn;
}

/** Reset the `ib ack` reader to default. */
export function resetWatchdogReadAck(): void {
  readAckFn = readAgentAck;
}

/** Overridable Date.now for testing. */
let nowFn: () => number = () => Date.now();

/** Override Date.now for testing. */
export function setWatchdogNow(fn: () => number): void {
  nowFn = fn;
}

/** Reset Date.now to default. */
export function resetWatchdogNow(): void {
  nowFn = () => Date.now();
}

// ---------------------------------------------------------------------------
// Tracker management
// ---------------------------------------------------------------------------

/**
 * Create a fresh tracker for a newly-seen agent.
 *
 * `lastCompactCheckMs` is initialized to `nowFn()` so the cooldown gate
 * (`now - lastCompactCheckMs >= COMPACT_CHECK_COOLDOWN_MS`) is NOT satisfied
 * on the very first tick after a tracker is created. This gives every newly-
 * tracked agent a `COMPACT_CHECK_COOLDOWN_MS` grace period before the first
 * eligibility check — important for freshly-resumed agents whose prior
 * transcript may already exceed `autoCompactThreshold`.
 */
export function createTracker(): AgentTracker {
  return {
    previousState: null,
    waitCounter: 0,
    notifyInterval: INITIAL_NOTIFY_TICKS,
    notifyCount: 0,
    completionNotified: false,
    completeCounter: 0,
    completedAt: undefined,
    autoRetireAttemptedAt: null,
    acked: false,
    rateLimitBypassed: false,
    rateLimitNudges: 0,
    rateLimitGapStartMs: 0,
    rateLimitHighSessionPct: null,
    rateLimitHighWeeklyPct: null,
    compactState: { compactSent: false },
    lastCompactCheckMs: nowFn(),
    autopromptState: createAutopromptState(),
    apiErrorRetries: 0,
    apiErrorLastAtMs: 0,
    apiErrorRateLimited: false,
  };
}

/** The gap before the next nudge of the current rate_limited episode. */
function currentRateLimitGapMs(tracker: AgentTracker): number {
  const index = Math.min(tracker.rateLimitNudges, RATE_LIMIT_NUDGE_BACKOFF_MS.length - 1);
  return RATE_LIMIT_NUDGE_BACKOFF_MS[index] as number;
}

/**
 * Note a tick outside rate_limited. A nudge usually leaves the state for a moment,
 * until the next rejection brings the banner back, so one tick must not undo the
 * backoff: once a nudge has gone out, the schedule starts over only when the next
 * nudge would have been due. Before the first nudge there is no backoff to keep,
 * and limit text that comes and goes must not add up to a first nudge. The highs
 * clear at once: kept, they would read a later window's lower reading as a reset in
 * the next episode.
 */
function noteOutsideRateLimit(tracker: AgentTracker, now: number): void {
  tracker.rateLimitHighSessionPct = null;
  tracker.rateLimitHighWeeklyPct = null;
  if (tracker.rateLimitNudges === 0 || now - tracker.rateLimitGapStartMs >= currentRateLimitGapMs(tracker)) {
    tracker.rateLimitNudges = 0;
    tracker.rateLimitGapStartMs = 0;
  }
}

/** Per-agent tracking map: agentId -> tracker */
const trackers = new Map<string, AgentTracker>();

/** Get the tracker for an agent, creating one if it doesn't exist */
export function getTracker(agentId: string): AgentTracker {
  let tracker = trackers.get(agentId);
  if (!tracker) {
    tracker = createTracker();
    trackers.set(agentId, tracker);
  }
  return tracker;
}

/** Get all current trackers (for testing/inspection) */
export function getAllTrackers(): ReadonlyMap<string, AgentTracker> {
  return trackers;
}

/** Clear all trackers (for testing) */
export function clearTrackers(): void {
  trackers.clear();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Find an agent by ID in the agents list.
 * Used to look up a manager agent for sending notifications.
 */
function spawnerChildAddress(agent: Agent, allAgents: Agent[]): string {
  return spawnerChildTarget(agent, allAgents) ?? `${agent.id} (repo ${agent.repoPath})`;
}

/** The address a spawner passes to `ib`, or null when the child's repo is not registered. */
function spawnerChildTarget(agent: Agent, allAgents: Agent[]): string | null {
  if (sameRepoPath(agent.repoPath, agent.meta.spawned_by?.repo_path)) return agent.id;
  // The per-agent watchdog constructs its own Agent without registry metadata.
  const repo = agent.repoRegistryName || findAgent(allAgents, agent.id, agent.repoPath)?.repoRegistryName;
  return repo ? `@${repo}/${agent.id}` : null;
}

/**
 * End a waiting or complete notice with the `ib ack` that silences it (SPEC
 * §8.5.2). Agent IDs and registry names need no shell quoting. With no
 * resolvable target the notice is left as it is.
 */
export function withAckHint(notice: string, target: string | null): string {
  return target ? `${notice}. Use \`ib ack ${target}\` to silence future nudges.` : notice;
}

function findAgent(agents: Agent[], id: string, repoPath: string | null): Agent | undefined {
  for (const agent of agents) {
    if (agent.id === id && sameRepoPath(agent.repoPath, repoPath)) return agent;
    // Search children recursively
    const found = findAgent(agent.children, id, repoPath);
    if (found) return found;
  }
  return undefined;
}

function geminiSession(agent?: Agent): string | undefined {
  return agent && metadataCliOrClaude(agent.meta.model) === "agy" ? agent.meta.tmux_session || undefined : undefined;
}

function noticeOptions(subject: Agent, queueGuard?: LocalQueueGuard, manager?: Agent, child?: ChildNotice) {
  return { fromAgent: WATCHDOG_SENTINEL, queueGuard, watchdogNotice: { geminiSession: geminiSession(subject), managerSession: geminiSession(manager), child } };
}

/** What the recipient's watchdog needs to hold, recheck and merge this notice (SPEC §8.5.3). */
function childNotice(agent: Agent, state: ChildNotice["state"], address: string, ackTarget: string | null, reminder?: string): ChildNotice {
  return { id: agent.id, repoPath: agent.repoPath, state, address, reminder, ackHint: ackTarget !== null };
}

/**
 * Send a watchdog notification to the agent's manager.
 *
 * Returns `true` when the manager's notification was accepted for delivery.
 * Returns `"rate_limited"` if the manager's quota screen suppresses it, or
 * `false` if the agent has no manager, the manager cannot be found
 * in the snapshot, or delivery failed. Callers use this result when deciding
 * whether to advance the notification schedule.
 */
export async function notifyManager(
  agent: Agent,
  message: string,
  allAgents: Agent[],
  queueGuard?: LocalQueueGuard,
  child?: ChildNotice,
): Promise<boolean | "rate_limited"> {
  const managerId = agent.meta.manager;
  if (!managerId) return false;

  const manager = findAgent(allAgents, managerId, agent.repoPath);
  if (!manager) return false;

  try {
    const result = await sendMessage(manager, message, noticeOptions(agent, queueGuard, undefined, child));
    return result.quotaSuppressed ? "rate_limited" : result.ok;
  } catch {
    return false;
  }
}

/**
 * Send a watchdog notification to the agent's spawner.
 *
 * Routing:
 *   - `@system` with no repository → sendToSystemCoordinator, the same
 *     system coordinator delivery path `ib send @system` uses
 *   - `@<coordinator id>` → look up the registered repo at `repo_path`, find
 *     its current per-repo coordinator by agentType, sendMessage (the id in
 *     the sentinel is not used)
 *   - real agent_id → findAgent + sendMessage (existing path)
 *
 * Returns `true` when the spawner's notification was accepted for delivery.
 * Returns `false` if the agent has no spawned_by, the spawner is also the manager,
 * the spawner cannot be resolved, the underlying delivery reported failure,
 * or any unexpected error was thrown during routing. Callers use this result
 * when deciding whether to advance the notification schedule.
 *
 * Error policy: all three branches behave the same — never throw, always
 * return a boolean. Wrap each branch in try/catch so an unexpected disk
 * error in one branch can never crash the watchdog or be mistaken for
 * "delivered".
 */
export async function notifySpawner(
  agent: Agent,
  message: string,
  allAgents: Agent[],
  queueGuard?: LocalQueueGuard,
  child?: ChildNotice,
): Promise<boolean> {
  const spawner = agent.meta.spawned_by;
  if (!spawner) return false;
  // A real agent ID can name both roles in the same repo.
  if (spawner.agent_id === agent.meta.manager && sameRepoPath(agent.repoPath, spawner.repo_path)) return false;
  const manager = agent.meta.manager ? findAgent(allAgents, agent.meta.manager, agent.repoPath) : undefined;
  const sendOptions = noticeOptions(agent, queueGuard, manager, child);

  // A repo coordinator in a folder named system also uses the @system sentinel.
  if (spawner.agent_id === "@system" && spawner.repo_path === null) {
    try {
      const { sendToSystemCoordinator } = await import("./index");
      const result = await sendToSystemCoordinator(message, sendOptions);
      return result.ok;
    } catch { /* swallowed unexpected error counts as delivery failure */
      return false;
    }
  }

  // @<coordinator id> → resolve to the current per-repo coordinator of repo_path.
  if (spawner.agent_id.startsWith("@")) {
    try {
      const repo = (await listReposFn()).find((entry) => sameRepoPath(entry.path, spawner.repo_path));
      if (!repo) return false;
      const { checkCoordinatorExists } = await import("./coordinator");
      const coordStatus = await checkCoordinatorExists(repo.path);
      if (!coordStatus.exists) return false;
      if (coordStatus.agentId === agent.meta.manager && sameRepoPath(agent.repoPath, repo.path)) return false;
      const coordinator = findAgent(allAgents, coordStatus.agentId, spawner.repo_path);
      if (!coordinator) return false;
      const result = await sendMessage(coordinator, message, sendOptions);
      return result.ok;
    } catch { /* swallowed unexpected error counts as delivery failure */
      return false;
    }
  }

  // Real agent ID — existing path.
  try {
    const spawnerAgent = findAgent(allAgents, spawner.agent_id, spawner.repo_path);
    if (!spawnerAgent) return false;
    const result = await sendMessage(spawnerAgent, message, sendOptions);
    return result.ok;
  } catch {
    return false;
  }
}

/**
 * Send a single literal key to a tmux session. Used for the agy survey overlay
 * dismiss (`0` selects `[0] Skip`) — a menu hotkey, so no trailing Enter. The
 * key is sent with `-l` (literal) so tmux does not interpret it as a key name.
 */
async function sendTmuxKey(tmuxSession: string, key: string): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }
  try {
    const proc = spawnCtx.runner(
      ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), "-l", key],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/** Send Enter to a tmux session to dismiss a dialog. */
async function sendTmuxEnter(tmuxSession: string): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }
  try {
    const proc = spawnCtx.runner(
      ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), "Enter"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/**
 * Send a startup-prompt accept sequence (e.g. `Down Enter`, `Up Up Enter`) to a
 * tmux session in ONE `send-keys` call. One call keeps the keys in order with no
 * other write interleaved between them; it does NOT by itself guarantee every
 * key lands on the same side of Claude's ~150ms input-refusal window (tmux still
 * delivers distinct key events). The safety comes from the authoritative
 * visible-pane re-check immediately before this send plus the >=POLL_INTERVAL_MS
 * settle before the next attempt. Unlike the bare-ESC compact cancel, arrow keys
 * are unambiguous CSI sequences and are NOT coalesced when sent together.
 */
async function sendTmuxKeys(tmuxSession: string, keys: string[]): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }
  try {
    const proc = spawnCtx.runner(
      ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), ...keys],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

/**
 * Send three Escape keys to cancel a just-started compaction and clear
 * `/compact`. Each Escape is sent as its OWN `send-keys` call with a settle
 * gap between them (see COMPACT_CANCEL_ESCAPE_GAP_MS): bursting three ESC bytes
 * in one call gets them coalesced by the TUI's escape-sequence disambiguation
 * timeout, so only the first (compaction-cancel) lands and `/compact` is left
 * in the input box.
 */
async function sendTmuxCompactCancel(tmuxSession: string): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }
  try {
    for (let i = 0; i < 3; i++) {
      if (i > 0 && COMPACT_CANCEL_ESCAPE_GAP_MS > 0) await sleepFn(COMPACT_CANCEL_ESCAPE_GAP_MS);
      const proc = spawnCtx.runner(
        ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), "Escape"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      if (exitCode !== 0) return false;
    }
    return true;
  } catch { /* expected: tmux not running or session gone */
    return false;
  }
}

// ---------------------------------------------------------------------------
// Built-in state handlers
// ---------------------------------------------------------------------------

/**
 * `ib ack` (SPEC §8.5.2): true when the agent's current `state` has been
 * acknowledged, so the handler must send no notice to any recipient. Read
 * from disk so an ack is visible on the next poll and survives a restart.
 *
 * If a previously seen ack no longer applies, restart the schedule from
 * reminder 1/5 or the 15s completion delay. A state change can drop the ack
 * between polls, leaving the same state when the watchdog next reads it.
 */
async function ackSuppresses(
  agent: Agent,
  tracker: AgentTracker,
  state: "waiting" | "complete",
): Promise<boolean> {
  let ack: AgentAck | null = null;
  try {
    ack = await readAckFn(agentStorageDir(agent));
  } catch { /* unreadable → not acknowledged; notices keep their schedule */ }
  const covered = ack?.state === state;
  if (tracker.acked && !covered) {
    tracker.waitCounter = 0;
    tracker.notifyInterval = INITIAL_NOTIFY_TICKS;
    tracker.notifyCount = 0;
    tracker.completionNotified = false;
    tracker.completeCounter = 0;
  }
  tracker.acked = covered;
  return covered;
}

/** Check for an ack after recipient lookup and queue lock acquisition. */
export function notificationAckGuard(isAcknowledged: () => Promise<boolean>): LocalQueueGuard {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    async beforeAppend() {
      if (await isAcknowledged()) controller.abort(new Error("Notification suppressed by ib ack"));
    },
  };
}

/**
 * Handler for "waiting" state.
 * Increments wait counter. After threshold, notifies manager and distinct
 * spawner, or writes to the operator watch log for agents with neither.
 * Backoff: 4m -> 8m -> 16m -> 32m -> 64m, then stop.
 *
 * Work-in-flight suppression (SPEC §8.5.1):
 *   If the agent has a direct background shell OR at least one direct child
 *   that is actively doing work (meta.state === "running" OR recently created),
 *   suppress BOTH notifyManager and notifySpawner AND pause the counter.
 *
 *   The background-shell check here is deliberately redundant: the resolver
 *   override in resolveWatchdogState() already reclassifies waiting+bg as
 *   "running", so handleWaiting typically isn't dispatched to in that case.
 *   This belt-and-braces check guards against a future refactor that
 *   removes the resolver override — do NOT delete it as dead code.
 *
 *   The check reads the capture the per-agent loop took this tick
 *   (`tickOutput`): a second capture here started one more tmux client every
 *   waiting tick for the same answer. Only the test-only global `tick()`
 *   path, which has no tick capture, captures here.
 *
 *   Counter is checked BEFORE `waitCounter++` so suppression pauses the
 *   counter at its previous value; it resumes when suppression lifts,
 *   preserving any in-flight backoff (`notifyInterval`).
 */
async function handleWaiting(
  agent: Agent,
  tracker: AgentTracker,
  getAllAgents: GetAllAgents,
  tickOutput?: string,
): Promise<void> {
  const tmuxSession = agent.meta.tmux_session;
  let bgActive = false;
  if (tickOutput !== undefined) {
    bgActive = hasBackgroundTasks(tickOutput);
  } else if (tmuxSession && isValidTmuxSession(tmuxSession)) {
    try {
      const output = await watchdogCaptureTmuxFn(tmuxSession);
      bgActive = output !== null && hasBackgroundTasks(output);
    } catch { /* treat capture failures as not-bg-active */ }
  }

  // Fast path: bg-active waiters are common steady state — return before
  // touching the snapshot to keep the per-tick cost at ~0 disk reads.
  if (bgActive) return;

  // Flat-filter on meta.manager — see loadAllAgentsForNotification: the
  // per-agent watchdog does NOT call buildAgentTree(), so agent.children is
  // empty. A future maintainer must not replace this with an agent.children
  // walk or the CLI watchdog path will silently break.
  const allAgents = await getAllAgents();
  if (anyChildActive(agent, allAgents)) return;
  if (await ackSuppresses(agent, tracker, "waiting")) return;

  tracker.waitCounter++;

  if (tracker.waitCounter >= tracker.notifyInterval) {
    // Cap reached: go silent for the rest of this waiting/unknown episode.
    // Still advance the backoff (reset counter, double interval) so we don't
    // re-enter this block every tick. notifyCount resets to 0 when the agent
    // leaves the backoff states (processAgents / per-agent loop), which
    // re-arms the reminder budget for the next episode.
    if (tracker.notifyCount >= MAX_MANAGER_NOTIFICATIONS) {
      tracker.waitCounter = 0;
      tracker.notifyInterval = Math.min(tracker.notifyInterval * 2, MAX_NOTIFY_TICKS);
      return;
    }

    const position = `reminder ${tracker.notifyCount + 1}/${MAX_MANAGER_NOTIFICATIONS}`;
    const reminder = `recently started waiting for input (${position})`;
    let notified: boolean;
    if (!agent.meta.manager && !agent.meta.spawned_by) {
      logToWatchLog(`[watchdog] Agent ${agent.id} in ${agent.repoPath} ${reminder}`);
      notified = true;
    } else {
      const queueGuard = notificationAckGuard(() => ackSuppresses(agent, tracker, "waiting"));
      const managerNotified = await notifyManager(
        agent,
        withAckHint(`Your subtask ${agent.id} ${reminder}`, agent.id),
        allAgents,
        queueGuard,
        childNotice(agent, "waiting", agent.id, agent.id, position),
      );
      // Pause the shared budget while the manager is blocked. A distinct
      // spawner cannot use up all five reminders on the manager's behalf.
      if (tracker.acked || managerNotified === "rate_limited") return;
      const address = spawnerChildAddress(agent, allAgents);
      const target = spawnerChildTarget(agent, allAgents);
      const spawnerNotified = !!agent.meta.spawned_by && await notifySpawner(
        agent,
        withAckHint(`Agent ${address} you spawned ${reminder}`, target),
        allAgents,
        queueGuard,
        childNotice(agent, "waiting", address, target, position),
      );
      if (tracker.acked) return;
      notified = managerNotified || spawnerNotified;
    }

    // Either delivery advances the shared schedule. An unavailable recipient
    // must not cause the other recipient to get the same reminder every tick.
    // Retry next tick if there were recipients but none accepted the reminder.
    if (notified) {
      tracker.waitCounter = 0;
      tracker.notifyInterval = Math.min(tracker.notifyInterval * 2, MAX_NOTIFY_TICKS);
      tracker.notifyCount++;
    } else {
      // Hold the counter just below the threshold so we retry on the next
      // tick instead of waiting for the (now-doubled) interval.
      tracker.waitCounter = Math.max(0, tracker.notifyInterval - 1);
    }
  }
}

/**
 * Handler for "unknown" state.
 * Same exponential backoff as waiting — agent may need attention.
 * On first transition into unknown, saves tmux output to debug-logs/ (matches bash watchdog).
 */
async function handleUnknown(agent: Agent, tracker: AgentTracker, getAllAgents: GetAllAgents): Promise<void> {
  // Save debug log on transition into unknown state (not on every tick)
  if (tracker.previousState !== "unknown") {
    await saveUnknownDebugLog(agent);
  }

  tracker.waitCounter++;

  if (tracker.waitCounter >= tracker.notifyInterval) {
    // Cap reached: go silent for the rest of this waiting/unknown episode.
    // notifyCount resets when the agent leaves the backoff states — see
    // handleWaiting for the shared rationale. This block predates resolving
    // allAgents so we skip the snapshot read entirely when silenced.
    if (tracker.notifyCount >= MAX_MANAGER_NOTIFICATIONS) {
      tracker.waitCounter = 0;
      tracker.notifyInterval = Math.min(tracker.notifyInterval * 2, MAX_NOTIFY_TICKS);
      return;
    }

    // Only resolve allAgents when we actually need to notify — most ticks in
    // unknown state increment the counter without notifying.
    const allAgents = await getAllAgents();
    // Human-facing reminder number (1-based) for the capped counter.
    const reminderNum = tracker.notifyCount + 1;
    // Notify the manager when assigned, otherwise notify the spawner.
    let notified = false;
    if (agent.meta.manager) {
      notified = (await notifyManager(
        agent,
        `Your subtask ${agent.id} state is unknown - may need attention (reminder ${reminderNum}/${MAX_MANAGER_NOTIFICATIONS})`,
        allAgents,
      )) === true;
    } else if (agent.meta.spawned_by) {
      notified = await notifySpawner(
        agent,
        `Agent ${spawnerChildAddress(agent, allAgents)} you spawned has an unknown state - may need attention (reminder ${reminderNum}/${MAX_MANAGER_NOTIFICATIONS})`,
        allAgents,
      );
    } else {
      notified = true;
    }

    // Backoff only advances on successful delivery — see handleWaiting.
    // notifyCount advances only on delivery so a failed send retries the same
    // reminder number rather than burning one of the 10.
    if (notified) {
      tracker.waitCounter = 0;
      tracker.notifyInterval = Math.min(tracker.notifyInterval * 2, MAX_NOTIFY_TICKS);
      tracker.notifyCount++;
    } else {
      tracker.waitCounter = Math.max(0, tracker.notifyInterval - 1);
    }
  }
}

/** Create only the debug subdirectory. Teardown can remove its parent during a capture. */
async function writeDebugCapture(agentDir: string, filename: string, output: string): Promise<void> {
  const debugDir = join(agentDir, "debug-logs");
  try { await mkdir(debugDir); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  await writeFile(join(debugDir, filename), output);
}

/**
 * Save tmux output to a debug log file when an agent transitions to unknown state.
 * Matches bash behavior: saves to `debug-logs/watchdog-<timestamp>-unknown.txt`
 * in the agent's directory.
 */
async function saveUnknownDebugLog(agent: Agent): Promise<void> {
  const tmuxSession = agent.meta.tmux_session;
  if (!tmuxSession) return;
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name for agent ${agent.id}: ${tmuxSession}`);
    return;
  }

  try {
    const output = await captureTmuxOutput(tmuxSession);
    if (output === null) return;

    const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
    const timestamp = Math.floor(nowFn() / 1000);
    await writeDebugCapture(agentDir, `watchdog-${timestamp}-unknown.txt`, output);

    await logAgent(agentDir, `[watchdog] Debug log saved: debug-logs/watchdog-${timestamp}-unknown.txt`);
  } catch { /* best-effort — don't crash watchdog */ }
}

// ---------------------------------------------------------------------------
// Auto-retire on completion (SPEC §21.3)
// ---------------------------------------------------------------------------

/**
 * How long, in seconds, `complete` must have been the stored state before an
 * auto-retire runs (compared against `meta.state_updated_at`, epoch seconds).
 *
 * The Stop hook writes `complete` BEFORE it checks for uncommitted changes and
 * unfinished sub-agents; when it finds either, it queues a reminder and writes
 * `running` (src/hooks/agent-status.ts). For that moment meta.json says
 * `complete` about an agent that is about to keep working. One poll interval
 * is far longer than that window, so a `complete` this old is the hook's last
 * word.
 */
export const AUTO_RETIRE_SETTLE_SECONDS = POLL_INTERVAL_MS / 1000;

/** How one auto-retire ended. */
export interface AutoRetireResult {
  /** `ib retire` exited 0. */
  ok: boolean;
  /** Its exit code; null when it could not be started. */
  exitCode: number | null;
  /** Its stdout and stderr, or the reason it could not be started. */
  output: string;
}

/** Starts the detached `ib retire`. Injectable so tests never start an entry point. */
export type AutoRetireSpawn = (
  argv: string[],
  opts: { cwd: string; stdin: "ignore"; stdout: number; stderr: number; detached: true },
) => { exited: Promise<number> };

const defaultAutoRetireSpawn: AutoRetireSpawn = (argv, opts) => Bun.spawn(argv, opts);
let autoRetireSpawnFn: AutoRetireSpawn = defaultAutoRetireSpawn;

/** Override the auto-retire spawn for testing. */
export function setWatchdogAutoRetireSpawn(fn: AutoRetireSpawn): void {
  autoRetireSpawnFn = fn;
}

/** Reset the auto-retire spawn to default. */
export function resetWatchdogAutoRetireSpawn(): void {
  autoRetireSpawnFn = defaultAutoRetireSpawn;
}

/**
 * Retire the watchdog's OWN agent by running `ib retire <id> --force` as a
 * detached process (its own session), from the agent's repo so the bare id
 * resolves there, and waiting for it to exit.
 *
 * Not in-process, as the lifecycle broker does for a CHILD: a teardown inside
 * this process would be cut short when this process is signalled, and the
 * teardown itself causes the signals. The watchdog is a `tmux run-shell` job,
 * and a tmux server that exits with its last session — this agent's — signals
 * its jobs (buildTmuxHelperScript forwards that SIGTERM to us). `ib watch`'s
 * cleanup of stopped agents (reapOrphanedClaude) SIGTERMs `watchdog_pid` once
 * the agent looks stopped, which it does from the tmux kill until the archive
 * deletes meta.transient.json. The watchdog only survives its first SIGTERM
 * (`process.once`), so two of them would kill it halfway through a teardown.
 * A detached process is no tmux job and its PID is in no meta file, so neither
 * signal reaches it, and the retire finishes even if this watchdog dies while
 * waiting.
 *
 * The output goes to a file in a fresh private temp directory, not a pipe (a
 * pipe breaks if this watchdog dies first) and not the agent dir (the agent
 * can write there, and this process is unsandboxed).
 */
async function runAutoRetire(agent: Agent): Promise<AutoRetireResult> {
  let tempDir: string | undefined;
  try {
    tempDir = mkdtempSync(join(tmpdir(), "ib-auto-retire-"));
    const outputPath = join(tempDir, "output");
    const fd = openSync(outputPath, "wx");
    let proc: { exited: Promise<number> };
    try {
      proc = autoRetireSpawnFn(["ib", "retire", agent.id, "--force"], {
        cwd: agent.repoPath,
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
        detached: true,
      });
    } finally {
      // The child holds its own copy of the descriptor.
      closeSync(fd);
    }
    const exitCode = await proc.exited;
    const output = (await Bun.file(outputPath).text().catch(() => "")).trim();
    return { ok: exitCode === 0, exitCode, output };
  } catch (err) {
    return { ok: false, exitCode: null, output: err instanceof Error ? err.message : String(err) };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Auto-retire (SPEC §21.3): retire an agent whose meta.json has
 * `auto_retire: true` once its `complete` state has settled. Called on every
 * complete tick; runs the retire at most once per complete episode, an
 * episode being one stored `complete` and its `state_updated_at`.
 *
 * meta.json is read here, right before the retire, and not taken from the
 * watchdog's startup copy (`agent.meta` in the per-agent loop), which can
 * predate the flag. That read also aborts the retire when the stored state is
 * no longer `complete`, or is too new to have settled; neither counts as an
 * attempt, so a later tick decides again.
 *
 * Returns true when the agent was retired; it is gone, so the caller skips the
 * rest of the complete handling.
 */
async function autoRetireIfRequested(agent: Agent, tracker: AgentTracker): Promise<boolean> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const { meta } = await readAgentMetaFn(agentDir);
  if (meta?.auto_retire !== true || meta.state !== "complete") return false;
  const completedAt = meta.state_updated_at ?? 0;
  if (tracker.autoRetireAttemptedAt === completedAt) return false;
  const ageSeconds = Math.floor(nowFn() / 1000) - completedAt;
  if (ageSeconds < AUTO_RETIRE_SETTLE_SECONDS) return false;

  // Retirement deletes the queue. Keep this agent available for a scheduled
  // user message, including one that is due but hasn't succeeded yet.
  const queued = await readOutbox(agentOutboxDir({ ...agent, meta }));
  if (queued.some(message => message.deliverAtMs !== undefined)) return false;
  if (isCodexBackedCli(metadataCliOrClaude(meta.model))) {
    if (queued.some(({ codexShellWakeup }) => codexShellWakeup?.sessionId === meta.transcript?.sessionId &&
        codexShellWakeup?.waitingSince === completedAt)) return false;
  }

  tracker.autoRetireAttemptedAt = completedAt;
  await logAgent(agentDir, `[watchdog] auto-retire: state is complete and auto_retire is on — running ib retire ${agent.id} --force`);
  const result = await runAutoRetire(agent);
  // On success the retire has logged its own steps ("Agent retired", ...) to
  // agent.log, archived that log and removed the agent dir: nothing to add.
  if (result.ok) return true;
  const how = result.exitCode === null ? "could not start" : `exit ${result.exitCode}`;
  const detail = result.output ? `: ${result.output.replace(/\s+/g, " ").slice(0, 500)}` : "";
  await logAgent(agentDir, `[watchdog] auto-retire failed (${how}) — leaving the agent as it is, no retry until it runs again${detail}`);
  return false;
}

/**
 * Handler for "complete" state.
 *
 * Delayed FALLBACK notification to manager/spawner. Sets completionNotified
 * flag; cleared on resume (running) and for a new completion (`completedAt`).
 *
 * The Claude Stop hook queues "just completed" for an active manager the moment
 * the agent completes (src/hooks/agent-status.ts). This handler covers what that
 * hook does not: a notice that was not queued, a Codex or Gemini agent, and an
 * agent with a spawner but no manager. It sends its own "recently completed"
 * after `COMPLETE_FALLBACK_DELAY_TICKS` (15s) of continuous complete state.
 * The manager's watchdog normally still holds the hook's notice then, and
 * delivers the two as one (src/child-notices.ts).
 *
 * `completeCounter` (NOT `waitCounter`, which is zeroed every complete tick by
 * processAgents / the live loop because `complete` is not a BACKOFF_STATE) times
 * the delay. It is reset on a fresh entry into complete (previousState !==
 * "complete"), for a new completion that no tick saw begin (`completedAt`), and
 * on entry to running (handleRunning).
 */
async function handleComplete(agent: Agent, tracker: AgentTracker, getAllAgents: GetAllAgents): Promise<void> {
  // Fresh entry into complete — start the fallback countdown from zero.
  // previousState is still last tick's value here (both loops update it AFTER
  // the handler runs), so this reliably detects the transition into complete.
  if (tracker.previousState !== "complete") {
    tracker.completeCounter = 0;
  }
  if (tracker.completedAt !== agent.meta.state_updated_at) {
    tracker.completedAt = agent.meta.state_updated_at;
    tracker.completionNotified = false;
    tracker.completeCounter = 0;
  }

  // A scheduled task's agent with auto_retire on: retired, nothing to report.
  // Before the ack check, so an ack does not hold back an auto-retire.
  // Serialize the decision with outbox delivery, which can send a shell
  // wakeup and move the agent to running before removing that queue record.
  if (await runSessionExclusive(agent.id, () => autoRetireIfRequested(agent, tracker))) return;

  // An acknowledgement covers the whole completion episode.
  if (await ackSuppresses(agent, tracker, "complete")) return;

  if (!tracker.completionNotified) {
    // Advance the countdown while still un-notified. Only fire the fallback
    // once the agent has been continuously complete for
    // COMPLETE_FALLBACK_DELAY_TICKS.
    tracker.completeCounter += 1;
    if (tracker.completeCounter < COMPLETE_FALLBACK_DELAY_TICKS) {
      return;
    }

    // Only resolve allAgents on the one-shot notification — subsequent ticks
    // in complete state hit the early return and never load the snapshot.
    const allAgents = await getAllAgents();
    const queueGuard = notificationAckGuard(() => ackSuppresses(agent, tracker, "complete"));
    // Notify the manager when assigned, otherwise notify the spawner.
    let notified = false;
    if (agent.meta.manager) {
      notified = (await notifyManager(
        agent,
        withAckHint(`Your subtask ${agent.id} recently completed`, agent.id),
        allAgents,
        queueGuard,
        childNotice(agent, "complete", agent.id, agent.id),
      )) === true;
    } else if (agent.meta.spawned_by) {
      const address = spawnerChildAddress(agent, allAgents);
      const target = spawnerChildTarget(agent, allAgents);
      notified = await notifySpawner(
        agent,
        withAckHint(`Agent ${address} you spawned recently completed`, target),
        allAgents,
        queueGuard,
        childNotice(agent, "complete", address, target),
      );
    } else {
      // No recipient — flag-set immediately so we don't retry forever.
      notified = true;
    }
    // Only set the one-shot flag when the notice was accepted: queued, or
    // delivered at once to a recipient without a live watchdog. After a
    // transient failure we want the next tick to retry.
    if (notified) {
      tracker.completionNotified = true;
    }
  }
}

/**
 * Handler for "running" state.
 * Resets counters (done by processAgents for all non-backoff states).
 * Clears completionNotified — matches ib bash (lines 14573-14578). Of the other
 * states, only a new completion does that too (handleComplete).
 */
async function handleRunning(_agent: Agent, tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  if (tracker.completionNotified) {
    tracker.completionNotified = false;
  }
  // Reset the complete-state fallback countdown alongside completionNotified so
  // a fresh completion (running -> ... -> complete) starts its 15s delay over.
  tracker.completeCounter = 0;
  tracker.rateLimitBypassed = false;
}

/**
 * Handler for "creating" state.
 * Agent still initializing — just reset rate limit bypass flag.
 * Does NOT clear completionNotified (matches ib bash).
 */
async function handleCreating(_agent: Agent, tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  tracker.rateLimitBypassed = false;
}

/**
 * Handler for "compacting" state.
 * Agent is compacting context — normal operation, just reset rate limit bypass flag.
 * Does NOT clear completionNotified (matches ib bash).
 */
async function handleCompacting(agent: Agent, tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  tracker.rateLimitBypassed = false;

  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const transient = await readAgentTransient(agentDir);
  const restartedAt = transient?.last_restarted_at_ms ?? null;
  if (!restartedAt || nowFn() - restartedAt > RESTART_COMPACT_CANCEL_WINDOW_MS) return;
  if ((transient?.restart_compact_escape_sent_at_ms ?? 0) >= restartedAt) return;

  const tmuxSession = agent.meta.tmux_session;
  if (!tmuxSession) return;

  const sent = await runSessionExclusive(agent.id, () => sendTmuxCompactCancel(tmuxSession));
  if (sent) {
    await updateAgentTransient(agentDir, (cur) => ({
      ...cur,
      restart_compact_escape_sent_at_ms: nowFn(),
    }));
    await logAgent(agentDir, "[watchdog] Detected compaction within 10s of restart — sent Escape Escape Escape");
  }
}

/** Maximum number of retry attempts for rate limit bypass */
export const RATE_LIMIT_MAX_RETRIES = 3;

/** Delay between retry attempts in milliseconds */
export const RATE_LIMIT_RETRY_DELAY_MS = 2_000;

/**
 * How far a usage reading must fall below the episode's high to count as a
 * window reset. The combined reading is the newest report
 * (src/claude-rate-limits.ts), which can dip a point or two with no reset:
 * sessions write adjacent values out of order, and same-second ties are
 * averaged. A reset falls much further (to 0% when the window ends, or from
 * near the limit to a low value after a manual reset).
 */
const RESET_MIN_FALL_PCT = 5;

function fellBelow(pct: number | null, high: number | null): boolean {
  return pct !== null && high !== null && high - pct >= RESET_MIN_FALL_PCT;
}

function highestOf(pct: number | null, high: number | null): number | null {
  if (pct === null) return high;
  return high === null ? pct : Math.max(pct, high);
}

/**
 * True when a rate-limited agent should be nudged on this tick.
 *
 * - A full window blocks the nudge: either window can stop an agent.
 * - A window that reset during the episode nudges right away, whatever the other
 *   window reads, as long as it isn't full. A reading at least
 *   RESET_MIN_FALL_PCT below the episode's high is taken as a reset; smaller
 *   falls are jitter between sessions' reports. A window past its `resets_at`
 *   reads as 0% by the clock alone. A manual limit reset keeps `resets_at` and
 *   lowers the newest report of the window (see `combineWindows` in
 *   src/claude-rate-limits.ts) only once some session reports after it, so if
 *   every session is stopped at the limit the reading stays full until the user
 *   prompts one. This doesn't rely on seeing 100%, because the last reading
 *   before a stop can be lower. Tearing down the agent that held the newest
 *   report can also lower the combined reading, which costs one false nudge;
 *   the real reset still nudges later.
 * - Otherwise the reading doesn't explain the stop. If it looks clear (session
 *   below the recovery threshold, or weekly alone with no 5-hour window on any
 *   record), nudge on the RATE_LIMIT_NUDGE_BACKOFF_MS schedule.
 */
function rateLimitNudgeIsDue(usage: UsageData, tracker: AgentTracker, now: number): boolean {
  const { sessionPct, weeklyPct } = usage;
  if (tracker.rateLimitGapStartMs === 0) tracker.rateLimitGapStartMs = now;

  const aWindowReset = fellBelow(sessionPct, tracker.rateLimitHighSessionPct)
    || fellBelow(weeklyPct, tracker.rateLimitHighWeeklyPct);
  tracker.rateLimitHighSessionPct = highestOf(sessionPct, tracker.rateLimitHighSessionPct);
  tracker.rateLimitHighWeeklyPct = highestOf(weeklyPct, tracker.rateLimitHighWeeklyPct);

  if ((sessionPct ?? 0) >= FULL_WINDOW_PCT || (weeklyPct ?? 0) >= FULL_WINDOW_PCT) return false;
  if (aWindowReset) return true;

  const looksClear = sessionPct !== null ? sessionPct < RATE_LIMIT_RECOVERY_THRESHOLD : weeklyPct !== null;
  if (!looksClear) return false;
  return now - tracker.rateLimitGapStartMs >= currentRateLimitGapMs(tracker);
}

/** The readings to show in a nudge, leaving out a session window that has ended. */
function describeUsage(usage: UsageData): string {
  const parts: string[] = [];
  if (usage.sessionPct !== null && !usage.sessionWindowEnded) parts.push(`session ${usage.sessionPct}%`);
  if (usage.weeklyPct !== null) parts.push(`weekly ${usage.weeklyPct}%`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/**
 * Handler for "rate_limited" state.
 * - 3-attempt retry loop: send Enter, wait 2s, check state, repeat if still rate_limited
 * - Read Claude plan usage; nudge the agent when rateLimitNudgeIsDue says so: right
 *   away after a reset, or on the backoff schedule when the reading looks clear
 */
async function handleRateLimited(agent: Agent, tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  // Bare Enter and usage-based recovery are specific to Claude. Gemini waits for its screen to clear.
  if (metadataCliOrClaude(agent.meta.model) !== "claude") return;

  const tmuxSession = agent.meta.tmux_session;

  if (tmuxSession && !isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name for agent ${agent.id}: ${tmuxSession}`);
    return;
  }

  // Bypass rate limit dialog on first detection with a 3-attempt retry loop
  // matching bash's bypass_rate_limit: send Enter, wait 2s, capture output,
  // check state via parseState, repeat if still rate_limited.
  if (!tracker.rateLimitBypassed && tmuxSession) {
    for (let attempt = 0; attempt < RATE_LIMIT_MAX_RETRIES; attempt++) {
      // Hold the session-write mutex for each bare Enter so it never interleaves
      // with an outbox drain's chunked send-keys/Enter. Each Enter is its own
      // atomic critical section; a drain may run BETWEEN attempts (that's a
      // separate complete write, not an interleave). runSessionExclusive is a
      // straight pass-through when the handler runs outside runPerAgentWatchdog
      // (e.g. the global tick() path / tests) where no concurrent drain exists.
      await runSessionExclusive(agent.id, () => sendTmuxEnter(tmuxSession));
      await watchdogSleepFn(RATE_LIMIT_RETRY_DELAY_MS);

      // Capture tmux output and check if still rate limited
      const output = await watchdogCaptureTmuxFn(tmuxSession);
      if (output !== null) {
        const result = parseState(output);
        if (result.state !== "rate_limited") {
          break; // Successfully dismissed
        }
      }
    }
    tracker.rateLimitBypassed = true;
  }

  // Check Claude plan usage to see if the agent should try to resume. The
  // reading combines every agent's statusline rate-limit record
  // (src/claude-rate-limits.ts).
  const usageResult = await fetchUsageFn();
  const usage = usageResult.data;
  const now = nowFn();
  if (!usageResult.error && usage && rateLimitNudgeIsDue(usage, tracker, now)) {
    await sendMessage(
      agent,
      `Usage has refreshed${describeUsage(usage)}. Please continue your task.`,
      { fromAgent: WATCHDOG_SENTINEL },
    );
    tracker.rateLimitNudges++;
    tracker.rateLimitGapStartMs = now;
    // Start over from this reading, so the same reset can't nudge twice.
    tracker.rateLimitHighSessionPct = usage.sessionPct;
    tracker.rateLimitHighWeeklyPct = usage.weeklyPct;
    // Reset bypass flag so next rate-limit episode will re-bypass
    tracker.rateLimitBypassed = false;
  }
}

/**
 * Handler for "stopped" state.
 * No-op — counter reset is handled by processAgents for all non-backoff states.
 */
async function handleStopped(_agent: Agent, _tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  // No-op
}

/**
 * Handler for "api_terms" state.
 *
 * Claude refused the request because it appears to violate Anthropic's Usage
 * Policy. This is terminal: retrying with the same prompt will not recover,
 * and the user must edit the prompt or start a new session. No-op handler —
 * the agent stays in api_terms until the user intervenes.
 */
async function handleApiTerms(_agent: Agent, _tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  // No-op — surface to the user, do not retry.
}

/**
 * Handler for "api_safeguard" state.
 *
 * The model's input-safety classifier flagged the request (a "model safeguard"
 * rejection, e.g. Fable's). This is terminal for the current prompt: retrying
 * the same message just re-triggers the safeguard. Unlike a genuine Usage-Policy
 * violation (`api_terms`), this is usually a probabilistic false positive on
 * safe content, and the remediation is to edit the message or switch models
 * (with /model). No-op handler — the agent stays in api_safeguard until the user
 * intervenes.
 */
async function handleApiSafeguard(_agent: Agent, _tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  // No-op — surface to the user, do not retry.
}

/** Maximum number of "please retry" nudges per api_error episode */
export const API_ERROR_MAX_RETRIES = 20;

/**
 * Exponential backoff schedule in milliseconds between consecutive
 * "please retry" nudges within a single api_error episode. The Nth
 * retry (1-indexed) uses delay BACKOFF_MS[min(N-1, len-1)].
 * Sequence: 1s, 2s, 5s, 10s, 20s, 40s, 80s, 160s, 300s (cap).
 * Index 0 is the gap BEFORE the first retry (so a fresh episode now
 * waits 1s before the first nudge instead of firing on the detection tick).
 */
export const API_ERROR_BACKOFF_MS: readonly number[] = [
  1_000, 2_000, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000,
];

/**
 * Index into API_ERROR_BACKOFF_MS used for the FIRST retry of an
 * episode whose api_error variant is "server is temporarily limiting
 * requests" (a server-side throttle, not the usage limit). Skips the
 * 1s and 2s steps and starts at 5s because the upstream service is
 * already explicitly asking us to back off.
 */
export const API_ERROR_RATE_LIMITED_START_INDEX = 2;

/**
 * Handler for "api_error" state.
 *
 * Claude has displayed a transient API error (e.g. "Stream idle timeout",
 * 5xx, connection error) and is idling waiting for the user to type
 * "please retry". We do that automatically, capped at API_ERROR_MAX_RETRIES
 * per episode and rate-limited by an exponential backoff schedule
 * (API_ERROR_BACKOFF_MS) so we don't loop hot on a persistent outage.
 *
 * The server-side "temporarily limiting requests" variant starts the schedule
 * at a longer initial delay (API_ERROR_RATE_LIMITED_START_INDEX) since the
 * upstream service is explicitly asking us to slow down.
 *
 * Counter reset for this state happens in processAgents: when any non-api_error
 * state is observed, we clear the retry counters so a successful recovery
 * (or a different transient state) starts the next episode from zero.
 */
async function handleApiError(agent: Agent, tracker: AgentTracker, _getAllAgents: GetAllAgents): Promise<void> {
  // Phase 6: "please retry" is claude-specific UX (typed into claude's TUI in
  // response to its api-error idle prompt). Codex retry-limit and model-capacity
  // detection is display-only; automatic recovery is not enabled. Skip for non-claude
  // agents. agy (D10) is covered by the same `!== "claude"`
  // gate — its api_error strings aren't captured yet, so api_error stays
  // `unknown` for agy and this retry path is a no-op.
  if (metadataCliOrClaude(agent.meta.model) !== "claude") return;

  const now = nowFn();

  // First tick of a new episode: capture the variant, set the "due" anchor to
  // `now`, and return WITHOUT sending a nudge. The first nudge will fire on a
  // subsequent tick once the appropriate backoff delay has elapsed. We defer
  // even non-rate-limited episodes by API_ERROR_BACKOFF_MS[0] (1s) so every
  // episode begins with the 1s -> 2s -> 5s -> ... schedule.
  if (tracker.apiErrorLastAtMs === 0 && tracker.apiErrorRetries === 0) {
    const tmuxSession = agent.meta.tmux_session;
    if (tmuxSession && isValidTmuxSession(tmuxSession)) {
      const output = await watchdogCaptureTmuxFn(tmuxSession);
      tracker.apiErrorRateLimited = output !== null && isApiErrorRateLimited(output);
    } else {
      tracker.apiErrorRateLimited = false;
    }
    tracker.apiErrorLastAtMs = now;
    return;
  }

  if (tracker.apiErrorRetries >= API_ERROR_MAX_RETRIES) {
    // One-shot log on the tick we hit the cap so user knows we backed off.
    if (tracker.previousState !== "api_error") {
      const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
      try {
        await logAgent(agentDir, `[watchdog] api_error: hit MAX_RETRIES (${API_ERROR_MAX_RETRIES}) — leaving agent for user intervention`);
      } catch { /* best-effort */ }
    }
    return;
  }

  // The schedule index for the NEXT nudge is startIndex + apiErrorRetries,
  // capped at the last index of the table. startIndex accounts for the
  // rate-limited variant skipping the early shorter delays.
  const startIndex = tracker.apiErrorRateLimited ? API_ERROR_RATE_LIMITED_START_INDEX : 0;
  const scheduleIndex = Math.min(startIndex + tracker.apiErrorRetries, API_ERROR_BACKOFF_MS.length - 1);
  // scheduleIndex is clamped above to a valid index, so the lookup is safe.
  const requiredDelay = API_ERROR_BACKOFF_MS[scheduleIndex] as number;

  if (now - tracker.apiErrorLastAtMs < requiredDelay) {
    // Too soon since last anchor — skip this tick.
    return;
  }

  tracker.apiErrorLastAtMs = now;
  tracker.apiErrorRetries++;
  await sendMessage(agent, "please retry", { fromAgent: WATCHDOG_SENTINEL });
}

// Register built-in handlers
registerStateHandler("waiting", handleWaiting);
registerStateHandler("unknown", handleUnknown);
registerStateHandler("complete", handleComplete);
registerStateHandler("running", handleRunning);
registerStateHandler("creating", handleCreating);
registerStateHandler("compacting", handleCompacting);
registerStateHandler("rate_limited", handleRateLimited);
registerStateHandler("api_error", handleApiError);
registerStateHandler("api_terms", handleApiTerms);
registerStateHandler("api_safeguard", handleApiSafeguard);
registerStateHandler("stopped", handleStopped);

/** States that use the wait counter / backoff system */
const BACKOFF_STATES = new Set<AgentState>(["waiting", "unknown"]);

// ---------------------------------------------------------------------------
// Tick helper (used by state handler tests)
// ---------------------------------------------------------------------------

/** Recursively collect all agent IDs */
function collectIds(agents: Agent[], ids: Set<string>): void {
  for (const agent of agents) {
    ids.add(agent.id);
    collectIds(agent.children, ids);
  }
}

/** Recursively process all agents through their state handlers */
async function processAgents(agents: Agent[], allAgents: Agent[]): Promise<void> {
  const getAllAgents: GetAllAgents = async () => allAgents;
  for (const agent of agents) {
    const tracker = getTracker(agent.id);
    const handler = stateHandlers.get(agent.state);

    if (handler) {
      await handler(agent, tracker, getAllAgents);
    }

    // Reset wait counter and backoff when transitioning away from backoff states.
    if (!BACKOFF_STATES.has(agent.state)) {
      tracker.waitCounter = 0;
      tracker.notifyInterval = INITIAL_NOTIFY_TICKS;
      tracker.notifyCount = 0;
    }

    // Reset api_error retry tracking when state has moved off api_error.
    // Any non-api_error tick clears the slate so the next episode starts fresh.
    if (agent.state !== "api_error") {
      tracker.apiErrorRetries = 0;
      tracker.apiErrorLastAtMs = 0;
      tracker.apiErrorRateLimited = false;
    }

    if (agent.state !== "rate_limited") noteOutsideRateLimit(tracker, nowFn());

    // Update previous state after handler runs
    tracker.previousState = agent.state;

    // Auto-compact check with per-agent cooldown
    if (agent.state === "running" || agent.state === "waiting") {
      const now = nowFn();
      if (now - tracker.lastCompactCheckMs >= COMPACT_CHECK_COOLDOWN_MS) {
        const priorCheckMs = tracker.lastCompactCheckMs;
        tracker.lastCompactCheckMs = now;
        try {
          const config = await readConfigFn();
          const thresholdEntry = config["autoCompactThreshold"];
          const threshold = thresholdEntry?.value as number | undefined;
          if (threshold != null && threshold > 0) {
            await checkAndCompact(agent, threshold, tracker.compactState, priorCheckMs);
          }
        } catch {
          // Config read or compact check failed — skip silently
        }
      }
      try {
        await checkAndAutoprompt(agent, tracker.autopromptState);
      } catch {
        // Autoprompt check failed — skip silently
      }
    }

    // Process children
    await processAgents(agent.children, allAgents);
  }
}

/**
 * Process a single tick for a list of agents.
 * Exported for testing — used by state handler tests.
 */
export async function tick(agents: Agent[]): Promise<void> {
  // Build a set of current agent IDs to prune stale trackers
  const currentIds = new Set<string>();
  collectIds(agents, currentIds);

  // Prune trackers for agents that no longer exist
  for (const id of trackers.keys()) {
    if (!currentIds.has(id)) {
      trackers.delete(id);
    }
  }

  // Process each agent
  await processAgents(agents, agents);
}

// ---------------------------------------------------------------------------
// Per-agent watchdog (CLI: `ib watchdog <id>`)
// ---------------------------------------------------------------------------

/** Grace period for missing tmux session before exit (milliseconds) */
export const TMUX_GONE_GRACE_MS = 10_000;

/** Injectable existsSync for testing */
let existsSyncFn: (path: string) => boolean = (p) => {
  try { return require("fs").existsSync(p); } catch { return false; }
};

/** Override existsSync for testing */
export function setPerAgentExistsSync(fn: (path: string) => boolean): void {
  existsSyncFn = fn;
}

/** Reset existsSync to default */
export function resetPerAgentExistsSync(): void {
  existsSyncFn = (p) => {
    try { return require("fs").existsSync(p); } catch { return false; }
  };
}

function watchdogSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(wake, ms);
    signal.addEventListener("abort", wake, { once: true });
    function wake() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      resolve();
    }
  });
}

/** Injectable sleep for testing (per-agent watchdog) */
let sleepFn = watchdogSleep;

/** Override sleep for testing (per-agent watchdog) */
export function setPerAgentSleep(fn: (ms: number) => Promise<void>): void {
  sleepFn = fn;
}

/** Reset sleep to default (per-agent watchdog) */
export function resetPerAgentSleep(): void {
  sleepFn = watchdogSleep;
}

type OutboxWatch = (
  dir: string,
  listener: (event: string, filename: string | null) => void,
) => Pick<FSWatcher, "close">;

let watchOutboxFn: OutboxWatch = watch;

/** Override the outbox directory watcher for testing. */
export function setPerAgentOutboxWatch(fn: OutboxWatch): void {
  watchOutboxFn = fn;
}

export function resetPerAgentOutboxWatch(): void {
  watchOutboxFn = watch;
}

/** Injectable sleep for global watchdog testing */
let watchdogSleepFn: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms);

/** Override sleep for global watchdog testing */
export function setWatchdogSleep(fn: (ms: number) => Promise<void>): void {
  watchdogSleepFn = fn;
}

/** Reset sleep to default for global watchdog */
export function resetWatchdogSleep(): void {
  watchdogSleepFn = (ms) => Bun.sleep(ms);
}

/** Injectable captureTmuxOutput for global watchdog testing */
let watchdogCaptureTmuxFn: (session: string) => Promise<string | null> = captureTmuxOutput;

/** Override captureTmuxOutput for global watchdog testing */
export function setWatchdogCaptureTmux(fn: (session: string) => Promise<string | null>): void {
  watchdogCaptureTmuxFn = fn;
}

/** Reset captureTmuxOutput to default for global watchdog */
export function resetWatchdogCaptureTmux(): void {
  watchdogCaptureTmuxFn = captureTmuxOutput;
}

/**
 * Test seams for the tick's capture and its pane-dead probe. Production runs
 * both in ONE tmux client ({@link captureTmuxWithPaneState}). A test that
 * overrides either one gets the two separate calls that client stands for,
 * so lifecycle tests can script each result on its own.
 */
let perAgentCaptureOverride: ((session: string) => Promise<TmuxCaptureResult>) | null = null;
let perAgentPaneProbeOverride: ((session: string) => Promise<TmuxPaneProbeResult>) | null = null;

/**
 * The tick's tmux observation: the history capture and, when it succeeded,
 * the authoritative all-window pane state. Lifecycle code must retain
 * stderr/failure details rather than collapsing unavailable observations
 * into absence.
 */
async function observeTickTmux(session: string): Promise<TmuxCaptureWithPaneResult> {
  if (!perAgentCaptureOverride && !perAgentPaneProbeOverride) {
    return captureTmuxWithPaneState(session);
  }
  const capture = await (perAgentCaptureOverride ?? captureTmuxOutputResult)(session);
  if (capture.status === "error") return { capture, pane: null };
  return { capture, pane: await (perAgentPaneProbeOverride ?? probeTmuxPane)(session) };
}

/** Legacy-compatible capture override for tests. */
export function setPerAgentCaptureTmux(fn: (session: string) => Promise<string | null>): void {
  perAgentCaptureOverride = async (session) => {
    const output = await fn(session);
    return output === null
      ? { status: "error", error: "tmux capture returned null", exitCode: null }
      : { status: "ok", output };
  };
}

/** Reset the tick capture to default */
export function resetPerAgentCaptureTmux(): void {
  perAgentCaptureOverride = null;
}

/**
 * Capture the CURRENT VISIBLE pane only (`-S 0 -E -`, no history) for the
 * authoritative pre-send re-check of a startup permission prompt. The tick
 * capture ({@link observeTickTmux}) intentionally reads a large history
 * window for state detection, so a prompt that has already been answered and
 * scrolled into scrollback could still classify from it — this visible-only
 * capture cannot see that stale history, so it is what actually gates the send.
 */
async function defaultPerAgentVisibleCapture(session: string): Promise<string | null> {
  if (!isValidTmuxSession(session)) return null;
  try {
    const proc = spawnCtx.runner(
      ["tmux", "capture-pane", "-t", tmuxSessionTarget(session), "-p", "-J", "-S", "0", "-E", "-"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [raw, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return exitCode === 0 ? raw : null;
  } catch {
    return null;
  }
}

let perAgentVisibleCaptureFn: (session: string) => Promise<string | null> =
  defaultPerAgentVisibleCapture;

/** Override the visible-pane capture for tests (models a clean live pane while
 *  the tick capture still returns stale history). */
export function setPerAgentVisibleCaptureTmux(fn: (session: string) => Promise<string | null>): void {
  perAgentVisibleCaptureFn = fn;
}

/** Reset the visible-pane capture to the default. */
export function resetPerAgentVisibleCaptureTmux(): void {
  perAgentVisibleCaptureFn = defaultPerAgentVisibleCapture;
}

/** Exact-session probe used after a per-agent capture failure. */
let probeTmuxSessionFn: (session: string) => Promise<TmuxSessionProbeResult> =
  probeTmuxSession;

export function setPerAgentProbeTmuxSession(
  fn: (session: string) => Promise<TmuxSessionProbeResult>
): void {
  probeTmuxSessionFn = fn;
}

export function resetPerAgentProbeTmuxSession(): void {
  probeTmuxSessionFn = probeTmuxSession;
}

/** Override the tick's authoritative all-window pane-state probe (tests). */
export function setPerAgentProbeTmuxPane(
  fn: (session: string) => Promise<TmuxPaneProbeResult>
): void {
  perAgentPaneProbeOverride = fn;
}

export function resetPerAgentProbeTmuxPane(): void {
  perAgentPaneProbeOverride = null;
}

/** Injectable readAgentMeta for testing */
let readAgentMetaFn: (agentDir: string) => Promise<{ meta: import("./agents").AgentMeta | null; error?: string }> = async (dir) => {
  const { readAgentMeta } = await import("./agents");
  return readAgentMeta(dir);
};

/** Override readAgentMeta for testing */
export function setPerAgentReadMeta(fn: typeof readAgentMetaFn): void {
  readAgentMetaFn = fn;
}

/** Reset readAgentMeta to default */
export function resetPerAgentReadMeta(): void {
  readAgentMetaFn = async (dir) => {
    const { readAgentMeta } = await import("./agents");
    return readAgentMeta(dir);
  };
}

/** Injectable readAgentState for per-agent watchdog testing */
let readAgentStateFn: (agentDir: string) => Promise<MetaState | undefined> = readAgentState;

/** Override readAgentState for testing */
export function setPerAgentReadState(fn: typeof readAgentStateFn): void {
  readAgentStateFn = fn;
}

/** Reset readAgentState to default */
export function resetPerAgentReadState(): void {
  readAgentStateFn = readAgentState;
}

/**
 * Injectable outbox drain for the per-agent watchdog. The default lazily
 * imports `drainOutbox` from ib-commands (lazy to avoid a static import cycle —
 * ib-commands imports nothing from watchdog at module load, but the watchdog's
 * other helpers already import from ib-commands, so keep this symmetric with
 * the existing lazy `notifySpawner` import). The watchdog processes one batch per tick
 * and can reclaim an aged lock whose owner is proven dead. Returns void — the watchdog ignores the
 * delivery result; failures stay enqueued for the next drain.
 */
const defaultPerAgentDrain = async (agent: Agent, agentDir: string): Promise<void> => {
  const { drainOutbox } = await import("./ib-commands");
  await drainOutbox(agent, agentDir, { holdChildNotices: true });
};
let perAgentDrainFn = defaultPerAgentDrain;

/** Override the per-agent outbox drain (for testing). */
export function setPerAgentDrain(fn: (agent: Agent, agentDir: string) => Promise<void>): void {
  perAgentDrainFn = fn;
}

/** Reset the per-agent outbox drain to default. */
export function resetPerAgentDrain(): void {
  perAgentDrainFn = defaultPerAgentDrain;
}

/**
 * Spawn-request broker hooks (spawn-broker.ts). A SANDBOXED `ib new-agent`
 * cannot spawn a child itself, so it drops a request file in this agent's own
 * directory and this — unsandboxed — watchdog performs the spawn. The same
 * queue carries the lifecycle commands a sandboxed agent cannot run itself
 * (lifecycle-broker.ts), its `ib ask` questions (ask-broker.ts) and its
 * `ib send` messages (send-broker.ts), plus `ib list` and `ib look` reads.
 * `process` handles every kind. `setup` makes
 * the queue directories and returns the request directory to watch (null = no
 * watch); `process` handles whatever is queued. Both are lazy imports for the
 * same cycle-avoidance reason as the outbox drain, and both are injectable so
 * the per-agent watchdog tests never touch the filesystem.
 */
export interface SpawnBrokerHooks {
  recoverLocal?: (agentDir: string) => Promise<void>;
  setup: (agentDir: string) => Promise<import("./spawn-broker").SpawnBrokerBinding | null>;
  process: (agentId: string, repoPath: string, jobs: Map<string, Promise<void>>, signal: AbortSignal,
    binding?: import("./spawn-broker").SpawnBrokerBinding, finishClaimedRequests?: boolean) => Promise<void>;
}

const defaultSpawnBrokerHooks: SpawnBrokerHooks = {
  recoverLocal: async agentDir => {
    const { recoverLocalSnapshots } = await import("./peers/transfer-owner");
    const { localAttachmentVolume } = await import("./peers/local-attachments");
    await recoverLocalSnapshots(agentDir, localAttachmentVolume.fn);
  },
  setup: async (agentDir) => {
    const { ensureSpawnBrokerDirs } = await import("./spawn-broker");
    return ensureSpawnBrokerDirs(agentDir);
  },
  process: async (agentId, repoPath, transferJobs, transferSignal, binding, finishClaimedRequests) => {
    const { processSpawnRequests } = await import("./spawn-broker");
    if (binding) await processSpawnRequests(agentId, repoPath, { transferJobs, transferSignal, finishClaimedRequests }, binding);
  },
};

let spawnBrokerHooks: SpawnBrokerHooks = defaultSpawnBrokerHooks;

/** How long a stopping per-agent watchdog with no claimed request waits for its jobs. */
export const WATCHDOG_DRAIN_MS = 1500;
export const watchdogDrainCtx = new InjectionContext<number>(WATCHDOG_DRAIN_MS);

/** Override the spawn-request broker hooks (for testing). */
export function setPerAgentSpawnBroker(hooks: SpawnBrokerHooks): void {
  spawnBrokerHooks = hooks;
}

/** Reset the spawn-request broker hooks to default. */
export function resetPerAgentSpawnBroker(): void {
  spawnBrokerHooks = defaultSpawnBrokerHooks;
}

/** Debounce window for fs.watch-triggered drains, in ms. */
const OUTBOX_WATCH_DEBOUNCE_MS = 50;

/**
 * Per-agent in-process async mutex serializing every write this watchdog makes
 * to its agent's tmux session — the outbox drain (`deliverMessage`'s chunked
 * send-keys/Enter) AND the watchdog's own bare keystrokes (rate-limit-bypass
 * Enter, permission auto-accept Enter). Those bare keystrokes bypass
 * `deliverMessage` and the file `.outbox.lock`, so the file lock alone can't
 * serialize them against the fs.watch-driven drain. This mutex closes BOTH
 * directions symmetrically: a drain can't start while a direct write holds it,
 * and a direct write can't start while a drain holds it.
 *
 * Keyed by agent id so the global `tick()` path (which can process several
 * agents in one process during tests) never cross-blocks unrelated agents.
 * Within a single `runPerAgentWatchdog` process there is only ever one key.
 */
interface SessionMutexState {
  /** Tail of the promise chain — the next acquirer awaits this. */
  tail: Promise<void>;
  /** Number of holders currently queued or running (for isSessionWriteBusy). */
  active: number;
}
const sessionMutexes = new Map<string, SessionMutexState>();

/** Whether `agentId`'s session mutex is currently held or contended (a write is
 *  in flight or queued). Exported for tests asserting drain/direct-write mutual
 *  exclusion. */
export function isSessionWriteBusy(agentId: string): boolean {
  return (sessionMutexes.get(agentId)?.active ?? 0) > 0;
}

/**
 * Run `fn` while holding `agentId`'s session-write mutex. Serializes against any
 * other `runSessionExclusive` for the same agent: each caller chains behind the
 * current tail, so critical sections run one at a time in arrival order. Errors
 * in `fn` are contained (the chain link always resolves) so one failed section
 * never poisons the mutex for the next waiter.
 *
 * Exported for tests that assert drain/direct-write mutual exclusion.
 */
export async function runSessionExclusive<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const state = sessionMutexes.get(agentId) ?? { tail: Promise.resolve(), active: 0 };
  state.active++;
  const prior = state.tail;
  let release!: () => void;
  // Our link resolves when we finish; the next acquirer awaits it. Publish the
  // new tail SYNCHRONOUSLY (before any await) so concurrent callers chain in a
  // deterministic FIFO order.
  state.tail = new Promise<void>((resolve) => { release = resolve; });
  sessionMutexes.set(agentId, state);

  await prior; // wait for all earlier holders to finish
  try {
    return await fn();
  } finally {
    release();
    state.active--;
    // Drop the entry once idle so the map doesn't grow unbounded and
    // isSessionWriteBusy reflects idleness.
    if (state.active === 0 && sessionMutexes.get(agentId) === state) {
      sessionMutexes.delete(agentId);
    }
  }
}

/**
 * Resolve agent state for the per-agent watchdog using deterministic meta.json state
 * with tmux overrides for transient states.
 * Resolution: compacting/rate_limited from tmux → meta.json state → fallback to running.
 */
export function resolveWatchdogState(tmuxOutput: string, metaState: MetaState | undefined, cli?: AgentCli): AgentState {
  // Step 1: transient tmux overrides.
  // Order among compacting / rate_limited / api_error is mostly cosmetic — they are
  // mutually exclusive in practice (an agent showing "Compacting conversation" does
  // not also show "API Error:"). Compacting is checked first because it is the
  // most narrowly scoped (last 5 lines) and the cheapest signal to validate.
  if (isCompacting(tmuxOutput)) return "compacting";
  if (isRateLimited(tmuxOutput)) return "rate_limited";
  // Usage Policy violation is terminal — checked before isApiError so a
  // refused-by-policy episode isn't misclassified as a recoverable transient.
  if (isApiTerms(tmuxOutput)) return "api_terms";
  // Model-safeguard rejection is terminal (sibling of api_terms) — checked
  // before isApiError so a safeguard-flagged episode isn't misclassified as a
  // recoverable transient.
  if (isApiSafeguard(tmuxOutput)) return "api_safeguard";
  if (isApiError(tmuxOutput, cli)) return "api_error";
  // Background-shell override: waiting agents with a live background shell
  // are actually still doing work. Scoped strictly to meta.state === "waiting" —
  // we do NOT override "complete" (intentional sign-off) or "running" (already
  // correct). This is the primary Case 1 suppression; the handleWaiting
  // bg-shell check is belt-and-braces redundancy after this.
  if (metaState === "waiting" && hasBackgroundTasks(tmuxOutput)) return "running";
  // Step 2: meta.json state
  if (metaState) return metaState;
  // Step 3: fallback
  return "running";
}

/**
 * Capture output from a dead tmux pane (remain-on-exit) and write it to debug-logs/.
 * Called on first detection of a missing tmux session to preserve exit context.
 */
async function captureAndLogDeadPane(agentId: string, agentDir: string, tmuxSession: string): Promise<void> {
  if (!isValidTmuxSession(tmuxSession)) return;
  try {
    // Check if the pane is dead (remain-on-exit kept it)
    const deadCheck = spawnCtx.runner(
      ["tmux", "display-message", "-p", "-t", tmuxSessionTarget(tmuxSession), "#{pane_dead}"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const deadExitCode = await deadCheck.exited;
    if (deadExitCode !== 0) return;
    const deadOutput = await new Response(deadCheck.stdout).text();
    if (deadOutput.trim() !== "1") return;

    // Capture the last screen content
    const captureProc = spawnCtx.runner(
      ["tmux", "capture-pane", "-p", "-t", tmuxSessionTarget(tmuxSession), "-E", "-"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const captureExitCode = await captureProc.exited;
    if (captureExitCode !== 0) return;
    const captureOutput = await new Response(captureProc.stdout).text();

    // Write to debug-logs/
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeDebugCapture(agentDir, `watchdog-${timestamp}-exit.txt`, captureOutput);

    const relPath = `debug-logs/watchdog-${timestamp}-exit.txt`;
    await logAgent(agentDir, `[watchdog] Captured dead pane output → ${relPath}`);

    // Kill the dead pane so cleanup proceeds normally
    const killProc = spawnCtx.runner(
      ["tmux", "kill-pane", "-t", tmuxSessionTarget(tmuxSession)],
      { stdout: "pipe", stderr: "pipe" },
    );
    await killProc.exited;
  } catch { /* don't crash the watchdog */ }
}

interface WatchdogLaunch {
  id: string;
  startedAt: number | null;
  markReady(): Promise<boolean>;
}

export async function runManagedPerAgentWatchdog(
  agentId: string, repoPath: string, build: string, requestedLaunchId?: string,
): Promise<void> {
  const agentDir = runtimeNames.agentDir(repoPath, agentId);
  const launchId = requestedLaunchId ?? (await readWatchdogRuntime(agentDir))?.launchId;
  if (!launchId) throw new Error(`No watchdog launch scheduled for ${agentId}. Resume or restart the agent first.`);

  const startedAt = selfProcessStartEpochSeconds() ?? null;
  const ownership = await acquireWatchdogOwnership(agentDir, launchId, { pid: process.pid, startedAt, build });
  if (!ownership) return;
  try {
    await runPerAgentWatchdog(agentId, repoPath, { id: launchId, startedAt, markReady: ownership.markReady });
  } finally {
    await ownership.release();
  }
}

/** The watchdog loop. Its CLI caller holds exclusive ownership for the launch. */
export async function runPerAgentWatchdog(agentId: string, repoPath: string, launch?: WatchdogLaunch): Promise<void> {
  const launchDir = runtimeNames.agentDir(repoPath, agentId);
  let brokerBinding: import("./spawn-broker").SpawnBrokerBinding | undefined;
  let brokerReady = false;
  try {
    brokerBinding = (await spawnBrokerHooks.setup(launchDir)) ?? undefined;
    brokerReady = true;
  } catch { /* Leave the broker disabled for this watchdog lifetime. */ }
  const agentDir = brokerBinding?.agentDir ?? launchDir;
  repoPath = brokerBinding?.repoPath ?? repoPath;
  const worktreeDir = join(agentDir, "repo");

  // Read agent meta to get tmux session
  const { meta } = await readAgentMetaFn(agentDir);
  if (!meta) {
    console.error(`[watchdog] Cannot read meta for agent ${agentId}`);
    return;
  }

  // --no-worktree agents and per-repo coordinators have no <agentDir>/repo
  // worktree; watch their agent metadata directory as the lifecycle sentinel.
  const sentinelDir = meta.worktree === false ? agentDir : worktreeDir;
  if (meta.worktree === false) {
    // The shared checkout can broker spawn and verified coordinator local
    // attachments. The dispatcher refuses the worktree-only requests.
    if (brokerBinding) {
      brokerBinding = { ...brokerBinding, sharedCheckout: true };
    } else {
      brokerReady = false;
    }
  }

  const tmuxSession = meta.tmux_session;
  if (!tmuxSession) {
    console.error(`[watchdog] No tmux session for agent ${agentId}`);
    return;
  }
  if (!isValidTmuxSession(tmuxSession)) {
    console.error(`[watchdog] Invalid tmux session name for agent ${agentId}: ${tmuxSession}`);
    return;
  }

  const agentCli = metadataCliOrClaude(meta.model);
  function classifyStartupPrompt(output: string) {
    if (agentCli === "claude") return classifyClaudeStartupPrompt(output);
    if (isCodexBackedCli(agentCli) && codexFolderTrustSelection(output) === "trust") {
      return { kind: "Codex folder trust", keys: ["Enter"] };
    }
    return null;
  }

  const tracker = createTracker();
  const initialTransient = await readAgentTransient(agentDir);
  if (initialTransient?.autoprompt_fired || initialTransient?.autoprompt_session_id) {
    tracker.autopromptState = createAutopromptState(
      initialTransient.autoprompt_fired,
      initialTransient.autoprompt_session_id,
    );
  }
  let tmuxGoneSince: number | null = null;
  let tmuxObservationUnavailable = false;
  // agy liveness (D10 / §5.4): the PreInvocation hook touches
  // `<agentDir>/agy-hook-heartbeat` on the first turn. If it never appears within
  // AGY_HEARTBEAT_GRACE_MS of spawn, the hooks are not firing — almost always
  // API-key auth (issue #893), which silently disables hooks and leaves the
  // agent ungated. We log loudly + notify the manager ONCE (no kill in v1); this
  // one-shot latch keeps it from repeating every tick.
  let agyHeartbeatWarning: "unchecked" | "quota_blocked" | "done" = "unchecked";
  const watchdogPidEpoch = launch?.startedAt ?? Math.floor(Date.now() / 1000);
  const lifetime = new AbortController();
  const stop = () => lifetime.abort(new Error("Watchdog stopped"));
  async function isCurrentLaunch(): Promise<boolean> {
    if (lifetime.signal.aborted) return false;
    if (launch) {
      const runtime = await readWatchdogRuntime(launchDir).catch(() => null);
      if (runtime?.launchId !== launch.id) stop();
    }
    return !lifetime.signal.aborted;
  }
  const observationDetail = (value: unknown): string =>
    String(value ?? "<none>").replace(/\s+/g, " ").slice(0, 500);

  // ── Outbox drain wiring ──────────────────────────────────────────────────
  // This watchdog is the single tmux writer for its agent, so it owns draining
  // the per-agent outbox queue. We drain at the top of every poll tick AND on
  // an fs.watch event (so delivery feels instant), serialized via a guard so
  // this watchdog never runs two of its own drains at once, and — via the
  // per-agent session-write mutex (runSessionExclusive) — never overlaps a
  // drain with this watchdog's own bare keystrokes (rate-limit-bypass /
  // permission auto-accept Enter), in EITHER direction. Those bare writes
  // bypass `deliverMessage` and the file `.outbox.lock`, so the mutex (not the
  // file lock) is what keeps them from interleaving with a delivered message's
  // chunks+Enter. `drainOutbox` also takes the queue directory's file lock, which
  // serializes the drain against any inline sender in another process.
  const drainAgent: Agent = {
    id: agentId,
    repoPath,
    repoName: "",
    repoRegistryName: "",
    meta,
    state: "running",
    age: "",
    archived: false,
    children: [],
  };
  let drainQueued = false;
  let drainWork: Promise<void> | undefined;
  const codexShellCompletions = isCodexBackedCli(agentCli) ? new CodexShellCompletionReader() : undefined;
  let queuedShellWakeup: string | undefined;
  const drainNow = (): Promise<void> | undefined => {
    // Coalesce redundant triggers: if a drain is already queued/running, one
    // more pass will pick up anything that arrived meanwhile, so don't pile up.
    if (drainQueued || lifetime.signal.aborted) return drainWork;
    drainQueued = true;
    // Hold the session-write mutex for the whole drain so no direct write (and
    // no second drain) can touch the session concurrently. Awaiting this also
    // means the top-of-tick `await drainNow()` blocks until an in-flight drain
    // (e.g. one started by an fs.watch event) finishes — so the loop body's
    // direct writes can never start mid-drain.
    drainWork = runSessionExclusive(agentId, async () => {
      drainQueued = false; // allow new triggers to queue once we're delivering
      try {
        if (!await isCurrentLaunch()) return;
        const dir = agentOutboxDir(drainAgent);
        watchQueue(dir);
        await perAgentDrainFn(drainAgent, dir);
      } catch (error) {
        console.error(`[watchdog] Cannot drain queue for ${agentId}: ${error}`);
      }
    });
    return drainWork;
  };

  // Event-driven drain via fs.watch on the central outbox dir. Debounced so a
  // burst of appends coalesces into one drain. If fs.watch is unavailable or
  // throws, fall back silently to per-tick draining.
  let watcher: ReturnType<OutboxWatch> | null = null;
  let watchDebounce: ReturnType<typeof setTimeout> | null = null;
  let watchedDir: string | undefined;
  function watchQueue(dir: string): void {
    if (dir === watchedDir) return;
    watcher?.close();
    watchedDir = dir;
    try {
      mkdirSync(dir, { recursive: true });
      watcher = watchOutboxFn(dir, (_event, filename) => {
        if (filename && filename !== OUTBOX_FILENAME) return;
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => { void drainNow(); }, OUTBOX_WATCH_DEBOUNCE_MS);
      });
    } catch {
      watcher = null; // fs.watch unavailable — per-tick draining still covers it
    }
  }

  // ── Spawn-request broker ──────────────────────────────────────────────────
  // A sandboxed `ib new-agent` queues a request in <agentDir>/spawn-requests/;
  // we are unsandboxed, so we run the spawn. A sandboxed lifecycle command
  // (`ib retire` / `ib merge` / `ib rehire` of a child) and a sandboxed
  // `ib ask` arrive in the same queue. NOT awaited by the loop: a spawn
  // (worktree add, tmux, proxy), a
  // teardown, a merge or a rehire takes seconds and must not stall state
  // detection or the outbox drain. The guard keeps at most one
  // handler running; a request that arrives meanwhile is picked up by the next
  // tick/watch event.
  const jobs = new Map<string, Promise<void>>();
  let brokerPoll: Promise<void> | undefined;
  let nextLocalSweep = -Infinity;
  const spawnNow = (): void => {
    if (!brokerReady || brokerPoll || lifetime.signal.aborted) return;
    brokerPoll = (async () => {
      if (!await isCurrentLaunch()) return;
      const now = performance.now();
      let recovery: Promise<void> | undefined;
      if (now >= nextLocalSweep) {
        nextLocalSweep = now + 30_000;
        recovery = spawnBrokerHooks.recoverLocal?.(agentDir).catch(err => logAgent(agentDir, `Local attachment recovery failed: ${err}`));
      }
      await Promise.allSettled([recovery, spawnBrokerHooks.process(agentId, repoPath, jobs, lifetime.signal, brokerBinding, !!launch)]);
    })()
      .catch(() => { /* never crash the watchdog on a spawn-request error */ })
      .finally(() => { brokerPoll = undefined; });
  };
  let spawnWatcher: FSWatcher | null = null;
  let spawnDebounce: ReturnType<typeof setTimeout> | null = null;

  const stopWatching = (): void => {
    if (watchDebounce) { clearTimeout(watchDebounce); watchDebounce = null; }
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    if (spawnDebounce) { clearTimeout(spawnDebounce); spawnDebounce = null; }
    if (spawnWatcher) { try { spawnWatcher.close(); } catch { /* ignore */ } spawnWatcher = null; }
  };

  // The lifecycle command and stopped-agent reaper can both signal an owner.
  // Keep handling signals until the watchdog has finished its admitted work.
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let publishedHeartbeat = false;
  try {
  if (launch) {
    if (!brokerReady || !brokerBinding) throw new Error(`Cannot open watchdog queues for ${agentId}`);
    if (!existsSyncFn(sentinelDir) || !await isCurrentLaunch()) return;
    const pane = await (perAgentPaneProbeOverride ?? probeTmuxPane)(tmuxSession);
    if (pane.status !== "live") throw new Error(`Cannot verify a live tmux pane for ${agentId} (${pane.status})`);
    if (!await isCurrentLaunch()) return;
    publishedHeartbeat = await updateAgentTransient(agentDir, (cur) => ({
      ...cur,
      tmux_compacting: false,
      tmux_rate_limited: false,
      tmux_api_error: false,
      tmux_api_terms: false,
      tmux_api_safeguard: false,
      has_background_tasks: false,
      updated_at_ms: nowFn(),
      watchdog_pid: process.pid,
      watchdog_pid_epoch: watchdogPidEpoch,
    }));
    if (!publishedHeartbeat) throw new Error(`Cannot publish watchdog PID for ${agentId}`);
    if (!await launch.markReady()) return;
  }
  try {
    if (brokerReady && brokerBinding) {
      spawnWatcher = watch(brokerBinding.requestDir, () => {
        if (spawnDebounce) clearTimeout(spawnDebounce);
        spawnDebounce = setTimeout(spawnNow, OUTBOX_WATCH_DEBOUNCE_MS);
      });
    }
  } catch {
    spawnWatcher = null; // A bound queue still gets the per-tick pass.
  }
  while (!lifetime.signal.aborted) {
    // Exit condition (a): agent worktree / metadata directory removed (retire/merge/nuke)
    if (!existsSyncFn(sentinelDir) || !await isCurrentLaunch()) {
      break;
    }

    // Drain any queued outbox messages first, before state handling, so a
    // pending nudge/notification is delivered promptly regardless of state.
    await drainNow();
    if (lifetime.signal.aborted) break;

    // Handle any queued spawn requests from this agent (sandboxed spawner).
    spawnNow();

    // agy liveness check (D10 / §5.4). Runs before the tmux capture so it fires
    // even when the pane is a blank, hookless agy screen. One-shot per watchdog.
    if (agentCli === "agy" && agyHeartbeatWarning !== "done") {
      const heartbeatPath = join(agentDir, AGY_HEARTBEAT_FILENAME);
      const createdMs = (meta.created_epoch ?? 0) * 1000;
      const spawnedLongEnough = createdMs > 0 && nowFn() - createdMs >= AGY_HEARTBEAT_GRACE_MS;
      if (spawnedLongEnough && !existsSyncFn(heartbeatPath)) {
        if (agyHeartbeatWarning === "unchecked") {
          await logAgent(agentDir, "[watchdog] agy hooks never fired — check auth mode (API-key auth disables hooks) and the agy log");
        }
        agyHeartbeatWarning = "done";
        // Notify the manager once (no kill in v1). Best-effort — a delivery
        // failure must never crash the watchdog.
        try {
          const allAgents = await makeLazyAllAgents()();
          const self = findAgent(allAgents, agentId, repoPath);
          if (self) {
            const notified = await notifyManager(
              self,
              `agy agent ${agentId}: hooks never fired within ${Math.round(AGY_HEARTBEAT_GRACE_MS / 1000)}s of spawn — likely API-key auth (which disables agy hooks) so this agent is UNGATED. Check the agy log and the auth mode.`,
              allAgents,
            );
            if (notified === "rate_limited") agyHeartbeatWarning = "quota_blocked";
          }
        } catch { /* never crash the watchdog on the notify */ }
      }
    }

    // Check tmux session. One tmux client returns the capture AND the pane
    // probe, and they stay independent evidence: capture failures require an
    // exact has-session absence response, while a successful capture still
    // needs authoritative pane metadata because a remain-on-exit pane can be
    // readable after its process has ended.
    const observation = await observeTickTmux(tmuxSession);
    if (lifetime.signal.aborted) break;
    let output: string | null;
    let missingDetail = "";
    if (observation.pane === null) {
      const { capture } = observation;
      const probe = await probeTmuxSessionFn(tmuxSession);
      if (probe.status !== "missing") {
        tmuxGoneSince = null;
        if (!tmuxObservationUnavailable) {
          const probeDetail = probe.status === "live"
            ? "exact session probe succeeded"
            : probe.error;
          await logAgent(
            agentDir,
            `[watchdog] tmux observation unavailable — preserving watchdog: ` +
            `capture=${observationDetail(capture.error)}; ` +
            `probe=${observationDetail(probeDetail)}`
          );
          tmuxObservationUnavailable = true;
        }
        await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
        continue;
      }
      output = null;
      missingDetail =
        `capture=${observationDetail(capture.error)}; ` +
        `probe=${observationDetail(probe.error)}`;
    } else {
      const { capture, pane } = observation;
      if (pane.status === "unknown") {
        tmuxGoneSince = null;
        if (!tmuxObservationUnavailable) {
          await logAgent(
            agentDir,
            `[watchdog] tmux pane observation unavailable — preserving watchdog: ` +
            `probe=${observationDetail(pane.error)}`
          );
          tmuxObservationUnavailable = true;
        }
        await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
        continue;
      }
      if (pane.status === "dead") {
        output = null;
        missingDetail = "capture=succeeded; pane=all panes authoritatively dead";
      } else {
        output = capture.output;
        if (tmuxObservationUnavailable) {
          await logAgent(agentDir, "[watchdog] tmux observation recovered");
          tmuxObservationUnavailable = false;
        }
      }
    }

    if (output === null) {
      // Exact session probe confirmed absence — start or continue grace.
      if (tmuxGoneSince === null) {
        await logAgent(
          agentDir,
          `[watchdog] tmux lifecycle ended — starting 10s grace period: ${missingDetail}`
        );
        await captureAndLogDeadPane(agentId, agentDir, tmuxSession);
        tmuxGoneSince = nowFn();
      } else if (nowFn() - tmuxGoneSince >= TMUX_GONE_GRACE_MS) {
        // Exit condition (b): tmux gone for >10s
        await logAgent(agentDir, "[watchdog] tmux session gone for >10s — exiting watchdog");
        break;
      }
    } else {
      // Tmux session exists — reset grace period
      tmuxGoneSince = null;

      // Direct egress is kernel-blocked, so a dead proxy means a live Claude
      // agent is completely offline. The watchdog is deliberately launched
      // outside Seatbelt (§4C.2) and can safely restore this one network exit.
      // Re-read durable meta each tick: the watchdog is spawned immediately
      // after tmux creation, while start.sh is still launching the initial
      // proxy. Only begin health duty after start.sh has recorded that proxy's
      // PID; otherwise the watchdog can race the initial bind and steal its
      // port, making the sandboxed agent fail closed before Claude launches.
      const { meta: currentMeta } = await readAgentMetaFn(agentDir);
      if (
        currentMeta?.sandbox?.enabled &&
        typeof currentMeta.sandbox_proxy_port === "number" &&
        typeof currentMeta.sandbox_proxy_pid === "number"
      ) {
        try {
          const proxyPort = currentMeta.sandbox_proxy_port;
          const healthy = await sandboxProxyHealthFn(proxyPort);
          if (!healthy) {
            await logAgent(agentDir, `[watchdog] sandbox proxy unhealthy on localhost:${proxyPort} — restarting`);
            const pid = await sandboxProxyRestartFn(agentDir, proxyPort);
            meta.sandbox_proxy_pid = pid;
            meta.sandbox_proxy_port = proxyPort;
            await mutateAgentMeta(agentDir, (current) => {
              current.sandbox_proxy_pid = pid;
              current.sandbox_proxy_port = proxyPort;
            });
            await logAgent(agentDir, `[watchdog] sandbox proxy restarted pid=${pid}`);
          }
        } catch (err) {
          await logAgent(agentDir, `[watchdog] sandbox proxy restart failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (classifyStartupPrompt(output)) {
        // Hold the session-write mutex around the accept so it can't interleave
        // with a concurrent (e.g. fs.watch-driven) outbox drain — in EITHER
        // direction: a drain in flight blocks us until it finishes, and a drain
        // that wants to start blocks until we finish. RE-CAPTURE the CURRENT
        // VISIBLE pane + RE-CLASSIFY under the mutex so a navigation sequence is
        // keyed to the live pane, never a stale pre-mutex snapshot a drain may
        // have superseded, and never a prompt that has already been answered and
        // scrolled into the tick capture's history window. Returns whether a
        // sequence was actually sent.
        const sent = await runSessionExclusive(agentId, async () => {
          const cur = await perAgentVisibleCaptureFn(tmuxSession);
          const decision = cur === null ? null : classifyStartupPrompt(cur);
          if (!decision) {
            await logAgent(agentDir, "[watchdog] startup permission prompt not present in the live pane (stale history) — sending nothing");
            return false;
          }
          await logAgent(agentDir, `[watchdog] Detected ${decision.kind} startup permission prompt — sending [${decision.keys.join(" ")}] to accept`);
          return sendTmuxKeys(tmuxSession, decision.keys);
        });
        if (sent) {
          // A prompt was live and we answered it — settle before re-reading.
          await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
          continue;
        }
        // The tick capture classified a prompt only from stale history; the live
        // pane has none. Fall THROUGH to normal state handling rather than
        // sleep+continue, so state processing is never starved by a phantom
        // prompt that never clears from the history window.
      }

      // agy fallback answers (D10). The trust card is normally suppressed by the
      // spawn-time pre-trust (D5); if it renders here, pre-trust FAILED and the
      // first turn may have run ungated — accept it as a fallback but log loudly.
      // The periodic survey overlay is dismissed with `0` ([0] Skip). Both bare
      // keystrokes are held under the session-write mutex, exactly like the
      // claude auto-accept Enter above, so they never interleave an outbox drain.
      if (agentCli === "agy") {
        if (/Do you trust the contents of this project\?/i.test(output)) {
          await logAgent(
            agentDir,
            "[watchdog] agy TRUST CARD appeared — pre-trust FAILED (the first turn may have run with no hooks/rules). Accepting as a fallback (Enter); check ensureAgyTrustedWorkspace and ~/.gemini/antigravity-cli/settings.json.",
          );
          await runSessionExclusive(agentId, () => sendTmuxEnter(tmuxSession));
          await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
          continue;
        }
        if (/How's the CLI experience so far\?/i.test(output)) {
          await logAgent(agentDir, "[watchdog] agy survey overlay detected — sending 0 to skip");
          await runSessionExclusive(agentId, () => sendTmuxKey(tmuxSession, "0"));
          await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
          continue;
        }
      }

      // Persist transient observations so ib watch can skip its own tmux
      // capture for this agent. Route through updateAgentTransient (the shared
      // RMW primitive) rather than building a fresh literal: merge/resume also
      // write this file now (the `operation` op-marker), so a fresh-literal
      // write here would erase an in-flight `operation` on the next 5s tick.
      // We set only our four tmux fields + bookkeeping and preserve whatever
      // `operation` is on disk.
      await updateAgentTransient(agentDir, (cur) => ({
        ...cur,
        tmux_compacting: isCompacting(output),
        tmux_rate_limited: isRateLimited(output),
        tmux_api_error: isApiError(output, agentCli),
        tmux_api_terms: isApiTerms(output),
        tmux_api_safeguard: isApiSafeguard(output),
        has_background_tasks: hasBackgroundTasks(output),
        updated_at_ms: nowFn(),
        watchdog_pid: process.pid,
        watchdog_pid_epoch: watchdogPidEpoch,
      }));

      // Resolve state from meta.json with tmux overrides
      const metaState = await readAgentStateFn(agentDir);
      const resolvedState = resolveWatchdogState(output, metaState, agentCli);
      // A waiting agent with a live background task is presented as running,
      // but it is still in the same waiting-reminder episode. Preserve the
      // counter, interval, and delivered-reminder budget while work is in
      // flight so suppression pauses the schedule instead of re-arming it.
      const preserveWaitingBackoff =
        metaState === "waiting" &&
        resolvedState === "running" &&
        hasBackgroundTasks(output);

      // Route notices using the current ownership even after a reassignment.
      if (currentMeta) {
        meta.manager = currentMeta.manager;
        meta.spawned_by = currentMeta.spawned_by;
        // Tells handleComplete one completion from the next.
        meta.state_updated_at = currentMeta.state_updated_at;
      }
      const agent: Agent = {
        id: agentId,
        repoPath,
        repoName: "",
        repoRegistryName: "",
        meta,
        state: resolvedState,
        age: "",
        archived: false,
        children: [],
      };

      if (resolvedState !== "running" && currentMeta && codexShellCompletions) {
        const completion = await codexShellCompletions.read(currentMeta, agentWorktreePath(agent));
        if (completion) {
          const { wakeup } = completion;
          const key = `${wakeup.sessionId}/${wakeup.turnId}`;
          if (queuedShellWakeup !== key && await isCurrentLaunch()) {
            const sent = await sendMessage(agent, "Codex background shell completion", {
              fromAgent: WATCHDOG_SENTINEL,
              codexShellWakeup: wakeup,
              queueGuard: {
                signal: lifetime.signal,
                beforeAppend: async () => {
                  if (!await isCurrentLaunch()) throw new Error("Watchdog launch changed before shell wakeup");
                },
              },
            });
            if (sent.ok) queuedShellWakeup = key;
          }
        }
      }

      // Run state handler
      const handler = stateHandlers.get(resolvedState);
      if (handler) {
        try {
          const getAllAgents = makeLazyAllAgents();
          await handler(agent, tracker, getAllAgents, output);
        } catch { /* don't crash */ }
      }

      // Reset backoff for non-backoff states
      if (!BACKOFF_STATES.has(resolvedState) && !preserveWaitingBackoff) {
        tracker.waitCounter = 0;
        tracker.notifyInterval = INITIAL_NOTIFY_TICKS;
        tracker.notifyCount = 0;
      }

      // Reset api_error retry tracking when state has moved off api_error.
      if (resolvedState !== "api_error") {
        tracker.apiErrorRetries = 0;
        tracker.apiErrorLastAtMs = 0;
        tracker.apiErrorRateLimited = false;
      }

      if (resolvedState !== "rate_limited") noteOutsideRateLimit(tracker, nowFn());

      tracker.previousState = resolvedState;

      // Auto-compact check
      if (resolvedState === "running" || resolvedState === "waiting") {
        const now = nowFn();
        if (now - tracker.lastCompactCheckMs >= COMPACT_CHECK_COOLDOWN_MS) {
          const priorCheckMs = tracker.lastCompactCheckMs;
          tracker.lastCompactCheckMs = now;
          try {
            const config = await readConfigFn();
            const thresholdEntry = config["autoCompactThreshold"];
            const threshold = thresholdEntry?.value as number | undefined;
            if (threshold != null && threshold > 0) {
              await checkAndCompact(agent, threshold, tracker.compactState, priorCheckMs);
            }
          } catch { /* skip */ }
        }
        try {
          const claimCrossing: ClaimAutopromptFn = async (remainingPct, thresholds, sessionId) => {
            let outcome: ClaimAutopromptResult = { status: "lock_busy" };
            const wrote = await updateAgentTransient(agentDir, (cur) => {
              const diskSession = cur.autoprompt_session_id ?? undefined;
              const sameSession = !sessionId || !diskSession || sessionId === diskSession;
              const baseFired = new Set<number>(sameSession ? (cur.autoprompt_fired ?? []) : []);
              const diskEval = evaluateAutopromptThresholds(remainingPct, thresholds, baseFired);
              const nextSession = sessionId ?? (sameSession ? diskSession : undefined);
              const sortedNext = Array.from(diskEval.nextFired).sort((a, b) => b - a);
              if (diskEval.newlyCrossed.length === 0) {
                outcome = { status: "already_claimed", fired: sortedNext, sessionId: nextSession };
                return !diskEval.changed && sameSession
                  ? cur
                  : { ...cur, autoprompt_fired: sortedNext, autoprompt_session_id: nextSession ?? null };
              }
              outcome = { status: "claimed", newlyCrossed: diskEval.newlyCrossed, nextFired: sortedNext };
              return {
                ...cur,
                autoprompt_fired: sortedNext,
                autoprompt_session_id: nextSession ?? null,
              };
            });
            return wrote ? outcome : { status: "lock_busy" };
          };
          await checkAndAutoprompt(agent, tracker.autopromptState, {
            tmuxOutput: output,
            claimCrossing,
            persistFired: (fired, sessionId) =>
              updateAgentTransient(agentDir, (cur) => ({
                ...cur,
                autoprompt_fired: fired,
                autoprompt_session_id: sessionId ?? null,
              })),
          });
        } catch { /* skip */ }
      } else if (tracker.autopromptState.persistDirty) {
        try {
          await flushAutopromptPersistence(tracker.autopromptState, (fired, sessionId) =>
            updateAgentTransient(agentDir, (cur) => ({
              ...cur,
              autoprompt_fired: fired,
              autoprompt_session_id: sessionId ?? null,
            })),
          );
        } catch { /* skip */ }
      }
    }

    // Sleep before next poll
    await sleepFn(POLL_INTERVAL_MS, lifetime.signal);
  }
  } finally {
    stop();
    stopWatching();
    const pending = Promise.allSettled([drainWork, brokerPoll, ...jobs.values()]);
    try {
      if (launch) {
        // A claimed lifecycle request may still be mutating a child. Keep the
        // ownership lock until it and any old-session writes have settled.
        await pending;
        if (publishedHeartbeat) {
          await updateAgentTransient(agentDir, (cur) => cur.watchdog_pid === process.pid
            ? { ...cur, watchdog_pid: 0, watchdog_pid_epoch: undefined }
            : cur);
        }
      } else {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([pending, new Promise<void>(resolve => {
            deadline = setTimeout(resolve, watchdogDrainCtx.fn);
          })]);
        } finally { clearTimeout(deadline); }
      }
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  }
}

/**
 * 10s — covers two 5s POLL_INTERVAL_MS ticks; bounded staleness vs. the 4m
 * INITIAL_NOTIFY_TICKS threshold so a manager spawned mid-window is still
 * visible before the first notification fires.
 */
export const ALL_AGENTS_TTL_MS = 10_000;

type ListReposFn = typeof listRepos;
type ReadAllAgentsFn = typeof readAgentsOfRepos;
let listReposFn: ListReposFn = listRepos;
// Disk only. readAllAgents would also run `tmux list-sessions` for an orphan
// list the watchdog never reads: one extra tmux client per snapshot refresh,
// i.e. every ALL_AGENTS_TTL_MS for each waiting agent.
let readAllAgentsFn: ReadAllAgentsFn = readAgentsOfRepos;

export function setWatchdogListRepos(fn: ListReposFn): void {
  listReposFn = fn;
}

export function resetWatchdogListRepos(): void {
  listReposFn = listRepos;
}

export function setWatchdogReadAllAgents(fn: ReadAllAgentsFn): void {
  readAllAgentsFn = fn;
}

export function resetWatchdogReadAllAgents(): void {
  readAllAgentsFn = readAgentsOfRepos;
}

/** TTL cache for the cross-repo agent snapshot. */
let allAgentsCache: { snapshot: Agent[]; expiresAtMs: number } | null = null;

export function clearAllAgentsCache(): void {
  allAgentsCache = null;
}

/**
 * Best-effort load of all agents across registered repos for notifications
 * (manager/spawner lookup). Empty result on failure is NOT cached, so a
 * transient disk error doesn't hide newly-spawned managers for the full TTL.
 */
async function loadAllAgentsForNotification(): Promise<Agent[]> {
  const now = nowFn();
  if (allAgentsCache && now < allAgentsCache.expiresAtMs) {
    return allAgentsCache.snapshot;
  }

  try {
    // Read all registered repos so cross-repo spawners can be found by findAgent().
    // The previous implementation only read the agent's own repo, which made
    // cross-repo notifySpawner impossible since findAgent can't locate the spawner.
    const repos = await listReposFn();
    // Watchdog notifies LIVE agents only — an archived spawner can never be
    // notified, so skip the archive-dir I/O.
    const { agents } = await readAllAgentsFn(repos.map(r => ({ path: r.path, name: r.name })), false);
    // Note: buildAgentTree() is NOT called here. findAgent() iterates the flat
    // array first (exact ID match) so tree structure is unnecessary for notifications.
    // Notification quota checks use current panes at send time, independent of this cached roster.
    // Snapshot is shared by reference — handlers MUST treat it as read-only.
    allAgentsCache = { snapshot: agents, expiresAtMs: now + ALL_AGENTS_TTL_MS };
    return agents;
  } catch {
    return [];
  }
}

/** Per-tick memoization layer over the TTL cache. Exported for tests. */
export function makeLazyAllAgents(): GetAllAgents {
  let cached: Promise<Agent[]> | null = null;
  return () => {
    if (!cached) {
      cached = loadAllAgentsForNotification();
    }
    return cached;
  };
}
