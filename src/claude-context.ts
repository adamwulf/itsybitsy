/**
 * Per-agent Claude context-remaining record written by `ib hooks statusline`
 * (`src/hooks/statusline.ts`) and read by the autoprompt monitor
 * (`src/autoprompt.ts` / `src/coordinator.ts`).
 *
 * Mirrors `src/claude-rate-limits.ts`: each Claude session writes
 * `claude-context.json` into its queue directory (or coordinator home for
 * `@system`), skipping unchanged writes, and `archiveAgent` removes it before
 * `deleteAgentOutbox` removes the folder.
 *
 * Intentionally has zero local imports so both `hooks/statusline.ts` and
 * `coordinator.ts` can import it with no circular dependencies.
 */

import { join } from "path";
import { mkdir, readdir, rename, unlink } from "fs/promises";
import { randomUUID } from "crypto";

/** Filename in each agent's queue directory (or coordinator home for @system). */
export const CLAUDE_CONTEXT_FILE = "claude-context.json";

/** Parsed Claude statusline context reading persisted to disk. */
export interface ClaudeContextRecord {
  /**
   * Remaining context window percentage (0-100, raw precision preserved for
   * exact threshold comparisons), or `null` when a new session has started
   * (e.g. after `/clear`) and has not reported a usage sample yet.
   */
  remainingPct: number | null;
  /** Unix epoch seconds when this record was written. */
  updatedAt: number;
  /** Claude session_id from the statusline payload, when available. */
  sessionId?: string;
}

/** Result of parsing `context_window` from Claude Code's statusLine stdin JSON. */
export interface ParsedStatuslineContext {
  remainingPct: number | null;
  sessionId?: string;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/**
 * Extract remaining context percentage (0-100, unrounded) and optional
 * `session_id` from a parsed Claude Code statusLine stdin JSON payload.
 */
export function parseStatuslineContextRemaining(input: unknown): ParsedStatuslineContext {
  const obj = input as {
    session_id?: unknown;
    context_window?: {
      remaining_percentage?: unknown;
      used_percentage?: unknown;
      context_window_size?: unknown;
      current_usage?: {
        input_tokens?: unknown;
        cache_creation_input_tokens?: unknown;
        cache_read_input_tokens?: unknown;
        output_tokens?: unknown;
      } | null;
    } | null;
  } | null;

  const sessionId =
    typeof obj?.session_id === "string" && obj.session_id.trim() !== ""
      ? obj.session_id
      : undefined;

  const cw = obj?.context_window;
  if (!cw || typeof cw !== "object") {
    return { remainingPct: null, ...(sessionId ? { sessionId } : {}) };
  }

  if (typeof cw.remaining_percentage === "number" && Number.isFinite(cw.remaining_percentage)) {
    return {
      remainingPct: clampPct(cw.remaining_percentage),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  if (typeof cw.used_percentage === "number" && Number.isFinite(cw.used_percentage)) {
    // Eliminate IEEE-754 subtraction noise (e.g. 100 - 99.8 === 0.20000000000000284)
    // so exact decimal thresholds like 0.2 compare cleanly.
    const remaining = Math.round((100 - cw.used_percentage) * 1e6) / 1e6;
    return {
      remainingPct: clampPct(remaining),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  if (
    typeof cw.context_window_size === "number" &&
    Number.isFinite(cw.context_window_size) &&
    cw.context_window_size > 0 &&
    cw.current_usage &&
    typeof cw.current_usage === "object"
  ) {
    const u = cw.current_usage;
    const fields = [
      u.input_tokens,
      u.cache_creation_input_tokens,
      u.cache_read_input_tokens,
      u.output_tokens,
    ];
    let hasNumeric = false;
    let total = 0;
    for (const f of fields) {
      if (typeof f === "number" && Number.isFinite(f) && f >= 0) {
        hasNumeric = true;
        total += f;
      }
    }
    if (hasNumeric) {
      // Compute remaining tokens before converting to percentage (and clean
      // floating-point noise) so exact decimal thresholds like 0.2 match.
      const remainingTokens = Math.max(0, cw.context_window_size - total);
      const remaining = Math.round(((remainingTokens * 100) / cw.context_window_size) * 1e6) / 1e6;
      return {
        remainingPct: clampPct(remaining),
        ...(sessionId ? { sessionId } : {}),
      };
    }
  }

  return { remainingPct: null, ...(sessionId ? { sessionId } : {}) };
}

async function readClaudeContextFile(path: string): Promise<ClaudeContextRecord | null> {
  try {
    const raw = (await Bun.file(path).json()) as {
      remainingPct?: unknown;
      updatedAt?: unknown;
      sessionId?: unknown;
    };
    const pct = raw?.remainingPct;
    const validPct =
      pct === null ||
      (typeof pct === "number" && Number.isFinite(pct) && pct >= 0 && pct <= 100);
    if (!validPct) return null;
    if (typeof raw?.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
      return null;
    }
    const sessionId = typeof raw.sessionId === "string" && raw.sessionId !== "" ? raw.sessionId : undefined;
    // A null remainingPct is only meaningful when paired with a sessionId
    // (marking a new cleared session before its first reading).
    if (pct === null && !sessionId) return null;
    return {
      remainingPct: pct as number | null,
      updatedAt: raw.updatedAt,
      ...(sessionId ? { sessionId } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Persist a Claude Code statusLine context reading into the agent's queue
 * directory (or coordinator home for `@system`).
 *
 * - Skips redundant writes when both `remainingPct` and `sessionId` are unchanged.
 * - When `session_id` changes (e.g. after `/clear`) and `remainingPct` is still
 *   `null`, records `{ remainingPct: null, sessionId, updatedAt }` so the
 *   watchdog/coordinator observes the new session and resets fired thresholds.
 */
export async function recordClaudeContextRemaining(
  dir: string,
  update: ParsedStatuslineContext,
  now: number = Date.now(),
): Promise<void> {
  const path = join(dir, CLAUDE_CONTEXT_FILE);
  const previous = await readClaudeContextFile(path);

  if (update.remainingPct === null) {
    // Only write a null-percentage marker when a confirmed session change
    // occurred (e.g. /clear), so readers can reset fired thresholds for the
    // new conversation before its first reading arrives.
    if (!previous || !update.sessionId || !previous.sessionId || previous.sessionId === update.sessionId) {
      return;
    }
    const record: ClaudeContextRecord = {
      remainingPct: null,
      updatedAt: Math.floor(now / 1000),
      sessionId: update.sessionId,
    };
    await mkdir(dir, { recursive: true });
    const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await Bun.write(tmpPath, JSON.stringify(record));
      await rename(tmpPath, path);
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
    return;
  }

  const remainingPct = clampPct(update.remainingPct);
  if (
    previous &&
    previous.remainingPct === remainingPct &&
    previous.sessionId === update.sessionId
  ) {
    return;
  }

  const record: ClaudeContextRecord = {
    remainingPct,
    updatedAt: Math.floor(now / 1000),
    ...(update.sessionId ? { sessionId: update.sessionId } : {}),
  };
  await mkdir(dir, { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await Bun.write(tmpPath, JSON.stringify(record));
    await rename(tmpPath, path);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Read the full last recorded Claude context record (including `sessionId` and
 * possibly `remainingPct: null` after `/clear`) from a queue directory or
 * coordinator home. Returns `null` when missing or malformed.
 */
export async function readClaudeContextRecord(dir: string): Promise<ClaudeContextRecord | null> {
  return readClaudeContextFile(join(dir, CLAUDE_CONTEXT_FILE));
}

/**
 * Read the last recorded Claude remaining context percentage from a queue
 * directory (or coordinator home). Returns `null` when missing, malformed, or
 * awaiting the first reading of a new cleared session.
 */
export async function readClaudeContextRemaining(dir: string): Promise<number | null> {
  const record = await readClaudeContextFile(join(dir, CLAUDE_CONTEXT_FILE));
  return record ? record.remainingPct : null;
}

/**
 * Delete an agent's context record (and any leftover temp files) from its
 * queue directory at teardown, before `deleteAgentOutbox` removes the folder.
 */
export async function deleteClaudeContext(dir: string): Promise<string[]> {
  const warnings: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(`Warning: could not list context files in ${dir}: ${(err as Error).message}`);
    }
    return warnings;
  }
  for (const entry of entries) {
    if (entry === CLAUDE_CONTEXT_FILE || entry.startsWith(`${CLAUDE_CONTEXT_FILE}.tmp.`)) {
      const target = join(dir, entry);
      try {
        await unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          warnings.push(`Warning: could not remove ${target}: ${(err as Error).message}`);
        }
      }
    }
  }
  return warnings;
}
