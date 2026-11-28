/**
 * The info panel's live fields of one agent (SPEC §11.4): its process lights
 * (CLI, Watchdog, Tmux) and its Git Status line. A local agent's panel
 * computes them on this machine; a paired machine's agent gets them from the
 * `agent-probe` op, which its own machine answers with this same code
 * (plan Phase 9, SPEC §20.4).
 */

import { isPidAliveCtx, isPidAliveSinceCtx, type Agent } from "./agents";
import type { WorktreeCleanliness } from "./git-status";

/** Whether each of an agent's processes is alive: the info panel's green or red lights. */
export interface ProcessLights {
  /** The agent CLI's process (`claude_pid`, written by every CLI's spawn), checked against its PID-write time. */
  cli: boolean;
  /** The agent's watchdog process. */
  watchdog: boolean;
  /** The agent's tmux session is among the live ones. */
  tmux: boolean;
}

/**
 * The Git Status line's inputs (SPEC §11.4): whether the worktree has
 * uncommitted work, its short HEAD hash and the commits on HEAD since its
 * merge base with the parent branch. Each is null while unknown.
 */
export interface GitStatusProbe {
  cleanliness: WorktreeCleanliness;
  head: string | null;
  commits: number | null;
}

/** An `agent-probe` reply: the lights and the Git Status line its machine computed. */
export interface AgentProbe {
  lights: ProcessLights;
  git: GitStatusProbe;
}

/** The longest HEAD hash an `agent-probe` reply may carry: a SHA-256 object name in full. */
export const MAX_GIT_HEAD_CHARS = 64;

/**
 * The process lights of `agent` now, as the local info panel draws them:
 * the CLI's PID alive and started no later than its PID-write time allows,
 * the watchdog's PID alive (the self-written transient PID when the durable
 * one is unset), and the tmux session among `liveTmuxSessions`.
 */
export function agentProcessLights(agent: Agent, liveTmuxSessions: ReadonlySet<string>): ProcessLights {
  const claudePid = agent.meta.claude_pid ? parseInt(agent.meta.claude_pid, 10) : NaN;
  const cli = !isNaN(claudePid) && isPidAliveSinceCtx.fn(claudePid, agent.meta.claude_pid_epoch);
  // Watchdogs launched through the unsandboxed tmux server do not expose an
  // immediate child PID to the invoking process. Their self-written
  // transient PID is authoritative for liveness everywhere else; retain the
  // durable field only as a compatibility fallback for older agents/tests.
  const watchdogPid = agent.meta.watchdog_pid ?? agent.transient?.watchdog_pid;
  const watchdog = typeof watchdogPid === "number" && isPidAliveCtx.fn(watchdogPid);
  const tmuxSession = agent.meta.tmux_session;
  const tmux = !!tmuxSession && liveTmuxSessions.has(tmuxSession);
  return { cli, watchdog, tmux };
}

/** The branch an agent's commits are counted from: its manager's, else `main` (the `ib status` parent rule). */
export function agentParentBranch(agent: Agent): string {
  return agent.meta.manager ? `agent/${agent.meta.manager}` : "main";
}
