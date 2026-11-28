/**
 * The info panel's live fields of one agent (SPEC §11.4): its process lights
 * (CLI, Watchdog, Tmux) and its Git Status line. A local agent's panel
 * computes them on this machine; a paired machine's agent gets them from the
 * `agent-probe` op, which its own machine answers with this same code
 * (plan Phase 9, SPEC §20.4).
 */

import {
  isPidAliveCtx, isPidAliveSinceCtx, pidAliveSincePrecheck, pidStartAllows, readCachedProcessStart, type Agent,
} from "./agents";
import type { WorktreeCleanliness } from "./git-status";
import type { PathsConfig } from "./sandbox";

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
 * The lights an `agent-probe` reply carries: {@link ProcessLights}, except
 * that the CLI's is null (unknown, grey) when its machine could not read the
 * CLI's start time before the probe was stopped.
 */
export interface ProbeLights {
  cli: boolean | null;
  watchdog: boolean;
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

/** An `agent-probe` reply: the lights, the Git Status line and the path lists its machine computed. */
export interface AgentProbe {
  lights: ProbeLights;
  git: GitStatusProbe;
  /**
   * The info panel's three path lists: from the host's reader, the agent's
   * resolved `meta.paths` (`resolvePathsConfig`); as the reply carries them,
   * cut to what the panel's `Paths ro:`, `Paths rw:` and `Paths deny:` lines
   * can show (`pathsProjection`).
   */
  paths: PathsConfig;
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
  const claudePid = cliPid(agent);
  const cli = !isNaN(claudePid) && isPidAliveSinceCtx.fn(claudePid, agent.meta.claude_pid_epoch);
  return { cli, watchdog: watchdogLight(agent), tmux: tmuxLight(agent, liveTmuxSessions) };
}

/** The agent CLI's PID (`claude_pid`), NaN when it has none. */
const cliPid = (agent: Agent): number => agent.meta.claude_pid ? parseInt(agent.meta.claude_pid, 10) : NaN;

/** The Watchdog light: its PID alive. */
function watchdogLight(agent: Agent): boolean {
  // Watchdogs launched through the unsandboxed tmux server do not expose an
  // immediate child PID to the invoking process. Their self-written
  // transient PID is authoritative for liveness everywhere else; retain the
  // durable field only as a compatibility fallback for older agents/tests.
  const watchdogPid = agent.meta.watchdog_pid ?? agent.transient?.watchdog_pid;
  return typeof watchdogPid === "number" && isPidAliveCtx.fn(watchdogPid);
}

/** The Tmux light: the agent's session among `liveTmuxSessions`. */
function tmuxLight(agent: Agent, liveTmuxSessions: ReadonlySet<string>): boolean {
  const tmuxSession = agent.meta.tmux_session;
  return !!tmuxSession && liveTmuxSessions.has(tmuxSession);
}

/**
 * A bounded read of a process's start time: `{ value }` as
 * `parseProcessStart` reads it (null when it is unavailable), or null when
 * the read was stopped before it finished, so the start time is unknown.
 */
export type ProcessStartRead = (pid: number) => Promise<{ value: number | null } | null>;

/**
 * The process lights of `agent` as {@link agentProcessLights} computes them,
 * for a paired machine's `agent-probe` (SPEC §20.4), with no synchronous
 * spawn. The CLI light follows the same rule (isPidAliveSince in agents.ts):
 * the PID alive, and with a PID-write epoch, a start time within its margin
 * or unknown. The start time comes from the shared process-start cache while
 * it is fresh, and only on a miss from `readStart`, which the host bounds.
 * When that read was stopped, the light is null (unknown). The Watchdog and
 * Tmux lights are read after it, the latter from `liveTmuxSessions()` as it
 * is then.
 */
export async function probeProcessLights(agent: Agent, liveTmuxSessions: () => ReadonlySet<string>,
  readStart: ProcessStartRead): Promise<ProbeLights> {
  const claudePid = cliPid(agent);
  let cli: boolean | null = false;
  if (!isNaN(claudePid)) {
    const check = pidAliveSincePrecheck(claudePid, agent.meta.claude_pid_epoch);
    if ("alive" in check) cli = check.alive;
    else {
      const start = readCachedProcessStart(claudePid) ?? await readStart(claudePid);
      cli = start === null ? null : pidStartAllows(start.value, check.epoch);
    }
  }
  return { cli, watchdog: watchdogLight(agent), tmux: tmuxLight(agent, liveTmuxSessions()) };
}

/** The branch an agent's commits are counted from: its manager's, else `main` (the `ib status` parent rule). */
export function agentParentBranch(agent: Agent): string {
  return agent.meta.manager ? `agent/${agent.meta.manager}` : "main";
}
