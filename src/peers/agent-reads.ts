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
import { diffAgent, statusAgent } from "../ib-commands";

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

/** What the local DIFF pane shows, before its colors: `diffAgent`'s output, else its error, else `(no output)`. */
export async function readAgentDiffText(agents: readonly Agent[], repo: string, id: string): Promise<string> {
  const result = await diffAgent(findSharedAgent(agents, repo, id));
  return result.stdout || result.stderr || "(no output)";
}

/** What the local STATUS pane shows: `statusAgent`'s output, else its error, else `(no output)`. */
export async function readAgentStatusText(agents: readonly Agent[], repo: string, id: string): Promise<string> {
  const result = await statusAgent(findSharedAgent(agents, repo, id));
  return result.stdout || result.stderr || "(no output)";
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
