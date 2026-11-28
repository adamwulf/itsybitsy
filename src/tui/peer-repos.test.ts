import { expect, test } from "bun:test";
import { decodeAgentsReply, encodeAgentsReply, peerSnapshot, type RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { collectPeerRepos, type PeerRepo } from "./peer-repos";
import { chainAgentOf, drawForest, MAX_REMOTE_DEPTH } from "./agent-forest";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { buildAgentTree } from "../agents";
import { makeAgent } from "../test-utils";

function agent(id: string, manager: string | null = null, createdEpoch = 0): RemoteAgent {
  return { id, manager, state: "running", agentType: "worker", nickname: null,
    repoRegistryName: "App", repoName: "App", repoPath: "/peer/app", createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, paths: { allowRead: [], allowWrite: [], deny: [] } };
}

function link(id: string, name: string, agents: RemoteAgent[]): PeerLinkState {
  return { id, name, connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
    repos: [{ registryName: "APP", displayName: "Remote App", remoteUrl: null, relPath: null }], agents, questions: [] };
}

function rows(agents: RemoteAgent[], keep = (_: RemoteAgent) => true) {
  const repos = collectPeerRepos([link("peer", "Desk", agents)]);
  return drawForest(repos.get("/app")!.roots, (node) => keep(node.row.remote));
}

test("siblings draw in spawn order, oldest first, whatever order the peer sent them in", () => {
  const agents = [agent("new-root", null, 300), agent("late-kid", "old-root", 250), agent("old-root", null, 100),
    agent("early-kid", "old-root", 200), agent("same-second", null, 300)];
  expect(rows(agents).map((r) => r.connector + r.remote.id)).toEqual([
    "├── old-root", "│   ├── early-kid", "│   └── late-kid", "├── new-root", "└── same-second",
  ]);
});

test("the roots of several peers interleave in spawn order, each keeping its own children", () => {
  const repo = collectPeerRepos([
    link("a", "Desk", [agent("desk-new", null, 400), agent("desk-old", null, 100), agent("desk-kid", "desk-old", 500)]),
    link("b", "Laptop", [agent("laptop-mid", null, 200)]),
  ]).get("/app")!;
  expect(drawForest(repo.roots, () => true).map((r) => `${r.connector}${r.peerName}/${r.remote.id}`)).toEqual([
    "├── Desk/desk-old", "│   └── Desk/desk-kid", "├── Laptop/laptop-mid", "└── Desk/desk-new",
  ]);
  expect(repo.header.agentCount).toBe(4);
});

test("skips repo coordinators and attaches children to their nearest visible manager", () => {
  const agents = [{ ...agent("coord"), agentType: "repo-coordinator" }, agent("root", "coord"),
    agent("hidden", "root"), agent("leaf", "hidden"), agent("solo")];
  expect(rows(agents, (row) => row.id !== "hidden").map((r) => r.connector + r.remote.id)).toEqual([
    "├── root", "│   └── leaf", "└── solo",
  ]);
});

test("cycles, self managers and duplicate ids each draw once per received agent", () => {
  const agents = [agent("a", "b"), agent("b", "a"), agent("c", "b"), agent("self", "self"), agent("a")];
  expect(rows(agents).map((row) => row.remote.id).sort()).toEqual(["a", "a", "b", "c", "self"]);
});

test("a remote-only header takes its clone fields from the first peer that reports a remote URL", () => {
  const link = (name: string, remoteUrl: string | null, relPath: string | null, displayName = name) =>
    ({ id: name, name, connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, agents: [], questions: [],
      repos: [{ registryName: "app", displayName, remoteUrl, relPath }] });
  const header = (...links: ReturnType<typeof link>[]) => collectPeerRepos(links).get("/app")!.header;

  // The first peer still names the repo; the second supplies URL and path together.
  expect(header(link("Desk", null, "ignored/App", "Desk app"), link("Laptop", "git@h:o/app.git", "swift/App"),
    link("Mini", "https://h/o/app", "html/App"))).toMatchObject({
    peerName: "Desk", repoName: "Desk app", remoteUrl: "git@h:o/app.git", relPath: "swift/App", remoteUrlPeer: "Laptop",
  });
  expect(header(link("Desk", "git@h:o/app.git", null), link("Laptop", "https://h/o/app", "swift/App"))).toMatchObject({
    peerName: "Desk", remoteUrl: "git@h:o/app.git", relPath: null, remoteUrlPeer: "Desk",
  });
  expect(header(link("Desk", null, "swift/App"), link("Laptop", null, null))).toMatchObject({
    peerName: "Desk", remoteUrl: null, relPath: null, remoteUrlPeer: null,
  });
});

test("deep manager chains keep bounded connectors", () => {
  const agents = Array.from({ length: 40 }, (_, i) => agent(String(i), i ? String(i - 1) : null));
  const drawn = rows(agents);
  expect(drawn).toHaveLength(40);
  expect(Math.max(...drawn.map((r) => r.connector.length))).toBe(MAX_REMOTE_DEPTH * 4);
});

test("an agent whose manager its peer does not list in that repo is orphaned, as a local agent is", () => {
  const coordinator = { ...agent("App", null, 1), agentType: REPO_COORDINATOR_TYPE };
  const other = { ...agent("other-mgr", null, 1), repoRegistryName: "Lib", repoName: "Lib", repoPath: "/peer/lib" };
  const desk = link("a", "Desk", [
    agent("mgr", null, 10), agent("kid", "mgr", 20), agent("root", null, 30),
    // The hidden repo coordinator is still its children's manager.
    coordinator, agent("coordinated", "App", 40),
    agent("lost", "gone", 50),
    // A manager in another repo, or on another peer, is not this agent's.
    other, agent("cross-repo", "other-mgr", 60), agent("cross-peer", "laptop-mgr", 70),
  ]);
  const laptop = link("b", "Laptop", [agent("laptop-mgr", null, 5)]);
  const repo = collectPeerRepos([desk, laptop]).get("/app")!;
  const orphaned = Object.fromEntries(repo.nodes.map(({ row }) => [`${row.peerName}/${row.remote.id}`, row.orphaned]));
  expect(orphaned).toEqual({
    "Laptop/laptop-mgr": false,
    "Desk/mgr": false, "Desk/kid": false, "Desk/root": false, "Desk/coordinated": false,
    "Desk/lost": true, "Desk/cross-repo": true, "Desk/cross-peer": true,
  });
});

test("an empty manager is no manager: round-tripped through the snapshot codec, as on the local tree", () => {
  const local = (id: string, manager: string | null) => {
    const agent = makeAgent({ id, repoName: "App", repoRegistryName: "App", repoPath: "/peer/app", state: "running" });
    agent.meta.manager = manager;
    return agent;
  };
  const agents = [local("mgr", null), local("blank", ""), local("kid", "mgr"), local("lost", "gone")];
  buildAgentTree(agents);
  const sent = decodeAgentsReply(encodeAgentsReply(peerSnapshot([], agents, [], undefined, new Map()))).agents;
  expect(sent.find((agent) => agent.id === "blank")?.manager).toBe("");
  const repo = collectPeerRepos([link("peer", "Desk", sent)]).get("/app")!;
  const remote = Object.fromEntries(repo.nodes.map(({ row }) => [row.remote.id, row.orphaned]));
  expect(remote).toEqual({ mgr: false, blank: false, kid: false, lost: true });
  expect(Object.fromEntries(agents.map((agent) => [agent.id, !!agent.orphaned]))).toEqual(remote);
});

// Plan Phase 11: the shared nesting rule (nestByManager) on a peer's agents.
/**
 * The repo's drawn rows (`<connector><peer>/<id>`), the manager each node's
 * agent has in its machine's manager relation (a hidden coordinator
 * included), its orphan flags, and its header's agentCount.
 */
function shape(repo: PeerRepo) {
  const name = (node: PeerRepo["nodes"][number]) => `${node.row.peerName}/${node.row.remote.id}`;
  const managerOf = (node: PeerRepo["nodes"][number]) => {
    const manager = node.relation.managerOf(chainAgentOf(node));
    return manager === undefined ? null : `${node.row.peerName}/${manager.id}`;
  };
  return {
    rows: drawForest(repo.roots, () => true).map((r) => `${r.connector}${r.peerName}/${r.remote.id}`),
    manager: Object.fromEntries(repo.nodes.map((node) => [name(node), managerOf(node)])),
    orphaned: Object.fromEntries(repo.nodes.map((node) => [name(node), node.row.orphaned])),
    agentCount: repo.header.agentCount,
  };
}
const coordinator = (id: string, manager: string | null, createdEpoch: number): RemoteAgent =>
  ({ ...agent(id, manager, createdEpoch), agentType: REPO_COORDINATOR_TYPE });

test("a peer's three- and two-agent cycles are entered at their first agent, each node linked to its manager, the entries too", () => {
  // A.manager = B, B.manager = C, C.manager = A; p and q manage each other.
  const repo = collectPeerRepos([link("peer", "Desk", [agent("A", "B", 1), agent("B", "C", 2), agent("C", "A", 3), agent("p", "q", 4), agent("q", "p", 5)])]).get("/app")!;
  expect(shape(repo)).toEqual({
    rows: ["├── Desk/A", "│   └── Desk/C", "│       └── Desk/B", "└── Desk/p", "    └── Desk/q"],
    manager: { "Desk/A": "Desk/B", "Desk/C": "Desk/A", "Desk/B": "Desk/C", "Desk/p": "Desk/q", "Desk/q": "Desk/p" },
    orphaned: { "Desk/A": false, "Desk/C": false, "Desk/B": false, "Desk/p": false, "Desk/q": false },
    agentCount: 5,
  });
  expect(repo.nodes.find((node) => node.row.remote.id === "A")!.managerKey).toBe("Desk/App/B");
});

test("a peer's self-managed agent is a root with no manager link, its workers beneath it, and it is not an orphan", () => {
  const repo = collectPeerRepos([link("peer", "Desk", [agent("self", "self", 1), agent("kid", "self", 2), agent("lost", "gone", 3)])]).get("/app")!;
  expect(shape(repo)).toEqual({
    rows: ["├── Desk/self", "│   └── Desk/kid", "└── Desk/lost"],
    manager: { "Desk/self": null, "Desk/kid": "Desk/self", "Desk/lost": null },
    orphaned: { "Desk/self": false, "Desk/kid": false, "Desk/lost": true },
    agentCount: 3,
  });
  expect(repo.nodes[0]!.managerKey).toBe("Desk/App/self");
});

test("a peer's repo coordinator is hidden: its children sit at the root with their own beneath, are linked to it in the relation, and are not orphans", () => {
  const repo = collectPeerRepos([link("peer", "Desk", [agent("solo", null, 0), coordinator("coord", null, 1), agent("k1", "coord", 2),
    agent("g1", "k1", 3), agent("gg1", "g1", 4), agent("k2", "coord", 5)])]).get("/app")!;
  expect(shape(repo)).toEqual({
    rows: ["├── Desk/solo", "├── Desk/k1", "│   └── Desk/g1", "│       └── Desk/gg1", "└── Desk/k2"],
    // Review round 2: the relation keeps the hidden coordinator, which has no node.
    manager: { "Desk/solo": null, "Desk/k1": "Desk/coord", "Desk/g1": "Desk/k1", "Desk/gg1": "Desk/g1", "Desk/k2": "Desk/coord" },
    orphaned: { "Desk/solo": false, "Desk/k1": false, "Desk/g1": false, "Desk/gg1": false, "Desk/k2": false },
    // The coordinator is not counted: the header counts the rows it can show.
    agentCount: 5,
  });
  // The hidden coordinator's key is still the child's manager key.
  expect(repo.nodes.find((node) => node.row.remote.id === "k1")!.managerKey).toBe("Desk/App/coord");
});

test("a peer's repo coordinator nested under an agent leaves that agent childless, and its children sit at the root, chained up to that agent", () => {
  const repo = collectPeerRepos([link("peer", "Desk", [agent("x", null, 1), coordinator("coord", "x", 2), agent("y", "coord", 3), agent("y-kid", "y", 4)])]).get("/app")!;
  expect(shape(repo)).toEqual({
    rows: ["├── Desk/x", "└── Desk/y", "    └── Desk/y-kid"],
    manager: { "Desk/x": null, "Desk/y": "Desk/coord", "Desk/y-kid": "Desk/y" },
    orphaned: { "Desk/x": false, "Desk/y": false, "Desk/y-kid": false },
    agentCount: 3,
  });
  // Review round 1: the chain goes on past the hidden coordinator, to x.
  const y = repo.nodes.find((node) => node.row.remote.id === "y")!;
  const coord = y.relation.managerOf(chainAgentOf(y))!;
  expect([coord.id, y.relation.keyOf(coord), y.relation.managerOf(coord)?.id]).toEqual(["coord", "Desk/App/coord", "x"]);
});

test("two peers with the same cycle ids: each node is linked to its manager on its own machine, and the trees interleave by spawn time", () => {
  const repo = collectPeerRepos([
    link("a", "Desk", [agent("A", "B", 10), agent("B", "A", 30)]),
    link("b", "Laptop", [agent("B", "A", 20), agent("A", "B", 40)]),
  ]).get("/app")!;
  expect(shape(repo)).toEqual({
    // Each cycle is entered at its peer's first agent: Desk's A, Laptop's B.
    rows: ["├── Desk/A", "│   └── Desk/B", "└── Laptop/B", "    └── Laptop/A"],
    manager: { "Desk/A": "Desk/B", "Desk/B": "Desk/A", "Laptop/B": "Laptop/A", "Laptop/A": "Laptop/B" },
    orphaned: { "Desk/A": false, "Desk/B": false, "Laptop/B": false, "Laptop/A": false },
    agentCount: 4,
  });
});
