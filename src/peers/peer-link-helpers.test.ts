/**
 * The peer protocol's shared helpers (plan Phase 7,
 * docs/plans/local-remote-agent-sharing-plan.md): the dialer's reply decoder,
 * the unknown-outcome wrapper for changes, and the responder's op table.
 * Behavior through them is pinned in peer-link.test.ts; these tests pin each
 * helper's own rules.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { irohAddonLoaderCtx } from "./iroh";
import type { PairConnection } from "./pairing";
import {
  NOT_SUCCESS,
  PEER_CLOSE,
  PEER_MAX_REQUEST_BYTES,
  PeerErrorReply,
  PeerProtocolError,
  decodeReply,
  requestAcknowledge,
  requestAgentPrompt,
  requestLifecycle,
  requestNewAgent,
  requestPane,
  requestPermissions,
  requestSend,
  type ReplyRules,
} from "./peer-link";
import { createFakeClock, createMemoryLink, type FakeClock, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const SEND_ID = "0b6f8a52-6f4e-4f7a-9d3c-2f1e5a7b9c01";

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("a peer-link test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

/** What `run` threw. */
function thrown(run: () => unknown): unknown {
  try { run(); } catch (err) { return err; }
  throw new Error("did not throw");
}

/** A link whose far end reads one request and answers it with `reply`, as written. */
function answeringOnce(reply: unknown): MemoryConnection {
  const link = createMemoryLink(ID_A, ID_B);
  void (async () => {
    const stream = await link.b.acceptBi();
    await stream.readToEnd(PEER_MAX_REQUEST_BYTES);
    await stream.writeAll(encode(reply));
    await stream.finish();
  })();
  return link.a;
}

// 317 characters on two lines, so each op's cleaning of peer text shows.
const DETAIL = `first\nsecond ${"y".repeat(300)} end`;
/** `cleanRemoteText(DETAIL)`: one line of at most 80 characters. */
const SHORT = `first second ${"y".repeat(66)}…`;
/** `sendDiagnostic(DETAIL)`: one line, its head and its 200-character tail. */
const DIAGNOSTIC = `first second ${"y".repeat(86)}…${"y".repeat(196)} end`;

describe("decodeReply", () => {
  const rules: ReplyRules<string> = {
    success: reply => reply.ok === true && typeof reply.value === "string" ? reply.value : NOT_SUCCESS,
    refusal: reason => `refused: ${reason}`,
    malformed: "malformed test reply",
  };

  test("a success is the op's result, and an error reply a PeerErrorReply with the op's own text", () => {
    expect(decodeReply(encode({ ok: true, value: "v" }), rules)).toBe("v");
    const refused = thrown(() => decodeReply(encode({ op: "error", reason: "no" }), rules));
    expect(refused).toBeInstanceOf(PeerErrorReply);
    expect(refused).toHaveProperty("message", "refused: no");
  });

  test("the op's refusal sees the whole reply (lifecycle's rehire candidates)", () => {
    const seen: unknown[] = [];
    const reply = { op: "error", reason: "no", candidates: [{ repo: "app", id: "w1" }] };
    expect(thrown(() => decodeReply(encode(reply), { ...rules, refusal: (reason, whole) => { seen.push(whole); return reason; } })))
      .toHaveProperty("message", "no");
    expect(seen).toEqual([reply]);
  });

  test.each([{}, { ok: true }, { ok: "true", value: "v" }, { op: "error" }, { op: "error", reason: 7 }, { op: "reply", value: "v" }])(
    "anything else, such as %j, is a PeerProtocolError with the op's malformed text", reply => {
      const err = thrown(() => decodeReply(encode(reply), rules));
      expect(err).toBeInstanceOf(PeerProtocolError);
      expect(err).toHaveProperty("message", "malformed test reply");
    });

  test.each([
    ["not UTF-8", Uint8Array.of(0xff), "reply is not UTF-8"],
    ["not JSON", encode("nope"), "reply is not JSON"],
    ["an array", encode([1]), "reply is not a JSON object"],
    ["null", encode("null"), "reply is not a JSON object"],
  ] as const)("bytes that are %s fail as a PeerProtocolError", (_name, bytes, message) => {
    const err = thrown(() => decodeReply(bytes, rules));
    expect(err).toBeInstanceOf(PeerProtocolError);
    expect(err).toHaveProperty("message", message);
  });

  test("an error reply is read before a success, unless the op reads its success first", () => {
    const both = encode({ ok: true, value: "v", op: "error", reason: "no" });
    expect(thrown(() => decodeReply(both, rules))).toBeInstanceOf(PeerErrorReply);
    expect(decodeReply(both, { ...rules, successFirst: true })).toBe("v");
    // Reading the success first still refuses an error reply that is no success.
    expect(thrown(() => decodeReply(encode({ op: "error", reason: "no" }), { ...rules, successFirst: true }))).toHaveProperty("message", "refused: no");
  });
});

describe("each request reads its reply with its own rules", () => {
  const requests = {
    "agent-pane": (conn: PairConnection) => requestPane(conn, { op: "agent-pane", repo: "app", id: "worker" }, 200),
    "coordinator-pane": (conn: PairConnection) => requestPane(conn, { op: "coordinator-pane" }, 200),
    "agent-prompt": (conn: PairConnection) => requestAgentPrompt(conn, "app", "worker"),
    lifecycle: (conn: PairConnection) => requestLifecycle(conn, { action: "retire", repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    acknowledge: (conn: PairConnection) => requestAcknowledge(conn, "app", "q-1", createFakeClock().setTimer),
    "permissions read": (conn: PairConnection) => requestPermissions(conn, { repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    "new-agent": (conn: PairConnection) => requestNewAgent(conn, { repo: "app", type: "worker", prompt: "hi" }, createFakeClock().setTimer),
    send: (conn: PairConnection) => requestSend(conn, {
      op: "send", id: SEND_ID, from: { kind: "user" }, target: { kind: "system" }, files: [], message: "hi",
    }, createFakeClock().setTimer),
  };
  type Request = keyof typeof requests;

  test.each([
    ["agent-pane", SHORT],
    ["coordinator-pane", SHORT],
    ["agent-prompt", SHORT],
    ["acknowledge", SHORT],
    ["new-agent", SHORT],
    ["permissions read", DIAGNOSTIC],
    ["send", DIAGNOSTIC],
    ["lifecycle", DETAIL], // lifecycleText keeps the lines
  ] as const)("%s cleans an error reply's reason its own way", async (request: Request, message) => {
    const err = await requests[request](answeringOnce({ op: "error", reason: DETAIL })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerErrorReply);
    expect(err).toHaveProperty("message", message);
  });

  test.each([
    ["agent-pane", "malformed agent-pane reply"],
    ["coordinator-pane", "malformed coordinator-pane reply"],
    ["agent-prompt", "malformed agent-prompt reply"],
    ["acknowledge", "malformed acknowledge reply"],
    ["new-agent", "malformed new-agent reply"],
    ["permissions read", "Malformed permissions reply"],
  ] as const)("%s refuses any other reply with its own malformed text", async (request: Request, message) => {
    const err = await requests[request](answeringOnce({ op: "other" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerProtocolError);
    expect(err).toHaveProperty("message", message);
  });

  test.each([
    ["lifecycle", "outcome unknown — check Laptop B", "Malformed lifecycle reply"],
    ["send", "outcome unknown — check the agent", "Malformed send acknowledgement"],
  ] as const)("a malformed %s reply after FIN is the unknown outcome, its malformed text the cause", async (request: Request, message, cause) => {
    const err = await requests[request](answeringOnce({ op: "other" })).catch((e: unknown) => e);
    expect(err).toHaveProperty("message", message);
    expect((err as Error).cause).toBeInstanceOf(PeerProtocolError);
    expect((err as Error).cause).toHaveProperty("message", cause);
  });

  // A reply that is both a success and an error reply: lifecycle, permissions
  // and the pane read the error first; acknowledge, new-agent and send read
  // the success first.
  test.each([
    ["lifecycle", null],
    ["permissions read", null],
    ["agent-pane", null],
    ["acknowledge", { result: undefined }],
    ["new-agent", { result: "worker-1" }],
    ["send", { result: SEND_ID }],
  ] as const)("%s keeps its order on a reply that is both a success and an error", async (request: Request, success) => {
    const both = { ok: true, op: "error", reason: "no", output: "done", canSpawnChildren: true, id: request === "send" ? SEND_ID : "worker-1" };
    const result = requests[request](answeringOnce(both));
    if (success) expect(await result).toEqual(success.result);
    else await expect(result).rejects.toThrow(new PeerErrorReply("no"));
  });
});

describe("the unknown-outcome wrapper of a change", () => {
  const changes = [
    ["a retire", 30_000, (conn: PairConnection, clock: FakeClock) =>
      requestLifecycle(conn, { action: "retire", repo: "app", id: "worker" }, "Laptop B", clock.setTimer)],
    ["a merge", 120_000, (conn: PairConnection, clock: FakeClock) =>
      requestLifecycle(conn, { action: "merge", repo: "app", id: "worker" }, "Laptop B", clock.setTimer)],
    ["a permissions change", 30_000, (conn: PairConnection, clock: FakeClock) =>
      requestPermissions(conn, { repo: "app", id: "worker", canSpawnChildren: true }, "Laptop B", clock.setTimer)],
  ] as const;

  test.each(changes)("%s that gets no reply within its %i ms reports the machine to check", async (_name, ms, request) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const result = request(link.a, clock).catch((err: Error) => err).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(PEER_MAX_REQUEST_BYTES);
    await Bun.sleep(0);
    clock.advance(ms - 1);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750); // the stalled teardown's grace
    expect(await result).toHaveProperty("message", "outcome unknown — check Laptop B");
  });

  test.each(changes)("%s whose reply is lost after FIN reports the machine to check, the loss as its cause", async (_name, _ms, request) => {
    const link = createMemoryLink(ID_A, ID_B);
    const result = request(link.a, createFakeClock()).catch((err: Error) => err);
    await (await link.b.acceptBi()).readToEnd(PEER_MAX_REQUEST_BYTES);
    link.b.close(PEER_CLOSE.done, "receiver stopped");
    const err = await result;
    expect(err).toHaveProperty("message", "outcome unknown — check Laptop B");
    expect((err as Error).cause).toHaveProperty("message", "connection lost");
  });

  test.each(changes)("%s refused by the other side is that refusal, not an unknown outcome", async (_name, _ms, request) => {
    await expect(request(answeringOnce({ op: "error", reason: "Agent not found" }), createFakeClock()))
      .rejects.toThrow(new PeerErrorReply("Agent not found"));
  });

  test("a merge whose stream does not open within the 60 s IO deadline reports the machine to check, before its 2-minute deadline", async () => {
    const closes: Array<[number, string]> = [];
    const conn = {
      remoteId: ID_B,
      openBi: () => new Promise<never>(() => {}),
      closeInfo: () => null,
      close: (code: number, reason: string) => { closes.push([code, reason]); },
    } as unknown as PairConnection;
    const clock = createFakeClock();
    let settled = false;
    const result = requestLifecycle(conn, { action: "merge", repo: "app", id: "worker" }, "Laptop B", clock.setTimer)
      .catch((err: Error) => err).finally(() => { settled = true; });
    expect(clock.pending()).toBe(2); // the merge's 2-minute deadline and the open's IO deadline
    await Bun.sleep(0);
    clock.advance(59_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750); // the pending open's teardown grace
    const err = await result;
    expect(err).toHaveProperty("message", "outcome unknown — check Laptop B");
    expect((err as Error).cause).toBeUndefined();
    expect(closes).toEqual([[PEER_CLOSE.error, "send reset stalled"]]);
  });

  test("a permissions read changes nothing: its timeout keeps its own text", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const result = requestPermissions(link.a, { repo: "app", id: "worker" }, "Laptop B", clock.setTimer).catch((err: Error) => err);
    await (await link.b.acceptBi()).readToEnd(PEER_MAX_REQUEST_BYTES);
    await Bun.sleep(0);
    clock.advance(30_000);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await result).toHaveProperty("message", "Permission request timed out");
  });
});
