/**
 * Randomized equivalence test for the Agents tree's visible list. It was the
 * proof for Phase 4 of docs/plans/local-remote-agent-sharing-plan.md ("one
 * tree builder"), which had to leave `AgentTreeComponent.visibleList`
 * identical for every input. Phase 11 ("tree parity and the local tree fix")
 * then changed four things on purpose; this test proves that nothing else
 * changed.
 *
 * The oracle. The first half of this file is a fixture of two frozen copies,
 * which no production change reaches:
 * - The local pipeline before Phase 11: buildAgentTree, flattenAgentTree and
 *   the Agent-based subtreeHasRunning / subtreeHasNonStopped, copied from
 *   src/agents.ts at 93148a0a^. `buildLocalOld` runs it for the oracle;
 *   `buildLocal` runs the production pipeline for the tree. buildAgentTree
 *   writes `children` and `orphaned` into its agents, so each pipeline gets
 *   its own fresh agents from the same spec, at setup and at every republish.
 * - The tree algorithm before Phase 4 (agent/share-p4 at a626a254), copied
 *   from src/tui/agent-tree.ts and src/tui/peer-repos.ts and turned into
 *   standalone functions. The conversion is mechanical (`this.x` became
 *   `t.x`); no logic was changed, even where it looks odd. Its running-only
 *   rule calls the copied subtreeHasNonStopped, over the old agents.
 * The copies import from production only helpers that Phase 11 left as they
 * were (treeConnectors, buildParentDisplayNames, the state predicates, the
 * row keys).
 *
 * The second half generates trees from fixed seeds, drives a real
 * AgentTreeComponent through its public API, and after every operation
 * compares its visibleList with the oracle's. A failure names the test, the
 * seed, the operations so far and the exempt segments, shows both lists side
 * by side, and prints the command that replays that one seed
 * (TREE_EQUIVALENCE_SEED).
 *
 * The four intended differences (Phase 11):
 * 1. Vanishing local agents come back. The local flat list now holds the
 *    members of a manager cycle (entered at the first unreached agent in
 *    buildAgentTree's input order, which may be an agent below the cycle),
 *    self-managed agents, and the children and descendants of a repo
 *    coordinator, at the root. A repo coordinator is hidden wherever it sits;
 *    before, only a root one was, and one under another agent was drawn.
 * 2. Favorites follow the manager chain, not the drawn tree, locally and
 *    remotely: a cycle drawn A→C→B from its entry A shows A when C is a
 *    favorite.
 * 3. Running-only keeps a stopped remote agent that has a non-stopped
 *    descendant, as it kept a local one; before, it hid and its rows moved up.
 * 4. A shared repo header (a local header with remote rows beneath it) ORs
 *    its running and non-stopped flags with the remote rows that show.
 *
 * How touched segments are found. Both visible lists are split into segments
 * (segmentsOf): the top rows (system and peer coordinators), the headerless
 * single repo's agent rows, each repo header with the agent rows beneath it,
 * and each parent-header. Segments are matched by key: a local repo by its
 * registry key and path, a remote-only repo by its registry key. Which
 * segments a change touches is computed from the state, never from the two
 * outputs (touchesOf):
 * - change 1: the local repo's rows differ between the old and new flat lists;
 * - change 2: Favorites is on, and for some agent in the repo the old
 *   drawn-tree rule (locally Phase 4's favoriteNodes, remotely the fixture's
 *   favoriteRemoteAgents) and the manager-chain rule disagree;
 * - change 3: running-only is on, and the repo has a remote agent, not the
 *   selected row and passing Favorites when that is on, that is stopped and
 *   has a non-stopped descendant;
 * - a parent-header is touched when a segment in its span is.
 * Change 4 exempts nothing: a shared header's segment is compared exactly
 * except its two flags, which must equal the oracle's ORed with the states of
 * the remote rows shown beneath it. Every untouched segment is in both lists
 * or neither and is compared exactly, in order; a touched one is exempt only
 * from that, so the segments both lists hold still come in the same order.
 * The Favorites empty hint is compared unless change 1 or 2 applies anywhere.
 * Each test counts the segments it compared and exempted over its seeds, and
 * fails unless most were compared and, with peers, some segments drawing a
 * remote cycle were among them, so an exemption cannot quietly swallow
 * everything (a replay of one seed skips these counts). Each change also has
 * an explicit fixture at the end, with its old and new rows written out.
 *
 * One older deliberate difference: two local repos under one legacy registry
 * name (entries made before names were unique). The fixture looks a manager
 * up by full id across the whole flat list, so a repeated manager id can
 * resolve to the other repo's agent and pass a favorite, or a connector,
 * across. The new tree keeps each agent under its own repo's manager, as SPEC
 * §17.1 says. The generator never makes such repos (LOCAL_NAMES are distinct,
 * also ignoring case); "one legacy registry name for two local repos" in
 * agent-tree.test.ts pins the new result. Local rows come only through
 * flattenAgentTree, so the flat list never holds an archived row, as in
 * production.
 */
import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { AgentTreeComponent, type RepoFilter } from "./agent-tree";
import {
  buildAgentTree as productionBuildAgentTree, buildParentDisplayNames, flattenAgentTree as productionFlattenAgentTree,
  isRunningState, isVisibleUnderRunningFilter, type Agent, type FlatEntry, type RemoteEntry,
} from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import type { RemoteAgent, RemoteRepo } from "../peers/peer-link";
import { peerLinkStatus, type PeerLinkState } from "../peers/poller";
import { repoDisplayName, type RepoEntry } from "../registry";
import { treeConnectors, type BareLoneRoot } from "./agent-forest";
import { peerEntryKey } from "./peer-repos";
import { fullyQualifiedAgentId, localAgentKey, repoRowKey } from "./row-keys";
import { makeAgent, setAgentState } from "../test-utils";

// ───────────────────────────── Fixture ─────────────────────────────

// ── src/agents.ts before Phase 11 (93148a0a^): the local pipeline the oracle is fed ──

/** Compare agents by created_epoch (chronological — oldest first) */
function byCreatedEpoch(a: Agent, b: Agent): number {
  return a.meta.created_epoch - b.meta.created_epoch;
}

/**
 * Build agent tree: set children arrays based on manager field.
 * Returns only root agents (those with no manager, or whose manager isn't in the list).
 * Siblings at each level are sorted by created_epoch (oldest first).
 */
function buildAgentTree(agents: Agent[]): Agent[] {
  const keyOf = (repoPath: string, id: string): string => `${repoPath}\0${id}`;
  const byKey = new Map<string, Agent>();
  for (const agent of agents) {
    agent.children = [];
    agent.orphaned = false;
    // Non-archived agents take priority over archived ones with the same ID
    const key = keyOf(agent.repoPath, agent.id);
    const existing = byKey.get(key);
    if (!existing || existing.archived) {
      byKey.set(key, agent);
    }
  }

  const roots: Agent[] = [];
  for (const agent of agents) {
    const manager = agent.meta.manager ? byKey.get(keyOf(agent.repoPath, agent.meta.manager)) : undefined;
    if (manager && !manager.archived) {
      manager.children.push(agent);
    } else {
      // If manager is set but not found or is archived, mark as orphaned
      if (agent.meta.manager) {
        agent.orphaned = true;
      }
      roots.push(agent);
    }
  }

  // Sort siblings at each level by creation date (oldest first)
  roots.sort(byCreatedEpoch);
  for (const agent of agents) {
    if (agent.children.length > 1) {
      agent.children.sort(byCreatedEpoch);
    }
  }

  return roots;
}

/** True if `agent` or any non-archived descendant has a running-ish state. */
function subtreeHasRunning(agent: Agent): boolean {
  if (agent.archived) return false;
  if (isRunningState(agent.state)) return true;
  for (const child of agent.children) {
    if (subtreeHasRunning(child)) return true;
  }
  return false;
}

/** True if `agent` or any non-archived descendant is NOT stopped. */
function subtreeHasNonStopped(agent: Agent): boolean {
  if (agent.archived) return false;
  if (isVisibleUnderRunningFilter(agent.state)) return true;
  for (const child of agent.children) {
    if (subtreeHasNonStopped(child)) return true;
  }
  return false;
}

/** Flatten agent tree into display order (depth-first), with indentation level. */
function flattenAgentTree(
  roots: Agent[],
  repos: string[] | { name: string; path: string; registryName?: string }[] = [],
  coordinator?: { state: string; age: string },
  groupByParent: boolean = false,
): FlatEntry[] {
  // Normalize to {name, path} format
  const repoInfos: { name: string; path: string; registryName?: string }[] = repos.map((r) =>
    typeof r === "string" ? { name: r, path: "" } : r
  );
  const repoNames = repoInfos.map((r) => r.name);
  // Build maps from name → path and name → registry name for repo headers
  const repoPathByName = new Map<string, string>();
  const registryNameByName = new Map<string, string>();
  for (const r of repoInfos) {
    repoPathByName.set(r.name, r.path);
    registryNameByName.set(r.name, r.registryName ?? r.name);
  }
  const result: FlatEntry[] = [];

  // Prepend system coordinator entry before all repo headers
  if (coordinator) {
    result.push({ kind: "system-coordinator", state: coordinator.state, age: coordinator.age });
  }

  // Emit `trees` (depth first, archived agents and their subtrees left out)
  // with connectors from the one connector routine (src/tui/agent-forest.ts).
  function emitTrees(trees: Agent[], bareLoneRoot?: BareLoneRoot) {
    const rows: { agent: Agent; depth: number; parent: number }[] = [];
    const visit = (agent: Agent, depth: number, parent: number): void => {
      if (agent.archived) return;
      const index = rows.push({ agent, depth, parent }) - 1;
      for (const child of agent.children) visit(child, depth + 1, index);
    };
    for (const root of trees) visit(root, 0, -1);
    const connectors = treeConnectors(rows.map((row) => row.parent), bareLoneRoot ? { bareLoneRoot } : {});
    rows.forEach(({ agent, depth }, i) => result.push({ kind: "agent", agent, depth, connector: connectors[i]! }));
  }

  const nonArchivedRoots = roots.filter((r) => !r.archived);

  if (repoNames.length > 1) {
    // Group roots by repo name
    const repoGroups = new Map<string, Agent[]>();
    for (const agent of nonArchivedRoots) {
      const group = repoGroups.get(agent.repoName) ?? [];
      group.push(agent);
      repoGroups.set(agent.repoName, group);
    }

    // Collect all repo names: from agents + from repoNames (for empty repos)
    const allNames = new Set<string>(repoGroups.keys());
    for (const name of repoNames) allNames.add(name);

    // Sort alphabetically
    const sortedNames = [...allNames].sort((a, b) => a.localeCompare(b));

    // Emit a single repo (header + walked agents, or an empty-repo header).
    // Shared by the flat path and the group-by-parent path so the agent-walk
    // is never duplicated.
    const emitRepo = (repoName: string): void => {
      const agents = repoGroups.get(repoName);
      const repoPath = repoPathByName.get(repoName) ?? "";
      // A repo known only from its agents takes its registry name from them.
      const repoRegistryName = registryNameByName.get(repoName) ?? agents?.[0]?.repoRegistryName ?? repoName;
      if (agents && agents.length > 0) {
        // Filter out per-repo coordinators — they don't appear in the agent tree
        const nonCoordinators = agents.filter(a => a.meta.agentType !== REPO_COORDINATOR_TYPE);
        const hasRunningAgents = nonCoordinators.some(subtreeHasRunning);
        const hasNonStoppedAgents = nonCoordinators.some(subtreeHasNonStopped);
        // Repo with agents — emit repo header then walk agents
        result.push({ kind: "repo-header", repoName, repoRegistryName, repoPath, hasAgents: nonCoordinators.length > 0, hasRunningAgents, hasNonStoppedAgents });
        emitTrees(nonCoordinators);
      } else {
        // Empty repo — just a header
        result.push({ kind: "repo-header", repoName, repoRegistryName, repoPath, hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false });
      }
    };

    if (groupByParent) {
      // Group repos by the parent directory of their on-disk path. A repo with
      // an unknown path (empty string) is bucketed under a "" sentinel and gets
      // NO parent-header (dirname("") is meaningless — don't invent a group).
      const parentOf = (repoName: string): string => {
        const path = repoPathByName.get(repoName) ?? "";
        return path === "" ? "" : dirname(path);
      };
      const parentGroups = new Map<string, string[]>();
      for (const repoName of sortedNames) {
        const parent = parentOf(repoName);
        const group = parentGroups.get(parent) ?? [];
        group.push(repoName);
        parentGroups.set(parent, group);
      }
      // Sort parent groups alphabetically by parentDir; the "" sentinel sorts
      // first (its repos render flat, with no parent-header).
      const sortedParents = [...parentGroups.keys()].sort((a, b) => a.localeCompare(b));
      const realParents = sortedParents.filter((p) => p !== "");
      const displayNameFor = buildParentDisplayNames(realParents);
      for (const parentDir of sortedParents) {
        const repoNamesInGroup = parentGroups.get(parentDir)!; // already sorted (built from sortedNames)
        if (parentDir !== "") {
          result.push({ kind: "parent-header", parentDir, displayName: displayNameFor.get(parentDir)! });
        }
        for (const repoName of repoNamesInGroup) emitRepo(repoName);
      }
    } else {
      // Flat alphabetical repo list — byte-identical to pre-feature behavior.
      for (const repoName of sortedNames) emitRepo(repoName);
    }
  } else {
    // Filter out per-repo coordinators — they don't appear in the agent tree.
    // Headerless: a lone root draws no branch, and its children are the top level.
    const nonCoordRoots = nonArchivedRoots.filter(a => a.meta.agentType !== REPO_COORDINATOR_TYPE);
    emitTrees(nonCoordRoots, "flush");
  }
  return result;
}

// ── src/tui/agent-tree.ts and peer-repos.ts before Phase 4 (a626a254): the tree ──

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
  /** The old local pipeline's flat list (buildLocalOld), not the tree's. */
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

/** The oracle's state for `input`; buildVisibleList and favoritesEmptyHint read it. */
function oldTree(input: OldTreeInput): OldTree {
  return { ...input, peerCoordinators: peerCoordinatorRows(input.links, input.peers), peerRepos: collectPeerRepos(input.links) };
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

// ───────────────────────── Touched segments ─────────────────────────

type LocalRow = Extract<FlatEntry, { kind: "agent" }>;

/** The Phase 11 changes that can exempt a segment from exact comparison. Change 4 never does. */
type Change = 1 | 2 | 3;

/**
 * A run of a visible list that the comparison matches by `key`: the top rows
 * (system and peer coordinators), the headerless single repo's agent rows, a
 * repo header with the agent rows beneath it, or a parent-header alone.
 */
interface Segment {
  key: string;
  rows: FlatEntry[];
  /** The local repo whose agent rows it holds (localSegmentKey), or null. */
  localRepo: string | null;
  /** The peer repo whose rows join it (repoRowKey), or null. */
  peerRepo: string | null;
  /** The key of the parent-header whose span holds it in its list, or null. */
  parent: string | null;
}

const TOP_SEGMENT = "top";

function localSegmentKey(registryName: string, path: string): string {
  return `local ${repoRowKey(registryName)} ${path}`;
}

function segmentsOf(list: readonly FlatEntry[]): Segment[] {
  const segments: Segment[] = [];
  let parent: string | null = null;
  /** The segment agent rows join: the last header's, or the headerless repo's. */
  let joinable: Segment | null = null;
  const open = (key: string, localRepo: string | null, peerRepo: string | null, inSpan: boolean): Segment => {
    const segment: Segment = { key, rows: [], localRepo, peerRepo, parent: inSpan ? parent : null };
    segments.push(segment);
    return segment;
  };
  for (const row of list) {
    switch (row.kind) {
      case "system-coordinator":
      case "remote-coordinator": {
        const last = segments.at(-1);
        (last?.key === TOP_SEGMENT ? last : open(TOP_SEGMENT, null, null, false)).rows.push(row);
        joinable = null;
        break;
      }
      case "parent-header":
        parent = `parent ${row.parentDir} ${row.displayName}`;
        open(parent, null, null, false).rows.push(row);
        joinable = null;
        break;
      case "repo-header": {
        const key = localSegmentKey(row.repoRegistryName, row.repoPath);
        joinable = open(key, key, repoRowKey(row.repoRegistryName), true);
        joinable.rows.push(row);
        break;
      }
      case "remote-repo-header":
        joinable = open(`remote ${repoRowKey(row.repoRegistryName)}`, null, repoRowKey(row.repoRegistryName), true);
        joinable.rows.push(row);
        break;
      case "agent":
      case "remote-agent":
        if (joinable === null) {
          // Above every header: the headerless single repo, which no peer joins.
          const key = row.kind === "agent" ? localSegmentKey(row.agent.repoRegistryName, row.agent.repoPath) : "headerless remote";
          joinable = open(key, row.kind === "agent" ? key : null, null, true);
        }
        joinable.rows.push(row);
        break;
    }
  }
  return segments;
}

/** Which changes apply where in one state, computed from the inputs, never from the two outputs. */
interface Touches {
  /** Change 1: the local repos (localSegmentKey) whose rows differ between the old and new flat lists. */
  change1: Set<string>;
  /** Change 2: the local repos (localSegmentKey) and peer repos (repoRowKey) where the two Favorites rules disagree. */
  change2: Set<string>;
  /** Change 3: the peer repos (repoRowKey) with a stopped remote agent that running-only now keeps. */
  change3: Set<string>;
  /** The remote agents in a manager cycle of two or more on their machine. */
  remoteCycleMembers: Set<RemoteAgent>;
}

function changesOf(segment: Segment, touches: Touches): Change[] {
  const has = (set: ReadonlySet<string>, key: string | null): boolean => key !== null && set.has(key);
  const changes: Change[] = [];
  if (has(touches.change1, segment.localRepo)) changes.push(1);
  if (has(touches.change2, segment.localRepo) || has(touches.change2, segment.peerRepo)) changes.push(2);
  if (has(touches.change3, segment.peerRepo)) changes.push(3);
  return changes;
}

function touchesOf(t: OldTree, newFlatList: readonly FlatEntry[]): Touches {
  const lookups = machineRepos(t.links);
  const chain = (row: AgentRow): boolean => remoteChainReachesFavorite(row, lookups, t.favoriteAgentIds);
  const change2 = new Set<string>();
  const change3 = new Set<string>();
  if (t.favoritesOnly) {
    for (const segment of segmentsOf(newFlatList)) {
      const rows = segment.rows.filter((row): row is LocalRow => row.kind === "agent");
      if (segment.localRepo !== null && localFavoriteRulesDisagree(rows, t.machineName, t.favoriteAgentIds)) {
        change2.add(segment.localRepo);
      }
    }
    for (const [key, repo] of t.peerRepos) {
      const drawn = favoriteRemoteAgents(repo, t.favoriteAgentIds);
      if (repo.nodes.some(({ row }) => drawn.has(row) !== chain(row))) change2.add(key);
    }
  }
  if (t.repoFilter === "running-only") {
    for (const [key, repo] of t.peerRepos) {
      // Whether each node has a non-stopped descendant (nodes are in preorder, each after its parent).
      const liveBelow = repo.nodes.map(() => false);
      for (let i = repo.nodes.length - 1; i >= 0; i--) {
        const { row, parent } = repo.nodes[i]!;
        if (parent >= 0 && (liveBelow[i] || isVisibleUnderRunningFilter(row.remote.state))) liveBelow[parent] = true;
      }
      const kept = repo.nodes.some(({ row }, i) => !isVisibleUnderRunningFilter(row.remote.state) && liveBelow[i]
        && !isSelectedRow(t, row) && (!t.favoritesOnly || chain(row)));
      if (kept) change3.add(key);
    }
  }
  return { change1: changedLocalRepos(t.flatList, newFlatList), change2, change3, remoteCycleMembers: remoteCycleMembers(lookups) };
}

/** Change 1: the local repos whose header or agent rows differ between the two flat lists. */
function changedLocalRepos(oldFlatList: readonly FlatEntry[], newFlatList: readonly FlatEntry[]): Set<string> {
  const runs = (list: readonly FlatEntry[]): Map<string, string> => new Map(segmentsOf(list).flatMap((segment) =>
    segment.localRepo === null ? [] : [[segment.localRepo, segment.rows.map(flatRowSignature).join("\n")] as const]));
  const before = runs(oldFlatList);
  const after = runs(newFlatList);
  return new Set([...before.keys(), ...after.keys()].filter((key) => before.get(key) !== after.get(key)));
}

/** A flat-list row as it draws: its own agent's fields, not the agent's children. */
function flatRowSignature(f: FlatEntry): string {
  if (f.kind !== "agent") return JSON.stringify(f);
  return `${f.connector}${f.agent.repoRegistryName}/${f.agent.id} depth=${f.depth} ${f.agent.state} orphaned=${f.agent.orphaned === true}`;
}

/** The flat list without its agent rows and header flags: what change 1 leaves as it was. */
function skeleton(flatList: readonly FlatEntry[]): unknown[] {
  return flatList.filter((f) => f.kind !== "agent").map((f) => (f.kind === "repo-header"
    ? { kind: f.kind, repoName: f.repoName, repoRegistryName: f.repoRegistryName, repoPath: f.repoPath }
    : f));
}

/**
 * Change 2, locally: whether, for some agent in one repo's run of new flat
 * rows, the old drawn-tree rule (Phase 4's favoriteNodes: a favorite, an
 * agent whose manager's key is one, and every row drawn beneath one of those)
 * and the manager-chain rule disagree.
 */
function localFavoriteRulesDisagree(rows: readonly LocalRow[], machine: string, favorites: ReadonlySet<string>): boolean {
  const keyOf = (agent: Agent): string => localAgentKey(machine, agent);
  const managerKeyOf = (agent: Agent): string | null => (agent.meta.manager
    ? localAgentKey(machine, { repoRegistryName: agent.repoRegistryName, id: agent.meta.manager })
    : null);
  const drawn: boolean[] = [];
  const open: number[] = [];
  rows.forEach((row, i) => {
    while (open.length > 0 && rows[open.at(-1)!]!.depth >= row.depth) open.pop();
    const parent = open.at(-1);
    const managerKey = managerKeyOf(row.agent);
    drawn.push((parent !== undefined && drawn[parent]!) || favorites.has(keyOf(row.agent))
      || (managerKey !== null && favorites.has(managerKey)));
    open.push(i);
  });
  // The chain rule: the agent, its manager, that manager's and so on, within
  // the repo's drawn agents; a manager not among them ends it, and its key
  // still counts. A repeat (a cycle) ends it with no favorite.
  const byKey = new Map<string, Agent>();
  for (const { agent } of rows) if (!byKey.has(keyOf(agent))) byKey.set(keyOf(agent), agent);
  const chain = (start: Agent): boolean => {
    const seen = new Set<Agent>([start]);
    for (let agent = start; ;) {
      if (favorites.has(keyOf(agent))) return true;
      const managerKey = managerKeyOf(agent);
      if (managerKey === null) return false;
      const manager = byKey.get(managerKey);
      if (manager === undefined || manager === agent) return favorites.has(managerKey);
      if (seen.has(manager)) return false;
      seen.add(manager);
      agent = manager;
    }
  };
  return rows.some((row, i) => drawn[i] !== chain(row.agent));
}

/** One machine's drawn agents in one repo it lists, with the manager each finds by id (the first drawn agent with it). */
interface MachineRepo {
  agents: RemoteAgent[];
  byId: Map<string, RemoteAgent>;
}

/** Each link's listed repos, keyed by `${link id} ${repoRowKey}`. A repo coordinator is never drawn, so it is left out. */
function machineRepos(links: readonly PeerLinkState[]): Map<string, MachineRepo> {
  const repos = new Map<string, MachineRepo>();
  for (const link of links) {
    const listed = new Set((link.repos ?? []).map((repo) => repoRowKey(repo.registryName)));
    for (const agent of link.agents ?? []) {
      const repoKey = repoRowKey(agent.repoRegistryName);
      if (!listed.has(repoKey) || agent.agentType === REPO_COORDINATOR_TYPE) continue;
      const key = `${link.id} ${repoKey}`;
      const repo = repos.get(key) ?? { agents: [], byId: new Map<string, RemoteAgent>() };
      repos.set(key, repo);
      repo.agents.push(agent);
      if (!repo.byId.has(agent.id)) repo.byId.set(agent.id, agent);
    }
  }
  return repos;
}

/**
 * Change 2, remotely: the manager-chain rule for one remote row, on its own
 * machine. A manager not found (also a hidden repo coordinator) or the agent
 * itself ends the chain, and its key still counts; a repeat ends it with no
 * favorite.
 */
function remoteChainReachesFavorite(row: AgentRow, repos: ReadonlyMap<string, MachineRepo>, favorites: ReadonlySet<string>): boolean {
  const byId = repos.get(`${row.peerId} ${repoRowKey(row.remote.repoRegistryName)}`)?.byId ?? new Map<string, RemoteAgent>();
  const keyOf = (agent: RemoteAgent, id: string): string => fullyQualifiedAgentId(row.peerName, agent.repoRegistryName, id);
  const seen = new Set<RemoteAgent>([row.remote]);
  for (let agent = row.remote; ;) {
    if (favorites.has(keyOf(agent, agent.id))) return true;
    if (agent.manager === null) return false;
    const manager = byId.get(agent.manager);
    if (manager === undefined || manager === agent) return favorites.has(keyOf(agent, agent.manager));
    if (seen.has(manager)) return false;
    seen.add(manager);
    agent = manager;
  }
}

/** The remote agents whose manager chain comes back to them in two steps or more. */
function remoteCycleMembers(repos: ReadonlyMap<string, MachineRepo>): Set<RemoteAgent> {
  const members = new Set<RemoteAgent>();
  for (const { agents, byId } of repos.values()) {
    const managerOf = (agent: RemoteAgent): RemoteAgent | undefined => (agent.manager === null ? undefined : byId.get(agent.manager));
    for (const agent of agents) {
      let at = managerOf(agent);
      for (let steps = 0; at !== undefined && at !== agent && steps < agents.length; steps++) at = managerOf(at);
      if (at === agent && managerOf(agent) !== agent) members.add(agent);
    }
  }
  return members;
}

/** The exempt segment keys of both lists, each with its reasons: the changes that touch it, or a parent-header's span. */
function exemptions(tree: readonly Segment[], oracle: readonly Segment[], touches: Touches): Map<string, string[]> {
  const exempt = new Map<string, string[]>();
  for (const segment of [...tree, ...oracle]) {
    const changes = changesOf(segment, touches);
    if (changes.length === 0) continue;
    exempt.set(segment.key, changes.map((change) => `change ${change}`));
    if (segment.parent !== null) exempt.set(segment.parent, ["span"]);
  }
  return exempt;
}

/** Counts over one test's checks: how much was compared exactly, and what was exempted and why. */
interface Stats {
  compared: number;
  exempted: number;
  /** Exempted segments per reason ("change 1" to "change 3", "span"); one segment can have several. */
  reasons: Record<string, number>;
  /** Segments drawing a remote cycle member, compared and exempted. */
  remoteCyclesCompared: number;
  remoteCyclesExempted: number;
  /** Shared headers checked by change 4's rule, and how many of them it raised a flag on. */
  sharedHeaders: number;
  sharedFlagsRaised: number;
  hintsCompared: number;
  hintsExempted: number;
}

function emptyStats(): Stats {
  return { compared: 0, exempted: 0, reasons: {}, remoteCyclesCompared: 0, remoteCyclesExempted: 0,
    sharedHeaders: 0, sharedFlagsRaised: 0, hintsCompared: 0, hintsExempted: 0 };
}

/**
 * Compare the tree's visible list with the oracle's, segment by segment: the
 * segments both lists hold come in the same order, every segment no change
 * touches is in both or neither, and each of those is identical (a shared
 * header by change 4's rule).
 */
function compareSegments(actual: readonly FlatEntry[], expected: readonly FlatEntry[], touches: Touches, stats: Stats): void {
  const tree = segmentsOf(actual);
  const oracle = segmentsOf(expected);
  const exempt = exemptions(tree, oracle, touches);
  const common = (segments: readonly Segment[], others: readonly Segment[]): string[] => {
    const keys = new Set(others.map((segment) => segment.key));
    return segments.map((segment) => segment.key).filter((key) => keys.has(key));
  };
  expect(common(tree, oracle)).toEqual(common(oracle, tree));
  const compared = tree.filter((segment) => !exempt.has(segment.key));
  const oracleCompared = oracle.filter((segment) => !exempt.has(segment.key));
  expect(compared.map((segment) => segment.key)).toEqual(oracleCompared.map((segment) => segment.key));
  compared.forEach((segment, i) => compareSegment(segment, oracleCompared[i]!, stats));

  const drawsRemoteCycle = (segment: Segment): boolean =>
    segment.rows.some((row) => row.kind === "remote-agent" && touches.remoteCycleMembers.has(row.remote));
  stats.compared += compared.length;
  stats.remoteCyclesCompared += compared.filter(drawsRemoteCycle).length;
  for (const [key, reasons] of exempt) {
    stats.exempted++;
    for (const reason of reasons) stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
    if ([...tree, ...oracle].some((segment) => segment.key === key && drawsRemoteCycle(segment))) stats.remoteCyclesExempted++;
  }
}

/** One untouched segment. A shared header's two flags follow change 4: the oracle's ORed with the remote rows shown beneath it. */
function compareSegment(segment: Segment, oracle: Segment, stats: Stats): void {
  const [header, ...rows] = segment.rows;
  const remoteStates = rows.flatMap((row) => (row.kind === "remote-agent" ? [row.remote.state] : []));
  if (header?.kind !== "repo-header" || remoteStates.length === 0) {
    expect(segment.rows).toEqual(oracle.rows);
    return;
  }
  const [oracleHeader, ...oracleRows] = oracle.rows;
  expect(rows).toEqual(oracleRows);
  if (oracleHeader?.kind !== "repo-header") throw new Error(`segment ${segment.key}: the oracle's first row is not its repo header`);
  const { hasRunningAgents, hasNonStoppedAgents, ...rest } = header;
  const { hasRunningAgents: wasRunning, hasNonStoppedAgents: wasNonStopped, ...oracleRest } = oracleHeader;
  expect(rest).toEqual(oracleRest);
  const raised = {
    hasRunningAgents: wasRunning || remoteStates.some(isRunningState),
    hasNonStoppedAgents: wasNonStopped || remoteStates.some(isVisibleUnderRunningFilter),
  };
  expect({ hasRunningAgents, hasNonStoppedAgents }).toEqual(raised);
  stats.sharedHeaders++;
  if (raised.hasRunningAgents !== wasRunning || raised.hasNonStoppedAgents !== wasNonStopped) stats.sharedFlagsRaised++;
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

/** Fresh agents for `spec`, in its order. Each pipeline needs its own: buildAgentTree writes `children` and `orphaned`. */
function freshAgents(spec: LocalSpec): Agent[] {
  return spec.agents.map((a) => {
    const repo = spec.repos[a.repo]!;
    const agent = makeAgent({ id: a.id, repoPath: repo.path, repoName: repoDisplayName(repo), repoRegistryName: repo.name });
    setAgentState(agent, a.state);
    agent.meta.manager = a.manager;
    agent.meta.created_epoch = a.createdEpoch;
    if (a.agentType) agent.meta.agentType = a.agentType;
    return agent;
  });
}

function repoInfos(spec: LocalSpec): { name: string; path: string; registryName: string }[] {
  return spec.repos.map((r) => ({ name: repoDisplayName(r), path: r.path, registryName: r.name }));
}

/** The flat list the watcher publishes for `spec` (src/watcher.ts): the production pipeline, which the tree is fed. */
function buildLocal(spec: LocalSpec): FlatEntry[] {
  return productionFlattenAgentTree(productionBuildAgentTree(freshAgents(spec)), repoInfos(spec), spec.coordinator, spec.groupByParent);
}

/** The flat list the pipeline before Phase 11 published for `spec`, which the oracle is fed. */
function buildLocalOld(spec: LocalSpec): FlatEntry[] {
  return flattenAgentTree(buildAgentTree(freshAgents(spec)), repoInfos(spec), spec.coordinator, spec.groupByParent);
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
  /** The old pipeline's flat list for `local`, the oracle's input; the tree holds the production one. */
  oldFlatList: FlatEntry[] = [];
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

  /** Publish `spec` as the watcher would: the production flat list to the tree, the old one to the oracle. */
  publishLocal(spec: LocalSpec): void {
    this.local = spec;
    this.oldFlatList = buildLocalOld(spec);
    this.tree.setFlatList(buildLocal(spec));
  }

  /** The fixture's input, read from the tree after an operation, with the old flat list. */
  stateOf(): OldTreeInput {
    const { tree, internals } = this;
    return {
      flatList: this.oldFlatList, registeredRepos: tree.registeredRepos, links: this.links, peers: this.peers,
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
      return `▾ ${f.repoName} [${f.repoRegistryName}] hasAgents=${f.hasAgents} running=${f.hasRunningAgents} nonStopped=${f.hasNonStoppedAgents}`;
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

/**
 * Compare the tree with the fixture, segment by segment, leaving out only the
 * segments a Phase 11 change touches (see the top of the file); on a
 * mismatch, throw with the scenario, seed, operations and exempt segments.
 */
function check(h: Harness, context: () => string, stats: Stats = emptyStats()): void {
  const actual = h.tree.visibleList;
  const t = oldTree(h.stateOf());
  const expected = buildVisibleList(t);
  const touches = touchesOf(t, h.tree.flatList);
  try {
    expect(skeleton(h.tree.flatList)).toEqual(skeleton(t.flatList));
    compareSegments(actual, expected, touches, stats);
    if (h.tree.favoritesOnly) {
      if (touches.change1.size > 0 || touches.change2.size > 0) stats.hintsExempted++;
      else {
        expect(h.internals.favoritesEmptyHint()).toBe(favoritesEmptyHint(t));
        stats.hintsCompared++;
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const exempt = [...exemptions(segmentsOf(actual), segmentsOf(expected), touches)]
      .map(([key, reasons]) => `  ${key} (${reasons.join(", ")})`);
    throw new Error(`${context()}\n\nexempt segments:\n${exempt.length > 0 ? exempt.join("\n") : "  (none)"}\n\n`
      + `rows (>> marks a difference):\n${sideBySide(actual, expected)}\n\n${detail.slice(0, 4000)}`);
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
    h.publishLocal(h.local);
    return "setFlatList(same list, fresh agents)";
  }
  const index = rng.int(0, agents.length - 1);
  const target = agents[index]!;
  const name = `${h.local.repos[target.repo]!.name}/${target.id}`;
  if (rng.chance(0.75)) {
    h.publishLocal({ ...h.local, agents: agents.filter((_, i) => i !== index) });
    return `setFlatList(removed ${name})`;
  }
  const state = rng.pick(STATES);
  h.publishLocal({ ...h.local, agents: agents.map((a, i) => (i === index ? { ...a, state } : a)) });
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
function runScenario(name: string, profile: Profile, seed: number, stats: Stats): void {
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
  h.publishLocal(local);
  if (links.length > 0 || rng.chance(0.5)) {
    if (rng.chance(0.5)) h.setPeerLinks(links);
    else h.setPeerLinks(links, genPeers(rng, links));
  }
  check(h, context, stats);

  const ops: Operation["run"][] = [];
  for (let i = rng.int(5, 10); i > 0; i--) ops.push(pickOperation(rng, h, profile).run);
  ops.splice(rng.int(0, ops.length), 0, republishLocal);
  ops.splice(rng.int(0, ops.length), 0, dropLink);
  for (const run of ops) {
    log.push(run(h, rng));
    check(h, context, stats);
  }
}

const SEEDS_PER_TEST = 50;
const replaySeed = process.env.TREE_EQUIVALENCE_SEED === undefined ? null : Number(process.env.TREE_EQUIVALENCE_SEED);

/** The seeds of the test numbered `testIndex`, or only the replayed one. */
function seeds(testIndex: number): number[] {
  if (replaySeed !== null) return [replaySeed];
  return Array.from({ length: SEEDS_PER_TEST }, (_, i) => testIndex * 10_000 + i);
}

/**
 * A test named `name` that runs `profile` over its seeds; `index` keeps each
 * test's seeds apart. Over all its seeds, most segments must have been
 * compared exactly, and with peers, some segments drawing a remote cycle
 * among them. A replay of one seed skips these two counts.
 */
function scenarios(name: string, index: number, profile: Profile): void {
  test(name, () => {
    const stats = emptyStats();
    for (const seed of seeds(index)) runScenario(name, profile, seed, stats);
    if (replaySeed !== null) return;
    const counts = `[${name}] ${JSON.stringify(stats)}`;
    if (stats.compared <= stats.exempted) throw new Error(`${counts}\nmost segments must be compared exactly`);
    if (profile.links[1] > 0 && stats.remoteCyclesCompared === 0) {
      throw new Error(`${counts}\nno segment drawing a remote cycle was compared exactly`);
    }
  });
}

describe("Agents tree visible list matches the old algorithm but for Phase 11's four changes", () => {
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

// ─────────────────────── Each Phase 11 change, old and new ───────────────────────

const FIXTURE_MACHINE = "ThisMac";

interface FixtureRemote { id: string; repo: string; manager: string | null; state: string; createdEpoch: number }

/** A connected peer listing `repos`, with `agents` in the order it sends them. */
function fixtureLink(name: string, repos: readonly string[], agents: readonly FixtureRemote[]): PeerLinkState {
  return {
    id: `peer-${name}`, name, connected: true, connectedAt: 1_000, lastOkAt: 2_000, lastError: null, coordinator: null,
    repos: repos.map((repo) => ({ registryName: repo, displayName: repo, remoteUrl: null, relPath: null })),
    agents: agents.map((a) => ({
      id: a.id, nickname: null, repoName: a.repo, repoRegistryName: a.repo, repoPath: `/peer/${a.repo}`, state: a.state,
      agentType: "worker", manager: a.manager, createdEpoch: a.createdEpoch, model: null, icon: "⚙", summary: "",
    })),
    questions: [],
  };
}

/** A tree set up as runScenario sets one up, with nothing selected; `favorites` turns the Favorites view on. */
function fixtureTree(local: LocalSpec, links: PeerLinkState[], options: { filter?: RepoFilter; favorites?: readonly string[] } = {}): Harness {
  const h = new Harness(local, links, FIXTURE_MACHINE);
  h.tree.favoriteAgentIds = new Set(options.favorites ?? []);
  h.tree.registeredRepos = registeredRepos(local);
  h.tree.setRepoFilter(options.filter ?? "all");
  h.tree.setFavoritesOnly(options.favorites !== undefined);
  h.publishLocal(local);
  if (links.length > 0) h.setPeerLinks(links);
  return h;
}

/**
 * The oracle's rows (old) and the tree's (new), and the segments the
 * randomized tests would exempt in this state, with why. It also runs the
 * randomized tests' check, which must accept the state.
 */
function fixtureOutputs(h: Harness): { oldRows: string[]; newRows: string[]; exempt: Record<string, string[]> } {
  const t = oldTree(h.stateOf());
  const expected = buildVisibleList(t);
  const actual = h.tree.visibleList;
  check(h, () => "explicit fixture");
  return {
    oldRows: expected.map(describeRow),
    newRows: actual.map(describeRow),
    exempt: Object.fromEntries(exemptions(segmentsOf(actual), segmentsOf(expected), touchesOf(t, h.tree.flatList))),
  };
}

describe("each Phase 11 change, with its old and new rows", () => {
  test("1. vanishing local agents come back: a 3-cycle, a self-managed agent, a coordinator's descendants", () => {
    const local: LocalSpec = {
      repos: [{ name: "alpha", path: "/dev/one/alpha" }, { name: "beta", path: "/dev/one/beta" }],
      agents: [
        { id: "lead", repo: 0, state: "running", manager: null, createdEpoch: 100 },
        // A repo coordinator nested under an agent, with a child of its own.
        { id: "nc", repo: 0, state: "waiting", manager: "lead", createdEpoch: 105, agentType: REPO_COORDINATOR_TYPE },
        { id: "nkid", repo: 0, state: "running", manager: "nc", createdEpoch: 170 },
        // c1 → c2 → c3 → c1, entered at c1 (the first in input order) and drawn c1 → c3 → c2.
        { id: "c1", repo: 0, state: "running", manager: "c2", createdEpoch: 110 },
        { id: "c2", repo: 0, state: "waiting", manager: "c3", createdEpoch: 120 },
        { id: "c3", repo: 0, state: "stopped", manager: "c1", createdEpoch: 130 },
        { id: "solo", repo: 0, state: "complete", manager: "solo", createdEpoch: 140 },
        // A root repo coordinator with a child and a grandchild.
        { id: "rc", repo: 1, state: "running", manager: null, createdEpoch: 90, agentType: REPO_COORDINATOR_TYPE },
        { id: "kid", repo: 1, state: "stopped", manager: "rc", createdEpoch: 150 },
        { id: "grandkid", repo: 1, state: "running", manager: "kid", createdEpoch: 160 },
      ],
      groupByParent: false, registered: true,
    };
    const out = fixtureOutputs(fixtureTree(local, []));
    // Old: the cycle, solo and rc's descendants are lost; the nested coordinator is drawn.
    expect(out.oldRows).toEqual([
      "▾ alpha [alpha] hasAgents=true running=true nonStopped=true",
      "└── alpha/lead running depth=0",
      "    └── alpha/nc waiting depth=1",
      "        └── alpha/nkid running depth=2",
      "▾ beta [beta] hasAgents=false running=false nonStopped=false",
    ]);
    // New: every coordinator is hidden and its children sit at the root; roots in spawn order.
    expect(out.newRows).toEqual([
      "▾ alpha [alpha] hasAgents=true running=true nonStopped=true",
      "├── alpha/lead running depth=0",
      "├── alpha/c1 running depth=0",
      "│   └── alpha/c3 stopped depth=1",
      "│       └── alpha/c2 waiting depth=2",
      "├── alpha/solo complete depth=0",
      "└── alpha/nkid running depth=0",
      "▾ beta [beta] hasAgents=true running=true nonStopped=true",
      "└── beta/kid stopped depth=0",
      "    └── beta/grandkid running depth=1",
    ]);
    expect(out.exempt).toEqual({ "local /alpha /dev/one/alpha": ["change 1"], "local /beta /dev/one/beta": ["change 1"] });
  });

  test("2. Favorites follow the manager chain: the cycle a → b → c → a drawn a → c → b shows a when c is a favorite", () => {
    const local: LocalSpec = {
      repos: [{ name: "alpha", path: "/dev/one/alpha" }, { name: "gamma", path: "/dev/one/gamma" }],
      agents: [
        { id: "a", repo: 0, state: "running", manager: "b", createdEpoch: 100 },
        { id: "b", repo: 0, state: "running", manager: "c", createdEpoch: 110 },
        { id: "c", repo: 0, state: "running", manager: "a", createdEpoch: 120 },
      ],
      groupByParent: false, registered: true,
    };
    const laptop = fixtureLink("Laptop", ["beta"], [
      { id: "a", repo: "beta", manager: "b", state: "running", createdEpoch: 100 },
      { id: "b", repo: "beta", manager: "c", state: "running", createdEpoch: 110 },
      { id: "c", repo: "beta", manager: "a", state: "running", createdEpoch: 120 },
    ]);
    const out = fixtureOutputs(fixtureTree(local, [laptop], { favorites: ["ThisMac/alpha/c", "Laptop/beta/c"] }));
    // Old: the local cycle never reached the flat list (change 1); on the peer, only c and the row drawn beneath it.
    expect(out.oldRows).toEqual([
      "▾ beta [remote beta] count=3",
      "└── Laptop:beta/c running",
      "    └── Laptop:beta/b running",
    ]);
    // New: a's chain a → b → c reaches the favorite, locally and on the peer.
    expect(out.newRows).toEqual([
      "▾ alpha [alpha] hasAgents=true running=true nonStopped=true",
      "└── alpha/a running depth=0",
      "    └── alpha/c running depth=1",
      "        └── alpha/b running depth=2",
      "▾ beta [remote beta] count=3",
      "└── Laptop:beta/a running",
      "    └── Laptop:beta/c running",
      "        └── Laptop:beta/b running",
    ]);
    expect(out.exempt).toEqual({ "local /alpha /dev/one/alpha": ["change 1", "change 2"], "remote /beta": ["change 2"] });
  });

  test("3. running-only keeps a stopped remote manager with a live child", () => {
    const local: LocalSpec = { repos: [], agents: [], groupByParent: false, registered: true };
    const laptop = fixtureLink("Laptop", ["beta"], [
      { id: "mgr", repo: "beta", manager: null, state: "stopped", createdEpoch: 100 },
      { id: "kid", repo: "beta", manager: "mgr", state: "running", createdEpoch: 110 },
    ]);
    const out = fixtureOutputs(fixtureTree(local, [laptop], { filter: "running-only" }));
    expect(out.oldRows).toEqual(["▾ beta [remote beta] count=2", "└── Laptop:beta/kid running"]);
    expect(out.newRows).toEqual(["▾ beta [remote beta] count=2", "└── Laptop:beta/mgr stopped", "    └── Laptop:beta/kid running"]);
    expect(out.exempt).toEqual({ "remote /beta": ["change 3"] });
  });

  test("4. a shared header counts the remote rows shown beneath it in its running and non-stopped flags", () => {
    const local: LocalSpec = {
      repos: [{ name: "alpha", path: "/dev/one/alpha" }, { name: "gamma", path: "/dev/one/gamma" }],
      agents: [
        { id: "old", repo: 0, state: "stopped", manager: null, createdEpoch: 100 },
        { id: "idle", repo: 1, state: "stopped", manager: null, createdEpoch: 100 },
      ],
      groupByParent: false, registered: true,
    };
    // alpha's only running agent is remote; gamma's only non-stopped one is remote, and not running.
    const laptop = fixtureLink("Laptop", ["alpha", "gamma"], [
      { id: "live", repo: "alpha", manager: null, state: "running", createdEpoch: 110 },
      { id: "wait", repo: "gamma", manager: null, state: "waiting", createdEpoch: 110 },
    ]);
    const out = fixtureOutputs(fixtureTree(local, [laptop]));
    expect(out.oldRows).toEqual([
      "▾ alpha [alpha] hasAgents=true running=false nonStopped=false",
      "├── alpha/old stopped depth=0",
      "└── Laptop:alpha/live running",
      "▾ gamma [gamma] hasAgents=true running=false nonStopped=false",
      "├── gamma/idle stopped depth=0",
      "└── Laptop:gamma/wait waiting",
    ]);
    expect(out.newRows).toEqual([
      "▾ alpha [alpha] hasAgents=true running=true nonStopped=true",
      "├── alpha/old stopped depth=0",
      "└── Laptop:alpha/live running",
      "▾ gamma [gamma] hasAgents=true running=false nonStopped=true",
      "├── gamma/idle stopped depth=0",
      "└── Laptop:gamma/wait waiting",
    ]);
    // Nothing is exempt: check compared both segments, the two flags by change 4's rule.
    expect(out.exempt).toEqual({});
  });
});
