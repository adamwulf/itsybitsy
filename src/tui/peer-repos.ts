/** Registered peer repos and their per-machine manager trees (SPEC §20.5). */
import { truncateToWidth } from "@mariozechner/pi-tui";
import { RESET } from "./colors";
import type { RemoteEntry } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import type { RemoteAgent } from "../peers/peer-link";
import type { SendTarget } from "../peers/send-frame";
import { peerLinkStatus, type PeerLinkState } from "../peers/poller";
import { fullyQualifiedAgentId, repoRowKey } from "./row-keys";
import { nestByManager, type ForestNode, type ManagerForest, type ManagerRelation, type RemoteAgentRow } from "./agent-forest";

export type RemoteNode = ForestNode<RemoteAgentRow>;
export interface PeerRepo {
  header: Extract<RemoteEntry, { kind: "remote-repo-header" }>;
  /** Every machine's trees in this repo, in their roots' spawn order. */
  roots: RemoteNode[];
  /** Every agent of those trees in preorder, parents first. */
  nodes: RemoteNode[];
}

export function peerEntryKey(entry: RemoteEntry): string {
  if (entry.kind === "remote-coordinator") return `${entry.peerId}/@system`;
  return entry.kind === "remote-agent"
    ? fullyQualifiedAgentId(entry.peerName, entry.remote.repoRegistryName, entry.remote.id)
    : repoRowKey(entry.repoRegistryName);
}

/** pi-tui inserts SGR 0 before the ellipsis even when truncating sanitized plain text. */
export function truncatePeerField(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), "…").replaceAll(RESET, "");
}

export function remoteDisplayName(remote: RemoteAgent): string {
  return remote.nickname ?? remote.id;
}

/** A remote row the dashboard can message: an agent or a peer's system coordinator. */
export type RemoteMessageEntry = Exclude<RemoteEntry, { kind: "remote-repo-header" }>;

/** The wire target for messaging a remote row; none for a repo header. */
export function remoteMessageTarget(entry: RemoteMessageEntry): SendTarget;
export function remoteMessageTarget(entry: RemoteEntry | null): SendTarget | undefined;
export function remoteMessageTarget(entry: RemoteEntry | null): SendTarget | undefined {
  if (entry?.kind === "remote-coordinator") return { kind: "system" };
  if (entry?.kind === "remote-agent") return { kind: "agent", repo: entry.remote.repoRegistryName, agent: entry.remote.id };
}

/** The main-area title for a selected remote row: `<peer>/<agent or repo>`, or the peer. */
export function remoteTitle(entry: RemoteEntry): string {
  switch (entry.kind) {
    case "remote-coordinator":
      return `${entry.peerName}/@system`;
    case "remote-agent":
      return `${entry.peerName}/${remoteDisplayName(entry.remote)}`;
    case "remote-repo-header":
      return `${entry.peerName}/${entry.repoName}`;
  }
}

/** One root of a machine's tree, with that machine's forest of the repo. */
interface MachineRoot {
  link: PeerLinkState;
  root: RemoteAgent;
  forest: ManagerForest<RemoteAgent>;
  /** The machine's manager relation in the repo, one object shared by all its nodes (machineRelation). */
  relation: ManagerRelation;
  /** The ids of every agent the machine reports in the repo, its repo coordinator included: a manager among them is found. */
  ids: ReadonlySet<string>;
}

/**
 * First peer supplies the display name and placeholder for a remote-only repo.
 * The first peer that reports a remote URL supplies the clone fields.
 */
export function collectPeerRepos(links: readonly PeerLinkState[]): Map<string, PeerRepo> {
  const repos = new Map<string, PeerRepo>();
  const roots = new Map<string, MachineRoot[]>();
  for (const link of links) {
    const byRepo = new Map<string, RemoteAgent[]>();
    for (const { registryName, displayName, remoteUrl, relPath } of link.repos ?? []) {
      const key = repoRowKey(registryName);
      byRepo.set(key, []);
      const known = repos.get(key);
      if (!known) repos.set(key, {
        header: { kind: "remote-repo-header", peerName: link.name, repoName: displayName,
          repoRegistryName: registryName, agentCount: 0,
          remoteUrl, relPath: remoteUrl === null ? null : relPath, remoteUrlPeer: remoteUrl === null ? null : link.name },
        roots: [],
        nodes: [],
      });
      else if (known.header.remoteUrl === null && remoteUrl !== null) {
        Object.assign(known.header, { remoteUrl, relPath, remoteUrlPeer: link.name });
      }
    }
    // A hidden repo coordinator still counts as its children's manager, as it does locally.
    const idsByRepo = new Map<string, Set<string>>();
    for (const agent of link.agents ?? []) {
      const key = repoRowKey(agent.repoRegistryName);
      const ids = idsByRepo.get(key);
      if (ids) ids.add(agent.id);
      else idsByRepo.set(key, new Set([agent.id]));
      byRepo.get(key)?.push(agent);
    }
    for (const [key, agents] of byRepo) {
      const forest = machineForest(agents);
      const relation = machineRelation(link, forest);
      const ids = idsByRepo.get(key) ?? new Set<string>();
      const list = roots.get(key) ?? [];
      for (const root of forest.roots) list.push({ link, root, forest, relation, ids });
      roots.set(key, list);
    }
  }
  for (const [key, repo] of repos) {
    // Every machine's roots in one spawn order, oldest first, so the peers' trees interleave.
    const list = (roots.get(key) ?? []).sort((a, b) => a.root.createdEpoch - b.root.createdEpoch);
    appendTrees(repo, list);
    repo.header.agentCount = repo.nodes.length;
  }
  return new Map([...repos].sort(([, a], [, b]) => a.header.repoName.localeCompare(b.header.repoName)
    || a.header.repoRegistryName.localeCompare(b.header.repoRegistryName)));
}

const isRepoCoordinator = (agent: RemoteAgent): boolean => agent.agentType === REPO_COORDINATOR_TYPE;

/**
 * One machine's agents in a repo, nested by the one rule local agents use
 * (nestByManager): repo coordinators are hidden. A manager is found by id;
 * the peer's text guarantees no unique ids, so the first drawn agent with
 * the id is the manager, and a repo coordinator only when no drawn agent has it.
 */
function machineForest(agents: readonly RemoteAgent[]): ManagerForest<RemoteAgent> {
  const byId = new Map<string, RemoteAgent>();
  for (const agent of agents) {
    const known = byId.get(agent.id);
    if (!known || (isRepoCoordinator(known) && !isRepoCoordinator(agent))) byId.set(agent.id, agent);
  }
  return nestByManager(agents, {
    managerOf: (agent) => (agent.manager === null ? undefined : byId.get(agent.manager)),
    createdEpoch: (agent) => agent.createdEpoch,
    hidden: isRepoCoordinator,
  });
}

/**
 * One machine's manager relation in a repo, as the Favorites view follows it
 * (SPEC §17.1): the forest's `manager` map, which keeps hidden repo
 * coordinators. It only reads what nesting already built; nothing walks it
 * unless the Favorites view asks (favoriteNodes), so a long chain of hidden
 * coordinators from a peer costs nothing while Favorites is off.
 */
function machineRelation(link: PeerLinkState, forest: ManagerForest<RemoteAgent>): ManagerRelation {
  return {
    managerOf: (agent) => forest.manager.get(agent as RemoteAgent),
    keyOf: (agent) => fullyQualifiedAgentId(link.name, (agent as RemoteAgent).repoRegistryName, agent.id),
    // An empty manager is no manager, as in buildAgentTree.
    namedKey: (chained) => {
      const agent = chained as RemoteAgent;
      return agent.manager ? fullyQualifiedAgentId(link.name, agent.repoRegistryName, agent.manager) : null;
    },
  };
}

/** Place each machine root's tree in the repo's forest, in the given order. */
function appendTrees(repo: PeerRepo, roots: readonly MachineRoot[]): void {
  for (const { link, root, forest, relation, ids } of roots) {
    const stack: { agent: RemoteAgent; parent: RemoteNode | null }[] = [{ agent: root, parent: null }];
    while (stack.length > 0) {
      const { agent, parent } = stack.pop()!;
      const node = remoteNode(link, agent, ids, relation);
      (parent ? parent.children : repo.roots).push(node);
      repo.nodes.push(node);
      const kids = forest.children.get(agent) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ agent: kids[i]!, parent: node });
    }
  }
}

/** A peer agent's forest node and row. */
function remoteNode(link: PeerLinkState, agent: RemoteAgent, ids: ReadonlySet<string>, relation: ManagerRelation): RemoteNode {
  const row: RemoteAgentRow = {
    kind: "remote-agent", peerId: link.id, peerName: link.name, remote: agent,
    // An empty manager is no manager, as in buildAgentTree.
    connector: "", linkStatus: peerLinkStatus(link), orphaned: !!agent.manager && !ids.has(agent.manager),
  };
  return {
    key: peerEntryKey(row),
    managerKey: agent.manager === null ? null : fullyQualifiedAgentId(link.name, agent.repoRegistryName, agent.manager),
    createdEpoch: agent.createdEpoch,
    state: agent.state,
    row,
    children: [],
    relation,
  };
}
