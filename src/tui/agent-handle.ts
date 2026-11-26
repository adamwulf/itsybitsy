/**
 * The selected agent as dashboard handlers see it (plan Phase 6): a local
 * agent or a remote one, behind one interface. A handler asks for the
 * selection's handle and calls it; it never receives a local `Agent` for a
 * remote row, nor a `RemoteEntry` it has to branch on. The type boundary of
 * SPEC §20.5 ("Local tmux, git and right-pane loaders receive no remote
 * target") now sits here, in the two factories below.
 *
 * Adding a remote action means a handle method plus an action-table entry
 * (action-table.ts), with its capability in the remote handle's set.
 */

import type { Agent, RemoteEntry } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import type { ActionCtx } from "./agent-actions";
import { agentDisplayName } from "./agent-tree";
import { peerEntryKey, remoteDisplayName } from "./peer-repos";
import { localAgentKey } from "./row-keys";
import {
  LOCAL_ROW_ACCESS, PEER_COORDINATOR_ACCESS, READ_ONLY, REMOTE_REPO_HEADER_ACCESS, REMOTE_ROW_CAPABILITIES,
  type Capability, type RowAccess,
} from "./row-access";

export type RemoteAgentEntry = Extract<RemoteEntry, { kind: "remote-agent" }>;

/** What the factories read from the dashboard. */
export type HandleCtx = Pick<ActionCtx, "agentTree" | "remoteSelection">;

export interface AgentHandle extends RowAccess {
  /** Which machine the agent runs on. */
  readonly where: "local" | "remote";
  /**
   * The agent as lifecycle and permission dialogs and notices name it: its id
   * locally, `<peer>/<repo>/<id>` remotely.
   */
  readonly label: string;
  /** Its row key, the fully qualified id that favorites store (SPEC §17.1). */
  readonly key: string;
  /** Its nickname, else its id: the name `Favorited <name>` shows. */
  readonly name: string;
}

/** The capabilities a remote agent has (SPEC §20.5); a remote repo coordinator stays read-only. */
function remoteAgentCapabilities(row: RemoteAgentEntry): ReadonlySet<Capability> {
  const actions: Capability[] = row.remote.agentType === REPO_COORDINATOR_TYPE
    ? []
    : ["merge", "retire", "pause", "resume", "permissions", "diff"];
  return new Set([...REMOTE_ROW_CAPABILITIES, "scroll", "questions", "send", "terminal", "mark", ...actions]);
}

/** A local agent's handle. */
export function localAgentHandle(ctx: HandleCtx, agent: Agent): AgentHandle {
  return {
    where: "local",
    label: agent.id,
    key: localAgentKey(ctx.agentTree.machineName, agent),
    name: agentDisplayName(agent),
    capabilities: LOCAL_ROW_ACCESS.capabilities,
    refusal: LOCAL_ROW_ACCESS.refusal,
  };
}

/** A remote agent's handle (SPEC §20.5). */
export function remoteAgentHandle(_ctx: HandleCtx, row: RemoteAgentEntry): AgentHandle {
  return {
    where: "remote",
    label: `${row.peerName}/${row.remote.repoRegistryName}/${row.remote.id}`,
    key: peerEntryKey(row),
    name: remoteDisplayName(row.remote),
    capabilities: remoteAgentCapabilities(row),
    refusal: () => READ_ONLY,
  };
}

/**
 * The Agents tree's selected agent, local or remote, or null for anything
 * else (a header, a coordinator, no selection).
 */
export function selectedAgentHandle(ctx: HandleCtx): AgentHandle | null {
  const agent = ctx.agentTree.selectedAgent;
  if (agent) return localAgentHandle(ctx, agent);
  const remote = ctx.remoteSelection;
  return remote?.kind === "remote-agent" ? remoteAgentHandle(ctx, remote) : null;
}

/**
 * What the effective selection allows: the selected agent's handle, a remote
 * header's or peer coordinator's own set, or a local row's (every capability).
 */
export function selectedRowAccess(ctx: HandleCtx): RowAccess {
  const remote = ctx.remoteSelection;
  if (remote?.kind === "remote-agent") return remoteAgentHandle(ctx, remote);
  if (remote?.kind === "remote-repo-header") return REMOTE_REPO_HEADER_ACCESS;
  if (remote?.kind === "remote-coordinator") return PEER_COORDINATOR_ACCESS;
  return LOCAL_ROW_ACCESS;
}
