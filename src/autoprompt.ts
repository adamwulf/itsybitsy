/**
 * Context-threshold autoprompt: sends an agent-type-configured prompt when an
 * agent's remaining context percentage crosses configured thresholds
 * (`autoprompt` + `autothreshold` in `~/.itsybitsy/agent-types/*.md`).
 */

import type { Agent } from "./agents";
import { loadAgentType, parseAutoThresholds, type ParseAutoThresholdsResult } from "./agent-types";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import {
  CLAUDE_CONTEXT_FILE,
  deleteClaudeContext,
  parseStatuslineContextRemaining,
  readClaudeContextRemaining,
  recordClaudeContextRemaining,
  type ClaudeContextRecord,
  type ParsedStatuslineContext,
} from "./claude-context";
import { isCoordinatorType, REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from "./coordinator-type-names";
import { logAgent } from "./agent-lifecycle";
import { agentOutboxDir } from "./outbox";
import { stripAnsi, stripTrailingBlanks } from "./parse-state";
import * as runtimeNames from "./runtime-names";
import { captureTmuxOutput } from "./tmux-poller";
import { InjectionContext } from "./types";

export {
  CLAUDE_CONTEXT_FILE,
  deleteClaudeContext,
  parseAutoThresholds,
  parseStatuslineContextRemaining,
  readClaudeContextRemaining,
  recordClaudeContextRemaining,
  type ClaudeContextRecord,
  type ParseAutoThresholdsResult,
  type ParsedStatuslineContext,
};

/** Resolved autoprompt configuration for an agent (after layer precedence). */
export interface AutopromptConfig {
  prompt: string;
  /** Deduplicated thresholds sorted descending (e.g. [50, 30, 20, 10]). */
  thresholds: number[];
}

/** Per-agent tracking for which context-left thresholds have fired in the current window. */
export interface AutopromptState {
  firedThresholds: Set<number>;
}

/** Create a fresh per-agent autoprompt state, optionally seeded from persisted transient state. */
export function createAutopromptState(initialFired?: readonly number[]): AutopromptState {
  const firedThresholds = new Set<number>();
  if (initialFired) {
    for (const t of initialFired) {
      if (typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 100) {
        firedThresholds.add(t);
      }
    }
  }
  return { firedThresholds };
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/**
 * Render an autoprompt template by replacing all `{CONTEXT}` placeholders with
 * the rounded integer remaining context percentage (0-100).
 */
export function renderAutoprompt(template: string, remainingPct: number): string {
  const formatted = String(Math.round(clampPct(remainingPct)));
  return template.replaceAll("{CONTEXT}", formatted);
}

/**
 * Parse remaining context percentage (0-100) from a Codex / Fugu / LM Studio
 * tmux capture's status footer. Only inspects the final two non-blank lines so
 * transcript text mentioning "context left" can never trigger false readings.
 */
export function parseCodexContextRemaining(tmuxOutput: string): number | null {
  if (!tmuxOutput) return null;
  const lines = stripTrailingBlanks(stripAnsi(tmuxOutput).split("\n"));
  const tail = lines.slice(-2);

  for (let i = tail.length - 1; i >= 0; i--) {
    const trimmed = tail[i]!.trim();
    if (!trimmed) continue;

    // Busy/queued composer footer: "tab to queue message      29% context left"
    const queuedMatch = /(?:^|\s{2})(\d{1,3})%\s+context left$/i.exec(trimmed);
    if (queuedMatch) {
      const n = Number(queuedMatch[1]);
      if (Number.isInteger(n) && n >= 0 && n <= 100) return n;
    }

    // Standard Codex status bar: "GPT-6.2-Astra high · Context 93% left · weekly 0% left"
    if (trimmed.includes("·")) {
      const barMatch = /\bContext\s+(\d{1,3})%\s+left\b/i.exec(trimmed);
      if (barMatch) {
        const n = Number(barMatch[1]);
        if (Number.isInteger(n) && n >= 0 && n <= 100) return n;
      }
    }
  }

  return null;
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

/**
 * Pure threshold evaluator: given the current remaining context percentage,
 * configured thresholds (descending), and previously fired thresholds:
 *   1. Clears any previously fired threshold that context has risen back above
 *      (`normalizedPct > t`), e.g. after compaction or `/clear`.
 *   2. Collects every threshold newly crossed (`normalizedPct <= t`) that is
 *      not already in `firedThresholds`.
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
  const normalizedPct = Math.round(clampPct(remainingPct));
  const nextFired = new Set<number>();

  // Keep only thresholds that remain crossed; any threshold context has risen
  // above (e.g. after compaction) is re-armed.
  for (const t of firedThresholds) {
    if (normalizedPct <= t) {
      nextFired.add(t);
    }
  }

  const newlyCrossed: number[] = [];
  for (const t of thresholds) {
    if (normalizedPct <= t && !nextFired.has(t)) {
      newlyCrossed.push(t);
      nextFired.add(t);
    }
  }

  const changed =
    nextFired.size !== firedThresholds.size ||
    Array.from(nextFired).some((t) => !firedThresholds.has(t));

  return { newlyCrossed, nextFired, changed };
}

/** Reader for an agent's current remaining context percentage (0-100) or null if unavailable. */
export type ContextRemainingReader = (agent: Agent, tmuxOutput?: string | null) => Promise<number | null>;

/** Default context-remaining reader across supported CLIs. */
export async function getAgentContextRemaining(
  agent: Agent,
  tmuxOutput?: string | null,
): Promise<number | null> {
  const cli = metadataCliOrClaude(agent.meta.model);
  if (cli === "claude") {
    try {
      const dir = agentOutboxDir(agent);
      return await readClaudeContextRemaining(dir);
    } catch {
      return null;
    }
  }
  if (isCodexBackedCli(cli)) {
    if (tmuxOutput != null) {
      return parseCodexContextRemaining(tmuxOutput);
    }
    const tmuxSession = agent.meta.tmux_session;
    if (!tmuxSession) return null;
    const captured = await captureTmuxOutput(tmuxSession, 30);
    return captured ? parseCodexContextRemaining(captured) : null;
  }
  return null;
}

/** Injectable context-remaining reader (overridable in tests). */
export const autopromptContextReaderCtx = new InjectionContext<ContextRemainingReader>(getAgentContextRemaining);

/** Injectable autoprompt config resolver (overridable in tests). */
export const autopromptConfigResolverCtx = new InjectionContext<typeof resolveAutopromptConfig>(resolveAutopromptConfig);

/** Sender signature for autoprompt delivery. */
export type AutopromptSender = (agent: Agent, message: string) => Promise<{ ok: boolean; stderr?: string }>;

async function defaultAutopromptSender(agent: Agent, message: string): Promise<{ ok: boolean; stderr?: string }> {
  const { sendMessage } = await import("./ib-commands");
  const { WATCHDOG_SENTINEL } = await import("./watchdog");
  return sendMessage(agent, message, { fromAgent: WATCHDOG_SENTINEL });
}

/** Injectable autoprompt sender (overridable in tests). */
export const autopromptSenderCtx = new InjectionContext<AutopromptSender>(defaultAutopromptSender);

/**
 * Check a single agent for autoprompt eligibility and send the rendered prompt
 * whenever remaining context crosses one or more configured thresholds.
 *
 * Only sends when the agent is `running` or `waiting` so completed, stopped,
 * compacting, or rate-limited agents are never woken or interrupted.
 */
export async function checkAndAutoprompt(
  agent: Agent,
  state: AutopromptState,
  opts?: {
    tmuxOutput?: string | null;
    persistFired?: (fired: number[]) => Promise<void>;
  },
): Promise<number | null> {
  if (agent.state !== "running" && agent.state !== "waiting") return null;

  const agentTypeName = agent.meta.agentType ?? (agent.meta.worker ? "worker" : "manager");
  const isCoordinator = isCoordinatorType(agentTypeName);
  const config = await autopromptConfigResolverCtx.fn(agentTypeName, isCoordinator);
  if (!config) return null;

  const remainingPct = await autopromptContextReaderCtx.fn(agent, opts?.tmuxOutput);
  if (remainingPct === null) return null;

  const normalizedPct = Math.round(clampPct(remainingPct));
  const { newlyCrossed, nextFired, changed } = evaluateAutopromptThresholds(
    normalizedPct,
    config.thresholds,
    state.firedThresholds,
  );

  if (newlyCrossed.length > 0) {
    const rendered = renderAutoprompt(config.prompt, normalizedPct);
    const result = await autopromptSenderCtx.fn(agent, rendered);
    if (result.ok) {
      state.firedThresholds = nextFired;
      if (opts?.persistFired) {
        await opts.persistFired(Array.from(nextFired).sort((a, b) => b - a));
      }
      const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
      await logAgent(
        agentDir,
        `[autoprompt] sent prompt: remaining=${normalizedPct}% crossed=${newlyCrossed.join(",")}`,
      );
    } else {
      // Delivery failed — still commit any un-fired thresholds from context
      // recovery, but leave newlyCrossed unfired so the next tick retries.
      const recoveredOnly = new Set<number>();
      for (const t of state.firedThresholds) {
        if (normalizedPct <= t) recoveredOnly.add(t);
      }
      if (recoveredOnly.size !== state.firedThresholds.size) {
        state.firedThresholds = recoveredOnly;
        if (opts?.persistFired) {
          await opts.persistFired(Array.from(recoveredOnly).sort((a, b) => b - a));
        }
      }
    }
    return normalizedPct;
  }

  if (changed) {
    state.firedThresholds = nextFired;
    if (opts?.persistFired) {
      await opts.persistFired(Array.from(nextFired).sort((a, b) => b - a));
    }
  }

  return normalizedPct;
}

/**
 * Check the system coordinator (`@system`) for autoprompt eligibility.
 * Resolves `system-coordinator` > `_all`, reads context from Claude's statusline
 * record in `coordinatorHome` (falling back to Codex footer parsing on
 * `tmuxOutput`), and delivers via `send`.
 */
export async function checkSystemCoordinatorAutoprompt(
  state: string,
  tmuxOutput: string | null,
  autopromptState: AutopromptState,
  opts: {
    coordinatorHome: string;
    send: (message: string) => Promise<{ ok: boolean; stderr?: string }>;
  },
): Promise<number | null> {
  if (state !== "running" && state !== "waiting") return null;

  const config = await autopromptConfigResolverCtx.fn(SYSTEM_COORDINATOR_TYPE, true);
  if (!config) return null;

  let remainingPct = await readClaudeContextRemaining(opts.coordinatorHome);
  if (remainingPct === null && tmuxOutput) {
    remainingPct = parseCodexContextRemaining(tmuxOutput);
  }
  if (remainingPct === null) return null;

  const normalizedPct = Math.round(clampPct(remainingPct));
  const { newlyCrossed, nextFired, changed } = evaluateAutopromptThresholds(
    normalizedPct,
    config.thresholds,
    autopromptState.firedThresholds,
  );

  if (newlyCrossed.length > 0) {
    const rendered = renderAutoprompt(config.prompt, normalizedPct);
    const result = await opts.send(rendered);
    if (result.ok) {
      autopromptState.firedThresholds = nextFired;
    } else {
      const recoveredOnly = new Set<number>();
      for (const t of autopromptState.firedThresholds) {
        if (normalizedPct <= t) recoveredOnly.add(t);
      }
      autopromptState.firedThresholds = recoveredOnly;
    }
    return normalizedPct;
  }

  if (changed) {
    autopromptState.firedThresholds = nextFired;
  }

  return normalizedPct;
}
