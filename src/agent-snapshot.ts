/**
 * The `S` debug snapshot of an agent's pane, the one body that a local `S`
 * and a paired machine's `S` on this machine's agent both run (plan Phase 10,
 * SPEC §20.4 "Remote snapshots"): state detection on a capture, the two
 * bodies, their names, the four files and the note.
 *
 * A snapshot is written twice: under the agent's `debug-logs` as
 * `snapshot-<timestamp>-<state>-unwrapped.txt` and `-wrapped.txt`, and under
 * `~/.itsybitsy/snapshots` as `<id>-snapshot-…`. The unwrapped body is the
 * logical capture (tmux -J, ANSI stripped, tabs expanded) under a State and
 * Reason header; the wrapped one is the same capture word-wrapped to the pane
 * width the viewer sees. A note goes next to each as `<name>-note.txt`.
 *
 * The caller captures the pane: locally `captureTmuxOutput`, on a host the
 * same tmux command through a bounded runner (src/peers/remote-snapshot.ts).
 *
 * The processing ({@link snapshotBodies}) shares the event loop through a
 * {@link Pacer} (src/cooperative.ts): an 8 MiB capture's wrap would otherwise
 * hold it for most of a second. The local `S` writes its files as it always
 * has ({@link LOCAL_SNAPSHOT_IO}); a remote snapshot's files, on the host and
 * the viewer, go through {@link StagedFiles}.
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { metadataCliOrClaude, type AgentCli } from "./agent-cli";
import type { Agent } from "./agents";
import { defaultUserConfigPath } from "./config";
import { Pacer, ROW_UNITS } from "./cooperative";
import { parseStateForCli, type AgentState } from "./parse-state";
import * as runtimeNames from "./runtime-names";
import { expandTabs } from "./tmux-poller";
import { wordWrapLines, wordWrapLinesSteps } from "./tui/wrap";

/** What `S` shows when the capture is empty or fails, locally and from a host. */
export const NO_TMUX_OUTPUT = "No tmux output captured";

/** The agent fields a snapshot reads. */
export type SnapshotAgent = Pick<Agent, "id" | "repoPath" | "archived"> & { meta: Pick<Agent["meta"], "model"> };

/**
 * Every agent state, as the closed set a snapshot's name ends with. A record
 * over `AgentState`, so a state added there must be added here.
 */
const AGENT_STATES: Readonly<Record<AgentState, true>> = {
  creating: true, running: true, waiting: true, complete: true, compacting: true, rate_limited: true,
  api_error: true, api_terms: true, api_safeguard: true, stopped: true, merging: true, restarting: true,
  op_stuck: true, unknown: true,
};

/** Whether `value` is one of the agent states, by own key, so `constructor` is none. */
export function isAgentState(value: string): value is AgentState {
  return Object.hasOwn(AGENT_STATES, value);
}

/** A snapshot's timestamp: `now` in ISO form with `:` and `.` as `-` (`2026-11-27T10-11-12-345Z`). */
export function snapshotTimestamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/** A snapshot's name: `snapshot-<timestamp>-<state>`, the shared prefix of its files. */
export function snapshotName(timestamp: string, state: string): string {
  return `snapshot-${timestamp}-${state}`;
}

const SNAPSHOT_NAME = /^snapshot-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-([a-z_]+)$/;

/**
 * Whether `name` is a name {@link snapshotName} gives with
 * {@link snapshotTimestamp} and an agent state, and nothing else: no `/`, no
 * `..`, no other character.
 */
export function isSnapshotName(name: string): boolean {
  const match = SNAPSHOT_NAME.exec(name);
  return match !== null && isAgentState(match[1]!);
}

/** What the unwrapped body holds before its capture: the State and Reason lines and a blank line. */
export function snapshotHead(state: string, reason: string): string {
  return `State: ${state}\nReason: ${reason}\n\n`;
}

/** The two bodies of a snapshot whose capture is `capture` (tabs already expanded), wrapped at `paneWidth`. */
export function snapshotTexts(state: string, reason: string, capture: string, paneWidth: number): { unwrapped: string; wrapped: string } {
  return snapshotTextsFrom(state, reason, capture, paneWidth, wordWrapLines(capture, paneWidth).join("\n"));
}

function snapshotTextsFrom(state: string, reason: string, capture: string, paneWidth: number, rows: string): { unwrapped: string; wrapped: string } {
  const header = `State: ${state}\nReason: ${reason}\n`;
  return {
    unwrapped: `${snapshotHead(state, reason)}${capture}`,
    wrapped: `${header}Pane width: ${paneWidth}\n\n${rows}`,
  };
}

/** How many wrapped rows are joined at a time: joining all 540,000 rows of an 8 MiB capture at width 17 is one 35 ms pass. */
const JOIN_ROWS = 32_768;

/** {@link snapshotTexts}, its wrap and the join of its rows paced by `pacer`: the same two bodies. */
export async function snapshotTextsPaced(state: string, reason: string, capture: string, paneWidth: number,
  pacer: Pacer): Promise<{ unwrapped: string; wrapped: string }> {
  const rows = await pacer.run(wordWrapLinesSteps(capture, paneWidth, pacer.meter));
  // rows.join("\n") as joins of runs of rows, joined the same way.
  const runs: string[] = [];
  for (let start = 0; start < rows.length; start += JOIN_ROWS) {
    const run = rows.slice(start, start + JOIN_ROWS);
    runs.push(run.join("\n"));
    await pacer.spent(run.length * ROW_UNITS);
  }
  return snapshotTextsFrom(state, reason, capture, paneWidth, runs.join("\n"));
}

/** What a snapshot's processing makes of a capture: what state detection found, the capture with tabs expanded, and both bodies. */
export interface SnapshotBodies {
  state: AgentState;
  reason: string;
  /** The capture, tabs expanded: the unwrapped body after its header. */
  capture: string;
  unwrapped: string;
  wrapped: string;
}

/**
 * The local snapshot code's processing of `capture` (tmux -J, ANSI stripped,
 * not empty) for an agent of `cli`: state detection, then both bodies, the
 * wrapped one at `paneWidth`. `pacer` gives the event loop back between its
 * steps, and its check, after each yield, can stop it there.
 */
export async function snapshotBodies(capture: string, cli: AgentCli, paneWidth: number, pacer: Pacer): Promise<SnapshotBodies> {
  // State detection runs on the raw capture (NOT tab-expanded) so it matches
  // the live detectAgentStates path exactly: captureTmuxOutput feeds both.
  // It is one pass: at most about 30 ms at the 8 MiB bound.
  const result = parseStateForCli(capture, cli);
  await pacer.spent(capture.length);
  // The live display poller tab-expands its output (TmuxPoller.onOutput), but
  // captureTmuxOutput does not. Expand tabs here so both saved bodies match
  // what the pane actually renders: otherwise a capture containing literal
  // tabs (e.g. codex editing a .pbxproj) would wrap differently on disk than
  // on screen. The unwrapped body keeps the logical lines (display-parity
  // input), the wrapped body the on-screen wrapping (display debugging).
  const expanded = expandTabs(capture);
  await pacer.spent(capture.length);
  const { unwrapped, wrapped } = await snapshotTextsPaced(result.state, result.reason, expanded, paneWidth, pacer);
  return { state: result.state, reason: result.reason, capture: expanded, unwrapped, wrapped };
}

/** The agent's `debug-logs` folder, where its snapshots go. */
export function agentSnapshotDir(agent: Pick<SnapshotAgent, "id" | "repoPath" | "archived">): string {
  return join(runtimeNames.runtimeDir(agent.repoPath), agent.archived ? "archive" : "agents", agent.id, "debug-logs");
}

/** `~/.itsybitsy/snapshots`, where every snapshot's second copy goes. */
export function snapshotsDir(): string {
  return join(dirname(defaultUserConfigPath()), "snapshots");
}

/** How a snapshot makes its folders and writes its files. */
export interface SnapshotIO {
  makeDirectory(dir: string): Promise<unknown>;
  write(path: string, text: string): Promise<unknown>;
}

/** The local `S`'s: `mkdir -p` and `Bun.write`, as it has always written. */
export const LOCAL_SNAPSHOT_IO: SnapshotIO = {
  makeDirectory: dir => Bun.$`mkdir -p ${dir}`.quiet(),
  write: (path, text) => Bun.write(path, text),
};

/** A failed write as a peer sees it: the file's name and the error's code, never this machine's path, which Node's message carries. */
function writeFailure(what: string, path: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return new Error(`Could not ${what} ${basename(path)}: ${typeof code === "string" ? code : err instanceof Error ? err.message : String(err)}`);
}

/** The suffix of a staging file's name, which no snapshot, copy or note file name ends with (theirs end `.txt`). */
const STAGING_SUFFIX = ".staging";

/**
 * Where {@link StagedFiles} writes `path` first: `.<file name>.<12 hex>.staging`
 * in the same folder. It begins with `.` and ends with `.staging`, so it is
 * never a snapshot's name (`isSnapshotName`), a copy's or a note's.
 */
function stagingPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}${STAGING_SUFFIX}`);
}

/** What a {@link StagedFiles} takes. */
export interface StagedFilesOptions {
  /** Runs before and after each folder, file and publish step: throws to stop the writing there (a deadline, a disconnect). */
  check?(): void;
  /** Test seam: runs after each file is written to its staging name; a returned promise holds the writing there. */
  afterWrite?(): void | Promise<void>;
}

/**
 * A remote snapshot's writer (SPEC §20.4 "Remote snapshots"), on the host and
 * for the viewer's copy: it starts no process (the host's request path runs
 * none outside a bounded runner) and never opens a file that exists.
 * `write` creates each file at a staging name next to it
 * ({@link stagingPath}) with `O_CREAT | O_EXCL | O_NOFOLLOW`, so a FIFO, a
 * symlink or anything else at a file's path is never opened or followed.
 * {@link publish} then renames each into place, which replaces whatever entry
 * is at that path without opening it, and {@link discard} removes every staging
 * file not yet published. A failure names the file and the error code, never
 * this machine's path, which Node's message carries.
 */
export class StagedFiles implements SnapshotIO {
  private staged: { staging: string; path: string }[] = [];

  constructor(private readonly options: StagedFilesOptions = {}) {}

  async makeDirectory(dir: string): Promise<void> {
    this.options.check?.();
    await mkdir(dir, { recursive: true }).catch((err: unknown) => { throw writeFailure("create", dir, err); });
    this.options.check?.();
  }

  async write(path: string, text: string): Promise<void> {
    this.options.check?.();
    const staging = stagingPath(path);
    const handle = await open(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666)
      .catch((err: unknown) => { throw writeFailure("write", path, err); });
    this.staged.push({ staging, path });
    try {
      await handle.writeFile(text).catch((err: unknown) => { throw writeFailure("write", path, err); });
    } finally { await handle.close(); }
    await this.options.afterWrite?.();
    this.options.check?.();
  }

  /**
   * Rename every staged file into place. A directory at a file's path, which
   * a rename cannot replace, refuses them all before any is renamed. Then
   * `commit` runs, the last check (a host's pairing and stop): once it
   * passes, the renames are the commit point, so nothing stops them.
   */
  async publish(commit?: () => Promise<unknown>): Promise<void> {
    this.options.check?.();
    for (const { path } of this.staged) {
      const entry = await lstat(path).catch(() => null);
      if (entry?.isDirectory()) throw writeFailure("write", path, { code: "EISDIR" });
    }
    this.options.check?.();
    await commit?.();
    while (this.staged.length > 0) {
      const { staging, path } = this.staged[0]!;
      await rename(staging, path).catch((err: unknown) => { throw writeFailure("write", path, err); });
      this.staged.shift();
    }
  }

  /** Remove every staging file not yet published: what a stop or a failure leaves. */
  async discard(): Promise<void> {
    const staged = this.staged;
    this.staged = [];
    await Promise.all(staged.map(({ staging }) => unlink(staging).catch(() => {})));
  }
}

/**
 * Write through a fresh {@link StagedFiles}, then publish: `write` stages the
 * files, `commit` is publish's last check. Any failure or stop removes every
 * staging file and is thrown.
 */
export async function writeStaged<T>(write: (files: StagedFiles) => Promise<T>, options: StagedFilesOptions = {},
  commit?: () => Promise<unknown>): Promise<T> {
  const files = new StagedFiles(options);
  try {
    const result = await write(files);
    await files.publish(commit);
    return result;
  } catch (err) {
    await files.discard();
    throw err;
  }
}

/** The note's two files for snapshot `name` of `agent`: next to its debug-logs copy and its snapshots copy. */
export function snapshotNotePaths(agent: Pick<SnapshotAgent, "id" | "repoPath" | "archived">, name: string): string[] {
  return [`${agentSnapshotDir(agent)}/${name}-note.txt`, join(snapshotsDir(), `${agent.id}-${name}-note.txt`)];
}

/** A written snapshot: its name, what state detection found, its two bodies, and where its note goes. */
export interface SavedSnapshot {
  name: string;
  state: AgentState;
  reason: string;
  unwrapped: string;
  wrapped: string;
  notePaths: string[];
}

/**
 * Save the snapshot of `agent` whose raw capture is `capture` (tmux -J, ANSI
 * stripped, not empty), its wrapped body at `paneWidth`: both bodies under
 * its debug-logs and under the snapshots folder. The local `S`: its
 * processing paced by a {@link Pacer} that nothing stops, its files written
 * with {@link LOCAL_SNAPSHOT_IO}.
 */
export async function saveAgentSnapshot(agent: SnapshotAgent, capture: string, paneWidth: number,
  io: SnapshotIO = LOCAL_SNAPSHOT_IO, now: () => Date = () => new Date()): Promise<SavedSnapshot> {
  const bodies = await snapshotBodies(capture, metadataCliOrClaude(agent.meta.model), paneWidth, new Pacer());
  return writeAgentSnapshot(agent, bodies, io, now);
}

/**
 * The four files of a snapshot of `agent` with `bodies`, named
 * `snapshot-<timestamp>-<state>` from `now` and the state found: both bodies
 * under its debug-logs, then under the snapshots folder, through `io`.
 */
export async function writeAgentSnapshot(agent: SnapshotAgent, bodies: SnapshotBodies, io: SnapshotIO,
  now: () => Date = () => new Date()): Promise<SavedSnapshot> {
  const { state, reason, unwrapped, wrapped } = bodies;
  const name = snapshotName(snapshotTimestamp(now()), state);
  const debugDir = agentSnapshotDir(agent);
  const mirrorDir = snapshotsDir();
  const mirror = `${agent.id}-${name}`;
  await io.makeDirectory(debugDir);
  await io.makeDirectory(mirrorDir);
  await io.write(`${debugDir}/${name}-unwrapped.txt`, unwrapped);
  await io.write(`${debugDir}/${name}-wrapped.txt`, wrapped);
  await io.write(join(mirrorDir, `${mirror}-unwrapped.txt`), unwrapped);
  await io.write(join(mirrorDir, `${mirror}-wrapped.txt`), wrapped);
  return { name, state, reason, unwrapped, wrapped, notePaths: snapshotNotePaths(agent, name) };
}

/** Write `note` (trimmed, not empty) to each of `paths`, in order, as `<note>\n`. */
export async function saveSnapshotNote(paths: readonly string[], note: string, io: SnapshotIO = LOCAL_SNAPSHOT_IO): Promise<void> {
  for (const path of paths) await io.write(path, `${note}\n`);
}
