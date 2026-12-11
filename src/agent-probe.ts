/**
 * The info panel's live fields of one agent (SPEC §11.4): its process lights
 * (CLI, Watchdog, Tmux, Sandbox proxy), its Git Status line and its Paths lines. A local
 * agent's panel computes them on this machine; a paired machine's agent gets
 * them from the `agent-probe` op, which its own machine answers with this
 * same code (plan Phase 9, SPEC §20.4).
 */

import { truncateToWidth } from "@mariozechner/pi-tui";
import {
  isPidAliveCtx, isPidAliveSinceCtx, pidAliveSincePrecheck, pidStartAllows, readCachedProcessStart, type Agent,
} from "./agents";
import type { WorktreeCleanliness } from "./git-status";
import type { PathsConfig } from "./sandbox";
import { kernelSandboxStatus } from "./agent-cli";

export interface ProcessDetails {
  cliPid?: number;
  watchdogPid?: number;
  tmuxPanePid?: number;
  proxyPid?: number;
  /** Whether the recorded sandbox proxy PID is alive, when checked. */
  proxy?: boolean;
}

/** Agent records and tmux observations published together by the watcher. */
export interface AgentProcessSnapshot {
  agents: readonly Agent[];
  liveTmuxSessions: ReadonlySet<string>;
  tmuxPanePids?: ReadonlyMap<string, number>;
}

/**
 * The label of each of the info panel's Paths lines, which draws a non-empty
 * list as `<label>: <entries joined with PATHS_ENTRY_SEPARATOR>`.
 */
export const PATHS_LINE_LABELS: Readonly<Record<keyof PathsConfig, string>> = {
  allowRead: "Paths ro",
  allowWrite: "Paths rw",
  deny: "Paths deny",
};

/** What the info panel draws between the entries of a Paths line. */
export const PATHS_ENTRY_SEPARATOR = ", ";

/**
 * The widest the info panel is drawn, in terminal cells: the widest sidebar
 * (MAX_SIDEBAR in src/tui/sidebar.ts; a test keeps the two equal).
 */
export const INFO_PANEL_MAX_CELLS = 120;
/** The most entries of each list a path projection measures. */
export const PEER_PATHS_MAX_ENTRIES = 32;
/** The most code points of each list's entries (separators not counted) a path projection measures. */
export const PEER_PATHS_MAX_CODE_POINTS = 1024;

/** An entry with its control and format characters (`\p{Cc}`, `\p{Cf}`) dropped, as text from a peer is drawn. */
const cleanEntry = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "");

/** The first `max` code points of `text`, how many that is, and whether any were left out. */
function codePointPrefix(text: string, max: number): { text: string; length: number; cut: boolean } {
  // Each code point is one or two UTF-16 units, so only the head can hold the
  // first `max` of them; a pair split at its end is past them.
  const points = Array.from(text.slice(0, 2 * max));
  if (points.length <= max && text.length <= 2 * max) return { text, length: points.length, cut: false };
  const kept = points.slice(0, max);
  return { text: kept.join(""), length: kept.length, cut: true };
}

/** `truncateToWidth`'s reset, which it appends to a line it cuts. */
const TRUNCATE_RESET = "\x1b[0m";

/**
 * One Paths line's list as the `agent-probe` reply carries it: what the
 * widest panel shows of `label`'s line, split back into its entries (see
 * {@link pathsProjection}). `truncate` is the renderer's `truncateToWidth`;
 * tests replace it.
 */
export function projectPathList(label: string, list: readonly string[],
  truncate: (text: string, width: number, ellipsis: string) => string = truncateToWidth): string[] {
  // 1–2. Clean each entry, then bound the work before measuring.
  const entries: string[] = [];
  let room = PEER_PATHS_MAX_CODE_POINTS;
  for (const entry of list) {
    if (entries.length === PEER_PATHS_MAX_ENTRIES || (room === 0 && entries.length > 0)) break;
    const prefix = codePointPrefix(cleanEntry(entry), room);
    entries.push(prefix.text);
    room -= prefix.length;
    if (prefix.cut) break;
  }
  if (entries.length === 0) return [];
  // 3. The line the widest panel draws, cut where the renderer cuts it.
  const head = `${label}: `;
  const line = head + entries.join(PATHS_ENTRY_SEPARATOR);
  const cut = truncate(line, INFO_PANEL_MAX_CELLS, "");
  const shown = cut.endsWith(TRUNCATE_RESET) && cut !== line ? cut.slice(0, -TRUNCATE_RESET.length) : cut;
  // The cleaned line has no escape of its own, so the cut is a prefix of it.
  // Should pi-tui ever return anything else, send nothing that may not show.
  if (!line.startsWith(shown)) return [""];
  // 4–5. Split what shows after the label back on the entries' own boundaries.
  const body = shown.slice(head.length);
  const kept: string[] = [];
  let at = 0;
  for (const entry of entries) {
    if (kept.length > 0) {
      const separator = body.slice(at, at + PATHS_ENTRY_SEPARATOR.length);
      if (separator.length < PATHS_ENTRY_SEPARATOR.length) {
        // The cut falls inside the separator: what shows of it ends the previous entry.
        kept[kept.length - 1] += separator;
        break;
      }
      at += separator.length;
    }
    const shownOfEntry = body.slice(at, at + entry.length);
    kept.push(shownOfEntry);
    at += shownOfEntry.length;
    if (shownOfEntry.length < entry.length) break;
  }
  // 6. A non-empty list stays non-empty, so the panel draws its line.
  return kept.length > 0 ? kept : [""];
}

/**
 * The info panel's path lists as the `agent-probe` reply carries them (SPEC
 * §20.4): no more than the widest panel shows. For each list:
 * 1. each entry's control and format characters are dropped;
 * 2. at most {@link PEER_PATHS_MAX_ENTRIES} entries and
 *    {@link PEER_PATHS_MAX_CODE_POINTS} code points are kept, a work and size
 *    bound before measuring (the entry that crosses it is cut);
 * 3. the panel's line, `<label>: <entries>`, is cut to
 *    {@link INFO_PANEL_MAX_CELLS} terminal cells with the renderer's own
 *    `truncateToWidth`;
 * 4. what shows after the label is split back on the entries' boundaries:
 *    each entry that shows whole, then the one the cut falls in as its shown
 *    part, which may be empty;
 * 5. a cut inside a separator ends the previous entry with what shows of it
 *    (`,`), so the joined lists are exactly the shown text;
 * 6. a non-empty list keeps at least one entry, even one that shows as "".
 * The host applies it to the agent's resolved `meta.paths`, and the receiver
 * again to what it received; applying it twice changes nothing.
 */
export function pathsProjection(paths: PathsConfig): PathsConfig {
  return {
    allowRead: projectPathList(PATHS_LINE_LABELS.allowRead, paths.allowRead),
    allowWrite: projectPathList(PATHS_LINE_LABELS.allowWrite, paths.allowWrite),
    deny: projectPathList(PATHS_LINE_LABELS.deny, paths.deny),
  };
}

/** Whether each of an agent's processes is alive: the info panel's green or red lights. */
export interface ProcessLights extends ProcessDetails {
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
export interface ProbeLights extends Omit<ProcessLights, "cli"> {
  cli: boolean | null;
}

/**
 * The Git Status line's inputs (SPEC §11.4): whether the worktree has
 * uncommitted work, its short HEAD hash and the commits on HEAD since its
 * merge base with the agent's review base. Each is null while unknown.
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
 * the watchdog's observed PID and whether it is alive, and the tmux session
 * among `liveTmuxSessions`, plus the recorded sandbox proxy PID's liveness.
 */
export function agentProcessLights(agent: Agent, liveTmuxSessions: ReadonlySet<string>, panePid?: number): ProcessLights {
  const claudePid = cliPid(agent);
  const cli = !isNaN(claudePid) && isPidAliveSinceCtx.fn(claudePid, agent.meta.claude_pid_epoch);
  const identity = watchdogIdentity(agent);
  const watchdog = identity !== null && isPidAliveSinceCtx.fn(identity.watchdogPid, identity.epoch);
  const tmux = tmuxLight(agent, liveTmuxSessions);
  return { cli, watchdog, tmux, ...observedProcessDetails(agent, claudePid, identity?.watchdogPid, tmux ? panePid : undefined) };
}

/** The agent CLI's PID (`claude_pid`), NaN when it has none. */
function cliPid(agent: Agent): number {
  const raw = agent.meta.claude_pid;
  const value = raw && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return isProcessPid(value) ? value : NaN;
}

/** A positive PID representable by the OS's signed 32-bit pid_t. */
export const isProcessPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;

function observedProcessDetails(agent: Agent, cli: number, watchdog: number | undefined, pane: number | undefined): ProcessDetails {
  const proxyPid = agent.meta.sandbox_proxy_pid;
  return {
    ...(isProcessPid(cli) && { cliPid: cli }),
    ...(watchdog !== undefined && { watchdogPid: watchdog }),
    ...(isProcessPid(pane) && { tmuxPanePid: pane }),
    ...(kernelSandboxStatus(agent.meta) === "enabled" && isProcessPid(proxyPid) && { proxyPid, proxy: isPidAliveCtx.fn(proxyPid) }),
  };
}

/** Keep the PID and epoch together so the check uses the observation shown in the row. */
function watchdogIdentity(agent: Agent): { watchdogPid: number; epoch?: number } | null {
  // The watchdog writes its own PID. Older agents may only have the launch PID.
  const transient = agent.transient;
  if (transient && isProcessPid(transient.watchdog_pid)) {
    return { watchdogPid: transient.watchdog_pid, epoch: transient.watchdog_pid_epoch };
  }
  return isProcessPid(agent.meta.watchdog_pid) ? { watchdogPid: agent.meta.watchdog_pid } : null;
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
 * Apply the local PID identity rule with the peer probe's bounded start-time
 * read. Null means the PID is alive and the read stopped before it finished.
 */
async function probePid(pid: number, epoch: number | undefined, readStart: ProcessStartRead): Promise<boolean | null> {
  if (Number.isNaN(pid)) return false;
  const check = pidAliveSincePrecheck(pid, epoch);
  if ("alive" in check) return check.alive;
  const start = readCachedProcessStart(pid) ?? await readStart(pid);
  return start === null ? null : pidStartAllows(start.value, check.epoch);
}

/** Probe the local panel's lights with bounded process-start reads and the latest tmux session set. */
export async function probeProcessLights(agent: Agent, liveTmuxSessions: ReadonlySet<string>,
  readStart: ProcessStartRead, panePid?: number): Promise<ProbeLights> {
  const identity = watchdogIdentity(agent);
  const pid = cliPid(agent);
  const [cli, watchdog] = await Promise.all([
    probePid(pid, agent.meta.claude_pid_epoch, readStart),
    identity ? probePid(identity.watchdogPid, identity.epoch, readStart) : false,
  ]);
  const tmux = tmuxLight(agent, liveTmuxSessions);
  // An unavailable start time still allows a live PID. Recheck it because
  // the CLI's start-time read can outlast the watchdog's identity check.
  const watchdogAlive = identity !== null && watchdog !== false && isPidAliveCtx.fn(identity.watchdogPid);
  return {
    cli,
    watchdog: watchdogAlive,
    tmux,
    ...observedProcessDetails(agent, pid, identity?.watchdogPid, tmux ? panePid : undefined),
  };
}
