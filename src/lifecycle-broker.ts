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
 * Who uses it: only a WORKTREE agent whose itsybitsy sandbox is enabled. Every
 * other caller runs the command directly, as before — an unsandboxed caller, a
 * shell that is not an agent, a `worktree:false` agent (its profile grants the
 * repo root, and it has no per-agent watchdog to ask), and an agent whose
 * itsybitsy sandbox is off (a codex agent then sits in codex's own sandbox,
 * which grants what these commands need, and it has no seal to verify).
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
import { basename, join, resolve } from "path";
import { readBrokerTargetAgents, type Agent } from "./agents";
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
import { boundedBrokerTargetReader, validBrokerAddress, withReadBrokerLookup } from "./read-broker-context";
import { isSandboxedProcess } from "./sandbox-detect";
import {
  brokerFail,
  isSameDirectory,
  resolveRoutedCaller,
  submitWatchdogRequest,
  verifyBrokerRequester,
  type SpawnClientDeps,
  type SpawnServerDeps,
} from "./spawn-broker";
import { isValidAgentId } from "./validation";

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
 * The lifecycle-command entry point. Returns null when the caller must run the
 * command directly, exactly as before this broker existed. Only one kind of
 * caller is routed to the watchdog: a worktree agent inside its own itsybitsy
 * sandbox (`resolveRoutedCaller` in spawn-broker.ts has the rule and the list
 * of callers that keep the direct path).
 */
export async function routeLifecycleThroughWatchdog(
  command: LifecycleCommand,
  deps: SpawnClientDeps = {},
): Promise<IbCommandResult | null> {
  const caller = await resolveRoutedCaller(deps);
  if (!caller) {
    // A hook may have deferred an address whose registry was hidden. A
    // sandboxed worktree must not then fall through to direct mutation simply
    // because its on-disk attribution became unavailable.
    if (command.op !== "rehire" && command.resolveAddress && isSandboxedProcess() &&
        runtimeNames.matchWorktreeCaller(deps.cwd ?? process.cwd())) {
      return brokerFail(`Error: cannot verify a sandboxed worktree caller for 'ib ${command.op}'`);
    }
    return null;
  }
  return requestLifecycleViaWatchdog(command, { ...deps, resolveCaller: async () => caller });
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
  return agents.find((agent) => agent.storageDir === directory && agent.id === agentId) ?? null;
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

  if (op === "rehire" || request.resolveAddress) {
    const { resolveAgentTarget } = await import("./resolve-target");
    const repos = await listRepos();
    const cwd = join(ctx.agentDir, "repo");
    const ownOnly = new Error(`A sandboxed agent can ${op} only agents in its own repo`);
    let resolved;
    try {
      resolved = op === "rehire"
        ? await resolveAgentTarget(target, repos, cwd, "rehire")
        : await withReadBrokerLookup(deps.transferSignal, async signal => {
          const root = await realpath(ctx.repoPath);
          const readTargets = boundedBrokerTargetReader(signal);
          const registered = repos.find(repo => sameRepoPath(repo.path, root));
          const own = registered ?? { path: root, name: basename(root) };
          const match = await resolveAgentTarget(target, registered ? repos : [...repos, own], root, "agent", false, false, inputs => {
            // Keep ordinary address syntax, but never open runtime paths for
            // a different repository while processing a lifecycle request.
            if (inputs.some(input => !sameRepoPath(input.path, root))) throw ownOnly;
            return readTargets(inputs.map(input => ({ ...input, path: root, name: repoDisplayName(own) })));
          });
          signal.throwIfAborted();
          return match;
        });
    } catch (err) {
      return brokerFail(err === ownOnly ? ownOnly.message : `Error: ${op} lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const { agent, error } = resolved;
    if (!agent) return brokerFail(error ?? `Agent not found: ${target}`);
    if (!sameRepoPath(agent.repoPath, ctx.repoPath)) return brokerFail(`A sandboxed agent can ${op} only agents in its own repo`);
    target = agent.id;
    if (request.resolveAddress) {
      if (!isValidAgentId(target) || agent.storageDir !== runtimeNames.agentDir(agent.repoPath, target)) {
        return brokerFail("Error: cannot verify the resolved agent directory");
      }
      resolvedAgent = agent;
    }
  }

  // An agent is never its own target. The rule reads `manager` from the
  // TARGET's meta.json; for a self-target that is the requester's own file,
  // which it can write, so it could name itself its own manager.
  if (target === ctx.agentId) {
    return brokerFail(`Error: '${ctx.agentId}' cannot ${op} itself`);
  }

  const seams = deps.lifecycle ?? {};
  const agentsDir = runtimeNames.agentsDir(ctx.repoPath);
  const authorize = (): Promise<string | null> =>
    (seams.authorize ?? authorizeLifecycle)(
      op,
      target,
      ctx.agentId,
      agentsDir,
      requester.meta as unknown as Record<string, unknown>,
      resolvedAgent ?? undefined,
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
    const agent = seams.findAgent ? await seams.findAgent(ctx.repoPath, target) : resolvedAgent ?? await findAgentInRepo(ctx.repoPath, target);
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

    const denied = await authorize();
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
