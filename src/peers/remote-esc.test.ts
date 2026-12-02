/**
 * `{"op":"agent-esc"}` (SPEC §20.4 "Remote Esc") over the in-memory link: the
 * real responder and the real receiver (acceptRemoteEsc) on a registered repo
 * in a temp directory, with only `tmux send-keys` scripted.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsDir } from "../runtime-names";
import { makeAgent } from "../test-utils";
import { REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { PEER_CLOSE, PEER_MAX_REPLY_BYTES, PeerErrorReply, PeerProtocolError, requestAgentEsc, serveTrustedConnection } from "./peer-link";
import { acceptRemoteEsc, parseEscRequest, type RemoteEscDeps } from "./remote-esc";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const FROM = ID_A.slice(0, 10);

let repo: string;

async function writeAgent(id: string, meta: Record<string, unknown> = {}) {
  await Bun.write(join(agentsDir(repo), id, "meta.json"), JSON.stringify({ ...makeAgent({ id }).meta, ...meta }));
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "ib-remote-esc-"));
  await writeAgent("worker");
  await writeAgent("coord", { agentType: REPO_COORDINATOR_TYPE });
  await writeAgent("sysco", { agentType: SYSTEM_COORDINATOR_TYPE });
  await writeAgent("idle", { tmux_session: "" });
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

/**
 * B serves the trusted ALPN with the real receiver on its end of a memory
 * link. `repos` is what B has registered; `paired` is B's peers.json, read
 * on every pairing check.
 */
function serve(options: { repos?: () => { name: string; path: string }[]; paired?: Set<string>; esc?: boolean } = {}) {
  const link = createMemoryLink(ID_A, ID_B);
  const paired = options.paired ?? new Set([ID_A]);
  const clock = createFakeClock();
  const logs: string[] = [];
  const coordinatorEsc = mock(async () => true);
  const deps = {
    listRepos: mock(async () => (options.repos ?? (() => [{ name: "App", path: repo }]))()),
    sendTmuxEscape: mock<RemoteEscDeps["sendTmuxEscape"]>(async () => true),
    prepareCoordinatorEscape: mock(async () => coordinatorEsc),
    notice: mock((_message: string) => {}),
  } satisfies RemoteEscDeps;
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    peerName: async (id) => paired.has(id) ? "Alice" : null,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    ...options.esc !== false && { sendAgentEsc: (request, readPeerName) => acceptRemoteEsc(request, readPeerName, deps, line => logs.push(line)) },
    log: (line) => logs.push(line),
  });
  const esc = (repoName: string, id: string) => requestAgentEsc(link.a, { repo: repoName, id }, clock.setTimer);
  return { a: link.a, clock, logs, deps, paired, done, esc, coordinatorEsc };
}

async function rawRequest(conn: MemoryConnection, request: unknown): Promise<unknown> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
  return JSON.parse(new TextDecoder().decode(await stream.readToEnd(PEER_MAX_REPLY_BYTES)));
}

async function closed(side: ReturnType<typeof serve>) {
  side.a.close(PEER_CLOSE.done, "done");
  await side.done;
}

describe("agent-esc", () => {
  test("the peer's @system target sends Escape to its coordinator session without a repository", async () => {
    const side = serve({ repos: () => [] });
    try {
      await requestAgentEsc(side.a, { id: "@system" }, side.clock.setTimer);
      expect(side.deps.listRepos).not.toHaveBeenCalled();
      expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
      expect(side.coordinatorEsc).toHaveBeenCalledTimes(1);
      expect(side.logs).toContain("Alice sent Esc to @system");
      expect(side.deps.notice.mock.calls).toEqual([["Alice sent Esc to @system"]]);
    } finally { await closed(side); }
  });

  test("sends Escape to the agent's session in the repo matched ignoring case, then logs and notices it", async () => {
    const side = serve();
    try {
      await side.esc("app", "worker");
      expect(side.deps.sendTmuxEscape.mock.calls).toEqual([["tmux-worker"]]);
      expect(side.logs).toContain("Alice sent Esc to worker in App");
      expect(side.deps.notice.mock.calls).toEqual([["Alice sent Esc to worker in App"]]);
      // A repo coordinator is an agent of its repo, as its local [Send Esc] is.
      await side.esc("App", "coord");
      expect(side.deps.sendTmuxEscape.mock.calls.at(-1)).toEqual(["tmux-coord"]);
      expect(side.a.closeInfo()).toBeNull();
    } finally { await closed(side); }
  });

  test("puts exactly the op, the repo and the agent id on the wire", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const pending = requestAgentEsc(link.a, { repo: "App", id: "worker" }, clock.setTimer);
    const stream = await link.b.acceptBi();
    expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "agent-esc", repo: "App", id: "worker" });
    await stream.writeAll(new TextEncoder().encode(JSON.stringify({ ok: true })));
    await stream.finish();
    await pending;
    link.a.close(0, "done");
  });

  test("a request with a missing, mistyped or unsafe field is refused before anything is read", async () => {
    const side = serve();
    try {
      const refusals = [
        [{ id: "worker" }, "Invalid repo registry name"],
        [{ repo: 7, id: "worker" }, "Invalid repo registry name"],
        [{ repo: "", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "a/b", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "..", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "~app", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "App\u0007", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "A​pp", id: "worker" }, "Invalid repo registry name"],
        [{ repo: "App" }, "Invalid agent id"],
        [{ repo: "App", id: 7 }, "Invalid agent id"],
        [{ repo: "App", id: "" }, "Invalid agent id"],
        [{ repo: "App", id: "../worker" }, "Invalid agent id"],
        [{ repo: "App", id: "/tmp/worker" }, "Invalid agent id"],
        [{ repo: "App", id: "worker\u001b[2J" }, "Invalid agent id"],
        [{ repo: "App", id: "@system" }, "Invalid agent id"],
      ] as const;
      for (const [request, reason] of refusals) {
        expect({ request, reply: await rawRequest(side.a, { op: "agent-esc", ...request }) }).toEqual({ request, reply: { op: "error", reason } });
      }
      expect(side.deps.listRepos).not.toHaveBeenCalled();
      expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
      expect(side.logs).toContain(`peer link: agent-esc from ${FROM} failed: Invalid agent id`);
      expect(side.a.closeInfo()).toBeNull();
    } finally { await closed(side); }
  });

  test("a repo that is not registered, or registered twice ignoring case, is refused", async () => {
    for (const repos of [() => [{ name: "Other", path: "/repos/other" }], () => [{ name: "App", path: repo }, { name: "APP", path: repo }]]) {
      const side = serve({ repos });
      try {
        await expect(side.esc("app", "worker")).rejects.toThrow(new PeerErrorReply("Repo is not uniquely registered on this machine"));
        expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
        expect(side.logs).toContain(`peer link: agent-esc from ${FROM} failed: Repo is not uniquely registered on this machine`);
      } finally { await closed(side); }
    }
  });

  test("an unknown agent and the system coordinator are not found; nothing is sent", async () => {
    const side = serve();
    try {
      await expect(side.esc("App", "ghost")).rejects.toThrow(new PeerErrorReply("Agent not found: ghost"));
      await expect(side.esc("App", "sysco")).rejects.toThrow(new PeerErrorReply("Agent not found: sysco"));
      // An agent id is matched exactly, never as a prefix or a nickname.
      await expect(side.esc("App", "work")).rejects.toThrow(new PeerErrorReply("Agent not found: work"));
      expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
      expect(side.deps.notice).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });

  test("an agent without a session, and a failed send-keys, are refused with their reason", async () => {
    const side = serve();
    try {
      await expect(side.esc("App", "idle")).rejects.toThrow(new PeerErrorReply("No active tmux session"));
      expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
      side.deps.sendTmuxEscape.mockResolvedValueOnce(false);
      await expect(side.esc("App", "worker")).rejects.toThrow(new PeerErrorReply("tmux send-keys failed"));
      expect(side.logs).toContain(`peer link: agent-esc from ${FROM} failed: tmux send-keys failed`);
      expect(side.logs).not.toContain("Alice sent Esc to worker in App");
      expect(side.deps.notice).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });

  test("an unpaired caller is closed with code 1 before the receiver runs", async () => {
    const side = serve({ paired: new Set() });
    await expect(side.esc("App", "worker")).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(side.deps.listRepos).not.toHaveBeenCalled();
    expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
    await side.done;
  });

  test("a pairing removed after the request was accepted is refused right before Escape is sent", async () => {
    const side = serve();
    // The receiver's first step: by then the connection's own checks have passed.
    side.deps.listRepos.mockImplementationOnce(async () => {
      side.paired.delete(ID_A);
      return [{ name: "App", path: repo }];
    });
    try {
      await expect(side.esc("App", "worker")).rejects.toThrow(new PeerErrorReply("Machine is no longer paired"));
      expect(side.deps.sendTmuxEscape).not.toHaveBeenCalled();
      expect(side.deps.notice).not.toHaveBeenCalled();
    } finally { await closed(side); }
  });

  test("a responder without the provider refuses", async () => {
    const side = serve({ esc: false });
    try {
      await expect(side.esc("App", "worker")).rejects.toThrow(new PeerErrorReply("Remote Esc is unavailable"));
    } finally { await closed(side); }
  });

  test.each([{ ok: false }, {}, { ok: "true" }, { op: "error" }, { op: "error", reason: 7 }, [], "ok"])(
    "a malformed reply %j fails as a protocol error", async (reply) => {
      const link = createMemoryLink(ID_A, ID_B);
      const clock = createFakeClock();
      const pending = requestAgentEsc(link.a, { repo: "App", id: "worker" }, clock.setTimer).catch((err: Error) => err);
      const stream = await link.b.acceptBi();
      await stream.readToEnd(4096);
      await stream.writeAll(new TextEncoder().encode(JSON.stringify(reply)));
      await stream.finish();
      const error = await pending;
      expect(error).toBeInstanceOf(PeerProtocolError);
      // A JSON object that is neither the success nor an error reply has the op's own text.
      if (typeof reply === "object" && !Array.isArray(reply)) expect(error).toHaveProperty("message", "malformed agent-esc reply");
      link.a.close(0, "done");
    });

  test("a request without a reply times out at 15 s", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const pending = requestAgentEsc(link.a, { repo: "App", id: "worker" }, clock.setTimer).catch((err: Error) => err.message).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(4096);
    await Bun.sleep(0);
    clock.advance(14_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await pending).toBe("Esc request timed out");
    link.a.close(0, "done");
  });

  test("a request over the request limit is refused before it is written", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    await expect(requestAgentEsc(link.a, { repo: "x".repeat(5000), id: "worker" }, clock.setTimer)).rejects.toThrow("Esc request exceeds the request limit");
    expect(link.a.closeInfo()).toBeNull();
    link.a.close(0, "done");
  });
});

describe("parseEscRequest", () => {
  test("keeps the repo and the id and ignores any other field", () => {
    expect(parseEscRequest({ repo: "App", id: "worker", lines: 200, path: "/etc" })).toEqual({ repo: "App", id: "worker" });
  });
});
