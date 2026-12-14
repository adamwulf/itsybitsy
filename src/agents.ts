import * as runtimeNames from "./runtime-names";
/**
 * Read .itsybitsy/agents/ directory directly to get agent data.
 * Also reads user-questions.json for pending questions.
 */

import { sameRepoPath } from "./repo-identity";
import { join, dirname, basename } from "path";
import { opendir, readdir, link, rename, stat, unlink, open, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import type { AgentState } from "./parse-state";
import { parseState, stripAnsi, stripTrailingBlanks, STARTUP_MARKERS, hasAgyBackgroundTasks, hasClaudeLimitBanner, agyQuotaScreen, isCodexApiError } from "./parse-state";
import {
  captureTmuxOutput,
  captureTmuxOutputResult,
  killTmuxSessionResult,
  listTmuxSessions,
  probeTmuxPane,
  probeTmuxSession,
} from "./tmux-poller";
import { InjectionContext } from "./types";
import { logToWatchLog, logWarning } from "./watch-log";
import { resolveSandboxEnabled, type PathsConfig, type SandboxConfig } from "./sandbox";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import type { PeerLinkStatus } from "./peers/poller";
import type { RemoteAgent } from "./peers/peer-link";
import { nestByManager, treeConnectors, type BareLoneRoot } from "./tui/agent-forest";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import { isValidPeerSenderIdSegment } from "./validation";
import { isCurrentAckOwner, type AckOwner } from "./ack-ownership";
import { isCodexBackedCli, metadataCliOrClaude, type AgentCli } from "./agent-cli";
import type { RepoCodexStartup } from "./repo-codex-startup";

/** States that can be written to meta.json */
export type MetaState = "creating" | "running" | "waiting" | "complete" | "stopped";

/** Cross-repo spawner provenance — records which agent created this one.
 *
 * `agent_id` may be a real agent ID (e.g. "agent-1234abcd") or an `@`-prefixed
 * sentinel:
 *   - `@system` — system coordinator (notifications routed via
 *     sendToSystemCoordinator → tmux send-keys to the ib-coordinator session)
 *   - `@<coordinator-id>` — the per-repo coordinator of `repo_path`, named by
 *     its agent ID (getCoordinatorAgentId). This is NOT an `ib send @<repo>`
 *     address: `@<name>` resolves registry names and nicknames, which differ
 *     from the ID for a dotted folder (`adamwulf_me` vs repo `adamwulfme`).
 *     Its readers: the watchdog's notifySpawner sends to the current
 *     coordinator of `repo_path`; the session-start hook prints the
 *     `@<registry name>` of `repo_path`; the agent-path ownership gate checks
 *     `repo_path` and compares the ID with the caller's.
 *   - `@telegram` — Phase 5 inbound dispatcher. Never appears as an actual
 *     spawner (the dispatcher does not own agents); it is used purely as
 *     `sendMessage`'s `fromAgent` label for coordinator-bound messages. The
 *     dispatcher sends its `<channel>`-wrapped bodies with `raw: true`, so
 *     these do NOT get a `[sent by @telegram]: ...` prefix — the
 *     `<channel source="telegram" user="...">` tag already carries the
 *     attribution. Listed here so future readers don't wonder where it comes
 *     from.
 *
 * `repo_path` is the spawner's repo when the spawner is a real agent or a
 * per-repo coordinator. It is `null` for the `@system` sentinel because the
 * system coordinator does not live inside a registered repo. (The same would
 * apply to `@telegram` if it ever appeared here.)
 *
 * KNOWN MAINTENANCE FOOTGUN: this is a conceptually N-way union (real ID |
 * @system | @<coordinator-id> | @telegram for sendMessage labels) packed into a
 * single string. A future caller that does `findAgent(spawned_by.agent_id)`
 * directly will silently no-op for any sentinel. If you add a new reader,
 * route through the watchdog notify path (or build a discriminated union)
 * rather than open-coding the lookup. Reviewers flagged a discriminated-union
 * refactor as the eventual fix; deferred for scope.
 */
export interface SpawnedBy {
  agent_id: string;
  repo_path: string | null;
}

export interface AgentMeta {
  id: string;
  session_id: string;
  /** Latest session plus store hints, checked again at archive time. */
  transcript?: { sessionId: string; path?: string; sqliteHome?: string };
  /**
   * Codex agents track their own rollout/session id here for `codex resume`;
   * claude agents leave it unset (they reuse the generated `session_id` UUID).
   */
  codex_session_id?: string;
  /** Per-launch policy check for a shared-checkout Codex repo coordinator. */
  repo_codex_startup?: RepoCodexStartup;
  /**
   * Antigravity CLI (`agy`) agents track their conversation UUID here for
   * `agy --conversation <uuid>` resume (SPEC-ANTIGRAVITY-CLI.md D12). Captured
   * from the `conversationId` field of the agy hook payloads. Claude and codex
   * agents leave it unset.
   */
  agy_conversation_id?: string;
  /**
   * Antigravity CLI version string captured from `agy --version` at spawn time
   * (SPEC-ANTIGRAVITY-CLI.md §6 risk 1 — 1.1.23 behaviour can drift weekly, so
   * the version is stamped so a later bug report can be pinned to a release).
   * Best-effort: an empty string when `agy --version` failed. Claude and codex
   * agents leave it unset.
   */
  agy_version?: string;
  tmux_session: string;
  /** Fully qualified delivery queue chosen at spawn. Absent on older agents. */
  queue_key?: string;
  prompt: string;
  manager: string | null;
  /** Manager whose shared checkout supplied this agent's worktree base at spawn. */
  shared_checkout_manager?: string;
  created: string;
  created_epoch: number;
  worktree: boolean;
  worker: boolean;
  model: string;
  /**
   * Reasoning-effort level resolved at spawn time (`low|medium|high|xhigh|max`).
   * Persisted so `resumeAgent` can re-derive the CLI effort flag on resume,
   * mirroring how `model` is persisted and re-read. Absent (or `null`) for
   * legacy agents spawned before effort existed — treated as "no override".
   */
  effort?: string;
  claude_pid: string;
  /** Unix epoch seconds when the current claude_pid was written. */
  claude_pid_epoch?: number;
  summary?: string;
  watchdog_pid?: number;
  agentType?: string;
  /**
   * Per-agent OVERRIDE of the agent's ability to spawn sub-agents. When set to
   * a boolean it takes precedence over the agent's type/worker logic in the
   * intercept-task hook (true = allow spawning, false = deny). When absent
   * (the default for every agent), the existing agentType/`worker` resolution
   * applies unchanged. Toggled at runtime via the `ib watch` 'b' permission
   * dialog. Distinct from `agentType` — the type stays intact so display and
   * session-start instructions are unaffected.
   */
  canSpawnChildren?: boolean;
  agentIcon?: string;
  /** Fully-resolved filesystem policy frozen at spawn time for resume parity. */
  paths?: PathsConfig;
  /**
   * MCP tools whose calls skip the PreToolUse path checks, frozen at spawn
   * from the agent-type layers (`toolsIgnoringPaths:`), for Claude agents only.
   * Same lifecycle as the Claude allow list in settings.local.json: kept on
   * resume and rehire, re-derived when a coordinator is reset. Read by the
   * Claude PreToolUse hook (src/hooks/agent-path.ts).
   */
  toolsIgnoringPaths?: string[];
  /** Fully-resolved sandbox policy frozen at spawn time for resume parity. */
  sandbox?: SandboxConfig;
  /** Fresh per-launch localhost proxy port (reallocated on every resume). */
  sandbox_proxy_port?: number;
  /** PID of the detached per-agent allowlist proxy. */
  sandbox_proxy_pid?: number;
  /**
   * Optional friendly alias the agent ALSO answers to in name resolution
   * (`ib send`, dashboard selection, etc). The immutable `id` remains the
   * canonical identity; nickname is a pure INPUT ALIAS — never used as an
   * internal key (see buildAgentTree's byId callout). Globally unique across
   * all repos. Set/cleared via `ib nickname`. Absent (never "") when unset.
   */
  nickname?: string;
  state?: MetaState;
  state_updated_at?: number;
  spawned_by?: SpawnedBy | null;
  /**
   * Set by a scheduled task with auto-retire on (SPEC §21.3): the agent's
   * watchdog retires it once its state is `complete`. Only `true` turns it on;
   * absent for every other agent.
   */
  auto_retire?: boolean;
}

/** Resolve the display icon for an agent from meta fields with legacy fallback */
export function resolveAgentIcon(meta: AgentMeta): string {
  if (meta.agentIcon) return meta.agentIcon;
  if (meta.agentType === REPO_COORDINATOR_TYPE) return "◇";
  if (meta.worker) return "⚙";
  return "◆";
}

/**
 * Resolve a single-character icon for text-only contexts (e.g. inject-status).
 * Uses agentIcon if single char, else derives from agentType name or legacy booleans.
 */
export function resolveAgentIconChar(meta: AgentMeta): string {
  if (meta.agentIcon && meta.agentIcon.length === 1) return meta.agentIcon;
  if (meta.agentType) {
    if (meta.agentType === REPO_COORDINATOR_TYPE) return "c";
    if (meta.agentType === "worker") return "w";
    return meta.agentType[0] ?? "m";
  }
  if (meta.worker) return "w";
  return "m";
}

export interface Agent {
  id: string;
  repoPath: string;
  /** The repo's display name: its nickname when set, else its registry name. What the screen shows. */
  repoName: string;
  /**
   * The repo's registry name (RepoEntry.name), which a nickname rename never
   * changes. The middle segment of the agent's fully qualified id in `ib
   * watch` (`<machine>/<repo>/<agent>`, SPEC §17.1), and the `repoRegistryName`
   * a peer is sent (SPEC §20.4). Equal to repoName for a repo with no nickname.
   */
  repoRegistryName: string;
  meta: AgentMeta;
  /** The local tree can display a placeholder or repaired metadata. Peers require a real agent identity. */
  metadataError?: string;
  /** Latest watchdog-owned transient state, when available. */
  transient?: TransientState | null;
  state: AgentState;
  age: string;
  archived: boolean;
  /** Actual agents/<id> or timestamped archive directory backing this record. */
  storageDir?: string;
  orphaned?: boolean;
  /**
   * The agents drawn beneath this one by buildAgentTree, which breaks a
   * manager cycle to draw it. For "who manages whom" read `managerAgent`.
   */
  children: Agent[];
  /**
   * The manager relation by metadata, as buildAgentTree resolved it: the
   * agent `meta.manager` names in this agent's repo, a hidden repo
   * coordinator or a cycle member included. Null when it names none, names
   * itself, or names an agent that is missing or archived. Undefined until
   * buildAgentTree runs. Unlike `children`, it is never cut to draw a cycle,
   * so the Favorites chain, `ib list --manager` and reassign's picker read it.
   */
  managerAgent?: Agent | null;
}

export interface PendingQuestion {
  id: string;
  agent: string;
  question: string;
  timestamp: string;
  status: "pending" | "acknowledged";
  /**
   * The repo whose user-questions.json the question was read from. Set by the
   * reader (readPendingQuestions / readAllQuestions), never stored in the file.
   * With `agent` it names the asking agent: an agent id is unique only per repo.
   * On a peer question, the peer agent's path, which can also exist here.
   */
  repoPath: string;
  /**
   * Set only on a question from a paired machine (SPEC §20.5): the peer's id,
   * its paired name and the repo's registry name there. Local-only paths,
   * which match on `repoPath` and `agent`, skip such a question.
   */
  peer?: { id: string; name: string; repo: string };
}

/** Grace period for newly created agents before treating missing tmux as "stopped" (ms) */
export const CREATING_GRACE_PERIOD_MS = 6_000;

/** Check if an agent was created recently (within the grace period).
 * Uses created_epoch (seconds since epoch) from meta.json. */
export function isRecentlyCreated(createdEpoch: number): boolean {
  if (!createdEpoch) return false;
  const ageMs = Date.now() - createdEpoch * 1000;
  return ageMs < CREATING_GRACE_PERIOD_MS;
}

/**
 * Check if an agent directory was recently created (within the grace period).
 * Uses the directory's filesystem birthtime. Used to suppress read errors for
 * directories that are still being set up by `ib new-agent`.
 *
 * Injectable via `isRecentlyCreatedDirCtx` for testing.
 */
async function _isRecentlyCreatedDir(dirPath: string): Promise<boolean> {
  try {
    const dirStat = await stat(dirPath);
    const ageMs = Date.now() - dirStat.birthtimeMs;
    return ageMs < CREATING_GRACE_PERIOD_MS;
  } catch {
    return false;
  }
}

export const isRecentlyCreatedDirCtx = new InjectionContext<(dirPath: string) => Promise<boolean>>(_isRecentlyCreatedDir);

/** Window during which a `[spawn] start` log line without a terminating
 * `spawn OK` / `spawn FAILED` is treated as an in-progress spawn rather than
 * an orphaned agent dir. Tuned for slow `git worktree add` on large repos
 * (60–90s checkouts), with headroom. */
export const SPAWN_IN_PROGRESS_WINDOW_MS = 5 * 60 * 1000;

/**
 * Result of inspecting agent.log to classify a missing-meta.json directory.
 * - "in_progress": [spawn] start within window, no terminating line → render as creating
 * - "orphan": no start line, or stale, or terminated → existing orphan behavior
 */
export type SpawnLogStatus =
  | { kind: "in_progress"; startEpochMs: number }
  | { kind: "orphan" };

/**
 * Parse an agent.log to determine whether a spawn is currently in progress.
 * Used by readAgentsFromDir() to differentiate slow-but-running spawns (which
 * the dashboard should render as state='creating') from truly orphaned dirs.
 *
 * Looks for the most recent `[spawn] start` line and checks that no
 * `spawn OK` or `spawn FAILED` line appears after it within the window.
 */
async function _classifySpawnLog(agentDir: string, pinned = false, budget?: BrokerLookupBudget): Promise<SpawnLogStatus> {
  const logPath = join(agentDir, "agent.log");
  let text: string;
  try {
    if (pinned) {
      text = await withPinnedDirectory(agentDir, false, async dir =>
        (await readBoundedRegularFile(join(dir, "agent.log"), 64 * 1024, true, budget?.reserve)).text);
    } else {
      const file = Bun.file(logPath);
      if (!(await file.exists())) return { kind: "orphan" };
      text = await file.text();
    }
  } catch {
    return { kind: "orphan" };
  }

  // Lines look like:  [2026-04-28 15:45:57] [spawn] start id=agent-xxx ...
  // Walk from the end so we find the most recent start.
  const lines = text.split("\n");
  let startIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.includes("[spawn] start ")) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return { kind: "orphan" };

  // Any terminator AFTER the start line means the spawn is no longer in progress.
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes("spawn OK") || line.includes("spawn FAILED")) {
      return { kind: "orphan" };
    }
  }

  // Parse timestamp from the start line: [YYYY-MM-DD HH:MM:SS]
  const startLine = lines[startIdx]!;
  const tsMatch = startLine.match(/^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]/);
  if (!tsMatch) return { kind: "orphan" };
  // logAgent() writes timestamps in local time, so parse as local.
  const [, y, mo, d, h, mi, s] = tsMatch;
  const startEpochMs = new Date(
    Number(y), Number(mo) - 1, Number(d),
    Number(h), Number(mi), Number(s),
  ).getTime();
  if (!Number.isFinite(startEpochMs)) return { kind: "orphan" };

  if (nowMsCtx.fn() - startEpochMs > SPAWN_IN_PROGRESS_WINDOW_MS) {
    return { kind: "orphan" };
  }
  return { kind: "in_progress", startEpochMs };
}

export const classifySpawnLogCtx = new InjectionContext<(agentDir: string) => Promise<SpawnLogStatus>>(_classifySpawnLog);

/**
 * Acquire an advisory lock on a meta.json so concurrent read-modify-write
 * operations across the codex SessionStart + PreToolUse hooks (and any future
 * RMW caller) don't lose each other's mutations. The lock file is created
 * with O_EXCL and removed in `finally`. Short retry loop tolerates a
 * sibling-handler firing milliseconds earlier; max wait ~1s, then the lock is
 * forcibly stolen (the previous holder probably crashed mid-op).
 */
async function acquireMetaLock(agentDir: string): Promise<{ release: () => Promise<void> } | null> {
  const lockPath = join(agentDir, ".meta.lock");
  const startMs = Date.now();
  const tokenBody = `${process.pid}:${randomUUID()}`;
  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(tokenBody);
      await handle.close();
      return {
        release: async () => {
          try {
            const cur = await Bun.file(lockPath).text();
            if (cur === tokenBody) await unlink(lockPath);
          } catch { /* lock already gone */ }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
      if (Date.now() - startMs > 1000) {
        try { await unlink(lockPath); } catch { /* race ok */ }
        continue;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

/**
 * Mutate meta.json under a per-agent advisory lock. The mutator receives the
 * current parsed object, mutates in place (or returns a replacement), and the
 * helper persists via unique-suffixed tmp file + atomic rename. Returns true
 * if a write happened, false if meta.json was missing or the mutator returned
 * `null` (signaling "no change").
 *
 * The unique tmp suffix (".tmp.<pid>.<uuid>") is critical: two writers
 * sharing ".tmp" would clobber each other's intermediate state and could
 * surface a corrupted JSON file under the rename. The advisory lock prevents
 * lost mutations (writer A's read → writer B's read → A renames → B renames,
 * losing A's changes).
 */
export async function mutateAgentMeta(
  agentDir: string,
  mutator: (meta: Record<string, unknown>) => Record<string, unknown> | null | void,
): Promise<boolean> {
  const metaPath = join(agentDir, "meta.json");
  // Pre-lock existence check (cheap, avoids taking the lock for a missing file).
  if (!(await Bun.file(metaPath).exists())) return false;

  const lock = await acquireMetaLock(agentDir);
  try {
    // Critical: re-create the BunFile reference UNDER the lock. Bun.file()
    // binds to the inode at construction; after a sibling writer's `rename`
    // swaps the file, an old BunFile reference reads stale/empty bytes and
    // `.json()` throws "Failed to parse JSON". Creating it fresh here means
    // we always read the latest committed inode.
    const fileUnderLock = Bun.file(metaPath);
    const current = await fileUnderLock.json();
    const result = mutator(current);
    if (result === null) return false;
    const next = result ?? current;
    const tmpPath = `${metaPath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await writeFile(tmpPath, JSON.stringify(next, null, 2));
      await rename(tmpPath, metaPath);
      return true;
    } catch {
      try { await unlink(tmpPath); } catch { /* tmp already gone */ }
      return false;
    }
  } catch {
    return false;
  } finally {
    if (lock) await lock.release();
  }
}

/**
 * Write agent state to meta.json atomically. Uses `mutateAgentMeta` so a
 * concurrent codex SessionStart `writeAgentState("running")` and a
 * PreToolUse `captureCodexSessionId` both land in the final file.
 * No-op if meta.json doesn't exist.
 *
 * A write that CHANGES the stored state also drops the manager's `ack`
 * (SPEC §8.5.2) in the same locked write. The ack covers one waiting or
 * complete episode, and a state change ends that episode — even a
 * waiting → running → waiting flip that happens between two watchdog polls.
 * Rewriting the same state keeps the ack.
 */
export async function writeAgentState(agentDir: string, state: MetaState): Promise<void> {
  await mutateAgentMeta(agentDir, (meta) => {
    if (meta.state !== state) delete meta.ack;
    meta.state = state;
    meta.state_updated_at = Math.floor(Date.now() / 1000);
  });
}

/**
 * An acknowledgement of an agent's current waiting or complete
 * episode, written by `ib ack` to the child's meta.json as `ack` (SPEC §8.5.2).
 * While it is current, the Stop hook and the watchdog send no automatic
 * notices about that episode to the manager.
 */
export interface AgentAck extends AckOwner {
  /** The stored state the ack covers. */
  state: "waiting" | "complete";
  /** Epoch seconds when `ib ack` wrote it. */
  at: number;
}

/**
 * Return the ack in a parsed meta.json when it is current, else null. An ack
 * is current only while its state and recorded ownership still match.
 */
export function currentAck(meta: unknown, targetRepo?: string): AgentAck | null {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const record = meta as Record<string, unknown>;
  const ack = record.ack;
  if (!ack || typeof ack !== "object" || Array.isArray(ack)) return null;
  const { state, by, at, spawner_repo, coordinator_repo } = ack as Record<string, unknown>;
  if (state !== "waiting" && state !== "complete") return null;
  if (state !== record.state) return null;
  if (typeof by !== "string" || !by || !isCurrentAckOwner(record, by, spawner_repo, coordinator_repo, targetRepo)) return null;
  return { state, by, at: typeof at === "number" ? at : 0,
    ...(typeof spawner_repo === "string" && { spawner_repo }),
    ...((typeof coordinator_repo === "string" || coordinator_repo === null) && { coordinator_repo }) };
}

/**
 * Read an agent's current ack straight from meta.json (no mtime cache), for
 * the watchdog, which must see an ack — or its removal — on the next poll.
 * Null when there is no current ack or meta.json cannot be read.
 */
export async function readAgentAck(agentDir: string): Promise<AgentAck | null> {
  try {
    return currentAck(await Bun.file(join(agentDir, "meta.json")).json(), dirname(dirname(dirname(agentDir))));
  } catch {
    return null;
  }
}

/**
 * Transient observations about an agent, owned by the per-agent watchdog.
 * Persisted to meta.transient.json (sibling of meta.json) so ib watch can
 * read the watchdog's classification instead of running its own tmux capture.
 *
 * The watchdog is the single writer — no locks needed. Readers must check
 * watchdog liveness (process.kill(pid, 0)) and freshness (updated_at_ms)
 * before trusting these fields, and fall back to live capture otherwise.
 */
/**
 * The three slow agent operations that take out a durable, cross-process
 * marker so a second conflicting op is refused while one is in flight.
 * `merge_check` and `merging` are distinct on disk (so the refusal message
 * can say "merge-checking" vs "merging") but collapse to a single `merging`
 * render label in detectAgentStates.
 */
export type AgentOperationKind = "merge_check" | "merging" | "restarting";

/**
 * A long-running op marker, present only while the op is in flight. Written
 * by mergeCheckAgent/mergeAgent/resumeAgent (via acquireAgentOperation) and
 * cleared in their `finally`. A crash mid-op leaves the marker behind, which
 * is what enables dead-holder reclaim and stuck detection.
 */
export interface AgentOperation {
  kind: AgentOperationKind;
  pid: number; // process running the op (process.pid of the caller)
  started_at_ms: number;
}

export interface TransientState {
  tmux_compacting: boolean;
  tmux_rate_limited: boolean;
  tmux_api_error: boolean;
  tmux_api_terms: boolean;
  tmux_api_safeguard: boolean;
  has_background_tasks: boolean;
  updated_at_ms: number;
  watchdog_pid: number;
  /** Unix epoch seconds when this watchdog process started. */
  watchdog_pid_epoch?: number;
  // Wall-clock ms when the agent was most recently restarted/resumed. Used by
  // the watchdog to identify Claude CLI auto-compaction immediately after a
  // restart, without changing durable meta.json shape.
  last_restarted_at_ms?: number | null;
  // Wall-clock ms when the watchdog sent the post-restart compact-cancel
  // Escape sequence. Prevents repeated Escape bursts for the same restart.
  restart_compact_escape_sent_at_ms?: number | null;
  // Present only while a long-running op (merge-check/merge/restart) is in
  // flight. Absent on older files; a malformed value is treated as absent.
  operation?: AgentOperation | null;
  // Remaining-context thresholds whose autoprompt has already fired in the
  // current context window. Persisted so pause/resume or watchdog restart
  // does not re-send already-fired prompts.
  autoprompt_fired?: number[];
  // Claude session_id associated with autoprompt_fired, so /clear (a new
  // session_id) resets fired thresholds even across watchdog restarts.
  autoprompt_session_id?: string | null;
}

/** Allowed values for AgentOperation.kind — used to validate on read. */
const AGENT_OPERATION_KINDS: ReadonlySet<string> = new Set([
  "merge_check",
  "merging",
  "restarting",
]);

/**
 * Validate a raw `operation` value read from disk. Returns the typed
 * AgentOperation when well-formed (object with kind in the allowed set,
 * numeric pid > 0, numeric started_at_ms > 0); otherwise undefined so the
 * field is treated as absent without rejecting the whole transient read.
 */
function parseAgentOperation(raw: unknown): AgentOperation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const op = raw as Record<string, unknown>;
  if (typeof op.kind !== "string" || !AGENT_OPERATION_KINDS.has(op.kind)) return undefined;
  if (typeof op.pid !== "number" || !(op.pid > 0)) return undefined;
  if (typeof op.started_at_ms !== "number" || !(op.started_at_ms > 0)) return undefined;
  return {
    kind: op.kind as AgentOperationKind,
    pid: op.pid,
    started_at_ms: op.started_at_ms,
  };
}

/**
 * Read meta.transient.json for an agent. Returns null if missing or malformed.
 */
export async function readAgentTransient(agentDir: string, pinned = false, requireValid = false): Promise<TransientState | null> {
  const path = join(agentDir, "meta.transient.json");
  try {
    const file = Bun.file(path);
    if (!pinned && !await file.exists()) return null;
    const data = pinned ? JSON.parse((await readBoundedRegularFile(path, 64 * 1024)).text) : await file.json();
    if (
      !data ||
      typeof data !== "object" ||
      typeof data.tmux_compacting !== "boolean" ||
      typeof data.tmux_rate_limited !== "boolean" ||
      typeof data.has_background_tasks !== "boolean" ||
      typeof data.updated_at_ms !== "number" ||
      typeof data.watchdog_pid !== "number"
    ) {
      if (requireValid) throw new Error("Malformed agent transient state");
      return null;
    }
    const operation = parseAgentOperation(data.operation);
    if (requireValid && data.operation != null && !operation) throw new Error("Malformed agent operation marker");
    return {
      tmux_compacting: data.tmux_compacting,
      tmux_rate_limited: data.tmux_rate_limited,
      // Field added later — older transient files default to false on read.
      tmux_api_error: typeof data.tmux_api_error === "boolean" ? data.tmux_api_error : false,
      // Field added later — older transient files default to false on read.
      tmux_api_terms: typeof data.tmux_api_terms === "boolean" ? data.tmux_api_terms : false,
      // Field added later — older transient files default to false on read.
      tmux_api_safeguard: typeof data.tmux_api_safeguard === "boolean" ? data.tmux_api_safeguard : false,
      has_background_tasks: data.has_background_tasks,
      updated_at_ms: data.updated_at_ms,
      watchdog_pid: data.watchdog_pid,
      watchdog_pid_epoch:
        typeof data.watchdog_pid_epoch === "number" &&
        Number.isFinite(data.watchdog_pid_epoch) &&
        data.watchdog_pid_epoch > 0
          ? data.watchdog_pid_epoch
          : undefined,
      last_restarted_at_ms: typeof data.last_restarted_at_ms === "number" ? data.last_restarted_at_ms : null,
      restart_compact_escape_sent_at_ms: typeof data.restart_compact_escape_sent_at_ms === "number"
        ? data.restart_compact_escape_sent_at_ms
        : null,
      // Field added later — absent on older files; a malformed value is
      // ignored (treated as absent) rather than rejecting the whole read.
      operation: operation ?? null,
      ...(Array.isArray(data.autoprompt_fired)
        ? {
            autoprompt_fired: data.autoprompt_fired.filter(
              (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100,
            ),
          }
        : {}),
      ...(typeof data.autoprompt_session_id === "string" && data.autoprompt_session_id !== ""
        ? { autoprompt_session_id: data.autoprompt_session_id }
        : data.autoprompt_session_id === null
          ? { autoprompt_session_id: null }
          : {}),
    };
  } catch (err) {
    if (requireValid && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

/**
 * Write meta.transient.json atomically (.tmp + rename).
 * Best-effort: silently swallows write errors so a failing watchdog write
 * does not crash the watchdog loop.
 */
export async function writeAgentTransient(agentDir: string, data: TransientState): Promise<void> {
  const path = join(agentDir, "meta.transient.json");
  try {
    const tmpPath = path + ".tmp";
    await writeFile(tmpPath, JSON.stringify(data, null, 2));
    await rename(tmpPath, path);
  } catch {
    /* best-effort */
  }
}

/** A zeroed transient used as the read-modify-write base when none exists. */
function emptyTransient(): TransientState {
  return {
    tmux_compacting: false,
    tmux_rate_limited: false,
    tmux_api_error: false,
    tmux_api_terms: false,
    tmux_api_safeguard: false,
    has_background_tasks: false,
    updated_at_ms: 0,
    watchdog_pid: 0,
    watchdog_pid_epoch: undefined,
    last_restarted_at_ms: null,
    restart_compact_escape_sent_at_ms: null,
    operation: null,
  };
}

/**
 * How old a lock generation (or a reclaim claim) must be before anyone may
 * step over it.
 *
 * ORDERING CONSTRAINT: this must stay strictly greater than
 * PROCESS_START_CACHE_TTL_MS, and assertLifecycleTimingInvariant enforces it
 * at module load — see the note there for why. Raising the cache TTL past this
 * value would otherwise silently make LIVE locks stealable.
 */
export const LIFECYCLE_LOCK_STALE_MS = 120_000;
const LIFECYCLE_LOCK_RETRY_MS = 25;

/**
 * Upper bound on reclaim slots per stale lock generation. A slot is only
 * stepped over when its recorded reclaimer is AFFIRMATIVELY gone, so the only
 * way to consume slots is a reclaimer dying inside the microseconds between
 * claiming one and finishing the steal. Exhausting the bound fails safe (the
 * caller reports the agent busy) rather than unlinking another process's claim.
 */
const LIFECYCLE_LOCK_RECLAIM_SLOT_LIMIT = 16;

export interface AgentLifecycleLock {
  release: () => Promise<void>;
}

/** Path of the Nth reclaim claim for one stale lock generation. */
function lifecycleReclaimClaimPath(lockPath: string, staleToken: string, slot: number): string {
  return `${lockPath}.reclaim.${staleToken}.${slot}`;
}

/**
 * Read the PID epoch out of a lifecycle lock or reclaim-claim record.
 *
 * Both records stamp `pid_epoch` with the writer's REAL process start time
 * (selfProcessStartEpochSeconds), not the wall clock at write time. That is a
 * deliberate difference from claude_pid_epoch / watchdog_pid_epoch, which are
 * PID-WRITE stamps taken moments after their process starts: an `ib watch`
 * that has been up for hours acquires locks long after it started, so a
 * write-time stamp would sit way outside CLAUDE_PID_START_MARGIN_SECONDS and
 * make every record it wrote look recycled. Recording the true start makes the
 * comparison exact.
 *
 * `undefined` for a record written by an older binary (or by a process that
 * could not read its own start time). Callers must treat that as "cannot
 * confirm the holder is gone", never as permission to steal — which is exactly
 * what isPidAliveSince does with an absent epoch.
 */
function lifecycleRecordPidEpoch(record: any): number | undefined {
  const epoch = Number(record?.pid_epoch);
  return Number.isFinite(epoch) && epoch > 0 ? epoch : undefined;
}

/**
 * Write a lifecycle staging file, WITHOUT creating parent directories.
 *
 * `Bun.write` makes missing parents, so publishing via a staging file quietly
 * gained the power to recreate a deleted `.itsybitsy/agents` tree — where the
 * `open(wx)` this replaced simply returned ENOENT and the caller failed safe.
 * `open(wx)` here restores that, and the exclusivity is free: staging names
 * carry a uuid, so a collision means something is badly wrong.
 *
 * Writing the body in two steps is safe for staging specifically, which is the
 * whole reason staging exists: nothing reads this path, and it is linked into
 * place only after the write has completed.
 *
 * `writeFile`, not `write`. A bare `write` may take fewer bytes than it was
 * handed and simply report how many — and this body is published verbatim by
 * `link`, so a short write publishes a truncated record. That is precisely the
 * half-written lock staging exists to make impossible. `writeFile` loops until
 * the buffer is drained.
 */
async function writeLifecycleStagingFile(path: string, body: string): Promise<void> {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(body);
  } finally {
    await handle.close();
  }
}

/**
 * Whether a reclaim claim is old enough to be stepped over.
 *
 * `created_at_ms` was being stamped into every claim and never read by anything,
 * so a claim had no age gate at all: an incorrect liveness verdict was, by
 * itself, enough to take one. Age is the second, independent condition — a
 * claim lives for microseconds between being linked into place and the steal
 * resolving, so anything that survives the stale threshold is crash debris.
 *
 * Falls back to the file's mtime when the record carries no usable stamp
 * (written by an older binary). `link` publishes the claim from a staging file
 * without changing its mtime, so the file's own timestamp dates the claim just
 * as well. With neither, the claim is unavailable evidence and stays untouched
 * rather than becoming steppable by default.
 *
 * The cost of this gate is bounded and non-destructive: a reclaimer that is
 * SIGKILLed inside that microsecond window makes its slot unavailable for the
 * stale threshold. That is a delay, never a wedge — the claim becomes
 * steppable once it ages out, and callers meanwhile fail safe by reporting the
 * agent busy.
 */
async function isLifecycleClaimStale(claimPath: string, claim: any): Promise<boolean> {
  const createdAtMs = Number(claim?.created_at_ms);
  let ageBasisMs: number;
  if (Number.isFinite(createdAtMs) && createdAtMs > 0) {
    ageBasisMs = createdAtMs;
  } else {
    try {
      ageBasisMs = (await stat(claimPath)).mtimeMs;
    } catch {
      return false;
    }
  }
  return Date.now() - ageBasisMs > LIFECYCLE_LOCK_STALE_MS;
}

/**
 * Claim the exclusive right to reclaim ONE stale lock generation, returning the
 * slot index claimed or null when the claim is unavailable.
 *
 * The claim is what makes reclamation safe. Re-reading the token immediately
 * before unlinking only narrows the window — two contenders can both pass that
 * re-read, and the second unlink then removes the NEW lock the first just
 * acquired, leaving both believing they hold it. Here the claim file is created
 * with an atomic create-if-absent and is keyed on the stale generation's token,
 * so at most one process may ever remove that generation. Combined with the
 * caller's affirmative dead-owner check (the generation's own holder can never
 * release it), a held claim means the lock file cannot change underneath us.
 *
 * The claim is published via `link` from a fully-written staging file rather
 * than `open(wx)` + write, so a contender can never read a half-written claim
 * and mistake a live reclaimer for a crashed one.
 */
async function claimStaleLifecycleLock(
  lockPath: string,
  staleToken: string,
): Promise<number | null> {
  for (let slot = 0; slot < LIFECYCLE_LOCK_RECLAIM_SLOT_LIMIT; slot++) {
    const claimPath = lifecycleReclaimClaimPath(lockPath, staleToken, slot);
    const stagingPath = `${lockPath}.reclaim.staging.${process.pid}.${randomUUID()}`;
    try {
      await writeLifecycleStagingFile(
        stagingPath,
        JSON.stringify({
          pid: process.pid,
          pid_epoch: selfProcessStartEpochSeconds(),
          created_at_ms: Date.now(),
        }),
      );
      await link(stagingPath, claimPath);
      return slot;
    } catch (error: any) {
      if (error?.code !== "EEXIST") return null;
      // A claim already exists. NEVER unlink it to take over: two contenders
      // racing that unlink would both end up holding the claim, which is the
      // same two-owner bug one level down. Step to the next slot — itself an
      // exclusive create — only when the current claim's reclaimer is
      // affirmatively gone. An unreadable claim is unavailable evidence.
      let claim: any;
      try {
        claim = JSON.parse((await readBoundedRegularFile(claimPath, 4096)).text);
      } catch {
        return null;
      }
      const claimPid = Number(claim?.pid);
      if (
        !Number.isFinite(claimPid) ||
        claimPid <= 0 ||
        // Identity, not bare liveness: one recycled PID would otherwise make a
        // long-dead reclaimer look alive forever and wedge this generation.
        //
        // UNCACHED. Stepping over a claim is destructive — it hands this
        // generation to a second process, which is precisely what the claim
        // exists to prevent — so it may not be decided from a cached
        // process-start read. A cache entry left by a since-recycled PID makes
        // a LIVE reclaimer look gone, and the step-over then deletes that live
        // process's claim file. Not isPidIdentityCurrent: its strict verdict on
        // absent evidence would make every legacy no-epoch claim instantly
        // steppable, converting a wedge into a live steal.
        isPidAliveSinceUncached(claimPid, lifecycleRecordPidEpoch(claim)) ||
        // Age, independently of liveness. A claim is held for microseconds in
        // the normal path, so anything worth stepping over is crash debris and
        // is necessarily old. Requiring the same threshold a stale LOCK must
        // clear means a wrong liveness verdict is not on its own sufficient to
        // steal a claim — the two guards have to fail together.
        !(await isLifecycleClaimStale(claimPath, claim))
      ) {
        return null;
      }
    } finally {
      try {
        await unlink(stagingPath);
      } catch {
        // Never created, or already linked into place — the link is what counts.
      }
    }
  }
  return null;
}

/**
 * Best-effort sweep of staging files abandoned by a process that died between
 * writing one and linking it into place. Both publishers remove their staging
 * file in a `finally`, so this only ever finds crash debris — but nothing else
 * collects it, and it accumulates beside the agent directories forever.
 *
 * Scoped to one lock path rather than one generation: staging names carry the
 * writer's pid, not the generation token (they are written BEFORE a generation
 * is settled). Removal requires the writer to be affirmatively gone AND the
 * file to be older than the stale threshold — in the normal path a staging
 * file exists for microseconds, so neither a live contender's file nor a
 * freshly abandoned one is ever touched.
 *
 * Never throws and never gates anything: a failed sweep must not block or
 * authorize a reclaim.
 */
async function sweepAbandonedLifecycleStaging(lockPath: string): Promise<void> {
  const dir = dirname(lockPath);
  const base = basename(lockPath);
  const prefixes = [`${base}.staging.`, `${base}.reclaim.staging.`];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    const prefix = prefixes.find((p) => entry.startsWith(p));
    if (!prefix) continue;
    const writerPid = Number(entry.slice(prefix.length).split(".")[0]);
    if (!Number.isFinite(writerPid) || writerPid <= 0 || isPidAliveCtx.fn(writerPid)) {
      continue;
    }
    const path = join(dir, entry);
    try {
      const info = await stat(path);
      if (now - info.mtimeMs <= LIFECYCLE_LOCK_STALE_MS) continue;
      await unlink(path);
    } catch {
      /* already gone, or swept by someone else — nothing to do */
    }
  }
}

/**
 * Drop reclaim claims for a generation, newest slot first. Safe once the steal
 * has resolved: a reclaimed generation can never return to the lock path
 * (tokens are unique), so any contender that later wins a freed slot aborts at
 * its own re-read instead of touching the live lock.
 */
async function releaseStaleLifecycleClaims(
  lockPath: string,
  staleToken: string,
  throughSlot: number,
): Promise<void> {
  for (let slot = throughSlot; slot >= 0; slot--) {
    try {
      await unlink(lifecycleReclaimClaimPath(lockPath, staleToken, slot));
    } catch {
      /* best-effort cleanup */
    }
  }
}

/**
 * The lock generation currently published at a path.
 *
 * `owner` is null when the body was READ SUCCESSFULLY but is definitively not
 * a lock record: a zero-byte file left by an older binary that created the
 * lock with `open(wx)` and died before writing the body, or a body corrupted
 * from outside this protocol. Those generations still get a `token` — derived
 * from size and mtime, the only identity a bodyless file has — so the reclaim
 * protocol can serialize on them exactly like a real generation.
 */
interface LifecycleLockGeneration {
  /** Identity of this exact generation; keys the reclaim claim. */
  token: string;
  /** Parsed owner record, or null when the body is not one. */
  owner: { pid: number; pidEpoch: number | undefined; createdAtMs: number } | null;
  /** Filesystem mtime — the only age signal a bodyless lock carries. */
  mtimeMs: number;
}

/**
 * Read the generation published at `path`, or null when the file cannot be
 * OBSERVED at all (missing, or a stat/read failure). A failed observation is
 * unavailable evidence and must never become permission to remove the lock;
 * only a successful read of a definitively-invalid body downgrades to the
 * bodyless (mtime-aged) generation.
 */
async function readLifecycleLockGeneration(
  path: string,
): Promise<LifecycleLockGeneration | null> {
  const file = await readBoundedRegularFile(path, 4096).catch(() => null);
  if (!file) return null;
  const { mtimeMs, size, text: body } = file;
  let parsed: any = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    /* definitively not a record — fall through to the bodyless generation */
  }
  const token = parsed?.token;
  const pid = Number(parsed?.pid);
  const createdAtMs = Number(parsed?.created_at_ms);
  if (
    typeof token === "string" &&
    /^[a-zA-Z0-9_.-]{1,128}$/.test(token) &&
    Number.isFinite(pid) &&
    pid > 0 &&
    Number.isFinite(createdAtMs)
  ) {
    return {
      token,
      owner: { pid, pidEpoch: lifecycleRecordPidEpoch(parsed), createdAtMs },
      mtimeMs,
    };
  }
  // Size and mtime are both preserved by rename, so this token survives the
  // move-aside step of the steal and can be re-verified there.
  return { token: `malformed.${size}.${Math.floor(mtimeMs)}`, owner: null, mtimeMs };
}

/**
 * Crash recovery for a lock whose owner is affirmatively gone. Returns true
 * only when this process removed the stale generation, meaning the caller
 * should immediately retry its exclusive create.
 */
async function reclaimStaleLifecycleLock(lockPath: string): Promise<boolean> {
  const generation = await readLifecycleLockGeneration(lockPath);
  // An unreadable lock is unavailable evidence, not permission to remove it.
  if (!generation) return false;

  const now = Date.now();
  if (generation.owner) {
    if (
      !(now - generation.owner.createdAtMs > LIFECYCLE_LOCK_STALE_MS) ||
      // Identity, not bare liveness. A bare check on the recorded number lets
      // ONE recycled PID make a long-dead owner look alive forever, wedging
      // this generation permanently — the same PID-reuse hazard the epoch was
      // introduced for on the reaping paths. An absent epoch (older binary) or
      // an unreadable start time still reads as alive, so neither becomes
      // permission to steal.
      //
      // UNCACHED, for the same reason the claim gate is: a cached process-start
      // read can report a LIVE lock owner as gone, and this gate authorizes
      // removing that owner's lock. Age alone does not cover it — the owner of
      // a 200s-old lock can be alive and simply slow.
      isPidAliveSinceUncached(generation.owner.pid, generation.owner.pidEpoch)
    ) {
      return false;
    }
  } else if (!(now - generation.mtimeMs > LIFECYCLE_LOCK_STALE_MS)) {
    // Bodyless backstop. A lock with no owner record names no process, so
    // liveness cannot be checked at all and mtime age is the only evidence
    // available. Every lock this binary publishes is complete before it is
    // linked into place, so a bodyless lock can only come from an older
    // binary's create-then-write window or from outside this protocol — and
    // either way nothing is going to finish writing it. Requiring the full
    // stale threshold keeps this from ever racing a live publisher.
    return false;
  }

  const staleToken = generation.token;
  const slot = await claimStaleLifecycleLock(lockPath, staleToken);
  if (slot === null) return false;

  try {
    // Opportunistic, under the claim so it runs at most once per generation.
    // Purely janitorial — it can neither block nor authorize what follows.
    await sweepAbandonedLifecycleStaging(lockPath);

    // Re-read under the claim. If the generation we validated is already gone,
    // an earlier reclaimer finished the job and a NEW owner may hold the lock —
    // touching it here is exactly the double-steal the claim exists to stop.
    const current = await readLifecycleLockGeneration(lockPath);
    if (current?.token !== staleToken) return false;

    // Nothing can change the lock path now, so move it aside atomically and
    // verify what we actually took before treating the path as free.
    const stolenPath = `${lockPath}.reclaimed.${staleToken}.${slot}`;
    try {
      await rename(lockPath, stolenPath);
    } catch {
      return false;
    }
    const stolen = await readLifecycleLockGeneration(stolenPath);
    if (stolen?.token !== staleToken) {
      // Reachable: `rename` can fail after the re-read (and the re-read itself
      // races anything outside this protocol), and the move-aside leaves
      // lockPath briefly absent, so a contender can publish a NEW lock there
      // in between. Put the file back with an atomic create-if-absent and fail
      // safe rather than destroying whatever now holds the path.
      try {
        await link(stolenPath, lockPath);
      } catch {
        /* a newer lock already occupies the path */
      }
      try {
        await unlink(stolenPath);
      } catch {
        /* best-effort */
      }
      return false;
    }
    try {
      await unlink(stolenPath);
    } catch {
      /* best-effort — the stale generation is already off the lock path */
    }
    return true;
  } finally {
    await releaseStaleLifecycleClaims(lockPath, staleToken, slot);
  }
}

/**
 * Acquire the cross-process lock that separates lifecycle creation from
 * destructive orphan cleanup. The lock lives beside the agent directory so
 * merge/removal cannot make it disappear while held.
 *
 * Callers that cannot acquire within `waitMs` must fail safe: lifecycle
 * cleanup is skipped and lifecycle operations report that the agent is busy.
 */
export async function acquireAgentLifecycleLock(
  agentDir: string,
  waitMs = 2_000,
  lockBase?: string,
): Promise<AgentLifecycleLock | null> {
  const lockPath = `${lockBase ?? agentDir}.lifecycle.lock`;
  const deadline = Date.now() + Math.max(0, waitMs);
  const token = randomUUID();

  while (true) {
    // Publish via a fully-written staging file linked into place, exactly like
    // claimStaleLifecycleLock publishes its claims. `open(wx)` + write creates
    // the lock at ZERO BYTES and only then writes the body: a process killed
    // in that window leaves a bodyless lock that names no owner, which no
    // reclaimer could safely remove and which nothing else in the codebase
    // ever deletes — a permanent wedge (acquire returns null forever, `ib
    // merge` reports the agent busy forever, watchdog transient writes stall
    // the full wait and silently drop). `link` has the same
    // create-if-absent-or-EEXIST semantics, so the mutual exclusion is
    // unchanged; only the half-written window is gone.
    const stagingPath = `${lockPath}.staging.${process.pid}.${randomUUID()}`;
    try {
      await writeLifecycleStagingFile(stagingPath, JSON.stringify({
        pid: process.pid,
        pid_epoch: selfProcessStartEpochSeconds(),
        created_at_ms: Date.now(),
        token,
      }));
      await link(stagingPath, lockPath);
      return {
        release: async () => {
          try {
            const current = JSON.parse((await readBoundedRegularFile(lockPath, 4096)).text);
            if (current?.token === token) await unlink(lockPath);
          } catch {
            // Best-effort. A missing/replaced lock is no longer ours.
          }
        },
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") return null;

      // Crash recovery for a lock whose owner is affirmatively gone. The steal
      // is serialized per stale generation so two contenders can never both
      // remove it — see reclaimStaleLifecycleLock.
      if (lockBase === undefined && await reclaimStaleLifecycleLock(lockPath)) continue;

      if (Date.now() >= deadline) return null;
      await Bun.sleep(LIFECYCLE_LOCK_RETRY_MS);
    } finally {
      try {
        await unlink(stagingPath);
      } catch {
        // Never created, or already linked into place — the link is what counts.
      }
    }
  }
}

/** Injectable lifecycle-lock acquisition for teardown race tests. */
export const acquireAgentLifecycleLockCtx = new InjectionContext<
  (agentDir: string, waitMs?: number) => Promise<AgentLifecycleLock | null>
>(acquireAgentLifecycleLock);

/**
 * Single read-modify-write primitive for meta.transient.json. Reads the
 * current transient (or a zeroed default when missing/malformed), applies
 * `fn`, and writes the result atomically (.tmp + rename).
 *
 * ALL transient writers route through this under the cross-process lifecycle
 * lock so adding merge/resume as writers (alongside the watchdog) cannot
 * clobber each other's fields via last-write-wins on the whole file. The
 * watchdog preserves an in-flight `operation` it didn't set, and the op
 * writers preserve the watchdog's tmux snapshot.
 *
 * Best-effort: silently swallows write errors (including a missing dir on the
 * post-merge clear path) so a failing write does not crash the caller — same
 * idiom as writeAgentTransient/deleteAgentTransient.
 */
async function updateAgentTransientUnlocked(
  agentDir: string,
  fn: (cur: TransientState) => TransientState,
  pinned = false,
): Promise<boolean> {
  const path = join(agentDir, "meta.transient.json");
  try {
    // Skip the mutator after teardown. If teardown races this check, writeFile
    // also requires the parent to exist when it opens the temporary file.
    await stat(agentDir);
    const cur = (await readAgentTransient(agentDir, pinned)) ?? emptyTransient();
    const next = fn(cur);
    // Per-process tmp name: multiple writers (the watchdog + a merge/resume op)
    // can run concurrently, and a shared ".tmp" lets their writes interleave
    // bytes into the same file before the rename publishes it. A pid-suffixed
    // tmp gives each writer its own scratch file so the atomic rename only ever
    // publishes complete content.
    const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await writeFile(tmpPath, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
      await rename(tmpPath, path);
    } finally { await unlink(tmpPath).catch(() => {}); }
    return true;
  } catch {
    /* best-effort — ENOENT-safe, mirrors writeAgentTransient */
    return false;
  }
}

export async function updateAgentTransient(
  agentDir: string,
  fn: (cur: TransientState) => TransientState,
  lockBase?: string,
  /** `acquireAgentLifecycleLock`'s own bound when unset. Test seam. */
  lockWaitMs?: number,
): Promise<boolean> {
  const lock = await acquireAgentLifecycleLock(agentDir, lockWaitMs, lockBase);
  if (!lock) {
    // Dropping this write is not free: clearAgentOperation routes through
    // here, so a lock timeout leaves a stale operation marker behind and the
    // agent renders merging/restarting for up to OP_STUCK_TIMEOUT_MS. Silently
    // is the worst way to do that — leave a trace. Rate-limited because the
    // watchdog retries every 5s, and a flood would rotate away the very
    // history this line exists to provide.
    logRateLimitedLifecycleLine(
      `transient-drop\0${agentDir}`,
      `[lifecycle] transient write dropped agent=${basename(agentDir)} ` +
      `reason=lifecycle lock unavailable`
    );
    return false;
  }
  try {
    return await updateAgentTransientUnlocked(agentDir, fn, lockBase !== undefined);
  } finally {
    await lock.release();
  }
}

export type ClaimAgentOperationResult =
  | { ok: true }
  | { ok: false; reason: "busy" | "missing" | "unverified-operation"; operation?: AgentOperation };

/**
 * Atomically inspect and claim the lifecycle-operation marker under the same
 * lock used by orphan teardown and watchdog transient writes.
 */
export async function claimAgentOperation(
  agentDir: string,
  kind: AgentOperationKind,
  lockBase?: string,
): Promise<ClaimAgentOperationResult> {
  try {
    await stat(agentDir);
  } catch {
    return { ok: false, reason: "missing" };
  }
  const lock = await acquireAgentLifecycleLock(agentDir, undefined, lockBase);
  if (!lock) return { ok: false, reason: "busy" };
  try {
    const pinned = lockBase !== undefined;
    let current: TransientState | null;
    try { current = await readAgentTransient(agentDir, pinned, pinned); }
    catch { return { ok: false, reason: "unverified-operation" }; }
    const op = current?.operation;
    if (op && nowMsCtx.fn() - op.started_at_ms <= OP_STUCK_TIMEOUT_MS) {
      // The target owns this marker. A broker can respect its exclusion
      // window without probing or exposing the claimed host PID.
      if (pinned) return { ok: false, reason: "unverified-operation" };
      if (op.pid > 0 && isPidAliveCtx.fn(op.pid)) return { ok: false, reason: "busy", operation: op };
    }
    const next: AgentOperation = {
      kind,
      pid: process.pid,
      started_at_ms: nowMsCtx.fn(),
    };
    const wrote = await updateAgentTransientUnlocked(
      agentDir,
      (cur) => ({ ...cur, operation: next }),
      lockBase !== undefined,
    );
    return wrote ? { ok: true } : { ok: false, reason: "busy" };
  } finally {
    await lock.release();
  }
}

/**
 * Mark a long-running op as in flight. Thin wrapper over updateAgentTransient
 * touching only the `operation` field; preserves the watchdog's tmux snapshot.
 */
export async function setAgentOperation(agentDir: string, op: AgentOperation): Promise<void> {
  await updateAgentTransient(agentDir, (cur) => ({ ...cur, operation: op }));
}

/**
 * Clear the in-flight op marker — but only if it still belongs to THIS process
 * (compare-and-swap on `operation.pid === process.pid`). Thin wrapper over
 * updateAgentTransient; ENOENT-safe (the post-merge success path removes the
 * agent dir before this runs, and the best-effort try/catch swallows the
 * resulting missing-dir error).
 *
 * The compare-and-swap matters because acquireAgentOperation can age-reclaim a
 * marker older than OP_STUCK_TIMEOUT_MS even while its original holder is still
 * alive. Without the CAS, this interleaving would wipe a DIFFERENT op's marker:
 *   op A hangs >300s (still alive) → op B age-reclaims (marker now has B's pid)
 *   → A un-hangs, its `finally` runs clearAgentOperation → would wipe B's marker.
 * By clearing only when the marker is still ours, A's late clear no-ops and B's
 * marker survives. When the marker isn't ours, return `cur` unchanged.
 */
export async function clearAgentOperation(agentDir: string, lockBase?: string): Promise<void> {
  await updateAgentTransient(agentDir, (cur) =>
    cur.operation?.pid === process.pid ? { ...cur, operation: null } : cur, lockBase,
  );
}

/**
 * Delete meta.transient.json. Used when archiving — transient state has no
 * historical value. Best-effort: any error (including ENOENT) is ignored.
 */
export async function deleteAgentTransient(agentDir: string): Promise<void> {
  const path = join(agentDir, "meta.transient.json");
  try {
    await unlink(path);
  } catch {
    /* best-effort */
  }
}

/**
 * Read agent state from meta.json.
 * Returns the state string or undefined if not present.
 */
export async function readAgentState(agentDir: string): Promise<MetaState | undefined> {
  const metaPath = join(agentDir, "meta.json");
  try {
    const file = Bun.file(metaPath);
    if (!(await file.exists())) return undefined;
    const data = await file.json();
    return data.state;
  } catch {
    return undefined;
  }
}

// Tail-window sizes (in LOGICAL lines) for the sticky-banner state detectors.
//
// F1: with tmux -J each captured line is a logical line (soft-wrapped rows are
// rejoined), so one line now carries the content of several old physical rows.
// A banner that has finished (rate-limit / compacting / background tasks) thus
// lingered in the old fixed windows (5 / 15 / 15) for longer wall-clock and
// could re-classify an already-recovered agent — for rate_limited that means
// the watchdog re-nudges a working agent. We tighten these stale-sensitive
// windows so a recovered banner ages out of range sooner. These are
// deliberately NOT shared with the running / waiting detectors, whose windows
// stay wide to avoid false negatives.
//
// CHROME SIZING (F1 follow-up — the crux of this fix): a CURRENT banner does
// NOT sit at the very tail. Captures use `tmux capture-pane -J -E -`, whose
// tail is the live TUI chrome + trailing blank padding rows. `stripTrailingBlanks`
// (below) removes the padding, but the chrome remains BELOW a current banner.
// Counting the real chrome from `src/fixtures/snapshot-idle-prompt-*.txt`, an
// idle Claude pane has SEVEN non-blank logical lines under a banner:
//   [-7] interior blank separator (NOT trailing → not stripped)
//   [-6] input box top border
//   [-5] `❯ ` prompt line
//   [-4] input box bottom border
//   [-3] status bar line 1 (repo | Model …)
//   [-2] status bar line 2 (branch)
//   [-1] status bar line 3 (⏵⏵ accept edits …)
// so a single-line banner lands at [-8] and a two-line banner box at [-9]. The
// original F1 windows (3 / 8) were sized as if a banner rendered at the tail;
// with the chrome between banner and tail they MISS a genuinely-current banner
// — a false NEGATIVE (a missed active rate limit / compaction), which is worse
// than the false-positive F1 set out to reduce. We therefore size each window
// to clear (chrome + separator + banner) with a small margin for banner boxes
// or an extra chrome line, while staying tighter than the historical 15.
const COMPACTING_WINDOW = 10; // was 5/3; 7 chrome + 1-line "Compacting conversation" + margin
const RATE_LIMIT_WINDOW = 12; // was 15/8; 7 chrome + multi-line usage-limit box + margin
// Background tasks keep 8: the ⏵⏵ marker lives IN the status bar at [-1] (part
// of the chrome, not above it), so any window catches it once trailing blanks
// are stripped. 8 is retained only to match the pre-fix value and stay tight.
const BACKGROUND_TASKS_WINDOW = 8; // was 15

/**
 * Check if tmux output indicates context compaction in progress.
 * Checks for "Compacting conversation" in the last COMPACTING_WINDOW lines.
 *
 * TODO: codex-equivalent detection — see SPEC-CODEX-MODEL.md §5.6. Codex's compaction
 * UI strings haven't been captured yet; a codex agent that is compacting will currently
 * fall through this check (claude-shaped pattern doesn't match codex output). Avoid
 * guessing patterns without samples — false positives here are worse than false negatives.
 */
export function isCompacting(tmuxOutput: string): boolean {
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows BEFORE slicing so the window measures real
  // content, not the blank rows tmux -E - appends below the TUI chrome. Without
  // this, the window is consumed by blanks + chrome and a current "Compacting
  // conversation" banner (which renders above the chrome) falls out of range.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  // Window sized to clear the input-box + status-bar chrome below a current
  // banner — see the COMPACTING_WINDOW sizing note above.
  const tail = lines.slice(-COMPACTING_WINDOW).join("\n");
  return tail.includes("Compacting conversation");
}

/** Claude limit banners and the Gemini individual-quota screen override hook state. */
export function isRateLimited(tmuxOutput: string): boolean {
  if (agyQuotaScreen(tmuxOutput)) return true;
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows BEFORE slicing (see isCompacting) so the
  // window isn't spent on blanks + chrome and a current usage-limit banner that
  // renders above the chrome stays in range. This predicate directly drives the
  // watchdog's rate_limited classification, so a MISSED current banner is the
  // worst outcome — the window is sized to always clear the chrome below one.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  // Window sized to clear the input-box + status-bar chrome below a current
  // banner — see the RATE_LIMIT_WINDOW sizing note above.
  const tail = lines.slice(-RATE_LIMIT_WINDOW).join("\n");

  if (tail.includes("rate_limit_error")) return true;
  if (hasClaudeLimitBanner(tail)) return true;
  const lower = tail.toLowerCase();
  return (
    lower.includes("usage limit reached") ||
    lower.includes("limit will reset at") ||
    lower.includes("hit your limit") ||
    lower.includes("/upgrade to increase your usage limit")
  );
}

/**
 * Check if tmux output indicates a transient API error from Claude or Codex.
 *
 * Claude renders these errors with one of two leading markers:
 *   - `⎿  API Error: …` — tool-result connector (most common variant)
 *   - `⏺  API Error: …` — response-message marker (e.g. "Connection closed mid-response")
 * and then idles waiting for the user to type "please retry". We detect a small,
 * conservative family of patterns in the last 15 lines (ANSI-stripped).
 *
 * One of the two markers (⎿ or ⏺) is required so we don't false-positive on a
 * watchdog nudge that quotes the phrase "API Error:" inside a sentence — both
 * variants stay anchored to a real Claude-rendered prefix.
 *
 * Codex's observed retry-limit and model-at-capacity banners are detection-only: the
 * watchdog retains its Claude-only recovery gate. Other Codex API errors stay
 * unsupported until captured (SPEC-CODEX-MODEL.md §5.6).
 */
export function isApiError(tmuxOutput: string, cli?: AgentCli): boolean {
  if (cli === undefined || isCodexBackedCli(cli)) {
    if (isCodexApiError(tmuxOutput, cli !== undefined)) return true;
  }
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows before slicing (see isCompacting) so the
  // 15-line window measures real content, not the blanks + chrome tmux -E -
  // appends. Both the retry-countdown continuation branch and the main
  // API-Error match below share this blank-stripped `last15`. Window stays 15.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  const last15 = lines.slice(-15).join("\n");

  // Claude's retry-countdown line after a "please retry" nudge:
  //   ⎿  Retrying in 35s · attempt 9/10
  // The original "⎿  API Error: …" line scrolls out of the 15-line window
  // during the countdown, so without this branch we'd lose the api_error
  // state mid-retry and fall back to whatever meta.json says (usually
  // waiting/running). Treat the countdown as a continuation of the episode.
  if (/⎿\s+Retrying in \d+s\s*·\s*attempt \d+\/\d+/.test(last15)) return true;

  // Require either the tool-result connector ⎿ or the response-message marker ⏺
  // followed by "API Error:" — anchor strictly so quoted occurrences in a watchdog
  // nudge ("…the message 'API Error:'…") don't match.
  if (!/[⎿⏺]\s*API Error:/.test(last15)) return false;

  // Conservative family of recovery-eligible variants. Easier to add patterns
  // later than debug false positives.
  if (/Stream idle timeout/i.test(last15)) return true;
  if (/partial response/i.test(last15)) return true;
  if (/\b5\d{2}\b/.test(last15)) return true; // 500/502/503/...
  if (/Connection error/i.test(last15)) return true;
  if (/fetch failed/i.test(last15)) return true;
  if (/Request was aborted/i.test(last15)) return true;
  if (/ETIMEDOUT/.test(last15)) return true;
  if (/ECONNRESET/.test(last15)) return true;
  if (/socket connection was closed/i.test(last15)) return true;
  if (/Connection closed mid-response/i.test(last15)) return true;
  // Server-side transient throttle (NOT the usage limit) — Claude renders
  // "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited".
  // This is recovery-eligible via "please retry"; isRateLimited deliberately
  // does NOT match it (it requires usage-limit phrasing), so there is no overlap.
  if (/temporarily limiting requests/i.test(last15)) return true;

  return false;
}

/**
 * Subset of isApiError: true ONLY when the api_error variant is Claude's
 * server-side throttle message
 *   "API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited"
 * which means the upstream service is explicitly asking us to slow down.
 * Used by the watchdog to start the api_error backoff schedule at a longer
 * initial delay than transient timeouts/5xx. Requires `⎿  API Error:` so
 * watchdog nudges that quote the phrase do not false-positive (matches
 * the existing isApiError anchor).
 */
export function isApiErrorRateLimited(tmuxOutput: string): boolean {
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows before slicing (see isCompacting). Window stays 15.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  const last15 = lines.slice(-15).join("\n");
  // Intentional divergence from isApiError: this predicate is ⎿-only. The
  // "temporarily limiting requests" variant has only ever been observed with
  // the tool-result connector; no evidence of a ⏺-prefixed rate-limit line yet.
  if (!/⎿\s*API Error:/.test(last15)) return false;
  return /temporarily limiting requests/i.test(last15);
}

/**
 * Check if tmux output indicates Claude refused the request because it appears
 * to violate Anthropic's Usage Policy (AUP). Claude renders this as a top-level
 * "API Error:" message (no ⎿ tool-result connector) and the session is dead in
 * the sense that retrying with the same prompt will not recover. We detect this
 * as a distinct terminal state (`api_terms`) so the watchdog stops trying to
 * recover and the user sees a clear signal.
 *
 * The leading `⎿` connector is deliberately NOT required: this variant is
 * rendered as a standalone "API Error:" block, not as a tool-result line. We
 * anchor on the full phrase ("Claude Code is unable to respond") + a Usage
 * Policy reference so quoted occurrences in a watchdog nudge don't match.
 */
export function isApiTerms(tmuxOutput: string): boolean {
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows before slicing (see isCompacting). Window stays 15.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  const last15 = lines.slice(-15).join("\n");
  if (!/API Error:.*Claude Code is unable to respond/i.test(last15)) return false;
  return /usage policy/i.test(last15) || /\/legal\/aup/i.test(last15);
}

/**
 * Check if tmux output indicates the model's input-safety classifier refused
 * the request — a "model safeguard" rejection. Claude renders this as a
 * top-level "API Error:" block reading e.g. "Fable 5's safeguards flagged this
 * message (https://www.anthropic.com/legal/aup). … Claude Code can't respond to
 * this message with Fable 5." We detect it as a distinct terminal state
 * (`api_safeguard`) so the watchdog stops retrying: re-sending the same prompt
 * just re-triggers the safeguard.
 *
 * This is a SIBLING of, but deliberately distinct from, `api_terms`:
 *   - `api_terms` is a genuine Usage-Policy (AUP) violation — the content itself
 *     was refused, and it says "Claude Code is unable to respond".
 *   - `api_safeguard` is a probabilistic input-safety FALSE POSITIVE — the same
 *     prompt often succeeds on retry, and the remediation is different (edit the
 *     message, or switch models with /model), so it warrants its own state and
 *     human semantics rather than being folded into `api_terms`.
 * Neither `isApiTerms` nor `isApiError` matches this banner: `isApiTerms`
 * requires the literal "Claude Code is unable to respond" phrase (absent here —
 * the safeguard banner says "can't respond to this message with <model>"), and
 * `isApiError` requires a recovery-eligible variant (idle timeout / 5xx /
 * connection error / etc.), none of which are present.
 *
 * MODEL-AGNOSTIC: the model name ("Fable 5") is NOT hardcoded — future models
 * render "<OtherModel>'s safeguards flagged this message". We anchor on the
 * stable phrase "safeguards flagged this message", require it on the SAME
 * logical line as a `[⎿⏺] API Error:` marker, and keep a secondary AUP/Usage-
 * Policy reference check.
 *
 * The same-line anchor matters: matching the API-Error marker and the safeguard
 * phrase INDEPENDENTLY across the 15-line window would let a recoverable
 * api_error line ("⎿  API Error: Stream idle timeout") plus a quoted copy of the
 * phrase (it now appears in our own SPEC/tests/docs) plus an /legal/aup URL
 * anywhere in the window falsely classify as the terminal api_safeguard — and
 * because api_safeguard is checked BEFORE api_error, that would make a
 * recoverable error never retry. Requiring both on ONE line closes that hole at
 * zero false-negative cost (the real banner is a single logical line under -J).
 * The `[⎿⏺]` response-level marker mirrors `isApiError`'s proven anchor and, like
 * `isApiTerms`' same-line phrase anchor, rejects prose/quoted occurrences.
 */
export function isApiSafeguard(tmuxOutput: string): boolean {
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows before slicing (see isCompacting). Window stays 15.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  const last15 = lines.slice(-15).join("\n");
  // SAME-LINE anchor: the API-Error marker AND the safeguard phrase must be on
  // the SAME logical line. Matching them independently across the window would
  // let a RECOVERABLE api_error line (e.g. "⎿  API Error: Stream idle timeout")
  // combine with a quoted "safeguards flagged this message" elsewhere in the
  // window — and that phrase now lives in our own SPEC/tests/docs — to falsely
  // yield the terminal api_safeguard, which (checked before api_error) would
  // stop a recoverable error from ever being retried. The real banner is a
  // single logical line under -J, so same-line anchoring has ZERO false-negative
  // cost. The [⎿⏺] response-level marker mirrors isApiError's proven anchor and
  // rejects prose/quoted occurrences of the phrase.
  if (!/[⎿⏺]\s*API Error:.*safeguards flagged this message/i.test(last15)) return false;
  return /usage policy/i.test(last15) || /\/legal\/aup/i.test(last15);
}

/**
 * Check if tmux output indicates a background shell/task is running, within the
 * last BACKGROUND_TASKS_WINDOW logical lines.
 *
 * Three footer formats are recognized:
 *
 * 1. New format — a mode-independent `· N shell` / `· N shells` status-bar
 *    segment (and the `· N shell still running` spinner-line variant). Recent
 *    Claude Code builds render the running-shell count as its own `·`-delimited
 *    status-bar segment that appears REGARDLESS of the auto-accept (`⏵⏵`) vs.
 *    `⏸ manual mode` marker. Because agents commonly run in manual mode (no `⏵⏵`
 *    marker), the legacy regex below misses this entirely.
 *
 * 2. Legacy format — the `⏵⏵ ... · N ...` auto-accept status bar (older builds
 *    render `· N background tasks` / `· N bashes`). Retained for backward
 *    compatibility with older Claude builds and the existing test-suite.
 *
 * 3. Antigravity — timestamped running-task rows in a separate section below
 *    the latest input box. This variable-height section is bounded by its TUI
 *    separators rather than the fixed Claude footer window.
 */
export function hasBackgroundTasks(tmuxOutput: string): boolean {
  const stripped = stripAnsi(tmuxOutput);
  // Strip trailing blank padding rows before slicing (see isCompacting). This is
  // ESSENTIAL here, not just consistent: the status line is the LAST non-blank
  // line, so tmux -E - blank padding below it would otherwise push it toward the
  // top of an un-stripped window (or out of it). Stripping trailing blanks brings
  // the status bar back to [-1]; the strip removes only blanks below the bar, never
  // the bar itself (the bar is non-blank). Window stays 8.
  const lines = stripTrailingBlanks(stripped.split("\n"));
  const tail = lines.slice(-BACKGROUND_TASKS_WINDOW).join("\n");
  // New footer: a "· N shell" / "· N shells" status-bar segment (and the
  // "· N shell still running" spinner-line variant) that renders regardless of
  // the auto-accept vs. manual-mode marker. The shell segment is always
  // intra-line, so we match horizontal whitespace only ([ \t], never \s) — that
  // avoids a theoretical cross-line false match where one joined-tail line ends
  // in "·" and the next begins with "N shells ...". The trailing \b word
  // boundary prevents false positives like "shellscript".
  const newFormat = /·[ \t]*\d+[ \t]+shells?\b/.test(tail);
  // Legacy footer: the "⏵⏵ ... · N ..." auto-accept status bar (background
  // tasks / bashes). Retained for older Claude builds and existing tests.
  const legacyFormat = /⏵⏵.*·\s\d+\s/.test(tail);
  return newFormat || legacyFormat || hasAgyBackgroundTasks(stripped);
}

/**
 * Detect tmux 'remain-on-exit' dead-pane banner. When a tmux pane is
 * configured with `remain-on-exit on` and its child process exits, tmux
 * renders a literal `Pane is dead (status N, ...)` banner inside the pane
 * — the session is still alive (so list-sessions/has-session pass) but
 * Claude is gone and no further work happens. This text match is only a
 * candidate signal: lifecycle detection must validate it with authoritative
 * `#{pane_dead}` metadata before changing state or reaping, because ordinary
 * agent output can quote the same phrase.
 */
export function isDeadPane(tmuxOutput: string): boolean {
  return tmuxOutput.includes("Pane is dead");
}

/**
 * Predicate: does any agent in `allAgents` represent an "active" direct child
 * of `parentId`?
 *
 * "Active" means `meta.manager === parentId` AND `!archived` AND
 * (stored `meta.state === "running"` OR `isRecentlyCreated(meta.created_epoch)`).
 *
 * Deliberately excludes children in `waiting` (would create transitive-waiting
 * deadlock — the top of a parked chain must still be notified) and `complete`
 * (the user needs to merge/retire those). `compacting` and `rate_limited` are
 * transient tmux overrides; the child's stored `meta.state` remains `"running"`
 * in those cases, so they are counted as active without per-child tmux calls.
 *
 * Used for notification suppression in both the stop hook and the watchdog.
 */
export function anyChildActive(parent: Pick<Agent, "id" | "repoPath">, allAgents: Agent[]): boolean {
  return allAgents.some((a) =>
    a.meta.manager === parent.id && sameRepoPath(a.repoPath, parent.repoPath) &&
    !a.archived &&
    (a.meta.state === "running" || isRecentlyCreated(a.meta.created_epoch))
  );
}

/** Get the worktree path for an agent, or the repo root if worktree is false. */
export function agentWorktreePath(agent: Agent): string {
  if (agent.meta.worktree === false) return agent.repoPath;
  return join(agentStorageDir(agent), "repo");
}

export function agentStorageDir(agent: Agent): string {
  if (agent.storageDir) return agent.storageDir;
  const dir = agent.archived ? "archive" : "agents";
  return join(runtimeNames.runtimeDir(agent.repoPath), dir, agent.id);
}

/** Compute human-readable age from epoch timestamp */
export function computeAge(createdEpoch: number): string {
  const now = Math.floor(Date.now() / 1000);
  const diff = now - createdEpoch;
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export interface AgentReadError {
  agentDir: string;
  error: string;
}

/**
 * mtime-keyed cache for parsed meta.json. Invalidates naturally because
 * meta.json mtime only changes on real lifecycle events (Stop hook,
 * sendMessage, resumeAgent, pauseAgent, newAgent). Transient observations
 * live in meta.transient.json — they don't bump meta.json's mtime.
 *
 * Each entry also records the file mode so chmod invalidates an earlier successful read.
 * Cache stores a single canonical reference; readers receive an isolated copy
 * via copyAgentMeta() so caller mutations cannot pollute the cache. We do NOT
 * use structuredClone() — it was the 2nd-biggest CPU cost in profiling because
 * it deep-clones every meta on every read — every 2s watcher refresh × every
 * agent. AgentMeta is flat primitives/strings except for the one
 * nested mutable object `spawned_by`, so a shallow spread plus a fresh copy of
 * spawned_by is dramatically cheaper while preserving the same isolation
 * guarantee. See copyAgentMeta().
 */
const metaCache = new Map<string, { mtimeMs: number; mode: number; meta: AgentMeta; identityError?: string }>();

/** Check the stored identity before the local display reader supplies defaults. An empty PID is valid before launch. */
export function agentIdentityError(meta: Record<string, unknown> | null, directoryId: string): string | undefined {
  if (meta?.id !== directoryId) return "missing or mismatched agent id";
  if (typeof meta.worktree !== "boolean") return "missing or invalid worktree flag";
  const pid = meta.claude_pid;
  if (pid !== "" && (typeof pid !== "string" || !/^\d+$/.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1)) {
    return "missing or invalid claude_pid";
  }
}

/**
 * Return an isolated copy of an AgentMeta cheaply. AgentMeta's fields are all
 * flat primitives/strings EXCEPT `spawned_by`, the only nested mutable object
 * a caller might mutate (notably the watchdog routing notifications). A shallow
 * spread shares the top-level object by value for primitives; we deep-copy
 * `spawned_by` so a caller mutating returned.spawned_by cannot pollute the
 * cached canonical reference.
 *
 * INVARIANT: every nested mutable field (object or array) on AgentMeta MUST be
 * deep-copied here. A shallow spread aliases nested objects between the cached
 * canonical reference and the returned copy, so a caller mutating such a field
 * would silently corrupt the cache for every subsequent reader. If you add a
 * new object/array field to AgentMeta, add a deep copy for it in the return
 * literal below. The "copyAgentMeta isolates every nested AgentMeta field"
 * test in src/agents.test.ts guards this — it populates every known mutable
 * field, reads through the cache twice, mutates the first copy, and asserts the
 * second read is untouched, so a forgotten field surfaces as a test failure.
 * Do NOT replace this with structuredClone(): deep-cloning every meta on every
 * read was the 2nd-biggest CPU cost in profiling and is why this helper exists. */
function copyAgentMeta(meta: AgentMeta): AgentMeta {
  return {
    ...meta,
    ...(meta.transcript ? { transcript: { ...meta.transcript } } : {}),
    repo_codex_startup: meta.repo_codex_startup ? { ...meta.repo_codex_startup } : undefined,
    spawned_by: meta.spawned_by ? { ...meta.spawned_by } : meta.spawned_by,
    paths: meta.paths
      ? {
          allowRead: [...meta.paths.allowRead],
          allowWrite: [...meta.paths.allowWrite],
          deny: [...meta.paths.deny],
        }
      : undefined,
    sandbox: meta.sandbox
      ? {
          ...meta.sandbox,
          rawAllow: [...meta.sandbox.rawAllow],
          domains: [...meta.sandbox.domains],
        }
      : undefined,
    toolsIgnoringPaths: Array.isArray(meta.toolsIgnoringPaths)
      ? [...meta.toolsIgnoringPaths]
      : undefined,
  };
}

/** Reset the meta.json mtime cache. Exported for tests. */
export function resetReadAgentMetaCache(): void {
  metaCache.clear();
}

/** Drop ONE agent's cached meta.json so the next read re-parses from disk.
 *  Used immediately before destructive lifecycle revalidation. */
function invalidateAgentMetaCache(agentDir: string): void {
  metaCache.delete(join(agentDir, "meta.json"));
}

/** Read a single agent's meta.json. Returns meta or an error description.
 * Uses an mtime-keyed cache to avoid re-parsing on every refresh tick when
 * meta.json hasn't changed. */
export async function readAgentMeta(agentDir: string, pinned = false, budget?: BrokerLookupBudget): Promise<{ meta: AgentMeta | null; error?: string; missing?: true; identityError?: string }> {
  const metaPath = join(agentDir, "meta.json");

  // Single syscall: stat() returns mtimeMs and confirms existence.
  // Replaces the previous Bun.file().exists() + file.json() pair.
  let info: { mtimeMs: number; mode: number } | undefined;
  try {
    if (!pinned) {
      info = await stat(metaPath);
      const cached = metaCache.get(metaPath);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.mode === info.mode) {
        return { meta: copyAgentMeta(cached.meta), identityError: cached.identityError };
      }
    }
    const data = pinned
      ? await withPinnedDirectory(agentDir, false, async dir =>
        JSON.parse((await readBoundedRegularFile(join(dir, "meta.json"), 8 * 1024 * 1024, false, budget?.reserve)).text))
      : await Bun.file(metaPath).json();
    // Basic validation: id is required
    if (!data || typeof data.id !== "string") {
      if (!pinned) metaCache.delete(metaPath);
      return { meta: null, error: `Malformed ${metaPath}: missing or invalid 'id'` };
    }
    const identityError = agentIdentityError(data, basename(agentDir));
    // Apply sensible defaults for all fields with wrong types
    if (typeof data.session_id !== "string") data.session_id = "";
    if (typeof data.tmux_session !== "string") data.tmux_session = "";
    if (typeof data.prompt !== "string") data.prompt = "";
    if (data.manager !== null && typeof data.manager !== "string") data.manager = null;
    if (typeof data.created !== "string") data.created = "";
    if (typeof data.created_epoch !== "number") data.created_epoch = 0;
    if (typeof data.worktree !== "boolean") data.worktree = true;
    if (typeof data.worker !== "boolean") data.worker = false;
    if (typeof data.model !== "string") data.model = "unknown";
    if (typeof data.claude_pid !== "string") data.claude_pid = "";
    if (pinned && !["creating", "running", "waiting", "complete", "stopped"].includes(data.state)) delete data.state;
    if (data.claude_pid_epoch !== undefined && typeof data.claude_pid_epoch !== "number") {
      delete data.claude_pid_epoch;
    }
    if (data.summary !== undefined && typeof data.summary !== "string") delete data.summary;
    if (data.agentType !== undefined && typeof data.agentType !== "string") delete data.agentType;
    if (data.agentIcon !== undefined && typeof data.agentIcon !== "string") delete data.agentIcon;
    const stringList = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
    if (data.paths !== undefined) {
      if (typeof data.paths !== "object" || data.paths === null || Array.isArray(data.paths)) {
        delete data.paths;
      } else {
        const paths = data.paths as Record<string, unknown>;
        data.paths = {
          allowRead: stringList(paths.allowRead),
          allowWrite: stringList(paths.allowWrite),
          deny: stringList(paths.deny),
        } satisfies PathsConfig;
      }
    }
    if (data.sandbox !== undefined) {
      if (typeof data.sandbox !== "object" || data.sandbox === null || Array.isArray(data.sandbox)) {
        delete data.sandbox;
      } else {
        const sandbox = data.sandbox as Record<string, unknown>;
        data.sandbox = {
          enabled: resolveSandboxEnabled(sandbox.enabled),
          rawAllow: stringList(sandbox.rawAllow),
          domains: stringList(sandbox.domains),
        } satisfies SandboxConfig;
      }
    }
    if (data.sandbox_proxy_port !== undefined &&
        (!Number.isInteger(data.sandbox_proxy_port) || data.sandbox_proxy_port < 1 || data.sandbox_proxy_port > 65535)) {
      delete data.sandbox_proxy_port;
    }
    if (data.sandbox_proxy_pid !== undefined &&
        (!Number.isInteger(data.sandbox_proxy_pid) || data.sandbox_proxy_pid < 1)) {
      delete data.sandbox_proxy_pid;
    }
    // Drop a non-string OR empty-string nickname on read. "" should never exist
    // (renameAgent deletes the field instead of writing ""), but be defensive so
    // a hand-edited or stale meta.json can't surface an empty nickname.
    if (data.nickname !== undefined && (typeof data.nickname !== "string" || data.nickname === "")) delete data.nickname;
    // Validate spawned_by: must be an object with string agent_id; repo_path
    // is either a string or null (null is reserved for the @system sentinel
    // whose spawner is not a registered repo).
    if (data.spawned_by !== undefined && data.spawned_by !== null) {
      const sb = data.spawned_by;
      const repoPathOk =
        typeof sb.repo_path === "string" || sb.repo_path === null;
      if (
        typeof sb !== "object" ||
        Array.isArray(sb) ||
        typeof sb.agent_id !== "string" ||
        !repoPathOk
      ) {
        delete data.spawned_by;
      }
    }
    const meta = data as AgentMeta;
    if (info) metaCache.set(metaPath, { mtimeMs: info.mtimeMs, mode: info.mode, meta, identityError });
    return { meta: pinned ? meta : copyAgentMeta(meta), identityError };
  } catch (err) {
    if (!pinned) metaCache.delete(metaPath);
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { meta: null, missing: true, error: `Missing ${metaPath}` };
    return { meta: null, error: `Failed to read ${metaPath}: ${err}` };
  }
}

export interface ReadAgentsResult {
  agents: Agent[];
  errors: AgentReadError[];
  orphanedTmuxSessions: string[];
  /** Set of all live tmux sessions at refresh time (full list, including non-orphaned). */
  liveTmuxSessions: Set<string>;
}

/**
 * A repo to read agents from: its path, its display name (`name`, nickname or
 * registry name) and its registry name. `registryName` defaults to `name`,
 * which is right for a repo with no nickname; the `ib watch` watcher, whose
 * agents are keyed and sent to peers by registry name, always passes it.
 */
export interface RepoReadInput {
  path: string;
  name: string;
  registryName?: string;
}

export interface BrokerLookupBudget {
  check(): void;
  countEntry(): void;
  reserve(bytes: number): void;
}

/** Read agents from a single directory (agents/ or archive/) */
async function readAgentsFromDir(
  dir: string,
  repoPath: string,
  repoName: string,
  archived: boolean,
  repoRegistryName: string,
  pinned = false,
  budget?: BrokerLookupBudget,
): Promise<ReadAgentsResult> {
  const agents: Agent[] = [];
  const errors: AgentReadError[] = [];
  try {
    const entries = pinned
      ? await withPinnedDirectory(dir, false, async path => {
        const entries = [];
        for await (const entry of await opendir(path)) {
          budget?.countEntry();
          entries.push(entry);
        }
        return entries;
      })
      : await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      budget?.check();
      if (pinned && entry.isSymbolicLink() && isValidPeerSenderIdSegment(entry.name)) {
        errors.push({ agentDir: join(dir, entry.name), error: "Agent directory is a symbolic link" });
      }
      if (!entry.isDirectory()) continue;
      const agentDir = join(dir, entry.name);
      const [{ meta, error, identityError }, transient] = await Promise.all([
        readAgentMeta(agentDir, pinned, budget),
        archived || pinned ? Promise.resolve(null) : readAgentTransient(agentDir),
      ]);
      budget?.check();
      if (error) {
        // Defense-in-depth: when meta.json is missing on a non-archived dir,
        // check agent.log for an in-progress [spawn] start line. A slow
        // `git worktree add` (large repo, 60-90s) leaves the dir without
        // meta.json briefly. After Fix 1 (early meta.json write) this is
        // rare, but still possible if the early write itself failed.
        if (!archived) {
          const status = pinned ? await _classifySpawnLog(agentDir, true, budget) : await classifySpawnLogCtx.fn(agentDir);
          budget?.check();
          if (status.kind === "in_progress") {
            // Synthesize a placeholder agent in the "creating" state so the
            // dashboard renders the in-progress spawn instead of treating
            // the dir as orphaned. Fields not knowable yet are left empty.
            const startEpochSec = Math.floor(status.startEpochMs / 1000);
            const placeholderMeta: AgentMeta = {
              id: entry.name,
              session_id: "",
              tmux_session: "",
              prompt: "",
              manager: null,
              created: new Date(status.startEpochMs).toISOString(),
              created_epoch: startEpochSec,
              worktree: false,
              worker: false,
              model: "",
              claude_pid: "",
              state: "creating",
              state_updated_at: startEpochSec,
            };
            agents.push({
              id: entry.name,
              repoPath,
              repoName,
              repoRegistryName,
              meta: placeholderMeta,
              metadataError: error,
              state: "creating",
              age: computeAge(startEpochSec),
              archived: false,
              children: [],
            });
            continue;
          }
        }
        // Suppress errors for newly-created agent directories — during creation,
        // the directory exists but meta.json may not be written yet.
        const isNewDir = !pinned && await isRecentlyCreatedDirCtx.fn(agentDir);
        if (!isNewDir) {
          errors.push({ agentDir, error });
        }
      }
      if (!meta) continue;

      agents.push({
        id: meta.id,
        repoPath,
        repoName,
        repoRegistryName,
        meta,
        metadataError: archived ? undefined : identityError,
        transient,
        state: "unknown", // Updated by watcher via parseState()
        age: computeAge(meta.created_epoch),
        archived,
        storageDir: agentDir,
        children: [],
      });
    }
  } catch (err: unknown) {
    budget?.check();
    // ENOENT is expected — archive/ or agents/ may not exist yet
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push({ agentDir: dir, error: `Failed to read directory: ${err.message}` });
    }
  }
  return { agents, errors, orphanedTmuxSessions: [], liveTmuxSessions: new Set() };
}

/**
 * Read agents for a repo.
 *
 * When `includeArchived` is true (the default) both the active `agents/` dir
 * and the immutable `archive/` dir are read. When false, the archive dir is
 * NOT touched at all (no readdir, no per-agent stat) — this avoids re-reading
 * the ever-growing pile of archived `meta.json` files on every `ib watch`
 * refresh tick, where archived agents are always discarded downstream anyway
 * (flattenAgentTree drops them, and every consumer filters `!a.archived`).
 *
 * `repoName` is the repo's display name and `registryName` its registry name
 * (see RepoReadInput; it defaults to `repoName`).
 */
export async function readRepoAgents(
  repoPath: string,
  repoName: string,
  includeArchived = true,
  registryName: string = repoName,
): Promise<ReadAgentsResult> {
  const agentsDir = runtimeNames.agentsDir(repoPath);

  if (!includeArchived) {
    return readAgentsFromDir(agentsDir, repoPath, repoName, false, registryName);
  }

  const archiveDir = runtimeNames.archiveDir(repoPath);
  const [active, archived] = await Promise.all([
    readAgentsFromDir(agentsDir, repoPath, repoName, false, registryName),
    readAgentsFromDir(archiveDir, repoPath, repoName, true, registryName),
  ]);

  return {
    agents: [...active.agents, ...archived.agents],
    errors: [...active.errors, ...archived.errors],
    orphanedTmuxSessions: [],
    liveTmuxSessions: new Set(),
  };
}

/** Internal helper: read questions for a repo, optionally filtering to pending-only */
async function readQuestionsInternal(repoPath: string, pendingOnly: boolean): Promise<PendingQuestion[]> {
  try {
    const questionsPath = runtimeNames.userQuestionsFile(repoPath);
    const file = Bun.file(questionsPath);
    if (!(await file.exists())) return [];
    const data = await file.json();
    if (!data || !Array.isArray(data.questions)) return [];

    // Read active agent IDs from the agents directory
    const agentsDir = runtimeNames.agentsDir(repoPath);
    let activeAgentIds: Set<string>;
    try {
      const entries = await readdir(agentsDir, { withFileTypes: true });
      activeAgentIds = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
    } catch (err: unknown) {
      // ENOENT expected when agents/ dir doesn't exist; other errors are unexpected
      if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code !== "ENOENT") {
        logWarning(`Warning: failed to read agents directory: ${(err as Error).message}`);
      }
      activeAgentIds = new Set();
    }

    return data.questions
      .filter((q: PendingQuestion) => activeAgentIds.has(q.agent) && (!pendingOnly || q.status === "pending"))
      .map((q: PendingQuestion) => ({ ...q, repoPath }));
  } catch (err: unknown) {
    // Expected: file missing (ENOENT), malformed JSON, etc. — silently return empty
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code !== "ENOENT") {
      logWarning(`Warning: failed to read questions: ${(err as Error).message}`);
    }
    return [];
  }
}

/** Read pending questions for a repo, filtering out questions from non-existent agents */
export async function readPendingQuestions(repoPath: string): Promise<PendingQuestion[]> {
  return readQuestionsInternal(repoPath, true);
}

/** Read all questions (pending + acknowledged) for a repo, filtering out questions from non-existent agents */
export async function readAllQuestions(repoPath: string): Promise<PendingQuestion[]> {
  return readQuestionsInternal(repoPath, false);
}

/** An agent's spawn time, which orders roots and siblings (oldest first). */
const createdEpochOf = (agent: Agent): number => agent.meta.created_epoch;

/**
 * Build agent tree: set children arrays based on manager field, by the one
 * nesting rule local and remote agents share (nestByManager, SPEC §20.5).
 * Returns the root agents: those with no manager, whose manager isn't in the
 * list or is archived, who manage themselves, and one entry per manager
 * cycle. Siblings at each level are sorted by created_epoch (oldest first).
 *
 * Every agent is a root or the child of exactly one agent, so `children` has
 * no cycle and every walk over it ends: a cycle's entry keeps its manager
 * (`meta.manager`), but is not that manager's child. Repo coordinators keep
 * their children here (the CLI lists them); flattenAgentTree hides them.
 *
 * `orphaned` is set when the agent names a manager that is not found or is
 * archived. A cycle member and a self-managed agent are not orphans: their
 * manager is found.
 *
 * A manager is always in its agent's own repo (`ib new-agent` resolves it in
 * that repo's agents dir), so it is looked up per repo: the same id in two
 * repos is two agents, and a child never nests under the other repo's one.
 */
export function buildAgentTree(agents: Agent[]): Agent[] {
  const keyOf = (repoPath: string, id: string): string => `${repoPath}\0${id}`;
  const byKey = new Map<string, Agent>();
  for (const agent of agents) {
    // Non-archived agents take priority over archived ones with the same ID
    const key = keyOf(agent.repoPath, agent.id);
    const existing = byKey.get(key);
    if (!existing || existing.archived) {
      byKey.set(key, agent);
    }
  }
  const managerOf = (agent: Agent): Agent | undefined => {
    const manager = agent.meta.manager ? byKey.get(keyOf(agent.repoPath, agent.meta.manager)) : undefined;
    return manager && !manager.archived ? manager : undefined;
  };

  const { roots, children } = nestByManager(agents, { managerOf, createdEpoch: createdEpochOf });
  agents.forEach((agent, index) => {
    agent.children = children.get(agent) ?? [];
    const manager = managerOf(agent);
    agent.managerAgent = manager === undefined || manager === agent ? null : manager;
    // If manager is set but not found or is archived, mark as orphaned
    agent.orphaned = !!agent.meta.manager && manager === undefined;
    listOrder.set(agent, index);
  });
  return roots;
}

/**
 * Each agent's place in the list buildAgentTree was given (its machine's
 * order, readAllAgents'): the order a peer's snapshot keeps, which decides a
 * manager cycle's entry. flattenAgentTree draws the display forest in it, so
 * the same agents give the same tree here and on a paired machine.
 */
const listOrder = new WeakMap<Agent, number>();

/**
 * The agents `manager` manages, by metadata (SPEC §9.3 `ib list --manager`):
 * those whose `meta.manager` names it, then those theirs name, and so on,
 * each once and depth first, siblings oldest first, with their depth below
 * `manager` (1 for its own). Read from `managerAgent`, not from the drawn
 * tree, so a manager cycle broken to draw it still lists every agent each
 * member manages; the walk stops at an agent it has listed. Archived agents
 * are left out, with what only they manage. `agents` must have gone through
 * buildAgentTree; `manager` is matched by id and repo.
 */
export function collectManagedAgents(agents: readonly Agent[], manager: { id: string; repoPath: string }): { agent: Agent; depth: number }[] {
  const managed = new Map<Agent, Agent[]>();
  const tops: Agent[] = [];
  for (const agent of agents) {
    if (agent.archived) continue;
    const m = agent.managerAgent;
    if (!m) continue;
    if (m.id === manager.id && sameRepoPath(m.repoPath, manager.repoPath)) tops.push(agent);
    else {
      const list = managed.get(m);
      if (list) list.push(agent);
      else managed.set(m, [agent]);
    }
  }
  const bySpawn = (a: Agent, b: Agent): number => createdEpochOf(a) - createdEpochOf(b);
  const result: { agent: Agent; depth: number }[] = [];
  const listed = new Set<Agent>();
  const stack = [...tops].sort(bySpawn).reverse().map((agent) => ({ agent, depth: 1 }));
  while (stack.length > 0) {
    const { agent, depth } = stack.pop()!;
    if (listed.has(agent) || (agent.id === manager.id && sameRepoPath(agent.repoPath, manager.repoPath))) continue;
    listed.add(agent);
    result.push({ agent, depth });
    const kids = [...(managed.get(agent) ?? [])].sort(bySpawn);
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ agent: kids[i]!, depth: depth + 1 });
  }
  return result;
}

export type FlatEntry =
  | { kind: "agent"; agent: Agent; depth: number; connector: string }
  /** `repoName` is the display name shown; `repoRegistryName` keys the row (SPEC §17.1). */
  | { kind: "repo-header"; repoName: string; repoRegistryName: string; repoPath: string; hasAgents: boolean; hasRunningAgents: boolean; hasNonStoppedAgents: boolean }
  | { kind: "parent-header"; parentDir: string; displayName: string }
  | { kind: "system-coordinator"; state: string; age: string; model?: string }
  | RemoteEntry;

/**
 * Read-only dashboard rows. A local repo always keeps its local header. A
 * remote-only header's `remoteUrl` and `relPath` (what "Clone here" uses, SPEC
 * §20.5) come from the first peer that reports a URL, `remoteUrlPeer`; its
 * `peerName`, which supplies the display name, is the first peer of all.
 */
export type RemoteEntry =
  | { kind: "remote-coordinator"; peerId: string; peerName: string; state: string | null;
      linkStatus: import("./peers/poller").PeerLinkStatus; connectedAt: number | null; lastOkAt: number | null }
  | { kind: "remote-repo-header"; peerName: string; repoName: string; repoRegistryName: string; agentCount: number;
      remoteUrl: string | null; relPath: string | null; remoteUrlPeer: string | null }
  /**
   * `orphaned`: the agent names a manager that is not among its peer's agents
   * in that repo, as `Agent.orphaned` is for a local agent (SPEC §20.5).
   */
  | { kind: "remote-agent"; peerId: string; peerName: string; remote: RemoteAgent; connector: string; linkStatus: PeerLinkStatus; orphaned: boolean };

/**
 * Whether an agent's render state should count as "actively working" for the
 * V-cycle "running-only" filter. Includes literal `running` plus the transient
 * pre-running states `creating` (session not yet emitting markers) and
 * `compacting` (mid-context-summarization). All other states (waiting,
 * complete, stopped, error/rate-limit variants) are NOT considered running.
 */
export function isRunningState(state: string): boolean {
  return state === "running" || state === "creating" || state === "compacting";
}

/**
 * A node of a manager tree as the subtree predicates walk it: an `Agent`
 * (its `children` from buildAgentTree), flattenAgentTree's display node, or
 * the Agents tab's `ForestNode` (local or remote). Every one of these trees
 * is acyclic (nestByManager), so the walks end.
 */
export interface StateTree {
  readonly state: string;
  readonly archived?: boolean;
  readonly children: readonly StateTree[];
}

/** True if `node` or any non-archived descendant has a running-ish state. */
export function subtreeHasRunning(node: StateTree): boolean {
  if (node.archived) return false;
  if (isRunningState(node.state)) return true;
  for (const child of node.children) {
    if (subtreeHasRunning(child)) return true;
  }
  return false;
}

/**
 * Whether an agent should stay visible in the V-cycle "running-only" filter
 * (the most restrictive mode). That mode hides ONLY fully-`stopped` agents; it
 * keeps everything else — running/waiting/complete plus every transient state
 * (creating, compacting, rate_limited, api_error, api_terms, api_safeguard,
 * merging, restarting, op_stuck, unknown). This is deliberately broader than
 * `isRunningState` (which means "actively working"); do NOT conflate the two.
 */
export function isVisibleUnderRunningFilter(state: string): boolean {
  return state !== "stopped";
}

/**
 * True if `node` or any non-archived descendant is NOT stopped — the subtree
 * analogue of `isVisibleUnderRunningFilter`. Used by the "running-only" filter
 * to keep a manager visible when any descendant survives the filter, so
 * non-stopped children are never orphaned under a hidden parent: the
 * dashboard's header flags ask it of flattenAgentTree's display trees, and
 * the Agents tab asks it of every local and remote forest node at once
 * through nonStoppedSubtrees (SPEC §20.5).
 */
export function subtreeHasNonStopped(node: StateTree): boolean {
  if (node.archived) return false;
  if (isVisibleUnderRunningFilter(node.state)) return true;
  for (const child of node.children) {
    if (subtreeHasNonStopped(child)) return true;
  }
  return false;
}

/**
 * The nodes under `roots` for which subtreeHasNonStopped holds, found in one
 * pass instead of one walk per node: what the Agents tab's running-only view
 * keeps, local and remote alike (SPEC §20.5), so a long chain from a peer
 * costs one step per node. Like subtreeHasNonStopped it never looks beneath
 * an archived node, so a node below one is left out even when it is live
 * (the Agents tab's forests hold no archived node).
 */
export function nonStoppedSubtrees<T extends StateTree>(roots: readonly T[]): Set<T> {
  const kept = new Set<T>();
  // Parents before children; read backwards, children before parents.
  const order: T[] = [];
  const stack: T[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.archived) continue;
    order.push(node);
    for (const child of node.children) stack.push(child as T);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!;
    if (isVisibleUnderRunningFilter(node.state) || node.children.some((child) => kept.has(child as T))) kept.add(node);
  }
  return kept;
}

/**
 * Human-friendly label for a parent-directory path (the `parent-header`
 * displayName). Basename by default; two fallbacks keep it correct:
 *   - S5: a top-level path like "/foo" has parent "/" whose basename is "" —
 *     fall back to the raw parentDir ("/") so the header never renders blank.
 *   - Empty parentDir (shouldn't reach here — the "" sentinel is excluded
 *     before this) also falls back to itself.
 * Pure string op; no env/homedir so it's deterministic under test.
 */
function parentDirBasenameLabel(parentDir: string): string {
  const base = basename(parentDir);
  return base === "" ? parentDir : base;
}

/**
 * The last `count` path segments of an absolute-ish path, joined with "/"
 * (e.g. last-2 of "/Users/a/Developer" → "a/Developer"). Used to disambiguate
 * parent groups whose basenames collide. Pure; no env/homedir.
 */
function lastPathSegments(parentDir: string, count: number): string {
  const segments = parentDir.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return parentDir; // e.g. "/" → keep raw
  return segments.slice(-count).join("/");
}

/**
 * Build a parentDir → displayName map that is UNAMBIGUOUS across the given
 * parents. Default label is the basename; when a basename is shared by more
 * than one distinct parentDir, ALL groups with that basename fall back to their
 * last-two-path-segments label so the user can tell them apart (S4). Grouping
 * identity stays keyed on the full parentDir elsewhere — only the label
 * changes. Deterministic (pure function of the input paths).
 */
export function buildParentDisplayNames(parentDirs: string[]): Map<string, string> {
  // Count how many distinct parents share each basename label.
  const basenameCounts = new Map<string, number>();
  for (const p of parentDirs) {
    const base = parentDirBasenameLabel(p);
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const p of parentDirs) {
    const base = parentDirBasenameLabel(p);
    if ((basenameCounts.get(base) ?? 0) > 1) {
      // Collision — use a longer, distinguishing suffix.
      result.set(p, lastPathSegments(p, 2));
    } else {
      result.set(p, base);
    }
  }
  return result;
}

/**
 * Flatten agent tree into display order (depth-first), with indentation level.
 * Box-drawing connectors (├──, └──, │) come from treeConnectors (src/tui/agent-forest.ts).
 * When repos has > 1 entry, inserts repo header rows and groups agents under them.
 * Empty repos (in repos but with no agents) get a header with repoHasAgents=false.
 *
 * Accepts either string[] (display names, legacy) or {name, path, registryName?}[]
 * (with paths for selection persistence). `name` is the display name a header
 * shows; `registryName` (default `name`) is its repoRegistryName, which keys it.
 *
 * When `groupByParent` is true AND there is more than one repo, repos that
 * share an on-disk parent directory are grouped under a `parent-header` entry
 * and emitted in parent-dir order, repos sorted within each group. The header's
 * displayName is the parent's basename, disambiguated to a longer suffix when
 * two parents share a basename (see buildParentDisplayNames). When false (the
 * default), the repo list is a flat alphabetical sequence — byte-identical to
 * pre-feature behavior. Repos with an unknown path (empty string) are never
 * given a parent-header.
 */
export function flattenAgentTree(
  roots: Agent[],
  repos: string[] | { name: string; path: string; registryName?: string }[] = [],
  coordinator?: { state: string; age: string; model?: string },
  groupByParent: boolean = false,
): FlatEntry[] {
  // Normalize to {name, path} format
  const repoInfos: { name: string; path: string; registryName?: string }[] = repos.map((r) =>
    typeof r === "string" ? { name: r, path: "" } : r
  );
  const repoNames = repoInfos.map((r) => r.name);
  // Build maps from name → path and name → registry name for repo headers
  const repoPathByName = new Map<string, string>();
  const registryNameByName = new Map<string, string>();
  for (const r of repoInfos) {
    repoPathByName.set(r.name, r.path);
    registryNameByName.set(r.name, r.registryName ?? r.name);
  }
  const result: FlatEntry[] = [];

  // Prepend system coordinator entry before all repo headers
  if (coordinator) {
    result.push({ kind: "system-coordinator", ...coordinator });
  }

  // Emit `trees` (depth first) with connectors from the one connector
  // routine (src/tui/agent-forest.ts).
  function emitTrees(trees: readonly DisplayNode[], bareLoneRoot?: BareLoneRoot) {
    const rows: { agent: Agent; depth: number; parent: number }[] = [];
    const visit = (node: DisplayNode, depth: number, parent: number): void => {
      const index = rows.push({ agent: node.agent, depth, parent }) - 1;
      for (const child of node.children) visit(child, depth + 1, index);
    };
    for (const root of trees) visit(root, 0, -1);
    const connectors = treeConnectors(rows.map((row) => row.parent), bareLoneRoot ? { bareLoneRoot } : {});
    rows.forEach(({ agent, depth }, i) => result.push({ kind: "agent", agent, depth, connector: connectors[i]! }));
  }

  const nonArchivedRoots = roots.filter((r) => !r.archived);

  if (repoNames.length > 1) {
    // Group roots by repo name
    const repoGroups = new Map<string, Agent[]>();
    for (const agent of nonArchivedRoots) {
      const group = repoGroups.get(agent.repoName) ?? [];
      group.push(agent);
      repoGroups.set(agent.repoName, group);
    }

    // Collect all repo names: from agents + from repoNames (for empty repos)
    const allNames = new Set<string>(repoGroups.keys());
    for (const name of repoNames) allNames.add(name);

    // Sort alphabetically
    const sortedNames = [...allNames].sort((a, b) => a.localeCompare(b));

    // Emit a single repo (header + walked agents, or an empty-repo header).
    // Shared by the flat path and the group-by-parent path so the agent-walk
    // is never duplicated.
    const emitRepo = (repoName: string): void => {
      const agents = repoGroups.get(repoName);
      const repoPath = repoPathByName.get(repoName) ?? "";
      // A repo known only from its agents takes its registry name from them.
      const repoRegistryName = registryNameByName.get(repoName) ?? agents?.[0]?.repoRegistryName ?? repoName;
      if (agents && agents.length > 0) {
        // Per-repo coordinators don't appear in the agent tree; their children sit at the root.
        const trees = displayForest(agents);
        const hasRunningAgents = trees.some(subtreeHasRunning);
        const hasNonStoppedAgents = trees.some(subtreeHasNonStopped);
        // Repo with agents — emit repo header then walk agents
        result.push({ kind: "repo-header", repoName, repoRegistryName, repoPath, hasAgents: trees.length > 0, hasRunningAgents, hasNonStoppedAgents });
        emitTrees(trees);
      } else {
        // Empty repo — just a header
        result.push({ kind: "repo-header", repoName, repoRegistryName, repoPath, hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false });
      }
    };

    if (groupByParent) {
      // Group repos by the parent directory of their on-disk path. A repo with
      // an unknown path (empty string) is bucketed under a "" sentinel and gets
      // NO parent-header (dirname("") is meaningless — don't invent a group).
      const parentOf = (repoName: string): string => {
        const path = repoPathByName.get(repoName) ?? "";
        return path === "" ? "" : dirname(path);
      };
      const parentGroups = new Map<string, string[]>();
      for (const repoName of sortedNames) {
        const parent = parentOf(repoName);
        const group = parentGroups.get(parent) ?? [];
        group.push(repoName);
        parentGroups.set(parent, group);
      }
      // Sort parent groups alphabetically by parentDir; the "" sentinel sorts
      // first (its repos render flat, with no parent-header).
      const sortedParents = [...parentGroups.keys()].sort((a, b) => a.localeCompare(b));
      // Compute a human-friendly, UNAMBIGUOUS label for each parentDir. Grouping
      // keys on the full parentDir (identity), but the label is basename by
      // default — which collides when two different parents share a basename
      // (e.g. /Users/a/Developer vs /Volumes/work/Developer). When a basename is
      // shared by more than one parent group, those groups fall back to the last
      // two path segments so the labels stay distinguishable. Pure function of
      // the input paths (no homedir/env) so flattenAgentTree stays deterministic.
      const realParents = sortedParents.filter((p) => p !== "");
      const displayNameFor = buildParentDisplayNames(realParents);
      for (const parentDir of sortedParents) {
        const repoNamesInGroup = parentGroups.get(parentDir)!; // already sorted (built from sortedNames)
        if (parentDir !== "") {
          result.push({ kind: "parent-header", parentDir, displayName: displayNameFor.get(parentDir)! });
        }
        for (const repoName of repoNamesInGroup) emitRepo(repoName);
      }
    } else {
      // Flat alphabetical repo list — byte-identical to pre-feature behavior.
      for (const repoName of sortedNames) emitRepo(repoName);
    }
  } else {
    // Per-repo coordinators don't appear in the agent tree; their children sit at the root.
    // Headerless: a lone root draws no branch, and its children are the top level.
    emitTrees(displayForest(nonArchivedRoots), "flush");
  }
  return result;
}

/** flattenAgentTree's view of one agent: the agent and the agents drawn beneath it. */
interface DisplayNode extends StateTree {
  readonly agent: Agent;
  readonly children: DisplayNode[];
}

/**
 * The trees under `roots` (buildAgentTree's) as the Agents tree draws them,
 * by the one nesting rule (nestByManager, SPEC §20.5) with every repo
 * coordinator hidden, wherever it sits: its children sit at the root, as a
 * peer's do. Archived agents are left out (nobody nests beneath one).
 *
 * It nests from the manager relation itself (`managerAgent`) in the order
 * buildAgentTree was given the agents, as a peer's tree nests from its
 * snapshot, not from buildAgentTree's drawing: that drawing breaks a cycle
 * through a coordinator before the coordinator is hidden, which would cut
 * another edge. Hand-built agents that never went through buildAgentTree
 * keep their `children`. The walk over `children` ends: they are acyclic.
 */
function displayForest(roots: readonly Agent[]): DisplayNode[] {
  const agents: Agent[] = [];
  const parentOf = new Map<Agent, Agent>();
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const agent = stack.pop()!;
    if (agent.archived) continue;
    agents.push(agent);
    for (let i = agent.children.length - 1; i >= 0; i--) {
      const child = agent.children[i]!;
      parentOf.set(child, agent);
      stack.push(child);
    }
  }
  const resolved = agents.every((agent) => agent.managerAgent !== undefined && listOrder.has(agent));
  if (resolved) agents.sort((a, b) => listOrder.get(a)! - listOrder.get(b)!);
  const forest = nestByManager(agents, {
    managerOf: (agent) => (resolved ? agent.managerAgent ?? undefined : parentOf.get(agent)),
    createdEpoch: createdEpochOf,
    hidden: (agent) => agent.meta.agentType === REPO_COORDINATOR_TYPE,
  });
  const toNode = (agent: Agent): DisplayNode => ({
    agent, state: agent.state, children: (forest.children.get(agent) ?? []).map(toNode),
  });
  return forest.roots.map(toNode);
}

/** TTL (ms) for the listTmuxSessions() cache used by readAllAgents(). */
const LIST_TMUX_SESSIONS_TTL_MS = 5_000;

/** Cached result of listTmuxSessions() — debounced fs.watch refreshes can fire
 * many times per second, but the orphan list rarely changes that fast. */
let listTmuxSessionsCache: { value: string[]; expiresAt: number } | null = null;

/** Reset the listTmuxSessions cache. Exported for tests. */
export function resetListTmuxSessionsCache(): void {
  listTmuxSessionsCache = null;
}

/**
 * Memo of tmux session names already torn down by reapOrphanedClaude.
 * detectAgentStates() runs every ~2s over ALL agents, so without this a
 * stopped agent whose meta.json still carries a stale tmux_session would
 * re-spawn `tmux kill-session` on every tick forever, re-killing an
 * already-dead session. Keyed on the session name, which is unique per agent
 * (itsybitsy-<repoId>-<agentId>). Only the kill-session call is memoized; PID
 * reaping is NOT (a PID could in principle still be alive on a later tick and
 * warrant another SIGTERM).
 *
 * Invalidation / bound: a session is REMOVED from this memo as soon as
 * detectAgentStates() observes it alive again (live, non-dead tmux pane, or a
 * fresh watchdog-backed transient). This is what re-arms the husk teardown
 * across a stopped -> resume -> stopped cycle: `resumeAgent` re-creates the
 * tmux session under the SAME name and writes state "running", so without the
 * clear-on-alive the second stop would be skipped and leak a husk session.
 * Because every entry is cleared the moment its session is alive again, the
 * Set only ever holds CURRENTLY-stopped husks, not every session ever seen —
 * which is its natural (and sufficient) size bound. No LRU / size cap needed.
 */
const reapedTmuxSessions = new Set<string>();

/**
 * Memo of stopped agents whose last reap pass found NOTHING left to do, keyed
 * by agent dir. detectAgentStates() calls reapOrphanedClaude for every
 * non-archived stopped agent on every watcher tick, forever, and each call
 * takes the lifecycle lock (staging write + link + unlink), re-reads meta.json
 * and meta.transient.json, and — for a claude_pid that is alive because the
 * PID was recycled — spawns a blocking `ps` for the veto's fresh identity
 * probe. reapedTmuxSessions only skips the kill-session; this skips the whole
 * pass: no lock, no reads, no `ps`.
 *
 * An entry is written only at the end of a pass that held the lock, saw
 * unchanged metadata and no operation marker, was not vetoed, sent no signal,
 * skipped no signal for a live PID, and attempted no kill-session. That pass
 * was a no-op, and a later pass over the same inputs is the same no-op:
 *  - The generation fields are exactly the ones the pass revalidates from
 *    meta.json (tmux_session, claude_pid, claude_pid_epoch, created_epoch).
 *    Resume, respawn, rehire and recreate each change at least one, so a new
 *    lifecycle always misses and reaps normally. skipClaudePid and
 *    verdictFromClaudePid are part of the key too, so a pass that never looked
 *    at claude_pid cannot vouch for one that would signal it.
 *  - The watchdog PID lives in meta.transient.json, outside the generation. A
 *    hit therefore also requires the transient detectAgentStates ALREADY read
 *    this pass (for the op-branch) to name the same watchdog pid + epoch the
 *    memo pass saw. A watchdog started after the memo is the one new thing that
 *    file can add for a stopped generation; it misses and is reaped, at no
 *    extra I/O. The branch with no tmux_session reads no transient and needs
 *    none: runPerAgentWatchdog refuses to start without meta.tmux_session, and
 *    setting one changes the generation.
 *  - PIDs that were dead when the memo was written cannot come back as the
 *    same process; a recycled one fails the identity check before any signal,
 *    so all a hit suppresses there is the rate-limited "signal skipped" line.
 *  - The kill-session stays governed by reapedTmuxSessions. A memo pass either
 *    found the session not live or already in that set, and both memos are
 *    cleared together (clearReapedTmuxSession / resetReapedTmuxSessions), so a
 *    hit never skips a kill the older memo would have allowed.
 *
 * A hit is never more destructive than the pass it replaces: it does nothing.
 * An observation older than meta.json still keys on the old generation and can
 * hit; the pass it replaces would have aborted on "metadata changed".
 *
 * Bounded to one entry per agent dir and trimmed at the tmux-observation cap.
 * Eviction costs one ordinary pass.
 */
interface ReapPassMemo {
  tmuxSession: string;
  claudePid: string;
  claudePidEpoch: number | undefined;
  createdEpoch: number;
  skipClaudePid: boolean;
  verdictFromClaudePid: boolean;
  /** null when the memo pass found no meta.transient.json. */
  watchdogPid: number | null;
  watchdogPidEpoch: number | undefined;
}
const reapPassMemos = new Map<string, ReapPassMemo>();

/** Options that shape one reapOrphanedClaude pass. */
interface ReapPassOptions {
  skipClaudePid?: boolean;
  verdictFromClaudePid?: boolean;
  /** meta.transient.json as detectAgentStates read it this pass. Omitted only
   *  by the no-tmux_session branch, which reads no transient. */
  observedTransient?: TransientState | null;
}

/** True when a stopped agent's reap pass is memoized as a no-op for exactly
 *  this generation, pass shape and watchdog. See reapPassMemos. */
function isReapPassMemoized(
  agentDir: string,
  meta: AgentMeta,
  opts: ReapPassOptions
): boolean {
  const memo = reapPassMemos.get(agentDir);
  if (!memo) return false;
  if (
    memo.tmuxSession !== meta.tmux_session ||
    memo.claudePid !== meta.claude_pid ||
    memo.claudePidEpoch !== meta.claude_pid_epoch ||
    memo.createdEpoch !== meta.created_epoch ||
    memo.skipClaudePid !== (opts.skipClaudePid === true) ||
    memo.verdictFromClaudePid !== (opts.verdictFromClaudePid === true)
  ) {
    return false;
  }
  const observed = opts.observedTransient;
  if (observed === undefined) {
    // No transient was read this pass. Safe only when no watchdog can exist
    // for this generation — see reapPassMemos.
    return !meta.tmux_session;
  }
  return (
    (observed?.watchdog_pid ?? null) === memo.watchdogPid &&
    observed?.watchdog_pid_epoch === memo.watchdogPidEpoch
  );
}

function recordReapPassMemo(
  agentDir: string,
  meta: AgentMeta,
  opts: ReapPassOptions,
  transient: TransientState | null
): void {
  reapPassMemos.delete(agentDir);
  reapPassMemos.set(agentDir, {
    tmuxSession: meta.tmux_session,
    claudePid: meta.claude_pid,
    claudePidEpoch: meta.claude_pid_epoch,
    createdEpoch: meta.created_epoch,
    skipClaudePid: opts.skipClaudePid === true,
    verdictFromClaudePid: opts.verdictFromClaudePid === true,
    watchdogPid: transient?.watchdog_pid ?? null,
    watchdogPidEpoch: transient?.watchdog_pid_epoch,
  });
  trimOldestMapEntries(reapPassMemos);
}

/** A destructive watcher pass requires two consecutive, affirmative
 * `tmux has-session` misses. One-shot lifecycle commands classify a confirmed
 * miss immediately even though they DO reap (src/index.ts passes reap: true at
 * the resume/respawn seams): the counter is process-local, so it could never
 * survive into another pass, and requiring two would simply never reap. Their
 * safety comes from the exact-session probe plus the final revalidation under
 * the lifecycle lock. */
export const TMUX_MISSING_CONFIRMATIONS_REQUIRED = 2;
export const TMUX_MISSING_CONFIRMATION_MIN_INTERVAL_MS = 1_000;
export const TMUX_OBSERVATION_STATE_MAX_ENTRIES = 4_096;
const tmuxMissingObservations = new Map<
  string,
  { count: number; lastObservedAtMs: number }
>();

/** Unknown-observation diagnostics are useful but state polling runs every
 * ~2s. Rate-limit identical session/operation warnings so one broken probe
 * cannot rotate away the lifecycle history needed for diagnosis. */
export const TMUX_OBSERVATION_LOG_INTERVAL_MS = 60_000;
const tmuxObservationLogEpochMs = new Map<string, number>();

/** tmux operations whose diagnostics are re-armed by observing the SESSION
 *  alive again — the probe that produced them succeeds once the session is
 *  visible. */
const SESSION_LIVENESS_OBSERVATION_OPERATIONS: ReadonlySet<string> = new Set(["has-session"]);

/** tmux operations whose diagnostics are re-armed only by a SUCCESSFUL read of
 *  the pane. A session can be listed live while capture/list-panes keep
 *  failing, and re-arming those on liveness alone re-logs every poll. */
const PANE_READ_OBSERVATION_OPERATIONS: ReadonlySet<string> = new Set([
  "capture-pane",
  "list-panes",
]);

/** Drop the log-suppression epochs for one session, limited to the operations
 *  the observed recovery actually covers. Key layout must match the key built
 *  in logTmuxObservation: `<session>\0<status>\0<operation>\0<detail>`. */
function clearTmuxObservationLogs(
  tmuxSession: string,
  operations: ReadonlySet<string>
): void {
  for (const key of tmuxObservationLogEpochMs.keys()) {
    const parts = key.split("\0");
    if (parts[0] !== tmuxSession) continue;
    if (operations.has(parts[2] ?? "")) tmuxObservationLogEpochMs.delete(key);
  }
}

function trimOldestMapEntries<K, V>(map: Map<K, V>): void {
  while (map.size > TMUX_OBSERVATION_STATE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

/**
 * Re-arm husk teardown for a session observed alive again. Called from the
 * "session is alive" resolution points in detectAgentStates (fresh transient
 * fast-path and successful live tmux capture). MUST NOT be called from the
 * stopped/dead-pane paths — clearing there would re-arm a kill against a husk
 * that is still dead, re-killing it every tick (the exact churn the memo
 * prevents). See reapedTmuxSessions for the invariant.
 *
 * Session liveness re-arms only the session-liveness diagnostics. A session
 * that is listed live but whose pane cannot be read is observed live on EVERY
 * poll, so re-arming the capture/pane diagnostics here would defeat
 * TMUX_OBSERVATION_LOG_INTERVAL_MS and re-log the identical failure every tick.
 * Those are re-armed by clearReadTmuxObservation on a successful pane read. */
function clearReapedTmuxSession(tmuxSession: string): void {
  if (!tmuxSession) return;
  reapedTmuxSessions.delete(tmuxSession);
  // Session names are unique per agent, so this drops at most one entry. The
  // scan is over stopped agents only and runs in memory.
  for (const [agentDir, memo] of reapPassMemos) {
    if (memo.tmuxSession === tmuxSession) reapPassMemos.delete(agentDir);
  }
  clearTmuxMissingObservation(tmuxSession);
  clearTmuxObservationLogs(tmuxSession, SESSION_LIVENESS_OBSERVATION_OPERATIONS);
}

/** Re-arm the capture/pane diagnostics after the pane was actually read. A
 *  later failure is then a new episode and logs independently. */
function clearReadTmuxObservation(tmuxSession: string): void {
  if (!tmuxSession) return;
  clearTmuxObservationLogs(tmuxSession, PANE_READ_OBSERVATION_OPERATIONS);
}

/** Reset the reaped-tmux-session memo and the reap-pass memo. Exported for
 *  tests. */
export function resetReapedTmuxSessions(): void {
  reapedTmuxSessions.clear();
  reapPassMemos.clear();
}

/** Reset tmux observation state. Exported for deterministic tests. */
export function resetTmuxObservationState(): void {
  tmuxMissingObservations.clear();
  tmuxObservationLogEpochMs.clear();
}

function clearTmuxMissingObservation(tmuxSession: string): void {
  tmuxMissingObservations.delete(tmuxSession);
}

function recordTmuxMissingObservation(tmuxSession: string): number {
  const now = nowMsCtx.fn();
  const previous = tmuxMissingObservations.get(tmuxSession);
  if (
    previous &&
    now - previous.lastObservedAtMs < TMUX_MISSING_CONFIRMATION_MIN_INTERVAL_MS
  ) {
    return previous.count;
  }
  const count = Math.min(
    (previous?.count ?? 0) + 1,
    TMUX_MISSING_CONFIRMATIONS_REQUIRED
  );
  tmuxMissingObservations.delete(tmuxSession);
  tmuxMissingObservations.set(tmuxSession, { count, lastObservedAtMs: now });
  trimOldestMapEntries(tmuxMissingObservations);
  return count;
}

function logTmuxObservation(
  agent: Agent,
  status: "unknown" | "missing-pending",
  operation: "has-session" | "capture-pane" | "list-panes",
  detail: string
): void {
  const tmuxSession = agent.meta.tmux_session || "<none>";
  const normalized = detail.replace(/\s+/g, " ").trim().slice(0, 500) || "unknown error";
  // A different failure detail is a new diagnostic. Recovery clears the keys
  // for the operations that actually recovered — clearReapedTmuxSession drops
  // the session-liveness ones, clearReadTmuxObservation drops the pane ones —
  // so a later recurrence of a recovered operation starts a fresh episode.
  const key = `${tmuxSession}\0${status}\0${operation}\0${normalized}`;
  const now = Date.now();
  const last = tmuxObservationLogEpochMs.get(key) ?? 0;
  if (now - last < TMUX_OBSERVATION_LOG_INTERVAL_MS) return;
  tmuxObservationLogEpochMs.delete(key);
  tmuxObservationLogEpochMs.set(key, now);
  trimOldestMapEntries(tmuxObservationLogEpochMs);
  const repoTag = agent.repoName ? `${agent.repoName}/` : "";
  logToWatchLog(
    `[tmux-observation] status=${status} operation=${operation} ` +
    `agent=${repoTag}${agent.id} tmux=${tmuxSession} detail=${normalized}`
  );
}

function preserveStoredAgentState(agent: Agent): void {
  const metaState = agent.meta.state;
  if (metaState) {
    agent.state = metaState;
    return;
  }
  agent.state = isRecentlyCreated(agent.meta.created_epoch) ? "creating" : "running";
}

async function observeTmuxSession(
  agent: Agent,
  liveSessions: Set<string>,
  requireConsecutiveConfirmation: boolean
): Promise<"live" | "missing" | "unknown"> {
  const tmuxSession = agent.meta.tmux_session;
  if (liveSessions.has(tmuxSession)) {
    clearReapedTmuxSession(tmuxSession);
    return "live";
  }

  const probe = await probeTmuxSessionCtx.fn(tmuxSession);
  if (probe.status === "live") {
    clearReapedTmuxSession(tmuxSession);
    return "live";
  }
  if (probe.status === "unknown") {
    clearTmuxMissingObservation(tmuxSession);
    logTmuxObservation(agent, "unknown", "has-session", probe.error);
    return "unknown";
  }

  // Read-only and one-shot lifecycle commands classify one affirmative exact
  // miss immediately. A long-lived watcher carries state across polling
  // generations and must see the same affirmative miss twice before it may
  // reap; calls inside one temporal window count only once.
  if (!requireConsecutiveConfirmation) return "missing";
  const count = recordTmuxMissingObservation(tmuxSession);
  if (count < TMUX_MISSING_CONFIRMATIONS_REQUIRED) {
    logTmuxObservation(
      agent,
      "missing-pending",
      "has-session",
      `${probe.error}; confirmation ${count}/${TMUX_MISSING_CONFIRMATIONS_REQUIRED}`
    );
    return "unknown";
  }
  return "missing";
}

/** Fetch the live tmux session list, using the shared TTL cache.
 *  Used by readAllAgents (orphan detection) and detectAgentStates
 *  (verifying tmux is still alive for `complete` agents). */
function getCachedTmuxSessions(): Promise<string[]> {
  const now = Date.now();
  const cached = listTmuxSessionsCache;
  if (cached && cached.expiresAt > now) {
    return Promise.resolve(cached.value);
  }
  return listTmuxSessions().then((value) => {
    listTmuxSessionsCache = { value, expiresAt: Date.now() + LIST_TMUX_SESSIONS_TTL_MS };
    return value;
  });
}

/** Injectable tmux-session liveness lookup for tests. Returns the set of
 *  currently live tmux session names. The default implementation calls
 *  getCachedTmuxSessions() lazily and reuses the readAllAgents TTL cache. */
export const liveTmuxSessionsCtx = new InjectionContext<() => Promise<Set<string>>>(
  async () => new Set(await getCachedTmuxSessions())
);

/** Injectable tmux capture for state-detection tests. */
export const captureTmuxOutputCtx = new InjectionContext<typeof captureTmuxOutput>(
  captureTmuxOutput
);

/** Detailed tmux capture used by lifecycle state detection. Unlike the legacy
 * nullable capture, this preserves diagnostic details for unknown failures. */
export const captureTmuxOutputResultCtx = new InjectionContext<typeof captureTmuxOutputResult>(
  captureTmuxOutputResult
);

/** Exact-session probe used to confirm absence after a cached list miss. */
export const probeTmuxSessionCtx = new InjectionContext<typeof probeTmuxSession>(
  probeTmuxSession
);

/** Authoritative pane metadata probe used to validate a dead-pane banner. */
export const probeTmuxPaneCtx = new InjectionContext<typeof probeTmuxPane>(
  probeTmuxPane
);

/** Final metadata re-read before destructive orphan cleanup.
 *
 * Drops this agent's mtime-cache entry first, mirroring the process-start cache
 * bypass in _isPidIdentityCurrent. readAgentMeta already re-parses whenever
 * mtimeMs changed, so the cache is fresh for any ordinary rewrite; the bypass
 * closes the one remaining exposure — a rewrite landing inside the filesystem's
 * timestamp granularity — and does so HERE rather than in readAgentMeta so the
 * read path every other caller shares keeps its cache. Teardown is rare, so the
 * extra parse costs nothing measurable. */
export const reapReadAgentMetaCtx = new InjectionContext<
  (agentDir: string, observedAgent: Agent) => Promise<AgentMeta | null>
>(async (agentDir) => {
  invalidateAgentMetaCache(agentDir);
  return (await readAgentMeta(agentDir)).meta;
});

/**
 * Read every repo's agents from disk only. Unlike {@link readAllAgents} it
 * starts no tmux client (no `list-sessions` orphan scan), so a caller that
 * never reads the orphan list — the per-agent watchdog's notification
 * snapshot — uses this.
 */
export async function readAgentsOfRepos(
  repos: RepoReadInput[],
  includeArchived: boolean
): Promise<{ agents: Agent[]; errors: AgentReadError[] }> {
  const results = await Promise.all(
    repos.map((r) => readRepoAgents(r.path, r.name, includeArchived, r.registryName ?? r.name))
  );
  return {
    agents: results.flatMap((r) => r.agents),
    errors: results.flatMap((r) => r.errors),
  };
}

/** Metadata and spawn markers only, read through no-follow, bounded files
 * for privileged target resolution. As for ordinary look, active agents only. */
export async function readBrokerTargetAgents(repos: RepoReadInput[], budget?: BrokerLookupBudget): Promise<{ agents: Agent[]; errors: AgentReadError[] }> {
  const results: ReadAgentsResult[] = [];
  for (const repo of repos) {
    budget?.check();
    results.push(await readAgentsFromDir(runtimeNames.agentsDir(repo.path), repo.path, repo.name, false, repo.registryName ?? repo.name, true, budget));
  }
  return { agents: results.flatMap(r => r.agents), errors: results.flatMap(r => r.errors) };
}

/**
 * Read all agents across multiple repos.
 * Also detects orphaned tmux sessions (sessions matching itsybitsy-* pattern
 * that don't correspond to any known agent). The tmux session list is cached
 * for a short TTL so back-to-back refreshes don't each spawn `tmux list-sessions`.
 *
 * `includeArchived` is REQUIRED — every caller must declare intent explicitly.
 * Pass `false` whenever the caller only operates on LIVE agents (sends,
 * collision checks, dashboards, team-membership liveness, recipient lookup).
 * Pass `true` only when the caller specifically needs ARCHIVED history (e.g.
 * `ib state --cleanup` orphan detection that must see every tracked PID/
 * session). Reading archive dirs adds I/O cost and any code path that filters
 * `!a.archived` afterward is just wasting that cost — and worse, code paths
 * that DON'T filter will accidentally pick up archived agents and mis-treat
 * them as live (e.g. nickname-collision checks rejecting reuse of an archived
 * agent's nickname).
 */
export async function readAllAgents(
  repos: RepoReadInput[],
  includeArchived: boolean
): Promise<ReadAgentsResult> {
  const [{ agents: allAgents, errors: allErrors }, tmuxSessions] = await Promise.all([
    readAgentsOfRepos(repos, includeArchived),
    getCachedTmuxSessions(),
  ]);

  // Detect orphaned tmux sessions: sessions starting with "itsybitsy-"
  // that don't match any known agent's tmux_session. The "ib-coordinator"
  // session is owned by `ib watch` itself (not by any agent in any repo) and
  // is intentionally NOT counted here — there is no agent meta.json that
  // would mark it as tracked, so flagging it would mean every running ib
  // watch shows up as an orphan to its own ERRORS pane. `ib state`'s orphan
  // detection layer handles `ib-coordinator` separately because it builds
  // its tracked set explicitly (see buildTrackedSets in state-command.ts).
  const knownSessions = new Set(
    allAgents.map((a) => a.meta.tmux_session).filter((s) => s)
  );
  const orphanedTmuxSessions = tmuxSessions.filter(
    (s) => runtimeNames.isAgentTmuxSession(s) && !knownSessions.has(s)
  );

  return {
    agents: allAgents,
    errors: allErrors,
    orphanedTmuxSessions,
    liveTmuxSessions: new Set(tmuxSessions),
  };
}


/**
 * Pre-parseState check: if the output has very few non-empty lines and no
 * Claude startup markers, the agent is still being created (tmux session exists
 * but Claude hasn't rendered yet).
 * Returns "creating" or null (null = fall through to parseState).
 * @deprecated Legacy — retained for backward compatibility. Not used by detectAgentStates().
 */
export function computeStateFromContent(stripped: string): AgentState | null {
  const nonEmptyLines = stripped.split("\n").filter((l) => l.trim() !== "").length;
  if (nonEmptyLines < 10 && !STARTUP_MARKERS.some((m) => stripped.includes(m))) {
    return "creating";
  }
  return null;
}

/**
 * Maximum age (ms) for a meta.transient.json snapshot to be trusted by
 * detectAgentStates(). Set to 3 watchdog ticks (POLL_INTERVAL_MS = 5s).
 * A stale or missing snapshot causes the reader to fall back to a live
 * tmux capture.
 */
export const TRANSIENT_FRESH_MS = 15_000;

/**
 * How long a long-running op (merge-check/merge/restart) may run before
 * detectAgentStates paints it `op_stuck`. 5 minutes — long enough that a big
 * rebase never false-positives. The op's per-step `timed()` durations are
 * already logged to watch.log, so this can be tuned from real data later.
 */
export const OP_STUCK_TIMEOUT_MS = 300_000;

/** Default isPidAlive — checks if a process is alive via signal 0.
 *
 * EPERM means "the PID exists, you just can't signal it" (e.g. the process is
 * owned by another sandbox or another user) — treat as alive. Only ESRCH
 * affirmatively means the process does not exist. Unexpected probe failures
 * are unavailable observations and fail open as alive. Inside a codex agent
 * sandbox, signal 0 against PIDs owned by other sandboxes returns EPERM
 * empirically; without this distinction every external agent's PID would be
 * misclassified as dead and reapOrphanedClaude would tear down the world. */
function _isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code !== "ESRCH";
  }
}

/** Injectable isPidAlive for tests. */
export const isPidAliveCtx = new InjectionContext<(pid: number) => boolean>(_isPidAlive);

/**
 * Maximum distance, in EITHER direction, between a process's start time and
 * its current PID write — isProcessStartCurrent compares with Math.abs, so
 * this bounds both sides. The practically relevant direction is a start time
 * that precedes the write: start.sh launches Claude before invoking
 * `ib write-pid`. Both timestamps have only second-level relevance here, so
 * one minute is a deliberately generous allowance for that gap, writeback
 * delay, and minor clock skew. PID reuse after an agent stops is normally
 * minutes or days away on either side.
 */
export const CLAUDE_PID_START_MARGIN_SECONDS = 60;

/**
 * Process start timestamps are immutable, so this cache never goes "wrong" —
 * it expires only so a PID that was recycled is eventually noticed.
 *
 * READ ME BEFORE RAISING THIS. An earlier version of this comment claimed
 * "only the RENDERING path reads it", and that claim was wrong in two ways at
 * once — the reap path and both lifecycle-lock gates read it as well. The
 * claim is what made the 5s -> 60s raise look free, and it shipped a hole that
 * killed a live agent's tmux session. So this list is exhaustive, and anything
 * added to it must state which side it is on.
 *
 * DERIVE IT, DO NOT REASON ABOUT IT. The list below is mechanical, and it has
 * been wrong every time someone reconstructed it from memory instead. One read
 * of a cached value exists (readCachedProcessStart), with two callers:
 * getProcessStartEpochSeconds, whose one caller is _isPidAliveSince (exposed
 * as isPidAliveSinceCtx), and probeProcessLights in agent-probe.ts. So the
 * readers are the production `isPidAliveSinceCtx.fn(` sites minus the one
 * inside isPidAliveSinceUncached, which evicts first, plus that probe:
 *
 *   grep -rn "processStartEpochSecondsCache" src --include=*.ts
 *   grep -rn "readCachedProcessStart(" src --include=*.ts
 *   grep -rn "getProcessStartEpochSeconds(" src --include=*.ts
 *   grep -rn "isPidAliveSinceCtx" src --include=*.ts | grep -v "\.test\.ts"
 *
 * Reads the cache (via getProcessStartEpochSeconds ← isPidAliveSince, or
 * probeProcessLights), all of them RENDERING decisions that are wrong for at
 * most one window:
 *  - detectAgentStates, the claude_pid gate: labels a recycled PID `running`
 *    for one extra window. It may not ACT on the opposite verdict from a
 *    cached read — see the bypass list.
 *  - detectAgentStates, the transient fast-path: a recycled watchdog PID lets
 *    a stale snapshot be trusted, bounded independently by TRANSIENT_FRESH_MS.
 *  - tui/info-panel, the Claude stoplight: paints one dot green or red. It
 *    decides nothing — which is why a stale entry there costs a
 *    wrong-coloured dot for one window and nothing else.
 *  - agent-probe's probeProcessLights, the same stoplight as a paired
 *    machine's info panel draws it (the `agent-probe` op, SPEC §20.4). It
 *    decides nothing either. On a miss it reads the start time with its own
 *    bounded `ps`, parsed as _processStartEpochSeconds parses it, for that
 *    reply only: it NEVER writes the cache. Its `ps` can finish after a local
 *    check cached a newer start time for the same PID, and writing then would
 *    put the older one back, so this machine's own detection and lights
 *    would take a recycled PID for the live agent. Only local code writes it.
 *
 * BYPASSES the cache — every decision that destroys something. Each deletes
 * the entry and probes fresh at the moment of use, so no teardown, signal, or
 * lock steal is ever decided from a cached value:
 *  - isPidIdentityCurrent: before SIGTERM, and before any teardown on a
 *    PID-derived `stopped` verdict (the veto covers the watchdog signal and
 *    the tmux session alike).
 *  - isPidAliveSinceUncached: confirming a dead verdict in the claude_pid gate
 *    before the reap, both lifecycle-lock gates (stepping over a reclaim
 *    claim, reclaiming an owner's lock), and taking over the iroh endpoint lock
 *    (src/peers/endpoint-lock.ts). The gate skips it only when the reap is
 *    memoized as a no-op (reapPassMemos) — then no teardown follows and the
 *    cached read only renders.
 *
 * The rule the split encodes: a cached process-start read may RENDER a state,
 * never AUTHORIZE a teardown. A new caller that only labels something belongs
 * in the first list; a new caller that ends a process, a session, or another
 * process's claim to a lock belongs in the second.
 *
 * It is deliberately long. Each miss costs a posix_spawn of `ps` (~5ms
 * blocking), and detectAgentStates checks TWO pids per agent per pass — the
 * claude_pid gate and the transient fast-path's watchdog identity. At the old
 * 5s the watch loop spent ~500 `ps` spawns/min on 20 agents; this repo has a
 * documented history of watch-loop spawn pressure SIGHUPing live agents into
 * `stopped`, so that is a real hazard, not a theoretical one. At 60s the same
 * 20 agents cost ~40/min.
 *
 * What a longer TTL actually delays, in both directions, is bounded and
 * non-destructive:
 *  - claude_pid gate: a recycled PID renders the agent `running` instead of
 *    `stopped` for up to one extra window. Teardown still cannot follow,
 *    because it re-probes uncached.
 *  - transient fast-path: a recycled watchdog PID lets a stale snapshot be
 *    trusted — but that snapshot must ALSO be within TRANSIENT_FRESH_MS, so
 *    the staleness a recycled PID can buy is capped by the freshness window
 *    (15s) no matter how long this TTL is.
 */
export const PROCESS_START_CACHE_TTL_MS = 60_000;

/**
 * ORDERING CONSTRAINT: LIFECYCLE_LOCK_STALE_MS > PROCESS_START_CACHE_TTL_MS.
 *
 * Reclaiming a lock takes two independent judgments: the generation is old
 * enough, and its holder is gone. If a cached process-start observation could
 * outlive the age gate, both could be wrong at the same instant — the age gate
 * would open while a poisoned entry still reported a LIVE holder as gone — and
 * a live lock would be stealable with no syscall failure anywhere. At 120s vs
 * 60s the poisoned entry always expires before the age gate opens.
 *
 * The lock gates now re-probe uncached, so this ordering is NOT what makes
 * reclamation safe; it is a second line that must never quietly become the
 * first one again. It went undocumented and unenforced through the TTL change
 * that raised the cache from 5s to 60s — one more step and live locks would
 * have been stealable, with nothing in the tree to say so.
 *
 * Enforced by construction rather than by comment: this runs at module load,
 * so a violating pair cannot start the binary, let alone ship.
 */
export function assertLifecycleTimingInvariant(
  lockStaleMs: number,
  processStartCacheTtlMs: number,
): void {
  if (!(lockStaleMs > processStartCacheTtlMs)) {
    throw new Error(
      `lifecycle timing invariant violated: LIFECYCLE_LOCK_STALE_MS ` +
      `(${lockStaleMs}ms) must be strictly greater than ` +
      `PROCESS_START_CACHE_TTL_MS (${processStartCacheTtlMs}ms), or a cached ` +
      `"holder is gone" verdict can outlive the age gate that authorizes a steal`
    );
  }
}
assertLifecycleTimingInvariant(LIFECYCLE_LOCK_STALE_MS, PROCESS_START_CACHE_TTL_MS);

const processStartEpochSecondsCache = new Map<
  number,
  { value: number | null; expiresAt: number }
>();

/**
 * The cached start time of `pid` while its entry is fresh, else undefined.
 * The value is null when the start time was unavailable, which fails open.
 */
export function readCachedProcessStart(pid: number, now = Date.now()): { value: number | null } | undefined {
  const cached = processStartEpochSecondsCache.get(pid);
  return cached && cached.expiresAt > now ? { value: cached.value } : undefined;
}

/** Cache `value` as the start time of `pid` for {@link PROCESS_START_CACHE_TTL_MS} from `now`. */
export function writeCachedProcessStart(pid: number, value: number | null, now = Date.now()): void {
  processStartEpochSecondsCache.set(pid, { value, expiresAt: now + PROCESS_START_CACHE_TTL_MS });
}

/** The command that reads the start time of `pid`: portable `ps` lstart output. */
export function processStartCommand(pid: number): string[] {
  return ["ps", "-o", "lstart=", "-p", String(pid)];
}

/** The environment {@link processStartCommand} runs in: the C locale, so `Date.parse` reads its date. */
export function processStartEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", LC_TIME: "C" };
}

/**
 * The start time, in whole seconds, that {@link processStartCommand}'s
 * output gives: null when it failed (a non-zero exit, as for a gone PID),
 * printed nothing or printed no date.
 */
export function parseProcessStart(exitCode: number, stdout: string): number | null {
  if (exitCode !== 0) return null;
  const raw = stdout.trim();
  if (!raw) return null;
  const epochMs = Date.parse(raw);
  return Number.isFinite(epochMs) ? Math.floor(epochMs / 1000) : null;
}

/** Read a process start time via portable ps lstart output. */
function _processStartEpochSeconds(pid: number): number | null {
  try {
    const result = Bun.spawnSync(processStartCommand(pid), {
      stdout: "pipe",
      stderr: "ignore",
      env: processStartEnv(),
    });
    return parseProcessStart(result.exitCode, new TextDecoder().decode(result.stdout));
  } catch {
    return null;
  }
}

/** Injectable process-start lookup for guarded Claude PID tests. */
export const processStartEpochSecondsCtx = new InjectionContext<(pid: number) => number | null>(
  _processStartEpochSeconds
);

/**
 * Our own process start time, resolved at most once per process. Unlike every
 * other PID we probe, this one can never be recycled while we are running to
 * ask about it, so there is nothing for a TTL to catch — and a permanent memo
 * keeps stamping lifecycle-lock records off the process-spawn budget entirely.
 * `undefined` means the start time was unavailable; callers must then omit the
 * epoch rather than record a guess.
 */
let selfProcessStartEpochSecondsMemo: number | null = null;
/** Separate flag so an unavailable (null) result is memoized too — inside a
 *  codex sandbox `ps` is denied outright, and re-probing per call would spawn
 *  on every lock acquisition forever. */
let selfProcessStartEpochSecondsResolved = false;

export function selfProcessStartEpochSeconds(): number | undefined {
  if (!selfProcessStartEpochSecondsResolved) {
    selfProcessStartEpochSecondsMemo = processStartEpochSecondsCtx.fn(process.pid);
    selfProcessStartEpochSecondsResolved = true;
  }
  return selfProcessStartEpochSecondsMemo ?? undefined;
}

/** Reset the shared process-start caches. Exported for tests. */
export function resetProcessStartEpochSecondsCache(): void {
  processStartEpochSecondsCache.clear();
  selfProcessStartEpochSecondsMemo = null;
  selfProcessStartEpochSecondsResolved = false;
}

/** Return a cached process start timestamp, refreshing each PID every PROCESS_START_CACHE_TTL_MS. */
function getProcessStartEpochSeconds(pid: number): number | null {
  const now = Date.now();
  const cached = readCachedProcessStart(pid, now);
  if (cached) return cached.value;
  const value = processStartEpochSecondsCtx.fn(pid);
  writeCachedProcessStart(pid, value, now);
  return value;
}

/**
 * Read process start times for MANY pids in ONE `ps` spawn. Returns the raw
 * stdout of `ps -o pid=,lstart=`, one `<pid> <lstart>` record per line (pids
 * are right-justified, so lines carry leading whitespace; a pid that is not
 * alive is simply absent from the output). Async and injectable so the batch
 * primer below never blocks the event loop and tests can feed canned output.
 * Empty stdout on any spawn failure — callers treat every requested pid as
 * absent, i.e. dead, which is the safe rendering fallback.
 */
async function _batchProcessStartRaw(pids: number[]): Promise<string> {
  try {
    const proc = Bun.spawn(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, LC_ALL: "C", LC_TIME: "C" },
    });
    const raw = await new Response(proc.stdout).text();
    await proc.exited;
    return raw;
  } catch {
    return "";
  }
}

/** Injectable batch process-start reader — sibling of processStartEpochSecondsCtx. */
export const batchProcessStartRawCtx = new InjectionContext<(pids: number[]) => Promise<string>>(
  _batchProcessStartRaw
);

/**
 * Prime {@link processStartEpochSecondsCache} for many pids with ONE async
 * `ps` spawn, so the synchronous per-agent readers in detectAgentStates
 * (getProcessStartEpochSeconds ← isPidAliveSince) hit the cache instead of
 * serializing N blocking `Bun.spawnSync(["ps", ...])` calls on the event loop.
 *
 * Same TTL and same value semantics as the on-demand path: a pid present in
 * the `ps` output caches its floored epoch (or null when its lstart can't be
 * parsed); a requested pid ABSENT from the output caches `null` (dead). The
 * caller is expected to pass only pids whose entry is missing or expired, but
 * an already-cached entry is simply overwritten with an identical value on a
 * fresh TTL — process start times are immutable, so this can never poison a
 * verdict. No spawn on an empty pid list.
 */
export async function primeProcessStartCache(pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  const raw = await batchProcessStartRawCtx.fn(pids);
  const now = Date.now();
  const seen = new Set<number>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx <= 0) continue;
    const pid = parseInt(trimmed.slice(0, spaceIdx), 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const lstart = trimmed.slice(spaceIdx + 1).trim();
    const epochMs = Date.parse(lstart);
    const value = Number.isFinite(epochMs) ? Math.floor(epochMs / 1000) : null;
    seen.add(pid);
    processStartEpochSecondsCache.set(pid, {
      value,
      expiresAt: now + PROCESS_START_CACHE_TTL_MS,
    });
  }
  // A requested pid absent from the output is dead (ps reports nothing for it).
  // Cache the null verdict so the sync reader does not re-spawn per agent.
  for (const pid of pids) {
    if (!seen.has(pid)) {
      processStartEpochSecondsCache.set(pid, {
        value: null,
        expiresAt: now + PROCESS_START_CACHE_TTL_MS,
      });
    }
  }
}

function isProcessStartCurrent(
  processStartEpochSeconds: number,
  pidWriteEpochSeconds: number,
): boolean {
  return Math.abs(processStartEpochSeconds - pidWriteEpochSeconds) <=
    CLAUDE_PID_START_MARGIN_SECONDS;
}

/**
 * Claude-specific PID liveness guard. A live PID is accepted only when the OS
 * reports that its process start is within the documented writeback/skew
 * margin of the current PID-write time. Once signal-0 has affirmatively
 * established that the PID exists, failure to read the start time is
 * "unknown" and fails open as alive. This is required inside Codex sandboxes,
 * where signal-0 may return EPERM (alive but unsignalable) and spawning `ps`
 * is denied; treating that combination as dead reaps live agents.
 */
function _isPidAliveSince(pid: number, pidWriteEpochSeconds: number | undefined): boolean {
  const check = pidAliveSincePrecheck(pid, pidWriteEpochSeconds);
  if ("alive" in check) return check.alive;
  return pidStartAllows(getProcessStartEpochSeconds(pid), check.epoch);
}

/**
 * The part of the isPidAliveSince rule that needs no process-start read.
 * `{ alive }` settles it: false when signal 0 says the PID is gone, true for
 * a record with no PID-write epoch. Otherwise `{ epoch }`: the PID is alive,
 * and {@link pidStartAllows} decides with its start time and this epoch.
 * Exported so a paired machine's probe (agent-probe.ts) applies the same rule
 * with its own bounded start-time read.
 */
export function pidAliveSincePrecheck(
  pid: number,
  pidWriteEpochSeconds: number | undefined,
): { alive: boolean } | { epoch: number } {
  if (!isPidAliveCtx.fn(pid)) return { alive: false };
  // Existing agents predate claude_pid_epoch. Preserve the prior PID-only
  // behavior for those records; never substitute the original created_epoch,
  // because a resumed agent's current process is intentionally much newer.
  if (
    typeof pidWriteEpochSeconds !== "number" ||
    !Number.isFinite(pidWriteEpochSeconds) ||
    pidWriteEpochSeconds <= 0
  ) return { alive: true };
  return { epoch: pidWriteEpochSeconds };
}

/**
 * The isPidAliveSince verdict for a live PID with a PID-write epoch: its
 * process start is within the margin of the write, or unknown (null), which
 * fails open as alive.
 */
export function pidStartAllows(processStartEpochSeconds: number | null, pidWriteEpochSeconds: number): boolean {
  return processStartEpochSeconds === null ||
    isProcessStartCurrent(processStartEpochSeconds, pidWriteEpochSeconds);
}

/** Injectable guarded Claude PID liveness check for tests. */
export const isPidAliveSinceCtx = new InjectionContext<
  (pid: number, pidWriteEpochSeconds: number | undefined) => boolean
>(_isPidAliveSince);

/**
 * isPidAliveSince with the process-start cache bypassed, for confirming a
 * NOT-ALIVE verdict before ACTING on one.
 *
 * The cached read is fine for rendering: a stale entry costs at most one extra
 * window of a wrong label. It is NOT fine as the last word before teardown,
 * because a cached start time that no longer matches the recorded PID-write
 * epoch produces a "dead" verdict for a process that is alive right now — and
 * detectAgentStates both renders AND reaps, so that verdict reaches
 * reapOrphanedClaude and takes the agent's tmux session with it.
 *
 * Deliberately a re-check, not a replacement: callers must consult the cached
 * path FIRST and only reach this when it already said dead. Every genuinely
 * stopped agent short-circuits at signal-0 without spawning `ps`, so the only
 * case that pays a process spawn is a LIVE pid whose start time disagrees with
 * the record — rare by construction, and precisely the case worth paying for.
 * That keeps PROCESS_START_CACHE_TTL_MS doing its job on the hot path.
 *
 * Delegates through isPidAliveSinceCtx so a test that stubs the liveness seam
 * still governs both reads; the only production difference is the eviction.
 */
export function isPidAliveSinceUncached(
  pid: number,
  pidWriteEpochSeconds: number | undefined,
): boolean {
  processStartEpochSecondsCache.delete(pid);
  return isPidAliveSinceCtx.fn(pid, pidWriteEpochSeconds);
}

/**
 * Destructive counterpart to isPidAliveSince. Signaling requires fresh,
 * affirmative identity: a live numeric PID alone is insufficient, missing
 * epochs are legacy/unknown, and an unavailable process-start observation
 * must never authorize a signal.
 */
function _isPidIdentityCurrent(
  pid: number,
  pidWriteEpochSeconds: number | undefined,
): boolean {
  if (!isPidAliveCtx.fn(pid)) return false;
  if (
    typeof pidWriteEpochSeconds !== "number" ||
    !Number.isFinite(pidWriteEpochSeconds) ||
    pidWriteEpochSeconds <= 0
  ) return false;
  // Bypass the state-rendering cache immediately before destructive use.
  processStartEpochSecondsCache.delete(pid);
  const processStartEpochSeconds = processStartEpochSecondsCtx.fn(pid);
  return processStartEpochSeconds !== null &&
    isProcessStartCurrent(processStartEpochSeconds, pidWriteEpochSeconds);
}

/** Injectable fresh process-identity guard for orphan-reaper tests. */
export const isPidIdentityCurrentCtx = new InjectionContext<
  (pid: number, pidWriteEpochSeconds: number | undefined) => boolean
>(_isPidIdentityCurrent);

/** Test-only re-export of the default _isPidAlive — lets tests exercise the
 *  actual signal-0 + EPERM/ESRCH classification by stubbing process.kill. */
export const _isPidAliveForTests = _isPidAlive;

/** Default killPid — sends a signal to a process. Returns true if the kill
 *  syscall succeeded (process existed and we had permission). */
function _killPid(pid: number, signal: NodeJS.Signals | number): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Injectable killPid for tests. */
export const killPidCtx = new InjectionContext<(pid: number, signal: NodeJS.Signals | number) => boolean>(_killPid);

/** Injectable Date.now for tests. */
export const nowMsCtx = new InjectionContext<() => number>(() => Date.now());

/** Injectable sleep for tests — used by {@link terminateProcess} to wait
 *  between SIGTERM and the post-grace liveness check. Default is `Bun.sleep`.
 *  Tests override this with a stub so escalation paths run instantly. */
export const sleepMsCtx = new InjectionContext<(ms: number) => Promise<void>>((ms) => Bun.sleep(ms));

/** Outcome string written to watch.log + returned by {@link terminateProcess}.
 *
 *  - `not-alive`     — PID was already dead at entry; no signal sent.
 *  - `term-failed`   — SIGTERM syscall failed (race: process died between the
 *                       liveness probe and the kill call).
 *  - `term-exited`   — SIGTERM landed and the process exited within the grace
 *                       window. No SIGKILL needed.
 *  - `kill-exited`   — SIGTERM did not land the process inside the grace
 *                       window, so SIGKILL was sent and the process is now
 *                       dead.
 *  - `kill-failed`   — SIGKILL was sent but the final liveness probe still
 *                       returns alive. Process is stuck (e.g. ptraced, kernel
 *                       wedge) — caller should log and move on. */
export type TerminateOutcome =
  | "not-alive"
  | "term-failed"
  | "term-exited"
  | "kill-exited"
  | "kill-failed";

/** Options for {@link terminateProcess}. */
export interface TerminateProcessOptions {
  /** PID to terminate. Must be a finite positive integer. */
  pid: number;
  /** When supplied, recheck this process identity before each signal. */
  pidEpoch?: number;
  /** Short label identifying the call site for watch.log ([terminate] label=…).
   *  Recommended values: "claude", "lifecycle-orphan", "coordinator-prune". */
  label: string;
  /** Optional agent id for log enrichment. Repo-prefixed at log time iff
   *  `repoName` is also supplied. */
  agentId?: string;
  /** Optional repo name for log enrichment. */
  repoName?: string;
  /** Optional tmux session name for log enrichment. */
  tmuxSession?: string;
  /** How long (ms) to wait after SIGTERM before escalating to SIGKILL.
   *  Defaults to 2000 ms (20 × 100 ms polls). */
  gracePeriodMs?: number;
  /** Free-form reason string captured in the watch.log entry (e.g. the
   *  resolvedState that triggered the kill). Optional. */
  reason?: string;
}

/** Result returned by {@link terminateProcess}. */
export interface TerminateProcessResult {
  outcome: TerminateOutcome;
  /** True iff the process is dead at the end of the call (outcomes
   *  not-alive | term-exited | kill-exited). */
  killed: boolean;
  /** True iff SIGKILL was sent (outcomes kill-exited | kill-failed). */
  escalated: boolean;
}

/**
 * The canonical kill funnel: orchestrate the SIGTERM → wait → SIGKILL
 * escalation pattern using the canonical {@link isPidAliveCtx} +
 * {@link killPidCtx} wrappers, and emit a single rich `[terminate]` line to
 * watch.log per call.
 *
 * Every code path that wants to terminate a process MUST route through this
 * function (or directly through `killPidCtx.fn` if SIGTERM/SIGKILL
 * orchestration is intentionally not wanted — but such cases should be
 * documented). Direct `process.kill(pid, …)` calls outside src/agents.ts are
 * forbidden — the EPERM-as-dead misclassification only stays fixed if there
 * is exactly one place that turns kill syscalls into "alive/dead" booleans.
 *
 * Behaviour:
 *   1. Validate the PID. If not finite or ≤ 0 → log + return `not-alive`.
 *   2. Probe liveness via `isPidAliveCtx.fn(pid)`. The injected probe handles
 *      EPERM-as-alive — inside a sandbox, signal 0 against an unsignal-able
 *      PID returns EPERM and the probe correctly reports `true` (alive).
 *      If not alive → return `not-alive` and skip the kill.
 *   3. SIGTERM via `killPidCtx.fn(pid, "SIGTERM")`. If the syscall fails
 *      (race: process died between probe and SIGTERM, or genuine EPERM on
 *      the signal) → return `term-failed`.
 *   4. Poll `isPidAliveCtx.fn(pid)` every 100 ms for up to `gracePeriodMs`
 *      (default 2 s, so 20 iterations). If the probe reports dead → return
 *      `term-exited`.
 *   5. SIGKILL via `killPidCtx.fn(pid, "SIGKILL")`, sleep 100 ms for the
 *      kernel to reap.
 *   6. Final liveness check. Dead → `kill-exited`. Still alive → `kill-failed`.
 *
 * watch.log: exactly one line per call, format:
 *   `[terminate] outcome=<…> label=<…> agent=<repo/id|<none>> pid=<n>`
 *   `tmux=<session|<none>> reason=<…|<none>>`
 *
 * Returns `{outcome, killed, escalated}` — see {@link TerminateProcessResult}.
 */
export async function terminateProcess(
  opts: TerminateProcessOptions
): Promise<TerminateProcessResult> {
  const {
    pid,
    pidEpoch,
    label,
    agentId,
    repoName,
    tmuxSession,
    gracePeriodMs = 2_000,
    reason,
  } = opts;

  const agentLabel = agentId
    ? (repoName ? `${repoName}/${agentId}` : agentId)
    : "<none>";
  const tmuxLabel = tmuxSession || "<none>";
  const reasonLabel = reason || "<none>";
  const isCurrent = () => pidEpoch === undefined || isPidIdentityCurrentCtx.fn(pid, pidEpoch);

  const log = (outcome: TerminateOutcome): void => {
    logToWatchLog(
      `[terminate] outcome=${outcome} label=${label} agent=${agentLabel} ` +
      `pid=${pid} tmux=${tmuxLabel} reason=${reasonLabel}`
    );
  };

  // 1. Validate
  if (!Number.isFinite(pid) || pid <= 0) {
    log("not-alive");
    return { outcome: "not-alive", killed: true, escalated: false };
  }

  // 2. Liveness probe — EPERM-aware
  if (!isPidAliveCtx.fn(pid) || !isCurrent()) {
    log("not-alive");
    return { outcome: "not-alive", killed: true, escalated: false };
  }

  // 3. SIGTERM
  if (!killPidCtx.fn(pid, "SIGTERM")) {
    log("term-failed");
    return { outcome: "term-failed", killed: false, escalated: false };
  }

  // 4. Wait up to gracePeriodMs in 100 ms slices
  const POLL_INTERVAL_MS = 100;
  const iterations = Math.max(1, Math.ceil(gracePeriodMs / POLL_INTERVAL_MS));
  for (let i = 0; i < iterations; i++) {
    await sleepMsCtx.fn(POLL_INTERVAL_MS);
    if (!isPidAliveCtx.fn(pid)) {
      log("term-exited");
      return { outcome: "term-exited", killed: true, escalated: false };
    }
  }

  // 5. SIGKILL escalation
  if (!isCurrent()) {
    log("term-exited");
    return { outcome: "term-exited", killed: true, escalated: false };
  }
  killPidCtx.fn(pid, "SIGKILL");
  await sleepMsCtx.fn(POLL_INTERVAL_MS);

  // 6. Final check
  if (!isPidAliveCtx.fn(pid)) {
    log("kill-exited");
    return { outcome: "kill-exited", killed: true, escalated: true };
  }
  log("kill-failed");
  return { outcome: "kill-failed", killed: false, escalated: true };
}

/**
 * Lifecycle diagnostics repeat for as long as their condition holds, and the
 * paths that emit them run on every watcher pass for every agent (the 2s
 * refresh) — a pass that emits one is never memoized
 * (see reapPassMemos).
 * Rate-limit identical lines on the same interval the tmux observation log
 * uses, for the same reason: watch.log is 1 MB active across 3 files, so one
 * repeating line rotates away the lifecycle history needed for diagnosis in
 * minutes.
 */
export const LIFECYCLE_LOG_INTERVAL_MS = 60_000;
const lifecycleLogEpochMs = new Map<string, number>();

/** Reset lifecycle log suppression. Exported for tests. */
export function resetLifecycleLogState(): void {
  lifecycleLogEpochMs.clear();
}

function logRateLimitedLifecycleLine(key: string, line: string): void {
  const now = Date.now();
  const last = lifecycleLogEpochMs.get(key) ?? 0;
  if (now - last < LIFECYCLE_LOG_INTERVAL_MS) return;
  lifecycleLogEpochMs.delete(key);
  lifecycleLogEpochMs.set(key, now);
  trimOldestMapEntries(lifecycleLogEpochMs);
  logToWatchLog(line);
}

/**
 * tmux stderr meaning the session was already gone. Husk teardown fires against
 * sessions that are usually already dead, so this is the EXPECTED no-op, not a
 * failure — calling it "failed" in an audit trail is misleading. Both spellings
 * appear across tmux versions, and a dead server means every session is gone.
 */
function isMissingTmuxSessionError(error: string | undefined): boolean {
  if (!error) return false;
  const normalized = error.toLowerCase();
  return /can(?:'t|\s?not) find session/.test(normalized) ||
    normalized.includes("no server running");
}

/**
 * Reap an orphaned Claude process AND its watchdog: when an agent's tmux
 * session is gone, the Claude process and its per-agent watchdog are no
 * longer reachable from the dashboard and burn CPU/RAM until manually
 * killed. SIGTERM both (if alive) and write a line per kill to
 * ~/.itsybitsy/watch.log so the user has an audit trail.
 *
 * Sources (both re-read here, NOT taken from the observation that got us
 * here — see the final revalidation below):
 *  - claude_pid / claude_pid_epoch: latestMeta, re-read from meta.json
 *  - watchdog_pid / watchdog_pid_epoch: meta.transient.json (readAgentTransient)
 *
 * Skipped when:
 *  - we're about to render the agent as 'creating' (still spawning — Claude
 *    may not have a tmux session yet)
 *  - the lifecycle lock cannot be acquired within 250ms
 *  - the lifecycle metadata cannot be re-read, or changed since the
 *    observation (session, PID, PID epoch, or created_epoch generation)
 *  - a lifecycle operation (merge/resume/respawn) is in flight
 *  - the PID is missing/empty/non-numeric (legacy or not-yet-started agents)
 *  - the PID is already dead
 *  - the PID is alive but its identity cannot be affirmed: no recorded epoch,
 *    an unreadable process start, or a start that no longer matches
 *
 * Also tears down the husk tmux session when resolvedState === "stopped".
 * Once we've decided the agent is stopped, the session is by definition
 * useless — it is either already gone (kill is a no-op), a dead-pane husk
 * still being counted as live by listTmuxSessions, or an orphaned session
 * whose Claude has died. Centralizing the kill here covers all stopped
 * branches uniformly (PID-liveness gate, dead-pane husk, complete-with-
 * missing-session).
 *
 * When the caller's `stopped` verdict came from reading claude_pid
 * (`verdictFromClaudePid`), EVERY destructive act here — the watchdog SIGTERM
 * as well as the session teardown — is withheld if that PID turns out to be
 * affirmatively live and current. The per-signal identity guard cannot cover
 * that case: the watchdog of a wrongly-stopped agent is genuinely live and
 * current, so it passes its own guard and dies while its agent keeps running
 * with no outbox delivery and no state updates. Verdicts from tmux evidence are
 * not affected — see the veto for why the dead-pane husk must still be reaped.
 *
 * Best-effort: failures are swallowed (logged to watch.log); state detection
 * must never block on a kill.
 *
 * A stopped agent whose previous pass had nothing to do is skipped outright,
 * before the lock, until its generation or watchdog changes — see
 * reapPassMemos for what a memo hit proves.
 */
async function reapOrphanedClaude(
  agent: Agent,
  agentDir: string,
  resolvedState: AgentState,
  reason: string,
  getLiveTmuxSessions: () => Promise<Set<string>>,
  opts: ReapPassOptions = {}
): Promise<void> {
  if (resolvedState === "creating") return;
  if (resolvedState === "stopped" && isReapPassMemoized(agentDir, agent.meta, opts)) return;

  const repoTag = agent.repoName ? `${agent.repoName}/` : "";
  const tmuxLabel = agent.meta.tmux_session || "<none>";
  const lifecycleLock = await acquireAgentLifecycleLockCtx.fn(agentDir, 250);
  if (!lifecycleLock) {
    logToWatchLog(
      `[orphan-kill] aborted agent=${repoTag}${agent.id} tmux=${tmuxLabel} ` +
      `state=${resolvedState} reason=lifecycle lock unavailable before teardown`
    );
    return;
  }

  try {
  // Re-read mutable lifecycle metadata immediately before teardown. Resume
  // and respawn write an operation marker before replacing the session/PID;
  // an observation taken before that transition must never kill the new
  // lifecycle.
  const latestMeta = await reapReadAgentMetaCtx.fn(agentDir, agent);
  if (!latestMeta) {
    logToWatchLog(
      `[orphan-kill] aborted agent=${repoTag}${agent.id} tmux=${tmuxLabel} ` +
      `state=${resolvedState} reason=lifecycle metadata unavailable before teardown`
    );
    return;
  }
  if (
    (
      latestMeta.tmux_session !== agent.meta.tmux_session ||
      latestMeta.claude_pid !== agent.meta.claude_pid ||
      latestMeta.claude_pid_epoch !== agent.meta.claude_pid_epoch ||
      // created_epoch is the lifecycle GENERATION. A recreated agent can land
      // on the same session name and the same PID/PID-epoch pair, so without
      // this an observation taken against the previous generation still tears
      // down the new one.
      latestMeta.created_epoch !== agent.meta.created_epoch
    )
  ) {
    logToWatchLog(
      `[orphan-kill] aborted agent=${repoTag}${agent.id} tmux=${tmuxLabel} ` +
      `state=${resolvedState} reason=lifecycle metadata changed before teardown`
    );
    return;
  }

  // Watchdog PID and the operation marker share meta.transient.json. Read
  // once so the final operation revalidation and watchdog target are from
  // the same snapshot.
  const transient = await readAgentTransient(agentDir);
  if (transient?.operation) {
    logToWatchLog(
      `[orphan-kill] aborted agent=${repoTag}${agent.id} tmux=${tmuxLabel} ` +
      `state=${resolvedState} reason=operation began before teardown`
    );
    return;
  }

  // Backstop for a verdict that came from reading the PID. When the ONLY reason
  // we believe this agent is stopped is a claude_pid liveness read, refuse to
  // destroy ANYTHING while that same PID is affirmatively live and current.
  //
  // Above the signal block, not below it. Everything past this point is
  // destructive to a live agent: the watchdog SIGTERM costs it outbox delivery
  // and state updates, and the kill-session costs it the pane it is working in.
  // Vetoing only the session left the earlier shape half-killing exactly the
  // agent it was written to save.
  //
  // Scoped deliberately. A `stopped` verdict from tmux evidence is not a PID
  // verdict and must still tear down: the dead-pane husk case is a live
  // claude_pid whose pane is authoritatively dead (#{pane_dead}), where the
  // session IS garbage and this code SIGTERMs that live PID on purpose.
  // Vetoing there would resurrect the husk leak that branch exists to fix.
  // Only the claude_pid gate sets this flag, and it resolves `stopped`.
  //
  // Strict identity (not the fail-open rendering guard) because this decides
  // whether to WITHHOLD teardown: only affirmative proof of life may do that.
  // A legacy record with no epoch, an unreadable start, or a recycled PID all
  // read as "not proven live" and teardown proceeds exactly as before, so no
  // husk becomes unreapable. Reaching here at all requires the caller's own
  // uncached re-probe to have said dead, so the two can only disagree if that
  // gate regresses — which is the point of a backstop.
  //
  // Returning here also leaves reapedTmuxSessions and reapPassMemos untouched:
  // a vetoed pass must not memoize this session as reaped, or a later genuine
  // stop would find the husk already "handled" and leak it.
  const vetoClaudePid = parseInt(latestMeta.claude_pid, 10);
  if (
    opts.verdictFromClaudePid === true &&
    Number.isFinite(vetoClaudePid) &&
    vetoClaudePid > 0 &&
    isPidIdentityCurrentCtx.fn(vetoClaudePid, latestMeta.claude_pid_epoch)
  ) {
    logRateLimitedLifecycleLine(
      `orphan-kill-veto\0${agent.id}\0${tmuxLabel}`,
      `[orphan-kill] teardown skipped agent=${repoTag}${agent.id} ` +
      `tmux=${tmuxLabel} state=${resolvedState} reason=claude pid ${vetoClaudePid} is live and current`
    );
    return;
  }

  // Returns true when the PID was alive, whether a signal was sent or withheld:
  // either way a later pass may have something to do, so the pass is not
  // memoized (see reapPassMemos).
  const reap = (
    kind: "claude" | "watchdog",
    pid: number,
    pidEpoch: number | undefined,
  ): boolean => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    // An affirmatively DEAD pid is the overwhelmingly common case here — every
    // pass over an already-stopped agent hits it — and there is nothing to
    // report: no signal was withheld from a live process. Return silently, as
    // this branch did before the identity guard was added.
    if (!isPidAliveCtx.fn(pid)) return false;
    if (!isPidIdentityCurrentCtx.fn(pid, pidEpoch)) {
      // Alive, but the identity could not be affirmed. Three genuinely
      // informative shapes: no recorded epoch (record written by an older
      // binary), the process start could not be read, or it no longer matches
      // (the PID was recycled). Each can hold for many passes, so the line is
      // rate-limited rather than emitted per pass.
      const hasEpoch =
        typeof pidEpoch === "number" && Number.isFinite(pidEpoch) && pidEpoch > 0;
      const detail = hasEpoch
        ? "pid alive but process start unavailable or changed"
        : "pid alive but no recorded pid epoch";
      logRateLimitedLifecycleLine(
        `orphan-kill\0${agent.id}\0${kind}\0${pid}\0${detail}`,
        `[orphan-kill] signal skipped kind=${kind} pid=${pid} agent=${repoTag}${agent.id} ` +
        `tmux=${tmuxLabel} state=${resolvedState} reason=${detail}`
      );
      return true;
    }
    const ok = killPidCtx.fn(pid, "SIGTERM");
    const status = ok ? "SIGTERM sent" : "SIGTERM failed";
    logToWatchLog(
      `[orphan-kill] ${status} kind=${kind} pid=${pid} agent=${repoTag}${agent.id} ` +
      `tmux=${tmuxLabel} state=${resolvedState} reason=${reason}`
    );
    return true;
  };

  let acted = false;
  if (!opts.skipClaudePid) {
    if (reap("claude", parseInt(latestMeta.claude_pid, 10), latestMeta.claude_pid_epoch)) {
      acted = true;
    }
  }

  // Watchdog PID lives in meta.transient.json, not meta.json.
  if (transient) {
    if (reap("watchdog", transient.watchdog_pid, transient.watchdog_pid_epoch)) {
      acted = true;
    }
  }

  // Tear down the husk tmux session for stopped agents. Best-effort: a kill
  // against an already-gone session is a cheap no-op. Memoize on the session
  // name so we kill it AT MOST ONCE — detectAgentStates re-runs every ~2s, and
  // a stopped agent with a stale tmux_session would otherwise re-spawn
  // `tmux kill-session` on every tick forever (see reapedTmuxSessions).
  if (
    resolvedState === "stopped" &&
    agent.meta.tmux_session &&
    !reapedTmuxSessions.has(agent.meta.tmux_session)
  ) {
    // A pid-derived verdict contradicted by a provably live PID never reaches
    // here — the veto above returns before any of this, so the memo below is
    // only ever armed by a teardown that actually happened.
    reapedTmuxSessions.add(agent.meta.tmux_session);
    // Skip the kill-session spawn entirely when the recorded session is not in
    // the live set this pass already resolved. A long-stopped agent whose
    // tmux_session named a session that died weeks ago would otherwise pay a
    // `tmux kill-session` spawn (and a `[orphan-kill] ... already gone` log
    // line) on the FIRST pass of every new `ib watch` process — the in-process
    // memo above resets per process, so the husk is re-reaped at each restart.
    // Reuse the shared getLiveTmuxSessions promise; do NOT add a fresh
    // list-sessions spawn. The memo is armed above regardless, so a genuinely
    // live husk (e.g. a dead-pane session still in the live set) still tears
    // down below exactly once.
    const liveSessions = await getLiveTmuxSessions();
    // A session that is not live needs nothing killed and nothing logged — it
    // is already gone.
    if (liveSessions.has(agent.meta.tmux_session)) {
      acted = true;
      const result = await killTmuxSessionResult(agent.meta.tmux_session);
      const alreadyGone = !result.ok && isMissingTmuxSessionError(result.error);
      const outcome = result.ok
        ? "kill-session sent"
        : alreadyGone
          ? "kill-session already gone"
          : "kill-session failed";
      const detail = result.error
        ? ` error=${JSON.stringify(result.error.slice(0, 500))} exit=${result.exitCode ?? "spawn"}`
        : "";
      logToWatchLog(
        `[orphan-kill] tmux ${outcome} ` +
        `agent=${repoTag}${agent.id} tmux=${tmuxLabel} state=${resolvedState} reason=${reason}${detail}`
      );
    }
  }

  // Nothing was signalled, withheld, or killed: this pass was a no-op, and so
  // is every later pass over the same generation and watchdog. Not reached by
  // an aborted, vetoed, or operation-marked pass — each returns above. A pass
  // that attempted a kill-session (even a failed one) is not memoized here;
  // the next pass finds the session in reapedTmuxSessions, which does not
  // retry it, and memoizes then.
  if (!acted && resolvedState === "stopped") {
    recordReapPassMemo(agentDir, agent.meta, opts, transient);
  }
  } finally {
    await lifecycleLock.release();
  }
}

/**
 * Detect agent state for each agent using deterministic meta.json state
 * with tmux overrides for transient states. Mutates agent.state in place.
 *
 * Resolution order:
 * 1. Archived agents → stopped
 * 2. No tmux session → creating (if < 6s old) or stopped
 * 3. In-flight long-running op (merge-check/merge/restart) → merging/
 *    restarting, or op_stuck if the holder died or it ran past
 *    OP_STUCK_TIMEOUT_MS. Checked ABOVE the claude_pid gate because a wedged
 *    merge kills claude_pid before removing the dir.
 * 4. claude_pid dead → stopped
 * 5. Tmux exists → check for compacting/rate_limited overrides
 *    - Fast-path: trust meta.transient.json if its watchdog is alive and
 *      the snapshot is fresh; otherwise fall back to a live tmux capture.
 * 6. Read state from meta.json → return stored value or default to running
 */
export async function detectAgentStates(
  agents: Agent[],
  opts: {
    reap?: boolean;
    confirmTmuxMissingAcrossPolls?: boolean;
    broker?: {
      budget: BrokerLookupBudget;
      observe: (agent: Agent) => Promise<"live" | "missing" | "unknown">;
      capture: (agent: Agent, lines: number) => Promise<string | null>;
    };
  } = {},
): Promise<void> {
  // Reaping is OPT-IN: callers must pass {reap: true} to authorize SIGTERM +
  // tmux kill-session side-effects. Default is read-only so accidental reads
  // (especially from inside a codex sandbox, where process.kill(pid, 0) can
  // return EPERM and falsely look like a dead PID) can never tear down
  // external agents. Lifecycle callers — watcher tick, ib resume, ib respawn —
  // explicitly opt in.
  const shouldReap = opts.reap === true && !opts.broker;
  // Only recurring watcher passes use process-local cross-poll confirmation.
  // One-shot lifecycle commands already perform an exact-session probe but
  // cannot carry an in-memory counter into a later process.
  const requireConsecutiveTmuxConfirmation =
    shouldReap && opts.confirmTmuxMissingAcrossPolls === true;

  // Step 1: archived agents
  for (const agent of agents) {
    if (agent.archived) {
      agent.state = "stopped";
    }
  }

  const active = agents.filter((a) => !a.archived);

  // Lazily resolve the live tmux session set. Complete agents need it for
  // their fast-path, and capture-bound agents use it to reject stale session
  // names before spawning capture-pane. The promise is shared across every
  // agent in this pass, while the default implementation also reuses the
  // listTmuxSessions TTL cache across passes.
  let liveTmuxSessionsPromise: Promise<Set<string>> | null = null;
  const getLiveTmuxSessions = (): Promise<Set<string>> => {
    liveTmuxSessionsPromise ??= liveTmuxSessionsCtx.fn();
    return liveTmuxSessionsPromise;
  };
  const observe = async (agent: Agent) => opts.broker
    ? opts.broker.observe(agent)
    : observeTmuxSession(agent, await getLiveTmuxSessions(), requireConsecutiveTmuxConfirmation);

  // Batch-prime the process-start cache with ONE async `ps` spawn before the
  // per-agent Promise.all below. The claude_pid gate in each agent's branch
  // reads getProcessStartEpochSeconds SYNCHRONOUSLY (via isPidAliveSince); on a
  // cold/expired cache that read spawns `ps` with Bun.spawnSync, and N such
  // sync spawns serialize and block the event loop — the TUI-input jank this
  // fix targets. Priming here collapses them into a single non-blocking spawn.
  //
  // Prime ONLY claude_pids that are >0, have a recorded epoch, are signal-0
  // alive right now, and whose cache entry is missing or expired. A dead pid
  // never reaches the process-start read (isPidAliveSince short-circuits at
  // signal-0), a legacy record with no epoch bypasses it too, and a fresh cache
  // entry needs no refresh — so none of those are worth a spawn slot. This does
  // NOT change any state verdict: it only pre-populates the same cache the sync
  // path would fill on demand, with the same TTL and value semantics.
  const primeNow = Date.now();
  const pidsToPrime: number[] = [];
  const primeSeen = new Set<number>();
  for (const agent of opts.broker ? [] : active) {
    const claudePid = parseInt(agent.meta.claude_pid, 10);
    if (!Number.isFinite(claudePid) || claudePid <= 0) continue;
    if (primeSeen.has(claudePid)) continue;
    const epoch = agent.meta.claude_pid_epoch;
    if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch <= 0) continue;
    const cached = processStartEpochSecondsCache.get(claudePid);
    if (cached && cached.expiresAt > primeNow) continue;
    if (!isPidAliveCtx.fn(claudePid)) continue;
    primeSeen.add(claudePid);
    pidsToPrime.push(claudePid);
  }
  await primeProcessStartCache(pidsToPrime);

  await Promise.all(
    active.map(async (agent) => {
      const tmuxSession = agent.meta.tmux_session;
      const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

      // Step 2: check tmux session existence
      if (!tmuxSession) {
        // meta.json is written before `git worktree add` runs (so the dir
        // isn't flagged as orphaned), but tmux_session is only set later
        // once the worktree finishes and tmux starts. On large repos that
        // window can be 60–90s — well past the 6s creating grace period.
        // Consult the spawn log: if a [spawn] start line is present within
        // SPAWN_IN_PROGRESS_WINDOW_MS with no terminator, render as
        // 'creating'. Falls back to 'stopped' if the spawn died (no log,
        // stale, or terminated).
        const status = opts.broker ? await _classifySpawnLog(agentDir, true, opts.broker.budget) : await classifySpawnLogCtx.fn(agentDir);
        opts.broker?.budget.check();
        if (status.kind === "in_progress") {
          agent.state = "creating";
          return;
        }
        const resolved: AgentState = isRecentlyCreated(agent.meta.created_epoch) ? "creating" : "stopped";
        agent.state = resolved;
        if (shouldReap) {
          await reapOrphanedClaude(agent, agentDir, resolved, "no tmux_session in meta", getLiveTmuxSessions);
        }
        return;
      }

      // Read the transient ONCE, here, above the claude_pid gate below. The
      // op-branch must see the `operation` field before that gate runs: a
      // wedged merge KILLS claude_pid (ib-commands.ts mergeAgent, step 12)
      // well before it removes the agent dir, so if the op-check sat below
      // the gate a stuck merge would resolve to `stopped` and stuck-detection
      // would never fire. The freshness-gated compacting/rate-limited
      // fast-path further down reuses this same `transient` (no second read).
      // The broker never interprets stored PIDs as process identities. Use
      // its verified pane observation rather than an agent-writable heartbeat.
      const transient = opts.broker ? null : await readAgentTransient(agentDir);
      opts.broker?.budget.check();

      // Op-branch: an in-flight long-running op (merge-check/merge/restart)
      // owns the rendered state. Read straight from disk, unconditionally —
      // NOT gated behind the watchdog-freshness check below, because the
      // `operation` field is written by merge/resume (not the watchdog), and
      // during a merge the watchdog has often already exited. Gating it behind
      // watchdog liveness would hide exactly the stuck merges we care about.
      const op = transient?.operation;
      if (op) {
        const holderDead = op.pid > 0 && !isPidAliveCtx.fn(op.pid);
        const tooOld = nowMsCtx.fn() - op.started_at_ms > OP_STUCK_TIMEOUT_MS;
        if (holderDead || tooOld) {
          agent.state = "op_stuck";
          return;
        }
        agent.state = op.kind === "restarting" ? "restarting" : "merging";
        return;
      }

      // Pid liveness gate: meta.json's stored state is intent, not truth. If
      // the recorded Claude process is gone, the agent is stopped regardless
      // of what state was last written. Without this, a hybrid 'zombie' (live
      // tmux session in remain-on-exit mode + dead claude_pid) would render
      // as 'running' indefinitely while a sibling watchdog kept writing into
      // its log. Skip while the agent is recently created so we don't race a
      // still-spawning agent whose claude_pid hasn't been written yet (legacy
      // / empty claude_pid is also covered by the >0 guard).
      //
      // This gate does not only RENDER: it is the branch that calls
      // reapOrphanedClaude, and that reap tears down the tmux session. So a
      // cached "dead" verdict is confirmed against the OS before it is acted
      // on — the same discipline isPidIdentityCurrent applies before SIGTERM.
      // Ordered last so it runs only on the cold path (a verdict that already
      // says dead), leaving the cache serving every ordinary pass.
      //
      // The re-probe is skipped when that reap is memoized as a no-op for this
      // exact generation and watchdog (reapPassMemos): no teardown can follow,
      // and a cached read may RENDER. For a dead PID the re-probe costs nothing
      // (signal-0 short-circuits), but for a RECYCLED one it is a blocking `ps`
      // on every tick, forever. The cached entry it would replace is refreshed
      // by the async batch primer every PROCESS_START_CACHE_TTL_MS.
      // reapOrphanedClaude checks the same memo before its first await, so the
      // two decisions cannot diverge; if they ever did, its veto re-probes
      // uncached before anything is destroyed.
      const claudePid = parseInt(agent.meta.claude_pid, 10);
      const claudePidReapOpts: ReapPassOptions = {
        // verdictFromClaudePid: this branch — and only this branch —
        // concluded `stopped` by reading the PID, so the husk teardown
        // must re-check that PID before destroying the session. Every
        // other caller resolves from tmux evidence, which no PID cache can
        // corrupt.
        skipClaudePid: true,
        verdictFromClaudePid: true,
        observedTransient: transient,
      };
      if (
        !opts.broker && claudePid > 0 &&
        !isPidAliveSinceCtx.fn(claudePid, agent.meta.claude_pid_epoch) &&
        !isRecentlyCreated(agent.meta.created_epoch) &&
        (
          (shouldReap && isReapPassMemoized(agentDir, agent.meta, claudePidReapOpts)) ||
          !isPidAliveSinceUncached(claudePid, agent.meta.claude_pid_epoch)
        )
      ) {
        agent.state = "stopped";
        if (shouldReap) {
          // The guard can reject a PID because it was recycled. Never signal
          // that numeric PID from this branch; it may now belong to an
          // unrelated process. The watchdog and stale tmux husk are still
          // safe teardown targets after final lifecycle revalidation.
          await reapOrphanedClaude(
            agent,
            agentDir,
            "stopped",
            "claude_pid not alive",
            getLiveTmuxSessions,
            claudePidReapOpts
          );
        }
        return;
      }

      const codexStartup = agent.meta.repo_codex_startup;
      if (codexStartup && codexStartup.phase !== "ready") {
        const stopped = agent.meta.state === "stopped" ||
          (!isRecentlyCreated(agent.meta.created_epoch) && await observe(agent) === "missing");
        agent.state = stopped ? "stopped" : "creating";
        return;
      }

      // Fast-path: 'complete' agents have signed off — no transient overrides
      // apply (compacting/rate_limited shouldn't happen post-signoff, and the
      // background-task override is scoped to meta.state === "waiting"). Trust
      // the stored state and skip the tmux capture (saves a posix_spawn +
      // ~20 openat() per agent per 2s tick).
      //
      // Liveness gate: tmux session must still exist. If the tmux server was
      // killed or restarted, Claude can outlive its session as an orphaned
      // process attached to a regular tty — meaning a PID-only check passes
      // while the user sees no working tmux pane. Use the cached
      // list-sessions result (shared with readAllAgents). The claude_pid
      // liveness check happens above (applies to all states).
      if (agent.meta.state === "complete") {
        const tmuxObservation = await observe(agent);
        if (tmuxObservation === "unknown") {
          preserveStoredAgentState(agent);
          return;
        }
        if (tmuxObservation === "missing") {
          agent.state = "stopped";
          if (shouldReap) {
            await reapOrphanedClaude(
              agent,
              agentDir,
              "stopped",
              "complete agent: tmux session gone",
              getLiveTmuxSessions,
              { observedTransient: transient }
            );
          }
          return;
        }
        agent.state = "complete";
        return;
      }

      // Fast-path: trust meta.transient.json if its watchdog is alive and
      // the snapshot is fresh. The watchdog already runs the same
      // captureTmuxOutput + classify work every 5s — reusing its result
      // saves ~1 posix_spawn + ~20 file opens per agent per tick.
      //
      // Reuses the `transient` read hoisted above the claude_pid gate (for the
      // op-branch) — no second disk read. The disk read is from disk, not a
      // preloaded `agent.transient`, deliberately: a preloaded snapshot can
      // only be older than disk, and it went stale in practice when the
      // watcher ran a separate 2s state poll over agents cached by a 10s
      // refresh — the snapshot aged in memory while the watchdog kept writing
      // fresh data to disk, so we hit the staleness threshold and fell back to
      // live capture even when fresh data was on disk. One stat + a small JSON
      // parse is cheap vs. the tmux spawn we avoid.
      // The watchdog records its own PID epoch in the transient, so the same
      // identity rule that guards destructive signalling applies here: a bare
      // liveness check lets a RECYCLED PID authorize this snapshot for up to
      // TRANSIENT_FRESH_MS. isPidAliveSince is the rendering-side counterpart —
      // it preserves PID-only behavior for legacy transients that carry no
      // epoch, and fails open as alive when the start time can't be read.
      //
      // This is the SECOND process-start consumer on this path (the claude_pid
      // gate above is the first), which is why PROCESS_START_CACHE_TTL_MS is
      // long: a short TTL turns "two identity checks per agent per pass" into
      // hundreds of `ps` spawns per minute on the loop whose whole purpose is
      // to avoid a posix_spawn per agent per tick. Measured at 20 agents: 404
      // spawns/min and ~100ms of blocking per 2s tick at a 5s TTL, versus 53
      // spawns/min and ~5ms at 60s.
      if (
        transient &&
        transient.updated_at_ms > 0 &&
        nowMsCtx.fn() - transient.updated_at_ms < TRANSIENT_FRESH_MS &&
        isPidAliveSinceCtx.fn(transient.watchdog_pid, transient.watchdog_pid_epoch)
      ) {
        // The session is alive again (fresh, watchdog-backed). Re-arm husk
        // teardown so a future stop after a resume re-kills the session. See
        // reapedTmuxSessions.
        clearReapedTmuxSession(tmuxSession);
        if (transient.tmux_compacting) {
          agent.state = "compacting";
          return;
        }
        if (transient.tmux_rate_limited) {
          agent.state = "rate_limited";
          return;
        }
        // Usage Policy violation is terminal — checked before tmux_api_error so
        // it can't be misclassified as a recoverable transient.
        if (transient.tmux_api_terms) {
          agent.state = "api_terms";
          return;
        }
        // Model-safeguard rejection is terminal (sibling of api_terms) —
        // checked before tmux_api_error so it can't be misclassified as a
        // recoverable transient.
        if (transient.tmux_api_safeguard) {
          agent.state = "api_safeguard";
          return;
        }
        if (transient.tmux_api_error) {
          agent.state = "api_error";
          return;
        }
        if (agent.meta.state === "waiting" && transient.has_background_tasks) {
          agent.state = "running";
          return;
        }
        const metaState = agent.meta.state;
        if (metaState) {
          agent.state = metaState;
          return;
        }
        agent.state = isRecentlyCreated(agent.meta.created_epoch) ? "creating" : "running";
        return;
      }

      // Defense in depth: a stale tmux_session must resolve without spawning
      // capture-pane. This uses the same cached session set as the complete
      // fast-path and preserves the creating grace + orphan reap behavior of
      // the capture-null path below.
      const tmuxObservation = await observe(agent);
      if (tmuxObservation === "unknown") {
        preserveStoredAgentState(agent);
        return;
      }
      if (tmuxObservation === "missing") {
        const resolved: AgentState = isRecentlyCreated(agent.meta.created_epoch) ? "creating" : "stopped";
        agent.state = resolved;
        if (shouldReap) {
          await reapOrphanedClaude(
            agent,
            agentDir,
            resolved,
            "tmux session not live",
            getLiveTmuxSessions,
            { observedTransient: transient }
          );
        }
        return;
      }

      let capture;
      if (opts.broker) {
        const output = await opts.broker.capture(agent, 50);
        if (output === null || isDeadPane(output)) { preserveStoredAgentState(agent); return; }
        capture = { status: "ok" as const, output };
      } else {
        capture = await captureTmuxOutputResultCtx.fn(tmuxSession, 50);
      }
      if (capture.status === "error") {
        logTmuxObservation(agent, "unknown", "capture-pane", capture.error);
        preserveStoredAgentState(agent);
        return;
      }
      const output = capture.output;
      if (isDeadPane(output)) {
        const pane = await probeTmuxPaneCtx.fn(tmuxSession);
        if (pane.status === "unknown") {
          logTmuxObservation(agent, "unknown", "list-panes", pane.error);
          preserveStoredAgentState(agent);
          return;
        }
        // The phrase can appear in ordinary source/test/review output. Only
        // authoritative #{pane_dead} metadata may drive teardown.
        if (pane.status === "dead") {
          const resolved: AgentState = isRecentlyCreated(agent.meta.created_epoch)
            ? "creating"
            : "stopped";
          agent.state = resolved;
          // reapOrphanedClaude tears down the husk tmux session when
          // resolved === "stopped". Skipped during the creating grace window
          // so a freshly-spawning agent that briefly shows a dead pane during
          // startup is not torn down.
          if (shouldReap) {
            await reapOrphanedClaude(
              agent,
              agentDir,
              resolved,
              "tmux pane is dead",
              getLiveTmuxSessions,
              { observedTransient: transient }
            );
          }
          return;
        }
      }

      // The pane is live (capture succeeded, not a dead pane). Re-arm husk
      // teardown so a future stop after a resume re-kills the session. See
      // reapedTmuxSessions. The pane was actually READ here, so this is also
      // the recovery point that re-arms the capture/pane diagnostics.
      clearReapedTmuxSession(tmuxSession);
      clearReadTmuxObservation(tmuxSession);

      // Step 3: tmux exists — check transient overrides
      if (isCompacting(output)) {
        agent.state = "compacting";
        return;
      }
      if (isRateLimited(output)) {
        agent.state = "rate_limited";
        return;
      }
      // Usage Policy violation is terminal — checked before isApiError so
      // it can't be misclassified as a recoverable transient.
      if (isApiTerms(output)) {
        agent.state = "api_terms";
        return;
      }
      // Model-safeguard rejection is terminal (sibling of api_terms) — checked
      // before isApiError so it can't be misclassified as a recoverable
      // transient.
      if (isApiSafeguard(output)) {
        agent.state = "api_safeguard";
        return;
      }
      if (isApiError(output, metadataCliOrClaude(agent.meta.model))) {
        agent.state = "api_error";
        return;
      }
      // Background-shell override: waiting agents with a live background
      // shell are actually still doing work. Scoped strictly to
      // meta.state === "waiting" — we do NOT override "complete" (the agent
      // signed off intentionally) or "running" (already correct).
      if (agent.meta.state === "waiting" && hasBackgroundTasks(output)) {
        agent.state = "running";
        return;
      }

      // Step 4: read state from meta.json
      const metaState = agent.meta.state;
      if (metaState) {
        agent.state = metaState;
        return;
      }

      // Legacy: no state field — derive from created_epoch
      agent.state = isRecentlyCreated(agent.meta.created_epoch) ? "creating" : "running";
    })
  );
}

/**
 * Read prompt.txt for a given agent.
 * Falls back to meta.prompt if prompt.txt doesn't exist.
 */
export async function readAgentPrompt(agent: Agent): Promise<string[]> {
  const promptPath = join(agentStorageDir(agent), "prompt.txt");
  try {
    const file = Bun.file(promptPath);
    if (!(await file.exists())) {
      // Fall back to meta.json prompt field
      return agent.meta.prompt ? agent.meta.prompt.split("\n") : ["No prompt available"];
    }
    const text = await file.text();
    return text ? text.split("\n") : ["prompt.txt is empty"];
  } catch {
    return agent.meta.prompt ? agent.meta.prompt.split("\n") : ["Failed to read prompt"];
  }
}

export interface DenialEntry {
  timestamp: string;
  epoch: number;
  line: string;
}

const HOOK_DENIAL_PATTERN = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] \[PreToolUse\] Permission denied:/;
const SANDBOX_DENIAL_PATTERN = /^\[(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\] (?:\[Sandbox\] [a-z][a-z0-9*-]* process=|\[SandboxProxy\] denied |\[SandboxCollector\] (?:ERROR|WARNING):)/;

/**
 * One agent.log line as a denial, or null when it is not one: the rule
 * {@link parseDenials} applies to each line. Both patterns are anchored at
 * the line's start, so a line's prefix matches as the whole line does.
 */
export function matchDenial(line: string): DenialEntry | null {
  const match = HOOK_DENIAL_PATTERN.exec(line) ?? SANDBOX_DENIAL_PATTERN.exec(line);
  if (!match) return null;
  const timestamp = match[1]!;
  const epoch = new Date(timestamp.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")).getTime() / 1000;
  return Number.isFinite(epoch) ? { timestamp, epoch, line } : null;
}

/**
 * Parse agent.log for tool denial lines.
 * Format: [YYYY-MM-DD HH:MM:SS] [PreToolUse] Permission denied: ...
 * The [Sandbox], [SandboxProxy] and [SandboxCollector] lines use the same local
 * stamp; lines written before that carry a zoned or UTC ISO stamp, still accepted.
 */
export function parseDenials(logLines: string[]): DenialEntry[] {
  const denials: DenialEntry[] = [];
  for (const line of logLines) {
    const entry = matchDenial(line);
    if (entry) denials.push(entry);
  }
  return denials;
}

/**
 * Read agent.log file for a given agent.
 * Returns the log content as an array of lines, or a placeholder message.
 */
export async function readAgentLog(agent: Agent): Promise<string[]> {
  const logPath = join(agentStorageDir(agent), "agent.log");
  try {
    const file = Bun.file(logPath);
    if (!(await file.exists())) {
      return [`No agent.log found`];
    }
    const text = await file.text();
    if (!text.trim()) {
      return [`agent.log is empty`];
    }
    return text.split("\n");
  } catch {
    return [`Failed to read agent.log`];
  }
}

/**
 * Stat the agent.log file and return its current size, or null if it does
 * not exist. Used by the DENIALS loader to skip re-parsing an unchanged
 * agent.log.
 */
export async function statAgentLogSize(agent: Agent): Promise<number | null> {
  return statAgentFileSize(agent, "agent.log");
}

/**
 * Stat a log file in the agent's storage dir (e.g. "agent.log",
 * "watchdog.log") and return its current size, or null if it does not exist.
 * Used by the tail-log pane cache layer to detect whether the file has grown
 * since the last tail read.
 */
export async function statAgentFileSize(agent: Agent, fileName: string): Promise<number | null> {
  const logPath = join(agentStorageDir(agent), fileName);
  try {
    const file = Bun.file(logPath);
    if (!(await file.exists())) return null;
    return file.size;
  } catch {
    return null;
  }
}

/** Tail-window snapshot of an agent log file (agent.log, watchdog.log, sandbox-proxy.log) */
export interface LogWindow {
  /** Lines in chronological order (newest-last). If start > 0, the partial first line is dropped. */
  lines: string[];
  /** Total file size in bytes (used for cache invalidation). */
  fileSize: number;
  /** True if the read started at byte 0 (the entire file is in `lines`). */
  atTop: boolean;
  /**
   * Whether `lines` contains a placeholder message (file missing/empty/error)
   * rather than real log content. Callers can use this to skip the cache.
   */
  isPlaceholder: boolean;
  /**
   * Set only on the "No <file> found" / "<file> is empty" placeholders: a
   * stable file state a caller may cache until the file's size changes. Read
   * errors and the "line too long" placeholder leave it unset.
   */
  fileState?: "missing" | "empty";
}

export interface ReadLogWindowOpts {
  /** Visible rows (typically displayHeight) */
  rows: number;
  /** Lines back from bottom; 0 = newest at the bottom */
  scrollOffset: number;
  /** Over-fetch factor; default 2 * rows */
  bufferRows?: number;
  /** Load from byte zero while retaining the tail-relative scroll coordinates. */
  oldest?: true;
}

/** Approximate bytes-per-line — used to size the tail read */
const BYTES_PER_LINE_ESTIMATE = 200;
/** Minimum bytes to read even for very small windows */
const MIN_TAIL_BYTES = 8192;

/**
 * Read only the tail of a log file in the agent's storage dir (e.g.
 * "agent.log", "watchdog.log") needed to display the requested window.
 * Placeholder lines name `fileName`. A failure to read the file is the
 * `Failed to read <file>` placeholder.
 *
 * The window estimates coverage for `rows + scrollOffset + bufferRows` lines
 * back from the end of the file, or starts at byte zero for `oldest`. To land
 * on a line boundary, it drops the first (potentially partial) line when the
 * read starts past byte zero.
 */
export async function readAgentFileWindow(
  agent: Agent,
  fileName: string,
  opts: ReadLogWindowOpts,
): Promise<LogWindow> {
  try {
    const file = Bun.file(join(agentStorageDir(agent), fileName));
    return await readLogTail(fileName, opts, (await file.exists()) ? file.size : null, (start, end) => file.slice(start, end).text());
  } catch {
    return { lines: [`Failed to read ${fileName}`], fileSize: 0, atTop: true, isPlaceholder: true };
  }
}

/**
 * The window {@link readAgentFileWindow} reads from the log `fileName`, given
 * the file's size as its caller found it (null when the file does not exist)
 * and `readRange`, which reads bytes [start, end) of it as UTF-8 text. The
 * local read reads by path; a paired machine's read (SPEC §20.4 "Agent
 * right-pane reads") reads through the descriptor it opened. A failure to
 * read the file throws: the remote read reports it as an error, where the
 * local pane shows the placeholder.
 */
export async function readLogTail(
  fileName: string,
  opts: ReadLogWindowOpts,
  fileSize: number | null,
  readRange: (start: number, end: number) => Promise<string>,
): Promise<LogWindow> {
  if (fileSize === null) {
    return { lines: [`No ${fileName} found`], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "missing" };
  }
  if (fileSize === 0) {
    return { lines: [`${fileName} is empty`], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "empty" };
  }

  const rows = Math.max(1, opts.rows);
  const bufferRows = opts.bufferRows ?? rows * 2;
  const desiredLines = rows + Math.max(0, opts.scrollOffset) + bufferRows;
  const desiredBytes = Math.max(MIN_TAIL_BYTES, desiredLines * BYTES_PER_LINE_ESTIMATE);
  const start = opts.oldest ? 0 : Math.max(0, fileSize - desiredBytes);
  const text = await readRange(start, fileSize);
  if (!text) {
    return { lines: [`${fileName} is empty`], fileSize, atTop: true, isPlaceholder: true };
  }

  let lines = text.split("\n");
  // If we started past BOF, the first "line" is almost certainly a partial line —
  // drop it so callers always see whole lines.
  const atTop = start === 0;
  if (!atTop && lines.length > 0) {
    lines = lines.slice(1);
  }
  if (lines.length === 0) {
    // The tail window covered exactly one partial line, which we then dropped.
    // The file is non-empty but the last line is longer than the read window —
    // surface that explicitly rather than claiming the file is empty.
    return { lines: [`${fileName} line too long to window`], fileSize, atTop, isPlaceholder: true };
  }
  return { lines, fileSize, atTop, isPlaceholder: false };
}
