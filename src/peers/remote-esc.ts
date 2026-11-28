/** The receiver of `{"op":"agent-esc"}` (SPEC §20.4 "Remote Esc"): [Send Esc] in a paired dashboard on one of this machine's agents. */
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { isStoredRepoName, type listRepos } from "../registry";
import { resolveAgentTarget } from "../resolve-target";
import type { sendTmuxEscape } from "../tmux-poller";
import { isValidAgentId } from "../validation";

export interface RemoteEscRequest {
  /** The repo's registry name on this machine. */
  repo: string;
  /** The agent's exact id in that repo. */
  id: string;
}

/** The request's two fields, checked. Any other field is ignored. */
export function parseEscRequest(raw: Record<string, unknown>): RemoteEscRequest {
  const { repo, id } = raw;
  if (!isStoredRepoName(repo) || /[\p{Cc}\p{Cf}]/u.test(repo)) throw new Error("Invalid repo registry name");
  if (typeof id !== "string" || !isValidAgentId(id)) throw new Error("Invalid agent id");
  return { repo, id };
}

export interface RemoteEscDeps {
  listRepos: typeof listRepos;
  sendTmuxEscape: typeof sendTmuxEscape;
  notice(message: string): void;
}

/**
 * Send Escape to agent `id` in the registered repo `repo` (ignoring case), as
 * the local [Send Esc] does. The agent is read from the registry walk the
 * permissions op uses (`resolveAgentTarget`), so the session is the one in
 * its meta.json now. The system coordinator is not one of a repo's agents
 * here, as in the agent list, so it is not found.
 */
export async function acceptRemoteEsc(request: RemoteEscRequest, readPeerName: () => Promise<string | null>, deps: RemoteEscDeps, log: (line: string) => void): Promise<void> {
  const { repo, id } = request;
  const repos = (await deps.listRepos()).filter(entry => entry.name.toLowerCase() === repo.toLowerCase());
  if (repos.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const { agent, error } = await resolveAgentTarget(id, repos, "/", "agent", true);
  if (!agent) throw new Error(error ?? `Agent not found: ${id}`);
  if (agent.meta.agentType === SYSTEM_COORDINATOR_TYPE) throw new Error(`Agent not found: ${id}`);
  const session = agent.meta.tmux_session;
  if (!session) throw new Error("No active tmux session");
  const peer = await readPeerName();
  if (peer === null) throw new Error("Machine is no longer paired");
  if (!await deps.sendTmuxEscape(session)) throw new Error("tmux send-keys failed");
  const line = `${peer} sent Esc to ${agent.id} in ${agent.repoRegistryName}`;
  log(line);
  deps.notice(line);
}
