/**
 * `r` on a remote agent, on the agent's machine (SPEC §20.4 "Remote nickname,
 * nuke and reassign", §8.7): the managers its picker offers
 * (`{"op":"reassign-candidates"}`), and the check of a chosen manager right
 * before the lifecycle op's `reassign` writes it. Both apply the local
 * picker's one rule (`reassignExclusion` in src/tui/agent-forest.ts).
 */
import type { Agent, readRepoAgents } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import { isStoredRepoName, type RepoEntry } from "../registry";
import { reassignCandidates, reassignExclusion } from "../tui/agent-forest";
import { isValidAgentId } from "../validation";
import { isSharedAgent } from "./agent-reads";

/** The most candidates a `reassign-candidates` reply may list; a host with more refuses. */
export const MAX_REASSIGN_CANDIDATES = 4096;

/**
 * The longest agent id a `reassign` request's `manager`, or a
 * `reassign-candidates` reply's id, may be (SPEC §20.4).
 */
export const REMOTE_MANAGER_ID_MAX_CHARS = 128;

/** Whether `id` is an agent id a reassign may name: valid, and within {@link REMOTE_MANAGER_ID_MAX_CHARS}. */
export function isRemoteManagerId(id: unknown): id is string {
  return typeof id === "string" && id.length <= REMOTE_MANAGER_ID_MAX_CHARS && isValidAgentId(id);
}

export interface ReassignCandidatesRequest {
  /** The repo's registry name on this machine. */
  repo: string;
  /** The agent's exact id in that repo. */
  id: string;
}

/** The request's two fields, checked before anything is read. Any other field is ignored. */
export function parseReassignCandidatesRequest(raw: Record<string, unknown>): ReassignCandidatesRequest {
  const { repo, id } = raw;
  if (!isStoredRepoName(repo) || /[\p{Cc}\p{Cf}]/u.test(repo)) throw new Error("Invalid repo registry name");
  if (typeof id !== "string" || !isValidAgentId(id)) throw new Error("Invalid agent id");
  return { repo, id };
}

/**
 * The ids of the managers this machine's own `r` picker offers agent `id` in
 * the registered repo `repo` (ignoring case), in the picker's order. Memory
 * only, no IO, and linear in the agents (the rule looks up each manager at
 * most once), so the cap applies to work already bounded:
 *
 * - `agents` is the watcher's last fully detected list (`lastDetectedAgents`,
 *   what the `agents` reply lists): the agent is resolved there, by its exact
 *   id among the shared agents of that repo, so a repo coordinator is found
 *   and refused as the local key refuses it.
 * - `rows` are the agents of the Agents tree's flat list of the same refresh:
 *   the local picker's own rows, in its order. The detected list holds more
 *   (hidden repo coordinators) in another order (the agents directory's), so
 *   the candidates come from the rows.
 *
 * Only shared agents are offered, so the reply names no agent the `agents`
 * reply leaves out (a record that failed to read, a spawn still writing its
 * record), and only ids a `reassign` request can carry.
 */
export function listReassignCandidates(agents: readonly Agent[], rows: readonly Agent[], repos: readonly RepoEntry[], { repo, id }: ReassignCandidatesRequest): string[] {
  const registryName = repo.toLowerCase();
  if (repos.filter(entry => entry.name.toLowerCase() === registryName).length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const agent = agents.find(a => a.id === id && a.repoRegistryName.toLowerCase() === registryName && !a.archived && isSharedAgent(a));
  if (!agent) throw new Error(`Agent not found: ${id}`);
  if (isCoordinatorType(agent.meta.agentType)) throw new Error("Remote coordinators are read-only");
  const candidates = reassignCandidates(agent, rows).filter(candidate => isSharedAgent(candidate) && isRemoteManagerId(candidate.id));
  if (candidates.length > MAX_REASSIGN_CANDIDATES) throw new Error(`More than ${MAX_REASSIGN_CANDIDATES} reassign candidates`);
  return candidates.map(candidate => candidate.id);
}

/**
 * Check a remote reassign right before it is written: re-read the agent's
 * repo from disk (its agents directory, no process started) and refuse
 * unless the agent is still active and no coordinator, and `manager` is one
 * the picker would offer now. So a parent that changed while the requesting
 * dashboard's picker was open (it became a descendant, a worker, or left) is
 * refused, never written. A null `manager` (make it a root) is always offered.
 * The refusals are reassignAgent's own words where it has them. The check is
 * linear in the repo's agents: one walk up the chosen manager's chain.
 */
export async function revalidateReassign(agent: Agent, manager: string | null, read: typeof readRepoAgents): Promise<void> {
  const { agents } = await read(agent.repoPath, agent.repoName, false, agent.repoRegistryName);
  const current = agents.find(a => a.id === agent.id && isSharedAgent(a));
  if (!current) throw new Error(`Agent not found: ${agent.id}`);
  if (isCoordinatorType(current.meta.agentType)) throw new Error("Remote coordinators are read-only");
  if (manager === null) return;
  const chosen = agents.find(a => a.id === manager && isSharedAgent(a));
  const exclusion = chosen ? reassignExclusion(current, chosen, agents) : "archived";
  switch (exclusion) {
    case null: return;
    case "self": throw new Error("Cannot reassign agent to itself");
    case "worker": throw new Error(`Cannot reassign to worker agent '${manager}'`);
    case "coordinator": throw new Error(`Cannot reassign to coordinator '${manager}'`);
    case "descendant": throw new Error(`Circular dependency: '${manager}' is a descendant of '${agent.id}'`);
    // Not among the repo's active agents (gone, or archived); a disk read of
    // one repo holds no other repo's agents.
    case "archived":
    case "other-repo": throw new Error(`New manager '${manager}' not found`);
  }
}
