/**
 * `S` on a paired machine's agent (plan Phase 10, SPEC §20.4 "Remote
 * snapshots"): the host's side of `{"op":"agent-snapshot"}` and
 * `{"op":"agent-snapshot-note"}`, and the viewer's copy.
 *
 * - **Host.** `takeRemoteSnapshot` runs the local snapshot code
 *   (src/agent-snapshot.ts) on a fresh capture of its agent's pane, all of it
 *   under one stop ({@link startOpStop}): a deadline from the op's start to
 *   its publish, under the requester's timeout, and the connection's signal.
 *   The capture is the local capture's tmux command through a
 *   {@link BoundedGit} runner (its own process group, an output bound); the
 *   processing and the reply ({@link snapshotReply}) are paced so they share
 *   the event loop ({@link Pacer}); the four files are written to staging
 *   names in folders walked one component at a time (a symlink or a
 *   non-directory refused) and published by rename ({@link StagedFiles}) once
 *   the pairing and the stop are checked a last time and the folders again.
 *   Each pairing check is raced against the stop. A stop anywhere before the
 *   publish removes the staging files. `saveRemoteSnapshotNote` writes a
 *   note next to a snapshot that exists in that agent's debug-logs, named by
 *   the exact grammar the host gives its snapshots, under its own deadline
 *   and the same writer.
 * - **Viewer.** `saveRemoteSnapshotCopy` writes the viewer's own copy of both
 *   bodies into its snapshots folder, and `saveRemoteSnapshotCopyNote` its
 *   note, with the same writer, under a name built only from validated
 *   values: the peer's short id, the repo's registry name with characters
 *   outside `[A-Za-z0-9_-]` as `_`, the agent id, the state from the closed
 *   set (else `unknown`) and the viewer's own timestamp. Nothing from the
 *   reply is ever part of a path.
 *
 * This module imports nothing from peer-link.ts, which imports it.
 */

import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { metadataCliOrClaude } from "../agent-cli";
import {
  agentSnapshotDir, isAgentState, isSnapshotName, NO_TMUX_OUTPUT, saveSnapshotNote, snapshotBodies, snapshotFolderPath, snapshotHead,
  snapshotName, snapshotNoteFiles, snapshotsFolder, snapshotTextsPaced, snapshotTimestamp, writeAgentSnapshot, writeStaged,
} from "../agent-snapshot";
import type { Agent } from "../agents";
import { NEVER_YIELD, Pacer, ROW_UNITS, runSteps, STEP_UNITS, type PaceOptions, type Steps, type WorkMeter } from "../cooperative";
import { isCoordinatorType } from "../coordinator-type-names";
import type { AgentState } from "../parse-state";
import { stripAnsi } from "../parse-state";
import { spawnCtx as tmuxSpawnCtx, tmuxCaptureCommand } from "../tmux-poller";
import { isValidAgentId } from "../validation";
import {
  findSharedAgent, realDeadlineTimer, runBoundedGitRead, type BoundedRun, type DeadlineTimer, type GitReadBounds,
} from "./agent-reads";
import { cleanField, cleanLines } from "./peer-text";
import { normalizePeerId, shortPeerId } from "./store";
import { PEER_MAX_REPLY_BYTES } from "./transfer-limits";

/**
 * The inclusive range of a snapshot request's `width`, the viewer's
 * center-pane width. The dialer clamps into it; the host refuses outside it.
 * 17 is the narrowest center pane a dashboard draws: it draws nothing below
 * 140 columns (`MIN_TERMINAL_WIDTH`, src/tui/dashboard.ts), and there the
 * widest sidebar (`MAX_SIDEBAR`, 120) leaves a main area of 19 columns, of
 * which the center pane keeps all but the separator and one right-pane
 * column (`leftPaneWidth`, src/tui/widths.ts). 1000 is the pinned tmux
 * width. snapshot-handle.test.ts keeps 17 in step with those constants.
 */
export const SNAPSHOT_WIDTH_LIMITS = { min: 17, max: 1000 } as const;

/** `width` as a snapshot request sends it: an integer inside {@link SNAPSHOT_WIDTH_LIMITS}. */
export function clampSnapshotWidth(width: number): number {
  const { min, max } = SNAPSHOT_WIDTH_LIMITS;
  return Number.isFinite(width) ? Math.min(max, Math.max(min, Math.trunc(width))) : min;
}

/** The dialer's timeout for either request. */
export const PEER_SNAPSHOT_TIMEOUT_MS = 15_000;
/**
 * The host's deadline for either op, from its start to its publish: under the
 * requester's 15 s, so its refusal still arrives. A note's work is two small
 * files, but it waits on the same 15 s, so it keeps the same 5 s margin for
 * its refusal to cross.
 */
export const PEER_SNAPSHOT_DEADLINE_MS = 10_000;
/**
 * The most bytes the host keeps of its capture's output, and of its error
 * output. A 5,000-line capture of 200-column lines is about 1 MB; a capture
 * past this is refused, never saved cut.
 */
export const PEER_SNAPSHOT_CAPTURE_BYTES = 8 * 1024 * 1024;

const SNAPSHOT_BOUNDS: GitReadBounds = { deadlineMs: PEER_SNAPSHOT_DEADLINE_MS, maxBytes: PEER_SNAPSHOT_CAPTURE_BYTES };

/** The refusal of a repo coordinator, which the local `S` never reaches and a peer may not act on. */
const COORDINATORS_READ_ONLY = "Remote coordinators are read-only";

/** `{"op":"agent-snapshot"}`'s fields, checked. */
export interface RemoteSnapshotRequest {
  /** The repo's registry name on the host. */
  repo: string;
  /** The agent's exact id in that repo. */
  id: string;
  /** The width the wrapped body is wrapped at: the viewer's center pane. */
  width: number;
}

/** `{"op":"agent-snapshot-note"}`'s fields, checked; `note` cleaned and trimmed. */
export interface RemoteSnapshotNoteRequest {
  repo: string;
  id: string;
  /** A snapshot's name as the host gave it: `snapshot-<timestamp>-<state>`. */
  name: string;
  note: string;
}

/** A read's `repo` and `id`, which must be strings, as the right-pane reads take them. */
function snapshotTarget(raw: Record<string, unknown>): { repo: string; id: string } {
  if (typeof raw.repo !== "string" || typeof raw.id !== "string") throw new Error("Expected repo and agent id");
  return { repo: raw.repo, id: raw.id };
}

/** The request's three fields, checked before anything is read. Any other field is ignored. */
export function parseSnapshotRequest(raw: Record<string, unknown>): RemoteSnapshotRequest {
  const target = snapshotTarget(raw);
  const { width } = raw;
  const { min, max } = SNAPSHOT_WIDTH_LIMITS;
  if (typeof width !== "number" || !Number.isInteger(width) || width < min || width > max) {
    throw new Error(`Snapshot width must be an integer from ${min} to ${max}`);
  }
  return { ...target, width };
}

/** The note request's four fields, checked before anything is read: a name in the host's grammar, a note left after cleaning. */
export function parseSnapshotNoteRequest(raw: Record<string, unknown>): RemoteSnapshotNoteRequest {
  const target = snapshotTarget(raw);
  const { name, note } = raw;
  if (typeof name !== "string" || !isSnapshotName(name)) throw new Error("Invalid snapshot name");
  // Peer text written to a file: line breaks kept, a tab as three spaces, every other control and format character dropped.
  const cleaned = typeof note === "string" ? cleanLines(note).trim() : "";
  if (!cleaned) throw new Error("Expected a note");
  return { ...target, name, note: cleaned };
}

/** What the host's snapshot answers with: its name, what state detection found, and the reply's bytes ({@link snapshotReply}). */
export interface HostSnapshot {
  name: string;
  state: string;
  reason: string;
  reply: Uint8Array;
}

/** What the dialer reads from a reply: the host's fields, cleaned, and the capture after the header. */
export interface RemoteSnapshotReply {
  name: string;
  state: string;
  reason: string;
  /** The capture, tabs expanded: the unwrapped body after its header. */
  capture: string;
}

/** A point of a host op that a test can hold it at: the capture in hand, before processing; a file written to its staging name. */
export type RemoteSnapshotPoint = "processing" | "staged";

/** What a host snapshot or note takes besides its agents and request. */
export interface RemoteSnapshotOptions {
  /** The connection's signal (`PeerOpContext.signal`): its abort, a disconnect, stops the work. */
  signal?: AbortSignal;
  /** The requester's pairing, re-read right before the first file is written and before they are published: null once it no longer holds. */
  readPeerName(): Promise<string | null>;
  /** watch.log. */
  log(line: string): void;
  /** The host dashboard's notice. */
  notice(message: string): void;
  /**
   * The op's bounds: its deadline (`deadlineMs`, armed through
   * `deadlineTimer`), and the capture's output bound and spawn.
   * {@link SNAPSHOT_BOUNDS} when unset. Tests shrink them. The default spawn
   * is tmux-poller's.
   */
  bounds?: GitReadBounds;
  /** Test seam: the processing's slice (`PACE_SLICE_MS` when unset; 0 yields at every report) and a call at each of its yields. */
  pace?: Pick<PaceOptions, "sliceMs" | "atYield">;
  /** Test seam: called as the op reaches each {@link RemoteSnapshotPoint}; a returned promise holds it there. */
  at?(point: RemoteSnapshotPoint): void | Promise<void>;
  /** Test seam: the clock the snapshot's name is read from. */
  now?: () => Date;
}

/**
 * One host op's stop: a signal that aborts at its deadline or a disconnect, a
 * check that throws once it did, a race of other work against it, and the end
 * that disarms both.
 */
interface OpStop {
  readonly signal: AbortSignal;
  check(): void;
  /**
   * `work`'s result, unless the op is stopped first: then the stop's reason
   * at once, with `work` still pending. Its later result is dropped, so
   * nothing that waited on it goes on.
   */
  race<T>(work: Promise<T>): Promise<T>;
  end(): void;
}

/**
 * The stop of one host op (SPEC §20.4 "Remote snapshots"): its deadline,
 * `bounds.deadlineMs` from now, armed through `bounds.deadlineTimer` (a
 * `setTimeout` when unset), and the connection's `signal`. Its `signal` aborts
 * at whichever comes first, with `timedOut()` or the connection's reason;
 * `check` throws that reason and `race` rejects with it. `end` disarms both.
 */
function startOpStop(bounds: Pick<GitReadBounds, "deadlineMs" | "deadlineTimer">, connection: AbortSignal | undefined,
  timedOut: () => Error): OpStop {
  connection?.throwIfAborted();
  const controller = new AbortController();
  const stop = (reason: unknown) => { if (!controller.signal.aborted) controller.abort(reason); };
  const cancelDeadline = (bounds.deadlineTimer ?? realDeadlineTimer)(bounds.deadlineMs, () => stop(timedOut()));
  const disconnected = () => stop(connection!.reason);
  connection?.addEventListener("abort", disconnected, { once: true });
  const { signal } = controller;
  return {
    signal,
    check: () => signal.throwIfAborted(),
    race: work => new Promise((resolve, reject) => {
      const stopped = () => reject(signal.reason);
      if (signal.aborted) stopped();
      else signal.addEventListener("abort", stopped, { once: true });
      // Settling a promise the stop already rejected does nothing; a late rejection is handled here.
      void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stopped));
    }),
    end: () => {
      cancelDeadline();
      connection?.removeEventListener("abort", disconnected);
    },
  };
}

/** The capture has no deadline of its own: the op's stop covers it. */
const NO_DEADLINE: DeadlineTimer = () => () => {};

/**
 * A fresh capture of `session`: the local capture's tmux command, through a
 * {@link BoundedGit} runner under `bounds`' output bound, its output kept as
 * tmux wrote it and ANSI stripped, as `captureTmuxOutput` returns it. Null
 * when tmux fails or cannot be started, as locally. When the op's stop
 * aborts (its deadline, the requester's disconnect), the capture's whole
 * process group is killed and gone before it throws, with the stop's reason.
 * Output past the bound is refused, never kept cut.
 */
function boundedCapture(session: string, bounds: GitReadBounds, stop: OpStop, timedOut: () => Error): Promise<string | null> {
  // runBoundedGitRead refuses a halted capture with the halt's own reason, once its group is gone.
  return runBoundedGitRead({ ...bounds, deadlineTimer: NO_DEADLINE }, tmuxSpawnCtx.runner, stop.signal, timedOut,
    async git => {
      let run: BoundedRun;
      try {
        run = await git.runBounded(tmuxCaptureCommand(session), undefined, true);
      } catch (err) {
        if (git.halted) throw err;
        // One that could not run is a failed capture, as captureTmuxOutput's catch has it.
        return null;
      }
      if (run.halted) throw new Error("The capture was stopped");
      if (run.cut) throw new Error(`Agent capture is over ${bounds.maxBytes} bytes`);
      return run.exitCode === 0 ? stripAnsi(run.stdout) : null;
    });
}

/** A shared agent, not a coordinator: what both host ops serve. */
function snapshotAgent(agents: readonly Agent[], repo: string, id: string): Agent {
  const agent = findSharedAgent(agents, repo, id);
  if (isCoordinatorType(agent.meta.agentType)) throw new Error(COORDINATORS_READ_ONLY);
  return agent;
}

/**
 * The requester's paired name, with the op not stopped; refused once the
 * pairing no longer holds. The lookup (peers.json, which the responder allows
 * 60 s) is raced against the op's stop, so a deadline or a disconnect during
 * it refuses at once, and the lookup's later answer is dropped.
 */
async function pairedBeforeWrite(options: RemoteSnapshotOptions, stop: OpStop): Promise<string> {
  stop.check();
  const peer = await stop.race(options.readPeerName());
  if (peer === null) throw new Error("Machine is no longer paired");
  stop.check();
  return peer;
}

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** The bytes `value` adds inside a JSON reply: its encoded JSON, quotes included. */
const jsonBytes = (value: string): number => Buffer.byteLength(JSON.stringify(value));

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * The newest part of `text` whose bytes inside a JSON string fit `budget`:
 * its newest whole lines that fit, as a pane read keeps them; or, when no
 * line with text fits whole, as much of the end of the newest one as fits,
 * cut on a code point. As steps reporting to `meter`.
 */
function* newestFittingSteps(text: string, budget: number, meter: WorkMeter): Steps<string> {
  const lines = text.split("\n");
  if (meter.spend(text.length)) yield;
  let remaining = budget;
  let first = lines.length;
  // Each kept line costs its JSON text, and the escaped line break after it but for the last.
  while (first > 0) {
    const line = lines[first - 1]!;
    const cost = jsonBytes(line) - 2 + (first < lines.length ? 2 : 0);
    if (meter.spend(line.length + ROW_UNITS)) yield;
    if (cost > remaining) break;
    remaining -= cost;
    first--;
  }
  const tail = lines.slice(first).join("\n");
  if (first === 0 || tail.trim()) return tail;
  if (first < lines.length) remaining -= 2;
  // The newest line's code points from its end, as Array.from splits it: a
  // high surrogate and the low one after it together, any other unit alone.
  const line = lines[first - 1]!;
  let start = line.length;
  let units = 0;
  while (start > 0) {
    const size = start >= 2 && isLowSurrogate(line.charCodeAt(start - 1)) && isHighSurrogate(line.charCodeAt(start - 2)) ? 2 : 1;
    const cost = jsonBytes(line.slice(start - size, start)) - 2;
    if (cost > remaining) break;
    remaining -= cost;
    start -= size;
    if (++units >= STEP_UNITS) {
      units = 0;
      if (meter.spend(STEP_UNITS)) yield;
    }
  }
  if (start === line.length) return tail;
  return line.slice(start) + (first < lines.length ? "\n" : "") + tail;
}

/** How many UTF-16 units {@link cleanLinesSteps} cleans at a time: its regex takes about 100 ms on 8 MiB of box-drawing text. */
const CLEAN_RUN = 65_536;

/**
 * `cleanLines(text)`, a run of {@link CLEAN_RUN} units at a time: the same
 * text, since it drops or expands single code points. A run never ends
 * between a high surrogate and the unit after it, as a format character can
 * be astral.
 */
function* cleanLinesSteps(text: string, meter: WorkMeter): Steps<string> {
  const runs: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + CLEAN_RUN);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end++;
    runs.push(cleanLines(text.slice(start, end)));
    if (meter.spend(end - start)) yield;
    start = end;
  }
  return runs.join("");
}

/** A snapshot's fields its reply carries. */
type SnapshotFields = Pick<HostSnapshot, "name" | "state" | "reason">;

/**
 * An `agent-snapshot` reply (SPEC §20.4 "Remote snapshots") as steps: the
 * snapshot's name, state and reason, each one line with its control and
 * format characters dropped, and `text`, the unwrapped body: the State and
 * Reason header the two fields make, then the capture (tabs expanded),
 * cleaned with `cleanLines`. A capture whose reply is over the cap keeps its
 * newest lines that fit, as a pane read does, under the whole header
 * ({@link newestFittingSteps}).
 */
function* snapshotReplySteps(snapshot: SnapshotFields, capture: string, meter: WorkMeter): Steps<Uint8Array> {
  const fields = { op: "agent-snapshot", name: cleanField(snapshot.name), state: cleanField(snapshot.state), reason: cleanField(snapshot.reason) };
  const head = snapshotHead(fields.state, fields.reason);
  const encode = (kept: string) => encodeJson({ ...fields, text: head + kept });
  const body = yield* cleanLinesSteps(capture, meter);
  // Each UTF-16 unit of the body is at least one byte of its JSON, so a longer body is over the cap unencoded.
  if (body.length <= PEER_MAX_REPLY_BYTES) {
    const reply = encode(body);
    if (reply.length <= PEER_MAX_REPLY_BYTES) return reply;
  }
  return encode(yield* newestFittingSteps(body, PEER_MAX_REPLY_BYTES - encode("").length, meter));
}

/** The host's reply, built under the op's stop and paced by `pacer`. */
function snapshotReply(snapshot: SnapshotFields, capture: string, pacer: Pacer): Promise<Uint8Array> {
  return pacer.run(snapshotReplySteps(snapshot, capture, pacer.meter));
}

/** The same reply at once: what a test's stand-in for the host answers with. */
export function encodeSnapshotReply(snapshot: SnapshotFields, capture: string): Uint8Array {
  return runSteps(snapshotReplySteps(snapshot, capture, NEVER_YIELD));
}

/**
 * The host's `S` on agent `request.id` (SPEC §20.4 "Remote snapshots"): the
 * agent the `agents` reply lists, not a coordinator, with a `tmux_session`;
 * then, under one stop (the deadline from here to the publish, and the
 * connection's signal), a fresh bounded capture of it, the local snapshot
 * code's processing paced (state detection and both bodies, the wrapped one
 * at `request.width`), the pairing re-checked, the four files under its
 * debug-logs and this machine's snapshots folder staged with the reply
 * built, and, with the pairing and the stop checked a last time, the files
 * published. An empty or failed capture writes nothing and is refused with
 * the local notice's text. A stop before the publish removes the staging
 * files and throws the stop's reason.
 */
export async function takeRemoteSnapshot(agents: readonly Agent[], request: RemoteSnapshotRequest, options: RemoteSnapshotOptions): Promise<HostSnapshot> {
  const agent = snapshotAgent(agents, request.repo, request.id);
  const session = agent.meta.tmux_session;
  if (!session) throw new Error(NO_TMUX_OUTPUT);
  const bounds = options.bounds ?? SNAPSHOT_BOUNDS;
  const timedOut = () => new Error(`Agent snapshot took longer than ${bounds.deadlineMs / 1000} s`);
  const stop = startOpStop(bounds, options.signal, timedOut);
  try {
    const capture = await boundedCapture(session, bounds, stop, timedOut);
    if (!capture) throw new Error(NO_TMUX_OUTPUT);
    await options.at?.("processing");
    stop.check();
    const pacer = new Pacer({ ...options.pace, check: stop.check });
    const bodies = await snapshotBodies(capture, metadataCliOrClaude(agent.meta.model), request.width, pacer);
    let peer = await pairedBeforeWrite(options, stop);
    const { saved, reply } = await writeStaged(async files => {
      const saved = await writeAgentSnapshot(agent, bodies, files, options.now);
      return { saved, reply: await snapshotReply(saved, bodies.capture, pacer) };
    }, { check: stop.check, afterWrite: () => options.at?.("staged") }, async () => { peer = await pairedBeforeWrite(options, stop); });
    const line = `${peer} saved snapshot ${saved.name} of ${agent.id} in ${agent.repoRegistryName}`;
    options.log(line);
    options.notice(line);
    return { name: saved.name, state: saved.state, reason: saved.reason, reply };
  } finally { stop.end(); }
}

/**
 * The host's note on snapshot `request.name` of agent `request.id`: under
 * one stop (its own deadline, and the connection's signal), the snapshot
 * must be in that agent's own debug-logs (its unwrapped body a regular file
 * there); then, with the pairing re-checked, the note is staged next to both
 * copies, as the local note is written, and published once the pairing and
 * the stop are checked a last time.
 */
export async function saveRemoteSnapshotNote(agents: readonly Agent[], request: RemoteSnapshotNoteRequest, options: RemoteSnapshotOptions): Promise<void> {
  const agent = snapshotAgent(agents, request.repo, request.id);
  const bounds = options.bounds ?? SNAPSHOT_BOUNDS;
  const stop = startOpStop(bounds, options.signal, () => new Error(`Snapshot note took longer than ${bounds.deadlineMs / 1000} s`));
  try {
    // The name is the host's grammar, so it is one path component with no `/` or `..`.
    const body = await lstat(join(agentSnapshotDir(agent), `${request.name}-unwrapped.txt`)).catch(() => null);
    stop.check();
    if (!body?.isFile()) throw new Error("Snapshot not found");
    let peer = await pairedBeforeWrite(options, stop);
    await writeStaged(files => saveSnapshotNote(snapshotNoteFiles(agent, request.name), request.note, files),
      { check: stop.check, afterWrite: () => options.at?.("staged") }, async () => { peer = await pairedBeforeWrite(options, stop); });
    const line = `${peer} saved a note on snapshot ${request.name} of ${agent.id} in ${agent.repoRegistryName}`;
    options.log(line);
    options.notice(line);
  } finally { stop.end(); }
}

/** The remote agent a viewer's copy names: the paired machine's id (from this machine's pairing record), and the repo and agent the peer reports. */
export interface RemoteSnapshotSource {
  peerId: string;
  repo: string;
  id: string;
}

/** The longest repo and agent id parts of a copy's name, so the name stays under a file name's 255 bytes, its staging name too. */
const COPY_PART_MAX = 64;

/**
 * The prefix of a viewer copy's files, built only from validated values:
 * `<peer short id>-<repo>-<agent id>`, the repo's characters outside
 * `[A-Za-z0-9_-]` as `_`, the repo and the id each cut to 64 characters.
 * Throws for an id that is not a valid agent id (`Invalid remote agent id`),
 * and for a peer id that is not one (`Invalid peer id`).
 */
export function remoteSnapshotPrefix(source: RemoteSnapshotSource): string {
  const peer = normalizePeerId(source.peerId);
  if (peer === null) throw new Error("Invalid peer id");
  if (!isValidAgentId(source.id)) throw new Error("Invalid remote agent id");
  const repo = source.repo.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, COPY_PART_MAX) || "_";
  return `${shortPeerId(peer)}-${repo}-${source.id.slice(0, COPY_PART_MAX)}`;
}

/** A viewer's copy: the name its notice and note dialog show, its state, and where its note goes. */
export interface SnapshotCopy {
  /** `snapshot-<viewer timestamp>-<state>`: the copy's file names after their prefix. */
  name: string;
  /** The reply's state when it is one of the closed set, else `unknown`. */
  state: AgentState;
  notePaths: string[];
}

/**
 * The viewer's copy of a host's snapshot, in this machine's snapshots
 * folder: the unwrapped body as the host sent it and the wrapped body at
 * `paneWidth`, the width the request sent, both built by the local code
 * from the reply's state, reason and capture, the wrap paced. Named
 * `<prefix>-snapshot-<timestamp>-<state>-unwrapped.txt` and `-wrapped.txt`
 * from {@link remoteSnapshotPrefix}, the viewer's own timestamp and the
 * checked state: never from the reply's name. Written with the host's
 * writer (`StagedFiles`), in this machine's snapshots folder walked by the
 * host's rule (a symlinked `snapshots` refused), so a FIFO or a link at a
 * copy's path is replaced, never opened.
 */
export async function saveRemoteSnapshotCopy(source: RemoteSnapshotSource, reply: RemoteSnapshotReply, paneWidth: number,
  now: () => Date = () => new Date()): Promise<SnapshotCopy> {
  const prefix = remoteSnapshotPrefix(source);
  const state = isAgentState(reply.state) ? reply.state : "unknown";
  const { unwrapped, wrapped } = await snapshotTextsPaced(reply.state, reply.reason, reply.capture, paneWidth, new Pacer());
  const name = snapshotName(snapshotTimestamp(now()), state);
  const folder = snapshotsFolder();
  await writeStaged(async files => {
    await files.makeDirectory(folder);
    await files.write({ folder, name: `${prefix}-${name}-unwrapped.txt` }, unwrapped);
    await files.write({ folder, name: `${prefix}-${name}-wrapped.txt` }, wrapped);
  });
  return { name, state, notePaths: [join(snapshotFolderPath(folder), `${prefix}-${name}-note.txt`)] };
}

/**
 * The viewer's note next to its copy, `<note>\n` as the local note is, with
 * the copy's writer: each of `paths` (a {@link SnapshotCopy}'s) a file
 * directly in this machine's snapshots folder, walked as the copy's is.
 */
export async function saveRemoteSnapshotCopyNote(paths: readonly string[], note: string): Promise<void> {
  const folder = snapshotsFolder();
  const files = paths.map(path => {
    if (dirname(path) !== snapshotFolderPath(folder)) throw new Error("A copy's note goes in the snapshots folder");
    return { folder, name: basename(path) };
  });
  return writeStaged(staged => saveSnapshotNote(files, note, staged));
}
