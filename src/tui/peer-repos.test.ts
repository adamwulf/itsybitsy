import { expect, test } from "bun:test";
import { decodeAgentsReply, encodeAgentsReply, peerSnapshot, type RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { collectPeerRepos } from "./peer-repos";
import { drawForest, MAX_REMOTE_DEPTH } from "./agent-forest";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { buildAgentTree } from "../agents";
import { makeAgent } from "../test-utils";

function agent(id: string, manager: string | null = null, createdEpoch = 0): RemoteAgent {
  return { id, manager, state: "running", agentType: "worker", nickname: null,
    repoRegistryName: "App", repoName: "App", repoPath: "/peer/app", createdEpoch, model: null, icon: "⚙", summary: "" };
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
