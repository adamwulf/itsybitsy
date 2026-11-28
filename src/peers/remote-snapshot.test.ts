/**
 * `S` on a paired machine's agent (plan Phase 10, SPEC §20.4 "Remote
 * snapshots"): the host's `agent-snapshot` and `agent-snapshot-note` over the
 * in-memory link, with the real responder and the real host functions on a
 * temp repo and a temp snapshots folder, and only tmux replaced by a
 * stand-in run in the capture's own process group; then the dialer's reply
 * parser, and the viewer's copy.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentSnapshotDir, isSnapshotName, NOT_A_PLAIN_DIRECTORY, snapshotName, snapshotsDir, snapshotTexts, snapshotTimestamp,
} from "../agent-snapshot";
import type { Agent } from "../agents";
import { resetUserConfigPath, setUserConfigPath } from "../config";
import { yieldToEventLoop } from "../cooperative";
import { REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { parseStateForCli } from "../parse-state";
import { makeAgent, waitFor } from "../test-utils";
import { expandTabs, tmuxCaptureCommand } from "../tmux-poller";
import type { SpawnFn, SpawnResult } from "../types";
import type { DeadlineTimer, GitReadBounds } from "./agent-reads";
import { irohAddonLoaderCtx } from "./iroh";
import {
  PEER_CLOSE, PEER_MAX_REPLY_BYTES, PeerBusyReply, PeerErrorReply, PeerProtocolError, RightPaneReadSlots,
  requestAgentSnapshot, requestAgentSnapshotNote, serveTrustedConnection, type PeerResponderDeps,
} from "./peer-link";
import {
  PEER_SNAPSHOT_CAPTURE_BYTES, PEER_SNAPSHOT_DEADLINE_MS, PEER_SNAPSHOT_TIMEOUT_MS, remoteSnapshotPrefix, saveRemoteSnapshotCopy,
  saveRemoteSnapshotCopyNote, saveRemoteSnapshotNote, takeRemoteSnapshot, type HostSnapshot, type RemoteSnapshotOptions,
  type RemoteSnapshotReply,
} from "./remote-snapshot";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const timer = createFakeClock().setTimer;

let root: string;
let repo: string;

beforeEach(async () => {
  irohAddonLoaderCtx.set(async () => { throw new Error("a remote-snapshot test loaded the iroh addon"); });
  root = await mkdtemp(join(tmpdir(), "ib-remote-snapshot-"));
  repo = join(root, "app");
  await mkdir(repo);
  setUserConfigPath(join(root, "home", ".itsybitsy", "config.json"));
});
afterEach(async () => {
  irohAddonLoaderCtx.reset();
  resetUserConfigPath();
  await rm(root, { recursive: true, force: true });
});

/** An agent of the repo `App` at `repo`, with its own tmux session unless `meta` says otherwise. */
function agent(id: string, meta: Partial<Agent["meta"]> = {}): Agent {
  const a = makeAgent({ id, repoName: "App", repoRegistryName: "App", repoPath: repo, state: "running" });
  Object.assign(a.meta, { tmux_session: `tmux-${id}`, model: "claude:sonnet" }, meta);
  return a;
}

/** The host's agents: two workers, a repo coordinator, the system coordinator and one with no session. */
function hostAgents(): Agent[] {
  return [agent("worker"), agent("other"), agent("coord", { agentType: REPO_COORDINATOR_TYPE }),
    agent("sysco", { agentType: SYSTEM_COORDINATOR_TYPE }), agent("idle", { tmux_session: "" })];
}

/**
 * A tmux that runs `standIn(cmd)` instead, with the options the capture gives
 * it (its own process group). It records every command and process.
 */
function tmuxStandIn(standIn: (cmd: string[]) => string[]) {
  const spawned: { cmd: string[]; detached?: boolean }[] = [];
  const procs: Subprocess[] = [];
  const spawn: SpawnFn = (cmd, opts) => {
    spawned.push({ cmd, detached: opts?.detached });
    const proc = Bun.spawn(standIn(cmd), { stdout: "pipe", stderr: "pipe", ...opts });
    procs.push(proc);
    return proc as SpawnResult;
  };
  return { spawn, spawned, procs };
}

/** A tmux stand-in that prints `capture` and exits 0. */
const prints = (capture: string) => tmuxStandIn(() => ["printf", "%s", capture]);

/** A stand-in that starts a helper which outlives it (its pid written to `pidFile`), then runs `then`. */
const helperTmux = (pidFile: string, then: string) => ["sh", "-c", `sleep 60 & echo $! > '${pidFile}'; ${then}`];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const helperPid = async (pidFile: string) => Number((await Bun.file(pidFile).text()).trim());
const helperReady = async (pidFile: string) => await Bun.file(pidFile).exists() && (await Bun.file(pidFile).text()).trim() !== "";

/** A capture deadline only the test fires, through the bounds' seam (agent-reads.test.ts has the same). */
function testDeadline() {
  const armed: { fire: () => void; over: boolean }[] = [];
  const deadlineTimer: DeadlineTimer = (_ms, fire) => {
    const deadline = { fire, over: false };
    armed.push(deadline);
    return () => { deadline.over = true; };
  };
  const fire = () => {
    const due = armed.filter(deadline => !deadline.over);
    if (due.length === 0) throw new Error("no capture's deadline is armed");
    for (const deadline of due) {
      deadline.over = true;
      deadline.fire();
    }
  };
  /** How many deadlines are armed and not cancelled or fired. */
  const live = () => armed.filter(deadline => !deadline.over).length;
  return { deadlineTimer, fire, armed: live };
}

interface ServeOptions {
  agents?: Agent[];
  spawn?: SpawnFn;
  bounds?: Partial<GitReadBounds>;
  slots?: RightPaneReadSlots;
  /** The host's peers.json, read on every pairing check. */
  paired?: Set<string>;
  /** Runs right before the host's note function (a test revokes the pairing there). */
  beforeNote?(): void;
  /** The host functions' test seams: the pacing, the points a test holds the op at, the clock of the snapshot's name. */
  seams?: Pick<RemoteSnapshotOptions, "pace" | "at" | "now">;
  /** Wraps the pairing lookup each host op is given (its own checks, not the responder's). */
  lookup?(op: HostOp, read: () => Promise<string | null>): () => Promise<string | null>;
  deps?: Partial<PeerResponderDeps>;
}

type HostOp = "snapshot" | "note";

/**
 * B (the host) serves the trusted ALPN with the real snapshot functions on
 * its end of a memory link; A's end dials. `written` records every write and
 * finish B's responder makes on a request stream.
 */
function serve(options: ServeOptions = {}) {
  const link = createMemoryLink(ID_A, ID_B);
  const agents = options.agents ?? hostAgents();
  const paired = options.paired ?? new Set([ID_A]);
  const logs: string[] = [];
  const notices: string[] = [];
  const written: string[] = [];
  const takes: Promise<HostSnapshot>[] = [];
  const acceptBi = link.b.acceptBi.bind(link.b);
  link.b.acceptBi = async () => {
    const stream = await acceptBi();
    const write = stream.write.bind(stream);
    const finish = stream.finish.bind(stream);
    stream.write = async bytes => { written.push(new TextDecoder().decode(bytes)); return write(bytes); };
    stream.finish = async () => { written.push("FIN"); return finish(); };
    return stream;
  };
  const host = (op: HostOp, signal: AbortSignal, read: () => Promise<string | null>): RemoteSnapshotOptions => ({
    signal, readPeerName: options.lookup?.(op, read) ?? read, log: line => logs.push(line), notice: message => notices.push(message),
    bounds: { deadlineMs: PEER_SNAPSHOT_DEADLINE_MS, maxBytes: PEER_SNAPSHOT_CAPTURE_BYTES, spawn: options.spawn, ...options.bounds },
    ...options.seams,
  });
  const notes: Promise<void>[] = [];
  const done = serveTrustedConnection(link.b, {
    setTimer: timer,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    peerName: async id => paired.has(id) ? "Alice" : null,
    log: line => logs.push(line),
    takeSnapshot: (request, signal, readPeerName) => {
      const take = takeRemoteSnapshot(agents, request, host("snapshot", signal, readPeerName));
      takes.push(take);
      return take;
    },
    saveSnapshotNote: (request, signal, readPeerName) => {
      options.beforeNote?.();
      const note = saveRemoteSnapshotNote(agents, request, host("note", signal, readPeerName));
      notes.push(note);
      return note;
    },
    ...options.slots && { rightPaneReads: options.slots },
    ...options.deps,
  });
  return {
    a: link.a, agents, paired, logs, notices, written, takes, notes,
    snapshot: (id = "worker", width = 40, repoName = "app") => requestAgentSnapshot(link.a, repoName, id, width, timer),
    note: (name: string, note: string, id = "worker") => requestAgentSnapshotNote(link.a, "app", id, name, note, timer),
    close: async () => { link.a.close(PEER_CLOSE.done, "done"); await done; },
  };
}

/** One raw JSON request on A's end: the reply's JSON. */
async function rawRequest(conn: MemoryConnection, request: unknown): Promise<unknown> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
  return JSON.parse(new TextDecoder().decode(await stream.readToEnd(PEER_MAX_REPLY_BYTES)));
}

/** Send `request` on a new stream of A's end without waiting for its reply. */
async function sendRequest(conn: MemoryConnection, request: unknown): Promise<void> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
}

const files = (dir: string) => readdir(dir).then(names => names.sort(), () => [] as string[]);
const debugDir = (id = "worker") => agentSnapshotDir(agent(id));
/** Every snapshot file the host has: its debug-logs (every agent's) and its snapshots folder. */
async function everyFile(): Promise<string[]> {
  const ids = ["worker", "other", "coord", "sysco", "idle"];
  const debug = (await Promise.all(ids.map(async id => (await files(debugDir(id))).map(name => `${id}/${name}`)))).flat();
  return [...debug, ...(await files(snapshotsDir())).map(name => `snapshots/${name}`)];
}
/** Every staging file the host has left: none once an op ends, published or stopped. */
const stagingFiles = async () => (await everyFile()).filter(name => name.endsWith(".staging"));

/** The folders a host snapshot writes in, by the path a test plants a link at: the debug-logs walk checks the agent's own directory too. */
const FOLDERS = {
  "debug-logs": () => debugDir(),
  "agent's own directory": () => dirname(debugDir()),
  "snapshots folder": () => snapshotsDir(),
} as const;
type SnapshotFolderName = keyof typeof FOLDERS;
const FOLDER_NAMES = Object.keys(FOLDERS) as SnapshotFolderName[];

/** A directory outside every snapshot folder, where a planted link points. */
const elsewhere = () => join(root, "elsewhere");
/** Everything under `dir`, sorted; [] when it is missing. */
const tree = (dir: string) => readdir(dir, { recursive: true }).then(names => names.sort(), () => [] as string[]);

/** A symlink at `path` to a new, empty directory elsewhere, its parent made first. */
async function linkElsewhere(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await mkdir(elsewhere());
  await symlink(elsewhere(), path);
}

/** The directory at `path` moved elsewhere, and a symlink to it left in its place. */
async function swapForLink(path: string): Promise<void> {
  await rename(path, elsewhere());
  await symlink(elsewhere(), path);
}

/** A FIFO at `path`: an open of it for writing waits for a reader. */
async function mkfifo(path: string): Promise<void> {
  await Bun.$`mkfifo ${path}`.quiet();
}

const refusal = (reason: string) => ({ op: "error", reason });

/** An `agent-snapshot` reply as it crosses. */
interface SnapshotReplyJson { op: string; name: string; state: string; reason: string; text: string }

describe("agent-snapshot on the host", () => {
  test("a fresh capture through tmux's own command, in its own group; the four files the local code writes; the reply", async () => {
    const capture = "Claude Code v2\n\tindented by a tab\n⏺ Done.\n\nWAITING\n\n> \n";
    const tmux = prints(capture);
    const side = serve({ spawn: tmux.spawn });
    try {
      const reply = await side.snapshot("worker", 17);
      // The local capture's tmux command, detached: its own process group.
      expect(tmux.spawned).toEqual([{ cmd: tmuxCaptureCommand("tmux-worker"), detached: true }]);
      const detected = parseStateForCli(capture, "claude");
      expect(reply).toEqual({ name: expect.any(String), state: detected.state, reason: detected.reason, capture: expandTabs(capture) });
      expect(isSnapshotName(reply.name)).toBe(true);
      expect(reply.name).toEndWith(`-${detected.state}`);

      // The local snapshot code's bodies, the wrapped one at the requested width.
      const bodies = snapshotTexts(detected.state, detected.reason, expandTabs(capture), 17);
      expect(bodies.wrapped).toContain("Pane width: 17\n");
      expect(await files(debugDir())).toEqual([`${reply.name}-unwrapped.txt`, `${reply.name}-wrapped.txt`]);
      expect(await Bun.file(join(debugDir(), `${reply.name}-unwrapped.txt`)).text()).toBe(bodies.unwrapped);
      expect(await Bun.file(join(debugDir(), `${reply.name}-wrapped.txt`)).text()).toBe(bodies.wrapped);
      expect(await files(snapshotsDir())).toEqual([`worker-${reply.name}-unwrapped.txt`, `worker-${reply.name}-wrapped.txt`]);
      expect(await Bun.file(join(snapshotsDir(), `worker-${reply.name}-unwrapped.txt`)).text()).toBe(bodies.unwrapped);
      expect(await Bun.file(join(snapshotsDir(), `worker-${reply.name}-wrapped.txt`)).text()).toBe(bodies.wrapped);

      const line = `Alice saved snapshot ${reply.name} of worker in App`;
      expect(side.logs).toContain(line);
      expect(side.notices).toEqual([line]);
      expect(tmux.procs[0]!.exitCode).toBe(0);
    } finally { await side.close(); }
  });

  test("the repo is matched ignoring case; the agent by its exact id", async () => {
    const tmux = prints("WAITING\n");
    const side = serve({ spawn: tmux.spawn });
    try {
      await side.snapshot("worker", 40, "APP");
      expect(tmux.spawned).toHaveLength(1);
      await expect(side.snapshot("Worker")).rejects.toThrow(new PeerErrorReply("Agent not found"));
    } finally { await side.close(); }
  });

  test("the snapshot's deadline, fired once the capture runs: its whole group is killed and gone, the snapshot refused, nothing written", async () => {
    const pidFile = join(root, "capture-deadline.pid");
    const tmux = tmuxStandIn(() => helperTmux(pidFile, "sleep 60"));
    const deadline = testDeadline();
    const side = serve({ spawn: tmux.spawn, bounds: { deadlineTimer: deadline.deadlineTimer } });
    try {
      const reply = rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 });
      await waitFor(async () => tmux.procs.length === 1 && await helperReady(pidFile), { message: "the stand-in capture and its helper" });
      // One deadline for the whole op: the capture arms none of its own.
      expect(deadline.armed()).toBe(1);
      deadline.fire();
      expect(await reply).toEqual(refusal("Agent snapshot took longer than 10 s"));
      // Killed and reaped before the refusal went out, and its helper is gone with it.
      expect(tmux.procs[0]!.signalCode).toBe("SIGKILL");
      expect(alive(await helperPid(pidFile))).toBe(false);
      expect(await everyFile()).toEqual([]);
      expect(side.notices).toEqual([]);
    } finally { await side.close(); }
  });

  test("without a deadline timer in its bounds, each op arms a setTimeout of deadlineMs: cleared once it answers, refusing it when it fires", async () => {
    // setTimeout and clearTimeout spied on, so the default timer's wiring is
    // checked with no clock: a timer of deadlineMs is recorded, never scheduled.
    const DEADLINE_MS = 4321;
    const armed: { fire: () => void }[] = [];
    const cleared: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fire: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== DEADLINE_MS) return realSetTimeout(fire, ms, ...rest);
      const handle = { fire };
      armed.push(handle);
      return handle;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      if (armed.includes(handle as { fire: () => void })) cleared.push(handle);
      else realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
    }) as typeof clearTimeout;
    try {
      const answered = serve({ spawn: prints("WAITING\n").spawn, bounds: { deadlineMs: DEADLINE_MS } });
      try {
        const { name } = await answered.snapshot();
        await answered.note(name, "n");
        // One deadline for each op, each cleared once it answered.
        expect(armed).toHaveLength(2);
        expect(cleared).toEqual(armed);
      } finally { await answered.close(); }

      const tmux = tmuxStandIn(() => ["sleep", "60"]);
      const hanging = serve({ spawn: tmux.spawn, bounds: { deadlineMs: DEADLINE_MS } });
      try {
        const reply = rawRequest(hanging.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 });
        await waitFor(() => tmux.procs.length === 1, { message: "the stand-in capture" });
        expect(armed).toHaveLength(3);
        armed[2]!.fire();
        expect(await reply).toEqual(refusal("Agent snapshot took longer than 4.321 s"));
        expect(tmux.procs[0]!.signalCode).toBe("SIGKILL");
      } finally { await hanging.close(); }
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  test("a requester that disconnects mid-capture: the group is killed and gone, nothing is written and nothing is sent", async () => {
    const pidFile = join(root, "capture-disconnect.pid");
    const tmux = tmuxStandIn(() => helperTmux(pidFile, "sleep 60"));
    // A deadline far past the test's: only the disconnect stops this capture.
    const side = serve({ spawn: tmux.spawn, bounds: { deadlineMs: 60_000 } });
    try {
      await sendRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 });
      await waitFor(async () => tmux.procs.length === 1 && await helperReady(pidFile), { message: "the stand-in capture and its helper" });
      side.a.close(PEER_CLOSE.done, "requester gone");
      await expect(side.takes[0]!).rejects.toThrow("Peer connection closed");
      expect(tmux.procs[0]!.signalCode).toBe("SIGKILL");
      expect(alive(await helperPid(pidFile))).toBe(false);
      expect(side.written).toEqual([]);
      expect(await everyFile()).toEqual([]);
    } finally { await side.close(); }
  });

  test("a capture past the output bound is stopped there, its group killed, and refused: nothing is saved cut", async () => {
    const pidFile = join(root, "capture-bound.pid");
    const tmux = tmuxStandIn(() => helperTmux(pidFile, "yes 'a line'"));
    const side = serve({ spawn: tmux.spawn, bounds: { maxBytes: 1000 } });
    try {
      expect(await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 })).toEqual(refusal("Agent capture is over 1000 bytes"));
      expect(tmux.procs[0]!.signalCode).toBe("SIGKILL");
      expect(alive(await helperPid(pidFile))).toBe(false);
      expect(await everyFile()).toEqual([]);
    } finally { await side.close(); }
  });

  test("no tmux_session, an empty capture and a capture tmux fails are the local No tmux output captured, with nothing written", async () => {
    const empty = prints("");
    const failing = tmuxStandIn(() => ["sh", "-c", "echo \"can't find session: tmux-worker\" >&2; exit 1"]);
    for (const [id, tmux] of [["idle", prints("WAITING\n")], ["worker", empty], ["worker", failing]] as const) {
      const side = serve({ spawn: tmux.spawn });
      try {
        await expect(side.snapshot(id)).rejects.toThrow(new PeerErrorReply("No tmux output captured"));
      } finally { await side.close(); }
    }
    // The agent with no session spawns nothing.
    expect(empty.spawned).toHaveLength(1);
    expect(failing.spawned).toHaveLength(1);
    expect(await everyFile()).toEqual([]);
  });

  test("a wrong repo, an unknown agent and the system coordinator are not found; a repo coordinator is read-only; nothing runs", async () => {
    const tmux = prints("WAITING\n");
    const side = serve({ spawn: tmux.spawn });
    try {
      await expect(side.snapshot("worker", 40, "elsewhere")).rejects.toThrow(new PeerErrorReply("Agent not found"));
      await expect(side.snapshot("nobody")).rejects.toThrow(new PeerErrorReply("Agent not found"));
      await expect(side.snapshot("sysco")).rejects.toThrow(new PeerErrorReply("Agent not found"));
      await expect(side.snapshot("coord")).rejects.toThrow(new PeerErrorReply("Remote coordinators are read-only"));
      expect(tmux.spawned).toEqual([]);
      expect(await everyFile()).toEqual([]);
    } finally { await side.close(); }
  });

  test("every field is checked before anything is read: an invalid width or target is refused and runs nothing", async () => {
    const tmux = prints("WAITING\n");
    const side = serve({ spawn: tmux.spawn });
    try {
      const widthRefusal = refusal("Snapshot width must be an integer from 17 to 1000");
      for (const width of [0, 1, 16, 1001, 17.5, -3, "80", null, undefined]) {
        // An unknown agent with a bad width: the width is the refusal, as fields come first.
        expect(await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "nobody", width })).toEqual(widthRefusal);
      }
      for (const target of [{ repo: 1, id: "worker" }, { repo: "app", id: null }, { id: "worker" }]) {
        expect(await rawRequest(side.a, { op: "agent-snapshot", ...target, width: 80 })).toEqual(refusal("Expected repo and agent id"));
      }
      expect(tmux.spawned).toEqual([]);
    } finally { await side.close(); }
  });

  test("a pairing revoked during the capture is refused before any file is written, and the connection closes with no reply", async () => {
    const paired = new Set([ID_A]);
    // The capture starts once the pairing check before the answer has passed; the peer is removed then.
    const tmux = tmuxStandIn(() => {
      paired.delete(ID_A);
      return ["printf", "%s", "WAITING\n"];
    });
    const side = serve({ spawn: tmux.spawn, paired });
    try {
      await sendRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 });
      await expect(waitFor(() => side.takes.length === 1, { message: "the snapshot started" }).then(() => side.takes[0]!)).rejects.toThrow("Machine is no longer paired");
      await side.a.closed();
      expect(side.a.closeInfo()).toMatchObject({ code: PEER_CLOSE.notPeer });
      expect(side.written).toEqual([]);
      expect(await everyFile()).toEqual([]);
    } finally { await side.close(); }
  });

  test("busy: past the shared slots the snapshot is refused at once and nothing is spawned; the dialer reads it as busy", async () => {
    const tmux = prints("WAITING\n");
    const slots = new RightPaneReadSlots(1, 1);
    const side = serve({ spawn: tmux.spawn, slots });
    const release = slots.acquire(ID_A)!;
    try {
      expect(await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 })).toEqual(refusal("busy, try again"));
      await expect(side.snapshot()).rejects.toBeInstanceOf(PeerBusyReply);
      expect(tmux.spawned).toEqual([]);
      release();
      // The slot is the only thing in the way.
      await side.snapshot();
      expect(tmux.spawned).toHaveLength(1);
      await waitFor(() => slots.size === 0, { message: "the snapshot's slot released" });
    } finally {
      release();
      await side.close();
    }
  });

  test("without the provider the snapshot is refused", async () => {
    const side = serve({ deps: { takeSnapshot: undefined } });
    try {
      await expect(side.snapshot()).rejects.toThrow(new PeerErrorReply("Remote snapshots are unavailable"));
    } finally { await side.close(); }
  });

  test("a capture whose reply is over the cap keeps its newest lines under the whole header; the host's files keep it all", async () => {
    // About 2.6 MB of numbered lines: the reply keeps the newest that fit.
    const tmux = tmuxStandIn(() => ["seq", "-f", "capture line %.0f", "0", "119999"]);
    const side = serve({ spawn: tmux.spawn });
    try {
      const raw = await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }) as SnapshotReplyJson;
      expect(new TextEncoder().encode(JSON.stringify(raw)).length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      expect(raw.text).toStartWith(`State: ${raw.state}\nReason: ${raw.reason}\n\n`);
      const kept = raw.text.slice(`State: ${raw.state}\nReason: ${raw.reason}\n\n`.length).split("\n");
      expect(kept.at(-2)).toBe("capture line 119999");
      expect(kept.at(-1)).toBe("");
      // Whole lines only: the oldest kept one is a whole line too.
      expect(kept[0]).toMatch(/^capture line \d+$/);
      const host = await Bun.file(join(debugDir(), `${raw.name}-unwrapped.txt`)).text();
      expect(host).toContain("capture line 0\n");
      expect(host).toEndWith("capture line 119999\n");
    } finally { await side.close(); }
  });

  test("the reply is cleaned in runs that never split a code point: an astral format character across a run's end is dropped", async () => {
    // U+E0001 (a format character, two UTF-16 units) at units 65,535 and 65,536: across the first run's end.
    const capture = `${"a".repeat(65_535)}\u{E0001}b\nWAITING\n`;
    const side = serve({ spawn: prints(capture).spawn });
    try {
      // Read raw, before the dialer cleans it again.
      const raw = await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }) as SnapshotReplyJson;
      expect(raw.text).toEndWith(`${"a".repeat(65_535)}b\nWAITING\n`);
      expect(raw.text).not.toContain("\u{E0001}");
      expect(raw.text).not.toMatch(/[\ud800-\udfff]/);
      // The host's files keep the capture as tmux wrote it.
      expect(await Bun.file(join(debugDir(), `${raw.name}-unwrapped.txt`)).text()).toContain("\u{E0001}b\n");
    } finally { await side.close(); }
  });

  test("a newest line longer than the reply cap keeps its end, cut on a code point", async () => {
    // 750,000 two-byte characters on one line, then END: `tr -d` removes bytes, so it never splits a character.
    const tmux = tmuxStandIn(() => ["sh", "-c", "yes 'é' | head -n 750000 | tr -d '\\n'; printf 'END'"]);
    const side = serve({ spawn: tmux.spawn });
    try {
      const raw = await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }) as SnapshotReplyJson;
      expect(new TextEncoder().encode(JSON.stringify(raw)).length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      expect(raw.text).toEndWith("END");
      // No replacement character: the cut fell between two characters.
      expect(raw.text).not.toContain(String.fromCodePoint(0xfffd));
      expect(raw.text.length).toBeGreaterThan(100_000);
    } finally { await side.close(); }
  });

  test("the default deadline is 10 s under the requester's 15 s, and the default bound 8 MiB", () => {
    expect(PEER_SNAPSHOT_DEADLINE_MS).toBe(10_000);
    expect(PEER_SNAPSHOT_TIMEOUT_MS).toBe(15_000);
    expect(PEER_SNAPSHOT_CAPTURE_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe("agent-snapshot-note on the host", () => {
  /** A snapshot of `id` the host took, by its name. */
  async function snapshotOf(side: ReturnType<typeof serve>, id = "worker"): Promise<string> {
    return (await side.snapshot(id)).name;
  }

  test("writes the note, cleaned, next to both copies of the snapshot, as the local note does", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      await side.note(name, "remember\tthis\u001b[2J one​");
      expect(await Bun.file(join(debugDir(), `${name}-note.txt`)).text()).toBe("remember   this[2J one\n");
      expect(await Bun.file(join(snapshotsDir(), `worker-${name}-note.txt`)).text()).toBe("remember   this[2J one\n");
      const line = `Alice saved a note on snapshot ${name} of worker in App`;
      expect(side.logs).toContain(line);
      expect(side.notices.at(-1)).toBe(line);
    } finally { await side.close(); }
  });

  test("a path-like, unknown or other agent's snapshot name is refused with nothing written", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      const before = await everyFile();
      const invalid = refusal("Invalid snapshot name");
      for (const bad of ["../x", "a/b", `${name}/../x`, `../${name}`, `snapshot-../../x`, `${name}-unwrapped`, name.replace(/waiting$/, "bogus"), "", 7, null]) {
        expect(await rawRequest(side.a, { op: "agent-snapshot-note", repo: "app", id: "worker", name: bad, note: "n" })).toEqual(invalid);
      }
      const missing = refusal("Snapshot not found");
      expect(await rawRequest(side.a, { op: "agent-snapshot-note", repo: "app", id: "worker", name: "snapshot-2026-11-27T10-11-12-345Z-waiting", note: "n" })).toEqual(missing);
      // Worker's snapshot is not in other's debug-logs.
      expect(await rawRequest(side.a, { op: "agent-snapshot-note", repo: "app", id: "other", name, note: "n" })).toEqual(missing);
      expect(await everyFile()).toEqual(before);
    } finally { await side.close(); }
  });

  test("a note longer than the request cap is refused by the dialer before anything is written", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      const before = await everyFile();
      let opened = 0;
      const openBi = side.a.openBi.bind(side.a);
      side.a.openBi = () => { opened++; return openBi(); };
      await expect(side.note(name, "x".repeat(4096))).rejects.toThrow("Note too long: its request is over 4096 bytes");
      expect(opened).toBe(0);
      expect(await everyFile()).toEqual(before);
      // A note that fits is sent.
      await side.note(name, "x".repeat(3900));
      expect(opened).toBe(1);
    } finally { await side.close(); }
  });

  test("a note that is empty once cleaned, a coordinator and an unknown agent are refused", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      const before = await everyFile();
      await expect(side.note(name, " \u0007​\n ")).rejects.toThrow(new PeerErrorReply("Expected a note"));
      expect(await rawRequest(side.a, { op: "agent-snapshot-note", repo: "app", id: "worker", name })).toEqual(refusal("Expected a note"));
      await expect(side.note(name, "n", "coord")).rejects.toThrow(new PeerErrorReply("Remote coordinators are read-only"));
      await expect(side.note(name, "n", "nobody")).rejects.toThrow(new PeerErrorReply("Agent not found"));
      expect(await everyFile()).toEqual(before);
    } finally { await side.close(); }
  });

  test("a pairing revoked before the write writes nothing, and the connection closes with no reply", async () => {
    const paired = new Set([ID_A]);
    const side = serve({ spawn: prints("WAITING\n").spawn, paired, beforeNote: () => paired.delete(ID_A) });
    try {
      const name = await snapshotOf(side);
      const before = await everyFile();
      const written = side.written.length;
      await sendRequest(side.a, { op: "agent-snapshot-note", repo: "app", id: "worker", name, note: "n" });
      await side.a.closed();
      expect(side.a.closeInfo()).toMatchObject({ code: PEER_CLOSE.notPeer });
      expect(side.written).toHaveLength(written);
      expect(side.logs).toContain(`peer link: agent-snapshot-note from ${ID_A.slice(0, 10)} failed: Machine is no longer paired`);
      expect(await everyFile()).toEqual(before);
    } finally { await side.close(); }
  });

  test("busy: past the shared slots the note is refused at once and writes nothing", async () => {
    const slots = new RightPaneReadSlots(1, 1);
    const side = serve({ spawn: prints("WAITING\n").spawn, slots });
    try {
      const name = await snapshotOf(side);
      const before = await everyFile();
      const release = slots.acquire(ID_A)!;
      try {
        await expect(side.note(name, "n")).rejects.toBeInstanceOf(PeerBusyReply);
      } finally { release(); }
      expect(await everyFile()).toEqual(before);
    } finally { await side.close(); }
  });

  test("a FIFO and a symlink planted at the note's paths are never opened: the note replaces both, and the link's target is untouched", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      const target = join(root, "outside.txt");
      await Bun.write(target, "keep me\n");
      // An open of the FIFO for writing would wait for a reader forever.
      await mkfifo(join(debugDir(), `${name}-note.txt`));
      await symlink(target, join(snapshotsDir(), `worker-${name}-note.txt`));
      await side.note(name, "remember");
      for (const path of [join(debugDir(), `${name}-note.txt`), join(snapshotsDir(), `worker-${name}-note.txt`)]) {
        expect((await lstat(path)).isFile()).toBe(true);
        expect(await Bun.file(path).text()).toBe("remember\n");
      }
      expect(await Bun.file(target).text()).toBe("keep me\n");
      expect(await stagingFiles()).toEqual([]);
    } finally { await side.close(); }
  });

  test("a directory at a note's path refuses the note by name and code before either file is published, and leaves no staging file", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn });
    try {
      const name = await snapshotOf(side);
      await mkdir(join(snapshotsDir(), `worker-${name}-note.txt`));
      // The refusal crosses capped to the reply's reason length; the host's own error is whole.
      await expect(side.note(name, "n")).rejects.toBeInstanceOf(PeerErrorReply);
      await expect(side.notes[0]!).rejects.toThrow(`Could not write worker-${name}-note.txt: EISDIR`);
      expect(await Bun.file(join(debugDir(), `${name}-note.txt`)).exists()).toBe(false);
      expect(await stagingFiles()).toEqual([]);
    } finally { await side.close(); }
  });
});

describe("a remote snapshot's processing (review round 1)", () => {
  /** A capture of `lines` numbered lines: enough work for many yields at a slice of 0. */
  const numbered = (lines: number) => tmuxStandIn(() => ["seq", "-f", "a line of the agent's capture, number %.0f", "1", String(lines)]);

  test("a timer scheduled when processing starts fires before a large snapshot completes", async () => {
    const order: string[] = [];
    let yields = 0;
    const side = serve({
      spawn: numbered(1000).spawn,
      seams: {
        pace: { sliceMs: 0, atYield: () => { yields++; } },
        at: point => { if (point === "processing") setTimeout(() => order.push("timer"), 0); },
      },
    });
    try {
      const reply = await side.snapshot("worker", 17);
      order.push("snapshot");
      expect(order).toEqual(["timer", "snapshot"]);
      expect(yields).toBeGreaterThan(10);
      // The paced processing wrote what the local code writes.
      const bodies = snapshotTexts(reply.state, reply.reason, reply.capture, 17);
      expect(await Bun.file(join(debugDir(), `${reply.name}-wrapped.txt`)).text()).toBe(bodies.wrapped);
      expect(await Bun.file(join(snapshotsDir(), `worker-${reply.name}-unwrapped.txt`)).text()).toBe(bodies.unwrapped);
    } finally { await side.close(); }
  });

  test("its deadline, fired during processing, stops it at its next yield: refused, nothing written", async () => {
    const deadline = testDeadline();
    let yields = 0;
    const side = serve({
      spawn: numbered(1000).spawn,
      bounds: { deadlineTimer: deadline.deadlineTimer },
      seams: { pace: { sliceMs: 0, atYield: () => { if (++yields === 3) deadline.fire(); } } },
    });
    try {
      expect(await rawRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 })).toEqual(refusal("Agent snapshot took longer than 10 s"));
      // The check after the third yield stopped it: no fourth.
      expect(yields).toBe(3);
      expect(await everyFile()).toEqual([]);
      expect(side.notices).toEqual([]);
    } finally { await side.close(); }
  });

  test("a disconnect during processing stops it at its next yield: nothing written, nothing sent", async () => {
    let yields = 0;
    const box: { side?: ReturnType<typeof serve> } = {};
    const side = serve({
      spawn: numbered(1000).spawn,
      seams: { pace: { sliceMs: 0, atYield: () => { if (++yields === 3) box.side!.a.close(PEER_CLOSE.done, "requester gone"); } } },
    });
    box.side = side;
    try {
      await sendRequest(side.a, { op: "agent-snapshot", repo: "app", id: "worker", width: 80 });
      await expect(waitFor(() => side.takes.length === 1, { message: "the snapshot started" }).then(() => side.takes[0]!)).rejects.toThrow("Peer connection closed");
      expect(yields).toBe(3);
      expect(side.written).toEqual([]);
      expect(await everyFile()).toEqual([]);
    } finally { await side.close(); }
  });
});

describe("a remote snapshot's writes (review round 1)", () => {
  const at = new Date("2026-11-28T01:02:03.456Z");
  const state = parseStateForCli("WAITING\n", "claude").state;
  const name = snapshotName(snapshotTimestamp(at), state);

  test("each file is staged under a hidden name that is no snapshot's, and none is published until the last check passes", async () => {
    const held = Promise.withResolvers<void>();
    const seen: string[][] = [];
    let staged = 0;
    const side = serve({
      spawn: prints("WAITING\n").spawn,
      seams: {
        now: () => at,
        at: async point => {
          if (point !== "staged" || ++staged !== 4) return;
          seen.push(await everyFile());
          await held.promise;
        },
      },
    });
    try {
      const snapshot = side.snapshot();
      await waitFor(() => seen.length === 1, { message: "the four files staged" });
      const stagingName = /^\.(?:worker-)?snapshot-[0-9TZ-]+-[a-z_]+-(?:unwrapped|wrapped)\.txt\.[0-9a-f]{12}\.staging$/;
      expect(seen[0]!.map(path => path.replace(/^[a-z]+\//, "")).every(file => stagingName.test(file))).toBe(true);
      expect(seen[0]!.map(path => path.split("/")[0])).toEqual(["worker", "worker", "snapshots", "snapshots"]);
      for (const path of seen[0]!) {
        const file = path.split("/")[1]!;
        expect(isSnapshotName(file)).toBe(false);
        expect(isSnapshotName(file.replace(/-(?:unwrapped|wrapped)\.txt.*$/, ""))).toBe(false);
      }
      held.resolve();
      expect((await snapshot).name).toBe(name);
      expect(await everyFile()).toEqual([`worker/${name}-unwrapped.txt`, `worker/${name}-wrapped.txt`,
        `snapshots/worker-${name}-unwrapped.txt`, `snapshots/worker-${name}-wrapped.txt`]);
    } finally {
      held.resolve();
      await side.close();
    }
  });

  const STOPS = ["deadline", "disconnect", "revoked pairing"] as const;
  const REASONS = {
    snapshot: { deadline: "Agent snapshot took longer than 10 s", disconnect: "Peer connection closed", "revoked pairing": "Machine is no longer paired" },
    note: { deadline: "Snapshot note took longer than 10 s", disconnect: "Peer connection closed", "revoked pairing": "Machine is no longer paired" },
  } as const;
  const cases = (["snapshot", "note"] as const).flatMap(op => STOPS.flatMap(stop =>
    (op === "snapshot" ? [1, 4] : [1, 2]).map(after => [op, stop, after] as const)));

  test.each(cases)("a %s stopped by its %s after %i staged files writes nothing and releases its slot", async (op, stop, after) => {
    const deadline = testDeadline();
    const slots = new RightPaneReadSlots(2, 4);
    const box: { side?: ReturnType<typeof serve>; stopAt: number | null } = { stopAt: null };
    let staged = 0;
    const side = serve({
      spawn: prints("WAITING\n").spawn, slots,
      bounds: { deadlineTimer: deadline.deadlineTimer },
      seams: {
        now: () => at,
        at: point => {
          if (point !== "staged" || box.stopAt === null || ++staged !== box.stopAt) return;
          if (stop === "deadline") deadline.fire();
          else if (stop === "disconnect") box.side!.a.close(PEER_CLOSE.done, "requester gone");
          else box.side!.paired.delete(ID_A);
        },
      },
    });
    box.side = side;
    try {
      // The note's snapshot, taken before the stop is armed.
      if (op === "note") await side.snapshot();
      const before = await everyFile();
      const writtenBefore = side.written.length;
      box.stopAt = after;
      const request = op === "snapshot"
        ? { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }
        : { op: "agent-snapshot-note", repo: "app", id: "worker", name, note: "n" };
      await sendRequest(side.a, request);
      // The note's snapshot was takes[0]; the stopped op is the first of its kind.
      const running: Promise<unknown>[] = op === "snapshot" ? side.takes : side.notes;
      await expect(waitFor(() => running.length === 1, { message: "the op started" }).then(() => running[0]!)).rejects.toThrow(REASONS[op][stop]);
      expect(staged).toBe(stop === "revoked pairing" ? (op === "snapshot" ? 4 : 2) : after);
      expect(await everyFile()).toEqual(before);
      await waitFor(() => slots.size === 0, { message: "the op's slot released" });
      if (stop === "deadline") {
        expect(side.written.slice(writtenBefore).join("")).toContain(REASONS[op].deadline);
      } else {
        // A disconnect, or the pairing re-check after the answer, sends nothing.
        await side.a.closed();
        expect(side.written.length).toBe(writtenBefore);
      }
    } finally { await side.close(); }
  });

  test("a FIFO and a symlink at the snapshot's paths are never opened: the files replace both, and the link's target is untouched", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn, seams: { now: () => at } });
    try {
      const target = join(root, "outside.txt");
      await Bun.write(target, "keep me\n");
      await mkdir(debugDir(), { recursive: true });
      await mkdir(snapshotsDir(), { recursive: true });
      await mkfifo(join(debugDir(), `${name}-unwrapped.txt`));
      await symlink(target, join(snapshotsDir(), `worker-${name}-wrapped.txt`));
      const reply = await side.snapshot("worker", 40);
      expect(reply.name).toBe(name);
      const bodies = snapshotTexts(reply.state, reply.reason, reply.capture, 40);
      for (const [path, body] of [[join(debugDir(), `${name}-unwrapped.txt`), bodies.unwrapped], [join(snapshotsDir(), `worker-${name}-wrapped.txt`), bodies.wrapped]] as const) {
        expect((await lstat(path)).isFile()).toBe(true);
        expect(await Bun.file(path).text()).toBe(body);
      }
      expect(await Bun.file(target).text()).toBe("keep me\n");
      expect(await stagingFiles()).toEqual([]);
    } finally { await side.close(); }
  });

  test("a directory at a snapshot file's path refuses it by name and code before any file is published, and leaves no staging file", async () => {
    const side = serve({ spawn: prints("WAITING\n").spawn, seams: { now: () => at } });
    try {
      await mkdir(join(debugDir(), `${name}-wrapped.txt`), { recursive: true });
      await expect(side.snapshot()).rejects.toThrow(new PeerErrorReply(`Could not write ${name}-wrapped.txt: EISDIR`));
      expect(await everyFile()).toEqual([`worker/${name}-wrapped.txt`]);
      expect(side.notices).toEqual([]);
    } finally { await side.close(); }
  });
});

describe("a remote snapshot's folders (review round 2)", () => {
  const at = new Date("2026-11-28T01:02:03.456Z");
  const name = snapshotName(snapshotTimestamp(at), parseStateForCli("WAITING\n", "claude").state);
  const notPlain = refusal(NOT_A_PLAIN_DIRECTORY);
  const snapshotRequest = { op: "agent-snapshot", repo: "app", id: "worker", width: 80 };
  const noteRequest = { op: "agent-snapshot-note", repo: "app", id: "worker", name, note: "n" };

  test.each(FOLDER_NAMES)("a snapshot whose %s is a symlink is refused, and nothing is written in the link's target", async folder => {
    await linkElsewhere(FOLDERS[folder]());
    const side = serve({ spawn: prints("WAITING\n").spawn, seams: { now: () => at } });
    try {
      expect(await rawRequest(side.a, snapshotRequest)).toEqual(notPlain);
      // Refused before anything is made inside the link: the agent's directory gets no debug-logs there.
      expect(await tree(elsewhere())).toEqual([]);
      // Both folders are checked before either is written in.
      expect(await everyFile()).toEqual([]);
      expect(side.notices).toEqual([]);
      expect(side.logs).toContain(`peer link: agent-snapshot from ${ID_A.slice(0, 10)} failed: ${NOT_A_PLAIN_DIRECTORY}`);
    } finally { await side.close(); }
  });

  test.each(FOLDER_NAMES)("a note whose %s was swapped for a symlink is refused, and nothing is written in the link's target", async folder => {
    const side = serve({ spawn: prints("WAITING\n").spawn, seams: { now: () => at } });
    try {
      expect((await side.snapshot()).name).toBe(name);
      await swapForLink(FOLDERS[folder]());
      const moved = await tree(elsewhere());
      const before = await everyFile();
      // The snapshot is still found through the link; the walk refuses the link.
      expect(await rawRequest(side.a, noteRequest)).toEqual(notPlain);
      expect(await tree(elsewhere())).toEqual(moved);
      // Neither note is written: both folders are checked before either.
      expect(await everyFile()).toEqual(before);
      expect(side.notices).toHaveLength(1);
    } finally { await side.close(); }
  });

  // After the first staged file a later write's check refuses; after the last, the check right before the renames.
  const swaps = (["snapshot", "note"] as const).flatMap(op => FOLDER_NAMES.flatMap(folder =>
    [1, op === "snapshot" ? 4 : 2].map(after => [op, folder, after] as const)));

  test.each(swaps)("a %s whose %s is swapped for a symlink after %i staged files is refused before any rename, its staging files removed", async (op, folder, after) => {
    const box = { armed: false };
    let staged = 0;
    const side = serve({
      spawn: prints("WAITING\n").spawn,
      seams: {
        now: () => at,
        at: async point => { if (point === "staged" && box.armed && ++staged === after) await swapForLink(FOLDERS[folder]()); },
      },
    });
    try {
      if (op === "note") await side.snapshot();
      const before = await everyFile();
      box.armed = true;
      expect(await rawRequest(side.a, op === "snapshot" ? snapshotRequest : noteRequest)).toEqual(notPlain);
      expect(staged).toBeGreaterThanOrEqual(after);
      // everyFile reads through the link into its target: what was there before, and no staging file.
      expect(await everyFile()).toEqual(before);
      expect((await tree(elsewhere())).filter(file => file.endsWith(".staging") || file.endsWith("-note.txt"))).toEqual([]);
      expect(side.notices).toHaveLength(op === "note" ? 1 : 0);
    } finally { await side.close(); }
  });

  test("a folder swapped for another plain directory after staging is refused before any rename: nothing is published at its path", async () => {
    let staged = 0;
    const side = serve({
      spawn: prints("WAITING\n").spawn,
      seams: {
        now: () => at,
        at: async point => {
          if (point !== "staged" || ++staged !== 4) return;
          await rename(debugDir(), elsewhere());
          await mkdir(debugDir());
        },
      },
    });
    try {
      // Still a plain directory, but not the one the walk checked (its device and inode).
      expect(await rawRequest(side.a, snapshotRequest)).toEqual(notPlain);
      // Nothing at either folder's path, and the snapshots folder's staging files removed.
      expect(await everyFile()).toEqual([]);
      // The moved folder took its two staging files with it, out of reach of their paths: nothing was published there either.
      const moved = await tree(elsewhere());
      expect(moved).toHaveLength(2);
      expect(moved.every(file => file.endsWith(".staging"))).toBe(true);
    } finally { await side.close(); }
  });
});

describe("a remote snapshot's pairing checks (review round 2)", () => {
  const at = new Date("2026-11-28T01:02:03.456Z");
  const name = snapshotName(snapshotTimestamp(at), parseStateForCli("WAITING\n", "claude").state);
  const DEADLINES = { snapshot: "Agent snapshot took longer than 10 s", note: "Snapshot note took longer than 10 s" } as const;

  /**
   * The `call`th pairing lookup a host `op` makes, held until `release`: the
   * op's own checks only, never the responder's around it.
   */
  function holdLookup(op: HostOp, call: number) {
    const released = Promise.withResolvers<void>();
    let calls = 0;
    let held: Promise<string | null> | null = null;
    let settled = false;
    return {
      wrap: (kind: HostOp, read: () => Promise<string | null>) => kind !== op ? read : () => {
        if (++calls !== call) return read();
        held = released.promise.then(() => read());
        void held.finally(() => { settled = true; });
        return held;
      },
      get calls() { return calls; },
      get held() { return held; },
      get settled() { return settled; },
      release: () => released.resolve(),
    };
  }

  const CHECKS = { "before its writes": 1, "before its publish": 2 } as const;
  const cases = (["snapshot", "note"] as const).flatMap(op => (Object.keys(CHECKS) as (keyof typeof CHECKS)[]).flatMap(check =>
    (["deadline", "disconnect"] as const).map(stop => [op, check, stop] as const)));

  test.each(cases)("a %s whose pairing check %s is held: its %s refuses it at once, nothing is published and the slot is free", async (op, check, stop) => {
    const deadline = testDeadline();
    const slots = new RightPaneReadSlots(2, 4);
    const lookup = holdLookup(op, CHECKS[check]);
    let staged = 0;
    const side = serve({
      spawn: prints("WAITING\n").spawn, slots, lookup: lookup.wrap,
      bounds: { deadlineTimer: deadline.deadlineTimer },
      seams: { now: () => at, at: point => { if (point === "staged") staged++; } },
    });
    try {
      // The note's snapshot, its own lookups never held.
      if (op === "note") await side.snapshot();
      const before = await everyFile();
      const stagedBefore = staged;
      const writtenBefore = side.written.length;
      const request = op === "snapshot"
        ? { op: "agent-snapshot", repo: "app", id: "worker", width: 80 }
        : { op: "agent-snapshot-note", repo: "app", id: "worker", name, note: "n" };
      let reply: unknown = null;
      // A reply that never comes is the waitFor's failure below, not an unhandled rejection at close.
      if (stop === "deadline") void rawRequest(side.a, request).then(json => { reply = json; }, () => {});
      else await sendRequest(side.a, request);
      await waitFor(() => lookup.held !== null, { message: "the op's pairing check held" });
      // Held at that check: every file before it staged, none after.
      expect(lookup.calls).toBe(CHECKS[check]);
      const stagedAtHold = check === "before its writes" ? 0 : op === "snapshot" ? 4 : 2;
      expect(staged - stagedBefore).toBe(stagedAtHold);
      expect(deadline.armed()).toBe(1);
      const running = (op === "snapshot" ? side.takes : side.notes)[0]!;
      const outcome: { refused: string | null } = { refused: null };
      void running.then(() => { outcome.refused = "answered"; }, (err: Error) => { outcome.refused = err.message; });

      if (stop === "deadline") deadline.fire();
      else side.a.close(PEER_CLOSE.done, "requester gone");
      const reason = stop === "deadline" ? DEADLINES[op] : "Peer connection closed";
      await waitFor(() => outcome.refused !== null, { message: "the op refused with its pairing check still held" });
      expect(outcome.refused).toBe(reason);
      expect(lookup.settled).toBe(false);
      if (stop === "deadline") {
        await waitFor(() => reply !== null, { message: "the refusal" });
        expect(reply).toEqual(refusal(reason));
      } else {
        await side.a.closed();
        expect(side.written.length).toBe(writtenBefore);
      }
      // Staging files removed, nothing published, and the slot free, all with the lookup still held.
      expect(await everyFile()).toEqual(before);
      await waitFor(() => slots.size === 0, { message: "the op's slot released" });
      expect(lookup.settled).toBe(false);

      // Released, the abandoned lookup answers (paired, or nothing once the link closed): nothing follows from it.
      lookup.release();
      await lookup.held;
      for (let turn = 0; turn < 10; turn++) await yieldToEventLoop();
      expect(staged - stagedBefore).toBe(stagedAtHold);
      expect(await everyFile()).toEqual(before);
      expect(side.notices).toHaveLength(op === "note" ? 1 : 0);
    } finally {
      lookup.release();
      await side.close();
    }
  });
});

describe("the agent-snapshot reply's parser", () => {
  /** A responder that answers every request with `reply`, recording each request. */
  function answering(reply: unknown) {
    const link = createMemoryLink(ID_A, ID_B);
    const requests: unknown[] = [];
    void (async () => {
      for (;;) {
        let stream;
        try { stream = await link.b.acceptBi(); } catch { return; }
        requests.push(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096))));
        await stream.writeAll(new TextEncoder().encode(JSON.stringify(reply)));
        await stream.finish();
      }
    })();
    return { a: link.a, requests, close: () => link.a.close(PEER_CLOSE.done, "done") };
  }

  const good = { op: "agent-snapshot", name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "WAITING in last 15 lines", text: "State: waiting\nReason: WAITING in last 15 lines\n\nthe capture\n" };

  test("the width is clamped into 17–1000 and sent as an integer", async () => {
    const side = answering(good);
    try {
      for (const width of [5000, 0, 16, 37.9, Number.NaN]) await requestAgentSnapshot(side.a, "app", "worker", width, timer);
      expect(side.requests).toEqual([1000, 17, 17, 37, 17].map(width => ({ op: "agent-snapshot", repo: "app", id: "worker", width })));
    } finally { side.close(); }
  });

  test("a reply is the name, state, reason and the capture after the header, each cleaned again", async () => {
    const side = answering({ ...good, name: "snap\u001b[31mshot", state: "../../x​", reason: "r\tr", text: "State: ../../x\nReason: rr\n\nline\u0007 one\n\ttwo‮\n" });
    try {
      expect(await requestAgentSnapshot(side.a, "app", "worker", 40, timer))
        .toEqual({ name: "snap[31mshot", state: "../../x", reason: "rr", capture: "line one\n   two\n" });
    } finally { side.close(); }
  });

  test.each([
    ["a text without the header its state and reason make", { ...good, text: "State: running\nReason: WAITING in last 15 lines\n\nx" }],
    ["a missing text", { ...good, text: undefined }],
    ["a state that is not a string", { ...good, state: 3 }],
    ["a name over 128 characters", { ...good, name: "n".repeat(129) }],
    ["a reason over 256 characters", { ...good, reason: "r".repeat(257), text: `State: waiting\nReason: ${"r".repeat(257)}\n\n` }],
    ["another op", { ...good, op: "agent-pane" }],
  ])("%s is a malformed reply", async (_name, reply) => {
    const side = answering(reply);
    try {
      await expect(requestAgentSnapshot(side.a, "app", "worker", 40, timer)).rejects.toThrow(new PeerProtocolError("malformed agent-snapshot reply"));
    } finally { side.close(); }
  });

  test("an error reply is a refusal, and busy is a busy reply", async () => {
    const refused = answering({ op: "error", reason: "Agent not found" });
    const busy = answering({ op: "error", reason: "busy, try again" });
    try {
      await expect(requestAgentSnapshot(refused.a, "app", "worker", 40, timer)).rejects.toThrow(new PeerErrorReply("Agent not found"));
      await expect(requestAgentSnapshot(busy.a, "app", "worker", 40, timer)).rejects.toBeInstanceOf(PeerBusyReply);
      await expect(requestAgentSnapshotNote(busy.a, "app", "worker", good.name, "n", timer)).rejects.toBeInstanceOf(PeerBusyReply);
    } finally {
      refused.close();
      busy.close();
    }
  });
});

describe("the viewer's copy", () => {
  const source = { peerId: ID_B, repo: "App", id: "worker" };
  const reply: RemoteSnapshotReply = { name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "WAITING in last 15 lines", capture: "a capture line that wraps\nWAITING\n" };
  const at = () => new Date("2026-11-28T01:02:03.456Z");
  const short = ID_B.slice(0, 10);

  test("both bodies under a name of validated values: the peer's short id, the repo, the id, the viewer's own time and the state", async () => {
    const copy = await saveRemoteSnapshotCopy(source, reply, 12, at);
    const name = "snapshot-2026-11-28T01-02-03-456Z-waiting";
    expect(copy).toEqual({ name, state: "waiting", notePaths: [join(snapshotsDir(), `${short}-App-worker-${name}-note.txt`)] });
    expect(await files(snapshotsDir())).toEqual([`${short}-App-worker-${name}-unwrapped.txt`, `${short}-App-worker-${name}-wrapped.txt`]);
    const bodies = snapshotTexts(reply.state, reply.reason, reply.capture, 12);
    expect(await Bun.file(join(snapshotsDir(), `${short}-App-worker-${name}-unwrapped.txt`)).text()).toBe(bodies.unwrapped);
    // Wrapped at the width the request sent.
    expect(await Bun.file(join(snapshotsDir(), `${short}-App-worker-${name}-wrapped.txt`)).text()).toBe(bodies.wrapped);
    expect(bodies.wrapped).toContain("Pane width: 12\n\na capture\nline that\nwraps\n");
  });

  test("a hostile reply's name and state are never part of a path: the copy lands in the snapshots folder, its state unknown", async () => {
    const hostile = { ...reply, name: "../../../../tmp/evil", state: "../../../x" };
    const copy = await saveRemoteSnapshotCopy({ ...source, repo: "my repo/../.ssh" }, hostile, 40, at);
    expect(copy.name).toBe("snapshot-2026-11-28T01-02-03-456Z-unknown");
    expect(copy.state).toBe("unknown");
    // `/`, `.`, `.`, `/` and `.` are each `_`.
    const prefix = `${short}-my_repo_____ssh-worker`;
    expect(await files(snapshotsDir())).toEqual([`${prefix}-${copy.name}-unwrapped.txt`, `${prefix}-${copy.name}-wrapped.txt`]);
    expect(copy.notePaths).toEqual([join(snapshotsDir(), `${prefix}-${copy.name}-note.txt`)]);
    // Nothing anywhere else under the test's root.
    expect((await readdir(root, { recursive: true })).sort()).toEqual(["app", "home", "home/.itsybitsy", "home/.itsybitsy/snapshots",
      `home/.itsybitsy/snapshots/${prefix}-${copy.name}-unwrapped.txt`, `home/.itsybitsy/snapshots/${prefix}-${copy.name}-wrapped.txt`]);
    // The body is the host's text, which is content, not a path.
    expect(await Bun.file(join(snapshotsDir(), `${prefix}-${copy.name}-unwrapped.txt`)).text()).toStartWith("State: ../../../x\n");
    // An inherited name is no state either.
    expect((await saveRemoteSnapshotCopy(source, { ...reply, state: "constructor" }, 40, at)).state).toBe("unknown");
  });

  test("a FIFO and a symlink at the copy's and its note's paths are never opened: the files replace them, the link's target untouched", async () => {
    const name = "snapshot-2026-11-28T01-02-03-456Z-waiting";
    const prefix = `${short}-App-worker-${name}`;
    const target = join(root, "outside.txt");
    await Bun.write(target, "keep me\n");
    await mkdir(snapshotsDir(), { recursive: true });
    await mkfifo(join(snapshotsDir(), `${prefix}-unwrapped.txt`));
    await symlink(target, join(snapshotsDir(), `${prefix}-wrapped.txt`));
    await mkfifo(join(snapshotsDir(), `${prefix}-note.txt`));
    const copy = await saveRemoteSnapshotCopy(source, reply, 40, at);
    await saveRemoteSnapshotCopyNote(copy.notePaths, "remember");
    const bodies = snapshotTexts(reply.state, reply.reason, reply.capture, 40);
    const expected: Record<string, string> = { unwrapped: bodies.unwrapped, wrapped: bodies.wrapped, note: "remember\n" };
    for (const [kind, text] of Object.entries(expected)) {
      const path = join(snapshotsDir(), `${prefix}-${kind}.txt`);
      expect((await lstat(path)).isFile()).toBe(true);
      expect(await Bun.file(path).text()).toBe(text);
    }
    expect(await Bun.file(target).text()).toBe("keep me\n");
    expect(await files(snapshotsDir())).toEqual([`${prefix}-note.txt`, `${prefix}-unwrapped.txt`, `${prefix}-wrapped.txt`]);
    await expect(readlink(join(snapshotsDir(), `${prefix}-wrapped.txt`))).rejects.toThrow();
  });

  test("a symlinked snapshots folder refuses the copy, and nothing is written in the link's target", async () => {
    await linkElsewhere(snapshotsDir());
    await expect(saveRemoteSnapshotCopy(source, reply, 40, at)).rejects.toThrow(NOT_A_PLAIN_DIRECTORY);
    expect(await tree(elsewhere())).toEqual([]);
  });

  test("a snapshots folder swapped for a symlink after the copy refuses its note, and nothing is written in the link's target", async () => {
    const copy = await saveRemoteSnapshotCopy(source, reply, 40, at);
    await swapForLink(snapshotsDir());
    const moved = await tree(elsewhere());
    expect(moved).toHaveLength(2);
    await expect(saveRemoteSnapshotCopyNote(copy.notePaths, "remember")).rejects.toThrow(NOT_A_PLAIN_DIRECTORY);
    expect(await tree(elsewhere())).toEqual(moved);
  });

  test("the prefix refuses an id that is not an agent id and a peer id that is not one; long parts are cut to 64", () => {
    expect(() => remoteSnapshotPrefix({ ...source, id: "../x" })).toThrow("Invalid remote agent id");
    expect(() => remoteSnapshotPrefix({ ...source, id: "" })).toThrow("Invalid remote agent id");
    expect(() => remoteSnapshotPrefix({ ...source, peerId: "peer-b" })).toThrow("Invalid peer id");
    expect(remoteSnapshotPrefix({ ...source, repo: "r".repeat(100), id: "i".repeat(100) })).toBe(`${short}-${"r".repeat(64)}-${"i".repeat(64)}`);
    expect(remoteSnapshotPrefix({ ...source, repo: "" })).toBe(`${short}-_-worker`);
  });
});
