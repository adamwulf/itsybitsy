/**
 * Layout persistence — saves and restores panel width/height offsets
 * across ib watch sessions via ~/.itsybitsy/layout.json.
 */

import { join, dirname } from "path";
import { tmpdir } from "os";
import { userHome } from "../home";
import { mkdir, rename } from "fs/promises";
import { InjectionContext } from "../types";
import { MIN_SIDEBAR, MAX_SIDEBAR } from "./sidebar";
import { isFullyQualifiedAgentId } from "./row-keys";

export { MIN_SIDEBAR, MAX_SIDEBAR };

export interface LayoutState {
  sidebarWidth: number;
  splitPaneLeftWidth: number;
  heightOffsets: {
    tree: number;
    info: number;
    /** @deprecated The sidebar has no coordinator section (the coordinator is a tree row). Preserved for backward compatibility with existing layout.json files. */
    coordinator: number;
  };
  /**
   * Height offset for the per-repo coordinator split in REPO mode. REPO mode
   * renders at full main width (`mainWidth`), with the repo info on top and
   * the coordinator tmux on the bottom — this offset shifts the boundary
   * between those two sections.
   */
  repoCoordinatorHeightOffset?: number;
  /**
   * Repo paths the user has pinned via '.' in the dashboard tree. Persisted so
   * pins survive an `ib watch` restart. Optional — old layout.json files won't
   * have it, and a malformed value is dropped without discarding the rest of
   * the layout (see loadLayout).
   */
  pinnedRepoPaths?: string[];
  /** Lowercased registry names of remote-only repo headers pinned on this machine. */
  pinnedRemoteRepoNames?: string[];
  /**
   * Fully qualified ids (`<machine>/<repo>/<agent>`, SPEC §17.1) of the agents
   * the user has favorited via '.' in the dashboard tree, plus agents made
   * with the new-agent form from the Favorites tab (the ★ and the Favorites
   * sidebar tab). Persisted so favorites survive an `ib watch` restart.
   * Optional; loadLayout keeps only the entries that are fully qualified ids,
   * so an old bare id is dropped (favorite it again). Ids of agents that no
   * longer exist are kept as-is (no pruning).
   */
  favoriteAgentIds?: string[];
}

// Under `bun test` (which sets NODE_ENV=test), the default path must NOT be
// the real ~/.itsybitsy/layout.json: dashboard tests drive handleInput(),
// which calls persistLayout(), and those debounced saves were silently
// overwriting the user's real layout preferences on every test run — in this
// repo and in every agent worktree. Route test-run saves to a per-process
// temp file instead. Tests that care about the path still override it via
// setLayoutPath().
const LAYOUT_PATH = process.env.NODE_ENV === "test"
  ? join(tmpdir(), `itsybitsy-layout-test-${process.pid}.json`)
  : join(userHome(), ".itsybitsy", "layout.json");

/** Overridable path for testing */
let layoutPath = LAYOUT_PATH;

export function setLayoutPath(path: string) {
  layoutPath = path;
}

export function resetLayoutPath() {
  layoutPath = LAYOUT_PATH;
}

export function getLayoutPath(): string {
  return layoutPath;
}

/**
 * Read saved layout from ~/.itsybitsy/layout.json.
 * Returns null if the file doesn't exist or is invalid.
 */
export async function loadLayout(): Promise<LayoutState | null> {
  try {
    const file = Bun.file(layoutPath);
    if (!(await file.exists())) return null;
    const data = await file.json();
    // Validate shape and reject NaN/Infinity
    const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    if (
      typeof data !== "object" || data === null ||
      !isFiniteNum(data.sidebarWidth) ||
      !isFiniteNum(data.splitPaneLeftWidth) ||
      typeof data.heightOffsets !== "object" || data.heightOffsets === null ||
      !isFiniteNum(data.heightOffsets.tree) ||
      !isFiniteNum(data.heightOffsets.info) ||
      !isFiniteNum(data.heightOffsets.coordinator)
    ) {
      return null;
    }
    // Optional: repoCoordinatorHeightOffset (added later, may not be in saved file)
    const repoCoordOffset = isFiniteNum(data.repoCoordinatorHeightOffset) ? data.repoCoordinatorHeightOffset : 0;
    const result: LayoutState = {
      sidebarWidth: Math.round(data.sidebarWidth),
      splitPaneLeftWidth: Math.round(data.splitPaneLeftWidth),
      heightOffsets: {
        tree: Math.round(data.heightOffsets.tree),
        info: Math.round(data.heightOffsets.info),
        coordinator: Math.round(data.heightOffsets.coordinator),
      },
      repoCoordinatorHeightOffset: Math.round(repoCoordOffset),
    };
    // Each pin list is optional. A malformed list drops only that field.
    for (const field of ["pinnedRepoPaths", "pinnedRemoteRepoNames"] as const) {
      const pins = data[field];
      if (Array.isArray(pins) && pins.every((pin: unknown) => typeof pin === "string")) {
        result[field] = pins;
      }
    }
    // Optional: favoriteAgentIds. A missing or non-array value is dropped like
    // pinnedRepoPaths; in an array, only the fully qualified ids are kept, so
    // an old bare id (or any other entry) is dropped silently.
    if (Array.isArray(data.favoriteAgentIds)) {
      result.favoriteAgentIds = data.favoriteAgentIds.filter(
        (id: unknown): id is string => typeof id === "string" && isFullyQualifiedAgentId(id),
      );
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Save layout to ~/.itsybitsy/layout.json.
 * Creates the directory if it doesn't exist.
 */
export async function saveLayout(state: LayoutState): Promise<void> {
  await mkdir(dirname(layoutPath), { recursive: true });
  const tmpPath = layoutPath + ".tmp";
  await Bun.write(tmpPath, JSON.stringify(state, null, 2) + "\n");
  await rename(tmpPath, layoutPath);
}

export const LAYOUT_SAVE_DELAY_MS = 500;
export const layoutSaveDelayCtx = new InjectionContext<number>(LAYOUT_SAVE_DELAY_MS);

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingState: LayoutState | null = null;

/**
 * Debounced save — waits 500ms after the last call before writing.
 */
export function saveLayoutDebounced(state: LayoutState): void {
  pendingState = state;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const toSave = pendingState;
    pendingState = null;
    if (toSave) saveLayout(toSave).catch(() => {
      // Silently ignore write errors
    });
  }, layoutSaveDelayCtx.fn);
}

/** Cancel any pending debounced save (for cleanup). */
export function cancelPendingSave(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  pendingState = null;
}

/**
 * Flush any pending debounced save immediately (synchronous cancel + async write).
 * Returns a promise that resolves when the write completes.
 * Used on exit to ensure the last layout change is persisted.
 */
export async function flushPendingSave(): Promise<void> {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (pendingState) {
    const state = pendingState;
    pendingState = null;
    await saveLayout(state);
  }
}

// Width math (DEFAULT_TMUX_WIDTH, PINNED_TMUX_WIDTH, getSavedSidebarWidth,
// getSavedMainWidth, getTmuxWidthForAgent) lives in ./widths.ts. All pane
// width derivations must go through that module — never inline.

