import * as runtimeNames from "./runtime-names";
/**
 * Watchdog lifecycle broker — how a SANDBOXED agent retires, merges or rehires
 * a child agent.
 *
 * A sandboxed manager cannot do this work itself. Its profile grants its own
 * agent dir, its worktree, the repo's git dir and `<repo>/.itsybitsy/agents`,
 * but NOT the main repo root or `<repo>/.itsybitsy/archive`. The lifecycle code
 * runs `git -C <main repo> ...` (which dies with `Unable to read current working
 * directory: Operation not permitted`) and moves the agent into the archive or
 * reads it back, so a direct `ib retire`, `ib merge` or `ib rehire` fails inside
 * the sandbox.
 *
 * The answer is the one `ib new-agent` already uses (spawn-broker.ts): the
 * agent's WATCHDOG runs unsandboxed, so the sandboxed command hands it the
 * request and waits. The queue, the file format and the at-most-once handling
 * are the spawn broker's; a request that carries an `op` field is a lifecycle
 * request and is dispatched here (except `op: "ask"`, which is ask-broker.ts,
 * and `op: "send"`, which is send-broker.ts).
 *
 *   sandboxed `ib retire <id>`  ──request.json──▶  the caller's own watchdog
 *        (client, this file)                        (server, this file)
 *                               ◀──result.json───   runs the normal retireAgent()
 *
 * Worktree agents with ItsyBitsy sandboxing use the queue. Attributed callers
 * using a direct merge or retire handler still need a verified relationship
 * to the target. Direct agent merges also need a verified destination.
 *
 * Trust model: the request is untrusted DATA and carries only an op and a target
 * id. The watchdog takes the caller's identity from its own agent (verified
 * against the sealed record, as for a spawn) and applies the SAME rule the
 * PreToolUse hook applies to a direct command — `checkManagerCommandAccess`:
 * only the target's manager or spawner (or the repo's coordinator) may act on
 * it. The hook alone is not enough here, because a sandboxed agent can write a
 * request file without running `ib`.
 *
 * Every agent can write its OWN meta.json, and the seal covers only
 * `agentType`, `canSpawnChildren`, `paths` and `sandbox`. So nothing here trusts
 * an unsealed field of the requester's meta:
 *   - the target is the directory entry named exactly by the request, whose
 *     meta.json carries the same id — `meta.id` alone identifies nothing;
 *   - an agent is never its own target (its `manager` field is its own to
 *     write), compared by directory as well as by id;
 *   - the rule gets the verified meta and does not read the file again;
 *   - a merge is aimed at `<agentDir>/repo`, never where `meta.worktree`
 *     points, and the request cannot name a directory;
 *   - a rehire is authorized from the archive of the requester's repo only.
 * The target must be in the requester's own repo.
 *
 * Known limitations (SPEC-SANDBOX §4C.7):
 *   - The rule reads `manager` / `spawned_by` from the TARGET's meta.json, and
 *     the seal does not cover them. The target itself can write them, and they
 *     are copied into its archive when it is retired; a spawner can write them
 *     for any agent in its repo. So an agent can hand itself to any other agent
 *     in the repo, and a spawner can take any agent. What the broker does NOT
 *     trust is the REQUESTER's own file.
 *   - The `<agentDir>/repo` check is check-then-use: the requester can swap the
 *     directory for a symlink after the check, while the merge runs.
 */

import { sameRepoPath } from "./repo-identity";
import { randomBytes } from "crypto";
import { lstat, realpath } from "fs/promises";
import { isCodexBackedCli, metadataCli } from "./agent-cli";
import { basename, join, resolve } from "path";
import { readBrokerTargetAgents, type Agent } from "./agents";
import { getCoordinatorAgentId } from "./coordinator";
import {
  hasLiveWatchdog,
  mergeAgent,
  rehireAgent,
  resolveCallerAgentContext,
  retireAgent,
  type IbCommandResult,
  type MergeAgentOptions,
  type ResolvedCallerContext,
} from "./ib-commands";
import { listRepos, repoDisplayName } from "./registry";
import { boundedBrokerTargetReader, brokerAgentDirectory, validBrokerAddress, withReadBrokerLookup } from "./read-broker-context";
import { isSandboxedProcess } from "./sandbox-detect";
import { CallerRegistryReadError, hasGitWorktreeBacklink } from "./no-worktree-caller";
import {
  brokerFail,
  isSameDirectory,
  resolveRoutedCaller,
  submitWatchdogRequest,
  verifyBrokerRequester,
  type SpawnClientDeps,
  type SpawnServerDeps,
} from "./spawn-broker";
import { isValidAgentId, isValidPeerSenderIdSegment } from "./validation";

/** The commands a sandboxed agent hands to its watchdog. */
export const LIFECYCLE_OPS = ["retire", "merge", "rehire"] as const;
export type LifecycleOp = (typeof LIFECYCLE_OPS)[number];

/**
 * How long a sandboxed lifecycle command waits for its watchdog. Longer than a
 * spawn: a teardown captures tmux, stops the agent and removes a whole worktree.
 * Kept under the 120s default tool timeout so the agent gets this command's own
 * "may still finish" message instead of a killed tool call.
 */
export const LIFECYCLE_CLIENT_TIMEOUT_MS = 100_000;

const REQUEST_FIELDS = new Set(["v", "id", "op", "target", "keep", "resolveAddress"]);

export interface LifecycleRequest {
  v: 1;
  id: string;
  op: LifecycleOp;
  target: string;
  /** Merge and retire can resolve the original local address in the watchdog. */
  resolveAddress?: true;
  /** `ib merge --keep`; valid for `merge` only. */
  keep?: boolean;
}

/** What the CLI asks for; the request id is added by the client. */
export type LifecycleCommand =
  | { op: "retire"; target: string; resolveAddress?: true }
  | { op: "merge"; target: string; resolveAddress?: true; keep?: boolean }
  | { op: "rehire"; target: string };

type ParsedLifecycleRequest = { ok: true; request: LifecycleRequest } | { ok: false; error: string };

/** Rehire can carry an unresolved archive address. Only the resolved id becomes a path. */
function validLifecycleTarget(op: unknown, target: string, resolveAddress?: true): boolean {
  if (resolveAddress) {
    const parts = target.split("/");
    return validBrokerAddress(target) && parts.length <= 3 && parts.every(part => part !== "" && part !== "." && part !== "..");
  }
  if (isValidAgentId(target)) return true;
  if (op !== "rehire" || /[\p{Cc}\p{Cf}]/u.test(target)) return false;
  const parts = target.split("/");
  return parts.length <= 3 && parts.every((s) => s !== "" && s !== "." && s !== "..") &&
    (isValidAgentId(parts.at(-1)!) || (parts.length === 1 && target.startsWith("@")));
}

/** Strictly parse an untrusted request; only the allowlisted fields survive. */
export function parseLifecycleRequest(text: string, expectedId: string): ParsedLifecycleRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "lifecycle request is not valid JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "lifecycle request must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!REQUEST_FIELDS.has(key)) return { ok: false, error: `lifecycle request has unsupported field '${key}'` };
  }
  if (obj.v !== 1) return { ok: false, error: "unsupported lifecycle request version" };
  if (obj.id !== expectedId) return { ok: false, error: "lifecycle request id does not match its file name" };
  if (typeof obj.op !== "string" || !(LIFECYCLE_OPS as readonly string[]).includes(obj.op)) {
    return { ok: false, error: "lifecycle request has an unsupported op" };
  }
  if (obj.resolveAddress !== undefined && (obj.resolveAddress !== true || obj.op === "rehire")) {
    return { ok: false, error: "lifecycle request has an invalid address mode" };
  }
  if (typeof obj.target !== "string" || !validLifecycleTarget(obj.op, obj.target, obj.resolveAddress)) {
    return { ok: false, error: "lifecycle request has an invalid target" };
  }
  if (obj.keep !== undefined && (obj.op !== "merge" || typeof obj.keep !== "boolean")) {
    return { ok: false, error: "lifecycle request has an invalid keep" };
  }
  return {
    ok: true,
    request: {
      v: 1,
      id: expectedId,
      op: obj.op as LifecycleOp,
      target: obj.target,
      ...(obj.resolveAddress && { resolveAddress: true }),
      ...(obj.keep === true ? { keep: true } : {}),
    },
  };
}

// ── Client (runs inside the sandbox) ─────────────────────────────────────────

/**
 * Ask the calling agent's watchdog to run a lifecycle command, and wait for the
 * answer. Fails at once when the watchdog is not live, and after
 * LIFECYCLE_CLIENT_TIMEOUT_MS when it is live but does not answer.
 */
export async function requestLifecycleViaWatchdog(
  command: LifecycleCommand,
  deps: SpawnClientDeps = {},
): Promise<IbCommandResult> {
  const { op, target } = command;
  const resolveAddress = op === "rehire" ? undefined : command.resolveAddress;
  // `ib rehire` takes the id straight from the command line; refuse a bad one
  // here, with the direct path's message, rather than queue it.
  if (!validLifecycleTarget(op, target, resolveAddress)) return brokerFail(`Invalid agent id: ${target}`);

  let caller: ResolvedCallerContext | null;
  try {
    caller = await (deps.resolveCaller ?? resolveCallerAgentContext)(deps.cwd ?? process.cwd());
  } catch (err) {
    return brokerFail(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!caller || !caller.agentDir || typeof caller.meta.id !== "string") {
    return brokerFail(
      `Error: cannot run 'ib ${op}' from inside the sandbox: this shell is not inside a registered agent, ` +
        `so there is no agent watchdog to ask. Run \`ib ${op}\` from an agent's own worktree.`,
    );
  }
  const callerId = caller.meta.id;

  // Tell "no watchdog" from "slow watchdog" up front, without waiting.
  const live = await (deps.watchdogLive ?? hasLiveWatchdog)(caller.agentDir);
  if (!live) {
    return brokerFail(
      `Error: cannot run 'ib ${op}' from inside the sandbox: the watchdog for '${callerId}' is not running ` +
        `(no fresh heartbeat), and the watchdog is what runs this command for a sandboxed agent. Restart this ` +
        `agent so its watchdog starts, then retry.`,
    );
  }

  // Field order matters for one case: a watchdog that predates this broker
  // parses every request as a spawn and names the first field it does not know.
  const request: LifecycleRequest = {
    v: 1,
    id: randomBytes(16).toString("hex"),
    op,
    target,
    ...(resolveAddress && { resolveAddress }),
    ...(command.op === "merge" && command.keep ? { keep: true } : {}),
  };
  const result = await submitWatchdogRequest(
    caller.agentDir,
    callerId,
    request,
    {
      request: op,
      action: `${op} '${target}'`,
      alreadyStarted: `The watchdog had already started the ${op}, so it may still finish — check \`ib list\`.`,
    },
    deps.timeoutMs ?? LIFECYCLE_CLIENT_TIMEOUT_MS,
    deps,
  );
  if (!result.ok && (result.stderr.includes("spawn request has unsupported field 'op'") ||
      (resolveAddress && result.stderr.includes("lifecycle request has unsupported field 'resolveAddress'")))) {
    return brokerFail(
      `Error: the watchdog for '${callerId}' predates sandboxed 'ib ${op}'. Restart this agent so its ` +
        `watchdog picks up the feature, then retry.`,
    );
  }
  return result;
}

/**
 * The lifecycle-command entry point. A worktree agent inside its ItsyBitsy
 * sandbox routes to the watchdog. Attributed sandboxed callers use the
 * supplied direct handler after authorization. Direct operator callers
 * receive null and resolve their own target.
 */
export async function routeLifecycleThroughWatchdog(
  command: LifecycleCommand,
  deps: SpawnClientDeps = {},
  runDirect?: (agent: Agent, cwd: string) => Promise<IbCommandResult>,
): Promise<IbCommandResult | null> {
  if (!isSandboxedProcess()) return null;
  const cwd = deps.cwd ?? process.cwd();
  const launchDir = process.env.IB_AGENT_DIR;
  const inWorktree = runtimeNames.matchWorktreeCaller(cwd);
  if (command.op === "rehire" || !command.resolveAddress) {
    const caller = await resolveRoutedCaller(deps);
    return caller ? requestLifecycleViaWatchdog(command, { ...deps, resolveCaller: async () => caller }) : null;
  }

  const unknown = () => brokerFail(`Error: cannot verify a sandboxed worktree caller for 'ib ${command.op}'`);
  // A hook may have deferred to this gate. From outside an agent checkout,
  // use ancestry for both shared and worktree actors. A launch hint cannot
  // supply identity, but it rules out treating an unresolved caller as human.
  let caller: ResolvedCallerContext | null;
  try {
    caller = await (deps.resolveCaller ?? resolveCallerAgentContext)(cwd, {
      includeVerifiedWorktree: true, includeWorktreePids: true, worktreeLaunchDir: launchDir,
      requireCompleteLookup: true,
    });
  } catch (err) {
    if (err instanceof CallerRegistryReadError) return brokerFail(`Error: ${err.message}. Retry from an operator terminal if necessary.`);
    return unknown();
  }
  if (!caller) return launchDir !== undefined || inWorktree ? unknown() : null;
  if (launchDir !== undefined && launchDir !== caller.agentDir) return unknown();
  const id = caller.meta.id;
  if (typeof id !== "string" || !isValidPeerSenderIdSegment(id) || caller.agentDir !== runtimeNames.agentDir(caller.repoPath, id)) return unknown();
  if (caller.meta.worktree === false) {
    // Ancestry identifies the caller, without proving how it was launched.
    // A checkout may have been moved after launch, so ENOENT cannot grant
    // operator authority or establish a main-checkout merge destination.
    if (inWorktree && inWorktree[2] === caller.meta.id && sameRepoPath(inWorktree[1]!, caller.repoPath)) return unknown();
    try {
      await lstat(join(caller.agentDir, "repo"));
      return unknown();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return unknown();
    }
    if (!runDirect) return unknown();
    return runAuthorizedLifecycleDirect(command, caller, id, runDirect, null);
  }
  if (!isValidAgentId(id) || caller.meta.worktree !== true || !await hasGitWorktreeBacklink(caller, true)) return unknown();
  if ((caller.meta.sandbox as { enabled?: unknown } | undefined)?.enabled !== false) {
    return requestLifecycleViaWatchdog(command, { ...deps, resolveCaller: async () => caller });
  }
  const cli = metadataCli(caller.meta.model);
  if (!runDirect || !cli || !isCodexBackedCli(cli)) return unknown();
  return runAuthorizedLifecycleDirect(command, caller, id, runDirect, join(caller.agentDir, "repo"));
}

/** The direct handler receives the exact approved target and runs inside
 * the caller's sandbox. A merge also needs a verified destination. */
async function runAuthorizedLifecycleDirect(
  command: Extract<LifecycleCommand, { op: "merge" | "retire" }>, caller: ResolvedCallerContext, id: string,
  run: (agent: Agent, cwd: string) => Promise<IbCommandResult>, worktree: string | null,
): Promise<IbCommandResult> {
  const { op, target } = command;
  if (!validLifecycleTarget(op, target, true)) return brokerFail(`Invalid agent id: ${target}`);
  const resolved = await resolveActiveLifecycleAddress(op, target, caller.repoPath);
  if (!resolved.agent) return brokerFail(resolved.error ?? `Agent not found: ${target}`);
  const agent = resolved.agent;
  if (id === agent.id || await isSameDirectory(agent.storageDir!, caller.agentDir)) return brokerFail(`Error: '${id}' cannot ${op} itself`);
  // An attributed caller's mutable role cannot grant coordinator authority.
  const denied = await authorizeLifecycle(op, agent.id, id, runtimeNames.agentsDir(caller.repoPath), { ...caller.meta, agentType: undefined }, agent);
  if (denied) return brokerFail(denied);
  if (op === "merge" && worktree === null) {
    return brokerFail("Error: cannot verify this agent's merge destination. Run the merge from an operator terminal in the target repository.");
  }
  return run(agent, worktree ?? caller.repoPath);
}

// ── Server (runs in the unsandboxed watchdog) ────────────────────────────────

export interface LifecycleServerDeps {
  /** Returns the deny reason, or null when the caller may run `op` on the target. */
  authorize?: (
    op: LifecycleOp,
    targetId: string,
    callerId: string,
    agentsDir: string,
    callerMeta: Record<string, unknown>,
  ) => Promise<string | null>;
  findAgent?: (repoPath: string, agentId: string) => Promise<Agent | null>;
  retire?: (agent: Agent) => Promise<IbCommandResult>;
  merge?: (agent: Agent, targetDir: string, options: MergeAgentOptions) => Promise<IbCommandResult>;
  rehire?: (agentId: string, opts: { repoPath: string }) => Promise<IbCommandResult>;
}

/**
 * The rule for a direct command, reused: the PreToolUse hook's manager rule, so
 * the brokered and the direct path cannot disagree about who may act on an
 * agent. It is called with structured arguments (a synthesized command line
 * would be re-parsed, and a target such as `-v` would read as a flag and skip
 * the rule), with the VERIFIED caller meta (the rule must not read the caller's
 * file again after the seal check), and, for a rehire, against the archive of
 * the requester's repo only (an active record is something a spawner can write).
 */
async function authorizeLifecycle(
  op: LifecycleOp,
  targetId: string,
  callerId: string,
  agentsDir: string,
  callerMeta: Record<string, unknown>,
  targetAgent?: Agent,
): Promise<string | null> {
  const { checkManagerCommandAccess } = await import("./hooks/agent-path");
  const decision = await checkManagerCommandAccess(op, targetId, callerId, agentsDir, {
    callerMeta,
    ownArchiveOnly: op === "rehire",
    targetAgent,
  });
  return decision ? decision.reason : null;
}

/**
 * Resolve an exact agent id inside one repository only. The record must be the
 * one stored in the directory ENTRY named exactly `agentId`, and its own
 * `meta.id` must say the same. `meta.id` alone is not an identity: an agent can
 * write its own meta.json. The reader lists real directories under their
 * on-disk names, so neither a case variant of an id (macOS volumes are
 * case-insensitive), nor a symlink, nor a record that claims another agent's
 * id can match.
 */
async function findAgentInRepo(repoPath: string, agentId: string): Promise<Agent | null> {
  const repo = (await listRepos()).find((entry) => sameRepoPath(entry.path, repoPath));
  const name = repo ? repoDisplayName(repo) : basename(repoPath);
  const { agents } = await readBrokerTargetAgents([{ path: repoPath, name }]);
  const directory = runtimeNames.agentDir(repoPath, agentId);
  return agents.find(agent => agent.storageDir === directory && agent.id === agentId && !agent.metadataError) ?? null;
}

async function resolveActiveLifecycleAddress(op: "merge" | "retire", target: string, repoPath: string, signal?: AbortSignal) {
  const { resolveAgentTarget } = await import("./resolve-target");
  const ownOnly = new Error(`A sandboxed agent can ${op} only agents in its own repo`);
  try {
    return await withReadBrokerLookup(signal, async stop => {
      const root = await realpath(repoPath);
      const repos = await listRepos();
      const readTargets = boundedBrokerTargetReader(stop);
      const registered = repos.filter(repo => sameRepoPath(repo.path, root));
      const visible = registered.length ? repos.map(repo => registered.includes(repo) ? { ...repo, path: root } : repo)
        : [...repos, { path: root, name: basename(root) }];
      const coordinatorIds = new Set([root, ...registered.map(repo => repo.path)]
        .flatMap(path => [getCoordinatorAgentId(path), basename(path)]));
      const match = await resolveAgentTarget(target, visible, root, "agent", false, false, async inputs => {
        if (inputs.some(input => input.path !== root)) throw ownOnly;
        const { agents, errors } = await readTargets(inputs);
        const verified = agents.filter(agent => {
          const directory = brokerAgentDirectory(agent);
          if (directory && agent.storageDir === directory && !agent.metadataError) return true;
          errors.push({ agentDir: agent.storageDir ?? runtimeNames.agentDir(root, agent.id), error: "Unverifiable agent record" });
          return false;
        });
        return { agents: verified, errors };
      }, { coordinatorIds });
      stop.throwIfAborted();
      const agent = match.agent;
      if (agent && (agent.repoPath !== root || agent.storageDir !== brokerAgentDirectory(agent))) {
        return { agent: null, error: "Error: cannot verify the resolved agent directory" };
      }
      return match;
    });
  } catch (err) {
    return { agent: null, error: err === ownOnly ? ownOnly.message : `Error: ${op} lookup failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Handle one lifecycle request on behalf of `agentId`. Called by the spawn
 * broker's queue handler, which has already consumed the request file.
 */
export async function handleLifecycleRequest(
  ctx: { agentId: string; repoPath: string; agentDir: string; id: string; text: string },
  deps: SpawnServerDeps,
): Promise<IbCommandResult> {
  const parsed = parseLifecycleRequest(ctx.text, ctx.id);
  if (!parsed.ok) return brokerFail(`Error: ${parsed.error}`);
  const request = parsed.request;
  const { op } = request;
  let target = request.target;
  let resolvedAgent: Agent | null = null;

  // Identity comes from the agent's own sealed record, never from the request.
  const requester = await verifyBrokerRequester(ctx.agentId, ctx.repoPath, ctx.agentDir, op, deps);
  if (!requester.ok) return requester.result;

  if (op === "rehire") {
    const { resolveAgentTarget } = await import("./resolve-target");
    const repos = await listRepos();
    const { agent, error } = await resolveAgentTarget(target, repos, join(ctx.agentDir, "repo"), "rehire");
    if (!agent) return brokerFail(error ?? `Agent not found: ${target}`);
    if (!sameRepoPath(agent.repoPath, ctx.repoPath)) return brokerFail("A sandboxed agent can rehire only agents in its own repo");
    target = agent.id;
  } else if (request.resolveAddress) {
    const resolved = await resolveActiveLifecycleAddress(op, target, ctx.repoPath, deps.transferSignal);
    if (!resolved.agent) return brokerFail(resolved.error ?? `Agent not found: ${target}`);
    target = resolved.agent.id;
    resolvedAgent = resolved.agent;
  }

  // An agent is never its own target. The rule reads `manager` from the
  // TARGET's meta.json; for a self-target that is the requester's own file,
  // which it can write, so it could name itself its own manager.
  if (target === ctx.agentId) {
    return brokerFail(`Error: '${ctx.agentId}' cannot ${op} itself`);
  }

  const seams = deps.lifecycle ?? {};
  const agentsDir = runtimeNames.agentsDir(ctx.repoPath);
  const authorize = (agent?: Agent): Promise<string | null> =>
    (seams.authorize ?? authorizeLifecycle)(
      op,
      target,
      ctx.agentId,
      agentsDir,
      requester.meta as unknown as Record<string, unknown>,
      agent,
    );
  try {
    // A rehire target is an archive, not an active agent. Only the requester's
    // own repo is searched, and only its archive decides.
    if (op === "rehire") {
      const denied = await authorize();
      if (denied) return brokerFail(denied);
      return await (seams.rehire ?? rehireAgent)(target, { repoPath: ctx.repoPath });
    }

    // Resolve the target FIRST, by its directory. Everything after this point
    // — the rule's read of the target's meta.json and the command itself —
    // then acts on a directory that is known to exist under exactly this name
    // and is known not to be the requester's own.
    const agent = resolvedAgent ?? await (seams.findAgent ?? findAgentInRepo)(ctx.repoPath, target);
    if (!agent) {
      return brokerFail(
        `Error: agent '${target}' is not in the repository of '${ctx.agentId}'; a sandboxed agent can ${op} only agents in its own repo`,
      );
    }
    // The string compare above is not enough on a case-insensitive volume,
    // where `Agent-X` opens the directory of `agent-x`.
    if (await isSameDirectory(agent.storageDir ?? join(agentsDir, target), ctx.agentDir)) {
      return brokerFail(`Error: '${ctx.agentId}' cannot ${op} itself`);
    }

    const denied = await authorize(agent);
    if (denied) return brokerFail(denied);

    if (op === "merge") {
      // The merge is aimed at the requester's own worktree. The directory is
      // fixed by the agent's id — not by the request, and not by
      // `meta.worktree`, which the requester can write and the seal does not
      // cover (it would otherwise choose the main checkout as the target).
      // lstat: a symlink there is refused too, or the agent could point it at
      // the main checkout. This is a check before use, not a lock: mergeAgent
      // then uses the same PATH for several seconds, and the requester owns
      // the parent directory (SPEC-SANDBOX §4C.7, limitation 5).
      const callerWorktree = join(ctx.agentDir, "repo");
      const isDirectory = await lstat(callerWorktree).then((entry) => entry.isDirectory()).catch(() => false);
      if (!isDirectory) {
        return brokerFail(`Error: '${ctx.agentId}' has no worktree to merge into (${callerWorktree})`);
      }
      return await (seams.merge ?? mergeAgent)(agent, callerWorktree, {
        keep: request.keep === true,
        _brokeredCaller: { cwd: callerWorktree },
      });
    }
    return await (seams.retire ?? retireAgent)(agent);
  } catch (err) {
    return brokerFail(`Error: ${op} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
