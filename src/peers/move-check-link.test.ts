import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { irohAddonLoaderCtx } from "./iroh";
import { waitFor } from "../test-utils";
import { MOVE_CHECK_HOST_DEADLINE_MS, MOVE_CHECK_TIMEOUT_MS, type MoveCheckReply, type MoveCheckRequest } from "./move-check";
import { PEER_CLOSE, PeerErrorReply, PeerProtocolError, requestMoveCheck, serveTrustedConnection } from "./peer-link";
import { PeerService } from "./service";
import { createFakeClock, createMemoryLink } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const BASE = "0123456789abcdef0123456789abcdef01234567";
const FACTS = { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE, history: [] };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("a move-check test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

/** B answers move checks with `moveCheck`; `paired(n)` decides the n-th pairing check. */
function serve(moveCheck?: (request: MoveCheckRequest, signal: AbortSignal) => Promise<MoveCheckReply>, paired: (check: number) => boolean = () => true) {
  const link = createMemoryLink(ID_A, ID_B);
  const clock = createFakeClock();
  const logs: string[] = [];
  let checks = 0;
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    peerName: async () => paired(++checks) ? "Alice" : null,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    moveCheck,
    log: line => logs.push(line),
  });
  return { link, clock, logs, done, checks: () => checks };
}

describe("move-check over the trusted link", () => {
  test("each half reaches the receiver parsed, and its reply comes back cleaned", async () => {
    const seen: MoveCheckRequest[] = [];
    const side = serve(async request => {
      seen.push(request);
      return request.role === "source"
        ? { problems: ["one\nproblem"], warnings: [], agent: FACTS }
        : { problems: [], warnings: ["Nickname builder is used by other"], shared: BASE };
    });
    try {
      expect(await requestMoveCheck(side.link.a, { role: "source", repo: "app", id: "worker-1" }, "laptop-b", side.clock.setTimer))
        .toEqual({ problems: ["one problem"], warnings: [], agent: FACTS });
      expect(await requestMoveCheck(side.link.a, { role: "target", agent: FACTS }, "laptop-b", side.clock.setTimer))
        .toEqual({ problems: [], warnings: ["Nickname builder is used by other"], shared: BASE });
      expect(seen).toEqual([{ role: "source", repo: "app", id: "worker-1" }, { role: "target", agent: FACTS }]);
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
    }
  });

  test("a receiver that cannot check, or a malformed request, gets an error reply and a log line", async () => {
    const side = serve(async () => { throw new Error("Agent not found: worker-1"); });
    const bare = serve();
    try {
      await expect(requestMoveCheck(side.link.a, { role: "source", repo: "app", id: "worker-1" }, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-1"));
      expect(side.logs).toContain(`peer link: move-check from ${ID_A.slice(0, 10)} failed: Agent not found: worker-1`);
      await expect(requestMoveCheck(bare.link.a, { role: "target", agent: FACTS }, "laptop-b", bare.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Move checks are unavailable"));
      await expect(requestMoveCheck(side.link.a, { role: "source", repo: "app", id: "../x" } as MoveCheckRequest, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Invalid agent id"));
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      bare.link.a.close(PEER_CLOSE.done, "done");
      await Promise.all([side.done, bare.done]);
    }
  });

  test("the receiver answers at its own deadline, before the dialer's, even while its half is stuck", async () => {
    let aborted: unknown;
    let started = false;
    // A half stuck in a file read that does not heed its signal.
    const side = serve((_request, signal) => new Promise(() => {
      started = true;
      signal.addEventListener("abort", () => { aborted = signal.reason; }, { once: true });
    }));
    try {
      const result = requestMoveCheck(side.link.a, { role: "target", agent: FACTS }, "laptop-b", side.clock.setTimer).catch((err: Error) => err);
      // The receiver arms its deadline right before it starts its half.
      await waitFor(() => started, { message: "the receiver's half started" });
      side.clock.advance(MOVE_CHECK_HOST_DEADLINE_MS);
      expect(await result).toEqual(new PeerErrorReply("Move check took longer than 20 s"));
      expect(aborted).toEqual(new Error("Move check took longer than 20 s"));
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
    }
  });

  test("Ctrl-C while the receiver is still checking leaves the shared connection open", async () => {
    const release = Promise.withResolvers<MoveCheckReply>();
    let started = false;
    const side = serve(async () => { started = true; return release.promise; });
    try {
      const controller = new AbortController();
      const result = requestMoveCheck(side.link.a, { role: "target", agent: FACTS }, "laptop-b", side.clock.setTimer, { signal: controller.signal })
        .catch((err: Error) => err);
      await waitFor(() => started, { message: "the receiver's half started" });
      controller.abort(new Error("Move check cancelled"));
      expect(await result).toBeInstanceOf(Error);
      // Past the stream teardown's grace: the connection is not closed for it.
      side.clock.advance(1_000);
      await Bun.sleep(0);
      expect(side.link.a.closeInfo()).toBeNull();
      release.resolve({ problems: [], warnings: [], shared: null });
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
    }
  });

  test("a requester that is gone before FIN leaves the shared connection open while the teardown stalls", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let checks = 0;
    // The third check is the one right before FIN: the CLI has exited by then.
    const verifyClient = () => { if (++checks === 3) throw new Error("Cannot verify the peer-outbox client"); };
    let settled = false;
    const result = requestMoveCheck(link.a, { role: "target", agent: FACTS }, "laptop-b", clock.setTimer, { verifyClient })
      .catch((err: Error) => err).finally(() => { settled = true; });
    // The far end takes the stream and holds it: the dialer's teardown cannot finish.
    const far = await link.b.acceptBi();
    await Bun.sleep(0);
    clock.advance(749); await Bun.sleep(0);
    clock.advance(1_000); await Bun.sleep(0);
    expect(link.a.closeInfo()).toBeNull();
    expect(link.b.closeInfo()).toBeNull();
    expect(settled).toBe(true);
    expect(await result).toEqual(new Error("Cannot verify the peer-outbox client"));
    void far;
    link.a.close(PEER_CLOSE.done, "done");
  });

  test("an unpaired caller is refused before the check runs", async () => {
    const moveCheck = mock(async () => ({ problems: [], warnings: [], shared: null }));
    const side = serve(moveCheck, () => false);
    await expect(requestMoveCheck(side.link.a, { role: "target", agent: FACTS }, "laptop-b", side.clock.setTimer)).rejects.toThrow();
    expect(side.link.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(moveCheck).not.toHaveBeenCalled();
    await side.done;
  });

  test("a pairing removed during the check closes the connection and sends no reply", async () => {
    let checks = 0;
    const side = serve(async () => { checks = side.checks(); return { problems: [], warnings: [], shared: null }; }, check => checks === 0 || check <= checks);
    await expect(requestMoveCheck(side.link.a, { role: "target", agent: FACTS }, "laptop-b", side.clock.setTimer)).rejects.toThrow();
    expect(side.link.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    await side.done;
  });
});

describe("PeerService.runMoveCheck", () => {
  test("an endpoint that stops during the pairing lookup is reported as stopped, not as a lost peer", async () => {
    const endpoint = new AbortController();
    const lookup = Promise.withResolvers<string>();
    const service = { peerName: () => lookup.promise, poller: { connectedConnection: () => undefined } };
    const pending = PeerService.prototype.runMoveCheck.call(service as unknown as PeerService, ID_B, { role: "source", repo: "app", id: "worker-1" },
      { signal: endpoint.signal }).catch((err: Error) => err);
    endpoint.abort(new Error("Endpoint stopped"));
    lookup.resolve("laptop-b");
    expect(await pending).toEqual(new Error("Endpoint stopped"));
  });
});

describe("requestMoveCheck against other answers", () => {
  /** A far end that reads the request and answers `reply`, or never answers when it is undefined. */
  async function against(reply: unknown, request: MoveCheckRequest = { role: "target", agent: FACTS }) {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const result = requestMoveCheck(link.a, request, "laptop-b", clock.setTimer).catch((err: Error) => err).finally(() => { settled = true; });
    const stream = await link.b.acceptBi();
    const sent = JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)));
    if (reply === undefined) {
      await Bun.sleep(0);
      clock.advance(MOVE_CHECK_TIMEOUT_MS - 1);
      await Bun.sleep(0);
      expect(settled).toBe(false);
      clock.advance(1);
      await Bun.sleep(0);
      // The stream's teardown grace.
      clock.advance(750);
    } else {
      await stream.writeAll(encode(reply));
      await stream.finish();
    }
    const outcome = await result;
    const closed = link.a.closeInfo();
    link.a.close(PEER_CLOSE.done, "done");
    return { sent, outcome, closed };
  }

  test("the request carries the op and the role's fields", async () => {
    const { sent } = await against({ op: "move-check", problems: [], warnings: [] });
    expect(sent).toEqual({ role: "target", agent: FACTS, op: "move-check" });
  });

  test("a machine whose ib has no move checks is named as such", async () => {
    const { outcome } = await against({ op: "error", reason: 'unknown op "move-check"' });
    expect(outcome).toEqual(new PeerErrorReply("laptop-b runs an ib without move checks; update ib there"));
  });

  test("a reply that does not name the op is malformed", async () => {
    const { outcome } = await against({ problems: [], warnings: [] });
    expect(outcome).toEqual(new PeerProtocolError("Malformed move-check reply"));
  });

  test("a reply without the agent for a source check is malformed", async () => {
    const { outcome } = await against({ op: "move-check", problems: [], warnings: [] }, { role: "source", repo: "app", id: "worker-1" });
    expect(outcome).toEqual(new PeerProtocolError("Malformed move-check reply"));
  });

  test("no answer within the deadline is a failure naming the machine", async () => {
    const { outcome, closed } = await against(undefined);
    expect(outcome).toHaveProperty("message", "Move check on laptop-b timed out");
    // The stream is left to settle; the connection's other streams keep going.
    expect(closed).toBeNull();
  });
});
