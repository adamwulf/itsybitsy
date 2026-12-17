/**
 * Repo sync markers (SPEC.md §3.7): while a process pushes or pulls a repo's
 * main branch, it keeps an empty marker file in `<repo>/.itsybitsy/sync/`, so
 * `ib watch` can show `↑`, `↓` or `↕` after the repo's name whichever process
 * runs the push or pull: the dashboard itself (its merges, and its automatic
 * pulls for peers), or a terminal's `ib merge`, `ib push` or `ib pull`.
 *
 * The file name carries everything a reader needs, so a reader lists the
 * directory and opens no file: `<kind>-<pid>-<pidEpoch>-<seq>`. `pidEpoch` is
 * the writer's own process start (selfProcessStartEpochSeconds, 0 when it
 * cannot be read), so a marker left by a writer that died reads as gone even
 * once its PID is reused, unless the epoch is 0 (then the PID alone decides).
 * `seq` tells apart two runs of one kind in one process.
 */

import { mkdir, readdir, unlink, writeFile } from "fs/promises";
import { join } from "path";
import { isPidAliveSinceCtx, isPidAliveSinceUncached, selfProcessStartEpochSeconds } from "./agents";
import * as runtimeNames from "./runtime-names";

export type RepoSyncKind = "push" | "pull";

/** What a repo has in flight: at least one of the two is true. */
export interface RepoSyncState {
  push: boolean;
  pull: boolean;
}

const MARKER_NAME = /^(push|pull)-(\d+)-(\d+)-\d+$/;

let markerSeq = 0;

/**
 * Run `run` with a `kind` marker in `repoPath`'s sync directory, removed when
 * `run` settles. `repoPath` is the registered repo whose header shows the
 * marker, not necessarily where git runs. The marker is best-effort: when it
 * cannot be written (no `.itsybitsy/` in the repo, a sandbox that denies the
 * write), `run` still runs, unmarked. The sync directory is created here but
 * `.itsybitsy/` is not, so a marker never adds a runtime directory to a repo.
 */
export async function withRepoSync<T>(repoPath: string, kind: RepoSyncKind, run: () => Promise<T>): Promise<T> {
  const marker = await writeRepoSyncMarker(repoPath, kind);
  try {
    return await run();
  } finally {
    if (marker) await unlink(marker).catch(() => {});
  }
}

async function writeRepoSyncMarker(repoPath: string, kind: RepoSyncKind): Promise<string | null> {
  const dir = runtimeNames.repoSyncDir(repoPath);
  const path = join(dir, `${kind}-${process.pid}-${selfProcessStartEpochSeconds() ?? 0}-${++markerSeq}`);
  try {
    await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    await writeFile(path, "", { flag: "wx" });
    return path;
  } catch {
    return null;
  }
}

/**
 * The pushes and pulls running now in `repoPath`, or null when there are
 * none. A marker whose writer is gone (killed or crashed mid-push) is
 * removed, once a fresh read of the PID's start time confirms it.
 */
export async function readRepoSync(repoPath: string): Promise<RepoSyncState | null> {
  const dir = runtimeNames.repoSyncDir(repoPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const state: RepoSyncState = { push: false, pull: false };
  for (const name of names) {
    const match = MARKER_NAME.exec(name);
    if (!match) continue;
    const pid = Number(match[2]);
    const epoch = Number(match[3]) || undefined;
    if (!isPidAliveSinceCtx.fn(pid, epoch) && !isPidAliveSinceUncached(pid, epoch)) {
      await unlink(join(dir, name)).catch(() => {});
      continue;
    }
    state[match[1] as RepoSyncKind] = true;
  }
  return state.push || state.pull ? state : null;
}

/** The arrow `ib watch` shows after a repo's name: `↑` push, `↓` pull, `↕` both. */
export function repoSyncArrow({ push, pull }: RepoSyncState): "↑" | "↓" | "↕" {
  return push && pull ? "↕" : push ? "↑" : "↓";
}
