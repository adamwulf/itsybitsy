/**
 * Context-threshold autoprompt for regular agents and per-repo coordinators:
 * reads remaining context (Claude statusline record or Codex/Fugu/LM Studio
 * tmux footer), evaluates configured thresholds, claims crossings atomically
 * against shared durable state, and delivers `{CONTEXT}` prompts via the
 * watchdog outbox.
 */

import type { Agent } from "./agents";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import { isCoordinatorType } from "./coordinator-type-names";
import { logAgent } from "./agent-lifecycle";
import { agentOutboxDir } from "./outbox";
import * as runtimeNames from "./runtime-names";
import { captureTmuxOutput } from "./tmux-poller";
import { InjectionContext } from "./types";
import {
  autopromptConfigResolverCtx,
  clampPct,
  evaluateAutopromptThresholds,
  readClaudeContextRecord,
  renderAutoprompt,
  type AutopromptDeliveryMeta,
  type AutopromptState,
  type ContextReading,
} from "./autoprompt-core";
import {
  parseCodexContextRemaining,
  hasCodexDraft,
  hasClaudeDraft,
  isCodexBackedFooterLine,
  hasReadyClaudeComposer,
  findClaudeComposerBox,
  findCodexFooterIndex,
} from "./autoprompt-pane";

export * from "./autoprompt-core";
export {
  parseCodexContextRemaining,
  hasCodexDraft,
  hasClaudeDraft,
  isCodexBackedFooterLine,
  hasReadyClaudeComposer,
  findClaudeComposerBox,
  findCodexFooterIndex,
};

/** Reader for an agent's current context reading (remaining % + optional session ID), or null if unavailable. */
export type ContextRemainingReader = (
  agent: Agent,
  tmuxOutput?: string | null,
) => Promise<ContextReading | number | null>;

function normalizeReading(raw: ContextReading | number | null): ContextReading | null {
  if (raw === null) return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? { remainingPct: clampPct(raw) } : null;
  }
  return {
    remainingPct: raw.remainingPct === null ? null : clampPct(raw.remainingPct),
    ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
  };
}

/** Default context-remaining reader across supported CLIs. */
export async function getAgentContextRemaining(
  agent: Agent,
  tmuxOutput?: string | null,
): Promise<ContextReading | null> {
  const cli = metadataCliOrClaude(agent.meta.model);
  if (cli === "claude") {
    try {
      const dir = agentOutboxDir(agent);
      const record = await readClaudeContextRecord(dir);
      if (!record) return null;
      return {
        remainingPct: record.remainingPct,
        ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      };
    } catch {
      return null;
    }
  }
  if (isCodexBackedCli(cli)) {
    if (tmuxOutput != null) {
      const pct = parseCodexContextRemaining(tmuxOutput);
      return pct === null ? null : { remainingPct: pct };
    }
    const tmuxSession = agent.meta.tmux_session;
    if (!tmuxSession) return null;
    const captured = await captureTmuxOutput(tmuxSession, 30);
    if (!captured) return null;
    const pct = parseCodexContextRemaining(captured);
    return pct === null ? null : { remainingPct: pct };
  }
  return null;
}

/** Injectable context-remaining reader (overridable in tests). */
export const autopromptContextReaderCtx = new InjectionContext<ContextRemainingReader>(getAgentContextRemaining);

/** Sender signature for autoprompt delivery. */
export type AutopromptSender = (
  agent: Agent,
  message: string,
  meta?: AutopromptDeliveryMeta,
) => Promise<{ ok: boolean; stderr?: string }>;

async function defaultAutopromptSender(
  agent: Agent,
  message: string,
  meta?: AutopromptDeliveryMeta,
): Promise<{ ok: boolean; stderr?: string }> {
  const { sendMessage } = await import("./ib-commands");
  const { WATCHDOG_SENTINEL } = await import("./watchdog");
  return sendMessage(agent, message, {
    fromAgent: WATCHDOG_SENTINEL,
    autoprompt: meta ?? {},
  });
}

/** Injectable autoprompt sender (overridable in tests). */
export const autopromptSenderCtx = new InjectionContext<AutopromptSender>(defaultAutopromptSender);

/** Persistence callback returning true when the durable write succeeded, false if dropped (e.g. busy lock). */
export type PersistFiredFn = (fired: number[], sessionId: string | undefined) => Promise<boolean | void>;

/** Outcome of atomically claiming threshold crossings against shared durable state (e.g. meta.transient.json). */
export type ClaimAutopromptResult =
  | { status: "claimed"; newlyCrossed: number[]; nextFired: number[] }
  | { status: "already_claimed"; fired: number[]; sessionId?: string }
  | { status: "lock_busy" };

/** Atomic cross-process claim callback so overlapping watchdogs after quick pause/resume cannot duplicate sends. */
export type ClaimAutopromptFn = (
  remainingPct: number,
  thresholds: readonly number[],
  sessionId: string | undefined,
) => Promise<ClaimAutopromptResult>;

/**
 * Flush any pending dirty autoprompt persistence (`state.persistDirty`) to
 * disk. Called both from `checkAndAutoprompt` and unconditionally on every
 * watchdog tick so a dropped transient write is retried even if the agent
 * leaves `running`/`waiting` (e.g. transitions to `complete`).
 */
export async function flushAutopromptPersistence(
  state: AutopromptState,
  persistFired?: PersistFiredFn,
): Promise<void> {
  if (!state.persistDirty) return;
  if (!persistFired) {
    state.persistDirty = false;
    return;
  }
  const sorted = Array.from(state.firedThresholds).sort((a, b) => b - a);
  const ok = await persistFired(sorted, state.sessionId);
  if (ok !== false) {
    state.persistDirty = false;
  }
}

/**
 * Check a single agent for autoprompt eligibility and send the rendered prompt
 * whenever remaining context crosses one or more configured thresholds.
 *
 * - Only sends when the agent is `running` or `waiting` so completed, stopped,
 *   compacting, or rate-limited agents are never woken or interrupted.
 * - Compares exact unrounded remaining % against thresholds; rounds only when
 *   rendering `{CONTEXT}`.
 * - Resets fired thresholds when Claude's `sessionId` changes (e.g. `/clear`),
 *   even if the new session's first reading is still `null`.
 * - When `claimCrossing` is supplied (production `runPerAgentWatchdog`), claims
 *   crossings atomically under the shared agent lifecycle lock before sending
 *   so overlapping watchdogs after fast pause/resume cannot double-send.
 * - Retries durable persistence (`state.persistDirty`) on later ticks if a
 *   transient write was dropped due to a busy lifecycle lock, without resending.
 */
export async function checkAndAutoprompt(
  agent: Agent,
  state: AutopromptState,
  opts?: {
    tmuxOutput?: string | null;
    persistFired?: PersistFiredFn;
    claimCrossing?: ClaimAutopromptFn;
  },
): Promise<number | null> {
  if (agent.state !== "running" && agent.state !== "waiting") {
    if (state.persistDirty) await flushAutopromptPersistence(state, opts?.persistFired);
    return null;
  }

  const agentTypeName = agent.meta.agentType ?? (agent.meta.worker ? "worker" : "manager");
  const isCoordinator = isCoordinatorType(agentTypeName);
  const config = await autopromptConfigResolverCtx.fn(agentTypeName, isCoordinator);
  if (!config) {
    if (state.persistDirty) await flushAutopromptPersistence(state, opts?.persistFired);
    return null;
  }

  const reading = normalizeReading(await autopromptContextReaderCtx.fn(agent, opts?.tmuxOutput));
  if (!reading) {
    if (state.persistDirty) await flushAutopromptPersistence(state, opts?.persistFired);
    return null;
  }

  // Detect a confirmed Claude session change (e.g. /clear) and reset fired
  // thresholds for the new conversation even before its first usage sample.
  let sessionChanged = false;
  if (reading.sessionId && reading.sessionId !== state.sessionId) {
    if (state.sessionId !== undefined || state.firedThresholds.size > 0) {
      state.firedThresholds = new Set();
    }
    state.sessionId = reading.sessionId;
    sessionChanged = true;
    state.persistDirty = true;
  }

  if (reading.remainingPct === null) {
    if (sessionChanged || state.persistDirty) {
      await flushAutopromptPersistence(state, opts?.persistFired);
    }
    return null;
  }

  const clampedPct = clampPct(reading.remainingPct);
  const { newlyCrossed, nextFired, changed } = evaluateAutopromptThresholds(
    clampedPct,
    config.thresholds,
    state.firedThresholds,
  );

  if (newlyCrossed.length > 0) {
    let crossedToSend = newlyCrossed;
    let claimedNextFired = nextFired;
    let claimedOnDisk = false;

    if (opts?.claimCrossing) {
      const claim = await opts.claimCrossing(clampedPct, config.thresholds, state.sessionId);
      if (claim.status === "lock_busy") {
        // Defer send until next tick so another holder finishes cleanly.
        return clampedPct;
      }
      if (claim.status === "already_claimed") {
        state.firedThresholds = new Set(claim.fired);
        if (claim.sessionId) state.sessionId = claim.sessionId;
        state.persistDirty = false;
        return clampedPct;
      }
      crossedToSend = claim.newlyCrossed;
      claimedNextFired = new Set(claim.nextFired);
      claimedOnDisk = true;
    }

    const rendered = renderAutoprompt(config.prompt, clampedPct);
    const highestCrossed = crossedToSend[0];
    const result = await autopromptSenderCtx.fn(agent, rendered, {
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(highestCrossed !== undefined ? { threshold: highestCrossed } : {}),
      thresholds: crossedToSend,
      template: config.prompt,
    });
    if (result.ok) {
      state.firedThresholds = claimedNextFired;
      if (claimedOnDisk) {
        state.persistDirty = false;
      } else {
        state.persistDirty = true;
        await flushAutopromptPersistence(state, opts?.persistFired);
      }
      const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
      await logAgent(
        agentDir,
        `[autoprompt] sent prompt: remaining=${Math.round(clampedPct)}% crossed=${crossedToSend.join(",")}`,
      );
    } else {
      // Enqueue failed — roll back any newly claimed thresholds so the next
      // tick retries, while preserving recovery / session-reset removals.
      const recoveredOnly = new Set<number>();
      for (const t of state.firedThresholds) {
        if (clampedPct <= t) recoveredOnly.add(t);
      }
      if (claimedOnDisk || sessionChanged || recoveredOnly.size !== state.firedThresholds.size) {
        state.firedThresholds = recoveredOnly;
        state.persistDirty = true;
      }
      if (state.persistDirty) {
        await flushAutopromptPersistence(state, opts?.persistFired);
      }
    }
    return clampedPct;
  }

  if (sessionChanged || changed) {
    state.firedThresholds = nextFired;
    state.persistDirty = true;
  }
  if (state.persistDirty) {
    await flushAutopromptPersistence(state, opts?.persistFired);
  }

  return clampedPct;
}
