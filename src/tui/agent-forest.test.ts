import { describe, expect, test } from "bun:test";
import { buildAgentTree, flattenAgentTree, type Agent } from "../agents";
import { isCoordinatorType, REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import type { RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { makeAgent, setAgentState } from "../test-utils";
import {
  drawForest, favoriteNodes, inSpawnOrder, localForest, MAX_REMOTE_DEPTH, nestByManager, reassignCandidates, reassignExclusion, reassignRuleStepCtx,
  treeConnectors, type ForestNode, type LocalAgentRow, type ManagerForest, type ManagerRelation, type ReassignExclusion, type TreeAgentRow,
} from "./agent-forest";
import { collectPeerRepos } from "./peer-repos";

function local(id: string, manager: string | null, epoch: number, state = "running"): Agent {
  const agent = makeAgent({ id, repoName: "app", repoPath: "/repos/app" });
  setAgentState(agent, state);
  agent.meta = { ...agent.meta, manager, created_epoch: epoch };
  return agent;
}

/** The local rows flattenAgentTree draws for one repo among two (so under a header). */
function localRows(agents: Agent[]): LocalAgentRow[] {
  const repos = ["app", "zzz"].map((name) => ({ name, path: `/repos/${name}` }));
  return flattenAgentTree(buildAgentTree(agents), repos).filter((row): row is LocalAgentRow => row.kind === "agent");
}

function remote(id: string, manager: string | null, createdEpoch: number, state = "running"): RemoteAgent {
  return { id, manager, state, agentType: "worker", nickname: null, repoRegistryName: "app", repoName: "app",
    repoPath: "/peer/app", createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const };
}

function peerRoots(agents: RemoteAgent[]): ForestNode[] {
  const link: PeerLinkState = { id: "p1", name: "Desk", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null,
    lastError: null, repos: [{ registryName: "app", displayName: "app", remoteUrl: null, relPath: null }], agents, questions: [] };
  return collectPeerRepos([link]).get("/app")!.roots;
}

const drawn = (rows: readonly TreeAgentRow[]) =>
  rows.map((row) => row.connector + (row.kind === "agent" ? row.agent.id : row.remote.id));

/** An item for nestByManager: its id, the id of the manager it names, its spawn time, and whether it is hidden. */
interface Item { id: string; manager: string | null; epoch: number; hidden: boolean }
const item = (id: string, manager: string | null, epoch = 0, hidden = false): Item => ({ id, manager, epoch, hidden });

/** nestByManager over `items`, finding a manager by id among them. */
function nest(items: readonly Item[]): ManagerForest<Item> {
  const byId = new Map(items.map((i) => [i.id, i]));
  return nestByManager(items, {
    managerOf: (i) => (i.manager === null ? undefined : byId.get(i.manager)),
    createdEpoch: (i) => i.epoch,
    hidden: (i) => i.hidden,
  });
}

/** The forest as lines, two spaces per level; throws on an item drawn twice, so a cycle fails instead of hanging. */
function outline(forest: ManagerForest<Item>): string[] {
  const lines: string[] = [];
  const seen = new Set<Item>();
  const visit = (node: Item, depth: number): void => {
    if (seen.has(node)) throw new Error(`${node.id} is drawn twice`);
    seen.add(node);
    lines.push("  ".repeat(depth) + node.id);
    for (const child of forest.children.get(node) ?? []) visit(child, depth + 1);
  };
  for (const root of forest.roots) visit(root, 0);
  return lines;
}

/** The manager links as id → manager id. */
const managerLinks = (forest: ManagerForest<Item>) => Object.fromEntries([...forest.manager].map(([i, m]) => [i.id, m.id]));

describe("nestByManager", () => {
  test("a self-managed item is a root with no manager link, and is not its own child", () => {
    const self = item("self", "self", 1);
    const forest = nest([self, item("other", null, 2)]);
    expect(outline(forest)).toEqual(["self", "other"]);
    expect(forest.children.get(self)).toBeUndefined();
    expect(forest.manager.has(self)).toBe(false);
  });

  test("an item whose manager is not found is a root with no manager link; its own children stay beneath it", () => {
    const forest = nest([item("lost", "gone", 1), item("kid", "lost", 2)]);
    expect(outline(forest)).toEqual(["lost", "  kid"]);
    expect(managerLinks(forest)).toEqual({ kid: "lost" });
  });

  test("a hidden item is left out, and the items it manages sit at the root with their own children", () => {
    const coord = item("coord", null, 1, true);
    const forest = nest([coord, item("k1", "coord", 2), item("k2", "coord", 3), item("g1", "k1", 4), item("solo", null, 0)]);
    expect(outline(forest)).toEqual(["solo", "k1", "  g1", "k2"]);
    // The hidden item has no child list, but the manager relation keeps it
    // (review round 1: the Favorites chain passes a hidden coordinator).
    expect(managerLinks(forest)).toEqual({ g1: "k1", k1: "coord", k2: "coord" });
    expect(forest.children.has(coord)).toBe(false);
    expect(forest.manager.has(coord)).toBe(false);
  });

  test("a hidden item beneath a drawn one takes nothing with it: that manager has no child, and the hidden item's own sit at the root", () => {
    const x = item("x", null, 1);
    const forest = nest([x, item("coord", "x", 2, true), item("y", "coord", 3)]);
    expect(outline(forest)).toEqual(["x", "y"]);
    expect(forest.children.get(x)).toBeUndefined();
    // The manager relation still runs y → coord → x.
    expect(managerLinks(forest)).toEqual({ coord: "x", y: "coord" });
  });

  test("a two-item cycle is entered at its first item in input order, whatever their spawn times; the entry keeps its manager link", () => {
    const a = item("a", "b", 5);
    const b = item("b", "a", 1);
    expect(outline(nest([a, b]))).toEqual(["a", "  b"]);
    expect(outline(nest([b, a]))).toEqual(["b", "  a"]);
    // a is not b's child, but still names b as its manager.
    expect(managerLinks(nest([a, b]))).toEqual({ a: "b", b: "a" });
  });

  test("the three-item cycle A→B→C→A, entered at A, is drawn A→C→B", () => {
    // A.manager = B, B.manager = C, C.manager = A.
    const forest = nest([item("A", "B", 1), item("B", "C", 2), item("C", "A", 3)]);
    expect(outline(forest)).toEqual(["A", "  C", "    B"]);
    expect(managerLinks(forest)).toEqual({ A: "B", B: "C", C: "A" });
    // Entered at B when B comes first.
    expect(outline(nest([item("B", "C", 2), item("C", "A", 3), item("A", "B", 1)]))).toEqual(["B", "  A", "    C"]);
  });

  test("an item beneath a cycle that comes first in input order, spawned after the cycle, is drawn once, beneath its manager", () => {
    // kid is first and unreached, so it is entered; the cycle is entered at a,
    // the next unreached item, whose older tree reaches kid first.
    const forest = nest([item("kid", "a", 3), item("a", "b", 1), item("b", "a", 2)]);
    expect(outline(forest)).toEqual(["a", "  b", "  kid"]);
    expect(managerLinks(forest)).toEqual({ kid: "a", a: "b", b: "a" });
  });

  test("an item beneath a cycle that comes first in input order, spawned before the cycle, is a root of its own and keeps its manager link", () => {
    const forest = nest([item("kid", "a", 0), item("a", "b", 1), item("b", "a", 2)]);
    expect(outline(forest)).toEqual(["kid", "a", "  b"]);
    expect(managerLinks(forest)).toEqual({ kid: "a", a: "b", b: "a" });
  });

  test("roots and siblings go in spawn order, input order breaking ties", () => {
    const items = [item("r2", null, 5), item("r1", null, 1), item("r3", null, 5), item("k2", "r1", 10), item("k1", "r1", 7), item("k3", "r1", 10)];
    expect(outline(nest(items))).toEqual(["r1", "  k1", "  k2", "  k3", "r2", "r3"]);
  });

  test("a cycle's entry takes its place among the roots by its spawn time", () => {
    const forest = nest([item("root", null, 5), item("a", "b", 3), item("b", "a", 9), item("late", null, 7)]);
    expect(outline(forest)).toEqual(["a", "  b", "root", "late"]);
  });

  test("roots in the same second keep the order they became roots in: an ordinary root before a cycle's entry, whatever the input order", () => {
    expect(outline(nest([item("root", null, 5), item("a", "b", 5), item("b", "a", 6)]))).toEqual(["root", "a", "  b"]);
    expect(outline(nest([item("a", "b", 5), item("b", "a", 6), item("root", null, 5)]))).toEqual(["root", "a", "  b"]);
  });

  test("ordinary roots in the same second keep input order, and so do cycle entries in the same second", () => {
    const items = [item("c1", "c2", 5), item("c2", "c1", 9), item("r2", null, 5), item("d1", "d2", 5), item("d2", "d1", 9), item("r1", null, 5)];
    expect(outline(nest(items))).toEqual(["r2", "r1", "c1", "  c2", "d1", "  d2"]);
  });

  test("every drawn item is placed exactly once, beneath only the manager it names, and the children lists have no cycle", () => {
    // Pseudo-random managers: none, gone, self, or any item (cycles of every
    // length), some items hidden, spawn times with many ties.
    for (let seed = 1; seed <= 25; seed++) {
      let state = seed;
      const random = (): number => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
      const ids = Array.from({ length: 60 }, (_, i) => `i${i}`);
      const items = ids.map((id) => {
        const roll = random();
        const manager = roll < 0.15 ? null : roll < 0.25 ? "gone" : roll < 0.3 ? id : ids[Math.floor(random() * ids.length)]!;
        return item(id, manager, Math.floor(random() * 10), random() < 0.1);
      });
      const byId = new Map(items.map((i) => [i.id, i]));
      const forest = nest(items);
      const drawnItems = items.filter((i) => !i.hidden);

      // outline throws on an item reached twice, so the walk is a forest walk.
      const lines = outline(forest);
      expect({ seed, count: lines.length }).toEqual({ seed, count: drawnItems.length });
      expect(new Set(lines.map((line) => line.trim()))).toEqual(new Set(drawnItems.map((i) => i.id)));

      const bySpawn = (list: readonly Item[]) => list.every((x, i) => i === 0 || list[i - 1]!.epoch <= x.epoch);
      expect({ seed, rootsInSpawnOrder: bySpawn(forest.roots) }).toEqual({ seed, rootsInSpawnOrder: true });
      for (const [parent, children] of forest.children) {
        expect(parent.hidden).toBe(false);
        expect(bySpawn(children)).toBe(true);
        for (const child of children) {
          expect(child.hidden).toBe(false);
          expect(child.manager).toBe(parent.id);
        }
      }
      // The manager relation: a link for each item whose manager is found and
      // not itself, hidden ones included (review round 1); none otherwise.
      const drawnManager = (i: Item): Item | undefined => {
        const found = i.manager === null ? undefined : byId.get(i.manager);
        return found && found !== i && !found.hidden ? found : undefined;
      };
      for (const i of items) {
        const found = i.manager === null ? undefined : byId.get(i.manager);
        expect(forest.manager.get(i)).toBe(found === i ? undefined : found);
      }
      // A root names no drawn manager, or no other root reaches it: its manager
      // chain runs into a cycle (it is a cycle's member, or beneath one).
      for (const root of forest.roots) {
        if (drawnManager(root) === undefined) continue;
        const chain = new Set<Item>();
        let up: Item | undefined = root;
        while (up && !chain.has(up)) {
          chain.add(up);
          up = drawnManager(up);
        }
        expect({ seed, root: root.id, chainRunsIntoCycle: up !== undefined }).toEqual({ seed, root: root.id, chainRunsIntoCycle: true });
      }
    }
  });
});

describe("localForest", () => {
  test("nests each row beneath the nearest less deep row above it, as flattenAgentTree drew it", () => {
    const rows = localRows([local("mgr", null, 1), local("kid", "mgr", 2), local("grandkid", "kid", 3), local("solo", null, 4)]);
    const roots = localForest(rows, "studio");
    expect(roots.map((node) => node.key)).toEqual(["studio/app/mgr", "studio/app/solo"]);
    expect(roots[0]!.children.map((node) => node.key)).toEqual(["studio/app/kid"]);
    expect(roots[0]!.children[0]!.children.map((node) => node.key)).toEqual(["studio/app/grandkid"]);
    expect(roots[0]!.children[0]!.managerKey).toBe("studio/app/mgr");
    // Drawn whole, it matches what flattenAgentTree drew.
    expect(drawForest(roots, () => true)).toEqual(rows);
  });

  test("an empty manager is none", () => {
    const [node] = localForest(localRows([local("blank", "", 1)]), "studio");
    expect(node!.managerKey).toBeNull();
  });
});

describe("drawForest", () => {
  test("a hidden node's rows move up to its nearest shown ancestor, and the last shown sibling ends the branch", () => {
    const rows = localRows([local("mgr", null, 1), local("hidden", "mgr", 2, "stopped"), local("leaf", "hidden", 3), local("late", "mgr", 4, "stopped")]);
    const shown = drawForest(localForest(rows, "studio"), (node) => node.state !== "stopped");
    expect(drawn(shown)).toEqual(["└── mgr", "    └── leaf"]);
  });

  test("with bareLoneRoot, a lone root draws no branch and the rows beneath it keep their indent", () => {
    const rows = localRows([local("root", null, 1), local("kid", "root", 2), local("other", null, 3, "stopped")]);
    const roots = localForest(rows, "studio");
    expect(drawn(drawForest(roots, (node) => node.state !== "stopped", true))).toEqual(["root", "    └── kid"]);
    expect(drawn(drawForest(roots, () => true, true))).toEqual(["├── root", "│   └── kid", "└── other"]);
  });

  test("a row whose connector does not change is returned as it is", () => {
    const rows = localRows([local("mgr", null, 1), local("kid", "mgr", 2)]);
    const shown = drawForest(localForest(rows, "studio"), () => true);
    expect(shown[0]).toBe(rows[0]!);
    expect(shown[1]).toBe(rows[1]!);
  });

  test("a deep remote chain draws at most MAX_REMOTE_DEPTH levels; past that, a following root's line still runs down its first column", () => {
    const chain = Array.from({ length: 12 }, (_, i) => remote(`c${i}`, i ? `c${i - 1}` : null, 10 + i));
    const roots = peerRoots([...chain, remote("later", null, 100)]);
    const rows = drawn(drawForest(roots, () => true)).filter((row) => /c\d+$/.test(row));
    const width = 4 * MAX_REMOTE_DEPTH;
    for (const row of rows) expect(row.length - row.replace(/^[│ ├└─]*/, "").length).toBeLessThanOrEqual(width);
    // Every row of the first tree, deep ones too, starts with the root-level line.
    expect(rows.slice(1).every((row) => row.startsWith("│"))).toBe(true);
    expect(rows[11]).toBe(`│${" ".repeat(width - 5)}└── c11`);

    // In the last tree there is no line to continue.
    const alone = drawn(drawForest(peerRoots(chain), () => true));
    expect(alone[11]).toBe(`${" ".repeat(width - 4)}└── c11`);
  });

  test("a hostile chain thousands deep keeps every remote prefix bounded", () => {
    const chain = Array.from({ length: 3000 }, (_, i) => remote(`c${i}`, i ? `c${i - 1}` : null, i));
    const rows = drawForest(peerRoots(chain), () => true);
    expect(rows).toHaveLength(3000);
    expect(Math.max(...rows.map((row) => row.connector.length))).toBe(4 * MAX_REMOTE_DEPTH);
  });
});

describe("treeConnectors", () => {
  // root → (a → a1, b): parents in preorder.
  const parents = [-1, 0, 1, 0];

  test("draws siblings, the last one, and the line beneath a sibling that is not last", () => {
    expect(treeConnectors(parents)).toEqual(["└── ", "    ├── ", "    │   └── ", "    └── "]);
    expect(treeConnectors([-1, 0, -1])).toEqual(["├── ", "│   └── ", "└── "]);
  });

  test("a lone bare root: indented keeps the root's column for the rows beneath, flush starts them at the edge", () => {
    expect(treeConnectors(parents, { bareLoneRoot: "indented" })).toEqual(["", "    ├── ", "    │   └── ", "    └── "]);
    expect(treeConnectors(parents, { bareLoneRoot: "flush" })).toEqual(["", "├── ", "│   └── ", "└── "]);
    // With two roots, neither is bare.
    expect(treeConnectors([-1, -1], { bareLoneRoot: "flush" })).toEqual(["├── ", "└── "]);
  });

  test("flattenAgentTree's headerless single repo is the flush layout", () => {
    const agents = [local("root", null, 1), local("a", "root", 2), local("a1", "a", 3), local("b", "root", 4)];
    const flat = flattenAgentTree(buildAgentTree(agents), [{ name: "app", path: "/repos/app" }]);
    expect(flat.map((row) => (row.kind === "agent" ? row.connector : row.kind))).toEqual(treeConnectors(parents, { bareLoneRoot: "flush" }));
  });
});

describe("inSpawnOrder", () => {
  test("trees go by their roots' spawn time; a local root goes before a remote root of the same second", () => {
    const localRoots = localForest(localRows([local("old", null, 100), local("same", null, 300)]), "studio");
    const remoteRoots = peerRoots([remote("mid", null, 200), remote("tie", null, 300), remote("tie-2", null, 300)]);
    const order = inSpawnOrder(localRoots, remoteRoots).map((node) => node.key);
    expect(order).toEqual(["studio/app/old", "Desk/app/mid", "studio/app/same", "Desk/app/tie", "Desk/app/tie-2"]);
  });
});

describe("favoriteNodes", () => {
  test("shows a favorite, an agent whose manager is a favorite even when that manager is gone, and every node beneath", () => {
    const rows = localRows([local("fav", null, 1), local("kid", "fav", 2), local("orphan", "gone", 3), local("orphan-kid", "orphan", 4), local("other", null, 5)]);
    const roots = localForest(rows, "studio");
    const shown = favoriteNodes(roots, new Set(["studio/app/fav", "studio/app/gone"]));
    const keys = [...shown].map((node) => node.key).sort();
    expect(keys).toEqual(["studio/app/fav", "studio/app/kid", "studio/app/orphan", "studio/app/orphan-kid"]);
  });

  const shownIds = (roots: readonly ForestNode[], favorites: string[]) =>
    [...favoriteNodes(roots, new Set(favorites))].map((node) => node.key.split("/")[2]).sort();

  test("favoriting any member of the local cycle A→B→C→A, drawn A→C→B, shows all three and the agent beneath them", () => {
    // A.manager = B, B.manager = C, C.manager = A; kid works for B.
    const rows = localRows([local("A", "B", 1), local("B", "C", 2), local("C", "A", 3), local("kid", "B", 4), local("other", null, 5)]);
    const roots = localForest(rows, "studio");
    expect(drawn(drawForest(roots, () => true))).toEqual(["├── A", "│   └── C", "│       └── B", "│           └── kid", "└── other"]);
    for (const member of ["A", "B", "C"]) {
      expect({ member, shown: shownIds(roots, [`studio/app/${member}`]) }).toEqual({ member, shown: ["A", "B", "C", "kid"] });
    }
    expect(shownIds(roots, ["studio/app/kid"])).toEqual(["kid"]);
    expect(shownIds(roots, ["studio/app/other"])).toEqual(["other"]);
  });

  test("favoriting any member of a peer's cycle A→B→C→A, drawn A→C→B, shows all three and the agent beneath them", () => {
    const roots = peerRoots([remote("A", "B", 1), remote("B", "C", 2), remote("C", "A", 3), remote("kid", "B", 4), remote("other", null, 5)]);
    expect(drawn(drawForest(roots, () => true))).toEqual(["├── A", "│   └── C", "│       └── B", "│           └── kid", "└── other"]);
    for (const member of ["A", "B", "C"]) {
      expect({ member, shown: shownIds(roots, [`Desk/app/${member}`]) }).toEqual({ member, shown: ["A", "B", "C", "kid"] });
    }
    expect(shownIds(roots, ["Desk/app/kid"])).toEqual(["kid"]);
  });

  test("favoriting either member of a two-agent cycle shows both, local and remote", () => {
    const localRoots = localForest(localRows([local("a", "b", 1), local("b", "a", 2)]), "studio");
    const remoteRoots = peerRoots([remote("a", "b", 1), remote("b", "a", 2)]);
    for (const member of ["a", "b"]) {
      expect(shownIds(localRoots, [`studio/app/${member}`])).toEqual(["a", "b"]);
      expect(shownIds(remoteRoots, [`Desk/app/${member}`])).toEqual(["a", "b"]);
    }
  });

  test("a self-managed favorite shows itself only, and a self-managed agent inherits nothing", () => {
    const roots = localForest(localRows([local("self", "self", 1), local("kid", "self", 2), local("other", null, 3)]), "studio");
    expect(shownIds(roots, ["studio/app/self"])).toEqual(["kid", "self"]);
    expect(shownIds(roots, ["studio/app/other"])).toEqual(["other"]);
  });

  test("a cycle with no favorite on it shows none of its members", () => {
    const roots = localForest(localRows([local("A", "B", 1), local("B", "C", 2), local("C", "A", 3), local("other", null, 4)]), "studio");
    expect(shownIds(roots, ["studio/app/other", "studio/app/gone"])).toEqual(["other"]);
  });

  test("a gone favorite manager on a peer keeps its orphans and their descendants showing", () => {
    const roots = peerRoots([remote("lost", "gone", 1), remote("kid", "lost", 2), remote("other", null, 3)]);
    expect(shownIds(roots, ["Desk/app/gone"])).toEqual(["kid", "lost"]);
  });

  /**
   * A manager chain n0 ← n1 ← … ← n(length-1) of hand-built nodes, each node
   * a root of its own so the walk meets the deepest first; `cyclic` makes n0's
   * manager the last node. `reads` counts every manager link followed.
   */
  function managerChain(length: number, cyclic = false): { roots: ForestNode[]; counter: { reads: number } } {
    const counter = { reads: 0 };
    const agents = Array.from({ length }, (_, i) => remote(`n${i}`, i === 0 ? (cyclic ? `n${length - 1}` : null) : `n${i - 1}`, i));
    const index = new Map(agents.map((agent, i) => [agent, i]));
    const relation: ManagerRelation = {
      managerOf: (agent) => {
        counter.reads++;
        const i = index.get(agent as RemoteAgent)!;
        return i > 0 ? agents[i - 1] : cyclic ? agents[length - 1] : undefined;
      },
      keyOf: (agent) => `studio/app/${agent.id}`,
      namedKey: () => null,
    };
    const nodes: ForestNode[] = agents.map((agent, i) => ({
      key: `studio/app/n${i}`, managerKey: null, createdEpoch: i, state: "running",
      row: { kind: "remote-agent", remote: agent } as unknown as TreeAgentRow, children: [], relation,
    }));
    return { roots: nodes, counter };
  }

  test("a 5,000-agent manager chain is decided in a few steps per agent", () => {
    const length = 5000;
    for (const [favorite, count] of [["n0", length], ["n2500", 2500], [`n${length - 1}`, 1], ["none", 0]] as const) {
      const { roots, counter } = managerChain(length);
      expect({ favorite, shown: favoriteNodes(roots, new Set([`studio/app/${favorite}`])).size }).toEqual({ favorite, shown: count });
      // One walk up the whole chain, then one step per agent: never a walk per agent.
      expect({ favorite, linear: counter.reads <= 3 * length }).toEqual({ favorite, linear: true });
    }
  });

  test("a 5,000-agent manager cycle is decided in a few steps per agent, its members sharing one answer", () => {
    const length = 5000;
    for (const [favorite, count] of [["n1234", length], ["none", 0]] as const) {
      const { roots, counter } = managerChain(length, true);
      expect({ favorite, shown: favoriteNodes(roots, new Set([`studio/app/${favorite}`])).size }).toEqual({ favorite, shown: count });
      expect({ favorite, linear: counter.reads <= 3 * length }).toEqual({ favorite, linear: true });
    }
  });
});

describe("the reassign rule's descendant walks (plan Phase 10 review round 2)", () => {
  // The rule as it stood before: one walk up the chain per candidate, each
  // manager found with `find`. The linear rule must decide exactly as it did.
  function referenceManager(agent: Agent, agents: readonly Agent[]): Agent | null {
    if (agent.managerAgent !== undefined) return agent.managerAgent;
    const id = agent.meta.manager;
    if (!id) return null;
    const manager = agents.find((other) => other.id === id && other.repoPath === agent.repoPath && !other.archived);
    return manager === undefined || manager === agent ? null : manager;
  }
  function referenceManagedBy(candidate: Agent, agent: Agent, agents: readonly Agent[]): boolean {
    const same = (a: Agent): boolean => a.id === agent.id && a.repoPath === agent.repoPath;
    const seen = new Set<Agent>([candidate]);
    for (let m = referenceManager(candidate, agents); m !== null; m = referenceManager(m, agents)) {
      if (same(m)) return true;
      if (seen.has(m)) return false;
      seen.add(m);
    }
    return false;
  }
  function referenceExclusion(agent: Agent, candidate: Agent, agents: readonly Agent[]): ReassignExclusion | null {
    if (candidate.repoPath !== agent.repoPath) return "other-repo";
    if (candidate.id === agent.id) return "self";
    if (candidate.archived) return "archived";
    if (candidate.meta.worker) return "worker";
    if (isCoordinatorType(candidate.meta.agentType)) return "coordinator";
    if (referenceManagedBy(candidate, agent, agents)) return "descendant";
    return null;
  }

  /**
   * `count` agents from a seeded generator, over two repos: ids repeat (one
   * id twice in a repo too), and each names no manager, itself, an id no
   * agent has, or another agent's id (so chains, cycles and chains into
   * cycles); some are archived, workers or repo coordinators.
   */
  function randomAgents(seed: number, count: number): Agent[] {
    let state = seed;
    const next = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const ids = Array.from({ length: Math.ceil(count * 0.8) }, (_, i) => `agent-${i}`);
    return Array.from({ length: count }, (_, i) => {
      const repo = next() < 0.8 ? "app" : "web";
      const id = i < ids.length ? ids[i]! : pick(ids);
      const agent = makeAgent({ id, repoPath: `/repos/${repo}`, repoName: repo, archived: next() < 0.1 });
      const roll = next();
      agent.meta.manager = roll < 0.15 ? null : roll < 0.2 ? id : roll < 0.25 ? "agent-gone" : pick(ids);
      agent.meta.worker = next() < 0.15;
      if (next() < 0.1) agent.meta.agentType = REPO_COORDINATOR_TYPE;
      agent.meta.created_epoch = i;
      return agent;
    });
  }

  test("on random manager graphs it decides every candidate as the walk per candidate did, by metadata and through buildAgentTree", () => {
    const mismatches: unknown[] = [];
    for (let seed = 1; seed <= 150; seed++) {
      for (const tree of [false, true]) {
        const agents = randomAgents(seed, 24);
        if (tree) buildAgentTree(agents);
        // Through buildAgentTree, as the tree's rows: no repo coordinator, though chains pass through them.
        const rows = tree ? agents.filter((a) => !isCoordinatorType(a.meta.agentType)) : agents;
        for (const agent of agents) {
          // The agent as the host resolves it in another list: another object with its id and repo.
          for (const selected of [agent, { ...agent }]) {
            const candidates = reassignCandidates(selected, rows);
            const expected = rows.filter((c) => referenceExclusion(selected, c, rows) === null);
            if (candidates.length !== expected.length || candidates.some((c, i) => c !== expected[i])) {
              mismatches.push({ seed, tree, agent: agent.id, candidates: candidates.map((c) => c.id), expected: expected.map((c) => c.id) });
            }
            for (const candidate of rows) {
              const exclusion = reassignExclusion(selected, candidate, rows);
              const reference = referenceExclusion(selected, candidate, rows);
              if (exclusion !== reference) mismatches.push({ seed, tree, agent: agent.id, candidate: candidate.id, exclusion, reference });
            }
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  /** `length` agents of one repo, each managed by the one before it: by metadata only, or through buildAgentTree. */
  function managerChain(length: number, tree: boolean): Agent[] {
    const chain = Array.from({ length }, (_, i) => {
      const agent = makeAgent({ id: `agent-${i}`, repoPath: "/repos/app", repoName: "app" });
      agent.meta.manager = i === 0 ? null : `agent-${i - 1}`;
      agent.meta.created_epoch = i;
      return agent;
    });
    if (tree) buildAgentTree(chain);
    return chain;
  }

  test("a 4,096-agent manager chain takes one step per agent, never a walk per candidate, from either end and the middle", () => {
    const length = 4096;
    let steps = 0;
    reassignRuleStepCtx.set(() => { steps++; });
    try {
      for (const tree of [false, true]) {
        const chain = managerChain(length, tree);
        // The root has every other agent beneath it; the last agent none; the middle one the second half.
        for (const [at, offered] of [[0, 0], [length - 1, length - 1], [2048, 2048]] as const) {
          steps = 0;
          expect(reassignCandidates(chain[at]!, chain)).toHaveLength(offered);
          // The walk per candidate took about length² / 2 steps (8.4 million) for the last agent.
          expect({ tree, at, steps: steps <= length }).toEqual({ tree, at, steps: true });
        }
        // One candidate, as the host's revalidation asks: one walk up its chain.
        steps = 0;
        expect(reassignExclusion(chain[0]!, chain[length - 1]!, chain)).toBe("descendant");
        expect({ tree, steps: steps <= length }).toEqual({ tree, steps: true });
      }
    } finally { reassignRuleStepCtx.reset(); }
  });

  test("a 4,096-agent manager cycle takes one step per agent, its members sharing one answer", () => {
    const length = 4096;
    let steps = 0;
    reassignRuleStepCtx.set(() => { steps++; });
    try {
      for (const tree of [false, true]) {
        const cycle = managerChain(length, false);
        cycle[0]!.meta.manager = `agent-${length - 1}`;
        if (tree) buildAgentTree(cycle);
        // Every member manages every other one.
        expect(reassignCandidates(cycle[1234]!, cycle)).toEqual([]);
        expect({ tree, steps: steps <= length }).toEqual({ tree, steps: true });
        steps = 0;
        // An agent beneath one of its members manages none of them: all are offered, after one walk round the cycle.
        const tail = makeAgent({ id: "agent-tail", repoPath: "/repos/app", repoName: "app" });
        tail.meta.manager = "agent-7";
        expect(reassignCandidates(tail, [...cycle, tail])).toHaveLength(length);
        expect({ tree, steps: steps <= length }).toEqual({ tree, steps: true });
        steps = 0;
      }
    } finally { reassignRuleStepCtx.reset(); }
  });
});
