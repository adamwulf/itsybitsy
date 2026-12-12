/**
 * Turn state of the system coordinator, written by its hooks.
 *
 * The system coordinator has no agent directory and no meta.json, so its
 * hooks record the turn state in one small file in the coordinator home.
 * Every backend writes it the same way: Claude's `Stop` and `UserPromptSubmit`
 * hooks, and the Codex hooks that also serve LM Studio. A Stop is `waiting`:
 * unlike a regular agent, the system coordinator needs no `WAITING` marker,
 * because it is never asked to finish. A submitted prompt is `running`.
 *
 * The watcher reads the file only to refine a pane that already looks alive.
 * `stopped`, `compacting` and `rate_limited` still come from the pane (SPEC
 * §12.1.6).
 *
 * This module stays light on imports because every hook process loads it.
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { systemCoordinatorHome } from "./hooks/shared";

export type SystemTurnState = "running" | "waiting";

export const SYSTEM_COORDINATOR_STATE_FILE_NAME = "system-coordinator-state.json";

export function systemCoordinatorStatePath(home = systemCoordinatorHome()): string {
  return join(home, SYSTEM_COORDINATOR_STATE_FILE_NAME);
}

/** Record the turn state. Best effort: a hook must never fail over this. */
export function writeSystemTurnState(state: SystemTurnState, home = systemCoordinatorHome()): void {
  const path = systemCoordinatorStatePath(home);
  const temp = `${path}.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(temp, JSON.stringify({ state, at: Date.now() }) + "\n");
    renameSync(temp, path);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* ignore */ }
  }
}

/** Read the last hook record. The timestamp also distinguishes consecutive submissions. */
export function readSystemTurnRecord(home = systemCoordinatorHome()): { state: SystemTurnState; at: number | null } | null {
  try {
    const parsed = JSON.parse(readFileSync(systemCoordinatorStatePath(home), "utf-8"));
    if (parsed?.state !== "waiting" && parsed?.state !== "running") return null;
    return { state: parsed.state, at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : null };
  } catch {
    return null;
  }
}

export function readSystemTurnState(home = systemCoordinatorHome()): SystemTurnState | null {
  return readSystemTurnRecord(home)?.state ?? null;
}

/** Forget the recorded turn: a new or ended session must not inherit it. */
export function clearSystemTurnState(home = systemCoordinatorHome()): void {
  try { rmSync(systemCoordinatorStatePath(home), { force: true }); } catch { /* ignore */ }
}

/**
 * The state `ib watch` shows. Only a pane that already classifies as
 * `running` can become `waiting`, and only when the last hook to fire was a
 * Stop. Background tasks keep a stopped turn `running`, as for regular
 * agents. `paneOutput` is null when no capture is available.
 */
export function overlaySystemTurnState<S extends string>(
  paneState: S,
  turn: SystemTurnState | null,
  hasBackgroundTasks: boolean,
): S | "waiting" {
  if (paneState !== "running" || turn !== "waiting" || hasBackgroundTasks) return paneState;
  return "waiting";
}
