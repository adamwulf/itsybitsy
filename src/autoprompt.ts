/**
 * Context-threshold autoprompt for regular agents and per-repo coordinators:
 * reads remaining context (Claude statusline record or Codex/Fugu/LM Studio
 * tmux footer), evaluates configured thresholds, delivers rendered `{CONTEXT}`
 * prompts via the watchdog outbox, and persists fired thresholds + session ID.
 */

import type { Agent } from "./agents";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import { isCoordinatorType } from "./coordinator-type-names";
import { logAgent } from "./agent-lifecycle";
import { agentOutboxDir } from "./outbox";
import { isCodexStatusLine, stripAnsi, stripTrailingBlanks } from "./parse-state";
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

export * from "./autoprompt-core";

/** Codex v0.174+ secondary hint line that appears directly beneath the main status bar. */
const CODEX_SECONDARY_HINT_LINE = /^(?:←\s*for agents\b|\?\s*for shortcuts\b|esc to interrupt\b)/i;

/** Codex queued-message composer footer carrying the right-aligned context gauge (indicates an unsent draft). */
const CODEX_QUEUED_CONTEXT_LINE = /^tab to queue message\s+(\d{1,3})%\s+context left$/i;

/**
 * Recognizes a bottom status bar for ANY known Codex-backed CLI (Codex, Fugu,
 * LM Studio), even when the model label is not `gpt-`/`codex-` and no
 * directory segment is present (e.g. `fugu high · Context 28% left` or
 * `fugu-ultra high · weekly 46% left`). Never matches transcript bullet lines
 * (`•`, `●`, `■`) or prompt lines (`›`).
 */
function isCodexBackedFooterLine(trimmed: string): boolean {
  if (isCodexStatusLine(trimmed, true)) return true;
  if (!trimmed || /^[›•●■]/.test(trimmed) || !trimmed.includes("·")) return false;
  return (
    /\s·\s+Context\s+\d{1,3}%\s+left(?:\s+·\s+.*|\s{2,}.*)?$/i.test(trimmed) ||
    /\s·\s+(?:weekly\b.*\bleft\b|\d+[hm]\b.*\bleft\b)/i.test(trimmed)
  );
}

/**
 * True when a Codex/Fugu/LM Studio pane currently shows the `tab to queue message`
 * footer, meaning the composer contains an unsent draft. Autonomous prompts
 * must defer while a draft is present so typing + Enter does not submit the
 * user's unfinished message.
 */
export function hasCodexDraft(tmuxOutput: string): boolean {
  if (!tmuxOutput) return false;
  const lines = stripTrailingBlanks(stripAnsi(tmuxOutput).split("\n"));
  if (lines.length === 0) return false;
  const lastTrimmed = lines[lines.length - 1]!.trim();
  return /^tab to queue message\b/i.test(lastTrimmed);
}

/**
 * Parse remaining context percentage (0-100) from a Codex / Fugu / LM Studio
 * tmux capture's status footer.
 *
 * Anchored strictly to the real bottom footer (never draft or transcript lines):
 *   1. If the final non-blank line is Codex's queued-message footer
 *      (`tab to queue message      29% context left`), read that gauge.
 *   2. Else if the final non-blank line is a Codex/Fugu/LM Studio status bar,
 *      read ONLY that line (never fall back to the line above it, which could be
 *      pasted draft text).
 *   3. Else if the final non-blank line is Codex's secondary shortcut hint line
 *      (`← for agents · ? for shortcuts`) and the line immediately above it is a
 *      Codex/Fugu/LM Studio status bar, read that status bar.
 *
 * Whenever a `›` composer prompt is visible in the capture, the matched status
 * bar must lie strictly below the last `›` prompt line.
 */
export function parseCodexContextRemaining(tmuxOutput: string): number | null {
  if (!tmuxOutput) return null;
  const lines = stripTrailingBlanks(stripAnsi(tmuxOutput).split("\n"));
  if (lines.length === 0) return null;

  let lastPromptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^›(?:\s|$)/.test(lines[i]!.trimStart())) {
      lastPromptIdx = i;
      break;
    }
  }

  const lastIdx = lines.length - 1;
  const lastTrimmed = lines[lastIdx]!.trim();

  // Case 1: busy/queued composer footer on the very last line
  const queuedMatch = CODEX_QUEUED_CONTEXT_LINE.exec(lastTrimmed);
  if (queuedMatch) {
    if (lastPromptIdx >= 0 && lastIdx <= lastPromptIdx) return null;
    const n = Number(queuedMatch[1]);
    return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
  }

  // Determine which single line is the real bottom status bar (if any).
  let statusIdx = -1;
  if (isCodexBackedFooterLine(lastTrimmed)) {
    statusIdx = lastIdx;
  } else if (CODEX_SECONDARY_HINT_LINE.test(lastTrimmed) && lastIdx >= 1) {
    const aboveTrimmed = lines[lastIdx - 1]!.trim();
    if (isCodexBackedFooterLine(aboveTrimmed)) {
      statusIdx = lastIdx - 1;
    }
  }

  if (statusIdx < 0) return null;
  if (lastPromptIdx >= 0 && statusIdx <= lastPromptIdx) return null;

  const statusLine = lines[statusIdx]!.trim();
  const barMatch = /\s·\s+Context\s+(\d{1,3})%\s+left\b/i.exec(statusLine);
  if (!barMatch) return null;

  const n = Number(barMatch[1]);
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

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
 * - Retries durable persistence (`state.persistDirty`) on later ticks if a
 *   transient write was dropped due to a busy lifecycle lock, without resending.
 */
export async function checkAndAutoprompt(
  agent: Agent,
  state: AutopromptState,
  opts?: {
    tmuxOutput?: string | null;
    persistFired?: PersistFiredFn;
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
    const rendered = renderAutoprompt(config.prompt, clampedPct);
    const highestCrossed = newlyCrossed[0];
    const result = await autopromptSenderCtx.fn(agent, rendered, {
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(highestCrossed !== undefined ? { threshold: highestCrossed } : {}),
      thresholds: newlyCrossed,
    });
    if (result.ok) {
      state.firedThresholds = nextFired;
      state.persistDirty = true;
      await flushAutopromptPersistence(state, opts?.persistFired);
      const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
      await logAgent(
        agentDir,
        `[autoprompt] sent prompt: remaining=${Math.round(clampedPct)}% crossed=${newlyCrossed.join(",")}`,
      );
    } else {
      // Enqueue failed — still commit any un-fired thresholds from context
      // recovery or session reset, but leave newlyCrossed unfired to retry.
      const recoveredOnly = new Set<number>();
      for (const t of state.firedThresholds) {
        if (clampedPct <= t) recoveredOnly.add(t);
      }
      if (sessionChanged || recoveredOnly.size !== state.firedThresholds.size) {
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
