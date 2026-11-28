/**
 * `r` on a remote agent (plan Phase 10, SPEC §20.4 "Remote nickname, nuke and
 * reassign", §8.7), on the agent's machine: the picker's one rule shared by
 * the local picker and the host, the `reassign-candidates` read over the
 * in-memory link, and the revalidation right before a remote reassign is
 * written, on a registered repo in a temp directory.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgentTree, flattenAgentTree, readRepoAgents, type Agent } from "../agents";
import { REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { agentsDir, archiveDir } from "../runtime-names";
import { makeAgent } from "../test-utils";
import { localAgentHandle, type HandleCtx } from "../tui/agent-handle";
import { reassignCandidates, reassignRuleStepCtx } from "../tui/agent-forest";
import { managerForest } from "../tui/test-manager-forest";
import {
  PEER_CLOSE, PEER_MAX_REPLY_BYTES, PeerErrorReply, PeerProtocolError, requestLifecycle, requestReassignCandidates, serveTrustedConnection,
} from "./peer-link";
import { acceptRemoteLifecycle, type RemoteLifecycleDeps } from "./remote-lifecycle";
import { listReassignCandidates, MAX_REASSIGN_CANDIDATES, parseReassignCandidatesRequest, revalidateReassign } from "./remote-reassign";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const FROM = ID_A.slice(0, 10);
const NO_PARENT = "(No parent - make root)";

let root: string;
/** Two registered repos, App and Web, each with an agent named `worker`. */
let app: string;
let web: string;

/**
 * App's agents, oldest first: `[id, manager, extra meta]`.
 * - lead manages mid, mid manages deep (direct and deeper descendants);
 * - lead also manages hub, a repo coordinator the tree hides, which manages
 *   spoke (a descendant through a hidden coordinator);
 * - cyc-1 and cyc-2 manage each other (a cycle);
 * - researcher's custom type is a worker type, planner's custom type is not;
 * - worker, solo: roots.
 */
const APP_AGENTS: [string, string | null, Record<string, unknown>][] = [
  ["lead", null, {}],
  ["mid", "lead", {}],
  ["deep", "mid", {}],
  ["hub", "lead", { agentType: REPO_COORDINATOR_TYPE }],
  ["spoke", "hub", {}],
  ["cyc-1", "cyc-2", {}],
  ["cyc-2", "cyc-1", {}],
  ["researcher", null, { agentType: "researcher", worker: true }],
  ["planner", null, { agentType: "planner", worker: false }],
  ["worker", null, {}],
  ["solo", null, {}],
];

function metaFor(id: string, manager: string | null, extra: Record<string, unknown>, epoch: number): Record<string, unknown> {
  return { ...makeAgent({ id }).meta, manager, created_epoch: epoch, ...extra };
}

async function writeAgent(repo: string, id: string, meta: Record<string, unknown>) {
  await Bun.write(join(agentsDir(repo), id, "meta.json"), JSON.stringify(meta));
}

async function readMeta(repo: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentsDir(repo), id, "meta.json"), "utf8"));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ib-remote-reassign-"));
  app = join(root, "app");
  web = join(root, "web");
  let epoch = 1000;
  for (const [id, manager, extra] of APP_AGENTS) await writeAgent(app, id, metaFor(id, manager, extra, epoch++));
  // Web has its own `worker`, managed by its own `lead`, and a `boss`.
  await writeAgent(web, "lead", metaFor("lead", null, {}, epoch++));
  await writeAgent(web, "worker", metaFor("worker", "lead", {}, epoch++));
  await writeAgent(web, "boss", metaFor("boss", null, {}, epoch++));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const REPOS = () => [{ name: "App", path: app }, { name: "Web", path: web }];

/**
 * The host's watcher view of both repos, as `ib watch` holds it: the agents
 * read from disk (lastDetectedAgents) and the Agents tree's rows of the same
 * refresh (buildAgentTree → flattenAgentTree).
 */
async function hostView(): Promise<{ agents: Agent[]; rows: Agent[] }> {
  const [a, w] = await Promise.all([readRepoAgents(app, "App", false, "App"), readRepoAgents(web, "Web", false, "Web")]);
  const agents = [...a.agents, ...w.agents];
  const flat = flattenAgentTree(buildAgentTree(agents), [{ name: "App", path: app, registryName: "App" }, { name: "Web", path: web, registryName: "Web" }]);
  return { agents, rows: flat.flatMap((row) => row.kind === "agent" ? [row.agent] : []) };
}

/** What the local `r` picker offers `agent` over `rows` (the local handle's own reading of the tree). */
function localPicker(agent: Agent, rows: Agent[]): readonly string[] {
  const ctx = { agentTree: { flatList: rows.map((a) => ({ kind: "agent", agent: a, depth: 0, connector: "" })), machineName: "studio" } } as unknown as HandleCtx;
  let offered: readonly string[] = [];
  localAgentHandle(ctx, agent).reassignCandidates((candidates) => { offered = candidates; });
  return offered;
}

describe("the picker's rule, locally and on the host (SPEC §8.7)", () => {
  test("a custom worker type is left out and a custom non-worker type is offered, in the tree's order, the same on both", async () => {
    const { agents, rows } = await hostView();
    const worker = agents.find((a) => a.id === "worker" && a.repoPath === app)!;
    const host = listReassignCandidates(agents, rows, REPOS(), { repo: "app", id: "worker" });
    expect(host).toContain("planner");
    expect(host).not.toContain("researcher");
    expect(host).toEqual([...localPicker(worker, rows)]);
    // Every App agent but itself, the worker type and the hidden coordinator; none of Web's.
    expect([...host].sort()).toEqual(["cyc-1", "cyc-2", "deep", "lead", "mid", "planner", "solo", "spoke"]);
  });

  test("descendants are left out: direct, deeper, through a hidden repo coordinator, and in a manager cycle", async () => {
    const { agents, rows } = await hostView();
    const lead = listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "lead" });
    // mid (direct), deep (deeper), spoke (through hub, which the tree hides).
    expect([...lead].sort()).toEqual(["cyc-1", "cyc-2", "planner", "solo", "worker"]);
    // In a cycle, each member manages the other.
    expect(listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "cyc-1" })).not.toContain("cyc-2");
    expect(listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "cyc-2" })).not.toContain("cyc-1");
    for (const id of ["lead", "cyc-1", "spoke", "mid"]) {
      const agent = agents.find((a) => a.id === id && a.repoPath === app)!;
      expect({ id, host: listReassignCandidates(agents, rows, REPOS(), { repo: "App", id }) }).toEqual({ id, host: [...localPicker(agent, rows)] });
    }
  });

  test("the plan's forest gives the local picker's answers on the host too", () => {
    const forest = managerForest();
    const rows = forest.flatList.flatMap((row) => row.kind === "agent" ? [row.agent] : []);
    const repos = [{ name: "forest", path: "/repos/forest" }, { name: "other", path: "/repos/other" }];
    for (const id of ["agent-cyc-a", "agent-cyc-b", "agent-cyc-c", "agent-self", "agent-spoke"]) {
      expect({ id, host: listReassignCandidates(forest.agents, rows, repos, { repo: "forest", id }) })
        .toEqual({ id, host: [...localPicker(forest.agent(id), rows)] });
    }
  });

  test("a list read from disk holds the hidden coordinator, which the rule leaves out as the tree's rows do", async () => {
    const { agents } = await hostView();
    const solo = agents.find((a) => a.id === "solo")!;
    expect(reassignCandidates(solo, agents).map((a) => a.id)).not.toContain("hub");
  });
});

describe("listReassignCandidates", () => {
  test("the same id in two repos reaches only its own repo's agent and candidates", async () => {
    const { agents, rows } = await hostView();
    // Web's worker: its own manager (lead, which reassignAgent then refuses as the current one) and boss.
    expect(listReassignCandidates(agents, rows, REPOS(), { repo: "web", id: "worker" })).toEqual(["lead", "boss"]);
    expect(listReassignCandidates(agents, rows, REPOS(), { repo: "app", id: "worker" })).not.toContain("boss");
  });

  test("a repo not registered once, an unknown agent, an archived one and a coordinator are refused", async () => {
    const { agents, rows } = await hostView();
    const ask = (repo: string, id: string, repos = REPOS()) => () => listReassignCandidates(agents, rows, repos, { repo, id });
    expect(ask("Other", "worker")).toThrow("Repo is not uniquely registered on this machine");
    expect(ask("app", "worker", [...REPOS(), { name: "APP", path: join(root, "app2") }])).toThrow("Repo is not uniquely registered on this machine");
    expect(ask("App", "ghost")).toThrow("Agent not found: ghost");
    // An exact id, never a prefix or a nickname.
    expect(ask("App", "work")).toThrow("Agent not found: work");
    expect(ask("App", "hub")).toThrow("Remote coordinators are read-only");
    const archived = { ...agents.find((a) => a.id === "solo")!, archived: true };
    expect(() => listReassignCandidates([archived], rows, REPOS(), { repo: "App", id: "solo" })).toThrow("Agent not found: solo");
    const system = makeAgent({ id: "sysco", repoPath: app, repoName: "App" });
    system.meta.agentType = SYSTEM_COORDINATOR_TYPE;
    expect(() => listReassignCandidates([system], rows, REPOS(), { repo: "App", id: "sysco" })).toThrow("Agent not found: sysco");
  });

  test("a record the agents reply leaves out is neither resolved nor offered", async () => {
    const { agents, rows } = await hostView();
    const broken = agents.find((a) => a.id === "solo")!;
    broken.metadataError = "meta.json id mismatch";
    expect(() => listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "solo" })).toThrow("Agent not found: solo");
    expect(listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "worker" })).not.toContain("solo");
  });

  test(`a ${MAX_REASSIGN_CANDIDATES}-agent manager chain is listed, and a pick from it revalidated, in one step per agent`, async () => {
    // As the host holds them: read from disk (no managerAgent) and the tree's rows (through buildAgentTree).
    const chainOf = () => Array.from({ length: MAX_REASSIGN_CANDIDATES }, (_, i) => {
      const agent = makeAgent({ id: `agent-${i}`, repoPath: app, repoName: "App", repoRegistryName: "App" });
      agent.meta.manager = i === 0 ? null : `agent-${i - 1}`;
      agent.meta.created_epoch = i;
      return agent;
    });
    const agents = chainOf();
    const rows = chainOf();
    buildAgentTree(rows);
    let steps = 0;
    reassignRuleStepCtx.set(() => { steps++; });
    try {
      const last = `agent-${MAX_REASSIGN_CANDIDATES - 1}`;
      expect(listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: last })).toHaveLength(MAX_REASSIGN_CANDIDATES - 1);
      expect(steps).toBeLessThanOrEqual(MAX_REASSIGN_CANDIDATES);
      steps = 0;
      const read = mock<typeof readRepoAgents>(async () => ({ agents, errors: [], orphanedTmuxSessions: [], liveTmuxSessions: new Set<string>() }));
      await expect(revalidateReassign(agents[0]!, last, read)).rejects.toThrow(`Circular dependency: '${last}' is a descendant of 'agent-0'`);
      await revalidateReassign(agents.at(-1)!, "agent-0", read);
      expect(steps).toBeLessThanOrEqual(2 * MAX_REASSIGN_CANDIDATES);
    } finally { reassignRuleStepCtx.reset(); }
  });

  test(`more than ${MAX_REASSIGN_CANDIDATES} candidates are refused`, () => {
    const agent = makeAgent({ id: "agent-0", repoPath: app, repoName: "App", repoRegistryName: "App" });
    const many = Array.from({ length: MAX_REASSIGN_CANDIDATES + 1 }, (_, i) => makeAgent({ id: `m-${i}`, repoPath: app, repoName: "App", repoRegistryName: "App" }));
    expect(() => listReassignCandidates([agent], many, REPOS(), { repo: "App", id: "agent-0" })).toThrow(`More than ${MAX_REASSIGN_CANDIDATES} reassign candidates`);
    expect(listReassignCandidates([agent], many.slice(1), REPOS(), { repo: "App", id: "agent-0" })).toHaveLength(MAX_REASSIGN_CANDIDATES);
  });
});

describe("parseReassignCandidatesRequest", () => {
  test("keeps the repo and the id and ignores any other field", () => {
    expect(parseReassignCandidatesRequest({ repo: "App", id: "worker", path: "/etc" })).toEqual({ repo: "App", id: "worker" });
  });
});

/**
 * B serves the trusted ALPN on a memory link with the real candidates read
 * and the real lifecycle receiver (acceptRemoteLifecycle) over the temp
 * repos, with only the mutations scripted. `paired` is B's peers.json, read
 * on every pairing check.
 */
async function serve(options: { candidates?: boolean; paired?: Set<string> } = {}) {
  const link = createMemoryLink(ID_A, ID_B);
  const paired = options.paired ?? new Set([ID_A]);
  const clock = createFakeClock();
  const logs: string[] = [];
  const ok = { ok: true, exitCode: 0, stdout: "", stderr: "" };
  const view = await hostView();
  const deps = {
    listRepos: mock(async () => REPOS()),
    mergeCheckAgent: mock<RemoteLifecycleDeps["mergeCheckAgent"]>(async () => ok),
    mergeAgent: mock<RemoteLifecycleDeps["mergeAgent"]>(async () => ok),
    retireAgent: mock<RemoteLifecycleDeps["retireAgent"]>(async () => ok),
    rehireAgent: mock<RemoteLifecycleDeps["rehireAgent"]>(async () => ok),
    resumeAgent: mock<RemoteLifecycleDeps["resumeAgent"]>(async () => ok),
    pauseAgent: mock<RemoteLifecycleDeps["pauseAgent"]>(async () => ok),
    renameAgent: mock<RemoteLifecycleDeps["renameAgent"]>(async () => ok),
    nukeAgent: mock<RemoteLifecycleDeps["nukeAgent"]>(async () => ok),
    reassignAgent: mock<RemoteLifecycleDeps["reassignAgent"]>(async () => ok),
    readRepoAgents: mock<RemoteLifecycleDeps["readRepoAgents"]>(readRepoAgents),
    detectAgentStates: mock<RemoteLifecycleDeps["detectAgentStates"]>(async () => {}),
    machine: "Studio",
    notice: mock((_line: string, _kind: "info" | "error") => {}),
  } satisfies RemoteLifecycleDeps;
  const candidateReads = mock((request: { repo: string; id: string }) => listReassignCandidates(view.agents, view.rows, REPOS(), request));
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    peerName: async (id) => paired.has(id) ? "Alice" : null,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    lifecycle: (request, readPeerName) => acceptRemoteLifecycle(request, readPeerName, deps, (line) => logs.push(line)),
    ...options.candidates !== false && { reassignCandidates: candidateReads },
    log: (line) => logs.push(line),
  });
  return {
    a: link.a, clock, logs, deps, paired, done, candidateReads,
    candidates: (repo: string, id: string) => requestReassignCandidates(link.a, repo, id, clock.setTimer),
    lifecycle: (request: Parameters<typeof requestLifecycle>[1]) => requestLifecycle(link.a, request, "Studio", clock.setTimer),
  };
}

async function rawRequest(conn: MemoryConnection, request: unknown): Promise<unknown> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
  return JSON.parse(new TextDecoder().decode(await stream.readToEnd(PEER_MAX_REPLY_BYTES)));
}

async function closed(side: Awaited<ReturnType<typeof serve>>) {
  side.a.close(PEER_CLOSE.done, "done");
  await side.done;
}

describe("reassign-candidates", () => {
  test("answers with the host picker's ids for the agent in the repo matched ignoring case", async () => {
    const side = await serve();
    try {
      const { agents, rows } = await hostView();
      expect(await side.candidates("app", "worker")).toEqual(listReassignCandidates(agents, rows, REPOS(), { repo: "App", id: "worker" }));
      expect(await side.candidates("WEB", "worker")).toEqual(["lead", "boss"]);
      // A read changes nothing: nothing is logged or noticed on success.
      expect(side.logs.filter((line) => !line.startsWith("peer link: ") || line.includes("reassign"))).toEqual([]);
      expect(side.deps.notice).not.toHaveBeenCalled();
      expect(side.a.closeInfo()).toBeNull();
    } finally { await closed(side); }
  });

  test("puts exactly the op, the repo and the agent id on the wire", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const pending = requestReassignCandidates(link.a, "App", "worker", clock.setTimer);
    const stream = await link.b.acceptBi();
    expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "reassign-candidates", repo: "App", id: "worker" });
    await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "reassign-candidates", candidates: ["lead"] })));
    await stream.finish();
    expect(await pending).toEqual(["lead"]);
    link.a.close(0, "done");
  });

  test("a request with a missing, mistyped or unsafe field is refused before anything is read", async () => {
    const side = await serve();
    try {
      const refusals = [
        [{ id: "worker" }, "Invalid repo registry name"],
        [{ repo: 7, id: "worker" }, "Invalid repo registry name"],
        [{ repo: "", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "a/b", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "..", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "App\u0007", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "A​pp", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "App" }, "Invalid agent id"],
        [{ repo: "App", id: 7 }, "Invalid agent id"],
        [{ repo: "App", id: "" }, "Invalid agent id"],
        [{ repo: "App", id: "../worker" }, "Invalid agent id"],
        [{ repo: "App", id: "/tmp/worker" }, "Invalid agent id"],
        [{ repo: "App", id: "@system" }, "Invalid agent id"],
      ] as const;
      for (const [request, reason] of refusals) {
        expect({ request, reply: await rawRequest(side.a, { op: "reassign-candidates", ...request }) }).toEqual({ request, reply: { op: "error", reason } });
      }
      expect(side.candidateReads).not.toHaveBeenCalled();
      expect(side.logs).toContain(`peer link: reassign-candidates from ${FROM} failed: Invalid agent id`);
      expect(side.a.closeInfo()).toBeNull();
    } finally { await closed(side); }
  });

  test("a wrong repo, an unknown agent and a coordinator are refused with their reasons", async () => {
    const side = await serve();
    try {
      await expect(side.candidates("Other", "worker")).rejects.toThrow(new PeerErrorReply("Repo is not uniquely registered on this machine"));
      await expect(side.candidates("App", "ghost")).rejects.toThrow(new PeerErrorReply("Agent not found: ghost"));
      await expect(side.candidates("App", "hub")).rejects.toThrow(new PeerErrorReply("Remote coordinators are read-only"));
      expect(side.logs).toContain(`peer link: reassign-candidates from ${FROM} failed: Remote coordinators are read-only`);
    } finally { await closed(side); }
  });

  test("an unpaired caller is closed with code 1 before the read runs", async () => {
    const side = await serve({ paired: new Set() });
    await expect(side.candidates("App", "worker")).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(side.candidateReads).not.toHaveBeenCalled();
    await side.done;
  });

  test("a responder without the provider refuses", async () => {
    const side = await serve({ candidates: false });
    try {
      await expect(side.candidates("App", "worker")).rejects.toThrow(new PeerErrorReply("Remote reassign is unavailable"));
    } finally { await closed(side); }
  });

  test("a link dropped after the request fails the read, which has no outcome to check", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const pending = requestReassignCandidates(link.a, "App", "worker", clock.setTimer).catch((err: Error) => err);
    await (await link.b.acceptBi()).readToEnd(4096);
    link.b.close(0, "receiver stopped");
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("outcome unknown");
  });

  test.each([
    { op: "reassign-candidates" },
    { op: "reassign-candidates", candidates: "lead" },
    { op: "reassign-candidates", candidates: [7] },
    { op: "reassign-candidates", candidates: ["../lead"] },
    { op: "reassign-candidates", candidates: ["lead\u001b[2J"] },
    { op: "reassign-candidates", candidates: ["x".repeat(129)] },
    { op: "reassign-candidates", candidates: Array(MAX_REASSIGN_CANDIDATES + 1).fill("lead") },
    { op: "agents", candidates: ["lead"] },
    { ok: true },
  ])("a malformed reply %# fails as a protocol error", async (reply) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const pending = requestReassignCandidates(link.a, "App", "worker", clock.setTimer).catch((err: Error) => err);
    const stream = await link.b.acceptBi();
    await stream.readToEnd(4096);
    await stream.writeAll(new TextEncoder().encode(JSON.stringify(reply)));
    await stream.finish();
    const error = await pending;
    expect(error).toBeInstanceOf(PeerProtocolError);
    expect(error).toHaveProperty("message", "malformed reassign-candidates reply");
    link.a.close(0, "done");
  });

  test("an id of 128 characters and a reply of the most candidates are accepted", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const ids = [...Array.from({ length: MAX_REASSIGN_CANDIDATES - 1 }, (_, i) => `m-${i}`), "x".repeat(128)];
    const pending = requestReassignCandidates(link.a, "App", "worker", clock.setTimer);
    const stream = await link.b.acceptBi();
    await stream.readToEnd(4096);
    await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "reassign-candidates", candidates: ids })));
    await stream.finish();
    expect(await pending).toEqual(ids);
    link.a.close(0, "done");
  });

  test("a request without a reply times out at 15 s", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const pending = requestReassignCandidates(link.a, "App", "worker", clock.setTimer).catch((err: Error) => err.message).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(4096);
    await Bun.sleep(0);
    clock.advance(14_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await pending).toBe("Reassign candidates request timed out");
    link.a.close(0, "done");
  });

  test("a request over the request limit is refused before it is written", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    await expect(requestReassignCandidates(link.a, "x".repeat(5000), "worker", clock.setTimer)).rejects.toThrow("Reassign candidates request exceeds the request limit");
    expect(link.a.closeInfo()).toBeNull();
    link.a.close(0, "done");
  });
});

describe("a remote reassign, revalidated on the agent's machine", () => {
  test("a manager the picker offers is written through reassignAgent, and the host logs and notices it", async () => {
    const side = await serve();
    try {
      expect(await side.lifecycle({ action: "reassign", repo: "app", id: "worker", manager: "lead" })).toEqual({ output: "" });
      expect(side.deps.reassignAgent.mock.calls).toEqual([[expect.objectContaining({ id: "worker", repoPath: app }), "lead"]]);
      expect(await side.lifecycle({ action: "reassign", repo: "App", id: "worker", manager: null })).toEqual({ output: "" });
      expect(side.deps.reassignAgent.mock.calls.at(-1)).toEqual([expect.objectContaining({ id: "worker" }), null]);
      expect(side.logs.filter((line) => line.includes("reassigned"))).toEqual(Array(2).fill("Alice reassigned worker in App"));
      expect(side.deps.notice.mock.calls).toEqual(Array(2).fill(["Alice reassigned worker in App", "info"]));
    } finally { await closed(side); }
  });

  test("the same id in another repo reassigns only that repo's agent, against its own repo's agents", async () => {
    const side = await serve();
    try {
      await side.lifecycle({ action: "reassign", repo: "Web", id: "worker", manager: "boss" });
      expect(side.deps.reassignAgent.mock.calls).toEqual([[expect.objectContaining({ id: "worker", repoPath: web }), "boss"]]);
      // App's `solo` is no agent of Web.
      await expect(side.lifecycle({ action: "reassign", repo: "Web", id: "worker", manager: "solo" })).rejects.toThrow(new PeerErrorReply("New manager 'solo' not found"));
      expect(side.deps.reassignAgent).toHaveBeenCalledTimes(1);
    } finally { await closed(side); }
  });

  // The candidates were read, then the chosen parent changed on disk before
  // the reassign arrived: the host refuses it, and nothing is written.
  test.each([
    ["became a descendant", async () => writeAgent(app, "lead", metaFor("lead", "worker", {}, 1000)), "Circular dependency: 'lead' is a descendant of 'worker'"],
    ["became a descendant through a hidden coordinator", async () => {
      await writeAgent(app, "hub", metaFor("hub", "worker", { agentType: REPO_COORDINATOR_TYPE }, 1003));
      await writeAgent(app, "lead", metaFor("lead", "hub", {}, 1000));
    }, "Circular dependency: 'lead' is a descendant of 'worker'"],
    ["was archived", async () => {
      await mkdir(archiveDir(app), { recursive: true });
      await rename(join(agentsDir(app), "lead"), join(archiveDir(app), "20261127-120000-lead"));
    }, "New manager 'lead' not found"],
    ["became a worker", async () => writeAgent(app, "lead", metaFor("lead", null, { worker: true }, 1000)), "Cannot reassign to worker agent 'lead'"],
    ["became a coordinator", async () => writeAgent(app, "lead", metaFor("lead", null, { agentType: REPO_COORDINATOR_TYPE }, 1000)), "Cannot reassign to coordinator 'lead'"],
  ] as const)("a parent that %s while the picker was open is refused, never written", async (_what, change, reason) => {
    const side = await serve();
    try {
      expect(await side.candidates("App", "worker")).toContain("lead");
      const before = await readMeta(app, "worker");
      await change();
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "worker", manager: "lead" })).rejects.toThrow(new PeerErrorReply(reason));
      expect(side.deps.reassignAgent).not.toHaveBeenCalled();
      expect(await readMeta(app, "worker")).toEqual(before);
      expect(side.deps.notice).not.toHaveBeenCalled();
      expect(side.logs).toContain(`peer link: lifecycle request from ${FROM} failed: ${reason}`);
    } finally { await closed(side); }
  });

  test("an agent that became a coordinator or left since the request was resolved is refused", async () => {
    const read = mock<typeof readRepoAgents>(readRepoAgents);
    const [worker] = (await readRepoAgents(app, "App", false, "App")).agents.filter((a) => a.id === "worker");
    await writeAgent(app, "worker", metaFor("worker", null, { agentType: REPO_COORDINATOR_TYPE }, 1009));
    await expect(revalidateReassign(worker!, null, read)).rejects.toThrow("Remote coordinators are read-only");
    await rm(join(agentsDir(app), "worker"), { recursive: true });
    await expect(revalidateReassign(worker!, null, read)).rejects.toThrow("Agent not found: worker");
    expect(read.mock.calls).toEqual(Array(2).fill([app, "App", false, "App"]));
  });

  test("itself is refused as reassignAgent refuses it, and a descendant at once", async () => {
    const side = await serve();
    try {
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "lead", manager: "lead" })).rejects.toThrow(new PeerErrorReply("Cannot reassign agent to itself"));
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "lead", manager: "deep" })).rejects.toThrow(new PeerErrorReply("Circular dependency: 'deep' is a descendant of 'lead'"));
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "cyc-1", manager: "cyc-2" })).rejects.toThrow(new PeerErrorReply("Circular dependency: 'cyc-2' is a descendant of 'cyc-1'"));
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "worker", manager: "researcher" })).rejects.toThrow(new PeerErrorReply("Cannot reassign to worker agent 'researcher'"));
      expect(side.deps.reassignAgent).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });

  test("a pairing removed during the revalidation is refused right before the write", async () => {
    const side = await serve();
    side.deps.readRepoAgents.mockImplementationOnce(async (...args) => {
      side.paired.delete(ID_A);
      return readRepoAgents(...args);
    });
    try {
      await expect(side.lifecycle({ action: "reassign", repo: "App", id: "worker", manager: "lead" })).rejects.toThrow(new PeerErrorReply("Machine is no longer paired"));
      expect(side.deps.reassignAgent).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });
});
