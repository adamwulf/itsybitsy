/**
 * The selected agent as dashboard handlers see it (plan Phase 6): a local
 * agent or a remote one, behind one interface. A handler asks for the
 * selection's handle and calls it; it never receives a local `Agent` for a
 * remote row, nor a `RemoteEntry` it has to branch on. The type boundary of
 * SPEC §20.5 ("Local tmux, git and right-pane loaders receive no remote
 * target") now sits here, in the factories below, which are the only readers
 * of `ActionCtx.remoteSelection`.
 *
 * A handle does the machine-specific part of an action and shows its notices:
 * the `ib-commands` and `agent-permissions` calls and the staged send for a
 * local agent, the peer requests the dashboard exposes for a remote one
 * (each a pending command in the header alert, SPEC §20.5). The handler keeps
 * the flow both share: the confirm dialogs, the send and answer dialogs, the
 * permission dialog.
 *
 * The two remote rows that are not agents, a remote-only repo header and a
 * peer's system coordinator, get a {@link RemoteRowHandle} without an agent:
 * the parts of it they have (a message recipient, a New Agent repo, a Clone
 * here source) are set, the others are null.
 *
 * Adding a remote action means a handle method plus an action-table entry
 * (action-table.ts), with its capability in the remote handle's set.
 */

import { existsSync } from "node:fs";
import { agentWorktreePath } from "../agents";
import type { Agent, PendingQuestion, RemoteEntry } from "../agents";
import { agentReviewBase, SHARED_CHECKOUT_HEAD_LABEL } from "../agent-review-base";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import {
  acknowledgeQuestion, mergeAgent, mergeCheckAgent, nukeAgent, pauseAgent, reassignAgent, renameAgent, resumeAgent, retireAgent,
  type IbCommandResult,
} from "../ib-commands";
import {
  effectiveSpawnCapability, grantAgentPermission, setAgentSpawnCapability, type PermissionChangeResult,
} from "../agent-permissions";
import { pushFailureNotice, pushRetryHint } from "../push-failure";
import { repoMergeBase } from "../merge-base";
import { repoDisplayName, type RepoEntry } from "../registry";
import { logToWatchLog } from "../watch-log";
import { captureTmuxOutput, sendTmuxEscape } from "../tmux-poller";
import { NO_TMUX_OUTPUT, saveAgentSnapshot, saveSnapshotNote } from "../agent-snapshot";
import { clampSnapshotWidth, remoteSnapshotPrefix, saveRemoteSnapshotCopy, saveRemoteSnapshotCopyNote } from "../peers/remote-snapshot";
import { openInGhostty } from "../ghostty";
import { openRemoteTerminal } from "../peers/terminal-window";
import { remoteTerminalDenial } from "../peers/remote-start-caller";
import { EMPTY_DIFF, MissingDiffBaseError, prepareDiffCopy, SHARED_CHECKOUT_DIFF_REF, type AgentDiff, type AgentDiffBase } from "../peers/agent-diff";
import type { ActionCtx } from "./agent-actions";
import { reassignCandidates } from "./agent-forest";
import { agentDisplayName } from "./agent-tree";
import { promptAndStageAttachmentsIfNeeded, startsWithAttachment } from "./attachment-prompt";
import { sendStagedMessage } from "./message-send";
import { peerEntryKey, remoteDisplayName, remoteTitle, type RemoteMessageEntry } from "./peer-repos";
import { localAgentKey } from "./row-keys";
import {
  LOCAL_ROW_ACCESS, PEER_COORDINATOR_ACCESS, READ_ONLY, REMOTE_REPO_HEADER_ACCESS, REMOTE_ROW_CAPABILITIES,
  type Capability, type RowAccess,
} from "./row-access";

export type RemoteAgentEntry = Extract<RemoteEntry, { kind: "remote-agent" }>;
export type RemoteRepoHeaderEntry = Extract<RemoteEntry, { kind: "remote-repo-header" }>;

/** What the handles read from and call on the dashboard. */
export type HandleCtx = Pick<ActionCtx,
  | "agentTree" | "remoteSelection" | "repos" | "peerService" | "dialog" | "tui"
  | "setNotice" | "showDialog" | "closeDialog" | "executeAndRefresh" | "addError"
  | "submitRemoteMessage" | "runRemoteRowCommand" | "runRemotePermissions" | "runRemoteEsc" | "runRemoteRowChange"
  | "readRemoteReassignCandidates" | "runRemoteSnapshot" | "runRemoteSnapshotNote" | "acknowledgePeerQuestion"
  | "pullForRemoteDiff">;

/** A snapshot `S` saved, as its notice and note dialog name it (SPEC §20.4 "Remote snapshots"). */
export interface AgentSnapshotResult {
  /**
   * `snapshot-<timestamp>-<state>`: a local agent's snapshot, in its
   * debug-logs; for a remote agent, this machine's copy of it, in its
   * snapshots folder after the copy's `<peer>-<repo>-<id>-` prefix.
   */
  readonly name: string;
  /** What state detection found (a remote agent's, `unknown` unless it is one of the states). */
  readonly state: string;
  /** Save the trimmed, non-empty note with it; resolves to the failure's notice, or null once it is saved. */
  saveNote(note: string): Promise<string | null>;
}

/**
 * How a send drives the frozen dialog that started it (plan Phase 5). A local
 * send leaves these alone. A remote send (SPEC §20.5) sets what Esc does while
 * it is in flight and, once its request is written, the note shown instead of
 * `Sending… Esc: cancel`, and it reports when it is pending in the header alert.
 */
export interface SendControls {
  /** What Esc does while the send is in flight; unset, Esc does nothing. */
  setCancel(cancel: (() => void) | undefined): void;
  /** Shown in place of `Sending… Esc: cancel` while the send is in flight. */
  setNote(note: string | undefined): void;
  /** The send is pending in the header alert, after any path dialog. */
  pending(): void;
}

/** The send dialog's {@link SendControls}: it also hears when the recipient accepts. */
export interface SendDialogControls extends SendControls {
  delayMinutes?: number;
  accepted(): void;
}

/** A row the `s` dialog sends to: an agent, local or remote, or a peer's system coordinator. */
export interface MessageRecipient {
  /** How the send dialog names it: `Send message to <sendLabel>:`. */
  readonly sendLabel: string;
  /**
   * Send the dialog's trimmed draft and show the outcome as a notice, calling
   * `controls.accepted()` once the recipient accepts it. The dialog stays
   * frozen until the returned promise settles.
   */
  send(text: string, controls: SendDialogControls): Promise<unknown>;
  /** Close the dialog and send Escape to the recipient's session on its own machine. */
  readonly sendEsc: () => void;
}

export interface AgentHandle extends RowAccess, MessageRecipient {
  /** Which machine the agent runs on. */
  readonly where: "local" | "remote";
  /** Its id on its machine. */
  readonly id: string;
  /**
   * The agent as lifecycle and permission dialogs and notices name it: its id
   * locally, `<peer>/<repo>/<id>` remotely.
   */
  readonly label: string;
  /** Its row key, the fully qualified id that favorites store (SPEC §17.1). */
  readonly key: string;
  /** Its nickname, else its id: the name `Favorited <name>` shows. */
  readonly name: string;

  /** `x`, once confirmed: retire it and show the outcome. */
  retire(): Promise<void>;
  /** Whether `P` may pause it: not when it is stopped (as its machine last reported) or archived. */
  readonly canPause: boolean;
  /** `P`, once confirmed: pause it and show the outcome. */
  pause(): Promise<void>;
  /** `R`: resume it (a repo coordinator is reset) and show the outcome. */
  resume(): Promise<void>;
  /** Its nickname, or null: what `N` pre-fills (for a remote agent, as its machine last reported it). */
  readonly nickname: string | null;
  /** `N`, once submitted: set its nickname, or clear it with null, and show the outcome. */
  setNickname(nickname: string | null): Promise<void>;
  /** `!`, once confirmed: nuke it (and its descendants) and show the outcome, its teardown warnings in their own dialog. */
  nuke(): Promise<void>;
  /**
   * `r`: hand `open` the ids of the managers its picker offers, in order:
   * locally the Agents tree's rows, at once; remotely its machine's, once it
   * answers (SPEC §8.7). A failed read shows its reason and calls nothing.
   * `open` asks {@link canOpenResult} right before it opens the picker.
   */
  reassignCandidates(open: (candidates: readonly string[]) => void): void;
  /** `r`, once a parent is picked: reassign it to `manager`, or with null make it a root, and show the outcome. */
  reassign(manager: string | null): Promise<void>;
  /**
   * Whether a dialog built from an answer this handle waited for may open now.
   * Always locally. On a remote agent, only while no dialog is open and its
   * row is still the selection (SPEC §20.5: "a read answered once another
   * dialog is open or another row is selected opens nothing"). The handler
   * asks it right before `showDialog`, in the same continuation, since
   * anything can run between a handle's answer and the handler's next step.
   */
  canOpenResult(): boolean;
  /**
   * `m`: run the merge check. Resolves to its output for the merge dialog, or
   * to null when the check failed (its notice is shown). The handler then asks
   * {@link canOpenResult} before it opens the dialog.
   */
  mergeCheck(): Promise<string | null>;
  /** `m`, once confirmed: merge it, keeping it running when `keep`, and show the outcome. */
  merge(keep: boolean): Promise<void>;
  /**
   * `b`: read its sub-agent spawning for the permission dialog. Resolves to
   * null when it is archived or the read failed (both with a notice). The
   * handler then asks {@link canOpenResult} before it opens the dialog.
   */
  readSpawnCapability(): Promise<boolean | null>;
  /** `b`: make one change on its machine. The handler shows the outcome. */
  changePermission(change: { allow: string } | { canSpawnChildren: boolean }): Promise<PermissionChangeResult>;
  /**
   * `o`: the directory the diff tool runs in, and the commit to diff against:
   * its merge-base with the repo's merge base branch (src/merge-base.ts). The
   * directory is the worktree locally, a copy of the diff from its machine
   * remotely (SPEC §20.4). When there is none it fails with the notice to
   * show: it throws at once for what it can tell without waiting (no
   * worktree; no peer service, the caller's denial or no local repo for a
   * peer), so that notice shows before the key returns, and rejects
   * otherwise.
   */
  diffDirectory(): Promise<{ cwd: string; ref: string; label: string }>;
  /**
   * `O`: the directory the diff tool runs in and the manager's current ref
   * (its branch tip or shared checkout HEAD). For a remote agent, the tool
   * opens a copy of the worktree and manager's tip (SPEC §20.4).
   * It fails as {@link diffDirectory} does, with `O`'s notices.
   */
  diffVsManager(): Promise<{ cwd: string; ref: string; label: string }>;
  /**
   * `C`: open its session in a terminal. Returns false when it refused, with
   * a notice (no session, or the startup caller's denial for a peer).
   */
  openTerminal(): boolean;
  /**
   * `S`: save a snapshot of its pane, the wrapped body at `width` (the center
   * pane's). Locally the local snapshot code writes it; remotely its machine
   * does, and this machine writes its own copy (SPEC §20.4 "Remote
   * snapshots"). Resolves to the snapshot, or to null when it failed, with
   * its notice: `No tmux output captured` when there was nothing to capture,
   * else `Snapshot error: …`. The handler shows the saved notice, then asks
   * {@link canOpenResult} before it opens the note dialog.
   */
  snapshot(width: number): Promise<AgentSnapshotResult | null>;
  /**
   * Get an answer to its question ready, then run `answer` with the text to
   * send. A local agent's path dialog opens here, and cancelling it shows
   * `Answer cancelled` and runs nothing. A remote agent runs `answer` at
   * once, since its send asks for attachments itself.
   */
  prepareAnswer(text: string, answer: (text: string) => Promise<void>): Promise<unknown>;
  /** Send a prepared answer and show why it failed; resolves true once it is accepted. */
  sendAnswer(text: string, controls: SendControls): Promise<boolean>;
  /** Select its row in the Agents tree; false when the row is not there. */
  select(): boolean;
}

/** Show a teardown's summary as a notice, and its cleanup warnings, if any, in their own dialog. */
export function showTeardownResult(ctx: Pick<HandleCtx, "setNotice" | "showDialog">, summary: string, warnings: string, kind: "info" | "error" = "info") {
  ctx.setNotice(summary, kind);
  if (warnings) ctx.showDialog({ type: "cleanup-warnings", text: `${summary}\n\n${warnings}`, offset: 0 });
}

/** The outcome of resetting a local repo coordinator. */
export function showCoordinatorResetResult(ctx: Pick<HandleCtx, "setNotice" | "showDialog">, agent: Agent, result: IbCommandResult) {
  if (result.ok) {
    showTeardownResult(ctx, `Reset coordinator ${agent.id}`, result.stderr);
  } else if (result.cleanupWarnings) {
    showTeardownResult(ctx, `Could not reset coordinator ${agent.id}`, result.stderr, "error");
  } else {
    ctx.setNotice(`Reset failed: ${result.stderr || result.stdout}`, "error");
  }
}

/**
 * The local path dialog (SPEC §4.1.2): when `text` names files, ask which to
 * copy as attachments for `agent`, then run `then` with the text rewritten to
 * the copies (`text` itself when it names none). A cancelled path dialog shows
 * `cancelNotice` and runs nothing. Resolves to what `then` resolved (true when
 * it returned nothing), or false when it did not run; a failed copy shows
 * `Failed to copy attachments: <reason>`. With `restore`, the path dialog
 * puts back the dialog it replaced when it closes (the frozen `s` dialog, plan
 * Phase 12), as a remote send's does; without it, it leaves none.
 */
function stageLocal(ctx: HandleCtx, agent: Agent, text: string, cancelNotice: string, then: (text: string) => Promise<boolean | void>, restore = false): Promise<boolean> {
  const previous = restore ? ctx.dialog : null;
  return promptAndStageAttachmentsIfNeeded({
    text,
    baseDir: agent.repoPath,
    showDialog: (dialog) => ctx.showDialog(dialog),
    closeDialog: () => {
      ctx.closeDialog();
      if (previous) ctx.showDialog(previous);
    },
    setNotice: (text, kind) => ctx.setNotice(text, kind),
    onConfirm: then,
    onCancel: () => ctx.setNotice(cancelNotice, "info"),
  });
}

/**
 * Queue staged `text` for the local `agent` with `sendStagedMessage`. Resolves
 * true once the queue accepts it; a failure shows `Send failed: <reason>` and
 * resolves false, so the dialog keeps the draft.
 */
async function deliverLocal(ctx: HandleCtx, agent: Agent, text: string, delayMinutes?: number): Promise<boolean> {
  const result = await sendStagedMessage(agent, text, {
    cwd: "/", attachmentBaseDir: agent.repoPath,
    ...(delayMinutes && { noPassthrough: await startsWithAttachment(text), deliverAtMs: Date.now() + delayMinutes * 60_000 }),
  });
  if (!result.ok) ctx.setNotice(`Send failed: ${result.stderr || result.stdout}`, "error");
  return result.ok;
}

/**
 * Send `text` to a remote agent or peer coordinator through the dashboard's
 * remote send (submitRemoteMessage, SPEC §20.5: the caller gate, attachments,
 * the pending entry, the notice). Esc cancels it until it is written; after
 * that the dialog shows `Waiting for <peer> to confirm…` and Esc only says it
 * cannot cancel, since aborting a written request would only leave its
 * outcome unknown. Resolves true once the peer accepts it.
 */
function sendRemote(ctx: HandleCtx, remote: RemoteMessageEntry, text: string, controls: SendControls): Promise<boolean> {
  const { peerName } = remote;
  const controller = new AbortController();
  controls.setCancel(() => controller.abort(new Error("Send cancelled")));
  return ctx.submitRemoteMessage(remote, text, controller, {
    onPending: () => controls.pending(),
    onSent: () => {
      controls.setNote(`Waiting for ${peerName} to confirm…`);
      controls.setCancel(() => ctx.setNotice(`Cannot cancel: waiting for ${peerName} to confirm`, "info"));
      ctx.tui?.requestRender();
    },
  });
}

/** The send dialog's actions for a remote agent or system coordinator (SPEC §20.5). */
function remoteRecipient(ctx: HandleCtx, remote: RemoteMessageEntry): MessageRecipient {
  const name = remoteTitle(remote);
  return {
    sendLabel: name,
    sendEsc: () => {
      ctx.closeDialog();
      ctx.runRemoteEsc(remote).then(
        () => ctx.setNotice(`Sent Esc to ${name}`, "info"),
        (err) => ctx.setNotice(`Failed to send Esc to ${name}: ${errorMessage(err)}`, "error"),
      );
    },
    send: async (text, controls) => {
      if (await sendRemote(ctx, remote, text, controls)) controls.accepted();
    },
  };
}

/**
 * Local `agent`'s worktree, ready for the diff tool: it must exist and differ
 * from the base `resolveBase` names (when unset, its merge-base with the repo's merge base branch).
 * `o` and `O` share it. A missing worktree throws at once, so its notice
 * shows before the key returns; the git checks reject.
 */
export function worktreeDiff(
  agent: Agent,
  resolveBase?: (cwd: string, agent: Agent) => Promise<{ ref: string; label: string } | { error: string }>,
): Promise<{ cwd: string; ref: string; label: string }> {
  const cwd = agentWorktreePath(agent);
  if (!existsSync(cwd)) throw new Error("Worktree no longer exists — agent may have been merged");
  return (async () => {
    let ref: string;
    let label: string;
    if (resolveBase) {
      const base = await resolveBase(cwd, agent);
      if ("error" in base) throw new Error(base.error);
      ref = base.ref;
      label = base.label;
    } else {
      const branch = await repoMergeBase(agent.repoPath);
      label = `merge-base with ${branch}`;
      const base = await Bun.$`git merge-base HEAD ${`refs/heads/${branch}`}`.cwd(cwd).quiet().nothrow();
      if (base.exitCode) throw new Error(`Could not determine ${label}`);
      ref = base.text().trim();
    }
    const check = await Bun.$`git diff --quiet ${ref}`.cwd(cwd).quiet().nothrow();
    if (check.exitCode === 0) throw new Error(EMPTY_DIFF);
    return { cwd, ref, label };
  })();
}

/**
 * `O`'s base for a local agent: its manager's current ref,
 * so the diff shows the worker's changes alongside the inverse of any changes
 * the manager has committed since the worker forked.
 */
async function managerDiffBase(cwd: string, agent: Agent): Promise<{ ref: string; label: string } | { error: string }> {
  const manager = agent.meta.manager;
  if (!manager) return { error: `Agent has no manager — use 'o' to diff against ${await repoMergeBase(agent.repoPath)}` };
  const base = await agentReviewBase(agent, async cmd => {
    const result = await Bun.$`${cmd}`.quiet().nothrow();
    return { stdout: result.text(), stderr: result.stderr.toString().trim(), exitCode: result.exitCode };
  });
  if ("error" in base) return base;
  const verifyProc = Bun.spawn(
    ["git", "rev-parse", "--verify", "--quiet", base.ref],
    { cwd, stdout: "ignore", stderr: "ignore" },
  );
  if ((await verifyProc.exited) !== 0) {
    return { error: `Manager branch ${base.label} not found — manager may have been merged or retired` };
  }
  return base;
}

/**
 * The capabilities a remote agent has (SPEC §20.5); a remote repo coordinator
 * stays read-only. ERRORS' keys (`c`, Enter) act on this dashboard's own
 * list, not on the row, so every remote agent has them.
 */
function remoteAgentCapabilities(row: RemoteAgentEntry): ReadonlySet<Capability> {
  const actions: Capability[] = row.remote.agentType === REPO_COORDINATOR_TYPE
    ? []
    : [
      "merge",
      "retire",
      "pause",
      "resume",
      "move",
      "permissions",
      "diff",
      "nickname",
      "nuke",
      "reassign",
      "diff-vs-manager",
      "snapshot",
    ];
  return new Set([...REMOTE_ROW_CAPABILITIES, "scroll", "questions", "send", "terminal", "mark", "clear-errors", "kill-orphans", ...actions]);
}

/** A local agent's handle. */
export function localAgentHandle(ctx: HandleCtx, agent: Agent): AgentHandle {
  return {
    where: "local",
    id: agent.id,
    label: agent.id,
    key: localAgentKey(ctx.agentTree.machineName, agent),
    name: agentDisplayName(agent),
    capabilities: LOCAL_ROW_ACCESS.capabilities,
    refusal: LOCAL_ROW_ACCESS.refusal,

    sendLabel: agent.id,
    send: (text, controls) => ctx.executeAndRefresh(async () => {
      // The `s` dialog comes back when its path dialog closes, so a cancel or a failure leaves its draft to retry.
      const { delayMinutes } = controls;
      if (!await stageLocal(ctx, agent, text, "Send cancelled", (staged) => deliverLocal(ctx, agent, staged, delayMinutes), true)) return;
      controls.accepted();
      ctx.setNotice(delayMinutes ? `Scheduled for ${agent.id} in ${delayMinutes} min` : `Sent to ${agent.id}`, "info");
    }),
    sendEsc: () => {
      ctx.closeDialog();
      const session = agent.meta.tmux_session;
      if (!session) { ctx.setNotice("No active tmux session", "error"); return; }
      ctx.executeAndRefresh(async () => {
        const ok = await sendTmuxEscape(session);
        if (ok) ctx.setNotice(`Sent Esc to ${agent.id}`, "info");
        else ctx.setNotice(`Failed to send Esc to ${agent.id}`, "error");
      });
    },

    retire: async () => {
      const result = await retireAgent(agent);
      if (result.ok) showTeardownResult(ctx, `Retired ${agent.id}`, result.stderr);
      else ctx.setNotice(`Retire failed: ${result.stderr || result.stdout}`, "error");
    },
    canPause: agent.state !== "stopped" && !agent.archived,
    pause: async () => {
      const result = await pauseAgent(agent);
      if (result.ok) ctx.setNotice(`Paused ${agent.id}`, "info");
      else ctx.setNotice(`Pause failed: ${result.stderr || result.stdout}`, "error");
    },
    resume: async () => {
      // No state gate here: we defer to resumeAgent()'s authoritative tmux-liveness
      // check (src/ib-commands.ts) rather than the racy 2s agent.state snapshot from
      // detectAgentStates(). A genuinely-finished agent reads "stopped" (a "complete"
      // agent only shows "complete" while its tmux session is alive), and a live
      // agent's resume is correctly refused by resumeAgent()'s `tmux has-session`
      // guard. That liveness check is the single source of truth for refusing.
      //
      // Concurrent-press protection is now durable, not in-memory: resumeAgent()
      // takes the cross-process op-guard (kind `restarting`) at its top, so a
      // mashed 'R' (or a shell `ib resume`, or a second `ib watch`) gets a refusal
      // whose stderr ("Agent is currently restarting…") we surface verbatim below.

      // Immediate feedback — resumeAgent() can block for several seconds.
      ctx.setNotice(`Resuming ${agent.id}…`, "info");
      const result = await resumeAgent(agent);
      if (agent.meta.agentType === REPO_COORDINATOR_TYPE) showCoordinatorResetResult(ctx, agent, result);
      else if (result.ok) ctx.setNotice(`Resumed ${agent.id}`, "info");
      else ctx.setNotice(`Resume failed: ${result.stderr || result.stdout}`, "error");
    },
    nickname: agent.meta.nickname ?? null,
    setNickname: async (nickname) => {
      // renameAgent runs the full validation + global collision checks.
      const result = await renameAgent(agent, nickname);
      if (result.ok) {
        ctx.setNotice(nickname === null ? `Cleared nickname for ${agent.id}` : `Nicknamed ${agent.id} "${nickname}"`, "info");
      } else {
        ctx.setNotice(`Nickname failed: ${result.stderr || result.stdout}`, "error");
      }
    },
    nuke: async () => {
      const result = await nukeAgent(agent);
      if (result.ok) showTeardownResult(ctx, `Nuked ${agent.id}`, result.stderr);
      else ctx.setNotice(`Nuke failed: ${result.stderr || result.stdout}`, "error");
    },
    // The picker's rows are the Agents tree's own (SPEC §8.7): every agent
    // row, so the rule sees the same list whatever V shows.
    reassignCandidates: (open) => {
      const rows = ctx.agentTree.flatList.flatMap((f) => f.kind === "agent" ? [f.agent] : []);
      open(reassignCandidates(agent, rows).map((candidate) => candidate.id));
    },
    reassign: async (manager) => {
      const result = await reassignAgent(agent, manager);
      if (result.ok) ctx.setNotice(`Reassigned ${agent.id} → ${manager ?? "root"}`, "info");
      else ctx.setNotice(`Reassign failed: ${result.stderr || result.stdout}`, "error");
    },
    // A local check or read opens its dialog whatever happened meanwhile, as it always has.
    canOpenResult: () => true,
    mergeCheck: async () => {
      ctx.setNotice(`Running merge-check for ${agent.id}...`, "info");
      let checkResult;
      try {
        checkResult = await mergeCheckAgent(agent);
      } catch (err) {
        ctx.setNotice(`Merge-check error: ${err}`, "error");
        return null;
      }
      const checkOutput = checkResult.stdout || checkResult.stderr || "(no output)";
      if (!checkResult.ok) {
        ctx.setNotice(`Merge-check failed for ${agent.id}: ${checkOutput}`, "error");
        return null;
      }
      return checkOutput;
    },
    merge: async (keep) => {
      let backgroundPush: Promise<{ report: string | null; failure?: string }> | undefined;
      let mergeFailure: string | undefined;
      try {
        const result = await mergeAgent(agent, agent.repoPath, {
          keep,
          onBackgroundPush: (push) => {
            // Observe rejections now, then publish after the local result so
            // even a settled push failure appears after the merge notice.
            backgroundPush = push.catch((err: unknown) => ({
              report: null,
              failure: errorMessage(err) || "Unknown error",
            }));
          },
        });
        if (result.ok) {
          const notice = keep
            ? `${agent.id} kept running: ${result.stdout.startsWith("Nothing to merge:") ? "nothing to merge" : "merge complete"}`
            : `Merged ${agent.id}`;
          showTeardownResult(ctx, notice, result.stderr);
        } else mergeFailure = result.stderr || result.stdout;
      } catch (err) {
        mergeFailure = errorMessage(err);
      }

      const label = `${agent.repoRegistryName}/${agent.id}`;
      if (mergeFailure !== undefined) {
        const notice = `Merge failed: ${mergeFailure}`;
        ctx.setNotice(notice, "error");
        // The branch landed, but local teardown failed. Keep that error in
        // view even when a fast push failure replaces the header notice.
        if (backgroundPush) ctx.addError?.(`${label} · ${notice.replace(/\s*\n\s*/g, " · ")}`);
      }

      void backgroundPush?.then(({ report, failure }) => {
        const retry = pushRetryHint(agent.repoRegistryName);
        const details = report ?? (failure ? `${failure}\n${retry}` : null);
        if (details) {
          logToWatchLog(`[merge] Automatic push after merging ${label} (${agent.repoPath}) ${failure ? "failed" : "completed"}: ${details.replace(/\s*\n\s*/g, " · ")}`);
        }
        if (failure) {
          const reason = pushFailureNotice(failure).replace(/\s*\n\s*/g, " · ");
          const notice = `Merged ${label} · push failed. ${retry} · ${reason}`;
          ctx.setNotice(notice, "error");
          ctx.addError?.(notice);
        }
      });
    },
    readSpawnCapability: () => {
      if (agent.archived) {
        ctx.setNotice("Cannot modify archived agent", "error");
        return Promise.resolve(null);
      }
      return effectiveSpawnCapability(agent).then((canSpawn) => canSpawn, (err) => {
        ctx.setNotice(`Failed: ${(err as Error).message}`, "error");
        return null;
      });
    },
    changePermission: (change) => "allow" in change
      ? grantAgentPermission(agent, change.allow)
      : setAgentSpawnCapability(agent, change.canSpawnChildren),
    diffDirectory: () => worktreeDiff(agent),
    diffVsManager: () => worktreeDiff(agent, managerDiffBase),
    openTerminal: () => {
      const session = agent.meta.tmux_session;
      if (!session) { ctx.setNotice("No active tmux session", "error"); return false; }
      openInGhostty(session).then((result) => {
        ctx.setNotice(result.message, result.ok ? "info" : "error");
      }).catch((err) => {
        ctx.setNotice(`Ghostty error: ${err}`, "error");
      });
      return true;
    },
    snapshot: async (width) => {
      try {
        const capture = await captureTmuxOutput(agent.meta.tmux_session);
        if (!capture) { ctx.setNotice(NO_TMUX_OUTPUT, "error"); return null; }
        const saved = await saveAgentSnapshot(agent, capture, width);
        return {
          name: saved.name,
          state: saved.state,
          saveNote: (note) => saveSnapshotNote(saved.notes, note).then(() => null, (err) => `Note save error: ${err}`),
        };
      } catch (err) {
        ctx.setNotice(`Snapshot error: ${err}`, "error");
        return null;
      }
    },
    prepareAnswer: (text, answer) => stageLocal(ctx, agent, text, "Answer cancelled", answer),
    sendAnswer: (text) => deliverLocal(ctx, agent, text),
    select: () => ctx.agentTree.selectAgent(agent),
  };
}

/** A failure's reason, as a notice shows it. */
const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** How much of a remote diff's merge base its pull notices show: enough to find the commit, short enough for the one-row header. */
const SHORT_BASE_CHARS = 10;

/** Whether `row` is still the selection, after a peer request it waited on. */
function isRemoteRowSelected(ctx: HandleCtx, row: RemoteAgentEntry) {
  const selected = ctx.remoteSelection;
  return selected?.kind === "remote-agent" && row.peerId === selected.peerId &&
    row.remote.id === selected.remote.id && row.remote.repoRegistryName === selected.remote.repoRegistryName;
}

/**
 * A remote agent's handle (SPEC §20.5). Each lifecycle, permission and Esc
 * request goes through the dashboard (runRemoteRowCommand, runRemoteRowChange,
 * readRemoteReassignCandidates, runRemotePermissions, runRemoteEsc), which shows it as a pending command in
 * the header alert and refuses it without a peer service, under the startup
 * caller's denial, or while another command for the agent is pending, by
 * throwing.
 */
export function remoteAgentHandle(ctx: HandleCtx, row: RemoteAgentEntry): AgentHandle {
  const run = (options: Parameters<HandleCtx["runRemoteRowCommand"]>[1]) => ctx.runRemoteRowCommand(row, options);
  const label = `${row.peerName}/${row.remote.repoRegistryName}/${row.remote.id}`;
  /**
   * `o` and `O`: the agent's diff for `base` from its machine, in a local
   * copy (SPEC §20.4). It throws at once without a peer service, under the
   * caller's denial and without this machine's repo of that registry name.
   * When this machine's repo lacks the merge base, it pulls that repo and
   * builds the copy once more from the same reply, without asking the peer
   * again; it refuses only if the base is still missing, saying what the
   * pull did. That refusal names the base by its first
   * {@link SHORT_BASE_CHARS} characters and puts the reason first, so the
   * one-row header shows them; the errors list gets the whole text.
   */
  const diffCopy = (base: AgentDiffBase): Promise<{ cwd: string; diff: AgentDiff }> => {
    const service = ctx.peerService;
    if (!service) throw new Error("Remote diffs are unavailable");
    if (service.remoteStartDenial !== null) throw new Error(service.remoteStartDenial);
    const { repoRegistryName: repo, id } = row.remote;
    const local = ctx.repos.find(r => r.name.toLowerCase() === repo.toLowerCase());
    if (!local) throw new Error(`Open diff needs ${repo} on this machine`);
    const copy = async (diff: AgentDiff) => ({ cwd: await prepareDiffCopy(local.path, repo, row.peerName, diff), diff });
    return service.fetchAgentDiff(row.peerId, repo, id, base).then(async (diff) => {
      try {
        return await copy(diff);
      } catch (err) {
        if (!(err instanceof MissingDiffBaseError)) throw err;
        const machine = row.peerName;
        const short = diff.base.slice(0, SHORT_BASE_CHARS);
        const pull = await ctx.pullForRemoteDiff(local);
        if (!pull) throw err;
        try {
          return await copy(diff);
        } catch (retryErr) {
          if (!(retryErr instanceof MissingDiffBaseError)) throw retryErr;
          const [notice, details] = pull.ok
            ? [`Pulled ${repo} but still missing ${short} from ${machine} — push it from ${machine}`,
              `Pulled ${repo}, but commit ${diff.base} from ${machine} is still not in your copy — push it from ${machine} first`]
            : [`Pull of ${repo} failed: ${pull.report} · still missing ${short} from ${machine}`,
              `${retryErr.message} · pull failed: ${pull.report}`];
          ctx.addError?.(details.replace(/\s*\n\s*/g, " · "));
          throw new Error(notice);
        }
      }
    });
  };
  return {
    where: "remote",
    id: row.remote.id,
    label,
    key: peerEntryKey(row),
    name: remoteDisplayName(row.remote),
    capabilities: remoteAgentCapabilities(row),
    refusal: () => READ_ONLY,

    ...remoteRecipient(ctx, row),

    retire: async () => { await run({ action: "retire" }); },
    // The state the peer last reported; the peer checks it again.
    canPause: row.remote.state !== "stopped",
    pause: async () => { await run({ action: "pause" }); },
    resume: async () => { await run({ action: "resume" }); },
    // `N`, `!` and `r` (plan Phase 10): the local notices, naming the agent by
    // its label; a refusal or failure, the peer's included, is the local
    // `… failed: <reason>` notice.
    nickname: row.remote.nickname,
    setNickname: async (nickname) => {
      try {
        await ctx.runRemoteRowChange(row, { action: "nickname", nickname });
      } catch (err) {
        ctx.setNotice(`Nickname failed: ${errorMessage(err)}`, "error");
        return;
      }
      ctx.setNotice(nickname === null ? `Cleared nickname for ${label}` : `Nicknamed ${label} "${nickname}"`, "info");
    },
    nuke: async () => {
      let warnings: string;
      try {
        ({ output: warnings } = await ctx.runRemoteRowChange(row, { action: "nuke" }));
      } catch (err) {
        ctx.setNotice(`Nuke failed: ${errorMessage(err)}`, "error");
        return;
      }
      // The peer's reply output is the teardown's warnings, as a retire's is.
      showTeardownResult(ctx, `Nuked ${label}`, warnings);
    },
    // The peer computes the candidates with its own picker's rule and order;
    // the reassign revalidates the pick there (SPEC §20.4).
    reassignCandidates: (open) => {
      ctx.readRemoteReassignCandidates(row).then(
        (candidates) => open(candidates),
        (err) => ctx.setNotice(errorMessage(err), "error"),
      );
    },
    reassign: async (manager) => {
      try {
        await ctx.runRemoteRowChange(row, { action: "reassign", manager });
      } catch (err) {
        ctx.setNotice(`Reassign failed: ${errorMessage(err)}`, "error");
        return;
      }
      ctx.setNotice(`Reassigned ${label} → ${manager ?? "root"}`, "info");
    },
    // A peer's answer opens its dialog only if nothing else did meanwhile and the row is still selected.
    canOpenResult: () => !ctx.dialog && isRemoteRowSelected(ctx, row),
    mergeCheck: () => run({ action: "merge", checkOnly: true }),
    merge: async (keep) => { await run({ action: "merge", keep }); },
    readSpawnCapability: () => ctx.runRemotePermissions(row, {}).then(
      ({ canSpawnChildren }) => canSpawnChildren,
      (err) => {
        ctx.setNotice((err as Error).message, "error");
        return null;
      },
    ),
    changePermission: (change) => ctx.runRemotePermissions(row, change).then(
      ({ notifyError }) => ({ ok: true, ...(notifyError !== undefined && { notifyError }) }),
      (err) => ({ ok: false, error: (err as Error).message }),
    ),
    // Its machine picks the branch, by its own setting for the repo, and sends only the commit.
    diffDirectory: () => diffCopy("main").then(({ cwd, diff }) => ({ cwd, ref: diff.base, label: `merge-base on ${row.peerName}` })),
    diffVsManager: () => diffCopy("manager").then(({ cwd, diff }) => {
      if (!diff.manager) throw new Error("Malformed agent-diff header");
      const { ref } = diff.manager;
      return { cwd, ref, label: ref === SHARED_CHECKOUT_DIFF_REF ? SHARED_CHECKOUT_HEAD_LABEL : ref };
    }),
    openTerminal: () => {
      // A local tmux session running `ib peer attach` (SPEC §20.5), under the
      // startup decision the dashboard's other peer requests use.
      const denial = ctx.peerService ? ctx.peerService.remoteStartDenial : "Remote terminals are unavailable";
      if (denial !== null) { ctx.setNotice(remoteTerminalDenial(denial), "error"); return false; }
      void openRemoteTerminal({
        peerId: row.peerId, peerName: row.peerName, repo: row.remote.repoRegistryName, agent: row.remote.id,
      }).then((result) => ctx.setNotice(result.message, result.ok ? "info" : "error"));
      return true;
    },
    snapshot: async (width) => {
      // Its machine saves the snapshot; this machine's copy is named from
      // validated values only, never from the reply (remote-snapshot.ts).
      const source = { peerId: row.peerId, repo: row.remote.repoRegistryName, id: row.remote.id };
      const sent = clampSnapshotWidth(width);
      try {
        // Refused before any request: a copy could not be named.
        remoteSnapshotPrefix(source);
        const reply = await ctx.runRemoteSnapshot(row, sent);
        const copy = await saveRemoteSnapshotCopy(source, reply, sent);
        return {
          name: copy.name,
          state: copy.state,
          saveNote: async (note) => {
            try {
              // On its machine first, as the local note writes the debug-logs copy first.
              await ctx.runRemoteSnapshotNote(row, reply.name, note);
              await saveRemoteSnapshotCopyNote(copy.notePaths, note);
              return null;
            } catch (err) {
              return `Note save error: ${err instanceof Error ? err.message : String(err)}`;
            }
          },
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        ctx.setNotice(reason === NO_TMUX_OUTPUT ? reason : `Snapshot error: ${reason}`, "error");
        return null;
      }
    },
    prepareAnswer: (text, answer) => answer(text),
    sendAnswer: (text, controls) => sendRemote(ctx, row, text, controls),
    select: () => ctx.agentTree.selectAgentByKey(peerEntryKey(row)),
  };
}

/** The repo `a` opens the New Agent form for (SPEC §20.5 "New Agent dialog"). */
export interface NewAgentRepo {
  /** This machine's repo of that registry name, or null when it is not registered here. */
  readonly local: RepoEntry | null;
  readonly registryName: string;
  readonly displayName: string;
}

/** What Clone here clones: the repo a peer reports for a remote-only header (SPEC §20.5). */
export type CloneSource = Pick<RemoteRepoHeaderEntry, "peerName" | "repoName" | "repoRegistryName" | "remoteUrl" | "remoteUrlPeer" | "relPath">;

/**
 * The selected remote row as handlers see it (SPEC §20.5): what it allows,
 * and the parts of it a handler can act on. Each part is null on a row that
 * does not have it.
 */
export interface RemoteRowHandle extends RowAccess {
  /** A remote agent's handle. */
  readonly agent: AgentHandle | null;
  /** Where `s` sends: a remote agent, or a peer's system coordinator. */
  readonly recipient: MessageRecipient | null;
  /**
   * The repo `a` opens the New Agent form for: a remote agent's or a
   * remote-only header's registry name, with this machine's repo of that name
   * for a remote agent. Null on a peer coordinator, which uses the local rule.
   */
  readonly newAgentRepo: NewAgentRepo | null;
  /** Clone here's source: a remote-only header's. */
  readonly cloneSource: CloneSource | null;
}

/** The selected remote row's handle, or null for a local row or no selection. */
export function selectedRemoteRow(ctx: HandleCtx): RemoteRowHandle | null {
  const row = ctx.remoteSelection;
  if (!row) return null;
  switch (row.kind) {
    case "remote-agent": {
      const agent = remoteAgentHandle(ctx, row);
      // Registry names match across machines ignoring case (SPEC §20.5), so
      // the form offers this machine too when the repo is registered here.
      const registryName = row.remote.repoRegistryName;
      const local = ctx.repos.find(r => r.name.toLowerCase() === registryName.toLowerCase()) ?? null;
      return {
        capabilities: agent.capabilities, refusal: agent.refusal,
        agent, recipient: agent,
        newAgentRepo: { local, registryName, displayName: local ? repoDisplayName(local) : row.remote.repoName },
        cloneSource: null,
      };
    }
    case "remote-repo-header":
      return {
        ...REMOTE_REPO_HEADER_ACCESS,
        agent: null, recipient: null,
        newAgentRepo: { local: null, registryName: row.repoRegistryName, displayName: row.repoName },
        cloneSource: row,
      };
    case "remote-coordinator":
      return { ...PEER_COORDINATOR_ACCESS, agent: null, recipient: remoteRecipient(ctx, row), newAgentRepo: null, cloneSource: null };
  }
}

/**
 * The Agents tree's selected agent, local or remote, or null for anything
 * else (a header, a coordinator, no selection). A remote selection never
 * resolves to a local agent.
 */
export function selectedAgentHandle(ctx: HandleCtx): AgentHandle | null {
  const remote = selectedRemoteRow(ctx);
  if (remote) return remote.agent;
  const agent = ctx.agentTree.selectedAgent;
  return agent ? localAgentHandle(ctx, agent) : null;
}

/**
 * What the effective selection allows: a remote row's own set (a remote
 * agent's handle, a remote-only header's, a peer coordinator's), or a local
 * row's (every capability).
 */
export function selectedRowAccess(ctx: HandleCtx): RowAccess {
  return selectedRemoteRow(ctx) ?? LOCAL_ROW_ACCESS;
}

/**
 * The local agent that asked `q`: the tree's agent with the question's id in
 * the question's repo (an id is unique only per repo, SPEC §17.1), or null. A
 * peer's question has none, even when this machine has the same path and id.
 */
function questionAgent(ctx: HandleCtx, q: PendingQuestion): Agent | null {
  if (q.peer) return null;
  const entry = ctx.agentTree.flatList.find(
    (f) => f.kind === "agent" && f.agent.id === q.agent && f.agent.repoPath === q.repoPath,
  );
  return entry?.kind === "agent" ? entry.agent : null;
}

/** Acknowledge a question in `repoPath`; resolves to the failure's reason, or undefined. */
async function acknowledgeLocal(repoPath: string, id: string): Promise<string | undefined> {
  const result = await acknowledgeQuestion(repoPath, id);
  return result.ok ? undefined : result.stderr || result.stdout;
}

/**
 * Acknowledge a peer's question on the machine that owns it (SPEC §20.5); it
 * leaves the list at once. Resolves to the failure's reason, or undefined.
 */
async function acknowledgePeer(ctx: HandleCtx, peer: NonNullable<PendingQuestion["peer"]>, id: string): Promise<string | undefined> {
  try {
    await ctx.acknowledgePeerQuestion(peer, id);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The agent that asked a listed question (SPEC §20.5 "Questions"), on this machine or a paired one. */
export interface QuestionAsker {
  /** The asker as the answer dialog and the notices name it: `<id>`, or `<machine>/<id>` for a peer's question. */
  readonly label: string;
  /** Its handle, or null when its row is not in the tree. */
  readonly handle: AgentHandle | null;
  /**
   * Acknowledge the question where it was asked; resolves to the failure's
   * reason, or undefined. A local question is acknowledged in its asker's
   * repo, so this is null when the asker is not in the tree. A peer's is
   * acknowledged on its machine by the peer and repo it names, which needs no
   * row.
   */
  readonly acknowledge: (() => Promise<string | undefined>) | null;
}

/** Who asked `q`: the agent on this machine, or on the paired machine that asked (SPEC §20.5). */
export function questionAsker(ctx: HandleCtx, q: PendingQuestion): QuestionAsker {
  const peer = q.peer;
  if (peer) {
    const row = ctx.agentTree.remoteAgentRow(peer.id, peer.repo, q.agent);
    return {
      label: `${peer.name}/${q.agent}`,
      handle: row && remoteAgentHandle(ctx, row),
      acknowledge: () => acknowledgePeer(ctx, peer, q.id),
    };
  }
  const agent = questionAgent(ctx, q);
  return {
    label: q.agent,
    handle: agent && localAgentHandle(ctx, agent),
    acknowledge: agent && (() => acknowledgeLocal(agent.repoPath, q.id)),
  };
}
