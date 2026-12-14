/**
 * The right-pane reads of a paired machine's agent (plan Phase 8, SPEC §20.4):
 * DIFF, STATUS, the three tail logs and DENIALS, each computed on the host by
 * the code its own local pane mode uses; and the info panel's probe (plan
 * Phase 9): the process lights, the Git Status line and the path lists.
 *
 * This module holds the shapes both ends share, and the host's readers: what
 * `ib watch` gives the responder, each returning what the local loader has.
 * A peer's request must cost the host bounded work, and the requester's
 * timeout stops nothing here, so each reader keeps its own deadline and
 * bounds, and a read failure is an error, not a placeholder. The responder
 * passes each reader its connection's signal: a disconnect stops the work.
 * The responder's op entries in peer-link.ts clean and cap that for the wire,
 * where they encode it; the dialer side (`request…` in peer-link.ts,
 * `PeerService.fetch…` in service.ts) reads it back.
 */

import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { probeProcessLights, type AgentProbe, type AgentProcessSnapshot, type ProcessStartRead } from "../agent-probe";
import {
  agentStorageDir, agentWorktreePath, matchDenial, parseProcessStart, processStartCommand, processStartEnv, readLogTail,
  type Agent, type DenialEntry, type LogWindow,
} from "../agents";
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { checkWorktreeCleanliness, getAgentCommitCount, getWorktreeHead, gitStatusSpawnCtx, type GitStatusRunner } from "../git-status";
import { diffAgent, diffStatusSpawnCtx, statusAgent, type DiffStatusRunner, type IbCommandResult } from "../ib-commands";
import { resolvePathsConfig } from "../sandbox";
import type { SpawnFn, SpawnResult } from "../types";
import { PEER_MAX_REPLY_BYTES } from "./transfer-limits";

/** The closed set of log files the `agent-log` op reads. The host maps each to its file; a peer never names a path. */
export const PEER_LOG_FILES = ["agent-log", "watchdog-log", "proxy-log"] as const;
export type PeerLogFile = (typeof PEER_LOG_FILES)[number];

/** Each log the op reads, by the file name in the agent's storage dir (the local tail-log modes' files). */
export const PEER_LOG_FILE_NAMES: Readonly<Record<PeerLogFile, string>> = {
  "agent-log": "agent.log",
  "watchdog-log": "watchdog.log",
  "proxy-log": "sandbox-proxy.log",
};

/**
 * The inclusive bounds of each window input of an `agent-log` read. The host
 * refuses a value outside them; the dialer clamps its own values into them.
 * Together they ask for at most 5,000 lines (`readAgentFileWindow` reads 200
 * bytes per line, so about 1 MB).
 */
export const PEER_LOG_WINDOW_LIMITS = {
  rows: { min: 1, max: 1000 },
  scrollOffset: { min: 0, max: 2000 },
  bufferRows: { min: 0, max: 2000 },
} as const;

/** The window inputs of an `agent-log` read: `readAgentFileWindow`'s options. */
export interface PeerLogWindowRequest {
  rows: number;
  scrollOffset: number;
  bufferRows: number;
}

/** A log window as `readAgentFileWindow` returns it, its lines cleaned for display. `fileState` is null where the local one is unset. */
export interface PeerLogWindow {
  lines: string[];
  fileSize: number;
  atTop: boolean;
  isPlaceholder: boolean;
  fileState: "missing" | "empty" | null;
}

/**
 * An `agent-log` reply: the file's size (`statAgentFileSize`: null when it
 * does not exist), and the window when the request asked for one, else null.
 */
export interface PeerLogReply {
  size: number | null;
  window: PeerLogWindow | null;
}

/** The most denial entries one `agent-denials` reply carries (the newest ones). */
export const MAX_PEER_DENIALS = 2000;

/**
 * An `agent-denials` reply, and what the host's scan returns: `parseDenials`'
 * rule over the host's whole `agent.log`. `total` counts every entry it found
 * and `alerts` the `[SandboxCollector]` entries among them; `denials` is the
 * newest of them, in log order, cut to {@link MAX_PEER_DENIALS} and to the
 * reply's byte cap.
 */
export interface PeerDenials {
  total: number;
  alerts: number;
  denials: DenialEntry[];
}

/** A `[SandboxCollector]` entry among the denials: the local DENIALS header counts these as collector alerts. */
export const isCollectorAlert = (line: string): boolean => /^\[[^\]]+\] \[SandboxCollector\]/.test(line);

/**
 * Whether a paired machine sees this agent: the `agents` reply lists it
 * (`toRemoteAgents`), so it has a readable record and is not the system
 * coordinator. The reads serve only these agents.
 */
export function isSharedAgent(agent: Agent): boolean {
  return !agent.metadataError && agent.meta.agentType !== SYSTEM_COORDINATOR_TYPE;
}

/**
 * The agent a read names: a shared agent with exactly this id in the repo of
 * this registry name, its case ignored. A wrong repo and an unknown agent get
 * the same refusal. A peer's snapshot (remote-snapshot.ts) resolves its agent
 * the same way.
 */
export function findSharedAgent(agents: readonly Agent[], repo: string, id: string): Agent {
  const registryName = repo.toLowerCase();
  const agent = agents.find(a => a.id === id && a.repoRegistryName.toLowerCase() === registryName && isSharedAgent(a));
  if (!agent) throw new Error("Agent not found");
  return agent;
}

/**
 * A DIFF or STATUS read: the pane's text, and whether the output of any git
 * command it ran was cut at the collection bound. A cut output is kept up to
 * its last whole line, and the op ends a cut text with its cut line.
 */
export interface AgentTextRead {
  text: string;
  cut: boolean;
}

/** `bytes` up to its last line break, as text: no partial last line. */
const wholeLines = (bytes: Uint8Array): string => new TextDecoder().decode(bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1));

/** The host's deadline for a whole DIFF or STATUS read: under the requester's 30 s, so its refusal still arrives. */
export const PEER_GIT_DEADLINE_MS = 25_000;

/** The bounds of a host DIFF, STATUS or probe read. Tests shrink them. */
export interface GitReadBounds {
  /** One deadline for the whole read, every git command it runs included. */
  deadlineMs: number;
  /** The most bytes kept of each command's stdout, and of its stderr. */
  maxBytes: number;
  /**
   * Starts each git command. When unset, the spawn runner of the local code
   * the read matches: `diffStatusSpawnCtx`'s for DIFF and STATUS,
   * `gitStatusSpawnCtx`'s for the probe.
   */
  spawn?: SpawnFn;
  /**
   * Test seam: arms the read's deadline, calling `fire` once `ms`
   * (`deadlineMs`) have passed, and returns its cancel. A test that needs the
   * read to reach a given point first fires it itself once it has. When unset,
   * a `setTimeout` of `ms`.
   */
  deadlineTimer?: DeadlineTimer;
  /** Test seam: {@link GIT_GROUP_EXIT_WAIT_MS} when unset. */
  groupExitWaitMs?: number;
}

/** Arms a deadline of `ms`, calling `fire` when it passes; returns its cancel. */
export type DeadlineTimer = (ms: number, fire: () => void) => () => void;

/** The deadline every read uses outside tests: a `setTimeout`. A remote snapshot's whole-op deadline uses it too (remote-snapshot.ts). */
export const realDeadlineTimer: DeadlineTimer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

const GIT_READ_BOUNDS: GitReadBounds = { deadlineMs: PEER_GIT_DEADLINE_MS, maxBytes: PEER_MAX_REPLY_BYTES };

/** How long a stop waits, once git is reaped, for the rest of its process group (the helpers it started) to be gone. */
export const GIT_GROUP_EXIT_WAIT_MS = 2_000;

/**
 * SIGKILL the process group `proc` leads (it was spawned `detached`), then
 * `proc` itself, for a spawn that gave it no group of its own.
 */
function killProcessGroup(proc: SpawnResult): void {
  if (proc.pid !== undefined) {
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* no such group: it is gone, or the spawn made none */ }
  }
  proc.kill?.("SIGKILL");
}

/** Whether the process group `pgid` has a member left (EPERM: one this process may not signal). */
function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/** Wait until the process group `pgid` is gone, or `ms` passed. */
async function processGroupGone(pgid: number, ms: number): Promise<void> {
  const until = performance.now() + ms;
  while (processGroupAlive(pgid) && performance.now() < until) await Bun.sleep(10);
}

/**
 * One command run by {@link BoundedGit.runBounded}: its outputs (each kept
 * up to the bound, trimmed unless asked raw), its exit code, which of its
 * streams went past the bound, and whether the read was halted while it ran.
 */
export interface BoundedRun {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Its stdout went past the bound, and the command was stopped there. */
  stdoutCut: boolean;
  /** Its stdout or its stderr went past the bound, and the command was stopped there. */
  cut: boolean;
  /** The read was halted (the deadline, a disconnect) before the command was done. */
  halted: boolean;
}

/** One command run by {@link BoundedGit.runBinary}: a {@link BoundedRun} whose stdout is its raw bytes, kept up to that run's own bound. */
export interface BinaryRun extends Omit<BoundedRun, "stdout"> {
  stdout: Buffer;
}

/** One output stream as {@link BoundedGit} read it: its bytes up to the bound, whether it went past it, and whether it ended after the command was stopped. */
interface CollectedStream {
  bytes: Buffer;
  cut: boolean;
  afterStop: boolean;
}

/**
 * A stream's text for a {@link BoundedRun}, trimmed unless `raw`. A stream
 * cut at the bound, or one that ended after the command was stopped (the
 * other stream's bound, a halt), keeps only its whole lines, so a cut
 * command's partial lines are dropped where they were cut.
 */
function streamText({ bytes, cut, afterStop }: CollectedStream, raw = false): string {
  const text = cut || afterStop ? wholeLines(bytes) : new TextDecoder().decode(bytes);
  return raw ? text : text.trim();
}

/**
 * The runner a host DIFF, STATUS or probe read gives its git commands, and
 * the probe its `ps` (SPEC §20.4 "Agent right-pane reads", "Agent probe").
 * Each command runs in its
 * own process group, so stopping it stops what git started too: an external
 * diff, a textconv filter, an fsmonitor hook, a submodule's git. It keeps at
 * most `maxBytes` of each command's stdout and of its stderr: past that it
 * stops reading, kills the group and records `cut`. Several commands can run
 * at once (the probe's three); {@link halt} (the deadline, a disconnect)
 * kills every running command's group and makes every later command fail
 * without starting. Every stop waits for git's exit and then for its group
 * to be gone, the latter at most {@link GIT_GROUP_EXIT_WAIT_MS}.
 * {@link runBinary} is the same run for a command whose stdout is bytes, not
 * text (the `agent-diff` patches, agent-diff.ts), with its own stdout bound.
 * A peer's snapshot runs its tmux capture through one too, its output raw
 * (remote-snapshot.ts).
 */
export class BoundedGit {
  cut = false;
  halted = false;
  /** Each running command's stop: its group killed, its streams cancelled, git reaped and the group gone. */
  private readonly running = new Set<() => Promise<void>>();

  constructor(private readonly maxBytes: number, private readonly spawn: SpawnFn,
    private readonly groupExitWaitMs = GIT_GROUP_EXIT_WAIT_MS) {}

  /** DIFF's and STATUS's runner: a command the read's halt stopped fails the read. */
  readonly run: DiffStatusRunner = async cmd => {
    const { stdout, stderr, exitCode, halted } = await this.runBounded(cmd);
    if (halted) throw new Error("The read was stopped");
    return { stdout, stderr, exitCode };
  };

  /**
   * Run `cmd` under the bounds, with `env` as its whole environment when
   * given. Its outputs are trimmed unless `raw`. Throws, starting nothing,
   * once the read is halted, and when an output stream fails.
   */
  async runBounded(cmd: string[], env?: NodeJS.ProcessEnv, raw = false): Promise<BoundedRun> {
    const { stdout, stderr, exitCode, halted } = await this.exec(cmd, env, this.maxBytes);
    return {
      stdout: streamText(stdout, raw), stderr: streamText(stderr, raw), exitCode,
      stdoutCut: stdout.cut, cut: stdout.cut || stderr.cut, halted,
    };
  }

  /**
   * {@link runBounded} for a command whose stdout is bytes: its stdout raw,
   * up to `maxStdoutBytes` (one byte more stops the command, as the bound
   * does), its stderr as text under the read's bound.
   */
  async runBinary(cmd: string[], maxStdoutBytes: number): Promise<BinaryRun> {
    const { stdout, stderr, exitCode, halted } = await this.exec(cmd, undefined, maxStdoutBytes);
    return {
      stdout: stdout.bytes, stderr: streamText(stderr), exitCode,
      stdoutCut: stdout.cut, cut: stdout.cut || stderr.cut, halted,
    };
  }

  /** The shared body of {@link runBounded} and {@link runBinary}: both streams collected, stdout up to `maxStdoutBytes`. */
  private async exec(cmd: string[], env: NodeJS.ProcessEnv | undefined, maxStdoutBytes: number) {
    if (this.halted) throw new Error("The read was stopped");
    const proc = this.spawn(cmd, { stdout: "pipe", stderr: "pipe", detached: true, ...(env ? { env } : {}) });
    const readers = [proc.stdout?.getReader(), proc.stderr?.getReader()];
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> => stopping ??= (async () => {
      killProcessGroup(proc);
      for (const reader of readers) reader?.cancel().catch(() => {});
      await proc.exited;
      if (proc.pid !== undefined) await processGroupGone(proc.pid, this.groupExitWaitMs);
    })();
    this.running.add(stop);
    try {
      const stopped = () => stopping !== undefined;
      const [stdout, stderr] = await Promise.all([
        this.collect(readers[0], maxStdoutBytes, stop, stopped),
        this.collect(readers[1], this.maxBytes, stop, stopped),
      ]).catch(async (err: unknown) => {
        // A failed output stream fails the read, with its group stopped and gone all the same.
        await stop();
        throw err;
      });
      // A command stopped at the cap: its group is gone before the read goes on.
      await stopping;
      const exitCode = await proc.exited;
      return { stdout, stderr, exitCode, halted: this.halted };
    } finally {
      this.running.delete(stop);
    }
  }

  /**
   * One output stream, up to `maxBytes`. One byte more stops the command and
   * marks the read cut. A text run keeps a stopped command's output only up
   * to its last line break ({@link streamText}): the stream that went over
   * the cap, and the other one, which the stop cancels while it may still be
   * open (the other stream's cap, a halt). So a cut command's outputs end on
   * a whole line wherever they sit in the pane's text.
   */
  private async collect(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> } | undefined, maxBytes: number,
    stop: () => unknown, stopped: () => boolean): Promise<CollectedStream> {
    if (!reader) return { bytes: Buffer.alloc(0), cut: false, afterStop: false };
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = maxBytes - size;
      if (value.length > room) {
        chunks.push(value.subarray(0, room));
        this.cut = true;
        stop();
        return { bytes: Buffer.concat(chunks), cut: true, afterStop: true };
      }
      chunks.push(value);
      size += value.length;
    }
    // A stream that ends after the stop was cancelled, maybe mid-line. One
    // that ended on its own just before it ends on a line break, as git's
    // output does, and loses nothing here.
    return { bytes: Buffer.concat(chunks), cut: false, afterStop: stopped() };
  }

  /** The deadline or a disconnect: no command starts after this, and every running one's group is killed and gone. */
  async halt(): Promise<void> {
    this.halted = true;
    await Promise.all([...this.running].map(stop => stop()));
  }
}

/** What a host read takes besides its target. */
export interface HostReadOptions {
  /** The connection's signal (`PeerOpContext.signal`): its abort, a disconnect, stops the read. */
  signal?: AbortSignal;
}

/** What a host DIFF, STATUS or probe read takes besides its target. */
export interface GitReadOptions extends HostReadOptions {
  /** The read's bounds: {@link GIT_READ_BOUNDS} for DIFF and STATUS, {@link PROBE_BOUNDS} for the probe, when unset. */
  bounds?: GitReadBounds;
}

/**
 * `read` with one {@link BoundedGit} under `bounds` (`spawn` when the bounds
 * name none), refused at the deadline or a disconnect. At the deadline, and
 * when `signal` aborts (the requester disconnected), the read halts: every
 * running git's group is killed and gone, no other command starts, and the
 * read is refused, whatever it has so far: with `timedOut`, or with the
 * signal's reason, which the responder answers with nothing. DIFF and STATUS
 * ({@link readBoundedGitText}) and the `agent-diff` capture (agent-diff.ts)
 * run their git under it.
 */
export async function runBoundedGitRead<T>(bounds: GitReadBounds, spawn: SpawnFn, signal: AbortSignal | undefined,
  timedOut: () => Error, read: (git: BoundedGit) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const git = new BoundedGit(bounds.maxBytes, bounds.spawn ?? spawn, bounds.groupExitWaitMs);
  const halted = Promise.withResolvers<never>();
  halted.promise.catch(() => {});
  /** Halt the read, then refuse it with `reason` once the running git's group is gone. The first reason wins. */
  const halt = (reason: unknown) => { void git.halt().catch(() => {}).then(() => halted.reject(reason)); };
  const cancelDeadline = (bounds.deadlineTimer ?? realDeadlineTimer)(bounds.deadlineMs, () => halt(timedOut()));
  const disconnected = () => halt(signal!.reason);
  signal?.addEventListener("abort", disconnected, { once: true });
  const work = read(git);
  try {
    return await Promise.race([work, halted.promise]);
  } catch (err) {
    // The command a halt killed fails the read first: the refusal is still
    // the halt's, given once that git's group is gone.
    if (git.halted) await halted.promise;
    throw err;
  } finally {
    cancelDeadline();
    signal?.removeEventListener("abort", disconnected);
    // A halted read is abandoned: its own failure is not the reply.
    work.catch(() => {});
  }
}

/**
 * `read` with a {@link BoundedGit} runner under `bounds`, as the pane's text:
 * the output, else the error, else `(no output)`, refused at the deadline
 * with `Agent <what> took longer than <n> s` ({@link runBoundedGitRead}).
 */
function readBoundedGitText(what: "diff" | "status", bounds: GitReadBounds, signal: AbortSignal | undefined,
  read: (run: DiffStatusRunner) => Promise<IbCommandResult>): Promise<AgentTextRead> {
  return runBoundedGitRead(bounds, diffStatusSpawnCtx.runner, signal,
    () => new Error(`Agent ${what} took longer than ${bounds.deadlineMs / 1000} s`),
    async git => {
      const result = await read(git.run);
      return { text: result.stdout || result.stderr || "(no output)", cut: git.cut };
    });
}

/**
 * What the local DIFF pane shows, before its colors: `diffAgent`'s output,
 * else its error, else `(no output)`. Its git runs under `options.bounds`:
 * one deadline for the read, each output kept up to the reply cap; and
 * `options.signal` halts it. Its `git diff` is git's own patch
 * (`builtinDiff`: no external diff, no textconv), which is the local pane's
 * text unless the host's git config names such a program.
 */
export async function readAgentDiffText(agents: readonly Agent[], repo: string, id: string,
  options: GitReadOptions = {}): Promise<AgentTextRead> {
  const agent = findSharedAgent(agents, repo, id);
  return readBoundedGitText("diff", options.bounds ?? GIT_READ_BOUNDS, options.signal, run => diffAgent(agent, { run, builtinDiff: true }));
}

/**
 * What the local STATUS pane shows: `statusAgent`'s output, else its error,
 * else `(no output)`, its git under `options` and its `git diff`s built in,
 * as DIFF's. Those are `--stat`, `--numstat` and `--name-status`, which run
 * no external diff or textconv anyway, so the text is the local pane's.
 */
export async function readAgentStatusText(agents: readonly Agent[], repo: string, id: string,
  options: GitReadOptions = {}): Promise<AgentTextRead> {
  const agent = findSharedAgent(agents, repo, id);
  return readBoundedGitText("status", options.bounds ?? GIT_READ_BOUNDS, options.signal, run => statusAgent(agent, { run, builtinDiff: true }));
}

/** The host's deadline for a whole probe: under the requester's 15 s, so its answer still arrives. */
export const PEER_PROBE_DEADLINE_MS = 12_000;
/** The most bytes a probe keeps of each git command's stdout, and of its stderr. */
export const PEER_PROBE_OUTPUT_BYTES = 64 * 1024;

const PROBE_BOUNDS: GitReadBounds = { deadlineMs: PEER_PROBE_DEADLINE_MS, maxBytes: PEER_PROBE_OUTPUT_BYTES };

/**
 * The probe's read of a process's start time, for its CLI light: the local
 * read's `ps` command and environment, run through the probe's `git` as its
 * git commands are: in its own process group, under the probe's deadline and
 * the connection's signal, its whole group killed when either stops it.
 * - Stopped that way, or cut at the output bound: null (unknown).
 * - Otherwise its output is parsed as the local read parses it.
 * - A spawn that fails while the probe is not halted is the local read's
 *   failure: a null value, which fails open as alive.
 * The value serves this reply only. The probe reads the shared process-start
 * cache (probeProcessLights) but never writes it: a `ps` that finishes late
 * could otherwise replace a newer start time a local check cached meanwhile,
 * and make this machine's own state detection and lights take a recycled PID
 * for the live agent. The cache stays owned by the local code.
 */
function boundedStartRead(git: BoundedGit): ProcessStartRead {
  return async pid => {
    try {
      const run = await git.runBounded(processStartCommand(pid), processStartEnv());
      if (run.halted || run.cut) return null;
      return { value: parseProcessStart(run.exitCode, run.stdout) };
    } catch {
      return git.halted ? null : { value: null };
    }
  };
}

/**
 * The `agent-probe` read (SPEC §20.4 "Agent probe"): the agent's process
 * lights, Git Status line and path lists, as its local info panel computes
 * them (SPEC §11.4). The path lists are its resolved `meta.paths`, whole:
 * the op entry cuts them for the wire. Its three git commands are the local probe's, in the host's own
 * worktree path for the agent, run at once through a {@link BoundedGit}
 * under `options.bounds`:
 * - A command whose stdout or stderr goes past the bound is stopped there,
 *   and its field is null. One exception: `status --porcelain` output past
 *   the bound is `dirty`, since a clean worktree prints nothing. Locally that
 *   worktree would be dirty too, unless git then failed, which makes it
 *   unknown.
 * - At the deadline every running git is stopped and no other starts. The
 *   probe still answers: the fields that finished, the rest null, as a
 *   local git that fails leaves its field unknown.
 * - When `options.signal` aborts (the requester disconnected) the read halts
 *   the same way and throws the signal's reason, which gets no reply.
 * Every stop waits until that git's process group is gone. The lights use a
 * fresh completed watcher snapshot after git, which keeps the recorded PIDs
 * and tmux observations together through a same-name restart. The CLI and
 * Watchdog lights' start times come from
 * the shared process-start cache, and on a miss from `ps` under the same
 * deadline and signal as git (see {@link boundedStartRead}).
 */
export async function readAgentProbe(readSnapshot: () => AgentProcessSnapshot, repo: string, id: string,
  options: GitReadOptions = {}): Promise<AgentProbe> {
  const agent = findSharedAgent(readSnapshot().agents, repo, id);
  const { signal } = options;
  signal?.throwIfAborted();
  const bounds = options.bounds ?? PROBE_BOUNDS;
  const git = new BoundedGit(bounds.maxBytes, bounds.spawn ?? gitStatusSpawnCtx.runner, bounds.groupExitWaitMs);
  let halting: Promise<void> | undefined;
  /** The deadline or a disconnect: every running git stopped, the first call's stops awaited by the answer. */
  const halt = () => { halting ??= git.halt().catch(() => {}); };
  const cancelDeadline = (bounds.deadlineTimer ?? realDeadlineTimer)(bounds.deadlineMs, halt);
  signal?.addEventListener("abort", halt, { once: true });
  /** One probe command's runner: a command stopped at the bound or by a halt fails. `stdoutCut` hears that its stdout went past the bound. */
  const runner = (stdoutCut?: () => void): GitStatusRunner => async cmd => {
    const run = await git.runBounded(cmd);
    if (run.stdoutCut) stdoutCut?.();
    if (run.cut || run.halted) throw new Error("The command was stopped");
    return run;
  };
  let porcelainPastBound = false;
  const worktree = agentWorktreePath(agent);
  try {
    const [cleanliness, head, commits] = await Promise.all([
      checkWorktreeCleanliness(worktree, runner(() => { porcelainPastBound = true; })),
      getWorktreeHead(worktree, runner()),
      getAgentCommitCount(agent, worktree, runner()),
    ]);
    const snapshot = readSnapshot();
    const currentAgent = findSharedAgent(snapshot.agents, repo, id);
    const lights = await probeProcessLights(currentAgent, snapshot.liveTmuxSessions, boundedStartRead(git),
      snapshot.tmuxPanePids?.get(currentAgent.meta.tmux_session));
    // A halted command's field is already null; its group is gone once the halt is done.
    await halting;
    signal?.throwIfAborted();
    return {
      lights,
      git: { cleanliness: porcelainPastBound ? "dirty" : cleanliness, head, commits },
      paths: resolvePathsConfig(agent.meta.paths),
    };
  } finally {
    cancelDeadline();
    signal?.removeEventListener("abort", halt);
  }
}

/** One of the agent's logs as the local tail-log loader reads it: the file's size, and the window when asked for. */
export interface AgentLogRead {
  size: number | null;
  window: LogWindow | null;
}

/**
 * A host read's I/O failure as its op error: the file and the error's code
 * (`Could not read agent.log: EACCES`), never the host's path, which Node's
 * message carries.
 */
function readFailure(fileName: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return new Error(`Could not read ${fileName}: ${typeof code === "string" ? code : err instanceof Error ? err.message : String(err)}`);
}

/** Test seam of the host's log reads: runs once the file is open and checked, before any byte of it is read. */
export type OpenedHook = (handle: FileHandle) => void | Promise<void>;

/** What a host log read takes besides its target. */
export interface LogReadOptions extends HostReadOptions {
  opened?: OpenedHook;
}

/** The bytes a host window read reads at a time. */
const WINDOW_READ_CHUNK_BYTES = 256 * 1024;

/**
 * One of the agent's files opened for a host read, with its size, or null
 * when it does not exist (ENOENT). The path is opened once, with O_NOFOLLOW,
 * so a symlink is refused (ELOOP) and never followed out of the storage
 * folder, and with O_NONBLOCK, so a FIFO cannot block the open. Then the
 * descriptor is fstat'ed, and must be a regular file. Every byte the read
 * sends comes through this descriptor, so a file put at the path after the
 * open is never read. The caller closes the handle.
 */
async function openAgentFile(agent: Agent, fileName: string): Promise<{ handle: FileHandle; size: number } | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(join(agentStorageDir(agent), fileName), flags).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw err;
  });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    return { handle, size: info.size };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/**
 * Bytes [start, end) of `handle` as UTF-8 text, decoded as `Bun.file().text()`
 * does (a leading BOM dropped, a bad byte U+FFFD), {@link WINDOW_READ_CHUNK_BYTES}
 * at a time. Fewer when the file has shrunk since its fstat. It stops before
 * its next read once `signal` aborts.
 */
async function readRangeText(handle: FileHandle, start: number, end: number, signal?: AbortSignal): Promise<string> {
  const bytes = Buffer.allocUnsafe(Math.max(0, end - start));
  let filled = 0;
  while (filled < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(bytes, filled, Math.min(WINDOW_READ_CHUNK_BYTES, bytes.length - filled), start + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return new TextDecoder().decode(bytes.subarray(0, filled));
}

/**
 * The size of one of the agent's logs, null when the file does not exist,
 * then, with `window`, the window `readAgentFileWindow` reads at that size:
 * the local loader's size and read, through the one descriptor
 * {@link openAgentFile} opened (the local loader reads by path and follows a
 * symlink). A missing or empty file is the local placeholder. Unlike the
 * local loader's, any other failure to open or read the file throws, a
 * symlink and a file that is not a regular one included, so the peer gets an
 * error reply and not a placeholder that reads as content. Once
 * `options.signal` aborts (the requester disconnected) the read stops before
 * its next step and throws the signal's reason, which gets no reply.
 */
export async function readAgentLogWindow(agents: readonly Agent[], repo: string, id: string, file: PeerLogFile,
  window: PeerLogWindowRequest | null, options: LogReadOptions = {}): Promise<AgentLogRead> {
  const agent = findSharedAgent(agents, repo, id);
  const fileName = PEER_LOG_FILE_NAMES[file];
  const { signal } = options;
  try {
    signal?.throwIfAborted();
    const opened = await openAgentFile(agent, fileName);
    if (!opened) return { size: null, window: window === null ? null : await readLogTail(fileName, window, null, async () => "") };
    try {
      await options.opened?.(opened.handle);
      signal?.throwIfAborted();
      const read = (start: number, end: number) => readRangeText(opened.handle, start, end, signal);
      return { size: opened.size, window: window === null ? null : await readLogTail(fileName, window, opened.size, read) };
    } finally {
      await opened.handle.close();
    }
  } catch (err) {
    // A disconnect is not a read failure.
    if (signal?.aborted) throw signal.reason;
    throw readFailure(fileName, err);
  }
}

/** The host's deadline for a DENIALS scan: under the requester's 15 s, so its refusal still arrives. */
export const PEER_DENIALS_DEADLINE_MS = 12_000;

/** The bounds of a host DENIALS scan. Tests shrink them. */
export interface DenialScanBounds {
  /** One deadline for the whole scan. */
  deadlineMs: number;
  /** The bytes of `agent.log` read at a time. */
  chunkBytes: number;
  /** The most entries kept: the newest. */
  maxEntries: number;
  /** About the most bytes kept: the newest entries' lines in UTF-8, and the characters kept of one line. */
  maxBytes: number;
}

const DENIAL_SCAN_BOUNDS: DenialScanBounds = {
  deadlineMs: PEER_DENIALS_DEADLINE_MS, chunkBytes: 256 * 1024, maxEntries: MAX_PEER_DENIALS, maxBytes: PEER_MAX_REPLY_BYTES,
};

/** At most `max` characters of `text`, without a high surrogate left alone at the end. */
function textPrefix(text: string, max: number): string {
  const prefix = text.slice(0, max);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

/**
 * The entries of a DENIALS scan, fed the log's text in pieces of any size.
 * Each line is matched with `parseDenials`' rule (`matchDenial`) and counted.
 * Only the newest entries are kept: at most `maxEntries`, and their lines at
 * most about `maxBytes` in UTF-8. A line longer than `maxBytes` characters is
 * matched and counted by that prefix, which is all of it that is kept: the
 * rest is skipped up to the next line break.
 */
class DenialTally {
  private total = 0;
  private alerts = 0;
  /** The kept entries from `head` on; a dropped one's slot is cleared until the array is compacted. */
  private kept: ({ entry: DenialEntry; bytes: number } | null)[] = [];
  private head = 0;
  private keptBytes = 0;
  /** The current line so far, at most `maxBytes` characters. */
  private line = "";
  private overlong = false;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  feed(text: string): void {
    let start = 0;
    for (;;) {
      const end = text.indexOf("\n", start);
      if (!this.overlong) {
        this.line += end < 0 ? text.slice(start) : text.slice(start, end);
        if (this.line.length > this.maxBytes) {
          this.line = textPrefix(this.line, this.maxBytes);
          this.overlong = true;
        }
      }
      if (end < 0) return;
      this.take(this.line);
      this.line = "";
      this.overlong = false;
      start = end + 1;
    }
  }

  /** The totals and the kept entries, once the last line (after the last line break) is taken. */
  finish(): PeerDenials {
    this.take(this.line);
    this.line = "";
    const denials = this.kept.slice(this.head).map(kept => kept!.entry);
    return { total: this.total, alerts: this.alerts, denials };
  }

  private take(line: string): void {
    const entry = matchDenial(line);
    if (!entry) return;
    this.total++;
    if (isCollectorAlert(entry.line)) this.alerts++;
    const bytes = Buffer.byteLength(entry.line);
    this.kept.push({ entry, bytes });
    this.keptBytes += bytes;
    while (this.kept.length - this.head > this.maxEntries || (this.keptBytes > this.maxBytes && this.head < this.kept.length)) {
      this.keptBytes -= this.kept[this.head]!.bytes;
      this.kept[this.head++] = null;
    }
    if (this.head >= 1024 && this.head * 2 >= this.kept.length) {
      this.kept = this.kept.slice(this.head);
      this.head = 0;
    }
  }
}

/**
 * Every denial in the open `agent.log` (`size` bytes, as it stood at its
 * fstat), read `chunkBytes` at a time through a streaming UTF-8 decoder,
 * lines carried across chunks. Once `stop` aborts (the deadline, a
 * disconnect) it stops at its next chunk and throws the abort's reason.
 */
async function scanDenials(handle: FileHandle, size: number, bounds: DenialScanBounds, stop: AbortSignal): Promise<PeerDenials> {
  const tally = new DenialTally(bounds.maxEntries, bounds.maxBytes);
  const decoder = new TextDecoder();
  const chunk = Buffer.allocUnsafe(bounds.chunkBytes);
  let left = size;
  while (left > 0) {
    stop.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, left), null);
    if (bytesRead === 0) break;
    left -= bytesRead;
    tally.feed(decoder.decode(chunk.subarray(0, bytesRead), { stream: true }));
  }
  tally.feed(decoder.decode());
  return tally.finish();
}

/** What a host DENIALS read takes besides its target. */
export interface DenialReadOptions extends LogReadOptions {
  /** The scan's bounds: {@link DENIAL_SCAN_BOUNDS} when unset. */
  bounds?: DenialScanBounds;
}

/**
 * The DENIALS read: `parseDenials`' rule over the agent's whole `agent.log`,
 * so a denial older than any window counts, as on the local DENIALS pane.
 * The log is opened once ({@link openAgentFile}: no symlink, a regular file)
 * and scanned through that descriptor in chunks, so the host's work and
 * memory stay bounded however long the log is: `total` and `alerts` count
 * every entry, and `denials` keeps the newest within the bounds. A missing
 * log has no denials. Any other open or read failure throws, and so does a
 * scan past the deadline, which is never answered with partial totals. Once
 * `options.signal` aborts (the requester disconnected) the scan stops at its
 * next chunk, closes the log and throws the signal's reason, which gets no
 * reply.
 */
export async function readAgentDenials(agents: readonly Agent[], repo: string, id: string,
  options: DenialReadOptions = {}): Promise<PeerDenials> {
  const agent = findSharedAgent(agents, repo, id);
  const bounds = options.bounds ?? DENIAL_SCAN_BOUNDS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`Agent denials scan took longer than ${bounds.deadlineMs / 1000} s`)), bounds.deadlineMs);
  // The deadline's refusal goes out at once; the scan stops at its next chunk.
  const timedOut = new Promise<never>((_, reject) => deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason), { once: true }));
  timedOut.catch(() => {});
  /** The deadline or a disconnect, whichever comes first, with its reason. */
  const stop = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const work = (async () => {
    try {
      stop.throwIfAborted();
      const opened = await openAgentFile(agent, "agent.log");
      if (!opened) return { total: 0, alerts: 0, denials: [] };
      try {
        await options.opened?.(opened.handle);
        return await scanDenials(opened.handle, opened.size, bounds, stop);
      } finally {
        await opened.handle.close();
      }
    } catch (err) {
      // A stopped scan is not a read failure.
      if (stop.aborted) throw stop.reason;
      throw readFailure("agent.log", err);
    }
  })();
  try {
    return await Promise.race([work, timedOut]);
  } finally {
    clearTimeout(timer);
    // Past the deadline the scan is abandoned: its own failure is not the reply.
    work.catch(() => {});
  }
}
