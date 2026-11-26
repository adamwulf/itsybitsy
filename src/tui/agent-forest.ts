/**
 * The Agents tab's tree builder (SPEC §20.5). Each repo is one forest of its
 * local and remote agents over one node type. One predicate decides which
 * nodes show, and one pass draws the connectors of the rows that do.
 *
 * - Local nodes come from the flat list's agent rows, nested as
 *   buildAgentTree nested them (`localForest`). Remote nodes come from each
 *   peer's snapshot, nested per machine (`collectPeerRepos` in peer-repos.ts).
 * - `inSpawnOrder` places every local and remote tree under a header by its
 *   root's spawn time.
 * - `drawForest` hides what the predicate rejects, moves the shown rows below
 *   a hidden node up to its nearest shown ancestor, and draws the branches.
 * - `treeConnectors` is the one routine that builds connector strings, for
 *   drawForest and for flattenAgentTree in src/agents.ts.
 */
import type { FlatEntry } from "../agents";
import { localAgentKey } from "./row-keys";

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
}

export type LocalNode = ForestNode<LocalAgentRow>;

/**
 * A repo's local agent rows (the run beneath its header, in flat-list order)
 * as a forest. buildAgentTree already nested them by manager, within the
 * agent's own repo, and flattenAgentTree wrote that nesting as each row's
 * depth: a row sits beneath the nearest row above it that is less deep. The
 * manager key (an empty manager is none) is what the Favorites view checks
 * for a favorite manager that is gone.
 */
export function localForest(rows: readonly LocalAgentRow[], machine: string): LocalNode[] {
  const roots: LocalNode[] = [];
  const open: LocalNode[] = [];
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
 * The nodes the Favorites view shows (SPEC §17.1): a favorite, an agent whose
 * manager is a favorite (also a manager that is gone), and every node beneath
 * one of those.
 */
export function favoriteNodes(roots: readonly ForestNode[], favorites: ReadonlySet<string>): Set<ForestNode> {
  const shown = new Set<ForestNode>();
  const stack = roots.map((node) => ({ node, under: false })).reverse();
  while (stack.length > 0) {
    const { node, under } = stack.pop()!;
    const isShown = under || favorites.has(node.key) || (node.managerKey !== null && favorites.has(node.managerKey));
    if (isShown) shown.add(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, under: isShown });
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
