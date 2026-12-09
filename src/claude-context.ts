/**
 * Per-agent Claude context-remaining record written by `ib hooks statusline`
 * (`src/hooks/statusline.ts`) and read by the autoprompt monitor
 * (`src/autoprompt.ts`).
 *
 * Mirrors `src/claude-rate-limits.ts`: each Claude session writes
 * `claude-context.json` into its queue directory (or coordinator home for
 * `@system`), skipping unchanged writes, and `archiveAgent` removes it before
 * `deleteAgentOutbox` removes the folder.
 */

import { join } from "path";
import { mkdir, readdir, rename, unlink } from "fs/promises";
import { randomUUID } from "crypto";
import { unlinkQueueFile } from "./outbox";

/** Filename in each agent's queue directory (or coordinator home for @system). */
export const CLAUDE_CONTEXT_FILE = "claude-context.json";

/** Parsed Claude statusline context reading persisted to disk. */
export interface ClaudeContextRecord {
  /** Remaining context window percentage, integer 0-100. */
  remainingPct: number;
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
 * Extract remaining context percentage (0-100 integer) and optional session_id
 * from a parsed Claude Code statusLine stdin JSON payload.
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
      remainingPct: Math.round(clampPct(cw.remaining_percentage)),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  if (typeof cw.used_percentage === "number" && Number.isFinite(cw.used_percentage)) {
    return {
      remainingPct: Math.round(clampPct(100 - cw.used_percentage)),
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
      const remaining = 100 - (total * 100) / cw.context_window_size;
      return {
        remainingPct: Math.round(clampPct(remaining)),
        ...(sessionId ? { sessionId } : {}),
      };
    }
  }

  return { remainingPct: null, ...(sessionId ? { sessionId } : {}) };
}

async function readClaudeContextRecord(path: string): Promise<ClaudeContextRecord | null> {
  try {
    const raw = (await Bun.file(path).json()) as {
      remainingPct?: unknown;
      updatedAt?: unknown;
      sessionId?: unknown;
    };
    if (
      typeof raw?.remainingPct !== "number" ||
      !Number.isFinite(raw.remainingPct) ||
      raw.remainingPct < 0 ||
      raw.remainingPct > 100
    ) {
      return null;
    }
    if (typeof raw?.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
      return null;
    }
    const sessionId = typeof raw.sessionId === "string" && raw.sessionId !== "" ? raw.sessionId : undefined;
    return {
      remainingPct: Math.round(raw.remainingPct),
      updatedAt: raw.updatedAt,
      ...(sessionId ? { sessionId } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Persist a Claude Code statusLine context reading into the agent's queue
 * directory (or coordinator home for `@system`). Skips redundant writes when
 * the reading is unchanged; clears a stale record when `session_id` changes
 * (e.g. after `/clear`) and no new reading is available yet.
 */
export async function recordClaudeContextRemaining(
  dir: string,
  update: ParsedStatuslineContext,
  now: number = Date.now(),
): Promise<void> {
  const path = join(dir, CLAUDE_CONTEXT_FILE);
  const previous = await readClaudeContextRecord(path);

  if (update.remainingPct === null) {
    if (previous && update.sessionId && previous.sessionId && previous.sessionId !== update.sessionId) {
      await unlink(path).catch(() => {});
    }
    return;
  }

  const remainingPct = Math.round(clampPct(update.remainingPct));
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
 * Read the last recorded Claude remaining context percentage from a queue
 * directory (or coordinator home). Returns null when missing or malformed.
 */
export async function readClaudeContextRemaining(dir: string): Promise<number | null> {
  const record = await readClaudeContextRecord(join(dir, CLAUDE_CONTEXT_FILE));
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
      await unlinkQueueFile(join(dir, entry), warnings);
    }
  }
  return warnings;
}
