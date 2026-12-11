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
import { encodeSnapshotReply } from "./remote-snapshot";
import {
  NOT_SUCCESS,
  PEER_CLOSE,
  PEER_MAX_REPLY_BYTES,
  PEER_MAX_REQUEST_BYTES,
  PeerBusyReply,
  PeerErrorReply,
  PeerProtocolError,
  RightPaneReadSlots,
  decodeReply,
  requestAcknowledge,
  requestAgentDenials,
  requestAgentDiffText,
  requestAgentEsc,
  requestAgentLog,
  requestAgentProbe,
  requestAgentPrompt,
  requestAgentSnapshot,
  requestAgentSnapshotNote,
  requestAgentStatus,
  requestLifecycle,
  requestNewAgent,
  requestPane,
  requestPermissions,
  requestReassignCandidates,
  requestSend,
  serveTrustedConnection,
  type PeerResponderDeps,
  type ReplyRules,
} from "./peer-link";
import { createFakeClock, createMemoryLink, type FakeClock, type MemoryConnection } from "./test-pair-transport";
import { makeAgent, waitFor } from "../test-utils";
import {
  INFO_PANEL_MAX_CELLS, MAX_GIT_HEAD_CHARS, PATHS_LINE_LABELS, PEER_PATHS_MAX_CODE_POINTS, PEER_PATHS_MAX_ENTRIES, pathsProjection, type AgentProbe,
} from "../agent-probe";
import { visibleWidth } from "@mariozechner/pi-tui";
import { MAX_PEER_DENIALS, readAgentProbe } from "./agent-reads";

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

/** An `agent-probe` answer, as the host's reader gives it and the dialer reads it back. */
const PROBE: AgentProbe = {
  lights: { cli: true, watchdog: false, tmux: true }, git: { cleanliness: "dirty", head: "0123abc", commits: 3 },
  paths: { allowRead: ["/data"], allowWrite: [], deny: ["/secrets", "/keys"] },
};

/** An `agent-snapshot` answer, as the host gives it (plan Phase 10). */
const SNAPSHOT = { name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "WAITING in last 15 lines", capture: "pane\n" };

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
    "agent-probe": (conn: PairConnection) => requestAgentProbe(conn, "app", "worker"),
    lifecycle: (conn: PairConnection) => requestLifecycle(conn, { action: "retire", repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    acknowledge: (conn: PairConnection) => requestAcknowledge(conn, "app", "q-1", createFakeClock().setTimer),
    "permissions read": (conn: PairConnection) => requestPermissions(conn, { repo: "app", id: "worker" }, "Laptop B", createFakeClock().setTimer),
    "agent-esc": (conn: PairConnection) => requestAgentEsc(conn, { repo: "app", id: "worker" }, createFakeClock().setTimer),
    "agent-snapshot": (conn: PairConnection) => requestAgentSnapshot(conn, "app", "worker", 80, createFakeClock().setTimer),
    "agent-snapshot-note": (conn: PairConnection) => requestAgentSnapshotNote(conn, "app", "worker", SNAPSHOT.name, "n", createFakeClock().setTimer),
    "reassign-candidates": (conn: PairConnection) => requestReassignCandidates(conn, "app", "worker", createFakeClock().setTimer),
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
    ["agent-probe", SHORT],
    ["acknowledge", SHORT],
    ["agent-esc", SHORT],
    ["agent-snapshot", SHORT],
    ["agent-snapshot-note", SHORT],
    ["new-agent", SHORT],
    ["permissions read", DIAGNOSTIC],
    ["send", DIAGNOSTIC],
    ["lifecycle", DETAIL], // lifecycleText keeps the lines
  ] as const)("%s cleans an error reply's reason its own way", async (request: Request, message) => {
    const err = await requests[request](answeringOnce({ op: "error", reason: DETAIL })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerErrorReply);
    expect(err).not.toBeInstanceOf(PeerBusyReply);
    expect(err).toHaveProperty("message", message);
  });

  test.each(["agent-diff-text", "agent-status", "agent-log", "agent-denials", "agent-probe", "agent-prompt", "agent-snapshot", "agent-snapshot-note",
    "reassign-candidates"] as const)(
    "%s reads `busy, try again` as a PeerBusyReply, which the dashboard skips and reads again", async (request: Request) => {
      const err = await requests[request](answeringOnce({ op: "error", reason: "busy, try again" })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PeerBusyReply);
      expect(err).toHaveProperty("message", "busy, try again");
    });

  test.each([
    ["agent-pane", "malformed agent-pane reply"],
    ["coordinator-pane", "malformed coordinator-pane reply"],
    ["agent-prompt", "malformed agent-prompt reply"],
    ["agent-diff-text", "malformed agent-diff-text reply"],
    ["agent-status", "malformed agent-status reply"],
    ["agent-log", "malformed agent-log reply"],
    ["agent-denials", "malformed agent-denials reply"],
    ["agent-probe", "malformed agent-probe reply"],
    ["acknowledge", "malformed acknowledge reply"],
    ["agent-esc", "malformed agent-esc reply"],
    ["agent-snapshot", "malformed agent-snapshot reply"],
    ["agent-snapshot-note", "malformed agent-snapshot-note reply"],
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
    "agent-diff": [{ captureDiff: async () => ({ base: "0".repeat(40), patch: Buffer.from("diff"), manager: null }) }, { op: "agent-diff", repo: "app", id: "worker", base: "main" }],
    "agent-prompt": [{ readPrompt: async () => "the prompt" }, { op: "agent-prompt", repo: "app", id: "worker" }],
    "agent-diff-text": [{ readDiffText: async () => ({ text: "diff", cut: false }) }, { op: "agent-diff-text", repo: "app", id: "worker" }],
    "agent-status": [{ readStatus: async () => ({ text: "status", cut: false }) }, { op: "agent-status", repo: "app", id: "worker" }],
    "agent-log": [{ readLog: async () => ({ size: 1, window: null }) }, { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: null }],
    "agent-denials": [{ readDenials: async () => ({ total: 0, alerts: 0, denials: [] }) }, { op: "agent-denials", repo: "app", id: "worker" }],
    "agent-probe": [{ readProbe: async () => PROBE }, { op: "agent-probe", repo: "app", id: "worker" }],
    "new-agent": [{ startAgent: async () => "worker-1" }, { op: "new-agent", repo: "app", type: "worker", prompt: "hi" }],
    lifecycle: [{ lifecycle: async () => ({ output: "retired" }) }, { op: "lifecycle", action: "retire", repo: "app", id: "worker" }],
    acknowledge: [{ acknowledgeQuestion: async () => {} }, { op: "acknowledge", repo: "app", id: "q-1" }],
    permissions: [{ permissions: async () => ({ canSpawnChildren: true }) }, { op: "permissions", repo: "app", id: "worker" }],
    "agent-esc": [{ sendAgentEsc: async () => {} }, { op: "agent-esc", repo: "app", id: "worker" }],
    "agent-snapshot": [{ takeSnapshot: async () => ({ ...SNAPSHOT, reply: encodeSnapshotReply(SNAPSHOT, SNAPSHOT.capture) }) }, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }],
    "agent-snapshot-note": [{ saveSnapshotNote: async () => {} }, { op: "agent-snapshot-note", repo: "app", id: "worker", name: SNAPSHOT.name, note: "n" }],
    "reassign-candidates": [{ reassignCandidates: () => ["lead"] }, { op: "reassign-candidates", repo: "app", id: "worker" }],
  };

  test.each([
    ["agents", 3], ["new-agent", 3], ["lifecycle", 3], ["acknowledge", 3], ["permissions", 3], ["agent-esc", 3], ["reassign-candidates", 3],
    ["coordinator-pane", 4], ["agent-pane", 4], ["agent-diff", 4], ["agent-prompt", 4],
    ["agent-diff-text", 4], ["agent-status", 4], ["agent-log", 4], ["agent-denials", 4], ["agent-probe", 4],
    ["agent-snapshot", 4], ["agent-snapshot-note", 4],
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
    "agent-probe": { readProbe: async () => { throw new Error("Agent not found"); } },
    "agent-snapshot": { takeSnapshot: async () => { throw new Error("Agent not found"); } },
    "agent-snapshot-note": { saveSnapshotNote: async () => { throw new Error("Agent not found"); } },
  };
  const recheckCases = (["coordinator-pane", "agent-pane", "agent-diff", "agent-prompt", "agent-diff-text", "agent-status", "agent-log", "agent-denials", "agent-probe",
    "agent-snapshot", "agent-snapshot-note"] as const).flatMap(op =>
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
    // The snapshot ops, which write files, log their own failure, as the other mutating ops do.
    const failureLine = answer === "fails" && (op === "agent-snapshot" || op === "agent-snapshot-note");
    expect(side.logs).toEqual([
      `peer link: ${SHORT_A} connected`,
      ...failureLine ? [`peer link: ${op} from ${SHORT_A} failed: Agent not found`] : [],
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
    ["agent-probe", { readProbe: boom }, SHORT, null],
    ["new-agent", { startAgent: boom }, SHORT, `peer link: new-agent from ${SHORT_A} failed: ${SHORT}`],
    ["lifecycle", { lifecycle: boom }, DETAIL, `peer link: lifecycle request from ${SHORT_A} failed: ${FLAT}`],
    ["acknowledge", { acknowledgeQuestion: boom }, SHORT, `peer link: acknowledge from ${SHORT_A} failed: ${SHORT}`],
    ["permissions", { permissions: boom }, DIAGNOSTIC, `peer link: permissions request from ${SHORT_A} failed: ${DIAGNOSTIC}`],
    ["agent-esc", { sendAgentEsc: boom }, SHORT, `peer link: agent-esc from ${SHORT_A} failed: ${SHORT}`],
    ["agent-snapshot", { takeSnapshot: boom }, SHORT, `peer link: agent-snapshot from ${SHORT_A} failed: ${SHORT}`],
    ["agent-snapshot-note", { saveSnapshotNote: boom }, SHORT, `peer link: agent-snapshot-note from ${SHORT_A} failed: ${SHORT}`],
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

describe("the right-pane reads' admission (SPEC §20.4 \"Agent right-pane reads\")", () => {
  const ID_C = "c3".repeat(32);
  const BUSY = JSON.stringify({ op: "error", reason: "busy, try again" });
  const READS = {
    "agent-diff-text": { op: "agent-diff-text", repo: "app", id: "worker" },
    "agent-status": { op: "agent-status", repo: "app", id: "worker" },
    "agent-log": { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: null },
    "agent-denials": { op: "agent-denials", repo: "app", id: "worker" },
  } as const;
  type Read = keyof typeof READS;

  /**
   * The four readers, each holding its read open until `finish()`, or until
   * its connection's signal aborts, as the host's readers stop on it.
   * `started` lists each reader call's op.
   */
  function heldReaders() {
    const gate = Promise.withResolvers<void>();
    const started: Read[] = [];
    const hold = async <T>(op: Read, signal: AbortSignal, value: T): Promise<T> => {
      started.push(op);
      await new Promise<void>((resolve, reject) => {
        void gate.promise.then(resolve);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return value;
    };
    const deps: Partial<PeerResponderDeps> = {
      readDiffText: (_repo, _id, signal) => hold("agent-diff-text", signal, { text: "diff", cut: false }),
      readStatus: (_repo, _id, signal) => hold("agent-status", signal, { text: "status", cut: false }),
      readLog: (_repo, _id, _file, _window, signal) => hold("agent-log", signal, { size: 1, window: null }),
      readDenials: (_repo, _id, signal) => hold("agent-denials", signal, { total: 0, alerts: 0, denials: [] }),
    };
    return { deps, started, finish: () => gate.resolve() };
  }

  /** B serves one connection from `peer` with `deps`; every pairing check passes unless `deps` says otherwise. */
  function connect(peer: string, deps: Partial<PeerResponderDeps>, onStream?: (stream: Awaited<ReturnType<MemoryConnection["acceptBi"]>>) => void) {
    const link = createMemoryLink(peer, ID_B);
    if (onStream) {
      const acceptBi = link.b.acceptBi.bind(link.b);
      link.b.acceptBi = async () => {
        const stream = await acceptBi();
        onStream(stream);
        return stream;
      };
    }
    const done = serveTrustedConnection(link.b, {
      setTimer: createFakeClock().setTimer,
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      peerName: async () => "Alice",
      log: () => {},
      ...deps,
    });
    return { a: link.a, close: async () => { link.a.close(PEER_CLOSE.done, "done"); await done; } };
  }

  /** `request`'s reply on `conn` as text, also pushed to `replies` once it arrives. */
  const ask = (conn: MemoryConnection, request: unknown, replies: string[] = []) => rawRequest(conn, request).then(reply => {
    const shown = reply instanceof Error ? `Error: ${reply.message}` : text(reply);
    replies.push(shown);
    return shown;
  });
  const opOf = (reply: string) => JSON.parse(reply).op;
  const released = (slots: RightPaneReadSlots) => waitFor(() => slots.size === 0, { message: "every slot released" });

  test("a burst on one connection: the peer's 2 reads run, the rest are refused with busy at once, and their readers never start", async () => {
    const slots = new RightPaneReadSlots();
    expect([slots.perPeer, slots.total]).toEqual([2, 4]);
    const { deps, started, finish } = heldReaders();
    const side = connect(ID_A, { ...deps, rightPaneReads: slots });
    try {
      const replies: string[] = [];
      const ops = Object.keys(READS) as Read[];
      const burst = [...ops, ...ops.slice(0, 2)].map(op => ask(side.a, READS[op], replies));
      // The four refusals arrive while the two admitted reads still run: none waited for a slot.
      await waitFor(() => replies.length === 4, { message: "the refusals" });
      expect(replies).toEqual(Array(4).fill(BUSY));
      expect(started).toHaveLength(2);
      expect(slots.size).toBe(2);
      finish();
      const all = await Promise.all(burst);
      expect(all.filter(reply => reply === BUSY)).toHaveLength(4);
      expect(all.filter(reply => reply !== BUSY).map(opOf).sort()).toEqual([...started].sort());
      expect(started).toHaveLength(2);
      await released(slots);
    } finally { await side.close(); }
  });

  test("the peer's cap counts its reads on every one of its connections", async () => {
    const slots = new RightPaneReadSlots();
    const { deps, started, finish } = heldReaders();
    const sides = [0, 1, 2].map(() => connect(ID_A, { ...deps, rightPaneReads: slots }));
    try {
      const first = ask(sides[0]!.a, READS["agent-diff-text"]);
      await waitFor(() => started.length === 1, { message: "the first read running" });
      const second = ask(sides[1]!.a, READS["agent-status"]);
      await waitFor(() => started.length === 2, { message: "the second read running" });
      // The third connection's read: the peer holds both its slots, with 2 of the machine's 4 in use.
      expect(await ask(sides[2]!.a, READS["agent-log"])).toBe(BUSY);
      expect(started).toEqual(["agent-diff-text", "agent-status"]);
      finish();
      expect(opOf(await first)).toBe("agent-diff-text");
      expect(opOf(await second)).toBe("agent-status");
      await released(slots);
      expect(opOf(await ask(sides[2]!.a, READS["agent-log"]))).toBe("agent-log");
    } finally { await Promise.all(sides.map(side => side.close())); }
  });

  test("two peers share the machine's cap: past it a read is refused, whatever its own peer holds", async () => {
    // Caps injected so that two peers exceed the total: 2 per peer, 3 in all.
    const slots = new RightPaneReadSlots(2, 3);
    const { deps, started, finish } = heldReaders();
    const alice = connect(ID_A, { ...deps, rightPaneReads: slots });
    const carol = connect(ID_C, { ...deps, rightPaneReads: slots });
    try {
      const admitted = [ask(alice.a, READS["agent-diff-text"]), ask(alice.a, READS["agent-status"])];
      await waitFor(() => started.length === 2, { message: "Alice's reads running" });
      admitted.push(ask(carol.a, READS["agent-log"]));
      await waitFor(() => started.length === 3, { message: "Carol's read running" });
      // Carol holds one of her two slots, but the machine is at its 3.
      expect(await ask(carol.a, READS["agent-denials"])).toBe(BUSY);
      expect(await ask(alice.a, READS["agent-denials"])).toBe(BUSY);
      expect(started).toHaveLength(3);
      finish();
      expect((await Promise.all(admitted)).map(opOf)).toEqual(["agent-diff-text", "agent-status", "agent-log"]);
      await released(slots);
      expect(opOf(await ask(carol.a, READS["agent-denials"]))).toBe("agent-denials");
    } finally {
      await alice.close();
      await carol.close();
    }
  });

  test("a read holds its slot until its reply is written, not only until its answer", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const write = Promise.withResolvers<void>();
    let writing = false;
    const held = connect(ID_A, { rightPaneReads: slots, readStatus: async () => ({ text: "status", cut: false }) }, stream => {
      const original = stream.write.bind(stream);
      stream.write = async bytes => {
        writing = true;
        await write.promise;
        return original(bytes);
      };
    });
    const other = connect(ID_A, { rightPaneReads: slots, readStatus: async () => ({ text: "status", cut: false }) });
    try {
      const reply = ask(held.a, READS["agent-status"]);
      await waitFor(() => writing, { message: "the reply's write" });
      expect(slots.size).toBe(1);
      expect(await ask(other.a, READS["agent-status"])).toBe(BUSY);
      write.resolve();
      expect(opOf(await reply)).toBe("agent-status");
      await released(slots);
    } finally {
      await held.close();
      await other.close();
    }
  });

  test("a read whose reader fails frees its slot with its error reply: the next read runs", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    let calls = 0;
    const side = connect(ID_A, { rightPaneReads: slots, readStatus: async () => {
      if (++calls === 1) throw new Error("git failed");
      return { text: "status", cut: false };
    } });
    try {
      expect(await ask(side.a, READS["agent-status"])).toBe(JSON.stringify({ op: "error", reason: "git failed" }));
      await released(slots);
      expect(opOf(await ask(side.a, READS["agent-status"]))).toBe("agent-status");
      expect(calls).toBe(2);
    } finally { await side.close(); }
  });

  test("a read whose requester disconnects frees its slot once the read stops: the peer's other connection reads", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const { deps, started, finish } = heldReaders();
    const gone = connect(ID_A, { ...deps, rightPaneReads: slots });
    const other = connect(ID_A, { ...deps, rightPaneReads: slots });
    try {
      const cut = ask(gone.a, READS["agent-denials"]);
      await waitFor(() => started.length === 1, { message: "the read running" });
      expect(await ask(other.a, READS["agent-denials"])).toBe(BUSY);
      await gone.close();
      expect(await cut).toStartWith("Error: ");
      await released(slots);
      finish();
      expect(opOf(await ask(other.a, READS["agent-denials"]))).toBe("agent-denials");
      expect(started).toHaveLength(2);
    } finally { await other.close(); }
  });

  test("a read refused at the pairing re-check after it frees its slot as that check closes the connection", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    let checks = 0;
    const status = async () => ({ text: "status", cut: false });
    // Checks 1-3 pass (the accept, the stream, right before the answer); the one after the answer says not a peer.
    const removed = connect(ID_A, { rightPaneReads: slots, readStatus: status, peerName: async () => ++checks === 4 ? null : "Alice" });
    const other = connect(ID_A, { rightPaneReads: slots, readStatus: status });
    try {
      expect(await ask(removed.a, READS["agent-status"])).toStartWith("Error: ");
      expect(removed.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
      await released(slots);
      expect(opOf(await ask(other.a, READS["agent-status"]))).toBe("agent-status");
    } finally {
      await removed.close();
      await other.close();
    }
  });

  test("agent-pane and agent-prompt take no slot: they run with every slot held, and a right-pane read runs beside them", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const gate = Promise.withResolvers<void>();
    let olderRunning = 0;
    const older = async <T>(value: T): Promise<T> => {
      olderRunning++;
      await gate.promise;
      return value;
    };
    const side = connect(ID_A, {
      rightPaneReads: slots,
      captureAgent: () => older({ state: "running", text: "pane" }),
      readPrompt: () => older("the prompt"),
      readStatus: async () => ({ text: "status", cut: false }),
    });
    try {
      const release = slots.acquire(ID_A)!;
      expect(await ask(side.a, READS["agent-status"])).toBe(BUSY);
      const pending = [
        ask(side.a, { op: "agent-pane", repo: "app", id: "worker", lines: 200 }),
        ask(side.a, { op: "agent-prompt", repo: "app", id: "worker" }),
      ];
      await waitFor(() => olderRunning === 2, { message: "the two older reads running with every slot held" });
      release();
      // The older reads hold no slot, so the freed one admits a right-pane read while they run.
      expect(opOf(await ask(side.a, READS["agent-status"]))).toBe("agent-status");
      gate.resolve();
      const [pane, prompt] = await Promise.all(pending);
      expect(opOf(pane!)).toBe("agent-pane");
      expect(opOf(prompt!)).toBe("agent-prompt");
    } finally { await side.close(); }
  });

  const DIFF_REQUESTS = {
    main: { op: "agent-diff", repo: "app", id: "worker", base: "main" },
    manager: { op: "agent-diff", repo: "app", id: "worker", base: "manager" },
  } as const;
  const CAPTURED = {
    main: { base: "0".repeat(40), patch: Buffer.from("diff"), manager: null },
    manager: { base: "0".repeat(40), patch: Buffer.from("diff"), manager: { ref: "agent/mgr", patch: Buffer.from("manager") } },
  } as const;

  /** A diff capture held open until `finish()`, or until its connection's signal aborts; `bases` lists each call's base. */
  function heldCapture() {
    const gate = Promise.withResolvers<void>();
    const bases: string[] = [];
    const captureDiff: PeerResponderDeps["captureDiff"] = async (_repo, _id, base, signal) => {
      bases.push(base);
      await new Promise<void>((resolve, reject) => {
        void gate.promise.then(resolve);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return CAPTURED[base];
    };
    return { captureDiff, bases, finish: () => gate.resolve() };
  }

  test.each(["main", "manager"] as const)("the agent-diff patch (%s base) takes the right-pane reads' slots: with them full it is refused with busy at once and captures nothing", async base => {
    const slots = new RightPaneReadSlots();
    const { deps, started, finish } = heldReaders();
    let captures = 0;
    const side = connect(ID_A, { ...deps, rightPaneReads: slots, captureDiff: async () => { captures++; return CAPTURED[base]; } });
    try {
      const admitted = [ask(side.a, READS["agent-diff-text"]), ask(side.a, READS["agent-status"])];
      await waitFor(() => started.length === 2, { message: "the peer's two reads running" });
      expect(await ask(side.a, DIFF_REQUESTS[base])).toBe(BUSY);
      expect(captures).toBe(0);
      finish();
      await Promise.all(admitted);
      await released(slots);
      expect(await ask(side.a, DIFF_REQUESTS[base])).toContain("\"op\":\"agent-diff\"");
      expect(captures).toBe(1);
    } finally { await side.close(); }
  });

  test("a running agent-diff capture holds a slot that a right-pane read then cannot take, and frees it on success, failure and disconnect", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const held = heldCapture();
    let failing = false;
    const answering = connect(ID_A, { rightPaneReads: slots, readStatus: async () => ({ text: "status", cut: false }), captureDiff: async (_repo, _id, base) => {
      if (failing) throw new Error("git failed");
      return CAPTURED[base];
    } });
    const gone = connect(ID_A, { rightPaneReads: slots, captureDiff: held.captureDiff });
    try {
      expect(await ask(answering.a, DIFF_REQUESTS.manager)).toContain("\"op\":\"agent-diff\"");
      await released(slots);
      failing = true;
      expect(await ask(answering.a, DIFF_REQUESTS.main)).toBe(JSON.stringify({ op: "error", reason: "git failed" }));
      await released(slots);
      const cut = ask(gone.a, DIFF_REQUESTS.manager);
      await waitFor(() => held.bases.length === 1, { message: "the held capture running" });
      expect(await ask(answering.a, READS["agent-status"])).toBe(BUSY);
      expect(await ask(answering.a, DIFF_REQUESTS.main)).toBe(BUSY);
      await gone.close();
      expect(await cut).toStartWith("Error: ");
      await released(slots);
      expect(opOf(await ask(answering.a, READS["agent-status"]))).toBe("agent-status");
      expect(held.bases).toEqual(["manager"]);
    } finally { await answering.close(); }
  });

  const PROBE_REQUEST = { op: "agent-probe", repo: "app", id: "worker" };

  /** A probe reader held open until `finish()`, or until its connection's signal aborts; `calls` counts its calls. */
  function heldProbe() {
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const readProbe: PeerResponderDeps["readProbe"] = async (_repo, _id, signal) => {
      calls++;
      await new Promise<void>((resolve, reject) => {
        void gate.promise.then(resolve);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return PROBE;
    };
    return { readProbe, calls: () => calls, finish: () => gate.resolve() };
  }

  test("the probe takes the right-pane reads' slots: with them full it is refused with busy at once and its reader never runs", async () => {
    const slots = new RightPaneReadSlots();
    const { deps, started, finish } = heldReaders();
    let probes = 0;
    const side = connect(ID_A, { ...deps, rightPaneReads: slots, readProbe: async () => { probes++; return PROBE; } });
    try {
      const admitted = [ask(side.a, READS["agent-diff-text"]), ask(side.a, READS["agent-status"])];
      await waitFor(() => started.length === 2, { message: "the peer's two reads running" });
      expect(await ask(side.a, PROBE_REQUEST)).toBe(BUSY);
      expect(probes).toBe(0);
      finish();
      await Promise.all(admitted);
      await released(slots);
      expect(opOf(await ask(side.a, PROBE_REQUEST))).toBe("agent-probe");
      expect(probes).toBe(1);
    } finally { await side.close(); }
  });

  test("a running probe holds a slot that a right-pane read then cannot take", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const probe = heldProbe();
    const side = connect(ID_A, { rightPaneReads: slots, readProbe: probe.readProbe, readStatus: async () => ({ text: "status", cut: false }) });
    try {
      const pending = ask(side.a, PROBE_REQUEST);
      await waitFor(() => probe.calls() === 1, { message: "the probe running" });
      expect(await ask(side.a, READS["agent-status"])).toBe(BUSY);
      expect(await ask(side.a, PROBE_REQUEST)).toBe(BUSY);
      expect(probe.calls()).toBe(1);
      probe.finish();
      expect(JSON.parse(await pending)).toEqual({ op: "agent-probe", ...PROBE });
      await released(slots);
      expect(opOf(await ask(side.a, READS["agent-status"]))).toBe("agent-status");
    } finally { await side.close(); }
  });

  test("a probe frees its slot when it succeeds, when its reader fails, and when its requester disconnects", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    let calls = 0;
    const answering = connect(ID_A, { rightPaneReads: slots, readProbe: async () => {
      if (++calls === 2) throw new Error("git failed");
      return PROBE;
    } });
    const probe = heldProbe();
    const gone = connect(ID_A, { rightPaneReads: slots, readProbe: probe.readProbe });
    try {
      expect(opOf(await ask(answering.a, PROBE_REQUEST))).toBe("agent-probe");
      await released(slots);
      expect(await ask(answering.a, PROBE_REQUEST)).toBe(JSON.stringify({ op: "error", reason: "git failed" }));
      await released(slots);
      const cut = ask(gone.a, PROBE_REQUEST);
      await waitFor(() => probe.calls() === 1, { message: "the held probe running" });
      expect(await ask(answering.a, PROBE_REQUEST)).toBe(BUSY);
      await gone.close();
      expect(await cut).toStartWith("Error: ");
      await released(slots);
      expect(opOf(await ask(answering.a, PROBE_REQUEST))).toBe("agent-probe");
      expect(calls).toBe(3);
    } finally {
      probe.finish();
      await answering.close();
    }
  });

  // Plan Phase 10 review round 2: `r`'s candidates read is in memory, but it
  // takes a slot as the other reads do, so a burst of them is refused too.
  const CANDIDATES_REQUEST = { op: "reassign-candidates", repo: "app", id: "worker" };

  test("reassign-candidates takes the right-pane reads' slots: with every slot taken it is refused with busy at once and lists nothing", async () => {
    const ID_D = "d4".repeat(32);
    const slots = new RightPaneReadSlots();
    const { deps, started, finish } = heldReaders();
    let lists = 0;
    const reassignCandidates = () => { lists++; return ["lead"]; };
    // Carol's two reads and Dave's two take every slot of this machine.
    const carol = connect(ID_C, { ...deps, rightPaneReads: slots, reassignCandidates });
    const dave = connect(ID_D, { ...deps, rightPaneReads: slots, reassignCandidates });
    const alice = connect(ID_A, { rightPaneReads: slots, reassignCandidates });
    try {
      const admitted = [carol, dave].flatMap(side => [ask(side.a, READS["agent-diff-text"]), ask(side.a, READS["agent-status"])]);
      await waitFor(() => started.length === 4, { message: "four reads running" });
      expect(slots.size).toBe(4);
      // At Carol's own cap and at this machine's, and at this machine's cap only for Alice, who holds none.
      for (const side of [carol, alice]) expect(await ask(side.a, CANDIDATES_REQUEST)).toBe(BUSY);
      expect(lists).toBe(0);
      finish();
      await Promise.all(admitted);
      await released(slots);
      expect(JSON.parse(await ask(alice.a, CANDIDATES_REQUEST))).toEqual({ op: "reassign-candidates", candidates: ["lead"] });
      expect(lists).toBe(1);
      // Its slot is freed once the reply is written, after a refusal too.
      await released(slots);
      expect(await ask(alice.a, { ...CANDIDATES_REQUEST, id: "../worker" })).toBe(JSON.stringify({ op: "error", reason: "Invalid agent id" }));
      await released(slots);
    } finally {
      await Promise.all([carol, dave, alice].map(side => side.close()));
    }
  });

  test("a reassign-candidates answer holds its slot until its reply is written", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    let held = 0;
    const side = connect(ID_A, { rightPaneReads: slots, reassignCandidates: () => { held = slots.size; return ["lead"]; } });
    try {
      expect(opOf(await ask(side.a, CANDIDATES_REQUEST))).toBe("reassign-candidates");
      expect(held).toBe(1);
      await released(slots);
    } finally { await side.close(); }
  });
});

describe("the agent-probe op's rules (SPEC §20.4 \"Agent probe\")", () => {
  test.each([
    ["no repo", { id: "worker" }],
    ["no id", { repo: "app" }],
    ["a numeric repo", { repo: 7, id: "worker" }],
    ["an id that is an array", { repo: "app", id: ["worker"] }],
    ["a null id", { repo: "app", id: null }],
  ])("a request with %s is refused before the reader runs", async (_name, fields) => {
    let calls = 0;
    const side = serve({ readProbe: async () => { calls++; return PROBE; } });
    expect(text(await rawRequest(side.a, { op: "agent-probe", ...fields }))).toBe(JSON.stringify({ op: "error", reason: "Expected repo and agent id" }));
    expect(calls).toBe(0);
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("a wrong repo and an unknown agent get one refusal: Agent not found", async () => {
    const worker = makeAgent({ id: "worker", repoName: "App", repoRegistryName: "App", repoPath: "/repos/app" });
    const side = serve({ readProbe: (repo, id, signal) => readAgentProbe(() => ({ agents: [worker], liveTmuxSessions: new Set() }), repo, id, { signal }) });
    const refused = JSON.stringify({ op: "error", reason: "Agent not found" });
    expect(text(await rawRequest(side.a, { op: "agent-probe", repo: "lib", id: "worker" }))).toBe(refused);
    expect(text(await rawRequest(side.a, { op: "agent-probe", repo: "App", id: "missing" }))).toBe(refused);
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("without a reader the probe is refused as unavailable", async () => {
    const side = serve({});
    expect(text(await rawRequest(side.a, { op: "agent-probe", repo: "app", id: "worker" })))
      .toBe(JSON.stringify({ op: "error", reason: "Remote probes are unavailable" }));
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("a pairing revoked right before the answer closes with code 1: no reply, and the reader never runs", async () => {
    let calls = 0;
    const side = serve({ readProbe: async () => { calls++; return PROBE; } }, async check => check === 3 ? null : "Alice");
    expect(await rawRequest(side.a, { op: "agent-probe", repo: "app", id: "worker" })).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(calls).toBe(0);
    await side.done;
  });

  test("the reply carries only the typed fields, and nulls a head or count the dialer would refuse", async () => {
    const answers: unknown[] = [
      { ...PROBE, extra: "x", lights: { ...PROBE.lights, pid: 7 }, git: { ...PROBE.git, branch: "agent/worker" }, paths: { ...PROBE.paths, rawAllow: ["/x"] } },
      { ...PROBE, git: { cleanliness: "clean", head: "zz", commits: -1 } },
      { ...PROBE, git: { cleanliness: "clean", head: "a".repeat(MAX_GIT_HEAD_CHARS + 1), commits: 1.5 } },
      { ...PROBE, git: { cleanliness: "clean", head: "", commits: Number.MAX_SAFE_INTEGER + 1 } },
    ];
    let next = 0;
    const side = serve({ readProbe: async () => answers[next++] as AgentProbe });
    const request = { op: "agent-probe", repo: "app", id: "worker" };
    expect(text(await rawRequest(side.a, request))).toBe(JSON.stringify({ op: "agent-probe", ...PROBE }));
    for (let i = 1; i < answers.length; i++) {
      expect(JSON.parse(text(await rawRequest(side.a, request))))
        .toEqual({ op: "agent-probe", lights: PROBE.lights, git: { cleanliness: "clean", head: null, commits: null }, paths: PROBE.paths });
    }
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("an unknown CLI light is sent as null, and so is any CLI light that is not a boolean", async () => {
    const answers: unknown[] = [{ ...PROBE, lights: { ...PROBE.lights, cli: null } }, { ...PROBE, lights: { ...PROBE.lights, cli: "yes" } }];
    let next = 0;
    const side = serve({ readProbe: async () => answers[next++] as AgentProbe });
    const request = { op: "agent-probe", repo: "app", id: "worker" };
    for (let i = 0; i < answers.length; i++) {
      expect(JSON.parse(text(await rawRequest(side.a, request))))
        .toEqual({ op: "agent-probe", lights: { ...PROBE.lights, cli: null }, git: PROBE.git, paths: PROBE.paths });
    }
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("the reply's path lists are the reader's as pathsProjection cuts them: the reader's whole lists never cross", async () => {
    const huge = Array.from({ length: 20_000 }, (_, i) => `/p${i}`);
    const lists = { allowRead: huge, allowWrite: [`/w\x1b[31m‮${"z".repeat(200_000)}`], deny: [] };
    const side = serve({ readProbe: async () => ({ ...PROBE, paths: lists }) });
    const reply = await rawRequest(side.a, { op: "agent-probe", repo: "app", id: "worker" });
    expect(text(reply).length).toBeLessThan(10_000);
    const sent = JSON.parse(text(reply)).paths;
    expect(sent).toEqual(pathsProjection(lists));
    expect(Object.keys(sent)).toEqual(["allowRead", "allowWrite", "deny"]);
    expect(sent.allowRead.slice(0, 2)).toEqual(["/p0", "/p1"]);
    expect(sent.allowWrite[0]).toStartWith("/w[31mzzz");
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });
});

describe("the agent-probe reply's parser", () => {
  const lights = PROBE.lights;
  const git = PROBE.git;
  const paths = PROBE.paths;
  const probe = (reply: unknown) => requestAgentProbe(answeringOnce(reply), "app", "worker");

  // Each case is a well-formed reply but for the one field it names.
  test.each([
    ["the other op's", { op: "agent-status", lights, git, paths }],
    ["no lights", { op: "agent-probe", git, paths }],
    ["null lights", { op: "agent-probe", lights: null, git, paths }],
    ["lights as an array", { op: "agent-probe", lights: [true, false, true], git, paths }],
    ["a missing light", { op: "agent-probe", lights: { cli: true, watchdog: false }, git, paths }],
    ["a light that is a string", { op: "agent-probe", lights: { ...lights, cli: "true" }, git, paths }],
    ["a light that is a number", { op: "agent-probe", lights: { ...lights, tmux: 1 }, git, paths }],
    ["a null light", { op: "agent-probe", lights: { ...lights, watchdog: null }, git, paths }],
    ["no git", { op: "agent-probe", lights, paths }],
    ["null git", { op: "agent-probe", lights, git: null, paths }],
    ["git as an array", { op: "agent-probe", lights, git: ["dirty", "abc", 1], paths }],
    ["no cleanliness", { op: "agent-probe", lights, git: { head: "abc", commits: 1 }, paths }],
    ["an unknown cleanliness", { op: "agent-probe", lights, git: { ...git, cleanliness: "unknown" }, paths }],
    ["a boolean cleanliness", { op: "agent-probe", lights, git: { ...git, cleanliness: true }, paths }],
    ["no head", { op: "agent-probe", lights, git: { cleanliness: "clean", commits: 1 }, paths }],
    ["a numeric head", { op: "agent-probe", lights, git: { ...git, head: 123 }, paths }],
    ["an empty head", { op: "agent-probe", lights, git: { ...git, head: "" }, paths }],
    ["a non-hex head", { op: "agent-probe", lights, git: { ...git, head: "abcxyz" }, paths }],
    ["a head with a line break", { op: "agent-probe", lights, git: { ...git, head: "abc\n" }, paths }],
    ["a head with an escape", { op: "agent-probe", lights, git: { ...git, head: "\x1b[2Jabc" }, paths }],
    ["an over-long head", { op: "agent-probe", lights, git: { ...git, head: "a".repeat(MAX_GIT_HEAD_CHARS + 1) }, paths }],
    ["no commits", { op: "agent-probe", lights, git: { cleanliness: "clean", head: "abc" }, paths }],
    ["negative commits", { op: "agent-probe", lights, git: { ...git, commits: -1 }, paths }],
    ["fractional commits", { op: "agent-probe", lights, git: { ...git, commits: 1.5 }, paths }],
    ["commits as a string", { op: "agent-probe", lights, git: { ...git, commits: "3" }, paths }],
    ["commits past the safe integers", { op: "agent-probe", lights, git: { ...git, commits: Number.MAX_SAFE_INTEGER + 1 }, paths }],
    ["no paths", { op: "agent-probe", lights, git }],
    ["null paths", { op: "agent-probe", lights, git, paths: null }],
    ["paths as a string", { op: "agent-probe", lights, git, paths: "/a" }],
    ["paths as an array", { op: "agent-probe", lights, git, paths: [["/a"], [], []] }],
    ["empty paths", { op: "agent-probe", lights, git, paths: {} }],
    ["a missing path list", { op: "agent-probe", lights, git, paths: { allowRead: [], allowWrite: [] } }],
    ["a null path list", { op: "agent-probe", lights, git, paths: { ...paths, deny: null } }],
    ["a path list that is a string", { op: "agent-probe", lights, git, paths: { ...paths, allowRead: "/a" } }],
    ["a path list that is an object", { op: "agent-probe", lights, git, paths: { ...paths, allowWrite: { 0: "/a" } } }],
    ["a numeric path", { op: "agent-probe", lights, git, paths: { ...paths, allowRead: [1] } }],
    ["a null path", { op: "agent-probe", lights, git, paths: { ...paths, allowWrite: [null] } }],
    ["a nested path list", { op: "agent-probe", lights, git, paths: { ...paths, deny: [["/a"]] } }],
  ])("a reply with %s is malformed", async (_name, reply) => {
    const err = await probe(reply).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerProtocolError);
    expect(err).toHaveProperty("message", "malformed agent-probe reply");
  });

  test("a well-formed reply is read; every field may be null but the lights and paths, and extra keys are dropped at every level", async () => {
    expect(await probe({ op: "agent-probe", ...PROBE })).toEqual(PROBE);
    const unknown = { cleanliness: null, head: null, commits: null };
    expect(await probe({ op: "agent-probe", lights, git: unknown, paths })).toEqual({ lights, git: unknown, paths });
    const fullHash = "AbCdEf0123456789".repeat(MAX_GIT_HEAD_CHARS / 16);
    expect(await probe({ op: "agent-probe", lights, git: { cleanliness: "clean", head: fullHash, commits: 0 }, paths }))
      .toEqual({ lights, git: { cleanliness: "clean", head: fullHash, commits: 0 }, paths });
    const none = { allowRead: [], allowWrite: [], deny: [] };
    expect(await probe({ op: "agent-probe", lights, git, paths: none })).toEqual({ lights, git, paths: none });
    // Raw JSON, so `__proto__` arrives as a key of its own.
    const hostile = '{"op":"agent-probe","path":"/etc/passwd","lights":{"cli":true,"watchdog":false,"tmux":true,"pid":4242,"constructor":"x"},'
      + '"git":{"cleanliness":"dirty","head":"0123abc","commits":3,"files":["secret.txt"],"__proto__":{"polluted":true}},'
      + '"paths":{"allowRead":["/data"],"allowWrite":[],"deny":["/secrets","/keys"],"rawAllow":["/etc"],"__proto__":{"polluted":true}}}';
    const read = await probe(hostile);
    expect(read).toEqual(PROBE);
    expect(Object.keys(read)).toEqual(["lights", "git", "paths"]);
    expect(Object.keys(read.lights)).toEqual(["cli", "watchdog", "tmux"]);
    expect(Object.keys(read.git)).toEqual(["cleanliness", "head", "commits"]);
    expect(Object.keys(read.paths)).toEqual(["allowRead", "allowWrite", "deny"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("the received lists are cleaned and cut again: a hostile reply far over the caps comes back as the panel shows it", async () => {
    const huge = Array.from({ length: 20_000 }, (_, i) => `/p${i}`);
    const sent = { allowRead: huge, allowWrite: [`​${"z".repeat(200_000)}`], deny: huge.map((p) => `‮${p}\x1b[2J`) };
    const read = await probe({ op: "agent-probe", lights, git, paths: sent });
    expect(read.paths).toEqual(pathsProjection(sent));
    for (const key of ["allowRead", "allowWrite", "deny"] as const) {
      const list = read.paths[key];
      expect(list.length).toBeLessThanOrEqual(PEER_PATHS_MAX_ENTRIES);
      expect(Array.from(list.join("")).length).toBeLessThanOrEqual(PEER_PATHS_MAX_CODE_POINTS);
      // No more than the widest panel's line shows, its label included.
      expect(visibleWidth(`${PATHS_LINE_LABELS[key]}: ${list.join(", ")}`)).toBeLessThanOrEqual(INFO_PANEL_MAX_CELLS);
      for (const item of list) expect(item).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
    expect(read.paths.allowRead.slice(0, 3)).toEqual(["/p0", "/p1", "/p2"]);
    expect(read.paths.allowWrite[0]).toStartWith("zzz");
    expect(read.paths.deny.slice(0, 2)).toEqual(["/p0[2J", "/p1[2J"]);
    expect(read.lights).toEqual(lights);
    expect(read.git).toEqual(git);
  });

  test("the CLI light alone may be null: unknown, when its machine could not read the CLI's start time in time", async () => {
    const unknownCli = { ...lights, cli: null };
    expect(await probe({ op: "agent-probe", lights: unknownCli, git, paths })).toEqual({ lights: unknownCli, git, paths });
    for (const bad of [{ ...lights, tmux: null }, { ...lights, cli: null, watchdog: null }, { ...lights, cli: "null" }, { ...lights, cli: 0 }]) {
      const err = await probe({ op: "agent-probe", lights: bad, git, paths }).catch((e: unknown) => e);
      expect(err).toHaveProperty("message", "malformed agent-probe reply");
    }
  });

  test("process PIDs are optional and malformed PIDs leave the rest of the probe usable", async () => {
    const known = { ...lights, cliPid: 4241, watchdogPid: 4242, tmuxPanePid: 4243, proxyPid: 4244 };
    expect(await probe({ op: "agent-probe", lights: known, git, paths })).toEqual({ lights: known, git, paths });
    expect(await probe({ op: "agent-probe", lights: { ...known, proxy: "false" }, git, paths })).toEqual({ lights: known, git, paths });
    for (const badPid of [undefined, null, 0, -1, 1.5, 2147483648, "4242"]) {
      expect(await probe({ op: "agent-probe", lights: {
        ...lights, cliPid: badPid, watchdogPid: badPid, tmuxPanePid: badPid, proxyPid: badPid, proxy: true,
      }, git, paths })).toEqual(PROBE);
    }
  });

  test("`busy, try again` is a PeerBusyReply", async () => {
    const err = await probe({ op: "error", reason: "busy, try again" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PeerBusyReply);
  });

  test("the probe gives up after 15 s with its own text", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const result = requestAgentProbe(link.a, "app", "worker", clock.setTimer).catch((err: Error) => err).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(PEER_MAX_REQUEST_BYTES);
    await Bun.sleep(0);
    clock.advance(14_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750); // the stalled teardown's grace
    expect(await result).toHaveProperty("message", "Agent probe request timed out");
  });
});
