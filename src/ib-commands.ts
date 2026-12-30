import { readProcessCommand, readProcessParentsAsync } from "./process-table";
import { waitForIO, type FileBodyOptions } from "./peers/send-frame";
import { fullyQualifiedAgentId } from "./tui/row-keys";
import { initializeMachineName } from "./machine-name";
import { getRepoId, readRepoId } from "./repo-id";
import { ackOwner, coordinatorAckOwner, type AckCaller } from "./ack-ownership";
import { agentReviewBase, hasSharedCheckoutManager, isSharedCheckoutCoordinator, sharedCheckoutHead } from "./agent-review-base";
import { canonicalRepoPath, sameRepoPath } from "./repo-identity";
export { getRepoId } from "./repo-id";
import * as runtimeNames from "./runtime-names";
import { worktreeHookPaths, worktreeHookPreamble, waitForWorktreeHooks } from "./worktree-hooks";
/**
 * Async wrappers for ib mutation commands.
 * Git operations target the agent's repo via `git -C <repoPath>` rather than
 * relying on process-wide cwd; a handful of subprocess calls set `cwd` explicitly.
 * All commands are implemented natively — no ib CLI dependency.
 */

import { join, dirname, resolve, basename, isAbsolute } from "path";
import { tmpdir } from "os";
import {
  readdir,
  chmod,
  rm,
  mkdir,
  mkdtemp,
  rename,
  stat,
  cp,
  lstat,
  readlink,
  symlink,
  open,
  type FileHandle,
} from "fs/promises";
import { constants, existsSync, mkdirSync, realpathSync, writeFileSync } from "fs";
import { formatLogTimestamp } from "./log-timestamp";
import { userHome } from "./home";
import type { Agent, AgentAck, AgentMeta, SpawnedBy, AgentOperationKind } from "./agents";
import {
  currentAck,
  writeAgentState,
  isRecentlyCreated,
  isPidAliveCtx,
  isPidIdentityCurrentCtx,
  terminateProcess,
  readAgentState,
  readAgentMeta,
  readAgentTransient,
  acquireAgentLifecycleLock,
  killPidCtx,
  processStartEpochSecondsCtx,
  isCompacting,
  isRateLimited,
  isApiError,
  isApiTerms,
  isApiSafeguard,
  updateAgentTransient,
  claimAgentOperation,
  clearAgentOperation,
  TRANSIENT_FRESH_MS,
  readAllAgents,
  readAgentsOfRepos,
  detectAgentStates,
  mutateAgentMeta,
  agentWorktreePath,
} from "./agents";
import {
  enqueueOutbox,
  readOutbox,
  rewriteOutboxRemoving,
  acquireOutboxLock,
  releaseOutboxLock,
  agentOutboxDir,
  registeredQueueRepo,
  queueDirForKey,
  type OutboxMessage,
  type OutboxLock,
  type WatchdogNotice,
  type AutopromptNotice,
} from "./outbox";
import { getAgentContextRemaining } from "./autoprompt-context";
import { agentAutopromptConfig, renderAutoprompt } from "./autoprompt-core";
import { hasReadyCodexComposer } from "./autoprompt-pane";
import { CodexShellCompletionReader, isCodexShellWakeupIdle, type CodexShellWakeup } from "./codex-shell-wakeup";
import { hasReadyAgyAutopromptComposer } from "./agy-context";
import { stageMessageAttachments, type StagedMessage } from "./message-attachments";
import {
  logAgent,
  logSpawn,
  removeAgentQuestions,
  killAgentProcess,
  teardownAgent,
  scanAndKillOrphans,
  getDescendantsRecursive,
  resolveGitRoot,
  archiveAgent,
  removeArchivedAgentDirectory,
  captureTmuxOutputToFile,
  isRunningAsAgent,
  prepareAgentRetirement,
  resolveRetainedHeadRef,
  cleanupPreparedRetirement,
  findRetiredAgentArchives,
  isSafeRetirementRelativePath,
  type RetiredAgentArchive,
} from "./agent-lifecycle";
import { recordResumedTranscript } from "./agent-transcript";
import { readConfig } from "./config";
import { pushFailureEntry, pushRetryHint } from "./push-failure";
import { withRepoSync } from "./repo-sync";
import { configuredMergeBase, DEFAULT_MERGE_BASE, firstLocalBranch, mergeBaseCandidates, repoMergeBase } from "./merge-base";
import { captureTmuxOutputResult, listTmuxSessions, probeTmuxPane, probeTmuxSession, tmuxRawPasteFlags } from "./tmux-poller";
import { agyQuotaScreen, claudeLoginCodePrompt, codexFolderTrustSelection } from "./parse-state";
import { logToWatchLog, logWarning } from "./watch-log";
import { SpawnContext, InjectionContext } from "./types";
import type { SpawnFn } from "./types";
import { batchGitEnv } from "./git-batch-env";
import { isValidModel, isValidEffort, isValidTmuxSession, isValidSessionId, isValidShellPath, isValidAgentId, sanitizeTmuxInput, shellQuote, tmuxSessionTarget } from "./validation";
import { getTmuxWidthForAgent } from "./tui/widths";
import {
  IB_COORDINATOR_SESSION, buildPerRepoCoordinatorSettings, hasMandatoryCoordinatorDenies, checkCoordinatorExists, getCoordinatorAgentId,
  getCoordinatorHome, classifyClaudeStartupPrompt, isCoordinatorReadyForAutoprompt,
  getActiveSystemCoordinatorModel, getActiveSystemCoordinatorSessionId, isSystemCoordinatorDeliveryPaneLive, systemCoordinatorDeliveryTarget,
  getSystemClaudeCommandTarget, isClearedSystemCommandTarget, recordClearedSystemCommandTarget, sendBoundSystemClaudeInput,
  sendSystemCodexDraft, hasSystemCodexLaunchRecord, type SystemCoordinatorDeliveryTarget,
} from "./coordinator";
import { loadAgentType, agentTypeExists, metaCanSpawnChildren } from "./agent-types";
import type { AgentType } from "./agent-types";
import { unionToolsIgnoringPaths } from "./tools-ignoring-paths";
import { isCoordinatorType, REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "./coordinator-type-names";
import type { DenialSubject } from "./denial-groups";
import { isCodexBackedCli, metadataCliOrClaude, parseModel, mapEffortForCodex, type AgentCli } from "./agent-cli";
import { resolveLmStudioModel, detectLmStudioContextWindow } from "./lmstudio";
import { claudeProjectDirFor, claudeScratchpadDirFor, agyStateDirFor } from "./hooks/paths-table";
import { CODEX_PREFLIGHT_DIR_ENV } from "./hooks/agent-context";
import {
  buildHooksBlock,
  buildStatusLine,
  COORDINATOR_INTERCEPT_MATCHER,
  REGULAR_AGENT_DEFAULT_ALLOW,
  REGULAR_AGENT_DEFAULT_DENY,
  REGULAR_AGENT_INTERCEPT_MATCHER,
  resolveUserStatusLine,
} from "./settings-builder";
import { listRepos, readRegistryStrict, repoDisplayName, type RepoEntry } from "./registry";
import { ancestorPids, isRegisteredAgentWorktree, isSharedCodexCoordinator, resolveNoWorktreeCaller, type CallerLookupOptions, type NoWorktreeCaller } from "./no-worktree-caller";
import { readBoundedRegularFile } from "./pinned-directory";
import {
  REPO_CODEX_PANE_FORMAT,
  bindRepoCodexPaneMeta,
  bindRepoCodexLaunchScript,
  mutateRepoCodexLaunchMeta,
  parseRepoCodexPane,
  parseRepoCodexStartup,
  readRepoCodexStartup,
  repoCodexLaunchCommand,
  runRepoCodexPaneCommand,
  startRepoCodexConversation,
  type RepoCodexPane,
} from "./repo-codex-startup";
import {
  type Team,
  normalizeTeamName,
  isValidTeamName,
  isReservedTeamName,
  getTeam,
  listTeams,
  createTeam,
  deleteTeam,
  addMember,
  removeMember,
  pruneDeadMembers,
} from "./teams";
import {
  appendChannelMessage,
  appendChannelSystemMessage,
  appendTeamLog,
  deleteChannelFiles,
} from "./team-channel";
import { timed } from "./perf";
import { WATCHDOG_SENTINEL } from "./watchdog";
import { childNoticeOf, mergeChildNotices, recordDelivered, reviewChildNotices, type ReadyChildNotice } from "./child-notices";
import { getIbBuildIdentity } from "./ib-version";
import { readLiveWatchdogOwner, readWatchdogRuntime, setWatchdogLaunch } from "./watchdog-ownership";
import { resolveAgentCodexPathGrants } from "./codex-paths";
import {
  anchorRelativePaths,
  findRelativeEscapes,
  generateProfile,
  newSandboxTag,
  SEAL_HELPER_RESULT_PREFIX,
  SEAL_HELPER_RESULT_ROOT,
  canonicalizePathsConfig,
  canonicalizeSandboxPath,
  mergeGrants,
  resolvePathsConfig,
  resolveSandboxConfig,
  resolveTmuxSocketDir,
  sandboxProfileParameterValues,
  type PathsConfig,
  type PolicyGrants,
  type SandboxConfig,
  type SandboxConfigInput,
  type SandboxProfileParams,
} from "./sandbox";
// resolveTmuxSocketDir moved to ./sandbox (so hooks can import it without the
// heavy ib-commands module); re-exported here so existing callers/tests that
// import it from ib-commands keep working.
export { resolveTmuxSocketDir };
import {
  allocateSandboxProxyPort,
  assertSandboxProxyPortAvailable,
  stopSandboxProxyProcess,
} from "./sandbox-proxy";
import {
  type SandboxCommandRunner,
  resolveSandboxExecPath,
  sandboxExecShellPrefix,
  lintSandboxProfile,
  sandboxProxyScriptPreamble,
} from "./sandbox-launch";
import type { CodexGitRoots } from "./codex-config";
import { sandboxDenialScriptPreamble, sandboxDenialExecPrefix } from "./sandbox-log-launch";
import { removeSandboxProfile, sandboxProfilePath } from "./sandbox-log-paths";
import { isSandboxedProcess } from "./sandbox-detect";
import {
  writeSealRecordDirect,
  readSealRecordStrict,
  deleteSealRecord,
  deleteSealRecordChecked,
  canonicalSealJson,
  verifyMetaAgainstSealRecord,
  verifyMetaAgainstSealStrict,
  computeSealInputs,
  computeSealRecord,
  sealPath,
  sealCapabilityPath,
  newSealCapability,
  type SealCapabilityAction,
  type SealRecord,
  type SealVerification,
} from "./agent-seal";

export interface IbCommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The watchdog notice was skipped because its recipient is on a quota screen. */
  quotaSuppressed?: boolean;
  /** Teardown diagnostics also included in stderr for command-line callers. */
  cleanupWarnings?: string;
  /**
   * Set by `mergeAgent` when the merge landed and its automatic push
   * (`merge.pushAfterMerge`, SPEC.md §3.4) failed: one `<remote>: <git error>`
   * entry per remote that refused it, later lines indented two spaces
   * (src/push-failure.ts). The command output includes the push's status
   * lines and a warning; this is for callers that show the failure as an alert.
   */
  pushFailure?: string;
}

/**
 * `@`-prefixed sentinels whose displayed `[sent by ...]:` label drops the `@`.
 * These senders are still routed/detected by their `@<name>` form (so the
 * sentinel allow-list in sendMessage still recognises them as non-agent IDs
 * and omits the literal "agent " word), but the recipient-visible prefix
 * renders as `[sent by <name>]` rather than `[sent by @<name>]`. The intent
 * is to avoid the `@` namespace shared with routable coordinator addressing
 * (`@system`, `@<repo-name>`) for sentinels that can never be a `ib send`
 * target — `@watchdog` is the canonical example.
 */
export const BARE_RENDERED_SENTINELS: ReadonlySet<string> = new Set(["@watchdog"]);

/**
 * Shared syntactic + reservation validator for a user-supplied agent NAME.
 * Used for both new-agent custom ids and `ib nickname` aliases so the two share
 * one definition of "valid". Returns an error string when the name is invalid,
 * or `null` when it passes. Does NOT check id/nickname collisions against other
 * agents — those are global readAllAgents() scans the callers run separately.
 *
 * The repo list is a parameter because the repo-collision check needs it;
 * new-agent already has `repos` in scope, and renameAgent must `await
 * listRepos()` and pass it in.
 *
 * Checks (mirrors the original inline new-agent checks):
 *   - allowlist `/^[a-zA-Z0-9_\-]+$/` (bars `@`, `.`, spaces, etc.)
 *   - reserved `coordinator` / `system` (used for coordinator addressing)
 *   - collision against any registered repo's display name OR basename. NOTE:
 *     `repoDisplayName(r)` is the repo's own nickname-or-name (a pre-existing,
 *     DISTINCT concept from an agent's meta.nickname); agent names must not
 *     collide with either form.
 */
export function validateAgentName(name: string, repos: RepoEntry[]): string | null {
  if (!/^[a-zA-Z0-9_\-]+$/.test(name)) {
    return "agent name may only contain letters, digits, hyphens, and underscores";
  }
  if (name === "coordinator") {
    return '"coordinator" is a reserved name (used for system coordinator addressing)';
  }
  if (name === "system") {
    return '"system" is a reserved name (used for system coordinator addressing)';
  }
  const collision = repos.find((r) => repoDisplayName(r) === name || r.name === name);
  if (collision) {
    return `agent name "${name}" collides with registered repo name`;
  }
  return null;
}


/**
 * Write meta.json atomically (write .tmp + rename). Mirrors the pattern in
 * writeAgentState() — used during newAgent() to publish the initial meta.json
 * before slow steps (worktree-add) so the dashboard does not flag the in-progress
 * agent dir as orphaned.
 */
export async function writeMetaJsonAtomic(agentDir: string, meta: Record<string, unknown>): Promise<void> {
  const metaPath = join(agentDir, "meta.json");
  const tmpPath = metaPath + ".tmp";
  await Bun.write(tmpPath, JSON.stringify(meta, null, 2) + "\n");
  await rename(tmpPath, metaPath);
}

/** Human-readable verb for an op kind, used in the guard refusal message. */
function humanizeOpKind(kind: AgentOperationKind): string {
  switch (kind) {
    case "merge_check":
      return "merge-checking";
    case "merging":
      return "merging";
    case "restarting":
      return "restarting";
  }
}

/**
 * Result of acquiring the long-running-op guard. On refusal, `stderr` carries
 * a user-facing "Agent is currently …" message that the dashboard surfaces.
 */
type AcquireOpResult = { ok: true } | { ok: false; stderr: string };

/**
 * Shared preflight for the three slow agent ops (merge-check, merge, restart).
 * Reads the durable, cross-process op marker from meta.transient.json:
 *  - if an op is in flight AND its holder process is alive AND it has not run
 *    past OP_STUCK_TIMEOUT_MS → refuse.
 *  - otherwise (no op, the holder has died → crash reclaim, or the op is older
 *    than the stuck timeout → age reclaim) → take the marker for `kind` and
 *    proceed.
 *
 * The age-reclaim branch keeps this consistent with detectAgentStates, which
 * paints `op_stuck` on `holderDead || tooOld`. Without it, a crash followed by
 * OS PID-reuse (the dead holder's pid now belongs to an unrelated live process)
 * would make this guard refuse retries forever while the dashboard shows
 * op_stuck — the two would disagree about the same marker.
 *
 * The marker is cleared in the op's `finally`; a crash mid-op leaves it behind
 * so the next acquire reclaims it (dead-holder or too-old) and detectAgentStates
 * can paint `op_stuck`. Uses the injectable isPidAliveCtx/nowMsCtx so tests can
 * stub liveness and time.
 *
 * Retire, nuke, pause and reassign are recovery paths for a wedged merge.
 * Pause uses the watchdog handoff lock to exclude an active restart.
 */
async function acquireAgentOperation(
  agentDir: string,
  kind: AgentOperationKind,
  lockBase?: string,
): Promise<AcquireOpResult> {
  const claim = await claimAgentOperation(agentDir, kind, lockBase);
  if (!claim.ok) {
    if (claim.reason === "unverified-operation") {
      return { ok: false, stderr: "Agent has an operation marker the watchdog cannot verify. Retry later or check from an operator terminal." };
    }
    if (claim.reason === "missing") {
      return {
        ok: false,
        stderr: `Agent directory not found: ${agentDir}`,
      };
    }
    if (claim.operation) {
      return {
        ok: false,
        stderr:
          `Agent is currently ${humanizeOpKind(claim.operation.kind)} ` +
          `(pid ${claim.operation.pid}) — try again when it finishes`,
      };
    }
    return {
      ok: false,
      stderr: "Agent lifecycle state is busy — try again",
    };
  }
  return { ok: true };
}

/** Spawn context for kill/pause operations */
export const killPauseSpawnCtx = new SpawnContext();

/** Override the kill/pause spawn runner (for testing) */
export function setKillPauseSpawnRunner(runner: SpawnFn): void {
  killPauseSpawnCtx.set(runner);
}

/** Reset the kill/pause spawn runner */
export function resetKillPauseSpawnRunner(): void {
  killPauseSpawnCtx.reset();
}

// ===========================================================================
// Teardown leave-notices (§16.4.2 / §16.5). These are owned by THIS layer (the
// command layer has `listRepos()`); `agent-lifecycle.ts` only performs the
// membership write and threads the pruned `(team, id)` pairs up. There are TWO
// notice shapes, chosen by WHICH COMMAND drove the departure (not a runtime
// flag):
//   - PER-AGENT  (ib retire, ib merge): `left the team`, `fromAgent` = departed id.
//   - COALESCED  (any ib nuke): one `N member(s) left @team` per team, system
//                sender — avoids an O(N²) notice storm on bulk teardown.
// Both snapshot the SURVIVING members from the POST-prune roster (the departed
// ids are already absent) and are BEST-EFFORT — a delivery failure can never
// throw out of the driving command. An empty survivor set sends nothing
// (empty-survivor carve-out, §16.5).
// ===========================================================================

/**
 * PER-AGENT leave notice (§16.4.2) for `ib retire` / `ib merge`. For each pruned
 * `(team, departedId)` pair, snapshot the team's SURVIVING members (post-prune
 * via `getTeam`, so the departed id is already gone), resolve each to an Agent,
 * and send `left the team` with `fromAgent` stamped EXPLICITLY to the departed
 * id (§16.5 — never cwd-auto-detected; the departed worktree is gone). A team
 * with no survivors sends nothing. Best-effort: all failures are swallowed.
 */
async function emitPerAgentLeaveNotice(
  prunedTeams: Array<{ team: string; id: string }>,
  repos: RepoEntry[],
): Promise<void> {
  if (prunedTeams.length === 0) return;
  try {
    const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
    const byId = new Map(agents.map((a) => [a.id, a]));
    for (const { team: teamName, id: departedId } of prunedTeams) {
      // Audit the departure in the team's <team>.log (§17.4). Best-effort.
      await appendTeamLog(teamName, `agent ${departedId} left (retire/merge)`).catch(() => {});
      // Mirror the leave into the team's channel.jsonl as a SYSTEM record so
      // the chat box renders it inline with chat, dimmed (§17.4 design update).
      // Additive to the audit log above — both paths fire on every departure.
      await appendChannelSystemMessage(teamName, departedId, "left the team").catch(() => {});
      // Post-prune survivors (departed id already removed from teams.json).
      const team = await getTeam(teamName);
      if (!team) continue;
      for (const memberId of team.members) {
        const member = byId.get(memberId);
        if (!member) continue;
        await sendMessage(member, "left the team", { fromAgent: departedId, team: teamName }).catch(() => {});
      }
    }
  } catch {
    // Best-effort — a notice failure must never fail the driving command (§16.5).
  }
}

/**
 * COALESCED leave notice (§16.4.2) for ANY `ib nuke` (single or bulk — they all
 * route through `nukeAgentList`). Groups the accumulated pruned `(team, id)`
 * pairs by team; for each affected team, snapshots its SURVIVING members
 * (post-prune via `getTeam`) and sends exactly ONE `N member(s) left @team`
 * notice to those survivors, stamped as a SYSTEM send (`fromAgent: "@system"`),
 * not any one departed id. This collapses an N-departure storm into one notice
 * per team. A team with no survivors sends nothing (empty-survivor carve-out,
 * §16.5). Best-effort: all failures are swallowed.
 */
async function emitCoalescedLeaveNotice(
  prunedTeams: Array<{ team: string; id: string }>,
  repos: RepoEntry[],
): Promise<void> {
  if (prunedTeams.length === 0) return;
  try {
    // Count departures per team (insertion-ordered so notices are deterministic).
    const departuresByTeam = new Map<string, number>();
    for (const { team: teamName } of prunedTeams) {
      departuresByTeam.set(teamName, (departuresByTeam.get(teamName) ?? 0) + 1);
    }

    const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
    const byId = new Map(agents.map((a) => [a.id, a]));

    for (const [teamName, count] of departuresByTeam) {
      // Audit the coalesced departure in the team's <team>.log (§17.4). Logged
      // for every affected team, BEFORE the empty-survivor carve-out below, so a
      // nuke that empties a team still records the event. Best-effort.
      await appendTeamLog(teamName, `${count} member${count === 1 ? "" : "s"} left (nuke)`).catch(() => {});
      // Mirror the coalesced departure into the channel.jsonl as a SYSTEM
      // record so the chat box renders it dimmed (§17.4). DROP the `@<team>`
      // suffix here — the channel pane already shows which team the user is
      // looking at, so repeating it is redundant; the audit-log line keeps the
      // suffix because that log is consumed cross-team.
      await appendChannelSystemMessage(
        teamName,
        "@system",
        `${count} member${count === 1 ? "" : "s"} left`,
      ).catch(() => {});
      // Post-prune survivors (all this op's departures already removed).
      const team = await getTeam(teamName);
      if (!team || team.members.length === 0) continue; // empty-survivor carve-out
      const body = `${count} member${count === 1 ? "" : "s"} left @${teamName}`;
      for (const memberId of team.members) {
        const member = byId.get(memberId);
        if (!member) continue;
        await sendMessage(member, body, { fromAgent: "@system", team: teamName }).catch(() => {});
      }
    }
  } catch {
    // Best-effort — a notice failure must never fail the driving nuke (§16.5).
  }
}

/**
 * Native retire implementation — backs `ib retire <id> --force`.
 *
 * Sequence (mirrors do_kill in ib bash):
 * 1. Verify agent exists (directory or tmux session)
 * 2. Prepare a rehirable Git/filesystem snapshot (when the agent dir exists)
 * 3. Remove questions from user-questions.json
 * 4. teardownAgent() — log, capture tmux, kill claude, kill tmux, copy settings,
 *    remove worktree, delete branch, archive, remove dir
 * 5. scanAndKillOrphans()
 */
export async function retireAgent(
  agent: Agent,
  /** `onArchiveKey` hears the key of the archive this retirement makes, once it is chosen (a move restores from exactly it). */
  opts: { onArchiveKey?: (archiveKey: string) => void } = {},
): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const tmuxSession = agent.meta.tmux_session;

  // Check if agent exists (directory or tmux session)
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  let sessionExists = false;
  if (tmuxSession) {
    try {
      const proc = killPauseSpawnCtx.runner(
        ["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)],
        { stdout: "pipe", stderr: "pipe" }
      );
      await new Response(proc.stderr).text(); // drain
      sessionExists = (await proc.exited) === 0;
    } catch { /* ignore */ }
  }

  if (!dirExists && !sessionExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  if (!isValidTmuxSession(tmuxSession)) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Invalid tmux session name: ${tmuxSession}`,
    };
  }

  let preparedRetirement:
    Awaited<ReturnType<typeof prepareAgentRetirement>> | undefined;
  if (dirExists) {
    try {
      preparedRetirement = await prepareAgentRetirement(
        agent.repoPath,
        agent.id,
        agentDir,
        agent.meta.worktree,
      );
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Could not prepare retirement: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    opts.onArchiveKey?.(preparedRetirement.archiveKey);
  }

  // Remove questions
  await removeAgentQuestions(agent.repoPath, agent.id);

  // Teardown (log, capture, kill process, kill tmux, worktree, branch, archive,
  // remove). The teardown prunes this agent from every team and returns the
  // pruned (team, id) pairs so we can fan out the leave notice (§16.5).
  let teardown: Awaited<ReturnType<typeof teardownAgent>>;
  try {
    teardown = await teardownAgent(agent.repoPath, agent.id, agentDir, {
      tmux_session: tmuxSession,
      claude_pid: agent.meta.claude_pid,
      sandbox_proxy_pid: agent.meta.sandbox_proxy_pid,
    }, "Agent retired", preparedRetirement, async () => {
      await deleteAgentSealChecked(
        agent.repoPath,
        agent.id,
        agentDir,
        resolveSandboxConfig({ sandbox: agent.meta.sandbox }).enabled
          ? agent.meta as unknown as Record<string, unknown>
          : undefined,
      );
      removeSandboxProfile(agentDir);
    });
  } catch (err) {
    if (preparedRetirement) {
      await cleanupPreparedRetirement(agent.repoPath, preparedRetirement);
    }
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Retirement teardown failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!teardown.ok) {
    // If teardown failed before consuming the prepared payload, discard its
    // hidden ref so a failed retirement does not leak recovery state.
    if (preparedRetirement) {
      const payloadStillExists = await lstat(preparedRetirement.payloadDir)
        .then(() => true)
        .catch(() => false);
      if (payloadStillExists) {
        await cleanupPreparedRetirement(agent.repoPath, preparedRetirement);
      }
    }
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: [`Could not retire agent '${agent.id}'`, ...teardown.warnings].join("\n"),
    };
  }
  const { prunedTeams } = teardown;
  const warnings = [...teardown.warnings];

  // Teardown has committed. An unavailable process table is a cleanup
  // warning and must not prevent the departure notices or success result.
  await scanAfterTeardown(warnings, "retirement");

  // retire = single-agent departure → per-agent leave notice to surviving
  // teammates, `fromAgent` = the departed id (§16.5). Best-effort.
  await emitPerAgentLeaveNotice(prunedTeams, await listRepos());

  logToWatchLog(
    `[retire] agent=${agent.repoName ? `${agent.repoName}/` : ""}${agent.id} ` +
    `tmux=${tmuxSession || "<none>"} pid=${agent.meta.claude_pid || "<none>"}`
  );

  return { ok: true, exitCode: 0, stdout: `Closed agent: ${agent.id}`, stderr: warnings.join("\n") };
}

async function scanAfterTeardown(warnings: string[], operation: string): Promise<void> {
  try { await scanAndKillOrphans(); }
  catch (err) {
    warnings.push(`Warning: could not scan for orphaned processes after ${operation}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Spawn context for git/tmux operations performed while reconstructing an agent. */
export const rehireSpawnCtx = new SpawnContext();

export function setRehireSpawnRunner(runner: SpawnFn): void {
  rehireSpawnCtx.set(runner);
}

export function resetRehireSpawnRunner(): void {
  rehireSpawnCtx.reset();
}

async function copyRehiredEntry(
  source: string,
  destination: string,
  allowedRoot: string,
): Promise<void> {
  const sourceStat = await lstat(source);
  await mkdir(dirname(destination), { recursive: true });
  if (sourceStat.isSymbolicLink()) {
    const target = await readlink(source);
    const resolvedTarget = resolve(dirname(destination), target);
    if (
      (resolvedTarget !== allowedRoot &&
        !resolvedTarget.startsWith(allowedRoot + "/"))
    ) {
      throw new Error(`archived symlink escapes worktree: ${source}`);
    }
    await symlink(target, destination);
    return;
  }
  if (!sourceStat.isFile()) {
    throw new Error(`unsupported archived file type: ${source}`);
  }
  await cp(source, destination, {
    dereference: false,
    preserveTimestamps: true,
  });
}

async function copyIfPresent(source: string, destination: string): Promise<boolean> {
  if (!(await Bun.file(source).exists().catch(() => false))) return false;
  if (!(await lstat(source)).isFile()) {
    throw new Error(`archived runtime file is not a regular file: ${source}`);
  }
  await cp(source, destination, {
    preserveTimestamps: true,
  });
  return true;
}

async function writeExitCheckScript(exitScript: string): Promise<void> {
  const exitCheckContent = `#!/bin/bash
echo ""
echo "═══════════════════════════════════════════════════════════"
echo "  Agent session ended - checking for uncommitted work..."
echo "═══════════════════════════════════════════════════════════"

# Check for uncommitted changes
if [[ -n $(git status --porcelain 2>/dev/null) ]]; then
    echo ""
    echo "⚠️  UNCOMMITTED CHANGES DETECTED"
    echo ""
    git status --short
    echo ""
    read -p "Commit these changes? [y/N] " commit_confirm
    if [[ "$commit_confirm" == [yY] || "$commit_confirm" == [yY][eE][sS] ]]; then
        read -p "Commit message: " commit_msg
        if [[ -n "$commit_msg" ]]; then
            git add -A && git commit -m "$commit_msg"
        else
            echo "No message provided, skipping commit."
        fi
    fi
fi

# Check for unpushed commits (only if remote exists)
if git remote | grep -q .; then
    local_commits=$(git log @{u}..HEAD --oneline 2>/dev/null | wc -l | tr -d ' ')
    if [[ "$local_commits" -gt 0 ]]; then
        echo ""
        echo "⚠️  UNPUSHED COMMITS: $local_commits commit(s) not pushed to remote"
        echo ""
        git log @{u}..HEAD --oneline
        echo ""
        read -p "Push to remote? [y/N] " push_confirm
        if [[ "$push_confirm" == [yY] || "$push_confirm" == [yY][eE][sS] ]]; then
            git push
        fi
    fi
fi

echo ""
echo "Agent session complete. Branch: $(git branch --show-current)"
echo "To merge this work, run in the repo: ib merge $(basename "$(dirname "$0")")"
echo ""
`;
  await Bun.write(exitScript, exitCheckContent);
  await chmod(exitScript, 0o755);
}

function selectRetirementArchive(
  allMatches: RetiredAgentArchive[],
): { archive?: RetiredAgentArchive; error?: string } {
  const recoverable = allMatches.filter((match) => match.manifest !== null);
  if (recoverable.length === 0) {
    return {
      error: allMatches.length > 0
        ? "Matching archive is not rehirable (no supported retirement manifest)"
        : "Retired agent not found",
    };
  }
  const repoPaths = new Set(recoverable.map((match) => canonicalRepoPath(match.repoPath)));
  if (repoPaths.size > 1) {
    return {
      error:
        `Retired agent id is ambiguous across repositories: ` +
        [...repoPaths].sort().join(", "),
    };
  }
  recoverable.sort((a, b) => b.archiveKey.localeCompare(a.archiveKey));
  return { archive: recoverable[0] };
}

/**
 * Reconstruct a retired or merged agent from its immutable archive and
 * resume the original session.
 *
 * `opts.repoPath` limits the archive search to that one repository. The
 * watchdog lifecycle broker sets it: a sandboxed agent rehires only in its own
 * repo.
 */
export async function rehireAgent(
  agentId: string,
  /**
   * `archiveKey` names the exact archive to rehire from, rather than the
   * newest: a move (src/peers/move-agent.ts) rehires the archive it just
   * placed, or the one its retirement just made, and no other. `resume`
   * false reconstructs and seals the agent without starting it (a move of
   * an agent that was paused keeps it paused); the result is then ok, with
   * `Reconstructed paused agent '<id>' from <key>`.
   */
  opts: { repoPath?: string; archiveKey?: string; resume?: boolean } = {},
): Promise<IbCommandResult> {
  if (!isValidAgentId(agentId)) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Invalid agent id: ${agentId}`,
    };
  }

  const repos = await listRepos();
  const repoInputs = repos.map((repo) => ({
    path: repo.path,
    name: repoDisplayName(repo),
  }));
  if (opts.repoPath && !repos.some((r) => sameRepoPath(r.path, opts.repoPath))) {
    repoInputs.push({ path: opts.repoPath, name: basename(opts.repoPath) });
  }
  const { agents: activeAgents } = await readAllAgents(repoInputs, false);
  const activeId = activeAgents.find((agent) => agent.id === agentId && (!opts.repoPath || sameRepoPath(agent.repoPath, opts.repoPath)));
  if (activeId) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Agent '${agentId}' is already active`,
    };
  }
  const idNicknameCollision = activeAgents.find(
    (agent) => agent.meta.nickname === agentId,
  );
  if (idNicknameCollision) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr:
        `Agent id '${agentId}' collides with active nickname on ` +
        `'${idNicknameCollision.id}'`,
    };
  }

  const archiveMatches: RetiredAgentArchive[] = [];
  const archiveRepoPaths = opts.repoPath ? [opts.repoPath] : repos.map((repo) => repo.path);
  for (const archiveRepoPath of archiveRepoPaths) {
    archiveMatches.push(...await findRetiredAgentArchives(archiveRepoPath, agentId));
  }
  const selected = selectRetirementArchive(opts.archiveKey === undefined
    ? archiveMatches : archiveMatches.filter((archive) => archive.archiveKey === opts.archiveKey));
  if (!selected.archive) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: selected.error ?? "Retired agent not found",
    };
  }

  const archived = selected.archive;
  const manifest = archived.manifest!;
  if (archived.meta.agentType === REPO_COORDINATOR_TYPE && (await checkCoordinatorExists(archived.repoPath)).exists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "This repository already has a repo coordinator" };
  }
  if (archived.meta.worktree === false || manifest.worktree === false) {
    const archivedModel = archived.meta.model && archived.meta.model !== "null"
      ? archived.meta.model
      : "";
    let archivedCli: ReturnType<typeof parseModel>["cli"] = "claude";
    if (archivedModel) {
      try {
        archivedCli = parseModel(archivedModel).cli;
      } catch (err) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (!supportsSharedCheckout(archivedCli, archived.meta.agentType)) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Cannot rehire worktree:false ${archivedCli} agent: only Claude supports --no-worktree`,
      };
    }
  }
  const warnings: string[] = [];
  const archivedNickname = archived.meta.nickname;
  const archivedNicknameCollision =
    archivedNickname
      ? activeAgents.find(
        (agent) =>
          agent.id === archivedNickname ||
          agent.meta.nickname === archivedNickname,
      )
      : undefined;
  if (archivedNicknameCollision) {
    warnings.push(
      `Nickname '${archivedNickname}' is already used by ` +
      `'${archivedNicknameCollision.id}'; restored agent has no nickname`,
    );
  }
  const repoPath = archived.repoPath;
  const agentsDir = runtimeNames.agentsDir(repoPath);
  const agentDir = join(agentsDir, agentId);
  const worktreePath = join(agentDir, "repo");
  const branchName = `agent/${agentId}`;
  const expectedTmuxSession = runtimeNames.tmuxSessionName(await getRepoId(repoPath), agentId);

  if (archived.meta.tmux_session !== expectedTmuxSession) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr:
        `Archived tmux session does not match this repository: ` +
        `${archived.meta.tmux_session} (expected ${expectedTmuxSession})`,
    };
  }

  const existingDir = await lstat(agentDir).then(() => true).catch(() => false);
  if (existingDir) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Agent directory already exists: ${agentDir}`,
    };
  }

  const liveTmux = await rehireSpawnCtx.run([
    "tmux", "has-session", "-t", tmuxSessionTarget(expectedTmuxSession),
  ]);
  if (liveTmux.exitCode === 0) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Agent '${agentId}' still has a live tmux session`,
    };
  }

  let retainedRef: string | null = null;
  if (manifest.worktree) {
    const prune = await rehireSpawnCtx.run([
      "git", "-C", repoPath, "worktree", "prune",
    ]);
    if (prune.exitCode !== 0) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: prune.stderr || "Could not prune stale worktree metadata",
      };
    }

    const branch = await rehireSpawnCtx.run([
      "git", "-C", repoPath, "branch", "--list", branchName,
    ]);
    if (branch.exitCode !== 0) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: branch.stderr || `Could not inspect branch ${branchName}`,
      };
    }
    if (branch.stdout.trim()) {
      const worktrees = await rehireSpawnCtx.run([
        "git", "-C", repoPath, "worktree", "list", "--porcelain",
      ]);
      const branchNeedle = `branch refs/heads/${branchName}`;
      const branchIsCheckedOut =
        worktrees.exitCode !== 0 ||
        worktrees.stdout.includes(branchNeedle + "\n") ||
        worktrees.stdout.endsWith(branchNeedle);
      const existingHead = await rehireSpawnCtx.run([
        "git", "-C", repoPath, "rev-parse", branchName,
      ]);
      if (
        branchIsCheckedOut ||
        existingHead.exitCode !== 0 ||
        existingHead.stdout.trim() !== manifest.gitHead
      ) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Branch already exists: ${branchName}`,
        };
      }
      const deleted = await rehireSpawnCtx.run([
        "git", "-C", repoPath, "branch", "-D", branchName,
      ]);
      if (deleted.exitCode !== 0) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr:
            deleted.stderr ||
            `Could not remove stale retired branch: ${branchName}`,
        };
      }
    }

    try {
      const retainedHead = await resolveRetainedHeadRef(repoPath, manifest.archiveKey, rehireSpawnCtx);
      if (retainedHead.gitHead !== manifest.gitHead) {
        throw new Error(`Retained HEAD is corrupt: ${retainedHead.ref}`);
      }
      retainedRef = retainedHead.ref;
    } catch (error) {
      return { ok: false, exitCode: 1, stdout: "", stderr: String(error) };
    }
  }

  let restoredMeta: AgentMeta | undefined;
  let agentDirCreated = false;
  let worktreeAttempted = false;
  let worktreeCreated = false;
  let reservedQueue: string | undefined;
  const rollback = async () => {
    if (worktreeAttempted) {
      if (worktreeCreated) {
        await rehireSpawnCtx.run([
          "git", "-C", repoPath, "worktree", "remove", worktreePath, "--force",
        ]).catch(() => {});
      }
      await rehireSpawnCtx.run([
        "git", "-C", repoPath, "branch", "-D", branchName,
      ]).catch(() => {});
    }
    if (agentDirCreated) await rm(agentDir, { recursive: true, force: true }).catch(() => {});
    if (reservedQueue) {
      await rm(reservedQueue, { recursive: true, force: true }).catch(err => {
        warnings.push(`Warning: could not remove reserved queue directory ${reservedQueue}: ${err}`);
      });
    }
  };

  try {
    await mkdir(agentsDir, { recursive: true });
    await mkdir(agentDir);
    agentDirCreated = true;

    // The restored agent can receive messages as soon as its meta is visible.
    // Reserve the stored key before publishing it, including when resume fails.
    const queueKey = archived.meta.queue_key;
    if (queueKey !== undefined) {
      const queueDir = agentOutboxDir({ id: agentId, meta: archived.meta });
      await mkdir(dirname(queueDir), { recursive: true });
      try {
        await mkdir(queueDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        throw new Error(
          `Archived queue key '${queueKey}' is already reserved at ${queueDir}. ` +
          "Check 'ib list' for a live owner first. Move the directory aside and retry only after verifying " +
          "that the retirement warning names this path and that no active agent's meta.json in any " +
          "unregistered repo still uses this key.",
        );
      }
      reservedQueue = queueDir;
    }

    if (manifest.worktree) {
      worktreeAttempted = true;
      const worktreeResult = await rehireSpawnCtx.run([
        "git", "-C", repoPath, "worktree", "add", worktreePath,
        "-b", branchName, retainedRef!,
      ]);
      if (worktreeResult.exitCode !== 0) {
        throw new Error(worktreeResult.stderr || "could not recreate agent worktree");
      }
      worktreeCreated = true;

      const patchPath = join(archived.archiveDir, "worktree.patch");
      const patchFile = Bun.file(patchPath);
      if (!(await patchFile.exists())) {
        throw new Error("retirement archive is missing worktree.patch");
      }
      if (patchFile.size > 0) {
        const applyResult = await rehireSpawnCtx.run([
          "git", "-C", worktreePath, "apply", "--binary",
          "--whitespace=nowarn", patchPath,
        ]);
        if (applyResult.exitCode !== 0) {
          throw new Error(applyResult.stderr || "could not restore tracked worktree changes");
        }
      }

      for (const relativePath of manifest.untrackedFiles) {
        if (!isSafeRetirementRelativePath(relativePath)) {
          throw new Error(`unsafe untracked path in manifest: ${relativePath}`);
        }
        const source = resolve(archived.archiveDir, "untracked", relativePath);
        const destination = resolve(worktreePath, relativePath);
        if (
          !source.startsWith(join(archived.archiveDir, "untracked") + "/") ||
          !destination.startsWith(worktreePath + "/")
        ) {
          throw new Error(`untracked path escapes recovery root: ${relativePath}`);
        }
        await copyRehiredEntry(source, destination, worktreePath);
      }

      const archivedSettings = join(archived.archiveDir, "settings.local.json");
      if (await Bun.file(archivedSettings).exists().catch(() => false)) {
        if (!(await lstat(archivedSettings)).isFile()) {
          throw new Error("archived settings.local.json is not a regular file");
        }
        await mkdir(join(worktreePath, ".claude"), { recursive: true });
        const restoredSettingsPath = join(worktreePath, ".claude", "settings.local.json");
        // Sandbox disablement affects only the itsybitsy kernel wrapper. Keep
        // the archived Claude settings byte-for-byte: the explicit PreToolUse
        // hook remains the tool permission authority and therefore suppresses
        // native prompts while preserving allow/deny behavior.
        await cp(archivedSettings, restoredSettingsPath);
      }
    }

    for (const fileName of ["agent.log", "prompt.txt", "start.sh", "exit-check.sh"]) {
      await copyIfPresent(
        join(archived.archiveDir, fileName),
        join(agentDir, fileName),
      );
    }
    const exitScript = join(agentDir, "exit-check.sh");
    if (await Bun.file(exitScript).exists()) {
      await chmod(exitScript, 0o755);
    } else {
      await writeExitCheckScript(exitScript);
    }
    if (await Bun.file(join(agentDir, "start.sh")).exists().catch(() => false)) {
      await chmod(join(agentDir, "start.sh"), 0o755);
    }

    // worktree:false Claude agents (per-repo coordinators and regular
    // --no-worktree agents) archive their isolated --settings file here.
    const isolatedSettingsSource = join(
      archived.archiveDir,
      ".claude",
      "settings.local.json",
    );
    if (await Bun.file(isolatedSettingsSource).exists().catch(() => false)) {
      if (!(await lstat(isolatedSettingsSource)).isFile()) {
        throw new Error("archived isolated settings are not a regular file");
      }
      await mkdir(join(agentDir, ".claude"), { recursive: true });
      await cp(
        isolatedSettingsSource,
        join(agentDir, ".claude", "settings.local.json"),
      );
    }

    restoredMeta = {
      ...archived.meta,
      id: agentId,
      tmux_session: expectedTmuxSession,
      claude_pid: "",
      state: "stopped",
      state_updated_at: Math.floor(Date.now() / 1000),
    };
    delete restoredMeta.watchdog_pid;
    // A rehire is for looking at or continuing the agent's work. A scheduled
    // task's auto-retired agent would otherwise complete again after the
    // resume nudge and be retired by its new watchdog (SPEC §1.7.1, §21.3).
    delete restoredMeta.auto_retire;
    if (archivedNicknameCollision) delete restoredMeta.nickname;
    await writeMetaJsonAtomic(agentDir, restoredMeta as unknown as Record<string, unknown>);
    await logAgent(agentDir, `[rehire] Reconstructed from ${archived.archiveKey}`);
  } catch (err) {
    await rollback();
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: [
        `Could not reconstruct agent '${agentId}': ${err instanceof Error ? err.message : String(err)}`,
        ...warnings,
      ].join("\n"),
    };
  }

  const restoredRepo = repos.find(
    (repo) => sameRepoPath(repo.path, repoPath),
  );
  const restoredAgent: Agent = {
    id: agentId,
    repoPath,
    repoName: restoredRepo ? repoDisplayName(restoredRepo) : basename(repoPath),
    repoRegistryName: restoredRepo ? restoredRepo.name : basename(repoPath),
    // The metadata just written: once it is there the agent exists, and
    // nothing after this may fail before saying it was reconstructed.
    meta: restoredMeta!,
    state: "stopped",
    age: "",
    archived: false,
    children: [],
  };
  for (const { team } of manifest.prunedTeams) {
    const result = await addMember(team, agentId).catch(() => null);
    if (!result?.team) warnings.push(`Team @${team} no longer exists`);
  }

  // Re-seal only enabled metadata (retire deleted the old seal). This must
  // happen before resume, which verifies enabled profiles fail-closed. Disabled
  // agents deliberately have no sealed kernel-profile record.
  if (resolveSandboxConfig({ sandbox: restoredAgent.meta.sandbox }).enabled) {
    try {
      await sealAgentRecord(
        repoPath,
        agentId,
        restoredAgent.meta as unknown as Record<string, unknown>,
        agentDir,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        exitCode: 1,
        stdout: `Reconstructed stopped agent '${agentId}' from ${archived.archiveKey}`,
        stderr: [
          `Re-seal failed: ${message}`,
          ...warnings,
        ].join("\n"),
      };
    }
  } else {
    try {
      await deleteAgentSealChecked(repoPath, agentId, agentDir);
    } catch (err) {
      return { ok: false, exitCode: 1, stdout: `Reconstructed stopped agent '${agentId}' from ${archived.archiveKey}`, stderr: `Could not remove stale disabled-agent seal: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (opts.resume === false) {
    await logAgent(agentDir, `[rehire] Reconstructed paused from ${archived.archiveKey}`);
    return { ok: true, exitCode: 0, stdout: `Reconstructed paused agent '${agentId}' from ${archived.archiveKey}`, stderr: warnings.join("\n") };
  }

  let resumed: IbCommandResult;
  try {
    resumed = await resumeAgent(restoredAgent, { resetCoordinator: false });
  } catch (err) {
    resumed = {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
  if (!resumed.ok) {
    return {
      ok: false,
      exitCode: 1,
      stdout: `Reconstructed stopped agent '${agentId}' from ${archived.archiveKey}`,
      stderr: [
        `Resume failed: ${resumed.stderr || resumed.stdout}`,
        ...warnings,
      ].join("\n"),
    };
  }

  await logAgent(agentDir, `[rehire] Agent resumed from ${archived.archiveKey}`);

  // Best-effort: notify the rehired agent's manager (if any) that its
  // sub-agent is back. The manager is preserved in restoredMeta via the
  // `...archived.meta` spread. We only notify when the manager still exists
  // as a live (non-archived) agent in the SAME repo; if it has no manager or
  // the manager is archived/gone, skip silently. A delivery failure MUST NOT
  // fail the rehire — surface it as a warning instead (joined into stderr).
  const managerId = archived.meta.manager;
  const managerAgent = managerId
    ? activeAgents.find(
      (a) => a.id === managerId && sameRepoPath(a.repoPath, repoPath),
    )
    : undefined;
  if (managerAgent) {
    try {
      await sendMessage(
        managerAgent,
        `your sub agent ${agentId} has been rehired`,
        { fromAgent: agentId },
      );
    } catch (err) {
      warnings.push(`Could not notify manager ${managerId}: ${err}`);
    }
  }

  return {
    ok: true,
    exitCode: 0,
    stdout: `Rehired agent: ${agentId}\n${resumed.stdout}`.trim(),
    stderr: warnings.join("\n"),
  };
}

/** Spawn context for nuke/resume operations */
export const nukeResumeSpawnCtx = new SpawnContext();
export const resumeProcessCommandCtx = new InjectionContext((pid: number) => readProcessCommand(pid, true));
/** Override delay for resume tests (null = use real delay) */
let resumeDelayOverrideMs: number | null = null;

/** Override the nuke/resume spawn runner (for testing). Sets delay to 0 by default. */
export function setNukeResumeSpawnRunner(runner: SpawnFn): void {
  nukeResumeSpawnCtx.set(runner);
  resumeDelayOverrideMs = 0;
}

/** Reset the nuke/resume spawn runner */
export function resetNukeResumeSpawnRunner(): void {
  nukeResumeSpawnCtx.reset();
  resumeDelayOverrideMs = null;
}

function resolveGitRevParsePath(worktreePath: string, rawPath: string): string {
  const trimmed = rawPath.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const absPath = trimmed.startsWith("/") ? trimmed : resolve(worktreePath, trimmed);
  try {
    return realpathSync(absPath);
  } catch {
    return absPath;
  }
}

interface PreparedSandbox {
  config: SandboxConfig;
  paths: PathsConfig;
  profile: string;
  profilePath: string;
  domainsPath: string;
  parameterValues: Record<string, string>;
  proxyPort: number;
  /**
   * The ABSOLUTE sandbox-exec path resolved (and linted) by prepareSandbox. It is
   * threaded into the emitted launch prefix so the binary compile-checked is the
   * one launched — never a bare `PATH` re-resolution at launch time.
   */
  sandboxExecPath: string;
}

export function mergeSandboxLayerConfigs(
  layers: Array<AgentType | undefined>,
): { sandbox: SandboxConfig; paths: PathsConfig } {
  const configs = layers.flatMap((layer) => layer?.sandbox ? [layer.sandbox] : []);
  const paths = layers.map((layer) => layer?.paths).filter((value): value is PathsConfig => value !== undefined);
  // Scalar inheritance is authored-order precedence, unlike list union. An
  // omitted enabled in a more-specific layer must not erase an inherited false
  // merely because that layer contributes rawAllow/domains. Default to true
  // only after all layers have had a chance to provide an explicit boolean.
  let authoredEnabled: boolean | undefined;
  for (const config of configs) {
    if (config.enabled !== undefined) authoredEnabled = config.enabled;
  }
  const mergedSandbox: SandboxConfigInput = {
    rawAllow: [...new Set(configs.flatMap((config) => config.rawAllow))],
    domains: [...new Set(configs.flatMap((config) => config.domains))],
  };
  if (authoredEnabled !== undefined) mergedSandbox.enabled = authoredEnabled;
  return {
    sandbox: resolveSandboxConfig({ sandbox: configs.length > 0 ? mergedSandbox : undefined }),
    paths: resolvePathsConfig({
      allowRead: [...new Set(paths.flatMap((config) => config.allowRead))],
      allowWrite: [...new Set(paths.flatMap((config) => config.allowWrite))],
      deny: [...new Set(paths.flatMap((config) => config.deny))],
    }),
  };
}

/**
 * After relative entries are anchored and canonicalized, check each
 * allowRead/allowWrite entry for repo containment (SPEC-PATH-ALLOWLIST.md 6.2):
 *  - an entry resolving to, or under, `<repoRoot>/.itsybitsy/agents` is a hard
 *    ERROR — the hook denies that subtree structurally, so it is a dead entry;
 *  - an entry resolving inside `repoRoot` but not under the agents dir is a
 *    WARNING — denied for worktree agents, meaningful for coordinators.
 * `deny` entries are policy carve-outs, never dead and never repo-scoped, so
 * they are not checked. Entries are already canonical absolute paths; a glob is
 * tested by the literal directory prefix that precedes its first metacharacter.
 */
export function checkPathsRepoContainment(
  paths: PathsConfig,
  repoRoot: string,
): { error?: string; warnings: string[] } {
  const warnings: string[] = [];
  const agentsDir = canonicalizeSandboxPath(runtimeNames.agentsDir(repoRoot));
  const repoCanonical = canonicalizeSandboxPath(repoRoot);
  const isAtOrUnder = (candidate: string, base: string): boolean =>
    candidate === base || candidate.startsWith(base + "/");
  const literalDir = (entry: string): string => {
    const globIndex = entry.search(/[*?]/);
    if (globIndex === -1) return entry;
    const prefix = entry.slice(0, globIndex);
    const slash = prefix.lastIndexOf("/");
    return slash <= 0 ? "/" : prefix.slice(0, slash);
  };
  for (const entry of [...paths.allowRead, ...paths.allowWrite]) {
    const dir = literalDir(entry);
    if (isAtOrUnder(dir, agentsDir)) {
      return {
        error: `paths entry "${entry}" resolves to or under the agents directory (${agentsDir}); it is denied structurally and would be a dead entry`,
        warnings,
      };
    }
    if (isAtOrUnder(dir, repoCanonical)) {
      warnings.push(
        `paths entry "${entry}" resolves inside the main repo root (${repoCanonical}); it is denied for worktree agents but allowed for coordinators`,
      );
    }
  }
  return { warnings };
}

// The kernel sandbox is now a MANDATORY launch invariant for every CLI — there
// is no "agy has no wrapper" escape and no disabled path. prepareSandbox always
// builds a profile; a failure here refuses the launch (it never falls back to an
// unsandboxed spawn/resume).
async function prepareSandbox(
  runner: SandboxCommandRunner,
  config: SandboxConfig,
  paths: PathsConfig,
  agentDir: string,
  workPath: string,
  repoPath: string,
  canSpawnChildren: boolean,
  agentCli: AgentCli,
  worktreeHooks: string[],
  proposalDir?: string,
): Promise<PreparedSandbox> {
  const platform = sandboxPlatformOverride ?? process.platform;
  const sandboxExecPath = await resolveSandboxExecPath(runner, { platform });

  const gitCommonDirResult = await runner.run([
    "git", "-C", workPath, "rev-parse", "--git-common-dir",
  ]);
  if (gitCommonDirResult.exitCode !== 0 || !gitCommonDirResult.stdout.trim()) {
    const detail = gitCommonDirResult.stderr.trim() || `exit ${gitCommonDirResult.exitCode}`;
    throw new Error(`sandbox refused: could not resolve git common dir: ${detail}`);
  }

  // The tmux socket directory is a deny root for non-spawners and untouched for
  // spawners; profileRuntimeDenyRoots canonicalizes it (longest-existing-prefix)
  // like every other entry.
  const uid = process.getuid?.() ?? 0;
  const params: SandboxProfileParams = {
    AGENTDIR: agentDir,
    WORKTREE: workPath,
    GITDIR: resolveGitRevParsePath(workPath, gitCommonDirResult.stdout),
    REPOAGENTS: runtimeNames.agentsDir(repoPath),
    PARENTCLAUDE: join(repoPath, ".claude"),
    REPOID: runtimeNames.repoIdFile(repoPath),
    TMUXSOCK: resolveTmuxSocketDir(uid),
    canSpawnChildren,
    HOME: userHome(),
    worktreeHooks,
  };
  if (agentCli === "claude") {
    params.PROJECTDIR = claudeProjectDirFor(workPath);
    params.SCRATCHPAD = claudeScratchpadDirFor(workPath, uid);
  } else if (agentCli === "agy") {
    // agy keeps ALL its runtime state under ~/.gemini (settings, config,
    // transcript, brain, presence, cache, log, skills), which it reads AND
    // rewrites during a session. Grant that subtree as an agy-only WRITE runtime
    // root — the mirror of claude's PROJECTDIR/SCRATCHPAD. agyStateDirFor and the
    // SandboxProfileParams.AGYSTATEDIR field it feeds live in hooks/paths-table.ts
    // + sandbox.ts; the hook's agentPathAccessTable computes the identical root
    // for cli==="agy", so the kernel profile and the hook agree from one helper.
    params.AGYSTATEDIR = agyStateDirFor(userHome());
  }
  // A new attribution tag for every spawn and resume. Its nonce must stay
  // secret from other agents, so the profile goes to the sealed tree, never
  // the agent directory, and the tag never appears on a command line.
  const profile = generateProfile(config, paths, params, newSandboxTag());
  const parameterValues = sandboxProfileParameterValues(paths, params);
  const runtimeDir = proposalDir ?? agentDir;
  const profilePath = sandboxProfilePath(runtimeDir);
  const domainsPath = join(runtimeDir, "sandbox-domains.txt");
  mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
  writeFileSync(profilePath, profile, { mode: 0o600 });
  await Bun.write(domainsPath, config.domains.length > 0 ? `${config.domains.join("\n")}\n` : "");

  const proxyPort = (sandboxPortAllocatorOverride ?? allocateSandboxProxyPort)();
  try {
    (sandboxPortCheckOverride ?? assertSandboxProxyPortAvailable)(proxyPort);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`sandbox refused: proxy could not bind localhost:${proxyPort}: ${detail}`);
  }

  await lintSandboxProfile(runner, sandboxExecPath, profilePath, parameterValues);

  return { config, paths, profile, profilePath, domainsPath, parameterValues, proxyPort, sandboxExecPath };
}

async function stopSandboxProxyForAgent(agentDir: string, meta: AgentMeta): Promise<void> {
  const launch = parseRepoCodexStartup(meta.repo_codex_startup);
  const proxyBase = launch?.panePid
    ? join(agentDir, `sandbox-proxy-${launch.launchId}-${launch.panePid}`)
    : join(agentDir, "sandbox-proxy");
  const pidFile = `${proxyBase}.pid`;
  const readyFile = `${proxyBase}.ready`;
  const pidCandidates: number[] = [];
  if (typeof meta.sandbox_proxy_pid === "number") pidCandidates.push(meta.sandbox_proxy_pid);
  try {
    const pidText = (await readBoundedRegularFile(pidFile, 32)).text.trim();
    if (/^[1-9][0-9]*$/.test(pidText)) pidCandidates.push(Number(pidText));
  } catch { /* the launcher may already have removed the pid file */ }
  const port = meta.sandbox_proxy_port;
  if (typeof port === "number" && Number.isSafeInteger(port) && port > 0 && port <= 65535) {
    const options = {
      port, pidFile, readyFile,
      domainsFile: join(agentDir, "sandbox-domains.txt"),
      logFile: join(agentDir, "sandbox-proxy.log"),
      agentLogFile: join(agentDir, "agent.log"),
    };
    for (const pid of new Set(pidCandidates)) {
      if (!await stopSandboxProxyProcess(pid, options, resumeProcessCommandCtx.fn)) {
        await logAgent(agentDir, `[sandbox] Could not verify or stop recorded proxy pid ${pid}`);
      }
    }
  }
  await rm(pidFile, { force: true });
  await rm(readyFile, { force: true });
}

async function verifyBrokeredResumeWorktree(agent: Agent, workdir: string): Promise<boolean> {
  const directory = await lstat(workdir).then(entry => entry.isDirectory()).catch(() => false);
  return directory && await isRegisteredAgentWorktree(workdir, [canonicalRepoPath(agent.repoPath, agent.id)], true);
}

async function verifyBrokeredResumeSession(session: string): Promise<"missing" | "dead"> {
  const observed = await probeTmuxSession(session);
  if (observed.status === "missing") return "missing";
  if (observed.status === "live") {
    const pane = await probeTmuxPane(session);
    if (pane.status === "dead") return "dead";
    if (pane.status === "live") throw new Error(`Tmux session '${session}' has a live pane`);
    if ((await probeTmuxSession(session)).status === "missing") return "missing";
  }
  throw new Error(`Could not verify that tmux session '${session}' is stopped. Use an operator terminal to inspect it.`);
}

async function brokeredResumeCliMatches(agent: Agent, agentDir: string, meta: AgentMeta, pid: number) {
  const { readProcessCwdCtx, looksLikeClaudeArgv, looksLikeAgyArgv } = await import("./state-command");
  const workdir = join(agentDir, "repo");
  const cwd = await readProcessCwdCtx.fn(pid);
  if (!cwd || !sameRepoPath(cwd, workdir) || !await verifyBrokeredResumeWorktree(agent, workdir)) return false;

  const command = (await resumeProcessCommandCtx.fn(pid))?.trim() ?? "";
  const cli = metadataCliOrClaude(meta.model);
  const hasArg = (arg: string) => ` ${command} `.includes(` ${arg} `);
  if (cli === "claude") {
    return looksLikeClaudeArgv(command) && isValidSessionId(meta.session_id) &&
      (hasArg(`--session-id ${meta.session_id}`) || hasArg(`--resume ${meta.session_id}`));
  }
  if (cli === "agy") return looksLikeAgyArgv(command) && hasArg(`--log-file ${join(agentDir, "agy.log")}`);
  return /(?:^|\/|\s)(?:codex|fugu)(?:\s|$)/.test(command) &&
    hasArg(`-c log_dir="${join(agentDir, "codex")}"`);
}

async function stopBrokeredResumeProcesses(agent: Agent, agentDir: string, cli: AgentCli, hasProtectedLaunch: boolean): Promise<void> {
  const { meta, identityError } = await readAgentMeta(agentDir, true);
  if (!meta || identityError || meta.id !== agent.id || meta.tmux_session !== agent.meta.tmux_session ||
      meta.session_id !== agent.meta.session_id || meta.worktree !== true || metadataCliOrClaude(meta.model) !== cli) {
    throw new Error(`Could not verify process metadata for '${agent.id}'`);
  }
  const cliPid = Number(meta.claude_pid);
  if (cliPid > 1 && isPidAliveCtx.fn(cliPid)) {
    if (!hasProtectedLaunch) {
      throw new Error(`Live CLI pid ${cliPid} for '${agent.id}' has no protected launch record. Stop it from an operator terminal before resuming.`);
    }
    const epoch = meta.claude_pid_epoch;
    if (cliPid === process.pid || !Number.isSafeInteger(cliPid) || epoch === undefined ||
        !isPidIdentityCurrentCtx.fn(cliPid, epoch) ||
        !await brokeredResumeCliMatches(agent, agentDir, meta, cliPid)) {
      if (isPidAliveCtx.fn(cliPid)) throw new Error(`Could not attribute live CLI pid ${cliPid} to '${agent.id}'`);
    } else {
      await verifyBrokeredResumeSession(meta.tmux_session);
      const stopped = await terminateProcess({ pid: cliPid, pidEpoch: epoch, label: "brokered-resume", agentId: agent.id });
      if (!stopped.killed || isPidAliveCtx.fn(cliPid)) throw new Error(`Could not stop former CLI pid ${cliPid} for '${agent.id}'`);
    }
  }

  // A surviving proxy must name this agent's runtime files in its current
  // invocation. A writable pidfile (or meta field) supplies only a candidate.
  const proxyBase = join(agentDir, "sandbox-proxy");
  const pidFile = `${proxyBase}.pid`;
  const filePid = await readBoundedRegularFile(pidFile, 32).then(file => Number(file.text.trim())).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  const port = meta.sandbox_proxy_port;
  const proxyArgs = [
    "sandbox-proxy", "--port", String(port),
    "--domains", join(agentDir, "sandbox-domains.txt"), "--log", join(agentDir, "sandbox-proxy.log"),
    "--agent-log", join(agentDir, "agent.log"), "--pid-file", pidFile, "--ready-file", `${proxyBase}.ready`,
  ].join(" ");
  const trusted = resolveTrustedIbCommandArgs()?.join(" ");
  for (const pid of new Set([meta.sandbox_proxy_pid, filePid])) {
    if (!pid || !Number.isSafeInteger(pid) || pid <= 1 || !isPidAliveCtx.fn(pid)) continue;
    const start = processStartEpochSecondsCtx.fn(pid);
    const command = (await resumeProcessCommandCtx.fn(pid))?.trim() ?? "";
    if (!isPidAliveCtx.fn(pid)) continue;
    if (pid === process.pid || port === undefined || !Number.isSafeInteger(port) || port < 1 || port > 65535 ||
        start === null || processStartEpochSecondsCtx.fn(pid) !== start ||
        (command !== `ib ${proxyArgs}` && (!trusted || command !== `${trusted} ${proxyArgs}`))) {
      throw new Error(`Could not attribute live proxy pid ${pid} to '${agent.id}'`);
    }
    await verifyBrokeredResumeSession(meta.tmux_session);
    if (processStartEpochSecondsCtx.fn(pid) !== start) {
      if (isPidAliveCtx.fn(pid)) throw new Error(`Could not reverify live proxy pid ${pid} for '${agent.id}'`);
      continue;
    }
    const stopped = await terminateProcess({ pid, pidEpoch: start, label: "brokered-resume-proxy", agentId: agent.id });
    if (!stopped.killed || isPidAliveCtx.fn(pid)) throw new Error(`Could not stop former proxy pid ${pid} for '${agent.id}'`);
  }
  await rm(pidFile, { force: true });
  await rm(`${proxyBase}.ready`, { force: true });
}

/**
 * Derive the narrow set of parent-repo subdirectories codex agents need
 * write access to under Codex's own sandbox. Returns absolute, canonicalised
 * paths for `<parentRepo>/.itsybitsy` and `<parentRepo>/.claude` (the only
 * two subdirs `ib new-agent` writes outside the worktree/gitdir/caches).
 *
 * Granting the bare `<parentRepo>` would expose src/, AGENTS.md, etc. to
 * relative-path Bash writes (`../../../../AGENTS.md`) that bypass the
 * PreToolUse hook's textual matcher (see round-2 review HIGH). The two
 * subdirs above are the minimum needed for `ib new-agent` to function.
 *
 * The directories are mkdir'd before realpathSync so resolution succeeds
 * even on first spawn (codex spawn runs before `ib new-agent` would
 * otherwise create them). If mkdir or realpathSync fails, we fall back to
 * the unresolved runtime or `.claude` subdirectory path — codex's
 * own path-safety check rejects only quotes/backslashes/control chars, so
 * the unresolved path is still safe to pass.
 */
async function deriveCodexParentRepoRoots(parentRepoPath: string): Promise<string[]> {
  const subdirs = [runtimeNames.RUNTIME_DIR_NAME, ".claude"];
  const out: string[] = [];
  for (const sub of subdirs) {
    const dir = join(parentRepoPath, sub);
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      // Permission errors, EROFS, etc. — fall through to realpathSync, which
      // will succeed if the dir already exists from a prior spawn.
    }
    try {
      out.push(realpathSync(dir));
    } catch {
      out.push(dir);
    }
  }
  return out;
}

/**
 * Resolve the Git directories a codex agent's worktree writes through.
 * `commonDir` (shared objects/refs/logs) is always an `--add-dir` root. When
 * `forPermissionProfile` is set (itsybitsy's kernel sandbox is off), the
 * per-worktree admin dir from `git rev-parse --git-dir` is resolved too, and
 * both are returned as `profileGitRoots` for the Codex permission profile. The
 * enabled launch never asks for it, so its argv stays unchanged. Spawn and
 * resume both call this so a resumed agent gets the grants it was spawned with.
 */
async function resolveCodexGitRoots(
  runner: SandboxCommandRunner,
  workPath: string,
  forPermissionProfile: boolean,
): Promise<{ ok: true; commonDir: string; profileGitRoots?: CodexGitRoots } | { ok: false; error: string }> {
  const commonResult = await runner.run(["git", "-C", workPath, "rev-parse", "--git-common-dir"]);
  if (commonResult.exitCode !== 0 || !commonResult.stdout.trim()) {
    const errMsg = commonResult.stderr.trim() || `git rev-parse --git-common-dir failed with exit code ${commonResult.exitCode}`;
    return { ok: false, error: `could not resolve git common dir for codex writable root: ${errMsg}` };
  }
  const commonDir = resolveGitRevParsePath(workPath, commonResult.stdout);
  if (!forPermissionProfile) return { ok: true, commonDir };
  const gitDirResult = await runner.run(["git", "-C", workPath, "rev-parse", "--git-dir"]);
  if (gitDirResult.exitCode !== 0 || !gitDirResult.stdout.trim()) {
    const errMsg = gitDirResult.stderr.trim() || `git rev-parse --git-dir failed with exit code ${gitDirResult.exitCode}`;
    return { ok: false, error: `could not resolve git dir for codex permission profile: ${errMsg}` };
  }
  const gitDir = resolveGitRevParsePath(workPath, gitDirResult.stdout);
  return { ok: true, commonDir, profileGitRoots: { gitDir, commonDir } };
}

/** Clean up orphaned tmux sessions belonging to this repository. */
async function cleanupOrphanedTmuxSessions(repoPath: string, agentsDir: string): Promise<number> {
  const repoId = await readRepoId(repoPath).catch(() => null);
  if (!repoId) return 0;
  const entries = await readdir(agentsDir, { withFileTypes: true }).catch(() => null);
  if (!entries) return 0;

  const prefix = runtimeNames.tmuxSessionName(repoId, "");
  const knownIds = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
  const listResult = await nukeResumeSpawnCtx.run(["tmux", "list-sessions", "-F", "#{session_name}"]);
  if (listResult.exitCode !== 0) return 0;

  let cleaned = 0;
  for (const session of listResult.stdout.split("\n")) {
    if (!session.startsWith(prefix)) continue;
    const agentId = session.slice(prefix.length);
    if (!agentId || knownIds.has(agentId)) continue;
    const killResult = await nukeResumeSpawnCtx.run(["tmux", "kill-session", "-t", tmuxSessionTarget(session)]);
    if (killResult.exitCode === 0) cleaned++;
  }
  return cleaned;
}

/**
 * Shared teardown loop for nukeAgent and nukeAllAgents.
 * Iterates agent IDs, tears each down, then cleans up orphans.
 */
async function nukeAgentList(
  repoPath: string,
  agentsDir: string,
  agentIds: string[],
): Promise<{ killed: number; failed: number; orphansKilled: number; warnings: string[] }> {
  const warnings: string[] = [];
  let killed = 0;
  let failed = 0;

  // Accumulate pruned (team, id) pairs across the WHOLE loop so we can emit ONE
  // coalesced leave notice per affected team afterward — never a per-agent storm
  // (§16.5). Every `ib nuke` (single leaf, manager + descendants, or nuke-all)
  // flows through here, so this is ALWAYS the coalesced path.
  const allPruned: Array<{ team: string; id: string }> = [];

  for (const id of agentIds) {
    const agentDir = join(agentsDir, id);
    // Skip if directory doesn't exist
    try {
      await readdir(agentDir);
    } catch { /* expected: agent dir already removed */
      continue;
    }

    // Remove questions
    await removeAgentQuestions(repoPath, id);

    // Read meta for teardown
    let meta = { tmux_session: "", claude_pid: "" };
    let fullMeta: Record<string, unknown> | undefined;
    try {
      const metaData = await Bun.file(join(agentDir, "meta.json")).json() as Record<string, unknown>;
      fullMeta = metaData;
      meta = {
        tmux_session: typeof metaData.tmux_session === "string" ? metaData.tmux_session : "",
        claude_pid: typeof metaData.claude_pid === "string" ? metaData.claude_pid : "",
      };
    } catch { /* ignore */ }

    // Teardown — captures the pruned (team, id) pairs even on the failure path
    // (the prune ran inside archiveAgent regardless of the final dir-removal).
    try {
      const { prunedTeams, warnings: cleanupWarnings } = await teardownAgent(
        repoPath,
        id,
        agentDir,
        meta,
        "Agent nuked",
        undefined,
        async () => {
          await deleteAgentSealChecked(
            repoPath,
            id,
            agentDir,
            fullMeta && resolveSandboxConfig({ sandbox: fullMeta.sandbox as SandboxConfig | undefined }).enabled
              ? fullMeta
              : undefined,
          );
          removeSandboxProfile(agentDir);
        },
      );
      warnings.push(...cleanupWarnings);
      allPruned.push(...prunedTeams);
      killed++;
    } catch { /* teardown error — count as failure */
      failed++;
    }
  }

  // Clean up orphaned tmux sessions
  const orphansKilled = await cleanupOrphanedTmuxSessions(repoPath, agentsDir);

  // Scan for orphaned Claude and `bun test` processes
  if (killed > 0 || orphansKilled > 0) {
    await scanAfterTeardown(warnings, "nuke");
  }

  // nuke = coalesced departure → ONE `N member(s) left @team` notice per team,
  // system sender, to surviving teammates only (§16.5). Best-effort.
  await emitCoalescedLeaveNotice(allPruned, await listRepos());

  return { killed, failed, orphansKilled, warnings };
}

/**
 * Native nuke implementation — replaces `ib nuke <id> --force`.
 *
 * Sequence (mirrors do_nuke in ib bash):
 * 1. Get all descendants via getDescendantsRecursive()
 * 2. For each: removeAgentQuestions() then teardownAgent()
 * 3. Clean up orphaned tmux sessions
 * 4. scanAndKillOrphans()
 */
export async function nukeAgent(agent: Agent): Promise<IbCommandResult> {
  const agentsDir = runtimeNames.agentsDir(agent.repoPath);

  // Get all descendants (includes the agent itself)
  const descendants = await getDescendantsRecursive(agentsDir, agent.id);

  const { killed, failed, orphansKilled, warnings } = await nukeAgentList(agent.repoPath, agentsDir, descendants);

  if (failed > 0 && killed === 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `All ${failed} agent(s) failed to kill` };
  }

  let stdout = `Nuked ${killed} agent(s)`;
  if (orphansKilled > 0) stdout += `, cleaned ${orphansKilled} orphaned session(s)`;
  if (failed > 0) stdout += ` (${failed} failed)`;

  logToWatchLog(
    `[nuke] root=${agent.repoName ? `${agent.repoName}/` : ""}${agent.id} ` +
    `killed=${killed} failed=${failed} orphans=${orphansKilled}`
  );

  return { ok: true, exitCode: 0, stdout, stderr: warnings.join("\n") };
}

/**
 * Native nuke-all implementation — replaces `ib nuke --force`.
 *
 * Kills ALL agents in the agents directory.
 */
export async function nukeAllAgents(repoPath: string): Promise<IbCommandResult> {
  const agentsDir = runtimeNames.agentsDir(repoPath);

  // Collect all agents with meta.json
  const agentsToKill: string[] = [];
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const metaExists = await Bun.file(join(agentsDir, e.name, "meta.json")).exists().catch(() => false);
      if (metaExists) agentsToKill.push(e.name);
    }
  } catch { /* agents dir may not exist */ }

  const { killed, failed, orphansKilled, warnings } = await nukeAgentList(repoPath, agentsDir, agentsToKill);

  if (failed > 0 && killed === 0 && agentsToKill.length > 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `All ${failed} agent(s) failed to kill` };
  }

  let stdout = `Nuked ${killed} agent(s)`;
  if (orphansKilled > 0) stdout += `, cleaned ${orphansKilled} orphaned session(s)`;
  if (failed > 0) stdout += ` (${failed} failed)`;

  logToWatchLog(
    `[nuke-all] repo=${repoPath} killed=${killed} failed=${failed} orphans=${orphansKilled}`
  );

  return { ok: true, exitCode: 0, stdout, stderr: warnings.join("\n") };
}

/**
 * Reset (kill + respawn) a per-repo coordinator.
 *
 * Prepares a fresh coordinator from the current type, model, and policy.
 * The spawn pipeline tears down the existing process and its descendants
 * after preflight. The replacement keeps the same coordinator ID.
 *
 * Caller holds the watchdog handoff lock for this coordinator.
 */
async function resetCoordinator(agent: Agent): Promise<IbCommandResult> {
  const warnings: string[] = [];
  const spawnResult = await spawnAgent(
    agent.repoPath,
    "You are the per-repo coordinator. Await instructions.",
    // This is a replacement of the already selected coordinator, not a
    // child spawn attributed to the shell that requested the reset.
    { type: REPO_COORDINATOR_TYPE, _trustedCaller: null },
    warnings,
    agent,
  ).catch(err => ({
    ok: false,
    stderr: err instanceof Error ? err.message : String(err),
    stdout: "",
  }));
  const cleanupWarnings = warnings.join("\n");
  if (!spawnResult.ok) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: [`Reset failed during respawn: ${spawnResult.stderr || spawnResult.stdout}`, cleanupWarnings]
        .filter(Boolean).join("\n"),
      cleanupWarnings,
    };
  }

  return { ok: true, exitCode: 0, stdout: `Reset coordinator ${agent.id}`, stderr: cleanupWarnings, cleanupWarnings };
}

function supportsSharedCheckout(cli: AgentCli, agentType: unknown): boolean {
  return cli === "claude" || (agentType === REPO_COORDINATOR_TYPE && (cli === "codex" || cli === "lmstudio"));
}

/**
 * Native resume implementation — replaces `ib resume <id>`.
 *
 * Resume eligibility is determined by tmux liveness, NOT by `meta.state`.
 * Pre-Phase-42 paused agents may have a stale state like "complete" that
 * the old pause path never overwrote; trusting `meta.state` would refuse to
 * resume those stuck agents forever. Checking tmux directly lets them
 * self-heal: if no live tmux session exists, resume proceeds.
 *
 * Refusal cases:
 * - tmux session is alive — resuming would clobber a running agent.
 * - agent is in the 6s creating-grace-period with no tmux yet — don't race
 *   with the spawn pipeline.
 *
 * Sequence (mirrors cmd_resume in ib bash):
 * 1. Read session_id, model from meta.json
 * 2. Create resume.sh script
 * 3. Determine work dir
 * 4. Start tmux session
 * 5. Auto-accept workspace trust
 * 6. Send resume nudge
 * 7. Log result
 * 8. Auto-spawn per-agent watchdog
 */
export async function resumeAgent(agent: Agent, opts?: ResumeOptions): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

  // Check agent directory exists
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (!dirExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  // The operation marker lives in the agent directory and is lost during a
  // coordinator reset. Hold the sibling lock from preflight through readiness.
  await using handoff = await acquireWatchdogHandoff(agentDir);
  if (!handoff) return watchdogHandoffBusy(agent.id);
  return await resumeAgentWithHandoff(agent, opts);
}

type ResumeOptions = { resetCoordinator?: boolean; resumeNotice?: string; brokered?: boolean };

/** Caller holds the sibling watchdog handoff lock through startup. */
async function resumeAgentWithHandoff(agent: Agent, opts?: ResumeOptions): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const repoDir = join(agentDir, "repo");
  if (opts?.brokered) {
    if (agent.meta.worktree !== true) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Brokered resume requires a worktree target. Run 'ib resume ${agent.id}' from an operator terminal for a shared checkout.` };
    }
    const repoId = await readRepoId(canonicalRepoPath(agent.repoPath, agent.id)).catch(() => null);
    if (!repoId || agent.meta.tmux_session !== runtimeNames.tmuxSessionName(repoId, agent.id)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Could not verify the tmux session for brokered resume of '${agent.id}'. Use an operator terminal to inspect it.` };
    }
    if (!await verifyBrokeredResumeWorktree(agent, repoDir)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Could not verify the Git worktree for brokered resume of '${agent.id}'. Use an operator terminal to inspect it.` };
    }
  }

  // Parse the persisted CLI before any resume mutation.
  const rawModel = agent.meta.model && agent.meta.model !== "null" ? agent.meta.model : "";
  if (rawModel && !isValidModel(rawModel)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid model name: ${rawModel}` };
  }
  let modelFlagValue = "";
  let resumeCli: ReturnType<typeof parseModel>["cli"] = "claude";
  if (rawModel) {
    try {
      const parsedResume = parseModel(rawModel);
      modelFlagValue = parsedResume.model;
      resumeCli = parsedResume.cli;
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (agent.meta.worktree === false && !supportsSharedCheckout(resumeCli, agent.meta.agentType)) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Cannot resume worktree:false ${resumeCli} agent: only Claude supports --no-worktree`,
    };
  }

  const usesClaudePidBootstrap = resumeCli === "claude" &&
    (agent.meta.worktree === false || agent.meta.agentType === REPO_COORDINATOR_TYPE);
  const trustedClaudeIbCommand = usesClaudePidBootstrap
    ? resolveTrustedIbCommandArgs()
    : null;
  if (usesClaudePidBootstrap && !trustedClaudeIbCommand) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: "Cannot resume worktree:false Claude agent: could not resolve the trusted running ib command",
    };
  }

  // Acquire the long-running-op guard at the VERY TOP — above the coordinator
  // early-return below — so coordinator resets are guarded against a double-R
  // too. Op kind `restarting` covers both the resume and coordinator-reset
  // paths. Refusal `stderr` is surfaced verbatim by the dashboard handler.
  const acquired = await acquireAgentOperation(agentDir, "restarting");
  if (!acquired.ok) {
    return { ok: false, exitCode: 1, stdout: "", stderr: acquired.stderr };
  }

  try {
    // Per-repo coordinators: R triggers a full reset rather than a session resume.
    // The coordinator's settings.local.json is assembled from three sources at
    // spawn time (hardcoded constants, _all.md, repo-coordinator.md), and its hooks
    // template is rebuilt then. Resuming the existing session would reuse stale
    // permissions and hooks, so we tear the coordinator down and respawn it
    // — fresher, simpler, and matches the user's mental model of "R to reset".
    if (
      agent.meta.agentType === REPO_COORDINATOR_TYPE &&
      !opts?.brokered &&
      opts?.resetCoordinator !== false
    ) {
      return await resetCoordinator(agent);
    }

    // Re-derive the reasoning-effort level from the persisted meta value, the
    // exact twin of the model re-derivation above. Without this a resumed
    // agent silently loses its `--effort` setting. Legacy agents (spawned
    // before effort existed) have no meta.effort (or the literal "null"), which
    // collapses to "" → no flag appended, matching the pre-effort behavior.
    // Validate defensively — a corrupted meta.json shouldn't reach shell
    // interpolation with an out-of-set value.
    const resumeEffort = agent.meta.effort && agent.meta.effort !== "null" ? agent.meta.effort : "";
    if (resumeEffort && !isValidEffort(resumeEffort)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid effort level: ${resumeEffort}` };
    }

    // Resume is allowed when no live tmux session exists for the agent. We don't
    // trust meta.state here because legacy paused agents (pre-Phase 42) may have a
    // stale state like "complete" or "waiting" that pause never overwrote. Checking
    // tmux directly lets those stuck agents self-heal.
    //
    // Two refusal cases:
    // 1. tmux session is alive — agent is running, resuming would clobber it.
    // 2. agent is in the 6s creating-grace-period and hasn't started tmux yet —
    //    don't race with the spawn pipeline.
    const tmuxSessionForGuard = agent.meta.tmux_session;
    if (opts?.brokered) {
      try {
        await verifyBrokeredResumeSession(tmuxSessionForGuard);
      } catch (error) {
        return { ok: false, exitCode: 1, stdout: "", stderr: watchdogError(error) };
      }
    } else if (tmuxSessionForGuard) {
      if (!isValidTmuxSession(tmuxSessionForGuard)) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid tmux session name: ${tmuxSessionForGuard}` };
      }
      const hasSession = await nukeResumeSpawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSessionForGuard)]);
      if (hasSession.exitCode === 0) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' has a live tmux session ('${tmuxSessionForGuard}') — refuse to resume a running agent` };
      }
    } else if (isRecentlyCreated(agent.meta.created_epoch)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' is still being created — wait for spawn to complete before resuming` };
    }

    // Tmux session was validated at the top of resumeAgent (liveness guard).
    const tmuxSession = agent.meta.tmux_session;

    // Validate paths for shell script interpolation
    if (!isValidShellPath(agentDir)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Agent directory path contains characters unsafe for shell scripts: ${agentDir}` };
    }

    // Determine work dir
    let workPath = opts?.brokered ? repoDir : agent.repoPath;
    if (!opts?.brokered && agent.meta.worktree !== false) {
      try {
        await readdir(repoDir);
        workPath = repoDir;
      } catch { /* regular resume reports a missing checkout in its launcher checks */ }
    }

    const sharedCodex = isCodexBackedCli(resumeCli) && agent.meta.worktree === false;
    const repoCodexLaunchId = sharedCodex ? crypto.randomUUID() : undefined;
    let sharedCodexBinary: string | undefined;
    if (sharedCodex) {
      try {
        sharedCodexBinary = await resolveCoordinatorCodexBinary(nukeResumeSpawnCtx);
        if (resumeCli === "lmstudio") {
          const selection = await resolveLmStudioModel(modelFlagValue);
          if ("error" in selection) throw new Error(selection.error);
          if (selection.model !== modelFlagValue) throw new Error("LM Studio rehire requires the exact model saved with the session");
        }
      } catch (err) {
        return { ok: false, exitCode: 1, stdout: "", stderr: String(err) };
      }
    }

    // Resume replays the frozen, resolved toggle from meta.json. An explicit
    // false remains false even if today's type files changed; only `sandbox
    // refresh` re-derives policy. Missing/legacy config resolves to the default
    // enabled state, which still requires the frozen paths block needed to
    // reproduce and verify its profile.
    const frozenConfig = resolveSandboxConfig({ sandbox: agent.meta.sandbox });
    if (frozenConfig.enabled && !agent.meta.paths) {
      const message = `sandbox refused: agent '${agent.id}' has an enabled sandbox but no paths block in meta.json; run \`ib sandbox refresh ${agent.id}\` from an unsandboxed session, or nuke and respawn the agent`;
      await logAgent(agentDir, message);
      return { ok: false, exitCode: 1, stdout: "", stderr: message };
    }

    // Enabled agents require a seal. Disabled agents normally have none, but if
    // one exists we still verify it: changing an enabled agent's writable meta
    // to enabled:false must not bypass the sealed-record check. A legitimate
    // disabled agent with no seal proceeds to the hook-only launch. This check
    // deliberately precedes proxy cleanup or any metadata/runtime mutation.
    try {
      const verification = await verifyAgentSealChecked(
        agent.repoPath,
        agent.id,
        agent.meta as unknown as Record<string, unknown>,
        agentDir,
      );
      if (!verification.ok && (frozenConfig.enabled || verification.field !== "(missing)")) {
        const message = verification.field === "(missing)"
          ? `sandbox refused: no sealed record for '${agent.id}'; run \`ib sandbox refresh ${agent.id}\` from an unsandboxed session to seal it`
          : `sandbox refused: meta.json does not match the sealed record (${verification.field}); run \`ib sandbox refresh ${agent.id}\` from an unsandboxed session to re-seal`;
        await logAgent(agentDir, message);
        return { ok: false, exitCode: 1, stdout: "", stderr: message };
      }
    } catch (err) {
      const message = `sandbox refused: could not verify sealed record for '${agent.id}': ${err instanceof Error ? err.message : String(err)}`;
      await logAgent(agentDir, message);
      return { ok: false, exitCode: 1, stdout: "", stderr: message };
    }

    const worktreeHooks = agent.meta.worktree !== false && workPath === repoDir
      ? worktreeHookPaths(agent.repoPath) : [];
    let preparedResumeSandbox: PreparedSandbox | null = null;
    if (opts?.brokered) {
      try {
        await verifyBrokeredResumeSession(tmuxSession);
        const runtime = await readWatchdogRuntime(agentDir);
        const hasProtectedLaunch = !!(runtime?.launchId || runtime?.owner);
        await stopAgentWatchdog(agentDir);
        await verifyBrokeredResumeSession(tmuxSession);
        await stopBrokeredResumeProcesses(agent, agentDir, resumeCli, hasProtectedLaunch);
        if (await verifyBrokeredResumeSession(tmuxSession) === "dead") {
          const failure = await stopExactTmuxSession(nukeResumeSpawnCtx, tmuxSession);
          if (failure) return { ok: false, exitCode: 1, stdout: "", stderr: failure };
        }
      } catch (error) {
        return { ok: false, exitCode: 1, stdout: "", stderr: watchdogError(error) };
      }
    } else {
      // Also clean up after refresh disables the old sandbox.
      // The old watchdog may already be restarting the proxy. Wait for it to
      // finish before retiring that proxy or writing a replacement port.
      try {
        await stopAgentWatchdog(agentDir);
        const current = (await readAgentMeta(agentDir)).meta;
        if (!current) throw new Error(`Could not read current proxy metadata for '${agent.id}'`);
        await stopSandboxProxyForAgent(agentDir, current);
      } catch (error) {
        return { ok: false, exitCode: 1, stdout: "", stderr: watchdogError(error) };
      }
    }

    if (frozenConfig.enabled) {
      try {
        const frozenPaths = resolvePathsConfig(agent.meta.paths);
        // Re-derive the spawn capability from meta (per-agent override, then
        // the type), so an unchanged agent replays the same rules (only the
        // attribution tag changes) while a meta.canSpawnChildren toggle flips
        // exactly the REPOAGENTS op, the PARENTCLAUDE root, and the tmux deny
        // on resume.
        const resumeCanSpawnChildren = await metaCanSpawnChildren(
          agent.meta as unknown as Record<string, unknown>,
        );
        preparedResumeSandbox = await prepareSandbox(
          nukeResumeSpawnCtx,
          frozenConfig,
          frozenPaths,
          agentDir,
          workPath,
          agent.repoPath,
          resumeCanSpawnChildren,
          resumeCli,
          worktreeHooks,
        );
        await mutateAgentMeta(agentDir, (meta) => {
          meta.sandbox = frozenConfig;
          meta.paths = frozenPaths;
          meta.sandbox_proxy_port = preparedResumeSandbox!.proxyPort;
          delete meta.sandbox_proxy_pid;
        });
        agent.meta.sandbox_proxy_port = preparedResumeSandbox.proxyPort;
        delete agent.meta.sandbox_proxy_pid;
        await logAgent(
          agentDir,
          `[resume] sandbox preflight OK: profile=${preparedResumeSandbox.profilePath} proxy=localhost:${preparedResumeSandbox.proxyPort}`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await logAgent(agentDir, `[resume] ${message}`);
        return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
      }
    } else {
      const frozenPaths = resolvePathsConfig(agent.meta.paths);
      await mutateAgentMeta(agentDir, (meta) => {
        meta.sandbox = frozenConfig;
        meta.paths = frozenPaths;
        delete meta.sandbox_proxy_port;
        delete meta.sandbox_proxy_pid;
      });
      delete agent.meta.sandbox_proxy_port;
      delete agent.meta.sandbox_proxy_pid;
      await deleteAgentSealChecked(agent.repoPath, agent.id, agentDir);
      await logAgent(agentDir, "[resume] kernel sandbox disabled by frozen agent policy; hooks remain enabled");
    }

    // Build exit script path
    const absExitScript = join(agentDir, "exit-check.sh");
    const resumeScript = join(agentDir, "resume.sh");
    const sandboxResumePreamble = preparedResumeSandbox
      ? sandboxProxyScriptPreamble({
          agentDir,
          port: preparedResumeSandbox.proxyPort,
          agentId: agent.id,
          repoLaunchId: repoCodexLaunchId,
        }) + sandboxDenialScriptPreamble(agentDir)
      : "";
    const sandboxResumeLaunchPrefix = preparedResumeSandbox
      ? `${sandboxDenialExecPrefix(sandboxExecShellPrefix(
          preparedResumeSandbox.profilePath,
          preparedResumeSandbox.parameterValues,
          preparedResumeSandbox.sandboxExecPath,
        ))} `
      : "";

    const setupAttempt = crypto.randomUUID();
    const resumeHooks = worktreeHookPreamble(worktreeHooks, agent.repoPath, workPath, preparedResumeSandbox, setupAttempt);
    if (isCodexBackedCli(resumeCli)) {
      // ── Codex resume branch (SPEC §5.8 + §6 Phase 7) ─────────────────────────
      // Read codex's rollout/session id (NOT the claude session_id UUID).
      // Captured by SessionStart/PreToolUse hooks on first launch.
      const codexSessionId = agent.meta.codex_session_id;
      if (!codexSessionId || codexSessionId === "null" || codexSessionId.trim() === "") {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Cannot resume Codex-backed agent '${agent.id}': codex_session_id not yet captured (SessionStart hook never fired). Try nuking + respawning instead.`,
        };
      }
      if (!isValidSessionId(codexSessionId)) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Invalid codex_session_id for agent '${agent.id}': ${codexSessionId}`,
        };
      }

      // Resolve the absolute `ib` binary path (codex hook dispatch needs it).
      // Same path-safety check that gates the spawn-side codex launch.
      const { resolveIbBinaryPath } = await import("./codex-spawn");
      const { isCodexSafeBinaryPath } = await import("./codex-config");
      const codexIbBinaryPath = resolveIbBinaryPath();
      if (!codexIbBinaryPath) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "Error: codex resume requires an absolute path to the `ib` binary, but `ib` is not on PATH. Install ib and ensure it is reachable via PATH before resuming a codex agent.",
        };
      }
      if (!isCodexSafeBinaryPath(codexIbBinaryPath)) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: Unsafe ib binary path for codex resume: ${JSON.stringify(codexIbBinaryPath)} contains quotes, backslashes, or control characters. Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
        };
      }

      // Resume-time dispatcher precheck (SPEC §5.5 fail-open mitigation).
      // Same guard as the Phase 4 spawn-time precheck: if our hook dispatcher
      // is missing/broken (e.g. `ib` was rebuilt between spawn and resume),
      // every PreToolUse call would silently fail-open and the codex agent
      // would lose its path-isolation + permission gate. Re-running the dry-run
      // on resume catches that case before we hand off to tmux.
      //
      // On precheck failure: refuse the resume cleanly. Do NOT touch the
      // worktree — it is the user's existing agent state, not ours to nuke.
      try {
        await preflightCodexHooks(codexIbBinaryPath, agent.id, workPath, sharedCodex ? agentDir : undefined);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await logAgent(agentDir, `[resume] ${message}`);
        return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
      }

      const codexGitRoots = await resolveCodexGitRoots(nukeResumeSpawnCtx, workPath, !frozenConfig.enabled);
      if (!codexGitRoots.ok) {
        await logAgent(agentDir, `[resume] ${codexGitRoots.error}`);
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: ${codexGitRoots.error}`,
        };
      }
      // Parent repo subdirs — granted as writable roots so `ib new-agent`
      // from inside the resumed codex agent can mkdir into
      // <parentRepo>/.itsybitsy/ and write <parentRepo>/.claude/settings.local.json.
      // See the spawn path for the full rationale on why we narrow to the
      // .itsybitsy + .claude subdirs rather than granting the bare parent
      // repo (round-2 review HIGH: bypass via relative-path Bash writes).
      //
      // Derive via resolveGitRoot for consistency with the spawn-side
      // `rootRepoPath = resolveGitRoot(repoPath) || repoPath` — without this
      // a repo registered at a non-git-root path would yield different
      // grants on spawn vs resume.
      const resumeParentRepoPath = (await resolveGitRoot(agent.repoPath)) || agent.repoPath;
      const codexParentRepoSubdirs = sharedCodex ? [] : await deriveCodexParentRepoRoots(resumeParentRepoPath);
      const codexExtraWritableRoots = sharedCodex ? [] : [
        codexGitRoots.commonDir,
        ...codexParentRepoSubdirs,
      ];
      let codexPathGrants: Record<string, "read" | "write" | "deny"> | undefined;
      if (!frozenConfig.enabled) {
        try {
          // Replay frozen policy, expanding its globs against today's files.
          // Only sandbox refresh may replace this policy from live type files.
          codexPathGrants = await resolveAgentCodexPathGrants(resolvePathsConfig(agent.meta.paths));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await logAgent(agentDir, `[resume] ${message}`);
          return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
        }
      }

      // Build resume.sh via the shared codex builder (mirrors start.sh).
      const { prepareCodexResumeContent } = await import("./codex-spawn");
      let codexResumeContent: string;
      try {
        const prepared = prepareCodexResumeContent({
          agentId: agent.id,
          ibBinaryPath: codexIbBinaryPath,
          agentDir,
          sharedCheckout: sharedCodexBinary && repoCodexLaunchId
            ? { path: workPath, codexBinary: sharedCodexBinary, launchId: repoCodexLaunchId }
            : undefined,
          codexSessionId,
          // Re-apply the launch settings saved in agent metadata.
          codexEffort: resumeEffort ? mapEffortForCodex(resumeEffort) : undefined,
          absMetaJson: join(agentDir, "meta.json"),
          absExitScript,
          absAgentLog: join(agentDir, "agent.log"),
          absStderrLog: join(agentDir, "claude.stderr.log"),
          extraWritableRoots: codexExtraWritableRoots,
          gitRoots: codexGitRoots.profileGitRoots,
          pathGrants: codexPathGrants,
          cli: resumeCli,
          codexModel: modelFlagValue,
          contextWindow: resumeCli === "lmstudio" ? await detectLmStudioContextWindow(modelFlagValue) : undefined,
          sandboxEnabled: frozenConfig.enabled,
          sandboxScriptPreamble: preparedResumeSandbox ? sandboxResumePreamble : undefined,
          worktreeHooks: resumeHooks,
          sandboxExecPrefix: preparedResumeSandbox ? sandboxResumeLaunchPrefix.trimEnd() : undefined,
        });
        if (sharedCodexBinary) {
          const { preflightCoordinatorCodexConfig } = await import("./codex-config");
          await preflightCoordinatorCodexConfig(sharedCodexBinary, workPath, prepared.args, nukeResumeSpawnCtx.runner);
        }
        codexResumeContent = prepared.content;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await logAgent(agentDir, `[resume] ${message}`);
        return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
      }
      await Bun.write(resumeScript, repoCodexLaunchId ? bindRepoCodexLaunchScript(codexResumeContent, repoCodexLaunchId) : codexResumeContent);
      await chmod(resumeScript, 0o755);
    } else if (resumeCli === "agy") {
      // ── Antigravity CLI (`agy`) resume branch (SPEC-ANTIGRAVITY-CLI.md §4.5) ──
      // Resume requires the conversation UUID captured by the agy hooks on the
      // first launch (D12). Without it agy cannot reattach the conversation.
      const conversationId = agent.meta.agy_conversation_id;
      if (!conversationId || conversationId === "null" || conversationId.trim() === "") {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Cannot resume agy agent '${agent.id}': agy_conversation_id not yet captured (the PreInvocation hook never fired). Try nuking + respawning instead.`,
        };
      }
      if (!isValidSessionId(conversationId)) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Invalid agy_conversation_id for agent '${agent.id}': ${conversationId}`,
        };
      }

      // Resolve the absolute `ib` binary path (agy hook dispatch + write-pid
      // need it). Same path-safety check that gates the spawn-side launch.
      const { resolveIbBinaryPath } = await import("./codex-spawn");
      const { isCodexSafeBinaryPath } = await import("./codex-config");
      const agyIbBinaryPath = resolveIbBinaryPath();
      if (!agyIbBinaryPath) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "Error: agy resume requires an absolute path to the `ib` binary, but `ib` is not on PATH. Install ib and ensure it is reachable via PATH before resuming an agy agent.",
        };
      }
      if (!isCodexSafeBinaryPath(agyIbBinaryPath)) {
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: Unsafe ib binary path for agy resume: ${JSON.stringify(agyIbBinaryPath)} contains quotes, backslashes, or control characters. Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
        };
      }

      // Regenerate BOTH worktree files unconditionally: permission edits to the
      // agent-type .md take effect on resume, and a file the agent tampered
      // with is overwritten with the canonical boundary (§4.5).
      const { writeAgyWorktreeFiles, buildAgyResumeContent } = await import("./agy-spawn");
      const { ensureAgyTrustedWorkspace } = await import("./agy-config");
      const { detectRole } = await import("./hooks/session-start");
      const agyResumeCtx = detectRole(workPath, {
        id: agent.id,
        model: agent.meta.model,
        manager: agent.meta.manager ?? null,
        worker: agent.meta.worker === true,
        agentType: agent.meta.agentType,
        spawned_by: agent.meta.spawned_by ?? undefined,
        // Resume must describe the policy frozen in this agent's metadata,
        // not today's type files or the detectRole defaults.
        sandbox: agent.meta.sandbox,
      }, agent.id);
      try {
        await writeAgyWorktreeFiles(workPath, agyResumeCtx, {
          ibBinaryPath: agyIbBinaryPath,
          agentId: agent.id,
        });
      } catch (err) {
        await logAgent(agentDir, `[resume] could not regenerate agy worktree files: ${(err as Error)?.message ?? String(err)}`);
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: could not regenerate agy worktree files: ${(err as Error)?.message ?? String(err)}`,
        };
      }

      // D5: re-trust the worktree before the tmux session starts. agy rewrites
      // settings.json itself on every trust/settings change, so an entry from
      // the first spawn may have been dropped; re-adding it is idempotent.
      try {
        await ensureAgyTrustedWorkspace(realpathSync(workPath));
      } catch (err) {
        await logAgent(agentDir, `[resume] could not pre-trust agy workspace: ${(err as Error)?.message ?? String(err)}`);
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: could not pre-trust agy workspace: ${(err as Error)?.message ?? String(err)}`,
        };
      }

      // Resume-time dispatcher precheck (same fail-closed rationale as spawn).
      // Routed through dispatcherDryRunSpawnCtx with cwd=workPath so the runtime
      // handlers resolve agentsDir from the worktree cwd.
      const agyPrecheckEvents = ["agy-pre-tool-use", "agy-pre-invocation", "agy-stop"];
      for (const event of agyPrecheckEvents) {
        const result = await dispatcherDryRunSpawnCtx.run(
          [agyIbBinaryPath, "hooks", event, agent.id, "--dry-run"],
          workPath,
        );
        if (result.exitCode !== 0) {
          const errMsg = result.stderr.trim() || `dispatcher precheck failed with exit code ${result.exitCode}`;
          await logAgent(agentDir, `[resume] agy dispatcher precheck failed for ${event}: ${errMsg}`);
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `Error: agy dispatcher precheck failed (${event}): ${errMsg}`,
          };
        }
      }

      // Build resume.sh via the shared agy builder (mirrors start.sh). Re-pass
      // --model (agy resume does not remember it — §17.6) and the effort rule.
      const agyResumeContent = buildAgyResumeContent({
        agentId: agent.id,
        ibBinaryPath: agyIbBinaryPath,
        agentDir,
        agyModel: modelFlagValue,
        effort: resumeEffort || undefined,
        conversationId,
        absMetaJson: join(agentDir, "meta.json"),
        absExitScript,
        absAgentLog: join(agentDir, "agent.log"),
        absStderrLog: join(agentDir, "claude.stderr.log"),
        sandboxEnabled: frozenConfig.enabled,
        sandboxScriptPreamble: preparedResumeSandbox ? sandboxResumePreamble : undefined,
        worktreeHooks: resumeHooks,
        sandboxExecPrefix: preparedResumeSandbox ? sandboxResumeLaunchPrefix.trimEnd() : undefined,
      });
      await Bun.write(resumeScript, agyResumeContent);
      await chmod(resumeScript, 0o755);
    } else {
      // ── Claude resume branch ──────────────────────────────────────────────
      // Read session_id from meta.json
      const sessionId = agent.meta.session_id;
      if (!sessionId || sessionId === "null") {
        return { ok: false, exitCode: 1, stdout: "", stderr: "No session_id found in meta.json" };
      }

      // Validate session_id before shell interpolation
      if (!isValidSessionId(sessionId)) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid session ID: ${sessionId}` };
      }

      // Build claude args
      let claudeArgs = "";
      if (modelFlagValue) {
        claudeArgs = claudeArgs ? `${claudeArgs} --model ${modelFlagValue}` : `--model ${modelFlagValue}`;
      }
      // Re-apply the persisted reasoning effort so a resumed claude agent keeps
      // its --effort setting (twin of the --model re-application above). Empty
      // for legacy agents with no meta.effort → no flag, matching pre-effort
      // behavior. This branch is claude-only (codex resume is the sibling
      // `if` above), so no CLI gate is needed here.
      if (resumeEffort) {
        claudeArgs = claudeArgs ? `${claudeArgs} --effort ${resumeEffort}` : `--effort ${resumeEffort}`;
      }
      // Enabled mode may bypass Claude's native permission layer because the
      // itsybitsy kernel wrapper is active. Disabled mode adds no permission
      // flag: the explicit PreToolUse hook returns allow/deny for every call,
      // suppressing native prompts while enforcing the generated policy.
      if (preparedResumeSandbox !== null) {
        claudeArgs = claudeArgs
          ? `${claudeArgs} --dangerously-skip-permissions`
          : "--dangerously-skip-permissions";
      }

      // Worktree:false Claude agents cannot safely install agent-specific hooks
      // in the shared repository settings. Their isolated settings file is
      // passed explicitly on every spawn/resume (including coordinator rehire).
      if (agent.meta.worktree === false || agent.meta.agentType === REPO_COORDINATOR_TYPE) {
        let isolatedSettings: string;
        try {
          isolatedSettings = await ensureIsolatedClaudeSettings(
            agent.repoPath,
            agentDir,
            agent.id,
            agent.meta,
          );
        } catch (err) {
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `Cannot resume worktree:false Claude agent: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        claudeArgs = claudeArgs
          ? `${claudeArgs} --settings ${shellQuote(isolatedSettings)}`
          : `--settings ${shellQuote(isolatedSettings)}`;
      }

      // Shared-repo hooks authenticate through the recorded Claude PID. Have
      // the exact child that will exec into Claude record its own PID before
      // exec, so SessionStart cannot race the parent script's write. /bin/sh,
      // sandbox-exec, and Claude all replace one another in-place; $! remains
      // the same process targeted by wait/signals and stored in metadata.
      const resumeClaudeCommand = `${sandboxResumeLaunchPrefix}claude --resume "${sessionId}" ${claudeArgs}`;
      const resumeLaunchCommand = usesClaudePidBootstrap
        ? buildClaudePidBootstrapCommand(agent.id, resumeClaudeCommand, trustedClaudeIbCommand!)
        : resumeClaudeCommand;

      // Shell-quote all paths for safe interpolation
      const qAbsExitScript = shellQuote(absExitScript);

      // Write resume.sh
      const qMetaJson = shellQuote(join(agentDir, "meta.json"));
      const qAgentLog = shellQuote(join(agentDir, "agent.log"));
      const qResumeStderrLog = shellQuote(join(agentDir, "claude.stderr.log"));
      const resumeContent = `${runtimeNames.AGENT_LAUNCH_HEADER}
# Clear Claude Code nesting detection so agents can start their own claude process
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
# Suppress the "How is Claude doing?" feedback survey for spawned agents
export CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1

AGENT_LOG=${qAgentLog}
STDERR_LOG=${qResumeStderrLog}
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [resume.sh] $1" >> "$AGENT_LOG"; }${sandboxResumePreamble}${resumeHooks}

log "Starting claude --resume ${sessionId} ${claudeArgs}"
log "PWD=$(pwd) which_claude=$(which claude 2>&1)"

# Ignore SIGHUP for the lifetime of this script. When resume is triggered from
# inside another tmux pane (the ib-coordinator, another agent, or a watchdog
# spawned from one), that launcher pane's pty can deliver a SIGHUP to this fresh
# process group as it churns/redraws/closes. The old kill-on-HUP trap turned that
# stray signal into an exit-129 crash-resume loop. SIG_IGN is inherited by the
# claude child, so this protects both halves. setsid (below) is the belt to this
# suspenders — it gives claude its own session so the pty SIGHUP can't reach it
# at all, but the trap stands alone on hosts where setsid is unavailable.
trap '' HUP
log "SIGHUP ignored (resume insulated from launcher pane teardown)"

# Start Claude in background and capture PID. Stderr is redirected to a sidecar
# file so we can tail it into agent.log on exit (helps diagnose crashes / 429s).
# Launch under setsid when present so claude leads its own session, fully
# detached from the launcher's controlling terminal. setsid execs in place
# (no fork) when it is not already a process-group leader — which holds here:
# this script runs non-interactively with job control off (no \`set -m\`), so the
# backgrounded setsid stays in the script's process group rather than leading
# its own. So \$! still refers to claude and wait/kill behave identically to the
# bare launch. Fall back to a plain background launch on hosts lacking setsid
# (e.g. macOS, where setsid is absent — the inherited SIG_IGN above covers it).
: > "$STDERR_LOG"
if command -v setsid >/dev/null 2>&1; then
    SETSID=setsid
else
    SETSID=none
fi
if [[ "$SETSID" == "setsid" ]]; then
    setsid ${resumeLaunchCommand} 2> "$STDERR_LOG" &
else
    ${resumeLaunchCommand} 2> "$STDERR_LOG" &
fi
CLAUDE_PID=$!
log "Claude PID: $CLAUDE_PID (setsid=$SETSID)"
trap 'log "script received SIGTERM; sending SIGTERM to Claude PID=$CLAUDE_PID"; kill $CLAUDE_PID 2>/dev/null' TERM
trap 'log "script received SIGINT; sending SIGINT to Claude PID=$CLAUDE_PID"; kill -INT $CLAUDE_PID 2>/dev/null' INT

# Store PID in meta.json — route through "ib write-pid" which uses
# mutateAgentMeta + the meta-lock (HIGH 2 from the Phase 4 review).
META_JSON=${qMetaJson}
${usesClaudePidBootstrap ? `# The launch child stored this exact PID before exec, so SessionStart could not race it.` : `if [[ -f "$META_JSON" ]]; then
    ib write-pid ${shellQuote(agent.id)} "$CLAUDE_PID" || log "write-pid failed (exit=$?); meta.json claude_pid not set"
fi`}

# Wait for Claude to complete
wait $CLAUDE_PID
EXIT_CODE=$?
SIGNAL=$(kill -l $EXIT_CODE 2>/dev/null || echo "none")
log "Claude exited: code=$EXIT_CODE signal=$SIGNAL"

# Annotate common exit codes so the cause is obvious in agent.log.
case $EXIT_CODE in
    0)   log "exit=0 → clean exit" ;;
    1)   log "exit=1 → generic claude error (check stderr tail below)" ;;
    2)   log "exit=2 → claude usage / argument error" ;;
    127) log "exit=127 → command not found ('claude' missing from PATH?)" ;;
    129) log "exit=129 → SIGHUP (tmux pane closed or controlling terminal lost)" ;;
    130) log "exit=130 → SIGINT (Ctrl-C)" ;;
    137) log "exit=137 → SIGKILL (likely OOM kill or 'kill -9'; check Console.app for 'low memory')" ;;
    139) log "exit=139 → SIGSEGV (claude segfault)" ;;
    143) log "exit=143 → SIGTERM (graceful kill, e.g. ib retire / pause)" ;;
    *)   log "exit=$EXIT_CODE → unrecognized; SIGNAL=$SIGNAL" ;;
esac

# If Claude exited non-cleanly and wrote anything to stderr, dump the tail into
# agent.log so the post-mortem doesn't depend on the (now-dying) tmux pane.
if [[ "$EXIT_CODE" -ne 0 && -s "$STDERR_LOG" ]]; then
    log "── claude stderr (last 50 lines) ──"
    tail -n 50 "$STDERR_LOG" >> "$AGENT_LOG"
    log "── end claude stderr ──"
fi

# Run exit check
${qAbsExitScript}
`;
      await Bun.write(resumeScript, resumeContent);
      await chmod(resumeScript, 0o755);
    }

    // Create the same queue directory a fresh spawn provides before launch.
    await mkdir(agentOutboxDir(agent), { recursive: true });

    // Ensure tmux server is running
    const startServerResult = await nukeResumeSpawnCtx.run(["tmux", "start-server"]);
    if (startServerResult.exitCode !== 0) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "Could not start tmux server" };
    }

    await logAgent(agentDir, `[resume] Creating tmux session '${tmuxSession}' in ${workPath}`);

    // Rehire and targeted sandbox refresh both resume a coordinator at its layout width.
    // Route through getTmuxWidthForAgent so all agent-tmux sizing flows through
    // one helper.
    const resumeTmuxWidth = await getTmuxWidthForAgent(
      agent.meta.agentType === REPO_COORDINATOR_TYPE,
    );
    const setupLogStart = worktreeHooks.length ? Bun.file(join(agentDir, "agent.log")).size : 0;
    if (!await mutateAgentMeta(agentDir, (meta) => {
      if (repoCodexLaunchId) meta.repo_codex_startup = { launchId: repoCodexLaunchId, phase: "starting" };
      delete meta.claude_pid;
      delete meta.claude_pid_epoch;
    })) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "Could not prepare agent metadata for resume" };
    }
    if (opts?.brokered && !await verifyBrokeredResumeWorktree(agent, repoDir)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Git worktree verification changed before brokered resume of '${agent.id}'. Use an operator terminal to inspect it.` };
    }
    const tmuxResult = await nukeResumeSpawnCtx.run([
      "tmux", "new-session", "-d",
      ...(repoCodexLaunchId ? ["-P", "-F", REPO_CODEX_PANE_FORMAT] : worktreeHooks.length ? ["-P", "-F", "#{pane_id}"] : []),
      "-x", String(resumeTmuxWidth), "-s", tmuxSession, "-c", workPath,
      ...(repoCodexLaunchId ? repoCodexLaunchCommand(resumeScript, repoCodexLaunchId) : [shellQuote(resumeScript)]),
    ]);
    if (tmuxResult.exitCode !== 0) {
      await logAgent(agentDir, `[resume] tmux new-session failed: exit=${tmuxResult.exitCode} stderr=${tmuxResult.stderr}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: `Could not create tmux session '${tmuxSession}'` };
    }
    const setupError = await waitForWorktreeHooks(worktreeHooks, tmuxResult.stdout.trim(), nukeResumeSpawnCtx, agentDir, setupAttempt, setupLogStart);
    if (setupError) {
      await logAgent(agentDir, `[resume] ${setupError}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: setupError };
    }
    if (agent.meta.transcript) {
      const resumedId = resumeCli === "agy" ? agent.meta.agy_conversation_id :
        isCodexBackedCli(resumeCli) ? agent.meta.codex_session_id : agent.meta.session_id;
      if (resumedId) await recordResumedTranscript(agentDir, resumedId);
    }
    // pane-died hook fires on every pane termination (graceful or otherwise)
    // as a backstop for the case where resume.sh itself dies before reaching
    // its exit-log line. See the new-agent path for the matching comment.
    const resumePaneDiedHook = `run-shell "echo '[tmux pane-died] session=#{session_name} pane_dead_status=#{pane_dead_status} pane_dead_signal=#{pane_dead_signal}' >> ${shellQuote(join(agentDir, "agent.log"))}"`;
    const nudgePrompt = "Resume your work, or end with 'WAITING' or 'I HAVE COMPLETED THE GOAL' as your final line.";
    const message = opts?.resumeNotice ? `${opts.resumeNotice} ${nudgePrompt}` : nudgePrompt;
    const repoCodexPane = repoCodexLaunchId
      ? parseRepoCodexPane(tmuxResult.stdout, tmuxSession, repoCodexLaunchId)
      : undefined;

    if (repoCodexLaunchId) {
      const launch = repoCodexPane;
      try {
        if (!launch) throw new Error("Could not identify the repo Codex coordinator pane");
        await configureRepoCodexPane(nukeResumeSpawnCtx.runner, launch, agentDir, resumePaneDiedHook);
        await startRepoCodexConversation(nukeResumeSpawnCtx.runner, launch, agentDir, `[sent by watchdog]: ${message}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (await stopUnverifiedRepoCodexPane(nukeResumeSpawnCtx, launch, agentDir, repoCodexLaunchId)) {
          await logAgent(agentDir, `[resume] ${message}`);
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: message };
      }
    } else {
      await nukeResumeSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "history-limit", "50000"]);
      await nukeResumeSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "remain-on-exit", "on"]);
      // The dashboard sizes the session to the saved pane width.
      await nukeResumeSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "window-size", "manual"]);
      await nukeResumeSpawnCtx.run(["tmux", "set-hook", "-t", tmuxSessionTarget(tmuxSession), "pane-died", resumePaneDiedHook]);
      await logAgent(agentDir, "[resume] tmux session created, running autoAcceptWorkspaceTrust");
      await autoAcceptWorkspaceTrust(tmuxSession);
      await logAgent(agentDir, "[resume] startup checks completed, verifying tmux before watchdog startup");
      const verifyResult = await nukeResumeSpawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
      if (verifyResult.exitCode !== 0) {
        const stderr = `Could not verify tmux session '${tmuxSession}' before starting its watchdog. Use 'ib look ${agent.id}' to view output`;
        await logAgent(agentDir, `[resume] ${stderr}`);
        return { ok: false, exitCode: 1, stdout: "", stderr };
      }
      await writeAgentState(agentDir, "running");
    }

    await updateAgentTransient(agentDir, (cur) => ({
      ...cur,
      last_restarted_at_ms: Date.now(),
      restart_compact_escape_sent_at_ms: null,
    }));

    // Note: a freshly-resumed agent whose prior transcript already exceeds
    // `autoCompactThreshold` won't receive `/compact` on the per-agent watchdog's
    // first tick because `createTracker()` initializes `lastCompactCheckMs` to
    // `nowFn()`, giving every new tracker a `COMPACT_CHECK_COOLDOWN_MS` grace
    // period before the first eligibility check.

    try {
      await startAgentWatchdog(nukeResumeSpawnCtx, agent, agentDir, resumeDelayOverrideMs !== null);
    } catch (error) {
      const stderr = await unwindWatchdogLaunch(
        nukeResumeSpawnCtx, agentDir, tmuxSession, repoCodexLaunchId, repoCodexPane, error, opts?.brokered ? agent : undefined,
      );
      await logAgent(agentDir, `[resume] ${stderr}`);
      return { ok: false, exitCode: 1, stdout: "", stderr };
    }

    if (!repoCodexLaunchId) {
      const nudgeDelayMs = resumeDelayOverrideMs !== null ? resumeDelayOverrideMs : 100;
      if (nudgeDelayMs > 0) await Bun.sleep(nudgeDelayMs);
      const nudgeResult = await sendMessage(agent, message, { fromAgent: WATCHDOG_SENTINEL });
      if (!nudgeResult.ok) {
        await logAgent(agentDir, `[resume] nudge delivery failed: ${nudgeResult.stderr}`);
      }
    }
    await logAgent(agentDir, "[resume] Agent resumed, nudge sent");
    return { ok: true, exitCode: 0, stdout: `Use 'ib look ${agent.id}' to view output`, stderr: "" };
  } finally {
    // Clear the op marker on every return path (the body above has many early
    // returns). On most paths the dir exists and the marker — if it's still
    // ours — is cleared. Safe regardless of the dir's fate: clearAgentOperation
    // is ENOENT-safe (updateAgentTransient's best-effort try/catch no-ops on a
    // missing dir) AND compare-and-swap (it only nulls a marker whose pid is
    // ours). So the coordinator path — where resetCoordinator removes the dir
    // and the success path respawns it — clears safely whether the dir was
    // removed, recreated, or its marker was age-reclaimed by another op.
    await clearAgentOperation(agentDir);
  }
}

/** Override the respawn detach runner (for testing) */
let respawnDetachOverride: ((agent: Agent) => Promise<void>) | null = null;

/** Override for testing — sets a synchronous in-process executor instead of detaching */
export function setRespawnDetachRunner(fn: (agent: Agent) => Promise<void>): void {
  respawnDetachOverride = fn;
}

/** Reset the respawn detach runner */
export function resetRespawnDetachRunner(): void {
  respawnDetachOverride = null;
}

/**
 * Native respawn implementation — used by the `/respawn` and `/restart`
 * slash commands.
 *
 * The agent runs `ib respawn` from inside its own Claude session. We CAN'T
 * do the kill-and-restart inline because killing this agent's tmux session
 * would kill the very process executing the command. Instead we launch a
 * detached worker — a fresh, untracked tmux session that runs
 * `ib respawn-self <id>`. That worker survives the agent's session being
 * torn down, performs the kill-and-restart, then exits.
 *
 * For coordinators: the worker calls the existing reset path (full nuke +
 * `newAgent` with `type: REPO_COORDINATOR_TYPE`). The new coordinator's
 * `settings.local.json` is rebuilt from current sources (hardcoded constants
 * + `_all.md` + `repo-coordinator.md`), so edits to those files take effect.
 *
 * For non-coordinator agents: the worker calls `pauseAgent` (which kills
 * the existing claude process and tmux session) then `resumeAgent` (which
 * starts a fresh `claude --resume <session-id>` in the same worktree).
 * SessionStart fires on the resumed session and re-reads the current
 * agent-type `.md` body, so edits to `worker.md`, `manager.md`, etc. take
 * effect.
 *
 * For `@system` (system coordinator): the worker calls
 * `restartSystemCoordinator()`. This is rare — the system coordinator can
 * already be restarted from the dashboard `R` key — but supporting it from
 * the slash command keeps the UX uniform.
 */
export async function respawnAgent(agent: Agent): Promise<IbCommandResult> {
  // Confirm the agent's directory still exists; respawning a stale ID is a
  // common mistake and returning a clear error beats a hanging detached
  // worker.
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (!dirExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  await logAgent(agentDir, "[respawn] scheduling detached restart");

  // Test override path: tests want to drive respawnSelf synchronously to
  // observe the kill-and-restart steps without spawning a real subprocess.
  if (respawnDetachOverride) {
    await respawnDetachOverride(agent);
    return { ok: true, exitCode: 0, stdout: `Respawn scheduled for ${agent.id}`, stderr: "" };
  }

  // Validate the agent ID before interpolating it into a shell command.
  // `isValidAgentId` accepts alphanumeric + hyphens + underscores, which is
  // a subset of safe shell tokens — no quoting needed below.
  if (!isValidAgentId(agent.id)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid agent ID: ${agent.id}` };
  }

  // Spawn a detached worker by asking tmux to start a fresh, untracked
  // session. The worker runs `ib respawn-self <id>` and inherits no file
  // descriptors from the agent's tmux pane, so when the agent's session is
  // killed the worker is untouched. A short sleep before the actual work
  // gives this Claude turn time to finish rendering its tool result so the
  // user sees the "scheduled" message before the pane disappears.
  //
  // We name the detached session deterministically (`ib-respawn-<id>`) so a
  // stuck worker is easy to find. `-d` keeps it backgrounded; the worker
  // exits when the shell command completes.
  const detachSession = `ib-respawn-${agent.id}`;
  const command = `sleep 1; ib respawn-self ${agent.id}`;
  const result = await nukeResumeSpawnCtx.run([
    "tmux", "new-session", "-d", "-c", agent.repoPath, "-s", detachSession, command,
  ]);
  if (result.exitCode !== 0) {
    await logAgent(agentDir, `[respawn] failed to launch detached worker: ${result.stderr.trim()}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to schedule respawn: ${result.stderr.trim() || "tmux new-session failed"}` };
  }

  // remain-on-exit off so the detached session disappears the moment the
  // worker exits — no zombie session cluttering `tmux ls`.
  await nukeResumeSpawnCtx.run([
    "tmux", "set-option", "-t", tmuxSessionTarget(detachSession), "remain-on-exit", "off",
  ]);

  return {
    ok: true,
    exitCode: 0,
    stdout: `Respawn scheduled for ${agent.id} — this session will exit shortly`,
    stderr: "",
  };
}

/**
 * The "worker half" of respawn — runs in a detached tmux session spawned
 * by `respawnAgent`. Performs the actual kill-and-restart so it survives
 * its own target's tmux session being torn down.
 *
 * For coordinators, delegates to `resetCoordinator`. For non-coordinator
 * agents, pauses then resumes — `resumeAgent` re-execs `claude --resume`
 * which re-fires the SessionStart hook so the latest agent-type `.md`
 * content is injected into the new conversation.
 */
export async function respawnSelf(agent: Agent): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (!dirExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  await logAgent(agentDir, "[respawn-self] starting kill-and-restart");

  // Per-repo coordinator: full reset. resetCoordinator() handles teardown
  // and respawn via newAgent, which rebuilds settings.local.json from
  // current `_all.md` + `repo-coordinator.md` sources.
  if (agent.meta.agentType === REPO_COORDINATOR_TYPE) {
    const result = await resumeAgent(agent);
    await logAgent(agentDir, `[respawn-self] coordinator reset complete: ${result.ok ? "ok" : "failed: " + result.stderr}`);
    if (result.ok) {
      // Telegram ack so a user who triggered /respawn from their phone sees
      // confirmation. Writes to the outbox; the dispatcher running in
      // `ib watch` picks it up and forwards. No-op if Telegram isn't
      // configured. We await it so the file write completes before the
      // detached `respawn-self` worker exits — telegramSend caps at ~1s.
      //
      // The ack lives here (in respawnSelf, the detached `/respawn` worker)
      // rather than in resetCoordinator so the dashboard `R` key — which
      // calls resetCoordinator directly via resumeAgent — does NOT trigger
      // a Telegram ping. A user pressing R is already looking at the
      // dashboard and doesn't need the notification.
      try {
        await telegramSend("Coordinator has been respawned with a clean session.");
      } catch (err) {
        await logAgent(agentDir, `[respawn-self] telegram ack failed: ${err}`);
      }
    }
    return result;
  }

  // Non-coordinator agent: pause (kills tmux + claude) then resume (starts
  // fresh claude --resume in the same worktree, re-firing SessionStart).
  //
  // pauseAgent rejects already-stopped agents. That's fine — if a previous
  // respawn attempt failed mid-flight and left the agent stopped, we fall
  // through to resumeAgent directly.
  if (agent.state !== "stopped") {
    const pauseResult = await pauseAgent(agent);
    if (!pauseResult.ok) {
      await logAgent(agentDir, `[respawn-self] pause failed: ${pauseResult.stderr}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: `Respawn pause failed: ${pauseResult.stderr}` };
    }
  } else {
    await logAgent(agentDir, "[respawn-self] agent already stopped, skipping pause");
  }

  const resumeResult = await resumeAgent(agent);
  if (!resumeResult.ok) {
    await logAgent(agentDir, `[respawn-self] resume failed: ${resumeResult.stderr}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: `Respawn resume failed: ${resumeResult.stderr}` };
  }

  await logAgent(agentDir, "[respawn-self] respawn complete");
  return { ok: true, exitCode: 0, stdout: `Respawned ${agent.id}`, stderr: "" };
}

/** True when a captured Claude pane shows the session is up and running (the
 *  version logo or the injected [USER TASK] marker), i.e. no startup permission
 *  prompt is blocking startup. */
function isClaudeReadyPane(output: string): boolean {
  return output.includes("Claude Code v") || output.includes("[USER TASK]");
}

/**
 * One-line "what changed" summary for the `ib sandbox refresh` agent.log entry.
 * Per list, reports how many entries were added and removed relative to the old
 * frozen block; scalars report `old→new`. Cheap set math on canonical strings —
 * the paths were already canonicalized identically on both sides.
 */
function summarizeSandboxRefresh(
  oldSandbox: SandboxConfig,
  oldPaths: PathsConfig,
  newSandbox: SandboxConfig,
  newPaths: PathsConfig,
): string {
  const listDelta = (before: readonly string[], after: readonly string[]): string => {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    const added = after.filter((entry) => !beforeSet.has(entry)).length;
    const removed = before.filter((entry) => !afterSet.has(entry)).length;
    return added === 0 && removed === 0 ? "unchanged" : `+${added}/-${removed}`;
  };
  return [
    `enabled ${oldSandbox.enabled}→${newSandbox.enabled}`,
    `rawAllow ${listDelta(oldSandbox.rawAllow, newSandbox.rawAllow)}`,
    `domains ${listDelta(oldSandbox.domains, newSandbox.domains)}`,
    `allowRead ${listDelta(oldPaths.allowRead, newPaths.allowRead)}`,
    `allowWrite ${listDelta(oldPaths.allowWrite, newPaths.allowWrite)}`,
    `deny ${listDelta(oldPaths.deny, newPaths.deny)}`,
  ].join("; ");
}

type SandboxRefreshMetaMutator = typeof mutateAgentMeta;
type SandboxRefreshPauser = typeof pauseAgent;
type SandboxRefreshSealRestorer = (
  repoId: string,
  agentId: string,
  record: SealRecord | null,
) => Promise<void>;

let sandboxRefreshMetaMutateOverride: SandboxRefreshMetaMutator | null = null;
let sandboxRefreshSealRestoreOverride: SandboxRefreshSealRestorer | null = null;
let sandboxRefreshPauseOverride: SandboxRefreshPauser | null = null;

export function setSandboxRefreshMetaMutateForTesting(fn: SandboxRefreshMetaMutator | null): void {
  sandboxRefreshMetaMutateOverride = fn;
}

export function setSandboxRefreshSealRestoreForTesting(fn: SandboxRefreshSealRestorer | null): void {
  sandboxRefreshSealRestoreOverride = fn;
}

export function setSandboxRefreshPauseForTesting(fn: SandboxRefreshPauser | null): void {
  sandboxRefreshPauseOverride = fn;
}

async function restoreSealSnapshot(
  repoId: string,
  agentId: string,
  record: SealRecord | null,
): Promise<void> {
  if (sandboxRefreshSealRestoreOverride) {
    await sandboxRefreshSealRestoreOverride(repoId, agentId, record);
    return;
  }
  if (record === null) {
    await deleteSealRecord(repoId, agentId);
    return;
  }
  const destination = sealPath(repoId, agentId);
  const tmp = `${destination}.tmp.${process.pid}.${crypto.randomUUID()}`;
  await mkdir(dirname(destination), { recursive: true });
  try {
    await Bun.write(tmp, JSON.stringify(record, null, 2));
    await rename(tmp, destination);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Derive sandbox and paths as at spawn. Merge `_all`, `_non_coordinator`
 * (unless a coordinator), and the type. Anchor relative entries at the
 * repo's root, canonicalize, and check for repo containment. Used by
 * `ib sandbox refresh` and by a move, whose agent arrives with the other
 * machine's frozen paths. The error says what is wrong, without a prefix.
 */
export async function deriveTypePolicy(typeName: string, repoPath: string):
  Promise<{ sandbox: SandboxConfig; paths: PathsConfig; warnings: string[] } | { error: string }> {
  let allLayer: AgentType | undefined;
  try { allLayer = await loadAgentType("_all"); } catch { /* optional floor layer */ }
  let nonCoordLayer: AgentType | undefined;
  if (!isCoordinatorType(typeName)) {
    try { nonCoordLayer = await loadAgentType("_non_coordinator"); } catch { /* optional layer */ }
  }
  let typeDef: AgentType;
  try {
    typeDef = await loadAgentType(typeName);
  } catch (err) {
    return { error: `could not load agent-type '${typeName}': ${err instanceof Error ? err.message : String(err)}` };
  }
  const merged = mergeSandboxLayerConfigs([allLayer, nonCoordLayer, typeDef]);
  const repoRoot = (await resolveGitRoot(repoPath)) || repoPath;
  // Same SAFETY gate as newAgent: a relative climb to `/` or the home root is
  // an error, caught before anchoring erases the relative origin.
  const escapes = findRelativeEscapes(merged.paths, repoRoot, userHome());
  if (escapes.length > 0) {
    const detail = escapes.map((e) => `"${e.entry}" → ${e.resolved}`).join(", ");
    return { error: `relative paths entry ${detail} climbs out to the filesystem root or your home directory; a fully-open grant must be explicit — write "/" or "~" in the paths block if that is intended.` };
  }
  let paths: PathsConfig;
  try {
    paths = canonicalizePathsConfig(anchorRelativePaths(merged.paths, repoRoot), userHome());
  } catch (err) {
    return { error: `paths policy for '${typeName}' is invalid: ${err instanceof Error ? err.message : String(err)}` };
  }
  const containment = checkPathsRepoContainment(paths, repoRoot);
  if (containment.error) return { error: containment.error };
  return { sandbox: merged.sandbox, paths, warnings: containment.warnings };
}

/**
 * `policy` with an agent's grants added. A deny entry still wins over a grant.
 * Throws when a grant is not a usable path or names another agent's files.
 */
function policyWithGrants(
  policy: { sandbox: SandboxConfig; paths: PathsConfig },
  grants: PolicyGrants,
  repoRoot: string,
): { sandbox: SandboxConfig; paths: PathsConfig } {
  const union = (list: string[], added: string[]) => [...new Set([...list, ...added])];
  const paths = canonicalizePathsConfig({
    allowRead: union(policy.paths.allowRead, grants.allowRead),
    allowWrite: union(policy.paths.allowWrite, grants.allowWrite),
    deny: policy.paths.deny,
  }, userHome());
  const { error } = checkPathsRepoContainment(paths, repoRoot);
  if (error) throw new Error(error);
  return { sandbox: { ...policy.sandbox, domains: union(policy.sandbox.domains, grants.domains) }, paths };
}

function repoCoordinatorHooks(agentId: string) {
  return buildHooksBlock({
    agentId,
    includeStop: true,
    interceptMatcher: COORDINATOR_INTERCEPT_MATCHER,
    sessionStartIncludesAgentId: true,
    identityDependentHooksIncludeAgentId: true,
  });
}

/** The isolated policy that a targeted refresh would resume. Only a missing
 * file can be reconstructed. Unreadable settings cannot stand for empty denies. */
export async function readCoordinatorToolLists(agent: Agent, agentDir: string): Promise<{ allow: string[]; deny: string[] }> {
  const path = join(agentDir, ".claude", "settings.local.json");
  const settings = await Bun.file(path).json().catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw new Error(`Cannot read settings.local.json: ${watchdogError(error)}`);
  });
  const permissions = settings?.permissions;
  const stringList = (list: unknown): list is string[] => Array.isArray(list) && list.every(entry => typeof entry === "string");
  if (settings !== undefined && (!stringList(permissions?.allow) || !stringList(permissions?.deny))) {
    throw new Error("Invalid coordinator permissions in settings.local.json");
  }
  if (metadataCliOrClaude(agent.meta.model) === "claude") {
    if (settings && (settings.disableAllHooks === true || !Bun.deepEquals(settings.hooks, repoCoordinatorHooks(agent.id)) ||
        !hasMandatoryCoordinatorDenies(permissions.deny))) {
      throw new Error("Missing or invalid coordinator hooks or mandatory denies in settings.local.json");
    }
    return permissions ?? (await buildPerRepoCoordinatorSettings()).permissions;
  }
  const { loadCodexEffectivePermissions } = await import("./hooks/codex-pre-tool-use");
  return loadCodexEffectivePermissions({ agentDir, agentType: REPO_COORDINATOR_TYPE, worktreePath: agent.repoPath }, true);
}

interface CoordinatorTools<T = void> {
  patterns: string[];
  subjects?: readonly DenialSubject[];
  save: () => Promise<T>;
}

/** Check the entire batch before writing. Widening a grant to Bash(git:*)
 * must still check a selected git push against a newly denied subcommand. */
async function saveCoordinatorTools<T>(agent: Agent, agentDir: string, tools: CoordinatorTools<T>): Promise<T> {
  const { deny } = await readCoordinatorToolLists(agent, agentDir);
  const { toolMatchesPattern } = await import("./hooks/agent-path");
  const subjects = tools.subjects?.filter(subject => subject.kind === "tool") ?? [];
  const refused = "A coordinator deny rule covers the selected tool";
  for (const { tool, invoked, command } of subjects) {
    if (deny.some(entry => entry === invoked || toolMatchesPattern(tool, { command }, entry))) throw new Error(refused);
  }
  for (const pattern of tools.patterns) {
    // Direct grants and non-dashboard callers may have only a pattern.
    if (subjects.some(({ tool, command }) => toolMatchesPattern(tool, { command }, pattern))) continue;
    const bash = /^Bash\((.+)\)$/.exec(pattern);
    const command = bash?.[1]?.replace(/:\*$/, "");
    if (deny.some(entry => toolMatchesPattern(bash ? "Bash" : pattern, { command }, entry))) throw new Error(refused);
  }
  // Claude reuses any existing file. Generate its full policy before a grant
  // can create a file with permissions alone. Codex reads a grants-only file.
  if (metadataCliOrClaude(agent.meta.model) === "claude") {
    await ensureIsolatedClaudeSettings(agent.repoPath, agentDir, agent.id, agent.meta);
  }
  return tools.save();
}

/** The dashboard's b action writes the same isolated file as DENIALS. */
export async function grantCoordinatorTool<T>(agent: Agent, pattern: string, save: () => Promise<T>): Promise<T> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  await using handoff = await acquireWatchdogHandoff(agentDir);
  if (!handoff) throw new Error(watchdogHandoffBusy(agent.id).stderr);
  const { meta } = await readAgentMeta(agentDir, true);
  if (!meta || !sameCoordinatorSession(agent, meta)) throw new Error("The repo coordinator session changed. Reload it and try again.");
  return await saveCoordinatorTools({ ...agent, meta }, agentDir, { patterns: [pattern], save });
}

function sameCoordinatorSession(agent: Agent, meta: AgentMeta): boolean {
  return meta.id === agent.id && meta.agentType === REPO_COORDINATOR_TYPE && meta.worktree === false &&
    meta.model === agent.meta.model && meta.tmux_session === agent.meta.tmux_session &&
    meta.session_id === agent.meta.session_id && meta.codex_session_id === agent.meta.codex_session_id;
}

/** Check eligibility before offering approvals or stopping a coordinator. A
 * targeted refresh needs its exact session because it must never reset it. */
export function sandboxRefreshRefusal(agent: Agent): string | null {
  if (agent.archived) return "The agent is archived";
  const { meta } = agent;
  if (meta.agentType === SYSTEM_COORDINATOR_TYPE || agent.id === "@system" || meta.tmux_session === IB_COORDINATOR_SESSION) {
    return "The system coordinator does not use a per-agent sandbox";
  }
  if (meta.agentType !== REPO_COORDINATOR_TYPE) return null;
  if (meta.worktree !== false) return "A repo coordinator must use the shared checkout";
  if (!isValidTmuxSession(meta.tmux_session)) return "Cannot resume repo coordinator without a valid tmux session name";
  let cli: AgentCli;
  try {
    cli = parseModel(meta.model).cli;
  } catch (error) {
    return String(error);
  }
  if (!isValidModel(meta.model) || !supportsSharedCheckout(cli, meta.agentType)) {
    return `Cannot resume repo coordinator with model '${meta.model}'`;
  }
  const key = cli === "claude" ? "session_id" : "codex_session_id";
  const session = meta[key];
  if (!session || !isValidSessionId(session)) return `Cannot resume repo coordinator without a valid ${key}`;
  // After Claude /clear the hook reports a new transcript, but --resume
  // would still reopen the pre-clear conversation named by session_id.
  if (meta.transcript && meta.transcript.sessionId !== session) {
    return `The repo coordinator's current transcript does not match ${key}. Refresh would resume a different conversation.`;
  }
  return null;
}

/**
 * Re-derive the sandbox and paths, pause a running agent, update the seal
 * and frozen policy, and resume its session. A failed resume leaves it stopped.
 * `opts.grants` is what the user just approved for this agent (DENIALS pane):
 * it joins the agent's stored grants, which every refresh merges into the
 * derived policy. `opts.resumeNotice` replaces what the agent is told.
 */
export async function refreshAgentSandbox(
  agent: Agent,
  opts: { grants?: PolicyGrants; resumeNotice?: string; coordinatorTools?: CoordinatorTools } = {},
): Promise<IbCommandResult> {
  const refusal = sandboxRefreshRefusal(agent);
  if (refusal) return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: ${refusal}` };
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (!dirExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  const typeName = agent.meta.agentType;
  // R replaces the directory under the same id. Re-read the selected session
  // and its grants under the same sibling lock R holds, and keep that lock
  // through the policy change, pause and resume so no reset can interleave.
  const coordinator = typeName === REPO_COORDINATOR_TYPE;
  await using handoff = coordinator ? await acquireWatchdogHandoff(agentDir) : null;
  if (coordinator) {
    if (!handoff) return watchdogHandoffBusy(agent.id);
    // Resume clears the old PID before launch, so a stopped coordinator may
    // legitimately have no PID. Bind to the saved session and checkout.
    const { meta, error } = await readAgentMeta(agentDir, true);
    if (!meta || meta.id !== agent.id) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Cannot verify repo coordinator: ${error ?? "missing or mismatched agent id"}` };
    }
    if (!sameCoordinatorSession(agent, meta)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "The repo coordinator session changed. Reload it and try again." };
    }
    agent = { ...agent, meta };
    const currentRefusal = sandboxRefreshRefusal(agent);
    if (currentRefusal) return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: ${currentRefusal}` };
    // A previous refresh may have started this very same conversation while
    // its confirmation dialog was open. Only confirmed absence can skip pause.
    if (agent.state === "stopped") {
      const probe = await probeTmuxSession(meta.tmux_session);
      if (probe.status !== "missing") {
        const reason = probe.status === "live" ? "has a live tmux session" : `could not be confirmed stopped: ${probe.error}`;
        // A missing server or socket changes the advice only. Neither proves
        // that the session is absent on the coordinator's tmux server.
        const noServer = probe.status === "unknown" &&
          /^(?:no server running on .+|error connecting to .+ \(No such file or directory\))$/.test(probe.error);
        const advice = noServer ? "Start ib watch or a tmux session on the same server, then retry." : "Reload it and try again.";
        return { ok: false, exitCode: 1, stdout: "", stderr: `Repo coordinator '${agent.id}' ${reason}. ${advice}` };
      }
    }
  }
  if (typeof typeName !== "string" || typeName.length === 0) {
    const msg = `sandbox refresh: agent '${agent.id}' has no agentType in meta.json; cannot re-derive from type files`;
    await logAgent(agentDir, `[sandbox refresh] ${msg}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: msg };
  }
  // The re-derivation reads the agent-type FILES, so a missing file is refused
  // by name even when an embedded default of the same name would otherwise load.
  if (!(await agentTypeExists(typeName))) {
    const msg = `sandbox refresh: agent-type file for '${typeName}' is missing; run 'ib init-types' to restore defaults or create ~/.itsybitsy/agent-types/${typeName}.md`;
    await logAgent(agentDir, `[sandbox refresh] ${msg}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: msg };
  }

  // Merge the same layers as newAgent, anchored at this agent's repo.
  // Known limit: if the repo has MOVED since spawn, refresh anchors at the
  // stale `agent.repoPath` silently, mirroring the resume path's own fallback
  // to the recorded repo path.
  const derived = await deriveTypePolicy(typeName, agent.repoPath);
  if ("error" in derived) {
    const msg = `sandbox refresh: ${derived.error}`;
    await logAgent(agentDir, `[sandbox refresh] ${msg}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: msg };
  }
  const grants = mergeGrants(agent.meta.grants, opts.grants);
  const hasGrants = Object.values(grants).some(list => list.length > 0);
  let newPolicy: { sandbox: SandboxConfig; paths: PathsConfig };
  try {
    newPolicy = hasGrants ? policyWithGrants(derived, grants, agent.repoPath) : derived;
    // Without the kernel sandbox codex enforces the paths itself: one it cannot
    // name would leave the agent stopped, so refuse it before the pause.
    if (hasGrants && !newPolicy.sandbox.enabled && isCodexBackedCli(metadataCliOrClaude(agent.meta.model))) {
      const { assertCodexProfilePaths } = await import("./codex-config");
      assertCodexProfilePaths(await resolveAgentCodexPathGrants(newPolicy.paths));
    }
  } catch (err) {
    const msg = `sandbox refresh: could not apply the approved grants: ${err instanceof Error ? err.message : String(err)}`;
    await logAgent(agentDir, `[sandbox refresh] ${msg}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: msg };
  }
  const { sandbox: newSandbox, paths: newPaths } = newPolicy;
  for (const warning of derived.warnings) {
    await logAgent(agentDir, `[sandbox refresh] warning: ${warning}`);
  }

  // Verify the CURRENT meta before changing modes whenever a seal exists.
  // Refresh remains the deliberate recovery path for an enabled legacy agent
  // whose seal is missing, but it never overwrites an existing mismatched seal.
  // Checking existing seals regardless of the current toggle prevents an
  // enabled agent from bypassing verification by editing only enabled to false.
  let sealRepoId: string;
  let oldSealRecord: SealRecord | null;
  try {
    sealRepoId = await getRepoId(agent.repoPath);
    oldSealRecord = await readSealRecordStrict(sealRepoId, agent.id);
    if (oldSealRecord !== null) {
      const verification = await verifyMetaAgainstSealRecord(
        oldSealRecord,
        agent.meta as unknown as Record<string, unknown>,
      );
      if (!verification.ok) {
        const message = `sandbox refused: meta.json does not match the sealed record (${verification.field}); a tampered meta cannot be re-sealed via refresh — nuke and respawn the agent instead`;
        await logAgent(agentDir, `[sandbox refresh] ${message}`);
        return { ok: false, exitCode: 1, stdout: "", stderr: message };
      }
    }
  } catch (err) {
    const message = `sandbox refresh: could not read the protected sealed record for '${agent.id}': ${err instanceof Error ? err.message : String(err)}; retry from an unsandboxed operator session`;
    await logAgent(agentDir, `[sandbox refresh] ${message}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: message };
  }

  // Recheck all selected tools together under the lock. A new deny since
  // selection must refuse the whole batch before any grants or pause.
  if (coordinator) {
    try {
      if (opts.coordinatorTools) await saveCoordinatorTools(agent, agentDir, opts.coordinatorTools);
      else await readCoordinatorToolLists(agent, agentDir);
    } catch (err) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Cannot refresh coordinator settings: ${watchdogError(err)}` };
    }
  }

  const oldSandbox = resolveSandboxConfig({ sandbox: agent.meta.sandbox });
  const oldPaths = resolvePathsConfig(agent.meta.paths);
  const summary = summarizeSandboxRefresh(oldSandbox, oldPaths, newSandbox, newPaths);
  await logAgent(agentDir, `[sandbox refresh] re-derived from agent-type files: ${summary}`);

  // Stop a running process before changing its frozen policy or seal. This
  // prevents an old unsandboxed process from continuing while metadata says
  // the next launch is kernel-sandboxed.
  if (agent.state !== "stopped") {
    const pause = sandboxRefreshPauseOverride ?? (handoff ? pauseAgentWithHandoff : pauseAgent);
    const pauseResult = await pause(agent);
    if (!pauseResult.ok) {
      await logAgent(agentDir, `[sandbox refresh] pause failed: ${pauseResult.stderr}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: pause failed: ${pauseResult.stderr}` };
    }
  }

  // Re-seal enabled NEW inputs before rewriting meta so a failure leaves the
  // old metadata/seal pair intact. Disabled policy has no kernel profile and
  // therefore no seal; its old seal is removed after the metadata flip.
  const newMetaForSeal = {
    ...(agent.meta as unknown as Record<string, unknown>),
    sandbox: newSandbox,
    paths: newPaths,
    ...(hasGrants && { grants }),
  };
  if (newSandbox.enabled) {
    try {
      await sealAgentRecord(agent.repoPath, agent.id, newMetaForSeal, agentDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await logAgent(agentDir, `[sandbox refresh] re-seal failed: ${message}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: could not re-seal: ${message}` };
    }
  }

  // For enabled→disabled, remove the old seal before exposing disabled metadata.
  // Unlike general cleanup, this transition is checked: a failed deletion must
  // leave the old metadata/seal pair intact so refresh can be retried safely.
  let removedOldSeal = false;
  if (!newSandbox.enabled && oldSandbox.enabled) {
    try {
      await deleteAgentSealChecked(
        agent.repoPath,
        agent.id,
        agentDir,
        agent.meta as unknown as Record<string, unknown>,
      );
      removedOldSeal = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: could not remove old seal: ${message}` };
    }
  }

  // Rewrite the frozen block. Proxy port/pid are left to resume (it reallocates
  // the port and clears the stale pid), exactly as the ordinary resume path
  // handles them — do not touch them here.
  const metaUpdated = await (sandboxRefreshMetaMutateOverride ?? mutateAgentMeta)(agentDir, (meta) => {
    meta.sandbox = newSandbox;
    meta.paths = newPaths;
    if (hasGrants) meta.grants = grants;
    if (!newSandbox.enabled) {
      delete meta.sandbox_proxy_port;
      delete meta.sandbox_proxy_pid;
    }
    return meta;
  });
  if (!metaUpdated) {
    const sealChanged = newSandbox.enabled || removedOldSeal;
    if (sealChanged) {
      try {
        await restoreSealSnapshot(sealRepoId, agent.id, oldSealRecord);
      } catch (rollbackError) {
        // A missing seal is a recognized, fail-closed refresh recovery state;
        // a mismatched replacement is not. If exact restoration failed, remove
        // the replacement so the retained old metadata can be retried safely.
        try {
          await deleteSealRecord(sealRepoId, agent.id);
        } catch (cleanupError) {
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `sandbox refresh: metadata update failed, seal restoration failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}), and mismatched-seal cleanup failed (${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}); nuke and respawn the agent`,
          };
        }
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `sandbox refresh: metadata update failed and seal restoration failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}; the mismatched seal was removed, so retry refresh to recover from the retained metadata`,
        };
      }
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: "sandbox refresh: could not update metadata" };
  }
  // Keep the in-memory agent consistent so the resume below replays the NEW
  // block (resume reads agent.meta.sandbox / agent.meta.paths directly).
  agent.meta.sandbox = newSandbox;
  agent.meta.paths = newPaths;
  if (hasGrants) agent.meta.grants = grants;
  if (!newSandbox.enabled) {
    await stopSandboxProxyForAgent(agentDir, agent.meta);
    delete agent.meta.sandbox_proxy_port;
    delete agent.meta.sandbox_proxy_pid;
    // The checked transition above already removed the seal. Legacy disabled
    // agents still use the same checked idempotent deletion path.
    if (!removedOldSeal) await deleteAgentSealChecked(agent.repoPath, agent.id, agentDir);
  }

  const resume = handoff ? resumeAgentWithHandoff : resumeAgent;
  const resumeResult = await resume(agent, {
    resetCoordinator: false,
    resumeNotice: opts.resumeNotice ?? "Your sandbox permissions have been updated.",
  });
  if (!resumeResult.ok) {
    await logAgent(agentDir, `[sandbox refresh] resume failed: ${resumeResult.stderr}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: `sandbox refresh: resume failed: ${resumeResult.stderr}` };
  }

  await logAgent(agentDir, "[sandbox refresh] complete");
  return { ok: true, exitCode: 0, stdout: `Refreshed sandbox for ${agent.id}: ${summary}`, stderr: "" };
}

/**
 * Shared driver for the resume + new-agent workspace-trust auto-accept. Polls
 * the pane for a startup permission prompt (or the ready marker), then accepts
 * it with the binary-confirmed 2.1.259 sequence from
 * {@link classifyClaudeStartupPrompt} — Down,Enter for trust / external imports;
 * Up,Up,Enter for a single MCP; N Downs then Enter for the multi-MCP checklist;
 * a bare Enter for the pre-2.1.259 layouts.
 *
 * Anti-stale / anti-repeat guard: `capture` reads the CURRENT VISIBLE pane only
 * (no scrollback), and the pane is re-captured + re-classified immediately
 * before every send with a co-present prompt accepted BEFORE the ready marker is
 * honoured — so a navigation sequence is always keyed to the live prompt and a
 * prompt already answered (now only in history) never triggers a repeat
 * navigation.
 *
 * agy / codex safety: agy's trust-card guide reads "enter Confirm" (no "to") and
 * codex never shows these modals, so classifyClaudeStartupPrompt returns null
 * for them and this driver is a no-op — leaving agy's spawn-time pre-trust and
 * watchdog trust-card fallback path unchanged.
 */
async function driveClaudeStartupPromptAccept(opts: {
  capture: () => Promise<string | null>;
  send: (keys: string[]) => Promise<void>;
  sleepPoll: () => Promise<void>;
  sleepAccept: () => Promise<void>;
}): Promise<void> {
  const maxWaitPolls = 30; // ~15s of initial waiting at the default 500ms poll
  const maxAcceptAttempts = 5;

  // Phase 1 — wait for a startup prompt (checked FIRST so a prompt co-rendered
  // with the logo is still accepted) or, absent any prompt, the ready marker.
  let sawPrompt = false;
  for (let i = 0; i < maxWaitPolls; i++) {
    await opts.sleepPoll();
    const out = await opts.capture();
    if (out === null) continue;
    if (classifyClaudeStartupPrompt(out)) { sawPrompt = true; break; }
    if (isClaudeReadyPane(out)) return; // started with no prompt to answer
  }
  if (!sawPrompt) return;

  // Phase 2 — accept, re-capturing + re-classifying before each send so the keys
  // match the live pane. Loops so a second prompt (e.g. trust then external
  // import) is handled, settling after each send before re-reading.
  for (let attempt = 0; attempt < maxAcceptAttempts; attempt++) {
    const cur = await opts.capture();
    if (cur !== null) {
      const decision = classifyClaudeStartupPrompt(cur);
      if (decision) {
        await opts.send(decision.keys);
      } else if (isClaudeReadyPane(cur)) {
        return; // prompt cleared and the session is up
      }
    }
    await opts.sleepAccept();
  }
}

/**
 * Auto-accept workspace trust for a RESUMED agent by polling tmux output.
 * Exported for tests. Runs asynchronously — does not block the caller.
 */
export async function autoAcceptWorkspaceTrust(tmuxSession: string): Promise<void> {
  const target = tmuxSessionTarget(tmuxSession);
  await driveClaudeStartupPromptAccept({
    // Visible pane only (`-S 0 -E -`, no history): a prompt already answered and
    // scrolled into scrollback must not re-classify as live and draw a repeat
    // navigation sequence.
    capture: async () => {
      const r = await nukeResumeSpawnCtx.run([
        "tmux", "capture-pane", "-t", target, "-p", "-J", "-S", "0", "-E", "-",
      ]);
      return r.exitCode === 0 ? r.stdout : null;
    },
    send: async (keys) => {
      await nukeResumeSpawnCtx.run(["tmux", "send-keys", "-t", target, ...keys]);
    },
    sleepPoll: async () => {
      const ms = resumeDelayOverrideMs !== null ? resumeDelayOverrideMs : 500;
      if (ms > 0) await Bun.sleep(ms);
    },
    sleepAccept: async () => {
      const ms = resumeDelayOverrideMs !== null ? resumeDelayOverrideMs : 4000;
      if (ms > 0) await Bun.sleep(ms);
    },
  });
}

/**
 * Native reassign implementation — replaces `ib reassign <id> <new-manager>`.
 *
 * 1. Read agent's meta.json to get old manager
 * 2. If newManager is null: clear manager field
 * 3. If newManager provided: validate exists, not worker, not circular
 * 4. Update agent's meta.json
 * 5. Log the change
 * 6. Send notifications (skip if tmux session doesn't exist)
 */
export async function reassignAgent(agent: Agent, newManager: string | null): Promise<IbCommandResult> {
  const agentsDir = runtimeNames.agentsDir(agent.repoPath);
  const agentDir = join(agentsDir, agent.id);
  const metaPath = join(agentDir, "meta.json");

  // Self-reassign check (before reading meta — just compare IDs)
  if (newManager === agent.id) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Cannot reassign agent to itself" };
  }

  // Read agent's meta.json
  let meta: Record<string, unknown>;
  try {
    const file = Bun.file(metaPath);
    if (!(await file.exists())) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
    }
    meta = await file.json();
  } catch {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to read meta.json for '${agent.id}'` };
  }

  const oldManager = (meta.manager as string | null) ?? "";

  // Same-parent check: no-op if already has the requested parent
  const oldManagerNorm = oldManager || null;
  const newManagerNorm = newManager || null;
  if (oldManagerNorm === newManagerNorm) {
    if (newManager) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "Agent already has this manager" };
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: "Agent is already top-level" };
  }

  if (newManager !== null) {
    // Validate new parent exists
    const newManagerMetaPath = join(agentsDir, newManager, "meta.json");
    try {
      const file = Bun.file(newManagerMetaPath);
      if (!(await file.exists())) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `New manager '${newManager}' not found` };
      }
      const parentMeta = await file.json();
      // Validate not a worker. A per-agent `canSpawnChildren: true` override
      // lets a worker be a reassign target — mirror the intercept-task hook,
      // which checks the override FIRST. Absent/false = today's behavior.
      if (parentMeta.worker && parentMeta.canSpawnChildren !== true) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Cannot reassign to worker agent '${newManager}'` };
      }
    } catch {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to read meta.json for '${newManager}'` };
    }

    // Check circular: newManager must not be a descendant of agent
    const descendants = await getDescendantsRecursive(agentsDir, agent.id);
    if (descendants.includes(newManager)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Circular dependency: '${newManager}' is a descendant of '${agent.id}'` };
    }
  }

  // A concurrent acknowledgement or state change during validation must survive.
  let managerChanged = false;
  const wrote = await mutateAgentMeta(agentDir, current => {
    if ((current.manager || null) !== oldManagerNorm) {
      managerChanged = true;
      return null;
    }
    current.manager = newManager;
    delete current.shared_checkout_manager;
  });
  if (!wrote) {
    const stderr = managerChanged ? `Manager of '${agent.id}' changed during reassignment` : `Failed to write meta.json for '${agent.id}'`;
    return { ok: false, exitCode: 1, stdout: "", stderr };
  }

  // Log change
  const newLabel = newManager ?? "(none)";
  const oldLabel = oldManager || "(none)";
  await logAgent(agentDir, `Reassigned from ${oldLabel} to ${newLabel}`);

  // Send notifications (skip if tmux session doesn't exist)
  const notifyAgent = async (targetId: string, msg: string) => {
    const targetMetaPath = join(agentsDir, targetId, "meta.json");
    try {
      const file = Bun.file(targetMetaPath);
      if (!(await file.exists())) return;
      const targetMeta = await file.json();
      if (!targetMeta.tmux_session) return;
      // Use sendMessage for notification — construct a minimal Agent-like object
      const targetAgent: Agent = {
        id: targetId,
        repoPath: agent.repoPath,
        repoName: agent.repoName,
        repoRegistryName: agent.repoRegistryName,
        meta: targetMeta as Agent["meta"],
        state: "running",
        age: "",
        archived: false,
        children: [],
      };
      await sendMessage(targetAgent, msg, { fromAgent: WATCHDOG_SENTINEL });
    } catch { /* skip notification errors */ }
  };

  // Notify old parent
  if (oldManager) {
    const toLabel = newManager ? `to manager '${newManager}'` : "to top-level";
    await notifyAgent(oldManager, `Agent ${agent.id} reassigned ${toLabel}`);
  }
  // Notify new parent
  if (newManager) {
    const fromLabel = oldManager ? `was under ${oldManager}` : "was top-level";
    await notifyAgent(newManager, `Agent ${agent.id} reassigned to you (${fromLabel})`);
  }
  // Notify the agent itself
  await notifyAgent(agent.id, `You've been reassigned from ${oldLabel} to ${newLabel}`);

  return {
    ok: true,
    exitCode: 0,
    stdout: `Reassigned ${agent.id} from ${oldLabel} to ${newLabel}`,
    stderr: "",
  };
}

export interface AckAgentOptions {
  /** Caller cwd override for tests; defaults to process.cwd(). */
  _cwd?: string;
}

/** Use the local agent resolver and the same system-pane proof as `ib new-agent`. */
async function resolveAckCaller(cwd: string): Promise<AckCaller> {
  const worktree = runtimeNames.matchWorktreeCaller(cwd);
  if (!worktree) {
    const { localCliCaller } = await import("./peers/send-caller");
    if (await localCliCaller.isSystem()) return { id: "@system", repoPath: null };
  }
  const caller = await readCallerMetaFromCwd(cwd, {
    includeWorktreePids: true, allowSessionFallback: true, requireCompleteLookup: !worktree,
  });
  if (caller) {
    const { meta, repoPath } = caller;
    if (!repoPath || typeof meta.id !== "string" || !meta.id) throw new Error("missing agent identity");
    return { id: meta.id, repoPath, repoCoordinator: meta.agentType === REPO_COORDINATOR_TYPE,
      sharedCheckout: caller.verifiedAncestry === true && meta.worktree === false };
  }
  if (worktree) throw new Error("missing worktree caller identity");
  return { id: "@primary", repoPath: null };
}

export function ackAllSubagents(opts: AckAgentOptions = {}): Promise<IbCommandResult> {
  return acknowledgeAgents(null, opts);
}

export function ackAgent(agent: Agent, opts: AckAgentOptions = {}): Promise<IbCommandResult> {
  return acknowledgeAgents(agent, opts);
}

async function acknowledgeAgents(target: Agent | null, opts: AckAgentOptions): Promise<IbCommandResult> {
  const cwd = opts._cwd ?? process.cwd();
  let caller: AckCaller;
  try {
    caller = await resolveAckCaller(cwd);
  } catch (err) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: cannot verify the caller of 'ib ack': ${err instanceof Error ? err.message : String(err)}` };
  }
  if (target) return ackAgentForCaller(target, caller, "targeted");

  let repos: RepoEntry[];
  if (caller.repoPath) {
    repos = [{ path: caller.repoPath, name: basename(caller.repoPath) }];
  } else {
    repos = await listRepos();
    if (caller.id === "@primary") {
      const current = canonicalRepoPath(cwd);
      const repo = repos.map(repo => ({ repo, path: canonicalRepoPath(repo.path) }))
        .filter(({ path }) => current === path || current.startsWith(path + "/"))
        .sort((a, b) => b.path.length - a.path.length)[0]?.repo;
      if (!repo) return { ok: false, exitCode: 1, stdout: "", stderr: "Run 'ib ack' in a registered repository or specify an agent id. To acknowledge a question, use: ib acknowledge <question-id>" };
      repos = [repo];
    }
  }
  const { agents, errors } = await readAgentsOfRepos(repos, false);
  const children = agents.filter(agent => ackOwner(agent.meta, agent.repoPath, caller));
  const stdout: string[] = [];
  const stderr = errors.map(({ agentDir, error }) => `Error: ${agentDir}: ${error}`);
  let skipped = 0;
  for (const child of children) {
    if (child.meta.state !== "waiting" && child.meta.state !== "complete") {
      skipped++;
      continue;
    }
    const result = await ackAgentForCaller(child, caller, "bulk");
    if (result.stdout) stdout.push(result.stdout);
    if (result.stderr) stderr.push(result.stderr);
  }
  if (children.length === 0) stdout.push("No direct sub-agents to acknowledge.");
  if (skipped) stdout.push(`Skipped ${skipped} sub-agent(s) that are neither waiting nor complete.`);
  return { ok: stderr.length === 0, exitCode: stderr.length ? 1 : 0, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

/** Share the verified caller across a batch and check ownership again under the child's lock. */
async function ackAgentForCaller(agent: Agent, caller: AckCaller, mode: "targeted" | "bulk"): Promise<IbCommandResult> {
  const fail = (stderr: string): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr });
  const coordinator = mode === "targeted" ? await coordinatorAckOwner(agent.repoPath, caller) : null;
  const listedOwner = ackOwner(agent.meta, agent.repoPath, caller) ?? coordinator;
  if (agent.archived || !listedOwner) {
    return fail(`Error: only the manager, spawner, or responsible coordinator of '${agent.id}' can acknowledge it`);
  }

  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  let refusal = "";
  let ackedState = "";
  let already = false;
  const wrote = await mutateAgentMeta(agentDir, (meta) => {
    const owner = ackOwner(meta, agent.repoPath, caller) ?? coordinator;
    if (!owner) {
      refusal = `Error: ${caller.id} can no longer acknowledge ${agent.id}`;
      return null;
    }
    const state = meta.state;
    if (mode === "bulk" && (state !== agent.meta.state || meta.manager !== agent.meta.manager ||
        owner.by !== listedOwner.by || owner.spawner_repo !== listedOwner.spawner_repo)) {
      refusal = `Error: the state or ownership of ${agent.id} changed during 'ib ack'`;
      return null;
    }
    if (state !== "waiting" && state !== "complete") {
      refusal =
        `Error: ${agent.id} is ${typeof state === "string" ? state : "running"}; ` +
        "'ib ack' only acknowledges an agent that is waiting or complete";
      return null;
    }
    ackedState = state;
    if (currentAck(meta, agent.repoPath)) {
      already = true;
      return null;
    }
    meta.ack = { state, ...owner, at: Math.floor(Date.now() / 1000) } satisfies AgentAck;
  });
  if (refusal) {
    if (mode === "bulk") {
      return { ok: true, exitCode: 0, stdout: `Skipped ${agent.id}: ${refusal.replace(/^Error: /, "")}`, stderr: "" };
    }
    return fail(refusal);
  }
  if (already) {
    return { ok: true, exitCode: 0, stdout: `${agent.id} is already acknowledged (${ackedState}); nothing changed`, stderr: "" };
  }
  if (!wrote) return fail(`Error: could not update meta.json for '${agent.id}'`);

  await logAgent(agentDir, `[ack] ${caller.id} acknowledged the ${ackedState} state; automatic notices are off until the state changes`);
  return {
    ok: true,
    exitCode: 0,
    stdout:
      `Acknowledged ${agent.id} (${ackedState}). No automatic notices about it until its state changes; ` +
      (listedOwner.coordinator_repo !== undefined ? "Scheduled auto-retirement still applies."
        : caller.id === "@primary" ? "It stays open for human review."
        : "It stays open for human review, so stay WAITING while it is open."),
    stderr: "",
  };
}

/**
 * Set or clear an agent's friendly NICKNAME — backs `ib nickname <id> [name]`.
 *
 * A nickname is a pure input alias: the agent's immutable `id` is unchanged, no
 * directories/branches/tmux sessions move, Claude state is untouched, and no
 * references break. So this is a small, mostly-validation command — no pause,
 * no git, no file moves, NO notifications.
 *
 * `nickname === null` CLEARS (deletes the field — never writes ""). A non-null
 * value SETS it (validating + collision-checking first).
 *
 * Collision checks are GLOBAL (readAllAgents over every registered repo)
 * because resolution spans all repos. A nickname must not equal:
 *   - any existing agent's `id` (global) — ids aren't globally unique,
 *   - any OTHER agent's `nickname` (global, incl. cross-repo),
 *   - this agent's own `id` (a no-op alias; use --clear to remove instead).
 * Re-setting THIS agent's own existing nickname to a new value is allowed.
 */
export async function renameAgent(agent: Agent, nickname: string | null): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const metaPath = join(agentDir, "meta.json");

  // ── Clear path ──────────────────────────────────────────────────────────
  // Skips validateAgentName entirely (there's no name to validate) and just
  // deletes the field. Idempotent: clearing an already-unset nickname is fine.
  if (nickname === null) {
    let meta: Record<string, unknown>;
    try {
      const file = Bun.file(metaPath);
      if (!(await file.exists())) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
      }
      meta = await file.json();
    } catch {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to read meta.json for '${agent.id}'` };
    }
    delete meta.nickname; // delete the field, never write ""
    try {
      // Reuse the shared atomic writer (tmp+rename + trailing newline) so
      // `ib nickname` writes meta.json identically to every other meta writer.
      await writeMetaJsonAtomic(agentDir, meta);
    } catch (err) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to write meta.json: ${err}` };
    }
    await logAgent(agentDir, `Cleared nickname (id ${agent.id})`);
    return { ok: true, exitCode: 0, stdout: `Cleared nickname for ${agent.id}`, stderr: "" };
  }

  // ── Set path ────────────────────────────────────────────────────────────
  const repos = await listRepos();

  // 1. Syntactic + reservation validation (shared with new-agent).
  const nameError = validateAgentName(nickname, repos);
  if (nameError) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${nameError}` };
  }

  // 2. A nickname equal to this agent's own id is a no-op alias — reject and
  //    point at --clear (which is how you remove a nickname).
  if (nickname === agent.id) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: nickname "${nickname}" is already this agent's id; use --clear to remove a nickname` };
  }

  // 3. Global collision scan across ALL registered repos. Skip archived agents
  //    — a nickname previously held by an archived agent is free to reuse,
  //    matching new-agent's reuse-an-archived-nickname semantics.
  const { agents: allAgents } = await readAllAgents(
    repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })),
    false,
  );
  for (const other of allAgents) {
    // Reject if the nickname equals any existing agent's id (ids aren't
    // globally unique, so this must scan every repo).
    if (other.id === nickname) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: nickname "${nickname}" collides with an existing agent id` };
    }
    // Reject if the nickname equals ANOTHER agent's nickname. Skip THIS agent
    // (re-setting its own nickname is allowed).
    if (other.id !== agent.id && other.meta.nickname === nickname) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: nickname "${nickname}" is already used by agent ${other.id}` };
    }
  }

  // 4. Write the nickname (whole-object round-trip, like writeAgentState —
  //    every meta writer preserves unknown fields, so this is safe). Cache is
  //    mtime-keyed and auto-invalidates on the rename().
  let meta: Record<string, unknown>;
  try {
    const file = Bun.file(metaPath);
    if (!(await file.exists())) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
    }
    meta = await file.json();
  } catch {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to read meta.json for '${agent.id}'` };
  }
  meta.nickname = nickname;
  try {
    // Reuse the shared atomic writer (tmp+rename + trailing newline) so
    // `ib nickname` writes meta.json identically to every other meta writer.
    await writeMetaJsonAtomic(agentDir, meta);
  } catch (err) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to write meta.json: ${err}` };
  }

  await logAgent(agentDir, `Nicknamed "${nickname}" (id ${agent.id})`);
  return { ok: true, exitCode: 0, stdout: `Nicknamed ${agent.id} "${nickname}"`, stderr: "" };
}

/**
 * Native merge-check implementation — replaces `ib merge-check <id>`.
 *
 * 1. Check worktree directory exists
 * 2. Check no uncommitted changes in worktree
 * 3. Resolve the shared checkout HEAD for a repo coordinator's worker, or check the repo's merge base branch exists
 * 4. Check agent branch exists
 * 5. Run checkRebaseConflicts for conflict detection
 */
export async function mergeCheckAgent(agent: Agent, options?: {
  run: DiffStatusRunner;
  operationFiles: { directory: string; lockBase: string };
}): Promise<IbCommandResult> {
  const worktreePath = runtimeNames.agentWorktree(agent.repoPath, agent.id);
  const agentDir = options?.operationFiles.directory ?? runtimeNames.agentDir(agent.repoPath, agent.id);
  const lockBase = options?.operationFiles.lockBase;
  const run = options?.run ?? ((cmd: string[]) => mergeSpawnCtx.run(cmd));
  const branchName = `agent/${agent.id}`;

  // Long-running-op guard: refuse if another op (check/merge/restart) is in
  // flight with a live holder; reclaim on a dead holder. Cleared in `finally`.
  const acquired = await acquireAgentOperation(agentDir, "merge_check", lockBase);
  if (!acquired.ok) {
    return { ok: false, exitCode: 1, stdout: "", stderr: acquired.stderr };
  }

  try {
    // 1. Check worktree exists + no uncommitted changes
    const worktreeCheck = await timed("merge-check", "worktree-check", async () => {
      try {
        if (!options) await readdir(worktreePath);
      } catch {
        return { ok: false as const, stderr: `Agent '${agent.id}' has no worktree` };
      }
      const worktreeStatus = await run(["git", "-C", worktreePath, "status", "--porcelain"]);
      if (worktreeStatus.exitCode === 0 && worktreeStatus.stdout.trim()) {
        return { ok: false as const, stderr: `Agent '${agent.id}' has uncommitted changes` };
      }
      return { ok: true as const };
    });
    if (!worktreeCheck.ok) {
      return { ok: false, exitCode: 1, stdout: "", stderr: worktreeCheck.stderr };
    }

    // 2. Resolve the target and check that the agent branch exists.
    const branchCheck = await timed("merge-check", "branch-resolve", async () => {
      let target: { ref: string; label: string };
      if (await hasSharedCheckoutManager(agent)) {
        const sharedHead = await sharedCheckoutHead(agent.repoPath, run);
        if ("error" in sharedHead) return { ok: false as const, stderr: sharedHead.error };
        target = sharedHead;
      } else {
        const mergeBase = await repoMergeBase(agent.repoPath);
        if (await firstLocalBranch([mergeBase], agent.repoPath, run) === null) {
          return { ok: false as const, stderr: `Merge base branch '${mergeBase}' not found` };
        }
        target = { ref: `refs/heads/${mergeBase}`, label: mergeBase };
      }
      const branchRef = await run(["git", "-C", agent.repoPath, "show-ref", "--verify", `refs/heads/${branchName}`]);
      if (branchRef.exitCode !== 0) {
        return { ok: false as const, stderr: `Branch '${branchName}' does not exist` };
      }
      return { ok: true as const, target };
    });
    if (!branchCheck.ok) {
      return { ok: false, exitCode: 1, stdout: "", stderr: branchCheck.stderr };
    }

    const { target } = branchCheck;
    // 3. Pre-rebase conflict check
    const conflictResult = await timed("merge-check", "conflict-detect", () =>
      checkRebaseConflicts(agent.repoPath, target.ref, branchName, run)
    );
    if (!conflictResult.ok) {
      const message = describeConflictCheckFailure(conflictResult, branchName, target.label);
      await logAgent(agentDir, `Merge check: pre-rebase conflict check failed:\n${message}`, !!options);
      return { ok: false, exitCode: 1, stdout: "", stderr: message };
    }

    // 4. Count commits
    const commitCount = await timed("merge-check", "commit-count", () =>
      countCommitsAhead(agent.repoPath, target.ref, branchName, run)
    );

    return {
      ok: true, exitCode: 0,
      stdout: `Merge check passed: ${commitCount} commit(s), no conflicts, no uncommitted changes`,
      stderr: "",
    };
  } finally {
    await clearAgentOperation(agentDir, lockBase);
  }
}

/** Pluggable spawn runner for merge — defaults to Bun.spawn, overridable for tests */
/** Spawn context for merge operations */
export const mergeSpawnCtx = new SpawnContext();

/** Override the merge spawn runner (for testing) */
export function setMergeSpawnRunner(runner: SpawnFn): void {
  mergeSpawnCtx.set(runner);
}

/** Reset the merge spawn runner */
export function resetMergeSpawnRunner(): void {
  mergeSpawnCtx.reset();
}

/** The three git steps of {@link checkRebaseConflicts}, by the name its messages use. */
const CONFLICT_CHECK_STEPS = {
  resolve: "resolve target",
  list: "list commits to replay",
  replay: "replay commits in memory",
} as const;

/** Why {@link checkRebaseConflicts} did not pass. */
interface ConflictCheckFailure {
  ok: false;
  step: keyof typeof CONFLICT_CHECK_STEPS;
  /** The git command that failed, `git <args>` without its `-C <dir>`. */
  command: string;
  exitCode: number;
  /**
   * That command's stderr then stdout, each trimmed; "" when git printed
   * nothing. For a conflicting replay, stdout is only merge-tree's messages
   * (its `Auto-merging` and `CONFLICT (...)` lines), without the tree id and
   * file list before them.
   */
  output: string;
  /**
   * The files a replayed commit conflicted in (merge-tree's conflicted file
   * list). Non-empty only for a real conflict; empty for every other failure.
   */
  conflicts: string[];
}

/**
 * Pre-rebase conflict check (SPEC.md §3.2 item 8): replays in memory the
 * commits `git rebase <target>` would replay, and stops at the first one that
 * conflicts. It makes no branch, worktree or checkout, so no hook runs and
 * there is nothing to clean up; git only writes the replayed trees into the
 * object store.
 *
 * The commits are the rebase's own list: on the source but not the target, no
 * merge commits, none whose change the target already has (by patch-id),
 * parents before children. Each is merged onto the result so far with its
 * parent as the merge base (`git merge-tree --merge-base`), the same merge a
 * rebase runs for each commit it picks. A commit whose parent is the result so
 * far is taken as it is, as the rebase fast-forwards it, so a linear branch
 * already on the target's tip needs no merge at all. A branch with merge
 * commits is linearized and replayed even then, as `git rebase` does. One
 * merge of the two tips would not do: it misses a conflict in a commit that a
 * later commit undoes.
 *
 * Needs git 2.45, the first merge-tree to take a tree as a side; an older git
 * fails the replay step, and the check reports that it could not run.
 */
async function checkRebaseConflicts(
  repoPath: string,
  targetBranch: string,
  sourceBranch: string,
  run: DiffStatusRunner = cmd => mergeSpawnCtx.run(cmd),
): Promise<{ ok: true } | ConflictCheckFailure> {
  const git = (args: string[]) => run(["git", "-C", repoPath, ...args]);
  const failed = (
    step: ConflictCheckFailure["step"],
    args: string[],
    result: { stdout: string; stderr: string; exitCode: number },
    conflicts: string[] = [],
  ): ConflictCheckFailure => ({
    ok: false, step, command: ["git", ...args].join(" "), exitCode: result.exitCode,
    output: [result.stderr, result.stdout].filter(Boolean).join("\n"), conflicts,
  });

  // Resolve the target once, so the list and the replay use the same commit
  // even if the branch moves meanwhile.
  const resolveArgs = ["rev-parse", "--verify", `${targetBranch}^{commit}`];
  const resolved = await git(resolveArgs);
  if (resolved.exitCode !== 0) {
    return failed("resolve", resolveArgs, resolved);
  }
  const target = resolved.stdout;

  // One "<commit> <parent>" line per commit, in the order the rebase picks them.
  const listArgs = [
    "rev-list", "--reverse", "--topo-order", "--no-merges", "--cherry-pick", "--right-only", "--parents",
    `${target}...${sourceBranch}`,
  ];
  const listed = await git(listArgs);
  if (listed.exitCode !== 0) {
    return failed("list", listArgs, listed);
  }

  // What the next commit is replayed onto: a commit while every commit so far
  // was taken as it is, then the tree the last merge wrote.
  let onto = target;
  for (const line of listed.stdout ? listed.stdout.split("\n") : []) {
    const [commit = "", parent] = line.split(" ");
    if (parent === onto) {
      onto = commit;
      continue;
    }
    const replayArgs = ["merge-tree", "--write-tree", "--name-only", `--merge-base=${commit}^`, onto, commit];
    const replayed = await git(replayArgs);
    if (replayed.exitCode === 0) {
      onto = replayed.stdout.split("\n")[0] ?? "";
      continue;
    }
    if (replayed.exitCode !== 1) {
      return failed("replay", replayArgs, replayed);
    }
    // Exit 1 is a conflict. stdout: the tree id, the conflicted files, a
    // blank line, then git's messages.
    const [, ...rest] = replayed.stdout.split("\n");
    const blank = rest.indexOf("");
    const files = blank === -1 ? rest : rest.slice(0, blank);
    const messages = blank === -1 ? "" : rest.slice(blank + 1).join("\n");
    return failed("replay", replayArgs, { ...replayed, stdout: messages }, files);
  }
  return { ok: true };
}

/**
 * The error both `ib merge` and `ib merge-check` report for a failed conflict
 * check (SPEC.md §3.2 item 8): a headline that says whether it was a conflict
 * or a check that could not run, then the failed step's command and git's
 * output, indented.
 */
function describeConflictCheckFailure(failure: ConflictCheckFailure, sourceBranch: string, targetBranch: string): string {
  const between = `'${sourceBranch}' and '${targetBranch}'`;
  const step = `step "${CONFLICT_CHECK_STEPS[failure.step]}"`;
  const indent = (text: string) => `  ${text.replace(/\n/g, "\n  ")}`;
  const headline = failure.conflicts.length > 0
    ? `Rebase conflict detected between ${between} in ${step}. Conflicted files:\n${indent(failure.conflicts.join("\n"))}`
    : `Could not run the conflict check between ${between}: ${step} failed.`;
  return `${headline}\n${failure.command} (exit ${failure.exitCode}):\n${indent(failure.output || "(no output)")}`;
}

/**
 * Number of commits on `sourceBranch` that `targetBranch` does not have yet
 * (`git log <target>..<source> --oneline`, one line per commit). Shared by
 * merge-check and the merge (with or without `--keep`) so both count the same
 * way.
 */
async function countCommitsAhead(repoPath: string, targetBranch: string, sourceBranch: string,
  run: DiffStatusRunner = cmd => mergeSpawnCtx.run(cmd)): Promise<number> {
  const logResult = await run(["git", "-C", repoPath, "log", `${targetBranch}..${sourceBranch}`, "--oneline"]);
  const lines = logResult.stdout.trim();
  return lines ? lines.split("\n").length : 0;
}

/**
 * Whether a rebase is in progress in the checkout at `worktreePath`: git keeps
 * its state in `rebase-merge` (the default backend) or `rebase-apply` (the
 * apply backend) in that checkout's git dir until it finishes or is aborted.
 */
async function rebaseInProgress(worktreePath: string): Promise<boolean> {
  const paths = await mergeSpawnCtx.run(["git", "-C", worktreePath, "rev-parse", "--git-path", "rebase-merge", "--git-path", "rebase-apply"]);
  if (paths.exitCode !== 0) return false;
  return paths.stdout.split("\n").some((p) => p !== "" && existsSync(resolve(worktreePath, p)));
}

/**
 * Before a merge into `targetBranch`: pull it the way `ib pull` does (from
 * its {@link remotesToPull}), when it is the repo's merge base branch
 * (src/merge-base.ts: the one set, else `main` or `master`), is checked out in
 * `targetDir`, and the repo has remotes (SPEC.md §3.4). Any other target —
 * a manager's `agent/<id>` branch, a detached HEAD, a repo with no remotes —
 * has nothing to pull. `report` is the pull's status lines (or, for a
 * sandboxed caller, a note that it did not pull), or null when there was
 * nothing to pull; a failed pull is an error. `repoName` (the registry name)
 * goes into that note's `ib pull <repo>` hint. `remotes` are the remotes it
 * pulled from (or, sandboxed, would have), empty for any other target, and
 * are the ones {@link pushAfterMerge} pushes to. `repoPath` (the registered
 * repo) holds the pull's sync marker (src/repo-sync.ts) while it fetches.
 */
async function pullBeforeMerge(
  agentDir: string,
  targetDir: string,
  targetBranch: string,
  targetCheckedOut: boolean,
  repoName: string,
  repoPath: string,
): Promise<{ ok: true; report: string | null; remotes: string[] } | { ok: false; stderr: string }> {
  if (!targetCheckedOut || !mergeBaseCandidates(await configuredMergeBase(repoPath)).includes(targetBranch)) {
    return { ok: true, report: null, remotes: [] };
  }
  const listed = await listRemotes(mergeSpawnCtx, targetDir);
  if (!listed.ok) {
    return { ok: false, stderr: `Could not list remotes to pull ${targetBranch} before merging: ${listed.stderr}` };
  }
  const remotes = await remotesToPull(mergeSpawnCtx, targetDir, targetBranch, listed.remotes);
  if (remotes.length === 0) return { ok: true, report: null, remotes };
  // A sandboxed caller that merges directly into main — a per-repo
  // coordinator (worktree:false, so its merge is not brokered) — cannot reach
  // its remotes: the profile denies outbound network apart from the proxy.
  // Its merge goes ahead on the local main and says so.
  if (isSandboxedProcess()) {
    const note = `Did not pull ${targetBranch} before merging: this process is sandboxed and cannot reach its remotes. Run \`ib pull ${repoName}\` from outside the sandbox to update ${targetBranch}.`;
    await logAgent(agentDir, note);
    return { ok: true, report: note, remotes };
  }

  await logAgent(agentDir, `Pulling ${targetBranch} from ${remotes.join(", ")} before merging...`);
  const pull = await withRepoSync(repoPath, "pull", () =>
    pullBranchFromRemotes(mergeSpawnCtx, targetDir, targetBranch, remotes, false));
  const report = [pull.stdout, pull.stderr].filter(Boolean).join("\n");
  await logAgent(agentDir, `Pull ${pull.ok ? "completed" : "failed"}:\n${report}`);
  if (!pull.ok) {
    return { ok: false, stderr: `Pull of ${targetBranch} failed, so nothing was merged:\n${report}` };
  }
  return { ok: true, report, remotes };
}

type MergePushResult = { report: string | null; failure?: string };

interface PendingMergePush {
  targetBranch: string;
  remotes: string[];
  sandboxed: boolean;
  log: FileHandle | null;
  /** The registered repo, which holds the push's sync marker (src/repo-sync.ts). */
  repoPath: string;
}

/** Pin the log before releasing the operation. A late push result must not
 * follow the path to a new agent with the same id. Final removal links the
 * original file in the archive so the open handle still writes there. */
function openMergePushLog(dir: string): Promise<FileHandle | null> {
  return open(join(dir, "agent.log"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
}

/** Push to the remotes listed by the pre-merge pull, after local lifecycle work
 * and marker release. A failed push reports how to retry on the merge host. */
async function pushAfterMerge(
  { targetBranch, remotes, sandboxed, log, repoPath }: PendingMergePush,
  targetDir: string,
  repoName: string,
  peerMachine: string | undefined,
): Promise<MergePushResult> {
  const writeLog = (message: string) => log?.appendFile(`[${formatLogTimestamp()}] ${message}\n`).catch(() => {});
  try {
    if (sandboxed) {
      const note = `Did not push ${targetBranch} after merging: this process is sandboxed and cannot reach its remotes. Run \`ib push ${repoName}\` from outside the sandbox to push ${targetBranch} to every remote.`;
      await writeLog(note);
      return { report: note };
    }

    await writeLog(`Pushing ${targetBranch} to ${remotes.join(", ")} after merging...`);
    // Fail HTTPS credential prompts in unattended callers. SSH still relies on
    // the same credentials as the pre-merge fetch.
    const push = await withRepoSync(repoPath, "push", () => pushBranchToRemotes(mergeSpawnCtx, targetDir, targetBranch, remotes, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, retryStaleRef: true,
    })).catch(error => {
      const failure = pushFailureEntry("git push", String(error));
      return { stdout: `✗ ${failure}`, failures: [failure] };
    });
    await writeLog(`Push ${push.failures.length === 0 ? "completed" : "failed"}:\n${push.stdout}`);
    if (push.failures.length === 0) return { report: push.stdout };
    return {
      report: `${push.stdout}\nWarning: merged, but the push of ${targetBranch} failed. ${pushRetryHint(repoName, peerMachine)}`,
      failure: push.failures.join("\n"),
    };
  } finally {
    await log?.close().catch(() => {});
  }
}

/** Options for {@link mergeAgent}. */
export interface MergeAgentOptions {
  /**
   * `ib merge <id> --keep`: run the normal merge — every pre-merge check
   * (clean agent worktree included), the pre-rebase conflict check, the
   * rebase onto the target, and the caller-dependent `--ff-only`/`--no-ff`
   * merge — then stop before the teardown. The agent keeps its worktree,
   * its (rebased) branch, tmux session, meta.json state and team
   * memberships, and its later commits can be merged again the same way.
   */
  keep?: boolean;
  /** Observe an actual automatic push separately from the local merge result.
   * Called after the lifecycle operation is released, even if a landed merge
   * encountered a teardown error. Skipped pushes do not call this handler. */
  onBackgroundPush?: (push: Promise<MergePushResult>) => void;
  /**
   * Set by the lifecycle broker for a verified agent worktree. The
   * watchdog may have a different cwd, so the broker states where the
   * requester is: `cwd` stands in for `process.cwd()`, and the caller counts
   * as an agent (a `--ff-only` merge) without the cwd / tmux probe.
   */
  _brokeredCaller?: { cwd: string };
  /**
   * Set ONLY by acceptRemoteLifecycle (src/peers/remote-lifecycle.ts), for a
   * merge a paired machine asked for. The output goes back to that machine,
   * so a failed push's retry hint names this one: `machine`.
   */
  _peerRequest?: { machine: string };
}

/**
 * Native merge implementation — replaces `ib merge <id> --force`.
 *
 * Sequence (mirrors cmd_merge + do_merge in ib bash):
 * 1. Verify agent directory exists
 * 2. Verify worktree exists
 * 3. Check worktree has no uncommitted changes
 * 4. Detect target branch (current branch → merge base branch set → main → master → error)
 * 5. Verify agent branch exists
 * 6. Check current dir has no uncommitted changes
 * 6b. Pull the target from its remotes when it is the merge base branch (pullBeforeMerge)
 * 7. Pre-rebase conflict check
 * 8. Rebase agent branch onto target
 * 9. Checkout target branch
 * 10. Merge (ff-only if agent, --no-ff if user)
 * 11. Capture tmux output
 * 12. Kill Claude process
 * 13. Kill tmux session
 * 14. Prepare the rehire payload and archive artifacts
 * 15. Remove worktree
 * 16. Delete branch
 * 17. Remove questions
 * 18. Remove agent directory
 * 19. Scan for orphaned processes
 * 20. Release the operation marker and start any eligible automatic push
 *
 * With `options.keep` (`ib merge <id> --keep`), skip steps 11-19 so the agent
 * keeps running on its rebased branch. Without `onBackgroundPush`, append the
 * push report to the command result after the local result and pull report.
 */
export async function mergeAgent(
  agent: Agent,
  targetDir: string,
  options: MergeAgentOptions = {},
): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const branchName = `agent/${agent.id}`;
  const worktreePath = join(agentDir, "repo");
  const tmuxSession = agent.meta.tmux_session;
  const keep = options.keep === true;
  const brokered = options._brokeredCaller;

  // Long-running-op guard: refuse if another op (check/merge/restart) is in
  // flight with a live holder; reclaim on a dead holder. Cleared in `finally`.
  // `--keep` takes the same `merging` marker: the agent renders `merging`
  // while its branch is rebased and merged, and a concurrent merge/restart is
  // refused, exactly as for a closing merge.
  const acquired = await acquireAgentOperation(agentDir, "merging");
  if (!acquired.ok) {
    return { ok: false, exitCode: 1, stdout: "", stderr: acquired.stderr };
  }

  let landed: { targetBranch: string; pullReport: string | null } | undefined;
  let pendingPush: PendingMergePush | undefined;
  const mergeLocally = async (): Promise<IbCommandResult> => {
    // 1-6. Preflight: agent dir, worktree, statuses, target branch, branch existence
    const preflight = await timed("merge", "preflight", async () => {
      // 1. Agent dir must exist
      const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
      if (!dirExists) {
        return { ok: false as const, stderr: `Agent '${agent.id}' not found` };
      }

      // 2. Agent must have a worktree
      try {
        await readdir(worktreePath);
      } catch {
        return { ok: false as const, stderr: `Agent '${agent.id}' has no worktree (was created with --no-worktree?)` };
      }

      // 2b. Cannot merge from within the agent's own worktree
      const currentDir = brokered?.cwd ?? process.cwd();
      if (currentDir.startsWith(worktreePath)) {
        return { ok: false as const, stderr: "Cannot merge agent from within its own worktree" };
      }

      // 3. Agent worktree must have no uncommitted changes
      const worktreeStatus = await mergeSpawnCtx.run(["git", "-C", worktreePath, "status", "--porcelain"]);
      if (worktreeStatus.exitCode === 0 && worktreeStatus.stdout.trim()) {
        return { ok: false as const, stderr: `Agent '${agent.id}' has uncommitted changes` };
      }

      // 4. Detect target branch from targetDir
      let targetBranch = "";
      const currentBranch = await mergeSpawnCtx.run(["git", "-C", targetDir, "branch", "--show-current"]);
      if (currentBranch.exitCode === 0 && currentBranch.stdout.trim()) {
        targetBranch = currentBranch.stdout.trim();
      }
      const targetCheckedOut = targetBranch !== "";
      if (!targetBranch) {
        const candidates = mergeBaseCandidates(await configuredMergeBase(agent.repoPath));
        const found = await firstLocalBranch(candidates, targetDir, cmd => mergeSpawnCtx.run(cmd));
        if (found === null) {
          return { ok: false as const, stderr: `Could not determine target branch (detached HEAD with no ${candidates.join("/")})` };
        }
        targetBranch = found;
      }

      // 5. Agent branch must exist
      const branchRef = await mergeSpawnCtx.run(["git", "-C", agent.repoPath, "show-ref", "--verify", `refs/heads/${branchName}`]);
      if (branchRef.exitCode !== 0) {
        return { ok: false as const, stderr: `Branch '${branchName}' does not exist` };
      }

      // 6. Target directory must have no uncommitted changes
      const repoStatus = await mergeSpawnCtx.run(["git", "-C", targetDir, "status", "--porcelain"]);
      if (repoStatus.exitCode === 0 && repoStatus.stdout.trim()) {
        return { ok: false as const, stderr: "Target directory has uncommitted changes" };
      }

      return { ok: true as const, targetBranch, targetCheckedOut };
    });
    if (!preflight.ok) {
      return { ok: false, exitCode: 1, stdout: "", stderr: preflight.stderr };
    }
    const targetBranch = preflight.targetBranch;

    // 6b. Pull the target first when it is the main branch, so the conflict
    // check, the rebase and the merge below all run against the remotes'
    // newest main. A failed pull stops the merge before the agent's branch
    // is touched.
    const pull = await timed("merge", "git-pull", () =>
      pullBeforeMerge(agentDir, targetDir, targetBranch, preflight.targetCheckedOut, agent.repoRegistryName, agent.repoPath)
    );
    if (!pull.ok) {
      return { ok: false, exitCode: 1, stdout: "", stderr: pull.stderr };
    }
    // Every result from here on carries the pull's report — a failure too,
    // since a pull that succeeded has already moved the caller's main.
    const withPullReport = (text: string) => [text, pull.report].filter(Boolean).join("\n");

    // Captured after a successful merge (commitCount > 0). Stays null when no
    // merge happens so the success message can omit the SHA in that case.
    let mergedSha: string | null = null;

    // 7. Pre-rebase conflict check
    const conflictResult = await timed("merge", "conflict-check", () =>
      checkRebaseConflicts(agent.repoPath, targetBranch, branchName)
    );
    if (!conflictResult.ok) {
      const message = describeConflictCheckFailure(conflictResult, branchName, targetBranch);
      await logAgent(agentDir, `Pre-rebase conflict check failed:\n${message}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: withPullReport(message) };
    }

    // Count commits to merge
    const commitCount = await countCommitsAhead(agent.repoPath, targetBranch, branchName);

    await logAgent(agentDir, `Starting rebase of ${branchName} onto ${targetBranch} (${commitCount} commits)`);

    if (commitCount > 0) {
      // 8. Rebase agent branch onto target (in agent's worktree)
      const rebaseOk = await timed("merge", "git-rebase", async () => {
        // A rebase already in progress is the agent's own. Ours would fail on
        // it, and the abort below would then throw the agent's away.
        if (await rebaseInProgress(worktreePath)) {
          const refusal = `A rebase is already in progress in ${worktreePath}; finish it with git rebase --continue or git rebase --abort, then merge again`;
          await logAgent(agentDir, `Did not rebase: ${refusal}`);
          return { ok: false as const, stderr: refusal };
        }
        await logAgent(agentDir, `Rebasing ${branchName} onto ${targetBranch}...`);
        const rebaseResult = await mergeSpawnCtx.run(["git", "-C", worktreePath, "rebase", targetBranch]);
        if (rebaseResult.exitCode !== 0) {
          const failure = `Rebase failed: ${rebaseResult.stderr || rebaseResult.stdout}`;
          // A rebase that stopped part way is left in progress: abort it, so
          // the agent's worktree is not left mid-rebase on a detached HEAD.
          if (!(await rebaseInProgress(worktreePath))) {
            return { ok: false as const, stderr: failure };
          }
          const abort = await mergeSpawnCtx.run(["git", "-C", worktreePath, "rebase", "--abort"]);
          await logAgent(agentDir, `Rebase failed; git rebase --abort exited ${abort.exitCode}`);
          if (abort.exitCode === 0) {
            return { ok: false as const, stderr: `${failure}\nThe rebase was aborted (git rebase --abort), so ${branchName} is as it was before the merge.` };
          }
          return {
            ok: false as const,
            stderr: `${failure}\ngit rebase --abort failed too (exit ${abort.exitCode}): ${abort.stderr || abort.stdout}\n` +
              `${worktreePath} is still mid-rebase; finish it with git rebase --continue or git rebase --abort.`,
          };
        }
        await logAgent(agentDir, "Rebase completed successfully");
        return { ok: true as const };
      });
      if (!rebaseOk.ok) {
        return { ok: false, exitCode: 1, stdout: "", stderr: withPullReport(rebaseOk.stderr) };
      }

      // 9-10. Checkout target branch + merge
      const mergeOk = await timed("merge", "git-merge", async () => {
        await logAgent(agentDir, `Checking out ${targetBranch}...`);
        const checkoutResult = await mergeSpawnCtx.run(["git", "-C", targetDir, "checkout", targetBranch]);
        if (checkoutResult.exitCode !== 0) {
          return { ok: false as const, stderr: `Could not checkout ${targetBranch}: ${checkoutResult.stderr || checkoutResult.stdout}` };
        }

        const runningAsAgent = brokered ? true : await isRunningAsAgent();
        if (runningAsAgent) {
          await logAgent(agentDir, `Fast-forwarding ${targetBranch} to ${branchName}...`);
          const ffResult = await mergeSpawnCtx.run(["git", "-C", targetDir, "merge", "--ff-only", branchName]);
          if (ffResult.exitCode !== 0) {
            return { ok: false as const, stderr: `Fast-forward failed: ${ffResult.stderr || ffResult.stdout}` };
          }
          await logAgent(agentDir, "Fast-forward merge completed successfully");
        } else {
          await logAgent(agentDir, `Merging ${branchName} with --no-ff...`);
          const noFFResult = await mergeSpawnCtx.run(["git", "-C", targetDir, "merge", "--no-ff", branchName, "-m", `Merge agent ${agent.id} work`]);
          if (noFFResult.exitCode !== 0) {
            return { ok: false as const, stderr: `Merge failed: ${noFFResult.stderr || noFFResult.stdout}` };
          }
          await logAgent(agentDir, "Merge completed successfully");
        }
        return { ok: true as const };
      });
      if (!mergeOk.ok) {
        return { ok: false, exitCode: 1, stdout: "", stderr: withPullReport(mergeOk.stderr) };
      }

      // The target has moved. Retain the push even if the close later fails.
      landed = { targetBranch, pullReport: pull.report };
      if (pull.remotes.length > 0 && (await readConfig())["merge.pushAfterMerge"]?.value === true) {
        pendingPush = {
          targetBranch, remotes: pull.remotes, sandboxed: isSandboxedProcess(),
          log: await openMergePushLog(agentDir), repoPath: agent.repoPath,
        };
      }

      // Capture the target branch's new HEAD (the merge commit) for the success
      // message. Best-effort: the merge already succeeded, so a failed rev-parse
      // must not fail the whole operation — leave mergedSha null in that case.
      const headResult = await mergeSpawnCtx.run(["git", "-C", targetDir, "rev-parse", "HEAD"]);
      if (headResult.exitCode === 0 && headResult.stdout.trim()) {
        mergedSha = headResult.stdout.trim();
      }
    }

    // --keep: the rebase and merge above are the closing merge's own; stop
    // before the teardown and leave the agent running on its rebased branch.
    if (keep) {
      if (commitCount === 0) {
        await logAgent(agentDir, `Nothing to merge (--keep): ${branchName} has no commits ahead of ${targetBranch}`);
        return {
          ok: true, exitCode: 0,
          stdout: withPullReport(`Nothing to merge: ${branchName} has no commits ahead of ${targetBranch} (agent ${agent.id} kept running)`),
          stderr: "",
        };
      }
      const at = mergedSha ? ` at ${mergedSha}` : "";
      await logAgent(agentDir, `Merged ${commitCount} commit(s) into ${targetBranch}${at} (--keep: agent left running on ${branchName})`);
      return {
        ok: true, exitCode: 0,
        stdout: withPullReport(`Merged agent ${agent.id} into ${targetBranch}${at} (${commitCount} commit(s), agent kept running)`),
        stderr: "",
      };
    }

    // 11. Capture tmux output before killing
    await timed("merge", "tmux-capture", async () => {
      await logAgent(agentDir, "Capturing tmux output...");
      if (tmuxSession) {
        const hasSession = await mergeSpawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
        if (hasSession.exitCode === 0) {
          await captureTmuxOutputToFile(tmuxSession, join(agentDir, "output.log"));
        }
      }
    });

    // 12-13. Kill Claude process + tmux session
    await timed("merge", "tmux-cleanup", async () => {
      await logAgent(agentDir, "Terminating Claude process...");
      const killed = await killAgentProcess(
        tmuxSession,
        { claude_pid: agent.meta.claude_pid },
        { agentId: agent.id, repoName: agent.repoName },
      );
      if (killed) {
        await logAgent(agentDir, "Claude process terminated");
      }
      if (tmuxSession) {
        const target = tmuxSessionTarget(tmuxSession);
        const hasSession2 = await mergeSpawnCtx.run(["tmux", "has-session", "-t", target]);
        if (hasSession2.exitCode === 0) {
          const stop = await mergeSpawnCtx.run(["tmux", "kill-session", "-t", target]);
          if (stop.exitCode !== 0 && (await mergeSpawnCtx.run(["tmux", "has-session", "-t", target])).exitCode === 0) {
            throw new Error(`Could not stop tmux session ${tmuxSession}: ${stop.stderr || `tmux exited ${stop.exitCode}`}`);
          }
          await logAgent(agentDir, "Tmux session stopped");
        }
      }
    });

    // Snapshot the stopped worktree. Its rebased HEAD can differ from the
    // target's merge commit, and the target can advance again before rehire.
    let preparedRetirement: Awaited<ReturnType<typeof prepareAgentRetirement>>;
    try {
      preparedRetirement = await prepareAgentRetirement(agent.repoPath, agent.id, agentDir, true);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const status = landed ? `Merge completed on ${targetBranch}, but the agent remains open. ` : "";
      return {
        ok: false, exitCode: 1, stdout: "",
        stderr: withPullReport(`${status}Could not prepare rehire archive: ${detail}`),
      };
    }

    // 14. Publish the recovery archive before deleting the checkout. A failed
    // archive write leaves the checkout and its seal available for retry.
    let archived: Awaited<ReturnType<typeof archiveAgent>>;
    try {
      archived = await timed("merge", "archive", async () => {
        await logAgent(agentDir, "Merge complete - archiving and closing agent");
        return archiveAgent(agent.repoPath, agent.id, agentDir, {
          preparedRetirement,
          transcriptCheckout: worktreePath,
          keepOperationMarker: true,
          afterPublish: async () => {
            try {
              await deleteAgentSealChecked(
                agent.repoPath,
                agent.id,
                agentDir,
                resolveSandboxConfig({ sandbox: agent.meta.sandbox }).enabled
                  ? agent.meta as unknown as Record<string, unknown>
                  : undefined,
              );
            } catch (err) {
              throw new Error(`sealed-record cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
            }
            removeSandboxProfile(agentDir);
          },
        });
      });
    } catch (err) {
      await cleanupPreparedRetirement(agent.repoPath, preparedRetirement);
      const detail = err instanceof Error ? err.message : String(err);
      const status = landed ? `Merge completed on ${targetBranch}, but the agent remains open. ` : "";
      return {
        ok: false, exitCode: 1, stdout: "",
        stderr: withPullReport(`${status}Could not finish closing agent '${agent.id}': ${detail}`),
      };
    }

    // 15-16. Remove worktree and branch.
    await timed("merge", "worktree-cleanup", async () => {
      // D5 teardown: drop the worktree from agy's trustedWorkspaces BEFORE the
      // worktree is removed (so realpath still resolves). No-op + never throws
      // for claude/codex agents (gated on meta.model inside the helper).
      try {
        const { untrustAgyWorkspaceForTeardown } = await import("./agy-spawn");
        await untrustAgyWorkspaceForTeardown(agentDir, worktreePath);
      } catch {
        /* a module-load failure must never abort a teardown */
      }

      await logAgent(agentDir, "Removing worktree...");
      const removeResult = await mergeSpawnCtx.run(["git", "-C", agent.repoPath, "worktree", "remove", worktreePath, "--force"]);
      if (removeResult.exitCode !== 0) {
        try { await rm(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      await logAgent(agentDir, "Worktree removed");

      await logAgent(agentDir, `Deleting branch ${branchName}...`);
      const deleteBranch = await mergeSpawnCtx.run(["git", "-C", agent.repoPath, "branch", "-D", branchName]);
      if (deleteBranch.exitCode === 0) {
        await logAgent(agentDir, `Branch deleted: ${branchName}`);
      }
    });

    // 17-18. Remove questions and active agent directory.
    await timed("merge", "close", async () => {
      await removeAgentQuestions(agent.repoPath, agent.id);
      const { logLinked, warning } = await removeArchivedAgentDirectory(agentDir, archived.archivePath);
      if (warning) archived.warnings.push(warning);
      if (!logLinked && pendingPush && archived.archivePath) {
        const archivedLog = await openMergePushLog(archived.archivePath);
        if (archivedLog) {
          await pendingPush.log?.close().catch(() => {});
          pendingPush.log = archivedLog;
        }
      }
    });

    // 19. Scan for orphaned Claude and `bun test` processes
    await timed("merge", "orphan-scan", () => scanAfterTeardown(archived.warnings, "merge"));

    // merge = single-agent departure → per-agent leave notice to surviving
    // teammates, `fromAgent` = the departed id (§16.5). Best-effort.
    await emitPerAgentLeaveNotice(archived.prunedTeams, await listRepos());

    const successStdout = mergedSha
      ? `Closed agent: ${agent.id} (merged to ${targetBranch} at ${mergedSha})`
      : `Closed agent: ${agent.id}`;
    return {
      ok: true, exitCode: 0, stdout: withPullReport(successStdout), stderr: archived.warnings.join("\n"),
    };
  };

  let result: IbCommandResult;
  let pushResult: MergePushResult | undefined;
  try {
    result = await mergeLocally();
  } catch (error) {
    if (!landed) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    result = {
      ok: false, exitCode: 1, stdout: "",
      stderr: [`Merge completed on ${landed.targetBranch}, but local cleanup failed: ${detail}`, landed.pullReport].filter(Boolean).join("\n"),
    };
  } finally {
    // Clear the marker for a kept agent or a failed close. On a successful
    // close the directory is already gone and this is an ENOENT-safe no-op.
    await clearAgentOperation(agentDir);
    if (pendingPush) {
      const request = pendingPush;
      const push = timed("merge", "git-push", () =>
        pushAfterMerge(request, targetDir, agent.repoRegistryName, options._peerRequest?.machine));
      if (!request.sandboxed && options.onBackgroundPush) {
        options.onBackgroundPush(push);
      } else {
        pushResult = await push;
      }
    }
  }
  if (!pushResult?.report) return result;
  const stream = result.ok ? "stdout" : "stderr";
  return {
    ...result,
    [stream]: [result[stream], pushResult.report].filter(Boolean).join("\n"),
    ...(pushResult.failure ? { pushFailure: pushResult.failure } : {}),
  };
}

/** Spawn context for send operations */
export const sendSpawnCtx = new SpawnContext();
export const sendProcessParentsCtx = new InjectionContext(readProcessParentsAsync);
/** Override delay for tests (null = use calculated delay) */
let sendDelayOverrideMs: number | null = null;

/** Override the send spawn runner (for testing). Sets delay to 0 by default. */
export function setSendSpawnRunner(runner: SpawnFn): void {
  sendSpawnCtx.set(runner);
  sendDelayOverrideMs = 0;
}

/** Reset the send spawn runner */
export function resetSendSpawnRunner(): void {
  sendSpawnCtx.reset();
  sendDelayOverrideMs = null;
}

/**
 * Signature of the send-time attachment stager (`stageMessageAttachments` in
 * `./message-attachments`). Kept as a named type so the test seam below can
 * inject a deterministic fake without touching real files.
 *
 * `liveRoot` (optional) is the recipient agent's ACTUAL worktree root. When
 * given, a project-relative reference (e.g. `./src/new.ts`) or an absolute path
 * INSIDE that worktree is left literal — including a file that does not exist
 * yet — so the agent edits the live file rather than a frozen `/tmp` snapshot;
 * only paths OUTSIDE the worktree are copied. Omitted, every referenced file is
 * copied (the original behavior).
 */
export type StageMessageAttachmentsFn = (
  message: string,
  baseDir: string,
  liveRoot?: string,
) => Promise<StagedMessage>;

// Injectable override for the stager. Production uses the real module import;
// tests set a fake to exercise the staging → enqueue → drain wiring (including
// staging/copy/enqueue failures) without creating real temp files.
let stageAttachmentsOverride: StageMessageAttachmentsFn | null = null;

/** Override the attachment stager (for testing). */
export function setMessageAttachmentStagerForTesting(fn: StageMessageAttachmentsFn): void {
  stageAttachmentsOverride = fn;
}

/** Reset the attachment stager to the real `./message-attachments` module. */
export function resetMessageAttachmentStagerForTesting(): void {
  stageAttachmentsOverride = null;
}

/** The stager currently in effect — the injected fake, else the real module. */
function activeAttachmentStager(): StageMessageAttachmentsFn {
  return stageAttachmentsOverride ?? stageMessageAttachments;
}

/**
 * Resolve the sender ID for a send, performing cwd-based auto-detection.
 *
 * This MUST happen at ENQUEUE time (not drain time): it depends on the SENDER
 * process's `opts.cwd`/`process.cwd()`, which is gone by the time a watchdog
 * drains the queue. The resolved id (real agent id, `@system` sentinel, or ""
 * for the human user) is stored in the queued record.
 */
export function resolveSenderId(agentRepoPath: string, opts?: { fromAgent?: string; cwd?: string }): string {
  let fromId = opts?.fromAgent ?? "";
  if (opts?.fromAgent !== undefined) return fromId;

  const cwd = opts?.cwd ?? process.cwd();
  const worktreeMatch = cwd.match(runtimeNames.AGENT_CWD_PATTERN);
  if (worktreeMatch) {
    // Read the sender's meta.json to get their ID (synchronously here is fine —
    // this runs at enqueue time in the sender process).
    const senderAgentDir = runtimeNames.worktreeAgentDir(cwd);
    try {
      const senderMeta = JSON.parse(require("fs").readFileSync(join(senderAgentDir, "meta.json"), "utf-8"));
      if (senderMeta?.id) fromId = senderMeta.id;
    } catch { /* ignore */ }
  } else {
    // System coordinator runs from ~/.itsybitsy/ — no worktree match.
    // If cwd is the coordinator home (or under it), stamp as @system.
    // Both paths are compared as raw strings (no realpath resolution): we
    // assume process.cwd() and getCoordinatorHome() return paths in the
    // same un-resolved form. If $HOME is itself a symlink and a caller
    // resolved it before chdir'ing, this match would silently miss — in
    // practice the coordinator session is launched with an un-resolved
    // home so the assumption holds.
    const coordHome = getCoordinatorHome();
    if (cwd === coordHome || cwd.startsWith(coordHome + "/")) {
      fromId = "@system";
    }
  }
  return fromId;
}

/**
 * Leave tmux view-mode / copy-mode on an agent's pane if it is in one, so the
 * keystrokes that follow reach the agent instead of the copy-mode key table.
 *
 * Probes `#{pane_in_mode}` with `display-message -p`; only a literal `1` (the
 * pane IS in a mode) triggers `send-keys -X cancel`. A failed probe (session
 * gone, old tmux) or any other output is treated as "not in a mode" so this can
 * never block delivery. `-X cancel` is sent ONLY when a mode is active — sent
 * blind it errors "not in a mode" and does nothing useful.
 *
 * Why a pane ends up parked in a mode with nobody attached: a `run-shell -b`
 * job notice (see `buildTmuxHelperScript`), or a user who scrolled the pane
 * (mouse-wheel copy-mode) in an attached client and then detached. Either way
 * every `send-keys` to that pane is silently misrouted until the mode ends.
 *
 * Returns true when a mode was active and the cancel was sent successfully.
 */
export async function cancelTmuxPaneModeIfActive(tmuxSession: string): Promise<boolean> {
  const probe = sendSpawnCtx.runner(
    ["tmux", "display-message", "-p", "-t", tmuxSessionTarget(tmuxSession), "#{pane_in_mode}"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [probeOut] = await Promise.all([
    new Response(probe.stdout).text(),
    new Response(probe.stderr).text(), // drain
  ]);
  const probeExit = await probe.exited;
  if (probeExit !== 0 || probeOut.trim() !== "1") return false;

  const cancel = sendSpawnCtx.runner(
    ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), "-X", "cancel"],
    { stdout: "pipe", stderr: "pipe" },
  );
  await new Response(cancel.stderr).text(); // drain
  return (await cancel.exited) === 0;
}

/** Check the visible pane only. An unavailable capture leaves delivery unchanged. */
async function visiblePaneMatches(tmuxSession: string, matches: (screen: string) => boolean): Promise<boolean> {
  try {
    const capture = sendSpawnCtx.runner(
      ["tmux", "capture-pane", "-p", "-J", "-t", tmuxSessionTarget(tmuxSession)],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [screen] = await Promise.all([
      new Response(capture.stdout).text(),
      new Response(capture.stderr).text(), // drain
    ]);
    return (await capture.exited) === 0 && matches(screen);
  } catch {
    return false;
  }
}

async function hasGeminiQuota(session: string | null | undefined): Promise<boolean> {
  return !!session && isValidTmuxSession(session) && await visiblePaneMatches(session, screen => !!agyQuotaScreen(screen));
}

async function noticeHasQuota(recipient: Agent, notice: WatchdogNotice): Promise<boolean> {
  if (metadataCliOrClaude(recipient.meta.model) === "agy" && await hasGeminiQuota(recipient.meta.tmux_session)) return true;
  return await hasGeminiQuota(notice.geminiSession) || await hasGeminiQuota(notice.managerSession);
}

const QUOTA_SUPPRESSED: IbCommandResult = {
  ok: false, exitCode: 1, stdout: "", stderr: "Watchdog notification suppressed by Gemini quota screen", quotaSuppressed: true,
};

async function checkSendSession(agent: Agent): Promise<IbCommandResult | null> {
  const tmuxSession = agent.meta.tmux_session;
  if (!tmuxSession) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Agent has no tmux session" };
  }
  // The name comes from the recipient's meta.json, which that agent can write.
  // Never hand tmux a target that is not a plain session name.
  if (!isValidTmuxSession(tmuxSession)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid tmux session name: ${tmuxSession}` };
  }

  // Verify session exists
  const hasSessionProc = sendSpawnCtx.runner(
    ["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)],
    { stdout: "pipe", stderr: "pipe" }
  );
  await new Response(hasSessionProc.stderr).text(); // drain
  const hasSessionExit = await hasSessionProc.exited;
  if (hasSessionExit !== 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' is not running` };
  }

  return null;
}

/** Inbound peer messages acknowledge enqueue, including for recipients without a watchdog. */
export interface PeerEnqueueOptions {
  setTimer?: FileBodyOptions["setTimer"];
  signal?: AbortSignal;
  senderKind?: OutboxMessage["peerSender"];
  prepareMessage?(): Promise<string>;
  beforeEnqueue(): Promise<void>;
  log(line: string): void;
}

/**
 * Deliver ONE queued message to an agent's tmux session — the single tmux
 * writer. This is the exact body the historical `sendMessage` ran for one
 * message: has-session check, view/copy-mode cancel (`cancelTmuxPaneModeIfActive`),
 * sender-prefix formatting (including the `user.name` config read), chunked
 * `send-keys -l` or a guarded system Codex paste, length-scaled delay, `Enter`,
 * recipient/sender logging, `writeAgentState`.
 *
 * Callers (the watchdog drain and the inline fallback) hold the per-session
 * delivery lock for the whole batch, so two `send-keys`/`Enter` sequences to
 * the same session can never interleave.
 *
 * Returns an IbCommandResult so callers can propagate failures. On failure the
 * message is NOT removed from the outbox (no message loss).
 */
export async function deliverMessage(agent: Agent, queued: OutboxMessage, systemTarget?: SystemCoordinatorDeliveryTarget): Promise<IbCommandResult> {
  const system = agent.id === IB_COORDINATOR_SESSION && agent.meta.tmux_session === IB_COORDINATOR_SESSION;
  if (system && !systemTarget) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "System coordinator delivery requires an outbox lock and a ready pane" };
  }
  const codex = typeof systemTarget === "object" ? systemTarget : undefined;
  const boundClaudeCommand = systemTarget === "claude" ? queued.systemCommandTarget : undefined;
  const shellWakeup = !queued.peerSender && queued.fromAgent === WATCHDOG_SENTINEL ? queued.codexShellWakeup : undefined;
  if (!codex && !boundClaudeCommand && !shellWakeup) {
    const unavailable = await checkSendSession(agent);
    if (unavailable) return unavailable;
  }
  const tmuxSession = agent.meta.tmux_session!;

  // Log/state writes target the per-worktree agent dir.
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

  // A pane parked in tmux view-mode / copy-mode never sees our keystrokes: tmux
  // routes `send-keys` through the copy-mode key table instead (Space pages,
  // `n` searches, `f`/`t`/`g` open a command-prompt that fails "no current
  // client", Enter is unbound). A message with none of those letters is eaten
  // with exit 0 and would be dropped as delivered. Leave the mode first.
  if (!codex && !boundClaudeCommand && !shellWakeup && await cancelTmuxPaneModeIfActive(tmuxSession)) {
    await logAgent(
      agentDir,
      "Pane was in tmux view/copy-mode; cancelled it before delivery (see docs/codex-cooked-tty-wedge.md)",
    );
  }

  const fromId = queued.fromAgent;
  const message = queued.message;

  // Format message with sender prefix. `@`-prefixed sender IDs (e.g. @system)
  // are sentinels, not agent IDs, so omit the literal "agent " word for them.
  // Sentinels listed in `BARE_RENDERED_SENTINELS` additionally render without
  // the leading `@` (e.g. `@watchdog` → `[sent by watchdog]`) to avoid being
  // misread as the routable `@<repo-name>` coordinator namespace — the bracket
  // shape already distinguishes auto-injected nudges from agent messages, so
  // the `@` carries no information for these senders.
  // No fromId means the send originates from a human-driven path (CLI, TUI,
  // etc.) — prefix as a user send so the recipient can distinguish user vs
  // agent messages. Raw mode (used by Telegram slash-command passthrough)
  // skips the prefix entirely — the recipient pane sees the message verbatim.
  // A human-originated message (no fromId) that begins with `/` or `!` is a
  // passthrough: the user is sending a slash command or a `!`-bang shell command
  // meant to land in the agent's terminal verbatim, exactly as if they had typed
  // it directly. Such messages skip the `[sent by user ...]` prefix (which would
  // otherwise push the `/`/`!` off the first column and stop the command from
  // firing). Only applies to user sends — an agent-relayed message keeps its
  // `[sent by agent ...]` attribution even when it starts with `/` or `!`, so the
  // recipient still knows who sent it.
  const raw = queued.raw === true;
  // A staged-attachment message (`noPassthrough`) BEGINS with a file-path
  // reference — an absolute `/tmp/...` staged copy, OR a live in-worktree path
  // kept literal (e.g. an absolute path into the agent's own worktree). That
  // leading `/` must NOT be read as a slash-command passthrough: the path is
  // data, so it keeps the normal `[sent by ...]:` prefix (which pushes it off
  // column 0 so the recipient CLI never fires it as a command). A genuine
  // leading slash command (`/clear`, or `/compact` before an attachment)
  // carries no such flag and still passes through verbatim.
  const userPassthrough =
    !raw && !fromId && queued.noPassthrough !== true && (message.startsWith("/") || message.startsWith("!"));
  // A user message delivered while Claude Code's `/login` dialog waits for the
  // OAuth code IS the code: the prefix would make Claude reject it ("That
  // doesn't look like the full code"). Deliver it verbatim. Only user sends
  // qualify; an agent's or the watchdog's message keeps its prefix. The pane
  // is read only for a user send that would otherwise be prefixed.
  const loginCode = !codex && !raw && !fromId && !userPassthrough && await visiblePaneMatches(tmuxSession, claudeLoginCodePrompt);
  // A team fan-out (§16.4) carries the team name on the queued message; the
  // delivery prefix gains an ` in @<team>` clause so the recipient learns the
  // reply target by example. The stored team name is BARE (no `@`), so we add a
  // literal `@` in the rendered prefix. Raw mode (no prefix at all) is unchanged.
  // Composes naturally with `userPassthrough`: a `/` or `!` user message skips the
  // whole `[sent by ... in @<team>]:` block (the `if (!raw && !userPassthrough)`
  // guard below), so a passthrough lands in the recipient terminal verbatim even
  // for a team send — which is the intended behavior (the prefix would push the
  // command off the first column and stop it from firing).
  const teamClause = !raw && typeof queued.team === "string" && queued.team.length > 0
    ? ` in @${queued.team}`
    : "";
  let fullMessage = message;
  let userLabel = "";
  if (!raw && !userPassthrough && !loginCode) {
    if (fromId) {
      let label: string;
      if (queued.peerSender) {
        label = queued.peerSender === "agent" ? `agent ${fromId}` : fromId;
      } else if (fromId.startsWith("@")) {
        label = BARE_RENDERED_SENTINELS.has(fromId) ? fromId.slice(1) : fromId;
      } else {
        // In a team context the ` in @<team>` clause already establishes that
        // the sender is an agent in a room, so the literal "agent " word is
        // dropped (§16.4 delivery-prefix divergence). Outside a team it stays.
        label = teamClause ? fromId : `agent ${fromId}`;
      }
      fullMessage = `[sent by ${label}${teamClause}]: ${message}`;
    } else {
      const config = await readConfig();
      const userName = config["user.name"]?.value;
      userLabel = typeof userName === "string" && userName.length > 0 ? `user ${userName}` : "user";
      fullMessage = `[sent by ${userLabel}${teamClause}]: ${message}`;
    }
  }

  const sendKeys = async (literal?: string): Promise<IbCommandResult | null> => {
    if (system && hasSystemCodexLaunchRecord(getCoordinatorHome())) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "System coordinator backend changed during delivery" };
    }
    // `--` keeps a chunk starting with `-` out of tmux flag parsing.
    const keys = literal === undefined ? ["Enter"] : ["-l", "--", literal];
    const proc = sendSpawnCtx.runner(
      ["tmux", "send-keys", "-t", tmuxSessionTarget(tmuxSession), ...keys],
      { stdout: "pipe", stderr: "pipe" },
    );
    const error = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    return exitCode === 0 ? null : { ok: false, exitCode, stdout: "", stderr: error.trim() || "Could not send input to tmux" };
  };
  if (codex) {
    if (!codex.submitted) {
      const error = await sendSystemCodexDraft(codex, fullMessage, queued.id, queued.systemCommandTarget);
      if (error !== null) return { ok: false, exitCode: 1, stdout: "", stderr: error };
    }
  } else if (boundClaudeCommand) {
    const error = await sendBoundSystemClaudeInput(boundClaudeCommand, fullMessage);
    if (error !== null) return { ok: false, exitCode: 1, stdout: "", stderr: error };
  } else if (shellWakeup) {
    const error = await sendCodexShellWakeup(agent, shellWakeup, queued.message, fullMessage);
    if (error !== null) return { ok: false, exitCode: 1, stdout: "", stderr: error };
  } else {
    // Other CLIs receive chunks to avoid silent truncation when the recipient
    // TUI cannot ingest a large -l payload fast enough.
    const CHUNK_SIZE = 500;
    const interChunkSleepMs = sendDelayOverrideMs ?? 50;
    for (let i = 0, end = 0; i < fullMessage.length; i = end) {
      end = Math.min(i + CHUNK_SIZE, fullMessage.length);
      // Keep a surrogate pair in one chunk: a lone half reaches tmux as U+FFFD.
      if (end < fullMessage.length && /[\uD800-\uDBFF]/.test(fullMessage[end - 1]!)) end--;
      const chunkError = await sendKeys(fullMessage.slice(i, end));
      if (chunkError) return chunkError;
      if (end < fullMessage.length && interChunkSleepMs > 0) await Bun.sleep(interChunkSleepMs);
    }
    const delay = Math.min(3.0, Math.max(0.2, 0.1 + (fullMessage.length / 100) * 0.5));
    const actualDelayMs = sendDelayOverrideMs ?? delay * 1000;
    if (actualDelayMs > 0) await Bun.sleep(actualDelayMs);
    const enterError = await sendKeys();
    if (enterError) return enterError;
  }

  // Log to recipient's agent.log. Raw sends omit sender attribution from the
  // recipient line since the recipient pane saw the message without any
  // [sent by ...] prefix — surfacing the sender only in the log would be
  // confusing.
  if (raw) {
    await logAgent(agentDir, `Received raw message: ${message}`);
  } else if (userPassthrough) {
    // Delivered verbatim (no prefix) — a user slash/bang command passthrough.
    await logAgent(agentDir, `Received command from user: ${message}`);
  } else if (loginCode) {
    // Delivered verbatim into the login dialog. The code is a credential, so
    // the log line leaves it out.
    await logAgent(agentDir, "Received login code from user (not logged)");
  } else if (fromId) {
    await logAgent(agentDir, `Received message from ${fromId}: ${message}`);
  } else {
    await logAgent(agentDir, `Received message from ${userLabel}: ${message}`);
  }

  // Log to sender's agent.log if applicable
  if (fromId && !queued.peerSender) {
    const senderDir = runtimeNames.agentDir(agent.repoPath, fromId);
    const verb = raw ? "Sent raw message" : "Sent message";
    await logAgent(senderDir, `${verb} to ${agent.id}: ${message}`);
  }

  // Write state: "running" to meta.json (agent just received input)
  await writeAgentState(agentDir, "running");

  const stdout = fromId ? "" : `Sent to ${agent.id}`;
  return { ok: true, exitCode: 0, stdout, stderr: "" };
}

/** Settle gap between consecutive messages in one drain so they land as distinct prompts. */
const DRAIN_SETTLE_GAP_MS = 250;

export const systemCoordinatorDeliveryTargetCtx = new InjectionContext(systemCoordinatorDeliveryTarget);
/** How long an inline drain waits for the queue's delivery lock; unset, `acquireOutboxLock`'s own bound. Test seam. */
export const drainLockWaitCtx = new InjectionContext<number | undefined>(undefined);

type CodexWakeupDelivery = { action: "defer" | "discard" } |
  { action: "deliver"; paneId: string; panePid: string; message: string };

/** Codex runs under the pane's launch script, even when another pane is selected. */
async function findCodexWakeupPane(session: string, nativePid: number): Promise<[paneId: string, panePid: string] | undefined> {
  try {
    const panes = await sendSpawnCtx.run(["tmux", "list-panes", "-s", "-t", tmuxSessionTarget(session),
      "-F", "#{pane_id} #{pane_pid} #{pane_dead} #{pane_in_mode} #{pane_input_off}"]);
    if (panes.exitCode !== 0) return;
    const parents = await sendProcessParentsCtx.fn();
    if (!parents) return;
    const ancestors = ancestorPids(nativePid, parents);
    const matches = [...panes.stdout.matchAll(/^(%\d+) (\d+) 0 0 0$/gm)]
      .filter(pane => ancestors.has(Number(pane[2])));
    if (matches.length === 1) return [matches[0]![1]!, matches[0]![2]!];
  } catch { /* A missing pane or process must not receive a wakeup. */ }
}

async function checkCodexShellWakeupDelivery(agent: Agent, wakeup: CodexShellWakeup): Promise<CodexWakeupDelivery> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const { meta } = await readAgentMeta(agentDir);
  const session = agent.meta.tmux_session;
  if (!meta) return { action: "defer" };
  if (!isCodexShellWakeupIdle(meta.state) || meta.state_updated_at !== wakeup.waitingSince ||
    meta.transcript?.sessionId !== wakeup.sessionId || !session || !isValidTmuxSession(session) ||
    meta.tmux_session !== session) return { action: "discard" };
  const cli = metadataCliOrClaude(meta.model);
  if (!isCodexBackedCli(cli)) return { action: "discard" };
  const current = await new CodexShellCompletionReader().read(meta, agentWorktreePath({ ...agent, meta }));
  if (!current) return { action: "defer" };
  if (current.wakeup.turnId !== wakeup.turnId) return { action: "discard" };
  const nativePid = Number(meta.claude_pid);
  if (!Number.isSafeInteger(nativePid) || nativePid <= 1 || !isPidIdentityCurrentCtx.fn(nativePid, meta.claude_pid_epoch)) {
    return { action: "defer" };
  }
  const pane = await findCodexWakeupPane(session, nativePid);
  if (!pane) return { action: "defer" };
  const [paneId, panePid] = pane;
  const capture = await sendSpawnCtx.run(["tmux", "capture-pane", "-t", paneId, "-p", "-e", "-J", "-S", "0", "-E", "-"])
    .catch(() => null);
  if (!capture || capture.exitCode !== 0) return { action: "defer" };
  const output = capture.stdout;
  if (isRateLimited(output) || isApiError(output, cli) || isCompacting(output) ||
    isApiTerms(output) || isApiSafeguard(output) ||
    !hasReadyCodexComposer(output, { allowCompletedTurn: true })) return { action: "defer" };
  return { action: "deliver", paneId, panePid, message: current.message };
}

/** Paste the wakeup and its submit key together, after staging and checking
 * the live composer. Ordinary chunked delivery waits between text and Enter. */
async function sendCodexShellWakeup(
  agent: Agent, wakeup: CodexShellWakeup, message: string, fullMessage: string,
): Promise<string | null> {
  const draft = sanitizeTmuxInput(fullMessage);
  const buffer = `ib-shell-wake-${crypto.randomUUID()}`;
  let submitted = false;
  try {
    const stage = await sendSpawnCtx.run([
      "tmux", "set-buffer", "-b", buffer, "--", `\x1b[200~${draft}\x1b[201~\r`,
      ";", "list-commands", "-F", "#{command_list_usage}", "paste-buffer",
    ]);
    if (stage.exitCode !== 0) return stage.stderr || "Could not stage the Codex wakeup";
    const flags = tmuxRawPasteFlags(stage.stdout);
    if (!flags) return "Could not determine tmux paste-buffer support";
    const checked = await checkCodexShellWakeupDelivery(agent, wakeup);
    if (checked.action !== "deliver" || checked.message !== message) {
      return "Codex turn or composer changed before delivery";
    }
    const identity = `#{&&:#{==:#{pane_id},${checked.paneId}},#{==:#{pane_pid},${checked.panePid}}}`;
    const ready = "#{&&:#{==:#{pane_in_mode},0},#{&&:#{==:#{pane_input_off},0},#{==:#{pane_dead},0}}}";
    const result = await sendSpawnCtx.run([
      "tmux", "if-shell", "-F", "-t", checked.paneId, `#{&&:${identity},${ready}}`,
      `paste-buffer ${flags} -b ${buffer} -t ${checked.paneId} ; display-message -p ib-input-sent`,
    ]);
    submitted = result.exitCode === 0 && result.stdout === "ib-input-sent";
    return submitted ? null : result.stderr || "Codex pane could not receive the wakeup";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    if (!submitted) await sendSpawnCtx.run(["tmux", "delete-buffer", "-b", buffer]).catch(() => {});
  }
}

/**
 * Drop the queued child notices that no longer apply and merge the ones that
 * are ready into one message, which stands for the queue records of `notices`.
 * Undefined when nothing is to be sent yet: the remaining notices stay queued.
 */
async function takeChildNotices(
  agent: Agent, dir: string, notices: OutboxMessage[], now: number,
): Promise<{ message: OutboxMessage; notices: ReadyChildNotice[] } | undefined> {
  const { stale, ready } = await reviewChildNotices(notices, now);
  if (stale.length) {
    await rewriteOutboxRemoving(dir, new Set(stale.map(({ message }) => message.id)));
    const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
    for (const { message, reason } of stale) {
      const { address, state } = childNoticeOf(message)!;
      await logAgent(agentDir, `[watchdog] Dropped the ${state} notice about ${address}: ${reason}`);
    }
  }
  // A notice stopped by a Gemini quota screen must not hold back the others,
  // nor release the ones that are not due yet.
  const deliverable: ReadyChildNotice[] = [];
  for (const notice of ready) {
    if (!await noticeHasQuota(agent, notice.message.watchdogNotice!)) deliverable.push(notice);
  }
  if (!deliverable.some(notice => notice.due)) return undefined;
  const messages = deliverable.map(notice => notice.message);
  return { message: { ...messages.at(-1)!, message: mergeChildNotices(messages) }, notices: deliverable };
}

/**
 * Drain the outbox for `agent` under the queue directory's lock. Pop queued
 * messages one at a time and `deliverMessage` each, with a short settle gap
 * between consecutive messages so they land as distinct prompts.
 *
 * Correctness guarantees:
 *   - Only the lock holder delivers, so two drains can never interleave their
 *     `send-keys`/`Enter` sequences to the same session.
 *   - A delivered message is removed from the outbox only AFTER its Enter
 *     succeeds and it is logged (the rewrite happens after `deliverMessage`
 *     returns ok), so a crash mid-batch never redelivers an earlier message.
 *   - Previously accepted messages remain queued on failure. An inline
 *     status producer waiting for acceptance can retry a declined attempt.
 *
 * All drainers reclaim a stale lock only when its owner is proven dead.
 * Inline drainers also recheck for appends made while they were typing.
 *
 * `holdChildNotices` is for the watchdog, which drains again on its next tick.
 * It keeps waiting and complete notices about children queued for a while and
 * delivers them as one message (src/child-notices.ts). An inline drain has no
 * next tick, so it delivers them at once, one by one.
 *
 * Returns the IbCommandResult of the FIRST delivered message (so the inline
 * `sendMessage` path can return the historical success/failure shape), or a
 * synthetic ok result when the queue was empty / lock unavailable.
 */
export async function drainOutbox(
  agent: Agent,
  dir: string,
  opts?: { recheckQueue?: boolean; holdChildNotices?: boolean; inlineNotice?: { lock: OutboxLock; id: string; newRecord: boolean } },
): Promise<IbCommandResult> {
  const lock = opts?.inlineNotice?.lock ?? await acquireOutboxLock(dir, { steal: true, timeoutMs: drainLockWaitCtx.fn });
  if (!lock) {
    // Could not acquire — messages stay enqueued, another drainer will get them.
    return { ok: true, exitCode: 0, stdout: `Sent to ${agent.id}`, stderr: "" };
  }

  let firstResult: IbCommandResult | null = null;
  let inlineResult: IbCommandResult | null = null;
  const deferred = new Set<string>();
  const isSystemCoordinator = agent.id === IB_COORDINATOR_SESSION && agent.meta.tmux_session === IB_COORDINATOR_SESSION;
  try {
    do {
      // Skip future messages before any pane checks. A later immediate send
      // can pass them, and an inline drain stops even with timers outstanding.
      const now = Date.now();
      let batch = (await readOutbox(dir)).filter(message =>
        !deferred.has(message.id) && (message.deliverAtMs === undefined || message.deliverAtMs <= now));
      let merged: Awaited<ReturnType<typeof takeChildNotices>>;
      if (opts?.holdChildNotices && batch.some(childNoticeOf)) {
        merged = await takeChildNotices(agent, dir, batch.filter(childNoticeOf), now);
        batch = batch.filter(message => !childNoticeOf(message));
        // Ahead of the other messages: typing long ones first takes seconds, in
        // which a child can resume and make the notice wrong. But a Codex shell
        // wakeup is discarded once any message has started a turn, so it goes first.
        if (merged) {
          batch = [...batch.filter(message => message.codexShellWakeup), merged.message,
            ...batch.filter(message => !message.codexShellWakeup)];
        }
      }
      if (!batch.length) break;
      // A message's submit key would answer this startup menu and the message
      // would be lost. Leave the queue for the watchdog's next drain.
      const session = agent.meta.tmux_session;
      if (isSharedCodexCoordinator(agent.meta as unknown as Record<string, unknown>) &&
          (await readRepoCodexStartup(runtimeNames.agentDir(agent.repoPath, agent.id)))?.phase !== "ready") break;
      if (!isSystemCoordinator && session && isValidTmuxSession(session) &&
        isCodexBackedCli(metadataCliOrClaude(agent.meta.model)) && batch.some(message => !message.codexShellWakeup)) {
        const pane = await captureTmuxOutputResult(session, 0);
        if (pane.status === "error") {
          const failure = { ok: false, exitCode: 1, stdout: "", stderr: `Cannot inspect the Codex pane for ${agent.id}: ${pane.error}` };
          return opts?.inlineNotice ? inlineResult ?? failure : firstResult ?? failure;
        }
        if (!pane.output.trim() || codexFolderTrustSelection(pane.output)) break;
      }
      for (const queued of batch) {
        const settleGap = sendDelayOverrideMs ?? DRAIN_SETTLE_GAP_MS;
        if (firstResult && settleGap > 0) await Bun.sleep(settleGap);

        // Recheck under the delivery lock before each message. Submitting the
        // previous message can change a Codex composer from idle to busy.
        const systemTarget = isSystemCoordinator ? await systemCoordinatorDeliveryTargetCtx.fn(queued.id) : undefined;
        if (systemTarget === null) {
          if (opts?.inlineNotice) return inlineResult ?? { ok: false, exitCode: 1, stdout: "", stderr: "System coordinator is not ready for the watchdog notice" };
          return firstResult ?? { ok: true, exitCode: 0, stdout: `Sent to ${agent.id}`, stderr: "" };
        }
        if (queued.systemCommandTarget !== undefined) {
          if (isClearedSystemCommandTarget(queued.systemCommandTarget, queued.enqueuedAtMs)) {
            await rewriteOutboxRemoving(dir, new Set([queued.id]));
            continue;
          }
          const commandTarget = systemTarget === "claude" ? await getSystemClaudeCommandTarget() : systemTarget?.commandTarget;
          if (commandTarget === null) {
            deferred.add(queued.id);
            continue;
          }
          if (queued.systemCommandTarget !== commandTarget) {
            await rewriteOutboxRemoving(dir, new Set([queued.id]));
            continue;
          }
        }

        const submitted = typeof systemTarget === "object" && systemTarget.submitted;
        // Keep an accepted notice durable if the child or its manager hit
        // quota while queued. Later ordinary messages can still proceed.
        if (!submitted && queued.watchdogNotice && !queued.peerSender && queued.fromAgent === WATCHDOG_SENTINEL
            && await noticeHasQuota(agent, queued.watchdogNotice)) {
          deferred.add(queued.id);
          // An inline producer is still waiting for acceptance of its own
          // notice. Decline it now so it can retry only while still relevant.
          if (queued.id === opts?.inlineNotice?.id) inlineResult = QUOTA_SUPPRESSED;
          continue;
        }
        let toDeliver = queued;
        if (queued.codexShellWakeup && !queued.peerSender && queued.fromAgent === WATCHDOG_SENTINEL) {
          const decision = await checkCodexShellWakeupDelivery(agent, queued.codexShellWakeup);
          if (decision.action === "discard") {
            await rewriteOutboxRemoving(dir, new Set([queued.id]));
            continue;
          }
          if (decision.action === "defer") {
            deferred.add(queued.id);
            continue;
          }
          if (decision.action === "deliver") toDeliver = { ...queued, message: decision.message };
        }
        if (!submitted && queued.autoprompt && !queued.peerSender && queued.fromAgent === WATCHDOG_SENTINEL) {
          const decision = await checkAutopromptDelivery(agent, dir, queued.autoprompt, typeof systemTarget === "object" ? systemTarget.output : undefined);
          if (decision.action === "discard") {
            await rewriteOutboxRemoving(dir, new Set([queued.id]));
            continue;
          }
          if (decision.action === "defer") {
            deferred.add(queued.id);
            continue;
          }
          toDeliver = { ...queued, message: decision.message };
        }
        const result = await deliverMessage(agent, toDeliver, systemTarget);
        if (queued.id === opts?.inlineNotice?.id) inlineResult = result;
        firstResult ??= result;
        if (!result.ok) return inlineResult ?? (opts?.inlineNotice ? result : firstResult);
        if (queued.systemCommandTarget !== undefined && queued.raw && queued.message === "/clear") {
          recordClearedSystemCommandTarget(queued.systemCommandTarget);
        }
        if (queued === merged?.message) {
          recordDelivered(merged.notices);
          await rewriteOutboxRemoving(dir, new Set(merged.notices.map(({ message }) => message.id)));
        } else {
          await rewriteOutboxRemoving(dir, new Set([queued.id]));
        }
      }
      // An inline contender may already have timed out waiting for us.
      // Watchdogs have a next tick; inline-only queues need us to recheck.
    } while (opts?.recheckQueue);
  } finally {
    try {
      // An earlier failed message or a startup menu can also stop this
      // attempt before delivery. Roll back only the inline producer's append.
      if (opts?.inlineNotice?.newRecord && !inlineResult?.ok) {
        await rewriteOutboxRemoving(dir, new Set([opts.inlineNotice.id]));
      }
    } finally {
      await releaseOutboxLock(lock);
    }
  }

  if (opts?.inlineNotice) return inlineResult ?? { ok: false, exitCode: 1, stdout: "", stderr: "Watchdog notice was not delivered" };
  return firstResult ?? { ok: true, exitCode: 0, stdout: `Sent to ${agent.id}`, stderr: "" };
}

/**
 * Detect whether a live watchdog is going to drain this agent's outbox. A
 * watchdog is "live" when meta.transient.json records a watchdog_pid that is
 * fresh (updated within TRANSIENT_FRESH_MS) and whose process is alive.
 *
 * A watchdog that exits normally records PID 0 and leaves updated_at_ms as it
 * was, so the snapshot still looks fresh. PID 0 must be rejected before the
 * probe: signal 0 to PID 0 reaches our own process group and always succeeds.
 */
export async function hasLiveWatchdog(agentDir: string): Promise<boolean> {
  const transient = await readAgentTransient(agentDir);
  if (!transient) return false;
  const fresh = transient.updated_at_ms > 0 && Date.now() - transient.updated_at_ms < TRANSIENT_FRESH_MS;
  if (!fresh) return false;
  return transient.watchdog_pid > 0 && isPidAliveCtx.fn(transient.watchdog_pid);
}

/**
 * Send a message to an agent's tmux session (native implementation).
 *
 * Behavior (per the per-agent outbox design):
 * 1. Resolve the sender id via cwd auto-detection (must happen here, in the
 *    sender process — see `resolveSenderId`).
 * 2. ENQUEUE the message to the agent's `outbox.jsonl`.
 * 3. If a live watchdog exists, RETURN immediately — the watchdog drains the
 *    queue under its directory lock. Otherwise drain inline under the same lock
 *    (the sender becomes the drainer for this batch). This preserves the
 *    historical behavior of `ib send` to a stopped/complete agent (which
 *    restarts it) and the coordinator path.
 *
 * The public signature and return shape are unchanged: returns an
 * IbCommandResult with `stdout === "Sent to <id>"` when no sender is set and
 * `""` when a sender is set, so existing tests and callers keep working. When
 * no transient file exists (the common unit-test scenario), the inline drain
 * delivers synchronously within this call, producing the SAME observable tmux
 * spawn calls in the SAME order as before this refactor.
 *
 * When `opts.raw` is true, the `[sent by ...]:` prefix is suppressed and the
 * message is delivered verbatim (see `deliverMessage`).
 *
 * Send-time attachment staging (`opts.stageAttachments`): a security-sensitive,
 * dashboard-only opt-in. When set, local file-path references in `message` are
 * copied into `/tmp` and rewritten to the staged paths BEFORE enqueue, so the
 * receiving agent can read a snapshot under its existing sandbox without any
 * widening or restart. References that already live INSIDE the recipient's
 * worktree (project-relative like `./src/x.ts`, or an in-worktree absolute path,
 * even a not-yet-created file) are left LITERAL so the agent edits the live file
 * rather than a frozen copy — only out-of-worktree files are copied. This is an
 * out-of-sandbox copy performed by the trusted
 * `ib watch` process, so it is NEVER wired to a CLI flag or an agent-originated
 * send — legacy sends (no `stageAttachments`) behave exactly as before and copy
 * nothing. See `docs/SANDBOX-ROLLOUT.md` "stage message attachments at send
 * time". Staging failure returns an error with nothing enqueued; an enqueue
 * failure cleans up the copies; once a staged message is accepted into the
 * queue its files are retained indefinitely (OS temp cleanup only), and a later
 * inline-drain failure still reports success so a retry can't re-stage and
 * duplicate the already-queued message.
 */
/**
 * Re-check a queued autoprompt against live agent state, live tmux pane
 * conditions, and the recipient CLI's current context source immediately
 * before delivery:
 *   - "deliver": still eligible right now.
 *   - "defer":   temporary blocker (e.g. unsent Codex draft, startup/permission
 *                prompt, transient rate-limit / API error) — leave queued.
 *   - "discard": obsolete (agent completed/stopped, compacting, terminal error,
 *                session changed/missing after clear/restart, or context
 *                recovered above every crossed threshold) — drop from queue.
 */
async function checkAutopromptDelivery(
  agent: Agent,
  queueDir: string,
  notice: AutopromptNotice,
  verifiedSystemPane?: string,
): Promise<{ action: "deliver"; message: string } | { action: "defer" } | { action: "discard" }> {
  const isSystemCoordinator =
    notice.isSystemCoordinator === true ||
    (agent.id === IB_COORDINATOR_SESSION && agent.meta.tmux_session === IB_COORDINATOR_SESSION);
  // Check agent lifecycle state before probing tmux for regular/repo-coordinator agents.
  let state = agent.state;
  if (!isSystemCoordinator) {
    const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
    const metaState = await readAgentState(agentDir);
    state = metaState ?? state;
    if (state !== "running" && state !== "waiting") return { action: "discard" };
  }

  const config = await agentAutopromptConfig(agent.meta, isSystemCoordinator);
  if (!config) return { action: "discard" };
  const crossings = notice.thresholds ?? (notice.threshold === undefined ? [] : [notice.threshold]);
  const active = crossings.filter(t => config.thresholds.includes(t));
  if (!active.length) return { action: "discard" };

  // Confirm the target tmux pane is live (not dead/missing) and capture its current content.
  const tmuxSession = agent.meta.tmux_session;
  if (!tmuxSession || !isValidTmuxSession(tmuxSession)) return { action: "discard" };

  const model = isSystemCoordinator ? await getActiveSystemCoordinatorModel() : agent.meta.model;
  const cli = metadataCliOrClaude(model);
  let livePane = verifiedSystemPane;
  if (livePane === undefined) {
    const paneProbe = await probeTmuxPane(tmuxSession);
    if (paneProbe.status === "dead") return { action: "discard" };
    if (paneProbe.status !== "live") return { action: "defer" };
    const captured = await captureTmuxOutputResult(tmuxSession, cli === "agy" ? 0 : 50, isCodexBackedCli(cli));
    if (captured.status !== "ok") return { action: "defer" };
    livePane = captured.output;
  }

  if (isCompacting(livePane) || isApiTerms(livePane) || isApiSafeguard(livePane)) return { action: "discard" };
  const recipient = isSystemCoordinator ? { ...agent, meta: { ...agent.meta, model } } : agent;
  const reading = await getAgentContextRemaining(recipient, livePane, queueDir);
  const sessionId = isSystemCoordinator && isCodexBackedCli(cli)
    ? await getActiveSystemCoordinatorSessionId()
    : reading?.sessionId;
  if (notice.sessionId && notice.sessionId !== sessionId) return { action: "discard" };
  if (reading?.remainingPct == null) return { action: "defer" };
  if (reading.remainingPct > Math.max(...active)) return { action: "discard" };

  if (cli === "claude") {
    if (!isCoordinatorReadyForAutoprompt(livePane)) return { action: "defer" };
  } else if (isCodexBackedCli(cli)) {
    if (isRateLimited(livePane) || isApiError(livePane, cli)) return { action: "defer" };
    if (!hasReadyCodexComposer(livePane, { allowCompletedTurn: isSystemCoordinator })) return { action: "defer" };
  } else if (state !== "waiting" || !hasReadyAgyAutopromptComposer(livePane) || agyQuotaScreen(livePane)) {
    return { action: "defer" };
  }
  return { action: "deliver", message: renderAutoprompt(config.prompt, reading.remainingPct) };
}

export async function sendMessage(
  agent: Agent,
  message: string,
  opts?: {
    fromAgent?: string;
    cwd?: string;
    raw?: boolean;
    /** Queue for a later watchdog tick or coordinator poll. */
    deliverAtMs?: number;
    outboxDir?: string;
    peerSend?: PeerEnqueueOptions;
    queueGuard?: import("./outbox").LocalQueueGuard;
    watchdogNotice?: WatchdogNotice;
    autoprompt?: AutopromptNotice;
    codexShellWakeup?: CodexShellWakeup;
    systemCommandTarget?: string;
    team?: string;
    noPassthrough?: boolean;
    /**
     * Dashboard-only: stage local file-path references at send time (see the
     * function docstring). Internal opt — deliberately NOT exposed through any
     * CLI flag, and never set by an agent-originated send.
     */
    stageAttachments?: boolean;
    /** Base directory for resolving relative attachment paths. Defaults to `agent.repoPath`. */
    attachmentBaseDir?: string;
  }
): Promise<IbCommandResult> {
  const tmuxSession = agent.meta.tmux_session;
  if (!tmuxSession) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Agent has no tmux session" };
  }
  // deliverMessage refuses it too; refusing here as well queues nothing that
  // could never be delivered.
  if (!isValidTmuxSession(tmuxSession)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid tmux session name: ${tmuxSession}` };
  }

  // The outbox queue + lock live in `outboxDir` when provided (the system
  // coordinator has no agent dir, so its queue/lock live in the coordinator
  // home directly so all coordinator senders serialize against ONE queue).
  // Otherwise the per-agent queue lives under the CENTRAL outbox root
  // (selected by `agentOutboxDir`) so codex agents
  // running under `-s workspace-write` can write to other agents' outboxes.
  // Log/state writes still target the per-worktree agent dir
  // (`deliverMessage`), which is correct for both cases.
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

  // Resolve sender at ENQUEUE time (depends on the sender process's cwd).
  const fromId = opts?.peerSend ? opts.fromAgent ?? "" : resolveSenderId(agent.repoPath, opts);
  const raw = opts?.raw === true;
  if (opts?.watchdogNotice && !opts.peerSend && fromId === WATCHDOG_SENTINEL
      && await noticeHasQuota(agent, opts.watchdogNotice)) {
    // No enqueue, so a child's watchdog can retry the same reminder after recovery.
    return QUOTA_SUPPRESSED;
  }

  // ---- Send-time attachment staging (dashboard opt-in only) ----------------
  // Copy any referenced local files into /tmp and rewrite the message to the
  // staged paths BEFORE enqueue, so the copy exists the moment the message is
  // queued. Only runs when the caller explicitly opts in; ordinary sends (CLI,
  // watchdog, agent relays, team notices) skip this block entirely and behave
  // exactly as before — no parse, no copy, no rewrite.
  const attachmentSend = opts?.stageAttachments === true;
  let outgoing = message;
  let stagedCleanup: (() => Promise<void>) | null = null;
  let noPassthrough = opts?.noPassthrough === true;
  if (attachmentSend) {
    let staged: StagedMessage;
    try {
      // `liveRoot` = the recipient's ACTUAL worktree root (agentWorktreePath
      // handles the meta.worktree/archive/storageDir cases). It lets the stager
      // keep project-relative refs and in-worktree absolute paths literal (live
      // files, even not-yet-created ones) instead of freezing them to /tmp;
      // only files OUTSIDE the worktree are copied. `baseDir` still resolves
      // out-of-project relative refs.
      staged = await activeAttachmentStager()(
        message,
        opts?.attachmentBaseDir ?? agent.repoPath,
        agentWorktreePath(agent),
      );
    } catch (err) {
      // Staging failed BEFORE enqueue: nothing is queued and the stager has
      // already cleaned up any partial copies of its own. Surface an actionable
      // error so the dashboard keeps the editable draft — no partial delivery.
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Failed to stage message attachments: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    outgoing = staged.message;
    // Retain the cleanup handle ONLY to undo copies if the enqueue itself
    // fails; once a staged message is accepted into the queue the files are
    // retained indefinitely (the agent may not have read them yet). `staged`
    // reflects whether any file was COPIED, so cleanup keys off it.
    stagedCleanup = staged.staged ? staged.cleanup : null;
    // Suppress slash-command passthrough when the message BEGINS with a path
    // reference — INDEPENDENT of copying. An absolute path into the agent's OWN
    // worktree is kept literal (staged:false, no copy) yet still starts with `/`
    // and is data, not a command, so it must be prefixed rather than fired as a
    // slash command. Prefer the module's computed flag; the `?? staged.staged`
    // fallback preserves the copy-implies-prefix behavior for older injected
    // test stagers that don't return the flag. Note `??` (not `||`) so a genuine
    // leading `/compact` + a later attachment — module returns noPassthrough:
    // false but staged:true — still passes the command through.
    noPassthrough = staged.noPassthrough ?? staged.staged;
  }

  let queueDir: string;
  let inlineLock: OutboxLock | null = null;
  try {
    queueDir = opts?.outboxDir ?? agentOutboxDir(agent);
    const reservedKey = opts?.outboxDir === undefined ? agent.meta.queue_key : undefined;
    const notice = opts?.watchdogNotice;
    const checksGemini = notice && (notice.geminiSession || notice.managerSession || metadataCliOrClaude(agent.meta.model) === "agy");
    if (checksGemini && !await hasLiveWatchdog(agentDir)) {
      // Claim inline delivery before publishing this attempt. Another drainer
      // cannot accept it and then leave it waiting in a queue with no watchdog.
      inlineLock = await acquireOutboxLock(queueDir, { steal: true, create: reservedKey === undefined, timeoutMs: 0 });
      if (!inlineLock) return { ok: false, exitCode: 1, stdout: "", stderr: "Watchdog notice delivery is busy" };
    }
    if (opts?.peerSend) {
      const { isDeliveryPaneLive } = await import("./tmux-poller");
      const system = agent.id === IB_COORDINATOR_SESSION && tmuxSession === IB_COORDINATOR_SESSION;
      const probe = () => waitForIO(opts.peerSend!, system ? isSystemCoordinatorDeliveryPaneLive : () => isDeliveryPaneLive(tmuxSession));
      let live = await probe();
      if (live && opts.peerSend.prepareMessage) {
        outgoing = await opts.peerSend.prepareMessage();
        live = await probe();
      }
      if (!live) return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' is not running` };
      await opts.peerSend.beforeEnqueue();
    }
    const attemptId = inlineLock ? crypto.randomUUID() : undefined;
    const queued = await enqueueOutbox(queueDir, {
      id: attemptId,
      message: outgoing, fromAgent: fromId, peerSender: opts?.peerSend?.senderKind, raw, team: opts?.team, noPassthrough,
      watchdogNotice: opts?.watchdogNotice,
      autoprompt: opts?.autoprompt,
      codexShellWakeup: opts?.codexShellWakeup,
      systemCommandTarget: opts?.systemCommandTarget,
      deliverAtMs: opts?.deliverAtMs,
    }, reservedKey, opts?.peerSend?.signal ?? opts?.queueGuard?.signal, opts?.queueGuard);
    if (inlineLock) {
      return await drainOutbox(agent, queueDir, {
        recheckQueue: true,
        inlineNotice: { lock: inlineLock, id: queued.id, newRecord: queued.id === attemptId },
      });
    }
  } catch (err) {
    if (inlineLock) await releaseOutboxLock(inlineLock);
    // Enqueue failed — nothing is queued. Undo any staged copies so an
    // abandoned attempt leaves no unused attachment behind (no partial copy).
    if (stagedCleanup) await stagedCleanup().catch(() => {});
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to enqueue message: ${err}` };
  }

  if (opts?.deliverAtMs !== undefined) {
    return { ok: true, exitCode: 0, stdout: `Scheduled for ${agent.id}`, stderr: "" };
  }
  const stdout = fromId ? "" : `Sent to ${agent.id}`;

  async function drainIfNeeded(): Promise<IbCommandResult> {
    if (await hasLiveWatchdog(agentDir)) return { ok: true, exitCode: 0, stdout, stderr: "" };
    return drainOutbox(agent, queueDir, { recheckQueue: true });
  }

  if (opts?.peerSend) {
    const { log } = opts.peerSend;
    void drainIfNeeded().then(result => {
      if (!result.ok) log(result.stderr);
    }).catch(err => log(`Delivery error after enqueue: ${err}`));
    return { ok: true, exitCode: 0, stdout, stderr: "" };
  }

  // After a successful enqueue the message is durably queued. For a staged send
  // NOTHING past this point may surface as failure: reporting failure would make
  // the dashboard retry, re-stage under a FRESH /tmp path the outbox dedupe
  // cannot match, and DUPLICATE the message. That covers BOTH an inline drain
  // that returns ok:false AND any unexpected exception thrown by the watchdog
  // probe or the drain. Report success either way, keep the queued copy and the
  // staged files for the next drainer, and surface the underlying error as a
  // non-fatal stderr diagnostic.
  if (attachmentSend || noPassthrough || opts?.autoprompt) {
    try {
      const result = await drainIfNeeded();
      return { ok: true, exitCode: 0, stdout, stderr: result.ok ? "" : result.stderr };
    } catch (err) {
      return {
        ok: true,
        exitCode: 0,
        stdout,
        stderr: `Delivery error after enqueue (message retained): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Ordinary (non-staged) send — historical behavior exactly. If a live watchdog
  // will drain, just return — it owns delivery. (The system coordinator has no
  // per-agent watchdog, so a coordinator send always drains inline below.)
  const result = await drainIfNeeded();
  // Preserve the historical stdout shape (drainOutbox returns deliverMessage's
  // result, whose stdout already matches; but on empty/lock-skip it returns a
  // generic success — normalize the success stdout to the sender-aware value).
  if (result.ok) {
    return { ok: true, exitCode: 0, stdout, stderr: "" };
  }
  return result;
}

// ===========================================================================
// Teams — fan-out + command layer (SPEC §16.3/§16.4). The registry primitives
// live in `./teams` (frozen API: getTeam/listTeams/createTeam/deleteTeam/
// addMember/removeMember/pruneDeadMembers + name validation). This layer owns
// the resolver-side fan-out (`teamSend`), the `ib team` subcommands, the
// `ib roster` listing, and the JOIN / per-agent-team-REMOVE leave notices
// (§16.4.1/§16.4.2). Notices are best-effort: a delivery failure never fails
// the command (§16.4.1).
// ===========================================================================

/** Format `name` as a non-zero IbCommandResult error line (stderr + exit 1). */
function teamErr(message: string): IbCommandResult {
  return { ok: false, exitCode: 1, stdout: "", stderr: message };
}

/** Format `name` as a success IbCommandResult (stdout + exit 0). */
function teamOk(stdout: string): IbCommandResult {
  return { ok: true, exitCode: 0, stdout, stderr: "" };
}

/**
 * `teamSend` result. Extends `IbCommandResult` (so every existing caller,
 * including the CLI's `printAndExit`, keeps working unchanged) with the set of
 * members known-delivered after this call — the retry contract for staged
 * attachment sends (see `teamSend`).
 */
export interface TeamSendResult extends IbCommandResult {
  /**
   * Every member known-delivered after this call: those skipped via
   * `opts.skipRecipientIds` (accepted on a prior attempt) plus those newly
   * accepted here. Feed back as `skipRecipientIds` on an identical-draft retry
   * so no member is staged or delivered twice. Present on every return path
   * (empty when nothing has been accepted).
   */
  acceptedRecipientIds: string[];
}

/**
 * Build the set of all live agent ids across every registered repo. Used to
 * decide membership liveness for lazy pruning (§16.5): a member is "alive" iff
 * its agent still resolves to a real, non-archived agent directory. We pass
 * `includeArchived: false` so archived agents are excluded — an archived
 * member is dead from the team's perspective, and a stale roster entry should
 * be pruned, not treated as alive.
 */
async function liveAgentIds(repos: RepoEntry[]): Promise<Set<string>> {
  const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
  return new Set(agents.map((a) => a.id));
}

/**
 * Resolve the sender id for a team send the SAME way `sendMessage` does:
 * explicit `--from` wins, else cwd auto-detection (`resolveSenderId`). Returns
 * `""` when no sender can be detected (human/CLI from outside a worktree),
 * which excludes nobody — the correct behavior for a human-driven team send.
 * `resolveSenderId`'s `repoPath` argument is only used for logging context, so
 * any member's repoPath (or `""`) is fine here; we only need the resolved id.
 */
function resolveTeamSenderId(repos: RepoEntry[], opts: { fromAgent?: string } | undefined): string {
  if (opts?.fromAgent) return opts.fromAgent;
  return resolveSenderId("", opts);
}

/**
 * Fan a message out to a team (§16.4). The caller (`ib send @<team>`) has
 * already resolved the `@`-target to a team via `resolveTarget`; `members` is
 * that resolved set, but this function re-derives the authoritative recipient
 * set itself so it can LAZY-PRUNE dead members from the stored roster at send
 * time (§16.5) — the resolver's snapshot may include ids that have since died.
 *
 * Sequence:
 *   1. Resolve the sender id (cwd/`--from`, same as `sendMessage`) for exclusion.
 *   2. Lazy-prune the roster: any stored member whose agent no longer exists is
 *      removed from `teams.json` (under the lock, by `pruneDeadMembers`).
 *   3. Fan out to each surviving member EXCEPT the sender, via `sendMessage`
 *      with the `team` opt set (so the delivery prefix renders `in @<team>`).
 *   4. Empty recipient set (no members / only-sender / all-pruned) is a no-op
 *      SUCCESS printing `no recipients in @<team>` (§16.4 empty-set no-op).
 *
 * Per-member sends are best-effort: a single failure is recorded but does not
 * abort the rest, and the aggregate result is non-zero only if EVERY attempted
 * send failed (mirrors §16.4.1 best-effort notices).
 *
 * Send-time attachment staging (dashboard opt-in only, `opts.stageAttachments`)
 * is threaded to each per-member `sendMessage`, which stages the referenced
 * files against that member's own `repoPath` (unless `opts.attachmentBaseDir`
 * overrides the base) — each recipient reads its own `/tmp` snapshot. Because a
 * staged send is durably queued once accepted (see `sendMessage`), an
 * identical-draft RETRY must not re-stage and duplicate-deliver to members that
 * already accepted it. The retry contract for that:
 *   - `opts.skipRecipientIds` — members to skip (those already accepted).
 *   - result `acceptedRecipientIds` — every member known-delivered after this
 *     call (the skipped set ∪ members newly accepted here). The dashboard feeds
 *     this back as `skipRecipientIds` on the next retry of the same draft, so no
 *     member is ever staged/delivered twice. Like `stageAttachments`, both are
 *     internal and NEVER exposed through a CLI flag.
 *
 * Result-code divergence for staged sends: unlike a legacy fan-out (which keeps
 * §16.4.1 partial-success — ok unless EVERY member failed), a staged send
 * returns `ok:false` whenever ANY member failed, so the dashboard keeps the
 * draft open and retries the failed members (skipping the accepted ones). The
 * accepted members are still reported in `acceptedRecipientIds` on that failure.
 *
 * Room-history divergence for staged sends: a legacy fan-out records the room
 * history line REGARDLESS of delivery outcome (§17.4). A staged send WITH
 * recipients instead records it only when a fresh attempt (empty skip) delivered
 * to at least one member — a total staging failure records nothing, and because
 * that failure returns an empty `acceptedRecipientIds`, its same-draft retry
 * also arrives with an empty skip set, so recording once delivery first succeeds
 * yields exactly one room line across the failed-then-retried sequence (no
 * duplicate). A staged send with NO recipients (empty/self-only team) is a
 * room-only send with nothing to stage — it records once like a legacy send,
 * but only on a FRESH attempt (empty skip): a skip-carrying retry that finds the
 * roster emptied by pruning was already recorded on its accepting attempt, so it
 * records nothing here.
 */
export async function teamSend(
  teamName: string,
  members: Agent[],
  message: string,
  opts:
    | {
        fromAgent?: string;
        noPassthrough?: boolean;
        queueGuard?: import("./outbox").LocalQueueGuard;
        /** Dashboard-only: stage local file paths per recipient (see docstring). */
        stageAttachments?: boolean;
        /** Base dir for relative attachment paths; defaults to each recipient's repoPath. */
        attachmentBaseDir?: string;
        /** Members to skip (already accepted on a prior identical-draft attempt). */
        skipRecipientIds?: string[];
        /**
         * Internal (send broker): a recipient for which this returns true is
         * dropped, like the sender. The sender is excluded by id only, and the
         * id in a meta.json is its agent's own to write; the broker uses this
         * to drop its requester by directory too. Never a CLI flag.
         */
        excludeRecipient?: (agent: Agent) => Promise<boolean>;
      }
    | undefined,
  repos: RepoEntry[],
): Promise<TeamSendResult> {
  const name = normalizeTeamName(teamName);
  const senderId = resolveTeamSenderId(repos, opts);

  // Lazy-prune dead members from the stored roster (§16.5): a member is alive
  // iff it resolves to a still-existing agent directory. The predicate RECOMPUTES
  // the live set on each call rather than closing over a pre-lock snapshot —
  // pruneDeadMembers invokes it during BOTH its unlocked pre-scan AND its in-lock
  // re-scan, and the in-lock pass MUST see fresh state. A frozen Set snapshotted
  // before the lock would mis-prune a member added in the race window (e.g.
  // `ib team add` committing concurrently): the in-lock re-test would not find
  // the just-joined id in the stale Set and would silently drop it. Recomputing
  // fresh each call closes that window.
  const isAlive = async (id: string) => (await liveAgentIds(repos)).has(id);
  const pruneRes = await pruneDeadMembers(name, isAlive);
  if (!pruneRes.team) {
    // Team vanished between resolveTarget and here — treat as not found.
    return { ...teamErr(`Error: team @${name} not found`), acceptedRecipientIds: [] };
  }

  // Build the recipient Agent list from the SURVIVING roster, excluding the
  // sender. Map ids back to Agents via the resolved `members` first (fast),
  // falling back to a fresh readAllAgents lookup for any survivor not in the
  // resolver's snapshot (it pruned members it couldn't resolve, but a survivor
  // is by definition resolvable).
  const byId = new Map(members.map((m) => [m.id, m]));
  const survivors = pruneRes.team.members.filter((id) => id !== senderId);
  let lookupAgents: Agent[] | null = null;
  const recipients: Agent[] = [];
  for (const id of survivors) {
    let agent = byId.get(id);
    if (!agent) {
      if (!lookupAgents) {
        const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
        lookupAgents = agents;
      }
      agent = lookupAgents.find((a) => a.id === id);
    }
    if (agent && !(await opts?.excludeRecipient?.(agent))) recipients.push(agent);
  }

  // Record ONE channel record per send to the shared team channel (§17.4) — the
  // chat box's backing history. ALWAYS the ORIGINAL `message` (staged sends
  // rewrite paths per recipient; the room shows the human's intent, not any one
  // /tmp snapshot). ONE record per send, never per recipient. Best-effort: a
  // channel-append failure must never fail the send (§17.4).
  const skip = new Set(opts?.skipRecipientIds ?? []);
  const stagedSend = opts?.stageAttachments === true || opts?.noPassthrough === true;
  const recordRoomMessage = async () => {
    if (!message) return;
    await appendChannelMessage(name, {
      ts: Math.floor(Date.now() / 1000),
      fromAgent: senderId,
      message,
    }).then(() => opts?.queueGuard?.accepted?.(), () => {});
  };

  // Legacy (non-staged) fan-out records the message REGARDLESS of delivery
  // outcome and even for an empty/self-only recipient set (§17.4 record-
  // regardless): the channel is the room's history, not a delivery receipt. So
  // it records here, before the empty-recipient early return. A non-staged send
  // never carries a skip set, so it records exactly once.
  //
  // A STAGED send diverges (deferred to AFTER the send loop): it must record
  // only when at least one recipient NEWLY accepts AND this is a fresh attempt
  // (empty skip). A total staging failure yields accepted=[] and returns an
  // empty acceptedRecipientIds, so a same-draft retry ALSO arrives with an empty
  // skip set — gating on empty-skip alone (as before) would append a SECOND
  // room line on that retry. Gating on "newly accepted > 0 && skip empty" adds
  // no line for a failed attempt and exactly one line once delivery first
  // succeeds. (Manager: reflect this staged divergence in SPEC.)
  if (!stagedSend) await recordRoomMessage();

  if (recipients.length === 0) {
    // No one to deliver to — empty team, self-only, or all-pruned. A room-only
    // send: nothing to stage or copy. Still record the room history line (§17.4
    // records even with an empty recipient set). A legacy send already recorded
    // it above; a STAGED send records it HERE (its deferred post-loop record
    // never runs when there are no recipients) — but ONLY on a fresh attempt
    // (empty skip). A retry that empties the roster (a member accepted on the
    // first attempt, then every member was pruned before the skip-carrying
    // retry) already recorded on that first attempt; recording again here would
    // duplicate the line, so the skip guard suppresses it.
    if (stagedSend && skip.size === 0) {
      if (opts?.queueGuard) { await opts.queueGuard.beforeAppend(); opts.queueGuard.signal.throwIfAborted(); }
      await recordRoomMessage();
    }
    return { ...teamOk(`no recipients in @${name}`), acceptedRecipientIds: [] };
  }

  // Members skipped because a prior identical-draft attempt already accepted
  // them are, by definition, still known-delivered — seed the accepted set with
  // them so the result reports the complete "safe to skip" set to the caller.
  const accepted = new Set<string>();
  const toSend: Agent[] = [];
  for (const recipient of recipients) {
    if (skip.has(recipient.id)) accepted.add(recipient.id);
    else toSend.push(recipient);
  }

  if (toSend.length === 0) {
    // Every current recipient was already accepted on a prior attempt — nothing
    // to re-send. Success no-op; report the full accepted set unchanged.
    return {
      ...teamOk(`all ${recipients.length} recipient(s) of @${name} already delivered`),
      acceptedRecipientIds: [...accepted],
    };
  }

  const fromAgent = senderId;
  let failures = 0;
  let newlyAccepted = 0;
  const failureLines: string[] = [];
  for (const recipient of toSend) {
    // Thread the dashboard-only staging opts through: each recipient stages the
    // referenced files against its own repoPath (unless attachmentBaseDir
    // overrides) and reads its own /tmp snapshot. A staged send that is accepted
    // into the queue reports ok even if its inline drain fails (see
    // sendMessage), so an accepted member here is durably queued and safe to
    // skip on retry.
    const res = await sendMessage(recipient, message, {
      fromAgent,
      team: name,
      ...(opts?.queueGuard && { queueGuard: opts.queueGuard }),
      noPassthrough: opts?.noPassthrough,
      stageAttachments: opts?.stageAttachments,
      attachmentBaseDir: opts?.attachmentBaseDir,
    });
    if (res.ok) {
      accepted.add(recipient.id);
      newlyAccepted++;
    } else {
      failures++;
      failureLines.push(`  ${recipient.id}: ${res.stderr || "delivery failed"}`);
    }
  }

  // Staged send: record the room history line now that delivery outcomes are
  // known — only on a fresh attempt (empty skip) that delivered to at least one
  // member. A failed attempt (nothing newly accepted) records nothing, so its
  // same-draft retry (which also arrives with an empty skip set) records exactly
  // one line once delivery first succeeds; a genuine retry (non-empty skip) was
  // already recorded on the accepting attempt and appends nothing here.
  if (stagedSend && skip.size === 0 && newlyAccepted > 0) await recordRoomMessage();

  const acceptedRecipientIds = [...accepted];
  const delivered = toSend.length - failures;
  if (failures === toSend.length) {
    // Every ATTEMPTED send (this call) failed — surface as an error so the
    // caller exits non-zero. Any previously-accepted (skipped) members remain in
    // acceptedRecipientIds so a further retry keeps skipping them.
    return {
      ...teamErr(`Error: failed to deliver to all ${toSend.length} member(s) of @${name}:\n${failureLines.join("\n")}`),
      acceptedRecipientIds,
    };
  }
  // A staged send treats ANY per-member failure as a non-success (ok:false): the
  // dashboard must keep the draft open and RETRY the failed members, skipping
  // the accepted ones via acceptedRecipientIds — a partial ok:true would let the
  // UI close the draft and the failed members would never receive the file.
  // Legacy (non-staged) sends keep §16.4.1 partial-success semantics: a single
  // failed notice never fails the batch, so only the all-failed case above is an
  // error. Either way acceptedRecipientIds carries the known-delivered set.
  if (opts?.stageAttachments && failures > 0) {
    return {
      ...teamErr(
        `Error: delivered to ${delivered} of ${toSend.length} member(s) of @${name}; ${failures} failed:\n${failureLines.join("\n")}`,
      ),
      acceptedRecipientIds,
    };
  }
  let stdout = `Sent to ${delivered} member(s) of @${name}`;
  if (failures > 0) {
    stdout += `\n(${failures} delivery failure(s):\n${failureLines.join("\n")}\n)`;
  }
  return { ...teamOk(stdout), acceptedRecipientIds };
}

/**
 * Deliver the JOIN notice (§16.4.1) after a successful `ib team add` (persist-
 * then-notify: the membership write already happened under the lock). The
 * EXISTING members (post-write roster minus the newly-added id) each receive a
 * `joined the team` fan-out; the NEWLY-ADDED agent instead receives a one-time
 * instruction teaching the room reply protocol (since session-start may have
 * fired before it joined). Best-effort — any delivery failure is swallowed so
 * the command never fails (§16.4.1).
 *
 * When `suppressFanOut` is true, the audit log + channel system record still
 * fire (so team history is unaffected), but the per-recipient fan-out is
 * skipped — used by the TUI team-creation wizard to bulk-add members without
 * each one receiving an inbound `joined the team` message. The user's
 * subsequent first-message send (if any) becomes the single inbound delivery.
 */
async function fireJoinNotice(
  name: string,
  team: Team,
  addedId: string,
  repos: RepoEntry[],
  suppressFanOut: boolean = false,
): Promise<void> {
  // Audit the lifecycle event in the team's <team>.log (§17.4). Best-effort and
  // additive — never changes the notice fan-out below.
  await appendTeamLog(name, `agent ${addedId} joined`).catch(() => {});
  // Mirror the join into the team's channel.jsonl as a SYSTEM record so the
  // chat box renders it inline with chat, dimmed (§17.4 design update). Additive
  // to the audit log; both paths fire on every join.
  await appendChannelSystemMessage(name, addedId, "joined the team").catch(() => {});
  if (suppressFanOut) return;
  await fireJoinNoticeFanOut(name, team, addedId, repos);
}

/** Per-recipient JOIN delivery extracted from fireJoinNotice so the audit +
 *  channel-system records can fire independently of the inbound fan-out.
 *  Best-effort; any delivery failure is swallowed. */
async function fireJoinNoticeFanOut(
  name: string,
  team: Team,
  addedId: string,
  repos: RepoEntry[],
): Promise<void> {
  try {
    const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
    const byId = new Map(agents.map((a) => [a.id, a]));

    // Existing members (everyone in the post-write roster except the new joiner).
    for (const memberId of team.members) {
      if (memberId === addedId) continue;
      const member = byId.get(memberId);
      if (!member) continue;
      await sendMessage(member, "joined the team", { fromAgent: addedId, team: name }).catch(() => {});
    }

    // The newly-added agent gets the reply-protocol instruction (§16.4.1). It is
    // stamped from `@system` so it reads as a system instruction, not a peer
    // message. Carrying `team` keeps the `in @<team>` clause for consistency.
    const newAgent = byId.get(addedId);
    if (newAgent) {
      const instruction =
        `You were added to team @${name}. Messages in this room arrive as ` +
        `"[sent by <agent-id> in @${name}]: ...". The <agent-id> is who spoke; ` +
        `@${name} is where to reply. To reply to the room, run: ib send @${name} "<message>". ` +
        `See your teammates with: ib roster @${name}.`;
      await sendMessage(newAgent, instruction, { fromAgent: "@system", team: name }).catch(() => {});
    }
  } catch {
    // Best-effort — a notice failure must never fail `ib team add` (§16.4.1).
  }
}

/**
 * Deliver the per-agent LEAVE notice (§16.4.2) after a successful
 * `ib team remove` (persist-then-notify). The post-write members (the departed
 * id is already absent) each receive a `left the team` fan-out, with `fromAgent`
 * stamped EXPLICITLY to the departed id (§16.5 — never cwd-auto-detected).
 * Best-effort. (Leave notices for `ib retire`/`ib merge`/`ib nuke` belong to the
 * teardown path, owned by another module — NOT here.)
 */
async function fireRemoveLeaveNotice(
  name: string,
  team: Team,
  removedId: string,
  repos: RepoEntry[],
): Promise<void> {
  // Audit the lifecycle event in the team's <team>.log (§17.4). Best-effort and
  // additive — never changes the notice fan-out below.
  await appendTeamLog(name, `agent ${removedId} left`).catch(() => {});
  // Mirror the leave into the team's channel.jsonl as a SYSTEM record so the
  // chat box renders it inline with chat, dimmed (§17.4 design update).
  await appendChannelSystemMessage(name, removedId, "left the team").catch(() => {});
  try {
    const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
    const byId = new Map(agents.map((a) => [a.id, a]));
    for (const memberId of team.members) {
      const member = byId.get(memberId);
      if (!member) continue;
      await sendMessage(member, "left the team", { fromAgent: removedId, team: name }).catch(() => {});
    }
  } catch {
    // Best-effort — a notice failure must never fail `ib team remove` (§16.4.1).
  }
}

type TeamMemberTarget = string | Pick<Agent, "id" | "repoPath">;

/** Resolve CLI operands, or validate the exact agent already selected in the dashboard. */
async function resolveFullAgentId(
  target: TeamMemberTarget,
  repos: RepoEntry[],
): Promise<{ id: string } | { error: string }> {
  let agent: Pick<Agent, "id" | "repoPath">;
  if (typeof target === "string") {
    const { resolveAgentTarget } = await import("./resolve-target");
    const resolved = await resolveAgentTarget(target, repos);
    if (!resolved.agent) return { error: resolved.error ?? `Agent not found: ${target}` };
    agent = resolved.agent;
  } else {
    agent = target;
  }
  const label = typeof target === "string" ? target : `${target.repoPath}/${target.id}`;
  const error = `Cannot store '${label}' in the team roster: bare id '${agent.id}' does not identify this agent reliably`;
  const index = repos.findLastIndex((repo) => sameRepoPath(repo.path, agent.repoPath));
  if (index === -1) return { error };
  // Entries before the selected repo cannot override it in a last-wins map.
  const [selected, later] = await Promise.all([
    readAgentsOfRepos([repos[index]!], false),
    readAgentsOfRepos(repos.slice(index + 1), false),
  ]);
  const hasId = (member: Agent) => member.id === agent.id;
  const rosterMember = later.agents.findLast(hasId) ?? selected.agents.findLast(hasId);
  if (later.errors.length || !rosterMember || !sameRepoPath(rosterMember.repoPath, agent.repoPath) ||
      (rosterMember.storageDir && basename(rosterMember.storageDir) !== agent.id)) {
    return { error };
  }
  return { id: agent.id };
}

/**
 * `ib team create <name>` (§16.3). Validates the name (allowlist + reserved-word
 * collision per §16.1), then creates an empty team. Idempotency is NOT silent:
 * a duplicate name is an error, not a no-op (§16.3 — `create` errors when the
 * name already exists).
 */
export async function teamCreate(name: string, opts?: { createdBy?: string }): Promise<IbCommandResult> {
  const n = normalizeTeamName(name);
  if (!isValidTeamName(n)) {
    return teamErr(`Error: invalid team name "${n}" — team names must match [A-Za-z0-9_-]+`);
  }
  if (await isReservedTeamName(n)) {
    return teamErr(`Error: team name @${n} is reserved (collides with a coordinator/system/repo name)`);
  }
  try {
    await createTeam(n, opts?.createdBy ?? "", Math.floor(Date.now() / 1000));
  } catch {
    // createTeam throws only on the already-exists race/collision (§teams.ts).
    return teamErr(`Error: team @${n} already exists`);
  }
  // Audit the creation in the team's <team>.log (§17.4). Best-effort.
  await appendTeamLog(n, `team created by ${opts?.createdBy || "user"}`).catch(() => {});
  // Mirror the creation into the team's channel.jsonl as a SYSTEM record so
  // the chat box renders it inline with chat, dimmed (§17.4 design update).
  // DROP the `by <user>` suffix here — it's noise in the chat box; the full
  // attribution stays in the audit log above.
  await appendChannelSystemMessage(n, "@system", "team created").catch(() => {});
  return teamOk(`Created team @${n}`);
}

/**
 * `ib team add <name> <agent-id>` (§16.3). Errors if the team does not exist;
 * resolves the agent address via the shared resolver; no-op success
 * if already a member; fires the JOIN notice (§16.4.1) on a real add.
 *
 * Internal-use `opts.suppressJoinNotice` (TUI team-creation wizard only — NOT a
 * CLI flag): when true, the audit log + channel system record still fire so
 * team history is unaffected, but the per-recipient `joined the team` fan-out
 * is skipped. Used to bulk-add members so they don't receive N join notices
 * before the user's optional first message.
 */
export async function teamAdd(
  name: string,
  target: TeamMemberTarget,
  repos: RepoEntry[],
  opts?: { suppressJoinNotice?: boolean },
): Promise<IbCommandResult & { added?: boolean }> {
  const n = normalizeTeamName(name);
  if (!(await getTeam(n))) {
    return teamErr(`Error: team @${n} not found`);
  }
  const resolved = await resolveFullAgentId(target, repos);
  if ("error" in resolved) return teamErr(resolved.error);
  const id = resolved.id;

  const { added, team } = await addMember(n, id);
  if (!team) {
    // Team was deleted between our check and the locked write.
    return teamErr(`Error: team @${n} not found`);
  }
  if (!added) {
    return { ...teamOk(`agent ${id} is already in @${n}`), added };
  }
  // Persist-then-notify (§16.4.1): membership write committed under the lock;
  // fan the join notice to the post-write snapshot. Best-effort.
  await fireJoinNotice(n, team, id, repos, opts?.suppressJoinNotice === true);
  return { ...teamOk(`Added ${id} to @${n}`), added };
}

/**
 * `ib team remove <name> <agent-id>` (§16.3). Errors if the team does not exist;
 * resolves the agent address via the shared resolver; no-op success
 * if not a member; fires the per-agent LEAVE notice (§16.4.2) on a real removal.
 */
export async function teamRemove(name: string, target: TeamMemberTarget, repos: RepoEntry[]): Promise<IbCommandResult & { removed?: boolean }> {
  const n = normalizeTeamName(name);
  if (!(await getTeam(n))) {
    return teamErr(`Error: team @${n} not found`);
  }
  const resolved = await resolveFullAgentId(target, repos);
  if ("error" in resolved) return teamErr(resolved.error);
  return teamRemoveStoredMember(name, resolved.id, repos);
}

/** Remove an exact roster entry, including one whose agent is no longer visible. */
export async function teamRemoveStoredMember(name: string, id: string, repos: RepoEntry[]): Promise<IbCommandResult & { removed?: boolean }> {
  const n = normalizeTeamName(name);
  const { removed, team } = await removeMember(n, id);
  if (!team) {
    return teamErr(`Error: team @${n} not found`);
  }
  if (!removed) {
    return { ...teamOk(`agent ${id} was not in @${n}`), removed };
  }
  // Persist-then-notify (§16.4.2): leave notice to the post-write snapshot
  // (the departed id is already absent). Best-effort.
  await fireRemoveLeaveNotice(n, team, id, repos);
  return { ...teamOk(`Removed ${id} from @${n}`), removed };
}

/**
 * `ib team list` (§16.3). One line per team with its member count, sorted by
 * name for stable output. Empty → `No teams.`
 */
export async function teamList(): Promise<IbCommandResult> {
  const teams = await listTeams();
  if (teams.length === 0) {
    return teamOk("No teams.");
  }
  const lines = teams
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => `@${t.name}  ${t.members.length} member(s)`);
  return teamOk(lines.join("\n"));
}

/**
 * `ib team delete <name>` (§16.3). Removes the `teams.json` entry. Errors if the
 * team did not exist. Does NOT notify (the team is gone).
 */
export async function teamDelete(name: string): Promise<IbCommandResult> {
  const n = normalizeTeamName(name);
  const ok = await deleteTeam(n);
  if (!ok) {
    return teamErr(`Error: team @${n} not found`);
  }
  // Cleanup the team's channel + log files (§17.4 cleanup default) so a deleted
  // team leaves no orphaned files and a later `ib team create` of the same name
  // starts with a clean channel. Best-effort, in the COMMAND wrapper (not the
  // locked `deleteTeam` registry primitive). Placed after the successful delete.
  await deleteChannelFiles(n).catch(() => {});
  return teamOk(`Deleted team @${n}`);
}

/**
 * `ib roster <name>` (§16.3). Errors if the team does not exist. LAZY-prunes
 * dead members first (§16.5), then lists the surviving members one per line
 * with repo and current state where resolvable. Header `@<name> (<count> members):`.
 */
export async function roster(name: string, repos: RepoEntry[]): Promise<IbCommandResult> {
  const n = normalizeTeamName(name);
  if (!(await getTeam(n))) {
    return teamErr(`Error: team @${n} not found`);
  }
  // Lazy-prune dead members (§16.5), then list survivors with repo/state.
  // detectAgentStates mutates `agents` in place so `agent.state` reflects the
  // live detected state (§16.3: "state read via detectAgentStates()") instead of
  // the uniform "unknown" readAllAgents assigns.
  const { agents } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
  // Read-only display: explicitly opt out of reaping. detectAgentStates
  // defaults to reap-disabled, but pass {reap: false} to make intent
  // unambiguous — `roster` must never side-effect agents.
  await detectAgentStates(agents, { reap: false });
  const byId = new Map(agents.map((a) => [a.id, a]));
  // The liveness predicate RECOMPUTES the live set on each call rather than
  // closing over a pre-lock snapshot. pruneDeadMembers invokes it during both its
  // unlocked pre-scan and its in-lock re-scan; the in-lock pass MUST see fresh
  // state so a member added in the race window (e.g. a concurrent `ib team add`)
  // is not mis-pruned against a stale Set. See teamSend for the same fix.
  const isAlive = async (id: string) => (await liveAgentIds(repos)).has(id);
  const pruneRes = await pruneDeadMembers(n, isAlive);
  if (!pruneRes.team) {
    // Deleted between the existence check and the prune.
    return teamErr(`Error: team @${n} not found`);
  }
  const { formatTeamRoster } = await import("./read-command-format");
  return teamOk(formatTeamRoster(n, pruneRes.team.members, byId));
}

export interface NewAgentOptions {
  name?: string;
  type?: string;
  model?: string;
  effort?: string;
  manager?: string;
  noWorktree?: boolean;
  print?: boolean;
  spawnedBy?: SpawnedBy;
  /**
   * Write `"auto_retire": true` into meta.json, so the watchdog retires the
   * agent once it completes (SPEC §21.3). Set by the scheduler for a task with
   * auto-retire on (§21.2); nothing is written when it is not true.
   */
  autoRetire?: boolean;
  /** Override cwd for auto-detect manager (used in tests). */
  _cwd?: string;
  /**
   * INTERNAL. The already-verified calling agent, supplied by the CLI or by the watchdog
   * spawn broker (spawn-broker.ts) after it checked the requester's meta against
   * its sealed record. It replaces the cwd-based caller lookup, which cannot work
   * from the watchdog: for a worktree:false agent the lookup verifies process
   * ancestry, and the watchdog is not a descendant of the agent's CLI, so the
   * caller would come back null and be treated as an unrestricted human. Every
   * caller gate below (canSpawnChildren, user-only --model, spawnedBy) then
   * applies to this identity exactly as it would to a direct call. The CLI never
   * populates this field from user input.
   */
  _trustedCaller?: ResolvedCallerContext | null;
}

/** Spawn context for newAgent operations */
export const newAgentSpawnCtx = new SpawnContext();
/** Override delay for newAgent tests (null = use real delay) */
let newAgentDelayOverrideMs: number | null = null;
/**
 * Override the hard timeout (ms) for the spawn-time `agy --version` probe
 * (null = use AGY_VERSION_PROBE_TIMEOUT_MS). Tests set a tiny value so the
 * never-resolving-runner case proves the spawn proceeds without waiting the
 * full 5s.
 */
let agyVersionProbeTimeoutOverrideMs: number | null = null;

/** Override the newAgent spawn runner (for testing). Sets delay to 0 by default. */
export function setNewAgentSpawnRunner(runner: SpawnFn): void {
  newAgentSpawnCtx.set(runner);
  newAgentDelayOverrideMs = 0;
}

/** Reset the newAgent spawn runner */
export function resetNewAgentSpawnRunner(): void {
  newAgentSpawnCtx.reset();
  newAgentDelayOverrideMs = null;
  agyVersionProbeTimeoutOverrideMs = null;
  callerMetaReaderOverride = null;
  noWorktreeCallerResolverOverride = null;
}

/** Override the `agy --version` probe timeout (ms) for tests. null = default. */
export function setAgyVersionProbeTimeoutMs(ms: number | null): void {
  agyVersionProbeTimeoutOverrideMs = ms;
}

/** Type for readCallerMetaFromCwd override in tests */
export type CallerMetaReaderFn = (cwd: string) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
export type NoWorktreeCallerResolverFn = (cwd: string, options?: CallerLookupOptions & { coordinatorId?: string; roots?: string[] }) => Promise<NoWorktreeCaller | null>;

let callerMetaReaderOverride: CallerMetaReaderFn | null = null;
let noWorktreeCallerResolverOverride: NoWorktreeCallerResolverFn | null = null;

/** Override the caller meta reader for newAgent tests (e.g. to isolate tests from ambient agent worktrees) */
export function setNewAgentCallerMetaReader(fn: CallerMetaReaderFn): void {
  callerMetaReaderOverride = fn;
}

/** Reset the caller meta reader override */
export function resetNewAgentCallerMetaReader(): void {
  callerMetaReaderOverride = null;
}

/** Override trusted no-worktree caller resolution for deterministic tests. */
export function setNewAgentNoWorktreeCallerResolver(fn: NoWorktreeCallerResolverFn): void {
  noWorktreeCallerResolverOverride = fn;
}

/** Reset trusted no-worktree caller resolution. */
export function resetNewAgentNoWorktreeCallerResolver(): void {
  noWorktreeCallerResolverOverride = null;
}

/**
 * Injectable spawn function for the hook-dispatcher dry-run precheck, shared by
 * BOTH the codex and agy spawn/resume paths (each runs `ib hooks <event> <id>
 * --dry-run`). Takes an explicit `cwd` so the subprocess inherits the agent's
 * worktree path — without this, the dry-run resolves agentsDir relative to the
 * parent process's cwd, which is wrong when the spawn caller (e.g. system
 * coordinator) lives outside any worktree.
 *
 * Kept separate from SpawnContext/SpawnFn so we don't have to widen the
 * shared signature; tests can inject via setDispatcherDryRunSpawnRunner.
 */
export type DispatcherDryRunFn = (
  cmd: string[],
  cwd: string,
  proposalDir?: string,
) => import("./types").SpawnResult;

// stdin: "ignore" — same discipline as the `agy --version` probe. The dry-run
// companion feeds the handler a synthetic payload (it never reads real stdin),
// so closing the child's stdin is belt-and-suspenders that costs nothing and
// guarantees the precheck subprocess can't inherit an open stdin pipe.
const defaultDispatcherDryRunFn: DispatcherDryRunFn = (cmd, cwd, proposalDir) =>
  Bun.spawn(cmd, {
    stdout: "pipe", stderr: "pipe", stdin: "ignore", cwd,
    env: { ...process.env, [CODEX_PREFLIGHT_DIR_ENV]: proposalDir },
  }) as import("./types").SpawnResult;

/**
 * Hard timeout for a single `ib hooks <event> --dry-run` precheck subprocess.
 * The hooks.json runtime timeout is 30s; the dry-run itself does trivial work
 * (a synthetic payload through the real handler), so a generous 15s guards
 * against a wedged subprocess without ever tripping a healthy precheck. On
 * timeout the precheck reports a non-zero exit so the spawn refuses cleanly
 * (fail-closed) rather than hanging.
 */
export const DISPATCHER_DRY_RUN_TIMEOUT_MS = 15_000;

class DispatcherDryRunContext {
  private _fn: DispatcherDryRunFn = defaultDispatcherDryRunFn;

  set(fn: DispatcherDryRunFn): void {
    this._fn = fn;
  }

  reset(): void {
    this._fn = defaultDispatcherDryRunFn;
  }

  async run(
    cmd: string[],
    cwd: string,
    timeoutMs: number = DISPATCHER_DRY_RUN_TIMEOUT_MS,
    proposalDir?: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const proc = this._fn(cmd, cwd, proposalDir);
    const drain: Promise<{ stdout: string; stderr: string; exitCode: number } | null> = (async () => {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const exitCode = await proc.exited;
      return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
    })().catch(() => null);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });

    try {
      const result = await Promise.race([drain, timeout]);
      if (result === null) {
        try { proc.kill?.(); } catch { /* best-effort */ }
        return { stdout: "", stderr: `dispatcher precheck timed out after ${timeoutMs}ms`, exitCode: 1 };
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Spawn context for the shared codex/agy spawn- and resume-time dispatcher dry-run precheck. */
export const dispatcherDryRunSpawnCtx = new DispatcherDryRunContext();

async function preflightCodexHooks(ib: string, id: string, cwd: string, proposalDir?: string): Promise<void> {
  for (const event of ["pre-tool-use", "session-start", "user-prompt-submit", "stop"]) {
    const hook = `codex-${event}`;
    const result = await dispatcherDryRunSpawnCtx.run([ib, "hooks", hook, id, "--dry-run"], cwd, undefined, proposalDir);
    if (result.exitCode !== 0) {
      throw new Error(`codex dispatcher precheck failed (${hook}): ${result.stderr || `exit code ${result.exitCode}`}`);
    }
  }
}

async function resolveCoordinatorCodexBinary(runner: SpawnContext): Promise<string> {
  const result = await runner.run(["which", "codex"]);
  const binary = result.stdout.trim();
  if (result.exitCode !== 0 || !isAbsolute(binary) || !isValidShellPath(binary)) {
    throw new Error("Codex CLI not found on PATH. Install codex before launching a Codex or LM Studio repo coordinator.");
  }
  const { preflightCoordinatorCodexVersion } = await import("./codex-config");
  await preflightCoordinatorCodexVersion(binary, runner.runner);
  return binary;
}

async function stopUnverifiedRepoCodexPane(
  runner: SpawnContext, launch: RepoCodexPane | undefined, agentDir: string, launchId: string,
  opts?: { confirmStopped?: boolean },
): Promise<boolean> {
  if (launch) {
    try {
      await runRepoCodexPaneCommand(runner.runner, launch, ["display-message", "-p", "-t", launch.pane], { allowDead: true });
      const meta = await Bun.file(join(agentDir, "meta.json")).json().catch(() => null);
      const pid = Number(meta?.claude_pid);
      // Codex ignores HUP. Terminating this launch's registered child also
      // lets its wrapper exit and stop its sandbox proxy.
      const startup = parseRepoCodexStartup(meta?.repo_codex_startup);
      if (startup?.launchId === launchId && startup.panePid === launch.panePid &&
          Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid &&
          isPidIdentityCurrentCtx.fn(pid, meta.claude_pid_epoch)) {
        await terminateProcess({ pid, label: "codex", agentId: meta.id, tmuxSession: launch.session, reason: "unverified repo startup", pidEpoch: meta.claude_pid_epoch });
      }
      await runRepoCodexPaneCommand(runner.runner, launch, ["kill-pane", "-t", launch.pane], { allowDead: true });
    } catch {
      // A missing pane or a replaced binding can no longer be torn down here.
      if (opts?.confirmStopped && (await probeTmuxSession(launch.session)).status !== "missing") return false;
    }
  }
  return mutateRepoCodexLaunchMeta(agentDir, (meta) => {
    const current = parseRepoCodexStartup(meta.repo_codex_startup);
    if (current?.launchId !== launchId || (launch && current.panePid && current.panePid !== launch.panePid)) return null;
    if (meta.state !== "stopped") delete meta.ack;
    meta.state = "stopped";
    meta.state_updated_at = Math.floor(Date.now() / 1000);
  });
}

async function configureRepoCodexPane(spawn: SpawnFn, launch: RepoCodexPane, agentDir: string, paneDiedHook: string): Promise<void> {
  if (!await bindRepoCodexPaneMeta(agentDir, launch)) throw new Error("Repo Codex coordinator launch changed before startup");
  for (const [name, value] of [["history-limit", "50000"], ["remain-on-exit", "on"], ["window-size", "manual"]] as const) {
    await runRepoCodexPaneCommand(spawn, launch, ["set-option", "-w", "-t", launch.pane, name, value]);
  }
  await runRepoCodexPaneCommand(spawn, launch, ["set-hook", "-t", launch.pane, "pane-died", paneDiedHook]);
}

/** Override the dispatcher dry-run spawn runner (for testing). */
export function setDispatcherDryRunSpawnRunner(fn: DispatcherDryRunFn): void {
  dispatcherDryRunSpawnCtx.set(fn);
}

/** Reset the dispatcher dry-run spawn runner. */
export function resetDispatcherDryRunSpawnRunner(): void {
  dispatcherDryRunSpawnCtx.reset();
}

const WATCHDOG_READY_TIMEOUT_MS = 5_000;
// Allow a cooperative owner to observe invalidation across one watchdog poll.
const WATCHDOG_SHUTDOWN_TIMEOUT_MS = 6_000;
const WATCHDOG_POLL_MS = 50;
let watchdogOwnerProbeForTesting: {
  read: typeof readLiveWatchdogOwner;
  timeoutMs: number;
} | undefined;

/** Read-only seam for modeling publication and exit behind a mocked tmux job. */
export function setWatchdogOwnerProbeForTesting(
  read?: typeof readLiveWatchdogOwner,
  timeoutMs = 250,
): void {
  watchdogOwnerProbeForTesting = read ? { read, timeoutMs } : undefined;
}

function watchdogError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function acquireWatchdogHandoff(agentDir: string): Promise<AsyncDisposable | null> {
  // Keep the transient lock free for the old owner's final heartbeat write
  // and the new owner's first one. This sibling lock survives a reset.
  const lock = await acquireAgentLifecycleLock(`${agentDir}.watchdog-handoff`, 0);
  return lock ? { [Symbol.asyncDispose]: () => lock.release() } : null;
}

function watchdogHandoffBusy(id: string): IbCommandResult {
  return { ok: false, exitCode: 1, stdout: "", stderr: `Watchdog handoff for '${id}' is busy — try again` };
}

class WatchdogShutdownTimeout extends Error {}

async function stopAgentWatchdog(agentDir: string): Promise<void> {
  // Clear the desired generation first. A helper admitted by tmux but still
  // starting will then fail its ownership check.
  await setWatchdogLaunch(agentDir, null);
  const readOwner = watchdogOwnerProbeForTesting?.read ?? readLiveWatchdogOwner;
  const deadline = performance.now() + (watchdogOwnerProbeForTesting?.timeoutMs ?? WATCHDOG_SHUTDOWN_TIMEOUT_MS);
  let owner = await readOwner(agentDir);
  if (owner && owner.pid > 1 && owner.pid !== process.pid && owner.startedAt != null &&
      processStartEpochSecondsCtx.fn(owner.pid) === owner.startedAt) {
    killPidCtx.fn(owner.pid, "SIGTERM");
  }
  while (owner) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new WatchdogShutdownTimeout(
        `Previous watchdog for '${basename(agentDir)}' (pid ${owner.pid}) is still draining after the shutdown deadline`,
      );
    }
    await Bun.sleep(Math.min(WATCHDOG_POLL_MS, remaining));
    owner = await readOwner(agentDir);
  }
}

async function startAgentWatchdog(
  runner: SpawnContext, agent: { id: string; repoPath: string }, agentDir: string, mockedTmux: boolean,
): Promise<void> {
  const executable = resolveTrustedIbCommandArgs();
  if (!executable) throw new Error("Could not resolve the trusted running ib command for the watchdog");
  const launchId = crypto.randomUUID();
  const build = getIbBuildIdentity();
  const watchdogLog = join(agentDir, "watchdog.log");
  await setWatchdogLaunch(agentDir, launchId);
  await logAgent(agentDir, `[watchdog] spawning launch=${launchId} parent_pid=${process.pid} build=${build}`);
  // The tmux server launches outside the invoking agent's sandbox.
  await spawnHelperViaTmuxServer(
    runner, agent.repoPath, [...executable, "watchdog", agent.id, "--launch-id", launchId], watchdogLog,
  );

  // A mock tmux runner acknowledges the job without running a child. Tests
  // that exercise the handshake supply a read-only owner probe as well.
  if (mockedTmux && !watchdogOwnerProbeForTesting) return;
  const readOwner = watchdogOwnerProbeForTesting?.read ?? readLiveWatchdogOwner;
  const deadline = performance.now() + (watchdogOwnerProbeForTesting?.timeoutMs ?? WATCHDOG_READY_TIMEOUT_MS);
  while (true) {
    const owner = await readOwner(agentDir);
    if (owner?.ready && owner.launchId === launchId) {
      await logAgent(agentDir, `[watchdog] ready launch=${launchId} pid=${owner.pid} build=${owner.build}`);
      return;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await Bun.sleep(Math.min(WATCHDOG_POLL_MS, remaining));
  }
  throw new Error(`Watchdog for '${agent.id}' did not become ready for launch ${launchId}. See ${watchdogLog}`);
}

async function unwindWatchdogLaunch(
  runner: SpawnContext, agentDir: string, tmuxSession: string, repoCodexLaunchId: string | undefined,
  repoCodexPane: RepoCodexPane | undefined, error: unknown, brokeredAgent?: Agent,
): Promise<string> {
  const details = [`Watchdog startup failed: ${watchdogError(error)}`];
  try {
    await stopAgentWatchdog(agentDir);
  } catch (stopError) {
    details.push(watchdogError(stopError));
  }
  try {
    if (repoCodexLaunchId) {
      if (!await stopUnverifiedRepoCodexPane(runner, repoCodexPane, agentDir, repoCodexLaunchId, {
        confirmStopped: true,
      })) {
        details.push("Could not stop the repo Codex launch");
      }
    } else {
      details.push(...await stopAgentSessionAfterWatchdogFailure(runner, agentDir, tmuxSession, brokeredAgent));
    }
  } catch (stopError) {
    details.push(watchdogError(stopError));
  }
  return details.join("\n");
}

async function stopAgentSessionAfterWatchdogFailure(
  runner: SpawnContext, agentDir: string, tmuxSession: string, brokeredAgent?: Agent,
): Promise<string[]> {
  const details: string[] = [];
  const meta = await Bun.file(join(agentDir, "meta.json")).json().catch(() => null);
  const pid = Number(meta?.claude_pid);
  const pidEpoch = meta?.claude_pid_epoch;
  if (meta?.tmux_session === tmuxSession && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid &&
      isPidAliveCtx.fn(pid)) {
    if (typeof pidEpoch !== "number" || !isPidIdentityCurrentCtx.fn(pid, pidEpoch) ||
        (brokeredAgent && !await brokeredResumeCliMatches(brokeredAgent, agentDir, meta, pid))) {
      details.push(`Could not verify CLI pid ${pid} for '${basename(agentDir)}'`);
    } else {
      const stopped = await terminateProcess({
        pid, pidEpoch, label: "watchdog-startup", agentId: basename(agentDir), tmuxSession,
      });
      if (!stopped.killed) details.push(`Could not stop CLI pid ${pid} for '${basename(agentDir)}'`);
    }
  }

  // Terminate the CLI before closing the pane. Its launcher observes the
  // child exit and runs the EXIT trap that owns the detached egress proxy.
  const proxyPidPath = join(agentDir, "sandbox-proxy.pid");
  const proxyCleanupDeadline = performance.now() + 500;
  while (await Bun.file(proxyPidPath).exists()) {
    if (performance.now() >= proxyCleanupDeadline) {
      details.push(`Sandbox proxy cleanup did not finish for '${basename(agentDir)}'`);
      break;
    }
    await Bun.sleep(WATCHDOG_POLL_MS);
  }
  const failure = await stopExactTmuxSession(runner, tmuxSession);
  if (failure) details.push(failure);
  else await writeAgentState(agentDir, "stopped");
  return details;
}

async function stopExactTmuxSession(runner: SpawnContext, tmuxSession: string): Promise<string | null> {
  const stopped = await runner.run(["tmux", "kill-session", "-t", tmuxSessionTarget(tmuxSession)])
    .catch(error => ({ exitCode: null, stderr: watchdogError(error) }));
  if (stopped.exitCode === 0 || (await probeTmuxSession(tmuxSession)).status === "missing") return null;
  return `Could not stop tmux session '${tmuxSession}': ${stopped.stderr || `exit ${stopped.exitCode}`}`;
}

async function finishTimedOutPause(
  runner: SpawnContext, agentDir: string, tmuxSession: string, error: WatchdogShutdownTimeout,
): Promise<IbCommandResult> {
  const details = [error.message];
  try {
    details.push(...await stopAgentSessionAfterWatchdogFailure(runner, agentDir, tmuxSession));
  } catch (stopError) {
    details.push(watchdogError(stopError));
  }
  const stderr = details.join("\n");
  await logAgent(agentDir, `[pause] ${stderr}`);
  return { ok: false, exitCode: 1, stdout: "", stderr };
}

type SandboxPortAllocatorFn = () => number;
type SandboxPortCheckFn = (port: number) => void;
let sandboxPlatformOverride: NodeJS.Platform | null = null;
let sandboxPortAllocatorOverride: SandboxPortAllocatorFn | null = null;
let sandboxPortCheckOverride: SandboxPortCheckFn | null = null;

/** Test seams for fail-hard sandbox platform and port preconditions. */
export function setSandboxPlatformForTesting(platform: NodeJS.Platform): void {
  sandboxPlatformOverride = platform;
}

export function setSandboxPortAllocatorForTesting(fn: SandboxPortAllocatorFn): void {
  sandboxPortAllocatorOverride = fn;
}

export function setSandboxPortCheckForTesting(fn: SandboxPortCheckFn): void {
  sandboxPortCheckOverride = fn;
}

export function resetSandboxWiringForTesting(): void {
  sandboxPlatformOverride = null;
  sandboxPortAllocatorOverride = null;
  sandboxPortCheckOverride = null;
}

/**
 * Build the shell script `spawnHelperViaTmuxServer` hands to `tmux run-shell -b`.
 *
 * The script exists to keep tmux from ever reporting on the helper. A
 * background `run-shell -b` job has no waiting client and no target pane, so
 * when it writes to stdout/stderr, exits non-zero, or dies by a signal, tmux
 * prints the text or a `'<cmd>' returned N` / `'<cmd>' terminated by signal 15`
 * notice into the active pane of the MOST RECENTLY ACTIVE session (the one
 * last created or attached — typically whichever agent the user last opened)
 * and switches that pane into view-mode. A pane in view-mode routes every
 * `send-keys` through the copy-mode key table instead of the agent, so the
 * victim agent silently stops receiving messages (see
 * docs/codex-cooked-tty-wedge.md, "pane stuck in tmux view-mode"). The
 * watchdog is exactly such a job: the orphan-kill teardown SIGTERMs it when
 * its agent stops, and every teardown wedged some other agent's pane.
 *
 * Shape (one line, POSIX sh — tmux runs it under `default-shell -c`, which may
 * be bash, zsh, or /bin/sh):
 *
 *   exec >/dev/null 2>&1;                 — the job itself never emits output
 *   cd <cwd> || { …log…; exit 0; }        — wrapper AND helper run from <cwd>
 *                                          (never from the spawner's cwd, which
 *                                          may be an agent dir that later goes
 *                                          away — the orphan scanners key on
 *                                          cwd); a failed cd is logged, not
 *                                          reported to tmux
 *   trap '…kill -TERM "$child"…; exit 0' — a signal aimed at the wrapper (tmux
 *                                          `kill-server` etc.) is forwarded to
 *                                          the helper and reported as exit 0
 *   <cmd> >>log 2>&1 & child=$!           — the helper runs as a CHILD with its
 *                                          own output redirected to its log
 *   wait "$child"; …; exit 0              — the helper's own status (e.g. 143
 *                                          after SIGTERM) is logged, and the
 *                                          wrapper always reports 0 to tmux
 *
 * The helper's PID is still the helper's own (`ib watchdog` records
 * `process.pid`), so the orphan-kill SIGTERM targets the helper directly; the
 * wrapper simply outlives it by one `exit 0`. The `cd` prefix (rather than
 * `run-shell -c`) keeps compatibility with tmux releases predating that flag.
 * Nothing in the script contains `#`, which `run-shell` would format-expand.
 * The helper argv is shell-quoted token by token (`'ib' 'watchdog' '<id>'`), so
 * the wrapper's own command line does NOT match `isWatchdogProcess` in
 * state-command.ts — only the real helper process does (pinned by a test).
 */
export function buildTmuxHelperScript(cwd: string, command: string[], logPath?: string): string {
  const shellCommand = command.map(shellQuote).join(" ");
  const redirect = logPath ? `>>${shellQuote(logPath)} 2>&1` : ">/dev/null 2>&1";
  return [
    "exec >/dev/null 2>&1",
    `cd ${shellQuote(cwd)} || { echo "[helper] cd failed" ${redirect}; exit 0; }`,
    "child=",
    `trap 'if [ -n "$child" ]; then kill -TERM "$child"; fi; exit 0' HUP INT TERM`,
    `${shellCommand} ${redirect} & child=$!`,
    `wait "$child"`,
    "rc=$?",
    `if [ "$rc" -ne 0 ]; then echo "[helper] exited rc=$rc" ${redirect}; fi`,
    "exit 0",
  ].join("; ");
}

/**
 * Launch a long-lived helper as a child of the unsandboxed tmux server. A
 * sandboxed manager invoking `ib new-agent` must not lend its own Seatbelt
 * profile to the child's watchdog or summary worker for their whole lifetime.
 *
 * The job is wrapped by `buildTmuxHelperScript` so tmux never has a reason to
 * print anything about it into a pane (see that function's doc comment).
 */
async function spawnHelperViaTmuxServer(
  runner: SandboxCommandRunner,
  cwd: string,
  command: string[],
  logPath?: string,
): Promise<void> {
  const result = await runner.run([
    "tmux",
    "run-shell",
    "-b",
    buildTmuxHelperScript(cwd, command, logPath),
  ]);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `tmux run-shell failed with exit ${result.exitCode}`);
  }
}

let sealHelperResultRootForTesting: string | undefined;

/** Fixture root for tests that run the tmux server's shell in the test process's sandbox. */
export function setSealHelperResultRootForTesting(root?: string): void {
  sealHelperResultRootForTesting = root;
}

/**
 * Run a command SYNCHRONOUSLY as a child of the unsandboxed tmux server and
 * wait for it to finish (`tmux run-shell` WITHOUT `-b` blocks until the command
 * completes). Used by `sealAgentRecord` when a sandboxed spawner cannot write
 * the denied seal dir directly: the seal write must land before spawn continues,
 * so we cannot use the fire-and-forget `-b` form. The cwd is set with a quoted
 * `cd` prefix for the same pre-`-c` tmux compatibility as the async variant.
 */
async function runHelperViaTmuxServerBlocking(
  runner: SandboxCommandRunner,
  cwd: string,
  command: string[],
): Promise<string> {
  const shellCommand = command.map(shellQuote).join(" ");
  // tmux's client status only tells us whether run-shell itself was accepted;
  // it does not reliably relay the child shell's status. Have that trusted
  // shell exclusively create and publish into a unique directory directly
  // beneath OS-owned /private/tmp. Enabled profiles reserve that namespace as
  // read-only, so the sandboxed parent cannot pre-create, replace, truncate,
  // rename, or delete a result (including through an agentDir ancestor swap).
  const resultDir = join(sealHelperResultRootForTesting ?? SEAL_HELPER_RESULT_ROOT, `${SEAL_HELPER_RESULT_PREFIX}${crypto.randomUUID()}`);
  const resultPath = join(resultDir, "result");
  const resultTmpPath = join(resultDir, "result.tmp");
  const outputPath = join(resultDir, "output");
  const outputTmpPath = join(resultDir, "output.tmp");
  const ownerPath = join(resultDir, "owner");
  const ownerToken = crypto.randomUUID();
  let output = "";
  let operationError: unknown;
  try {
    const script = [
      "umask 077",
      // Deliberately NOT mkdir -p: an existing file, directory, or symlink is
      // a collision and must fail closed rather than being reused.
      `mkdir -m 700 ${shellQuote(resultDir)} || exit 124`,
      `printf '%s\n' ${shellQuote(ownerToken)} > ${shellQuote(ownerPath)} || exit 126`,
      `cd ${shellQuote(cwd)} || exit 125`,
      `${shellCommand} > ${shellQuote(outputTmpPath)} 2>&1`,
      "rc=$?",
      `mv -f ${shellQuote(outputTmpPath)} ${shellQuote(outputPath)} || rc=126`,
      `printf '%s\\n' "$rc" > ${shellQuote(resultTmpPath)} || exit 127`,
      `mv -f ${shellQuote(resultTmpPath)} ${shellQuote(resultPath)} || exit 127`,
      "exit 0",
    ].join("; ");
    const result = await runner.run(["tmux", "run-shell", script]);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `tmux run-shell failed with exit ${result.exitCode}`);
    }

    let reported: string;
    try {
      reported = (await Bun.file(resultPath).text()).trim();
    } catch {
      throw new Error("tmux seal helper did not report completion");
    }
    if (!/^(0|[1-9][0-9]*)$/.test(reported)) {
      throw new Error("tmux seal helper reported an invalid status");
    }
    const helperExitCode = Number(reported);
    output = await Bun.file(outputPath).text().catch(() => "");
    if (helperExitCode !== 0) {
      const detail = output.trim();
      throw new Error(`tmux seal helper failed with exit ${helperExitCode}${detail ? `: ${detail}` : ""}`);
    }
  } catch (err) {
    operationError = err;
  } finally {
    // Cleanup is another trusted tmux-server operation. The parent never
    // mutates a result pathname itself; after the blocking cleanup returns it
    // verifies success solely by observing that the directory is absent.
    let cleanupDetail = "";
    try {
      // Never delete an EEXIST/symlink collision that this invocation did not
      // create. The trusted creator publishes the independent ownership nonce
      // immediately after its exclusive mkdir; cleanup checks it before rm.
      const cleanupScript =
        `test "$(cat ${shellQuote(ownerPath)} 2>/dev/null)" = ${shellQuote(ownerToken)}` +
        ` && rm -rf -- ${shellQuote(resultDir)}`;
      const cleanup = await runner.run(["tmux", "run-shell", cleanupScript]);
      if (cleanup.exitCode !== 0) {
        cleanupDetail = cleanup.stderr.trim() || `tmux run-shell failed with exit ${cleanup.exitCode}`;
      }
    } catch (err) {
      cleanupDetail = err instanceof Error ? err.message : String(err);
    }
    let stillExists = true;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await lstat(resultDir);
        stillExists = true;
      } catch (err) {
        stillExists = (err as NodeJS.ErrnoException).code !== "ENOENT";
      }
      if (!stillExists) break;
      await Bun.sleep(10);
    }
    if (stillExists) {
      const cleanupError = new Error(
        `tmux seal helper cleanup failed${cleanupDetail ? `: ${cleanupDetail}` : ": result directory remains"}`,
      );
      if (operationError) {
        const detail = operationError instanceof Error ? operationError.message : String(operationError);
        throw new Error(`${detail}; additionally ${cleanupError.message}`);
      }
      throw cleanupError;
    }
  }
  if (operationError) throw operationError;
  return output;
}

type SealCapabilityCommandBuilder = (
  action: SealCapabilityAction,
  agentId: string,
  repoId: string,
  meta?: Record<string, unknown>,
) => string[];
let sealCapabilityCommandOverride: SealCapabilityCommandBuilder | null = null;

/** Test seam for exercising the real status-relay shell without invoking ib. */
export function setSealCapabilityCommandForTesting(fn: SealCapabilityCommandBuilder | null): void {
  sealCapabilityCommandOverride = fn;
}

export function resetSealCapabilityCommandForTesting(): void {
  sealCapabilityCommandOverride = null;
}

async function runSealCapabilityHelper(
  action: SealCapabilityAction,
  repoId: string,
  agentId: string,
  helperCwd: string,
  meta?: Record<string, unknown>,
  expectedRecord?: SealRecord | null,
): Promise<string> {
  const cap = await newSealCapability(action, repoId, agentId, meta, expectedRecord);
  const capJson = Buffer.from(JSON.stringify(cap)).toString("base64");
  const capPath = sealCapabilityPath(repoId, agentId, cap.token);
  const subcommand = action === "write" ? "seal" : action === "verify" ? "verify-seal" : "delete-seal";
  const helperCommand = sealCapabilityCommandOverride?.(action, agentId, repoId, meta)
    ?? ["ib", "sandbox", subcommand, agentId, "--repo-id", repoId];
  // The trusted shell also removes every capability pathname after the command,
  // including setup/exec failures where the internal handler never consumed it.
  const capScript = `umask 077; mkdir -p ${shellQuote(dirname(capPath))} && printf %s ${shellQuote(capJson)} | base64 -d > ${shellQuote(`${capPath}.tmp`)} && chmod 600 ${shellQuote(`${capPath}.tmp`)} && mv -f ${shellQuote(`${capPath}.tmp`)} ${shellQuote(capPath)} && IB_SEAL_CAP=${shellQuote(cap.token)} ${helperCommand.map(shellQuote).join(" ")}; rc=$?; rm -f ${shellQuote(`${capPath}.tmp`)} ${shellQuote(capPath)} ${shellQuote(`${capPath}.claimed`)}; exit "$rc"`;
  return runHelperViaTmuxServerBlocking(nukeResumeSpawnCtx, helperCwd, ["sh", "-c", capScript]);
}

let sealDirectVerifyOverride: typeof verifyMetaAgainstSealStrict | null = null;

/** Test seam for simulating the denied read seen by a sandboxed manager. */
export function setSealDirectVerifyForTesting(fn: typeof verifyMetaAgainstSealStrict | null): void {
  sealDirectVerifyOverride = fn;
}

export function resetSealDirectVerifyForTesting(): void {
  sealDirectVerifyOverride = null;
}

function parseSealVerificationResult(output: string): SealVerification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    throw new Error("tmux seal verification helper returned an invalid result");
  }
  if (parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === true) {
    return { ok: true };
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    (parsed as { ok?: unknown }).ok === false &&
    typeof (parsed as { field?: unknown }).field === "string" &&
    typeof (parsed as { reason?: unknown }).reason === "string"
  ) {
    return parsed as SealVerification;
  }
  throw new Error("tmux seal verification helper returned an invalid result");
}

/**
 * Verify a lifecycle target's frozen metadata against the protected record.
 * Sandboxed managers cannot read ~/.itsybitsy/sealed, so permission failures
 * are retried through the authenticated one-use tmux helper. Missing, mismatch,
 * corrupt, helper failure, and malformed/missing helper output remain distinct
 * fail-closed outcomes; only a real `(missing)` result may be treated as the
 * legitimate disabled/no-seal state by the caller.
 */
export async function verifyAgentSealChecked(
  repoPath: string,
  agentId: string,
  meta: Record<string, unknown>,
  helperCwd: string,
): Promise<SealVerification> {
  const repoId = await getRepoId(repoPath);
  try {
    return await (sealDirectVerifyOverride ?? verifyMetaAgainstSealStrict)(repoId, agentId, meta);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
    const output = await runSealCapabilityHelper("verify", repoId, agentId, helperCwd, meta);
    return parseSealVerificationResult(output);
  }
}

/**
 * Write (or re-write) an agent's sealed record. The seal freezes the profile
 * inputs (`agentType`, resolved `canSpawnChildren`, `paths`, `sandbox`) so a
 * later meta edit — a non-spawner flipping `canSpawnChildren` or `agentType`
 * into a spawner profile — is detected on resume/respawn/refresh
 * (SPEC-SANDBOX §4C.3). The record is computed from the read-only agent-type
 * files (for `canSpawnChildren` resolution) plus the meta the spawner just
 * wrote (`agentType`/`paths`/`sandbox`), so the seal captures the LEGITIMATE
 * profile at seal time and any subsequent meta divergence is a mismatch.
 *
 * The direct write is attempted first. From a SANDBOXED spawner the seal dir is
 * denied (`_all.md`), so the direct write throws EPERM/EACCES; we then re-run
 * ourselves as `ib sandbox seal <id>` synchronously through the unsandboxed
 * tmux server, which recomputes the record from the same inputs and writes it.
 * The internal helper verifies the exact record before reporting success. The
 * parent consumes only the helper's explicit status relay because its profile
 * correctly denies even reads of the sealed tree.
 */
export async function sealAgentRecord(
  repoPath: string,
  agentId: string,
  meta: Record<string, unknown>,
  helperCwd: string,
): Promise<void> {
  const repoId = await getRepoId(repoPath);
  try {
    // The override lets a test simulate the EPERM a real SANDBOXED spawner hits
    // when it tries to write the denied seal dir directly, exercising the tmux
    // fallback below.
    // Seal home resolves via `userHome()` (the seal helpers' default) — the same
    // `~/.itsybitsy` convention getCoordinatorHome uses, so the seal dir moves
    // with the home the way the agents dir does.
    await (sealDirectWriteOverride ?? writeSealRecordDirect)(repoId, agentId, meta);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
    // Sandboxed spawner: the tmux server is unsandboxed, so let it do the write.
    await runSealCapabilityHelper("write", repoId, agentId, helperCwd, meta);
  }
}

/**
 * Remove one agent seal, falling back to the unsandboxed tmux server only when
 * the caller is itself inside Seatbelt. The fallback is authorized by a
 * short-lived, one-use capability bound to the delete action, repository, and
 * target agent; ordinary agent-issued CLI calls cannot mint the protected
 * capability file.
 */
export async function deleteAgentSealChecked(
  repoPath: string,
  agentId: string,
  helperCwd: string,
  expectedMeta?: Record<string, unknown>,
): Promise<void> {
  const repoId = await getRepoId(repoPath);
  const expectedRecord = expectedMeta
    ? computeSealRecord(await computeSealInputs(expectedMeta))
    : undefined;
  try {
    if (sealDeleteOverride) {
      if (expectedRecord !== undefined) {
        const current = await readSealRecordStrict(repoId, agentId);
        if (current !== null && canonicalSealJson(current) !== canonicalSealJson(expectedRecord)) {
          throw new Error("sealed record changed before deletion");
        }
      }
      await sealDeleteOverride(repoId, agentId);
      if (await readSealRecordStrict(repoId, agentId)) {
        throw new Error("seal deletion postcondition verification failed");
      }
    } else {
      await deleteSealRecordChecked(repoId, agentId, expectedRecord);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
    await runSealCapabilityHelper("delete", repoId, agentId, helperCwd, undefined, expectedRecord);
  }
}

/** Test seam: force the direct seal write to fail (simulate a sandboxed spawner). */
let sealDirectWriteOverride: typeof writeSealRecordDirect | null = null;
export function setSealDirectWriteForTesting(fn: typeof writeSealRecordDirect | null): void {
  sealDirectWriteOverride = fn;
}
export function resetSealDirectWriteForTesting(): void {
  sealDirectWriteOverride = null;
}

/**
 * Refresh a batch of agents' sandboxes, continuing on error (backs
 * `ib sandbox refresh --all`). Coordinators are a deliberate skip, not a
 * failure. Returns one result line per agent and whether any refresh failed.
 * The caller resolves + orders the agent list (current repo, non-stopped, id
 * order); this owns only the loop so it is unit-testable without process.exit.
 */
export async function refreshAgentsSandbox(
  agents: Agent[],
): Promise<{ lines: string[]; anyFailed: boolean }> {
  const lines: string[] = [];
  let anyFailed = false;
  for (const agent of agents) {
    if (isCoordinatorType(agent.meta.agentType)) {
      lines.push(`${agent.id}: skipped (coordinator)`);
      continue;
    }
    const result = await refreshAgentSandbox(agent);
    if (result.ok) {
      lines.push(`${agent.id}: refreshed`);
    } else {
      anyFailed = true;
      lines.push(`${agent.id}: FAILED — ${result.stderr}`);
    }
  }
  return { lines, anyFailed };
}

/** Delete an agent's sealed record (idempotent). Used by nuke/retire cleanup. */
export async function removeAgentSeal(repoPath: string, agentId: string): Promise<void> {
  try {
    const repoId = await getRepoId(repoPath);
    await deleteSealRecord(repoId, agentId);
  } catch { /* best-effort — a missing seal or repo-id is not an error */ }
}
let sealDeleteOverride: typeof deleteSealRecord | null = null;
export function setSealDeleteForTesting(fn: typeof deleteSealRecord | null): void { sealDeleteOverride = fn; }

/**
 * Read custom prompts from .itsybitsy/prompts/ directory.
 * Mirrors load_custom_prompts() in ib bash.
 */
async function loadCustomPrompts(repoPath: string): Promise<{
  all: string;
  manager: string;
  worker: string;
}> {
  const promptsDir = runtimeNames.promptsDir(repoPath);
  const result = { all: "", manager: "", worker: "" };

  for (const [key, filename] of [
    ["all", "all.md"],
    ["manager", "manager.md"],
    ["worker", "worker.md"],
  ] as const) {
    try {
      const file = Bun.file(join(promptsDir, filename));
      if (await file.exists()) {
        result[key] = await file.text();
      }
    } catch { /* ignore */ }
  }

  return result;
}

/**
 * Count active agents (directories with meta.json in agents dir).
 * Mirrors count_agents() in ib bash.
 */
async function countAgents(agentsDir: string): Promise<number> {
  let count = 0;
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaExists = await Bun.file(join(agentsDir, entry.name, "meta.json")).exists().catch(() => false);
      if (metaExists) count++;
    }
  } catch { /* directory may not exist */ }
  return count;
}

/**
 * Build settings.local.json content for an agent worktree.
 * Mirrors build_agent_settings() + build_settings_json() in ib bash.
 */
async function buildAgentSettings(
  repoPath: string,
  agentType: "manager" | "worker",
  agentId: string,
  configAllow: string[],
  configDeny: string[],
  opts: { explicitAgentIdentity?: boolean } = {},
): Promise<string> {
  // Start with existing project settings if available.
  // We read settings.json (the version-controlled project settings), NOT settings.local.json.
  // The .local file may belong to a coordinator or have repo-specific overrides that should
  // not propagate to spawned agents.
  let baseSettings: Record<string, unknown> = {};
  try {
    const settingsFile = Bun.file(join(repoPath, ".claude", "settings.json"));
    if (await settingsFile.exists()) {
      baseSettings = await settingsFile.json();
    }
  } catch { /* ignore */ }

  // Initialize permissions
  // Note: we inherit existing allow entries from settings.json (harmless — more
  // permissions don't hurt), but NOT existing deny entries. The base settings.json
  // may have deny entries that should not propagate to agents. Agent deny lists come
  // from config and agent type frontmatter only.
  const perms = (baseSettings.permissions ?? {}) as Record<string, unknown>;
  const existingAllow = Array.isArray(perms.allow) ? (perms.allow as string[]) : [];

  // Merge and deduplicate
  const allAllow = [...new Set([...existingAllow, ...REGULAR_AGENT_DEFAULT_ALLOW, ...configAllow])];
  const allDeny = [...new Set([...REGULAR_AGENT_DEFAULT_DENY, ...configDeny])];

  // Check if intercept hook should be added (reuse already-parsed baseSettings)
  // worktree:false settings always install intercept-task: their explicit
  // identity lets the handler enforce native Task/Agent spawn capability for
  // both managers and leaves. Preserve the historical project-hook inheritance
  // behavior for ordinary worktree agents.
  let addIntercept = opts.explicitAgentIdentity === true;
  if (!addIntercept && agentType === "manager") {
    const hooksObj = baseSettings.hooks as Record<string, unknown> | undefined;
    const preToolUse = hooksObj?.PreToolUse;
    if (Array.isArray(preToolUse)) {
      for (const entry of preToolUse) {
        const hooks = entry?.hooks;
        if (Array.isArray(hooks)) {
          for (const h of hooks) {
            if (typeof h?.command === "string" && h.command.includes("hooks intercept-task")) {
              addIntercept = true;
            }
          }
        }
      }
    }
  }

  const result = {
    ...baseSettings,
    // Remote Control belongs to the system coordinator alone (SPEC.md §15).
    // Set after the project settings spread so they cannot turn it back on.
    disableRemoteControl: true,
    spinnerTipsEnabled: false,
    permissions: {
      allow: allAllow,
      deny: allDeny,
    },
    hooks: buildHooksBlock({
      agentId,
      includeStop: true,
      interceptMatcher: addIntercept ? REGULAR_AGENT_INTERCEPT_MATCHER : null,
      sessionStartIncludesAgentId: opts.explicitAgentIdentity === true,
      identityDependentHooksIncludeAgentId: opts.explicitAgentIdentity === true,
      includeTimestamp: true,
    }),
    statusLine: buildStatusLine(agentId, await resolveUserStatusLine(repoPath)),
  };

  return JSON.stringify(result, null, 2);
}

/**
 * Create the isolated Claude policy used by worktree:false agents. Existing
 * files are never rewritten: this path is solely a compatibility migration for
 * agents archived or spawned before isolated settings were introduced.
 * Historical agents predate agentType but recorded the manager/worker role in
 * `worker`; map that legacy shape to the matching built-in type. Required type
 * failures still propagate so resume fails closed instead of borrowing the
 * shared repo/user policy.
 */
async function ensureIsolatedClaudeSettings(
  repoPath: string,
  agentDir: string,
  agentId: string,
  meta: AgentMeta,
): Promise<string> {
  const settingsPath = join(agentDir, ".claude", "settings.local.json");
  if (await Bun.file(settingsPath).exists().catch(() => false)) return settingsPath;

  let settingsContent: string;
  if (meta.agentType === REPO_COORDINATOR_TYPE) {
    const coordinatorSettings = await buildPerRepoCoordinatorSettings();
    settingsContent = JSON.stringify({
      ...coordinatorSettings,
      // Remote Control belongs to the system coordinator alone (SPEC.md §15).
      disableRemoteControl: true,
      spinnerTipsEnabled: false,
      hooks: repoCoordinatorHooks(agentId),
      statusLine: buildStatusLine(agentId, await resolveUserStatusLine(repoPath)),
    }, null, 2);
  } else {
    // This is the same legacy fallback used by detectRole/metaCanSpawnChildren:
    // worker:true is a leaf, while false/absent is the historical manager
    // shape. Coordinators always carry their type name in agentType and were
    // handled above, so guessing coordinator from worker:false would be unsafe.
    const typeName = typeof meta.agentType === "string" && meta.agentType.length > 0
      ? meta.agentType
      : meta.worker === true ? "worker" : "manager";

    let allLayer: AgentType | undefined;
    try { allLayer = await loadAgentType("_all"); } catch { /* optional layer */ }
    let nonCoordinatorLayer: AgentType | undefined;
    try { nonCoordinatorLayer = await loadAgentType("_non_coordinator"); } catch { /* optional layer */ }
    const typeLayer = await loadAgentType(typeName);
    const configAllow = [...new Set([
      ...(allLayer?.permissions?.allow ?? []),
      ...(nonCoordinatorLayer?.permissions?.allow ?? []),
      ...(typeLayer.permissions?.allow ?? []),
    ])];
    const configDeny = [...new Set([
      ...(allLayer?.permissions?.deny ?? []),
      ...(nonCoordinatorLayer?.permissions?.deny ?? []),
      ...(typeLayer.permissions?.deny ?? []),
    ])];
    const managerOrWorker: "manager" | "worker" = typeLayer.canSpawnChildren ? "manager" : "worker";
    settingsContent = await buildAgentSettings(
      repoPath,
      managerOrWorker,
      agentId,
      configAllow,
      configDeny,
      { explicitAgentIdentity: true },
    );
  }

  await mkdir(join(agentDir, ".claude"), { recursive: true });
  await Bun.write(settingsPath, settingsContent);
  return settingsPath;
}

/**
 * Resolve the current trusted ib invocation without consulting PATH. Compiled
 * releases re-exec the running ib binary itself. Source-mode launches use the
 * running Bun executable plus this checkout's canonical CLI entry point.
 * Either form is derived from the already-running process/code provenance, so
 * an agent-controlled PATH entry cannot replace the metadata writer.
 */
export function resolveTrustedIbCommandArgs(
  execPath: string = process.execPath,
  sourceEntryPath: string = join(import.meta.dir, "..", "index.ts"),
): string[] | null {
  try {
    const canonicalExecPath = realpathSync(execPath);
    if (basename(canonicalExecPath) === "ib") return [canonicalExecPath];

    // Development and tests run the TypeScript entry point through Bun rather
    // than a compiled ib executable. Keep that path trusted by deriving both
    // argv elements from the running runtime and this module, never Bun.which.
    if (!basename(canonicalExecPath).startsWith("bun")) return null;
    return [canonicalExecPath, realpathSync(sourceEntryPath)];
  } catch {
    return null;
  }
}

/**
 * Wrap a Claude command so the process that will exec it records its own PID
 * first. Both /bin/sh and the optional sandbox wrappers exec in place, keeping
 * the recorded PID identical to the parent script's $! and the final CLI.
 */
export function buildClaudePidBootstrapCommand(
  agentId: string,
  claudeCommand: string,
  ibCommandArgs: readonly string[],
): string {
  if (ibCommandArgs.length === 0) {
    throw new Error("Claude PID bootstrap requires a trusted ib command");
  }
  const ibCommand = ibCommandArgs.map((arg) => shellQuote(arg)).join(" ");
  return `/bin/sh -c ${shellQuote(`${ibCommand} write-pid ${shellQuote(agentId)} "$$" || exit 1\nexec ${claudeCommand}`)}`;
}

/**
 * Native newAgent implementation — replaces `ib new-agent`.
 *
 * Sequence (mirrors cmd_new_agent in ib bash):
 * 1.  Validate prompt (required)
 * 2.  Ensure .itsybitsy/agents/ and .itsybitsy/archive/ dirs exist
 * 3.  Auto-detect manager from cwd if not provided
 * 4.  Validate manager (resolve its address, check it can manage children)
 * 5.  Load config for model, maxAgents, permissions, prompts
 * 6.  Model fallback: --model > config.model > 'claude:opus'
 * 7.  Max agents check
 * 8.  Generate agent ID (--name or agent-<8 hex chars>)
 * 9.  Uniqueness check (dir + tmux session)
 * 10. Create agent directory + write initial meta.json (state="creating")
 * 11. Create git worktree + branch (if worktree mode)
 * 12. Write settings.local.json in worktree
 * 13. (formerly meta.json — now written in step 10 before slow worktree add)
 * 14. Write prompt.txt
 * 15. Write start.sh + exit-check.sh
 * 16. Init agent.log
 * 17. Start tmux session
 * 18. Verify tmux session created
 * 19. Output agent ID
 * 20. Post-create-agent hook
 * 21. Auto-accept workspace trust
 * 22. Auto-spawn watchdog
 */
/**
 * Block spawning a subagent when the *target repo's* worktree has uncommitted
 * changes or untracked files. Two rationales depending on spawn mode:
 *   - Worktree spawns (default): the sub-agent's worktree forks from the
 *     target repo's HEAD, so any uncommitted edits there silently fail to
 *     propagate; committing first keeps the sub-agent's git context aligned.
 *   - --no-worktree spawns: the sub-agent runs in the target repo's main
 *     worktree, so its edits would interleave with any pending edits there,
 *     producing incoherent diffs/rollback. Committing first establishes
 *     a clean baseline for the sub-agent's changes.
 * The check runs against the *target* repo, not the caller's cwd: a
 * coordinator spawning via `ib new-agent --repo <other>` only cares about
 * the cleanliness of `<other>`, not its own (possibly dirty) coordinator
 * home, since the sub-agent inherits from `<other>`'s HEAD.
 *
 * Skipped when the resolved path isn't a git working tree (e.g. system
 * coordinator home, raw temp dir) — neither rationale applies.
 *
 * Drains the porcelain output directly rather than through SpawnContext.run
 * because runCmd .trim()s stdout, which would strip the meaningful leading
 * space in porcelain's XY column (e.g. " M file" → "M file" — visually
 * indistinguishable from a staged modification "M  file"). The two streams
 * are drained concurrently via Promise.all so a large git stderr can't
 * deadlock the process by filling its pipe buffer before stdout reaches
 * EOF — same reason runCmd uses Promise.all.
 */
async function checkTargetWorktreeClean(cwd: string): Promise<string | null> {
  const insideResult = await newAgentSpawnCtx.run([
    "git", "-C", cwd, "rev-parse", "--is-inside-work-tree",
  ]);
  if (insideResult.exitCode !== 0 || insideResult.stdout.trim() !== "true") {
    return null;
  }
  const proc = newAgentSpawnCtx.fn(
    ["git", "-C", cwd, "status", "--porcelain"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  if (exitCode !== 0) return null;
  if (stdout.trim() === "") return null;
  return stdout;
}

/**
 * Auto-detect a manager agent ID from a cwd that lies inside an agent worktree
 * within `rootRepoPath`. Returns the manager ID if cwd matches the
 * `<rootRepoPath>/.itsybitsy/agents/<id>/repo/...` pattern and that agent's
 * meta.json declares an `id`. Returns "" otherwise.
 *
 * Used both for resolving an unspecified `opts.manager` AND for picking the
 * right path to dirty-check against (parent worktree vs. host repo root).
 * Keeping the two call sites on the same helper keeps the dirty check and the
 * `baseRef` derivation reading from the same source of truth.
 */
async function detectManagerFromCwd(cwd: string, rootRepoPath: string): Promise<string> {
  const agentPattern = runtimeNames.AGENT_CWD_PATTERN;
  const match = cwd.match(agentPattern);
  if (!match) return "";
  if (cwd !== rootRepoPath && !cwd.startsWith(rootRepoPath + "/")) return "";
  const agentDirPath = runtimeNames.worktreeAgentDir(cwd);
  try {
    const metaFile = Bun.file(join(agentDirPath, "meta.json"));
    if (await metaFile.exists()) {
      const meta = await metaFile.json();
      if (meta.id) return meta.id as string;
    }
  } catch { /* ignore */ }
  return "";
}

/**
 * Resolve the verified agent caller for both isolated worktrees and shared-repo
 * worktree:false sessions. The latter cannot trust cwd, env, or a caller-id
 * flag, so it delegates to process-ancestry verification.
 *
 * Unlike `detectManagerFromCwd`, this is independent of `rootRepoPath`: it
 * reads the caller's meta from its absolute worktree path, so it still resolves
 * the caller when a leaf agent attempts a cross-repo `--repo` spawn from its
 * own worktree. It is also independent of `opts.spawnedBy` so a caller cannot
 * dodge the gate by passing `--spawned-by`.
 */
export type ResolvedCallerContext = NoWorktreeCaller;

/**
 * Public caller-identity resolver for CLI command gates (e.g. the user-only
 * `ib nuke` backstop in index.ts). Returns the resolved agent caller context —
 * a worktree agent identified structurally, or a shared-repo agent verified by
 * process ancestry — or null for a human / primary-Claude caller (unrestricted).
 * Throws on an unverifiable or ambiguous caller; a destructive-command gate must
 * treat a throw as "deny" (fail-closed), matching newAgent()'s posture.
 */
export function resolveRemoteSharedCaller(cwd: string, repoPath: string, coordinatorId: string): Promise<NoWorktreeCaller | null> {
  return (noWorktreeCallerResolverOverride ?? resolveNoWorktreeCaller)(cwd, { roots: [repoPath], coordinatorId });
}

export async function resolveCallerAgentContext(cwd: string, options?: CallerLookupOptions): Promise<ResolvedCallerContext | null> {
  return readCallerMetaFromCwd(cwd, options);
}

async function readCallerMetaFromCwd(cwd: string, options?: CallerLookupOptions): Promise<ResolvedCallerContext | null> {
  if (callerMetaReaderOverride !== null) {
    const meta = await callerMetaReaderOverride(cwd);
    if (!meta) return null;
    return { meta, agentDir: "", repoPath: "" };
  }

  // The resolver skips process inspection for a verified Git agent worktree.
  // Sandboxed CLI spawning takes that verified record directly. Direct spawn
  // gates and other consumers retain their structural metadata fallback.
  const noWorktreeCaller = await (
    noWorktreeCallerResolverOverride ?? resolveNoWorktreeCaller
  )(cwd, options);
  if (noWorktreeCaller || options?.includeVerifiedWorktree) return noWorktreeCaller;
  return readWorktreeCaller(cwd);
}

export async function readWorktreeCaller(cwd: string): Promise<ResolvedCallerContext | null> {
  const agentPattern = runtimeNames.AGENT_CWD_PATTERN;
  if (agentPattern.test(cwd)) {
    const callerDir = runtimeNames.worktreeAgentDir(cwd);
    try {
      const meta = await Bun.file(join(callerDir, "meta.json")).json();
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        const marker = runtimeNames.firstAgentsMarker(cwd);
        return {
          meta: meta as Record<string, unknown>,
          agentDir: callerDir,
          repoPath: marker >= 0 ? cwd.substring(0, marker) : "",
        };
      }
    } catch { /* ignore */ }
    return null;
  }
  return null;
}

export async function newAgent(
  repoPath: string,
  prompt: string,
  opts?: NewAgentOptions
): Promise<IbCommandResult> {
  const cleanupWarnings: string[] = [];
  try {
    const result = await spawnAgent(repoPath, prompt, opts, cleanupWarnings);
    result.stderr = [result.stderr, ...cleanupWarnings].filter(Boolean).join("\n");
    return result;
  } catch (err) {
    for (const warning of cleanupWarnings) logWarning(warning);
    throw err;
  }
}

async function spawnAgent(
  repoPath: string,
  prompt: string,
  opts: NewAgentOptions | undefined,
  cleanupWarnings: string[],
  replacing?: Agent,
): Promise<IbCommandResult> {
  // 1. Validate prompt
  if (!prompt || !prompt.trim()) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Error: prompt required" };
  }

  // Resolve the root repo path (handles worktrees)
  const rootRepoPath = (await resolveGitRoot(repoPath)) || repoPath;

  // NOTE: the dirty-worktree gate runs *after* manager resolution — it has to
  // inspect the actual fork source (parent agent's worktree when a manager is
  // set, otherwise rootRepoPath), which mirrors `baseRef` below. See the block
  // immediately after step 4 (manager validation).

  // Validate path for shell script interpolation
  if (!isValidShellPath(rootRepoPath)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Repository path contains characters unsafe for shell scripts (null bytes or newlines): ${rootRepoPath}` };
  }

  // Resolve caller identity exactly once, before creating lifecycle dirs. A
  // worktree caller is identified structurally; a shared-repo caller must pass
  // the process-ancestry verifier. Observation/ambiguity failures are denied,
  // never downgraded to an unrestricted human caller.
  const callerCwd = opts?._cwd ?? process.cwd();
  let callerContext: ResolvedCallerContext | null;
  try {
    callerContext = opts?._trustedCaller !== undefined ? opts._trustedCaller : await readCallerMetaFromCwd(callerCwd);
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const agentsDir = runtimeNames.agentsDir(rootRepoPath);
  const archiveDir = runtimeNames.archiveDir(rootRepoPath);

  // Configuration
  let useWorktree = opts?.noWorktree !== true;

  let repos: RepoEntry[];
  let queueRepo: string | undefined;
  try {
    ({ repos } = await readRegistryStrict());
    queueRepo = await registeredQueueRepo(rootRepoPath, repos);
  } catch (err) {
    return { ok: false, exitCode: 1, stdout: "", stderr: String(err) };
  }

  // Ensure agent types directory is initialized + load the requested type.
  const { ensureAgentTypesDir } = await import("./agent-types");
  try {
    await timed("new-agent", "type-init", () => ensureAgentTypesDir());
  } catch (err) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error initializing agent types: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Resolve agent type: --type <name> or default to 'manager'
  const typeName = opts?.type ?? "manager";

  // Validate --type exists before proceeding
  const typeExists = await timed("new-agent", "type-exists", () => agentTypeExists(typeName));
  if (!typeExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: unknown agent type '${typeName}'. Run 'ib init-types' to restore default type files, or create ~/.itsybitsy/agent-types/${typeName}.md` };
  }

  // Determine if this is a coordinator type
  const agentTypeDef = await timed("new-agent", "type-load", () => loadAgentType(typeName));

  // Reject layer-only types (spawnable: false) — these are merge layers, not spawnable agents
  if (agentTypeDef.spawnable === false) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: type ${typeName} is not spawnable (used only as a permissions/prompt layer)` };
  }

  // Repo restriction check (see PLAN-INHERITS.md §Part 2). Must run after
  // `loadAgentType` so an inherited `repos` list is honored, and before any
  // worktree/tmux/agent-dir allocation so a rejection leaves no residue. Also
  // before the coordinator idempotency check below — a restricted coordinator
  // spawned in the wrong repo should fail with the repo error, not silently
  // succeed via idempotency.
  if (agentTypeDef.repos !== undefined) {
    const entry = repos.find((r) => r.path === rootRepoPath);
    const basenameOnly = basename(rootRepoPath);
    // Trim whitespace on the candidates as a defensive parallel to the
    // `allowed` list's .trim() — a nickname with trailing whitespace in
    // repos.json should still match a clean entry in the type's repos list.
    const candidates = (entry
      ? [entry.name, entry.nickname].filter((s): s is string => typeof s === "string" && s.length > 0)
      : [basenameOnly]
    ).map((s) => s.trim()).filter(Boolean);
    const allowed = agentTypeDef.repos.map((s) => s.trim()).filter(Boolean);
    const matches = candidates.some((c) => allowed.includes(c));
    if (!matches) {
      const display = entry ? repoDisplayName(entry) : basenameOnly;
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Error: agent type '${typeName}' is restricted to repos [${allowed.join(", ")}]; current repo '${display}' (path: ${rootRepoPath}) is not in that list`,
      };
    }
  }

  const coordinatorMode = typeName === REPO_COORDINATOR_TYPE;

  // Coordinators never use worktrees (SPEC §12.2.3)
  if (coordinatorMode) {
    useWorktree = false;
  }

  // Coordinator one-per-repo check
  if (coordinatorMode) {
    const coordStatus = await checkCoordinatorExists(rootRepoPath);
    if (replacing && (!coordStatus.exists || coordStatus.agentId !== replacing.id)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "The current repo coordinator changed during reset" };
    }
    if (coordStatus.exists && !replacing) {
      // Idempotent no-op per SPEC §12.2.3
      const repoName = rootRepoPath.split("/").pop() ?? rootRepoPath;
      return { ok: true, exitCode: 0, stdout: coordStatus.agentId, stderr: `Coordinator already exists for ${repoName}` };
    }
  }
  const printMode = opts?.print === true;

  let manager = opts?.manager ?? "";

  // 3. Auto-detect manager from cwd (only if cwd is in the same repo)
  //    Coordinators are top-level agents — never auto-detect a manager (SPEC §12.2.3)
  if (!manager && !coordinatorMode) {
    const sameRepoCaller = callerContext?.repoPath &&
      sameRepoPath(rootRepoPath, callerContext.repoPath);
    const callerId = callerContext && typeof callerContext.meta.id === "string"
      ? callerContext.meta.id
      : "";
    manager = sameRepoCaller && callerId
      ? callerId
      : await detectManagerFromCwd(callerCwd, rootRepoPath);
  }

  // 3.5. Auto-detect spawned_by from CWD (works cross-repo, unlike manager auto-detect)
  let spawnedBy: SpawnedBy | undefined = opts?.spawnedBy;
  // The CLI has already distinguished the primary user from both kinds of
  // coordinator. A shared checkout and CLAUDE_SESSION_ID alone cannot do so.
  if (!spawnedBy && opts?._trustedCaller !== null) {
    const cwd = callerCwd;

    // Verified worktree and worktree:false callers share one attribution path.
    // Per-repo coordinators record the stable `@<coordinator id>` sentinel so
    // notifications survive coordinator recreation (the watchdog routes them
    // by repo_path); regular shared agents use their real id.
    if (
      callerContext?.repoPath &&
      typeof callerContext.meta.id === "string"
    ) {
      spawnedBy = {
        agent_id: callerContext.meta.agentType === REPO_COORDINATOR_TYPE
          ? `@${getCoordinatorAgentId(callerContext.repoPath)}`
          : callerContext.meta.id,
        repo_path: callerContext.repoPath,
      };
    }

    // Case 1: Worktree agent — CWD matches /.itsybitsy/agents/<id>/repo
    const agentPattern = runtimeNames.AGENT_CWD_PATTERN;
    const worktreeMatch = cwd.match(agentPattern);
    if (!spawnedBy && worktreeMatch) {
      const spawnerDir = runtimeNames.worktreeAgentDir(cwd);
      try {
        const spawnerMeta = await Bun.file(join(spawnerDir, "meta.json")).json();
        if (spawnerMeta.id) {
          const spawnerRepoPath = cwd.substring(0, runtimeNames.firstAgentsMarker(cwd));
          spawnedBy = {
            agent_id: spawnerMeta.id,
            repo_path: spawnerRepoPath,
          };
        }
      } catch { /* ignore */ }
    }

    // System coordinator — CWD is the system coordinator home (~/.itsybitsy/). Tag with the @system
    // sentinel so the watchdog can route notifications via
    // sendToSystemCoordinator() (direct tmux delivery to the ib-coordinator
    // session). This is gated on CLAUDE_SESSION_ID so a human
    // running `ib new-agent` from the system coordinator dir does not get tagged.
    if (!spawnedBy && !worktreeMatch && process.env.CLAUDE_SESSION_ID) {
      let systemHome: string | null = null;
      try {
        systemHome = realpathSync(getCoordinatorHome());
      } catch {
        systemHome = resolve(getCoordinatorHome());
      }
      let resolvedCwd: string;
      try {
        resolvedCwd = realpathSync(cwd);
      } catch {
        resolvedCwd = resolve(cwd);
      }
      if (systemHome && resolvedCwd === systemHome) {
        spawnedBy = {
          agent_id: "@system",
          repo_path: null,
        };
      }
    }


  }

  // 3.7. Caller gate. Step 4 below validates the *target* manager; this gates
  // on whoever is actually running `ib new-agent`. A leaf agent (worker) must
  // not spawn sub-agents even by pointing `--manager` at another manager that
  // can spawn — the permission belongs to the caller, not the named parent. The
  // intercept-task hook enforces this for the Task/Agent tool path, but a
  // worker can invoke `ib new-agent` directly via Bash, so the same rule must
  // live here. Shared-repo agents are process-verified above; primary Claude
  // and human shells return null and remain unrestricted.
  {
    const callerMeta = callerContext?.meta;
    if (callerMeta && !(await metaCanSpawnChildren(callerMeta))) {
      const callerId = typeof callerMeta.id === "string" ? callerMeta.id : "this agent";
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Error: '${callerId}' cannot spawn sub-agents — its agent type does not permit spawning children. Report your work back to your manager instead; naming a different --manager does not grant this permission.`,
      };
    }
  }

  // 3.8. User-only --model gate. --model is a human CLI override; an agent
  // (even one permitted to spawn, i.e. a manager or coordinator) must let the
  // spawned child inherit its model from the agent-type layers / config, never
  // pin it. The agent-path hook denies `ib new-agent --model` up front; this is
  // the defense-in-depth backstop for a caller that reached newAgent() anyway
  // (e.g. a misconfigured hook), mirroring the caller gate above. A human /
  // primary-Claude caller (callerContext === null) is unrestricted.
  if (callerContext && opts?.model) {
    const callerMeta = callerContext.meta;
    const callerId = typeof callerMeta.id === "string" ? callerMeta.id : "this agent";
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Error: '${callerId}' cannot pass --model — the model is a user-only setting. The spawned agent's model comes from its agent type (or the user's config); ask the user if a different model is needed.`,
    };
  }

  // 4. Validate manager
  let managerSharesRepoCheckout = false;
  if (manager) {
    if (opts?.manager) {
      const { resolveAgentTarget } = await import("./resolve-target");
      const scope = repos.some((repo) => sameRepoPath(repo.path, rootRepoPath)) ? repos :
        [...repos, { path: rootRepoPath, name: basename(rootRepoPath) }];
      const { agent, error } = await resolveAgentTarget(manager, scope, callerCwd);
      if (!agent || !sameRepoPath(agent.repoPath, rootRepoPath)) {
        return { ok: false, exitCode: 1, stdout: "", stderr: error ?? "Manager must belong to the new agent's repo" };
      }
      manager = agent.id;
    } else {
      const inferred = await resolveAgentId(agentsDir, manager);
      if ("error" in inferred) return { ok: false, exitCode: 1, stdout: "", stderr: inferred.error };
    }

    // Check manager is not a worker. A per-agent `canSpawnChildren: true`
    // override lets a worker manage sub-agents — mirror the intercept-task
    // hook, which checks the override FIRST. Absent/false = today's behavior.
    try {
      const managerMeta = await Bun.file(join(agentsDir, manager, "meta.json")).json();
      if (managerMeta.worker === true && managerMeta.canSpawnChildren !== true) {
        return { ok: false, exitCode: 1, stdout: "", stderr: `Error: '${manager}' is a worker agent and cannot manage sub-agents` };
      }
      managerSharesRepoCheckout = managerMeta.id === manager && isSharedCheckoutCoordinator(managerMeta);
    } catch { /* ignore */ }
  }

  // 4a. Dirty-worktree gate. The check must inspect the repo the new worktree
  // is forked from — see baseRef computation in the worktree-add step:
  // - manager with its own branch → parent agent's worktree at
  //   `<rootRepoPath>/.itsybitsy/agents/<manager>/repo`
  // - shared-checkout repo coordinator or no manager → `rootRepoPath`
  // If the parent worktree path doesn't exist (e.g. agent was killed), fall
  // back to rootRepoPath rather than crashing — better to surface stale
  // host-repo dirt than to break the spawn entirely.
  let dirtyCheckPath = rootRepoPath;
  if (manager && !managerSharesRepoCheckout) {
    const parentWorktree = runtimeNames.agentWorktree(rootRepoPath, manager);
    const parentExists = await stat(parentWorktree).then(() => true).catch(() => false);
    if (parentExists) dirtyCheckPath = parentWorktree;
  }
  const dirty = await checkTargetWorktreeClean(dirtyCheckPath);
  if (dirty !== null) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr:
        `Error: cannot spawn a sub-agent while the current worktree has uncommitted changes or untracked files — ` +
        `commit (or .gitignore / remove untracked files) first so the sub-agent inherits the same state.\n` +
        `\n` +
        `git status --porcelain in ${dirtyCheckPath}:\n${dirty}`,
    };
  }

  // 5. Load config
  const config = await readConfig();
  const customPrompts = await loadCustomPrompts(rootRepoPath);

  // Leaf agents can't spawn children (worker-like behavior)
  const isLeafAgent = !agentTypeDef.canSpawnChildren;

  // Load the agent-type layer files once, up front, so BOTH the model
  // resolution (step 6) and the permissions merge (step 6.1) read from the
  // same objects. This mirrors the permissions-layer set exactly:
  //   - `_all.md` — applied to every spawned agent
  //   - `_non_coordinator.md` — applied to non-coordinator agents only
  //   - `<type>.md` (already loaded above as `agentTypeDef`) — per-type
  // Each is loaded defensively (a missing/broken layer warns but doesn't throw,
  // matching the legacy permissions code). `loadAgentType(...).model` is either
  // a non-empty string or `undefined` — `parseAgentTypeFile` collapses a blank
  // `model:` value to `undefined` (see agent-types.ts:538), so a layer that
  // declares `model:` with no value contributes nothing to the precedence chain.
  let allLayer: AgentType | undefined;
  try {
    allLayer = await loadAgentType("_all");
  } catch (err) {
    logWarning(`Warning: failed to load _all agent type layer: ${err instanceof Error ? err.message : String(err)}`);
  }

  let nonCoordLayer: AgentType | undefined;
  if (!coordinatorMode) {
    try {
      nonCoordLayer = await loadAgentType("_non_coordinator");
    } catch (err) {
      logWarning(`Warning: failed to load _non_coordinator agent type layer: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 6. Model precedence (most-specific wins, where 'more specific' overrides
  //    'less specific'):
  //      --model (CLI flag)
  //        > <type>.md model
  //        > _non_coordinator.md model (non-coordinator agents only)
  //        > _all.md model
  //        > config.model (non-coordinator agents only)
  //        > 'claude:opus'
  //    The agent-type layers (least→most specific: _all < _non_coordinator <
  //    <type>) all override the user's config.model; config.model is the final
  //    fallback before 'claude:opus' for non-coordinator agents. Coordinators
  //    deliberately skip config.model — the coordinator agent-type file is
  //    authoritative for coordinators, since otherwise the user's global model
  //    setting would clobber the coordinator agent-type. A blank `model:` in a
  //    more-specific layer is `undefined` after parsing and so does NOT clobber
  //    a real value set by a less-specific layer. All model strings are the
  //    qualified `<cli>:<model>` form (D1/D5); parseModel below rejects bare
  //    names + unknown CLI.
  let model = opts?.model ?? "";
  if (!model) {
    // Walk layers from most-specific to least; first non-empty wins.
    const layerChain: Array<string | undefined> = [
      agentTypeDef.model,
      coordinatorMode ? undefined : nonCoordLayer?.model,
      allLayer?.model,
    ];
    for (const layerModel of layerChain) {
      if (layerModel) { model = layerModel; break; }
    }
  }
  if (!model && !coordinatorMode) {
    const configModel = config.model?.value as string | undefined;
    if (configModel) model = configModel;
  }
  if (!model) model = "claude:opus";

  // Validate model name before bash interpolation (syntactic / shell-safety).
  if (!isValidModel(model)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid model name: ${model}` };
  }

  // 6b. Effort precedence — the exact structural twin of the model chain above,
  //     reusing the same already-loaded layer objects (agentTypeDef,
  //     nonCoordLayer, allLayer) with the same gating:
  //       --effort (CLI flag)
  //         > <type>.md effort
  //         > _non_coordinator.md effort (non-coordinator agents only)
  //         > _all.md effort
  //         > config.effort (non-coordinator agents only)
  //         > 'xhigh' (default)
  //     A blank `effort:` in a more-specific layer is `undefined` after parsing
  //     and so does NOT clobber a real value set by a less-specific layer
  //     (same EMPTY_STRING_INHERITS convention as model). The resolved value is
  //     validated against the finite Claude level set; codex maps it down to
  //     its narrower low/medium/high set at launch (mapEffortForCodex).
  let effort = opts?.effort ?? "";
  if (!effort) {
    const effortLayerChain: Array<string | undefined> = [
      agentTypeDef.effort,
      coordinatorMode ? undefined : nonCoordLayer?.effort,
      allLayer?.effort,
    ];
    for (const layerEffort of effortLayerChain) {
      if (layerEffort) { effort = layerEffort; break; }
    }
  }
  if (!effort && !coordinatorMode) {
    const configEffort = config.effort?.value as string | undefined;
    if (configEffort) effort = configEffort;
  }
  if (!effort) effort = "xhigh";

  // Validate effort level (finite enum — semantic + shell-safety in one).
  if (!isValidEffort(effort)) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Invalid effort level: ${effort}` };
  }

  // Parse the qualified `<cli>:<model>` form (SPEC-CODEX-MODEL.md §5.1, D1).
  // parseModel throws on a missing/malformed/unknown cli — the spawn is rejected
  // with the D6 message ("Unknown CLI '<x>' in model '<x>:<...>'; known: claude, codex").
  let parsed: ReturnType<typeof parseModel>;
  try {
    parsed = parseModel(model);
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
  const agentCli = parsed.cli;
  let modelFlagValue = parsed.model;

  // Standalone --no-worktree remains Claude-only. Only the repo coordinator
  // has a Codex path whose generated policy and hooks support a shared checkout.
  if (!useWorktree && !supportsSharedCheckout(agentCli, typeName) && !coordinatorMode) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Error: --no-worktree is supported only for Claude agents; ${agentCli} agents require an isolated worktree`,
    };
  }

  const usesClaudePidBootstrap = agentCli === "claude" && !useWorktree;
  const trustedClaudeIbCommand = usesClaudePidBootstrap
    ? resolveTrustedIbCommandArgs()
    : null;
  if (usesClaudePidBootstrap && !trustedClaudeIbCommand) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: "Error: worktree:false Claude launch requires the trusted running ib command",
    };
  }

  // Codex spawn-path preconditions (SPEC §5.4 step 2 + §7 risk 14). Run
  // BEFORE any worktree/tmux work so a fail here doesn't leave residual
  // state behind. The path-safety check guards the TOML-in-shell quoting
  // in the inline `-c` payload; the binary lookup gives codex an absolute
  // path so its spawn env's PATH cannot break hook dispatch. The dispatcher
  // precheck is deferred until after agentDir is created so we can clean
  // it up uniformly with the rest of the spawn-failure paths.
  //
  let codexIbBinaryPath: string | null = null;
  let sharedCodexBinary: string | undefined;
  if (isCodexBackedCli(agentCli)) {
    if (coordinatorMode && !supportsSharedCheckout(agentCli, typeName)) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "Fugu coordinators are unsupported; use claude:<model>, codex:<model>, or lmstudio:<model-id>",
      };
    }
    const { resolveIbBinaryPath } = await import("./codex-spawn");
    const { isCodexSafeBinaryPath } = await import("./codex-config");
    codexIbBinaryPath = resolveIbBinaryPath();
    if (!codexIbBinaryPath) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "Error: codex spawn requires an absolute path to the `ib` binary, but `ib` is not on PATH. Install ib and ensure it is reachable via PATH before spawning a codex agent.",
      };
    }
    if (!isCodexSafeBinaryPath(codexIbBinaryPath)) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Error: Unsafe ib binary path for codex launch: ${JSON.stringify(codexIbBinaryPath)} contains quotes, backslashes, or control characters. Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
      };
    }
    if (coordinatorMode) {
      if (!queueRepo) return { ok: false, exitCode: 1, stdout: "", stderr: "Register the repository with ib add before launching a Codex repo coordinator." };
      try {
        sharedCodexBinary = await resolveCoordinatorCodexBinary(newAgentSpawnCtx);
      } catch (err) {
        return { ok: false, exitCode: 1, stdout: "", stderr: String(err) };
      }
    }
  }

  // Antigravity CLI (`agy`) spawn-path preconditions (SPEC-ANTIGRAVITY-CLI.md
  // §4.5). Run BEFORE the early meta.json write below so `agy_version` can be
  // stamped into it (§6 risk 1), and so a coordinator / binary-path failure
  // refuses the spawn before any worktree/tmux side-effect. Mirrors the codex
  // precondition block above.
  let agyIbBinaryPath: string | null = null;
  let agyVersion = "";
  if (agentCli === "agy") {
    // agy coordinators are not implemented — a
    // per-repo coordinator reaches newAgent directly with coordinatorMode=true,
    // so refuse here before any side-effect rather than build a broken half-agy
    // coordinator.
    if (coordinatorMode) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "agy coordinators not yet implemented; use claude:<model>, codex:<model>, or lmstudio:<model-id>",
      };
    }
    const { resolveIbBinaryPath } = await import("./codex-spawn");
    const { isCodexSafeBinaryPath } = await import("./codex-config");
    agyIbBinaryPath = resolveIbBinaryPath();
    if (!agyIbBinaryPath) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "Error: agy spawn requires an absolute path to the `ib` binary, but `ib` is not on PATH. Install ib and ensure it is reachable via PATH before spawning an agy agent.",
      };
    }
    if (!isCodexSafeBinaryPath(agyIbBinaryPath)) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `Error: Unsafe ib binary path for agy launch: ${JSON.stringify(agyIbBinaryPath)} contains quotes, backslashes, or control characters. Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
      };
    }
    // Risk 1 + Phase 2 live bug: stamp `agy --version` into meta.agy_version.
    // Best effort — an empty string on any failure so a missing/broken agy still
    // spawns and the field is just blank. probeAgyVersion runs the probe with
    // stdin explicitly closed (agy 1.1.23 hangs forever on an inherited unclosed
    // stdin) AND a hard timeout, so the spawn can NEVER block on it. Routed
    // through the injectable spawn ctx so tests control it.
    const { probeAgyVersion, AGY_VERSION_PROBE_TIMEOUT_MS } = await import("./agy-version");
    agyVersion = await probeAgyVersion(
      newAgentSpawnCtx.runner,
      agyVersionProbeTimeoutOverrideMs ?? AGY_VERSION_PROBE_TIMEOUT_MS,
    );
  }

  // 6.1. Permissions are assembled in three layers (SPEC §2.3):
  //   1. `_all.md` frontmatter — applied to every spawned agent
  //   2. `_non_coordinator.md` frontmatter — applied to non-coordinator agents only
  //   3. `<type>.md` frontmatter — per-type permissions
  // The layers are merged (allow/deny deduplicated via Set). Config-level
  // `permissions.all.*` / `permissions.repo.*` keys have been deprecated —
  // their contents have moved into the `_all.md` and `_non_coordinator.md` files.
  // Reuses the layer objects loaded above for the model precedence chain.
  const allLayerAllow = allLayer?.permissions?.allow ?? [];
  const allLayerDeny = allLayer?.permissions?.deny ?? [];
  const nonCoordAllow = nonCoordLayer?.permissions?.allow ?? [];
  const nonCoordDeny = nonCoordLayer?.permissions?.deny ?? [];

  const typeAllow = agentTypeDef.permissions?.allow ?? [];
  const typeDeny = agentTypeDef.permissions?.deny ?? [];
  const configAllow = [...new Set([...allLayerAllow, ...nonCoordAllow, ...typeAllow])];
  const configDeny = [...new Set([...allLayerDeny, ...nonCoordDeny, ...typeDeny])];
  // The loader drops invalid toolsIgnoringPaths entries (fail closed), and
  // validateAllAgentTypes reports them only at `ib watch` startup. Warn here
  // too, for an edit made after startup (say `mcp__sosumi`, Claude Code's own
  // server-wide spelling). Where logWarning output lands depends on the caller
  // (stderr, watch.log, the requester's watchdog.log, or nowhere); see
  // docs/implementation-notes.md, "Agent types".
  for (const message of new Set([allLayer, nonCoordLayer, agentTypeDef].flatMap(
    (layer) => layer?.toolsIgnoringPathsErrors ?? [],
  ))) {
    logWarning(`Warning: ${message}; ignored, so the tools it meant to name keep their path checks`);
  }
  const mergedSandboxLayers = mergeSandboxLayerConfigs([
    allLayer,
    nonCoordLayer,
    agentTypeDef,
  ]);
  // Merge authored layers first, then resolve the final default. The resulting
  // boolean is frozen into metadata for every supported CLI, including agy.
  const resolvedSandboxConfig = mergedSandboxLayers.sandbox;
  // SAFETY: a relative entry that climbs to `/` or the home root anchors to a
  // filesystem-wide (or whole-home) grant. The single model requires fully-open
  // to be explicit (`allowRead: ["/"]` / `["~"]`), so this is a spawn ERROR, not
  // a warning — caught here where the relative origin is still visible, before
  // anchoring erases it (SPEC-PATH-ALLOWLIST.md 6.11).
  const spawnEscapes = findRelativeEscapes(mergedSandboxLayers.paths, rootRepoPath, userHome());
  if (spawnEscapes.length > 0) {
    const detail = spawnEscapes.map((e) => `"${e.entry}" → ${e.resolved}`).join(", ");
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Error: relative paths entry ${detail} climbs out to the filesystem root or your home directory; a fully-open grant must be explicit — write "/" or "~" in the paths block if that is intended.`,
    };
  }
  let resolvedPathsConfig: PathsConfig;
  let codexPathGrants: Record<string, "read" | "write" | "deny"> | undefined;
  try {
    // Anchor relative (./ ../) entries at the main repo root the worktree is
    // spawned from BEFORE canonicalizing, so meta.paths — and the profile and
    // access table derived from it — holds only absolute paths; the generator
    // and the kernel never see a relative entry (SPEC-PATH-ALLOWLIST.md 6.2).
    const anchoredPaths = anchorRelativePaths(mergedSandboxLayers.paths, rootRepoPath);
    resolvedPathsConfig = canonicalizePathsConfig(anchoredPaths, userHome());
    if (isCodexBackedCli(agentCli) && !resolvedSandboxConfig.enabled) {
      codexPathGrants = await resolveAgentCodexPathGrants(resolvedPathsConfig);
    }
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // Reject a path that resolves under the agents dir (a dead entry the hook
  // denies structurally); warn on one inside the repo root (denied for worktree
  // agents, meaningful for coordinators).
  const pathsContainment = checkPathsRepoContainment(resolvedPathsConfig, rootRepoPath);
  if (pathsContainment.error) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${pathsContainment.error}` };
  }
  for (const warning of pathsContainment.warnings) {
    logWarning(`Warning: ${warning}`);
  }
  if (agentCli === "lmstudio") {
    const selection = await resolveLmStudioModel(modelFlagValue);
    if ("error" in selection) return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${selection.error}` };
    if (selection.model !== modelFlagValue) {
      modelFlagValue = selection.model;
      model = `lmstudio:${modelFlagValue}`;
    }
  }

  // 7. Max agents check — coordinators bypass this (SPEC §12.4.3)
  if (!coordinatorMode) {
    const maxAgents = (config.maxAgents?.value as number | undefined) ?? 10;
    const currentCount = await countAgents(agentsDir);
    if (currentCount >= maxAgents) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: Maximum agent limit reached (${currentCount}/${maxAgents} agents)` };
    }
  }

  let worktreeHooks: string[];
  try {
    worktreeHooks = useWorktree ? worktreeHookPaths(rootRepoPath) : [];
  } catch (err) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Could not inspect worktree hooks: ${err}` };
  }

  // 8. Generate agent ID
  let id: string;
  if (replacing) {
    id = replacing.id;
  } else if (coordinatorMode) {
    id = getCoordinatorAgentId(rootRepoPath);
    // Collision handling: if a non-coordinator agent already has that ID,
    // append a random 4-char hex suffix
    const coordCheck = await checkCoordinatorExists(rootRepoPath);
    if (!coordCheck.exists && coordCheck.collision) {
      const suffix = Array.from(crypto.getRandomValues(new Uint8Array(2)))
        .map(b => b.toString(16).padStart(2, "0")).join("");
      id = `${id}-${suffix}`;
    }
  } else if (opts?.name) {
    // Shared validator: regex allowlist, reserved coordinator/system, and
    // repo-name/basename collision — same checks nicknames go through.
    const nameError = validateAgentName(opts.name, repos);
    if (nameError) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${nameError}` };
    }
    id = opts.name;
  } else {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    id = `agent-${Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("")}`;
  }

  // Reserved names check — applies to all ID generation paths (the named path
  // already rejected these via validateAgentName; this also guards the
  // coordinator/random paths).
  if (id === "coordinator") {
    return { ok: false, exitCode: 1, stdout: "", stderr: 'Error: "coordinator" is a reserved name (used for system coordinator addressing)' };
  }
  if (id === "system") {
    return { ok: false, exitCode: 1, stdout: "", stderr: 'Error: "system" is a reserved name (used for system coordinator addressing)' };
  }

  // Repo display name collision check
  if (coordinatorMode) {
    // For coordinator agents, check against OTHER repos' display names
    // (the ID comes from this repo's own folder name by design)
    const otherRepos = repos.filter(r => r.path !== rootRepoPath);
    const collision = otherRepos.find(r => repoDisplayName(r) === id);
    if (collision) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: agent name "${id}" collides with registered repo name` };
    }
  } else {
    // For random agents (and a defensive re-check of named agents), check
    // against ALL repos' display names and basenames.
    const collision = repos.find(r => repoDisplayName(r) === id || r.name === id);
    if (collision) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: agent name "${id}" collides with registered repo name` };
    }
  }

  const machine = await initializeMachineName();
  // Get repo-id for session naming
  const repoId = await getRepoId(rootRepoPath);
  const tmuxSession = runtimeNames.tmuxSessionName(repoId, id);

  const queueKey = fullyQualifiedAgentId(machine, queueRepo ?? `~${repoId}`, id);

  // 9. Uniqueness check
  const agentDir = join(agentsDir, id);
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (dirExists && !replacing) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: agent '${id}' already exists` };
  }
  // Check tmux session
  if (!replacing || replacing.meta.tmux_session !== tmuxSession) {
    const hasSessionResult = await newAgentSpawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
    if (hasSessionResult.exitCode === 0) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: agent '${id}' already exists` };
    }
  }
  // Nickname collision: a new agent's id must not equal any existing agent's
  // nickname (symmetric with the nickname validator rejecting nickname == id).
  // The id-collision check above is filesystem/tmux-based per repo; nicknames
  // aren't directory names, so this needs a fresh GLOBAL readAllAgents scan.
  // Archived agents are excluded — a nickname previously held by an archived
  // agent is free to reuse (see the K6 test that pins this behavior).
  {
    const { agents: existingAgents } = await readAllAgents(
      repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })),
      false,
    );
    const nickCollision = existingAgents.find((a) => a.meta.nickname === id &&
      !(replacing && a.id === replacing.id && sameRepoPath(a.repoPath, replacing.repoPath)));
    if (nickCollision) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: agent name "${id}" collides with an existing agent nickname (${nickCollision.id})` };
    }
  }

  // Prefer spawnedBy; fall back to --manager flag.
  // @-prefixed sentinels (e.g. @system, @<coordinator id>) and null repo_path are
  // skipped here — the spawner is not a real agent directory we can log into,
  // so logSpawn writes only to the spawnee's log.
  const spawnerAgentDir: string | null =
    spawnedBy && spawnedBy.repo_path !== null && !spawnedBy.agent_id.startsWith("@")
      ? runtimeNames.agentDir(spawnedBy.repo_path, spawnedBy.agent_id)
      : manager
        ? join(agentsDir, manager)
        : null;

  // Working directory defaults to root repo
  let workPath = rootRepoPath;
  let codexExtraWritableRoots: string[] = [];
  let codexProfileGitRoots: CodexGitRoots | undefined;

  // Compute fields needed for the early meta.json write below. These were
  // previously computed just before the late meta.json write (post worktree-add),
  // but slow worktree checkouts (60-90s on large repos) leave the agent dir
  // without meta.json — the dashboard's readAllAgents() then flags it as an
  // orphan. Writing meta.json with state='creating' before any slow step gives
  // the dashboard something to render and avoids the orphan-detection race.
  const sessionUuid = crypto.randomUUID();

  // Normalize and validate spawned_by repo_path before writing to meta.json.
  // Skip when repo_path is null — that path is reserved for the @system
  // sentinel whose spawner has no repo.
  if (spawnedBy && spawnedBy.repo_path !== null) {
    // Normalize: resolve symlinks so stored path matches registry's canonical form.
    // realpathSync resolves symlinks; resolve() only normalizes .. and trailing slashes.
    // Registry's addRepo stores resolve()-d paths, but the user may pass a symlinked path
    // via --spawned-by-repo. realpathSync ensures consistency.
    try {
      spawnedBy.repo_path = realpathSync(spawnedBy.repo_path);
    } catch {
      // Path doesn't exist yet — fall back to resolve() normalization
      spawnedBy.repo_path = resolve(spawnedBy.repo_path);
    }
  }

  // If spawned_by wasn't auto-detected and we have a same-repo manager,
  // set spawned_by to match the manager for consistency
  if (!spawnedBy && manager) {
    spawnedBy = {
      agent_id: manager,
      repo_path: rootRepoPath,
    };
  }

  // Subsequent meta.json writers merge their changes with these fields.
  const createdAt = new Date();
  const initialMetaJson: Record<string, unknown> = {
    id,
    session_id: sessionUuid,
    tmux_session: tmuxSession,
    queue_key: queueKey,
    prompt,
    manager: manager || null,
    ...(useWorktree && managerSharesRepoCheckout ? { shared_checkout_manager: manager } : {}),
    created: createdAt.toISOString(),
    created_epoch: Math.floor(createdAt.getTime() / 1000),
    worktree: useWorktree,
    worker: isLeafAgent,
    agentType: typeName,
    agentIcon: agentTypeDef.icon || undefined,
    model: model || null,
    effort: effort || null,
    sandbox: resolvedSandboxConfig,
    paths: resolvedPathsConfig,
    spawned_by: spawnedBy ?? null,
    state: "creating",
    state_updated_at: Math.floor(createdAt.getTime() / 1000),
  };
  // agy agents stamp the captured `agy --version` string (empty on failure) so
  // a later bug report can be pinned to a release (SPEC §6 risk 1).
  if (agentCli === "agy") {
    initialMetaJson.agy_version = agyVersion;
  }
  // A scheduled task with auto-retire on (SPEC §21.2); the watchdog reads it (§21.3).
  if (opts?.autoRetire === true) {
    initialMetaJson.auto_retire = true;
  }
  // Claude agents freeze the MCP tools that skip path checks from the same
  // layers as their allow list (`_all` ∪ `_non_coordinator` for non-coordinators
  // ∪ the type chain), at the same moment the allow list is rendered into
  // settings.local.json. The Claude PreToolUse hook reads it from here, a file
  // the agent cannot write. For non-coordinators, resume and rehire keep it;
  // rehire keeps a coordinator's too; a coordinator reset (R, `ib resume`,
  // /respawn) respawns through here and re-derives it. Codex resolves the list live from
  // the type files, as it does its allow list; agy needs none (an MCP call
  // reaches the path check with no path key).
  if (agentCli === "claude") {
    initialMetaJson.toolsIgnoringPaths = unionToolsIgnoringPaths([
      allLayer?.toolsIgnoringPaths,
      nonCoordLayer?.toolsIgnoringPaths,
      agentTypeDef.toolsIgnoringPaths,
    ]);
  }
  let preparedSandbox: PreparedSandbox | null = null;
  let sharedCodexStartContent: string | undefined;
  const repoCodexLaunchId = sharedCodexBinary ? crypto.randomUUID() : undefined;
  if (sharedCodexBinary && repoCodexLaunchId && isCodexBackedCli(agentCli)) {
    const proposalDir = await mkdtemp(join(tmpdir(), "ib-codex-coordinator-"));
    try {
      await Bun.write(join(proposalDir, "meta.json"), JSON.stringify(initialMetaJson));
      await preflightCodexHooks(codexIbBinaryPath!, id, workPath, proposalDir);
      const gitRoots = await resolveCodexGitRoots(newAgentSpawnCtx, workPath, !resolvedSandboxConfig.enabled);
      if (!gitRoots.ok) throw new Error(gitRoots.error);
      if (resolvedSandboxConfig.enabled) {
        preparedSandbox = await prepareSandbox(newAgentSpawnCtx, resolvedSandboxConfig, resolvedPathsConfig,
          agentDir, workPath, rootRepoPath, await metaCanSpawnChildren(initialMetaJson), agentCli, [], proposalDir);
        preparedSandbox.profilePath = sandboxProfilePath(agentDir);
        preparedSandbox.domainsPath = join(agentDir, "sandbox-domains.txt");
        initialMetaJson.sandbox_proxy_port = preparedSandbox.proxyPort;
      }
      const { prepareCodexStartContent } = await import("./codex-spawn");
      const prepared = prepareCodexStartContent({
        agentId: id, ibBinaryPath: codexIbBinaryPath!, agentDir,
        sharedCheckout: { path: workPath, codexBinary: sharedCodexBinary, launchId: repoCodexLaunchId },
        codexModel: modelFlagValue, codexEffort: mapEffortForCodex(effort),
        cli: agentCli,
        contextWindow: agentCli === "lmstudio" ? await detectLmStudioContextWindow(modelFlagValue) : undefined,
        absPromptFile: join(agentDir, "prompt.txt"), absMetaJson: join(agentDir, "meta.json"),
        absExitScript: join(agentDir, "exit-check.sh"), absAgentLog: join(agentDir, "agent.log"),
        absStderrLog: join(agentDir, "claude.stderr.log"), gitRoots: gitRoots.profileGitRoots,
        pathGrants: codexPathGrants, sandboxEnabled: resolvedSandboxConfig.enabled,
        sandboxScriptPreamble: preparedSandbox
          ? sandboxProxyScriptPreamble({ agentDir, port: preparedSandbox.proxyPort, agentId: id, repoLaunchId: repoCodexLaunchId }) + sandboxDenialScriptPreamble(agentDir)
          : undefined,
        sandboxExecPrefix: preparedSandbox ? sandboxDenialExecPrefix(sandboxExecShellPrefix(preparedSandbox.profilePath,
          preparedSandbox.parameterValues, preparedSandbox.sandboxExecPath)) : undefined,
      });
      const { preflightCoordinatorCodexConfig } = await import("./codex-config");
      await preflightCoordinatorCodexConfig(sharedCodexBinary, workPath, prepared.args, newAgentSpawnCtx.runner);
      sharedCodexStartContent = prepared.content;
      initialMetaJson.repo_codex_startup = { launchId: repoCodexLaunchId, phase: "starting" };
    } catch (error) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      removeSandboxProfile(proposalDir);
      await rm(proposalDir, { recursive: true, force: true });
    }
  }

  // Reset keeps the live record and its children until the replacement has
  // passed model selection, the dispatcher checks, and sandbox compilation.
  await mkdir(agentsDir, { recursive: true });
  await using handoff = replacing ? null : await acquireWatchdogHandoff(agentDir);
  if (!replacing && !handoff) return watchdogHandoffBusy(id);

  if (replacing) {
    const replacingDir = runtimeNames.agentDir(replacing.repoPath, replacing.id);
    try {
      await stopAgentWatchdog(replacingDir);
    } catch (error) {
      if (error instanceof WatchdogShutdownTimeout) {
        return await finishTimedOutPause(newAgentSpawnCtx, replacingDir, replacing.meta.tmux_session, error);
      }
      return { ok: false, exitCode: 1, stdout: "", stderr: watchdogError(error) };
    }
    const result = await nukeAgent(replacing);
    if (!result.ok) return { ...result, stderr: `Reset failed during teardown: ${result.stderr || result.stdout}` };
    if (result.stderr) cleanupWarnings.push(result.stderr);
  }

  const queueDir = queueDirForKey(queueKey, id);
  await mkdir(dirname(queueDir), { recursive: true });
  try {
    await mkdir(queueDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return { ok: false, exitCode: 1, stdout: "", stderr: `Cannot spawn '${id}': queue directory already exists at ${queueDir}` };
  }
  // Only this spawn reserved the leaf. Release it on every refusal or thrown
  // error until a verified session or stopped repo launch record takes ownership.
  await using reservation = {
    committed: false,
    async [Symbol.asyncDispose]() {
      if (this.committed) return;
      try {
        await rm(queueDir, { recursive: true, force: true });
      } catch (err) {
        cleanupWarnings.push(`Warning: could not remove reserved queue directory ${queueDir}: ${err}`);
      }
    },
  };
  await mkdir(archiveDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await timed("new-agent", "meta-write", () => writeMetaJsonAtomic(agentDir, initialMetaJson));
  await logSpawn(agentDir, spawnerAgentDir, id, `spawn starting: parent_pid=${process.pid} build=${getIbBuildIdentity()}`);

  // 11. Create git worktree if requested
  // Note: coordinator branch format retained for backward compatibility with
  // session-start.ts and health-check.ts, even though coordinators no longer use worktrees.
  const branchName = coordinatorMode ? `agent/${id}-${repoId}` : `agent/${id}`;

  // Centralised cleanup helper. Defined here (above the codex precheck and
  // every subsequent spawn-failure path) so the codex dispatcher precheck
  // can share the same exact unwind logic as later failures — see MED 2
  // from the Phase 4 review. Captures `agentDir`, `useWorktree`,
  // `rootRepoPath`, `branchName` by reference.
  async function cleanupOnFailure() {
    // D5 add/remove symmetry: a spawn that fails AFTER the agy pre-trust (the
    // precheck / tmux-create paths) would otherwise leave the worktree realpath
    // in ~/.gemini's trustedWorkspaces while the worktree is deleted — one dead
    // entry per failed retry. Untrust FIRST, before rm(agentDir): meta.json
    // must still be readable (the helper gates on meta.model) and the worktree
    // realpath must still resolve. It self-gates to agy and never throws, so it
    // is a safe no-op for claude/codex failures.
    try {
      const { untrustAgyWorkspaceForTeardown } = await import("./agy-spawn");
      await untrustAgyWorkspaceForTeardown(agentDir, join(agentDir, "repo"));
    } catch {
      /* a module-load failure must never abort spawn-failure cleanup */
    }
    // The sealed record lives OUTSIDE agentDir (~/.itsybitsy/sealed), so delete
    // it while meta.json still exists for the authenticated helper lookup.
    try {
      await deleteAgentSealChecked(
        rootRepoPath,
        id,
        agentDir,
        resolvedSandboxConfig.enabled ? initialMetaJson : undefined,
      );
    } catch (err) {
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn cleanup warning: could not remove seal: ${err instanceof Error ? err.message : String(err)}`);
    }
    removeSandboxProfile(agentDir);
    await rm(agentDir, { recursive: true, force: true });
    if (useWorktree) {
      await newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "worktree", "remove", join(agentDir, "repo"), "--force"]);
      await newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "branch", "-D", branchName]);
    }
  }

  // Seal enabled profile inputs immediately after the early meta write. A
  // disabled agent has no kernel profile and deliberately gets no seal; hooks
  // continue enforcing its paths block independently.
  if (resolvedSandboxConfig.enabled) {
    try {
      await sealAgentRecord(rootRepoPath, id, initialMetaJson, agentDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED (seal): ${message}`);
      await cleanupOnFailure();
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: sandbox refused: ${message}` };
    }
  }
  else {
    // A disabled same-ID spawn must not inherit an orphaned enabled seal from
    // an interrupted prior lifecycle. Remove it before launch; failure aborts
    // the spawn rather than stranding a mismatched pair.
    try {
      await deleteAgentSealChecked(rootRepoPath, id, agentDir);
    } catch (err) {
      await cleanupOnFailure();
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: could not remove stale sandbox seal: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const baseRef = manager && !managerSharesRepoCheckout ? `agent/${manager}` : "HEAD";
  await logSpawn(
    agentDir,
    spawnerAgentDir,
    id,
    `start id=${id} repo=${rootRepoPath} worktree=${useWorktree} coordinator=${coordinatorMode} worker=${isLeafAgent} manager=${manager || "null"} baseRef=${useWorktree ? baseRef : "n/a"}`,
  );
  if (useWorktree) {
    // Self-healing: discard stale worktree metadata pointing at paths that no longer exist.
    // The branch --list enumeration is independent of prune (prune cleans worktree refs;
    // branch --list reads the branch ref store), so run them concurrently.
    const [pruneResult, branchList] = await Promise.all([
      newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "worktree", "prune"]),
      newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "branch", "--list", branchName]),
    ]);
    await logSpawn(agentDir, spawnerAgentDir, id, `git worktree prune → exit=${pruneResult.exitCode}${pruneResult.exitCode !== 0 && pruneResult.stderr ? ` stderr="${pruneResult.stderr.trim()}"` : ""}`);

    // If a same-name branch lingers from a prior failed/killed spawn, drop it —
    // but only when no worktree is checked out on it. If a worktree holds the
    // branch, surface a clear error instead of silently failing later.
    const branchExists = branchList.stdout.trim().length > 0;
    await logSpawn(agentDir, spawnerAgentDir, id, `git branch --list ${branchName} → exit=${branchList.exitCode} exists=${branchExists}`);
    if (branchExists) {
      const worktreeList = await newAgentSpawnCtx.run([
        "git", "-C", rootRepoPath, "worktree", "list", "--porcelain",
      ]);
      // Anchor the match so `agent/foo` does not match inside `agent/foo-extra`.
      // Porcelain format places each `branch refs/heads/<name>` on its own line.
      const needle = `branch refs/heads/${branchName}`;
      const worktreeHoldsBranch =
        worktreeList.stdout.includes(needle + "\n") || worktreeList.stdout.endsWith(needle);
      await logSpawn(agentDir, spawnerAgentDir, id, `git worktree list → exit=${worktreeList.exitCode} holdsBranch=${worktreeHoldsBranch}`);
      if (worktreeHoldsBranch) {
        await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: branch ${branchName} is already checked out in another worktree`);
        // The enabled seal is written before worktree setup.  Use the central
        // unwind path so this failure cannot orphan it; git cleanup is safe
        // here because the held branch is checked out elsewhere.
        try {
          await deleteAgentSealChecked(rootRepoPath, id, agentDir, initialMetaJson);
        } catch (err) {
          await logSpawn(agentDir, spawnerAgentDir, id, `spawn cleanup warning: could not remove seal: ${err instanceof Error ? err.message : String(err)}`);
        }
        removeSandboxProfile(agentDir);
        await rm(agentDir, { recursive: true, force: true });
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: branch ${branchName} is already checked out in another worktree`,
        };
      }
      const branchDelResult = await newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "branch", "-D", branchName]);
      await logSpawn(agentDir, spawnerAgentDir, id, `self-heal: deleted orphan branch ${branchName} → exit=${branchDelResult.exitCode}${branchDelResult.exitCode !== 0 && branchDelResult.stderr ? ` stderr="${branchDelResult.stderr.trim()}"` : ""}`);
    }

    // If <agentDir>/repo exists from an earlier aborted run, remove it so
    // `git worktree add` can create a fresh directory there.
    const repoPath = join(agentDir, "repo");
    const residualExisted = await stat(repoPath).then(() => true).catch(() => false);
    await rm(repoPath, { recursive: true, force: true });
    if (residualExisted) {
      await logSpawn(agentDir, spawnerAgentDir, id, `self-heal: removed residual repo dir ${repoPath}`);
    }

    // Bracket-log the slow worktree-add. On large repos this can take 60-90s,
    // and if the spawn process crashes or hangs, the LAST log line is what
    // tells us where it died. The "completes" line below logs after.
    await logSpawn(agentDir, spawnerAgentDir, id, `git worktree add starting: ${repoPath} -b ${branchName} ${baseRef}`);
    const worktreeResult = await timed("new-agent", "worktree-create", () =>
      newAgentSpawnCtx.run([
        "git", "-C", rootRepoPath, "worktree", "add", repoPath, "-b", branchName, baseRef,
      ])
    );
    await logSpawn(agentDir, spawnerAgentDir, id, `git worktree add ${repoPath} -b ${branchName} ${baseRef} → exit=${worktreeResult.exitCode}${worktreeResult.exitCode !== 0 && worktreeResult.stderr ? ` stderr="${worktreeResult.stderr.trim()}"` : ""}`);
    if (worktreeResult.exitCode !== 0) {
      const gitErr = worktreeResult.stderr.trim();
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: could not create worktree${gitErr ? `: ${gitErr}` : ""}`);
      await cleanupOnFailure();
      const suffix = gitErr ? `: ${gitErr}` : "";
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: could not create worktree${suffix}` };
    }
    workPath = join(agentDir, "repo");

    if (isCodexBackedCli(agentCli)) {
      // Codex agents do not launch with Claude settings; their hook
      // registration is inline via `-c` flags built in `buildCodexLaunchArgs`
      // (SPEC §3.3 + §5.4). The codex PreToolUse hook itself reads the shared
      // dynamic grant file at <worktree>/.claude/settings.local.json so ib
      // watch's permission-grant flow works for running agents. Here we
      // append `.codex/` to <worktree>/.gitignore (covers any incidental
      // files codex itself drops — hook logs, sentinels, scratch). The role
      // text comes from the codex SessionStart hook, as for claude; nothing
      // is written into the worktree: codex reads the repo's own AGENTS.md
      // natively.
      const { appendCodexGitignoreEntry } = await import("./codex-spawn");
      try {
        const giResult = await appendCodexGitignoreEntry(workPath);
        if (giResult === "negation-respected") {
          // MED 3 from the Phase 4 review: user has an explicit `!.codex/`
          // negation — we deferred to their intent. Surface this so they know
          // codex's incidental files (hook logs, sentinels) may end up tracked.
          await logSpawn(
            agentDir,
            spawnerAgentDir,
            id,
            `codex .gitignore: explicit negation present (!.codex/ or !.codex); deferring — codex incidental files may be tracked.`,
          );
        }
      } catch (err) {
        await logSpawn(agentDir, spawnerAgentDir, id, `codex .gitignore append failed: ${(err as Error)?.message ?? String(err)}`);
      }

      const gitRoots = await resolveCodexGitRoots(newAgentSpawnCtx, workPath, !resolvedSandboxConfig.enabled);
      if (!gitRoots.ok) {
        await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${gitRoots.error}`);
        await cleanupOnFailure();
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: ${gitRoots.error}`,
        };
      }
      codexProfileGitRoots = gitRoots.profileGitRoots;
      // Parent repo subdirs — granted as writable roots so `ib new-agent`
      // from inside a codex agent can mkdir into <parentRepo>/.itsybitsy/
      // (agents+archive subdirs) and write <parentRepo>/.claude/settings.local.json
      // when spawning a claude sub-agent. These remain necessary for Codex's
      // own sandbox (the permission profile used when ours is off); under our
      // Seatbelt wrapper they are redundant but harmless.
      //
      // We grant the .itsybitsy and .claude SUBDIRS rather than the bare
      // parent repo so a misbehaving agent cannot reach src/, AGENTS.md,
      // etc. via a relative-path Bash write that bypasses the textual
      // matcher in checkBashCommandPaths.
      const codexParentRepoSubdirs = await deriveCodexParentRepoRoots(rootRepoPath);
      codexExtraWritableRoots = [
        gitRoots.commonDir,
        ...codexParentRepoSubdirs,
      ];
      await logSpawn(
        agentDir,
        spawnerAgentDir,
        id,
        `codex writable roots: git=${codexExtraWritableRoots[0]}${codexProfileGitRoots ? ` gitDir=${codexProfileGitRoots.gitDir}` : ""} parentRepoSubdirs=[${codexParentRepoSubdirs.join(",")}]`,
      );

      // Codex hook-dispatcher precheck (SPEC §5.4 step 7 + §5.5 fail-open
      // mitigation). Codex treats any non-zero hook exit as fail-open — if
      // our dispatcher is missing or its module-import throws at runtime,
      // every PreToolUse call would be allowed through. The `--dry-run`
      // flag returns exit 1 on failure so we can refuse the spawn before
      // creating the tmux session. On failure we reuse `cleanupOnFailure()`
      // (see MED 2 from the Phase 4 review) so any future cleanup additions
      // (e.g. tmux session kill) are inherited automatically.
      const codexPrecheckEvents = ["codex-pre-tool-use", "codex-session-start", "codex-user-prompt-submit", "codex-stop"];
      for (const event of codexPrecheckEvents) {
        // Route through dispatcherDryRunSpawnCtx with cwd=workPath so the dry-run
        // subprocess's process.cwd() lands inside the agent's worktree. The
        // hook handlers' resolveAgentContext / resolveAgentDir regex matches
        // `/\.itsybitsy\/agents/` in cwd; without this, callers whose cwd is
        // outside any worktree (e.g. system coordinator at ~/.itsybitsy/repo)
        // would fall back to `<cwd>/.itsybitsy/agents/<id>` and the dry-run
        // would fail with `meta.json not found`.
        const result = await dispatcherDryRunSpawnCtx.run(
          [codexIbBinaryPath!, "hooks", event, id, "--dry-run"],
          workPath,
        );
        if (result.exitCode !== 0) {
          const errMsg = result.stderr.trim() || `dispatcher precheck failed with exit code ${result.exitCode}`;
          await logSpawn(
            agentDir,
            spawnerAgentDir,
            id,
            `spawn FAILED: codex dispatcher precheck failed for ${event}: ${errMsg}`,
          );
          await cleanupOnFailure();
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `Error: codex dispatcher precheck failed (${event}): ${errMsg}`,
          };
        }
      }
    } else if (agentCli === "agy") {
      // Antigravity CLI (`agy`) spawn branch (SPEC-ANTIGRAVITY-CLI.md §4.5).
      // agy agents do NOT launch with Claude settings — skip
      // .claude/settings.local.json entirely. The permission boundary is the
      // generated .agents/hooks.json dispatcher (D3); role instructions live
      // in the always-on rule file (D6); the worktree is pre-trusted before
      // tmux starts (D5). Coordinator+agy was rejected up-front in the agy
      // precondition block above.
      const { writeAgyWorktreeFiles, refuseIfTracked, AGY_WORKTREE_FILES } = await import("./agy-spawn");
      const { appendGitignoreEntries } = await import("./worktree-gitignore");
      const { ensureAgyTrustedWorkspace } = await import("./agy-config");
      const { detectRole } = await import("./hooks/session-start");

      // D7: refuse if either boundary file is already tracked in the repo —
      // overwriting a tracked file would dirty the worktree and clobber the
      // repo's own hooks/rules. Check (and refuse) before writing anything.
      const trackedFile = await refuseIfTracked(
        workPath,
        AGY_WORKTREE_FILES,
        (cmd) => newAgentSpawnCtx.run(cmd),
      );
      if (trackedFile) {
        await logSpawn(
          agentDir,
          spawnerAgentDir,
          id,
          `spawn FAILED: agy boundary file is tracked in the repo: ${trackedFile}`,
        );
        await cleanupOnFailure();
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: cannot spawn an agy agent — '${trackedFile}' is tracked in this repo. itsybitsy must own it as the agent's permission boundary; untrack it (git rm --cached '${trackedFile}') and retry.`,
        };
      }

      // Write the two boundary files (.agents/hooks.json + the always-on rule).
      const agySessionCtx = detectRole(workPath, {
        id,
        model,
        manager: manager || null,
        worker: isLeafAgent,
        agentType: typeName,
        spawned_by: spawnedBy ?? undefined,
        sandbox: resolvedSandboxConfig,
      }, id);
      try {
        const { hooksPath, rulesPath } = await writeAgyWorktreeFiles(workPath, agySessionCtx, {
          ibBinaryPath: agyIbBinaryPath!,
          agentId: id,
        });
        await logSpawn(agentDir, spawnerAgentDir, id, `agy worktree files written: ${hooksPath}, ${rulesPath}`);
      } catch (err) {
        await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: could not write agy worktree files: ${(err as Error)?.message ?? String(err)}`);
        await cleanupOnFailure();
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: could not write agy worktree files: ${(err as Error)?.message ?? String(err)}`,
        };
      }

      // Append both boundary files to the worktree .gitignore so the agent
      // can't accidentally commit them (same helper + negation rule as codex).
      try {
        const giResults = await appendGitignoreEntries(workPath, AGY_WORKTREE_FILES);
        for (const [entry, outcome] of Object.entries(giResults)) {
          if (outcome === "negation-respected") {
            await logSpawn(
              agentDir,
              spawnerAgentDir,
              id,
              `agy .gitignore: explicit negation present for ${entry}; deferring — the file may be tracked.`,
            );
          }
        }
      } catch (err) {
        await logSpawn(agentDir, spawnerAgentDir, id, `agy .gitignore append failed: ${(err as Error)?.message ?? String(err)}`);
      }

      // D5 (LOAD-BEARING — ANTIGRAVITY-CLI-NOTES.md §17.9): pre-trust the
      // worktree BEFORE the tmux session is created. `agy -i` creates the
      // conversation and issues the first model call ~2s after launch; in an
      // untrusted directory that first turn runs BEFORE the trust card is
      // answered, with NO hooks loaded and the rule file ignored. Adding the
      // realpath to trustedWorkspaces here — well before the tmux new-session
      // far below — makes agy load hooks at +30ms and gate the first turn. The
      // watchdog trust-card auto-accept is only a fallback for a resumed or
      // hand-launched session.
      try {
        const agyRealWorktree = realpathSync(workPath);
        await ensureAgyTrustedWorkspace(agyRealWorktree);
        await logSpawn(agentDir, spawnerAgentDir, id, `agy workspace pre-trusted: ${agyRealWorktree}`);
      } catch (err) {
        await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: could not pre-trust agy workspace: ${(err as Error)?.message ?? String(err)}`);
        await cleanupOnFailure();
        return {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: `Error: could not pre-trust agy workspace: ${(err as Error)?.message ?? String(err)}`,
        };
      }

      // agy hook-dispatcher precheck. agy's hook contract is fail-closed (a
      // crash/timeout DENIES), so a broken dispatcher can't open the gate — but
      // it would deny every tool call and wedge the agent. Catch that before
      // the tmux session exists. Routed through dispatcherDryRunSpawnCtx (the shared
      // dispatcher-dry-run context) with cwd=workPath so the runtime handlers
      // resolve agentsDir from the worktree cwd, identical to the codex path.
      const agyPrecheckEvents = ["agy-pre-tool-use", "agy-pre-invocation", "agy-stop"];
      for (const event of agyPrecheckEvents) {
        const result = await dispatcherDryRunSpawnCtx.run(
          [agyIbBinaryPath!, "hooks", event, id, "--dry-run"],
          workPath,
        );
        if (result.exitCode !== 0) {
          const errMsg = result.stderr.trim() || `dispatcher precheck failed with exit code ${result.exitCode}`;
          await logSpawn(
            agentDir,
            spawnerAgentDir,
            id,
            `spawn FAILED: agy dispatcher precheck failed for ${event}: ${errMsg}`,
          );
          await cleanupOnFailure();
          return {
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: `Error: agy dispatcher precheck failed (${event}): ${errMsg}`,
          };
        }
      }
    } else {
      // 12. Write settings.local.json (worktree mode only).
      // Coordinators force useWorktree=false above (SPEC §12.2.3), so we never
      // reach here in coordinator mode — only regular agents need settings here.
      await mkdir(join(agentDir, "repo", ".claude"), { recursive: true });
      const managerOrWorker: "manager" | "worker" = isLeafAgent ? "worker" : "manager";
      const settingsContent = await buildAgentSettings(rootRepoPath, managerOrWorker, id, configAllow, configDeny);
      await Bun.write(join(agentDir, "repo", ".claude", "settings.local.json"), settingsContent);
    }
  } else if (coordinatorMode && agentCli === "claude") {
    // Per-repo coordinator: write settings (permissions + hooks) into the
    // coordinator's own agent dir, NOT the repo's .claude/settings.local.json.
    // Writing into the repo would pollute every non-coordinator Claude session
    // opened in that repo with coordinator-specific hooks.
    // The coordinator's claude process is launched with --settings pointing at
    // this file (see start.sh generation below).
    try {
      const coordSettings = await buildPerRepoCoordinatorSettings();
      const coordSettingsObj = {
        ...coordSettings,
        // Remote Control belongs to the system coordinator alone (SPEC.md §15).
        disableRemoteControl: true,
        spinnerTipsEnabled: false,
        hooks: repoCoordinatorHooks(id),
        statusLine: buildStatusLine(id, await resolveUserStatusLine(rootRepoPath)),
      };
      await mkdir(join(agentDir, ".claude"), { recursive: true });
      await Bun.write(
        join(agentDir, ".claude", "settings.local.json"),
        JSON.stringify(coordSettingsObj, null, 2),
      );
    } catch { /* ignore */ }
  } else if (agentCli === "claude") {
    // Regular --no-worktree Claude agents share the main checkout with the
    // user, so never inject agent permissions or hooks into the repo's
    // settings.local.json. Generate the same policy as a worktree agent in an
    // isolated file and pass it via --settings below. The PreToolUse hook reads
    // this exact file for explicit allow/deny decisions in both kernel modes.
    const managerOrWorker: "manager" | "worker" = isLeafAgent ? "worker" : "manager";
    const settingsContent = await buildAgentSettings(
      rootRepoPath,
      managerOrWorker,
      id,
      configAllow,
      configDeny,
      { explicitAgentIdentity: true },
    );
    await mkdir(join(agentDir, ".claude"), { recursive: true });
    await Bun.write(join(agentDir, ".claude", "settings.local.json"), settingsContent);
  }

  // 12b. Sandbox preflight (profile + proxy + collector wiring) only when the
  // resolved policy enables it. Enabled-mode setup remains fail-closed; an
  // error never falls back to a bare launch. Explicit disabled mode skips this
  // entire path while retaining the CLI hook boundary.
  if (preparedSandbox) {
    try {
      mkdirSync(dirname(preparedSandbox.profilePath), { recursive: true, mode: 0o700 });
      writeFileSync(preparedSandbox.profilePath, preparedSandbox.profile, { mode: 0o600 });
      const domains = preparedSandbox.config.domains;
      await Bun.write(preparedSandbox.domainsPath, domains.length ? `${domains.join("\n")}\n` : "");
    } catch (err) {
      await cleanupOnFailure();
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error installing coordinator sandbox: ${String(err)}` };
    }
  } else if (resolvedSandboxConfig.enabled) {
    try {
      // Resolve spawn capability from the frozen meta (per-agent override, then
      // the type). A spawner gets REPOAGENTS + PARENTCLAUDE writable and keeps
      // the tmux socket; a non-spawner gets REPOAGENTS read-only and the tmux
      // deny.
      const spawnCanSpawnChildren = await metaCanSpawnChildren(initialMetaJson);
      preparedSandbox = await prepareSandbox(
        newAgentSpawnCtx,
        resolvedSandboxConfig,
        resolvedPathsConfig,
        agentDir,
        workPath,
        rootRepoPath,
        spawnCanSpawnChildren,
        agentCli,
        worktreeHooks,
      );
      initialMetaJson.sandbox_proxy_port = preparedSandbox.proxyPort;
      await writeMetaJsonAtomic(agentDir, initialMetaJson);
      await logSpawn(
        agentDir,
        spawnerAgentDir,
        id,
        `sandbox preflight OK: profile=${preparedSandbox.profilePath} proxy=localhost:${preparedSandbox.proxyPort}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      initialMetaJson.state = "stopped";
      initialMetaJson.state_updated_at = Math.floor(Date.now() / 1000);
      await writeMetaJsonAtomic(agentDir, initialMetaJson);
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${message}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
    }
  }

  // 13. meta.json was written early (before mkdir worktree) so the dashboard
  // does not flag the in-progress agent dir as orphaned during a slow
  // git worktree add. See the "Compute fields needed for the early meta.json
  // write" block above. Subsequent writers (start.sh → claude_pid,
  // generate-summary → summary, hook-status → state)
  // do read-modify-write so they merge cleanly with the early fields.

  // Log agent creation
  if (manager) {
    await logAgent(agentDir, `Agent created (manager: ${manager}, prompt: ${prompt})`);
    const managerDir = join(agentsDir, manager);
    await logAgent(managerDir, `Spawned ${typeName} subagent: ${id} (prompt: ${prompt})`);
  } else {
    await logAgent(agentDir, `Agent created (prompt: ${prompt})`);
  }

  // 14. Build prompt.txt
  const createPRs = config.createPullRequests?.value === true;
  let completionInstructions = "";

  if (useWorktree && !isLeafAgent) {
    // Check for gh and remote — independent probes, run concurrently
    const [hasGhResult, hasRemoteResult] = await Promise.all([
      newAgentSpawnCtx.run(["which", "gh"]),
      newAgentSpawnCtx.run(["git", "-C", rootRepoPath, "remote"]),
    ]);
    const hasGh = hasGhResult.exitCode === 0;
    const hasRemote = hasRemoteResult.stdout.trim().length > 0;

    if (createPRs && hasGh && hasRemote) {
      completionInstructions = `\nWhen completing: after merging all sub-agents, create a pull request with \`gh pr create --title "<title>" --body "<description>"\`.`;
    }
  } else if (!useWorktree && !sharedCodexBinary) {
    completionInstructions = `You are running as agent ${id} in the main repository (no worktree).
When your task is complete:
1. Commit any changes you made (git add && git commit)
2. Exit normally`;
  }

  // Custom prompts
  let customAllPrompt = "";
  if (customPrompts.all) {
    customAllPrompt = `[CUSTOM INSTRUCTIONS]\n${customPrompts.all}\n\n`;
  }

  // Custom role prompts are keyed by spawn capability: leaf agents (canSpawnChildren=false)
  // get worker prompts, non-leaf agents get manager prompts — regardless of custom type name
  let customRolePrompt = "";
  if (isLeafAgent && customPrompts.worker) {
    customRolePrompt = `[CUSTOM WORKER INSTRUCTIONS]\n${customPrompts.worker}\n\n`;
  } else if (!isLeafAgent && customPrompts.manager) {
    customRolePrompt = `[CUSTOM MANAGER INSTRUCTIONS]\n${customPrompts.manager}\n\n`;
  }

  const promptPrefix = `${completionInstructions ? completionInstructions + "\n" : ""}${customAllPrompt}${customRolePrompt}${prompt}`;

  const promptFile = join(agentDir, "prompt.txt");
  await Bun.write(promptFile, promptPrefix);

  // Build claude args
  let claudeArgs = "";
  if (printMode) {
    claudeArgs = claudeArgs ? `${claudeArgs} --print` : "--print";
  }
  if (modelFlagValue) {
    claudeArgs = claudeArgs ? `${claudeArgs} --model ${modelFlagValue}` : `--model ${modelFlagValue}`;
  }
  // Claude-only: append `--effort <level>`. `claudeArgs` is consumed only by the
  // claude branch of `startContent` below, but gate on the CLI anyway so the
  // intent is explicit and a future refactor can't leak `--effort` (a
  // claude-specific flag) into the codex launch line, which threads effort via
  // the `-c model_reasoning_effort` override instead. `effort` is already
  // validated + always non-empty (default 'xhigh'), so this always fires on the
  // claude path.
  if (!isCodexBackedCli(agentCli) && effort) {
    claudeArgs = claudeArgs ? `${claudeArgs} --effort ${effort}` : `--effort ${effort}`;
  }
  // Enabled Claude may bypass its native permission layer because the kernel
  // wrapper is active. Disabled Claude gets no permission-mode flag at all:
  // its explicit PreToolUse hook returns allow/deny for every invocation, so
  // there are no native tool prompts and the deny-by-default type policy stays
  // authoritative. Codex/Fugu and agy own their CLI-specific flags below.
  if (!isCodexBackedCli(agentCli) && agentCli !== "agy" && preparedSandbox !== null) {
    claudeArgs = claudeArgs
      ? `${claudeArgs} --dangerously-skip-permissions`
      : "--dangerously-skip-permissions";
  }
  if (agentCli === "claude" && !useWorktree) {
    // Coordinators and regular --no-worktree agents both load their isolated
    // permission/hook boundary explicitly, leaving repo/user settings intact.
    const isolatedSettingsArg = shellQuote(join(agentDir, ".claude", "settings.local.json"));
    claudeArgs = claudeArgs ? `${claudeArgs} --settings ${isolatedSettingsArg}` : `--settings ${isolatedSettingsArg}`;
  }

  // 15. Write exit-check.sh
  const exitScript = join(agentDir, "exit-check.sh");
  await writeExitCheckScript(exitScript);

  // Write start.sh
  const absPromptFile = join(agentDir, "prompt.txt");
  const absExitScript = join(agentDir, "exit-check.sh");
  const startScript = join(agentDir, "start.sh");

  const qAbsPromptFile = shellQuote(absPromptFile);
  const qStartMetaJson = shellQuote(join(agentDir, "meta.json"));
  const qStartExitScript = shellQuote(absExitScript);
  const qStartAgentLog = shellQuote(join(agentDir, "agent.log"));
  const qStartStderrLog = shellQuote(join(agentDir, "claude.stderr.log"));
  // Render proxy/collector/Seatbelt wiring only for the successfully prepared
  // enabled path. Disabled scripts contain none of these launch components.
  const sandboxStartPreamble = preparedSandbox
    ? sandboxProxyScriptPreamble({
        agentDir,
        port: preparedSandbox.proxyPort,
        agentId: id,
      }) + sandboxDenialScriptPreamble(agentDir)
    : "";
  const sandboxLaunchPrefix = preparedSandbox
    ? `${sandboxDenialExecPrefix(sandboxExecShellPrefix(
        preparedSandbox.profilePath,
        preparedSandbox.parameterValues,
        preparedSandbox.sandboxExecPath,
      ))} `
    : "";

  const setupAttempt = crypto.randomUUID();
  const startHooks = worktreeHookPreamble(worktreeHooks, rootRepoPath, workPath, preparedSandbox, setupAttempt);
  let startContent: string;
  if (sharedCodexStartContent) {
    startContent = sharedCodexStartContent;
  } else if (isCodexBackedCli(agentCli)) {
    // Codex spawn branch — the builder owns Codex's native approval/sandbox
    // arguments in both kernel modes. Sandbox disablement removes only our
    // Seatbelt wrapper; Codex keeps its own sandbox through the itsybitsy
    // permission profile (which also lets `git commit` write the worktree's
    // Git dirs) while inline hooks remain the tool-policy authority. The path-safety and
    // dispatcher precheck guarantees ran above (we wouldn't be here on
    // failure). PID variable + meta-field stay
    // `CLAUDE_PID` / `claude_pid` so the watchdog and other readers don't break —
    // renaming is its own follow-up.
    const { buildCodexStartContent } = await import("./codex-spawn");
    try {
      startContent = buildCodexStartContent({
        agentId: id,
        ibBinaryPath: codexIbBinaryPath!,
        agentDir,
        codexModel: modelFlagValue,
        // Map itsybitsy's 5-level scale down to codex's low/medium/high set.
        // `effort` is validated + always non-empty (default 'xhigh' → 'high').
        codexEffort: mapEffortForCodex(effort),
        cli: agentCli,
        contextWindow: agentCli === "lmstudio" ? await detectLmStudioContextWindow(modelFlagValue) : undefined,
        absPromptFile,
        absMetaJson: join(agentDir, "meta.json"),
        absExitScript,
        absAgentLog: join(agentDir, "agent.log"),
        absStderrLog: join(agentDir, "claude.stderr.log"),
        extraWritableRoots: codexExtraWritableRoots,
        gitRoots: codexProfileGitRoots,
        pathGrants: codexPathGrants,
        sandboxEnabled: resolvedSandboxConfig.enabled,
        sandboxScriptPreamble: preparedSandbox ? sandboxStartPreamble : undefined,
        worktreeHooks: startHooks,
        sandboxExecPrefix: preparedSandbox ? sandboxLaunchPrefix.trimEnd() : undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${message}`);
      await cleanupOnFailure();
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: ${message}` };
    }
  } else if (agentCli === "agy") {
    // Antigravity CLI (`agy`) spawn branch. The builder owns agy's no-prompt
    // approval arguments in both kernel modes; sandbox disablement removes only
    // our Seatbelt wrapper, while dispatcher hooks keep enforcing the generated
    // tool policy. The binary-path check, worktree files, pre-trust, and
    // dispatcher precheck all ran above (we wouldn't be here on failure). The
    // effort rule (pass --effort only for slugs without a trailing effort
    // suffix) is applied inside the builder, as is the `agy:default` sentinel
    // that omits both --model and --effort.
    // PID variable + meta-field stay CLAUDE_PID / claude_pid so the watchdog
    // and other readers keep working.
    const { buildAgyStartContent } = await import("./agy-spawn");
    startContent = buildAgyStartContent({
      agentId: id,
      ibBinaryPath: agyIbBinaryPath!,
      agentDir,
      agyModel: modelFlagValue,
      // `effort` is validated + always non-empty (default 'xhigh'); the builder
      // applies the slug-suffix rule + mapEffortForAgy down-mapping.
      effort,
      absPromptFile,
      absMetaJson: join(agentDir, "meta.json"),
      absExitScript,
      absAgentLog: join(agentDir, "agent.log"),
      absStderrLog: join(agentDir, "claude.stderr.log"),
      sandboxEnabled: resolvedSandboxConfig.enabled,
      sandboxScriptPreamble: preparedSandbox ? sandboxStartPreamble : undefined,
      worktreeHooks: startHooks,
      sandboxExecPrefix: preparedSandbox ? sandboxLaunchPrefix.trimEnd() : undefined,
    });
  } else {
    const claudeCommand = `${sandboxLaunchPrefix}claude --session-id "${sessionUuid}" ${claudeArgs} "$(cat ${qAbsPromptFile})"`;
    const claudeLaunchCommand = usesClaudePidBootstrap
      ? buildClaudePidBootstrapCommand(id, claudeCommand, trustedClaudeIbCommand!)
      : claudeCommand;
    startContent = `${runtimeNames.AGENT_LAUNCH_HEADER}
# Clear Claude Code nesting detection so agents can start their own claude process
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
# Suppress the "How is Claude doing?" feedback survey for spawned agents
export CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1

AGENT_LOG=${qStartAgentLog}
STDERR_LOG=${qStartStderrLog}
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [start.sh] $1" >> "$AGENT_LOG"; }${sandboxStartPreamble}${startHooks}

log "Starting claude --session-id ${sessionUuid} ${claudeArgs}"
log "PWD=$(pwd) which_claude=$(which claude 2>&1)"

# Ignore SIGHUP for the lifetime of this script. When spawn is triggered from
# inside another tmux pane (the ib-coordinator, another agent, or a watchdog
# spawned from one), that launcher pane's pty can deliver a SIGHUP to this fresh
# process group as it churns/redraws/closes. The old kill-on-HUP trap turned that
# stray signal into an exit-129 crash. SIG_IGN is inherited by the claude child,
# so this protects both halves. setsid (below) is the belt to this suspenders —
# it gives claude its own session so the pty SIGHUP can't reach it at all, but
# the trap stands alone on hosts where setsid is unavailable.
trap '' HUP
log "SIGHUP ignored (spawn insulated from launcher pane teardown)"

# Start Claude in background and capture PID. Stderr is redirected to a sidecar
# file so we can tail it into agent.log on exit (helps diagnose crashes / 429s).
# Launch under setsid when present so claude leads its own session, fully
# detached from the launcher's controlling terminal. setsid execs in place
# (no fork) when it is not already a process-group leader — which holds here:
# this script runs non-interactively with job control off (no \`set -m\`), so the
# backgrounded setsid stays in the script's process group rather than leading
# its own. So \$! still refers to claude and wait/kill behave identically to the
# bare launch. Fall back to a plain background launch on hosts lacking setsid
# (e.g. macOS, where setsid is absent — the inherited SIG_IGN above covers it).
: > "$STDERR_LOG"
if command -v setsid >/dev/null 2>&1; then
    SETSID=setsid
else
    SETSID=none
fi
if [[ "$SETSID" == "setsid" ]]; then
    setsid ${claudeLaunchCommand} 2> "$STDERR_LOG" &
else
    ${claudeLaunchCommand} 2> "$STDERR_LOG" &
fi
CLAUDE_PID=$!
log "Claude PID: $CLAUDE_PID (setsid=$SETSID)"
trap 'log "script received SIGTERM; sending SIGTERM to Claude PID=$CLAUDE_PID"; kill $CLAUDE_PID 2>/dev/null' TERM
trap 'log "script received SIGINT; sending SIGINT to Claude PID=$CLAUDE_PID"; kill -INT $CLAUDE_PID 2>/dev/null' INT

# Store PID in meta.json — route through "ib write-pid" which uses
# mutateAgentMeta + the meta-lock so the write does not lose a concurrent
# mutation (e.g. the watchdog setting watchdog_pid). The naive inline
# bun -e read-modify-write it replaces had a real lost-write race window
# whose symptom is benign on claude today but matters symmetrically with
# the codex side (HIGH 2 from the Phase 4 review).
META_JSON=${qStartMetaJson}
${usesClaudePidBootstrap ? `# The launch child stored this exact PID before exec, so SessionStart could not race it.` : `if [[ -f "$META_JSON" ]]; then
    ib write-pid ${shellQuote(id)} "$CLAUDE_PID" || log "write-pid failed (exit=$?); meta.json claude_pid not set"
fi`}

# Wait for Claude to complete
wait $CLAUDE_PID
EXIT_CODE=$?
SIGNAL=$(kill -l $EXIT_CODE 2>/dev/null || echo "none")
log "Claude exited: code=$EXIT_CODE signal=$SIGNAL"

# Annotate common exit codes so the cause is obvious in agent.log.
case $EXIT_CODE in
    0)   log "exit=0 → clean exit" ;;
    1)   log "exit=1 → generic claude error (check stderr tail below)" ;;
    2)   log "exit=2 → claude usage / argument error" ;;
    127) log "exit=127 → command not found ('claude' missing from PATH?)" ;;
    129) log "exit=129 → SIGHUP (tmux pane closed or controlling terminal lost)" ;;
    130) log "exit=130 → SIGINT (Ctrl-C)" ;;
    137) log "exit=137 → SIGKILL (likely OOM kill or 'kill -9'; check Console.app for 'low memory')" ;;
    139) log "exit=139 → SIGSEGV (claude segfault)" ;;
    143) log "exit=143 → SIGTERM (graceful kill, e.g. ib retire / pause)" ;;
    *)   log "exit=$EXIT_CODE → unrecognized; SIGNAL=$SIGNAL" ;;
esac

# If Claude exited non-cleanly and wrote anything to stderr, dump the tail into
# agent.log so the post-mortem doesn't depend on the (now-dying) tmux pane.
if [[ "$EXIT_CODE" -ne 0 && -s "$STDERR_LOG" ]]; then
    log "── claude stderr (last 50 lines) ──"
    tail -n 50 "$STDERR_LOG" >> "$AGENT_LOG"
    log "── end claude stderr ──"
fi

# Run exit check
${qStartExitScript}
`;
  }
  await Bun.write(startScript, repoCodexLaunchId ? bindRepoCodexLaunchScript(startContent, repoCodexLaunchId) : startContent);
  await chmod(startScript, 0o755);

  // 16. Init agent.log (already done via logAgent above)
  // 17. Ensure tmux server is running
  const startServerResult = await timed("new-agent", "tmux-start-server", () =>
    newAgentSpawnCtx.run(["tmux", "start-server"])
  );
  await logSpawn(agentDir, spawnerAgentDir, id, `tmux start-server → exit=${startServerResult.exitCode}${startServerResult.exitCode !== 0 && startServerResult.stderr ? ` stderr="${startServerResult.stderr.trim()}"` : ""}`);
  if (startServerResult.exitCode !== 0) {
    const err = startServerResult.stderr.trim();
    await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: could not start tmux server${err ? `: ${err}` : ""}`);
    await cleanupOnFailure();
    const suffix = err ? `: ${err}` : "";
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: could not start tmux server${suffix}` };
  }

  try {
    // Ownership survives agent-directory removal, including reuse of an id.
    await stopAgentWatchdog(agentDir);
  } catch (error) {
    reservation.committed = true;
    await writeAgentState(agentDir, "stopped");
    const stderr = watchdogError(error);
    await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${stderr}`);
    return { ok: false, exitCode: 1, stdout: "", stderr };
  }

  // Start tmux session — use saved layout width so it matches the dashboard pane.
  // Coordinators (system + per-repo) span middle+right and use mainWidth; regular
  // agents use the middle-pane width. The helper picks the right one.
  const absStartScript = join(agentDir, "start.sh");
  const newTmuxWidth = await getTmuxWidthForAgent(coordinatorMode);
  // Bracket-log the tmux session creation so a hang here is identifiable from
  // the agent.log alone (the "starting" line is the last entry on hang).
  await logSpawn(agentDir, spawnerAgentDir, id, `tmux new-session starting: -s ${tmuxSession} -x ${newTmuxWidth}`);
  const setupLogStart = worktreeHooks.length ? Bun.file(join(agentDir, "agent.log")).size : 0;
  const tmuxResult = await timed("new-agent", "tmux-spawn", () =>
    newAgentSpawnCtx.run([
      "tmux", "new-session", "-d",
      ...(repoCodexLaunchId ? ["-P", "-F", REPO_CODEX_PANE_FORMAT] : worktreeHooks.length ? ["-P", "-F", "#{pane_id}"] : []),
      "-x", String(newTmuxWidth), "-s", tmuxSession, "-c", workPath,
      ...(repoCodexLaunchId ? repoCodexLaunchCommand(absStartScript, repoCodexLaunchId) : [shellQuote(absStartScript)]),
    ])
  );
  await logSpawn(agentDir, spawnerAgentDir, id, `tmux new-session -s ${tmuxSession} -x ${newTmuxWidth} → exit=${tmuxResult.exitCode}${tmuxResult.exitCode !== 0 && tmuxResult.stderr ? ` stderr="${tmuxResult.stderr.trim()}"` : ""}`);
  if (tmuxResult.exitCode !== 0) {
    const err = tmuxResult.stderr.trim();
    await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: could not create tmux session '${tmuxSession}'${err ? `: ${err}` : ""}`);
    if (repoCodexLaunchId) {
      reservation.committed = await stopUnverifiedRepoCodexPane(newAgentSpawnCtx, undefined, agentDir, repoCodexLaunchId);
    } else {
      await cleanupOnFailure();
    }
    const suffix = err ? `: ${err}` : "";
    return { ok: false, exitCode: 1, stdout: "", stderr: `Error: could not create tmux session '${tmuxSession}'${suffix}` };
  }
  const setupError = await waitForWorktreeHooks(worktreeHooks, tmuxResult.stdout.trim(), newAgentSpawnCtx, agentDir, setupAttempt, setupLogStart);
  if (setupError) {
    await writeAgentState(agentDir, "stopped");
    await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${setupError}`);
    return { ok: false, exitCode: 1, stdout: "", stderr: setupError };
  }
  // The two set-option calls, the pane-died hook, and the has-session verify
  // all depend on the session existing (above), but are independent of each
  // other — run together. The pane-died hook fires on every pane termination
  // (graceful or otherwise) and acts as a backstop for the case where the
  // bash wrapper itself dies before reaching its exit-log line. On normal
  // shutdowns it produces a redundant log line next to start.sh's "Claude
  // exited" — that's expected, not a sign of trouble.
  //
  // No timestamp is included in the message — the previous log line in
  // agent.log carries one, and embedding $(date) inside tmux's run-shell
  // argument requires fragile double-escaping. tmux only expands #{...}
  // format strings inside the run-shell body; the echo'd literal goes
  // straight to sh -c. agentDir is constrained by isValidShellPath so
  // shellQuote's single-quote wrapping is safe inside tmux's double quotes.
  const paneDiedHook = `run-shell "echo '[tmux pane-died] session=#{session_name} pane_dead_status=#{pane_dead_status} pane_dead_signal=#{pane_dead_signal}' >> ${shellQuote(join(agentDir, "agent.log"))}"`;

  const repoCodexPane = repoCodexLaunchId
    ? parseRepoCodexPane(tmuxResult.stdout, tmuxSession, repoCodexLaunchId)
    : undefined;
  if (repoCodexLaunchId) {
    const launch = repoCodexPane;
    try {
      if (!launch) throw new Error("Could not identify the repo Codex coordinator pane");
      await configureRepoCodexPane(newAgentSpawnCtx.runner, launch, agentDir, paneDiedHook);
      await startRepoCodexConversation(newAgentSpawnCtx.runner, launch, agentDir, promptPrefix);
    } catch (error) {
      // Keep a failed, still-owned record for reset. Cleanup by path or
      // session name could remove a replacement installed during startup.
      reservation.committed = await stopUnverifiedRepoCodexPane(newAgentSpawnCtx, launch, agentDir, repoCodexLaunchId);
      const message = error instanceof Error ? error.message : String(error);
      if (reservation.committed) await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${message}`);
      return { ok: false, exitCode: 1, stdout: "", stderr: message };
    }
  } else {
    await logSpawn(agentDir, spawnerAgentDir, id, `tmux has-session verify starting: -t ${tmuxSession}`);
    const [, , , , verifyResult] = await Promise.all([
      newAgentSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "history-limit", "50000"]),
      newAgentSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "remain-on-exit", "on"]),
      // The dashboard sizes the session to the saved pane width.
      newAgentSpawnCtx.run(["tmux", "set-option", "-w", "-t", tmuxSessionTarget(tmuxSession), "window-size", "manual"]),
      newAgentSpawnCtx.run(["tmux", "set-hook", "-t", tmuxSessionTarget(tmuxSession), "pane-died", paneDiedHook]),
      newAgentSpawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]),
    ]);
    await logSpawn(agentDir, spawnerAgentDir, id, `tmux has-session verify → exit=${verifyResult.exitCode}`);
    if (verifyResult.exitCode !== 0) {
      const err = verifyResult.stderr.trim();
      await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: tmux session '${tmuxSession}' failed to start${err ? `: ${err}` : ""}`);
      await cleanupOnFailure();
      const suffix = err ? `: ${err}` : "";
      return { ok: false, exitCode: 1, stdout: "", stderr: `Error: tmux session '${tmuxSession}' failed to start${suffix}` };
    }
  }
  reservation.committed = true;
  try {
    await timed("new-agent", "watchdog-spawn", () =>
      startAgentWatchdog(newAgentSpawnCtx, { id, repoPath: rootRepoPath }, agentDir, newAgentDelayOverrideMs !== null),
    );
  } catch (error) {
    const stderr = await unwindWatchdogLaunch(
      newAgentSpawnCtx, agentDir, tmuxSession, repoCodexLaunchId, repoCodexPane, error,
    );
    await logSpawn(agentDir, spawnerAgentDir, id, `spawn FAILED: ${stderr}`);
    return { ok: false, exitCode: 1, stdout: "", stderr };
  }
  await logSpawn(agentDir, spawnerAgentDir, id, `spawn OK: agent ${id} running (tmux=${tmuxSession} workPath=${workPath})`);

  // 19. Output agent ID
  const stdout = id;

  // 20. Auto-accept workspace trust — in background
  // Run async without awaiting — fire and forget
  if (!repoCodexLaunchId) autoAcceptWorkspaceTrustForNewAgent(tmuxSession).catch(() => {});

  // 22. Generate prompt summary in background (fire-and-forget)
  generatePromptSummary(agentDir, rootRepoPath).catch(() => {});

  logToWatchLog(
    `[spawn] agent=${id} type=${typeName} cli=${agentCli} model=${modelFlagValue ?? "<default>"} ` +
    `tmux=${tmuxSession} repo=${rootRepoPath}`
  );

  return { ok: true, exitCode: 0, stdout, stderr: "" };
}

/**
 * Spawn a detached subprocess to generate the prompt summary.
 * Uses the same pattern as the watchdog spawn (line ~1794): `ib generate-summary`
 * runs as a standalone subcommand so it survives after the parent calls process.exit().
 *
 * In test mode, calls a test override directly so tests can verify behavior
 * without a real subprocess.
 */
async function generatePromptSummary(agentDir: string, repoPath: string): Promise<void> {
  // Test mode: call the override directly so tests can verify via mock
  if (summaryGeneratorOverride) {
    await summaryGeneratorOverride(agentDir);
    return;
  }

  // Production: route through the unsandboxed tmux server for the same
  // inheritance reason as the watchdog. This worker may read/write the child
  // agent directory, which is not necessarily granted by a manager's profile.
  await spawnHelperViaTmuxServer(
    newAgentSpawnCtx,
    repoPath,
    ["ib", "generate-summary", agentDir],
  );
}

/** Override for testing — set via setNewAgentSummaryGenerator / resetNewAgentSummaryGenerator */
let summaryGeneratorOverride: ((agentDir: string) => Promise<void>) | null = null;

/** Override the summary generator for testing. */
export function setNewAgentSummaryGenerator(fn: (agentDir: string) => Promise<void>): void {
  summaryGeneratorOverride = fn;
}

/** Reset the summary generator override. */
export function resetNewAgentSummaryGenerator(): void {
  summaryGeneratorOverride = null;
}

/**
 * Auto-accept workspace trust for newly created agents.
 * Uses the newAgent spawn runner for testability. Exported for tests.
 */
export async function autoAcceptWorkspaceTrustForNewAgent(tmuxSession: string): Promise<void> {
  const target = tmuxSessionTarget(tmuxSession);
  await driveClaudeStartupPromptAccept({
    // Visible pane only (`-S 0 -E -`, no history): a prompt already answered and
    // scrolled into scrollback must not re-classify as live and draw a repeat
    // navigation sequence.
    capture: async () => {
      const r = await newAgentSpawnCtx.run([
        "tmux", "capture-pane", "-t", target, "-p", "-J", "-S", "0", "-E", "-",
      ]);
      return r.exitCode === 0 ? r.stdout : null;
    },
    send: async (keys) => {
      await newAgentSpawnCtx.run(["tmux", "send-keys", "-t", target, ...keys]);
    },
    sleepPoll: async () => {
      const ms = newAgentDelayOverrideMs !== null ? newAgentDelayOverrideMs : 500;
      if (ms > 0) await Bun.sleep(ms);
    },
    sleepAccept: async () => {
      const ms = newAgentDelayOverrideMs !== null ? newAgentDelayOverrideMs : 4000;
      if (ms > 0) await Bun.sleep(ms);
    },
  });
}

/** Result of resolveAgentId */
export type ResolveAgentResult =
  | { resolved: string }
  | { error: string; matches: string[] };

/** Extract agent ID from a tmux session name (format: itsybitsy-<repoid>-<agentid>) */
function extractAgentIdFromTmuxSession(sessionName: string): string | null {
  return runtimeNames.agentIdFromTmuxSession(sessionName);
}

/**
 * Resolve an agent ID to a full ID. Exact match only — CLI inputs must use the
 * full agent id. Substring/partial matching is intentionally NOT supported.
 * Scans both agent directories and tmux sessions for an exact match.
 *
 * @param tmuxLister - injectable for testing; defaults to listTmuxSessions
 */
export async function resolveAgentId(
  agentsDir: string,
  partial: string,
  tmuxLister: () => Promise<string[]> = listTmuxSessions,
): Promise<ResolveAgentResult> {
  // Exact match: check directory
  const exactDir = join(agentsDir, partial);
  if (await Bun.file(join(exactDir, "meta.json")).exists().catch(() => false)) {
    return { resolved: partial };
  }

  // Exact match: check tmux sessions for itsybitsy-*-<partial>
  const sessions = await tmuxLister();
  for (const session of sessions) {
    const agentId = extractAgentIdFromTmuxSession(session);
    if (agentId === partial) {
      return { resolved: partial };
    }
  }

  return { error: "No matching agent found", matches: [] };
}

/** Pluggable spawn runner for diff/status — defaults to Bun.spawn, overridable for tests */
/** Spawn context for diff/status operations */
export const diffStatusSpawnCtx = new SpawnContext();

/** Override the diff/status spawn runner (for testing) */
export function setDiffStatusSpawnRunner(runner: SpawnFn): void {
  diffStatusSpawnCtx.set(runner);
}

/** Reset the diff/status spawn runner */
export function resetDiffStatusSpawnRunner(): void {
  diffStatusSpawnCtx.reset();
}

/**
 * Runs one git command of `diffAgent` or `statusAgent` and returns its
 * trimmed output and exit code. A paired machine's read passes a bounded one
 * (agent-reads.ts); everything else uses {@link runDiffStatusGit}.
 */
export type DiffStatusRunner = (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

/** The default runner: the whole output of each command, through {@link diffStatusSpawnCtx}. */
const runDiffStatusGit: DiffStatusRunner = cmd => diffStatusSpawnCtx.run(cmd);

/**
 * Whether the agent's worktree is there: a directory at its path. One stat,
 * never a listing, so a worktree with a huge top level costs nothing here (a
 * paired machine's read runs this too, SPEC §20.4 "Agent right-pane reads").
 */
async function hasWorktreeDir(worktreePath: string): Promise<boolean> {
  return (await stat(worktreePath).catch(() => null))?.isDirectory() ?? false;
}

/**
 * The options a paired machine's DIFF and STATUS reads put right after
 * `diff` in each `git diff`: git's own patch, with no external diff program
 * (`diff.external`, `GIT_EXTERNAL_DIFF`, a `diff.<driver>.command`) and no
 * textconv filter, so a peer's request never runs a program the host's git
 * config names (SPEC §20.4 "Agent right-pane reads").
 */
export const BUILTIN_DIFF_OPTIONS: readonly string[] = ["--no-ext-diff", "--no-textconv"];

/** What `diffAgent` and `statusAgent` take besides the agent. */
export interface DiffStatusOptions {
  /** Runs each git command: {@link runDiffStatusGit} when unset. */
  run?: DiffStatusRunner;
  /** Every `git diff` gets {@link BUILTIN_DIFF_OPTIONS}: a paired machine's read sets it. */
  builtinDiff?: boolean;
}

/** `git diff` in `worktreePath` with `args`, after {@link BUILTIN_DIFF_OPTIONS} when `opts` asks for them. */
function gitDiffCmd(worktreePath: string, opts: DiffStatusOptions | undefined, ...args: string[]): string[] {
  return ["git", "-C", worktreePath, "diff", ...(opts?.builtinDiff ? BUILTIN_DIFF_OPTIONS : []), ...args];
}

/** Compare the agent's committed branch tip with its merge base with its review base. */
export async function diffAgent(agent: Agent, opts?: DiffStatusOptions & { stat?: boolean }): Promise<IbCommandResult> {
  const run = opts?.run ?? runDiffStatusGit;
  const worktreePath = runtimeNames.agentWorktree(agent.repoPath, agent.id);
  if (!(await hasWorktreeDir(worktreePath))) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' has no worktree` };
  }

  const base = await agentReviewBase(agent, run, true);
  if ("error" in base) return { ok: false, exitCode: 1, stdout: "", stderr: base.error };
  const agentBranch = `refs/heads/agent/${agent.id}`;

  const mergeBase = await run(["git", "-C", worktreePath, "merge-base", base.ref, agentBranch]);
  if (mergeBase.exitCode !== 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to find merge-base between ${base.label} and ${agentBranch}: ${mergeBase.stderr}` };
  }

  const diffCmd = opts?.stat
    ? gitDiffCmd(worktreePath, opts, "--stat", `${mergeBase.stdout}..${agentBranch}`)
    : gitDiffCmd(worktreePath, opts, `${mergeBase.stdout}..${agentBranch}`);
  const diff = await run(diffCmd);
  return { ok: diff.exitCode === 0, exitCode: diff.exitCode, stdout: diff.stdout, stderr: diff.stderr };
}

/**
 * Diff the current working directory's branch against its merge-base.
 * Used when `ib diff` is run without an agent ID and outside an agent worktree.
 * Finds the merge-base of HEAD vs the repo's merge base branch when one is set (src/merge-base.ts),
 * else vs the default branch (origin's HEAD, else main), and diffs against it.
 */
export async function diffCwd(opts?: { stat?: boolean }): Promise<IbCommandResult> {
  const cwd = process.cwd();

  // The setting wins over origin's default branch: this checkout's own when it
  // is registered, else, in a linked worktree, its main checkout's.
  const topLevel = await diffStatusSpawnCtx.run(["git", "-C", cwd, "rev-parse", "--show-toplevel"]);
  let baseBranch = topLevel.exitCode === 0 && topLevel.stdout ? await configuredMergeBase(topLevel.stdout) : null;
  if (baseBranch === null) {
    const mainCheckout = await resolveGitRoot(cwd);
    if (mainCheckout !== null) baseBranch = await configuredMergeBase(mainCheckout);
  }
  if (baseBranch === null) {
    const symbolicRef = await diffStatusSpawnCtx.run(["git", "-C", cwd, "symbolic-ref", "refs/remotes/origin/HEAD"]);
    baseBranch = (symbolicRef.exitCode === 0 && symbolicRef.stdout.replace("refs/remotes/origin/", "")) || DEFAULT_MERGE_BASE;
  }

  // Get the current branch
  const headRef = await diffStatusSpawnCtx.run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (headRef.exitCode !== 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to determine current branch: ${headRef.stderr}` };
  }
  const currentBranch = headRef.stdout;

  // Find merge-base
  const mergeBase = await diffStatusSpawnCtx.run(["git", "-C", cwd, "merge-base", `refs/heads/${baseBranch}`, currentBranch]);
  if (mergeBase.exitCode !== 0) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to find merge-base between ${baseBranch} and ${currentBranch}: ${mergeBase.stderr}` };
  }

  const diffCmd = opts?.stat
    ? ["git", "-C", cwd, "diff", "--stat", `${mergeBase.stdout}..HEAD`]
    : ["git", "-C", cwd, "diff", `${mergeBase.stdout}..HEAD`];
  const diff = await diffStatusSpawnCtx.run(diffCmd);
  return { ok: diff.exitCode === 0, exitCode: diff.exitCode, stdout: diff.stdout, stderr: diff.stderr };
}

/**
 * Native status implementation — replaces `ib status <id>`.
 * Shows header, commits vs parent branch, uncommitted changes, and file change summary.
 */
export async function statusAgent(agent: Agent, opts?: DiffStatusOptions): Promise<IbCommandResult> {
  const run = opts?.run ?? runDiffStatusGit;
  const worktreePath = runtimeNames.agentWorktree(agent.repoPath, agent.id);
  if (!(await hasWorktreeDir(worktreePath))) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' has no worktree` };
  }

  const agentBranch = `agent/${agent.id}`;
  const base = await agentReviewBase(agent, run);
  const parts: string[] = [];

  // Header
  parts.push(`Agent: ${agent.id}`);
  parts.push(`Branch: ${agentBranch}`);
  parts.push(`Worktree: ${worktreePath}`);
  parts.push("");

  // Get merge-base
  const mb = "ref" in base ? await run(["git", "-C", worktreePath, "merge-base", base.ref, agentBranch]) : null;
  // A merge base branch the user set is never passed over in silence (SPEC §3.8).
  if (mb?.exitCode && "label" in base && !agent.meta.manager && await configuredMergeBase(agent.repoPath) !== null) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to find merge-base between ${base.label} and ${agentBranch}: ${mb.stderr}` };
  }
  if (mb?.exitCode === 0 && mb.stdout && "label" in base) {
    // Commits
    const log = await run(["git", "-C", worktreePath, "log", "--oneline", `${mb.stdout}..${agentBranch}`]);
    const commitLines = log.stdout ? log.stdout.split("\n") : [];
    const commitCount = commitLines.length;
    if (commitCount > 0) {
      parts.push(`═══ Commits (${commitCount}) vs ${base.label} ═══`);
      const formatted = await run(["git", "-C", worktreePath, "log", "--format=  %h %s", `${mb.stdout}..${agentBranch}`]);
      if (formatted.stdout) parts.push(formatted.stdout);
      parts.push("");
    } else {
      parts.push(`═══ No commits vs ${base.label} ═══`);
      parts.push("");
    }
  }

  // Uncommitted changes
  const porcelain = await run(["git", "-C", worktreePath, "status", "--porcelain"]);
  if (porcelain.stdout) {
    parts.push("═══ Uncommitted Changes ═══");
    const short = await run(["git", "-C", worktreePath, "status", "--short"]);
    if (short.stdout) parts.push(short.stdout);
    parts.push("");
  }

  // File change summary
  if (mb?.exitCode === 0 && mb.stdout) {
    const stat = await run(gitDiffCmd(worktreePath, opts, "--stat", `${mb.stdout}..${agentBranch}`));
    if (stat.stdout) {
      const statLines = stat.stdout.split("\n");
      const summaryLine = statLines[statLines.length - 1]?.trim() ?? "";
      if (summaryLine && !summaryLine.includes("0 files changed")) {
        parts.push("═══ Files Changed ═══");
        parts.push(`  ${summaryLine}`);

        // Per-file details: numstat for line counts, name-status for status labels
        // Use a single combined call isn't possible, so run both with consistent filters
        const numstatResult = await run(gitDiffCmd(worktreePath, opts, "--numstat", "-M", `${mb.stdout}..${agentBranch}`));
        const fileStats = new Map<string, { added: string; deleted: string }>();
        if (numstatResult.stdout) {
          for (const line of numstatResult.stdout.split("\n")) {
            if (!line.trim()) continue;
            // numstat format: <added>\t<deleted>\t<file>
            // For renames with -M: <added>\t<deleted>\t<old>{...=> ...}<new>
            const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
            if (match) {
              let filename = match[3]!;
              // Handle rename format: old/path/{old.ts => new.ts} or {old.ts => new.ts}
              const renameMatch = filename.match(/^(.*?)\{.+ => (.+?)\}(.*)$/);
              if (renameMatch) {
                filename = renameMatch[1]! + renameMatch[2]! + renameMatch[3]!;
              }
              fileStats.set(filename, { added: match[1]!, deleted: match[2]! });
            }
          }
        }

        const nameStatusResult = await run(gitDiffCmd(worktreePath, opts, "--name-status", "-M", `${mb.stdout}..${agentBranch}`));
        const statusLabels = new Map<string, string>();
        if (nameStatusResult.stdout) {
          for (const line of nameStatusResult.stdout.split("\n")) {
            if (!line.trim()) continue;
            // name-status format: <code>[score]\t<file> or <code>[score]\t<old>\t<new>
            const renameMatch = line.match(/^[RC]\d*\t.+?\t(.+)$/);
            if (renameMatch) {
              statusLabels.set(renameMatch[1]!, line[0] === "R" ? "renamed" : "copied");
              continue;
            }
            const match = line.match(/^([ADMT])\d*\t(.+)$/);
            if (match) {
              const code = match[1]!;
              const label = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
              statusLabels.set(match[2]!, label);
            }
          }
        }

        if (fileStats.size > 0) {
          parts.push("");
          const files = [...fileStats.keys()].sort();
          const maxFileLen = Math.max(...files.map(f => f.length));
          for (const file of files) {
            const nums = fileStats.get(file)!;
            const label = statusLabels.get(file) ?? "modified";
            const added = nums.added !== "-" && nums.added !== "0" ? `+${nums.added}` : "";
            const deleted = nums.deleted !== "-" && nums.deleted !== "0" ? `-${nums.deleted}` : "";
            const counts = [added, deleted].filter(Boolean).join("/");
            const paddedFile = counts ? file.padEnd(maxFileLen) : file;
            parts.push(`  ${label.padEnd(8)} ${paddedFile}${counts ? ` (${counts})` : ""}`);
          }
        }
      }
    }
  }

  return { ok: true, exitCode: 0, stdout: parts.join("\n"), stderr: "" };
}

/**
 * Native pause implementation — replaces `ib pause <id>`.
 *
 * Sequence (mirrors cmd_pause in ib bash):
 * 1. Verify agent directory exists
 * 2. Kill the CLI process and confirm tmux session teardown
 * 3. Persist stopped state, then invalidate and stop the watchdog
 * Does NOT archive, remove worktree, or delete directory.
 */
export async function pauseAgent(agent: Agent): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);

  // Check if agent directory exists
  const dirExists = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);
  if (!dirExists) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' not found` };
  }

  // Check if agent is already stopped (mirrors bash cmd_pause validation)
  if (agent.state === "stopped") {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agent.id}' is already stopped` };
  }

  await using handoff = await acquireWatchdogHandoff(agentDir);
  if (!handoff) return watchdogHandoffBusy(agent.id);
  return await pauseAgentWithHandoff(agent);
}

/** Caller holds the sibling watchdog handoff lock through shutdown. */
async function pauseAgentWithHandoff(agent: Agent): Promise<IbCommandResult> {
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const tmuxSession = agent.meta.tmux_session;
  const delivery = await acquireOutboxLock(agentOutboxDir(agent), { create: true, steal: true });
  if (!delivery) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Message delivery for '${agent.id}' is busy — try again` };
  }
  try {
    await logAgent(agentDir, `Pausing agent (state=${agent.state}, pid=${agent.meta.claude_pid ?? "none"}, tmux=${tmuxSession ?? "none"})`);
    const killed = await killAgentProcess(
      tmuxSession,
      { claude_pid: agent.meta.claude_pid },
      { agentId: agent.id, repoName: agent.repoName },
    );
    await logAgent(agentDir, killed ? "Terminated Claude process" : "Claude process not running");

    // Keep the existing watchdog if tmux teardown fails and the pane survives.
    if (tmuxSession) {
      const failure = await stopExactTmuxSession(killPauseSpawnCtx, tmuxSession);
      if (failure) {
        await logAgent(agentDir, `[pause] ${failure}`);
        return { ok: false, exitCode: 1, stdout: "", stderr: failure };
      }
      await logAgent(agentDir, "Killed tmux session or confirmed it was gone");
    } else {
      await logAgent(agentDir, "No tmux session configured");
    }

    // An in-flight delivery writes running after submitting Enter. Finish it
    // before teardown and prevent a new delivery from racing the stopped write.
    await writeAgentState(agentDir, "stopped");
  } finally {
    // The watchdog may be waiting to acquire this lock. Release it before
    // waiting for the watchdog to shut down.
    await releaseOutboxLock(delivery);
  }
  try {
    await stopAgentWatchdog(agentDir);
  } catch (error) {
    const stderr = watchdogError(error);
    await logAgent(agentDir, `[pause] ${stderr}`);
    return { ok: false, exitCode: 1, stdout: "", stderr };
  }

  // Log the pause
  await logAgent(agentDir, "Agent paused");

  logToWatchLog(
    `[pause] agent=${agent.repoName ? `${agent.repoName}/` : ""}${agent.id} ` +
    `tmux=${tmuxSession || "<none>"} pid=${agent.meta.claude_pid || "<none>"}`
  );

  return {
    ok: true,
    exitCode: 0,
    stdout: `Agent paused. Use 'ib resume ${agent.id}' to continue.`,
    stderr: "",
  };
}

/**
 * Injection context for the macOS `say` invocation in askQuestion(). Tests
 * swap this out to capture the args without actually spawning a process.
 * The runner is fire-and-forget — it must not throw and must not block.
 */
export type SayRunner = (cmd: string[]) => void;

function defaultSayRunner(cmd: string[]): void {
  try {
    const proc = Bun.spawn(cmd, {
      stdio: ["ignore", "ignore", "ignore"],
    });
    proc.unref();
  } catch { /* swallow: notification is best-effort */ }
}

export const sayCtx = new InjectionContext<SayRunner>(defaultSayRunner);

export function setSayRunner(runner: SayRunner): void {
  sayCtx.set(runner);
}

export function resetSayRunner(): void {
  sayCtx.reset();
}

export interface TelegramSendOptions {
  /**
   * `false` queues the message and returns without the up-to-3s poll for the
   * outbox result. For a caller whose process must not stay alive for it (the
   * session-start hook: Claude Code waits for the hook process to exit).
   */
  awaitResult?: boolean;
}

/**
 * Injection context for the Telegram send call in askQuestion(). Tests
 * swap this out to observe the message text without going through the outbox.
 */
export type TelegramSendFn = (text: string, opts?: TelegramSendOptions) => Promise<{ ok: boolean; message: string }>;

export const askQuestionTelegramCtx = new InjectionContext<TelegramSendFn>(
  (text: string, opts?: TelegramSendOptions) => telegramSend(text, opts)
);

export function setAskQuestionTelegramRunner(runner: TelegramSendFn): void {
  askQuestionTelegramCtx.set(runner);
}

export function resetAskQuestionTelegramRunner(): void {
  askQuestionTelegramCtx.reset();
}

export interface AskQuestionOptions {
  /**
   * The harness raises the question on the agent's behalf (the session-start
   * hook does this when the instructions are over the hook context cap). The
   * question is ABOUT the agent, not from it, so the top-level check is
   * skipped, and the same text is recorded only once per agent — the hook
   * fires again on resume, `/clear` and after each compaction.
   */
  fromHarness?: boolean;
}

/**
 * The top-level rule of `ib ask`: only an agent with no manager (or whose
 * manager is gone) may ask the user. Returns the refusal, or null when the
 * agent may ask. Also called by the sandboxed client (ask-broker.ts), so a
 * sub-agent gets this hint without a round trip to its watchdog.
 */
export async function askTopLevelRefusal(agentsDir: string, meta: Record<string, unknown>): Promise<IbCommandResult | null> {
  const managerId = meta.manager as string | undefined;
  if (!managerId) return null;
  // Check if the manager's directory still exists (non-archived)
  const managerMetaFile = Bun.file(join(agentsDir, managerId, "meta.json"));
  if (await managerMetaFile.exists()) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr: `Agent has a manager (${managerId}). Use 'ib send ${managerId} "message"' to communicate with your manager.`,
    };
  }
  // Manager dir doesn't exist → merged/killed/archived, allow asking
  return null;
}

/**
 * Native ask implementation — replaces `ib ask "question"`.
 * Top-level agents (no manager, or manager merged/killed) can ask the user a question.
 */
export async function askQuestion(repoPath: string, agentId: string, question: string, opts: AskQuestionOptions = {}): Promise<IbCommandResult> {
  // Verify agent exists
  const agentsDir = runtimeNames.agentsDir(repoPath);
  const agentDir = join(agentsDir, agentId);
  const metaPath = join(agentDir, "meta.json");

  let meta: Record<string, unknown>;
  try {
    const file = Bun.file(metaPath);
    if (!(await file.exists())) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `Agent '${agentId}' not found` };
    }
    meta = await file.json();
  } catch {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Failed to read agent metadata` };
  }

  // Top-level check: only agents with no manager (or whose manager is gone) may ask
  if (!opts.fromHarness) {
    const refusal = await askTopLevelRefusal(agentsDir, meta);
    if (refusal) return refusal;
  }

  // Config check: allowAgentQuestions must be true
  const config = await readConfig();
  const allowQuestions = config.allowAgentQuestions?.value as boolean | undefined;
  if (allowQuestions === false) {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Agent questions are disabled (allowAgentQuestions=false)" };
  }

  // Read or initialize user-questions.json
  const questionsPath = runtimeNames.userQuestionsFile(repoPath);
  let data: { questions: any[] } = { questions: [] };
  try {
    const file = Bun.file(questionsPath);
    if (await file.exists()) {
      const parsed = await file.json();
      if (parsed && Array.isArray(parsed.questions)) {
        data = parsed;
      }
    }
  } catch { /* start fresh */ }

  // Clean up stale questions (agents whose directories no longer exist)
  try {
    const agentEntries = await readdir(agentsDir, { withFileTypes: true });
    const activeIds = new Set(agentEntries.filter(e => e.isDirectory()).map(e => e.name));
    data.questions = data.questions.filter((q: any) => activeIds.has(q.agent));
  } catch { /* ignore readdir failure */ }

  if (opts.fromHarness && data.questions.some((q: any) => q.agent === agentId && q.question === question)) {
    return { ok: true, exitCode: 0, stdout: "Question already recorded", stderr: "" };
  }

  // Generate question ID: q-<unix-epoch>-<6-char-hash>
  const epoch = Math.floor(Date.now() / 1000);
  const hashInput = `${agentId}-${question}\n`;
  const hasher = new Bun.CryptoHasher("md5");
  hasher.update(hashInput);
  const hashHex = hasher.digest("hex");
  const questionId = `q-${epoch}-${hashHex.slice(0, 6)}`;

  // Append question
  data.questions.push({
    id: questionId,
    agent: agentId,
    question,
    timestamp: new Date().toISOString(),
    status: "pending",
  });

  await mkdir(runtimeNames.runtimeDir(repoPath), { recursive: true });
  await Bun.write(questionsPath, JSON.stringify(data, null, 2) + "\n");

  // Log to agent's log
  await logAgent(agentDir, `Asked question: ${question} (${questionId})`);

  // Fire-and-forget notifications. Both branches swallow all errors — the
  // question has already been submitted at this point, so a failed
  // notification must never affect the return value or timing.
  try {
    const metaName = typeof meta.name === "string" && meta.name.length > 0 ? meta.name : agentId;
    const repoName = basename(repoPath);

    // 1. macOS `say` — gated by config.
    const sayEnabled = config["notifications.sayOnQuestion"]?.value as boolean | undefined;
    if (sayEnabled !== false && process.platform === "darwin") {
      const line = `Agent ${metaName} in ${repoName} has a question`;
      try {
        sayCtx.fn(["/usr/bin/say", line]);
      } catch { /* swallow: notification is best-effort */ }
    }

    // 2. Telegram — always attempted; harmlessly queues if `ib watch` isn't running.
    const tgMsg = `Agent ${metaName} in ${repoName} has a question:\n${question}`;
    try {
      const sent = opts.fromHarness
        ? askQuestionTelegramCtx.fn(tgMsg, { awaitResult: false })
        : askQuestionTelegramCtx.fn(tgMsg);
      void sent.catch(() => { /* swallow */ });
    } catch { /* swallow synchronous throws */ }
  } catch { /* defensive: never let notification setup affect the return */ }

  return { ok: true, exitCode: 0, stdout: `Question submitted (${questionId})`, stderr: "" };
}

/**
 * Native acknowledge implementation — replaces `ib acknowledge <questionId>`.
 * Reads user-questions.json, marks the question as acknowledged, writes back.
 */
export async function acknowledgeQuestion(repoPath: string, questionId: string): Promise<IbCommandResult> {
  const questionsPath = runtimeNames.userQuestionsFile(repoPath);

  let data: { questions: any[] };
  try {
    const file = Bun.file(questionsPath);
    if (!(await file.exists())) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "No questions file found" };
    }
    data = await file.json();
    if (!data || !Array.isArray(data.questions)) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "Malformed questions file" };
    }
  } catch {
    return { ok: false, exitCode: 1, stdout: "", stderr: "Failed to read questions file" };
  }

  const question = data.questions.find((q: any) => q.id === questionId);
  if (!question) {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Question '${questionId}' not found` };
  }

  question.acknowledged_at = new Date().toISOString();
  question.status = "acknowledged";

  await Bun.write(questionsPath, JSON.stringify(data, null, 2) + "\n");

  return { ok: true, exitCode: 0, stdout: `Question acknowledged. Use 'ib send ${question.agent} "answer"' to respond.`, stderr: "" };
}

// ── Settings JSON helpers for hooks management ─────────────────────────────

/** Default global settings path: ~/.claude/settings.json */
function defaultSettingsPath(): string {
  return join(userHome(), ".claude", "settings.json");
}

/** Read and parse settings JSON, returning {} on missing/invalid */
async function readSettingsJson(settingsPath?: string): Promise<Record<string, unknown>> {
  const p = settingsPath ?? defaultSettingsPath();
  try {
    const file = Bun.file(p);
    if (await file.exists()) {
      return await file.json();
    }
  } catch { /* ignore */ }
  return {};
}

/** Write settings JSON back to the given path (or global default) */
async function writeSettingsJson(settings: Record<string, unknown>, settingsPath?: string): Promise<void> {
  const p = settingsPath ?? defaultSettingsPath();
  await mkdir(dirname(p), { recursive: true });
  await Bun.write(p, JSON.stringify(settings, null, 2) + "\n");
}

/** Check if a hook array contains an entry whose command includes the given substring */
function hookArrayHasCommand(hookArray: unknown, substring: string): boolean {
  if (!Array.isArray(hookArray)) return false;
  for (const entry of hookArray) {
    const hooks = (entry as Record<string, unknown>)?.hooks;
    if (!Array.isArray(hooks)) continue;
    for (const h of hooks) {
      const cmd = (h as Record<string, unknown>)?.command;
      if (typeof cmd === "string" && cmd.includes(substring)) return true;
    }
  }
  return false;
}

/** Filter a hook array to remove entries whose command contains any of the given substrings */
function filterHookArray(hookArray: unknown, substrings: string[]): unknown[] {
  if (!Array.isArray(hookArray)) return [];
  return hookArray.filter((entry: unknown) => {
    const hooks = (entry as Record<string, unknown>)?.hooks;
    if (!Array.isArray(hooks)) return true;
    // Keep entry only if NONE of its hooks match any substring
    return hooks.every((h: unknown) => {
      const cmd = (h as Record<string, unknown>)?.command;
      if (typeof cmd !== "string") return true;
      return !substrings.some((sub) => cmd.includes(sub));
    });
  });
}

/** Remove empty hook arrays and empty hooks object from settings */
function cleanupHooksObject(settings: Record<string, unknown>): void {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  if (!hooks) return;
  for (const key of Object.keys(hooks)) {
    if (Array.isArray(hooks[key]) && (hooks[key] as unknown[]).length === 0) {
      delete hooks[key];
    }
  }
  if (Object.keys(hooks).length === 0) {
    delete settings.hooks;
  }
}

// ── Hook detection predicates ───────────────────────────────────────────────

/** Check for main-path PreToolUse hook */
function hasMainPathHook(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  return hookArrayHasCommand(hooks?.PreToolUse, "ib hooks main-path");
}

/** Check for status injection hooks (UserPromptSubmit + PostToolUse, both must be present) */
function hasStatusHooks(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  if (!hooks) return false;
  return (
    hookArrayHasCommand(hooks.UserPromptSubmit, "ib hooks inject-status") &&
    hookArrayHasCommand(hooks.PostToolUse, "ib hooks inject-status")
  );
}

/** Check for session-start hook */
function hasSessionStartHook(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  return hookArrayHasCommand(hooks?.SessionStart, "ib hooks session-start");
}

/** Check for intercept-task hook */
function hasInterceptHook(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  return hookArrayHasCommand(hooks?.PreToolUse, "ib hooks intercept-task");
}

// ── Exported hooks management functions ─────────────────────────────────────

/** Returns "installed", "partial", or "not-installed" for safety hooks */
export async function hooksStatus(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const settings = await readSettingsJson(settingsPath);
  const hasMain = hasMainPathHook(settings);
  const hasStatus = hasStatusHooks(settings);
  const hasSession = hasSessionStartHook(settings);

  let status: string;
  if (hasMain && hasStatus && hasSession) {
    status = "installed";
  } else if (hasMain || hasStatus || hasSession) {
    status = "partial";
  } else {
    status = "not-installed";
  }
  return { ok: true, exitCode: 0, stdout: status, stderr: "" };
}

/** Returns "installed" or "not-installed" for the intercept hook */
export async function interceptHooksStatus(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const settings = await readSettingsJson(settingsPath);
  const status = hasInterceptHook(settings) ? "installed" : "not-installed";
  return { ok: true, exitCode: 0, stdout: status, stderr: "" };
}

/**
 * Install all safety hooks (path isolation + status injection + session-start). Idempotent.
 *
 * NOTE: Intentional divergence from bash `ib` — bash writes hooks to
 * `.claude/settings.local.json` (project-local), while this implementation
 * writes to `~/.claude/settings.json` (global). This was a deliberate change
 * in Phase 26c so itsybitsy's safety hooks apply to ALL Claude sessions,
 * not just ones launched from the itsybitsy project directory.
 */
export async function installSafetyHooks(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const settings = await readSettingsJson(settingsPath);
  const hooks = ((settings.hooks as Record<string, unknown>) ?? {}) as Record<string, unknown>;
  settings.hooks = hooks;

  let installed = false;

  // Add main-path hook if not present
  if (!hasMainPathHook(settings)) {
    if (!Array.isArray(hooks.PreToolUse)) hooks.PreToolUse = [];
    (hooks.PreToolUse as unknown[]).push({
      matcher: "Bash",
      hooks: [{ type: "command", command: "ib hooks main-path" }],
    });
    installed = true;
  }

  // Add status hooks if not present
  if (!hasStatusHooks(settings)) {
    if (!Array.isArray(hooks.UserPromptSubmit)) hooks.UserPromptSubmit = [];
    if (!Array.isArray(hooks.PostToolUse)) hooks.PostToolUse = [];
    (hooks.UserPromptSubmit as unknown[]).push({
      hooks: [{ type: "command", command: "ib hooks inject-status --full --visible" }],
    });
    (hooks.PostToolUse as unknown[]).push({
      matcher: "Bash|Task",
      hooks: [{ type: "command", command: "ib hooks inject-status --if-changed --visible" }],
    });
    installed = true;
  }

  // Add session-start hook if not present
  if (!hasSessionStartHook(settings)) {
    if (!Array.isArray(hooks.SessionStart)) hooks.SessionStart = [];
    (hooks.SessionStart as unknown[]).push({
      hooks: [{ type: "command", command: "ib hooks session-start" }],
    });
    installed = true;
  }

  if (!installed) {
    return { ok: true, exitCode: 0, stdout: "Hooks already installed", stderr: "" };
  }

  await writeSettingsJson(settings, settingsPath);
  return { ok: true, exitCode: 0, stdout: "Hooks installed to ~/.claude/settings.json", stderr: "" };
}

/** Uninstall all safety hooks (removes entries matching hook substrings regardless of prefix). Idempotent. */
export async function uninstallSafetyHooks(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const resolvedPath = settingsPath ?? defaultSettingsPath();
  const file = Bun.file(resolvedPath);
  if (!(await file.exists().catch(() => false))) {
    return { ok: true, exitCode: 0, stdout: "No settings file found, nothing to uninstall", stderr: "" };
  }

  let settings: Record<string, unknown>;
  try {
    settings = await file.json();
  } catch {
    return { ok: true, exitCode: 0, stdout: "No settings file found, nothing to uninstall", stderr: "" };
  }

  const hooks = settings.hooks as Record<string, unknown> | undefined;
  if (hooks) {
    // Remove main-path from PreToolUse
    if (hooks.PreToolUse) {
      hooks.PreToolUse = filterHookArray(hooks.PreToolUse, ["hooks main-path"]);
    }
    // Remove inject-status from UserPromptSubmit and PostToolUse
    if (hooks.UserPromptSubmit) {
      hooks.UserPromptSubmit = filterHookArray(hooks.UserPromptSubmit, ["hooks inject-status"]);
    }
    if (hooks.PostToolUse) {
      hooks.PostToolUse = filterHookArray(hooks.PostToolUse, ["hooks inject-status"]);
    }
    // Remove session-start from SessionStart
    if (hooks.SessionStart) {
      hooks.SessionStart = filterHookArray(hooks.SessionStart, ["hooks session-start"]);
    }
    cleanupHooksObject(settings);
  }

  // Delete file if settings is now empty, otherwise write back
  if (Object.keys(settings).length === 0) {
    await rm(resolvedPath).catch(() => {});
    return { ok: true, exitCode: 0, stdout: "Hooks uninstalled, removed empty settings file", stderr: "" };
  }

  await writeSettingsJson(settings, settingsPath);
  return { ok: true, exitCode: 0, stdout: "Hooks uninstalled from ~/.claude/settings.json", stderr: "" };
}

/** Install task interception hook. Idempotent. */
export async function installInterceptHook(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const settings = await readSettingsJson(settingsPath);

  if (hasInterceptHook(settings)) {
    return { ok: true, exitCode: 0, stdout: "Task interception hook already installed", stderr: "" };
  }

  const hooks = ((settings.hooks as Record<string, unknown>) ?? {}) as Record<string, unknown>;
  settings.hooks = hooks;
  if (!Array.isArray(hooks.PreToolUse)) hooks.PreToolUse = [];
  // Includes `Bash` so the busy-wait detector (checkBusyWaitBash) fires for
  // any session this global install covers — without it, a manager/worker
  // spinning on `sleep` would never route through the hook. The hook returns
  // "skip" for ordinary Bash, so this only adds a hook spawn per Bash call.
  (hooks.PreToolUse as unknown[]).push({
    matcher: COORDINATOR_INTERCEPT_MATCHER,
    hooks: [{ type: "command", command: "ib hooks intercept-task" }],
  });

  await writeSettingsJson(settings, settingsPath);
  return { ok: true, exitCode: 0, stdout: "Task interception hook installed to ~/.claude/settings.json", stderr: "" };
}

/** Uninstall task interception hook. Idempotent. */
export async function uninstallInterceptHook(_repoPath: string, settingsPath?: string): Promise<IbCommandResult> {
  const resolvedPath = settingsPath ?? defaultSettingsPath();
  const file = Bun.file(resolvedPath);
  if (!(await file.exists().catch(() => false))) {
    return { ok: true, exitCode: 0, stdout: "No settings file found, nothing to uninstall", stderr: "" };
  }

  let settings: Record<string, unknown>;
  try {
    settings = await file.json();
  } catch {
    return { ok: true, exitCode: 0, stdout: "No settings file found, nothing to uninstall", stderr: "" };
  }

  const hooks = settings.hooks as Record<string, unknown> | undefined;
  if (hooks && hooks.PreToolUse) {
    hooks.PreToolUse = filterHookArray(hooks.PreToolUse, ["hooks intercept-task"]);
    cleanupHooksObject(settings);
  }

  if (Object.keys(settings).length === 0) {
    await rm(resolvedPath).catch(() => {});
    return { ok: true, exitCode: 0, stdout: "Task interception hook uninstalled, removed empty settings file", stderr: "" };
  }

  await writeSettingsJson(settings, settingsPath);
  return { ok: true, exitCode: 0, stdout: "Task interception hook uninstalled from ~/.claude/settings.json", stderr: "" };
}

/**
 * How long `ib tgsend` / `ib tgreact` / `ib tgsendfile` wait for `ib watch`'s
 * result before reporting `queued:`. 3s rather than the old 1s: the outbox
 * picks a drop up within ~0.5s (fs.watch, or its safety rescan), a normal
 * round trip takes a few hundred ms (a little more now that every outbound
 * call opens a fresh connection), and a fast transient failure (a refused
 * connection, a 502) is retried inline about 1s later. 3s covers all three, so
 * those cases print `ok (message_id N)` instead of `queued:`. A request that
 * HANGS cannot finish in 3s: it times out only after `sendMessageMs` (15s).
 * That was the `errno:23` in watch.log 2026-11-20 — a timeout on a pooled
 * keep-alive socket that died while idle, not a fast socket error; fresh
 * connections per outbound call remove that cause. Every `queued:` outcome
 * pays the full window, so it stays short. Tests shorten it.
 */
export const TELEGRAM_RESULT_WAIT_MS = 3_000;
export const telegramResultWaitCtx = new InjectionContext<number>(TELEGRAM_RESULT_WAIT_MS);

/** Poll cadence for the result file. Keeps the small-message happy path fast
 *  (one round trip is typically <100ms) without spinning. */
const TELEGRAM_RESULT_POLL_MS = 100;

/**
 * Drop one item into the `ib watch` Telegram outbox and wait for its result.
 * Shared by `ib tgsend`, `ib tgreact` and `ib tgsendfile`; `ext` picks the item
 * kind (`.txt`, `.react.json`, `.file.json`).
 *
 * Three outcomes:
 *   - a final result arrives in the wait window: returned as is (`ok (...)`,
 *     or `ok:false` with the API description for a permanent failure).
 *   - the outbox wrote only an interim `{queued:true}` result (the item failed
 *     transiently and is being retried): its `queued: ...` message is returned
 *     with ok:true. We keep polling past it, since the retry may still land
 *     inside the window.
 *   - nothing arrived: ok:true with a `queued: ...` message built from the
 *     Telegram status file (see {@link describeQueuedTelegramItem}).
 *
 * A queued item stays on disk and `ib watch` sends it automatically, so every
 * queued outcome exits 0.
 */
async function dropInTelegramOutbox(
  ext: ".txt" | ".react.json" | ".file.json",
  content: string,
  awaitResult: boolean,
): Promise<{ ok: boolean; message: string }> {
  const { defaultOutboxDir } = await import("./channels/outbox");
  const { mkdir, rename, readFile, unlink } = await import("fs/promises");
  const { randomBytes } = await import("crypto");

  const dir = defaultOutboxDir();
  const stem = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const itemPath = join(dir, `${stem}${ext}`);
  const tmpPath = `${itemPath}.tmp`;
  const resultPath = `${itemPath}.result`;

  await mkdir(dir, { recursive: true });
  await Bun.write(tmpPath, content);
  await rename(tmpPath, itemPath);

  if (!awaitResult) {
    return { ok: true, message: "queued" };
  }

  let interim: string | null = null;
  const attempts = Math.max(1, Math.ceil(telegramResultWaitCtx.fn / TELEGRAM_RESULT_POLL_MS));
  for (let i = 0; i < attempts; i++) {
    await new Promise<void>((r) => setTimeout(r, TELEGRAM_RESULT_POLL_MS));
    let resultText: string;
    try {
      resultText = await readFile(resultPath, "utf8");
    } catch {
      continue;
    }
    let parsed: { ok?: unknown; message?: unknown; queued?: unknown };
    try {
      parsed = JSON.parse(resultText) as typeof parsed;
    } catch {
      // Malformed result — treat as "no result yet" and keep polling. The
      // outbox writes valid JSON or nothing.
      continue;
    }
    if (parsed.queued === true) {
      // Interim: the outbox is retrying this item. Leave the file alone (the
      // outbox overwrites it with the final result) and keep waiting.
      interim = String(parsed.message ?? "");
      continue;
    }
    // Best-effort delete of the .result; the outbox cleans up after 5s anyway.
    await unlink(resultPath).catch(() => { /* ignore */ });
    return { ok: !!parsed.ok, message: String(parsed.message ?? "") };
  }

  if (interim !== null && interim !== "") return { ok: true, message: interim };
  return { ok: true, message: await describeQueuedTelegramItem() };
}

/**
 * Say why a dropped item has not been sent yet, from the status file
 * `ib watch` keeps (channels/connection-status.ts). Every message starts with
 * `queued:` and says the item will go out automatically.
 */
export async function describeQueuedTelegramItem(): Promise<string> {
  const { readTelegramStatus } = await import("./channels/connection-status");
  const { queuedTelegramUnreachable } = await import("./channels/outbox");
  const current = await readTelegramStatus();
  if (current === null || !current.live) {
    return "queued: ib watch is not running; it will be sent when ib watch starts";
  }
  const { state, lastError } = current.status;
  const why = lastError !== null && lastError !== "" ? ` (${lastError})` : "";
  switch (state) {
    case "reconnecting":
      return queuedTelegramUnreachable(lastError);
    case "connecting":
      return `queued: ib watch is still connecting to Telegram${why}; it will send it automatically once connected`;
    case "connected":
      // No claim about earlier messages: the item itself may be the one in
      // flight (a slow upload, or a request waiting out its timeout), and the
      // status file only turns `reconnecting` once its retries run out.
      return "queued: ib watch is connected but Telegram has not confirmed this message yet; it stays queued and will be sent automatically, in order";
    case "disabled":
      return `queued: Telegram routing is disabled in this ib watch${why}; the message stays queued until an ib watch start connects to Telegram`;
  }
}

/**
 * Outbound `ib tgsend` — file-drop client for the `ib watch` outbox.
 *
 * `ib tgsend` does not talk to Telegram directly. It writes the message text
 * to `~/.itsybitsy/channels/telegram/outbox/` and waits up to
 * {@link TELEGRAM_RESULT_WAIT_MS} for `<stem>.txt.result` from `ib watch`'s
 * outbox. If no final result arrives, it returns ok:true with a `queued: ...`
 * message saying why — the message is waiting on disk and `ib watch` sends it
 * automatically. See {@link dropInTelegramOutbox}.
 */
export async function telegramSend(text: string, opts: TelegramSendOptions = {}): Promise<{ ok: boolean; message: string }> {
  return dropInTelegramOutbox(".txt", text, opts.awaitResult !== false);
}

/**
 * Outbound `ib tgreact` — file-drop client for the `ib watch` outbox.
 *
 * Reacts to a Telegram message with an emoji from Telegram's documented
 * reaction set. The emoji is validated locally first (a typo or unsupported
 * emoji fails here with a clear message rather than at the API). The target
 * message is either an explicit `message_id` or, when omitted, the most recent
 * inbound message the dispatcher recorded (the last-message cache).
 *
 * Like `tgsend`, this does NOT talk to Telegram directly — it drops a
 * `<stem>.react.json` descriptor `{ message_id, emoji }` into the outbox and
 * waits for the `<stem>.react.json.result` written by `ib watch`. If none
 * arrives, the descriptor waits on disk and is sent automatically; we return a
 * `queued: ...` outcome so the caller exits 0. See {@link dropInTelegramOutbox}.
 *
 * Pass `emoji === null` to CLEAR the bot's reaction on the target message.
 */
export async function telegramReact(
  emoji: string | null,
  opts: { messageId?: number } = {},
): Promise<{ ok: boolean; message: string }> {
  // Validate the emoji unless we're clearing (emoji === null).
  let canonicalEmoji: string | null = null;
  if (emoji !== null) {
    const { validateReactionEmoji } = await import("./channels/reactions");
    const validation = validateReactionEmoji(emoji);
    if (!validation.ok) {
      return { ok: false, message: validation.message };
    }
    canonicalEmoji = validation.emoji;
  }

  // Resolve the target message id.
  let messageId = opts.messageId;
  if (messageId === undefined) {
    const { readLastMessage } = await import("./channels/last-message-cache");
    const last = await readLastMessage();
    if (last === null) {
      return {
        ok: false,
        message:
          "no recent Telegram message to react to (and no --message-id given). The user must send a message first, or pass --message-id <id>.",
      };
    }
    messageId = last.message_id;
  }

  return dropInTelegramOutbox(
    ".react.json",
    JSON.stringify({ message_id: messageId, emoji: canonicalEmoji }),
    true,
  );
}

/**
 * Outbound `ib tgsendfile` — file-drop client for the `ib watch` outbox.
 *
 * Shares a rendered image/file with the user over Telegram. Like `tgsend` /
 * `tgreact`, this does NOT talk to Telegram directly — it drops a
 * `<stem>.file.json` descriptor `{ path, caption?, kind }` into the outbox and
 * waits for the `<stem>.file.json.result` written by `ib watch` (see
 * {@link dropInTelegramOutbox}). The outbox uploads the local file via
 * `sendPhoto` / `sendDocument` (multipart).
 *
 * `kind` defaults to `"document"` to preserve exact bytes — Telegram
 * recompresses photos sent via `sendPhoto`, which would corrupt e.g. a PNG diff.
 * Pass `kind: "photo"` to send as an inline photo (recompressed).
 *
 * The path is validated for existence/readability/size by the outbox processor
 * (so the same checks apply whether `ib watch` is up now or picks the descriptor
 * up later); we do a fast local existence check here too so an obvious typo
 * fails immediately rather than queueing silently.
 */
export async function telegramSendFile(
  filePath: string,
  opts: { caption?: string; kind?: "photo" | "document" } = {},
): Promise<{ ok: boolean; message: string }> {
  const { resolve } = await import("path");
  const kind = opts.kind ?? "document";

  // Resolve to an absolute path so the (potentially later-running) outbox
  // process — which may have a different cwd — reads the right file.
  const absPath = resolve(filePath);

  // Fast local existence check: fail an obvious typo immediately instead of
  // queueing a descriptor that will only fail once ib watch reads it. The
  // outbox repeats the full validation (regular file, readable, size) at send
  // time, which is the authoritative gate.
  const file = Bun.file(absPath);
  if (!(await file.exists())) {
    return { ok: false, message: `file not found: ${absPath}` };
  }

  const descriptor: { path: string; caption?: string; kind: "photo" | "document" } = {
    path: absPath,
    kind,
  };
  if (opts.caption !== undefined && opts.caption !== "") descriptor.caption = opts.caption;
  return dropInTelegramOutbox(".file.json", JSON.stringify(descriptor), true);
}

/** Spawn context for `ib push` — defaults to Bun.spawn, overridable for tests. */
export const pushSpawnCtx = new SpawnContext();

export function setPushSpawnRunner(runner: SpawnFn): void {
  pushSpawnCtx.set(runner);
}

export function resetPushSpawnRunner(): void {
  pushSpawnCtx.reset();
}

/**
 * The branch and remotes that `ib push` and `ib pull` act on, or the error
 * result to return when the repo has no such branch, or no remotes. The branch
 * is the repo's merge base (src/merge-base.ts): the one set, else "main",
 * else "master".
 */
async function mainBranchAndRemotes(
  ctx: SpawnContext,
  repoPath: string,
): Promise<{ ok: true; branch: string; remotes: string[] } | { ok: false; result: IbCommandResult }> {
  const candidates = mergeBaseCandidates(await configuredMergeBase(repoPath));
  const branch = await firstLocalBranch(candidates, repoPath, cmd => ctx.run(cmd));
  if (branch === null) {
    return { ok: false, result: { ok: false, exitCode: 1, stdout: "", stderr: `No ${candidates.map(name => `'${name}'`).join(" or ")} branch in ${repoPath}` } };
  }

  const listed = await listRemotes(ctx, repoPath);
  if (!listed.ok) {
    return { ok: false, result: { ok: false, exitCode: 1, stdout: "", stderr: `Failed to list remotes: ${listed.stderr}` } };
  }
  if (listed.remotes.length === 0) {
    return { ok: false, result: { ok: false, exitCode: 1, stdout: "", stderr: `No remotes configured in ${repoPath}` } };
  }
  return { ok: true, branch, remotes: listed.remotes };
}

/**
 * The repo's remotes that have a URL, in `git remote -v` order. Plain
 * `git remote` also names a remote that only some config setting mentions:
 * a global `remote.origin.tagopt` or `remote.origin.prune` makes every repo
 * list an "origin" that cannot be fetched or pushed. `git remote -v` prints
 * such a remote with no URL and no "(fetch)"/"(push)", so it is left out.
 */
async function listRemotes(
  ctx: SpawnContext,
  repoPath: string,
): Promise<{ ok: true; remotes: string[] } | { ok: false; stderr: string }> {
  const result = await ctx.run(["git", "-C", repoPath, "remote", "-v"]);
  if (result.exitCode !== 0) {
    return { ok: false, stderr: result.stderr || result.stdout || `exit ${result.exitCode}` };
  }
  const remotes: string[] = [];
  for (const line of result.stdout.split("\n")) {
    const name = /^([^\t]+)\t.+ \((?:fetch|push)\)$/.exec(line)?.[1];
    if (name && !remotes.includes(name)) remotes.push(name);
  }
  return { ok: true, remotes };
}

/**
 * Which of `remotes` (from {@link listRemotes}) to pull `branch` from: only
 * the one it tracks (`branch.<branch>.remote`), so a remote without that
 * branch, such as the project a fork was made from, cannot fail the pull. A
 * branch that tracks none of them is pulled from every one.
 */
async function remotesToPull(ctx: SpawnContext, repoPath: string, branch: string, remotes: string[]): Promise<string[]> {
  if (remotes.length < 2) return remotes;
  const tracked = await ctx.run(["git", "-C", repoPath, "config", "--get", `branch.${branch}.remote`]);
  return tracked.exitCode === 0 && remotes.includes(tracked.stdout) ? [tracked.stdout] : remotes;
}

/**
 * Push the repo's merge base branch to every remote it has. A remote is "writable"
 * iff `git push` succeeds against it; we attempt every remote independently
 * and report per-remote success/failure rather than aborting on the first
 * read-only origin.
 */
export async function pushRepo(repoPath: string): Promise<IbCommandResult> {
  const target = await mainBranchAndRemotes(pushSpawnCtx, repoPath);
  if (!target.ok) return target.result;
  const { failures: _failures, ...result } = await withRepoSync(repoPath, "push", () =>
    pushBranchToRemotes(pushSpawnCtx, repoPath, target.branch, target.remotes));
  return result;
}

/**
 * The body of {@link pushRepo}: push `branch` from `repoPath` to each of
 * `remotes`, with one attempt and one status line per remote. `ib merge` runs
 * it too, through its own spawn context, after it merges into the main branch
 * with `merge.pushAfterMerge` on (SPEC.md §3.4). `failures` holds one
 * {@link pushFailureEntry} per remote that refused the push. `env`, when
 * given, is each `git push`'s whole environment. Automatic pushes may retry
 * a reported stale update of the target ref once, resolving the branch anew.
 */
async function pushBranchToRemotes(
  ctx: SpawnContext,
  repoPath: string,
  branch: string,
  remotes: string[],
  { env, retryStaleRef = false }: { env?: NodeJS.ProcessEnv; retryStaleRef?: boolean } = {},
): Promise<IbCommandResult & { failures: string[] }> {
  const lines: string[] = [];
  const failures: string[] = [];
  let anySucceeded = false;
  for (const remote of remotes) {
    const cmd = ["git", "-C", repoPath, "push", remote, branch];
    let push = await ctx.run(cmd, env);
    if (retryStaleRef && push.exitCode !== 0 && push.stderr.split("\n").some(line => {
      const lockedRef = line.match(/\bcannot lock ref '([^']+)': is at [0-9a-f]+ but expected [0-9a-f]+\b/)?.[1];
      return lockedRef === `refs/heads/${branch}`;
    })) {
      push = await ctx.run(cmd, env);
    }
    if (push.exitCode === 0) {
      anySucceeded = true;
      const detail = push.stderr || push.stdout;
      lines.push(`✓ ${remote}: pushed ${branch}${detail ? `\n  ${detail.replace(/\n/g, "\n  ")}` : ""}`);
    } else {
      const entry = pushFailureEntry(remote, push.stderr || push.stdout || `exit ${push.exitCode}`);
      failures.push(entry);
      lines.push(`✗ ${entry}`);
    }
  }

  return {
    ok: anySucceeded && failures.length === 0,
    exitCode: failures.length > 0 ? 1 : 0,
    stdout: lines.join("\n"),
    stderr: "",
    failures,
  };
}

/** Spawn context for `ib pull` — defaults to Bun.spawn, overridable for tests. */
export const pullSpawnCtx = new SpawnContext();

/**
 * Fetch the remote that the repo's checked-out main branch tracks, or every
 * remote when it tracks none ({@link remotesToPull}), and bring the branch up
 * to `<remote>/main`: a fast-forward when possible (`git merge --ff-only`),
 * otherwise `git rebase --rebase-merges`, which replays local commits —
 * merge commits included — on top. Never creates a merge commit of its own,
 * never flattens merges, never forces, and never rebases away a commit that
 * another remote's main already had when last fetched. Does nothing when the working tree has
 * uncommitted changes.
 *
 * A rebase that hits conflicts is aborted, leaving main as it was. With
 * `interactive`, it is left in progress instead, for the caller to resolve,
 * and no further remote is attempted. Each remote pulled otherwise gets its
 * own attempt and status line.
 *
 * With `background` (`ib watch`'s automatic pulls), nobody can answer a
 * credential or host-key prompt, so one fails the fetch instead of waiting:
 * git runs with {@link batchGitEnv}, `core.sshCommand` read in `repoPath`
 * through `pullSpawnCtx` (so a checkout's own key, set in its config, still
 * applies), with `GIT_ASKPASS` empty, so git asks no askpass program
 * (`GIT_ASKPASS`, `core.askPass`, `SSH_ASKPASS`) either, and with
 * `GCM_INTERACTIVE=false`, so Git Credential Manager uses what it has cached
 * and fails instead of opening a sign-in. Credential helpers and the SSH
 * agent still answer. Each `git fetch` is also stopped after
 * `fetchTimeoutMs` ({@link BACKGROUND_FETCH_TIMEOUT_MS}), so a remote that
 * stops answering cannot hold the pull, and the dashboard waiting on it,
 * forever.
 */
export async function pullRepo(
  repoPath: string,
  interactive = false,
  { background = false, fetchTimeoutMs = BACKGROUND_FETCH_TIMEOUT_MS, fetchStopGraceMs = FETCH_STOP_GRACE_MS } = {},
): Promise<IbCommandResult> {
  const target = await mainBranchAndRemotes(pullSpawnCtx, repoPath);
  if (!target.ok) return target.result;
  const quiet = background ? {
    env: {
      ...await batchGitEnv(process.env, async () => {
        const configured = await pullSpawnCtx.run(["git", "-C", repoPath, "config", "--get", "core.sshCommand"]);
        return configured.exitCode === 0 ? configured.stdout : null;
      }),
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "false",
    },
    fetchTimeoutMs,
    fetchStopGraceMs,
  } : undefined;
  const remotes = await remotesToPull(pullSpawnCtx, repoPath, target.branch, target.remotes);
  const run = withRepoSync(repoPath, "pull", () =>
    pullBranchFromRemotes(pullSpawnCtx, repoPath, target.branch, remotes, interactive, quiet));
  if (!quiet) return run;
  runningPulls.add(run);
  try {
    return await run;
  } finally {
    runningPulls.delete(run);
  }
}

/** How long one `git fetch` of an automatic pull ({@link pullRepo}'s `background`) may run before it is stopped. */
export const BACKGROUND_FETCH_TIMEOUT_MS = 60_000;

/** How long a stopped fetch's process group gets, after SIGTERM, to exit (git removes its lock files) before SIGKILL. */
const FETCH_STOP_GRACE_MS = 2_000;

/** How long {@link stopBackgroundPulls} waits for automatic pulls past their fetch to finish their local steps (a rebase and, on conflict, its abort). */
const PULL_FINISH_WAIT_MS = 5_000;

/** Each {@link runWithDeadline} fetch running now: its stop for the quit, and a signal to its process group for the exit backstop. */
const runningFetches = new Set<{ stop: () => Promise<void>; signal: (name: NodeJS.Signals) => void }>();
/** Each automatic pull ({@link pullRepo}'s `background`) running now, for {@link stopBackgroundPulls}. */
const runningPulls = new Set<Promise<IbCommandResult>>();
/** Set by {@link stopBackgroundPulls}: no further automatic-pull fetch starts. */
let backgroundFetchesStopped = false;

/**
 * `ib watch`'s quit (Ctrl+C, `ib bounce`): stop every automatic-pull fetch
 * running now, as a timeout would, so nothing it started outlives the
 * dashboard; start no more, so a pull still queued fails at its fetch and
 * changes nothing; and wait, up to `finishWaitMs`, for any pull already past
 * its fetch to finish its local steps, so a conflicted rebase normally gets
 * its abort before the dashboard exits. A rebase still running when the wait
 * ends is left as it is.
 */
export async function stopBackgroundPulls(finishWaitMs = PULL_FINISH_WAIT_MS): Promise<void> {
  backgroundFetchesStopped = true;
  await Promise.all([...runningFetches].map(({ stop }) => stop()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...runningPulls]),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, finishWaitMs); }),
  ]);
  clearTimeout(timer);
}

/**
 * The exit backstop, the first `exit` listener while an automatic-pull fetch
 * runs: SIGTERM to each running fetch's process group. A hangup (the
 * terminal closed) or a SIGTERM exits `ib watch` without the quit's
 * {@link stopBackgroundPulls}, and a detached fetch would outlive it.
 */
export function terminateBackgroundFetchesNow(): void {
  for (const { signal } of runningFetches) signal("SIGTERM");
}

/** Test helper: undo {@link stopBackgroundPulls}. */
export function resetBackgroundPullsStopped(): void {
  backgroundFetchesStopped = false;
}

/** Whether process group `pgid` still has a member (EPERM: one this process may not signal). */
function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/**
 * `cmd` as {@link runCmd} runs it, with `env`, but stopped after `ms`, or by
 * {@link stopBackgroundPulls}. It runs in its own process group
 * (`detached`), and a stop takes the whole group: SIGTERM, so git removes its
 * lock files; then, once the group is empty or {@link FETCH_STOP_GRACE_MS}
 * has passed, SIGKILL for any member still there, such as an ssh wrapper that
 * outlived git. While it runs, {@link terminateBackgroundFetchesNow} is the
 * first listener for the process's exit. A timed-out run fails (exit 124) with `<what> timed
 * out after <seconds> s`; a run stopped for the quit, or not started after
 * it, fails with `<what> stopped: ib watch is quitting`.
 */
async function runWithDeadline(spawn: SpawnFn, cmd: string[], env: NodeJS.ProcessEnv, ms: number, what: string,
  graceMs = FETCH_STOP_GRACE_MS) {
  const quitting = { stdout: "", stderr: `${what} stopped: ib watch is quitting`, exitCode: 1 };
  if (backgroundFetchesStopped) return quitting;
  const proc = spawn(cmd, { stdout: "pipe", stderr: "pipe", env, detached: true });
  const signal = (name: NodeJS.Signals) => {
    if (proc.pid !== undefined) {
      try { process.kill(-proc.pid, name); } catch { /* the group is gone */ }
    }
    proc.kill?.(name);
  };
  let killing: Promise<void> | undefined;
  const kill = () => killing ??= (async () => {
    signal("SIGTERM");
    const until = performance.now() + graceMs;
    await Promise.race([proc.exited, Bun.sleep(graceMs)]);
    while (proc.pid !== undefined && processGroupAlive(proc.pid) && performance.now() < until) await Bun.sleep(20);
    signal("SIGKILL");
    await proc.exited;
  })();
  // The quit's stop also ends the wait below: git's pipes can stay open while a helper lingers.
  const quit = Promise.withResolvers<"quit">();
  const running = { stop: () => { quit.resolve("quit"); return kill(); }, signal };
  // First among the exit listeners: the terminal's exit drain can block on a terminal that stopped reading.
  if (runningFetches.size === 0) process.prependListener("exit", terminateBackgroundFetchesNow);
  runningFetches.add(running);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const expired = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
    const result = await Promise.race([done, expired, quit.promise]);
    if (Array.isArray(result)) {
      const [stdout, stderr, exitCode] = result;
      return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
    }
    await kill();
    return result === "timeout" ? { stdout: "", stderr: `${what} timed out after ${ms / 1000} s`, exitCode: 124 } : quitting;
  } finally {
    clearTimeout(timer);
    runningFetches.delete(running);
    if (runningFetches.size === 0) process.off("exit", terminateBackgroundFetchesNow);
  }
}

/**
 * Whether {@link pullRepo} has a remote to pull from in `repoPath` (one
 * {@link listRemotes} counts), through `pullSpawnCtx`. A failed listing
 * counts as having one, so the pull runs and reports the failure.
 */
export async function repoHasRemotes(repoPath: string): Promise<boolean> {
  const listed = await listRemotes(pullSpawnCtx, repoPath);
  return !listed.ok || listed.remotes.length > 0;
}

/**
 * The body of {@link pullRepo}: bring `branch`, which must be checked out in
 * `repoPath`, up to date with each of `remotes`. `ib merge` runs it too,
 * through its own spawn context, before it merges into the main branch
 * (SPEC.md §3.4). The checkout is checked again after each successful fetch
 * and before a rebase, so a branch switched to meanwhile is not the one
 * updated. With
 * `quiet` (an automatic pull), every git gets its `env` as its whole
 * environment, and each `git fetch` is stopped after its `fetchTimeoutMs`
 * ({@link runWithDeadline}).
 */
async function pullBranchFromRemotes(
  ctx: SpawnContext,
  repoPath: string,
  branch: string,
  remotes: string[],
  interactive: boolean,
  quiet?: { env: NodeJS.ProcessEnv; fetchTimeoutMs: number; fetchStopGraceMs?: number },
): Promise<IbCommandResult> {
  const git = (...args: string[]) => ctx.run(["git", "-C", repoPath, ...args], quiet?.env);
  const fetchFrom = (remote: string) => quiet
    ? runWithDeadline(ctx.fn, ["git", "-C", repoPath, "fetch", remote], quiet.env, quiet.fetchTimeoutMs, `git fetch ${remote}`, quiet.fetchStopGraceMs)
    : git("fetch", remote);

  const head = await git("symbolic-ref", "--quiet", "--short", "HEAD");
  if (head.exitCode !== 0 || head.stdout !== branch) {
    // A rebase left by --interactive detaches HEAD until it is finished.
    const rebaseDir = (await git("rev-parse", "--git-path", "rebase-merge")).stdout;
    if (rebaseDir && existsSync(resolve(repoPath, rebaseDir))) {
      return { ok: false, exitCode: 1, stdout: "", stderr: `A rebase is already in progress in ${repoPath}; finish it with git rebase --continue or git rebase --abort` };
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: `'${branch}' is not checked out in ${repoPath}` };
  }
  const status = await git("status", "--porcelain", "--untracked-files=no");
  if (status.exitCode !== 0 || status.stdout !== "") {
    return { ok: false, exitCode: 1, stdout: "", stderr: `Uncommitted changes in ${repoPath}; commit or stash them before pulling` };
  }

  const lines: string[] = [];
  let anyFailed = false;
  let anySucceeded = false;
  const succeed = (remote: string, what: string, detail: string) => {
    anySucceeded = true;
    lines.push(`✓ ${remote}: ${what}${detail ? `\n  ${detail.replace(/\n/g, "\n  ")}` : ""}`);
  };
  const fail = (remote: string, err: string) => {
    anyFailed = true;
    lines.push(`✗ ${remote}: ${err.replace(/\n/g, "\n  ")}`);
  };
  const stillCheckedOut = async () => {
    const current = await git("symbolic-ref", "--quiet", "--short", "HEAD");
    return current.exitCode === 0 && current.stdout === branch;
  };
  const switched = `'${branch}' is no longer checked out in ${repoPath}; not updating it`;
  for (const remote of remotes) {
    const upstream = `${remote}/${branch}`;
    const fetch = await fetchFrom(remote);
    if (fetch.exitCode !== 0) {
      fail(remote, fetch.stderr || fetch.stdout || `exit ${fetch.exitCode}`);
      continue;
    }
    // A fetch can take a while (an automatic pull allows it a minute): if
    // another branch was checked out meanwhile, the merge or rebase below
    // would move that branch instead.
    if (!await stillCheckedOut()) {
      fail(remote, switched);
      break;
    }
    const merge = await git("merge", "--ff-only", upstream);
    if (merge.exitCode === 0) {
      succeed(remote, `pulled ${branch}`, merge.stdout || merge.stderr);
      continue;
    }
    // A commit another remote's main already has would come out of the rebase
    // with a new SHA, and ib push, which never forces, could no longer update
    // that remote. A fork (origin) plus the project it was forked from
    // (upstream) does this, as does a remote with unrelated history. In a ref
    // glob `*` matches "/", so the exclude keeps out branches like
    // origin/feature/main. Both counts fail when the remote has no main.
    const local = `refs/heads/${branch}`;
    const replayed = await git("rev-list", "--count", `${upstream}..${local}`);
    const unpublished = await git("rev-list", "--count", `${upstream}..${local}`,
      "--not", `--exclude=*/*/${branch}`, `--remotes=*/${branch}`);
    if (replayed.exitCode !== 0 || unpublished.exitCode !== 0) {
      fail(remote, merge.stderr || merge.stdout || `exit ${merge.exitCode}`);
      continue;
    }
    if (replayed.stdout !== unpublished.stdout) {
      fail(remote, `${branch} has diverged from ${upstream}, and rebasing onto it would rewrite commits already on another remote's ${branch}; not rebasing`);
      continue;
    }
    // The rebase rewrites whatever is checked out: check once more.
    if (!await stillCheckedOut()) {
      fail(remote, switched);
      break;
    }
    const rebase = await git("rebase", "--rebase-merges", upstream);
    if (rebase.exitCode === 0) {
      succeed(remote, `rebased ${branch} onto ${upstream}`, rebase.stdout || rebase.stderr);
      continue;
    }
    const conflicts = (await git("diff", "--name-only", "--diff-filter=U")).stdout;
    if (interactive && conflicts !== "") {
      fail(remote,
        `rebase of ${branch} onto ${upstream} stopped on conflicts, left in progress:\n` +
        `${conflicts}\n` +
        "Resolve each file, git add it, then git rebase --continue (or git rebase --abort to give up).");
      break;
    }
    await git("rebase", "--abort");
    fail(remote, conflicts !== ""
      ? `rebase of ${branch} onto ${upstream} hit conflicts, aborted; ${branch} left as it was. Conflicted:\n${conflicts}`
      : `rebase of ${branch} onto ${upstream} failed, aborted; ${branch} left as it was:\n${rebase.stderr || rebase.stdout || `exit ${rebase.exitCode}`}`);
  }

  return {
    ok: anySucceeded && !anyFailed,
    exitCode: anyFailed ? 1 : 0,
    stdout: lines.join("\n"),
    stderr: "",
  };
}
