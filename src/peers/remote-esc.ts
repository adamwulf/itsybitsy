/** The receiver of [Send Esc] from a paired dashboard (SPEC §20.4 "Remote Esc"). */
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { isStoredRepoName, type listRepos } from "../registry";
import { resolveAgentTarget } from "../resolve-target";
import type { sendTmuxEscape } from "../tmux-poller";
import { isValidAgentId } from "../validation";

export type RemoteEscRequest = { repo: string; id: string } | { repo?: never; id: "@system" };

/** The request's two fields, checked. Any other field is ignored. */
export function parseEscRequest(raw: Record<string, unknown>): RemoteEscRequest {
  const { repo, id } = raw;
  if (repo === undefined && id === "@system") return { id };
  if (!isStoredRepoName(repo) || /[\p{Cc}\p{Cf}]/u.test(repo)) throw new Error("Invalid repo registry name");
  if (typeof id !== "string" || !isValidAgentId(id)) throw new Error("Invalid agent id");
  return { repo, id };
}

export interface RemoteEscDeps {
  listRepos: typeof listRepos;
  sendTmuxEscape: typeof sendTmuxEscape;
  prepareCoordinatorEscape(): Promise<() => Promise<boolean>>;
  notice(message: string): void;
}

async function resolveEscTarget(request: RemoteEscRequest, deps: RemoteEscDeps) {
  const { repo, id } = request;
  if (repo === undefined) return { send: await deps.prepareCoordinatorEscape(), label: "@system" };
  const repos = (await deps.listRepos()).filter(entry => entry.name.toLowerCase() === repo.toLowerCase());
  if (repos.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const { agent, error } = await resolveAgentTarget(id, repos, "/", "agent", true);
  if (!agent) throw new Error(error ?? `Agent not found: ${id}`);
  if (agent.meta.agentType === SYSTEM_COORDINATOR_TYPE) throw new Error(`Agent not found: ${id}`);
  const session = agent.meta.tmux_session;
  if (!session) throw new Error("No active tmux session");
  return { send: () => deps.sendTmuxEscape(session), label: `${agent.id} in ${agent.repoRegistryName}` };
}

export async function acceptRemoteEsc(request: RemoteEscRequest, readPeerName: () => Promise<string | null>, deps: RemoteEscDeps, log: (line: string) => void): Promise<void> {
  const { send, label } = await resolveEscTarget(request, deps);
  const peer = await readPeerName();
  if (peer === null) throw new Error("Machine is no longer paired");
  if (!await send()) throw new Error("tmux send-keys failed");
  const line = `${peer} sent Esc to ${label}`;
  log(line);
  deps.notice(line);
}
