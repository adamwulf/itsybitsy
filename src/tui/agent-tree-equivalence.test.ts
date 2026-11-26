/**
 * Randomized equivalence test for the Agents tree's visible list, the proof
 * for Phase 4 of docs/plans/local-remote-agent-sharing-plan.md ("one tree
 * builder"): that rewrite must leave `AgentTreeComponent.visibleList`
 * identical for every input.
 *
 * The first half of this file is a fixture: the algorithm as it was before
 * the rewrite (agent/share-p4 at a626a254), copied from src/tui/agent-tree.ts
 * and src/tui/peer-repos.ts and turned into standalone functions. The
 * conversion is mechanical (`this.x` became `t.x`); no logic was changed,
 * even where it looks odd. Only helpers the rewrite does not touch are
 * imported from production.
 *
 * The second half generates trees from fixed seeds, drives a real
 * AgentTreeComponent through its public API, and after every operation
 * compares its visibleList (whole rows) with the fixture's. A failure names
 * the test, the seed and the operations so far, and prints the command that
 * replays that one seed (TREE_EQUIVALENCE_SEED).
 *
 * One deliberate difference: two local repos under one legacy registry name
 * (entries made before names were unique). The fixture looks a manager up by
 * full id across the whole flat list, so a repeated manager id can resolve to
 * the other repo's agent and pass a favorite, or a connector, across. The new
 * tree keeps each agent under its own repo's manager, as SPEC §17.1 says. The
 * generator never makes such repos (LOCAL_NAMES are distinct, also ignoring
 * case); "one legacy registry name for two local repos" in agent-tree.test.ts
 * pins the new result. Local rows come only through flattenAgentTree, so the
 * flat list never holds an archived row, as in production.
 */
import { describe, expect, test } from "bun:test";
import { AgentTreeComponent, type RepoFilter } from "./agent-tree";
import {
  buildAgentTree, flattenAgentTree, isRunningState, isVisibleUnderRunningFilter, subtreeHasNonStopped,
  type Agent, type FlatEntry, type RemoteEntry,
} from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import type { RemoteAgent, RemoteRepo } from "../peers/peer-link";
import { peerLinkStatus, type PeerLinkState } from "../peers/poller";
import { repoDisplayName, type RepoEntry } from "../registry";
import { peerEntryKey } from "./peer-repos";
import { fullyQualifiedAgentId, localAgentKey, repoRowKey } from "./row-keys";
import { makeAgent, setAgentState } from "../test-utils";

// ───────────────────────────── Fixture ─────────────────────────────

/** agent-tree.ts: the system coordinator's row key. */
const SYSTEM_COORDINATOR_ID = "__system-coordinator__";
/** agent-tree.ts: the parent-header over the repos registered only on peers. */
const PEER_ONLY_GROUP_NAME = "Peer Only";
/** peer-repos.ts: the remote drawing cap. */
const MAX_REMOTE_DEPTH = 8;

type AgentRow = Extract<RemoteEntry, { kind: "remote-agent" }>;
type PeerCoordinatorRow = Extract<RemoteEntry, { kind: "remote-coordinator" }>;

/** peer-repos.ts PeerRepo, the old shape: nodes in preorder, each with its parent's index (-1 for a root). */
interface PeerRepo {
  header: Extract<RemoteEntry, { kind: "remote-repo-header" }>;
  nodes: { row: AgentRow; parent: number }[];
}

/** Everything the old visible list reads. */
interface OldTreeInput {
  flatList: FlatEntry[];
  registeredRepos: readonly RepoEntry[];
  links: readonly PeerLinkState[];
  /** setPeerLinks' second argument. */
  peers: readonly { id: string; name: string }[];
  machineName: string;
  repoFilter: RepoFilter;
  favoritesOnly: boolean;
  favoriteAgentIds: ReadonlySet<string>;
  pinnedRepoPaths: ReadonlySet<string>;
  pinnedRemoteRepoNames: ReadonlySet<string>;
  hasSelection: boolean;
  selectedId: string | null;
  selectedRowRepo: string | null;
  stickyRevealedRepoPath: string | null;
}

/** The component's fields the old methods read: the input plus what setPeerLinks derived from it. */
interface OldTree extends OldTreeInput {
  peerCoordinators: PeerCoordinatorRow[];
  peerRepos: Map<string, PeerRepo>;
}

function oldTree(input: OldTreeInput): OldTree {
  return { ...input, peerCoordinators: peerCoordinatorRows(input.links, input.peers), peerRepos: collectPeerRepos(input.links) };
}

function oldVisibleList(input: OldTreeInput): FlatEntry[] {
  return buildVisibleList(oldTree(input));
}

function oldFavoritesEmptyHint(input: OldTreeInput): string {
  return favoritesEmptyHint(oldTree(input));
}

// ── src/tui/agent-tree.ts: module functions ──

function entryKey(f: FlatEntry, machine: string): string | null {
  switch (f.kind) {
    case "system-coordinator":
      return SYSTEM_COORDINATOR_ID;
    case "repo-header":
      return repoRowKey(f.repoRegistryName);
    case "parent-header":
      return null;
    case "agent":
      return localAgentKey(machine, f.agent);
    case "remote-coordinator":
    case "remote-repo-header":
    case "remote-agent":
      return peerEntryKey(f);
  }
}

function recomputeConnectorsForVisible(entries: FlatEntry[], allAgents: Map<string, Agent>, machine: string): FlatEntry[] {
  const hasRepoHeaders = entries.some((e) => e.kind === "repo-header");
  // Visible agent keys — to decide which managers in the chain are kept.
  const visibleKeys = new Set<string>();
  for (const e of entries) {
    if (e.kind === "agent") visibleKeys.add(localAgentKey(machine, e.agent));
  }

  const effectiveParentKey = new Map<string, string | null>();
  const ancestorChain = new Map<string, string[]>();
  for (const e of entries) {
    if (e.kind !== "agent") continue;
    const chain: string[] = [];
    const visited = new Set<string>([e.agent.id]);
    let mgr = e.agent.meta.manager;
    while (mgr) {
      if (visited.has(mgr)) break;
      visited.add(mgr);
      const mgrKey = localAgentKey(machine, { repoRegistryName: e.agent.repoRegistryName, id: mgr });
      const parentAgent = allAgents.get(mgrKey);
      if (!parentAgent) break;
      // Only include managers that are visible.
      if (visibleKeys.has(mgrKey)) chain.push(mgrKey);
      mgr = parentAgent.meta.manager;
    }
    chain.reverse();
    const key = localAgentKey(machine, e.agent);
    ancestorChain.set(key, chain);
    effectiveParentKey.set(key, chain.length > 0 ? chain[chain.length - 1]! : null);
  }

  // Per repo group, determine each visible agent's "is last visible sibling" bit.
  const isLastSibling = new Map<string, boolean>();
  let groupStart = 0;
  for (let i = 0; i <= entries.length; i++) {
    const atBoundary = i === entries.length || entries[i]!.kind === "repo-header";
    if (!atBoundary) continue;
    // Process the previous group [groupStart, i).
    const lastByParent = new Map<string | null, string>();
    for (let j = groupStart; j < i; j++) {
      const e = entries[j]!;
      if (e.kind !== "agent") continue;
      const key = localAgentKey(machine, e.agent);
      lastByParent.set(effectiveParentKey.get(key) ?? null, key);
    }
    for (let j = groupStart; j < i; j++) {
      const e = entries[j]!;
      if (e.kind !== "agent") continue;
      const key = localAgentKey(machine, e.agent);
      isLastSibling.set(key, lastByParent.get(effectiveParentKey.get(key) ?? null) === key);
    }
    groupStart = i + 1;
  }

  let visibleRootCount = 0;
  for (const p of effectiveParentKey.values()) if (p === null) visibleRootCount++;

  const result: FlatEntry[] = [];
  for (const e of entries) {
    if (e.kind !== "agent") {
      result.push(e);
      continue;
    }
    const key = localAgentKey(machine, e.agent);
    const chain = ancestorChain.get(key) ?? [];
    const ancestorIsLast: boolean[] = [];
    for (const ancestorKey of chain) ancestorIsLast.push(isLastSibling.get(ancestorKey) ?? true);
    ancestorIsLast.push(isLastSibling.get(key) ?? true);
    // Roots: when there's no repo header (single-repo mode), a sole visible
    // root gets no connector — matches flattenAgentTree's `multiRoot ? [isLast] : []`.
    if (chain.length === 0 && !hasRepoHeaders && visibleRootCount <= 1) {
      result.push({ ...e, connector: "" });
      continue;
    }
    let connector = "";
    for (let k = 0; k < ancestorIsLast.length - 1; k++) {
      connector += ancestorIsLast[k] ? "    " : "│   ";
    }
    connector += ancestorIsLast[ancestorIsLast.length - 1] ? "└── " : "├── ";
    result.push({ ...e, connector });
  }
  return result;
}

function isRootConnector(connector: string): boolean {
  return !/^[│ ]/.test(connector);
}

function inSpawnOrder(rows: FlatEntry[], remoteRootEpochs: ReadonlyMap<RemoteAgent, number>): FlatEntry[] {
  const subtrees: { epoch: number; rows: FlatEntry[] }[] = [];
  for (const row of rows) {
    if (row.kind !== "agent" && row.kind !== "remote-agent") continue;
    if (subtrees.length === 0 || isRootConnector(row.connector)) {
      subtrees.push({ epoch: row.kind === "agent" ? row.agent.meta.created_epoch : remoteRootEpochs.get(row.remote)!, rows: [] });
    }
    subtrees.at(-1)!.rows.push(row);
  }
  return subtrees.sort((a, b) => a.epoch - b.epoch).flatMap((subtree) => subtree.rows);
}

// ── src/tui/agent-tree.ts: AgentTreeComponent ──

/** setPeerLinks: the peer coordinator rows. */
function peerCoordinatorRows(links: readonly PeerLinkState[], peers: readonly { id: string; name: string }[]): PeerCoordinatorRow[] {
  const byId = new Map(links.map(link => [link.id, link]));
  return peers.map(peer => {
    const link = byId.get(peer.id);
    return {
      kind: "remote-coordinator", peerId: peer.id, peerName: peer.name, state: link?.coordinator?.state ?? null,
      linkStatus: peerLinkStatus(link), connectedAt: link?.connected ? link.connectedAt : null,
      lastOkAt: link?.connected ? null : link?.lastOkAt ?? null,
    };
  });
}

/** agentKey. */
function agentKey(t: OldTree, agent: Agent): string {
  return localAgentKey(t.machineName, agent);
}

/** rowKey. */
function rowKey(t: OldTree, f: FlatEntry): string | null {
  return entryKey(f, t.machineName);
}

/** isFavorite. */
function isFavorite(t: OldTree, agent: Agent): boolean {
  return t.favoriteAgentIds.has(agentKey(t, agent));
}

function localRows(t: OldTree): FlatEntry[] {
  const rows = t.flatList.filter((f) => f.kind !== "agent" || !f.agent.archived);
  const repo = t.registeredRepos.length === 1 ? t.registeredRepos[0] : undefined;
  if (!repo || (!t.peerRepos.size && t.selectedId !== repoRowKey(repo.name))
      || rows.some((row) => row.kind === "repo-header")) return rows;
  const agents = rows.filter((row) => row.kind === "agent");
  const header: FlatEntry = { kind: "repo-header", repoName: repoDisplayName(repo), repoRegistryName: repo.name,
    repoPath: repo.path, hasAgents: agents.length > 0, hasRunningAgents: agents.some((r) => isRunningState(r.agent.state)),
    hasNonStoppedAgents: agents.some((r) => isVisibleUnderRunningFilter(r.agent.state)) };
  const coordinator = rows.filter((r) => r.kind === "system-coordinator");
  // A single root in the headerless layout has no leading connector.
  const oneRoot = agents.filter((r) => r.depth === 0).length === 1;
  return [...coordinator, header, ...agents.map((r) => oneRoot
    ? { ...r, connector: r.depth === 0 ? "└── " : "    " + r.connector } : r)];
}

function unifiedRows(t: OldTree, local: FlatEntry[]): FlatEntry[] {
  if (!t.peerRepos.size && !t.peerCoordinators.length) return local;
  const remaining = new Map(t.peerRepos);
  const rows: FlatEntry[] = [];
  const agentsFor = (repo: PeerRepo) => {
    const favorites = t.favoritesOnly ? favoriteRemoteAgents(repo, t.favoriteAgentIds) : null;
    return visibleRemoteAgents(repo, row => isSelectedRow(t, row) || (
      (favorites === null || favorites.has(row))
      && (t.repoFilter !== "running-only" || isVisibleUnderRunningFilter(row.remote.state))
    ));
  };
  for (let i = 0; i < local.length; i++) {
    const header = local[i]!;
    const repo = header.kind === "repo-header" ? remaining.get(repoRowKey(header.repoRegistryName)) : undefined;
    if (header.kind !== "repo-header" || !repo) {
      rows.push(header);
      if (header.kind === "system-coordinator") {
        for (const row of t.peerCoordinators) {
          if (!t.favoritesOnly || isSelectedRow(t, row)) rows.push(row);
        }
      }
      continue;
    }
    remaining.delete(repoRowKey(header.repoRegistryName));
    const agents = agentsFor(repo);
    rows.push(agents.length > 0 && !header.hasAgents ? { ...header, hasAgents: true } : header);
    const localAgents: FlatEntry[] = [];
    while (local[i + 1]?.kind === "agent") localAgents.push(local[++i]!);
    for (const row of inSpawnOrder([...localAgents, ...agents], rootSpawnEpochs(repo))) rows.push(row);
  }
  if (remaining.size > 0 && local.some((row) => row.kind === "parent-header")) {
    rows.push({ kind: "parent-header", parentDir: "", displayName: PEER_ONLY_GROUP_NAME });
  }
  for (const repo of remaining.values()) {
    rows.push(repo.header);
    for (const agent of agentsFor(repo)) rows.push(agent);
  }
  return rows;
}

function buildVisibleList(t: OldTree): FlatEntry[] {
  const base = unifiedRows(t, localRows(t));
  if (!t.peerRepos.size && t.repoFilter === "all" && !t.favoritesOnly) return base;
  const needsLookup = t.favoritesOnly || t.repoFilter === "running-only";
  const allAgents = needsLookup ? buildAgentLookup(t) : new Map<string, Agent>();
  // Favorites first, then the V filter (they compose).
  let entries = t.favoritesOnly ? applyFavoritesFilter(t, base, allAgents) : base;
  if (t.repoFilter !== "all") entries = applyRepoFilter(t, entries);
  if (t.favoritesOnly) entries = dropAgentlessRepoHeaders(t, entries);
  entries = pruneEmptyParentHeaders(entries);

  if (needsLookup) entries = recomputeConnectorsForVisible(entries, allAgents, t.machineName);
  if (t.peerRepos.size > 0) {
    // Local and remote roots share one outermost branch under a header:
    // each subtree before the last root continues it.
    let rootFollows = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      const row = entries[i]!;
      if (row.kind !== "agent" && row.kind !== "remote-agent") {
        rootFollows = false;
        continue;
      }
      if (rootFollows) entries[i] = { ...row, connector: row.connector.replace(/^└/, "├").replace(/^    /, "│   ") };
      if (isRootConnector(row.connector)) rootFollows = true;
    }
  }
  return entries;
}

function buildAgentLookup(t: OldTree): Map<string, Agent> {
  const byKey = new Map<string, Agent>();
  for (const e of t.flatList) {
    if (e.kind === "agent") byKey.set(agentKey(t, e.agent), e.agent);
  }
  return byKey;
}

function applyFavoritesFilter(t: OldTree, entries: FlatEntry[], byKey: Map<string, Agent>): FlatEntry[] {
  return entries.filter((f) => {
    if (f.kind !== "agent") return true;
    return isSelectedRow(t, f) || hasFavoriteInChain(t, f.agent, byKey);
  });
}

function hasFavoriteInChain(t: OldTree, agent: Agent, byKey: Map<string, Agent>): boolean {
  if (isFavorite(t, agent)) return true;
  const visited = new Set<string>([agent.id]);
  let mgr = agent.meta.manager;
  while (mgr) {
    if (visited.has(mgr)) return false;
    visited.add(mgr);
    const mgrKey = localAgentKey(t.machineName, { repoRegistryName: agent.repoRegistryName, id: mgr });
    if (t.favoriteAgentIds.has(mgrKey)) return true;
    const parent = byKey.get(mgrKey);
    if (!parent) return false;
    mgr = parent.meta.manager;
  }
  return false;
}

function dropAgentlessRepoHeaders(t: OldTree, entries: FlatEntry[]): FlatEntry[] {
  return entries.filter((f, i) => {
    if (f.kind !== "repo-header" && f.kind !== "remote-repo-header") return true;
    if (isSelectedRow(t, f)) return true;
    const next = entries[i + 1];
    return next?.kind === "agent" || next?.kind === "remote-agent";
  });
}

function applyRepoFilter(t: OldTree, entries: FlatEntry[]): FlatEntry[] {
  const sticky = t.stickyRevealedRepoPath;
  const agentsVisible = entries.filter((f) => {
    if (f.kind !== "agent" || t.repoFilter !== "running-only") return true;
    // Keep local managers that provide context for a non-stopped descendant.
    return isVisibleUnderRunningFilter(f.agent.state) || subtreeHasNonStopped(f.agent) || isSelectedRow(t, f);
  });
  return agentsVisible.filter((f, i) => {
    if (f.kind !== "repo-header" && f.kind !== "remote-repo-header") return true;
    const next = agentsVisible[i + 1];
    if (next?.kind === "agent" || next?.kind === "remote-agent" || isSelectedRow(t, f)) return true;
    if (f.kind === "remote-repo-header") return t.pinnedRemoteRepoNames.has(f.repoRegistryName.toLowerCase());
    const passes = t.repoFilter === "non-empty" ? f.hasAgents : f.hasNonStoppedAgents;
    return passes || t.pinnedRepoPaths.has(f.repoPath) || f.repoPath === sticky;
  });
}

function pruneEmptyParentHeaders(entries: FlatEntry[]): FlatEntry[] {
  return entries.filter((f, i) => {
    if (f.kind !== "parent-header") return true;
    for (let j = i + 1; j < entries.length; j++) {
      const next = entries[j];
      if (next === undefined || next.kind === "parent-header") break;
      if (next.kind === "repo-header" || next.kind === "remote-repo-header") return true;
    }
    return false;
  });
}

/** The static AgentTreeComponent.rowRepoPath. */
function rowRepoPath(f: FlatEntry): string | null {
  return f.kind === "repo-header" ? f.repoPath : f.kind === "agent" ? f.agent.repoPath : null;
}

function matchesSelection(t: OldTree, f: FlatEntry, key: string | null): boolean {
  if (key === null || rowKey(t, f) !== key) return false;
  const repo = rowRepoPath(f);
  return repo === null || t.selectedRowRepo === null || repo === t.selectedRowRepo;
}

function isSelectedRow(t: OldTree, f: FlatEntry): boolean {
  return t.hasSelection && matchesSelection(t, f, t.selectedId);
}

function favoritesEmptyHint(t: OldTree): string {
  const byKey = buildAgentLookup(t);
  const hasFavoriteRow = t.flatList.some(
    (f) => f.kind === "agent" && !f.agent.archived && hasFavoriteInChain(t, f.agent, byKey),
  );
  const hasPeerFavorite = [...t.peerRepos.values()].some(repo => favoriteRemoteAgents(repo, t.favoriteAgentIds).size > 0);
  return hasFavoriteRow || hasPeerFavorite ? "No favorites match the V filter" : "No favorites — press . on an agent";
}

// ── src/tui/peer-repos.ts ──

interface MachineRoot {
  link: PeerLinkState;
  root: RemoteAgent;
  children: Map<RemoteAgent, RemoteAgent[]>;
  visited: Set<RemoteAgent>;
  ids: ReadonlySet<string>;
}

function collectPeerRepos(links: readonly PeerLinkState[]): Map<string, PeerRepo> {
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
      if (agent.agentType !== REPO_COORDINATOR_TYPE) byRepo.get(key)?.push(agent);
    }
    for (const [key, agents] of byRepo) {
      const { roots: machineRoots, children } = machineForest(agents);
      const visited = new Set<RemoteAgent>();
      const ids = idsByRepo.get(key) ?? new Set<string>();
      const list = roots.get(key) ?? [];
      for (const root of machineRoots) list.push({ link, root, children, visited, ids });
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

function favoriteRemoteAgents(repo: PeerRepo, favorites: ReadonlySet<string>): Set<AgentRow> {
  const shown = new Set<AgentRow>();
  for (const { row, parent } of repo.nodes) {
    const { manager, repoRegistryName } = row.remote;
    if (favorites.has(peerEntryKey(row)) || (parent >= 0 && shown.has(repo.nodes[parent]!.row))
      || (manager !== null && favorites.has(fullyQualifiedAgentId(row.peerName, repoRegistryName, manager)))) {
      shown.add(row);
    }
  }
  return shown;
}

function rootSpawnEpochs(repo: PeerRepo): Map<RemoteAgent, number> {
  const epochs: number[] = [];
  const byAgent = new Map<RemoteAgent, number>();
  for (const { row, parent } of repo.nodes) {
    const epoch = parent < 0 ? row.remote.createdEpoch : epochs[parent]!;
    epochs.push(epoch);
    byAgent.set(row.remote, epoch);
  }
  return byAgent;
}

function visibleRemoteAgents(repo: PeerRepo, keep: (row: AgentRow) => boolean): AgentRow[] {
  const nearest: number[] = [];
  const parents: number[] = [];
  const lastChild = new Map<number, number>();
  const rows: AgentRow[] = [];
  for (const { parent, row } of repo.nodes) {
    const visibleParent = parent < 0 ? -1 : nearest[parent]!;
    if (!keep(row)) {
      nearest.push(visibleParent);
      continue;
    }
    nearest.push(rows.length);
    parents.push(visibleParent);
    lastChild.set(visibleParent, rows.length);
    rows.push(row);
  }
  const prefixes: string[] = [];
  return rows.map((row, index) => {
    const parent = parents[index]!;
    const prefix = parent < 0 ? "" : prefixes[parent]!;
    const last = lastChild.get(parent) === index;
    const connector = prefix + (last ? "└── " : "├── ");
    prefixes.push((prefix + (last ? "    " : "│   ")).slice(-4 * (MAX_REMOTE_DEPTH - 1)));
    return { ...row, connector };
  });
}

function machineForest(agents: RemoteAgent[]): { roots: RemoteAgent[]; children: Map<RemoteAgent, RemoteAgent[]> } {
  const byId = new Map<string, RemoteAgent>();
  for (const agent of agents) if (!byId.has(agent.id)) byId.set(agent.id, agent);
  const parentOf = (agent: RemoteAgent): RemoteAgent | undefined => {
    const parent = agent.manager === null ? undefined : byId.get(agent.manager);
    return parent === agent ? undefined : parent;
  };
  const children = new Map<RemoteAgent, RemoteAgent[]>();
  const roots: RemoteAgent[] = [];
  for (const agent of agents) {
    const parent = parentOf(agent);
    if (parent === undefined) {
      roots.push(agent);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(agent);
    else children.set(parent, [agent]);
  }

  // Agents no root reaches are in a cycle: enter each cycle at its first agent.
  const reached = new Set<RemoteAgent>();
  const reach = (start: RemoteAgent): void => {
    const stack = [start];
    while (stack.length > 0) {
      const agent = stack.pop()!;
      if (reached.has(agent)) continue;
      reached.add(agent);
      for (const child of children.get(agent) ?? []) stack.push(child);
    }
  };
  for (const root of roots) reach(root);
  for (const agent of agents) {
    if (!reached.has(agent)) {
      roots.push(agent);
      reach(agent);
    }
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.createdEpoch - b.createdEpoch);
  return { roots, children };
}

function appendTrees(repo: PeerRepo, roots: readonly MachineRoot[]): void {
  // A cycle can revisit a node, but the parent always precedes its child.
  for (const { link, root, children, visited, ids } of roots) {
    const stack = [{ agent: root, parent: -1 }];
    while (stack.length > 0) {
      const { agent, parent } = stack.pop()!;
      if (visited.has(agent)) continue;
      visited.add(agent);
      const index = repo.nodes.length;
      repo.nodes.push({
        parent,
        row: { kind: "remote-agent", peerId: link.id, peerName: link.name, remote: agent,
          // An empty manager is no manager, as in buildAgentTree.
          connector: "", linkStatus: peerLinkStatus(link), orphaned: !!agent.manager && !ids.has(agent.manager) },
      });
      const kids = children.get(agent) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ agent: kids[i]!, parent: index });
    }
  }
}

// ──────────────────────────── Generators ────────────────────────────

/** mulberry32: a small seeded PRNG, so a scenario replays from its seed alone. */
class Rng {
  private a: number;
  constructor(seed: number) {
    this.a = seed >>> 0;
  }
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** An integer in [lo, hi]. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }
  subset<T>(items: readonly T[], p: number): T[] {
    return items.filter(() => this.chance(p));
  }
}

/** What kind of trees a test generates. */
interface Profile {
  localRepos: [number, number];
  localAgents: [number, number];
  links: [number, number];
  /** Chance that a repo (local, or one machine's remote repo) gets a forced 2- or 3-cycle (remote: 1 to 3). */
  cycles: number;
  /** Chance that a remote repo gets a 9 to 14 level manager chain. */
  deepChains: number;
  /** Managers are mostly stopped and leaves mostly live, so the V filter hides managers above shown agents. */
  stoppedManagers: boolean;
  /** The filter a scenario starts with; random when unset. */
  filter?: RepoFilter;
  /** Operations never change the filter. */
  fixedFilter: boolean;
  /** Chance the Favorites view starts on. */
  favoritesOnly: number;
  /** Chance each candidate key starts as a favorite. */
  favoriteRate: number;
}

const BASE: Profile = {
  localRepos: [0, 4], localAgents: [0, 15], links: [0, 3], cycles: 0.15, deepChains: 0.1,
  stoppedManagers: false, fixedFilter: false, favoritesOnly: 0.3, favoriteRate: 0.12,
};

const STATES = ["running", "waiting", "stopped", "complete", "creating"] as const;
const FILTERS: readonly RepoFilter[] = ["all", "non-empty", "running-only"];
/** Distinct registry names, also ignoring case: two local repos under one name are the one deliberate difference (see the top). */
const LOCAL_NAMES = ["alpha", "Beta", "gamma", "Delta", "app"];
const NICKNAMES = ["Zed", "aaa", "Middle", "Nick"];
const PARENT_DIRS = ["/dev/one", "/dev/two"];
const PEER_NAMES = ["Desk", "Laptop", "Mini"];
const PEER_ONLY_NAMES = ["Shared", "peer-tool", "Zulu", "aardvark"];
const MACHINE_NAMES = ["ThisMac", "Studio"];

/** A spawn time from a small range, so ties are common, locally and across machines. */
function epoch(rng: Rng): number {
  return 100 + rng.int(0, 5) * 10;
}

function liveState(rng: Rng): string {
  return rng.pick(STATES.filter((s) => s !== "stopped"));
}

/**
 * A manager for the agent at `index` of `ids` (its repo on its machine, in
 * generation order): none, an earlier or later agent, itself, a missing id,
 * `""`, or an id that exists only in `otherIds` (another repo).
 */
function pickManager(rng: Rng, ids: readonly string[], index: number, otherIds: readonly string[], goneId: string): string | null {
  const r = rng.next();
  if (r < 0.32) return null;
  if (r < 0.55 && index > 0) return ids[rng.int(0, index - 1)]!;
  if (r < 0.68 && index < ids.length - 1) return ids[rng.int(index + 1, ids.length - 1)]!;
  if (r < 0.73) return ids[index]!;
  if (r < 0.83) return goneId;
  if (r < 0.88) return "";
  if (r < 0.95 && otherIds.length > 0) return rng.pick(otherIds);
  return null;
}

/** Point `members` at each other in a ring: a cycle of members.length (1 is a self manager). */
function makeCycle(members: { manager: string | null; id: string }[]): void {
  for (let i = 0; i < members.length; i++) members[i]!.manager = members[(i + 1) % members.length]!.id;
}

/** Stopped managers over live agents (Profile.stoppedManagers). */
function stopManagers<T extends { id: string; manager: string | null; state: string }>(rng: Rng, agents: T[]): void {
  const managers = new Set(agents.map((a) => a.manager));
  for (const agent of agents) agent.state = managers.has(agent.id) ? (rng.chance(0.75) ? "stopped" : liveState(rng)) : (rng.chance(0.8) ? liveState(rng) : "stopped");
}

interface LocalRepoSpec { name: string; nickname?: string; path: string }
interface LocalAgentSpec { id: string; repo: number; state: string; manager: string | null; createdEpoch: number; agentType?: string }
interface LocalSpec {
  repos: LocalRepoSpec[];
  agents: LocalAgentSpec[];
  coordinator?: { state: string; age: string };
  groupByParent: boolean;
  /** The tree's registeredRepos: the repos, or none (a single repo shown without its registration). */
  registered: boolean;
}

function genLocal(rng: Rng, profile: Profile): LocalSpec {
  const repoCount = rng.int(...profile.localRepos);
  const nicknames = rng.shuffle(NICKNAMES);
  const repos = rng.shuffle(LOCAL_NAMES).slice(0, repoCount).map((name, i): LocalRepoSpec => ({
    name, path: `${rng.pick(PARENT_DIRS)}/${name}`, ...(rng.chance(0.3) ? { nickname: nicknames[i]! } : {}),
  }));
  const agents: LocalAgentSpec[] = [];
  const agentCount = repos.length === 0 ? 0 : rng.int(...profile.localAgents);
  for (let i = 0; i < agentCount; i++) {
    const repo = rng.int(0, repos.length - 1);
    const elsewhere = agents.filter((a) => a.repo !== repo && !agents.some((b) => b.repo === repo && b.id === a.id));
    // Sometimes an id another repo also has: two agents, two keys.
    const id = elsewhere.length > 0 && rng.chance(0.12) ? rng.pick(elsewhere).id : `l${i}`;
    agents.push({ id, repo, state: rng.pick(STATES), manager: null, createdEpoch: epoch(rng),
      ...(rng.chance(0.06) ? { agentType: REPO_COORDINATOR_TYPE } : {}) });
  }
  repos.forEach((_, repo) => {
    const own = agents.filter((a) => a.repo === repo);
    const ids = own.map((a) => a.id);
    const otherIds = agents.filter((a) => a.repo !== repo && !ids.includes(a.id)).map((a) => a.id);
    own.forEach((agent, index) => { agent.manager = pickManager(rng, ids, index, otherIds, "gone-l"); });
    if (own.length >= 2 && rng.chance(profile.cycles)) makeCycle(rng.shuffle(own).slice(0, rng.int(2, Math.min(3, own.length))));
  });
  if (profile.stoppedManagers) stopManagers(rng, agents);
  return {
    repos, agents, groupByParent: rng.chance(0.5), registered: repos.length !== 1 || rng.chance(0.7),
    ...(rng.chance(0.8) ? { coordinator: { state: rng.pick(STATES), age: "5m" } } : {}),
  };
}

/** The flat list the watcher would publish for `spec` (src/watcher.ts): fresh agents through the real pipeline. */
function buildLocal(spec: LocalSpec): FlatEntry[] {
  const agents = spec.agents.map((a) => {
    const repo = spec.repos[a.repo]!;
    const agent = makeAgent({ id: a.id, repoPath: repo.path, repoName: repoDisplayName(repo), repoRegistryName: repo.name });
    setAgentState(agent, a.state);
    agent.meta.manager = a.manager;
    agent.meta.created_epoch = a.createdEpoch;
    if (a.agentType) agent.meta.agentType = a.agentType;
    return agent;
  });
  const repoInfos = spec.repos.map((r) => ({ name: repoDisplayName(r), path: r.path, registryName: r.name }));
  return flattenAgentTree(buildAgentTree(agents), repoInfos, spec.coordinator, spec.groupByParent);
}

function registeredRepos(spec: LocalSpec): RepoEntry[] {
  return spec.registered ? spec.repos.map(({ name, nickname, path }) => ({ name, path, ...(nickname ? { nickname } : {}) })) : [];
}

/** A local name in some other case, as another machine may have registered it. */
function caseVariant(rng: Rng, name: string): string {
  return rng.pick([name, name.toUpperCase(), name.toLowerCase(), name[0]!.toUpperCase() + name.slice(1).toLowerCase()]);
}

interface RemoteDraft { id: string; manager: string | null; state: string; createdEpoch: number; agentType: string | null }

function remoteAgent(rng: Rng, repo: RemoteRepo, draft: RemoteDraft): RemoteAgent {
  return {
    id: draft.id, nickname: rng.chance(0.2) ? `nick-${draft.id}` : null, repoName: repo.displayName,
    repoRegistryName: repo.registryName, repoPath: `/peer/${repo.registryName}`, state: draft.state,
    agentType: draft.agentType, manager: draft.manager, createdEpoch: draft.createdEpoch,
    model: rng.chance(0.5) ? "claude:sonnet" : null, icon: "⚙", summary: "",
  };
}

/** One machine's agents in one repo it reports. */
function genRemoteAgents(rng: Rng, profile: Profile, repo: RemoteRepo): RemoteAgent[] {
  const drafts: RemoteDraft[] = [];
  const count = rng.int(0, 6);
  for (let i = 0; i < count; i++) {
    // Sometimes a duplicate id: the peer's text, which nothing guarantees unique.
    const id = drafts.length > 0 && rng.chance(0.06) ? rng.pick(drafts).id : `r${i}`;
    drafts.push({ id, manager: null, state: rng.pick(STATES), createdEpoch: epoch(rng), agentType: rng.pick(["worker", null, "manager"]) });
  }
  const ids = drafts.map((d) => d.id);
  // Ids past this repo's count: another repo on the same machine often has them.
  const otherIds = [`r${count}`, `r${count + 1}`];
  drafts.forEach((draft, index) => { draft.manager = pickManager(rng, ids, index, otherIds, "gone-r"); });
  if (drafts.length >= 1 && rng.chance(profile.cycles)) makeCycle(rng.shuffle(drafts).slice(0, rng.int(1, Math.min(3, drafts.length))));
  if (drafts.length >= 1 && rng.chance(0.2)) {
    // A repo coordinator (never drawn) with children.
    drafts.push({ id: "rc", manager: null, state: rng.pick(STATES), createdEpoch: epoch(rng), agentType: REPO_COORDINATOR_TYPE });
    for (const draft of rng.subset(drafts.slice(0, -1), 0.5)) draft.manager = "rc";
  }
  if (rng.chance(profile.deepChains)) {
    // 9 to 14 levels, as the repo's first tree (followed by later roots) or its last.
    const length = rng.int(9, 14);
    const rootEpoch = rng.pick([50, 200]);
    for (let level = 0; level < length; level++) {
      drafts.push({ id: `d${level}`, manager: level === 0 ? null : `d${level - 1}`, state: rng.pick(STATES),
        createdEpoch: rootEpoch + level, agentType: "worker" });
      // A sibling now and then, so the chain's prefixes mix "│   " and "    ".
      if (level > 0 && rng.chance(0.2)) {
        drafts.push({ id: `d${level}s`, manager: `d${level - 1}`, state: rng.pick(STATES), createdEpoch: rootEpoch + level + rng.pick([-1, 1]), agentType: "worker" });
      }
    }
    if (rng.chance(0.5)) drafts.push({ id: "after", manager: null, state: rng.pick(STATES), createdEpoch: 210, agentType: "worker" });
  }
  if (profile.stoppedManagers) stopManagers(rng, drafts);
  // The peer sends its list in no particular order.
  return (rng.chance(0.5) ? rng.shuffle(drafts) : drafts).map((draft) => remoteAgent(rng, repo, draft));
}

function genLinks(rng: Rng, profile: Profile, localNames: readonly string[]): PeerLinkState[] {
  const count = rng.int(...profile.links);
  const names = rng.shuffle(PEER_NAMES);
  const links: PeerLinkState[] = [];
  for (let i = 0; i < count; i++) {
    // Names are distinct, with a small chance two peers share one.
    const name = i > 0 && rng.chance(0.1) ? links[0]!.name : names[i]!;
    const seen = new Set<string>();
    const repos: RemoteRepo[] = [];
    for (const candidate of rng.shuffle([...localNames.map((n) => caseVariant(rng, n)), ...PEER_ONLY_NAMES])) {
      if (repos.length >= rng.int(0, 4) || seen.has(candidate.toLowerCase())) continue;
      seen.add(candidate.toLowerCase());
      const remoteUrl = rng.chance(0.5) ? `git@host:${candidate}.git` : null;
      repos.push({ registryName: candidate, displayName: rng.chance(0.3) ? `${candidate} (nick)` : candidate,
        remoteUrl, relPath: rng.chance(0.6) ? `src/${candidate}` : null });
    }
    const agents = repos.flatMap((repo) => genRemoteAgents(rng, profile, repo));
    if (rng.chance(0.05)) {
      // An agent in a repo the peer did not list.
      agents.push(remoteAgent(rng, { registryName: "unlisted", displayName: "unlisted", remoteUrl: null, relPath: null },
        { id: "u0", manager: null, state: "running", createdEpoch: epoch(rng), agentType: null }));
    }
    const connected = rng.chance(0.7);
    const noList = !connected && rng.chance(0.15);
    links.push({
      id: `peer-${i}`, name, connected, connectedAt: connected ? 1_000 + i : null,
      lastOkAt: connected ? 2_000 : rng.pick([null, 3_000]), lastError: connected ? null : rng.pick([null, "closed"]),
      coordinator: rng.chance(0.5) ? { state: rng.pick(STATES) } : null,
      repos: noList ? null : repos, agents: noList ? null : agents, questions: [],
    });
  }
  return links;
}

/** setPeerLinks' second argument: the paired peers, sometimes one without a link, in any order. */
function genPeers(rng: Rng, links: readonly PeerLinkState[]): { id: string; name: string }[] {
  const peers = links.map(({ id, name }) => ({ id, name }));
  if (rng.chance(0.25)) peers.push({ id: "peer-ghost", name: "Ghost" });
  return rng.chance(0.3) ? rng.shuffle(peers) : peers;
}

// ───────────────────────────── Harness ─────────────────────────────

/** The private fields the fixture is fed, read through one typed cast. The rewrite keeps these names. */
interface TreeInternals {
  selectedId: string | null;
  hasSelection: boolean;
  selectedRowRepo: string | null;
  _stickyRevealedRepoPath: string | null;
  favoritesEmptyHint(): string;
}

class Harness {
  readonly tree = new AgentTreeComponent();
  /** setPeerLinks' arguments as last passed, for the fixture. */
  links: PeerLinkState[] = [];
  peers: { id: string; name: string }[] = [];
  local: LocalSpec;
  /** Candidate keys and names for the operations, including those of agents and repos since removed. */
  readonly agentKeys: string[];
  readonly repoPaths: string[];
  readonly remoteRepoNames: string[];

  constructor(local: LocalSpec, links: PeerLinkState[], machineName: string) {
    this.local = local;
    this.tree.machineName = machineName;
    const localKeys = local.agents.map((a) => localAgentKey(machineName, { repoRegistryName: local.repos[a.repo]!.name, id: a.id }));
    const goneLocal = local.repos.map((r) => localAgentKey(machineName, { repoRegistryName: r.name, id: "gone-l" }));
    const remoteKeys = links.flatMap((link) => (link.agents ?? []).map((a) => fullyQualifiedAgentId(link.name, a.repoRegistryName, a.id)));
    const goneRemote = links.flatMap((link) => (link.repos ?? []).map((r) => fullyQualifiedAgentId(link.name, r.registryName, "gone-r")));
    this.agentKeys = [...new Set([...localKeys, ...goneLocal, ...remoteKeys, ...goneRemote])];
    this.repoPaths = local.repos.map((r) => r.path);
    this.remoteRepoNames = [...new Set(links.flatMap((link) => (link.repos ?? []).map((r) => r.registryName)))];
  }

  get internals(): TreeInternals {
    return this.tree as unknown as TreeInternals;
  }

  setPeerLinks(links: PeerLinkState[], peers?: { id: string; name: string }[]): void {
    this.links = links;
    this.peers = peers ?? links;
    if (peers) this.tree.setPeerLinks(links, peers);
    else this.tree.setPeerLinks(links);
  }

  /** The fixture's input, read from the tree after an operation. */
  stateOf(): OldTreeInput {
    const { tree, internals } = this;
    return {
      flatList: tree.flatList, registeredRepos: tree.registeredRepos, links: this.links, peers: this.peers,
      machineName: tree.machineName, repoFilter: tree.repoFilter, favoritesOnly: tree.favoritesOnly,
      favoriteAgentIds: tree.favoriteAgentIds, pinnedRepoPaths: tree.pinnedRepoPaths,
      pinnedRemoteRepoNames: tree.pinnedRemoteRepoNames, hasSelection: internals.hasSelection,
      selectedId: internals.selectedId, selectedRowRepo: internals.selectedRowRepo,
      stickyRevealedRepoPath: internals._stickyRevealedRepoPath,
    };
  }
}

/** One line per row, for a failure message a person can read. */
function describeRow(f: FlatEntry): string {
  switch (f.kind) {
    case "agent":
      return `${f.connector}${f.agent.repoRegistryName}/${f.agent.id} ${f.agent.state} depth=${f.depth}`;
    case "remote-agent":
      return `${f.connector}${f.peerName}:${f.remote.repoRegistryName}/${f.remote.id} ${f.remote.state}${f.orphaned ? " orphaned" : ""}`;
    case "repo-header":
      return `▾ ${f.repoName} [${f.repoRegistryName}] hasAgents=${f.hasAgents} nonStopped=${f.hasNonStoppedAgents}`;
    case "remote-repo-header":
      return `▾ ${f.repoName} [remote ${f.repoRegistryName}] count=${f.agentCount}`;
    case "parent-header":
      return `# ${f.displayName}`;
    case "system-coordinator":
      return `◆ coordinator ${f.state}`;
    case "remote-coordinator":
      return `◇ ${f.peerName} ${f.linkStatus}`;
  }
}

function sideBySide(actual: FlatEntry[], expected: FlatEntry[]): string {
  const lines: string[] = [];
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    const a = actual[i] ? describeRow(actual[i]!) : "—";
    const e = expected[i] ? describeRow(expected[i]!) : "—";
    lines.push(`${a === e ? "   " : ">> "}tree:    ${a}\n   fixture: ${e}`);
  }
  return lines.join("\n");
}

/** Compare the tree with the fixture; on a mismatch, throw with the scenario, seed and operations. */
function check(h: Harness, context: () => string): void {
  const actual = h.tree.visibleList;
  const expected = oldVisibleList(h.stateOf());
  try {
    expect(actual).toEqual(expected);
    if (h.tree.favoritesOnly) expect(h.internals.favoritesEmptyHint()).toBe(oldFavoritesEmptyHint(h.stateOf()));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${context()}\n\nrows (>> marks a difference):\n${sideBySide(actual, expected)}\n\n${detail.slice(0, 4000)}`);
  }
}

interface Operation {
  weight: (h: Harness, profile: Profile) => number;
  run: (h: Harness, rng: Rng) => string;
}

const always = () => 1;

/** Remove an agent (or change one's state) and publish the rebuilt flat list, as the watcher would. */
function republishLocal(h: Harness, rng: Rng): string {
  const { agents } = h.local;
  if (agents.length === 0) {
    h.tree.setFlatList(buildLocal(h.local));
    return "setFlatList(same list, fresh agents)";
  }
  const index = rng.int(0, agents.length - 1);
  const target = agents[index]!;
  const name = `${h.local.repos[target.repo]!.name}/${target.id}`;
  if (rng.chance(0.75)) {
    h.local = { ...h.local, agents: agents.filter((_, i) => i !== index) };
    h.tree.setFlatList(buildLocal(h.local));
    return `setFlatList(removed ${name})`;
  }
  const state = rng.pick(STATES);
  h.local = { ...h.local, agents: agents.map((a, i) => (i === index ? { ...a, state } : a)) };
  h.tree.setFlatList(buildLocal(h.local));
  return `setFlatList(${name} now ${state})`;
}

/** Drop a link; the peer stays in setPeerLinks' peers or goes with it. */
function dropLink(h: Harness, rng: Rng): string {
  if (h.links.length === 0) {
    h.setPeerLinks([]);
    return "setPeerLinks([])";
  }
  const dropped = rng.pick(h.links);
  const links = h.links.filter((l) => l !== dropped);
  if (rng.chance(0.5)) {
    h.setPeerLinks(links, h.peers);
    return `setPeerLinks(dropped link ${dropped.id}, peers kept)`;
  }
  h.setPeerLinks(links);
  return `setPeerLinks(dropped link ${dropped.id})`;
}

const OPERATIONS: Operation[] = [
  { weight: () => 5, run: (h, rng) => { const d = rng.pick([1, 1, -1, -1, 2, -3]); h.tree.moveSelection(d); return `moveSelection(${d})`; } },
  { weight: () => 3, run: (h, rng) => { const d = rng.pick([1, -1] as const); h.tree.moveToRepo(d); return `moveToRepo(${d})`; } },
  { weight: () => 3, run: (h, rng) => {
    const key = rng.chance(0.9) && h.agentKeys.length > 0 ? rng.pick(h.agentKeys) : "Nowhere/none/x";
    return `selectAgentByKey(${JSON.stringify(key)}) → ${h.tree.selectAgentByKey(key)}`;
  } },
  { weight: () => 2, run: (h, rng) => {
    const path = rng.chance(0.9) && h.repoPaths.length > 0 ? rng.pick(h.repoPaths) : "/nowhere";
    return `selectByRepoPath(${JSON.stringify(path)}) → ${h.tree.selectByRepoPath(path)}`;
  } },
  { weight: always, run: (h) => `selectSystemCoordinator() → ${h.tree.selectSystemCoordinator()}` },
  { weight: always, run: (h) => { h.tree.deselect(); return "deselect()"; } },
  { weight: always, run: (h) => { h.tree.selectFirstRow(); return "selectFirstRow()"; } },
  { weight: (_, p) => (p.fixedFilter ? 0 : 2), run: (h, rng) => { const f = rng.pick(FILTERS); h.tree.setRepoFilter(f); return `setRepoFilter(${f})`; } },
  { weight: () => 1.5, run: (h, rng) => { const on = rng.chance(0.5); h.tree.setFavoritesOnly(on); return `setFavoritesOnly(${on})`; } },
  { weight: (h) => (h.agentKeys.length > 0 ? 2.5 : 0), run: (h, rng) => {
    const key = rng.pick(h.agentKeys);
    return `toggleFavorite(${JSON.stringify(key)}) → ${h.tree.toggleFavorite(key)}`;
  } },
  { weight: (h) => (h.repoPaths.length > 0 ? 1.5 : 0), run: (h, rng) => {
    const path = rng.pick(h.repoPaths);
    return `togglePinnedRepo(${JSON.stringify(path)}) → ${h.tree.togglePinnedRepo(path)}`;
  } },
  { weight: (h) => (h.remoteRepoNames.length > 0 ? 1.5 : 0), run: (h, rng) => {
    const name = caseVariant(rng, rng.pick(h.remoteRepoNames));
    return `togglePinnedRemoteRepo(${JSON.stringify(name)}) → ${h.tree.togglePinnedRemoteRepo(name)}`;
  } },
  // In place, with no call: the visible-list cache must notice.
  { weight: (h) => (h.agentKeys.length > 0 ? 1 : 0), run: (h, rng) => {
    const key = rng.pick(h.agentKeys);
    const set = h.tree.favoriteAgentIds;
    if (set.has(key)) set.delete(key);
    else set.add(key);
    return `favoriteAgentIds ${set.has(key) ? "add" : "delete"} ${JSON.stringify(key)} in place`;
  } },
  { weight: (h) => (h.repoPaths.length > 0 ? 1 : 0), run: (h, rng) => {
    const path = rng.pick(h.repoPaths);
    const set = h.tree.pinnedRepoPaths;
    if (set.has(path)) set.delete(path);
    else set.add(path);
    return `pinnedRepoPaths ${set.has(path) ? "add" : "delete"} ${JSON.stringify(path)} in place`;
  } },
  { weight: () => 1, run: republishLocal },
  { weight: (h) => (h.links.length > 0 ? 1 : 0), run: dropLink },
];

function pickOperation(rng: Rng, h: Harness, profile: Profile): Operation {
  const weights = OPERATIONS.map((op) => op.weight(h, profile));
  let r = rng.next() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < OPERATIONS.length; i++) {
    r -= weights[i]!;
    if (r < 0) return OPERATIONS[i]!;
  }
  return OPERATIONS[0]!;
}

/** Build one scenario from `seed`, compare, then run 5 to 10 random operations plus a republish and a dropped link, comparing after each. */
function runScenario(name: string, profile: Profile, seed: number): void {
  const rng = new Rng(seed);
  const local = genLocal(rng, profile);
  const links = genLinks(rng, profile, local.repos.map((r) => r.name));
  const h = new Harness(local, links, rng.pick(MACHINE_NAMES));
  const log: string[] = [];
  const context = () => [
    `[${name}] seed ${seed}, after ${log.length === 0 ? "setup" : `op ${log.length}: ${log.at(-1)}`}`,
    `replay: TREE_EQUIVALENCE_SEED=${seed} bun test src/tui/agent-tree-equivalence.test.ts -t "${name}"`,
    "operations:",
    ...(log.length === 0 ? ["  (setup only)"] : log.map((l, i) => `  ${i + 1}. ${l}`)),
  ].join("\n");

  // Setup, in the dashboard's order: machine name, layout, registry, then the two feeds.
  const tree = h.tree;
  tree.favoriteAgentIds = new Set(rng.subset(h.agentKeys, profile.favoriteRate));
  tree.pinnedRepoPaths = new Set(rng.subset(h.repoPaths, 0.25));
  tree.pinnedRemoteRepoNames = new Set(rng.subset(h.remoteRepoNames, 0.25).map((n) => n.toLowerCase()));
  tree.registeredRepos = registeredRepos(local);
  tree.setRepoFilter(profile.filter ?? rng.pick(FILTERS));
  tree.setFavoritesOnly(rng.chance(profile.favoritesOnly));
  tree.setFlatList(buildLocal(local));
  if (links.length > 0 || rng.chance(0.5)) {
    if (rng.chance(0.5)) h.setPeerLinks(links);
    else h.setPeerLinks(links, genPeers(rng, links));
  }
  check(h, context);

  const ops: Operation["run"][] = [];
  for (let i = rng.int(5, 10); i > 0; i--) ops.push(pickOperation(rng, h, profile).run);
  ops.splice(rng.int(0, ops.length), 0, republishLocal);
  ops.splice(rng.int(0, ops.length), 0, dropLink);
  for (const run of ops) {
    log.push(run(h, rng));
    check(h, context);
  }
}

const SEEDS_PER_TEST = 50;
const replaySeed = process.env.TREE_EQUIVALENCE_SEED === undefined ? null : Number(process.env.TREE_EQUIVALENCE_SEED);

/** The seeds of the test numbered `testIndex`, or only the replayed one. */
function seeds(testIndex: number): number[] {
  if (replaySeed !== null) return [replaySeed];
  return Array.from({ length: SEEDS_PER_TEST }, (_, i) => testIndex * 10_000 + i);
}

/** A test named `name` that runs `profile` over its seeds; `index` keeps each test's seeds apart. */
function scenarios(name: string, index: number, profile: Profile): void {
  test(name, () => {
    for (const seed of seeds(index)) runScenario(name, profile, seed);
  });
}

describe("Agents tree visible list matches the pre-Phase-4 algorithm", () => {
  scenarios("local only", 1, { ...BASE, links: [0, 0] });
  scenarios("remote only", 2, { ...BASE, localRepos: [0, 0], links: [1, 3] });
  scenarios("mixed local and remote", 3, { ...BASE, localRepos: [1, 4], links: [1, 3] });
  scenarios("cycles", 4, { ...BASE, localRepos: [1, 4], links: [1, 3], cycles: 0.9 });
  scenarios("deep chains", 5, { ...BASE, localRepos: [1, 4], links: [1, 3], deepChains: 0.8 });
  describe("hidden managers under each V filter", () => {
    FILTERS.forEach((filter, i) => {
      scenarios(`V filter ${filter}`, 6 + i, { ...BASE, localRepos: [1, 4], links: [0, 3], stoppedManagers: true, filter, fixedFilter: true });
    });
  });
  scenarios("Favorites", 9, { ...BASE, localRepos: [1, 4], links: [0, 3], favoritesOnly: 1, favoriteRate: 0.3 });
});
