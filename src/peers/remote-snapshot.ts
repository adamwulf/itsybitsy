/**
 * `S` on a paired machine's agent (plan Phase 10, SPEC §20.4 "Remote
 * snapshots"): the host's side of `{"op":"agent-snapshot"}` and
 * `{"op":"agent-snapshot-note"}`, and the viewer's copy.
 *
 * - **Host.** `takeRemoteSnapshot` runs the local snapshot code
 *   (`saveAgentSnapshot` in src/agent-snapshot.ts) on a fresh capture of its
 *   agent's pane: the local capture's tmux command through a
 *   {@link BoundedGit} runner (its own process group, a deadline under the
 *   requester's timeout, an output bound, stopped by the connection's
 *   signal). `saveRemoteSnapshotNote` writes a note next to a snapshot that
 *   exists in that agent's debug-logs, named by the exact grammar the host
 *   gives its snapshots.
 * - **Viewer.** `saveRemoteSnapshotCopy` writes the viewer's own copy of both
 *   bodies into its snapshots folder, under a name built only from validated
 *   values: the peer's short id, the repo's registry name with characters
 *   outside `[A-Za-z0-9_-]` as `_`, the agent id, the state from the closed
 *   set (else `unknown`) and the viewer's own timestamp. Nothing from the
 *   reply is ever part of a path.
 *
 * This module imports nothing from peer-link.ts, which imports it.
 */

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  agentSnapshotDir, isAgentState, isSnapshotName, NO_TMUX_OUTPUT, PEER_SNAPSHOT_IO, saveAgentSnapshot, saveSnapshotNote,
  snapshotName, snapshotNotePaths, snapshotsDir, snapshotTexts, snapshotTimestamp, type SnapshotIO,
} from "../agent-snapshot";
import type { Agent } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import type { AgentState } from "../parse-state";
import { stripAnsi } from "../parse-state";
import { expandTabs, spawnCtx as tmuxSpawnCtx, tmuxCaptureCommand } from "../tmux-poller";
import { isValidAgentId } from "../validation";
import { findSharedAgent, runBoundedGitRead, type BoundedRun, type GitReadBounds } from "./agent-reads";
import { normalizePeerId, shortPeerId } from "./store";

/** The inclusive range of a snapshot request's `width`, the viewer's center-pane width. The dialer clamps into it. */
export const SNAPSHOT_WIDTH_LIMITS = { min: 1, max: 1000 } as const;

/** `width` as a snapshot request sends it: an integer inside {@link SNAPSHOT_WIDTH_LIMITS}. */
export function clampSnapshotWidth(width: number): number {
  const { min, max } = SNAPSHOT_WIDTH_LIMITS;
  return Number.isFinite(width) ? Math.min(max, Math.max(min, Math.trunc(width))) : min;
}

/** The dialer's timeout for either request. */
export const PEER_SNAPSHOT_TIMEOUT_MS = 15_000;
/** The host's deadline for its capture: under the requester's 15 s, so its refusal still arrives. */
export const PEER_SNAPSHOT_DEADLINE_MS = 10_000;
/**
 * The most bytes the host keeps of its capture's output, and of its error
 * output. A 5,000-line capture of 200-column lines is about 1 MB; a capture
 * past this is refused, never saved cut.
 */
export const PEER_SNAPSHOT_CAPTURE_BYTES = 8 * 1024 * 1024;

const CAPTURE_BOUNDS: GitReadBounds = { deadlineMs: PEER_SNAPSHOT_DEADLINE_MS, maxBytes: PEER_SNAPSHOT_CAPTURE_BYTES };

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

/** Peer text written to a file: line breaks kept, a tab as three spaces, every other control and format character dropped. */
const cleanNote = (text: string): string => expandTabs(text).replace(/[^\P{Cc}\n]|\p{Cf}/gu, "");

/** The note request's four fields, checked before anything is read: a name in the host's grammar, a note left after cleaning. */
export function parseSnapshotNoteRequest(raw: Record<string, unknown>): RemoteSnapshotNoteRequest {
  const target = snapshotTarget(raw);
  const { name, note } = raw;
  if (typeof name !== "string" || !isSnapshotName(name)) throw new Error("Invalid snapshot name");
  const cleaned = typeof note === "string" ? cleanNote(note).trim() : "";
  if (!cleaned) throw new Error("Expected a note");
  return { ...target, name, note: cleaned };
}

/** What the host's snapshot answers with: its name, what state detection found, and its capture as the unwrapped body holds it. */
export interface HostSnapshot {
  name: string;
  state: string;
  reason: string;
  /** The capture, tabs expanded: the unwrapped body after its header. */
  capture: string;
}

/** What the dialer reads from a reply: the host's fields, cleaned. */
export type RemoteSnapshotReply = HostSnapshot;

/** What a host snapshot or note takes besides its agents and request. */
export interface RemoteSnapshotOptions {
  /** The connection's signal (`PeerOpContext.signal`): its abort, a disconnect, stops the work. */
  signal?: AbortSignal;
  /** The requester's pairing, re-read right before any file is written: null once it no longer holds. */
  readPeerName(): Promise<string | null>;
  /** watch.log. */
  log(line: string): void;
  /** The host dashboard's notice. */
  notice(message: string): void;
  /** The capture's bounds: {@link CAPTURE_BOUNDS} when unset. Tests shrink them. The default spawn is tmux-poller's. */
  bounds?: GitReadBounds;
  /** The files' writer: {@link PEER_SNAPSHOT_IO} when unset. */
  io?: SnapshotIO;
}

/**
 * A fresh capture of `session`: the local capture's tmux command, through a
 * {@link BoundedGit} runner under `bounds`, its output kept as tmux wrote it
 * and ANSI stripped, as `captureTmuxOutput` returns it. Null when tmux fails
 * or cannot be started, as locally. At the deadline, and when `signal` aborts
 * (the requester disconnected), the capture's whole process group is killed
 * and gone before it throws, with the deadline's text or the signal's reason.
 * Output past the bound is refused, never kept cut.
 */
function boundedCapture(session: string, bounds: GitReadBounds, signal: AbortSignal | undefined): Promise<string | null> {
  // runBoundedGitRead refuses a halted capture with the halt's own reason, once its group is gone.
  return runBoundedGitRead(bounds, tmuxSpawnCtx.runner, signal,
    () => new Error(`Agent capture took longer than ${bounds.deadlineMs / 1000} s`),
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

/** The requester's paired name right before a write; refused once the pairing no longer holds. */
async function pairedBeforeWrite(options: RemoteSnapshotOptions): Promise<string> {
  options.signal?.throwIfAborted();
  const peer = await options.readPeerName();
  if (peer === null) throw new Error("Machine is no longer paired");
  options.signal?.throwIfAborted();
  return peer;
}

/**
 * The host's `S` on agent `request.id` (SPEC §20.4 "Remote snapshots"): the
 * agent the `agents` reply lists, not a coordinator, with a `tmux_session`;
 * a fresh bounded capture of it; then, with the pairing re-checked, the local
 * snapshot code: state detection, the wrapped body at `request.width`, and
 * the four files under its debug-logs and this machine's snapshots folder.
 * An empty or failed capture writes nothing and is refused with the local
 * notice's text. A disconnect writes nothing and throws the signal's reason.
 */
export async function takeRemoteSnapshot(agents: readonly Agent[], request: RemoteSnapshotRequest, options: RemoteSnapshotOptions): Promise<HostSnapshot> {
  const agent = snapshotAgent(agents, request.repo, request.id);
  const session = agent.meta.tmux_session;
  if (!session) throw new Error(NO_TMUX_OUTPUT);
  const capture = await boundedCapture(session, options.bounds ?? CAPTURE_BOUNDS, options.signal);
  if (!capture) throw new Error(NO_TMUX_OUTPUT);
  const peer = await pairedBeforeWrite(options);
  const saved = await saveAgentSnapshot(agent, capture, request.width, options.io ?? PEER_SNAPSHOT_IO);
  const line = `${peer} saved snapshot ${saved.name} of ${agent.id} in ${agent.repoRegistryName}`;
  options.log(line);
  options.notice(line);
  return { name: saved.name, state: saved.state, reason: saved.reason, capture: expandTabs(capture) };
}

/**
 * The host's note on snapshot `request.name` of agent `request.id`: the
 * snapshot must be in that agent's own debug-logs (its unwrapped body a
 * regular file there), then, with the pairing re-checked, the note is
 * written next to both copies, as the local note is.
 */
export async function saveRemoteSnapshotNote(agents: readonly Agent[], request: RemoteSnapshotNoteRequest, options: RemoteSnapshotOptions): Promise<void> {
  const agent = snapshotAgent(agents, request.repo, request.id);
  // The name is the host's grammar, so it is one path component with no `/` or `..`.
  const body = await lstat(join(agentSnapshotDir(agent), `${request.name}-unwrapped.txt`)).catch(() => null);
  if (!body?.isFile()) throw new Error("Snapshot not found");
  const peer = await pairedBeforeWrite(options);
  await saveSnapshotNote(snapshotNotePaths(agent, request.name), request.note, options.io ?? PEER_SNAPSHOT_IO);
  const line = `${peer} saved a note on snapshot ${request.name} of ${agent.id} in ${agent.repoRegistryName}`;
  options.log(line);
  options.notice(line);
}

/** The remote agent a viewer's copy names: the paired machine's id (from this machine's pairing record), and the repo and agent the peer reports. */
export interface RemoteSnapshotSource {
  peerId: string;
  repo: string;
  id: string;
}

/** The longest repo and agent id parts of a copy's name, so the name stays under a file name's 255 bytes. */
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
 * from the reply's state, reason and capture. Named
 * `<prefix>-snapshot-<timestamp>-<state>-unwrapped.txt` and `-wrapped.txt`
 * from {@link remoteSnapshotPrefix}, the viewer's own timestamp and the
 * checked state: never from the reply's name.
 */
export async function saveRemoteSnapshotCopy(source: RemoteSnapshotSource, reply: RemoteSnapshotReply, paneWidth: number,
  io: SnapshotIO = PEER_SNAPSHOT_IO, now: () => Date = () => new Date()): Promise<SnapshotCopy> {
  const prefix = remoteSnapshotPrefix(source);
  const state = isAgentState(reply.state) ? reply.state : "unknown";
  const { unwrapped, wrapped } = snapshotTexts(reply.state, reply.reason, reply.capture, paneWidth);
  const name = snapshotName(snapshotTimestamp(now()), state);
  const dir = snapshotsDir();
  await io.makeDirectory(dir);
  await io.write(join(dir, `${prefix}-${name}-unwrapped.txt`), unwrapped);
  await io.write(join(dir, `${prefix}-${name}-wrapped.txt`), wrapped);
  return { name, state, notePaths: [join(dir, `${prefix}-${name}-note.txt`)] };
}
