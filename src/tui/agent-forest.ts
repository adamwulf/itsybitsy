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
   * entry). The Favorites view follows it (SPEC §17.1, `linkManagerChain`).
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
   * The next drawn agent up this agent's manager chain (SPEC §17.1), in the
   * same forest (same machine and repo): its manager's node, or, when its
   * manager is a hidden repo coordinator, the node of the first drawn agent
   * above it. Null when the chain leaves the forest first: no manager, a
   * manager that is gone, the agent itself, or a loop of hidden agents. The
   * chain follows the manager relation, not the drawn tree, so a manager
   * cycle's entry is linked to the member it names too.
   */
  manager: ForestNode<Row> | null;
  /**
   * The keys of the agents the chain passes on the way to `manager` that
   * have no node (hidden repo coordinators), and last, when `manager` is
   * null, the key of a gone manager. Each counts as a favorite of the chain.
   */
  passed: readonly string[];
}

export type LocalNode = ForestNode<LocalAgentRow>;

/**
 * The manager relation by metadata (`Agent.managerAgent`) for an agent that
 * went through buildAgentTree; for one that did not (a hand-built agent),
 * the agent in `agents` with its `meta.manager` id in its own repo, not
 * archived. Null when it names none, names itself, or names no such agent.
 */
export function managerByMetadata(agent: Agent, agents: readonly Agent[]): Agent | null {
  if (agent.managerAgent !== undefined) return agent.managerAgent;
  const id = agent.meta.manager;
  if (!id) return null;
  const manager = agents.find((other) => other.id === id && other.repoPath === agent.repoPath && !other.archived);
  return manager === undefined || manager === agent ? null : manager;
}

/** How linkManagerChain steps up one machine's manager relation. */
export interface ChainSteps<A> {
  /** The manager `agent` names, found on its machine and in its repo (hidden ones included), or undefined. */
  managerOf: (agent: A) => A | undefined;
  /** The key of the manager `agent` names, found or not; null when it names none. */
  namedKey: (agent: A) => string | null;
  keyOf: (agent: A) => string;
  /** The agent's node in this forest; undefined for an agent the tree does not draw. */
  nodeOf: (agent: A) => ForestNode | undefined;
}

/**
 * Where `agent`'s manager chain goes (ForestNode.manager and .passed): up
 * the manager relation, past the agents the tree does not draw, to the next
 * drawn one. Local (localForest) and remote (collectPeerRepos) nodes are
 * linked by it alike.
 */
export function linkManagerChain<A>(agent: A, steps: ChainSteps<A>): { manager: ForestNode | null; passed: string[] } {
  const passed: string[] = [];
  const seen = new Set<A>([agent]);
  for (let current = agent; ;) {
    const next = steps.managerOf(current);
    if (next === undefined) {
      const gone = steps.namedKey(current);
      if (gone !== null && gone !== steps.keyOf(current)) passed.push(gone);
      return { manager: null, passed };
    }
    const node = steps.nodeOf(next);
    if (node !== undefined) return { manager: node, passed };
    if (seen.has(next)) return { manager: null, passed };
    seen.add(next);
    passed.push(steps.keyOf(next));
    current = next;
  }
}

/**
 * A repo's local agent rows (the run beneath its header, in flat-list order)
 * as a forest. flattenAgentTree already nested them by manager
 * (nestByManager), within the agent's own repo, and wrote that nesting as
 * each row's depth: a row sits beneath the nearest row above it that is less
 * deep. Each node's manager chain follows the manager relation buildAgentTree
 * resolved (`Agent.managerAgent`, by repo path, so two repos that share a
 * registry name never lend each other a manager), through hidden repo
 * coordinators. An agent that never went through buildAgentTree (a
 * hand-built row) finds its manager among the run's rows by id, in its own
 * repo. The manager key (an empty manager is none) names a gone manager.
 */
export function localForest(rows: readonly LocalAgentRow[], machine: string): LocalNode[] {
  const roots: LocalNode[] = [];
  const open: LocalNode[] = [];
  const byAgent = new Map<Agent, LocalNode>();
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
      manager: null,
      passed: [],
    };
    if (!byAgent.has(agent)) byAgent.set(agent, node);
    while (open.length > 0 && open.at(-1)!.row.depth >= row.depth) open.pop();
    const parent = open.at(-1);
    if (parent) parent.children.push(node);
    else roots.push(node);
    open.push(node);
  }
  const runAgents = [...byAgent.keys()];
  const steps: ChainSteps<Agent> = {
    managerOf: (agent) => managerByMetadata(agent, runAgents) ?? undefined,
    namedKey: (agent) => agent.meta.manager ? localAgentKey(machine, { repoRegistryName: agent.repoRegistryName, id: agent.meta.manager }) : null,
    keyOf: (agent) => localAgentKey(machine, agent),
    nodeOf: (agent) => byAgent.get(agent),
  };
  for (const [agent, node] of byAgent) Object.assign(node, linkManagerChain(agent, steps));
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
 * manager's manager and so on, following `manager` links rather than the
 * drawn tree, so a manager cycle drawn from its entry still passes a favorite
 * to every member. The agents a link passes without a node (`passed`: a
 * hidden repo coordinator, a gone manager at the end) count too, so a
 * favorite above a hidden coordinator reaches the agents beneath it, and a
 * gone favorite manager keeps its orphans showing. The chain ends at a
 * repeat (a cycle) or where it leaves the forest.
 *
 * Each node is decided once: a chain stops at a node already decided, and a
 * cycle's members share one answer, so a long chain costs one step per node.
 */
export function favoriteNodes(roots: readonly ForestNode[], favorites: ReadonlySet<string>): Set<ForestNode> {
  const decided = new Map<ForestNode, boolean>();
  const shown = new Set<ForestNode>();
  const decide = (start: ForestNode): void => {
    // Walk up until a node already decided, a favorite, the chain's end or a repeat.
    const path: ForestNode[] = [];
    const onPath = new Set<ForestNode>();
    let answer = false;
    for (let node: ForestNode | null = start; ; node = node.manager) {
      if (node === null) break;
      const known = decided.get(node);
      if (known !== undefined) {
        answer = known;
        break;
      }
      if (onPath.has(node)) break; // a cycle with no favorite on it
      path.push(node);
      onPath.add(node);
      if (favorites.has(node.key) || node.passed.some((key) => favorites.has(key))) {
        answer = true;
        break;
      }
      if (node.manager === null) break;
    }
    for (const node of path) {
      decided.set(node, answer);
      if (answer) shown.add(node);
    }
  };
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!decided.has(node)) decide(node);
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
