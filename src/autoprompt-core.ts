/**
 * Shared, cycle-free core for context-threshold autoprompts:
 *   - layer resolution (`resolveAutopromptConfig`)
 *   - template rendering (`renderAutoprompt`)
 *   - exact threshold evaluation (`evaluateAutopromptThresholds`)
 *   - durable cross-dashboard system-coordinator autoprompt coordination
 *
 * Intentionally does NOT import `outbox.ts`, `agent-lifecycle.ts`, or
 * `coordinator.ts` so `coordinator.ts` can import this module without creating
 * a static import cycle.
 */

import { join } from "path";
import { mkdir, open, readdir, rename, unlink } from "fs/promises";
import { randomUUID } from "crypto";
import { loadAgentType, parseAutoThresholds, type ParseAutoThresholdsResult } from "./agent-types";
import {
  CLAUDE_CONTEXT_FILE,
  deleteClaudeContext,
  parseStatuslineContextRemaining,
  readClaudeContextRecord,
  readClaudeContextRemaining,
  recordClaudeContextRemaining,
  type ClaudeContextRecord,
  type ParsedStatuslineContext,
} from "./claude-context";
import type { AgentMeta } from "./agents";
import { isCoordinatorType, REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "./coordinator-type-names";
import { flock, LOCK_EX, LOCK_NB } from "./file-lock";
import { InjectionContext } from "./types";

export {
  CLAUDE_CONTEXT_FILE,
  deleteClaudeContext,
  parseAutoThresholds,
  parseStatuslineContextRemaining,
  readClaudeContextRecord,
  readClaudeContextRemaining,
  recordClaudeContextRemaining,
  type ClaudeContextRecord,
  type ParseAutoThresholdsResult,
  type ParsedStatuslineContext,
};

/** Durable fired-threshold state for `@system` shared across `ib watch` restarts and concurrent dashboards. */
export const COORDINATOR_AUTOPROMPT_FILE = "coordinator-autoprompt.json";
const COORDINATOR_AUTOPROMPT_LOCK_FILE = ".autoprompt.lock";

/** Resolved autoprompt configuration for an agent (after layer precedence). */
export interface AutopromptConfig {
  prompt: string;
  /** Deduplicated thresholds sorted descending (e.g. [50, 30, 20, 10]). */
  thresholds: number[];
}

/** Per-agent tracking for which context-left thresholds have fired in the current conversation. */
export interface AutopromptState {
  firedThresholds: Set<number>;
  /** Session identity associated with `firedThresholds` (Claude `session_id`), when known. */
  sessionId?: string;
  /** True when in-memory state changed but persisting to disk failed and must be retried. */
  persistDirty: boolean;
}

/** Normalized context reading returned by context readers (preserving raw precision + optional session ID). */
export interface ContextReading {
  /** Remaining context percentage (0-100, unrounded), or `null` when a new session has not reported usage yet. */
  remainingPct: number | null;
  /** Session identifier (Claude `session_id`), when available. */
  sessionId?: string;
}

/** Delivery-time metadata attached to enqueued autoprompts. */
export interface AutopromptDeliveryMeta {
  sessionId?: string;
  /** Highest crossed threshold in this prompt; recovery above this ceiling obsoletes the prompt. */
  threshold?: number;
  /** All thresholds newly crossed when this prompt was queued (descending). */
  thresholds?: number[];
  /** Original prompt template with {CONTEXT} so deferred deliveries render the live percentage. */
  template?: string;
  /** True when the recipient is the @system coordinator. */
  isSystemCoordinator?: boolean;
}

/** Create a fresh per-agent autoprompt state, optionally seeded from persisted transient state. */
export function createAutopromptState(
  initialFired?: readonly number[],
  initialSessionId?: string | null,
): AutopromptState {
  const firedThresholds = new Set<number>();
  if (initialFired) {
    for (const t of initialFired) {
      if (typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 100) {
        firedThresholds.add(t);
      }
    }
  }
  const sessionId =
    typeof initialSessionId === "string" && initialSessionId.trim() !== ""
      ? initialSessionId
      : undefined;
  return { firedThresholds, ...(sessionId ? { sessionId } : {}), persistDirty: false };
}

export function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/**
 * Render an autoprompt template by replacing all `{CONTEXT}` placeholders with
 * the rounded integer remaining context percentage (0-100). Rounding happens
 * ONLY here (for display), never before threshold comparison.
 */
export function renderAutoprompt(template: string, remainingPct: number): string {
  const formatted = String(Math.round(clampPct(remainingPct)));
  return template.replaceAll("{CONTEXT}", formatted);
}

/**
 * Resolve effective `{ prompt, thresholds }` across the agent-type layer stack
 * (most-specific wins, matching `model` and `effort` layer precedence):
 *   - system coordinator: `system-coordinator` > `_all`
 *   - per-repo coordinator: `<type>` (`repo-coordinator`) > `_all`
 *   - regular agent: `<type>` > `_non_coordinator` > `_all`
 *
 * Returns null unless both a non-empty `autoprompt` and a non-empty
 * `autothreshold` list are resolved.
 */
export async function resolveAutopromptConfig(
  agentTypeName: string | undefined,
  isCoordinator: boolean,
  home?: string,
): Promise<AutopromptConfig | null> {
  const layerNames: string[] = [];
  if (agentTypeName === SYSTEM_COORDINATOR_TYPE) {
    layerNames.push(SYSTEM_COORDINATOR_TYPE, "_all");
  } else if (isCoordinator) {
    layerNames.push(agentTypeName || REPO_COORDINATOR_TYPE, "_all");
  } else {
    if (agentTypeName) layerNames.push(agentTypeName);
    layerNames.push("_non_coordinator", "_all");
  }

  let prompt: string | undefined;
  let thresholds: number[] | undefined;

  for (const name of layerNames) {
    if (prompt && thresholds) break;
    try {
      const layer = await loadAgentType(name, home);
      if (!prompt && layer.autoprompt) {
        prompt = layer.autoprompt;
      }
      if (!thresholds && layer.autothreshold && layer.autothreshold.length > 0) {
        thresholds = layer.autothreshold;
      }
    } catch {
      // Optional or missing layer — skip cleanly
    }
  }

  if (!prompt || !thresholds || thresholds.length === 0) return null;
  return { prompt, thresholds };
}

/** Injectable autoprompt config resolver (overridable in tests). */
export const autopromptConfigResolverCtx = new InjectionContext<typeof resolveAutopromptConfig>(resolveAutopromptConfig);

export function agentAutopromptConfig(meta: AgentMeta, system = false): Promise<AutopromptConfig | null> {
  const type = system ? SYSTEM_COORDINATOR_TYPE : meta.agentType ?? (meta.worker ? "worker" : "manager");
  return autopromptConfigResolverCtx.fn(type, isCoordinatorType(type));
}

/**
 * Pure threshold evaluator: given the current remaining context percentage
 * (exact, unrounded), configured thresholds (descending), and previously fired
 * thresholds:
 *   1. Clears any previously fired threshold that context has risen strictly
 *      above (`clampedPct > t`), e.g. after compaction or `/clear`.
 *   2. Collects every threshold newly crossed (`clampedPct <= t`) that is not
 *      already in `firedThresholds`.
 */
export function evaluateAutopromptThresholds(
  remainingPct: number,
  thresholds: readonly number[],
  firedThresholds: ReadonlySet<number>,
): {
  newlyCrossed: number[];
  nextFired: Set<number>;
  changed: boolean;
} {
  const clampedPct = clampPct(remainingPct);
  const nextFired = new Set<number>();

  // Keep only thresholds that remain crossed; any threshold context has risen
  // strictly above (e.g. after compaction) is re-armed.
  for (const t of firedThresholds) {
    if (clampedPct <= t) {
      nextFired.add(t);
    }
  }

  const newlyCrossed: number[] = [];
  for (const t of thresholds) {
    if (clampedPct <= t && !nextFired.has(t)) {
      newlyCrossed.push(t);
      nextFired.add(t);
    }
  }

  const changed =
    nextFired.size !== firedThresholds.size ||
    Array.from(nextFired).some((t) => !firedThresholds.has(t));

  return { newlyCrossed, nextFired, changed };
}

interface PersistedCoordinatorAutoprompt {
  firedThresholds: number[];
  sessionId?: string;
}

async function readCoordinatorAutopromptState(coordinatorHome: string): Promise<AutopromptState> {
  const path = join(coordinatorHome, COORDINATOR_AUTOPROMPT_FILE);
  try {
    const raw = (await Bun.file(path).json()) as {
      firedThresholds?: unknown;
      sessionId?: unknown;
    };
    const fired = Array.isArray(raw?.firedThresholds)
      ? raw.firedThresholds.filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100)
      : [];
    const sessionId = typeof raw?.sessionId === "string" && raw.sessionId !== "" ? raw.sessionId : undefined;
    return createAutopromptState(fired, sessionId);
  } catch {
    return createAutopromptState();
  }
}

async function writeCoordinatorAutopromptState(
  coordinatorHome: string,
  state: AutopromptState,
): Promise<void> {
  const path = join(coordinatorHome, COORDINATOR_AUTOPROMPT_FILE);
  const payload: PersistedCoordinatorAutoprompt = {
    firedThresholds: Array.from(state.firedThresholds).sort((a, b) => b - a),
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
  };
  await mkdir(coordinatorHome, { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await Bun.write(tmpPath, JSON.stringify(payload));
    await rename(tmpPath, path);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/** Delete durable `@system` autoprompt state on a fresh restart/clear. */
export async function deleteCoordinatorAutopromptState(coordinatorHome: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(coordinatorHome);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === COORDINATOR_AUTOPROMPT_FILE || entry.startsWith(`${COORDINATOR_AUTOPROMPT_FILE}.tmp.`)) {
      await unlink(join(coordinatorHome, entry)).catch(() => {});
    }
  }
}

async function withCoordinatorAutopromptLock<T>(
  coordinatorHome: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  await mkdir(coordinatorHome, { recursive: true });
  const lockPath = join(coordinatorHome, COORDINATOR_AUTOPROMPT_LOCK_FILE);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(lockPath, "a+", 0o600);
    if (flock(handle.fd, LOCK_EX | LOCK_NB) !== 0) {
      return null;
    }
    try {
      return await fn();
    } finally {
      // Release lock by closing fd below.
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Check the system coordinator (`@system`) for autoprompt eligibility.
 *
 * - Resolves `system-coordinator` > `_all`.
 * - Reads Claude's statusline record in `coordinatorHome` (`@system` only runs
 *   Claude; no Codex fallback).
 * - Coordinates claims across concurrent dashboards and `ib watch` restarts via
 *   `coordinator-autoprompt.json` guarded by a non-blocking advisory lock.
 * - Resets fired thresholds whenever `sessionId` changes (including when a
 *   cleared session has `remainingPct: null` before its first turn).
 */
export async function checkSystemCoordinatorAutoprompt(
  state: string,
  opts: {
    coordinatorHome: string;
    context?: { sessionId?: string; remainingPct: number | null } | null;
    send: (message: string, meta?: AutopromptDeliveryMeta) => Promise<{ ok: boolean; stderr?: string }>;
  },
): Promise<number | null> {
  if (state !== "running") return null;

  const config = await autopromptConfigResolverCtx.fn(SYSTEM_COORDINATOR_TYPE, true);
  if (!config) return null;

  const record = opts.context === undefined ? await readClaudeContextRecord(opts.coordinatorHome) : opts.context;
  if (!record) return null;

  return await withCoordinatorAutopromptLock(opts.coordinatorHome, async () => {
    const persisted = await readCoordinatorAutopromptState(opts.coordinatorHome);

    // Confirm whether the underlying Claude conversation changed (e.g. /clear).
    let sessionChanged = false;
    if (record.sessionId && record.sessionId !== persisted.sessionId) {
      if (persisted.sessionId !== undefined || persisted.firedThresholds.size > 0) {
        persisted.firedThresholds = new Set();
      }
      persisted.sessionId = record.sessionId;
      sessionChanged = true;
    }

    if (record.remainingPct === null) {
      if (sessionChanged) {
        await writeCoordinatorAutopromptState(opts.coordinatorHome, persisted);
      }
      return null;
    }

    const clampedPct = clampPct(record.remainingPct);
    const { newlyCrossed, nextFired, changed } = evaluateAutopromptThresholds(
      clampedPct,
      config.thresholds,
      persisted.firedThresholds,
    );

    if (newlyCrossed.length > 0) {
      const rendered = renderAutoprompt(config.prompt, clampedPct);
      const highestCrossed = newlyCrossed[0];
      const result = await opts.send(rendered, {
        ...(persisted.sessionId ? { sessionId: persisted.sessionId } : {}),
        ...(highestCrossed !== undefined ? { threshold: highestCrossed } : {}),
        thresholds: newlyCrossed,
        template: config.prompt,
        isSystemCoordinator: true,
      });
      if (result.ok) {
        persisted.firedThresholds = nextFired;
        await writeCoordinatorAutopromptState(opts.coordinatorHome, persisted);
      } else {
        const recoveredOnly = new Set<number>();
        for (const t of persisted.firedThresholds) {
          if (clampedPct <= t) recoveredOnly.add(t);
        }
        if (sessionChanged || recoveredOnly.size !== persisted.firedThresholds.size) {
          persisted.firedThresholds = recoveredOnly;
          await writeCoordinatorAutopromptState(opts.coordinatorHome, persisted);
        }
      }
      return clampedPct;
    }

    if (sessionChanged || changed) {
      persisted.firedThresholds = nextFired;
      await writeCoordinatorAutopromptState(opts.coordinatorHome, persisted);
    }

    return clampedPct;
  });
}
