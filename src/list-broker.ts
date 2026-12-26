import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import { isAgentState } from "./agent-snapshot";
import { readAgentMeta, selfProcessStartEpochSeconds } from "./agents";
import type { IbCommandResult } from "./ib-commands";
import type { ListOptions } from "./list-command";
import { matchesLiveLaunch } from "./no-worktree-caller";
import { isAgentSendProcess } from "./peers/remote-start-caller";
import { isExactAgentDir, matchWorktreeCaller, worktreeAgentDir } from "./runtime-names";
import { isSandboxedProcess } from "./sandbox-detect";
import {
  brokerFail, physicalBrokerAgentDir, SPAWN_CLIENT_TIMEOUT_MS, submitWatchdogRequest, verifyBrokerRequester,
  type ReadBrokerOp, type SpawnServerDeps,
} from "./spawn-broker";

/** Select the request queue before touching the registry or resolving --manager.
 * start.sh/resume.sh set IB_AGENT_DIR even for commands run outside the checkout.
 * A sandboxed shell with a filtered environment can still identify its worktree. */
export async function resolveReadBrokerCaller(command: "list" | "look" | ReadBrokerOp): Promise<{ agentDir: string; agentId: string } | IbCommandResult | null> {
  const launchDir = process.env.IB_AGENT_DIR;
  const cwd = process.cwd();
  if (launchDir === undefined && !matchWorktreeCaller(cwd)) return null;
  const declared = launchDir ?? worktreeAgentDir(cwd);
  if (!isExactAgentDir(declared) || resolve(declared) !== declared) {
    return brokerFail(`Error: invalid agent launch directory for 'ib ${command}'`);
  }
  const agentDir = await physicalBrokerAgentDir(declared).catch(() => null);
  if (!agentDir) return !launchDir && !isSandboxedProcess() ? null : brokerFail(`Error: cannot identify the agent in ${declared}`);
  const agentId = basename(agentDir);
  const { meta, error } = await readAgentMeta(agentDir, true);
  if (!meta || meta.id !== agentId) {
    if (!launchDir && !isSandboxedProcess()) return null;
    return brokerFail(error ?? `Error: cannot identify the agent in ${agentDir}`);
  }
  if (meta.worktree === false) return null;
  if (!launchDir && !isSandboxedProcess()) {
    // A human can also run commands in the worktree. Older launches can
    // identify themselves by their CLI session or by the agent's process.
    if (!matchesLiveLaunch({ agentDir, meta: { ...meta } })) {
      if (!meta.claude_pid_epoch) return null;
      const origin = { pid: process.pid, start: selfProcessStartEpochSeconds() ?? null };
      if (!await isAgentSendProcess(origin, meta)) return null;
    }
  }
  return { agentDir, agentId };
}

export async function routeListThroughWatchdog(options: ListOptions): Promise<IbCommandResult | null> {
  const caller = await resolveReadBrokerCaller("list");
  if (!caller || !("agentDir" in caller)) return caller;
  const { agentDir, agentId } = caller;
  // The watchdog services requests before its first tmux snapshot, including
  // when tmux observation fails. The queue's deadline also bounds this wait.
  const request = { v: 1, id: randomBytes(16).toString("hex"), op: "list", ...options };
  const result = await submitWatchdogRequest(agentDir, agentId, request, {
    request: "list", action: "list agents", alreadyStarted: "Retry 'ib list' to request a fresh listing.",
  }, SPAWN_CLIENT_TIMEOUT_MS);
  if (!result.ok && (result.stderr.startsWith("Error: lifecycle request has unsupported field")
      || result.stderr === "Error: spawn request has unsupported field 'op'")) {
    return brokerFail(`Error: the watchdog for '${agentId}' predates brokered 'ib list'. Restart the agent and retry.`);
  }
  return result;
}

const listFields = new Set(["v", "id", "op", "json", "verbose", "manager", "repo", "noPeers", "status", "showEmpty"]);

/** The watchdog supplies the requester's repo. The only client inputs are
 * display flags and the manager address, repo and status accepted by the ordinary list command. */
export async function handleListRequest(
  ctx: { id: string; text: string; agentId: string; repoPath: string; agentDir: string },
  deps: SpawnServerDeps,
): Promise<IbCommandResult> {
  const request = JSON.parse(ctx.text); // dispatch has already parsed and matched op
  if (request.v !== 1 || request.id !== ctx.id || request.op !== "list" ||
      Object.keys(request).some(key => !listFields.has(key)) ||
      typeof request.json !== "boolean" || typeof request.verbose !== "boolean" ||
      (request.noPeers !== undefined && typeof request.noPeers !== "boolean") ||
      (request.showEmpty !== undefined && typeof request.showEmpty !== "boolean") ||
      (request.status !== undefined && (typeof request.status !== "string" || !isAgentState(request.status))) ||
      (request.repo !== undefined && (typeof request.repo !== "string" || !request.repo)) ||
      (request.manager !== undefined && (typeof request.manager !== "string" || !request.manager))) {
    return brokerFail("Error: invalid list request");
  }
  const requester = await verifyBrokerRequester(ctx.agentId, ctx.repoPath, ctx.agentDir, "list", deps);
  if (!requester.ok) return requester.result;
  const { listAgents } = await import("./list-command");
  const { json, verbose, manager, repo, noPeers, status, showEmpty } = request;
  return (deps.listAgents ?? listAgents)({ json, verbose, manager, repo, noPeers, status, showEmpty }, ctx.repoPath);
}
