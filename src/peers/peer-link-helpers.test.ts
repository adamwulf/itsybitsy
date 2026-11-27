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
import { AmbiguousRemoteRehire } from "./remote-lifecycle";
import {
  NOT_SUCCESS,
  PEER_CLOSE,
  PEER_MAX_REPLY_BYTES,
  PEER_MAX_REQUEST_BYTES,
  PeerErrorReply,
  PeerProtocolError,
  decodeReply,
  requestAcknowledge,
  requestAgentDenials,
  requestAgentDiffText,
  requestAgentEsc,
  requestAgentLog,
  requestAgentPrompt,
  requestAgentStatus,
  requestLifecycle,
  requestNewAgent,
  requestPane,
  requestPermissions,
  requestSend,
  serveTrustedConnection,
  type PeerResponderDeps,
  type ReplyRules,
} from "./peer-link";
import { createFakeClock, createMemoryLink, type FakeClock, type MemoryConnection } from "./test-pair-transport";
import { waitFor } from "../test-utils";
import { MAX_PEER_DENIALS } from "./agent-reads";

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
/** `singleLine(DETAIL)`: the lifecycle text as its log line shows it. */
const FLAT = `first second ${"y".repeat(300)} end`;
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
    "agent-diff-text": (conn: PairConnection) => requestAgentDiffText(conn, "app", "worker"),
    "agent-status": (conn: PairConnection) => requestAgentStatus(conn, "app", "worker"),
    "agent-log": (conn: PairConnection) => requestAgentLog(conn, "app", "worker", "agent-log", null),
    "agent-denials": (conn: PairConnection) => requestAgentDenials(conn, "app", "worker"),
    lifecycle: (conn: PairConnection) => requestLifecycle(conn, { action: "retire", repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    acknowledge: (conn: PairConnection) => requestAcknowledge(conn, "app", "q-1", createFakeClock().setTimer),
    "permissions read": (conn: PairConnection) => requestPermissions(conn, { repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    "agent-esc": (conn: PairConnection) => requestAgentEsc(conn, "app", "worker", createFakeClock().setTimer),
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
    ["agent-diff-text", SHORT],
    ["agent-status", SHORT],
    ["agent-log", SHORT],
    ["agent-denials", SHORT],
    ["acknowledge", SHORT],
    ["agent-esc", SHORT],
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
    ["agent-diff-text", "malformed agent-diff-text reply"],
    ["agent-status", "malformed agent-status reply"],
    ["agent-log", "malformed agent-log reply"],
    ["agent-denials", "malformed agent-denials reply"],
    ["acknowledge", "malformed acknowledge reply"],
    ["agent-esc", "malformed agent-esc reply"],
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

  // A reply that is both a success and an error reply: lifecycle, permissions,
  // agent-esc and the pane read the error first; acknowledge, new-agent and send read
  // the success first.
  test.each([
    ["lifecycle", null],
    ["permissions read", null],
    ["agent-pane", null],
    ["agent-esc", null],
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

describe("the right-pane reads' typed replies", () => {
  const WINDOW = { rows: 10, scrollOffset: 0, bufferRows: 20 };
  const window = { lines: ["a"], fileSize: 1, atTop: true, isPlaceholder: false, fileState: null };
  const entry = { timestamp: "2026-11-27 09:00:00", epoch: 1_795_000_000, line: "[2026-11-27 09:00:00] denied" };
  const reads = {
    "agent-diff-text": (conn: PairConnection) => requestAgentDiffText(conn, "app", "worker"),
    "agent-status": (conn: PairConnection) => requestAgentStatus(conn, "app", "worker"),
    "a size-only agent-log": (conn: PairConnection) => requestAgentLog(conn, "app", "worker", "agent-log", null),
    "an agent-log window": (conn: PairConnection) => requestAgentLog(conn, "app", "worker", "agent-log", WINDOW),
    "agent-denials": (conn: PairConnection) => requestAgentDenials(conn, "app", "worker"),
  };
  type Read = keyof typeof reads;
  const malformed = (read: Read) => `malformed ${read.replace(/^(a size-only|an) /, "").replace(/ window$/, "")} reply`;

  test.each([
    ["agent-diff-text", { op: "agent-diff-text" }],
    ["agent-diff-text", { op: "agent-diff-text", text: 7 }],
    ["agent-diff-text", { op: "agent-status", text: "the other op" }],
    ["agent-status", { op: "agent-status", text: null }],
    ["agent-status", { op: "agent-diff-text", text: "the other op" }],
    ["a size-only agent-log", { op: "agent-log", window: null }],
    ["a size-only agent-log", { op: "agent-log", size: -1, window: null }],
    ["a size-only agent-log", { op: "agent-log", size: 1.5, window: null }],
    ["a size-only agent-log", { op: "agent-log", size: "8", window: null }],
    ["a size-only agent-log", { op: "agent-log", size: 8 }],
    ["a size-only agent-log", { op: "agent-log", size: 8, window }],
    ["an agent-log window", { op: "agent-log", size: 1, window: null }],
    ["an agent-log window", { op: "agent-log", size: 1, window: [] }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, lines: "a" } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, lines: ["a", 2] } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, fileSize: -1 } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, atTop: "true" } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, isPlaceholder: undefined } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, fileState: "gone" } }],
    ["an agent-log window", { op: "agent-log", size: 1, window: { ...window, fileState: undefined } }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0 }],
    ["agent-denials", { op: "agent-denials", total: -1, alerts: 0, denials: [] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 2, denials: [entry] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0.5, denials: [entry] }],
    ["agent-denials", { op: "agent-denials", total: 1, denials: [entry] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0, denials: [entry, entry] }],
    ["agent-denials", { op: "agent-denials", total: MAX_PEER_DENIALS + 5, alerts: 0, denials: Array(MAX_PEER_DENIALS + 1).fill(entry) }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0, denials: [null] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0, denials: [{ ...entry, epoch: "1795000000" }] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0, denials: [{ ...entry, timestamp: undefined }] }],
    ["agent-denials", { op: "agent-denials", total: 1, alerts: 0, denials: [{ ...entry, line: 7 }] }],
  ] as const)("%s refuses the reply %j as malformed", async (read: Read, reply) => {
    const err = await reads[read](answeringOnce(reply)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerProtocolError);
    expect(err).toHaveProperty("message", malformed(read));
  });

  test("each read cleans the other side's text again: a log or denial line stays one line", async () => {
    expect(await requestAgentDiffText(answeringOnce({ op: "agent-diff-text", text: "a\r\n\tb\x1b[1m‮" }), "app", "worker")).toBe("a\n   b[1m");
    expect(await requestAgentStatus(answeringOnce({ op: "agent-status", text: "x\x07\ny" }), "app", "worker")).toBe("x\ny");
    expect(await requestAgentLog(answeringOnce({ op: "agent-log", size: 3, window: { ...window, lines: ["one\ntwo", "\tthree\x1b", "‮"] } }), "app", "worker", "agent-log", WINDOW))
      .toEqual({ size: 3, window: { ...window, lines: ["onetwo", "   three", ""] } });
    expect(await requestAgentDenials(answeringOnce({ op: "agent-denials", total: 9, alerts: 9, denials: [{ ...entry, timestamp: "2026\n-11", line: "[x]\n\tdenied\x1b" }] }), "app", "worker"))
      .toEqual({ total: 9, alerts: 9, denials: [{ ...entry, timestamp: "2026-11", line: "[x]   denied" }] });
  });

  test.each([
    ["agent-diff-text", 30_000, "Agent diff request timed out"],
    ["agent-status", 30_000, "Agent status request timed out"],
    ["an agent-log window", 15_000, "Agent log request timed out"],
    ["agent-denials", 15_000, "Agent denials request timed out"],
  ] as const)("%s gives up after %i ms with its own text", async (read, ms, message) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const requests = {
      "agent-diff-text": () => requestAgentDiffText(link.a, "app", "worker", clock.setTimer),
      "agent-status": () => requestAgentStatus(link.a, "app", "worker", clock.setTimer),
      "an agent-log window": () => requestAgentLog(link.a, "app", "worker", "watchdog-log", WINDOW, clock.setTimer),
      "agent-denials": () => requestAgentDenials(link.a, "app", "worker", clock.setTimer),
    };
    let settled = false;
    const result = requests[read]().catch((err: Error) => err).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(PEER_MAX_REQUEST_BYTES);
    await Bun.sleep(0);
    clock.advance(ms - 1);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750); // the stalled teardown's grace
    expect(await result).toHaveProperty("message", message);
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

/**
 * B serves the trusted ALPN with `deps`; `lookup` answers each pairing check
 * by its 1-based number: 1 at the connection's accept, then per request 2 when
 * its stream is accepted, 3 right before the answer, and 4 after an
 * asynchronous answer.
 */
function serve(deps: Partial<PeerResponderDeps>, lookup: (check: number) => Promise<string | null> = async () => "Alice") {
  const link = createMemoryLink(ID_A, ID_B);
  const logs: string[] = [];
  let checks = 0;
  const clock = createFakeClock();
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    paneReaders: new Set(),
    ...deps,
    peerName: async () => lookup(++checks),
    log: line => logs.push(line),
  });
  return { a: link.a, logs, done, checks: () => checks };
}

/** One raw JSON request on A's end: the reply bytes, or the error. */
async function rawRequest(conn: MemoryConnection, request: unknown): Promise<Uint8Array | Error> {
  try {
    const stream = await conn.openBi();
    await stream.writeAll(encode(request));
    await stream.finish();
    return await stream.readToEnd(PEER_MAX_REPLY_BYTES);
  } catch (err) {
    return err as Error;
  }
}

const text = (bytes: Uint8Array | Error) => new TextDecoder().decode(bytes as Uint8Array);
const SHORT_A = ID_A.slice(0, 10);

describe("the responder's op table", () => {
  test.each(["prompts", "constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"])(
    "%j is no op of the table, inherited names included: the unknown-op reply, after three pairing checks", async op => {
      const side = serve({});
      expect(text(await rawRequest(side.a, { op }))).toBe(JSON.stringify({ op: "error", reason: `unknown op ${JSON.stringify(op)}` }));
      expect(side.checks()).toBe(3);
      expect(side.logs).toEqual([`peer link: ${SHORT_A} connected`]);
      expect(side.a.closeInfo()).toBeNull();
      side.a.close(PEER_CLOSE.done, "done");
      await side.done;
    });

  // Each JSON op with a provider that succeeds and makes no pairing check of its own.
  const succeeding: Record<string, [Partial<PeerResponderDeps>, Record<string, unknown>]> = {
    agents: [{}, { op: "agents" }],
    "coordinator-pane": [{ captureCoordinator: async () => ({ state: "running", text: "pane" }) }, { op: "coordinator-pane", lines: 200 }],
    "agent-pane": [{ captureAgent: async () => ({ state: "running", text: "pane" }) }, { op: "agent-pane", repo: "app", id: "worker", lines: 200 }],
    "agent-diff": [{ captureDiff: async () => ({ base: "0".repeat(40), patch: Buffer.from("diff") }) }, { op: "agent-diff", repo: "app", id: "worker" }],
    "agent-prompt": [{ readPrompt: async () => "the prompt" }, { op: "agent-prompt", repo: "app", id: "worker" }],
    "agent-diff-text": [{ readDiffText: async () => ({ text: "diff", cut: false }) }, { op: "agent-diff-text", repo: "app", id: "worker" }],
    "agent-status": [{ readStatus: async () => ({ text: "status", cut: false }) }, { op: "agent-status", repo: "app", id: "worker" }],
    "agent-log": [{ readLog: async () => ({ size: 1, window: null }) }, { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: null }],
    "agent-denials": [{ readDenials: async () => ({ total: 0, alerts: 0, denials: [] }) }, { op: "agent-denials", repo: "app", id: "worker" }],
    "new-agent": [{ startAgent: async () => "worker-1" }, { op: "new-agent", repo: "app", type: "worker", prompt: "hi" }],
    lifecycle: [{ lifecycle: async () => ({ output: "retired" }) }, { op: "lifecycle", action: "retire", repo: "app", id: "worker" }],
    acknowledge: [{ acknowledgeQuestion: async () => {} }, { op: "acknowledge", repo: "app", id: "q-1" }],
    permissions: [{ permissions: async () => ({ canSpawnChildren: true }) }, { op: "permissions", repo: "app", id: "worker" }],
    "agent-esc": [{ sendAgentEsc: async () => {} }, { op: "agent-esc", repo: "app", id: "worker" }],
  };

  test.each([
    ["agents", 3], ["new-agent", 3], ["lifecycle", 3], ["acknowledge", 3], ["permissions", 3], ["agent-esc", 3],
    ["coordinator-pane", 4], ["agent-pane", 4], ["agent-diff", 4], ["agent-prompt", 4],
    ["agent-diff-text", 4], ["agent-status", 4], ["agent-log", 4], ["agent-denials", 4],
  ] as const)("%s is answered after %i pairing checks: only the reads check again after their asynchronous answer", async (op, checks) => {
    const [deps, request] = succeeding[op]!;
    const side = serve(deps);
    expect(await rawRequest(side.a, request)).toBeInstanceOf(Uint8Array);
    expect(side.checks()).toBe(checks);
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  const failing: Record<string, Partial<PeerResponderDeps>> = {
    "coordinator-pane": { captureCoordinator: async () => { throw new Error("capture failed"); } },
    "agent-pane": { captureAgent: async () => { throw new Error("capture failed"); } },
    "agent-diff": { captureDiff: async () => { throw new Error("diff failed"); } },
    "agent-prompt": { readPrompt: async () => { throw new Error("read failed"); } },
    "agent-diff-text": { readDiffText: async () => { throw new Error("Agent not found"); } },
    "agent-status": { readStatus: async () => { throw new Error("Agent not found"); } },
    "agent-log": { readLog: async () => { throw new Error("Agent not found"); } },
    "agent-denials": { readDenials: async () => { throw new Error("Agent not found"); } },
  };
  const recheckCases = (["coordinator-pane", "agent-pane", "agent-diff", "agent-prompt", "agent-diff-text", "agent-status", "agent-log", "agent-denials"] as const).flatMap(op =>
    (["succeeds", "fails"] as const).flatMap(answer => (["says not a peer", "throws"] as const).map(recheck => [op, answer, recheck] as const)));

  test.each(recheckCases)("%s: when its answer %s and the pairing check after it %s, nothing is sent and the connection closes with code 1", async (op, answer, recheck) => {
    const side = serve(answer === "succeeds" ? succeeding[op]![0] : failing[op]!, async check => {
      if (check < 4) return "Alice";
      if (recheck === "throws") throw new Error("peers.json: EIO");
      return null;
    });
    expect(await rawRequest(side.a, succeeding[op]![1])).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(side.checks()).toBe(4);
    await side.done;
    await waitFor(() => side.logs.some(line => line.includes("disconnected")), { message: "the disconnect line" });
    // No refusal line of the connection's own check, no slow-answer line and no coordinator read line.
    expect(side.logs).toEqual([
      `peer link: ${SHORT_A} connected`,
      ...recheck === "throws" ? ["peer link: pairing lookup failed: peers.json: EIO"] : [],
      `peer link: Alice (${SHORT_A}): disconnected (accepted, up 0s): closed`,
    ]);
  });

  const boom = async () => { throw new Error(DETAIL); };
  test.each([
    ["agents", { snapshot: () => { throw new Error(DETAIL); } }, "internal error", `peer link: could not build the agent list for ${SHORT_A}: ${DETAIL}`],
    ["coordinator-pane", { captureCoordinator: boom }, SHORT, null],
    ["agent-pane", { captureAgent: boom }, SHORT, null],
    ["agent-diff", { captureDiff: boom }, DIAGNOSTIC, null],
    ["agent-prompt", { readPrompt: boom }, SHORT, null],
    ["agent-diff-text", { readDiffText: boom }, SHORT, null],
    ["agent-status", { readStatus: boom }, SHORT, null],
    ["agent-log", { readLog: boom }, SHORT, null],
    ["agent-denials", { readDenials: boom }, SHORT, null],
    ["new-agent", { startAgent: boom }, SHORT, `peer link: new-agent from ${SHORT_A} failed: ${SHORT}`],
    ["lifecycle", { lifecycle: boom }, DETAIL, `peer link: lifecycle request from ${SHORT_A} failed: ${FLAT}`],
    ["acknowledge", { acknowledgeQuestion: boom }, SHORT, `peer link: acknowledge from ${SHORT_A} failed: ${SHORT}`],
    ["permissions", { permissions: boom }, DIAGNOSTIC, `peer link: permissions request from ${SHORT_A} failed: ${DIAGNOSTIC}`],
    ["agent-esc", { sendAgentEsc: boom }, SHORT, `peer link: agent-esc from ${SHORT_A} failed: ${SHORT}`],
  ] as const)("a failed %s answer is its error reply, the reason cleaned and logged its op's way", async (op, deps, reason, line) => {
    const side = serve(deps as Partial<PeerResponderDeps>);
    expect(text(await rawRequest(side.a, succeeding[op]![1]))).toBe(JSON.stringify({ op: "error", reason }));
    expect(side.logs).toEqual([`peer link: ${SHORT_A} connected`, ...line === null ? [] : [line]]);
    expect(side.a.closeInfo()).toBeNull();
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("a lifecycle refusal with rehire candidates carries them after its reason", async () => {
    const side = serve({ lifecycle: async () => { throw new AmbiguousRemoteRehire("Ambiguous nickname", [{ repo: "app", id: "w1" }]); } });
    expect(text(await rawRequest(side.a, { op: "lifecycle", action: "rehire", id: "builder" })))
      .toBe(JSON.stringify({ op: "error", reason: "Ambiguous nickname", candidates: [{ repo: "app", id: "w1" }] }));
    expect(side.logs).toContain(`peer link: lifecycle request from ${SHORT_A} failed: Ambiguous nickname`);
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });
});
