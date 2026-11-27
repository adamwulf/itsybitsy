/**
 * The right-pane reads of a paired machine's agent (plan Phase 8, SPEC §20.4):
 * DIFF, STATUS, the three tail logs and DENIALS, each computed on the host by
 * the code its own local pane mode uses.
 *
 * This module holds the shapes both ends share, and the host's readers: what
 * `ib watch` gives the responder, each returning what the local loader has.
 * The responder's op entries in peer-link.ts clean and cap that for the wire,
 * where they encode it; the dialer side (`request…` in peer-link.ts,
 * `PeerService.fetch…` in service.ts) reads it back.
 */

import { parseDenials, readAgentFileWindow, readAgentLog, statAgentFileSize, type Agent, type DenialEntry, type LogWindow } from "../agents";
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { diffAgent, diffStatusSpawnCtx, statusAgent, type DiffStatusRunner, type IbCommandResult } from "../ib-commands";
import type { SpawnFn } from "../types";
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
 * An `agent-denials` reply: `parseDenials` over the host's whole `agent.log`.
 * `total` counts every entry it found and `alerts` the `[SandboxCollector]`
 * entries among them; `denials` is the newest of them, in log order, cut to
 * {@link MAX_PEER_DENIALS} and to the reply's byte cap.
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
 * the same refusal.
 */
function findSharedAgent(agents: readonly Agent[], repo: string, id: string): Agent {
  const registryName = repo.toLowerCase();
  const agent = agents.find(a => a.id === id && a.repoRegistryName.toLowerCase() === registryName && isSharedAgent(a));
  if (!agent) throw new Error("Agent not found");
  return agent;
}

/**
 * A DIFF or STATUS read: the pane's text, and whether the output of any git
 * command it ran was cut at the collection bound. The op ends a cut text
 * with its cut line, after dropping the partial last line.
 */
export interface AgentTextRead {
  text: string;
  cut: boolean;
}

/** The host's deadline for a whole DIFF or STATUS read: under the requester's 30 s, so its refusal still arrives. */
export const PEER_GIT_DEADLINE_MS = 25_000;

/** The bounds of a host DIFF or STATUS read. Tests shrink them. */
export interface GitReadBounds {
  /** One deadline for the whole read, every git command it runs included. */
  deadlineMs: number;
  /** The most bytes kept of each command's stdout, and of its stderr. */
  maxBytes: number;
  /** Starts each git command: the local diff/status spawn runner when unset. */
  spawn?: SpawnFn;
}

const GIT_READ_BOUNDS: GitReadBounds = { deadlineMs: PEER_GIT_DEADLINE_MS, maxBytes: PEER_MAX_REPLY_BYTES };

/**
 * The runner a host DIFF or STATUS read gives `diffAgent` or `statusAgent`
 * (SPEC §20.4 "Agent right-pane reads"). It keeps at most `maxBytes` of each
 * command's stdout and of its stderr: past that it stops reading, kills git
 * and records `cut`. {@link expire} kills the running git, waits for it to
 * exit, and makes every later command fail without starting.
 */
class BoundedGit {
  cut = false;
  expired = false;
  private running: { stop(): void; exited: Promise<unknown> } | null = null;

  constructor(private readonly maxBytes: number, private readonly spawn: SpawnFn) {}

  readonly run: DiffStatusRunner = async cmd => {
    if (this.expired) throw new Error("The read's deadline passed");
    const proc = this.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const readers = [proc.stdout?.getReader(), proc.stderr?.getReader()];
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      proc.kill?.("SIGKILL");
      for (const reader of readers) reader?.cancel().catch(() => {});
    };
    this.running = { stop, exited: proc.exited };
    try {
      const [stdout, stderr] = await Promise.all(readers.map(reader => this.collect(reader, stop)));
      const exitCode = await proc.exited;
      if (this.expired) throw new Error("The read's deadline passed");
      return { stdout: stdout!.trim(), stderr: stderr!.trim(), exitCode };
    } finally {
      this.running = null;
    }
  };

  /** One output stream, up to `maxBytes`: one byte more stops the command and marks the read cut. */
  private async collect(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> } | undefined, stop: () => void): Promise<string> {
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = this.maxBytes - size;
      if (value.length > room) {
        chunks.push(value.subarray(0, room));
        this.cut = true;
        stop();
        break;
      }
      chunks.push(value);
      size += value.length;
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }

  /** The deadline: no command starts after this, and the running one is killed and reaped. */
  async expire(): Promise<void> {
    this.expired = true;
    const running = this.running;
    if (!running) return;
    running.stop();
    await running.exited;
  }
}

/**
 * `read` with a {@link BoundedGit} runner under `bounds`, as the pane's text:
 * the output, else the error, else `(no output)`. At the deadline the running
 * git is killed and reaped and the read refused, whatever it has so far.
 */
async function readBoundedGitText(what: "diff" | "status", bounds: GitReadBounds,
  read: (run: DiffStatusRunner) => Promise<IbCommandResult>): Promise<AgentTextRead> {
  const git = new BoundedGit(bounds.maxBytes, bounds.spawn ?? diffStatusSpawnCtx.runner);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void git.expire().catch(() => {}).then(() => reject(new Error(`Agent ${what} took longer than ${bounds.deadlineMs / 1000} s`)));
    }, bounds.deadlineMs);
  });
  deadline.catch(() => {});
  const work = read(git.run);
  try {
    const result = await Promise.race([work, deadline]);
    return { text: result.stdout || result.stderr || "(no output)", cut: git.cut };
  } catch (err) {
    // The command the deadline killed fails the read first: the refusal is
    // still the deadline's, given once that git is reaped.
    if (git.expired) await deadline;
    throw err;
  } finally {
    clearTimeout(timer);
    // Past the deadline the read is abandoned: its own failure is not the reply.
    work.catch(() => {});
  }
}

/**
 * What the local DIFF pane shows, before its colors: `diffAgent`'s output,
 * else its error, else `(no output)`. Its git runs under `bounds`: one
 * deadline for the read, each output kept up to the reply cap.
 */
export async function readAgentDiffText(agents: readonly Agent[], repo: string, id: string,
  bounds: GitReadBounds = GIT_READ_BOUNDS): Promise<AgentTextRead> {
  const agent = findSharedAgent(agents, repo, id);
  return readBoundedGitText("diff", bounds, run => diffAgent(agent, { run }));
}

/** What the local STATUS pane shows: `statusAgent`'s output, else its error, else `(no output)`, its git under `bounds` as DIFF's. */
export async function readAgentStatusText(agents: readonly Agent[], repo: string, id: string,
  bounds: GitReadBounds = GIT_READ_BOUNDS): Promise<AgentTextRead> {
  const agent = findSharedAgent(agents, repo, id);
  return readBoundedGitText("status", bounds, run => statusAgent(agent, { run }));
}

/** One of the agent's logs as the local tail-log loader reads it: the file's size, and the window when asked for. */
export interface AgentLogRead {
  size: number | null;
  window: LogWindow | null;
}

/**
 * The size of one of the agent's logs (`statAgentFileSize`, null when the
 * file does not exist), then, with `window`, the window `readAgentFileWindow`
 * reads: the local loader's stat and read.
 */
export async function readAgentLogWindow(agents: readonly Agent[], repo: string, id: string, file: PeerLogFile,
  window: PeerLogWindowRequest | null): Promise<AgentLogRead> {
  const agent = findSharedAgent(agents, repo, id);
  const fileName = PEER_LOG_FILE_NAMES[file];
  const size = await statAgentFileSize(agent, fileName);
  return { size, window: window === null ? null : await readAgentFileWindow(agent, fileName, window) };
}

/** Every denial `parseDenials` finds in the agent's whole `agent.log`, in log order, as the local DENIALS loader reads them. */
export async function readAgentDenials(agents: readonly Agent[], repo: string, id: string): Promise<DenialEntry[]> {
  return parseDenials(await readAgentLog(findSharedAgent(agents, repo, id)));
}
