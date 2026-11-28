/**
 * The Agents tab's tree builder (SPEC §20.5). Each repo is one forest of its
 * local and remote agents over one node type. One predicate decides which
 * nodes show, and one pass draws the connectors of the rows that do.
 *
 * - `nestByManager` is the one nesting rule, for local agents
 *   (buildAgentTree and flattenAgentTree in src/agents.ts) and each peer's
 *   agents (`collectPeerRepos` in peer-repos.ts).
 * - Local nodes come from the flat list's agent rows, nested as
 *   flattenAgentTree nested them (`localForest`). Remote nodes come from each
 *   peer's snapshot, nested per machine.
 * - `inSpawnOrder` places every local and remote tree under a header by its
 *   root's spawn time.
 * - `favoriteNodes` follows each node's manager links, not the drawn tree.
 * - `drawForest` hides what the predicate rejects, moves the shown rows below
 *   a hidden node up to its nearest shown ancestor, and draws the branches.
 * - `treeConnectors` is the one routine that builds connector strings, for
 *   drawForest and for flattenAgentTree in src/agents.ts.
 */
import type { Agent, FlatEntry } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import type { RemoteAgent } from "../peers/peer-link";
import { InjectionContext } from "../types";
import { localAgentKey } from "./row-keys";

/** What nestByManager needs to know about the items it nests. */
export interface NestOptions<T> {
  /** The item's manager when it is one of the items; undefined when it names none or its manager is not found. */
  managerOf: (item: T) => T | undefined;
  createdEpoch: (item: T) => number;
  /**
   * An item the tree never draws (a repo coordinator): it is left out, and
   * the items it manages sit at the root. Unset, every item is drawn.
   */
  hidden?: (item: T) => boolean;
}

export interface ManagerForest<T> {
  /** The root items, oldest first. */
  roots: T[];
  /**
   * Each item's children, oldest first. Every drawn item is a root or the
   * child of exactly one item, so walking these lists always ends.
   */
  children: Map<T, T[]>;
  /**
   * The manager relation itself: the manager each item names, hidden items
   * and hidden managers included, when it is found and is not the item
   * itself, also where the item does not sit beneath it (a manager cycle's
   * entry). The Favorites view follows it (SPEC §17.1, through a peer's
   * `ManagerRelation`, machineRelation in peer-repos.ts).
   */
  manager: Map<T, T>;
}

/**
 * The one nesting rule for agents, local and remote (SPEC §20.5):
 *
 * - An item sits beneath the manager `managerOf` finds.
 * - A self-managed item, an item whose manager is not found, and an item
 *   whose manager is hidden are roots.
 * - The items no root reaches are a manager cycle and the items beneath it.
 *   The first of them in `items` order becomes a root, which enters the
 *   cycle; until every item is reached, the next unreached one does too.
 * - Roots and siblings are in spawn order, oldest first. The sort is stable:
 *   siblings in the same second keep `items` order; roots in the same second
 *   keep the order they became roots in, so every ordinary root goes before
 *   a cycle's entry, each group in `items` order (as the remote tree did
 *   before this rule was shared).
 * - Each item is drawn once, at the first place a walk of the roots in that
 *   order reaches it. So a cycle's entry is not also its manager's child,
 *   and `children` has no cycle.
 */
export function nestByManager<T>(items: readonly T[], options: NestOptions<T>): ManagerForest<T> {
  const { managerOf, createdEpoch } = options;
  const hidden = options.hidden ?? (() => false);
  const drawn = items.filter((item) => !hidden(item));
  const manager = new Map<T, T>();
  const childLists = new Map<T, T[]>();
  const starts: T[] = [];
  for (const item of items) {
    const found = managerOf(item);
    if (found !== undefined && found !== item) manager.set(item, found);
  }
  for (const item of drawn) {
    const found = manager.get(item);
    if (found === undefined || hidden(found)) {
      starts.push(item);
      continue;
    }
    const siblings = childLists.get(found);
    if (siblings) siblings.push(item);
    else childLists.set(found, [item]);
  }

  // Items no start reaches are in a cycle, or beneath one: enter at the first.
  const reached = new Set<T>();
  const reach = (start: T): void => {
    const stack = [start];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (reached.has(item)) continue;
      reached.add(item);
      for (const child of childLists.get(item) ?? []) stack.push(child);
    }
  };
  for (const start of starts) reach(start);
  for (const item of drawn) {
    if (!reached.has(item)) {
      starts.push(item);
      reach(item);
    }
  }
  const bySpawn = (a: T, b: T): number => createdEpoch(a) - createdEpoch(b);
  starts.sort(bySpawn);
  for (const siblings of childLists.values()) siblings.sort(bySpawn);

  // Draw each item at the first place the walk reaches it, parents first.
  const roots: T[] = [];
  const children = new Map<T, T[]>();
  const placed = new Set<T>();
  for (const start of starts) {
    const stack: { item: T; parent: T | null }[] = [{ item: start, parent: null }];
    while (stack.length > 0) {
      const { item, parent } = stack.pop()!;
      if (placed.has(item)) continue;
      placed.add(item);
      if (parent === null) roots.push(item);
      else {
        const siblings = children.get(parent);
        if (siblings) siblings.push(item);
        else children.set(parent, [item]);
      }
      const kids = childLists.get(item) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ item: kids[i]!, parent: item });
    }
  }
  return { roots, children, manager };
}

/**
 * Remote nesting is drawn to at most this many levels: a bound on what an
 * untrusted peer can make the tree draw. Local nesting is not capped.
 */
export const MAX_REMOTE_DEPTH = 8;
/** The widest branch prefix a remote row draws before its own branch. */
const REMOTE_PREFIX_WIDTH = 4 * (MAX_REMOTE_DEPTH - 1);

export type LocalAgentRow = Extract<FlatEntry, { kind: "agent" }>;
export type RemoteAgentRow = Extract<FlatEntry, { kind: "remote-agent" }>;
export type TreeAgentRow = LocalAgentRow | RemoteAgentRow;

/** One agent of a repo's forest, local or remote. */
export interface ForestNode<Row extends TreeAgentRow = TreeAgentRow> {
  /** The row key: the agent's fully qualified id (SPEC §17.1). */
  key: string;
  /** The fully qualified id of the manager the agent names, or null when it names none. */
  managerKey: string | null;
  createdEpoch: number;
  state: string;
  row: Row;
  /** The agents nested beneath this one, in spawn order. */
  children: ForestNode<Row>[];
  /**
   * The manager relation of the node's machine and repo, which the Favorites
   * view follows from the node's agent (`chainAgentOf`). It is one object
   * shared by every node of that machine and repo, never a copy per node, and
   * nothing walks it unless the Favorites view asks (favoriteNodes).
   */
  relation: ManagerRelation;
}

export type LocalNode = ForestNode<LocalAgentRow>;

/** An agent as the manager relation knows it: a local `Agent`, or a peer's `RemoteAgent`. */
export type ChainAgent = Agent | RemoteAgent;

/**
 * One machine's manager relation in one repo (SPEC §17.1): the links the
 * Favorites chain follows. Hidden repo coordinators are agents of it, though
 * the tree draws no row for them. Every answer is O(1) or close, built from
 * what nesting already holds (`Agent.managerAgent`, `ManagerForest.manager`).
 */
export interface ManagerRelation {
  /**
   * The manager `agent` names, found on its machine and in its repo (a
   * hidden repo coordinator or a cycle member included); undefined when it
   * names none, names itself, or names one that is gone.
   */
  managerOf(agent: ChainAgent): ChainAgent | undefined;
  /** The agent's fully qualified id: what a favorite names. */
  keyOf(agent: ChainAgent): string;
  /** The key of the manager `agent` names, found or not; null when it names none. A gone one's still counts. */
  namedKey(agent: ChainAgent): string | null;
}

/** The agent a node is, as its relation knows it. */
export function chainAgentOf(node: ForestNode): ChainAgent {
  return node.row.kind === "agent" ? node.row.agent : node.row.remote;
}

/**
 * The manager relation by metadata over `agents`, as a lookup answering each
 * agent in O(1): `Agent.managerAgent` for an agent that went through
 * buildAgentTree; for one that did not (a hand-built agent, one read from
 * disk), the first agent of `agents` with its `meta.manager` id in its own
 * repo, not archived, from an index built on the first such question only.
 * Null when it names none, names itself, or names no such agent.
 */
function managerByMetadata(agents: readonly Agent[]): (agent: Agent) => Agent | null {
  let byRepoAndId: Map<string, Agent> | null = null;
  const lookupKey = (repoPath: string, id: string): string => `${repoPath}\0${id}`;
  return (agent) => {
    if (agent.managerAgent !== undefined) return agent.managerAgent;
    const id = agent.meta.manager;
    if (!id) return null;
    if (byRepoAndId === null) {
      byRepoAndId = new Map();
      for (const other of agents) {
        const key = lookupKey(other.repoPath, other.id);
        if (!other.archived && !byRepoAndId.has(key)) byRepoAndId.set(key, other);
      }
    }
    const manager = byRepoAndId.get(lookupKey(agent.repoPath, id));
    return manager === undefined || manager === agent ? null : manager;
  };
}

/**
 * Test seam: called with each agent whose manager the reassign rule looks up
 * (managedBy's walks), so a test counts the rule's steps instead of timing
 * it. Does nothing outside tests.
 */
export const reassignRuleStepCtx = new InjectionContext<(agent: Agent) => void>(() => {});

/**
 * Whether a candidate is managed by `agent`, directly or further down: its
 * manager chain by metadata (managerByMetadata, which passes hidden repo
 * coordinators and never the drawn tree's cut) reaches an agent with
 * `agent`'s id in its repo. These are the managers reassignAgent refuses as
 * circular (getDescendantsRecursive walks the same `meta.manager` relation
 * on disk).
 *
 * A walk goes up a candidate's chain and stops at a repeat (a cycle), at
 * `agent`, at the chain's end, or at an agent an earlier walk answered.
 * Every agent a walk passed has that walk's answer (each one's chain is the
 * rest of the walk), so it is kept: over all of `agents` the walks look up
 * each manager at most once, however deep the chains are.
 */
function managedBy(agent: Agent, agents: readonly Agent[]): (candidate: Agent) => boolean {
  const managerOf = managerByMetadata(agents);
  const same = (a: Agent): boolean => a.id === agent.id && a.repoPath === agent.repoPath;
  const answered = new Map<Agent, boolean>();
  return (candidate) => {
    const known = answered.get(candidate);
    if (known !== undefined) return known;
    const walked = new Set<Agent>([candidate]);
    let managed = false;
    for (let at = candidate; ;) {
      reassignRuleStepCtx.fn(at);
      const m = managerOf(at);
      if (m === null) break;
      if (same(m)) { managed = true; break; }
      const earlier = answered.get(m);
      if (earlier !== undefined) { managed = earlier; break; }
      if (walked.has(m)) break;
      walked.add(m);
      at = m;
    }
    for (const a of walked) answered.set(a, managed);
    return managed;
  };
}

/** Why the `r` picker does not offer an agent as another's manager (SPEC §8.7). */
export type ReassignExclusion = "other-repo" | "self" | "archived" | "worker" | "coordinator" | "descendant";

/**
 * Why the `r` picker leaves `candidate` out of `agent`'s managers, or null
 * when it offers it (SPEC §8.7): another repo's agent, the agent itself, an
 * archived agent, a worker (`meta.worker`), a coordinator, or one of its
 * descendants by the `meta.manager` chain (through hidden repo coordinators,
 * with the cycle guard). `agents` is where the chain is looked up for an
 * agent that did not go through buildAgentTree (one read from disk).
 *
 * The local picker's rows never hold a coordinator (the tree hides repo
 * coordinators, and the system coordinator is no agent row), so that case
 * only decides for a list read from disk, which holds them: the agent's
 * machine revalidates a remote pick against such a list (SPEC §20.4).
 *
 * Linear in `agents`: one walk up the candidate's chain, each manager looked
 * up in O(1).
 */
export function reassignExclusion(agent: Agent, candidate: Agent, agents: readonly Agent[]): ReassignExclusion | null {
  return exclusion(agent, candidate, managedBy(agent, agents));
}

/** {@link reassignExclusion}'s rules, in order, with the descendant rule's answers from `managed`. */
function exclusion(agent: Agent, candidate: Agent, managed: (candidate: Agent) => boolean): ReassignExclusion | null {
  if (candidate.repoPath !== agent.repoPath) return "other-repo";
  if (candidate.id === agent.id) return "self";
  if (candidate.archived) return "archived";
  if (candidate.meta.worker) return "worker";
  if (isCoordinatorType(candidate.meta.agentType)) return "coordinator";
  if (managed(candidate)) return "descendant";
  return null;
}

/**
 * The managers the `r` picker offers `agent`, in `agents` order: the one rule
 * for the local picker (over the Agents tree's rows) and for the agent's
 * machine when a paired dashboard asks (`reassign-candidates`, SPEC §20.4).
 * Linear in `agents`: one run of the descendant rule answers every
 * candidate, each manager looked up at most once (managedBy).
 */
export function reassignCandidates(agent: Agent, agents: readonly Agent[]): Agent[] {
  const managed = managedBy(agent, agents);
  return agents.filter((candidate) => exclusion(agent, candidate, managed) === null);
}

/**
 * This machine's manager relation for the agents of one run of rows: what
 * buildAgentTree resolved (`Agent.managerAgent`, by repo path, so two repos
 * that share a registry name never lend each other a manager; hidden repo
 * coordinators included). An agent that never went through buildAgentTree
 * (a hand-built row) finds its manager among the run's agents by id, in its
 * own repo, through a lookup built on the first such question only.
 */
function localRelation(machine: string, rows: readonly LocalAgentRow[]): ManagerRelation {
  let byRepoAndId: Map<string, Agent> | null = null;
  const lookupKey = (repoPath: string, id: string): string => `${repoPath}\0${id}`;
  return {
    managerOf: (chained) => {
      const agent = chained as Agent;
      if (agent.managerAgent !== undefined) return agent.managerAgent ?? undefined;
      const id = agent.meta.manager;
      if (!id) return undefined;
      if (byRepoAndId === null) {
        byRepoAndId = new Map();
        for (const { agent: other } of rows) {
          const key = lookupKey(other.repoPath, other.id);
          if (!other.archived && !byRepoAndId.has(key)) byRepoAndId.set(key, other);
        }
      }
      const found = byRepoAndId.get(lookupKey(agent.repoPath, id));
      return found === agent ? undefined : found;
    },
    keyOf: (chained) => localAgentKey(machine, chained as Agent),
    namedKey: (chained) => {
      const agent = chained as Agent;
      return agent.meta.manager ? localAgentKey(machine, { repoRegistryName: agent.repoRegistryName, id: agent.meta.manager }) : null;
    },
  };
}

/**
 * A repo's local agent rows (the run beneath its header, in flat-list order)
 * as a forest. flattenAgentTree already nested them by manager
 * (nestByManager), within the agent's own repo, and wrote that nesting as
 * each row's depth: a row sits beneath the nearest row above it that is less
 * deep. Every node shares the run's one manager relation (localRelation),
 * which the Favorites view follows. The manager key (an empty manager is
 * none) names the manager the agent names, found or not.
 */
export function localForest(rows: readonly LocalAgentRow[], machine: string): LocalNode[] {
  const roots: LocalNode[] = [];
  const open: LocalNode[] = [];
  const relation = localRelation(machine, rows);
  for (const row of rows) {
    const { agent } = row;
    const manager = agent.meta.manager;
    const node: LocalNode = {
      key: localAgentKey(machine, agent),
      managerKey: manager ? localAgentKey(machine, { repoRegistryName: agent.repoRegistryName, id: manager }) : null,
      createdEpoch: agent.meta.created_epoch,
      state: agent.state,
      row,
      children: [],
      relation,
    };
    while (open.length > 0 && open.at(-1)!.row.depth >= row.depth) open.pop();
    const parent = open.at(-1);
    if (parent) parent.children.push(node);
    else roots.push(node);
    open.push(node);
  }
  return roots;
}

/**
 * Local and remote trees under one header in their roots' spawn order, oldest
 * first (SPEC §20.5). The sort is stable: a local root goes before a remote
 * root spawned in the same second, and the remote roots keep their order
 * (`peers.json` order within a second).
 */
export function inSpawnOrder(local: readonly ForestNode[], remote: readonly ForestNode[]): ForestNode[] {
  return [...local, ...remote].sort((a, b) => a.createdEpoch - b.createdEpoch);
}

/**
 * The nodes the Favorites view shows (SPEC §17.1): every agent whose manager
 * chain reaches a favorite. The chain is the agent, its manager, that
 * manager's manager and so on, followed through each node's manager relation
 * rather than the drawn tree, so a manager cycle drawn from its entry still
 * passes a favorite to every member, and a hidden repo coordinator, which has
 * no row, is a link of the chain like any agent. It ends at a repeat (a
 * cycle), or at an agent whose manager is not found; that manager still
 * counts when its key is a favorite (a gone favorite manager keeps its
 * orphans showing).
 *
 * Every agent, drawn or hidden, is decided once per call: a walk stops at an
 * agent already decided and hands its answer down the path it took, and a
 * cycle's members share one answer. So the work and the memory are linear in
 * the agents of the forest, however long a chain of hidden coordinators a
 * peer sends, and nothing at all is walked while the Favorites view is off.
 */
export function favoriteNodes(roots: readonly ForestNode[], favorites: ReadonlySet<string>): Set<ForestNode> {
  const decided = new Map<ChainAgent, boolean>();
  const decide = (start: ChainAgent, relation: ManagerRelation): boolean => {
    // Walk up until an agent already decided, a favorite, the chain's end or a repeat.
    const path: ChainAgent[] = [];
    const onPath = new Set<ChainAgent>();
    let answer = false;
    for (let agent: ChainAgent | undefined = start; agent !== undefined;) {
      const known = decided.get(agent);
      if (known !== undefined) {
        answer = known;
        break;
      }
      if (onPath.has(agent)) break; // a cycle with no favorite on it
      path.push(agent);
      onPath.add(agent);
      if (favorites.has(relation.keyOf(agent))) {
        answer = true;
        break;
      }
      const manager = relation.managerOf(agent);
      if (manager === undefined) {
        const gone = relation.namedKey(agent);
        answer = gone !== null && favorites.has(gone);
        break;
      }
      agent = manager;
    }
    for (const agent of path) decided.set(agent, answer);
    return answer;
  };
  const shown = new Set<ForestNode>();
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (decide(chainAgentOf(node), node.relation)) shown.add(node);
    for (const child of node.children) stack.push(child);
  }
  return shown;
}

/**
 * How a lone root draws in a headerless single-repo layout: with no branch.
 * - "indented": the rows beneath it keep the root's column (`    `), as the
 *   Agents tree draws a filtered view (drawForest).
 * - "flush": the rows beneath it start at the left edge, as if the root's
 *   children were the top level (flattenAgentTree).
 */
export type BareLoneRoot = "indented" | "flush";

export interface ConnectorOptions {
  /** Whether row `index` is a remote row, drawn at most MAX_REMOTE_DEPTH levels deep. */
  capped?: (index: number) => boolean;
  /** Draw a lone root without a branch (see BareLoneRoot); unset, every root draws one. */
  bareLoneRoot?: BareLoneRoot;
}

/**
 * The one place tree connectors are drawn, for the Agents tree (drawForest)
 * and the flat list (flattenAgentTree in src/agents.ts). `parents[i]` is row
 * i's parent row, or -1 at the root level, for rows in preorder (a parent
 * before its children).
 *
 * - Siblings share one branch (`├── `) and the last one ends it (`└── `).
 *   Beneath a sibling that is not last, its column carries `│`.
 * - A capped row draws at most MAX_REMOTE_DEPTH levels: past that, its
 *   prefix keeps only its innermost levels, cut as it is built so a deep
 *   chain stays cheap. Its first column still shows its tree's root-level
 *   line when another root follows, so that line runs unbroken.
 */
export function treeConnectors(parents: readonly number[], options: ConnectorOptions = {}): string[] {
  const lastChild = new Map<number, number>();
  parents.forEach((parent, index) => lastChild.set(parent, index));
  const loneRoot = options.bareLoneRoot !== undefined && parents.filter((parent) => parent < 0).length === 1;
  // Per row: the prefix its children draw (a capped row's already cut), its
  // depth, and whether another root follows its tree.
  const childPrefix: string[] = [];
  const depth: number[] = [];
  const rootFollows: boolean[] = [];
  return parents.map((parent, index) => {
    const last = lastChild.get(parent) === index;
    const capped = options.capped?.(index) ?? false;
    const bare = loneRoot && parent < 0;
    let prefix = parent < 0 ? "" : childPrefix[parent]!;
    depth.push(parent < 0 ? 0 : depth[parent]! + 1);
    rootFollows.push(parent < 0 ? !last : rootFollows[parent]!);
    const nested = bare && options.bareLoneRoot === "flush" ? "" : prefix + (last ? "    " : "│   ");
    childPrefix.push(capped ? nested.slice(-REMOTE_PREFIX_WIDTH) : nested);
    if (capped && depth[index]! >= MAX_REMOTE_DEPTH && rootFollows[index] && prefix.startsWith(" ")) prefix = `│${prefix.slice(1)}`;
    return bare ? "" : prefix + (last ? "└── " : "├── ");
  });
}

/**
 * The rows of the nodes `shows` accepts, in tree order, with their connectors
 * (treeConnectors; remote rows are capped).
 *
 * - A hidden node's shown descendants move up to its nearest shown ancestor,
 *   or to the root level, where they keep the hidden node's place.
 * - All root-level rows are siblings, local and remote alike.
 * - `bareLoneRoot` (the headerless single-repo layout): when one root shows,
 *   it draws no branch; the rows beneath it keep their indent.
 *
 * A row whose connector does not change is returned as it is.
 */
export function drawForest<Row extends TreeAgentRow>(
  roots: readonly ForestNode<Row>[],
  shows: (node: ForestNode<Row>) => boolean,
  bareLoneRoot = false,
): Row[] {
  const shown: { node: ForestNode<Row>; parent: number }[] = [];
  const stack: { node: ForestNode<Row>; parent: number }[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ node: roots[i]!, parent: -1 });
  while (stack.length > 0) {
    const { node, parent } = stack.pop()!;
    const at = shows(node) ? shown.push({ node, parent }) - 1 : parent;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, parent: at });
  }
  const connectors = treeConnectors(shown.map(({ parent }) => parent), {
    capped: (index) => shown[index]!.node.row.kind === "remote-agent",
    ...(bareLoneRoot ? { bareLoneRoot: "indented" as const } : {}),
  });
  return shown.map(({ node }, index) => {
    const connector = connectors[index]!;
    return node.row.connector === connector ? node.row : { ...node.row, connector };
  });
}
