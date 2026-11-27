/**
 * The right-pane reads of a paired machine's agent (plan Phase 8, SPEC §20.4):
 * DIFF, STATUS, the three tail logs and DENIALS, each computed on the host by
 * the code its own local pane mode uses.
 *
 * This module holds the shapes both ends share. The host side (the readers
 * `ib watch` gives the responder) and the dialer side (`request…` in
 * peer-link.ts, `PeerService.fetch…` in service.ts) build on them.
 */

import type { DenialEntry } from "../agents";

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
