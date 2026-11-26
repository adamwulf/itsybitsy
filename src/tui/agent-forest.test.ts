import { describe, expect, test } from "bun:test";
import { buildAgentTree, flattenAgentTree, type Agent } from "../agents";
import type { RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { makeAgent, setAgentState } from "../test-utils";
import { drawForest, favoriteNodes, inSpawnOrder, localForest, MAX_REMOTE_DEPTH, treeConnectors, type ForestNode, type LocalAgentRow, type TreeAgentRow } from "./agent-forest";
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
    repoPath: "/peer/app", createdEpoch, model: null, icon: "⚙", summary: "" };
}

function peerRoots(agents: RemoteAgent[]): ForestNode[] {
  const link: PeerLinkState = { id: "p1", name: "Desk", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null,
    lastError: null, repos: [{ registryName: "app", displayName: "app", remoteUrl: null, relPath: null }], agents, questions: [] };
  return collectPeerRepos([link]).get("/app")!.roots;
}

const drawn = (rows: readonly TreeAgentRow[]) =>
  rows.map((row) => row.connector + (row.kind === "agent" ? row.agent.id : row.remote.id));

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
});
