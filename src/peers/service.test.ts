import { fixtureProcessAncestry } from "../test-utils";
import { createPeerOutboxPoll, handoffRemoteMessage, handoffWatchLog, textHeader } from "./peer-outbox";
import { decodeWatchLogOutput, type WatchLogFile } from "./watch-log-files";
import { humanSendTerminalDenial, remoteStartDenialAtStartup } from "./remote-start-caller";
import { spyOn, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, open, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAliveCtx, processStartEpochSecondsCtx, resetProcessStartEpochSecondsCache } from "../agents";
import { boundTmuxTimeoutCtx, coordinatorSpawnCtx } from "../coordinator";
import { resetUserHome, setUserHome } from "../home";
import { IB_VERSION } from "../ib-version";
import { agentsDir, peerDir, peerEndpointLockFile, peersFile } from "../runtime-names";
import { effectiveSpawnCapability, grantAgentPermission, setAgentSpawnCapability } from "../agent-permissions";
import { readProcessTable, type ProcessRecord } from "../process-table";
import type { AgentProbe } from "../agent-probe";
import type { RemotePermissionDeps } from "./remote-permissions";
import type { RemoteEscDeps } from "./remote-esc";
import { sendTmuxEscape, spawnCtx as tmuxSpawnCtx } from "../tmux-poller";
import { makeAgent, waitFor } from "../test-utils";
import { getWatchLogPath, setWatchLogPath } from "../watch-log";
import { acquireEndpointLock, releaseEndpointLock } from "./endpoint-lock";
import { readConnectedPeers, writeRemoteAgents } from "./remote-agents";
import { loadOrCreateIdentity } from "./identity";
import { IrohError, irohAddonLoaderCtx, type IrohPath } from "./iroh";
import { PAIR_ALPN, PAIR_CLOSE, PAIR_MAX_MESSAGE_BYTES, PairProtocolError, decodePairMessage, encodePairMessage } from "./pairing";
import {
  PEER_ALPN,
  PEER_CLOSE,
  NEW_AGENT_MAX_REQUEST_BYTES,
  encodeAgentsReply,
  encodePeerRequest,
  requestAgentEsc,
  requestAgents,
  requestMergePush,
  requestMoveImport,
  requestPermissions,
  requestPublishAgentTypes,
  requestUsageScan,
  requestWatchLog,
  serveTrustedConnection,
  toRemoteAgents,
  type RemoteAgent,
} from "./peer-link";
import { lifecycleFixture } from "./test-remote-lifecycle";
import type { MergePushResult } from "./remote-lifecycle";
import {
  LATE_TIMER_INTERVAL_MS,
  PeerService,
  defaultPeerServiceDeps,
  describePaths,
  peerRetryDelayMs,
  toPairConnection,
  type PeerServiceDeps,
  type ServiceConnection,
  type ServiceEndpoint,
  type ServiceIncoming,
  type ServiceStream,
} from "./service";
import { addPeer, readPeers, removePeer, type Peer } from "./store";
import { Scheduler } from "../scheduler";
import { claimScheduledRun, createScheduledTask, readScheduledTasks, recordScheduledRunResult } from "../scheduled-tasks";
import { PEER_POLL_INTERVAL_MS, PEER_REQUEST_TIMEOUT_MS } from "./poller";
import { TerminalFrameReader, encodeTerminalOpen, parseTerminalExit } from "./terminal-frame";
import { listSpawnableTypeNamesSync } from "../agent-types";
import type { RemoteSpawnDeps } from "./new-agent";
import { createAttachmentReceiver } from "./receive-attachments";
import { encodeSnapshotReply } from "./remote-snapshot";
import { encodeFrameHeader } from "./send-frame";
import { MOVE_IMPORT_OP, packArchive, type MoveAgentDeps } from "./move-agent";
import type { Agent } from "../agents";
import { findRetiredAgentArchives } from "../agent-lifecycle";
import type { IbCommandResult } from "../ib-commands";
import { createFakeClock, createMemoryLink, type FakeClock, type MemoryConnection } from "./test-pair-transport";
import { connect } from "node:net";
import { AGENT_TYPE_PUBLISH_OP, AGENT_TYPE_PUBLISH_PROGRESS_BYTE, AGENT_TYPE_PUBLISH_REPLY_IDLE_MS, encodeAgentTypePublish } from "./agent-type-publish";
import type { AgentTypePublishSnapshot } from "./agent-type-files";
import { IDLE_TIMEOUT_MS } from "./transfer-limits";
import { Database } from "bun:sqlite";
import { runUsageSync } from "../usage-sync-command";
import { enumerateUsageSources, peerUsagePath, UsagePeerCache } from "../usage/peer-cache";
import { migrateUsageIndex, openUsageIndex } from "../usage/index";
import { cachedUsageFreshness, publishUsageSnapshot, publishedUsagePath, usageDirectory, usageIndexPath } from "../usage/snapshot";
import { createCliFixture } from "../test-cli-runner";
import { fixtureProcessStart } from "../test-cli-driver";

const ID_REMOTE = "c3".repeat(32);

/** An endpoint whose incoming connections the test pushes. Loads no addon. */
class FakeEndpoint implements ServiceEndpoint {
  private queue: ServiceIncoming[] = [];
  private waiters: Array<{ resolve: (incoming: ServiceIncoming | null) => void; reject: (err: Error) => void }> = [];
  private isClosed = false;
  closeCalls = 0;
  readonly connects: string[] = [];
  /** What a dial does; by default it fails at once. */
  connectImpl: (id: string) => Promise<ServiceConnection> = async () => {
    throw new Error("Endpoint.connect: no network in tests");
  };

  push(incoming: ServiceIncoming): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(incoming);
    else this.queue.push(incoming);
  }

  /** Make the pending (or next) acceptNext reject, as an endpoint-level failure would. */
  failAccept(err: Error): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.reject(err);
  }

  /** Make the next acceptNext reject at once, the moment the accept loop starts. */
  acceptFailure: Error | null = null;

  acceptNext(): Promise<ServiceIncoming | null> {
    if (this.isClosed) return Promise.resolve(null);
    const failure = this.acceptFailure;
    if (failure !== null) {
      this.acceptFailure = null;
      return Promise.reject(failure);
    }
    const next = this.queue.shift();
    if (next) return Promise.resolve(next);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  connect(id: string): Promise<ServiceConnection> {
    this.connects.push(id);
    return this.connectImpl(id);
  }

  /** When set, close() does not resolve until this does. */
  closeGate: Promise<void> | null = null;

  async close(): Promise<void> {
    this.closeCalls++;
    this.isClosed = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve(null);
    if (this.closeGate) await this.closeGate;
  }

  /** acceptNext is waiting (the accept loop is running). */
  get accepting(): boolean {
    return this.waiters.length > 0;
  }
}

/** A memory connection as the wrapper's connection shape, on `alpn`: one direct path, and no path changes unless `paths` says so. */
function serviceConnection(conn: MemoryConnection, alpn = PAIR_ALPN, paths: FakePaths = new FakePaths()): ServiceConnection {
  return {
    remoteId: () => conn.remoteId,
    alpn: () => alpn,
    openBi: () => conn.openBi(),
    acceptBi: () => conn.acceptBi(),
    close: (code, reason) => conn.close(code, reason),
    closed: () => conn.closed(),
    closeInfo: () => conn.closeInfo(),
    paths: () => paths.current,
    watchPaths: (onChange) => {
      paths.watchers.add(onChange);
      return () => { paths.watchers.delete(onChange); };
    },
  };
}

/** A connection's paths as a test sets them; `select` fires the path watch. */
class FakePaths {
  current: IrohPath[] = [{ selected: true, relay: false, remoteAddr: "192.0.2.7:4433", rttMs: 12 }];
  readonly watchers = new Set<() => void>();
  select(path: IrohPath): void {
    this.current = [path];
    for (const watcher of this.watchers) watcher();
  }
}

/** An incoming connection from ID_REMOTE; returns the remote (dialing) end. */
function incomingFrom(ep: FakeEndpoint, selfId: string, alpn = PAIR_ALPN): MemoryConnection {
  const link = createMemoryLink(ID_REMOTE, selfId);
  ep.push({ accept: async () => serviceConnection(link.b, alpn) });
  return link.a;
}

async function rawRequest(conn: MemoryConnection, bytes: Uint8Array): Promise<Uint8Array | Error> {
  try {
    const stream = await conn.openBi();
    await stream.writeAll(bytes);
    await stream.finish();
    return await stream.readToEnd(PAIR_MAX_MESSAGE_BYTES);
  } catch (err) {
    return err as Error;
  }
}

// The liveness check is the real one; only its two OS probes are stubbed (as
// in endpoint-lock.test.ts), so the real lock file decides.
const ME_START = 1_700_000_000;
const OTHER = { pid: 4202, startEpoch: 1_700_000_500 };
let home: string;
let alive: Set<number>;
let starts: Map<number, number>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ib-peer-service-"));
  setUserHome(home);
  alive = new Set([process.pid]);
  starts = new Map([[process.pid, ME_START]]);
  isPidAliveCtx.set((pid) => alive.has(pid));
  processStartEpochSecondsCtx.set((pid) => starts.get(pid) ?? null);
  resetProcessStartEpochSecondsCache();
  // Nothing here may load the addon.
  irohAddonLoaderCtx.set(async () => {
    throw new Error("a service test loaded the iroh addon");
  });
});

afterEach(async () => {
  boundTmuxTimeoutCtx.reset();
  isPidAliveCtx.reset();
  processStartEpochSecondsCtx.reset();
  resetProcessStartEpochSecondsCache();
  irohAddonLoaderCtx.reset();
  resetUserHome();
  await rm(home, { recursive: true, force: true });
});

/**
 * Real lock, identity and store under the temp home; fake endpoints (bind N
 * returns `endpoints[N]`, or throws it when it is an Error); a fake clock.
 * `endpoint` is the first FakeEndpoint in the list.
 */
function makeService(overrides: Partial<PeerServiceDeps> = {}, endpoints: Array<FakeEndpoint | Error> = [new FakeEndpoint()]) {
  const endpoint = endpoints.find((e): e is FakeEndpoint => e instanceof FakeEndpoint) ?? new FakeEndpoint();
  const logs: string[] = [];
  const binds: string[][] = [];
  /**
   * Bind attempts as soon as they start: every bind calls loadIdentity
   * synchronously, and a retry's bind calls readPeers synchronously first
   * (with the dialog closed), so a stray attempt shows without waiting.
   */
  const calls = { loadIdentity: 0, readPeers: 0 };
  const clock = createFakeClock();
  const service = new PeerService({
      remoteStartDenial: null,
    acquireLock: () => acquireEndpointLock(),
    releaseLock: () => releaseEndpointLock(),
    loadIdentity: () => {
      calls.loadIdentity++;
      return loadOrCreateIdentity();
    },
    bindEndpoint: async (_secretKey, alpns) => {
      binds.push(alpns);
      const next = endpoints[binds.length - 1];
      if (!next) throw new Error(`bind ${binds.length} has no fake endpoint`);
      if (next instanceof Error) throw next;
      return next;
    },
    readPeers: () => {
      calls.readPeers++;
      return readPeers();
    },
    addPeer,
    removePeer,
    generateCode: () => "ABCD1234",
    now: clock.now,
    setTimer: clock.setTimer,
    log: (line) => logs.push(line),
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    ...overrides,
  });
  return { service, endpoint, logs, binds, clock, calls };
}

const lockContents = () => readFile(peerEndpointLockFile(), "utf-8").then(text => text.replace(/\n[a-f0-9-]{36}\n$/, "\n")).catch(() => null);

/** When the pending automatic rebind runs, or null when the status is not an error with one pending. */
function retryAt(service: PeerService): number | null {
  const status = service.view().status;
  return status.kind === "error" ? status.retryAt : null;
}

/**
 * Let `ms` pass in steps of at most 1 s, as it does while the event loop
 * runs, so the bound endpoint's late-timer (LATE_TIMER_LOG_MS) stays quiet.
 * A single advance(ms) is a stall that long, and the late-timer logs it.
 */
function elapse(clock: FakeClock, ms: number): void {
  for (let left = ms; left > 0; left -= LATE_TIMER_INTERVAL_MS) clock.advance(Math.min(LATE_TIMER_INTERVAL_MS, left));
}

/** Run every continuation already queued as a microtask (and the ones they queue), without waiting on real time. */
async function flushMicrotasks(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** A promise the test settles by hand. */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PeerService binding", () => {
  test("with no peers nothing binds until the dialog opens; then it takes the lock and binds once, on the pair and peer ALPNs", async () => {
    const { service, binds, logs, clock } = makeService();
    expect(service.view().status).toEqual({ kind: "idle" });
    expect(binds).toEqual([]);
    expect(await lockContents()).toBeNull();

    service.openDialog();
    expect(service.view().status).toEqual({ kind: "starting" });
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    expect(binds).toEqual([[PAIR_ALPN, PEER_ALPN]]);
    expect(clock.pending()).toBe(2); // the poller's timer and the late-timer: a clean first bind arms no stability check
    expect(await lockContents()).toBe(`${process.pid} ${ME_START}\n`);
    const selfId = service.view().selfId!;
    expect(selfId).toMatch(/^[0-9a-f]{64}$/);
    expect(logs).toContain(`peering: endpoint bound as ${selfId.slice(0, 10)}`);

    service.closeDialog();
    service.openDialog();
    await Bun.sleep(10);
    expect(binds.length).toBe(1);
    await service.shutdown();
  });

  test("while bound it serves the ib peer attach socket, naming peers by name or id, and removes it on shutdown", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const socketPath = join(home, "t.sock");
    const { service } = makeService({ terminalSocketPath: socketPath });
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    // startTerminalRelay chmods the socket only after listen() has created it, so wait for the mode, not just the file.
    await waitFor(() => stat(socketPath).then(s => (s.mode & 0o777) === 0o600, () => false), { message: "socket listening with mode 0600" });

    const attach = async (peer: string) => {
      const socket = connect(socketPath);
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      const closed = new Promise(resolve => socket.once("close", resolve));
      socket.write(encodeTerminalOpen({ peer, agent: "worker", cols: 80, rows: 24 }));
      await closed;
      const [frame] = new TerminalFrameReader().push(Buffer.concat(chunks));
      return parseTerminalExit(frame!.payload).reason;
    };
    expect(await attach("laptop c")).toBe("Laptop C is disconnected");
    // The clean form commands use (cleanPeerName) names it too.
    expect(await attach("laptop-c")).toBe("Laptop C is disconnected");
    expect(await attach(ID_REMOTE.toUpperCase())).toBe("Laptop C is disconnected");
    expect(await attach("nobody")).toBe('no paired peer has the name or id "nobody"');

    await service.shutdown();
    await expect(stat(socketPath)).rejects.toThrow();
  });

  test("the attach socket refuses every open while the startup human-caller decision denies", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const socketPath = join(home, "t.sock");
    const { service } = makeService({ terminalSocketPath: socketPath, remoteStartDenial: "Remote starts are disabled inside tmux" });
    service.openDialog();
    await waitFor(() => stat(socketPath).then(() => true, () => false), { message: "socket listening" });
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise(resolve => socket.once("close", resolve));
    socket.write(encodeTerminalOpen({ peer: "Laptop C", agent: "worker", cols: 80, rows: 24 }));
    await closed;
    const [frame] = new TerminalFrameReader().push(Buffer.concat(chunks));
    expect(parseTerminalExit(frame!.payload).reason)
      .toBe("Remote terminals are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux");
    await service.shutdown();
  });

  test("another live ib watch holds the lock: no bind, the dialog says who, and the id and peers still show", async () => {
    alive.add(OTHER.pid);
    starts.set(OTHER.pid, OTHER.startEpoch);
    await mkdir(peerDir(), { recursive: true });
    await writeFile(peerEndpointLockFile(), `${OTHER.pid} ${OTHER.startEpoch}\n`);
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });

    const { service, binds, logs } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "disabled", { message: "disabled" });
    expect(service.view().status).toEqual({ kind: "disabled", ownerPid: OTHER.pid });
    expect(binds).toEqual([]);
    expect(logs).toContain(`peering disabled: ib watch pid ${OTHER.pid} owns the endpoint`);
    expect(await lockContents()).toBe(`${OTHER.pid} ${OTHER.startEpoch}\n`);
    expect(service.view().selfId).toMatch(/^[0-9a-f]{64}$/);
    await waitFor(() => service.view().peers.length === 1, { message: "peers loaded" });
    expect(service.view().peers[0]!.name).toBe("Laptop C");
    expect(service.pairWith(ID_REMOTE)).toBe(`Peering is disabled: ib watch pid ${OTHER.pid} owns the endpoint.`);

    // Once the owner is gone, the next dialog open takes the endpoint over.
    alive.delete(OTHER.pid);
    service.closeDialog();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening after the owner exited" });
    expect(binds).toEqual([[PAIR_ALPN, PEER_ALPN]]);
    await service.shutdown();
  });

  test("shutdown closes the endpoint, ends the accept loop and releases the lock", async () => {
    const { service, endpoint, logs } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    expect(await lockContents()).not.toBeNull();
    await service.shutdown();
    expect(endpoint.closeCalls).toBe(1);
    await service.acceptLoopDone;
    expect(await lockContents()).toBeNull();
    expect(logs).toContain("peering: endpoint closed");
  });

  test("a failed accept loop closes the endpoint and releases the lock, so the next open rebinds cleanly", async () => {
    const first = new FakeEndpoint();
    const second = new FakeEndpoint();
    const { service, binds, logs, clock } = makeService({}, [first, second]);
    const ownLock = `${process.pid} ${ME_START}\n`;
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && first.accepting, { message: "first endpoint accepting" });
    expect(await lockContents()).toBe(ownLock);

    let finishClose!: () => void;
    first.closeGate = new Promise((resolve) => (finishClose = resolve));
    first.failAccept(new Error("Endpoint.acceptNext: socket gone"));
    await waitFor(() => first.closeCalls === 1, { message: "first close started" });
    expect(service.view().status).toEqual({
      kind: "error",
      message: "accept loop stopped: Endpoint.acceptNext: socket gone",
      retryAt: null,
    });
    // An open while the close is still running must not bind next to it.
    service.closeDialog();
    service.openDialog();
    await Bun.sleep(10);
    expect(binds.length).toBe(1);
    expect(await lockContents()).toBe(ownLock);
    finishClose();
    // Logged once the close has released the lock.
    await waitFor(() => logs.includes("peering: endpoint closed"), { message: "endpoint closed" });
    expect(await lockContents()).toBeNull();
    expect(binds.length).toBe(1);
    expect(logs).toContain("peering: accept loop stopped: Endpoint.acceptNext: socket gone; closing the endpoint");
    // The dialog is open, so the retry is armed once the close is done.
    await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
    expect(service.view().status).toMatchObject({ retryAt: clock.now() + 5_000 });

    service.closeDialog();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && second.accepting, { message: "rebound" });
    expect(binds.length).toBe(2);
    expect(await lockContents()).toBe(ownLock);
    await service.shutdown();
    expect(first.closeCalls).toBe(1);
    expect(second.closeCalls).toBe(1);
    expect(await lockContents()).toBeNull();
  });

  test("shutdown with nothing bound touches no lock", async () => {
    const { service } = makeService({
      releaseLock: async () => {
        throw new Error("released a lock it never took");
      },
    });
    await service.shutdown();
  });

  test("a failed bind shows the error and releases the lock", async () => {
    const { service, logs, clock } = makeService({
      bindEndpoint: async () => {
        throw new Error("load: dlopen failed");
      },
    });
    service.openDialog();
    await waitFor(() => retryAt(service) !== null, { message: "error, retry armed" });
    expect(service.view().status).toEqual({ kind: "error", message: "load: dlopen failed", retryAt: clock.now() + 5_000 });
    expect(await lockContents()).toBeNull();
    expect(logs).toContain("peering: could not bind the endpoint: load: dlopen failed; retrying in 5 s");
    await service.shutdown();
  });

  test("the real defaults are never reached: the addon loader throws in this file", async () => {
    // Guard for the tests above: they inject bindEndpoint, so the addon is never needed.
    const { defaultPeerServiceDeps } = await import("./service");
    const deps = defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null);
    await expect(deps.bindEndpoint(new Uint8Array(32), [PAIR_ALPN])).rejects.toThrow("a service test loaded the iroh addon");
  });
});

describe("PeerService accept loop", () => {
  test("survives a failed handshake and serves the next connection", async () => {
    const { service, endpoint, logs } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;

    endpoint.push({
      accept: async () => {
        throw new Error("Incoming.accept: the cryptographic handshake failed");
      },
    });
    const remote = incomingFrom(endpoint, selfId);
    const reply = await rawRequest(remote, encodePairMessage({ op: "pair-hello" }));
    expect(decodePairMessage(reply as Uint8Array)).toEqual({ op: "pair-code-shown" });
    expect(logs).toContain("peering: incoming connection failed: Incoming.accept: the cryptographic handshake failed");
    expect(service.view().session?.stage).toMatchObject({ stage: "code-shown", code: "ABCD1234" });
    expect(service.view().session?.role).toBe("responder");
    expect(service.view().session?.peerId).toBe(ID_REMOTE);
    await service.shutdown();
  });

  test("a connection on an unknown ALPN is closed, and the loop goes on", async () => {
    const { service, endpoint, logs } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;
    const stray = incomingFrom(endpoint, selfId, "itsybitsy/other/1");
    await waitFor(() => stray.closeInfo() !== null, { message: "stray closed" });
    expect(stray.closeInfo()).toEqual({ byPeer: true, code: PAIR_CLOSE.error, reason: "unknown alpn" });
    expect(logs).toContain('peering: closed a connection on unknown ALPN "itsybitsy/other/1"');
    const remote = incomingFrom(endpoint, selfId);
    expect(decodePairMessage((await rawRequest(remote, encodePairMessage({ op: "pair-hello" }))) as Uint8Array)).toEqual({
      op: "pair-code-shown",
    });
    await service.shutdown();
  });

  test("refuses a second request as busy while one is pending, and any request once the dialog closes", async () => {
    const { service, endpoint } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;

    const first = incomingFrom(endpoint, selfId);
    await rawRequest(first, encodePairMessage({ op: "pair-hello" }));
    const second = incomingFrom(endpoint, selfId);
    expect(decodePairMessage((await rawRequest(second, encodePairMessage({ op: "pair-hello" }))) as Uint8Array)).toEqual({
      op: "pair-refused",
      reason: "busy",
    });

    // Closing the dialog cancels the pending one; the requester sees the cancel code.
    service.closeDialog();
    expect(service.view().session).toBeNull();
    await waitFor(() => first.closeInfo() !== null, { message: "first closed" });
    expect(first.closeInfo()).toEqual({ byPeer: true, code: PAIR_CLOSE.cancelled, reason: "cancelled" });
    const third = incomingFrom(endpoint, selfId);
    expect(decodePairMessage((await rawRequest(third, encodePairMessage({ op: "pair-hello" }))) as Uint8Array)).toEqual({
      op: "pair-refused",
      reason: "not-accepting",
    });
    await service.shutdown();
  });
});

describe("PeerService busy rule across directions", () => {
  test("an incoming pair-hello while an outgoing pairing is still dialing gets busy", async () => {
    const { service, endpoint } = makeService();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;
    endpoint.connectImpl = () => new Promise(() => {}); // a dial that is still in flight
    const outgoing = "d4".repeat(32);
    expect(service.pairWith(outgoing)).toBeNull();
    expect(service.view().session).toMatchObject({ role: "initiator", peerId: outgoing, stage: { stage: "connecting" } });

    const remote = incomingFrom(endpoint, selfId);
    expect(decodePairMessage((await rawRequest(remote, encodePairMessage({ op: "pair-hello" }))) as Uint8Array)).toEqual({
      op: "pair-refused",
      reason: "busy",
    });
    expect(service.view().session).toMatchObject({ role: "initiator", peerId: outgoing });
    await service.shutdown();
  });

  test("the code of a cancelled request is a wrong code in the next one", async () => {
    const codes = ["ABCD1234", "WXYZ5678"];
    const { service, endpoint } = makeService({ generateCode: () => codes.shift()! });
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;

    const first = incomingFrom(endpoint, selfId);
    await rawRequest(first, encodePairMessage({ op: "pair-hello" }));
    expect(service.view().session?.stage).toMatchObject({ stage: "code-shown", code: "ABCD1234" });
    service.cancel();

    const second = incomingFrom(endpoint, selfId);
    await rawRequest(second, encodePairMessage({ op: "pair-hello" }));
    expect(service.view().session?.stage).toMatchObject({ stage: "code-shown", code: "WXYZ5678" });
    const reply = await rawRequest(second, encodePairMessage({ op: "pair-code", code: "ABCD-1234" }));
    expect(decodePairMessage(reply as Uint8Array)).toEqual({ op: "pair-fail", reason: "wrong-code" });
    expect(service.view().session?.stage).toEqual({ stage: "failed", failure: { kind: "wrong-code" } });
    expect(await readPeers()).toEqual([]);
    second.close(PAIR_CLOSE.done, "done");
    await service.shutdown();
  });
});

describe("PeerService pairWith", () => {
  test("checks the typed id and the endpoint state before dialing", async () => {
    const { service, endpoint } = makeService();
    expect(service.pairWith(ID_REMOTE)).toBe("Peering is still starting; try again in a moment.");
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    expect(service.pairWith("nope")).toBe("Not an id: an id is 64 hex characters.");
    expect(service.pairWith(service.view().selfId!)).toBe("That is this install's own id.");
    expect(endpoint.connects).toEqual([]);

    expect(service.pairWith(` ${ID_REMOTE.toUpperCase()} `)).toBeNull();
    expect(service.view().session).toMatchObject({ role: "initiator", peerId: ID_REMOTE });
    await waitFor(() => service.view().session?.stage.stage === "failed", { message: "dial failed" });
    expect(endpoint.connects).toEqual([ID_REMOTE]);
    expect(service.view().session?.stage).toEqual({
      stage: "failed",
      failure: { kind: "connection-failed", detail: "Endpoint.connect: no network in tests" },
    });
    service.dismiss();
    expect(service.view().session).toBeNull();
    await service.shutdown();
  });

  test("Esc while the code is shown cancels and returns to the idle view; session ids increase", async () => {
    const { service, endpoint } = makeService();
    const changes: number[] = [];
    service.onChange(() => changes.push(1));
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    const selfId = service.view().selfId!;
    const remote = incomingFrom(endpoint, selfId);
    await rawRequest(remote, encodePairMessage({ op: "pair-hello" }));
    const firstId = service.view().session!.id;
    service.cancel();
    expect(service.view().session).toBeNull();
    await waitFor(() => remote.closeInfo() !== null, { message: "remote closed" });
    expect(remote.closeInfo()).toEqual({ byPeer: true, code: PAIR_CLOSE.cancelled, reason: "cancelled" });
    const again = incomingFrom(endpoint, selfId);
    await rawRequest(again, encodePairMessage({ op: "pair-hello" }));
    expect(service.view().session!.id).toBeGreaterThan(firstId);
    expect(changes.length).toBeGreaterThan(0);
    await service.shutdown();
  });
});

/**
 * Make `endpoint`'s dials reach a responder (the real one, over an in-memory
 * link) that lists this install and reports `agents`. `events` records each
 * close of a dialed connection, so a test can check what closed first.
 */
function answerDials(endpoint: FakeEndpoint, agents: RemoteAgent[], events: string[] = []): MemoryConnection[] {
  const served: MemoryConnection[] = [];
  endpoint.connectImpl = async (id) => {
    const link = createMemoryLink("00".repeat(32), id);
    served.push(link.b);
    void serveTrustedConnection(link.b, { setTimer: createFakeClock().setTimer, peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents, questions: [] }), log: () => {} });
    const conn = serviceConnection(link.a, PEER_ALPN);
    return {
      ...conn,
      close: (code, reason) => {
        events.push(`conn.close ${code} ${reason}`);
        conn.close(code, reason);
      },
    };
  };
  return served;
}

const REMOTE_AGENTS: RemoteAgent[] = [
  { id: "agent-r1", nickname: null, repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running", agentType: "worker", manager: null, createdEpoch: 1_700_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const },
];

// The Peers tab's Enter and remove prompt on a paired peer (SPEC §20.1).
describe("PeerService reconnectPeer and removePeer", () => {
  const ID_OTHER = "d4".repeat(32);

  test("reconnectPeer: refused inline while unbound; once bound it closes the link and redials now", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint, logs } = makeService();
    const served = answerDials(endpoint, REMOTE_AGENTS);
    expect(service.reconnectPeer(ID_REMOTE)).toBe("Peering is still starting; try again in a moment.");
    expect(endpoint.connects).toEqual([]);
    await service.bootIfPaired();
    await waitFor(() => service.view().links[0]?.connected === true, { message: "peer polled" });
    expect(service.reconnectPeer(ID_OTHER)).toBe("Not polled yet: its first poll starts within 5 s.");

    expect(service.reconnectPeer(ID_REMOTE)).toBeNull();
    expect(served[0]!.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.done, reason: "reconnecting" });
    expect(service.view().links[0]).toMatchObject({ connected: false, reconnecting: true, lastError: null });
    await waitFor(() => service.view().links[0]?.connected === true, { message: "reconnected" });
    expect(endpoint.connects).toEqual([ID_REMOTE, ID_REMOTE]);
    expect(logs).toContain(`peer link: reconnecting to Laptop C (${ID_REMOTE.slice(0, 10)}) on request: closing the connection and dialing again`);
    expect(logs.filter(line => line.includes("disconnected"))).toEqual([]);
    await service.shutdown();
  });

  test("removePeer: removes by the full id, re-reads the list and drops the link at once; a failure is returned", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    await addPeer({ id: ID_OTHER, name: "Desk" });
    const targets: string[] = [];
    let failure: Error | null = null;
    const { service, endpoint, logs } = makeService({
      removePeer: async (target) => {
        targets.push(target);
        if (failure) throw failure;
        return removePeer(target);
      },
    });
    const served = answerDials(endpoint, REMOTE_AGENTS);
    await service.bootIfPaired();
    await waitFor(() => service.view().links.every(link => link.connected) && service.view().links.length === 2, { message: "both polled" });

    failure = new Error("disk full");
    expect(await service.removePeer(ID_REMOTE)).toBe("Could not remove Laptop C: disk full");
    expect(service.view().peers.map(p => p.id)).toEqual([ID_REMOTE, ID_OTHER]);
    failure = null;

    expect(await service.removePeer(ID_REMOTE)).toBeNull();
    expect(targets).toEqual([ID_REMOTE, ID_REMOTE]);
    expect((await readPeers()).map(p => p.id)).toEqual([ID_OTHER]);
    expect(service.view().peers.map(p => p.id)).toEqual([ID_OTHER]);
    // No tick: the poller has already dropped it.
    expect(service.view().links.map(link => link.id)).toEqual([ID_OTHER]);
    expect(served[endpoint.connects.indexOf(ID_REMOTE)]!.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.done, reason: "removed" });
    expect(served[endpoint.connects.indexOf(ID_OTHER)]!.closeInfo()).toBeNull();
    expect(logs).toContain(`peer link: stopped polling Laptop C (${ID_REMOTE.slice(0, 10)}): no longer in peers.json`);

    expect(await service.removePeer(ID_REMOTE)).toBe(`${ID_REMOTE.slice(0, 10)} was already removed.`);
    await service.shutdown();
  });

  test("removePeer: a poll's peers.json read from before the removal does not bring the peer back", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    await addPeer({ id: ID_OTHER, name: "Desk" });
    // The next read returns `hold` instead, once.
    let hold: Promise<Peer[]> | null = null;
    const { service, endpoint, clock } = makeService({
      readPeers: () => {
        const held = hold;
        hold = null;
        return held ?? readPeers();
      },
    });
    answerDials(endpoint, REMOTE_AGENTS);
    await service.bootIfPaired();
    await waitFor(() => service.view().links.length === 2 && service.view().links.every(link => link.connected), { message: "both polled" });

    const stale = await readPeers();
    const read = gate<void>();
    hold = read.promise.then(() => stale);
    elapse(clock, PEER_POLL_INTERVAL_MS); // a tick, whose read is held with the old list
    await flushMicrotasks();
    expect(hold).toBeNull();
    expect(await service.removePeer(ID_REMOTE)).toBeNull();
    read.resolve();
    await flushMicrotasks();
    expect(service.view().peers.map(p => p.id)).toEqual([ID_OTHER]);
    expect(service.view().links.map(link => link.id)).toEqual([ID_OTHER]);
    expect(endpoint.connects.filter(id => id === ID_REMOTE)).toHaveLength(1);
    await service.shutdown();
  });
});

describe("PeerService at boot", () => {
  test.skipIf(process.platform !== "darwin" || process.env.IB_LIVE_CALLER !== "1")("classifies launchd from its kernel name when argv is unavailable", async () => {
    const readArgv0 = mock((_process: ProcessRecord) => null);
    expect(await remoteStartDenialAtStartup({
      stdinTTY: true, stdoutTTY: true, env: {}, cwd: "/", pid: 1,
      processes: { readTable: readProcessTable, readArgv0 },
      resolveCaller: async () => "no-agent",
    })).toBeNull();
    expect(readArgv0).toHaveBeenCalledWith(expect.objectContaining({ pid: 1, name: "launchd" }));
  });

  test.each([
    ["human", true, true, undefined, null],
    ["agent", true, true, undefined, "Only a human"],
    ["system coordinator", true, true, "/tmp/tmux-501/default,13,0", "inside tmux"],
    ["custom tmux directory", true, true, "/other/tmp/server,12,0", "inside tmux"],
    ["empty tmux variable", true, true, "", "inside tmux"],
    ["non-TTY input", false, true, undefined, "interactive terminal"],
    ["non-TTY output", true, false, undefined, "interactive terminal"],
    ["malformed tmux", true, true, "?", "inside tmux"],
    ["claude", true, true, undefined, "disabled under claude"],
    ["codex", true, true, undefined, "disabled under codex"],
    ["agy", true, true, undefined, "disabled under agy"],
    ["ancestry error", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["missing parent", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["kernel agent", true, true, undefined, "disabled under codex"],
    ["missing kernel name", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["empty argv0", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["early PID zero", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["cycle", true, true, undefined, "Cannot verify dashboard process ancestry"],
    ["damaged metadata", true, true, undefined, "Cannot verify"],
    ["resolver error", true, true, undefined, "Cannot verify"],
  ] as const)("classifies the %s dashboard once for the service lifetime", async (kind, stdinTTY, stdoutTTY, tmux, reason) => {
    let evidence = kind as string;
    const input = { stdinTTY, stdoutTTY, env: { TMUX: tmux }, cwd: "/app", pid: 30,
      processes: fixtureProcessAncestry(async () => {
        if (evidence === "ancestry error") throw new Error("process table unavailable");
        const parent = evidence === "missing parent" ? 999 : evidence === "early PID zero" ? 0 : evidence === "cycle" ? 30 : 1;
        const exe = ["claude", "codex", "agy"].includes(evidence) ? evidence : "Terminal";
        const kernel = evidence === "missing kernel name" ? "" : evidence === "kernel agent" ? "codex" : `${exe}-1.2.3`;
        const argv0 = evidence === "empty argv0" ? "" : `/Applications/My Apps/${exe}`;
        return new Map([
          [30, { pid: 30, ppid: 20, started: 1_795_262_460, name: "ib", argv0: "/bin/ib" }],
          [20, { pid: 20, ppid: 10, started: 1_795_262_460, name: "zsh", argv0: "/bin/zsh" }],
          [10, { pid: 10, ppid: parent, started: 1_795_262_460, name: kernel, argv0 }],
          [1, { pid: 1, ppid: 0, started: 1_795_262_460, name: "launchd" }],
        ]);
      }),
      resolveCaller: async (): Promise<"agent" | "no-agent" | "unverifiable"> => {
        if (evidence === "resolver error") throw new Error("unavailable");
        if (evidence === "damaged metadata") return "unverifiable";
        return evidence === "agent" ? "agent" : "no-agent";
      },
    };
    const decision = await remoteStartDenialAtStartup(input);
    // Redirected input is valid for a CLI send with a terminal on stdout.
    const sendDenial = await humanSendTerminalDenial(input);
    expect(sendDenial === null).toBe(kind === "human" || kind === "non-TTY input");
    if (tmux !== undefined) {
      expect(decision).toBe("Remote starts are disabled inside tmux");
      expect(sendDenial).toContain("run ib send from a terminal outside tmux");
      expect(await humanSendTerminalDenial(input, "local-send")).toBeNull();
    }
    const { service } = makeService({ remoteStartDenial: decision });
    if (reason === null) expect(decision).toBeNull();
    else expect(decision).toContain(reason);
    evidence = reason ? "human" : "agent";
    Object.assign(input, { stdinTTY: !!reason, stdoutTTY: !!reason, env: {} });
    const request = { repo: "app", type: "worker", prompt: "hello" };
    await expect(service.startRemoteAgent(ID_REMOTE, request)).rejects.toThrow(reason ?? "no longer paired");
  });

  test.each(["process table", "metadata"])("boots while the %s reader is pending and keeps a timeout denial after it finishes", async stage => {
    const table = new Map([[1, { pid: 1, ppid: 0, started: 1_795_262_460, name: "launchd" }]]);
    const release = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<AbortSignal>();
    let signal: AbortSignal;
    const clock = createFakeClock();
    const decision = remoteStartDenialAtStartup({
      stdinTTY: true, stdoutTTY: true, env: {}, cwd: "/", pid: 1,
      processes: fixtureProcessAncestry(async (abort) => {
        signal = abort;
        if (stage === "process table") {
          reading.resolve(abort);
          await release.promise;
        } else {
          clock.advance(1_500);
        }
        return table;
      }),
      resolveCaller: async () => {
        if (stage === "metadata") {
          reading.resolve(signal);
          await release.promise;
        }
        return "no-agent";
      },
    }, clock);
    const service = new PeerService(defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, decision, home));
    try {
      const observed = await reading.promise;
      await service.bootIfPaired();
      expect(service.remoteStartDenial).toBe("checking whether remote starts are allowed");
      const request = { repo: "app", type: "worker", prompt: "hello" };
      await expect(service.startRemoteAgent(ID_REMOTE, request)).rejects.toThrow("checking whether remote starts are allowed");
      const changes: (string | null)[] = [];
      service.onChange(() => changes.push(service.remoteStartDenial));
      clock.advance(stage === "process table" ? 1_999 : 499);
      await flushMicrotasks();
      expect(observed.aborted).toBe(false);
      expect(service.remoteStartDenial).toBe("checking whether remote starts are allowed");
      clock.advance(1);
      expect(await decision).toContain("timed out");
      expect(observed.aborted).toBe(true);
      release.resolve();
      await flushMicrotasks();
      expect(changes).toEqual([service.remoteStartDenial]);
      await expect(service.startRemoteAgent(ID_REMOTE, request)).rejects.toThrow("timed out");
    } finally { release.resolve(); await service.shutdown(); }
  });

  test("caches one denial when the reader succeeds at the deadline before the timer fires", async () => {
    const clock = createFakeClock();
    const table = Promise.withResolvers<Map<number, ProcessRecord>>();
    const resolveCaller = mock(async () => "no-agent" as const);
    const decision = remoteStartDenialAtStartup({
      stdinTTY: true, stdoutTTY: true, env: {}, cwd: "/", pid: 1,
      processes: fixtureProcessAncestry(() => table.promise),
      resolveCaller,
    }, clock);
    const { service } = makeService({ remoteStartDenial: decision });
    const changes: (string | null)[] = [];
    service.onChange(() => changes.push(service.remoteStartDenial));

    clock.jump(2_000);
    expect(clock.pending()).toBe(1);
    table.resolve(new Map([[1, { pid: 1, ppid: 0, started: 1_795_262_460, name: "launchd" }]]));
    const denial = await decision;
    expect(resolveCaller).toHaveBeenCalledTimes(1);
    expect(denial).toContain("timed out");
    expect(clock.pending()).toBe(0);
    clock.advance(0);
    await flushMicrotasks();
    expect(service.remoteStartDenial).toBe(denial);
    expect(changes).toEqual([denial]);
  });

  test.each(["caller denied", "local removal"])("pane and prompt reads open no stream while pending or after %s", async scenario => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      await expect(service.fetchPane(ID_REMOTE, { op: "coordinator-pane" }, 200)).rejects.toThrow("checking whether remote starts are allowed");
      await expect(service.fetchAgentPrompt(ID_REMOTE, "app", "worker")).rejects.toThrow("checking whether remote starts are allowed");
      decision.resolve(scenario === "caller denied" ? "Dashboard inside tmux" : null);
      await flushMicrotasks();
      if (scenario === "local removal") await writeFile(peersFile(), "[]");
      const refusal = scenario === "caller denied" ? "Dashboard inside tmux" : "Machine is no longer paired";
      await expect(service.fetchPane(ID_REMOTE, { op: "agent-pane", repo: "app", id: "worker" }, 200)).rejects.toThrow(refusal);
      await expect(service.fetchAgentPrompt(ID_REMOTE, "app", "worker")).rejects.toThrow(refusal);
      expect(open).not.toHaveBeenCalled();
    } finally {
      await service.shutdown();
    }
  });

  // The right-pane reads (plan Phase 8a), each with the replies of the responder below.
  const PROBE: AgentProbe = {
    lights: { cli: true, watchdog: true, tmux: false }, git: { cleanliness: "clean", head: "0123abc", commits: 2 },
    paths: { allowRead: ["/data"], allowWrite: [], deny: [] },
  };
  const CAPTURED = {
    main: { base: "a".repeat(40), patch: Buffer.from("the patch"), manager: null },
    manager: { base: "a".repeat(40), patch: Buffer.from("the patch"), manager: { ref: "agent/mgr", patch: Buffer.from("the manager's") } },
  };
  const rightPaneReads: Record<string, [(service: PeerService) => Promise<unknown>, unknown]> = {
    fetchAgentDiffText: [service => service.fetchAgentDiffText(ID_REMOTE, "app", "worker"), "the diff"],
    fetchAgentStatus: [service => service.fetchAgentStatus(ID_REMOTE, "app", "worker"), "the status"],
    fetchAgentLog: [service => service.fetchAgentLog(ID_REMOTE, "app", "worker", "proxy-log", null), { size: 12, window: null }],
    fetchAgentDenials: [service => service.fetchAgentDenials(ID_REMOTE, "app", "worker"), { total: 0, alerts: 0, denials: [] }],
    // The info panel's probe (plan Phase 9) has the same caller, pairing and link rules.
    fetchAgentProbe: [service => service.fetchAgentProbe(ID_REMOTE, "app", "worker"), PROBE],
    // So do `o` and `O` (plan Phase 10), both bases.
    "fetchAgentDiff main": [service => service.fetchAgentDiff(ID_REMOTE, "app", "worker", "main"), CAPTURED.main],
    "fetchAgentDiff manager": [service => service.fetchAgentDiff(ID_REMOTE, "app", "worker", "manager"), CAPTURED.manager],
  };
  const rightPaneReadNames = Object.keys(rightPaneReads);
  /** Dials reach a responder that answers each read. */
  function answerReads(endpoint: FakeEndpoint): void {
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer, peerName: async () => "paired",
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log() {},
        readDiffText: async () => ({ text: "the diff", cut: false }), readStatus: async () => ({ text: "the status", cut: false }),
        readLog: async () => ({ size: 12, window: null }), readDenials: async () => ({ total: 0, alerts: 0, denials: [] }),
        readProbe: async () => PROBE, captureDiff: async (_repo, _id, base) => CAPTURED[base],
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
  }

  test.each(rightPaneReadNames.flatMap(read => (["caller denied", "local removal"] as const).map(scenario => [read, scenario] as const)))(
    "%s opens no stream while the caller decision is pending or after %s", async (read, scenario) => {
      await addPeer({ id: ID_REMOTE, name: "Laptop C" });
      const decision = gate<string | null>();
      const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
      const connections = answerDials(endpoint, []);
      const [fetch] = rightPaneReads[read]!;
      try {
        await service.bootIfPaired();
        await waitFor(() => service.view().links[0]?.connected === true);
        const open = spyOn(connections[0]!.peer, "openBi");
        await expect(fetch(service)).rejects.toThrow("checking whether remote starts are allowed");
        decision.resolve(scenario === "caller denied" ? "Dashboard inside tmux" : null);
        await flushMicrotasks();
        if (scenario === "local removal") await writeFile(peersFile(), "[]");
        await expect(fetch(service)).rejects.toThrow(scenario === "caller denied" ? "Dashboard inside tmux" : "Machine is no longer paired");
        expect(open).not.toHaveBeenCalled();
      } finally {
        await service.shutdown();
      }
    });

  test.each(rightPaneReadNames)("%s needs the connected link, then reads the other side's answer", async read => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService();
    answerReads(endpoint);
    const [fetch, answer] = rightPaneReads[read]!;
    try {
      await expect(fetch(service)).rejects.toThrow("Machine is disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      expect(await fetch(service)).toEqual(answer);
    } finally {
      await service.shutdown();
    }
  });

  test("one ib watch counts a peer's right-pane reads across its connections: past 2 the read is refused with busy", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const held = gate<void>();
    let started = 0;
    // The first two reads run until `held` resolves; a third, if admitted, answers at once.
    const { service, endpoint } = makeService({ readStatus: async () => {
      if (++started <= 2) await held.promise;
      return { text: "the status", cut: false };
    } });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conns = [0, 1, 2].map(() => incomingFrom(endpoint, service.view().selfId!, PEER_ALPN));
    const status = new TextEncoder().encode(JSON.stringify({ op: "agent-status", repo: "app", id: "worker" }));
    const shown = (reply: Uint8Array | Error) => reply instanceof Error ? `Error: ${reply.message}` : new TextDecoder().decode(reply);
    try {
      const admitted = [rawRequest(conns[0]!, status), rawRequest(conns[1]!, status)];
      await waitFor(() => started === 2, { message: "a read running on each of two connections" });
      expect(shown(await rawRequest(conns[2]!, status))).toBe(JSON.stringify({ op: "error", reason: "busy, try again" }));
      held.resolve();
      expect((await Promise.all(admitted)).map(reply => JSON.parse(shown(reply)).op)).toEqual(["agent-status", "agent-status"]);
      expect(started).toBe(2);
    } finally {
      for (const conn of conns) conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("ib watch answers a peer's agent-probe with its readProbe, under the same slots: a third concurrent read is busy", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const held = gate<void>();
    const asked: [string, string][] = [];
    const { service, endpoint } = makeService({ readProbe: async (repo, id) => {
      asked.push([repo, id]);
      await held.promise;
      return PROBE;
    }, readStatus: async () => ({ text: "the status", cut: false }) });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const encode = (request: unknown) => new TextEncoder().encode(JSON.stringify(request));
    const shown = (reply: Uint8Array | Error) => reply instanceof Error ? `Error: ${reply.message}` : new TextDecoder().decode(reply);
    try {
      const probes = [rawRequest(conn, encode({ op: "agent-probe", repo: "app", id: "worker" })), rawRequest(conn, encode({ op: "agent-probe", repo: "app", id: "other" }))];
      await waitFor(() => asked.length === 2, { message: "two probes running" });
      expect(shown(await rawRequest(conn, encode({ op: "agent-status", repo: "app", id: "worker" })))).toBe(JSON.stringify({ op: "error", reason: "busy, try again" }));
      held.resolve();
      expect((await Promise.all(probes)).map(reply => JSON.parse(shown(reply)))).toEqual([{ op: "agent-probe", ...PROBE }, { op: "agent-probe", ...PROBE }]);
      // Both probes reached the reader; two concurrent requests can arrive in either order.
      expect([...asked].sort()).toEqual([["app", "other"], ["app", "worker"]]);
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("dashboard lifecycle commands require the startup human decision before opening a stream", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      const request = { action: "merge" as const, repo: "app", id: "worker" };
      await expect(service.runRemoteLifecycle(ID_REMOTE, request)).rejects.toThrow("checking whether remote merge is allowed");
      decision.resolve("Only a human can start an agent on another machine");
      await flushMicrotasks();
      await expect(service.runRemoteLifecycle(ID_REMOTE, request)).rejects.toThrow("Only a human can merge an agent on another machine");
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("a CLI lifecycle handoff names the peer by its clean name; a dashboard command by its stored name", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { AmbiguousRemoteRehire } = await import("./remote-lifecycle");
    const { service, endpoint } = makeService();
    const request = { action: "rehire" as const, id: "former" };
    try {
      // The CLI's errors are agent-visible; the dashboard's notices show the display name.
      await expect(service.runRemoteLifecycle(ID_REMOTE, request, "handoff")).rejects.toThrow("laptop-c is disconnected");
      await expect(service.runRemoteLifecycle(ID_REMOTE, { action: "retire", repo: "app", id: "worker" }, "dashboard"))
        .rejects.toThrow("Laptop C is disconnected");
      endpoint.connectImpl = async id => {
        const link = createMemoryLink("00".repeat(32), id);
        void serveTrustedConnection(link.b, {
          setTimer: createFakeClock().setTimer, peerName: async () => "paired", log() {},
          snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
          lifecycle: async () => { throw new AmbiguousRemoteRehire("'former' matches several agents", [{ repo: "app", id: "a-1" }, { repo: "web", id: "w-1" }]); },
        });
        return serviceConnection(link.a, PEER_ALPN);
      };
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      await expect(service.runRemoteLifecycle(ID_REMOTE, request, "handoff"))
        .rejects.toThrow("'former' matches several agents; use laptop-c/app/a-1 or laptop-c/web/w-1");
    } finally { await service.shutdown(); }
  });

  test("paired dashboards exchange merge replies before delayed push success or failure, with no event when skipped", async () => {
    const requesterId = "a1".repeat(32);
    const repo = join(home, "app");
    const lifecycle = await lifecycleFixture(repo);
    let requesterPairedOnHost = true;
    function dashboard(id: string, other: string, remoteLifecycle?: typeof lifecycle) {
      return makeService({
        loadIdentity: async () => ({ id, secretKey: new Uint8Array(32) }),
        acquireLock: async () => ({ acquired: true }),
        releaseLock: async () => {},
        readPeers: async () => other === requesterId && !requesterPairedOnHost
          ? [] : [{ id: other, name: other === requesterId ? "Requester" : "Studio", pairedAt: "" }],
        remoteLifecycle,
      });
    }
    const local = dashboard(requesterId, ID_REMOTE);
    const remote = dashboard(ID_REMOTE, requesterId, lifecycle);
    const dials: MemoryConnection[] = [];
    function connectDashboards(dialer: FakeEndpoint, receiver: FakeEndpoint, from: string, to: string) {
      dialer.connectImpl = async id => {
        expect(id).toBe(to);
        const link = createMemoryLink(from, id);
        dials.push(link.a);
        receiver.push({ accept: async () => serviceConnection(link.b, PEER_ALPN) });
        return serviceConnection(link.a, PEER_ALPN);
      };
    }
    connectDashboards(local.endpoint, remote.endpoint, requesterId, ID_REMOTE);
    connectDashboards(remote.endpoint, local.endpoint, ID_REMOTE, requesterId);
    const dialRequester = remote.endpoint.connectImpl;
    // The merge host's poller hasn't connected to the requester. Its push
    // notification can use a one-shot trusted connection in that direction.
    remote.endpoint.connectImpl = async id => {
      remote.endpoint.connectImpl = dialRequester;
      throw new Error(`No standing link to ${id}`);
    };
    const request = { action: "merge", repo: "app", id: "worker" } as const;
    const result = { ok: true, exitCode: 0, stdout: "Merge committed", stderr: "Could not remove the worktree" };
    try {
      await remote.service.bootIfPaired();
      await local.service.bootIfPaired();
      await waitFor(() => local.service.view().links[0]?.connected === true);
      expect(remote.service.view().links[0]?.connected).toBe(false);
      for (const failure of [undefined, "origin: ! [rejected] main -> main (fetch first)"]) {
        const push = gate<{ report: string; failure?: string }>();
        lifecycle.mergeAgent.mockImplementationOnce(async (_agent, cwd, options) => {
          expect(cwd).toBe(repo);
          expect(options?.onBackgroundPush).toBeFunction();
          options!.onBackgroundPush!(push.promise);
          return result;
        });
        const { backgroundPush, ...reply } = await local.service.runRemoteLifecycle(ID_REMOTE, request);
        expect(reply).toEqual({ output: result.stderr, warnings: result.stderr });
        expect(lifecycle.notice.mock.calls.at(-1)).toEqual(["Requester merged worker in App", "info"]);
        expect(backgroundPush).toBeInstanceOf(Promise);
        let completed = false;
        void backgroundPush!.then(() => { completed = true; });
        await flushMicrotasks();
        expect(completed).toBe(false);
        push.resolve(failure ? { report: `✗ ${failure}`, failure } : { report: "✓ origin: pushed main" });
        expect(await backgroundPush).toEqual(failure ? { status: "failed", failure } : { status: "pushed" });
        if (failure) expect(lifecycle.notice.mock.calls.at(-1)).toEqual([`Requester merged worker in App · push failed: ${failure}`, "error"]);
      }
      lifecycle.mergeAgent.mockResolvedValueOnce(result);
      expect(await local.service.runRemoteLifecycle(ID_REMOTE, request)).toEqual({ output: result.stderr, warnings: result.stderr });

      const failure = "origin: rejected";
      lifecycle.mergeAgent.mockImplementationOnce(async (_agent, _cwd, options) => {
        expect(options?.onBackgroundPush).toBeUndefined();
        return { ...result, stdout: `Merged and could not push\n✗ ${failure}`, pushFailure: failure };
      });
      expect(await local.service.runRemoteLifecycle(ID_REMOTE, request, "handoff")).toEqual({
        output: `${result.stderr}\nMerged and could not push\n✗ ${failure}`, pushFailure: failure, warnings: result.stderr,
      });

      lifecycle.mergeAgent.mockRejectedValueOnce(new Error("Merge failed before landing"));
      await expect(local.service.runRemoteLifecycle(ID_REMOTE, request)).rejects.toThrow("Merge failed before landing");

      for (const throws of [false, true]) {
        const cleanupError = "Merge completed, but sealed-record cleanup failed";
        const push = gate<{ report: string }>();
        lifecycle.mergeAgent.mockImplementationOnce(async (_agent, _cwd, options) => {
          options!.onBackgroundPush!(push.promise);
          if (throws) throw new Error(cleanupError);
          return { ...result, ok: false, exitCode: 1, stderr: cleanupError };
        });
        const reply = await local.service.runRemoteLifecycle(ID_REMOTE, request);
        expect(reply.cleanupError).toBe(cleanupError);
        expect(lifecycle.notice.mock.calls.at(-1)).toEqual([`Requester merged worker in App · cleanup failed: ${cleanupError}`, "error"]);
        if (throws) {
          // A reverse connection drops during delivery. The merge request's
          // connection stays up, so a fresh reverse dial can deliver the event.
          expect(remote.service.reconnectPeer(requesterId)).toBeNull();
          await waitFor(() => remote.service.view().links[0]?.connected === true);
          const reverse = dials.at(-1)!;
          const open = spyOn(reverse, "openBi").mockImplementationOnce(async () => {
            reverse.close(PEER_CLOSE.done, "reverse link dropped");
            throw new Error("reverse link dropped");
          });
          const count = dials.length;
          push.resolve({ report: "✓ origin: pushed main" });
          expect(await reply.backgroundPush).toEqual({ status: "pushed" });
          expect(open).toHaveBeenCalledTimes(1);
          expect(dials).toHaveLength(count + 1);
          expect(dials[0]!.closeInfo()).toBeNull();
        } else {
          push.resolve({ report: "✓ origin: pushed main" });
          expect(await reply.backgroundPush).toEqual({ status: "pushed" });
        }
      }

      // Unpair on the host while a new reverse connection is dialing. The
      // requester still trusts the host, so only the sender's recheck stops it.
      const dialing = gate<void>();
      const unblockDial = gate<void>();
      const push = gate<{ report: string }>();
      let openNotification: ReturnType<typeof spyOn> | undefined;
      remote.endpoint.connectImpl = async id => {
        dialing.resolve();
        await unblockDial.promise;
        const conn = await dialRequester(id);
        openNotification = spyOn(dials.at(-1)!, "openBi");
        return conn;
      };
      lifecycle.mergeAgent.mockImplementationOnce(async (_agent, _cwd, options) => {
        options!.onBackgroundPush!(push.promise);
        return result;
      });
      const unpaired = await local.service.runRemoteLifecycle(ID_REMOTE, request);
      push.resolve({ report: "✓ origin: pushed main" });
      await dialing.promise;
      requesterPairedOnHost = false;
      unblockDial.resolve();
      await waitFor(() => openNotification !== undefined && dials.at(-1)?.closeInfo() !== null);
      expect(openNotification).not.toHaveBeenCalled();
      expect(dials[0]!.closeInfo()).toBeNull();
      local.clock.advance(10 * 60_000);
      expect(await unpaired.backgroundPush).toEqual({ status: "unavailable" });
    } finally {
      for (const conn of dials) conn.close(PEER_CLOSE.done, "done");
      await Promise.all([local.service.shutdown(), remote.service.shutdown()]);
    }
  });

  test("only a push from the verified peer for the exact request survives early delivery", async () => {
    const other = "b2".repeat(32);
    await addPeer({ id: ID_REMOTE, name: "Studio" });
    await addPeer({ id: other, name: "Other paired machine" });
    const { service, endpoint, clock } = makeService();
    const request = { action: "merge", repo: "app", id: "worker" } as const;
    let dialed: MemoryConnection;
    let received = gate<string>();
    let reply = gate<{ output: string; backgroundPush?: Promise<MergePushResult> }>();
    endpoint.connectImpl = async id => {
      if (id !== ID_REMOTE) throw new Error("Other machine is not dialing");
      const link = createMemoryLink(service.view().selfId!, id);
      dialed = link.a;
      void serveTrustedConnection(link.b, {
        setTimer: clock.setTimer, peerName: async () => "Requester", log() {},
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
        lifecycle: async ({ pushToken }) => {
          received.resolve(pushToken!);
          return reply.promise;
        },
        notifyMergePush: async () => {},
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    await service.bootIfPaired();
    const self = service.view().selfId!;
    const sender = incomingFrom(endpoint, self, PEER_ALPN);
    const wrongPeer = createMemoryLink(other, self);
    endpoint.push({ accept: async () => serviceConnection(wrongPeer.b, PEER_ALPN) });
    try {
      await waitFor(() => service.view().links.some(link => link.id === ID_REMOTE && link.connected));
      const lifecycle = service.runRemoteLifecycle(ID_REMOTE, request);
      const token = await received.promise;
      const pushed = { token, repo: request.repo, id: request.id, status: "pushed" } as const;
      await requestMergePush(wrongPeer.a, pushed, clock.setTimer);
      await requestMergePush(sender, { ...pushed, repo: "other" }, clock.setTimer);
      await requestMergePush(sender, { ...pushed, id: "another" }, clock.setTimer);
      await requestMergePush(sender, { ...pushed, token: crypto.randomUUID() }, clock.setTimer);
      const failure = { status: "failed", failure: "origin: rejected" } as const;
      await requestMergePush(sender, { ...pushed, ...failure }, clock.setTimer);
      const later = gate<MergePushResult>();
      reply.resolve({ output: "", backgroundPush: later.promise });
      expect(await (await lifecycle).backgroundPush).toEqual(failure);

      received = gate<string>();
      reply = gate();
      const skipped = service.runRemoteLifecycle(ID_REMOTE, request);
      await requestMergePush(sender, { ...pushed, token: await received.promise }, clock.setTimer);
      reply.resolve({ output: "" });
      expect(await skipped).toEqual({ output: "" });

      received = gate<string>();
      reply = gate();
      const rejected = service.runRemoteLifecycle(ID_REMOTE, request);
      await requestMergePush(sender, { ...pushed, token: await received.promise }, clock.setTimer);
      reply.reject(new Error("Merge refused"));
      await expect(rejected).rejects.toThrow("Merge refused");

      received = gate<string>();
      reply = gate();
      const expires = service.runRemoteLifecycle(ID_REMOTE, request);
      const expiredToken = await received.promise;
      reply.resolve({ output: "", backgroundPush: later.promise });
      const expiredPush = (await expires).backgroundPush;
      clock.advance(10 * 60_000);
      expect(await expiredPush).toEqual({ status: "unavailable" });
      await requestMergePush(sender, { ...pushed, token: expiredToken }, clock.setTimer);

      received = gate<string>();
      reply = gate();
      const pending = service.runRemoteLifecycle(ID_REMOTE, request);
      await received.promise;
      reply.resolve({ output: "", backgroundPush: later.promise });
      const pendingPush = (await pending).backgroundPush;
      dialed!.close(PEER_CLOSE.done, "connection lost");
      expect(await pendingPush).toEqual({ status: "unavailable" });
      later.resolve({ status: "pushed" });
    } finally {
      sender.close(PEER_CLOSE.done, "done");
      wrongPeer.a.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  // Plan Phase 10: `N`, `!` and `r` on a remote agent, in the dashboard's
  // words for each, and the candidates read under the reassign's.
  test("nickname, nuke, reassign and the reassign candidates read require the startup human decision before opening a stream", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService({ remoteStartDenial: "Only a human can start an agent on another machine" });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      const target = { repo: "app", id: "worker" };
      await expect(service.runRemoteLifecycle(ID_REMOTE, { ...target, action: "nickname", nickname: "scout" }))
        .rejects.toThrow("Only a human can nickname an agent on another machine");
      await expect(service.runRemoteLifecycle(ID_REMOTE, { ...target, action: "nuke" })).rejects.toThrow("Only a human can nuke an agent on another machine");
      await expect(service.runRemoteLifecycle(ID_REMOTE, { ...target, action: "reassign", manager: null }))
        .rejects.toThrow("Only a human can reassign an agent on another machine");
      await expect(service.fetchReassignCandidates(ID_REMOTE, "app", "worker")).rejects.toThrow("Only a human can reassign an agent on another machine");
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("a CLI handoff of nickname, nuke or reassign is refused before a stream opens, though handoffs skip the caller decision", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService({ remoteStartDenial: "inside tmux" });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      const target = { repo: "app", id: "worker" };
      for (const request of [{ ...target, action: "nickname" as const, nickname: null }, { ...target, action: "nuke" as const }, { ...target, action: "reassign" as const, manager: "lead" }]) {
        await expect(service.runRemoteLifecycle(ID_REMOTE, request, "handoff")).rejects.toThrow(`Remote ${request.action} runs only from the ib watch dashboard`);
      }
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("the reassign candidates read needs the pairing and the connected link", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service } = makeService();
    try {
      await expect(service.fetchReassignCandidates(ID_REMOTE, "app", "worker")).rejects.toThrow("Laptop C is disconnected");
      await writeFile(peersFile(), "[]");
      await expect(service.fetchReassignCandidates(ID_REMOTE, "app", "worker")).rejects.toThrow("Machine is no longer paired");
    } finally { await service.shutdown(); }
  });

  test("a verified CLI handoff uses the connected stream even when dashboard sends are denied", async () => {
    const { textHeader } = await import("./peer-outbox");
    const header = textHeader({ kind: "agent", agent: "helper" }, "hi", { kind: "user" });
    const { service, endpoint } = makeService({ remoteStartDenial: "inside tmux" });
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const received: string[] = [];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer, peerName: async () => "paired",
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log() {},
        receiveMessage: async message => { received.push(message.id); },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await expect(service.sendRemoteMessage(ID_REMOTE, header, "handoff")).rejects.toThrow("disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      await expect(service.sendRemoteMessage(ID_REMOTE, header)).rejects.toThrow("inside tmux");
      let alive = true;
      const name = service["peerName"].bind(service);
      const pairing = spyOn(service as any, "peerName").mockImplementation(async () => {
        const paired = await name(ID_REMOTE); alive = false; return paired;
      });
      try {
        await expect(service.sendRemoteMessage(ID_REMOTE, header, "handoff", {
          verifyClient() { if (!alive) throw Error("client exited"); },
        })).rejects.toThrow("client exited");
        expect(received).toEqual([]);
      } finally { pairing.mockRestore(); }
      expect(await service.sendRemoteMessage(ID_REMOTE, header, "handoff")).toBe(header.id);
      await writeFile(peersFile(), "[]");
      await expect(service.sendRemoteMessage(ID_REMOTE, header, "handoff")).rejects.toThrow("no longer paired");
      expect(received).toEqual([header.id]);
    } finally { await service.shutdown(); }
  });

  test("startRemoteAgent uses the connected peer stream and honors local unpairing before the next poll", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService();
    const starts: unknown[] = [];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer,
        peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log: () => {},
        startAgent: async request => { starts.push(request); return "my-agent"; },
        startAgentWithFiles: async (header, _peer, _name, body) => {
          starts.push({ ...header, body: new TextDecoder().decode(await body.read(16)) });
          return "with-files";
        },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    const request = { repo: "app", type: "worker", prompt: "hello" };
    const files = [{ name: "a.txt", size: 3, sha256: "0".repeat(64), spellings: ["./a.txt"] }];
    const filesDir = join(home, "outgoing");
    await mkdir(filesDir);
    await writeFile(join(filesDir, "0"), "abc");
    try {
      await expect(service.startRemoteAgent(ID_REMOTE, request)).rejects.toThrow("disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      expect(await service.startRemoteAgent(ID_REMOTE, request)).toBe("my-agent");
      expect(await service.startRemoteAgent(ID_REMOTE, { ...request, files }, { filesDir })).toBe("with-files");
      await writeFile(peersFile(), "[]");
      await expect(service.startRemoteAgent(ID_REMOTE, request)).rejects.toThrow("no longer paired");
      expect(starts).toEqual([{ op: "new-agent", ...request }, { op: "new-agent", ...request, files, body: "abc" }]);
      expect(endpoint.connects).toEqual([ID_REMOTE]);
    } finally {
      await service.shutdown();
    }
  });

  test("an outbound send or start with files logs one line when its transfer starts and one when it ends; one without files logs none", async () => {
    const { textHeader } = await import("./peer-outbox");
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint, logs } = makeService();
    /** Read a request's bodies through FIN: the sender has reported every byte by then. */
    const drain = async (body: { read(limit: number): Promise<Uint8Array> }) => { while ((await body.read(16)).length); };
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer, peerName: async () => "paired", log: () => {},
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
        startAgentWithFiles: async (_header, _peer, _name, body) => { await drain(body); return "with-files"; },
        receiveMessage: async (header, _peer, _name, body) => {
          if (body) await drain(body);
          if (header.files.length) throw new Error("Agent not found: helper");
        },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    const files = [{ name: "a.txt", size: 3, sha256: "0".repeat(64), spellings: ["./a.txt"] }];
    const filesDir = join(home, "outgoing");
    await mkdir(filesDir);
    await writeFile(join(filesDir, "0"), "abc");
    const peer = `Laptop C (${ID_REMOTE.slice(0, 10)})`;
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const progress: number[] = [];
      const header = textHeader({ kind: "agent", agent: "helper" }, "hi", { kind: "user" });
      expect(await service.sendRemoteMessage(ID_REMOTE, header, "handoff")).toBe(header.id);
      expect(logs.filter(line => line.includes("transfer"))).toEqual([]);
      expect(await service.startRemoteAgent(ID_REMOTE, { repo: "app", type: "worker", prompt: "use ./a.txt", files }, { filesDir, onProgress: bytes => progress.push(bytes) })).toBe("with-files");
      // The caller's own progress callback still sees every report.
      expect(progress.at(-1)).toBe(3);
      await expect(service.sendRemoteMessage(ID_REMOTE, { ...textHeader({ kind: "agent", agent: "helper" }, "read ./a.txt", { kind: "user" }), files }, "handoff", { filesDir }))
        .rejects.toThrow("Agent not found: helper");
      expect(logs.filter(line => line.includes("transfer"))).toEqual([
        `peer link: transfer started: new-agent to ${peer}: 1 file, 3 bytes`,
        `peer link: transfer ok: new-agent to ${peer}: 3 of 3 bytes in 0.0 s, 2.9 KB/s`,
        `peer link: transfer started: send to ${peer}: 1 file, 3 bytes`,
        `peer link: transfer failed (Agent not found: helper): send to ${peer}: 3 of 3 bytes in 0.0 s, 2.9 KB/s`,
      ]);
    } finally {
      await service.shutdown();
    }
  });

  test("acknowledgeRemoteQuestion waits for the startup human decision, needs the connected link, then asks the peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const acks: unknown[][] = [];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer,
        peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log: () => {},
        acknowledgeQuestion: async (repo, questionId) => { acks.push([repo, questionId]); },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await expect(service.acknowledgeRemoteQuestion(ID_REMOTE, "app", "q-1")).rejects.toThrow("checking whether remote acknowledge is allowed");
      decision.resolve(null);
      await flushMicrotasks();
      await expect(service.acknowledgeRemoteQuestion(ID_REMOTE, "app", "q-1")).rejects.toThrow("Laptop C is disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      await service.acknowledgeRemoteQuestion(ID_REMOTE, "app", "q-1");
      expect(acks).toEqual([["app", "q-1"]]);
    } finally {
      await service.shutdown();
    }
  });

  test("remotePermissions waits for the startup human decision, needs the connected link, then asks the peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const requests: unknown[] = [];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer,
        peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log: () => {},
        permissions: async request => { requests.push(request); return { canSpawnChildren: true }; },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    const read = { repo: "app", id: "worker" };
    try {
      await expect(service.remotePermissions(ID_REMOTE, read)).rejects.toThrow("checking whether remote permission changes are allowed");
      decision.resolve(null);
      await flushMicrotasks();
      await expect(service.remotePermissions(ID_REMOTE, read)).rejects.toThrow("Laptop C is disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      expect(await service.remotePermissions(ID_REMOTE, { ...read, allow: "Read" })).toEqual({ canSpawnChildren: true });
      expect(requests).toEqual([{ ...read, allow: "Read" }]);
    } finally {
      await service.shutdown();
    }
  });

  test("a denied dashboard opens no stream for remotePermissions", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService({ remoteStartDenial: "Only a human can start an agent on another machine" });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      await expect(service.remotePermissions(ID_REMOTE, { repo: "app", id: "worker", canSpawnChildren: true }))
        .rejects.toThrow("Only a human can change an agent's permissions on another machine");
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("sendRemoteEsc waits for the startup human decision, needs the pairing and the connected link, then asks the peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const requests: unknown[] = [];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer,
        peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log: () => {},
        sendAgentEsc: async request => { requests.push(request); },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await expect(service.sendRemoteEsc(ID_REMOTE, { repo: "app", id: "worker" })).rejects.toThrow("checking whether remote sends are allowed");
      decision.resolve(null);
      await flushMicrotasks();
      await expect(service.sendRemoteEsc("cd".repeat(32), { repo: "app", id: "worker" })).rejects.toThrow("Machine is no longer paired");
      await expect(service.sendRemoteEsc(ID_REMOTE, { repo: "app", id: "worker" })).rejects.toThrow("Laptop C is disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      await service.sendRemoteEsc(ID_REMOTE, { repo: "app", id: "worker" });
      expect(requests).toEqual([{ repo: "app", id: "worker" }]);
    } finally {
      await service.shutdown();
    }
  });

  test("takeRemoteSnapshot and its note wait for the startup human decision, need the pairing and the connected link, then ask the peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const decision = gate<string | null>();
    const { service, endpoint } = makeService({ remoteStartDenial: decision.promise });
    const requests: unknown[] = [];
    const reply = { name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "WAITING in last 15 lines", capture: "pane\n" };
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer,
        peerName: async () => "paired", snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }), log: () => {},
        takeSnapshot: async request => { requests.push(request); return { ...reply, reply: encodeSnapshotReply(reply, reply.capture) }; },
        saveSnapshotNote: async request => { requests.push(request); },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await expect(service.takeRemoteSnapshot(ID_REMOTE, "app", "worker", 80)).rejects.toThrow("checking whether remote snapshots are allowed");
      await expect(service.saveRemoteSnapshotNote(ID_REMOTE, "app", "worker", reply.name, "n")).rejects.toThrow("checking whether remote snapshots are allowed");
      decision.resolve(null);
      await flushMicrotasks();
      await expect(service.takeRemoteSnapshot("cd".repeat(32), "app", "worker", 80)).rejects.toThrow("Machine is no longer paired");
      await expect(service.takeRemoteSnapshot(ID_REMOTE, "app", "worker", 80)).rejects.toThrow("Laptop C is disconnected");
      await expect(service.saveRemoteSnapshotNote(ID_REMOTE, "app", "worker", reply.name, "n")).rejects.toThrow("Laptop C is disconnected");
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      expect(await service.takeRemoteSnapshot(ID_REMOTE, "app", "worker", 80)).toEqual(reply);
      await service.saveRemoteSnapshotNote(ID_REMOTE, "app", "worker", reply.name, "a note");
      expect(requests).toEqual([{ repo: "app", id: "worker", width: 80 }, { repo: "app", id: "worker", name: reply.name, note: "a note" }]);
    } finally {
      await service.shutdown();
    }
  });

  test("a denied dashboard opens no stream for takeRemoteSnapshot or its note", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService({ remoteStartDenial: "Only a human can start an agent on another machine" });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      const denial = "Only a human can save a snapshot of an agent on another machine";
      await expect(service.takeRemoteSnapshot(ID_REMOTE, "app", "worker", 80)).rejects.toThrow(denial);
      await expect(service.saveRemoteSnapshotNote(ID_REMOTE, "app", "worker", "snapshot-2026-11-27T10-11-12-345Z-waiting", "n")).rejects.toThrow(denial);
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("ib watch answers a peer's agent-snapshot and its note with its providers, under the right-pane reads' slots", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const held = gate<void>();
    const asked: unknown[] = [];
    const reply = { name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "r", capture: "pane\n" };
    const { service, endpoint } = makeService({
      takeSnapshot: async request => { asked.push(request); await held.promise; return { ...reply, reply: encodeSnapshotReply(reply, reply.capture) }; },
      saveSnapshotNote: async request => { asked.push(request); },
    });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const encode = (request: unknown) => new TextEncoder().encode(JSON.stringify(request));
    const shown = (bytes: Uint8Array | Error) => bytes instanceof Error ? `Error: ${bytes.message}` : new TextDecoder().decode(bytes);
    try {
      const snapshots = [rawRequest(conn, encode({ op: "agent-snapshot", repo: "app", id: "worker", width: 80 })), rawRequest(conn, encode({ op: "agent-snapshot", repo: "app", id: "other", width: 80 }))];
      await waitFor(() => asked.length === 2, { message: "two snapshots running" });
      expect(shown(await rawRequest(conn, encode({ op: "agent-snapshot-note", repo: "app", id: "worker", name: reply.name, note: "n" }))))
        .toBe(JSON.stringify({ op: "error", reason: "busy, try again" }));
      held.resolve();
      expect((await Promise.all(snapshots)).map(bytes => JSON.parse(shown(bytes)))).toEqual([0, 1].map(() =>
        ({ op: "agent-snapshot", name: reply.name, state: "waiting", reason: "r", text: "State: waiting\nReason: r\n\npane\n" })));
      expect(JSON.parse(shown(await rawRequest(conn, encode({ op: "agent-snapshot-note", repo: "app", id: "worker", name: reply.name, note: "n" }))))).toEqual({ ok: true });
      // Both snapshots reached the provider, in either order (two concurrent requests), then the note.
      const byId = (a: unknown, b: unknown) => String((a as { id: string }).id).localeCompare(String((b as { id: string }).id));
      expect(asked.slice(0, 2).sort(byId)).toEqual([{ repo: "app", id: "other", width: 80 }, { repo: "app", id: "worker", width: 80 }]);
      expect(asked.slice(2)).toEqual([{ repo: "app", id: "worker", name: reply.name, note: "n" }]);
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("a denied dashboard opens no stream for sendRemoteEsc", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService({ remoteStartDenial: "Only a human can start an agent on another machine" });
    const connections = answerDials(endpoint, []);
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const open = spyOn(connections[0]!.peer, "openBi");
      await expect(service.sendRemoteEsc(ID_REMOTE, { repo: "app", id: "worker" })).rejects.toThrow("Only a human can send to another machine");
      expect(open).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("the owning watch renews the lease each poll and replaces the snapshot only on visible changes", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { writeRemoteAgents, renewLease } = defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null);
    const { service, endpoint, clock } = makeService({ writeRemoteAgents, renewLease });
    answerDials(endpoint, [{ ...REMOTE_AGENTS[0]!, repoName: "display only" }]);
    await service.bootIfPaired();
    const file = join(peerDir(), "remote-agents.json");
    try {
      await waitFor(() => service.view().links[0]?.connected === true, { message: "first snapshot" });
      const first = JSON.parse(await readFile(file, "utf8")).peers;
      expect(first).toEqual([{ id: ID_REMOTE, name: "Laptop C", connected: true, lastOkAt: clock.now(),
        agents: [{ repo: "app", id: "agent-r1", nickname: null, state: "running", repoName: "display only",
          repoPath: "/repos/app", manager: null, createdEpoch: 1_700_000_000, agentType: "worker", icon: "⚙",
          model: null, summary: "" }] }]);
      const original = await open(file);
      try {
        const inode = (await original.stat()).ino;
        expect(await readConnectedPeers()).toEqual(first);
        starts.set(process.pid, ME_START + 1);
        expect(await readConnectedPeers()).toEqual([]);
        starts.delete(process.pid); // ps is unavailable to the reader.
        await utimes(peerEndpointLockFile(), new Date(0), new Date(0));
        expect(await readConnectedPeers()).toEqual([]);
        starts.set(process.pid, ME_START); // watch uses its real process start.
        clock.advance(5000);
        await waitFor(() => service.view().links[0]?.lastOkAt === clock.now(), { message: "identical snapshot" });
        expect((await stat(file)).ino).toBe(inode);
        starts.delete(process.pid);
        expect(await readConnectedPeers()).toEqual(first);
        starts.set(process.pid, ME_START);
        expect(JSON.parse(await readFile(file, "utf8")).peers).toEqual(first);
        await service.shutdown();
        expect((await stat(file)).ino).not.toBe(inode);
        expect(JSON.parse(await original.readFile("utf8")).peers).toEqual(first);
        expect(JSON.parse(await readFile(file, "utf8")).peers[0].connected).toBe(false);
      } finally {
        await original.close();
      }
    } finally {
      await service.shutdown();
    }
  });

  test("binds when peers.json lists a peer, on both ALPNs, and starts polling it; a later dialog open does not rebind", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint, binds, logs } = makeService();
    answerDials(endpoint, REMOTE_AGENTS);
    await service.bootIfPaired();
    expect(service.view().status).toEqual({ kind: "listening" });
    expect(binds).toEqual([[PAIR_ALPN, PEER_ALPN]]);
    expect(await lockContents()).toBe(`${process.pid} ${ME_START}\n`);
    expect(logs).toContain("peering: binding at boot for 1 paired peer");
    expect(service.view().peers.map((p) => p.name)).toEqual(["Laptop C"]);

    await waitFor(() => service.view().links[0]?.connected === true, { message: "peer polled" });
    expect(service.view().links).toEqual([
      { id: ID_REMOTE, name: "Laptop C", connected: true, connectedAt: expect.any(Number), lastOkAt: expect.any(Number), lastError: null, coordinator: null, repos: [], agents: REMOTE_AGENTS, questions: [], reconnecting: false },
    ]);
    expect(endpoint.connects).toEqual([ID_REMOTE]);

    service.openDialog();
    await Bun.sleep(10);
    expect(binds.length).toBe(1);
    await service.shutdown();
  });

  test("with no peers (no file, or an empty list) nothing binds and the addon is never loaded", async () => {
    let loads = 0;
    irohAddonLoaderCtx.set(async () => {
      loads++;
      throw new Error("loaded");
    });
    const realBind = defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null).bindEndpoint;
    for (const setup of [async () => {}, async () => {
      await mkdir(peerDir(), { recursive: true });
      await writeFile(peersFile(), "[]\n");
    }]) {
      await setup();
      const { service, logs } = makeService({ bindEndpoint: realBind });
      await service.bootIfPaired();
      expect(service.view().status).toEqual({ kind: "idle" });
      expect(service.view().links).toEqual([]);
      expect(await lockContents()).toBeNull();
      expect(logs).toEqual([]);
    }
    expect(loads).toBe(0);
  });

  test("another live ib watch holds the lock: no bind, it is logged, and the status says so", async () => {
    alive.add(OTHER.pid);
    starts.set(OTHER.pid, OTHER.startEpoch);
    await mkdir(peerDir(), { recursive: true });
    await writeFile(peerEndpointLockFile(), `${OTHER.pid} ${OTHER.startEpoch}\n`);
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });

    const { service, endpoint, binds, logs } = makeService();
    await service.bootIfPaired();
    expect(service.view().status).toEqual({ kind: "disabled", ownerPid: OTHER.pid });
    expect(binds).toEqual([]);
    expect(logs).toContain(`peering disabled: ib watch pid ${OTHER.pid} owns the endpoint`);
    expect(await lockContents()).toBe(`${OTHER.pid} ${OTHER.startEpoch}\n`);
    await Bun.sleep(10);
    expect(endpoint.connects).toEqual([]);
    expect(service.view().links).toEqual([]);
    await service.shutdown();
  });

  test("bootIfPaired after shutdown does nothing: peers.json is not even read", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    let reads = 0;
    const { service, binds, logs } = makeService({
      readPeers: async () => {
        reads++;
        return readPeers();
      },
    });
    await service.shutdown();
    await service.bootIfPaired();
    expect(reads).toBe(0);
    expect(binds).toEqual([]);
    expect(service.view().status).toEqual({ kind: "idle" });
    expect(await lockContents()).toBeNull();
    expect(logs).toEqual([]);
  });

  test("a malformed peers.json binds nothing and shows its error", async () => {
    await mkdir(peerDir(), { recursive: true });
    await writeFile(peersFile(), "{");
    const { service, binds, logs } = makeService();
    await service.bootIfPaired();
    expect(service.view().status).toEqual({ kind: "idle" });
    expect(binds).toEqual([]);
    expect(service.view().peersError).toContain("not valid JSON");
    expect(logs.some((line) => line.startsWith("peering: not binding at boot:"))).toBe(true);
  });

  test("shutdown stops the poller before it closes the endpoint", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService();
    const events: string[] = [];
    const served = answerDials(endpoint, REMOTE_AGENTS, events);
    const close = endpoint.close.bind(endpoint);
    endpoint.close = async () => {
      events.push("endpoint.close");
      await close();
    };
    await service.bootIfPaired();
    await waitFor(() => service.view().links[0]?.connected === true, { message: "peer polled" });
    await service.shutdown();
    expect(events).toEqual([`conn.close ${PEER_CLOSE.done} shutting down`, "endpoint.close"]);
    expect(served[0]!.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.done, reason: "shutting down" });
    expect(service.view().links[0]).toMatchObject({ connected: false, agents: REMOTE_AGENTS });
  });

  test("a failed accept loop stops the poller with the endpoint", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint } = makeService();
    const served = answerDials(endpoint, REMOTE_AGENTS);
    await service.bootIfPaired();
    await waitFor(() => service.view().links[0]?.connected === true && endpoint.accepting, { message: "polled and accepting" });
    endpoint.failAccept(new Error("Endpoint.acceptNext: socket gone"));
    await waitFor(() => service.view().status.kind === "error", { message: "loop failed" });
    await waitFor(() => served[0]!.closeInfo() !== null, { message: "poller connection closed" });
    expect(service.view().links[0]?.connected).toBe(false);
    await service.shutdown();
  });
});

/** `clock.setTimer`, recording each timer and whether it is still armed. */
function recordTimers(clock: FakeClock) {
  const timers: Array<{ ms: number; fn: () => void; armed: boolean }> = [];
  const setTimer = (ms: number, fn: () => void): (() => void) => {
    const timer = { ms, fn, armed: true };
    timers.push(timer);
    const cancel = clock.setTimer(ms, () => {
      timer.armed = false;
      fn();
    });
    return () => {
      timer.armed = false;
      cancel();
    };
  };
  return { timers, setTimer };
}

describe("PeerService self-heal", () => {
  const SOCKET_GONE = "Endpoint.acceptNext: socket gone";
  const NOT_NEEDED = "peering: not retrying the bind: no paired peers and the Peers tab is hidden";
  const OWN_LOCK = `${process.pid} ${ME_START}\n`;
  const AT_CAP = "retrying every 60 s, not logging this error again until it changes";
  /** watch.log lines about retrying; each failure has exactly one, so there is no separate "retrying" line. */
  const retryLines = (logs: string[]) => logs.filter((line) => /retrying|recovered/.test(line));
  const recovered = (failures: number) =>
    `peering: recovered after ${failures} failure${failures === 1 ? "" : "s"}: the endpoint has stayed up for 60 s`;

  test("an accept-loop failure rebinds after 5 s, through the lock, and the poller runs again", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const first = new FakeEndpoint();
    const second = new FakeEndpoint();
    const { service, binds, logs, clock, calls } = makeService({}, [first, second]);
    answerDials(first, REMOTE_AGENTS);
    answerDials(second, REMOTE_AGENTS);
    await service.bootIfPaired();
    await waitFor(() => service.view().links[0]?.connected === true && first.accepting, { message: "polled and accepting" });

    first.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
    expect(service.view().status).toEqual({ kind: "error", message: `accept loop stopped: ${SOCKET_GONE}`, retryAt: clock.now() + 5_000 });
    expect(first.closeCalls).toBe(1);
    expect(await lockContents()).toBeNull();
    expect(service.view().links[0]?.connected).toBe(false);
    expect(logs).toContain(`peering: accept loop stopped: ${SOCKET_GONE}; closing the endpoint`);
    expect(logs).toContain(`peering: accept loop stopped: ${SOCKET_GONE}; retrying in 5 s`);

    const before = { ...calls };
    clock.advance(4_999);
    await flushMicrotasks();
    expect(calls).toEqual(before); // not due yet: no retry has started
    expect(retryAt(service)).toBe(clock.now() + 1);
    clock.advance(1);
    await waitFor(() => service.view().status.kind === "listening" && second.accepting, { message: "rebound" });
    expect(binds).toEqual([[PAIR_ALPN, PEER_ALPN], [PAIR_ALPN, PEER_ALPN]]);
    expect(await lockContents()).toBe(OWN_LOCK);
    await waitFor(() => service.view().links[0]?.connected === true, { message: "polled again" });
    expect(second.connects).toEqual([ID_REMOTE]);
    expect(retryLines(logs)).toEqual([`peering: accept loop stopped: ${SOCKET_GONE}; retrying in 5 s`]);
    clock.advance(60_000); // recovered once the rebind has stayed up for 60 s
    expect(retryLines(logs)).toEqual([`peering: accept loop stopped: ${SOCKET_GONE}; retrying in 5 s`, recovered(1)]);
    await service.shutdown();
    expect(second.closeCalls).toBe(1);
  });

  test("repeated bind failures back off 5, 10, 20, 40, 60, 60 s, one log line each; a bind that stays up resets it to 5 s", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const fail = (n: number) => new Error(`load: dlopen failed ${n}`);
    const endpoint = new FakeEndpoint();
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's dial stays pending
    const { service, binds, logs, clock, calls } = makeService({}, [fail(1), fail(2), fail(3), fail(4), fail(5), fail(6), endpoint]);
    await service.bootIfPaired();

    const waits: number[] = [];
    for (let failure = 1; failure <= 6; failure++) {
      await waitFor(() => retryAt(service) !== null, { message: `retry ${failure} armed` });
      expect(service.view().status).toMatchObject({ kind: "error", message: `load: dlopen failed ${failure}` });
      expect(await lockContents()).toBeNull();
      const wait = retryAt(service)! - clock.now();
      waits.push(wait / 1000);
      const before = { ...calls };
      clock.advance(wait - 1);
      await flushMicrotasks();
      expect(calls).toEqual(before);
      clock.advance(1);
      await waitFor(() => binds.length === failure + 1, { message: `bind ${failure + 1}` });
    }
    expect(waits).toEqual([5, 10, 20, 40, 60, 60]);
    await waitFor(() => service.view().status.kind === "listening" && endpoint.accepting, { message: "bound" });
    // Each failure is a different error, so each is logged, at the cap too.
    expect(retryLines(logs)).toEqual([
      "peering: could not bind the endpoint: load: dlopen failed 1; retrying in 5 s",
      "peering: could not bind the endpoint: load: dlopen failed 2; retrying in 10 s",
      "peering: could not bind the endpoint: load: dlopen failed 3; retrying in 20 s",
      "peering: could not bind the endpoint: load: dlopen failed 4; retrying in 40 s",
      `peering: could not bind the endpoint: load: dlopen failed 5; ${AT_CAP}`,
      `peering: could not bind the endpoint: load: dlopen failed 6; ${AT_CAP}`,
    ]);
    clock.advance(60_000);
    expect(retryLines(logs).at(-1)).toBe(recovered(6));

    endpoint.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => retryAt(service) !== null, { message: "retry after the loop failed" });
    expect(retryAt(service)! - clock.now()).toBe(5_000);
    await service.shutdown();
  });

  test("a permanent failure logs one line per attempt up to the 60 s cap, then only when the error changes", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const same = new Error("load: dlopen failed");
    const other = new Error("bind: address in use");
    const endpoint = new FakeEndpoint();
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's dial stays pending
    const script = [same, same, same, same, same, same, same, other, same, endpoint];
    const { service, binds, logs, clock } = makeService({}, script);
    await service.bootIfPaired();
    for (let failure = 1; failure <= 9; failure++) {
      await waitFor(() => retryAt(service) !== null, { message: `retry ${failure} armed` });
      clock.advance(retryAt(service)! - clock.now());
      await waitFor(() => binds.length === failure + 1, { message: `bind ${failure + 1}` });
    }
    await waitFor(() => service.view().status.kind === "listening" && endpoint.accepting, { message: "bound" });
    const selfId = service.view().selfId!;
    elapse(clock, 60_000);
    // Failures 6 and 7 repeat failure 5 at the cap: not logged. 8 differs, and 9 differs from 8.
    // The bind that ends a run of bind-stage failures is a change, so it is logged; its
    // recovery is logged once it has stayed up.
    expect(logs).toEqual([
      "peering: binding at boot for 1 paired peer",
      "peering: could not bind the endpoint: load: dlopen failed; retrying in 5 s",
      "peering: could not bind the endpoint: load: dlopen failed; retrying in 10 s",
      "peering: could not bind the endpoint: load: dlopen failed; retrying in 20 s",
      "peering: could not bind the endpoint: load: dlopen failed; retrying in 40 s",
      `peering: could not bind the endpoint: load: dlopen failed; ${AT_CAP}`,
      `peering: could not bind the endpoint: bind: address in use; ${AT_CAP}`,
      `peering: could not bind the endpoint: load: dlopen failed; ${AT_CAP}`,
      `peering: endpoint bound as ${selfId.slice(0, 10)}`,
      recovered(9),
    ]);
    await service.shutdown();
  });

  test("after a recovery, and after giving up, a failure matching the old quiet one is logged again at the cap", async () => {
    const same = new Error("load: dlopen failed");
    const atCap = `peering: could not bind the endpoint: load: dlopen failed; ${AT_CAP}`;
    const capLines = (logs: string[]) => logs.filter((line) => line === atCap).length;
    /** Let the pending retry fire, and wait for its bind to be called. */
    const fire = async (service: PeerService, binds: string[][], clock: FakeClock) => {
      const before = binds.length;
      await waitFor(() => retryAt(service) !== null, { message: `retry after bind ${before}` });
      clock.advance(retryAt(service)! - clock.now());
      await waitFor(() => binds.length === before + 1, { message: `bind ${before + 1}` });
    };

    // Recovery: five failures reach the cap (quiet), a rebind stays up 60 s, then five more.
    {
      await addPeer({ id: ID_REMOTE, name: "Laptop C" });
      const ep = new FakeEndpoint();
      ep.connectImpl = () => new Promise(() => {});
      const { service, binds, logs, clock } = makeService({}, [same, same, same, same, same, ep, same, same, same, same]);
      await service.bootIfPaired();
      for (let i = 0; i < 5; i++) await fire(service, binds, clock); // binds 2-5 fail, bind 6 is ep
      await waitFor(() => service.view().status.kind === "listening" && ep.accepting, { message: "bound" });
      expect(capLines(logs)).toBe(1);
      clock.advance(60_000);
      expect(logs).toContain(recovered(5));
      ep.failAccept(new Error(SOCKET_GONE)); // failure 1 of the new run
      for (let i = 0; i < 4; i++) await fire(service, binds, clock); // binds 7-10: failures 2-5
      await waitFor(() => retryAt(service) !== null, { message: "retry after bind 10" });
      expect(retryAt(service)! - clock.now()).toBe(60_000);
      expect(capLines(logs)).toBe(2);
      await service.shutdown();
    }

    // Give-up: five failures reach the cap with the dialog open; it closes, the retry gives up; five more.
    {
      await writeFile(peersFile(), "[]\n");
      const { service, binds, logs, clock } = makeService({}, Array.from({ length: 10 }, () => same));
      service.openDialog();
      for (let i = 0; i < 4; i++) await fire(service, binds, clock); // binds 2-5
      await waitFor(() => retryAt(service) !== null, { message: "retry after bind 5" });
      expect(capLines(logs)).toBe(1);
      service.closeDialog();
      clock.advance(retryAt(service)! - clock.now());
      await waitFor(() => logs.includes(NOT_NEEDED), { message: "gave up" });
      service.openDialog(); // bind 6: failure 1 of the new run
      await waitFor(() => binds.length === 6, { message: "bind 6" });
      for (let i = 0; i < 4; i++) await fire(service, binds, clock); // binds 7-10
      await waitFor(() => retryAt(service) !== null, { message: "retry after bind 10" });
      expect(retryAt(service)! - clock.now()).toBe(60_000);
      expect(capLines(logs)).toBe(2);
      await service.shutdown();
    }
  });

  test("an endpoint whose accept loop dies as soon as it binds backs off 5, 10, 20, 40, 60 s, goes quiet at the cap, and logs only the recovery of the bind that stays up", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const endpoints = Array.from({ length: 8 }, (_, i) => {
      const ep = new FakeEndpoint();
      // Every bind succeeds; the first 7 accept loops die at once, the 8th stays up.
      if (i < 7) ep.acceptFailure = new Error(SOCKET_GONE);
      ep.connectImpl = () => new Promise(() => {});
      return ep;
    });
    const { service, binds, logs, clock } = makeService({}, endpoints);
    await service.bootIfPaired();
    const waits: number[] = [];
    for (let failure = 1; failure <= 7; failure++) {
      await waitFor(() => retryAt(service) !== null, { message: `retry ${failure} armed` });
      expect(endpoints[failure - 1]!.closeCalls).toBe(1);
      const wait = retryAt(service)! - clock.now();
      waits.push(wait / 1000);
      if (failure === 7) break;
      clock.advance(wait);
      await waitFor(() => binds.length === failure + 1, { message: `bind ${failure + 1}` });
    }
    // No flapping at 5 s: a rebind that does not stay up continues the run.
    expect(waits).toEqual([5, 10, 20, 40, 60, 60, 60]);
    const selfId = service.view().selfId!;
    const stopped = `peering: accept loop stopped: ${SOCKET_GONE}`;
    const cycle = (tail: string) => [`peering: endpoint bound as ${selfId.slice(0, 10)}`, `${stopped}; closing the endpoint`, "peering: endpoint closed", `${stopped}; ${tail}`];
    // At the cap the failure is logged once; the 6th and 7th cycles repeat it and log nothing at all.
    expect(logs).toEqual([
      "peering: binding at boot for 1 paired peer",
      ...cycle("retrying in 5 s"),
      ...cycle("retrying in 10 s"),
      ...cycle("retrying in 20 s"),
      ...cycle("retrying in 40 s"),
      ...cycle(AT_CAP),
    ]);

    // The 8th bind comes up and stays up: still part of the quiet run, so it is not logged...
    const quietLogs = [...logs];
    clock.advance(retryAt(service)! - clock.now());
    await waitFor(() => service.view().status.kind === "listening" && endpoints[7]!.accepting, { message: "bind 8 stays up" });
    expect(binds.length).toBe(8);
    expect(logs).toEqual(quietLogs);
    elapse(clock, 59_999);
    expect(logs).toEqual(quietLogs);
    // ...and 60 s later its recovery is, counting all 7 failures.
    clock.advance(1);
    expect(logs).toEqual([...quietLogs, recovered(7)]);
    await service.shutdown();
    expect(clock.pending()).toBe(0);
  });

  test("the backoff resets only once a rebind has stayed up for 60 s", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const [ep1, ep2, ep3, ep4] = [new FakeEndpoint(), new FakeEndpoint(), new FakeEndpoint(), new FakeEndpoint()];
    for (const ep of [ep1, ep2, ep3, ep4]) ep.connectImpl = () => new Promise(() => {});
    ep1.acceptFailure = new Error(SOCKET_GONE);
    const { service, logs, clock } = makeService({}, [ep1, ep2, ep3, ep4]);
    await service.bootIfPaired();
    await waitFor(() => retryAt(service) !== null, { message: "retry 1 armed" });
    expect(retryAt(service)! - clock.now()).toBe(5_000);

    // ep2 stays up for 59.999 s, then fails: still the same run, so the wait doubles.
    clock.advance(5_000);
    await waitFor(() => service.view().status.kind === "listening" && ep2.accepting, { message: "ep2 bound" });
    clock.advance(59_999);
    expect(logs.some((line) => line.startsWith("peering: recovered"))).toBe(false);
    ep2.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => retryAt(service) !== null, { message: "retry 2 armed" });
    expect(retryAt(service)! - clock.now()).toBe(10_000);

    // ep3 stays up for 60 s: recovered, and its later failure waits 5 s again.
    clock.advance(10_000);
    await waitFor(() => service.view().status.kind === "listening" && ep3.accepting, { message: "ep3 bound" });
    clock.advance(59_999);
    expect(logs.some((line) => line.startsWith("peering: recovered"))).toBe(false);
    clock.advance(1);
    expect(logs).toContain(recovered(2));
    ep3.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => retryAt(service) !== null, { message: "retry 3 armed" });
    expect(retryAt(service)! - clock.now()).toBe(5_000);
    await service.shutdown();
    expect(clock.pending()).toBe(0);
  });

  test("a failed identity load and a lock error (not another owner holding it) retry like a failed bind", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    {
      let loads = 0;
      const { service, binds, logs, clock } = makeService({
        loadIdentity: async () => {
          if (++loads === 1) throw new Error("secret.key is not 64 lowercase hex characters");
          return loadOrCreateIdentity();
        },
      });
      await service.bootIfPaired();
      expect(service.view().status).toEqual({
        kind: "error",
        message: "secret.key is not 64 lowercase hex characters",
        retryAt: clock.now() + 5_000,
      });
      expect(service.view().identityError).toBe("secret.key is not 64 lowercase hex characters");
      expect(binds).toEqual([]);
      expect(await lockContents()).toBeNull();
      expect(logs).toContain("peering: could not load this install's identity: secret.key is not 64 lowercase hex characters; retrying in 5 s");
      clock.advance(5_000);
      await waitFor(() => service.view().status.kind === "listening", { message: "bound after the identity retry" });
      expect(service.view().identityError).toBeNull();
      expect(binds.length).toBe(1);
      clock.advance(60_000);
      expect(logs).toContain(recovered(1));
      await service.shutdown();
    }
    {
      let acquires = 0;
      const { service, binds, logs, clock } = makeService({
        acquireLock: async () => {
          if (++acquires === 1) throw new Error("EACCES: permission denied");
          return acquireEndpointLock();
        },
      });
      await service.bootIfPaired();
      expect(service.view().status).toEqual({
        kind: "error",
        message: "could not take the endpoint lock: EACCES: permission denied",
        retryAt: clock.now() + 5_000,
      });
      expect(binds).toEqual([]);
      expect(logs).toContain("peering: could not take the endpoint lock: EACCES: permission denied; retrying in 5 s");
      clock.advance(5_000);
      await waitFor(() => service.view().status.kind === "listening", { message: "bound after the lock retry" });
      expect(acquires).toBe(2);
      expect(binds.length).toBe(1);
      expect(await lockContents()).toBe(OWN_LOCK);
      await service.shutdown();
    }
  });

  test("after giving up, the next run of failures starts at 5 s again", async () => {
    const { service, binds, logs, clock } = makeService({}, [new Error("e1"), new Error("e2"), new Error("e3"), new FakeEndpoint()]);
    service.openDialog();
    await waitFor(() => retryAt(service) !== null, { message: "retry 1 armed" });
    expect(retryAt(service)! - clock.now()).toBe(5_000);
    clock.advance(5_000);
    await waitFor(() => binds.length === 2 && retryAt(service) !== null, { message: "retry 2 armed" });
    expect(retryAt(service)! - clock.now()).toBe(10_000);
    // No peers: once the dialog closes, the pending retry gives up.
    service.closeDialog();
    clock.advance(10_000);
    await waitFor(() => logs.includes(NOT_NEEDED), { message: "gave up" });
    expect(clock.pending()).toBe(0);
    service.openDialog();
    await waitFor(() => binds.length === 3 && retryAt(service) !== null, { message: "retry after the next failure" });
    expect(retryAt(service)! - clock.now()).toBe(5_000);
    expect(logs).toContain("peering: could not bind the endpoint: e3; retrying in 5 s");

    // Give up again; the next bind succeeds. A bind right after a give-up is clean: no stability check.
    service.closeDialog();
    clock.advance(5_000);
    await waitFor(() => logs.filter((line) => line === NOT_NEEDED).length === 2, { message: "gave up again" });
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "bound" });
    expect(binds.length).toBe(4);
    expect(clock.pending()).toBe(2); // the poller's timer and the late-timer
    clock.advance(60_000);
    expect(logs.some((line) => line.startsWith("peering: recovered"))).toBe(false);
    await service.shutdown();
  });

  test("a bind that settles after its accept loop has already failed does not clear the close's hold: nothing binds next to the closing endpoint", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const first = new FakeEndpoint();
    const second = new FakeEndpoint();
    for (const ep of [first, second]) ep.connectImpl = () => new Promise(() => {});
    // The loop fails on its first acceptNext, before the bind that started it has settled.
    first.acceptFailure = new Error(SOCKET_GONE);
    const closing = gate<void>();
    first.closeGate = closing.promise;
    const { service, binds, calls } = makeService({}, [first, second]);
    await service.bootIfPaired(); // returns once that bind has settled
    await waitFor(() => first.closeCalls === 1, { message: "close started" });
    expect(service.view().status).toEqual({ kind: "error", message: `accept loop stopped: ${SOCKET_GONE}`, retryAt: null });

    // The close still runs: an open must not start a bind next to the old endpoint.
    const loads = calls.loadIdentity;
    service.openDialog();
    await flushMicrotasks();
    expect(calls.loadIdentity).toBe(loads);
    expect(service.view().status.kind).toBe("error");
    expect(binds.length).toBe(1);
    expect(await lockContents()).toBe(OWN_LOCK);

    closing.resolve();
    await waitFor(() => retryAt(service) !== null, { message: "retry armed after the close" });
    expect(await lockContents()).toBeNull();
    service.closeDialog();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && second.accepting, { message: "rebound" });
    expect(binds.length).toBe(2);
    expect(first.closeCalls).toBe(1);
    await service.shutdown();
  });

  test("with no peers and the dialog closed, an accept-loop failure does not rebind", async () => {
    const first = new FakeEndpoint();
    const { service, logs, clock, calls } = makeService({}, [first, new FakeEndpoint()]);
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && first.accepting, { message: "accepting" });
    service.closeDialog(); // the endpoint stays bound, but nothing needs it any more

    first.failAccept(new Error(SOCKET_GONE));
    const gaveUp = `peering: accept loop stopped: ${SOCKET_GONE}; not retrying: no paired peers and the Peers tab is hidden`;
    await waitFor(() => logs.includes(gaveUp), { message: "not retrying" });
    expect(service.view().status).toEqual({ kind: "error", message: `accept loop stopped: ${SOCKET_GONE}`, retryAt: null });
    expect(await lockContents()).toBeNull();
    expect(clock.pending()).toBe(0); // nothing armed: no retry, and the poller stopped
    const before = { ...calls };
    clock.advance(600_000);
    await flushMicrotasks();
    expect(calls).toEqual(before);
    expect(retryLines(logs)).toEqual([gaveUp]);
    await service.shutdown();
  });

  test("a pending retry binds nothing once nothing needs the endpoint: the dialog closed, or the last peer removed", async () => {
    // Armed while the dialog was open; the dialog closes before it fires.
    {
      const { service, binds, logs, clock, calls } = makeService({}, [new Error("load: dlopen failed"), new FakeEndpoint()]);
      service.openDialog();
      await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
      service.closeDialog();
      clock.advance(5_000);
      await waitFor(() => logs.includes(NOT_NEEDED), { message: "not retrying" });
      expect(binds.length).toBe(1);
      expect(calls.loadIdentity).toBe(1);
      expect(service.view().status).toEqual({ kind: "error", message: "load: dlopen failed", retryAt: null });
      expect(clock.pending()).toBe(0);
      await service.shutdown();
    }
    // Armed for a paired install; peers.json is emptied (ib peer remove) before it fires.
    {
      await addPeer({ id: ID_REMOTE, name: "Laptop C" });
      const { service, binds, logs, clock, calls } = makeService({}, [new Error("load: dlopen failed"), new FakeEndpoint()]);
      await service.bootIfPaired();
      expect(retryAt(service)).toBe(clock.now() + 5_000);
      await writeFile(peersFile(), "[]\n");
      clock.advance(5_000);
      await waitFor(() => logs.includes(NOT_NEEDED), { message: "not retrying" });
      expect(binds.length).toBe(1);
      expect(calls.loadIdentity).toBe(1);
      expect(service.view().peers).toEqual([]);
      expect(clock.pending()).toBe(0); // nothing left to fire
      await service.shutdown();
    }
  });

  test("another live ib watch taking the lock stops the retries: disabled, and the lock is not polled", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    let acquires = 0;
    const { service, binds, logs, clock, calls } = makeService(
      {
        acquireLock: () => {
          acquires++;
          return acquireEndpointLock();
        },
      },
      [new Error("load: dlopen failed"), new FakeEndpoint()],
    );
    await service.bootIfPaired();
    expect(retryAt(service)).toBe(clock.now() + 5_000);

    // Another ib watch takes the endpoint while the retry waits.
    alive.add(OTHER.pid);
    starts.set(OTHER.pid, OTHER.startEpoch);
    await writeFile(peerEndpointLockFile(), `${OTHER.pid} ${OTHER.startEpoch}\n`);
    clock.advance(5_000);
    await waitFor(() => service.view().status.kind === "disabled", { message: "disabled" });
    expect(service.view().status).toEqual({ kind: "disabled", ownerPid: OTHER.pid });
    expect(acquires).toBe(2);
    expect(logs).toContain(`peering disabled: ib watch pid ${OTHER.pid} owns the endpoint`);
    expect(logs).toContain("peering: not retrying the bind: another ib watch owns the endpoint");

    expect(clock.pending()).toBe(0); // nothing left to fire, so the lock is never tried again
    clock.advance(600_000);
    await flushMicrotasks();
    expect(acquires).toBe(2);
    expect(calls.loadIdentity).toBe(2);
    expect(binds.length).toBe(1);
    expect(await lockContents()).toBe(`${OTHER.pid} ${OTHER.startEpoch}\n`);
    await service.shutdown();
  });

  test("shutdown cancels a pending retry, and a retry that fires during shutdown binds nothing", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const clock = createFakeClock();
    const { timers, setTimer } = recordTimers(clock);
    const { service, binds, logs, calls } = makeService({ now: clock.now, setTimer }, [new Error("load: dlopen failed"), new FakeEndpoint()]);
    await service.bootIfPaired();
    expect(retryAt(service)).toBe(clock.now() + 5_000);
    const retry = timers.find((t) => t.ms === 5_000 && t.armed)!;

    const stopping = service.shutdown();
    expect(retry.armed).toBe(false);
    expect(clock.pending()).toBe(0);
    expect(retryAt(service)).toBeNull();
    const before = { ...calls };
    // A timer whose callback was already on its way when the cancel ran: it starts nothing.
    retry.fn();
    await stopping;
    retry.fn();
    await flushMicrotasks();
    expect(calls).toEqual(before);
    expect(binds.length).toBe(1);
    expect(await lockContents()).toBeNull();
    expect(service.view().status).toEqual({ kind: "error", message: "load: dlopen failed", retryAt: null });
    expect(retryLines(logs)).toEqual(["peering: could not bind the endpoint: load: dlopen failed; retrying in 5 s"]);
  });

  test("a retry in flight when shutdown begins leaves no endpoint, starts no poller, and releases the lock", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    // The retry's bind is held inside bindEndpoint, after taking the lock, when shutdown starts.
    {
      const late = new FakeEndpoint();
      const held = gate<FakeEndpoint>();
      let bindCalls = 0;
      const { service, logs, clock } = makeService({
        bindEndpoint: async () => {
          if (++bindCalls === 1) throw new Error("load: dlopen failed");
          return held.promise;
        },
      });
      await service.bootIfPaired();
      clock.advance(5_000);
      await waitFor(() => bindCalls === 2, { message: "the retry's bind is in flight" });
      expect(await lockContents()).toBe(OWN_LOCK);
      const stopping = service.shutdown();
      held.resolve(late);
      await stopping;
      expect(late.closeCalls).toBe(1);
      expect(late.connects).toEqual([]); // the poller never dialed
      expect(service.view().links).toEqual([]);
      expect(clock.pending()).toBe(0); // no poller timer, no retry
      expect(await lockContents()).toBeNull();
      expect(logs.some((line) => line.startsWith("peering: endpoint bound"))).toBe(false);
    }
    // The retry is still re-reading peers.json when shutdown starts: it binds nothing.
    {
      const peersRead = gate<Peer[]>();
      let holdReads = false;
      const { service, binds, calls, clock } = makeService(
        { readPeers: () => (holdReads ? peersRead.promise : readPeers()) },
        [new Error("load: dlopen failed"), new FakeEndpoint()],
      );
      await service.bootIfPaired();
      holdReads = true;
      clock.advance(5_000);
      const stopping = service.shutdown();
      peersRead.resolve(await readPeers());
      await stopping;
      expect(binds.length).toBe(1);
      expect(calls.loadIdentity).toBe(1);
      expect(clock.pending()).toBe(0);
      expect(await lockContents()).toBeNull();
    }
  });

  test("with the dialog open, no timer is left behind once the retry fires, or after shutdown", async () => {
    // A retry and its countdown pending: shutdown cancels both.
    {
      const { service, clock } = makeService({}, [new Error("load: dlopen failed"), new FakeEndpoint()]);
      service.openDialog();
      await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
      expect(clock.pending()).toBe(2); // the retry, and the countdown tick
      await service.shutdown();
      expect(clock.pending()).toBe(0);
    }
    // The retry fires (its bind held in flight), then shutdown.
    {
      const held = gate<FakeEndpoint>();
      const late = new FakeEndpoint();
      let bindCalls = 0;
      const { service, clock } = makeService({
        bindEndpoint: async () => {
          if (++bindCalls === 1) throw new Error("load: dlopen failed");
          return held.promise;
        },
      });
      service.openDialog();
      await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
      clock.advance(5_000);
      expect(clock.pending()).toBe(0); // the retry fired; its countdown is cancelled
      expect(retryAt(service)).toBeNull();
      await waitFor(() => bindCalls === 2, { message: "the retry's bind is in flight" });
      expect(clock.pending()).toBe(0);
      const stopping = service.shutdown();
      held.resolve(late);
      await stopping;
      expect(clock.pending()).toBe(0);
      expect(late.closeCalls).toBe(1);
    }
  });

  test("opening the dialog during a pending retry binds at once, once, and cancels the timer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const endpoint = new FakeEndpoint();
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's dial stays pending
    const clock = createFakeClock();
    const { timers, setTimer } = recordTimers(clock);
    const { service, binds, logs } = makeService({ now: clock.now, setTimer }, [new Error("load: dlopen failed"), endpoint]);
    await service.bootIfPaired();
    expect(retryAt(service)).not.toBeNull();
    const retry = timers.find((t) => t.ms === 5_000 && t.armed)!;

    service.openDialog();
    expect(retry.armed).toBe(false);
    expect(service.view().status).toEqual({ kind: "starting" });
    service.closeDialog();
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && endpoint.accepting, { message: "bound" });
    expect(binds.length).toBe(2);
    expect(retryLines(logs)).toEqual(["peering: could not bind the endpoint: load: dlopen failed; retrying in 5 s"]);
    // Left: the late-timer, the poller's timer, and the 60 s check that the rebind stays up. No retry.
    expect(timers.filter((t) => t.armed).map((t) => t.ms).sort((a, b) => a - b)).toEqual([LATE_TIMER_INTERVAL_MS, 5_000, 60_000]);
    expect(timers.filter((t) => t.armed)).not.toContain(retry);
    clock.advance(60_000);
    expect(logs).toContain(recovered(1));
    await service.shutdown();
  });

  test("each failure leaves one endpoint and one lock owner: a rebind waits for the close, and the lock is never taken twice", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const ep1 = new FakeEndpoint();
    const ep3 = new FakeEndpoint();
    const ep4 = new FakeEndpoint();
    const script: Array<FakeEndpoint | Error> = [ep1, new Error("bind: address in use"), ep3, ep4];
    for (const ep of [ep1, ep3, ep4]) ep.connectImpl = () => new Promise(() => {});
    const returned: FakeEndpoint[] = [];
    const closed = new Set<FakeEndpoint>();
    const violations: string[] = [];
    let binds = 0;
    let lockHolders = 0;
    const { service, clock, calls } = makeService({
      acquireLock: async () => {
        if (lockHolders > 0) violations.push(`lock taken while held, before bind ${binds + 1}`);
        const result = await acquireEndpointLock();
        if (result.acquired) lockHolders++;
        return result;
      },
      releaseLock: async () => {
        lockHolders--;
        return releaseEndpointLock();
      },
      bindEndpoint: async () => {
        binds++;
        if (returned.some((ep) => !closed.has(ep))) violations.push(`bind ${binds} while an endpoint is still open`);
        const next = script[binds - 1]!;
        if (next instanceof Error) throw next;
        const close = next.close.bind(next);
        next.close = async () => {
          await close();
          closed.add(next);
        };
        returned.push(next);
        return next;
      },
    });

    await service.bootIfPaired();
    expect(service.view().status).toEqual({ kind: "listening" });
    expect(clock.pending()).toBe(2); // the poller's timer and the late-timer: a clean boot bind arms no stability check

    // The accept loop fails; its close hangs. Nothing binds until it is done.
    let finishClose!: () => void;
    ep1.closeGate = new Promise((resolve) => (finishClose = resolve));
    await waitFor(() => ep1.accepting, { message: "ep1 accepting" });
    ep1.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => ep1.closeCalls === 1, { message: "close started" });
    for (let i = 0; i < 3; i++) {
      service.openDialog();
      service.closeDialog();
    }
    expect(clock.pending()).toBe(0); // the poller stopped; the retry is armed only after the close
    clock.advance(600_000);
    await flushMicrotasks();
    expect(calls.loadIdentity).toBe(1);
    expect(binds).toBe(1);
    expect(retryAt(service)).toBeNull();
    finishClose();

    // Retry: bind 2 fails, the dialog opens during its retry (bind 3), then ep3 fails and the retry binds ep4.
    await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
    clock.advance(5_000);
    await waitFor(() => binds === 2 && retryAt(service) !== null, { message: "bind 2 failed, retry armed" });
    expect(retryAt(service)! - clock.now()).toBe(10_000);
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening" && ep3.accepting, { message: "ep3 bound" });
    ep3.failAccept(new Error(SOCKET_GONE));
    await waitFor(() => retryAt(service) !== null, { message: "retry armed after ep3" });
    // ep3 failed before staying up 60 s: the third failure of the run.
    expect(retryAt(service)! - clock.now()).toBe(20_000);
    clock.advance(20_000);
    await waitFor(() => service.view().status.kind === "listening" && ep4.accepting, { message: "ep4 bound" });

    await service.shutdown();
    expect(binds).toBe(4);
    expect(violations).toEqual([]);
    expect(lockHolders).toBe(0);
    expect([ep1.closeCalls, ep3.closeCalls, ep4.closeCalls]).toEqual([1, 1, 1]);
    expect(await lockContents()).toBeNull();
  });

  test("while the dialog is open, a pending retry notifies every second so its countdown moves; closing the dialog stops that", async () => {
    const { service, clock } = makeService({}, [new Error("load: dlopen failed"), new FakeEndpoint()]);
    service.openDialog();
    await waitFor(() => retryAt(service) !== null, { message: "retry armed" });
    let changes = 0;
    service.onChange(() => changes++);
    // advance() fires its timers synchronously, so nothing else can notify in between.
    const tick = () => {
      const before = changes;
      clock.advance(1_000);
      return changes - before;
    };
    expect(tick()).toBe(1);
    expect(tick()).toBe(1);
    service.closeDialog();
    expect(clock.pending()).toBe(1); // only the retry is left
    expect(tick()).toBe(0);
    await service.shutdown();
  });
});

describe("describePaths", () => {
  const relay = { selected: false, relay: true, remoteAddr: "https://relay.example./", rttMs: 140 };
  const ip = (remoteAddr: string, rttMs = 30) => ({ selected: false, relay: false, remoteAddr, rttMs });

  test("names the selected path, direct or relayed, with its RTT", () => {
    expect(describePaths([{ ...relay, selected: true }, ip("198.51.100.4:61000")]).text).toBe("relayed via https://relay.example./, rtt 140 ms");
    expect(describePaths([relay, { ...ip("198.51.100.4:61000", 31), selected: true }]).text).toBe("direct to 198.51.100.4:61000, rtt 31 ms");
  });

  test("with none selected (an accepting side can stay so): direct if any direct path is open, else relayed", () => {
    expect(describePaths([relay, ip("198.51.100.4:61000")]).text).toBe("direct to 198.51.100.4:61000, rtt 30 ms (none selected, 2 open)");
    expect(describePaths([relay]).text).toBe("relayed via https://relay.example./, rtt 140 ms (none selected, 1 open)");
    expect(describePaths([])).toEqual({ key: "none", text: "no open path" });
  });

  test("the key changes only with the answer: hole-punch candidates coming and going leave it alone", () => {
    const key = (paths: Parameters<typeof describePaths>[0]) => describePaths(paths).key;
    expect(key([ip("[2001:db8::1]:5000")])).toBe(key([ip("127.0.0.1:5000", 2), relay]));
    expect(key([relay])).not.toBe(key([relay, ip("127.0.0.1:5000")]));
    const selected = { ...ip("127.0.0.1:5000"), selected: true };
    expect(key([selected])).toBe(key([{ ...selected, rttMs: 99 }, ip("[2001:db8::1]:5000")]));
    expect(key([selected])).not.toBe(key([{ ...ip("127.0.0.1:6000"), selected: true }]));
  });
});

describe("peerRetryDelayMs", () => {
  test("5, 10, 20, 40, then 60 s however many failures", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 100, 10_000].map(peerRetryDelayMs)).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000,
    ]);
  });
});

describe("PeerService late-timer (SPEC §20.4)", () => {
  const lateLines = (logs: string[]) => logs.filter((line) => line.startsWith("peering: 1 s timer"));

  test("while bound, a 1 s tick that runs 5 s or more after it was due is one line with the measured delay", async () => {
    const { service, logs, clock } = makeService();
    clock.advance(60_000); // nothing bound yet: no timer runs
    service.openDialog();
    await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
    elapse(clock, 30_000); // every tick on time
    clock.advance(10_800); // the tick due 1 s after the last one runs 9.8 s late
    clock.advance(5_999); // 4.999 s late: under the threshold
    clock.advance(6_000); // exactly 5 s late
    expect(lateLines(logs)).toEqual(["peering: 1 s timer ran 9.8 s late", "peering: 1 s timer ran 5.0 s late"]);
    await service.shutdown();
    clock.advance(60_000);
    expect(lateLines(logs)).toHaveLength(2);
  });

  test("it stops when the endpoint closes and on shutdown, and starts again with the rebind", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const [first, second] = [new FakeEndpoint(), new FakeEndpoint()];
    for (const ep of [first, second]) ep.connectImpl = () => new Promise(() => {}); // the poller's dials stay pending
    const clock = createFakeClock();
    const { timers, setTimer } = recordTimers(clock);
    const { service, logs } = makeService({ now: clock.now, setTimer }, [first, second]);
    const lateTimers = () => timers.filter((t) => t.armed && t.ms === LATE_TIMER_INTERVAL_MS).length;
    expect(lateTimers()).toBe(0);
    await service.bootIfPaired();
    await waitFor(() => service.view().status.kind === "listening" && first.accepting, { message: "bound" });
    expect(lateTimers()).toBe(1);

    first.failAccept(new Error("Endpoint.acceptNext: socket gone"));
    await waitFor(() => retryAt(service) !== null, { message: "closed, retry armed" });
    expect(lateTimers()).toBe(0);
    clock.advance(retryAt(service)! - clock.now());
    await waitFor(() => service.view().status.kind === "listening" && second.accepting, { message: "rebound" });
    expect(lateTimers()).toBe(1);

    await service.shutdown();
    expect(lateTimers()).toBe(0);
    expect(lateLines(logs)).toEqual([]);
  });
});

test("defaultPeerServiceDeps answers permissions requests with the local b's own functions", () => {
  const deps = defaultPeerServiceDeps("local", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(home, "staging"));
  expect(deps.remotePermissions).toMatchObject({ effectiveSpawnCapability, grantAgentPermission, setAgentSpawnCapability });
});

test("defaultPeerServiceDeps answers agent-esc requests with the local [Send Esc]'s own send-keys", () => {
  const deps = defaultPeerServiceDeps("local", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(home, "staging"));
  expect(deps.remoteEsc).toMatchObject({ sendTmuxEscape });
});

test("the peer coordinator view reads a running session without launch registration", async () => {
  const deps = defaultPeerServiceDeps("local", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(home, "staging"));
  const commands: string[][] = [];
  const text = "Coordinator scrollback\n";
  tmuxSpawnCtx.set(cmd => {
    commands.push(cmd);
    return { stdout: new Response(text).body!, stderr: null, exited: Promise.resolve(0) };
  });
  try {
    expect(await deps.captureCoordinator!(42)).toEqual({ state: "running", text });
    expect(commands).toEqual([["tmux", "capture-pane", "-t", "=ib-coordinator:", "-p", "-e", "-J", "-S", "-42", "-E", "-"]]);
  } finally {
    tmuxSpawnCtx.reset();
  }
});

test("the peer coordinator view uses the bound socket and distinguishes capture failures from a missing pane", async () => {
  const logs: string[] = [];
  const deps = defaultPeerServiceDeps("local", line => logs.push(line), () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(home, "staging"));
  const binding = { executable: "/test/tmux", socket: "/test/tmux.sock", paneId: "%4", panePid: 42 };
  await mkdir(peerDir(), { recursive: true });
  await Bun.write(join(peerDir(), "coordinator-tmux.json"), JSON.stringify(binding));
  const text = "Bound coordinator scrollback\n";
  const tmuxError = (detail: string) => {
    coordinatorSpawnCtx.set(() => ({ stdout: null, stderr: new Response(detail).body!, exited: Promise.resolve(1) }));
  };
  try {
    coordinatorSpawnCtx.set(cmd => {
      expect(cmd.slice(0, 8)).toEqual([binding.executable, "-S", binding.socket, "-u", "if-shell", "-F", "-t", binding.paneId]);
      expect(cmd[8]).toContain("@ib-system-coordinator-pane-id");
      expect(cmd[8]).toContain("@ib-system-coordinator-command");
      expect(cmd[9]).toBe("capture-pane -t %4 -p -e -J -S -200 -E -");
      return { stdout: new Response(text).body!, stderr: null, exited: Promise.resolve(0) };
    });
    expect(await deps.captureCoordinator!(200)).toEqual({ state: "running", text });

    tmuxError("can't find pane: %4");
    expect(await deps.captureCoordinator!(200)).toBeNull();

    const permissionError = "error connecting to /test/tmux.sock (Permission denied)";
    tmuxError(permissionError);
    await expect(deps.captureCoordinator!(200)).rejects.toThrow(/^Coordinator capture failed$/);
    expect(logs.pop()).toContain(permissionError);

    const exited = Promise.withResolvers<number>();
    const kill = mock(() => exited.resolve(137));
    coordinatorSpawnCtx.set(() => ({ stdout: null, stderr: null, exited: exited.promise, kill }));
    expect(boundTmuxTimeoutCtx.fn).toBe(2000);
    boundTmuxTimeoutCtx.set(100);
    await expect(deps.captureCoordinator!(200)).rejects.toThrow(/^Coordinator capture failed$/);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(logs).toEqual(["[coordinator] Peer pane capture failed: Coordinator capture timed out"]);
  } finally {
    coordinatorSpawnCtx.reset();
  }
});

test("defaultPeerServiceDeps gives message sends and remote starts one attachment receiver", async () => {
  const deps = defaultPeerServiceDeps("local", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(home, "staging"));
  const file = { name: "a.txt", size: 1, sha256: "0".repeat(64), spellings: ["./a.txt"] };
  const release = Promise.withResolvers<void>();
  // A remote start from "peer" holds its transfer slot.
  const holding = deps.remoteSpawn!.attachments!("peer", [file], { peerName: "Laptop C", log() {}, notice() {} }, () => release.promise);
  try {
    const send = { op: "send", id: crypto.randomUUID(), from: { kind: "user" }, target: { kind: "agent", agent: "nobody" }, message: "x", files: [file] } as const;
    await expect(deps.receiveMessage!({ ...send, files: [file] }, "peer", async () => "Laptop C")).rejects.toThrow("busy, try again");
  } finally {
    release.resolve();
    await holding;
  }
});

describe("PeerService keeps the link while a transfer moves bytes", () => {
  const kept = `peer link: Laptop C (${ID_REMOTE.slice(0, 10)}): agents poll timed out while a transfer with this peer had recent progress; keeping the connection`;

  /**
   * A service whose poller dials ID_REMOTE over a memory link whose far end the
   * test drives: it answers the first agents poll, so the link is connected.
   */
  async function connectedService(overrides: Partial<PeerServiceDeps> = {}, wrap: (conn: MemoryConnection) => void = () => {}) {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const rig = makeService(overrides);
    let far: MemoryConnection | undefined;
    rig.endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      wrap(link.a);
      far = link.b;
      return serviceConnection(link.a, PEER_ALPN);
    };
    await rig.service.bootIfPaired();
    await waitFor(() => far !== undefined, { message: "dialed" });
    const first = await far!.acceptBi();
    await first.readToEnd(4096);
    await first.writeAll(encodeAgentsReply({ coordinator: null, repos: [], agents: [], questions: [] }));
    await first.finish();
    await waitFor(() => rig.service.view().links[0]?.connected === true, { message: "connected" });
    /** The next tick's agents poll, read and left unanswered, then its 30 s deadline and 750 ms grace. */
    const stallPoll = async () => {
      rig.clock.advance(PEER_POLL_INTERVAL_MS);
      const poll = await far!.acceptBi();
      expect(JSON.parse(new TextDecoder().decode(await poll.readToEnd(4096))).op).toBe("agents");
      await Bun.sleep(0);
      rig.clock.advance(PEER_REQUEST_TIMEOUT_MS);
      await Bun.sleep(0);
      rig.clock.advance(750);
      await Bun.sleep(0);
    };
    return { ...rig, far: far!, stallPoll };
  }

  test("an agent type and SSH publish keeps a stalled poll during the extended receipt progress window", async () => {
    const snapshot = { files: [{ name: "worker.md", content: "Instructions\n" }], ssh: null };
    const { service, far, clock, logs, stallPoll } = await connectedService({ readAgentTypePublishSnapshot: async () => snapshot });
    try {
      const publishing = service.publishAgentTypes();
      const request = await far.acceptBi();
      await request.readToEnd(4096);
      await Bun.sleep(0);
      const lastLocalWriteAt = clock.now();
      clock.jump(15_000);
      const markerAt = clock.now();
      await request.writeAll(Uint8Array.of(AGENT_TYPE_PUBLISH_PROGRESS_BYTE));
      await Bun.sleep(0);
      // The keep decision is 65.75 s after the receiver marker and 80.75 s after local FIN.
      clock.jump(30_000);
      await stallPoll();
      expect(clock.now() - markerAt).toBeGreaterThan(IDLE_TIMEOUT_MS);
      expect(clock.now() - markerAt).toBeLessThan(AGENT_TYPE_PUBLISH_REPLY_IDLE_MS);
      expect(clock.now() - lastLocalWriteAt).toBeGreaterThan(AGENT_TYPE_PUBLISH_REPLY_IDLE_MS);
      expect(logs).toContain(kept);
      expect(far.closeInfo()).toBeNull();
      await request.writeAll(Buffer.from('\n{"ok":true}'));
      await request.finish();
      expect(await publishing).toEqual([{ name: "Laptop C", error: null }]);
    } finally { await service.shutdown(); }
  });

  test("inbound: a receipt blocked mid-body keeps a stalled poll's connection; once it ends, the kept poll closes at its next check", async () => {
    const newAgent = mock<RemoteSpawnDeps["newAgent"]>(async () => ({ ok: true, exitCode: 0, stdout: "agent-1", stderr: "" }));
    const { service, endpoint, logs, clock, far, stallPoll } = await connectedService({ remoteSpawn: {
      listSpawnableTypes: listSpawnableTypeNamesSync, listRepos: async () => [{ name: "app", path: "/local/app" }], newAgent, notice() {},
      attachments: createAttachmentReceiver({ tempDir: home, stagingRoot: join(home, "staging"), hasFreeSpace: async () => true }),
    } });
    await writeFile(join(home, ".itsybitsy", "machine-name"), "laptop");
    // The other side's own connection carries a start whose body arrives 1 byte of 3, then stops.
    const inbound = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    try {
      const stream = await inbound.openBi();
      await stream.writeAll(encodeFrameHeader({ op: "new-agent", repo: "app", type: "worker", prompt: "use ./a.txt",
        files: [{ name: "a.txt", size: 3, sha256: new Bun.CryptoHasher("sha256").update("abc").digest("hex"), spellings: ["./a.txt"] }] }));
      await stream.writeAll(Buffer.from("a"));
      await waitFor(() => service.view().incoming?.[0]?.bytes === 1, { message: "receiving" });

      await stallPoll();
      await waitFor(() => logs.includes(kept), { message: "kept" });
      expect(far.closeInfo()).toBeNull();
      expect(service.view().links[0]).toMatchObject({ connected: true, lastError: null });

      // The receipt completes: no transfer with the peer moves bytes any more.
      await stream.writeAll(Buffer.from("bc"));
      await stream.finish();
      expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ ok: true, id: "agent-1" });
      clock.advance(PEER_REQUEST_TIMEOUT_MS); // the kept poll's next check
      await waitFor(() => service.view().links[0]?.connected === false, { message: "closed" });
      expect(far.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.error });
      expect(service.view().links[0]?.lastError).toBe("no reply to the agents poll within 30 s");
    } finally {
      inbound.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("outbound: a send whose body write is blocked keeps a stalled poll's connection; once it ends, the kept poll closes at its next check", async () => {
    const { textHeader } = await import("./peer-outbox");
    // The far end reads slowly: after the header, this side's body writes wait.
    const reading = Promise.withResolvers<void>();
    const { service, logs, clock, far, stallPoll } = await connectedService({}, conn => {
      const open = conn.openBi.bind(conn);
      conn.openBi = async () => {
        const stream = await open();
        const setPriority = stream.setPriority.bind(stream), write = stream.write.bind(stream);
        let body = false, writes = 0;
        stream.setPriority = priority => { body = true; return setPriority(priority); };
        stream.write = async bytes => {
          if (body && writes++ > 0) await reading.promise;
          return write(bytes);
        };
        return stream;
      };
    });
    const filesDir = join(home, "outgoing");
    await mkdir(filesDir);
    await writeFile(join(filesDir, "0"), "abc");
    const header = { ...textHeader({ kind: "agent", agent: "helper" }, "read ./a.txt", { kind: "user" }),
      files: [{ name: "a.txt", size: 3, sha256: new Bun.CryptoHasher("sha256").update("abc").digest("hex"), spellings: ["./a.txt"] }] };
    try {
      const sending = service.sendRemoteMessage(ID_REMOTE, header, "handoff", { filesDir });
      const send = await far.acceptBi();
      await waitFor(() => logs.some(line => line.startsWith("peer link: transfer started: send to Laptop C")), { message: "sending" });

      await stallPoll();
      await waitFor(() => logs.includes(kept), { message: "kept" });
      expect(far.closeInfo()).toBeNull();
      expect(service.view().links[0]).toMatchObject({ connected: true, lastError: null });

      // The far end takes the body and acknowledges: the send ends.
      reading.resolve();
      await send.readToEnd(4096);
      await send.writeAll(new TextEncoder().encode(JSON.stringify({ ok: true, id: header.id })));
      await send.finish();
      expect(await sending).toBe(header.id);
      clock.advance(PEER_REQUEST_TIMEOUT_MS); // the kept poll's next check
      await waitFor(() => service.view().links[0]?.connected === false, { message: "closed" });
      expect(far.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.error });
      expect(service.view().links[0]?.lastError).toBe("no reply to the agents poll within 30 s");
    } finally {
      reading.resolve();
      await service.shutdown();
    }
  });

  test("a watch log copy whose body arrives slowly keeps a stalled poll's connection, with transfer lines from its header to its end", async () => {
    const { service, logs, clock, far, stallPoll } = await connectedService();
    const short = ID_REMOTE.slice(0, 10);
    const body = Buffer.from("remote line\n");
    try {
      const copying = service.fetchWatchLog(ID_REMOTE);
      const copy = await far.acceptBi();
      expect(JSON.parse(new TextDecoder().decode(await copy.readToEnd(4096)))).toEqual({ op: "watch-log", includeCoordinatorStatus: true });
      await copy.writeAll(encodeFrameHeader({ op: "watch-log", now: clock.now(), version: "9.9.9", name: "laptop-c",
        files: [{ name: "watch.log", size: body.length, sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex") }] }));
      await copy.writeAll(body.subarray(0, 1));
      await waitFor(() => logs.includes(`peer link: transfer started: watch-log from Laptop C (${short}): 1 file, 12 bytes`), { message: "copying" });

      await stallPoll();
      await waitFor(() => logs.includes(kept), { message: "kept" });
      expect(far.closeInfo()).toBeNull();
      expect(service.view().links[0]).toMatchObject({ connected: true, lastError: null });

      // The rest of the body and FIN arrive: the copy ends ok.
      await copy.writeAll(body.subarray(1));
      await copy.finish();
      expect(Buffer.from((await copying).files[0]!.body).toString()).toBe("remote line\n");
      expect(logs.find(line => line.startsWith("peer link: transfer ok:"))).toStartWith(`peer link: transfer ok: watch-log from Laptop C (${short}): 12 of 12 bytes in `);
      clock.advance(PEER_REQUEST_TIMEOUT_MS); // the kept poll's next check
      await waitFor(() => service.view().links[0]?.connected === false, { message: "closed" });
    } finally {
      await service.shutdown();
    }
  });

  test("a watch log copy that fails after its header ends its transfer failed", async () => {
    const { service, logs, far } = await connectedService();
    const short = ID_REMOTE.slice(0, 10);
    try {
      const copying = service.fetchWatchLog(ID_REMOTE).catch((err: Error) => err);
      const copy = await far.acceptBi();
      await copy.readToEnd(4096);
      await copy.writeAll(encodeFrameHeader({ op: "watch-log", now: 1, version: "9.9.9", name: "laptop-c",
        files: [{ name: "watch.log", size: 3, sha256: "0".repeat(64) }] }));
      await copy.writeAll(Buffer.from("abc"));
      await copy.finish();
      expect(String(await copying)).toContain("watch.log hash mismatch");
      expect(logs.find(line => line.startsWith("peer link: transfer failed"))).toStartWith(`peer link: transfer failed (watch.log hash mismatch): watch-log from Laptop C (${short}): 3 of 3 bytes in `);
    } finally {
      await service.shutdown();
    }
  });
});

describe("PeerService agent type and SSH publishing", () => {
  const empty = { files: [], ssh: null };

  test("takes one snapshot and reports known and unknown outcomes in paired order", async () => {
    const snapshot: AgentTypePublishSnapshot = {
      files: [{ name: "worker.md", content: "Build from this snapshot.\n" }],
      ssh: { mode: 0o700, entries: [{ kind: "file", path: "git-ssh", mode: 0o700, content: "YQ==" }] },
    };
    const readAgentTypePublishSnapshot = mock(async () => snapshot);
    const success = mock(async () => "backup");
    const refusal = mock(async () => { throw new Error("Could not back up agent types"); });
    const remote = [
      { id: ID_REMOTE, name: "Laptop", replaceAgentTypePublishSnapshot: success },
      { id: "ab".repeat(32), name: "Desk", replaceAgentTypePublishSnapshot: refusal },
      { id: "bc".repeat(32), name: "Legacy" },
      { id: "cd".repeat(32), name: "Away" },
      { id: "de".repeat(32), name: "Unconfirmed" },
    ];
    for (const { id, name } of remote) await addPeer({ id, name });
    const { service, endpoint, clock } = makeService({ readAgentTypePublishSnapshot });
    endpoint.connectImpl = async id => {
      const receiver = remote.find(peer => peer.id === id)!;
      if (receiver.name === "Away") throw new Error("Offline");
      const link = createMemoryLink("00".repeat(32), id);
      const replaceAgentTypePublishSnapshot = receiver.name === "Unconfirmed" ? async () => {
        link.b.close(PEER_CLOSE.done, "reply lost");
        return "backup";
      } : receiver.replaceAgentTypePublishSnapshot;
      void serveTrustedConnection(link.b, {
        setTimer: clock.setTimer, peerName: async () => "paired", log: () => {},
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
        replaceAgentTypePublishSnapshot,
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links.filter(link => link.connected).length === 4 && service.view().links[3]?.lastError !== null);
      expect(await service.publishAgentTypes()).toEqual([
        { name: "Laptop", error: null },
        { name: "Desk", error: "Could not back up agent types" },
        { name: "Legacy", error: "Peer does not support publishing agent types and SSH files" },
        { name: "Away", error: "Publish was not attempted because the peer is offline" },
        { name: "Unconfirmed", error: "outcome unknown — check Unconfirmed", unknown: true },
      ]);
      expect(readAgentTypePublishSnapshot).toHaveBeenCalledTimes(1);
      expect(success).toHaveBeenCalledWith(snapshot, expect.any(Function));
      expect(refusal).toHaveBeenCalledWith(snapshot, expect.any(Function));
      expect(endpoint.connects).toEqual(remote.map(peer => peer.id));
    } finally { await service.shutdown(); }
  });

  test("checks the dashboard caller before reading any files or peers", async () => {
    const readAgentTypePublishSnapshot = mock(async () => empty);
    const caller = gate<string | null>();
    const { service, calls } = makeService({ remoteStartDenial: caller.promise, readAgentTypePublishSnapshot });
    try {
      await expect(service.publishAgentTypes()).rejects.toThrow("checking whether publishing agent types and SSH files is allowed");
      caller.resolve("Only a human can start an agent on another machine");
      await flushMicrotasks();
      await expect(service.publishAgentTypes()).rejects.toThrow("Only a human can publish agent types and SSH files to paired machines");
      expect(readAgentTypePublishSnapshot).not.toHaveBeenCalled();
      expect(calls.readPeers).toBe(0);
    } finally { await service.shutdown(); }
  });

  test("reports a local snapshot failure for every paired peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop" });
    await addPeer({ id: "ab".repeat(32), name: "Desk" });
    const readAgentTypePublishSnapshot = mock(async () => { throw new Error("SSH files could not be read"); });
    const { service, logs } = makeService({ readAgentTypePublishSnapshot });
    try {
      await service.bootIfPaired();
      expect(await service.publishAgentTypes()).toEqual([
        { name: "Laptop", error: "SSH files could not be read" },
        { name: "Desk", error: "SSH files could not be read" },
      ]);
      expect(readAgentTypePublishSnapshot).toHaveBeenCalledTimes(1);
      expect(logs.some(line => line.includes(`transfer started: ${AGENT_TYPE_PUBLISH_OP}`))).toBe(false);
    } finally { await service.shutdown(); }
  });

  test("reports a peer unpaired during the local snapshot", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop" });
    const { service } = makeService({ readAgentTypePublishSnapshot: async () => {
      await removePeer(ID_REMOTE);
      return empty;
    } });
    try {
      await service.bootIfPaired();
      expect(await service.publishAgentTypes()).toEqual([{ name: "Laptop", error: "Machine is no longer paired" }]);
    } finally { await service.shutdown(); }
  });

  test("reports endpoint ownership for each paired peer and returns an empty result after unpairing the last", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop" });
    const readAgentTypePublishSnapshot = mock(async () => empty);
    const { service } = makeService({ readAgentTypePublishSnapshot, acquireLock: async () => ({ acquired: false, ownerPid: 123 }) });
    try {
      await service.bootIfPaired();
      expect(await service.publishAgentTypes()).toEqual([{ name: "Laptop", error: "Peering is disabled: ib watch pid 123 owns the endpoint." }]);
      await removePeer(ID_REMOTE);
      expect(await service.publishAgentTypes()).toEqual([]);
      expect(readAgentTypePublishSnapshot).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });

  test("states that no publish was attempted for a peer whose first connection is pending", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop" });
    const { service, endpoint } = makeService({ readAgentTypePublishSnapshot: async () => empty });
    endpoint.connectImpl = () => new Promise(() => {});
    try {
      await service.bootIfPaired();
      expect(await service.publishAgentTypes()).toEqual([{ name: "Laptop", error: "Publish was not attempted because the peer is connecting" }]);
    } finally { await service.shutdown(); }
  });

  test("uses the production receiver to replace files for a paired caller without forwarding", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop" });
    const types = join(home, ".itsybitsy", "agent-types");
    await Bun.write(join(types, "old.md"), "Old instructions\n");
    const ssh = join(home, ".itsybitsy", "ssh");
    await Bun.write(join(ssh, "config"), "Old config\n");
    const defaults = defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null);
    const readAgentTypePublishSnapshot = mock(async () => empty);
    const { service, endpoint } = makeService({
      remoteStartDenial: "Only a human can start an agent on another machine",
      readAgentTypePublishSnapshot, replaceAgentTypePublishSnapshot: defaults.replaceAgentTypePublishSnapshot,
    });
    endpoint.connectImpl = () => new Promise(() => {});
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    try {
      const files = [{ name: "worker.md", content: "New instructions\n" }];
      const snapshot = { files, ssh: null };
      await requestPublishAgentTypes(conn, encodeAgentTypePublish(snapshot), "Desk", createFakeClock().setTimer);
      expect(await defaults.readAgentTypePublishSnapshot!()).toEqual(snapshot);
      expect(await Bun.file(join(types, "old.md")).exists()).toBe(false);
      await expect(stat(ssh)).rejects.toMatchObject({ code: "ENOENT" });
      expect(readAgentTypePublishSnapshot).not.toHaveBeenCalled();
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });
});

describe("PeerService trusted ALPN", () => {
  test("answers a listed peer from agents(), projected to the allowed fields, and closes anyone else unread", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const local = makeAgent({ id: "agent-1", repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "waiting" });
    // Only the prompt's 160-character excerpt crosses (SPEC §20.4): the secret sits past it.
    Object.assign(local.meta, { prompt: `${"Plan the release. ".repeat(10)}SECRET PROMPT`, agentType: "worker", manager: "agent-0", nickname: "nick" });
    let snapshots = 0;
    const { service, endpoint } = makeService({
      snapshot: () => {
        snapshots++;
        return { coordinator: null, repos: [], agents: toRemoteAgents([local]), questions: [] };
      },
    });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const selfId = service.view().selfId!;

    const listed = incomingFrom(endpoint, selfId, PEER_ALPN);
    const reply = await requestAgents(listed);
    expect(reply).toEqual({ coordinator: null, repos: [], agents: toRemoteAgents([local]), questions: [] });
    expect(JSON.stringify(reply)).not.toContain("SECRET");
    expect(snapshots).toBe(1);

    const strangerLink = createMemoryLink("d4".repeat(32), selfId);
    endpoint.push({ accept: async () => serviceConnection(strangerLink.b, PEER_ALPN) });
    await expect(requestAgents(strangerLink.a)).rejects.toThrow();
    expect(strangerLink.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(snapshots).toBe(1);

    listed.close(PEER_CLOSE.done, "done");
    await service.shutdown();
  });

  test("a permissions request reaches remotePermissions on this machine's agent, as the paired peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const repo = join(home, "app");
    await Bun.write(join(agentsDir(repo), "worker", "meta.json"), JSON.stringify(makeAgent({ id: "worker" }).meta));
    const notices: unknown[][] = [];
    const remotePermissions: RemotePermissionDeps = {
      listRepos: async () => [{ name: "App", path: repo }],
      effectiveSpawnCapability: async () => false,
      grantAgentPermission: mock<RemotePermissionDeps["grantAgentPermission"]>(async () => ({ ok: true })),
      setAgentSpawnCapability: async () => ({ ok: true }),
      notice: (...args) => { notices.push(args); },
    };
    const { service, endpoint, logs } = makeService({ remotePermissions });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    try {
      expect(await requestPermissions(conn, { repo: "app", id: "worker", allow: "Read" }, "Desk", createFakeClock().setTimer))
        .toEqual({ canSpawnChildren: false });
      expect(remotePermissions.grantAgentPermission).toHaveBeenCalledWith(expect.objectContaining({ id: "worker", repoPath: repo }), "Read");
      expect(notices).toEqual([["Laptop C added Read to worker allow list in App", "info"]]);
      expect(logs).toContain("Laptop C added Read to worker allow list in App");
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("an agent-esc request reaches remoteEsc on this machine's agent, as the paired peer", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const repo = join(home, "app");
    await Bun.write(join(agentsDir(repo), "worker", "meta.json"), JSON.stringify(makeAgent({ id: "worker" }).meta));
    const notices: unknown[][] = [];
    const remoteEsc: RemoteEscDeps = {
      prepareCoordinatorEscape: async () => { throw new Error("Unexpected coordinator Escape"); },
      listRepos: async () => [{ name: "App", path: repo }],
      sendTmuxEscape: mock<RemoteEscDeps["sendTmuxEscape"]>(async () => true),
      notice: (...args) => { notices.push(args); },
    };
    const { service, endpoint, logs } = makeService({ remoteEsc });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    try {
      await requestAgentEsc(conn, { repo: "app", id: "worker" }, createFakeClock().setTimer);
      expect(remoteEsc.sendTmuxEscape).toHaveBeenCalledWith("tmux-worker");
      expect(notices).toEqual([["Laptop C sent Esc to worker in App"]]);
      expect(logs).toContain("Laptop C sent Esc to worker in App");
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("a framed remote start shows its receipt row, and shutdown cancels it and removes the partial", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    await writeFile(join(home, ".itsybitsy", "machine-name"), "laptop");
    const staging = join(home, "staging");
    const newAgent = mock<RemoteSpawnDeps["newAgent"]>(async () => ({ ok: true, exitCode: 0, stdout: "agent-1", stderr: "" }));
    const { service, endpoint } = makeService({ remoteSpawn: {
      listSpawnableTypes: listSpawnableTypeNamesSync, listRepos: async () => [{ name: "app", path: "/local/app" }], newAgent, notice() {},
      attachments: createAttachmentReceiver({ tempDir: home, stagingRoot: staging, hasFreeSpace: async () => true }),
    } });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const files = [{ name: "a.txt", size: 3, sha256: new Bun.CryptoHasher("sha256").update("abc").digest("hex"), spellings: ["./a.txt"] }];
    const stream = await conn.openBi();
    await stream.writeAll(encodeFrameHeader({ op: "new-agent", repo: "app", type: "worker", prompt: "use ./a.txt", files }));
    await stream.writeAll(Buffer.from("a"));
    await waitFor(() => service.view().incoming?.[0]?.bytes === 1);
    expect(service.view().incoming).toEqual([{ id: expect.any(String), label: "Laptop C → new agent in app", bytes: 1, total: 3 }]);
    await service.shutdown();
    await waitFor(async () => (await readdir(join(staging, "incoming"))).length === 0);
    expect(service.view().incoming ?? []).toEqual([]);
    expect(newAgent).not.toHaveBeenCalled();
    conn.close(PEER_CLOSE.done, "done");
  });

  test("each trusted connection logs its path when it opens and each time its selected path changes; the watch stops on close", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint, logs } = makeService();
    const dialedPaths = new FakePaths();
    dialedPaths.current = [
      { selected: true, relay: true, remoteAddr: "https://relay.example./", rttMs: 140 },
      { selected: false, relay: false, remoteAddr: "198.51.100.4:61000", rttMs: 0 },
    ];
    endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer, peerName: async () => "paired", log: () => {},
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      });
      return serviceConnection(link.a, PEER_ALPN, dialedPaths);
    };
    const peer = `Laptop C (${ID_REMOTE.slice(0, 10)})`;
    const pathLines = () => logs.filter(line => / (dialed|accepted) /.test(line));
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      expect(pathLines()).toEqual([`peer link: dialed ${peer}: relayed via https://relay.example./, rtt 140 ms`]);

      // The relay to direct upgrade, then a repeat event for the same path: one line.
      dialedPaths.select({ selected: true, relay: false, remoteAddr: "198.51.100.4:61000", rttMs: 31 });
      dialedPaths.select({ selected: true, relay: false, remoteAddr: "198.51.100.4:61000", rttMs: 29 });
      expect(pathLines().at(-1)).toBe(`peer link: dialed ${peer}: path changed: direct to 198.51.100.4:61000, rtt 31 ms`);
      expect(pathLines()).toHaveLength(2);

      // The other side's own dial, accepted here.
      const acceptedPaths = new FakePaths();
      const inbound = createMemoryLink(ID_REMOTE, service.view().selfId!);
      endpoint.push({ accept: async () => serviceConnection(inbound.b, PEER_ALPN, acceptedPaths) });
      await waitFor(() => acceptedPaths.watchers.size === 1, { message: "accepted" });
      expect(pathLines().at(-1)).toBe(`peer link: accepted ${peer}: direct to 192.0.2.7:4433, rtt 12 ms`);
      inbound.a.close(PEER_CLOSE.done, "done");
      await waitFor(() => acceptedPaths.watchers.size === 0, { message: "accepted watch stopped" });

      // A connection that fails the allowlist gets no path line and no watch.
      const strangerId = "d4".repeat(32);
      const strangerPaths = new FakePaths();
      const stranger = createMemoryLink(strangerId, service.view().selfId!);
      endpoint.push({ accept: async () => serviceConnection(stranger.b, PEER_ALPN, strangerPaths) });
      await waitFor(() => stranger.a.closeInfo() !== null, { message: "stranger closed" });
      expect(stranger.a.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.notPeer });
      expect(logs.filter(line => line.includes(strangerId.slice(0, 10)))).toEqual([
        `peer link: closed a connection from ${strangerId.slice(0, 10)}: not a peer`,
      ]);
      expect(strangerPaths.watchers.size).toBe(0);
      expect(pathLines()).toHaveLength(3);
    } finally {
      await service.shutdown();
    }
    await waitFor(() => dialedPaths.watchers.size === 0, { message: "dialed watch stopped" });
  });

  test("an inbound framed start logs one transfer line once it owns its body and one at its commit: the spawn after it is not counted", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    await writeFile(join(home, ".itsybitsy", "machine-name"), "laptop");
    let spawnTakes = () => {};
    const newAgent = mock<RemoteSpawnDeps["newAgent"]>(async () => {
      spawnTakes(); // a worktree and a tmux session take seconds
      return { ok: true, exitCode: 0, stdout: "agent-1", stderr: "" };
    });
    const { service, endpoint, logs, clock } = makeService({ remoteSpawn: {
      listSpawnableTypes: listSpawnableTypeNamesSync, listRepos: async () => [{ name: "app", path: "/local/app" }], newAgent, notice() {},
      attachments: createAttachmentReceiver({ tempDir: home, stagingRoot: join(home, "staging"), hasFreeSpace: async () => true }),
    } });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const start = async (sha256: string) => {
      const stream = await conn.openBi();
      await stream.writeAll(encodeFrameHeader({ op: "new-agent", repo: "app", type: "worker", prompt: "use ./a.txt",
        files: [{ name: "a.txt", size: 3, sha256, spellings: ["./a.txt"] }] }));
      await stream.writeAll(Buffer.from("abc"));
      await stream.finish();
      return JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)));
    };
    const peer = `Laptop C (${ID_REMOTE.slice(0, 10)})`;
    const abc = new Bun.CryptoHasher("sha256").update("abc").digest("hex");
    try {
      spawnTakes = () => clock.jump(8_000);
      expect(await start(abc)).toEqual({ ok: true, id: "agent-1" });
      expect(await start("0".repeat(64))).toEqual({ op: "error", reason: "Attachment hash mismatch" });
      // A spawn that fails after the whole body arrived: the transfer itself was fine.
      newAgent.mockImplementationOnce(async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "worktree add failed" }));
      expect(await start(abc)).toEqual({ op: "error", reason: "worktree add failed" });
      expect(logs.filter(line => line.includes("transfer"))).toEqual([
        `peer link: transfer started: new-agent from ${peer}: 1 file, 3 bytes`,
        `peer link: transfer ok: new-agent from ${peer}: 3 of 3 bytes in 0.0 s, 2.9 KB/s`,
        `peer link: transfer started: new-agent from ${peer}: 1 file, 3 bytes`,
        `peer link: transfer failed (Attachment hash mismatch): new-agent from ${peer}: 3 of 3 bytes in 0.0 s, 2.9 KB/s`,
        `peer link: transfer started: new-agent from ${peer}: 1 file, 3 bytes`,
        `peer link: transfer ok: new-agent from ${peer}: 3 of 3 bytes in 0.0 s, 2.9 KB/s`,
      ]);
    } finally {
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });
});

/** What the wrapper's readToEnd throws for a stream longer than its limit (iroh.ts isIrohTooLong). */
const irohTooLong = () => new IrohError("RecvStream.readToEnd", "TooLong");

/** `stream` with its reads failing as `fail` says. */
function failingReads(stream: ServiceStream, fail: () => Error): ServiceStream {
  return {
    write: bytes => stream.write(bytes),
          resetSending: () => stream.resetSending(),
          stopReceiving: () => stream.stopReceiving(),
          read: limit => stream.read(limit),
    writeAll: (bytes) => stream.writeAll(bytes),
    cancel: () => stream.cancel(),
    finish: () => stream.finish(),
    setPriority: (priority) => stream.setPriority(priority),
    readToEnd: async () => {
      throw fail();
    },
  };
}

describe("toPairConnection maps iroh's TooLong to PairProtocolError", () => {
  for (const [alpn, reason] of [
    [PAIR_ALPN, `message longer than ${PAIR_MAX_MESSAGE_BYTES} bytes`],
    [PEER_ALPN, `request longer than ${NEW_AGENT_MAX_REQUEST_BYTES} bytes`],
  ] as const) {
    test(`on the ${alpn} ALPN: an over-long message closes the connection with code 3 and says why`, async () => {
      // A listed peer, so the trusted ALPN reads its request at all.
      await addPeer({ id: ID_REMOTE, name: "Laptop C" });
      const { service, endpoint } = makeService();
      endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial stays pending
      service.openDialog();
      await waitFor(() => service.view().status.kind === "listening", { message: "listening" });
      const link = createMemoryLink(ID_REMOTE, service.view().selfId!);
      const conn = serviceConnection(link.b, alpn);
      endpoint.push({
        accept: async () => ({ ...conn, acceptBi: async () => failingReads(await conn.acceptBi(), irohTooLong) }),
      });

      const stream = await link.a.openBi();
      await stream.writeAll(alpn === PAIR_ALPN ? encodePairMessage({ op: "pair-hello" }) : Buffer.alloc(NEW_AGENT_MAX_REQUEST_BYTES + 1, "a"));
      await stream.finish();
      await waitFor(() => link.a.closeInfo() !== null, { message: "the connection closed" });
      // Unmapped, the pair ALPN would close it as a "connection error", and the
      // trusted ALPN would not close it at all.
      expect(link.a.closeInfo()).toEqual({ byPeer: true, code: alpn === PAIR_ALPN ? PAIR_CLOSE.error : PEER_CLOSE.error, reason });
      await service.shutdown();
    });
  }

  test("on both stream directions; any other read error passes through unchanged", async () => {
    const link = createMemoryLink(ID_REMOTE, "00".repeat(32));
    const other = new IrohError("RecvStream.readToEnd", "Reset");
    const conn = serviceConnection(link.a, PEER_ALPN);
    const opened = toPairConnection({ ...conn, openBi: async () => failingReads(await conn.openBi(), irohTooLong) });
    const read = (await opened.openBi()).readToEnd(1234);
    await expect(read).rejects.toBeInstanceOf(PairProtocolError);
    await expect(read).rejects.toThrow("message longer than 1234 bytes");

    const passthrough = toPairConnection({ ...conn, openBi: async () => failingReads(await conn.openBi(), () => other) });
    await expect((await passthrough.openBi()).readToEnd(10)).rejects.toBe(other);
  });
});

describe("endpoint owner peer-outbox polling", () => {
  test("only the lock owner recovers a ready entry without peers or a bound endpoint", async () => {
    const base = join(home, ".itsybitsy", "peer-outbox");
    const dir = join(base, crypto.randomUUID());
    await mkdir(dir, { recursive: true });
    const { writeTransferOwner } = await import("./transfer-owner");
    await writeTransferOwner(dir, { pid: OTHER.pid, start: OTHER.startEpoch });
    const deps = defaultPeerServiceDeps("Desk", () => {}, () => ({ coordinator: null, agents: [], repos: [], questions: [] }), () => {}, null, home);
    const locked = new PeerService({ ...deps, acquireLock: async () => ({ acquired: false, ownerPid: 42 }) });
    const owner = new PeerService(deps);
    try {
      await locked.bootIfPaired();
      expect((await stat(dir)).isDirectory()).toBe(true);
      await owner.bootIfPaired();
      expect(await readdir(base)).toEqual([]);
      expect(owner.view().status.kind).not.toBe("listening");
    } finally { await locked.shutdown(); await owner.shutdown(); }
  });

  test("a malformed peer list leaves the lock owner recovering without binding", async () => {
    const events: string[] = [];
    const { service, binds } = makeService({ recoverTransfers: async () => { events.push("recover"); },
      readPeers: async () => { events.push("read peers"); throw Error("invalid peer list"); } });
    try {
      await service.bootIfPaired();
      expect(events).toEqual(["recover", "read peers"]);
      expect(binds).toHaveLength(0);
      expect(service.view().peersError).toBe("invalid peer list");
    } finally { await service.shutdown(); }
  });

  test("a suspended recovery retains the service lock through endpoint close", async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const owner = makeService({ recoverTransfers: async () => { if (hold) { entered.resolve(); await held.promise; } } });
    const other = makeService({ acquireLock: () => acquireEndpointLock(OTHER), releaseLock: () => releaseEndpointLock(OTHER),
      recoverTransfers: async () => {} });
    alive.add(OTHER.pid); starts.set(OTHER.pid, OTHER.startEpoch);
    try {
      owner.service.openDialog();
      await waitFor(() => owner.service.view().status.kind === "listening");
      hold = true;
      const sweep = owner.service.bootIfPaired();
      await entered.promise;
      const closing = owner.service.shutdown();
      await other.service.bootIfPaired();
      expect(other.service.view().status.kind).toBe("disabled");
      held.resolve(); await sweep; await closing;
      await other.service.bootIfPaired();
      expect(other.service.view().status.kind).toBe("idle");
    } finally { held.resolve(); await owner.service.shutdown(); await other.service.shutdown(); }
  });

  test("only the owner polls, overlapping ticks send each id once with four active, and endpoint loss stops claims", async () => {
    const base = join(home, ".itsybitsy", "peer-outbox");
    const owner = makeService({ pollOutbox: createPeerOutboxPoll() });
    const secondPoll = mock(createPeerOutboxPoll());
    const second = makeService({ acquireLock: () => acquireEndpointLock(OTHER), pollOutbox: secondPoll });
    const gate = Promise.withResolvers<void>();
    const send = spyOn(owner.service, "sendRemoteMessage").mockImplementation(async (_peer, header) => {
      await gate.promise;
      return header.id;
    });
    const headers = Array.from({ length: 6 }, () => textHeader({ kind: "system" }, "message", { kind: "user" }));
    const abort = new AbortController();
    let requests: ReturnType<typeof handoffRemoteMessage>[] = [];
    try {
      owner.service.openDialog();
      await waitFor(() => owner.service.view().status.kind === "listening");
      second.service.openDialog();
      await waitFor(() => second.service.view().status.kind === "disabled");
      requests = headers.map(header => handoffRemoteMessage(ID_REMOTE, header, abort.signal));
      await waitFor(() => send.mock.calls.length === 4);
      const id = send.mock.calls[0]![1].id;
      const dir = join(base, ".claimed", id + `@${process.pid}-${processStartEpochSecondsCtx.fn(process.pid)}`);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(dir, "request.json"))).mode & 0o777).toBe(0o600);
      await Bun.sleep(300);
      expect(send).toHaveBeenCalledTimes(4);
      gate.resolve();
      expect((await Promise.all(requests)).every(r => r.ok)).toBe(true);
      expect(send.mock.calls.map(call => call[1].id).sort()).toEqual(headers.map(header => header.id).sort());
      expect(send.mock.calls.every(call => call[2] === "handoff")).toBe(true);
      owner.endpoint.failAccept(new Error("lost endpoint"));
      await waitFor(() => owner.service.view().status.kind === "error");
      const pending = textHeader({ kind: "system" }, "after loss", { kind: "user" });
      const path = join(base, pending.id, "request.json");
      await Bun.write(path, JSON.stringify({ peer: ID_REMOTE, header: pending }));
      await Bun.sleep(350);
      expect(await Bun.file(path).exists()).toBe(true);
      expect(send).toHaveBeenCalledTimes(6);
      expect(secondPoll).not.toHaveBeenCalled();
    } finally {
      abort.abort();
      gate.resolve();
      await Promise.all(requests);
      await second.service.shutdown();
      await owner.service.shutdown();
    }
  });

  test("an owner keeps live claims across sweeps and reclaims dead claims without replay", async () => {
    const base = join(home, ".itsybitsy", "peer-outbox", ".claimed");
    const crashed = textHeader({ kind: "system" }, "old", { kind: "user" });
    const done = textHeader({ kind: "system" }, "complete", { kind: "user" });
    const abandoned = join(base, crashed.id + `@${OTHER.pid}-${OTHER.startEpoch}`, "request.json");
    const unread = join(base, done.id + `@${OTHER.pid}-${OTHER.startEpoch}`, "result.json");
    await Bun.write(abandoned, JSON.stringify({ peer: ID_REMOTE, header: crashed }));
    await Bun.write(unread, JSON.stringify({ ok: true, id: done.id }));
    const { writeTransferOwner } = await import("./transfer-owner");
    alive.add(OTHER.pid);
    starts.set(OTHER.pid, OTHER.startEpoch);
    for (const id of [crashed.id, done.id]) await writeTransferOwner(join(base, id + `@${OTHER.pid}-${OTHER.startEpoch}`), { pid: OTHER.pid, start: OTHER.startEpoch! });
    let now = Date.now();
    const tick = createPeerOutboxPoll(() => now);
    let finishedAt = -1;
    const poll: import("./peer-outbox").PeerOutboxPoll = async (...args) => {
      const startedAt = now;
      await tick(...args);
      finishedAt = startedAt;
    };
    const { service } = makeService({ pollOutbox: poll, recoverTransfers: () => tick.recover() });
    const send = spyOn(service, "sendRemoteMessage");
    try {
      service.openDialog();
      await waitFor(() => finishedAt === now);
      now += 599_000;
      await waitFor(() => finishedAt === now);
      now += 29_999;
      await waitFor(() => finishedAt === now);
      expect(await Bun.file(abandoned).exists()).toBe(true);
      expect(await Bun.file(unread).exists()).toBe(true);
      alive.delete(OTHER.pid);
      now++;
      await service.bootIfPaired();
      await waitFor(() => finishedAt === now);
      expect(await Bun.file(abandoned).exists()).toBe(false);
      expect(await Bun.file(unread).exists()).toBe(false);
      expect(send).not.toHaveBeenCalled();
    } finally { await service.shutdown(); }
  });
});

test("watcher shutdown aborts an outbox worker and waits for its cleanup", async () => {
  const started = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const header = textHeader({ kind: "system" }, "hello", { kind: "user" });
  let signal: AbortSignal | undefined;
  const { service } = makeService({ pollOutbox: async send => {
    try { await send(ID_REMOTE, header, {}); } finally { await cleanup.promise; }
  } });
  spyOn(service, "sendRemoteMessage").mockImplementation(async (_id, _header, _src, transfer) => {
    signal = transfer!.signal;
    started.resolve();
    return new Promise(resolve => signal!.addEventListener("abort", () => resolve(header.id), { once: true }));
  });
  await service.openDialog();
  await started.promise;
  let done = false;
  const stop = service.shutdown().then(() => { done = true; });
  await Bun.sleep(10);
  expect(signal?.aborted).toBe(true);
  expect(done).toBe(false);
  cleanup.resolve();
  await stop;
});

describe("scheduled remote runs and the endpoint owner (SPEC §21.2)", () => {
  const TASK = { machine: ID_REMOTE, repo: "web", agentType: "worker", prompt: "Check the build", cron: "* * * * *", autoRetire: false };

  /** Run `body` with setInterval handed to the test, which fires the timers itself. */
  async function withCapturedIntervals(body: (armed: Array<{ fn: () => void; ms: number }>) => Promise<void>): Promise<void> {
    const g = globalThis as unknown as { setInterval: (fn: () => void, ms?: number) => unknown; clearInterval: (handle?: unknown) => void };
    const realSetInterval = g.setInterval;
    const realClearInterval = g.clearInterval;
    const armed: Array<{ fn: () => void; ms: number; handle: object }> = [];
    g.setInterval = (fn, ms = 0) => {
      const handle = {};
      armed.push({ fn, ms, handle });
      return handle;
    };
    g.clearInterval = (handle) => {
      const i = armed.findIndex(a => a.handle === handle);
      if (i !== -1) armed.splice(i, 1);
      else realClearInterval(handle);
    };
    try {
      await body(armed);
    } finally {
      g.setInterval = realSetInterval;
      g.clearInterval = realClearInterval;
    }
  }

  /** A scheduler wired to `service` as startDashboard wires it, with the real store. */
  function schedulerFor(service: PeerService, now: () => number, started: string[]): Scheduler {
    return new Scheduler({
      now,
      readTasks: readScheduledTasks,
      claimRun: claimScheduledRun,
      recordResult: recordScheduledRunResult,
      startLocal: async () => { throw new Error("no local task in this test"); },
      startRemote: (task, prompt, signal) => {
        started.push(task.id);
        return service.startRemoteAgent(task.machine!, { repo: task.repo, type: task.agentType, prompt, autoRetire: task.autoRetire }, { signal });
      },
      remoteRunsHere: () => !service.endpointOwnedElsewhere,
      machineName: "Desk",
      targetName: id => id ?? "Desk",
      log: () => {},
      notice: () => {},
      refresh: () => {},
    });
  }

  test("a dashboard that lost the endpoint lock leaves a remote run unclaimed while the 30 s lock poll asks again", async () => {
    alive.add(OTHER.pid);
    starts.set(OTHER.pid, OTHER.startEpoch);
    await mkdir(peerDir(), { recursive: true });
    await writeFile(peerEndpointLockFile(), `${OTHER.pid} ${OTHER.startEpoch}\n`);
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    await createScheduledTask(TASK);
    // Holds the lock poll's lock check open, so the scheduler's tick runs inside it.
    let lockGate: Promise<void> | null = null;

    await withCapturedIntervals(async (armed) => {
      const { service } = makeService({
        recoverTransfers: async () => {},
        acquireLock: async () => {
          if (lockGate) await lockGate;
          return acquireEndpointLock();
        },
      });
      let nowMs = Date.now();
      const started: string[] = [];
      const scheduler = schedulerFor(service, () => nowMs, started);
      try {
        await service.bootIfPaired();
        expect(service.view().status).toEqual({ kind: "disabled", ownerPid: OTHER.pid });
        scheduler.start();
        // ib watch arms the lock poll (in bootIfPaired), then the scheduler's tick,
        // both every 30 s: each period they fire in that order, in one turn.
        const timers = armed.filter(a => a.ms === 30_000);
        expect(timers).toHaveLength(2);

        nowMs += 60_000; // a run is due
        const held = Promise.withResolvers<void>();
        lockGate = held.promise;
        for (const timer of timers) timer.fn();
        expect(service.view().status.kind).toBe("starting");
        await scheduler.tick(); // the tick the timer started

        expect(started).toEqual([]);
        expect((await readScheduledTasks())[0]!.lastRunAt).toBeUndefined();
        held.resolve();
        await waitFor(() => service.view().status.kind === "disabled", { message: "the lock poll to find the owner again" });
      } finally {
        lockGate = null;
        await scheduler.stop();
        await service.shutdown();
      }
    });
  });

  test("a single dashboard whose bind failed still claims a remote run and records why it did not start", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const task = await createScheduledTask(TASK);
    const { service } = makeService({ recoverTransfers: async () => {} }, [new Error("network is unreachable")]);
    let nowMs = Date.now();
    const started: string[] = [];
    const scheduler = schedulerFor(service, () => nowMs, started);
    try {
      await service.bootIfPaired();
      expect(service.view().status.kind).toBe("error");

      nowMs += 60_000;
      await scheduler.tick();

      expect(started).toEqual([task.id]);
      const stored = (await readScheduledTasks())[0]!;
      expect(stored.lastRunAt).toBeGreaterThan(0);
      expect(stored.lastError).toBe("Machine is disconnected");
    } finally {
      await scheduler.stop();
      await service.shutdown();
    }
  });
});

describe("watch log copies (ib export-logs)", () => {
  const remoteFiles: WatchLogFile[] = [
    { name: "watch.log", body: Buffer.from("remote newest\n") },
    { name: "watch.log.1", body: Buffer.from("remote older\n") },
  ];

  test("the CLI's request reaches the peer through the outbox and the poller's connection", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service, endpoint, clock } = makeService({ pollOutbox: createPeerOutboxPoll() });
    const responderLogs: string[] = [];
    const flags: boolean[] = [];
    endpoint.connectImpl = async (id) => {
      const link = createMemoryLink("00".repeat(32), id);
      void serveTrustedConnection(link.b, {
        setTimer: createFakeClock().setTimer, peerName: async () => "Desk", log: (line) => responderLogs.push(line),
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
        readWatchLog: async includeCoordinatorStatus => {
          flags.push(includeCoordinatorStatus);
          return { name: "laptop-c", version: "9.9.9", files: remoteFiles };
        },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    try {
      await service.bootIfPaired();
      await waitFor(() => service.view().links[0]?.connected === true);
      const result = await handoffWatchLog(ID_REMOTE, "Laptop C", new AbortController().signal);
      expect(result).toMatchObject({ ok: true, exitCode: 0, stderr: "" });
      const copy = decodeWatchLogOutput(result.stdout);
      expect(copy).toMatchObject({ name: "laptop-c", version: "9.9.9", sentAt: clock.now(), headerAt: clock.now(), doneAt: clock.now() });
      expect(copy.files.map((file) => [file.name, Buffer.from(file.body).toString()])).toEqual([
        ["watch.log", "remote newest\n"], ["watch.log.1", "remote older\n"],
      ]);
      expect(flags).toEqual([true]);
      expect(responderLogs).toContain("peer link: wrote the watch log to Desk (0000000000) (2 files, 0.0 MB)");
    } finally {
      await service.shutdown();
    }
  });

  test("a disconnected peer is reported with the service's reason", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const { service } = makeService({ pollOutbox: createPeerOutboxPoll() });
    try {
      await service.bootIfPaired();
      await waitFor(() => typeof service.view().links[0]?.lastError === "string");
      expect(await handoffWatchLog(ID_REMOTE, "Laptop C", new AbortController().signal))
        .toMatchObject({ ok: false, exitCode: 1, stderr: "Machine is disconnected" });
    } finally {
      await service.shutdown();
    }
  });

  test("an accepted trusted connection gets the available files from the default reader", async () => {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const coordinatorHome = join(home, ".itsybitsy");
    const logPath = join(coordinatorHome, "watch.log");
    const files = {
      "watch.log": "remote newest\n",
      "system-coordinator-state.json": '{ "state": "waiting", "at": 42 }\n',
      "telegram-name-status.json": '{ "applied": "running", "baseName": "Winston" }\n',
    };
    for (const [name, body] of Object.entries(files)) await writeFile(join(coordinatorHome, name), body);
    const { readWatchLog } = defaultPeerServiceDeps("desk", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null);
    const { service, endpoint, logs } = makeService({ readWatchLog });
    endpoint.connectImpl = () => new Promise(() => {}); // the poller's own dial to ID_REMOTE stays pending
    await service.bootIfPaired();
    const conn = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const previousLogPath = getWatchLogPath();
    setWatchLogPath(logPath);
    try {
      const copy = await requestWatchLog(conn, createFakeClock().setTimer, undefined, Date.now, { includeCoordinatorStatus: false });
      expect(copy).toMatchObject({ name: "desk", version: IB_VERSION });
      expect(copy.files.map(file => [file.name, Buffer.from(file.body).toString()])).toEqual([["watch.log", files["watch.log"]]]);
      await waitFor(() => logs.includes(`peer link: wrote the watch log to Laptop C (${ID_REMOTE.slice(0, 10)}) (1 file, 0.0 MB)`));
      // The reply's write is one of the service's transfers.
      expect(logs).toContain(`peer link: transfer started: watch-log to Laptop C (${ID_REMOTE.slice(0, 10)}): 1 file, 14 bytes`);
      expect(logs.some(line => line.startsWith(`peer link: transfer ok: watch-log to Laptop C (${ID_REMOTE.slice(0, 10)}): 14 of 14 bytes written in `))).toBe(true);
      const withStatus = await requestWatchLog(conn, createFakeClock().setTimer);
      expect(withStatus.files.map(file => [file.name, Buffer.from(file.body).toString()])).toEqual(Object.entries(files));
    } finally {
      setWatchLogPath(previousLogPath);
      conn.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });
});

test("a paired usage scan admits only the fixed operation and keeps local errors private", async () => {
  await addPeer({ id: ID_REMOTE, name: "Peer" });
  const finish = gate<void>();
  const scan = mock(() => finish.promise);
  const { service, endpoint, clock, logs } = makeService({ scanUsage: scan });
  let peer: MemoryConnection | undefined;
  try {
    await service.bootIfPaired();
    peer = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const invalid = await rawRequest(peer, new TextEncoder().encode(JSON.stringify({ op: "usage-scan", rescan: true })));
    expect(JSON.parse(new TextDecoder().decode(invalid as Uint8Array))).toEqual({
      op: "error", reason: "Usage scan takes no remote options",
    });
    expect(scan).not.toHaveBeenCalled();
    const pending = requestUsageScan(peer, clock.setTimer, {}).then(
      () => null, (err: Error) => err.message,
    );
    await waitFor(() => scan.mock.calls.length === 1);
    await expect(requestUsageScan(peer, clock.setTimer, {})).rejects.toThrow("already running");
    await expect(requestAgents(peer, clock.setTimer)).resolves.toMatchObject({ agents: [] });
    finish.reject(new Error("failed to open /private/usage/index.sqlite"));
    expect(await pending).toBe("Usage scan failed on peer (run ib usage scan there for details)");
    expect(logs.join("\n")).toContain("local usage scan failed");
    expect(logs.join("\n")).not.toContain("/private/usage/index.sqlite");
  } finally {
    finish.resolve();
    peer?.close(PEER_CLOSE.done, "done");
    await service.shutdown();
  }
});

test("usage scan CLI collects committed results and fetches snapshots from the peers connected at startup", async () => {
  const local = await createCliFixture();
  const first = await createCliFixture();
  const second = await createCliFixture();
  setUserHome(local.home);
  isPidAliveCtx.reset();
  processStartEpochSecondsCtx.set(fixtureProcessStart);
  resetProcessStartEpochSecondsCache();
  const secondId = "d4".repeat(32);
  const offlineId = "e5".repeat(32);
  const remotes = new Map([[ID_REMOTE, first], [secondId, second]]);
  const conn = new Map<string, MemoryConnection>();
  const requests: Array<{ id: string; finish: ReturnType<typeof gate<void>>; committed: boolean }> = [];
  const pending = new Set<Promise<unknown>>();
  const { service, endpoint, clock } = makeService({
    pollOutbox: createPeerOutboxPoll(), writeRemoteAgents, usageCache: new UsagePeerCache(),
  });
  const countRuns = (index: string) => {
    using db = new Database(index, { readonly: true });
    // A scan that is closing the index locks it for a moment.
    db.exec("PRAGMA busy_timeout = 30000");
    return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM scan_runs").get()!.count;
  };
  const indexOf = (fixture: typeof local) => usageIndexPath(usageDirectory(fixture.home));
  const tryScan = (args: string[]) => {
    let returned = false;
    const run = local.run(["usage", "scan", "--peers", "--json", ...args])
      .finally(() => { returned = true; pending.delete(run); });
    void run.catch(() => {});
    pending.add(run);
    return { run, returned: () => returned };
  };
  try {
    await local.addRepo("local");
    const native = await first.addRepo("remote");
    await second.addRepo("remote");
    const nativeRoot = join(first.home, ".claude", "projects", "native");
    await mkdir(nativeRoot, { recursive: true });
    await Bun.write(join(nativeRoot, "session.jsonl"), JSON.stringify({
      type: "assistant", timestamp: "2026-11-02T01:00:00Z", sessionId: "abcd1234-abcd-1234-abcd-1234abcd1234",
      cwd: native, message: { id: "native", model: "claude-sonnet-4-6", usage: { input_tokens: 13, output_tokens: 7 } },
    }) + "\n");
    await addPeer({ id: ID_REMOTE, name: "First" });
    await addPeer({ id: secondId, name: "Second" });
    await addPeer({ id: offlineId, name: "Offline" });
    endpoint.connectImpl = async id => {
      const fixture = remotes.get(id);
      if (!fixture) throw new Error("Offline");
      const link = createMemoryLink("00".repeat(32), id);
      conn.set(id, link.b);
      void serveTrustedConnection(link.b, {
        setTimer: clock.setTimer, peerName: async () => "Local", log: () => {},
        snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
        publishedUsagePath: () => publishedUsagePath(usageDirectory(fixture.home)),
        scanUsage: async () => {
          const finish = gate<void>();
          const request = { id, finish, committed: false };
          requests.push(request);
          await finish.promise;
          const result = await fixture.run(["usage", "scan-worker"]);
          if (result.exitCode !== 0) throw new Error(result.stderr);
          expect(result.stdout.trim()).toBe("usage scan committed");
          request.committed = true;
        },
      });
      return serviceConnection(link.a, PEER_ALPN);
    };
    await service.bootIfPaired();
    await waitFor(() => service.view().links.filter(link => link.connected).length === 2);

    const firstRun = tryScan(["--repo", "local", "--timezone", "UTC", "--rescan"]);
    await waitFor(() => requests.length === 2);
    const waitOn = (id: string) => requests.find(request => request.id === id)!.finish;
    waitOn(ID_REMOTE).resolve();
    await waitFor(() => requests.some(request => request.id === ID_REMOTE && request.committed));
    // Other streams still get answers after the quick-read and transfer idle windows.
    clock.advance(2 * IDLE_TIMEOUT_MS);
    expect(await requestAgents(conn.get(secondId)!.peer, clock.setTimer)).toMatchObject({ agents: [] });
    expect(firstRun.returned()).toBe(false);
    waitOn(secondId).resolve();
    const success = await firstRun.run;
    expect(success.exitCode).toBe(0);
    const fetched = { scanCompletedAt: expect.any(String), fetchedAt: expect.any(String) };
    expect(JSON.parse(success.stdout)).toMatchObject({
      window: { timezone: "UTC" },
      published: { scanCompletedAt: expect.any(String), fetchedAt: null },
      peers: [{ id: ID_REMOTE, name: "First", ok: true, snapshot: fetched }, { id: secondId, name: "Second", ok: true, snapshot: fetched }],
    });
    // Each peer's scan published its own history, which this install now holds.
    for (const [id, total] of [[ID_REMOTE, 7], [secondId, null]] as const) {
      using cached = new Database(peerUsagePath(id), { readonly: true });
      expect(cached.query("SELECT SUM(output) AS total FROM usage_events").get()).toEqual({ total });
    }
    expect(await Bun.file(publishedUsagePath()).exists()).toBe(true);
    expect(countRuns(indexOf(first))).toBe(1);
    expect(countRuns(indexOf(second))).toBe(1);
    {
      using db = new Database(indexOf(first), { readonly: true });
      const scan = db.query<{ options: string }, []>("SELECT options FROM scan_runs").get()!;
      expect(JSON.parse(scan.options)).toMatchObject({ repos: [], timezone: "America/Chicago", rescan: false });
      expect(db.query("SELECT output FROM usage_events").all()).toEqual([{ output: 7 }]);
    }

    requests.length = 0;
    const secondRun = tryScan([]);
    await waitFor(() => requests.length === 2);
    waitOn(ID_REMOTE).reject(new Error("fixture scan failure"));
    await waitFor(() => countRuns(indexOf(local)) === 2);
    expect(secondRun.returned()).toBe(false);
    waitOn(secondId).resolve();
    const failure = await secondRun.run;
    expect(failure.exitCode).toBe(1);
    expect(JSON.parse(failure.stdout).peers).toEqual([
      { id: ID_REMOTE, name: "First", ok: false, error: "fixture scan failure" },
      { id: secondId, name: "Second", ok: true, snapshot: fetched },
    ]);

    requests.length = 0;
    const thirdRun = tryScan(["--repo", "missing"]);
    await waitFor(() => requests.length === 2);
    conn.get(ID_REMOTE)!.close(PEER_CLOSE.done, "test disconnect");
    waitOn(ID_REMOTE).reject(new Error("fixture scan stopped"));
    expect(thirdRun.returned()).toBe(false);
    waitOn(secondId).resolve();
    const lost = await thirdRun.run;
    expect(lost.exitCode).toBe(1);
    expect(JSON.parse(lost.stdout)).toMatchObject({
      localError: expect.stringContaining("missing"),
      peers: [
        { id: ID_REMOTE, name: "First", ok: false, error: expect.stringContaining("outcome unknown") },
        { id: secondId, name: "Second", ok: true, snapshot: fetched },
      ],
    });
    expect(countRuns(indexOf(second))).toBe(3);
    expect(endpoint.connects).toContain(offlineId);

    await service.shutdown();
    const plain = await local.run(["usage", "scan", "--json"]);
    expect(plain.exitCode).toBe(0);
    expect(JSON.parse(plain.stdout)).not.toHaveProperty("peers");
    expect(countRuns(indexOf(local))).toBe(3);
  } finally {
    for (const request of requests) request.finish.reject(new Error("test cleanup"));
    await service.shutdown();
    await Promise.allSettled(pending);
    await local.cleanup();
    await first.cleanup();
    await second.cleanup();
  }
}, 60_000);

test("usage sync publishes local history and independently replaces two peers' snapshots", async () => {
  const otherId = "d4".repeat(32);
  const localDir = usageDirectory();
  const remotes = new Map([[ID_REMOTE, join(home, "remote-1")], [otherId, join(home, "remote-2")]]);
  const scanTime = "2026-11-02T01:00:00.000Z";
  async function commitUsage(dir: string, amount: number, at = scanTime) {
    using db = await openUsageIndex(usageIndexPath(dir));
    db.transaction(() => {
      migrateUsageIndex(db);
      db.exec(`
        INSERT OR IGNORE INTO repo_history VALUES ('same-repo', '/private/repo', 'Shared', 1);
        INSERT OR IGNORE INTO agents VALUES (
          'agent-key', 'local', 'same-repo', 'same-agent', NULL, 'claude', 'anthropic', NULL, 'worker', 'worker', 'declared_type', '{}'
        );
        INSERT OR IGNORE INTO sessions VALUES (
          'session-key', 'local', 'claude', 'anthropic', 'same-session', 'same-repo', 'agent-key', 'session_id', '{"sources":[]}', 'events'
        );
      `);
      db.query(`
        INSERT OR REPLACE INTO usage_events VALUES (
          'session-key', 'event', ?, 'sonnet', 0, ?, NULL, NULL, NULL, 0, '{}', '[]', NULL, 0
        )
      `).run(at, amount);
      db.query("INSERT INTO scan_runs(completed_at, options, file_counts, warnings) VALUES (?, '{}', '{}', '[]')").run(at);
    })();
  }
  function output(path: string) {
    using db = new Database(path, { readonly: true, strict: true });
    return db.query<{ total: number }, []>("SELECT SUM(output) AS total FROM usage_events").get()!.total;
  }
  async function totals() {
    const sources = await enumerateUsageSources();
    return sources.map(source => source.kind === "local" ? output(source.indexPath) : output(source.snapshotPath));
  }
  await commitUsage(localDir, 7);
  await commitUsage(remotes.get(ID_REMOTE)!, 11);
  await commitUsage(remotes.get(otherId)!, 19);
  await publishUsageSnapshot(remotes.get(ID_REMOTE)!);
  // The second peer connects before its first publication.
  await addPeer({ id: ID_REMOTE, name: "Saved Laptop" });
  await addPeer({ id: otherId, name: "Saved Laptop" });

  const { service, endpoint, clock } = makeService({ pollOutbox: createPeerOutboxPoll(), usageCache: new UsagePeerCache() });
  let corrupt = false;
  let truncate = false;
  endpoint.connectImpl = async id => {
    const link = createMemoryLink("00".repeat(32), id);
    const accept = link.b.acceptBi.bind(link.b);
    link.b.acceptBi = async () => {
      const stream = await accept();
      const write = stream.write.bind(stream);
      let header = false;
      stream.write = async bytes => {
        if (!header && bytes[0] === 0) header = true;
        else if (header && id === ID_REMOTE) {
          if (truncate) {
            await stream.finish();
            return bytes.length;
          }
          if (corrupt) {
            const broken = Uint8Array.from(bytes);
            broken[0] = broken[0]! ^ 1;
            return write(broken);
          }
        }
        return write(bytes);
      };
      return stream;
    };
    void serveTrustedConnection(link.b, {
      setTimer: createFakeClock().setTimer, peerName: async () => "Desk", log: () => {},
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      publishedUsagePath: () => publishedUsagePath(remotes.get(id)!),
    });
    return serviceConnection(link.a, PEER_ALPN);
  };
  const lines: string[] = [];
  const consoleLog = spyOn(console, "log").mockImplementation((line: string) => { lines.push(line); });
  try {
    await service.bootIfPaired();
    await waitFor(() => service.view().links.filter(link => link.connected).length === 2);
    const localBytes = Buffer.from(await Bun.file(usageIndexPath()).arrayBuffer());
    expect(await runUsageSync([])).toBe(1);
    expect(lines.join("\n")).toContain("No published usage snapshot; no cached snapshot");
    expect(await totals()).toEqual([7, 11]);

    await publishUsageSnapshot(remotes.get(otherId)!);
    expect(await runUsageSync([])).toBe(0);
    expect(await totals()).toEqual([7, 11, 19]);
    expect(await runUsageSync([])).toBe(0);
    expect(await totals()).toEqual([7, 11, 19]);
    expect(output(publishedUsagePath())).toBe(7);
    expect((await enumerateUsageSources()).slice(1)).toMatchObject([
      { peerId: ID_REMOTE, name: "Saved Laptop" }, { peerId: otherId, name: "Saved Laptop" },
    ]);

    const updated = "2026-11-03T01:00:00.000Z";
    await commitUsage(remotes.get(ID_REMOTE)!, 23, updated);
    expect(await runUsageSync([])).toBe(0);
    expect(await totals()).toEqual([7, 11, 19]); // Serving the last publication is scan-free.
    await publishUsageSnapshot(remotes.get(ID_REMOTE)!);
    clock.advance(1_000);
    expect(await runUsageSync([])).toBe(0);
    expect(await totals()).toEqual([7, 23, 19]);
    const previous = await cachedUsageFreshness(peerUsagePath(ID_REMOTE));
    expect(previous).toEqual({ scanCompletedAt: updated, fetchedAt: new Date(clock.now()).toISOString() });
    const interrupted = new AbortController();
    await expect(service.fetchUsageSnapshot(ID_REMOTE, {
      signal: interrupted.signal, onProgress: () => interrupted.abort(new Error("test interrupted")),
    })).rejects.toThrow("test interrupted");

    corrupt = true;
    clock.advance(1_000);
    expect(await runUsageSync([])).toBe(1);
    expect(lines.join("\n")).toContain("digest mismatch; kept cached snapshot");
    corrupt = false;

    // A valid transfer digest proves the bytes arrived, not that they form a
    // supported standalone SQLite snapshot.
    const remotePath = publishedUsagePath(remotes.get(ID_REMOTE)!);
    {
      using unsupported = new Database(remotePath, { readwrite: true });
      unsupported.exec("PRAGMA user_version = 999");
    }
    await expect(service.fetchUsageSnapshot(ID_REMOTE)).rejects.toThrow("Unsupported usage snapshot version 999");
    await Bun.write(remotePath, Buffer.alloc(4096));
    await expect(service.fetchUsageSnapshot(ID_REMOTE)).rejects.toThrow("Invalid standalone usage snapshot");
    await publishUsageSnapshot(remotes.get(ID_REMOTE)!);
    truncate = true;
    expect(await runUsageSync([])).toBe(1);
    expect(lines.join("\n")).toContain("Early EOF");
    expect(await cachedUsageFreshness(peerUsagePath(ID_REMOTE))).toEqual(previous);
    expect(await totals()).toEqual([7, 23, 19]);
    expect(output(publishedUsagePath())).toBe(7);
    expect(Buffer.from(await Bun.file(usageIndexPath()).arrayBuffer()).equals(localBytes)).toBe(true);

    await service.removePeer(ID_REMOTE);
    expect(await totals()).toEqual([7, 19]);
    expect(output(peerUsagePath(ID_REMOTE))).toBe(23);
  } finally {
    consoleLog.mockRestore();
    await service.shutdown();
  }
}, 15_000);

// `ib move` (SPEC §20.4 "Moving an agent"): the pull's import, and quitting, against a paired machine the test plays.
describe("PeerService moving agents", () => {
  const KEY = "20261217-101500-worker-1";
  const SESSION = "11111111-2222-4333-8444-555555555555";

  /**
   * Repo `app` here (one commit, the agent's head), and the pack of worker-1's
   * archive the paired machine would send for it.
   */
  async function packed() {
    const repo = join(home, "app");
    const git = async (...args: string[]) => {
      const proc = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
      const out = await new Response(proc.stdout).text();
      if (await proc.exited !== 0) throw new Error(`git ${args.join(" ")} failed`);
      return out.trim();
    };
    await mkdir(repo, { recursive: true });
    await git("init", "-q", "-b", "main");
    await git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    const head = await git("rev-parse", "HEAD");
    const archive = join(home, "archive");
    await mkdir(archive);
    await writeFile(join(archive, "meta.json"), JSON.stringify({
      id: "worker-1", session_id: SESSION, tmux_session: "x", queue_key: "laptop-c/app/worker-1", prompt: "work", manager: null,
      created: "2026-12-17T10:00:00Z", created_epoch: 1, worktree: true, worker: true, model: "claude:opus", claude_pid: "", agentType: "worker",
    }));
    await writeFile(join(archive, "retirement.json"), JSON.stringify({
      version: 1, agentId: "worker-1", retiredAt: "2026-12-17T10:15:00Z", repoPath: "/c/app", archiveKey: KEY, worktree: true,
      gitHead: head, headRef: `refs/itsybitsy/retired/${KEY}/head`, untrackedFiles: [], prunedTeams: [],
    }));
    await writeFile(join(archive, "worktree.patch"), "");
    await writeFile(join(archive, "transcript.jsonl"), "{}\n");
    const file = join(home, "pack");
    await packArchive(archive, null, { agentId: "worker-1", archiveKey: KEY, from: { machine: "laptop-c", worktree: "/c/app/.itsybitsy/agents/worker-1/repo" }, running: true }, file);
    const bytes = new Uint8Array(await readFile(file));
    return { repo, head, bytes, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
  }

  /** This machine's move deps over `repo`: `rehire` and `derivePolicy` are the test's. */
  function moveDeps(repo: string, overrides: Partial<MoveAgentDeps>): MoveAgentDeps {
    const unused = async (): Promise<never> => { throw new Error("not in a pull's import"); };
    return {
      listRepos: async () => [{ path: repo, name: "app" }],
      resolveAgent: async () => ({ agent: null }),
      run: async (cmd, signal) => {
        signal?.throwIfAborted();
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { stdout, stderr, exitCode };
      },
      checkSource: unused, isRunning: unused, capturePane: unused, pause: unused, resume: unused, findTranscript: unused, retire: unused, snapshot: unused,
      readQueue: async () => [], enqueueMoved: unused,
      worktreeProblems: unused,
      rehire: async id => ({ ok: true, exitCode: 0, stdout: `Rehired agent: ${id}`, stderr: "" }),
      findArchives: findRetiredAgentArchives,
      machineName: async () => "laptop",
      repoId: async () => "rid",
      derivePolicy: async () => ({ sandbox: { enabled: false } as never, paths: { allowRead: [], allowWrite: [], deny: [] }, warnings: [] }),
      claudeHome: () => join(home, "claude"),
      notify: async () => {},
      ...overrides,
    };
  }

  /** A service connected to ID_REMOTE over a memory link whose far end the test drives. */
  async function connected(deps: MoveAgentDeps) {
    await addPeer({ id: ID_REMOTE, name: "Laptop C" });
    const rig = makeService({ moveAgents: async () => deps });
    const fars: MemoryConnection[] = [];
    rig.endpoint.connectImpl = async id => {
      const link = createMemoryLink("00".repeat(32), id);
      fars.push(link.b);
      return serviceConnection(link.a, PEER_ALPN);
    };
    await rig.service.bootIfPaired();
    await waitFor(() => fars.length === 1, { message: "dialed" });
    const far = fars[0]!;
    const first = await far.acceptBi();
    await first.readToEnd(4096);
    await first.writeAll(encodeAgentsReply({ coordinator: null, repos: [], agents: [], questions: [] }));
    await first.finish();
    await waitFor(() => rig.service.view().links[0]?.connected === true, { message: "connected" });
    /** Answer the move-export request with the pack, then FIN. */
    const sendPack = async (pack: { bytes: Uint8Array; sha256: string }) => {
      const stream = await far.acceptBi();
      expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toMatchObject({ op: "move-export", repo: "app", id: "worker-1" });
      await stream.writeAll(encodeFrameHeader({ op: "move-export", archiveKey: KEY, size: pack.bytes.length, sha256: pack.sha256, running: true }));
      await stream.writeAll(pack.bytes);
      await stream.finish();
    };
    /** Answer the word that the pull landed: whether the paused copy there was retired. */
    const answerLanded = async (copy: { retired: boolean; detail: string }) => {
      const stream = await far.acceptBi();
      expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "move-landed", repo: "app", id: "worker-1", archiveKey: KEY });
      await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "move-landed", ok: true, ...copy })));
      await stream.finish();
    };
    return { ...rig, far, sendPack, answerLanded };
  }

  /**
   * This machine's deps with worker-1 here, running, for a push: its snapshot
   * a small archive (no bundle). `steps` records the stop, the snapshot and the
   * retirement; `retire` is what retiring the paused copy says.
   */
  async function pushDeps(repo: string, steps: string[], retire: IbCommandResult = { ok: true, exitCode: 0, stdout: "Retired agent: worker-1", stderr: "" }) {
    const transcript = join(repo, "session.jsonl");
    await writeFile(transcript, "{}\n");
    let paused = false;
    const agent = { id: "worker-1", repoPath: repo, repoName: "app", repoRegistryName: "app", state: "running",
      meta: { id: "worker-1", model: "claude:opus", session_id: SESSION, tmux_session: "x", worktree: true } } as unknown as Agent;
    return moveDeps(repo, {
      resolveAgent: async id => ({ agent: id === "worker-1" ? agent : null }),
      checkSource: async () => ({ problems: [], warnings: [] }),
      isRunning: async () => !paused,
      capturePane: async () => {},
      pause: async () => { steps.push("pause"); paused = true; return { ok: true, exitCode: 0, stdout: "", stderr: "" }; },
      resume: async () => { steps.push("resume"); paused = false; return { ok: true, exitCode: 0, stdout: "", stderr: "" }; },
      findTranscript: async () => transcript,
      worktreeProblems: async () => [],
      snapshot: async (_agent, folder) => {
        steps.push("snapshot");
        await mkdir(folder, { recursive: true });
        const manifest = { version: 1 as const, agentId: "worker-1", retiredAt: "2026-12-17T10:15:00Z", repoPath: repo, archiveKey: KEY, worktree: true,
          gitHead: null, headRef: null, untrackedFiles: [], prunedTeams: [] };
        await writeFile(join(folder, "meta.json"), JSON.stringify(agent.meta));
        await writeFile(join(folder, "retirement.json"), JSON.stringify(manifest));
        await writeFile(join(folder, "worktree.patch"), "");
        return { archiveKey: KEY, manifest, release: async () => { steps.push("release"); } };
      },
      retire: async () => { steps.push("retire"); return { result: retire, archiveKey: null }; },
    });
  }

  /** The far side of a push: the pack read whole, then the receipt and `reply`. */
  async function answerPush(far: MemoryConnection, reply: Record<string, unknown>, receipt = true) {
    const stream = await far.acceptBi();
    await stream.readToEnd(64 * 1024 * 1024);
    if (receipt) await stream.writeAll(Uint8Array.of(0x0a));
    await stream.writeAll(new TextEncoder().encode(JSON.stringify(reply)));
    await stream.finish();
  }

  test("a push that landed retires the paused copy here; one that could not be retired is a warning", async () => {
    const pack = await packed();
    const steps: string[] = [];
    const { service, far } = await connected(await pushDeps(pack.repo, steps));
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "push", repo: "app", id: "worker-1", shared: pack.head });
      await answerPush(far, { op: "move-import", ok: true, message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      expect(await moving).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      // Paused, packed, sent; retired only once it landed there.
      expect(steps).toEqual(["pause", "snapshot", "release", "retire"]);
    } finally { await service.shutdown(); }
    const failing: string[] = [];
    const again = await connected(await pushDeps(pack.repo, failing, { ok: false, exitCode: 1, stdout: "", stderr: "seal cleanup failed" }));
    try {
      const moving = again.service.moveAgent(ID_REMOTE, { direction: "push", repo: "app", id: "worker-1", shared: pack.head });
      await answerPush(again.far, { op: "move-import", ok: true, message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      expect((await moving).warnings).toEqual(["worker-1's paused copy here was not retired: seal cleanup failed; ib retire worker-1 removes it"]);
    } finally { await again.service.shutdown(); }
  });

  test("a push the receiving machine refuses leaves the agent paused here, retiring nothing", async () => {
    const pack = await packed();
    const steps: string[] = [];
    const { service, far } = await connected(await pushDeps(pack.repo, steps));
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "push", repo: "app", id: "worker-1", shared: pack.head }).catch((err: Error) => err);
      await answerPush(far, { op: "error", reason: "An agent worker-1 is already active in app" }, false);
      expect(((await moving) as Error).message).toBe("An agent worker-1 is already active in app; worker-1 is paused here: " +
        "ib resume worker-1 starts it, or move it again");
      expect(steps).toEqual(["pause", "snapshot", "release"]);
    } finally { await service.shutdown(); }
  });

  test("the word that a pull landed retires nothing unless this ib watch sent that pack", async () => {
    const pack = await packed();
    const steps: string[] = [];
    const { service, endpoint } = await connected(await pushDeps(pack.repo, steps));
    const inbound = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    try {
      const stream = await inbound.openBi();
      await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "move-landed", repo: "app", id: "worker-1", archiveKey: KEY })));
      await stream.finish();
      expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "move-landed", ok: true, retired: false,
        detail: `this machine's ib watch did not send archive ${KEY} (restarted since?)` });
      expect(steps).toEqual([]);
    } finally {
      inbound.close(PEER_CLOSE.done, "done");
      await service.shutdown();
    }
  });

  test("a pull whose link drops once the whole pack is here still imports and rehires the agent here", async () => {
    const pack = await packed();
    const policy = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const rehired: string[] = [];
    const deps = moveDeps(pack.repo, {
      derivePolicy: async () => {
        reached.resolve();
        await policy.promise;
        return { sandbox: { enabled: false } as never, paths: { allowRead: [], allowWrite: [], deny: [] }, warnings: [] };
      },
      rehire: async (id, opts) => { rehired.push(opts.archiveKey); return { ok: true, exitCode: 0, stdout: `Rehired agent: ${id}`, stderr: "" }; },
    });
    const { service, far, sendPack } = await connected(deps);
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head });
      await sendPack(pack);
      await reached.promise;
      // The paired machine goes away while this machine is importing.
      far.close(PEER_CLOSE.done, "gone");
      await waitFor(() => service.view().links[0]?.connected === false, { message: "disconnected" });
      policy.resolve();
      // Landed, but the paired machine could not be told to retire its paused copy.
      expect(await moving).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [
        "worker-1's paused copy on laptop-c was not retired: laptop-c is disconnected; ib retire worker-1 on laptop-c removes it",
      ] });
      expect(rehired).toEqual([expect.stringMatching(/^\d{8}-\d{6}-worker-1$/)]);
    } finally { await service.shutdown(); }
  });

  test("a pull that landed tells the paired machine, which retires its paused copy; one it did not retire is a warning", async () => {
    const pack = await packed();
    const { service, sendPack, answerLanded } = await connected(moveDeps(pack.repo, {}));
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head });
      await sendPack(pack);
      await answerLanded({ retired: false, detail: "worker-1 is running here again" });
      expect(await moving).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [
        "worker-1's paused copy on laptop-c was not retired: worker-1 is running here again; ib retire worker-1 on laptop-c removes it",
      ] });
    } finally { await service.shutdown(); }
  });

  test("a pull whose import fails leaves the agent paused on the paired machine, and asks nothing of it", async () => {
    const pack = await packed();
    const deps = moveDeps(pack.repo, { rehire: async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "tmux is gone" }) });
    const { service, sendPack } = await connected(deps);
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head }).catch((err: Error) => err);
      await sendPack(pack);
      expect(((await moving) as Error).message).toBe("Could not rehire worker-1 here: tmux is gone; nothing landed here, and worker-1 is paused on laptop-c: " +
        "ib resume worker-1 on laptop-c starts it, or move it again");
      // Nothing of it stays here.
      expect(await readdir(join(pack.repo, ".itsybitsy", "archive")).catch(() => [])).toEqual([]);
    } finally { await service.shutdown(); }
  });

  test("a pull that fails before the pack's frame says the agent may be paused on the paired machine", async () => {
    const pack = await packed();
    const { service, far } = await connected(moveDeps(pack.repo, {}));
    try {
      const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head }).catch((err: Error) => err);
      const stream = await far.acceptBi();
      await stream.readToEnd(4096);
      far.close(PEER_CLOSE.done, "gone");
      const failed = await moving;
      expect((failed as Error).message).toEndWith("; worker-1 may be paused on laptop-c: check it there (ib list on laptop-c); " +
        "ib resume worker-1 on laptop-c starts it, or move it again");
    } finally { await service.shutdown(); }
  });

  test("a Ctrl-C once the pack is here stops the import: the agent stays paused on the paired machine", async () => {
    const pack = await packed();
    const reached = Promise.withResolvers<void>();
    const policy = Promise.withResolvers<void>();
    const deps = moveDeps(pack.repo, {
      derivePolicy: async () => {
        reached.resolve();
        await policy.promise;
        return { sandbox: { enabled: false } as never, paths: { allowRead: [], allowWrite: [], deny: [] }, warnings: [] };
      },
    });
    const { service, sendPack } = await connected(deps);
    try {
      const cli = new AbortController();
      const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head }, { signal: cli.signal })
        .catch((err: Error) => err);
      await sendPack(pack);
      await reached.promise;
      cli.abort(new Error("cancelled"));
      policy.resolve();
      expect(((await moving) as Error).message).toEndWith("; nothing landed here, and worker-1 is paused on laptop-c: " +
        "ib resume worker-1 on laptop-c starts it, or move it again");
      // Nothing of it stays here.
      expect(await readdir(join(pack.repo, ".itsybitsy", "archive")).catch(() => [])).toEqual([]);
    } finally { await service.shutdown(); }
  });

  test("once quitting starts, no move starts, in or out", async () => {
    const pack = await packed();
    const { service } = await connected(moveDeps(pack.repo, {}));
    await service.drainMoves();
    await expect(service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head }))
      .rejects.toThrow("ib watch is quitting; the move did not start");
    await service.shutdown();
  });

  test("quitting ib watch waits for a move it serves", async () => {
    const pack = await packed();
    const rehiring = Promise.withResolvers<IbCommandResult>();
    const started = Promise.withResolvers<void>();
    const deps = moveDeps(pack.repo, { rehire: async () => { started.resolve(); return rehiring.promise; } });
    const { service, endpoint, logs } = await connected(deps);
    const inbound = incomingFrom(endpoint, service.view().selfId!, PEER_ALPN);
    const staged = await mkdtemp(join(tmpdir(), "ib-served-move-"));
    try {
      // The paired machine pushes its agent here.
      await writeFile(join(staged, "0"), pack.bytes);
      const pushing = requestMoveImport(inbound, { op: MOVE_IMPORT_OP, repo: "app", id: "worker-1", shared: pack.head, archiveKey: KEY,
        size: pack.bytes.length, sha256: pack.sha256 }, staged, "laptop-a", (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); })
        .catch((err: Error) => err);
      await started.promise;
      let stopped = false;
      const stopping = service.shutdown().then(() => { stopped = true; });
      await waitFor(() => logs.includes("peering: waiting up to 120 s for a move of an agent to finish"), { message: "waiting" });
      await Bun.sleep(20);
      expect(stopped).toBe(false);
      rehiring.resolve({ ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" });
      await stopping;
      await pushing;
    } finally {
      inbound.close(PEER_CLOSE.done, "done");
      await rm(staged, { recursive: true, force: true });
    }
  });

  test("quitting ib watch waits for a move under way to finish", async () => {
    const pack = await packed();
    const rehiring = Promise.withResolvers<IbCommandResult>();
    const started = Promise.withResolvers<void>();
    const deps = moveDeps(pack.repo, { rehire: async () => { started.resolve(); return rehiring.promise; } });
    const { service, logs, sendPack, answerLanded } = await connected(deps);
    const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head });
    await sendPack(pack);
    await started.promise;
    let stopped = false;
    // The dashboard's drain, then the service's shutdown: one wait between them.
    const draining = service.drainMoves();
    const stopping = service.shutdown().then(() => { stopped = true; });
    await waitFor(() => logs.includes("peering: waiting up to 120 s for a move of an agent to finish"), { message: "waiting" });
    await Bun.sleep(20);
    expect(stopped).toBe(false);
    rehiring.resolve({ ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" });
    await answerLanded({ retired: true, detail: "Retired agent: worker-1" });
    expect(await moving).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
    await draining;
    await stopping;
    expect(logs.filter(line => line.startsWith("peering: waiting up to")).length).toBe(1);
  });

  test("a forced quit does not wait for a move under way, and logs that it did not", async () => {
    const pack = await packed();
    const rehiring = Promise.withResolvers<IbCommandResult>();
    const started = Promise.withResolvers<void>();
    const deps = moveDeps(pack.repo, { rehire: async () => { started.resolve(); return rehiring.promise; } });
    const { service, logs, sendPack } = await connected(deps);
    const moving = service.moveAgent(ID_REMOTE, { direction: "pull", repo: "app", id: "worker-1", shared: pack.head }).catch((err: Error) => err);
    await sendPack(pack);
    await started.promise;
    expect(service.movesUnderWay()).toBe(true);
    await service.shutdown(true);
    expect(logs).toContain("peering: quitting with a move of an agent under way, not waiting for it (forced)");
    expect(logs.some(line => line.startsWith("peering: waiting up to"))).toBe(false);
    rehiring.resolve({ ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" });
    await moving;
  });
});
