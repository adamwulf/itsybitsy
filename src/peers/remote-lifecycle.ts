import type { detectAgentStates, readRepoAgents } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import type {
  mergeAgent, mergeCheckAgent, retireAgent, rehireAgent, resumeAgent, pauseAgent, renameAgent, nukeAgent, reassignAgent,
} from "../ib-commands";
import { isStoredRepoName, type listRepos } from "../registry";
import { resolveAgentTarget } from "../resolve-target";
import { isValidAgentId } from "../validation";
import { pushFailedNotice } from "../push-failure";
import { isRemoteManagerId, revalidateReassign } from "./remote-reassign";
import { singleLine } from "./single-line";

export type RemoteLifecycleAction = "merge" | "retire" | "rehire" | "resume" | "pause" | "nickname" | "nuke" | "reassign";

/**
 * The actions only a paired dashboard sends (`N`, `!`, `r`; plan Phase 10).
 * The CLI has no remote form of them, and the peer-outbox handoff refuses
 * them: `nuke` is a user-only command (SPEC §1.8), and the handoff skips the
 * dashboard's caller decision.
 */
export const DASHBOARD_ONLY_LIFECYCLE_ACTIONS: ReadonlySet<RemoteLifecycleAction> = new Set(["nickname", "nuke", "reassign"] satisfies RemoteLifecycleAction[]);

/** The actions the CLI's peer-outbox handoff carries: every one but {@link DASHBOARD_ONLY_LIFECYCLE_ACTIONS}. */
export type HandoffLifecycleAction = Exclude<RemoteLifecycleAction, "nickname" | "nuke" | "reassign">;

/** The longest `nickname` a request may carry; the receiver's renameAgent validates the rest. */
export const REMOTE_NICKNAME_MAX_CHARS = 128;

export interface RemoteLifecycleRequest {
  action: RemoteLifecycleAction;
  id: string;
  /** Machine/agent rehire can search all registered archives. */
  repo?: string;
  force?: boolean;
  keep?: boolean;
  checkOnly?: boolean;
  /** `nickname` only, and required there: the nickname to set, or null to clear it. */
  nickname?: string | null;
  /** `reassign` only, and required there: the new manager's id, or null to make the agent a root. */
  manager?: string | null;
}

/** The trusted-link opt-in, supplied only by the requesting dashboard. */
export interface LifecycleWireRequest extends RemoteLifecycleRequest {
  pushToken?: string;
}

export type MergePushResult = { status: "pushed" } | { status: "failed"; failure: string };
export type DashboardMergePushResult = MergePushResult | { status: "unavailable" };

export type MergePushNotification = { token: string; repo: string; id: string } & MergePushResult;

export interface LifecycleWireReply extends RemoteLifecycleOutcome {
  pushPending?: true;
}

/** A change `N`, `!` or `r` makes on a remote agent: the dashboard-only action and its own field. */
export type RemoteRowChange =
  | { action: "nickname"; nickname: string | null }
  | { action: "nuke" }
  | { action: "reassign"; manager: string | null };

/** What a lifecycle command reports to the machine that asked for it (SPEC §20.4). */
export interface RemoteLifecycleOutcome {
  output: string;
  /**
   * A merge whose push after merging (`merge.pushAfterMerge`, SPEC.md §3.4)
   * failed on the machine that ran it: one `<remote>: <git error>` entry per
   * remote (src/push-failure.ts). The merge itself succeeded.
   */
  pushFailure?: string;
  /** A closing merge's teardown warnings. */
  warnings?: string;
  /** Teardown failed after an eligible merge landed and a push was scheduled. */
  cleanupError?: string;
}

export interface DashboardLifecycleOutcome extends RemoteLifecycleOutcome {
  backgroundPush?: Promise<DashboardMergePushResult>;
}

export interface AcceptedLifecycleOutcome extends RemoteLifecycleOutcome {
  backgroundPush?: Promise<MergePushResult>;
}

export const lifecyclePast = {
  merge: "merged", retire: "retired", rehire: "rehired", resume: "resumed", pause: "paused",
  nickname: "nicknamed", nuke: "nuked", reassign: "reassigned",
} as const satisfies Record<RemoteLifecycleAction, string>;
export const lifecycleTimeout = (action: RemoteLifecycleAction) => action === "merge" ? 120_000 : 30_000;

const isLifecycleAction = (action: unknown): action is RemoteLifecycleAction => typeof action === "string" && Object.hasOwn(lifecyclePast, action);

const isPushToken = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export function parseLifecycleWireRequest(raw: Record<string, unknown>): LifecycleWireRequest {
  const request = parseLifecycleRequest(raw);
  const { pushToken } = raw;
  if (pushToken === undefined) return request;
  if (!isPushToken(pushToken) || request.action !== "merge" || request.checkOnly) throw new Error("Invalid merge push token");
  return { ...request, pushToken };
}

export function parseMergePushNotification(raw: Record<string, unknown>): MergePushNotification {
  const { token, repo, id, status, failure } = raw;
  if (!isPushToken(token) || !isStoredRepoName(repo) || repo.includes("\0") || typeof id !== "string" || !isValidAgentId(id)) {
    throw new Error("Invalid merge push notification target");
  }
  if (status === "failed" && typeof failure === "string" && failure.trim()) return { token, repo, id, status, failure };
  if (status === "pushed" && failure === undefined) return { token, repo, id, status };
  throw new Error("Invalid merge push notification result");
}

export function parseLifecycleRequest(raw: Record<string, unknown>): RemoteLifecycleRequest {
  const { action, id, repo, keep, checkOnly, force, nickname, manager } = raw;
  if (!isLifecycleAction(action)) throw new Error("Unknown lifecycle action");
  if (typeof id !== "string" || !id.trim() || id.includes("/") || id.startsWith("@") || /[\p{Cc}\p{Cf}]/u.test(id) ||
      (action !== "rehire" && !isValidAgentId(id))) throw new Error("Invalid agent id");
  if (repo !== undefined && (!isStoredRepoName(repo) || repo.includes("\0"))) throw new Error("Invalid repo registry name");
  if (repo === undefined && action !== "rehire") throw new Error("A registered repo is required");
  if ((force !== undefined && typeof force !== "boolean") ||
      (keep !== undefined && typeof keep !== "boolean") ||
      (checkOnly !== undefined && typeof checkOnly !== "boolean")) throw new Error("Invalid lifecycle options");
  if (action !== "merge" && (keep !== undefined || checkOnly !== undefined)) throw new Error("Keep and checkOnly apply only to merge");
  // The dashboard-only actions carry only their own field; force is the CLI's.
  if (DASHBOARD_ONLY_LIFECYCLE_ACTIONS.has(action) && force !== undefined) throw new Error(`Force does not apply to ${action}`);
  if (action === "nickname") {
    if (nickname !== null && (typeof nickname !== "string" || nickname.length > REMOTE_NICKNAME_MAX_CHARS || /[\p{Cc}\p{Cf}]/u.test(nickname))) {
      throw new Error("Invalid nickname: a string or null is required");
    }
  } else if (nickname !== undefined) throw new Error("Nickname applies only to nickname");
  if (action === "reassign") {
    if (manager !== null && !isRemoteManagerId(manager)) throw new Error("Invalid manager: an agent id or null is required");
  } else if (manager !== undefined) throw new Error("Manager applies only to reassign");
  return {
    action, id, repo, keep, checkOnly, force,
    ...(action === "nickname" && { nickname: nickname as string | null }),
    ...(action === "reassign" && { manager: manager as string | null }),
  };
}

/**
 * A lifecycle request read from the peer outbox (the CLI's handoff): one of
 * the CLI's actions. The dashboard-only ones are refused before anything is
 * sent, since the handoff skips the dashboard's caller decision.
 */
export function parseHandoffLifecycleRequest(raw: Record<string, unknown>): RemoteLifecycleRequest & { action: HandoffLifecycleAction } {
  const request = parseLifecycleRequest(raw);
  if (DASHBOARD_ONLY_LIFECYCLE_ACTIONS.has(request.action)) throw new Error(dashboardOnlyRefusal(request.action));
  return request as RemoteLifecycleRequest & { action: HandoffLifecycleAction };
}

/** The handoff's refusal of a dashboard-only action. */
export const dashboardOnlyRefusal = (action: RemoteLifecycleAction) => `Remote ${action} runs only from the ib watch dashboard`;

export class AmbiguousRemoteRehire extends Error {
  constructor(reason: string, readonly candidates: { repo: string; id: string }[]) { super(reason); }
}

export interface RemoteLifecycleDeps {
  listRepos: typeof listRepos;
  mergeAgent: typeof mergeAgent;
  mergeCheckAgent: typeof mergeCheckAgent;
  retireAgent: typeof retireAgent;
  rehireAgent: typeof rehireAgent;
  resumeAgent: typeof resumeAgent;
  pauseAgent: typeof pauseAgent;
  renameAgent: typeof renameAgent;
  nukeAgent: typeof nukeAgent;
  reassignAgent: typeof reassignAgent;
  /** One repo's agents, read from its agents directory without starting a process: a reassign's revalidation reads them. */
  readRepoAgents: typeof readRepoAgents;
  detectAgentStates: typeof detectAgentStates;
  /** This machine's name, as its peers know it: a failed push's retry hint names it. */
  machine: string;
  notice(message: string, kind: "info" | "error"): void;
}

export async function acceptRemoteLifecycle(request: LifecycleWireRequest, readPeerName: () => Promise<string | null>, deps: RemoteLifecycleDeps, log: (line: string) => void): Promise<AcceptedLifecycleOutcome> {
  const { action, repo, id } = request;
  let repos = await deps.listRepos();
  if (repo !== undefined) {
    repos = repos.filter(entry => entry.name.toLowerCase() === repo.toLowerCase());
    if (repos.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  }
  const { agent, error, candidates } = await resolveAgentTarget(id, repos, "/", action === "rehire" ? "rehire" : "agent", true);
  if (candidates && error) throw new AmbiguousRemoteRehire(error, candidates);
  if (!agent) throw new Error(error ?? `Agent not found: ${id}`);
  if (isCoordinatorType(agent.meta.agentType)) throw new Error("Remote coordinators are read-only");
  // The manager the requester's picker offered may have changed since: check
  // it against the repo as it is on disk now, right before the write.
  if (action === "reassign") await revalidateReassign(agent, request.manager ?? null, deps.readRepoAgents);
  const peer = await readPeerName();
  if (peer === null) throw new Error("Machine is no longer paired");
  const merged = `${peer} merged ${agent.id} in ${agent.repoRegistryName}`;
  type PushResult = { report: string | null; failure?: string };
  let scheduledPush: Promise<PushResult> | undefined;
  const recordPush = ({ report, failure }: PushResult): MergePushResult => {
    if (report !== null && !failure) return { status: "pushed" };
    const detail = failure || "No result from the scheduled push";
    log(singleLine(`${merged} · push failed: ${detail}`));
    deps.notice(pushFailedNotice(merged, detail), "error");
    return { status: "failed", failure: detail };
  };
  // --force is accepted by the local commands. None of their native operations prompts.
  let result;
  switch (action) {
    case "merge":
      try {
        result = request.checkOnly
          ? await deps.mergeCheckAgent(agent)
          : await deps.mergeAgent(agent, agent.repoPath, {
            keep: !!request.keep, _peerRequest: { machine: deps.machine },
            ...(request.pushToken && {
              onBackgroundPush: (push: Promise<PushResult>) => {
                scheduledPush = push.catch(err => ({ report: null, failure: (err instanceof Error ? err.message : String(err)) || "Unknown push error" }));
              },
            }),
          });
      } catch (err) {
        if (!scheduledPush) throw err;
        result = { ok: false, exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
      }
      break;
    case "retire": result = await deps.retireAgent(agent); break;
    case "rehire": result = await deps.rehireAgent(agent.id, { repoPath: agent.repoPath }); break;
    case "resume":
      await deps.detectAgentStates([agent], { reap: true });
      result = await deps.resumeAgent(agent);
      break;
    case "pause":
      // Read-only: the agent is read with state "unknown", and pauseAgent
      // refuses only one it sees as stopped.
      await deps.detectAgentStates([agent]);
      result = await deps.pauseAgent(agent);
      break;
    // The local `N`, `!` and `r` commands (src/tui/agent-handle.ts), with their own validation.
    case "nickname": result = await deps.renameAgent(agent, request.nickname ?? null); break;
    case "nuke": result = await deps.nukeAgent(agent); break;
    case "reassign": result = await deps.reassignAgent(agent, request.manager ?? null); break;
  }
  // A scheduled push proves the commit landed even if cleanup failed. Keep
  // the error and the later push outcome independently visible.
  const backgroundPush = scheduledPush?.then(recordPush);
  if (!result.ok) {
    const detail = result.stderr || result.stdout || `Remote ${action} failed`;
    if (!backgroundPush) throw new Error(detail);
    const notice = `${merged} · cleanup failed: ${detail}`;
    log(singleLine(notice));
    deps.notice(notice, "error");
    return { output: result.stdout, cleanupError: detail, backgroundPush };
  }
  if (request.checkOnly) return { output: result.stdout || result.stderr || "(no output)" };
  // This machine's own push after the merge, read from its own config; the
  // requester never says whether to push.
  const pushFailure = result.pushFailure;
  const done = request.keep && result.stdout.startsWith("Nothing to merge:")
    ? `${peer} checked ${agent.id} in ${agent.repoRegistryName}: ${result.stdout}`
    : `${peer} ${lifecyclePast[action]} ${agent.id} in ${agent.repoRegistryName}`;
  // The log keeps git's whole error, on one line; the one-row notice drops
  // its `To <url>` and `hint:` lines, and is an alert when the push failed.
  log(singleLine(pushFailure ? `${done} · push failed: ${pushFailure}` : done));
  deps.notice(pushFailure ? pushFailedNotice(done, pushFailure) : done, pushFailure ? "error" : "info");
  if (!pushFailure) return {
    output: request.keep ? result.stdout : result.stderr,
    ...(action === "merge" && !request.keep && result.stderr && { warnings: result.stderr }),
    ...(backgroundPush && { backgroundPush }),
  };
  // mergeAgent's stdout ends with the push's status lines and a warning whose
  // retry hint names this machine (_peerRequest). --keep's output is that
  // stdout already. A closing merge's output is its teardown warnings, so the
  // stdout joins them, for a requester that does not read pushFailure (the
  // CLI, an older install); the warnings also go apart, for the requesting
  // dashboard's cleanup-warnings dialog.
  if (request.keep) return { output: result.stdout, pushFailure };
  const output = [result.stderr, result.stdout].filter(Boolean).join("\n");
  return { output, pushFailure, ...(result.stderr ? { warnings: result.stderr } : {}) };
}
