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
 */

import { open, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { metadataCliOrClaude } from "./agent-cli";
import type { Agent } from "./agents";
import { defaultUserConfigPath } from "./config";
import { parseStateForCli, type AgentState } from "./parse-state";
import * as runtimeNames from "./runtime-names";
import { expandTabs } from "./tmux-poller";
import { wordWrapLines } from "./tui/wrap";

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
  const header = `State: ${state}\nReason: ${reason}\n`;
  return {
    unwrapped: `${snapshotHead(state, reason)}${capture}`,
    wrapped: `${header}Pane width: ${paneWidth}\n\n${wordWrapLines(capture, paneWidth).join("\n")}`,
  };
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

/**
 * A peer request's: no process (the host's request path runs none outside a
 * bounded runner), and no symlink followed, so a link planted at a file's
 * path, such as a note's, fails the write (ELOOP) instead of writing where it
 * points. A failure names the file and the error code, not the path.
 */
export const PEER_SNAPSHOT_IO: SnapshotIO = {
  makeDirectory: dir => mkdir(dir, { recursive: true }).catch((err: unknown) => { throw writeFailure("create", dir, err); }),
  write: async (path, text) => {
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o666)
      .catch((err: unknown) => { throw writeFailure("write", path, err); });
    try {
      await handle.writeFile(text).catch((err: unknown) => { throw writeFailure("write", path, err); });
    } finally { await handle.close(); }
  },
};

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
 * its debug-logs and under the snapshots folder.
 */
export async function saveAgentSnapshot(agent: SnapshotAgent, capture: string, paneWidth: number,
  io: SnapshotIO = LOCAL_SNAPSHOT_IO, now: () => Date = () => new Date()): Promise<SavedSnapshot> {
  // State detection runs on the raw capture (NOT tab-expanded) so it matches
  // the live detectAgentStates path exactly: captureTmuxOutput feeds both.
  const result = parseStateForCli(capture, metadataCliOrClaude(agent.meta.model));
  // The live display poller tab-expands its output (TmuxPoller.onOutput), but
  // captureTmuxOutput does not. Expand tabs here so both saved bodies match
  // what the pane actually renders: otherwise a capture containing literal
  // tabs (e.g. codex editing a .pbxproj) would wrap differently on disk than
  // on screen. The unwrapped body keeps the logical lines (display-parity
  // input), the wrapped body the on-screen wrapping (display debugging).
  const { unwrapped, wrapped } = snapshotTexts(result.state, result.reason, expandTabs(capture), paneWidth);
  const name = snapshotName(snapshotTimestamp(now()), result.state);
  const debugDir = agentSnapshotDir(agent);
  const mirrorDir = snapshotsDir();
  const mirror = `${agent.id}-${name}`;
  await io.makeDirectory(debugDir);
  await io.makeDirectory(mirrorDir);
  await io.write(`${debugDir}/${name}-unwrapped.txt`, unwrapped);
  await io.write(`${debugDir}/${name}-wrapped.txt`, wrapped);
  await io.write(join(mirrorDir, `${mirror}-unwrapped.txt`), unwrapped);
  await io.write(join(mirrorDir, `${mirror}-wrapped.txt`), wrapped);
  return { name, state: result.state, reason: result.reason, unwrapped, wrapped, notePaths: snapshotNotePaths(agent, name) };
}

/** Write `note` (trimmed, not empty) to each of `paths`, in order, as `<note>\n`. */
export async function saveSnapshotNote(paths: readonly string[], note: string, io: SnapshotIO = LOCAL_SNAPSHOT_IO): Promise<void> {
  for (const path of paths) await io.write(path, `${note}\n`);
}
