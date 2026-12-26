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
 * hold it for most of a second. Every folder a snapshot writes in, local or
 * remote, is walked one component at a time and refused when a component is
 * a symlink or not a directory ({@link openSnapshotFolder}). The local `S`
 * then writes its files as it always has ({@link LOCAL_SNAPSHOT_IO}); a
 * remote snapshot's files, on the host and the viewer, go through
 * {@link StagedFiles}.
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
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

/** The agent states by name, for the errors of `ib list --status`. Its help spells them out, and a test checks it against these. */
export const AGENT_STATE_NAMES: readonly string[] = Object.keys(AGENT_STATES);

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

/** How many UTF-16 units of a capture one step of {@link expandTabsPaced} expands. */
export const EXPAND_TABS_UNITS = 65_536;

/**
 * `expandTabs(capture)`, a slice of {@link EXPAND_TABS_UNITS} units at a time
 * under `pacer`, which gives the event loop back between slices and whose
 * check, after each yield, can stop it there. `expandTabs` turns each tab
 * into three spaces wherever it is, and a tab is one UTF-16 unit, so cutting
 * the capture anywhere, a long line included, gives the same text.
 */
export async function expandTabsPaced(capture: string, pacer: Pacer): Promise<string> {
  if (!capture.includes("\t")) return capture;
  const parts: string[] = [];
  for (let start = 0; start < capture.length; start += EXPAND_TABS_UNITS) {
    const slice = capture.slice(start, start + EXPAND_TABS_UNITS);
    parts.push(expandTabs(slice));
    await pacer.spent(slice.length);
  }
  return parts.join("");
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
  // input), the wrapped body the on-screen wrapping (display debugging). The
  // expansion is paced a slice at a time, with the same result.
  const expanded = await expandTabsPaced(capture, pacer);
  const { unwrapped, wrapped } = await snapshotTextsPaced(result.state, result.reason, expanded, paneWidth, pacer);
  return { state: result.state, reason: result.reason, capture: expanded, unwrapped, wrapped };
}

/**
 * A folder a snapshot writes into (SPEC §20.4 "Remote snapshots", Folders):
 * `root`, trusted as the system resolves it, and `parts`, the components
 * below it, each of which must be a plain directory, never a symlink
 * ({@link openSnapshotFolder}).
 */
export interface SnapshotFolder {
  readonly root: string;
  readonly parts: readonly string[];
}

/** A file a snapshot writes: its folder, and its name there. */
export interface SnapshotFile {
  readonly folder: SnapshotFolder;
  readonly name: string;
}

export const snapshotFolderPath = (folder: SnapshotFolder): string => join(folder.root, ...folder.parts);
export const snapshotFilePath = (file: SnapshotFile): string => join(snapshotFolderPath(file.folder), file.name);

/**
 * The agent's `debug-logs` folder, where its snapshots go. Its walk starts at
 * the agent's own directory: that directory and `debug-logs` are checked, and
 * `agents` (or `archive`) above them is trusted.
 */
export function agentSnapshotFolder(agent: Pick<SnapshotAgent, "id" | "repoPath" | "archived">): SnapshotFolder {
  return { root: join(runtimeNames.runtimeDir(agent.repoPath), agent.archived ? "archive" : "agents"), parts: [agent.id, "debug-logs"] };
}

/** The agent's `debug-logs` folder's path. */
export function agentSnapshotDir(agent: Pick<SnapshotAgent, "id" | "repoPath" | "archived">): string {
  return snapshotFolderPath(agentSnapshotFolder(agent));
}

/**
 * `~/.itsybitsy/snapshots`, where every snapshot's second copy goes. Its walk
 * starts below `~/.itsybitsy`, which is trusted as the user's own: it holds
 * the pairing itself (peers.json, the secret key), and a dotfiles manager may
 * make it a symlink. `snapshots` is checked.
 */
export function snapshotsFolder(): SnapshotFolder {
  return { root: dirname(defaultUserConfigPath()), parts: ["snapshots"] };
}

/** `~/.itsybitsy/snapshots`'s path. */
export function snapshotsDir(): string {
  return snapshotFolderPath(snapshotsFolder());
}

/** The refusal of a snapshot folder with a component that is a symlink or not a directory. It names no path. */
export const NOT_A_PLAIN_DIRECTORY = "Snapshot directory is not a plain directory";

/** A checked component of a snapshot folder: its path and the identity `lstat` gave it. */
interface FolderEntry {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

const errorCode = (err: unknown): unknown => (err as NodeJS.ErrnoException | null)?.code;

/** `name` as one path component: no `/`, not `.`, `..` or empty. A folder's part and a file's name are built here, never by a peer. */
function component(name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/")) throw new Error(`Invalid snapshot path component ${JSON.stringify(name)}`);
  return name;
}

/** The entry at `path`, not followed: null when there is none. */
async function entryAt(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw writeFailure("create", path, err);
  }
}

/**
 * Make `folder` where it is missing and check it, before anything is written
 * in it (SPEC §20.4 "Remote snapshots", Folders): its root as `mkdir -p` makes
 * it, then each part below, one component at a time, made with one `mkdir`
 * (never recursive) when missing and checked with `lstat` once it is there.
 * A part that is a symlink, or anything but a directory, refuses the folder
 * ({@link NOT_A_PLAIN_DIRECTORY}) before anything is made inside it. It starts
 * no process. Returns each part's identity, for {@link recheckSnapshotFolder}.
 */
export async function openSnapshotFolder(folder: SnapshotFolder): Promise<readonly FolderEntry[]> {
  await mkdir(folder.root, { recursive: true }).catch((err: unknown) => { throw writeFailure("create", folder.root, err); });
  const entries: FolderEntry[] = [];
  let path = folder.root;
  for (const part of folder.parts) {
    path = join(path, component(part));
    let entry = await entryAt(path);
    if (entry === null) {
      const made = path;
      await mkdir(made).catch((err: unknown) => { if (errorCode(err) !== "EEXIST") throw writeFailure("create", made, err); });
      entry = await entryAt(path);
    }
    // lstat does not follow a symlink, so one is never a directory here.
    if (!entry?.isDirectory()) throw new Error(NOT_A_PLAIN_DIRECTORY);
    entries.push({ path, dev: entry.dev, ino: entry.ino });
  }
  return entries;
}

/**
 * The same rule again, making nothing: each part is still a plain directory,
 * and the same one (device and inode) that {@link openSnapshotFolder} checked.
 * A part swapped since, for a symlink or for another directory, refuses it.
 */
export async function recheckSnapshotFolder(entries: readonly FolderEntry[]): Promise<void> {
  for (const { path, dev, ino } of entries) {
    const entry = await lstat(path, { bigint: true }).catch(() => null);
    if (!entry?.isDirectory() || entry.dev !== dev || entry.ino !== ino) throw new Error(NOT_A_PLAIN_DIRECTORY);
  }
}

/** How a snapshot makes its folders and writes its files. */
export interface SnapshotIO {
  /** Make `folder` and check it ({@link openSnapshotFolder}), before any file in it is written. */
  makeDirectory(folder: SnapshotFolder): Promise<unknown>;
  write(file: SnapshotFile, text: string): Promise<unknown>;
}

/**
 * The local `S`'s: each folder made and checked by the same walk as a
 * remote snapshot's, then `Bun.write`, as it has always written its files.
 */
export const LOCAL_SNAPSHOT_IO: SnapshotIO = {
  makeDirectory: folder => openSnapshotFolder(folder),
  write: (file, text) => Bun.write(snapshotFilePath(file), text),
};

/** A failed write as a peer sees it: the file's name and the error's code, never this machine's path, which Node's message carries. */
function writeFailure(what: string, path: string, err: unknown): Error {
  const code = errorCode(err);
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
 * {@link makeDirectory} walks each folder ({@link openSnapshotFolder}) and
 * keeps the identity of each part it checked; `write` stages a file only in
 * a folder it walked, with that folder checked again
 * ({@link recheckSnapshotFolder}) right before. It creates each file at a
 * staging name next to it ({@link stagingPath}) with
 * `O_CREAT | O_EXCL | O_NOFOLLOW`, so a FIFO, a symlink or anything else at a
 * file's path is never opened or followed. {@link publish} then checks every
 * folder once more and renames each file into place, which replaces whatever
 * entry is at that path without opening it, and {@link discard} removes every
 * staging file not yet published. A failure names the file and the error
 * code, never this machine's path, which Node's message carries.
 */
export class StagedFiles implements SnapshotIO {
  /** Each folder walked, by its path: the identities of its parts. */
  private readonly folders = new Map<string, readonly FolderEntry[]>();
  private staged: { staging: string; path: string; folder: readonly FolderEntry[] }[] = [];

  constructor(private readonly options: StagedFilesOptions = {}) {}

  async makeDirectory(folder: SnapshotFolder): Promise<void> {
    this.options.check?.();
    this.folders.set(snapshotFolderPath(folder), await openSnapshotFolder(folder));
    this.options.check?.();
  }

  async write(file: SnapshotFile, text: string): Promise<void> {
    this.options.check?.();
    const dir = snapshotFolderPath(file.folder);
    const folder = this.folders.get(dir);
    if (folder === undefined) throw new Error(`Snapshot folder ${basename(dir)} was not checked before a write`);
    await recheckSnapshotFolder(folder);
    const path = join(dir, component(file.name));
    const staging = stagingPath(path);
    const handle = await open(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666)
      .catch((err: unknown) => { throw writeFailure("write", path, err); });
    this.staged.push({ staging, path, folder });
    try {
      await handle.writeFile(text).catch((err: unknown) => { throw writeFailure("write", path, err); });
    } finally { await handle.close(); }
    await this.options.afterWrite?.();
    this.options.check?.();
  }

  /**
   * Rename every staged file into place. A directory at a file's path, which
   * a rename cannot replace, refuses them all before any is renamed. Then
   * `commit` runs, the last check (a host's pairing and stop), and right
   * after it every folder is checked again ({@link recheckSnapshotFolder}): a
   * part swapped since its walk refuses them all, still before any rename.
   * Once both pass, the renames are the commit point, so nothing stops them.
   */
  async publish(commit?: () => Promise<unknown>): Promise<void> {
    this.options.check?.();
    for (const { path } of this.staged) {
      const entry = await lstat(path).catch(() => null);
      if (entry?.isDirectory()) throw writeFailure("write", path, { code: "EISDIR" });
    }
    this.options.check?.();
    await commit?.();
    for (const folder of new Set(this.staged.map(({ folder }) => folder))) await recheckSnapshotFolder(folder);
    while (this.staged.length > 0) {
      const { staging, path } = this.staged[0]!;
      await rename(staging, path).catch((err: unknown) => { throw writeFailure("write", path, err); });
      this.staged.shift();
    }
  }

  /**
   * Remove every staging file not yet published, at its path: what a stop or
   * a failure leaves. A folder moved away since takes its staging files with
   * it, out of reach of their paths.
   */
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
export function snapshotNoteFiles(agent: Pick<SnapshotAgent, "id" | "repoPath" | "archived">, name: string): SnapshotFile[] {
  return [{ folder: agentSnapshotFolder(agent), name: `${name}-note.txt` }, { folder: snapshotsFolder(), name: `${agent.id}-${name}-note.txt` }];
}

/** A written snapshot: its name, what state detection found, its two bodies, and where its note goes. */
export interface SavedSnapshot {
  name: string;
  state: AgentState;
  reason: string;
  unwrapped: string;
  wrapped: string;
  notes: SnapshotFile[];
}

/**
 * Save the snapshot of `agent` whose raw capture is `capture` (tmux -J, ANSI
 * stripped, not empty), its wrapped body at `paneWidth`: both bodies under
 * its debug-logs and under the snapshots folder. The local `S`: its
 * processing paced by a {@link Pacer} that nothing stops, its folders checked
 * and its files written with {@link LOCAL_SNAPSHOT_IO}.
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
  const debug = agentSnapshotFolder(agent);
  const mirror = snapshotsFolder();
  const mirrorName = `${agent.id}-${name}`;
  // Both folders are checked before either is written in.
  await io.makeDirectory(debug);
  await io.makeDirectory(mirror);
  await io.write({ folder: debug, name: `${name}-unwrapped.txt` }, unwrapped);
  await io.write({ folder: debug, name: `${name}-wrapped.txt` }, wrapped);
  await io.write({ folder: mirror, name: `${mirrorName}-unwrapped.txt` }, unwrapped);
  await io.write({ folder: mirror, name: `${mirrorName}-wrapped.txt` }, wrapped);
  return { name, state, reason, unwrapped, wrapped, notes: snapshotNoteFiles(agent, name) };
}

/** Write `note` (trimmed, not empty) to each of `files`, in order, as `<note>\n`, once every folder is checked. */
export async function saveSnapshotNote(files: readonly SnapshotFile[], note: string, io: SnapshotIO = LOCAL_SNAPSHOT_IO): Promise<void> {
  for (const file of files) await io.makeDirectory(file.folder);
  for (const file of files) await io.write(file, `${note}\n`);
}
