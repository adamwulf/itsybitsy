/**
 * The lifecycle op's dashboard-only actions (plan Phase 10, SPEC §20.4
 * "Remote nickname, nuke and reassign"): `nickname` and `nuke` over the
 * in-memory link, with the real responder and receiver (acceptRemoteLifecycle)
 * on a registered repo in a temp directory and only the local commands
 * scripted. The reassign's revalidation is in remote-reassign.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { agentsDir } from "../runtime-names";
import { makeAgent } from "../test-utils";
import { PEER_CLOSE, PEER_MAX_REPLY_BYTES, PeerErrorReply, requestLifecycle, serveTrustedConnection } from "./peer-link";
import {
  acceptRemoteLifecycle, parseHandoffLifecycleRequest, parseLifecycleRequest, REMOTE_NICKNAME_MAX_CHARS, type RemoteRowChange,
} from "./remote-lifecycle";
import { REMOTE_MANAGER_ID_MAX_CHARS } from "./remote-reassign";
import { lifecycleFixture } from "./test-remote-lifecycle";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const FROM = ID_A.slice(0, 10);

let repo: string;
beforeEach(async () => { repo = await mkdtemp(join(tmpdir(), "ib-remote-lifecycle-")); });
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

/** B serves the trusted ALPN with the real receiver over `repo` (registered as App, with `worker` and the coordinator `coord`). */
async function serve(options: { paired?: Set<string> } = {}) {
  const link = createMemoryLink(ID_A, ID_B);
  const paired = options.paired ?? new Set([ID_A]);
  const clock = createFakeClock();
  const logs: string[] = [];
  const deps = await lifecycleFixture(repo);
  await Bun.write(join(agentsDir(repo), "coord", "meta.json"), JSON.stringify({ ...makeAgent({ id: "coord" }).meta, agentType: REPO_COORDINATOR_TYPE }));
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    peerName: async (id) => paired.has(id) ? "Alice" : null,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    lifecycle: (request, readPeerName) => acceptRemoteLifecycle(request, readPeerName, deps, (line) => logs.push(line)),
    log: (line) => logs.push(line),
  });
  return {
    a: link.a, clock, logs, deps, paired, done,
    ask: (request: Parameters<typeof requestLifecycle>[1]) => requestLifecycle(link.a, request, "Studio", clock.setTimer),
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

const NEW_ACTIONS: RemoteRowChange[] = [
  { action: "nickname", nickname: "scout" },
  { action: "nuke" },
  { action: "reassign", manager: null },
];

describe("parseLifecycleRequest: nickname, nuke and reassign", () => {
  const target = { repo: "App", id: "worker" };

  test("each takes its own field and keeps it", () => {
    expect(parseLifecycleRequest({ ...target, action: "nickname", nickname: "scout" })).toMatchObject({ action: "nickname", nickname: "scout" });
    expect(parseLifecycleRequest({ ...target, action: "nickname", nickname: null })).toMatchObject({ action: "nickname", nickname: null });
    expect(parseLifecycleRequest({ ...target, action: "nuke" })).toMatchObject({ action: "nuke" });
    expect(parseLifecycleRequest({ ...target, action: "reassign", manager: "lead" })).toMatchObject({ action: "reassign", manager: "lead" });
    expect(parseLifecycleRequest({ ...target, action: "reassign", manager: null })).toMatchObject({ action: "reassign", manager: null });
    // The caps are inclusive.
    const longest = "n".repeat(REMOTE_NICKNAME_MAX_CHARS);
    expect(parseLifecycleRequest({ ...target, action: "nickname", nickname: longest }).nickname).toBe(longest);
    const longestId = "m".repeat(REMOTE_MANAGER_ID_MAX_CHARS);
    expect(parseLifecycleRequest({ ...target, action: "reassign", manager: longestId }).manager).toBe(longestId);
  });

  test.each([
    [{ action: "nickname" }, "Invalid nickname: a string or null is required"],
    [{ action: "nickname", nickname: 7 }, "Invalid nickname: a string or null is required"],
    [{ action: "nickname", nickname: ["scout"] }, "Invalid nickname: a string or null is required"],
    [{ action: "nickname", nickname: "n".repeat(REMOTE_NICKNAME_MAX_CHARS + 1) }, "Invalid nickname: a string or null is required"],
    [{ action: "nickname", nickname: "scout\u0007" }, "Invalid nickname: a string or null is required"],
    [{ action: "nickname", nickname: "sco​ut" }, "Invalid nickname: a string or null is required"],
    [{ action: "reassign" }, "Invalid manager: an agent id or null is required"],
    [{ action: "reassign", manager: 7 }, "Invalid manager: an agent id or null is required"],
    [{ action: "reassign", manager: "" }, "Invalid manager: an agent id or null is required"],
    [{ action: "reassign", manager: "../lead" }, "Invalid manager: an agent id or null is required"],
    [{ action: "reassign", manager: "@system" }, "Invalid manager: an agent id or null is required"],
    [{ action: "reassign", manager: "m".repeat(REMOTE_MANAGER_ID_MAX_CHARS + 1) }, "Invalid manager: an agent id or null is required"],
    // A field another action owns is refused, as keep and checkOnly are.
    [{ action: "nuke", nickname: "scout" }, "Nickname applies only to nickname"],
    [{ action: "retire", nickname: null }, "Nickname applies only to nickname"],
    [{ action: "nickname", nickname: "scout", manager: null }, "Manager applies only to reassign"],
    [{ action: "merge", manager: "lead" }, "Manager applies only to reassign"],
    [{ action: "nuke", keep: true }, "Keep and checkOnly apply only to merge"],
    [{ action: "reassign", manager: null, checkOnly: true }, "Keep and checkOnly apply only to merge"],
    // force is the CLI's, and the CLI has none of them.
    [{ action: "nuke", force: true }, "Force does not apply to nuke"],
    [{ action: "nickname", nickname: null, force: false }, "Force does not apply to nickname"],
    [{ action: "reassign", manager: null, force: true }, "Force does not apply to reassign"],
  ] as const)("%j is refused: %s", (fields, reason) => {
    expect(() => parseLifecycleRequest({ ...target, ...fields })).toThrow(reason);
  });

  test("each needs a registered repo and a valid agent id", () => {
    for (const request of NEW_ACTIONS) {
      expect(() => parseLifecycleRequest({ ...request, id: "worker" })).toThrow("A registered repo is required");
      expect(() => parseLifecycleRequest({ ...request, repo: "App", id: "../worker" })).toThrow("Invalid agent id");
      expect(() => parseLifecycleRequest({ ...request, repo: "a/b", id: "worker" })).toThrow("Invalid repo registry name");
    }
    expect(() => parseLifecycleRequest({ ...target, action: "constructor" })).toThrow("Unknown lifecycle action");
  });

  test("the peer-outbox handoff refuses each, and keeps the CLI's actions", () => {
    for (const request of NEW_ACTIONS) {
      expect(() => parseHandoffLifecycleRequest({ ...target, ...request })).toThrow(`Remote ${request.action} runs only from the ib watch dashboard`);
    }
    for (const action of ["merge", "retire", "resume", "pause"] as const) expect(parseHandoffLifecycleRequest({ ...target, action }).action).toBe(action);
    expect(parseHandoffLifecycleRequest({ id: "former", action: "rehire" }).action).toBe("rehire");
  });
});

describe("nickname", () => {
  test("sets and clears through the host's renameAgent, which logs and notices each", async () => {
    const side = await serve();
    try {
      expect(await side.ask({ action: "nickname", repo: "app", id: "worker", nickname: "scout" })).toEqual({ output: "" });
      expect(await side.ask({ action: "nickname", repo: "App", id: "worker", nickname: null })).toEqual({ output: "" });
      expect(side.deps.renameAgent.mock.calls).toEqual([
        [expect.objectContaining({ id: "worker", repoPath: repo }), "scout"],
        [expect.objectContaining({ id: "worker", repoPath: repo }), null],
      ]);
      expect(side.logs.filter((line) => line.includes("nicknamed"))).toEqual(Array(2).fill("Alice nicknamed worker in App"));
      expect(side.deps.notice.mock.calls).toEqual(Array(2).fill(["Alice nicknamed worker in App", "info"]));
    } finally { await closed(side); }
  });

  test("a collision the host's checks find is refused with its reason, and nothing is noticed", async () => {
    const side = await serve();
    const collision = 'Error: nickname "scout" is already used by agent other-1';
    side.deps.renameAgent.mockResolvedValueOnce({ ok: false, exitCode: 1, stdout: "", stderr: collision });
    try {
      await expect(side.ask({ action: "nickname", repo: "App", id: "worker", nickname: "scout" })).rejects.toThrow(new PeerErrorReply(collision));
      expect(side.deps.notice).not.toHaveBeenCalled();
      expect(side.logs).toContain(`peer link: lifecycle request from ${FROM} failed: ${collision}`);
    } finally { await closed(side); }
  });
});

describe("nuke", () => {
  test("runs the host's nukeAgent and replies with its teardown warnings, as a retire does", async () => {
    const side = await serve();
    side.deps.nukeAgent.mockResolvedValueOnce({ ok: true, exitCode: 0, stdout: "Nuked worker", stderr: "Could not remove the worktree" });
    try {
      expect(await side.ask({ action: "nuke", repo: "App", id: "worker" })).toEqual({ output: "Could not remove the worktree" });
      expect(side.deps.nukeAgent.mock.calls).toEqual([[expect.objectContaining({ id: "worker", repoPath: repo })]]);
      expect(side.logs).toContain("Alice nuked worker in App");
      expect(side.deps.notice.mock.calls).toEqual([["Alice nuked worker in App", "info"]]);
    } finally { await closed(side); }
  });

  test("a failed nuke is refused with its reason", async () => {
    const side = await serve();
    side.deps.nukeAgent.mockResolvedValueOnce({ ok: false, exitCode: 1, stdout: "", stderr: "Failed to kill tmux session" });
    try {
      await expect(side.ask({ action: "nuke", repo: "App", id: "worker" })).rejects.toThrow(new PeerErrorReply("Failed to kill tmux session"));
      expect(side.deps.notice).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });
});

describe("nickname, nuke and reassign: the op's refusals", () => {
  const mutations = (side: Awaited<ReturnType<typeof serve>>) =>
    side.deps.renameAgent.mock.calls.length + side.deps.nukeAgent.mock.calls.length + side.deps.reassignAgent.mock.calls.length;

  test("a malformed request is refused before the registry is read", async () => {
    const side = await serve();
    try {
      for (const [request, reason] of [
        [{ action: "nickname", repo: "App", id: "worker", nickname: 7 }, "Invalid nickname: a string or null is required"],
        [{ action: "reassign", repo: "App", id: "worker", manager: "/etc" }, "Invalid manager: an agent id or null is required"],
        [{ action: "nuke", repo: "App", id: "worker", manager: null }, "Manager applies only to reassign"],
        [{ action: "nuke", repo: "App", id: "worker", force: true }, "Force does not apply to nuke"],
      ] as const) {
        expect({ request, reply: await rawRequest(side.a, { op: "lifecycle", ...request }) }).toEqual({ request, reply: { op: "error", reason } });
      }
      expect(mutations(side)).toBe(0);
      expect(side.a.closeInfo()).toBeNull();
    } finally { await closed(side); }
  });

  test.each(NEW_ACTIONS)("$action: a wrong repo, an unknown agent and a coordinator are refused; nothing changes", async (request) => {
    const side = await serve();
    try {
      await expect(side.ask({ ...request, repo: "Other", id: "worker" })).rejects.toThrow(new PeerErrorReply("Repo is not uniquely registered on this machine"));
      await expect(side.ask({ ...request, repo: "App", id: "ghost" })).rejects.toThrow(new PeerErrorReply("Agent not found: ghost"));
      await expect(side.ask({ ...request, repo: "App", id: "coord" })).rejects.toThrow(new PeerErrorReply("Remote coordinators are read-only"));
      expect(mutations(side)).toBe(0);
      expect(side.deps.notice).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });

  test.each(NEW_ACTIONS)("$action: an unpaired caller is closed with code 1 before the receiver runs", async (request) => {
    const side = await serve({ paired: new Set() });
    await expect(side.ask({ ...request, repo: "App", id: "worker" })).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(mutations(side)).toBe(0);
    await side.done;
  });

  test.each(NEW_ACTIONS)("$action: a pairing removed after the request was accepted is refused right before the change", async (request) => {
    const side = await serve();
    // The receiver's first step: by then the connection's own checks have passed.
    side.deps.listRepos = async () => {
      side.paired.delete(ID_A);
      return [{ path: repo, name: "App" }];
    };
    try {
      await expect(side.ask({ ...request, repo: "App", id: "worker" })).rejects.toThrow(new PeerErrorReply("Machine is no longer paired"));
      expect(mutations(side)).toBe(0);
    } finally { await closed(side); }
  });

  test.each(NEW_ACTIONS)("$action: a link dropped after FIN leaves the outcome unknown", async (request) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const result = requestLifecycle(link.a, { ...request, repo: "App", id: "worker" }, "Laptop B", clock.setTimer);
    const stream = await link.b.acceptBi();
    expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "lifecycle", ...request, repo: "App", id: "worker" });
    link.b.close(0, "receiver stopped");
    await expect(result).rejects.toThrow("outcome unknown — check Laptop B");
  });

  test.each(NEW_ACTIONS)("$action waits 30 s and reports the machine to check", async (request) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const pending = requestLifecycle(link.a, { ...request, repo: "App", id: "worker" }, "Laptop", clock.setTimer)
      .catch((err: Error) => err.message).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(4096);
    await Bun.sleep(0);
    clock.advance(29_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await pending).toBe("outcome unknown — check Laptop");
  });
});
