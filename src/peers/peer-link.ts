import { suggestedAddress } from "../resolve-target";
import {
  AmbiguousRemoteRehire, lifecycleTimeout, parseLifecycleWireRequest, parseMergePushNotification,
  type AcceptedLifecycleOutcome, type LifecycleWireRequest, type LifecycleWireReply, type MergePushNotification,
} from "./remote-lifecycle";
import { parsePermissionRequest, type RemotePermissionOutcome, type RemotePermissionRequest } from "./remote-permissions";
import { parseEscRequest, type RemoteEscRequest } from "./remote-esc";
import {
  encodeMoveCheckReply, MOVE_CHECK_HOST_DEADLINE_MS, MOVE_CHECK_OP, MOVE_CHECK_TIMEOUT_MS, parseMoveCheckReply, parseMoveCheckRequest,
  type MoveCheckReply, type MoveCheckRequest,
} from "./move-check";
import {
  isRemoteManagerId, MAX_REASSIGN_CANDIDATES, parseReassignCandidatesRequest, REMOTE_MANAGER_ID_MAX_CHARS, type ReassignCandidatesRequest,
} from "./remote-reassign";
import {
  clampSnapshotWidth, parseSnapshotNoteRequest, parseSnapshotRequest, PEER_SNAPSHOT_TIMEOUT_MS,
  type HostSnapshot, type RemoteSnapshotNoteRequest, type RemoteSnapshotReply, type RemoteSnapshotRequest,
} from "./remote-snapshot";
import { snapshotHead } from "../agent-snapshot";
import { trackSendCleanup } from "../send-cleanup";
import { cleanField, cleanLines } from "./peer-text";
import { singleLine } from "./single-line";
/**
 * The trusted link between paired installs (docs/plans/iroh-peering.md,
 * "Reconnection" and "First connected feature"; SPEC.md §20.4).
 *
 * ALPN `itsybitsy/peer/1`. Only ids listed in `peers.json` may use it:
 *   - the responder re-reads `peers.json` for every accepted connection and
 *     closes any other id with {@link PEER_CLOSE.notPeer} before reading
 *     anything from it;
 *   - it re-reads the file again for EVERY request on a live connection, both
 *     when the request's stream is accepted and again right before it is
 *     answered, so `ib peer remove` takes effect on the next answer (even for
 *     a stream opened before the removal) rather than the next dial.
 *
 * Each request uses its own bi stream: the dialer writes one JSON object and
 * calls `finish`; the responder reads the bounded request, writes one
 * JSON reply and calls `finish`; the dialer reads the reply with
 * `readToEnd(1 MB)`. The send operation, and a new-agent request with
 * attachments, use a length-prefixed header and file bodies before FIN.
 * A stream whose first byte is 1 is a long-lived remote terminal, served by
 * terminal-host.ts (SPEC §20.4 "Remote terminal").
 *
 * SPEC §20.4 defines the wire shapes for agents, pane and prompt reads, the right-pane reads and the agent probe (agent-reads.ts), new-agent, lifecycle, move-check (move-check.ts), reassign-candidates, acknowledge, permissions, agent-esc, the snapshot ops (remote-snapshot.ts) and send.
 * A `watch-log` reply (`ib export-logs`, "Watch log copies") is framed like `agent-diff`.
 *
 * A request over its op-specific cap, or one that is not UTF-8, not JSON, not an object
 * or has no op, closes the connection with {@link PEER_CLOSE.error} and the
 * reason. The agent list carries only the fields of {@link RemoteAgent} (SPEC §20.4):
 * a one-line excerpt of at most 160 characters of each summary or prompt (all of
 * a prompt that short, when there is no summary), never logs or tmux output, and
 * never the system coordinator. The rest of a longer prompt is read on its own
 * request, only while the other side shows it.
 *
 * The transport is the pair protocol's seam ({@link PairConnection}):
 * service.ts adapts the iroh wrapper with `toPairConnection`, and the tests use
 * the in-memory link in test-pair-transport.ts. On that seam, `readToEnd`
 * throws {@link PairProtocolError} when the stream is over its limit.
 */

import { CHUNK_BYTES, IDLE_TIMEOUT_MS, PEER_MAX_REPLY_BYTES } from "./transfer-limits";
import type { ActiveTransfer, TransferActivity } from "./transfer-activity";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { hashFile } from "./attachment-manifest";
import {
  MOVE_BUNDLE_FETCH_OP, MOVE_BUNDLE_OP, MOVE_BUNDLE_PROGRESS_BYTE, MOVE_BUNDLE_PROGRESS_INTERVAL_MS, parseCarriedCommits, parseMoveBundleHeader, parseMoveBundleRequest,
  RefUpdateUnfinished,
  type BuiltBundle, type CarriedCommits, type MoveBundleHeader, type MoveBundleRequest,
} from "./move-bundle";
import { incomingCommitsRef, MAX_MOVE_BUNDLE_BYTES, OBJECT_ID as COMMIT_ID } from "./move-commits";
import { restoredText,
  MAX_MOVE_PACK_BYTES, MOVE_EXPORT_OP, MOVE_IMPORT_OP, MOVE_RESTORE_OP, parseImportedAgent, parseMoveExportRequest, parseMoveImportHeader,
  MOVE_SETTLED_OP, parseMoveRestoreRequest, parseMoveSettledRequest,
  type ExportedAgent, type ExportOptions, type ImportedAgent, type MoveExportRequest, type MoveImportHeader, type MoveRestoreRequest,
  type RestoreOutcome,
} from "./move-agent";
import { MAX_USAGE_SNAPSHOT_BYTES, USAGE_SNAPSHOT_VERSION } from "../usage/snapshot";
import { Pacer, type PaceOptions } from "../cooperative";
import { isAgentDiffBase, isManagerRef, MAX_AGENT_DIFF_BYTES, type AgentDiff, type AgentDiffBase, type ManagerDiff } from "./agent-diff";
import { describeWatchLogFiles, isWatchLogFileName, totalWatchLogBytes, WATCH_LOG_FILE_NAMES, WATCH_LOG_MAX_BYTES, type PeerWatchLog, type WatchLogFile } from "./watch-log-files";
import { join } from "node:path";
import { openStagedFile } from "./remote-attachments";
import {
  decodeFrameHeader, encodeFrameHeader, encodeSendHeader, parseNewAgentHeader, parseSendHeader, readHeaderBytes, requireSendFin,
  sendFileBody, streamFileBody, TransferIdleError, waitForIO, type AttachmentEntry, type FileBodyOptions, type NewAgentHeader, type SendHeader,
} from "./send-frame";
import { isStoredRepoName, repoDisplayName, type RepoEntry } from "../registry";
import { isValidAgentId } from "../validation";
import { resolveAgentIcon, type Agent, type AgentMeta, type DenialEntry, type PendingQuestion } from "../agents";
import { KERNEL_SANDBOX_STATES, kernelSandboxStatus, type KernelSandboxState } from "../agent-cli";
import type { PathsConfig } from "../sandbox";
import { truncateToWidth } from "@mariozechner/pi-tui";
import {
  isSharedAgent, MAX_PEER_DENIALS, PEER_LOG_FILE_NAMES, PEER_LOG_WINDOW_LIMITS,
  type AgentLogRead, type AgentTextRead, type PeerDenials, type PeerLogFile, type PeerLogReply, type PeerLogWindow, type PeerLogWindowRequest,
} from "./agent-reads";
import { isProcessPid, MAX_GIT_HEAD_CHARS, pathsProjection, type AgentProbe, type GitStatusProbe, type ProbeLights, type ProcessDetails } from "../agent-probe";
import { isSafeCloneRelPath } from "../clone-repo";
import { PairProtocolError, type PairCloseInfo, type PairConnection, type PairStream } from "./pairing";
import { shortPeerId } from "./store";
import { keepAllowedLinks, linkifyMessageUrls } from "../hyperlinks";
import { expandTabs } from "../tmux-poller";
import { stripAnsi } from "../parse-state";
import { TERMINAL_FRAME } from "./terminal-frame";
import { TERMINALS_UNAVAILABLE, serveTerminal, type TerminalHostDeps } from "./terminal-host";
import {
  AGENT_TYPE_PUBLISH_ACK_TIMEOUT_MS, AGENT_TYPE_PUBLISH_OP, AGENT_TYPE_PUBLISH_PROGRESS_BYTE, AGENT_TYPE_PUBLISH_PROGRESS_INTERVAL_MS, AGENT_TYPE_PUBLISH_REPLY_IDLE_MS,
  AGENT_TYPE_PUBLISH_UNAVAILABLE, AgentTypePublishUnconfirmed,
  agentTypePublishSize, readAgentTypePublish, type AgentTypePublishRequest,
} from "./agent-type-publish";
import type { AgentTypePublishSnapshot } from "./agent-type-files";

export const PEER_ALPN = "itsybitsy/peer/1";
/** Unframed JSON requests except new-agent. */
export const PEER_MAX_REQUEST_BYTES = 4096;
export const NEW_AGENT_MAX_REQUEST_BYTES = 256 * 1024;
export const NEW_AGENT_TIMEOUT_MS = 30_000;
/**
 * Deadline for an `agents` poll, a pane read, an agent-prompt read and an
 * acknowledge on a live connection. A kept request (SPEC.md §20.4 "Slow
 * links") asks its keep rule again at this interval.
 */
export const PEER_REQUEST_TIMEOUT_MS = 30_000;
// Leave the responder time to return an uncertain outcome before the dialer gives up.
const RESPONDER_START_TIMEOUT_MS = 25_000;
const BODY_RECEIVED = Uint8Array.of(0x0a);
const PUBLISH_PROGRESS = Uint8Array.of(AGENT_TYPE_PUBLISH_PROGRESS_BYTE);
const MOVE_BUNDLE_PROGRESS = Uint8Array.of(MOVE_BUNDLE_PROGRESS_BYTE);
/**
 * "Files received": the first byte of a framed new-agent's reply once the
 * responder has received, verified and committed every body, before it spawns.
 * The dialer starts its {@link NEW_AGENT_TIMEOUT_MS} deadline when it reads it.
 * It is JSON whitespace, so the reply after it parses as before.
 */
export const NEW_AGENT_FILES_RECEIVED = BODY_RECEIVED;

export interface RemoteNewAgentRequest {
  repo: string;
  type: string;
  name?: string;
  prompt: string;
  /** A scheduled task's auto-retire switch (SPEC §21.2): the receiver passes it to `newAgent`. */
  autoRetire?: boolean;
  /** Staged attachments, numbered in `OutgoingTransfer.filesDir`. With any, the request is framed like `send`. */
  files?: AttachmentEntry[];
}
// Longest reply the dialer reads (`readToEnd` limit), and the cap on the agent
// list. It lives in transfer-limits.ts so the host's right-pane readers
// (agent-reads.ts) can bound their work by it without importing this module.
export { PEER_MAX_REPLY_BYTES };

/**
 * The send priority of a request stream that carries attachment bodies (a
 * send or new-agent with files; SPEC §20.4 "Slow links"). Every other stream
 * keeps the default 0, so a poll, pane read, reply or other request written
 * on the same connection goes out ahead of queued body bytes.
 */
export const ATTACHMENT_BODY_PRIORITY = -1;

/** Connection close codes on the trusted ALPN. */
export const PEER_CLOSE = {
  /** A normal close: this side is shutting down or stopped polling the peer. */
  done: 0,
  /** The other side's id is not in this install's `peers.json`. */
  notPeer: 1,
  /** A protocol error or stream teardown still pending at the grace deadline. */
  error: 3,
} as const;

/** Longest piece of text from the other side that is shown or logged. */
const MAX_REMOTE_TEXT = 80;
/** Longest close reason this side sends. */
const MAX_CLOSE_REASON = 100;

/** One agent as the other install reports it. Exactly these fields cross the wire. */
export interface RemoteAgent {
  id: string;
  nickname: string | null;
  /** The repo's display name on the other install (its nickname, else its registry name): what is shown. */
  repoName: string;
  /** The repo's registry name on the other install: what the row is keyed by (SPEC §20.5). */
  repoRegistryName: string;
  repoPath: string;
  /** The agent's state on the other install (an AgentState there; kept as text here). */
  state: string;
  agentType: string | null;
  /** The id of the agent's manager, so the receiving side can nest it. */
  manager: string | null;
  /** The agent's `meta.created_epoch` (seconds), so the receiving side can sort it in spawn order. */
  createdEpoch: number;
  /** The agent's `meta.model` (`<cli>:<model>`), so the receiving side slices the right CLI's input box off its capture and shows it as the info panel's `Model:` row. */
  model: string | null;
  /** The agent's type icon on the other install (`resolveAgentIcon`); at most two cells once received. */
  icon: string;
  /**
   * A one-line excerpt of the agent's `meta.summary`, else its `meta.prompt`,
   * of at most {@link REMOTE_SUMMARY_MAX_CHARS} characters: what the receiving
   * row and info panel show. A prompt that short crosses whole (newlines as
   * spaces); the full text of a longer one is read on its own request.
   */
  summary: string;
  /**
   * The info panel's `Sandbox:` text on the other install (`kernelSandboxStatus`): one of {@link KERNEL_SANDBOX_STATES}.
   * Its path lists cross only in the `agent-probe` reply, for the selected agent.
   */
  sandbox: KernelSandboxState;
}

/** The longest summary excerpt in an agent entry, in characters (code points), its `…` included. */
export const REMOTE_SUMMARY_MAX_CHARS = 160;
/** The widest agent icon drawn from the other side, in terminal cells. */
const REMOTE_ICON_MAX_CELLS = 2;

/** `text` cut to `max` code points, the last one `…` when it is cut. */
function capChars(text: string, max: number): string {
  if (text.length <= max) return text;
  // Each code point is one or two UTF-16 units, so a text of more than
  // 2 * max units has more than max code points: only its head is split.
  const head = Array.from(text.slice(0, 2 * max));
  if (head.length <= max && text.length <= 2 * max) return text;
  return `${head.slice(0, max - 1).join("")}…`;
}

/**
 * The summary excerpt of an agent entry: the summary, else the prompt, with
 * newlines as spaces, as the local row shows it, cut to
 * {@link REMOTE_SUMMARY_MAX_CHARS}. It is cut first, so a long prompt costs
 * only its head on every poll; a newline and a space are one unit each, so
 * the cut falls in the same place.
 */
export function summaryExcerpt(meta: Pick<AgentMeta, "summary" | "prompt">): string {
  return capChars(meta.summary ?? meta.prompt, REMOTE_SUMMARY_MAX_CHARS).replace(/\n/g, " ");
}

export interface RemoteRepo {
  registryName: string;
  displayName: string;
  /** The repo's `remote.origin.url` on the other install, as configured minus credentials; what "Clone here" clones (SPEC §20.5). */
  remoteUrl: string | null;
  /** The repo's path under the other install's clone root, e.g. `swift-packages/Foo`; sanitized on receipt. */
  relPath: string | null;
}

/** A pending `ib ask` question of an agent in the same reply (SPEC §20.4). Exactly these fields cross the wire. */
export interface RemoteQuestion {
  id: string;
  /** The asking agent's id. */
  agent: string;
  /** The asking agent's repo registry name on the other install. */
  repoRegistryName: string;
  /** Multi-line: newlines are kept. */
  question: string;
  timestamp: string;
}

export interface PeerSnapshot {
  coordinator: { state: string } | null;
  repos: RemoteRepo[];
  agents: RemoteAgent[];
  questions: RemoteQuestion[];
}

export type PeerPaneTarget = { op: "coordinator-pane" } | { op: "agent-pane"; repo: string; id: string };

export const PEER_MAX_PANE_LINES = 5_000;
export const PEER_NO_SYSTEM_COORDINATOR = "No system coordinator";

export function clampPaneLines(lines: number): number {
  return Math.min(PEER_MAX_PANE_LINES, Math.max(200, Math.trunc(lines)));
}

/**
 * A pane reply. `text` is null only on an `agent-pane` reply, when the
 * agent's tmux session is unavailable (SPEC §20.4): the viewer then shows
 * the local no-session panel with `state`.
 */
export interface PeerPane {
  state: string;
  text: string | null;
}

function sanitizePane(text: string): string {
  return linkifyMessageUrls(keepAllowedLinks(expandTabs(text)));
}

/**
 * Budget the encoded JSON (including escaped newlines, link escapes and UTF-8).
 * The reply shape is checked here, not only by the providers' types: `text`
 * is a string, or null on an `agent-pane` reply (no live session). Anything
 * else throws, and the handler answers with an error reply, as for a failed
 * capture.
 */
function encodePane(op: PeerPaneTarget["op"], pane: PeerPane): Uint8Array {
  if (typeof pane.text !== "string" && !(pane.text === null && op === "agent-pane")) {
    throw new Error(op === "coordinator-pane" ? "Coordinator capture failed" : "Agent capture failed");
  }
  const state = cleanRemoteText(pane.state);
  if (pane.text === null) return encodeJson({ op, state, text: null });
  const encode = (text: string) => encodeJson({ op, state, text });
  const text = sanitizePane(pane.text);
  const reply = encode(text);
  if (reply.length <= PEER_MAX_REPLY_BYTES) return reply;

  let remaining = PEER_MAX_REPLY_BYTES - encode("").length;
  const lines = text.split("\n");
  let first = lines.length;
  while (first > 0) {
    const line = lines[first - 1]!;
    const cost = encodeJson(line).length - 2 + (first < lines.length ? 2 : 0);
    if (cost > remaining) break;
    remaining -= cost;
    first--;
  }
  const tail = lines.slice(first).join("\n");
  if (tail.trim() || first === 0 || remaining < 2) return encode(tail);

  // One oversized final line. Take its plain-text suffix on a code point
  // boundary so trimming cannot split a hyperlink or a surrogate pair.
  const chars = Array.from(stripAnsi(lines[first - 1]!));
  if (first < lines.length) remaining -= 2;
  let start = chars.length;
  while (start > 0) {
    remaining -= Buffer.byteLength(JSON.stringify(chars[start - 1])) - 2;
    if (remaining < 0) break;
    start--;
  }
  return encode(chars.slice(start).join("") + (first < lines.length ? "\n" : "") + tail);
}

/** The last line of a DIFF or STATUS reply that the reply cap cut. */
export const PEER_TEXT_CUT_LINE = `── cut at the ${PEER_MAX_REPLY_BYTES}-byte reply limit ──`;

/** The bytes `value` adds inside a JSON reply: its encoded JSON, quotes included for a string. */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * A DIFF or STATUS reply (SPEC §20.4 "Agent right-pane reads"): the text
 * cleaned with {@link cleanLines}, then measured. Both panes are top-anchored,
 * so a text over the reply cap keeps the leading whole lines that fit and
 * ends with {@link PEER_TEXT_CUT_LINE}. A text the host cut while it
 * collected git's output (each cut output already ends on a whole line)
 * ends with that line too, even when it would fit.
 */
function encodeTopText(op: "agent-diff-text" | "agent-status", { text, cut }: AgentTextRead): Uint8Array {
  const clean = cleanLines(text);
  if (!cut) {
    const reply = encodeJson({ op, text: clean });
    if (reply.length <= PEER_MAX_REPLY_BYTES) return reply;
  }
  // Each kept line costs its JSON text and the escaped line break after it
  // (`\n`, 2 bytes): as many bytes as its quoted JSON string.
  let remaining = PEER_MAX_REPLY_BYTES - encodeJson({ op, text: PEER_TEXT_CUT_LINE }).length;
  const lines = clean.split("\n");
  let kept = 0;
  while (kept < lines.length) {
    const cost = jsonBytes(lines[kept]);
    if (cost > remaining) break;
    remaining -= cost;
    kept++;
  }
  return encodeJson({ op, text: [...lines.slice(0, kept), PEER_TEXT_CUT_LINE].join("\n") });
}

/** A log or denial line as it crosses: tabs expanded, every control and format character dropped (one line). */
const cleanLine = (text: string): string => cleanField(expandTabs(text));

/**
 * An `agent-log` reply. Each window line is cleaned before it is measured. A
 * window is bottom-anchored, so one over the reply cap keeps the newest lines
 * that fit and reports `atTop: false`; when even the newest line does not
 * fit, the window is the local `<file> line too long to window` placeholder.
 */
function encodeLogReply({ size, window }: AgentLogRead, fileName: string): Uint8Array {
  if (window === null) return encodeJson({ op: "agent-log", size, window: null });
  const fileState = window.fileState ?? null;
  const encode = (lines: string[], atTop: boolean, isPlaceholder: boolean, state: PeerLogWindow["fileState"]) =>
    encodeJson({ op: "agent-log", size, window: { lines, fileSize: window.fileSize, atTop, isPlaceholder, fileState: state } });
  const lines = window.lines.map(cleanLine);
  const reply = encode(lines, window.atTop, window.isPlaceholder, fileState);
  if (reply.length <= PEER_MAX_REPLY_BYTES) return reply;
  // Each kept line costs its JSON string and a comma, one comma fewer than lines.
  let remaining = PEER_MAX_REPLY_BYTES - encode([], false, window.isPlaceholder, fileState).length + 1;
  let first = lines.length;
  while (first > 0) {
    const cost = jsonBytes(lines[first - 1]) + 1;
    if (cost > remaining) break;
    remaining -= cost;
    first--;
  }
  const newest = lines.findLastIndex(line => line !== "");
  if (newest >= 0 && first > newest) return encode([`${fileName} line too long to window`], false, true, null);
  return encode(lines.slice(first), false, window.isPlaceholder, fileState);
}

/**
 * An `agent-denials` reply: `total` and `alerts` as the host's scan counted
 * them over the whole log, and `denials` the newest {@link MAX_PEER_DENIALS}
 * of the entries it kept, each cleaned, less the oldest until the reply fits
 * its cap.
 */
function encodeDenialsReply({ total, alerts, denials: entries }: PeerDenials): Uint8Array {
  const denials = entries.slice(-MAX_PEER_DENIALS).map(({ timestamp, epoch, line }) => ({ timestamp: cleanLine(timestamp), epoch, line: cleanLine(line) }));
  const encode = (list: DenialEntry[]) => encodeJson({ op: "agent-denials", total, alerts, denials: list });
  const reply = encode(denials);
  if (reply.length <= PEER_MAX_REPLY_BYTES) return reply;
  let remaining = PEER_MAX_REPLY_BYTES - encode([]).length + 1;
  let first = denials.length;
  while (first > 0) {
    const cost = jsonBytes(denials[first - 1]) + 1;
    if (cost > remaining) break;
    remaining -= cost;
    first--;
  }
  return encode(denials.slice(first));
}

/** A HEAD hash as an `agent-probe` reply carries it: 1 to {@link MAX_GIT_HEAD_CHARS} hex digits. */
const isProbeHead = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= MAX_GIT_HEAD_CHARS && /^[0-9a-f]+$/i.test(value);

/** A commit count as an `agent-probe` reply carries it: a safe integer from 0. */
const isProbeCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function probeProcessDetails(value: Partial<Record<keyof ProcessDetails, unknown>>): ProcessDetails {
  const { cliPid, watchdogPid, tmuxPanePid, proxyPid, proxy } = value;
  return {
    ...(isProcessPid(cliPid) && { cliPid }),
    ...(isProcessPid(watchdogPid) && { watchdogPid }),
    ...(isProcessPid(tmuxPanePid) && { tmuxPanePid }),
    ...(isProcessPid(proxyPid) && { proxyPid, ...(typeof proxy === "boolean" && { proxy }) }),
  };
}

/**
 * An `agent-probe` reply: the three lights (the CLI's null while unknown),
 * optional PIDs and proxy light, the three Git Status fields and the three
 * path lists. A head outside 1 to {@link MAX_GIT_HEAD_CHARS} hex digits or a count
 * outside the nonnegative safe integers is sent as null. The path lists are
 * cut by {@link pathsProjection} to what the panel shows.
 */
function encodeProbeReply({ lights, git, paths }: AgentProbe): Uint8Array {
  const shown = pathsProjection(paths);
  return encodeJson({
    op: "agent-probe",
    lights: {
      cli: typeof lights.cli === "boolean" ? lights.cli : null,
      watchdog: lights.watchdog,
      tmux: lights.tmux,
      ...probeProcessDetails(lights),
    },
    git: {
      cleanliness: git.cleanliness === "clean" || git.cleanliness === "dirty" ? git.cleanliness : null,
      head: isProbeHead(git.head) ? git.head : null,
      commits: isProbeCount(git.commits) ? git.commits : null,
    },
    paths: { allowRead: shown.allowRead, allowWrite: shown.allowWrite, deny: shown.deny },
  });
}

/** The bytes of a patch one `update` of an `agent-diff` reply's SHA-256 hashes: the pacing's unit of work. */
export const DIFF_HASH_CHUNK_BYTES = 1024 * 1024;

/**
 * The SHA-256 of `body` in hex, hashed {@link DIFF_HASH_CHUNK_BYTES} at a
 * time under `pacer`: it gives the event loop back between two chunks once a
 * slice is spent, and its check after each yield stops the hashing there.
 * The digest is the one-shot digest of `body`.
 */
async function pacedSha256(body: Uint8Array, pacer: Pacer): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < body.length; offset += DIFF_HASH_CHUNK_BYTES) {
    const chunk = body.subarray(offset, offset + DIFF_HASH_CHUNK_BYTES);
    hash.update(chunk);
    await pacer.spent(chunk.length);
  }
  return hash.digest("hex");
}

/**
 * An `agent-diff` reply (SPEC §20.4 "Remote agent diffs"): the frame header
 * `{op, base, size, sha256, manager}`, then the worktree patch, then for the
 * `manager` base the manager's patch. `manager` is null for the `main` base,
 * and for the `manager` base the branch with its patch's size and SHA-256.
 * Each body is at most {@link MAX_AGENT_DIFF_BYTES}, and a capture whose
 * shape is not its base's fails. Both patches are hashed under `pacer`
 * ({@link pacedSha256}), so up to 128 MiB of hashing shares the event loop;
 * the bytes are the same as at once.
 */
async function encodeDiffReply({ base: mergeBase, patch, manager }: AgentDiff, base: AgentDiffBase, pacer: Pacer): Promise<Uint8Array[]> {
  if (patch.length > MAX_AGENT_DIFF_BYTES) throw new Error("Agent diff exceeds 64 MiB");
  if (manager && manager.patch.length > MAX_AGENT_DIFF_BYTES) throw new Error("Manager branch diff exceeds 64 MiB");
  if ((manager === null) !== (base === "main") || (manager && !isManagerRef(manager.ref))) throw new Error("Agent diff capture failed");
  const sha256 = await pacedSha256(patch, pacer);
  const managerSha256 = manager && await pacedSha256(manager.patch, pacer);
  return [
    encodeFrameHeader({
      op: "agent-diff", base: mergeBase, size: patch.length, sha256,
      manager: manager && { ref: manager.ref, size: manager.patch.length, sha256: managerSha256 },
    }),
    patch,
    ...(manager ? [manager.patch] : []),
  ];
}

/**
 * The `agents` reply. `questions` are the watcher's pending questions from the
 * same refresh as `agents`: only those of an agent the reply sends, each named
 * by that agent's repo registry name. `cloneInfo` is the dashboard's cache of
 * each repo's clone fields, by repo path, refreshed off this path, so the
 * answer costs no IO; a repo it has not read yet reports null for both.
 */
export function peerSnapshot(
  repos: readonly RepoEntry[],
  agents: readonly Agent[],
  questions: readonly PendingQuestion[],
  coordinatorState: string | undefined,
  cloneInfo: ReadonlyMap<string, Pick<RemoteRepo, "remoteUrl" | "relPath">>,
): PeerSnapshot {
  const sent = toRemoteAgents(agents);
  const registryNames = new Map(sent.map((agent) => [`${agent.repoPath}\0${agent.id}`, agent.repoRegistryName]));
  return {
    coordinator: coordinatorState === undefined ? null : { state: coordinatorState },
    repos: repos.map((repo) => {
      const info = cloneInfo.get(repo.path);
      return { registryName: repo.name, displayName: repoDisplayName(repo), remoteUrl: info?.remoteUrl ?? null, relPath: info?.relPath ?? null };
    }),
    agents: sent,
    questions: questions.flatMap((q) => {
      const repoRegistryName = registryNames.get(`${q.repoPath}\0${q.agent}`);
      return repoRegistryName === undefined ? []
        : [{ id: q.id, agent: q.agent, repoRegistryName, question: q.question, timestamp: q.timestamp }];
    }),
  };
}

/** A request, reply or agent entry that is malformed, oversized, or not what the protocol allows. */
export class PeerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerProtocolError";
  }
}

/** The other side answered a request with `{"op":"error"}`. */
export class PeerErrorReply extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeerErrorReply";
  }
}

/**
 * Text from the other side, made safe to show: control characters become
 * spaces, format characters (bidi overrides, zero-width marks: \p{Cf}) are
 * dropped, one line, capped.
 */
export function cleanRemoteText(text: string): string {
  const flat = singleLine(text);
  return flat.length > MAX_REMOTE_TEXT ? `${flat.slice(0, MAX_REMOTE_TEXT - 1)}…` : flat;
}

function sendDiagnostic(text: string) {
  const flat = singleLine(text);
  // Limit refusals end with the machine and setting. Keep that suffix
  // intact even when the peer supplied a very long filename.
  return flat.length > 300 ? flat.slice(0, 99) + "…" + flat.slice(-200) : flat;
}

/**
 * The reply's agent list, from the watcher's last fully detected snapshot
 * (`AgentWatcher.lastDetectedAgents` in `ib watch`): the thirteen
 * allowed fields of each agent, and no system coordinator. (The system
 * coordinator has no agent directory, so the watcher never lists it; the
 * filter keeps it out even if that changes.) The right-pane reads serve the
 * same agents (`isSharedAgent`).
 */
export function toRemoteAgents(agents: readonly Agent[]): RemoteAgent[] {
  return agents
    .filter(isSharedAgent)
    .map((a) => ({
      id: a.id,
      nickname: a.meta.nickname ?? null,
      repoName: a.repoName,
      repoRegistryName: a.repoRegistryName,
      repoPath: a.repoPath,
      state: a.state,
      agentType: a.meta.agentType ?? null,
      manager: a.meta.manager ?? null,
      createdEpoch: a.meta.created_epoch,
      model: a.meta.model ?? null,
      icon: resolveAgentIcon(a.meta),
      summary: summaryExcerpt(a.meta),
      sandbox: kernelSandboxStatus(a.meta),
    }));
}

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

export function encodePeerRequest(op: string): Uint8Array {
  return encodeJson({ op });
}

export class PeerBusyReply extends PeerErrorReply {}

function encodeErrorReply(reason: string): Uint8Array {
  return encodeJson({ op: "error", reason });
}

/** The `agents` reply, or an error reply when the list is over {@link PEER_MAX_REPLY_BYTES}. */
export function encodeAgentsReply({ repos, agents, coordinator, questions }: PeerSnapshot): Uint8Array {
  const bytes = encodeJson({ op: "agents", repos, agents, coordinator, questions });
  if (bytes.length > PEER_MAX_REPLY_BYTES) return encodeErrorReply(`the agent list is over ${PEER_MAX_REPLY_BYTES} bytes`);
  return bytes;
}

function decodeObject(bytes: Uint8Array, what: string): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PeerProtocolError(`${what} is not UTF-8`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PeerProtocolError(`${what} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PeerProtocolError(`${what} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

/** Keep the payload untrusted until the handler validates its fields. */
export function decodePeerRequest(bytes: Uint8Array): Record<string, unknown> & { op: string } {
  const message = decodeObject(bytes, "request");
  if (typeof message.op !== "string") throw new PeerProtocolError("request has no op");
  const limit = message.op === "new-agent" ? NEW_AGENT_MAX_REQUEST_BYTES : PEER_MAX_REQUEST_BYTES;
  if (bytes.length > limit) throw new PeerProtocolError(`request longer than ${limit} bytes`);
  return { ...message, op: message.op };
}

/**
 * A received icon: {@link cleanField}, then cut to {@link REMOTE_ICON_MAX_CELLS}
 * cells as the tree measures them, so it cannot widen the name column.
 * (`truncateToWidth` adds a reset when it cuts; the cleaned text has no other escape.)
 */
const cleanIcon = (text: string): string => truncateToWidth(cleanField(text), REMOTE_ICON_MAX_CELLS, "").replaceAll("\x1b[0m", "");
/**
 * A received summary excerpt: one line, control characters as spaces and
 * format characters dropped, cut to {@link REMOTE_SUMMARY_MAX_CHARS}.
 */
const cleanExcerpt = (text: string): string =>
  capChars(text.replace(/\p{Cc}/gu, " ").replace(/\p{Cf}/gu, ""), REMOTE_SUMMARY_MAX_CHARS);

function parseRemoteAgent(entry: unknown, index: number): RemoteAgent {
  const malformed = () => new PeerProtocolError(`agent ${index} in the reply is malformed`);
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw malformed();
  const e = entry as Record<string, unknown>;
  const text = (key: string): string => {
    const value = e[key];
    if (typeof value !== "string") throw malformed();
    return value;
  };
  const required = (key: string): string => cleanField(text(key));
  const optional = (key: string): string | null => {
    const value = e[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") throw malformed();
    return cleanField(value);
  };
  const { createdEpoch, sandbox } = e;
  if (typeof createdEpoch !== "number" || !Number.isFinite(createdEpoch)) throw malformed();
  if (typeof sandbox !== "string" || !(KERNEL_SANDBOX_STATES as readonly string[]).includes(sandbox)) throw malformed();
  // A new object with only the allowed fields: anything else the other side
  // sent is dropped here.
  return {
    id: required("id"),
    nickname: optional("nickname"),
    repoName: required("repoName"),
    repoRegistryName: required("repoRegistryName"),
    repoPath: required("repoPath"),
    state: required("state"),
    agentType: optional("agentType"),
    manager: optional("manager"),
    createdEpoch,
    model: optional("model"),
    icon: cleanIcon(text("icon")),
    summary: cleanExcerpt(text("summary")),
    sandbox: sandbox as KernelSandboxState,
  };
}

function parseRemoteQuestion(entry: unknown, index: number): RemoteQuestion {
  const malformed = () => new PeerProtocolError(`question ${index} in the reply is malformed`);
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw malformed();
  const e = entry as Record<string, unknown>;
  const required = (key: string): string => {
    const value = e[key];
    if (typeof value !== "string") throw malformed();
    return value;
  };
  return {
    id: cleanField(required("id")),
    agent: cleanField(required("agent")),
    repoRegistryName: cleanField(required("repoRegistryName")),
    question: cleanLines(required("question")),
    timestamp: cleanField(required("timestamp")),
  };
}

/**
 * Parse an `agents` reply. Throws {@link PeerErrorReply} for an error reply
 * and {@link PeerProtocolError} for anything malformed.
 */
export function decodeAgentsReply(bytes: Uint8Array): PeerSnapshot {
  const message = decodeObject(bytes, "reply");
  if (message.op === "error") {
    const reason = typeof message.reason === "string" ? cleanRemoteText(message.reason) : "";
    if (reason === "busy, try again") throw new PeerBusyReply(reason);
    throw new PeerErrorReply(`the other side reported: ${reason || "an error"}`);
  }
  if (message.op !== "agents" || !Array.isArray(message.agents)) throw new PeerProtocolError("reply is not an agent list");
  if (!Array.isArray(message.repos)) throw new PeerProtocolError("reply has no repo list");
  const repos = message.repos.map((entry: unknown, i: number): RemoteRepo => {
    const malformed = () => new PeerProtocolError(`repo ${i} in the reply is malformed`);
    if (!entry || typeof entry !== "object" || !("registryName" in entry) || typeof entry.registryName !== "string"
        || !("displayName" in entry) || typeof entry.displayName !== "string") {
      throw malformed();
    }
    const optional = (value: unknown): string | null => {
      if (value === undefined || value === null) return null;
      if (typeof value !== "string") throw malformed();
      return value;
    };
    const remoteUrl = optional("remoteUrl" in entry ? entry.remoteUrl : undefined);
    const relPath = optional("relPath" in entry ? entry.relPath : undefined);
    return {
      registryName: cleanField(entry.registryName),
      displayName: cleanField(entry.displayName),
      remoteUrl: safeRemoteUrl(remoteUrl),
      relPath: safeRelPath(relPath),
    };
  });
  const agents = message.agents.map(parseRemoteAgent);
  if (!Array.isArray(message.questions)) throw new PeerProtocolError("reply has no question list");
  // Only the questions of an agent in this reply: the receiving tree has a row for nothing else.
  const askers = new Set(agents.map((agent) => `${agent.repoRegistryName}\0${agent.id}`));
  const questions = message.questions.map(parseRemoteQuestion)
    .filter((q) => askers.has(`${q.repoRegistryName}\0${q.agent}`));
  const coordinator = message.coordinator;
  if (coordinator === null) return { repos, agents, coordinator, questions };
  if (!coordinator || typeof coordinator !== "object" || !("state" in coordinator) || typeof coordinator.state !== "string") {
    throw new PeerProtocolError("reply has malformed coordinator state");
  }
  return { repos, agents, coordinator: { state: cleanRemoteText(coordinator.state) }, questions };
}

/**
 * A peer's `remoteUrl`, or null when it is empty or carries any control or
 * format character: such a URL is dropped, not cleaned into a different one.
 * What is left is checked against the clone URL grammar when `c` is pressed
 * and again in cloneRepo (SPEC §20.5).
 */
function safeRemoteUrl(remoteUrl: string | null): string | null {
  return remoteUrl === null || remoteUrl === "" || /[\p{Cc}\p{Cf}]/u.test(remoteUrl) ? null : remoteUrl;
}

/** Longest `relPath` kept from the other side. */
const MAX_REL_PATH = 512;

/**
 * A peer's `relPath` as this side may join it under its own clone root, or
 * null: an absolute path, a segment {@link isSafeCloneRelPath} refuses (empty,
 * `.`, `..`, or `.git` or `.itsybitsy` in any case), a backslash, NUL or any
 * other control or format character, or more than {@link MAX_REL_PATH}
 * characters all drop it, so the clone falls back to `<root>/<name>`.
 */
function safeRelPath(relPath: string | null): string | null {
  if (relPath === null || relPath.length > MAX_REL_PATH || relPath.startsWith("/") || /[\\\p{Cc}\p{Cf}]/u.test(relPath)) return null;
  return isSafeCloneRelPath(relPath) ? relPath : null;
}

/** What a close of the trusted connection means, as the poller shows it. */
export function describePeerClose(info: PairCloseInfo): string {
  if (!info.byPeer) return cleanRemoteText(info.reason) || "connection closed";
  switch (info.code) {
    case PEER_CLOSE.notPeer:
      return "not a peer";
    case PEER_CLOSE.error:
      return `the other side reported: ${cleanRemoteText(info.reason) || "an error"}`;
    default:
      return "closed by the other side";
  }
}

/** How long a connection was up, for its disconnect line: `45s`, `7m05s`, `2h03m`. */
export function formatLinkUptime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${pad(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h${pad(Math.floor(seconds / 60) % 60)}m`;
}

/**
 * The line both ends write when a trusted connection that was up closes
 * (SPEC §20.4 "Connection log lines"); agents grep both machines' logs for it.
 */
export function disconnectLine(name: string, id: string, how: "dialed" | "accepted", upMs: number, reason: string): string {
  return `peer link: ${name} (${shortPeerId(id)}): disconnected (${how}, up ${formatLinkUptime(upMs)}): ${reason}`;
}

export function closeQuietly(conn: PairConnection, code: number, reason: string): void {
  try {
    if (conn.closeInfo() === null) conn.close(code, reason.slice(0, MAX_CLOSE_REASON));
  } catch {
    // Already gone.
  }
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Dialer
// ---------------------------------------------------------------------------

/** What {@link ReplyRules.success} returns for a reply that is not the op's success. */
export const NOT_SUCCESS: unique symbol = Symbol("not a success reply");

/**
 * How {@link decodeReply} reads one op's JSON reply. Each op keeps its own
 * cleaning of the other side's text and its own malformed-reply message.
 */
export interface ReplyRules<T> {
  /** The result, its text cleaned, when `reply` is this op's success; else {@link NOT_SUCCESS}. */
  success(reply: Record<string, unknown>): T | typeof NOT_SUCCESS;
  /**
   * The message of the {@link PeerErrorReply} for `{"op":"error","reason":<string>}`:
   * `reason` cleaned this op's way (`cleanRemoteText`, `sendDiagnostic` or `lifecycleText`).
   */
  refusal(reason: string, reply: Record<string, unknown>): string;
  /** The message of the {@link PeerProtocolError} for any other reply. */
  malformed: string;
  /**
   * Read the success before the error reply. A reply that is both is then a
   * success: acknowledge, new-agent and send read `ok` first; the other ops
   * read an error reply first.
   */
  successFirst?: boolean;
  /**
   * An error reply whose cleaned reason is `busy, try again` is a
   * {@link PeerBusyReply}: the right-pane reads and the prompt read, which
   * the dashboard skips and reads again at the mode's next load, and the
   * agent probe, the diff, the snapshot ops and the reassign candidates,
   * which share the right-pane reads' slots.
   */
  busy?: true;
}

/**
 * One JSON reply, read by its op's `rules`: the op's result, a
 * {@link PeerErrorReply} for an error reply, or a {@link PeerProtocolError}
 * for anything else, including bytes that are not a JSON object.
 */
export function decodeReply<T>(bytes: Uint8Array, rules: ReplyRules<T>): T {
  const reply = decodeObject(bytes, "reply");
  let result = rules.successFirst ? rules.success(reply) : NOT_SUCCESS;
  if (result !== NOT_SUCCESS) return result;
  if (reply.op === "error" && typeof reply.reason === "string") {
    const reason = rules.refusal(reply.reason, reply);
    throw rules.busy && reason === "busy, try again" ? new PeerBusyReply(reason) : new PeerErrorReply(reason);
  }
  if (!rules.successFirst) result = rules.success(reply);
  if (result === NOT_SUCCESS) throw new PeerProtocolError(rules.malformed);
  return result;
}

/**
 * Ask for the other install's agents on its own bi stream. Throws on any
 * failure: the transport's error, a {@link PeerErrorReply}, or a
 * {@link PeerProtocolError} for a malformed or oversized reply.
 */
type Timer = PeerResponderDeps["setTimer"];
const realTimer: Timer = (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); };

export function requestAgents(conn: PairConnection, setTimer = realTimer, timeoutError = new Error("request timed out"), keepOpenOnTimeout?: () => boolean): Promise<PeerSnapshot> {
  return clientExchange(conn, encodePeerRequest("agents"), decodeAgentsReply, { setTimer, timeout: [PEER_REQUEST_TIMEOUT_MS, timeoutError], keepOpenOnTimeout });
}

export function requestPane(conn: PairConnection, target: PeerPaneTarget, lines: number, setTimer = realTimer, keepOpenOnTimeout?: () => boolean): Promise<PeerPane> {
  return clientExchange(conn, encodeJson({ ...target, lines: clampPaneLines(lines) }), bytes => decodeReply(bytes, {
    success: reply => {
      // `text: null` (no live session) is an agent-pane reply only; the key is required.
      const noSession = reply.text === null && target.op === "agent-pane";
      if (reply.op !== target.op || typeof reply.state !== "string" || (typeof reply.text !== "string" && !noSession)) return NOT_SUCCESS;
      return { state: cleanRemoteText(reply.state), text: typeof reply.text === "string" ? sanitizePane(reply.text) : null };
    },
    refusal: cleanRemoteText,
    malformed: `malformed ${target.op} reply`,
  }), { setTimer, timeout: [PEER_REQUEST_TIMEOUT_MS, new Error(target.op === "agent-pane" ? "Agent pane request timed out" : "Coordinator pane request timed out")], keepOpenOnTimeout });
}

/** The agent's prompt as its own INITIAL PROMPT pane shows it, safe to draw. */
export function requestAgentPrompt(conn: PairConnection, repo: string, id: string, setTimer = realTimer): Promise<string> {
  return clientExchange(conn, encodeJson({ op: "agent-prompt", repo, id }), bytes => decodeReply(bytes, {
    success: reply => reply.op !== "agent-prompt" || typeof reply.prompt !== "string" ? NOT_SUCCESS : cleanLines(reply.prompt),
    refusal: cleanRemoteText,
    malformed: "malformed agent-prompt reply",
    busy: true,
  }), { setTimer, timeout: [PEER_REQUEST_TIMEOUT_MS, new Error("Agent prompt request timed out")] });
}

/** DIFF and STATUS run git on the other side. */
const AGENT_TEXT_TIMEOUT_MS = 30_000;
/** The log and denials reads read one file. */
const AGENT_FILE_TIMEOUT_MS = 15_000;

/** A DIFF or STATUS read: the text its own pane shows, safe to draw (line breaks kept). */
function requestAgentText(conn: PairConnection, op: "agent-diff-text" | "agent-status", repo: string, id: string, setTimer: Timer, timedOut: string): Promise<string> {
  return clientExchange(conn, encodeJson({ op, repo, id }), bytes => decodeReply(bytes, {
    success: reply => reply.op !== op || typeof reply.text !== "string" ? NOT_SUCCESS : cleanLines(reply.text),
    refusal: cleanRemoteText,
    malformed: `malformed ${op} reply`,
    busy: true,
  }), { setTimer, timeout: [AGENT_TEXT_TIMEOUT_MS, new Error(timedOut)] });
}

/** The agent's DIFF pane text on its own machine: its branch's committed diff against its parent, cleaned and capped. */
export function requestAgentDiffText(conn: PairConnection, repo: string, id: string, setTimer = realTimer): Promise<string> {
  return requestAgentText(conn, "agent-diff-text", repo, id, setTimer, "Agent diff request timed out");
}

/** The agent's STATUS pane text on its own machine, cleaned and capped. */
export function requestAgentStatus(conn: PairConnection, repo: string, id: string, setTimer = realTimer): Promise<string> {
  return requestAgentText(conn, "agent-status", repo, id, setTimer, "Agent status request timed out");
}

/** A size or count from the other side: a safe integer from 0. */
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A received log window, every field required with its type; null when it is not one. */
function parseLogWindow(value: unknown): PeerLogWindow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { lines, fileSize, atTop, isPlaceholder, fileState } = value as Record<string, unknown>;
  if (!Array.isArray(lines) || !lines.every(line => typeof line === "string") || !isCount(fileSize)
    || typeof atTop !== "boolean" || typeof isPlaceholder !== "boolean"
    || !(fileState === null || fileState === "missing" || fileState === "empty")) return null;
  return { lines: lines.map(cleanLine), fileSize, atTop, isPlaceholder, fileState };
}

/** `value` clamped into `limit`: the dialer asks only for what the other side accepts. */
const clampWindowInput = (value: number, { min, max }: { min: number; max: number }): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : min;

/**
 * One of the agent's logs on its own machine: the file's size, and with
 * `window` the window its local tail-log pane reads, each line safe to draw.
 * The window's inputs are clamped into {@link PEER_LOG_WINDOW_LIMITS}.
 */
export function requestAgentLog(conn: PairConnection, repo: string, id: string, file: PeerLogFile, window: PeerLogWindowRequest | null,
  setTimer = realTimer): Promise<PeerLogReply> {
  const asked = window && {
    rows: clampWindowInput(window.rows, PEER_LOG_WINDOW_LIMITS.rows),
    scrollOffset: clampWindowInput(window.scrollOffset, PEER_LOG_WINDOW_LIMITS.scrollOffset),
    bufferRows: clampWindowInput(window.bufferRows, PEER_LOG_WINDOW_LIMITS.bufferRows),
  };
  return clientExchange(conn, encodeJson({ op: "agent-log", repo, id, file, window: asked }), bytes => decodeReply(bytes, {
    success: reply => {
      if (reply.op !== "agent-log" || !(reply.size === null || isCount(reply.size))) return NOT_SUCCESS;
      // A window exactly when this side asked for one.
      if (asked === null) return reply.window === null ? { size: reply.size, window: null } : NOT_SUCCESS;
      const parsed = parseLogWindow(reply.window);
      return parsed === null ? NOT_SUCCESS : { size: reply.size, window: parsed };
    },
    refusal: cleanRemoteText,
    malformed: "malformed agent-log reply",
    busy: true,
  }), { setTimer, timeout: [AGENT_FILE_TIMEOUT_MS, new Error("Agent log request timed out")] });
}

/** A received denial entry, every field required with its type; null when it is not one. */
function parseDenialEntry(value: unknown): DenialEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { timestamp, epoch, line } = value as Record<string, unknown>;
  if (typeof timestamp !== "string" || typeof epoch !== "number" || !Number.isFinite(epoch) || typeof line !== "string") return null;
  return { timestamp: cleanLine(timestamp), epoch, line: cleanLine(line) };
}

/**
 * The denials in the agent's whole `agent.log` on its own machine: the
 * totals, and the newest entries, each safe to draw.
 */
export function requestAgentDenials(conn: PairConnection, repo: string, id: string, setTimer = realTimer): Promise<PeerDenials> {
  return clientExchange(conn, encodeJson({ op: "agent-denials", repo, id }), bytes => decodeReply(bytes, {
    success: reply => {
      const { op, total, alerts, denials } = reply;
      if (op !== "agent-denials" || !isCount(total) || !isCount(alerts) || alerts > total
        || !Array.isArray(denials) || denials.length > Math.min(total, MAX_PEER_DENIALS)) return NOT_SUCCESS;
      const entries = denials.map(parseDenialEntry);
      return entries.includes(null) ? NOT_SUCCESS : { total, alerts, denials: entries as DenialEntry[] };
    },
    refusal: cleanRemoteText,
    malformed: "malformed agent-denials reply",
    busy: true,
  }), { setTimer, timeout: [AGENT_FILE_TIMEOUT_MS, new Error("Agent denials request timed out")] });
}

/** The probe runs three short git commands on the other side, whose deadline is 12 s. */
const AGENT_PROBE_TIMEOUT_MS = 15_000;

/** A plain JSON object: not null, not an array. */
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Received process lights: three required booleans, the CLI's also null
 * (unknown); null when they are not. Process details are optional.
 */
function parseProbeLights(value: unknown): ProbeLights | null {
  if (!isObject(value)) return null;
  const { cli, watchdog, tmux } = value;
  if (!(cli === null || typeof cli === "boolean") || typeof watchdog !== "boolean" || typeof tmux !== "boolean") return null;
  return { cli, watchdog, tmux, ...probeProcessDetails(value) };
}

/** A received Git Status line: each of its three fields required, null or one the host may send; null when it is not one. Other keys are dropped. */
function parseProbeGit(value: unknown): GitStatusProbe | null {
  if (!isObject(value)) return null;
  const { cleanliness, head, commits } = value;
  if (!(cleanliness === null || cleanliness === "clean" || cleanliness === "dirty")
    || !(head === null || isProbeHead(head)) || !(commits === null || isProbeCount(commits))) return null;
  return { cleanliness, head, commits };
}

/**
 * Received path lists: an object of the three lists, each an array of
 * strings; null when it is not. Other keys are dropped, and the lists are
 * cleaned and cut again by {@link pathsProjection}: no more than the panel shows.
 */
function parseProbePaths(value: unknown): PathsConfig | null {
  if (!isObject(value)) return null;
  const { allowRead, allowWrite, deny } = value;
  const isList = (list: unknown): list is string[] => Array.isArray(list) && list.every((item) => typeof item === "string");
  if (!isList(allowRead) || !isList(allowWrite) || !isList(deny)) return null;
  return pathsProjection({ allowRead, allowWrite, deny });
}

/**
 * The agent's info-panel process lights, Git Status line and path lists, as
 * its own machine computes them (SPEC §20.4 "Agent probe"). A busy refusal
 * is a {@link PeerBusyReply}.
 */
export function requestAgentProbe(conn: PairConnection, repo: string, id: string, setTimer = realTimer): Promise<AgentProbe> {
  return clientExchange(conn, encodeJson({ op: "agent-probe", repo, id }), bytes => decodeReply(bytes, {
    success: reply => {
      if (reply.op !== "agent-probe") return NOT_SUCCESS;
      const lights = parseProbeLights(reply.lights);
      const git = parseProbeGit(reply.git);
      const paths = parseProbePaths(reply.paths);
      return lights === null || git === null || paths === null ? NOT_SUCCESS : { lights, git, paths };
    },
    refusal: cleanRemoteText,
    malformed: "malformed agent-probe reply",
    busy: true,
  }), { setTimer, timeout: [AGENT_PROBE_TIMEOUT_MS, new Error("Agent probe request timed out")] });
}

/**
 * The agent's diff from its own machine (SPEC §20.4 "Remote agent diffs"):
 * against its merge base with main for `base` `main` (`o`), and with its
 * manager's branch for `manager` (`O`). A busy refusal is a
 * {@link PeerBusyReply}. There is no overall deadline: each read has the
 * transfer idle timeout, so a large patch on a slow link still arrives.
 */
export function requestAgentDiff(conn: PairConnection, repo: string, id: string, base: AgentDiffBase, setTimer = realTimer): Promise<AgentDiff> {
  return clientExchange(conn, encodeJson({ op: "agent-diff", repo, id, base }), { read: (stream, options) => readDiffReply(stream, options, base) }, { setTimer });
}

/** A frame header's body entry: a size from `min` to {@link MAX_AGENT_DIFF_BYTES} and a SHA-256, or null. */
function diffBody(value: Record<string, unknown>, min: number): { size: number; sha256: string } | null {
  const { size, sha256 } = value;
  return typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) &&
    typeof size === "number" && Number.isSafeInteger(size) && size >= min && size <= MAX_AGENT_DIFF_BYTES ? { size, sha256 } : null;
}

/**
 * An `agent-diff` header for `base`, or null when any field is malformed:
 * `base` a full commit id, the worktree patch's `size` and `sha256`, and
 * `manager`, required: null for the `main` base, and for the `manager` base
 * the manager's branch (`agent/<valid agent id>`) with its patch's `size` and
 * `sha256`. The `main` base's patch is never empty (the host refuses an
 * empty diff); either of the `manager` base's patches can be.
 */
function parseDiffHeader(header: unknown, base: AgentDiffBase): { base: string; patch: { size: number; sha256: string }; manager: { ref: string; size: number; sha256: string } | null } | null {
  if (!isObject(header) || header.op !== "agent-diff" || typeof header.base !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(header.base)) return null;
  const patch = diffBody(header, base === "main" ? 1 : 0);
  if (!patch || !("manager" in header)) return null;
  if (base === "main") return header.manager === null ? { base: header.base, patch, manager: null } : null;
  if (!isObject(header.manager) || !isManagerRef(header.manager.ref)) return null;
  const manager = diffBody(header.manager, 0);
  return manager && { base: header.base, patch, manager: { ref: header.manager.ref, ...manager } };
}

/** One body of `size` bytes, checked against `sha256`; a mismatch is `mismatch`. */
async function readDiffBody(stream: Pick<PairStream, "read">, { size, sha256 }: { size: number; sha256: string }, mismatch: string,
  options: FileBodyOptions): Promise<Buffer> {
  const body = Buffer.allocUnsafe(size);
  let offset = 0;
  const digest = await streamFileBody(stream, size, chunk => {
    body.set(chunk, offset);
    offset += chunk.length;
  }, options);
  if (digest !== sha256) throw new PeerProtocolError(mismatch);
  return body;
}

async function readDiffReply(stream: Pick<PairStream, "read">, options: FileBodyOptions, base: AgentDiffBase): Promise<AgentDiff> {
  const prefix = await readHeaderBytes(stream, 4, options);
  if (prefix[0] !== 0) {
    // Standard JSON refusal, including a busy or older peer.
    const parts = [prefix];
    let length = prefix.length;
    while (length <= PEER_MAX_REQUEST_BYTES) {
      const chunk = await waitForIO(options, () => stream.read(PEER_MAX_REQUEST_BYTES + 1 - length));
      if (!chunk.length) {
        const reply = decodeObject(Buffer.concat(parts), "reply");
        if (reply.op === "error" && typeof reply.reason === "string") {
          const reason = sendDiagnostic(reply.reason);
          throw reason === "busy, try again" ? new PeerBusyReply(reason) : new PeerErrorReply(reason);
        }
        break;
      }
      parts.push(Buffer.from(chunk));
      length += chunk.length;
    }
    throw new PeerProtocolError("Malformed agent-diff reply");
  }
  const header = parseDiffHeader(await decodeFrameHeader(stream, prefix, options), base);
  if (!header) throw new PeerProtocolError("Malformed agent-diff header");
  const patch = await readDiffBody(stream, header.patch, "Agent diff hash mismatch", options);
  let manager: ManagerDiff | null = null;
  if (header.manager) manager = { ref: header.manager.ref, patch: await readDiffBody(stream, header.manager, "Manager branch diff hash mismatch", options) };
  await requireSendFin(stream, options);
  return { base: header.base, patch, manager };
}

/**
 * Copy the other install's watch log files (SPEC §20.4 "Watch log copies").
 * `clock` (epoch ms) stamps the request and the reply on this side, so the
 * caller can compare the peer's `now` with this machine's clock. There is no
 * overall deadline: each read has the transfer idle timeout, and `signal`
 * stops the exchange. `report` hears of the bodies as they arrive, so the
 * copy can count as a transfer (service.ts `fetchWatchLog`).
 */
export async function requestWatchLog(conn: PairConnection, setTimer = realTimer, signal?: AbortSignal, clock: () => number = Date.now,
  { includeCoordinatorStatus = true, report }: { includeCoordinatorStatus?: boolean; report?: WatchLogReport } = {}): Promise<PeerWatchLog> {
  const sentAt = clock();
  const request = includeCoordinatorStatus ? { op: "watch-log", includeCoordinatorStatus: true } : { op: "watch-log" };
  const reply = await clientExchange(conn, encodeJson(request), {
    read: (stream, options) => readWatchLogReply(stream, options, clock, report),
  }, { setTimer, signal });
  return { ...reply, sentAt };
}

/** The largest epoch ms a Date holds (ECMA-262 time values). */
const MAX_DATE_MS = 8.64e15;

/** A watch-log copy's progress on the requesting side. */
export interface WatchLogReport {
  /** A valid header arrived: `files` bodies of `bytes` in all follow. */
  header(files: number, bytes: number): void;
  /** The cumulative body bytes received so far. */
  progress(bytes: number): void;
}

async function readBulkRefusal(stream: Pick<PairStream, "read">, prefix: Buffer, options: FileBodyOptions, op: string): Promise<string> {
  const parts = [prefix];
  let length = prefix.length;
  for (;;) {
    const chunk = await waitForIO(options, () => stream.read(PEER_MAX_REQUEST_BYTES + 1 - length));
    if (!chunk.length) break;
    parts.push(Buffer.from(chunk));
    length += chunk.length;
    if (length > PEER_MAX_REQUEST_BYTES) throw new PeerProtocolError(`Malformed ${op} reply`);
  }
  const reply = decodeObject(Buffer.concat(parts), "reply");
  if (reply.op === "error" && typeof reply.reason === "string") return sendDiagnostic(reply.reason);
  throw new PeerProtocolError(`Malformed ${op} reply`);
}

async function readWatchLogReply(stream: Pick<PairStream, "read">, options: FileBodyOptions, clock: () => number, report?: WatchLogReport): Promise<Omit<PeerWatchLog, "sentAt">> {
  const prefix = await readHeaderBytes(stream, 4, options);
  if (prefix[0] !== 0) throw new PeerErrorReply(`the peer replied: ${await readBulkRefusal(stream, prefix, options, "watch-log")}`);
  const header = await decodeFrameHeader(stream, prefix, options);
  const headerAt = clock();
  const malformed = () => new PeerProtocolError("Malformed watch-log header");
  if (!header || typeof header !== "object" || Array.isArray(header)) throw malformed();
  const { op, now, version, name: machine, files } = header as Record<string, unknown>;
  // `now` must be a time a Date can hold (|now| ≤ 8.64e15 ms): export.txt prints it as one.
  if (op !== "watch-log" || typeof now !== "number" || !Number.isFinite(now) || Math.abs(now) > MAX_DATE_MS || typeof version !== "string" ||
      typeof machine !== "string" || !Array.isArray(files) || files.length > WATCH_LOG_FILE_NAMES.length) throw malformed();
  const seen = new Set<string>();
  let total = 0;
  const entries = files.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw malformed();
    const { name, size, sha256 } = entry as Record<string, unknown>;
    // Only allow known names: the requesting side writes each file under its name.
    if (!isWatchLogFileName(name) || seen.has(name) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw malformed();
    seen.add(name);
    total += size;
    return { name, size, sha256 };
  });
  if (total > WATCH_LOG_MAX_BYTES) throw new PeerProtocolError(`The watch-log reply declares ${total} bytes, over the ${WATCH_LOG_MAX_BYTES}-byte limit`);
  report?.header(entries.length, total);
  const bodies: WatchLogFile[] = [];
  let received = 0;
  for (const { name, size, sha256 } of entries) {
    const body = Buffer.allocUnsafe(size);
    let offset = 0;
    const digest = await streamFileBody(stream, size, chunk => {
      body.set(chunk, offset);
      offset += chunk.length;
    }, { ...options, onProgress: bytes => report?.progress(received + bytes) });
    if (digest !== sha256) throw new PeerProtocolError(`${name} hash mismatch`);
    received += size;
    bodies.push({ name, body });
  }
  await requireSendFin(stream, options);
  return { name: cleanRemoteText(machine), version: cleanRemoteText(version), now, headerAt, doneAt: clock(), files: bodies };
}

const USAGE_SNAPSHOT_OP = "usage-snapshot";
const USAGE_SCAN_OP = "usage-scan";
const USAGE_SNAPSHOT_UNPUBLISHED = "No published usage snapshot";
const USAGE_SNAPSHOT_UNAVAILABLE = "Usage snapshots are unavailable";
const closingUsageStreams = new WeakSet<PairConnection>();

/** Receive one framed file body without buffering it in memory. */
export function requestUsageSnapshot(conn: PairConnection, sink: (chunk: Uint8Array) => Promise<void>,
  setTimer = realTimer, signal?: AbortSignal, report?: WatchLogReport): Promise<void> {
  if (closingUsageStreams.has(conn)) return Promise.reject(new Error("Previous usage snapshot stream is still closing"));
  return clientExchange(conn, encodeJson({ op: USAGE_SNAPSHOT_OP }), {
    read: async (stream, options) => {
      const prefix = await readHeaderBytes(stream, 4, options);
      if (prefix[0] !== 0) {
        const reason = await readBulkRefusal(stream, prefix, options, USAGE_SNAPSHOT_OP);
        if (reason === `unknown op "${USAGE_SNAPSHOT_OP}"` || reason === USAGE_SNAPSHOT_UNAVAILABLE) {
          throw new PeerErrorReply("Peer does not support usage snapshots");
        }
        throw new PeerErrorReply(reason);
      }
      const header = await decodeFrameHeader(stream, prefix, options);
      if (!isObject(header) || header.op !== USAGE_SNAPSHOT_OP || !Number.isSafeInteger(header.version)) {
        throw new PeerProtocolError("Malformed usage snapshot header");
      }
      if (header.version !== USAGE_SNAPSHOT_VERSION) throw new PeerProtocolError(`Unsupported usage snapshot version ${header.version}`);
      const { size, sha256 } = header;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 100 || size > MAX_USAGE_SNAPSHOT_BYTES ||
          typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new PeerProtocolError("Invalid usage snapshot length or digest");
      }
      report?.header(1, size);
      const digest = await streamFileBody(stream, size, sink, { ...options, onProgress: bytes => report?.progress(bytes) });
      if (digest !== sha256) throw new PeerProtocolError("Usage snapshot digest mismatch");
      await requireSendFin(stream, options);
    },
  }, {
    setTimer, signal,
    onAbortedStream: stopped => {
      // iroh serializes a receive and its stop. The peer can leave that read
      // pending, so let the transport drain it without dropping other streams.
      // Allow only one abandoned usage stream per connection.
      closingUsageStreams.add(conn);
      const release = () => { closingUsageStreams.delete(conn); };
      void stopped.then(release, release);
    },
  });
}

export const NEW_AGENT_UNKNOWN = "Remote start outcome unknown. Check the peer for the agent.";

export function requestUsageScan(conn: PairConnection, setTimer: Timer, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient">): Promise<void> {
  // Opening and writing the stream have IO deadlines. The reply can take as
  // long as the scan itself and is tied to this connection, with no retry.
  return clientExchange(conn, encodeJson({ op: USAGE_SCAN_OP }), bytes => decodeReply<void>(bytes, {
    malformed: "Invalid usage scan acknowledgement",
    success: reply => reply.op === USAGE_SCAN_OP && reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
  }), { setTimer, ...transfer, unknownAfterFin: "Usage scan outcome unknown (no valid acknowledgement from peer)" });
}

/**
 * Without files, one JSON request. With files, a framed request like `send`:
 * the 30 s deadline starts when the reply says the files are received
 * ({@link NEW_AGENT_FILES_RECEIVED}), and the transfer before it, including
 * the bodies still in flight after FIN, has the send's idle timeouts. After
 * FIN a lost reply leaves the outcome unknown.
 */
export async function requestNewAgent(conn: PairConnection, { repo, type, name, prompt, autoRetire, files = [] }: RemoteNewAgentRequest, setTimer: Timer, transfer: OutgoingTransfer = {}): Promise<string> {
  const framed = files.length > 0;
  if (framed && !transfer.filesDir) throw new Error("Missing staged attachments");
  const tooLong = new PeerProtocolError(`request longer than ${NEW_AGENT_MAX_REQUEST_BYTES} bytes`);
  let bytes: Uint8Array;
  if (!framed) {
    bytes = encodeJson({ op: "new-agent", repo, type, name, prompt, autoRetire });
    if (bytes.length > NEW_AGENT_MAX_REQUEST_BYTES) throw tooLong;
  } else {
    const header: NewAgentHeader = {
      op: "new-agent", repo, type, ...(name !== undefined && { name }), prompt, ...(autoRetire !== undefined && { autoRetire }), files,
    };
    // The frame header has the same 256 KiB cap.
    try { bytes = encodeFrameHeader(header); } catch { throw tooLong; }
  }
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    successFirst: true,
    success: reply => reply.ok === true && typeof reply.id === "string" && isValidAgentId(reply.id) ? reply.id : NOT_SUCCESS,
    refusal: framed ? sendDiagnostic : cleanRemoteText,
    malformed: "malformed new-agent reply",
  }), {
    setTimer, timeout: [NEW_AGENT_TIMEOUT_MS, new Error("Remote agent request timed out after 30 s. Check the peer for the agent.")],
    // Both forms can be aborted (dashboard shutdown); the file transfer is framed-only.
    signal: transfer.signal, onSent: transfer.onSent,
    ...framed && { ...transfer, files, timeoutAfterBodyReceived: true, unknownAfterFin: NEW_AGENT_UNKNOWN },
  });
}

/**
 * Lifecycle commands use their own overall deadline. A merge may be silent for
 * two minutes. A reply without `pushFailure` or `warnings` (no failed push,
 * or an older install) leaves them undefined.
 */
export async function requestLifecycle(conn: PairConnection, request: LifecycleWireRequest, machine: string, setTimer: Timer, transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient">): Promise<LifecycleWireReply> {
  const bytes = encodeJson({ ...request, op: "lifecycle" });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) throw new Error("Lifecycle request exceeds the request limit");
  return exchangeChange(conn, bytes, payload => decodeReply(payload, {
    success: reply => {
      if (reply.ok !== true || typeof reply.output !== "string" ||
          (reply.pushFailure !== undefined && typeof reply.pushFailure !== "string") ||
          (reply.warnings !== undefined && typeof reply.warnings !== "string") ||
          (reply.cleanupError !== undefined && (typeof reply.cleanupError !== "string" || !reply.cleanupError.trim() || reply.pushPending !== true)) ||
          (reply.pushPending !== undefined && (reply.pushPending !== true || !request.pushToken || reply.pushFailure !== undefined))) return NOT_SUCCESS;
      return {
        output: lifecycleText(reply.output),
        ...(reply.pushFailure ? { pushFailure: lifecycleText(reply.pushFailure) } : {}),
        ...(reply.warnings ? { warnings: lifecycleText(reply.warnings) } : {}),
        ...(reply.cleanupError ? { cleanupError: lifecycleText(reply.cleanupError) } : {}),
        ...(reply.pushPending === true && { pushPending: true }),
      };
    },
    refusal: (text, reply) => {
      const reason = lifecycleText(text);
      if (!Array.isArray(reply.candidates)) return reason;
      const addresses = reply.candidates.map(candidate => {
        if (!isStoredRepoName(candidate?.repo) || typeof candidate.id !== "string" || !isValidAgentId(candidate.id)) {
          throw new PeerProtocolError("Malformed rehire candidate");
        }
        return suggestedAddress(`${machine}/${candidate.repo}/${candidate.id}`);
      }).sort();
      return `${reason}; use ${addresses.join(" or ")}`;
    },
    malformed: "Malformed lifecycle reply",
  }), machine, lifecycleTimeout(request.action), { ...transfer, setTimer });
}

/**
 * One half of a move check, answered by `machine` (SPEC §20.4 "Moving
 * agents"): `source` when it has the agent, `target` when it would receive
 * it. A read: a timeout or a lost reply is a failure, not an unknown outcome.
 * A machine whose ib has no move checks answers `unknown op`, which is
 * reported as such.
 */
export async function requestMoveCheck<R extends MoveCheckRequest>(conn: PairConnection, request: R, machine: string, setTimer: Timer,
  transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient">): Promise<MoveCheckReply<R["role"]>> {
  const bytes = encodeJson({ ...request, op: MOVE_CHECK_OP });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) throw new Error("Move check request exceeds the request limit");
  // The deadline ends the wait the way Ctrl-C does, through the signal, so
  // neither one closes the connection: the stream is left to settle on its
  // own (the receiver answers within its own deadline), and every other
  // stream on the connection keeps going.
  const timedOut = new Error(`Move check on ${machine} timed out`);
  const deadline = new AbortController();
  const stop = setTimer(MOVE_CHECK_TIMEOUT_MS, () => deadline.abort(timedOut));
  // A requester that is gone (the CLI exited after Ctrl-C) ends the wait the
  // same way, so its teardown stays on this stream too.
  const gone = new AbortController();
  const verifyClient = transfer?.verifyClient && (() => {
    try { transfer.verifyClient!(); } catch (err) { gone.abort(err); throw err; }
  });
  try {
    return await clientExchange(conn, bytes, payload => decodeReply(payload, {
      success: reply => (reply.op === MOVE_CHECK_OP && parseMoveCheckReply(reply, request)) || NOT_SUCCESS,
      refusal: reason => reason === `unknown op "${MOVE_CHECK_OP}"`
        ? `${machine} runs an ib without move checks; update ib there`
        : cleanRemoteText(reason),
      malformed: "Malformed move-check reply",
    }), {
      verifyClient, setTimer,
      signal: AbortSignal.any([...transfer?.signal ? [transfer.signal] : [], deadline.signal, gone.signal]),
      onAbortedStream: stopped => { void stopped.catch(() => {}); },
    });
  } catch (err) {
    if (deadline.signal.aborted && !transfer?.signal?.aborted && !gone.signal.aborted) throw timedOut;
    throw err;
  } finally { stop(); }
}

/**
 * Push a bundle of agent `header.id`'s commits to `machine` (SPEC §20.4
 * "Carrying commits"): the frame header, the staged body (file `0` in
 * `filesDir`), then FIN. The reply names the head the machine keeps under its
 * hidden ref. A reply lost after FIN leaves the outcome unknown, since the
 * machine may have stored it. A machine whose ib has no move bundles refuses
 * the frame.
 */
export function requestMoveBundle(conn: PairConnection, header: MoveBundleHeader, head: string, filesDir: string, machine: string, setTimer: Timer,
  transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<CarriedCommits> {
  if (closingBundleStreams.has(conn)) return Promise.reject(new Error(`A cancelled carry of commits with ${machine} is still closing; try again`));
  // A requester that is gone (a cancel seen at a client check) ends the
  // exchange through its signal, as Ctrl-C does, so the stream is left to
  // settle and the connection's other streams keep going.
  const gone = new AbortController();
  const verifyClient = transfer?.verifyClient && (() => {
    try { transfer.verifyClient!(); } catch (err) { gone.abort(err); throw err; }
  });
  let finAttempted = false;
  let receiptAfterFin = false;
  return clientExchange(conn, encodeFrameHeader(header), payload => decodeReply(payload, {
    successFirst: true,
    // Success only for a receipt newline (the receiver had the body and FIN)
    // that began arriving after this side had sent the whole body and
    // attempted FIN, for the head sent, kept under the hidden ref. Anything
    // else after FIN is malformed, so its outcome is unknown.
    success: reply => {
      // The receiver's ref update was still running: neither a success nor a
      // refusal. Only after the receipt, with its reason: else it is malformed.
      if (reply.op === MOVE_BUNDLE_OP && reply.ok === false && reply.unknown === true && receiptAfterFin &&
          payload[0] === BODY_RECEIVED[0] && typeof reply.reason === "string") {
        throw new RefUpdateUnfinished(`its update of ${incomingCommitsRef(header.id)} had not finished; it may still land`);
      }
      if (!receiptAfterFin || payload[0] !== BODY_RECEIVED[0] || reply.op !== MOVE_BUNDLE_OP || reply.ok !== true) return NOT_SUCCESS;
      const carried = parseCarriedCommits(reply, header.id);
      return carried && carried.ref !== null && carried.head === head ? carried : NOT_SUCCESS;
    },
    refusal: reason => reason === "Malformed frame header" ? `${machine} runs an ib without move bundles; update ib there` : sendDiagnostic(reason),
    malformed: "Malformed move-bundle reply",
  }), {
    ...transfer, verifyClient, signal: AbortSignal.any([...transfer?.signal ? [transfer.signal] : [], gone.signal]),
    onFinAttempt: () => { finAttempted = true; },
    onReplyStart: () => { receiptAfterFin = finAttempted; },
    setTimer, filesDir, files: [{ size: header.size } as AttachmentEntry],
    // The receiver's markers while the body arrives (at most one per KiB received), and its spaces between the store's phases.
    replyProgress: { byte: MOVE_BUNDLE_PROGRESS_BYTE, maxCount: Math.ceil(header.size / 1024) + 1, afterReceipt: 4, idleTimeoutMs: IDLE_TIMEOUT_MS },
    // Unknown after FIN, keeping the receiver's word when it said its update was still running.
    unknownAfterFin: cause => cause instanceof RefUpdateUnfinished
      ? new Error(`outcome unknown — check ${machine}: ${cause.message}`, { cause })
      : new Error(`outcome unknown — check ${machine}`, { cause }),
    onAbortedStream: abandonBundleStream(conn),
  });
}

/**
 * Bundle streams a cancel left to settle, one per connection: the peer can
 * hold a read open, so a cancelled carry does not take the connection down
 * (its other streams keep going), and the next carry on it waits until that
 * stream is gone, as a usage snapshot's does.
 */
const closingBundleStreams = new WeakSet<PairConnection>();
const abandonBundleStream = (conn: PairConnection) => (stopped: Promise<unknown>) => {
  closingBundleStreams.add(conn);
  const release = () => { closingBundleStreams.delete(conn); };
  void stopped.then(release, release);
};

/**
 * Pull a bundle of agent `request.id`'s commits after `request.shared` from
 * `machine`, writing its body to `sink` as it arrives (SPEC §20.4 "Carrying
 * commits"). Size 0 means the machine had nothing to carry: the branch adds
 * no commit after the shared one.
 */
export function requestMoveBundleFetch(conn: PairConnection, request: MoveBundleRequest, sink: (chunk: Uint8Array) => Promise<void>,
  machine: string, setTimer: Timer,
  transfer?: Pick<OutgoingTransfer, "signal" | "onProgress" | "verifyClient"> & { onHeader?: (bytes: number) => void }): Promise<{ head: string; size: number }> {
  if (closingBundleStreams.has(conn)) return Promise.reject(new Error(`A cancelled carry of commits with ${machine} is still closing; try again`));
  // The requester is checked before the stream opens and before FIN, so a
  // cancel does not set the other machine packing; one that is gone ends
  // the exchange through its signal, as for a push.
  const gone = new AbortController();
  const verifyClient = transfer?.verifyClient && (() => {
    try { transfer.verifyClient!(); } catch (err) { gone.abort(err); throw err; }
  });
  return clientExchange(conn, encodeJson({ op: MOVE_BUNDLE_FETCH_OP, ...request }), {
    read: async (stream, options) => {
      const prefix = await readHeaderBytes(stream, 4, options);
      if (prefix[0] !== 0) {
        const reason = await readBulkRefusal(stream, prefix, options, MOVE_BUNDLE_FETCH_OP);
        throw new PeerErrorReply(reason === `unknown op "${MOVE_BUNDLE_FETCH_OP}"` ? `${machine} runs an ib without move bundles; update ib there` : reason);
      }
      const header = await decodeFrameHeader(stream, prefix, options);
      if (!isObject(header) || header.op !== MOVE_BUNDLE_FETCH_OP) throw new PeerProtocolError("Malformed move-bundle-fetch header");
      const { head, size, sha256 } = header;
      if (typeof head !== "string" || !COMMIT_ID.test(head) || typeof size !== "number" || !Number.isSafeInteger(size) ||
          size < 0 || size > MAX_MOVE_BUNDLE_BYTES || (size > 0 ? typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) : sha256 !== undefined)) {
        throw new PeerProtocolError("Malformed move-bundle-fetch header");
      }
      if (size > 0) {
        transfer?.onHeader?.(size);
        const digest = await streamFileBody(stream, size, sink, { ...options, onProgress: transfer?.onProgress });
        if (digest !== sha256) throw new PeerProtocolError("The bundle arrived damaged (SHA-256 mismatch)");
      }
      await requireSendFin(stream, options);
      return { head, size };
    },
  }, {
    setTimer, verifyClient, signal: AbortSignal.any([...transfer?.signal ? [transfer.signal] : [], gone.signal]),
    onAbortedStream: abandonBundleStream(conn),
  });
}

/**
 * Push a moved agent's pack to `machine` (SPEC §20.4 "Moving agents"): the
 * frame header, the staged pack (file `0` in `filesDir`), then FIN. The
 * receiver imports and rehires it, with progress markers and a receipt as a
 * bundle push has. A refusal means nothing was rehired there; a reply lost
 * after FIN leaves the outcome unknown.
 */
export function requestMoveImport(conn: PairConnection, header: MoveImportHeader, filesDir: string, machine: string, setTimer: Timer,
  transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<ImportedAgent> {
  if (closingBundleStreams.has(conn)) return Promise.reject(new Error(`A cancelled move with ${machine} is still closing; try again`));
  const gone = new AbortController();
  const verifyClient = transfer?.verifyClient && (() => {
    try { transfer.verifyClient!(); } catch (err) { gone.abort(err); throw err; }
  });
  let finAttempted = false;
  let receiptAfterFin = false;
  return clientExchange(conn, encodeFrameHeader(header), payload => decodeReply(payload, {
    successFirst: true,
    success: reply => {
      if (!receiptAfterFin || payload[0] !== BODY_RECEIVED[0] || reply.op !== MOVE_IMPORT_OP || reply.ok !== true) return NOT_SUCCESS;
      const moved = parseImportedAgent(reply);
      // One line each, long enough for a reason and the command that fixes it.
      return moved ? {
        ...moved, message: sendDiagnostic(moved.message), ...moved.stopped !== undefined && { stopped: sendDiagnostic(moved.stopped) },
        warnings: moved.warnings.map(sendDiagnostic),
      } : NOT_SUCCESS;
    },
    refusal: reason => reason === "Malformed frame header" ? `${machine} runs an ib without moves; update ib there` : sendDiagnostic(reason),
    malformed: "Malformed move-import reply",
  }), {
    ...transfer, verifyClient, signal: AbortSignal.any([...transfer?.signal ? [transfer.signal] : [], gone.signal]),
    onFinAttempt: () => { finAttempted = true; },
    onReplyStart: () => { receiptAfterFin = finAttempted; },
    setTimer, filesDir, files: [{ size: header.size } as AttachmentEntry],
    // Body markers (at most one per KiB received), then, after the receipt, the
    // phase spaces and the import's heartbeat (a space every 10 s while it runs).
    replyProgress: {
      byte: MOVE_BUNDLE_PROGRESS_BYTE, maxCount: Math.ceil(header.size / 1024) + 1, afterReceipt: 4 + MOVE_EXPORT_MAX_MARKS, idleTimeoutMs: IDLE_TIMEOUT_MS,
    },
    unknownAfterFin: `outcome unknown — check ${machine}`,
    onAbortedStream: abandonBundleStream(conn),
  });
}

/** The most heartbeat spaces one side of a move sends while it works: one per 10 s for two hours. */
const MOVE_EXPORT_MAX_MARKS = 720;

/**
 * Ask `machine` to retire its agent and send its pack (SPEC §20.4 "Moving
 * agents"), writing the body to `sink` as it arrives. A refusal before the
 * body means the agent was not taken from there (or was rehired there again).
 */
export function requestMoveExport(conn: PairConnection, request: MoveExportRequest, sink: (chunk: Uint8Array) => Promise<void>,
  machine: string, setTimer: Timer,
  transfer?: Pick<OutgoingTransfer, "signal" | "onProgress" | "verifyClient"> & {
    /** The pack's size, archive key and whether the agent was running, once its frame is read: what a restore names. */
    onHeader?: (bytes: number, archiveKey: string, running: boolean) => void;
    onBeat?: () => void;
  }): Promise<{ archiveKey: string; size: number }> {
  if (closingBundleStreams.has(conn)) return Promise.reject(new Error(`A cancelled move with ${machine} is still closing; try again`));
  const gone = new AbortController();
  const verifyClient = transfer?.verifyClient && (() => {
    try { transfer.verifyClient!(); } catch (err) { gone.abort(err); throw err; }
  });
  return clientExchange(conn, encodeJson({ op: MOVE_EXPORT_OP, ...request }), {
    read: async (stream, options) => {
      // Spaces, one at a time, while the paired machine stops, retires and
      // packs the agent: each starts this wait again (an ib before them sends none).
      let first = await readHeaderBytes(stream, 1, options);
      for (let marks = 1; first[0] === MOVE_BUNDLE_PROGRESS_BYTE; marks++) {
        if (marks > MOVE_EXPORT_MAX_MARKS) throw new PeerProtocolError("Too many progress markers in the reply");
        transfer?.onBeat?.();
        first = await readHeaderBytes(stream, 1, options);
      }
      const prefix = Buffer.concat([first, await readHeaderBytes(stream, 3, options)]);
      if (prefix[0] !== 0) {
        const reason = await readBulkRefusal(stream, prefix, options, MOVE_EXPORT_OP);
        throw new PeerErrorReply(reason === `unknown op "${MOVE_EXPORT_OP}"` ? `${machine} runs an ib without moves; update ib there` : reason);
      }
      const header = await decodeFrameHeader(stream, prefix, options);
      if (!isObject(header) || header.op !== MOVE_EXPORT_OP) throw new PeerProtocolError("Malformed move-export header");
      const { archiveKey, size, sha256, running } = header;
      if (typeof archiveKey !== "string" || !archiveKey.endsWith(`-${request.id}`) || !/^\d{8}-\d{6}-[a-zA-Z0-9_-]+$/.test(archiveKey) ||
          typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_MOVE_PACK_BYTES ||
          typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || typeof running !== "boolean") {
        throw new PeerProtocolError("Malformed move-export header");
      }
      transfer?.onHeader?.(size, archiveKey, running);
      const digest = await streamFileBody(stream, size, sink, { ...options, onProgress: transfer?.onProgress });
      if (digest !== sha256) throw new PeerProtocolError("The pack arrived damaged (SHA-256 mismatch)");
      await requireSendFin(stream, options);
      return { archiveKey, size };
    },
  }, {
    setTimer, verifyClient, signal: AbortSignal.any([...transfer?.signal ? [transfer.signal] : [], gone.signal]),
    onAbortedStream: abandonBundleStream(conn),
  });
}

/**
 * Ask `machine` to rehire an agent it sent in a pull that did not land, from
 * exactly archive `archiveKey` (SPEC §20.4 "Moving an agent"). Its spaces
 * while it works each start this wait again. An ib without moves refuses the
 * op; a lost reply leaves the outcome open, which the caller says.
 */
export function requestMoveRestore(conn: PairConnection, request: MoveRestoreRequest, machine: string, setTimer: Timer,
  transfer?: { signal?: AbortSignal; onBeat?: () => void }): Promise<RestoreOutcome> {
  return clientExchange(conn, encodeJson({ op: MOVE_RESTORE_OP, ...request }), {
    read: async (stream, options) => {
      let first = await readHeaderBytes(stream, 1, options);
      for (let marks = 1; first[0] === MOVE_BUNDLE_PROGRESS_BYTE; marks++) {
        if (marks > MOVE_EXPORT_MAX_MARKS) throw new PeerProtocolError("Too many progress markers in the reply");
        transfer?.onBeat?.();
        first = await readHeaderBytes(stream, 1, options);
      }
      const parts: Uint8Array[] = [first];
      let length = first.length;
      for (;;) {
        const chunk = await waitForIO(options, () => stream.read(Math.min(CHUNK_BYTES, PEER_MAX_REPLY_BYTES + 1 - length)));
        if (!chunk.length) break;
        length += chunk.length;
        if (length > PEER_MAX_REPLY_BYTES) throw new PeerProtocolError("Malformed move-restore reply");
        parts.push(chunk);
      }
      return decodeReply(Buffer.concat(parts, length), {
        success: reply => {
          const { state, detail } = reply;
          if (reply.op !== MOVE_RESTORE_OP || reply.ok !== true || typeof detail !== "string" ||
              (state !== "resumed" && state !== "paused" && state !== "stopped" && state !== "active" && state !== "retired")) return NOT_SUCCESS;
          return { state, detail: sendDiagnostic(detail) };
        },
        refusal: reason => reason === `unknown op "${MOVE_RESTORE_OP}"` ? `${machine} runs an ib without moves; update ib there` : sendDiagnostic(reason),
        malformed: "Malformed move-restore reply",
      });
    },
  }, { setTimer, signal: transfer?.signal });
}

/** Tell `machine` that a pull of the archive `archiveKey` landed here, so its export is settled. Best effort. */
export function requestMoveSettled(conn: PairConnection, request: Omit<MoveRestoreRequest, "resume">, setTimer: Timer): Promise<void> {
  return clientExchange(conn, encodeJson({ op: MOVE_SETTLED_OP, ...request }), payload => decodeReply(payload, {
    success: reply => reply.op === MOVE_SETTLED_OP && reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
    malformed: "Malformed move-settled reply",
  }), { setTimer, timeout: [PEER_REQUEST_TIMEOUT_MS, new Error("move-settled request timed out")] });
}

/** Deliver one push result on the trusted link. The recipient matches it to its own request. */
export function requestMergePush(conn: PairConnection, result: MergePushNotification, setTimer: Timer, signal?: AbortSignal): Promise<void> {
  let bytes = encodeJson({ op: "merge-push", ...result });
  if (result.status === "failed" && bytes.length > PEER_MAX_REQUEST_BYTES) {
    bytes = encodeJson({ op: "merge-push", ...result, failure: result.failure.slice(0, 750) });
  }
  if (bytes.length > PEER_MAX_REQUEST_BYTES) return Promise.reject(new Error("Merge push notification exceeds the request limit"));
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    success: reply => reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
    malformed: "Malformed merge push acknowledgement",
  }), { setTimer, signal, timeout: [PEER_REQUEST_TIMEOUT_MS, new Error("Merge push notification timed out")] });
}

/**
 * The exchange of a change on `machine` (a lifecycle command, a permissions
 * change), whose outcome a lost reply leaves unknown: its timeout, a failure
 * after FIN (a dropped link, a malformed reply) and a stream operation past
 * its idle deadline all report `outcome unknown — check <machine>` (SPEC
 * §20.4 "Remote lifecycle commands", "Remote permissions"). An error reply is
 * the other side's refusal and stays one.
 */
async function exchangeChange<T>(conn: PairConnection, bytes: Uint8Array, decode: (bytes: Uint8Array) => T, machine: string, timeoutMs: number,
  options: Omit<ClientOptions, "timeout" | "unknownAfterFin">): Promise<T> {
  const unknown = new Error(`outcome unknown — check ${machine}`);
  try {
    return await clientExchange(conn, bytes, decode, { ...options, unknownAfterFin: unknown.message, timeout: [timeoutMs, unknown] });
  } catch (err) {
    if (err instanceof TransferIdleError) throw unknown;
    throw err;
  }
}

export function requestPublishAgentTypes(conn: PairConnection, request: AgentTypePublishRequest, machine: string, setTimer: Timer, onProgress?: (bytes: number) => void): Promise<void> {
  return clientExchange(conn, request, payload => decodeReply(payload, {
    success: reply => payload[0] === BODY_RECEIVED[0] && reply.ok === true ? undefined : NOT_SUCCESS,
    // Older receivers reject this framed op before reading its body.
    refusal: reason => reason === "Malformed frame header" ? AGENT_TYPE_PUBLISH_UNAVAILABLE : sendDiagnostic(reason),
    malformed: "Malformed agent type publish reply",
  }), {
    setTimer, onProgress, timeoutAfterBodyReceived: true,
    replyProgress: { byte: AGENT_TYPE_PUBLISH_PROGRESS_BYTE, maxCount: request[1].length, idleTimeoutMs: AGENT_TYPE_PUBLISH_REPLY_IDLE_MS },
    timeout: [AGENT_TYPE_PUBLISH_ACK_TIMEOUT_MS, new Error("Agent type publish acknowledgement timed out")],
    unknownAfterFin: cause => new AgentTypePublishUnconfirmed(`outcome unknown — check ${machine}`, { cause }),
  });
}

/**
 * The managers `r` offers one of the other install's agents, in its picker's
 * order (SPEC §20.4 "Remote nickname, nuke and reassign"). A read: a timeout
 * or a lost reply just fails, and `busy, try again` (it shares the right-pane
 * reads' slots) is a {@link PeerBusyReply}. A reply with more than
 * {@link MAX_REASSIGN_CANDIDATES} ids, or an id that is not a valid agent id
 * of at most {@link REMOTE_MANAGER_ID_MAX_CHARS} characters, is malformed.
 */
export function requestReassignCandidates(conn: PairConnection, repo: string, id: string, setTimer: Timer): Promise<string[]> {
  const bytes = encodeJson({ op: "reassign-candidates", repo, id });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) return Promise.reject(new Error("Reassign candidates request exceeds the request limit"));
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    success: reply => {
      const { candidates } = reply;
      if (reply.op !== "reassign-candidates" || !Array.isArray(candidates) || candidates.length > MAX_REASSIGN_CANDIDATES ||
          !candidates.every(isRemoteManagerId)) return NOT_SUCCESS;
      return [...candidates];
    },
    refusal: cleanRemoteText,
    malformed: "malformed reassign-candidates reply",
    busy: true,
  }), { setTimer, timeout: [15_000, new Error("Reassign candidates request timed out")] });
}

function lifecycleText(text: string): string {
  return stripAnsi(text).split("\n").map(line => line.replace(/[\p{Cc}\p{Cf}]/gu, " ")).join("\n").slice(0, 32_768);
}

/** Acknowledge one of the other install's pending questions (SPEC §20.4). */
export function requestAcknowledge(conn: PairConnection, repo: string, id: string, setTimer: Timer): Promise<void> {
  return clientExchange(conn, encodeJson({ op: "acknowledge", repo, id }), payload => decodeReply(payload, {
    successFirst: true,
    success: reply => reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
    malformed: "malformed acknowledge reply",
  }), { setTimer, timeout: [PEER_REQUEST_TIMEOUT_MS, new Error("Acknowledge request timed out")] });
}

/** A change re-seals a sandboxed agent and enqueues a message to it before the reply. */
const PERMISSIONS_TIMEOUT_MS = 30_000;

/**
 * Read or change the permissions of one of the other install's agents (SPEC
 * §20.4 "Remote permissions"). After FIN, a change whose reply is lost has an
 * unknown outcome; a read just failed.
 */
export async function requestPermissions(conn: PairConnection, request: RemotePermissionRequest, machine: string, setTimer: Timer): Promise<RemotePermissionOutcome> {
  const bytes = encodeJson({ ...request, op: "permissions" });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) throw new Error("Permission request exceeds the request limit");
  const decode = (payload: Uint8Array) => decodeReply(payload, {
    success: reply => {
      if (reply.ok !== true || typeof reply.canSpawnChildren !== "boolean" ||
          (reply.notifyError !== undefined && typeof reply.notifyError !== "string")) return NOT_SUCCESS;
      return {
        canSpawnChildren: reply.canSpawnChildren,
        ...(typeof reply.notifyError === "string" && { notifyError: sendDiagnostic(reply.notifyError) }),
      };
    },
    refusal: sendDiagnostic,
    malformed: "Malformed permissions reply",
  });
  if (request.allow !== undefined || request.canSpawnChildren !== undefined) {
    return exchangeChange(conn, bytes, decode, machine, PERMISSIONS_TIMEOUT_MS, { setTimer });
  }
  return clientExchange(conn, bytes, decode, { setTimer, timeout: [PERMISSIONS_TIMEOUT_MS, new Error("Permission request timed out")] });
}

/**
 * Send Escape to a peer's agent or system coordinator ([Send Esc], SPEC §20.4
 * "Remote Esc"). A lost reply just fails: Esc changes nothing to check.
 */
export function requestAgentEsc(conn: PairConnection, { repo, id }: RemoteEscRequest, setTimer: Timer): Promise<void> {
  const bytes = encodeJson({ op: "agent-esc", repo, id });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) return Promise.reject(new Error("Esc request exceeds the request limit"));
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    success: reply => reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
    malformed: "malformed agent-esc reply",
  }), { setTimer, timeout: [15_000, new Error("Esc request timed out")] });
}

/** The longest name, state and reason an `agent-snapshot` reply may carry, cleaned (the host's are under 50, 14 and 70). */
const SNAPSHOT_FIELD_CHARS = { name: 128, state: 64, reason: 256 } as const;

/**
 * `S` on one of the other install's agents (SPEC §20.4 "Remote snapshots"):
 * its machine takes and saves the snapshot, its wrapped body at `width`
 * (clamped by `clampSnapshotWidth`), and answers with its name,
 * state, reason and capture, each cleaned again here. The reply's `text` must
 * start with the header its state and reason make. A busy refusal is a
 * {@link PeerBusyReply}. A timeout or a lost reply is a failure.
 */
export function requestAgentSnapshot(conn: PairConnection, repo: string, id: string, width: number, setTimer: Timer): Promise<RemoteSnapshotReply> {
  const bytes = encodeJson({ op: "agent-snapshot", repo, id, width: clampSnapshotWidth(width) });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) return Promise.reject(new Error("Snapshot request exceeds the request limit"));
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    success: reply => {
      if (reply.op !== "agent-snapshot") return NOT_SUCCESS;
      const field = (key: keyof typeof SNAPSHOT_FIELD_CHARS) => {
        const value = reply[key];
        if (typeof value !== "string") return null;
        const clean = cleanField(value);
        return clean.length <= SNAPSHOT_FIELD_CHARS[key] ? clean : null;
      };
      const name = field("name"), state = field("state"), reason = field("reason");
      if (name === null || state === null || reason === null || typeof reply.text !== "string") return NOT_SUCCESS;
      const head = snapshotHead(state, reason);
      const text = cleanLines(reply.text);
      return text.startsWith(head) ? { name, state, reason, capture: text.slice(head.length) } : NOT_SUCCESS;
    },
    refusal: cleanRemoteText,
    malformed: "malformed agent-snapshot reply",
    busy: true,
  }), { setTimer, timeout: [PEER_SNAPSHOT_TIMEOUT_MS, new Error("Agent snapshot request timed out")] });
}

/**
 * `S`'s note on a snapshot `requestAgentSnapshot` saved: its machine writes
 * `note` next to snapshot `name` of the agent. The request is JSON under the
 * 4096-byte cap, so a longer one is refused here before anything is written.
 */
export function requestAgentSnapshotNote(conn: PairConnection, repo: string, id: string, name: string, note: string, setTimer: Timer): Promise<void> {
  const bytes = encodeJson({ op: "agent-snapshot-note", repo, id, name, note });
  if (bytes.length > PEER_MAX_REQUEST_BYTES) {
    return Promise.reject(new Error(`Note too long: its request is over ${PEER_MAX_REQUEST_BYTES} bytes`));
  }
  return clientExchange(conn, bytes, payload => decodeReply(payload, {
    success: reply => reply.ok === true ? undefined : NOT_SUCCESS,
    refusal: cleanRemoteText,
    malformed: "malformed agent-snapshot-note reply",
    busy: true,
  }), { setTimer, timeout: [PEER_SNAPSHOT_TIMEOUT_MS, new Error("Snapshot note request timed out")] });
}

export const SEND_UNKNOWN = "outcome unknown — check the agent";

/** `milestone` gets the bytes of `bytes` written so far, after each write. */
async function writeWithProgress(stream: Pick<PairStream, "write">, bytes: Uint8Array, setTimer: PeerResponderDeps["setTimer"], signal?: AbortSignal, milestone?: (written: number) => void) {
  let offset = 0;
  while (offset < bytes.length) {
    const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
    const n = await waitForIO({ setTimer, signal }, () => stream.write(chunk));
    if (!Number.isInteger(n) || n <= 0 || n > chunk.length) throw new Error("Invalid send write count");
    offset += n;
    milestone?.(offset);
  }
}

export interface OutgoingTransfer {
  verifyClient?: () => void;
  filesDir?: string;
  signal?: AbortSignal;
  onProgress?: (bytes: number) => void;
  /**
   * The request, its bodies and FIN are written. A write completes once QUIC
   * buffers it, so bytes may still be in flight: only the reply says the peer
   * has them.
   */
  onSent?: () => void;
  /** Called as the request's FIN is attempted, before the transport accepts it: every body byte has been written. */
  onFinAttempt?: () => void;
  /** Called when the reply's first byte arrives, progress markers aside (a body exchange's reply only). */
  onReplyStart?: () => void;
}

interface ClientOptions extends OutgoingTransfer {
  setTimer: Timer;
  timeout?: [number, Error];
  /**
   * Arm `timeout` when the reply begins with the body-received marker
   * instead of at stream open: the transfer before it has idle timeouts only.
   */
  timeoutAfterBodyReceived?: boolean;
  /** Take ownership of a pending stream teardown after the caller cancels. */
  onAbortedStream?: (stopped: Promise<unknown>) => void;
  /**
   * Optional rate-limited progress prefix before the final reply or body
   * receipt; `afterReceipt` caps the markers after the receipt on their own
   * (a move's heartbeat while it rehires), rather than sharing `maxCount`.
   */
  replyProgress?: { byte: number; maxCount: number; idleTimeoutMs: number; afterReceipt?: number };
  /**
   * Asked once `timeout` has fired and this exchange's stream could not be torn
   * down within the grace. True leaves the connection open instead of closing
   * it, and the exchange then waits for its stalled native read, which settles
   * once the late reply or the connection's close arrives. So the caller's
   * request slot stays taken and no second request piles up behind it on the
   * slow link. A late reply is returned as the exchange's result. While it
   * waits it asks again every `timeout` interval, and the first no closes the
   * connection as an unkept timeout would. The poller's agents poll and pane
   * reads pass one that is true while a transfer with the peer is running and
   * has moved bytes within the last 60 s, or this machine's watch-log reply to
   * the peer ended ok within that window (transfer-activity.ts
   * `recentProgress`, SPEC §20.4 "Slow links").
   */
  keepOpenOnTimeout?: () => boolean;
  unknownAfterFin?: string | ((cause: unknown) => Error);
  files?: AttachmentEntry[];
}

type StreamReply<T> = { read(stream: Pick<PairStream, "read">, options: FileBodyOptions): Promise<T> };
/** One owner for the request deadline, both halves of the stream, and teardown. */
async function clientExchange<T>(conn: PairConnection, bytes: Uint8Array | [header: Uint8Array, body: Uint8Array], decode: ((bytes: Uint8Array) => T) | StreamReply<T>, options: ClientOptions): Promise<T> {
  const { setTimer, timeout, files, replyProgress } = options;
  const bodyExchange = files !== undefined || Array.isArray(bytes);
  const deadline = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const armTimeout = () => timeout && setTimer(timeout[0], () => deadline.abort(timeout[1]));
  let clear = options.timeoutAfterBodyReceived ? undefined : armTimeout();
  const io = <V>(operation: () => Promise<V>) => waitForIO({ setTimer, signal }, operation);
  /**
   * A teardown (`stalled`) that missed its grace closes the connection, unless
   * the caller keeps it through this request's own timeout: then wait for it,
   * asking again each `timeout` interval, and close once the caller says no.
   */
  const closeStalled = async (stalled: Promise<unknown>) => {
    const keep = options.keepOpenOnTimeout;
    if (timeout && keep && signal.reason === timeout[1]) {
      while (keep()) {
        if (await settledWithinGrace(stalled, { setTimer }, timeout[0])) return;
      }
    }
    closeQuietly(conn, PEER_CLOSE.error, "send reset stalled");
  };
  const settleTeardown = async (stopped: Promise<unknown>) => {
    if (options.signal?.aborted && options.onAbortedStream) options.onAbortedStream(stopped);
    else if (!await settledWithinGrace(stopped, { setTimer })) await closeStalled(stopped);
  };
  let opening: Promise<PairStream> | undefined;
  let active: PairStream;
  try { active = await io(() => { options.verifyClient?.(); return opening = conn.openBi(); }); }
  catch (err) {
    clear?.();
    if (opening) {
      const cancelled = opening.then(stream => stream.cancel());
      await settleTeardown(cancelled);
    }
    throw err;
  }

  let sent = 0;
  let attemptedFin = false;
  let sendDone = false;
  let cancelIdle: (() => void) | undefined;
  const replyIdleMs = replyProgress?.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const renewReplyIdle = () => {
    if (!sendDone || typeof decode !== "function") return; // framed readers time each read with waitForIO
    cancelIdle?.();
    cancelIdle = setTimer(replyIdleMs, () => deadline.abort(new TransferIdleError(`No progress for ${replyIdleMs} ms`)));
  };
  let frameStop: Promise<unknown> | undefined;
  async function readReply() {
    if (typeof decode !== "function") {
      let fin = false;
      let reading: Promise<Uint8Array> | undefined;
      try {
        return await decode.read({ read: async limit => {
          reading = active.read(limit);
          const chunk = await reading;
          fin = chunk.length === 0;
          return chunk;
        } }, { setTimer, signal: options.signal });
      } catch (err) {
        // A malformed header can leave a body unread. An idle deadline can
        // leave a native read pending. Both belong to this exchange's grace.
        if (!fin) frameStop = Promise.allSettled([reading, active.stopReceiving()]);
        throw err;
      }
    }
    if (!bodyExchange) return decode(await active.readToEnd(PEER_MAX_REPLY_BYTES));
    const parts: Uint8Array[] = [];
    let length = 0;
    let progressCount = 0;
    let afterReceiptCount = 0;
    for (;;) {
      let chunk = await active.read(Math.min(CHUNK_BYTES, PEER_MAX_REPLY_BYTES + 1 - length));
      if (!chunk.length) return decode(Buffer.concat(parts, length));
      // Progress markers before the reply: at its start, and after the
      // receipt (a move's heartbeat while it rehires), all counted.
      if (replyProgress && (length === 0 || (length === 1 && parts[0]![0] === BODY_RECEIVED[0]))) {
        let offset = 0;
        let kept: Uint8Array | null = null;
        for (;;) {
          while (chunk[offset] === replyProgress.byte) offset++;
          // The receipt stays; markers after it are stripped as before it.
          if (kept === null && length === 0 && chunk[offset] === BODY_RECEIVED[0] && offset < chunk.length) {
            kept = chunk.subarray(offset, offset + 1);
            offset++;
            continue;
          }
          break;
        }
        const markers = offset - (kept ? 1 : 0);
        if (length === 0 && !kept) progressCount += markers;
        else if (replyProgress.afterReceipt === undefined) progressCount += markers;
        else {
          // Before the receipt in this chunk, then after it.
          const before = kept ? chunk.indexOf(BODY_RECEIVED[0]!) : 0;
          if (length === 0) progressCount += before;
          afterReceiptCount += markers - (length === 0 ? before : 0);
          if (afterReceiptCount > replyProgress.afterReceipt) throw new Error("Too many progress markers in the reply");
        }
        if (progressCount > replyProgress.maxCount) throw new Error("Too many progress markers in the reply");
        const rest = chunk.subarray(offset);
        if (kept) {
          options.onReplyStart?.();
          if (options.timeoutAfterBodyReceived && !signal.aborted) clear = armTimeout();
          length += 1;
          parts.push(kept);
        }
        chunk = rest;
        if (!chunk.length) {
          options.onProgress?.(sent);
          renewReplyIdle();
          continue;
        }
      }
      if (length === 0) options.onReplyStart?.();
      // An exchange that is ending has aborted `deadline` first, so this timer cannot outlive it.
      if (options.timeoutAfterBodyReceived && length === 0 && chunk[0] === BODY_RECEIVED[0] && !signal.aborted) clear = armTimeout();
      length += chunk.length;
      if (length > PEER_MAX_REPLY_BYTES) throw new Error("Send acknowledgement exceeds limit");
      parts.push(chunk);
      options.onProgress?.(sent);
      renewReplyIdle();
    }
  }
  async function writeRequest() {
    options.verifyClient?.();
    if (files?.length || Array.isArray(bytes)) await io(() => active.setPriority(ATTACHMENT_BODY_PRIORITY));
    if (Array.isArray(bytes)) {
      const [header, body] = bytes;
      await writeWithProgress(active, header, setTimer, signal, () => options.onProgress?.(0));
      await writeWithProgress(active, body, setTimer, signal, n => {
        sent = n;
        options.onProgress?.(sent);
      });
    } else if (files) await writeWithProgress(active, bytes, setTimer, signal, () => options.onProgress?.(0));
    else await io(() => active.writeAll(bytes));
    for (const [index, file] of (files ?? []).entries()) {
      signal.throwIfAborted();
      const opening = openStagedFile(join(options.filesDir!, String(index)), file.size);
      let handle: Awaited<typeof opening>;
      try { handle = await io(() => opening); }
      catch (err) {
        trackSendCleanup(opening.then(file => file.close(), () => {}), "Late staged attachment close failed");
        throw err;
      }
      try { await sendFileBody({ handle, size: file.size }, active, { setTimer, signal, onProgress: n => options.onProgress?.(sent + n) }); }
      catch (err) { trackSendCleanup(handle.close(), "Staged attachment close failed"); throw err; }
      const closing = handle.close();
      try { await io(() => closing); }
      catch (err) { trackSendCleanup(closing, "Staged attachment close failed"); throw err; }
      sent += file.size;
    }
    signal.throwIfAborted();
    options.verifyClient?.();
    attemptedFin = true;
    options.onFinAttempt?.();
    await io(() => active.finish());
    sendDone = true;
    options.onSent?.();
    if (bodyExchange) renewReplyIdle();
  }

  type Outcome = { ok: true; value: T } | { ok: false; error: unknown };
  let received: Outcome | undefined;
  const failure = (error: unknown): Outcome => ({ ok: false, error });
  // This single reader owns the native receive mutex through FIN, including
  // the teardown grace. It stays alive when the independent writer stops.
  const reply = readReply().then((value): Outcome => ({ ok: true, value }), failure).then(result => received = result);
  const stopped = Promise.withResolvers<Outcome>();
  const abort = () => stopped.resolve(failure(signal.reason));
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const result = await Promise.race([reply, writeRequest().then(() => reply, failure), stopped.promise]);
    if (!received || !sendDone || frameStop) {
      deadline.abort(new Error("Request writer stopped"));
      const teardown = Promise.allSettled([reply.then(() => frameStop), sendDone ? undefined : active.resetSending()]);
      await settleTeardown(teardown);
    }
    if (received?.ok) return received.value;
    if (received && received.error instanceof PeerErrorReply) throw received.error;
    if (result.ok) return result.value;
    if (attemptedFin && options.unknownAfterFin) {
      if (typeof options.unknownAfterFin === "function") throw options.unknownAfterFin(result.error);
      throw new Error(options.unknownAfterFin, { cause: result.error });
    }
    if (result.error instanceof PairProtocolError) throw new PeerProtocolError(`reply longer than ${PEER_MAX_REPLY_BYTES} bytes`);
    throw result.error;
  } finally {
    clear?.(); cancelIdle?.(); signal.removeEventListener("abort", abort);
  }
}

export async function requestSend(conn: PairConnection, header: SendHeader, setTimer: Timer, transfer: OutgoingTransfer = {}): Promise<string> {
  if (header.files.length && !transfer.filesDir) throw new Error("Missing staged attachments");
  return clientExchange(conn, encodeSendHeader(header), bytes => decodeReply(bytes, {
    successFirst: true,
    success: reply => reply.ok === true && reply.id === header.id ? header.id : NOT_SUCCESS,
    refusal: sendDiagnostic,
    malformed: "Malformed send acknowledgement",
  }), { ...transfer, setTimer, files: header.files, unknownAfterFin: SEND_UNKNOWN });
}

// ---------------------------------------------------------------------------
// Responder
// ---------------------------------------------------------------------------

export interface ReceiptOptions extends FileBodyOptions { cancelStream?: () => void; admitted?: (ownsBody: boolean) => void; committing?: () => void }
export interface StartReceiptOptions extends ReceiptOptions {
  setTimer: Timer;
  /** Write {@link NEW_AGENT_FILES_RECEIVED} on the reply stream: call it once every body is committed, before the spawn. */
  filesReceived(): Promise<void>;
}

/** The right-pane reads one paired machine may have running here at once, across its connections. */
export const RIGHT_PANE_READS_PER_PEER = 2;
/** The right-pane reads running here at once, from every peer. */
export const RIGHT_PANE_READS_TOTAL = 4;

/**
 * The admission rule of the right-pane reads (SPEC §20.4 "Agent right-pane
 * reads"), modelled on the attachment receiver's busy rule: at most
 * `perPeer` reads per authenticated peer and `total` in all, counted across
 * every connection that shares this object. A read past either cap is
 * refused, never queued.
 *
 * The dashboard sends one read at a time per agent. The second slot per peer
 * covers the moment its read has its reply while this side has not yet
 * released the slot, so the dashboard's next read is not refused.
 */
export class RightPaneReadSlots {
  private readonly perPeerHeld = new Map<string, number>();
  private held = 0;

  constructor(readonly perPeer = RIGHT_PANE_READS_PER_PEER, readonly total = RIGHT_PANE_READS_TOTAL) {}

  /** The reads holding a slot now. */
  get size(): number { return this.held; }

  /** A slot for a read from `peerId`: its release (later calls do nothing), or null when the peer or this machine is at its cap. */
  acquire(peerId: string): (() => void) | null {
    const peerHeld = this.perPeerHeld.get(peerId) ?? 0;
    if (peerHeld >= this.perPeer || this.held >= this.total) return null;
    this.perPeerHeld.set(peerId, peerHeld + 1);
    this.held++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held--;
      const left = this.perPeerHeld.get(peerId)! - 1;
      if (left) this.perPeerHeld.set(peerId, left);
      else this.perPeerHeld.delete(peerId);
    };
  }
}

export interface PeerResponderDeps {
  /** Paired name for this id, re-read on every call. A failed read returns null. */
  peerName(id: string): Promise<string | null>;
  /** The agent list to send: built from the watcher's last fully detected snapshot, with no IO. */
  snapshot(): PeerSnapshot;
  /** Replace this install's agent types and SSH config, rechecking authorization before commit. Returns the backup path. */
  replaceAgentTypePublishSnapshot?(snapshot: AgentTypePublishSnapshot, beforeCommit: () => Promise<void>): Promise<string>;
  receiveMessage?(header: SendHeader, peerId: string, readPeerName: () => Promise<string | null>, body?: Pick<PairStream, "read">, options?: ReceiptOptions): Promise<void>;
  /** The system coordinator's capture, or null when there is none. Never a null `text`. */
  captureCoordinator?(lines: number): Promise<{ state: string; text: string } | null>;
  /** An agent's capture, with a null `text` when its session is unavailable. Throws for an unknown agent. */
  captureAgent?(repo: string, id: string, lines: number): Promise<PeerPane>;
  /**
   * The `agent-diff` capture of an agent the `agents` reply lists, not a
   * coordinator (agent-diff.ts `captureAgentDiff`: its git bounded, under one
   * deadline). It throws for any other agent, and once `signal` (the
   * connection's) aborts, after stopping its git; nothing is sent then. It
   * shares the right-pane reads' slots.
   */
  captureDiff?(repo: string, id: string, base: AgentDiffBase, signal: AbortSignal): Promise<AgentDiff>;
  /**
   * Test seam: the pacing of an `agent-diff` reply's hashing (its slice and a
   * call at each yield); `PACE_SLICE_MS` (cooperative.ts) slices when unset.
   */
  diffPace?: Pick<PaceOptions, "sliceMs" | "atYield">;
  readPrompt?(repo: string, id: string): Promise<string>;
  /**
   * The right-pane reads of an agent the `agents` reply lists (agent-reads.ts):
   * what the local DIFF and STATUS panes show (with whether git's output was
   * cut), one log's size and window, and the denials in `agent.log` (the
   * whole log's totals and the newest entries), as the local loaders read
   * them. Each throws for any other agent. The op cleans and caps the result.
   * `signal` is the connection's: it aborts when the requester disconnects,
   * and the read then stops its work on this machine (git killed, no other
   * started, the scan stopped) and throws; nothing is sent.
   */
  readDiffText?(repo: string, id: string, signal: AbortSignal): Promise<AgentTextRead>;
  readStatus?(repo: string, id: string, signal: AbortSignal): Promise<AgentTextRead>;
  readLog?(repo: string, id: string, file: PeerLogFile, window: PeerLogWindowRequest | null, signal: AbortSignal): Promise<AgentLogRead>;
  readDenials?(repo: string, id: string, signal: AbortSignal): Promise<PeerDenials>;
  /**
   * The info panel's process lights, Git Status line and path lists of an
   * agent the `agents` reply lists, as the local panel computes them
   * (`readAgentProbe`: its git and start-time reads bounded, a deadline answering the
   * fields that finished; the path lists whole, which the op cuts). It
   * throws for any other agent, and once `signal` aborts, after stopping its
   * git; nothing is sent then. It shares the right-pane reads' slots.
   */
  readProbe?(repo: string, id: string, signal: AbortSignal): Promise<AgentProbe>;
  /**
   * The ids of the managers this machine's `r` picker offers agent `id` of
   * the registered repo `repo`, in its order (`listReassignCandidates`,
   * remote-reassign.ts): memory only and linear in the agents, under one of
   * the right-pane reads' slots. It throws for an unknown agent, a repo not
   * registered once and a coordinator.
   */
  reassignCandidates?(request: ReassignCandidatesRequest): string[];
  /** This machine's name, `ib` version and watch log files, for a `watch-log` request. Without it the request is refused. */
  readWatchLog?(includeCoordinatorStatus: boolean): Promise<{ name: string; version: string; files: WatchLogFile[] }>;
  publishedUsagePath?(): string;
  /** Resolves only once the private usage index has committed the local scan. */
  scanUsage?(): Promise<void>;
  /** Transfers per peer (transfer-activity.ts): a `watch-log` reply's write is one. */
  transfers?: Pick<TransferActivity, "begin">;
  /** Shared by all connections served by this ib watch. */
  paneReaders?: Set<string>;
  headerReaders?: Set<PairStream>;
  /** One publish body or replacement at a time, shared across the endpoint's connections. */
  agentTypePublishSlot?: { busy: boolean };
  /**
   * A pushed bundle of one agent's commits (`receiveMoveBundle` in
   * move-bundle.ts): its body read and checked and, with the pairing held
   * (`stillPaired`), kept under the hidden ref. Without it the frame is refused.
   */
  receiveMoveBundle?(header: MoveBundleHeader, body: Pick<PairStream, "read">, options: FileBodyOptions,
    stillPaired: () => Promise<boolean>, received: () => Promise<void>, phaseDone: () => Promise<void>): Promise<CarriedCommits>;
  /** A bundle of one of this machine's agents for a `move-bundle-fetch` (`bundleAgentCommits`). Without it the request is refused. */
  bundleAgentCommits?(request: MoveBundleRequest, signal: AbortSignal): Promise<BuiltBundle>;
  /** One bundle carried at a time, pushed in or fetched out, shared by all connections. */
  moveBundleSlot?: { busy: boolean };
  /**
   * A pushed pack of a moved agent (`receiveMoveImport` in move-agent.ts):
   * its body read and checked, then the agent imported and rehired here while
   * the pairing holds. Without it the frame is refused.
   */
  receiveMoveImport?(header: MoveImportHeader, body: Pick<PairStream, "read">, options: FileBodyOptions,
    stillPaired: () => Promise<boolean>, received: () => Promise<void>, phaseDone: () => Promise<void>, beat: () => void): Promise<ImportedAgent>;
  /** Retire one of this machine's agents and pack it for a `move-export` (`exportForMove`). Without it the request is refused. */
  exportForMove?(request: MoveExportRequest, options: ExportOptions & { signal: AbortSignal }): Promise<ExportedAgent>;
  /** Rehire an agent this machine sent away from exactly its archive (`restoreMoved`), for a `move-restore`. */
  restoreMove?(request: MoveRestoreRequest): Promise<RestoreOutcome>;
  /**
   * Hold one served move (`move-import`, `move-export`, `move-restore`) until
   * the returned function is called, once its reply is written: quitting ib
   * watch waits for it. Null refuses the move: ib watch is quitting. A
   * rollback (`move-restore`) is held even then.
   */
  holdMove?(rollback?: boolean): (() => void) | null;
  /**
   * Settles when the machine that took the export of `archiveKey` says how
   * its import ended (`move-settled`, or a `move-restore`), or once a while
   * has passed: the export keeps its hold until then.
   */
  awaitSettle?(archiveKey: string): Promise<void>;
  /** The machine that took the export of `archiveKey` says how its import ended: let its hold go. */
  settleMove?(archiveKey: string): void;
  /** The right-pane reads' slots, shared by all connections served by this ib watch. Without it each connection counts its own. */
  rightPaneReads?: RightPaneReadSlots;
  setTimer(ms: number, fn: () => void): () => void;
  /** Epoch ms, for the disconnect line's uptime and slow-answer lines. Defaults to Date.now. */
  now?(): number;
  lifecycle?(request: LifecycleWireRequest, readPeerName: () => Promise<string | null>): Promise<AcceptedLifecycleOutcome>;
  /**
   * One half of a move check (`acceptMoveCheck`, move-check.ts): a read. It
   * stops its work, its git and tmux included, once `signal` aborts. Without
   * it the request is refused.
   */
  moveCheck?(request: MoveCheckRequest, signal: AbortSignal): Promise<MoveCheckReply>;
  notifyMergePush?(peerId: string, result: MergePushNotification, signal: AbortSignal): Promise<void>;
  receiveMergePush?(peerId: string, result: MergePushNotification): void;
  /** The request's `repo` and `id` as received: the handler validates them. */
  acknowledgeQuestion?(repo: unknown, id: unknown, readPeerName: () => Promise<string | null>): Promise<void>;
  permissions?(request: RemotePermissionRequest, readPeerName: () => Promise<string | null>): Promise<RemotePermissionOutcome>;
  /** [Send Esc] on one of this machine's agents (remote-esc.ts). Without it the request is refused. */
  sendAgentEsc?(request: RemoteEscRequest, readPeerName: () => Promise<string | null>): Promise<void>;
  /**
   * `S` on one of this machine's agents (`takeRemoteSnapshot` in
   * remote-snapshot.ts): a bounded fresh capture, then the local snapshot
   * code and its four files, with the pairing (`readPeerName`) re-checked
   * before they are written. Throws for an agent the `agents` reply does not
   * list or a coordinator, and once `signal` aborts, with its capture's
   * process group gone and nothing written; nothing is sent then. Without it
   * the request is refused.
   */
  takeSnapshot?(request: RemoteSnapshotRequest, signal: AbortSignal, readPeerName: () => Promise<string | null>): Promise<HostSnapshot>;
  /** `S`'s note on a snapshot `takeSnapshot` saved (`saveRemoteSnapshotNote`), the pairing re-checked before it is written. */
  saveSnapshotNote?(request: RemoteSnapshotNoteRequest, signal: AbortSignal, readPeerName: () => Promise<string | null>): Promise<void>;
  startAgent?(request: Record<string, unknown>, readPeerName: () => Promise<string | null>): Promise<string>;
  /** A framed new-agent request: validate, receive the bodies, then spawn within {@link withStartDeadline}. */
  startAgentWithFiles?(header: NewAgentHeader, peerId: string, readPeerName: () => Promise<string | null>, body: Pick<PairStream, "read">, options: StartReceiptOptions): Promise<string>;
  /** Remote terminals (terminal-host.ts). Without it every terminal open is refused. */
  terminal?: TerminalHostDeps;
  /** Called once the connection's id passed the allowlist, before any request is read (service.ts logs its path then). Must not throw. */
  trusted?(): void;
  /** watch.log in `ib watch`. */
  log(line: string): void;
}

/**
 * Serve one accepted trusted-ALPN connection until it closes. Checks the
 * allowlist before reading anything, again when each request's stream is
 * accepted, and again right before each answer. Each request runs in its own
 * task with its own error handling. Never throws.
 *
 * A lookup that says "not a peer" refuses as such. One that failed refuses
 * with its error and close code 3, so neither side's log says the peer was
 * removed. One cut short because the connection closed writes no refusal:
 * at the accept it writes that the connection closed during its pairing
 * check, with the close's reason; once the connection passed the allowlist,
 * its close writes the shared disconnect line (`accepted`, up since it passed).
 */
export async function serveTrustedConnection(conn: PairConnection, deps: PeerResponderDeps): Promise<void> {
  const headerReaders = deps.headerReaders ??= new Set();
  const agentTypePublishSlot = deps.agentTypePublishSlot ??= { busy: false };
  const moveBundleSlot = deps.moveBundleSlot ??= { busy: false };
  const from = shortPeerId(conn.remoteId);
  const now = deps.now ?? Date.now;
  const lifetime = new AbortController();
  void conn.closed().then(() => lifetime.abort(new Error("Peer connection closed")), err => lifetime.abort(err));
  const readPeerName = deps.peerName.bind(deps);
  /** The pairing lookup, bounded by the IO deadline and the connection's life. Throws when it did not finish. */
  const lookup = (id = conn.remoteId) => waitForIO({ setTimer: deps.setTimer, signal: lifetime.signal }, () => readPeerName(id));
  const served: ServedDeps = { ...deps, agentTypePublishSlot, moveBundleSlot, rightPaneReads: deps.rightPaneReads ?? new RightPaneReadSlots(), peerName: async id => {
    try { return await lookup(id); }
    catch (err) {
      // A lookup cut short by the close adds nothing to the disconnect line.
      if (!lifetime.signal.aborted) deps.log(`peer link: pairing lookup failed: ${errorDetail(err)}`);
      return null;
    }
  } };
  let name: string;
  try {
    const found = await lookup();
    if (found === null) {
      deps.log(`peer link: closed a connection from ${from}: not a peer`);
      closeQuietly(conn, PEER_CLOSE.notPeer, "not a peer");
      return;
    }
    name = found;
  } catch (err) {
    if (lifetime.signal.aborted) {
      // The connection closed during the check: this side refused nothing.
      const reason = await conn.closed().then(describePeerClose, errorDetail);
      deps.log(`peer link: connection from ${from} closed during its pairing check: ${reason}`);
      return;
    }
    deps.log(`peer link: closed a connection from ${from}: pairing lookup failed: ${errorDetail(err)}`);
    closeQuietly(conn, PEER_CLOSE.error, "pairing lookup failed");
    return;
  }
  const trustedAt = now();
  deps.log(`peer link: ${from} connected`);
  void conn.closed().then(describePeerClose, errorDetail).then(reason =>
    deps.log(disconnectLine(name || from, conn.remoteId, "accepted", now() - trustedAt, reason)));
  deps.trusted?.();
  /** Pairing still holds: the name. Otherwise the connection is closed (or already was) and null. */
  const stillPaired = async (): Promise<string | null> => {
    try {
      const found = await lookup();
      if (found !== null) {
        name = found;
        return found;
      }
      deps.log(`peer link: refused a request from ${from}: no longer a peer; closing`);
      closeQuietly(conn, PEER_CLOSE.notPeer, "not a peer");
    } catch (err) {
      if (lifetime.signal.aborted) return null;
      deps.log(`peer link: refused a request from ${from}: pairing lookup failed: ${errorDetail(err)}; closing`);
      closeQuietly(conn, PEER_CLOSE.error, "pairing lookup failed");
    }
    return null;
  };
  for (;;) {
    let stream: PairStream;
    try {
      stream = await conn.acceptBi();
    } catch {
      return; // the connection closed
    }
    const acceptedAt = now();
    const peerName = await stillPaired();
    if (peerName === null) return;
    if (headerReaders.size >= 8) {
      await sendReply(conn, stream, deps, encodeErrorReply("busy, try again"), stream.stopReceiving());
      continue;
    }
    headerReaders.add(stream);
    void serveRequest(conn, stream, from, served, lifetime.signal, acceptedAt, stillPaired, peerName);
  }
}

/**
 * The responder's start deadline: past it the reply says the outcome is
 * unknown while `start` goes on. `expired` lets a pairing check refuse a spawn
 * that nobody waits for. A framed start runs only its spawn under it.
 */
export async function withStartDeadline<T>(setTimer: Timer, start: (expired: () => boolean) => Promise<T>): Promise<T> {
  let expired = false;
  const deadline = Promise.withResolvers<never>();
  const cancel = setTimer(RESPONDER_START_TIMEOUT_MS, () => {
    expired = true;
    deadline.reject(new Error("Remote start outcome unknown after 25 s. Check the peer for the agent."));
  });
  try {
    return await Promise.race([start(() => expired), deadline.promise]);
  } finally {
    cancel();
  }
}

async function startAgentWithDeadline(
  deps: PeerResponderDeps, request: Record<string, unknown>, peerId: string,
): Promise<string> {
  const startAgent = deps.startAgent;
  if (!startAgent) throw new Error("Remote starts are unavailable");
  return withStartDeadline(deps.setTimer, expired => startAgent(request, async () => {
    const name = await deps.peerName(peerId);
    return expired() ? null : name;
  }));
}

/** Give the client time to consume its reply, or a reset time to acquire the native stream mutex. */
async function settledWithinGrace(operation: Promise<unknown>, deps: Pick<PeerResponderDeps, "setTimer">, ms = 750): Promise<boolean> {
  const deadline = Promise.withResolvers<false>();
  const cancel = deps.setTimer(ms, () => deadline.resolve(false));
  try {
    return await Promise.race([operation.then(() => true, () => true), deadline.promise]);
  } finally { cancel(); }
}

/** A reply write's progress: the bytes of the whole reply written so far, and the write's failure. */
interface ReplyReport { progress(bytes: number): void; failed(err: unknown): void }

/** The handler owns the reply and teardown. A settled stop or reset is stream-local. */
async function sendReply(conn: PairConnection, stream: PairStream, deps: PeerResponderDeps, bytes: Uint8Array | Uint8Array[],
  stop?: Promise<void>, stalledRead?: Promise<Uint8Array>, report?: ReplyReport) {
  const stopped = stop?.catch(() => {});
  const writeReply = async () => {
    let written = 0;
    for (const part of Array.isArray(bytes) ? bytes : [bytes]) {
      await writeWithProgress(stream, part, deps.setTimer, undefined, report && (n => report.progress(written + n)));
      written += part.length;
    }
    await waitForIO(deps, () => stream.finish());
  };
  if (stalledRead) {
    // The native read is still pending. Bound the entire ACK attempt before
    // closing, with a delivery grace only if the reply actually settled.
    if (await settledWithinGrace(writeReply(), deps)) {
      const drained = Promise.allSettled([stalledRead, stopped]);
      if (await settledWithinGrace(Promise.race([drained, conn.closed()]), deps, 5000)) return false;
    }
    closeQuietly(conn, PEER_CLOSE.error, "send read stalled");
    return false;
  }
  let delivered = true;
  try { await writeReply(); }
  catch (err) {
    delivered = false;
    report?.failed(err);
    if (err instanceof TransferIdleError && !await settledWithinGrace(stream.cancel(), deps)) {
      closeQuietly(conn, PEER_CLOSE.error, "send reply stalled");
      return false;
    }
  }
  if (stopped && !await settledWithinGrace(stopped, deps)) closeQuietly(conn, PEER_CLOSE.error, "receive stop stalled");
  return delivered;
}

/** An answer this slow or slower, from the stream's accept to the written reply, is logged (unless its op is `untimed`). */
const SLOW_ANSWER_MS = 5_000;

/** A JSON request as {@link decodePeerRequest} left it: every field but `op` is still unchecked. */
type PeerRequest = ReturnType<typeof decodePeerRequest>;
/** A reply: one JSON object, or a frame header and its body. */
type PeerReply = Uint8Array | Uint8Array[];

/** What an op in {@link PEER_OPS} answers with. Pairing held at the check right before the answer. */
interface PeerOpContext {
  conn: PairConnection;
  stream: PairStream;
  deps: PeerResponderDeps;
  /** The requester's short id, as `watch.log` names it. */
  from: string;
  /** The requester's paired name, from that check. */
  peerName: string;
  /** The connection's own pairing re-check: when it fails it logs the refusal and closes with code 1 or 3. */
  stillPaired: () => Promise<string | null>;
  /** A handler's own pairing check (`deps.peerName` of the requester): null once it no longer holds. It closes nothing. */
  readPeerName: () => Promise<string | null>;
  /** The connection's life: aborted once it closes. The right-pane reads stop their work on it. */
  signal: AbortSignal;
}

/** An op answered with one reply, or with an error reply when its answer throws. */
interface AnsweredOp {
  /** The reply. A throw is answered with an error reply instead. */
  answer(request: PeerRequest, context: PeerOpContext): PeerReply | Promise<PeerReply>;
  /** The error reply's reason, from the failure's message: this op's own cleaning (`cleanRemoteText`, `sendDiagnostic`, `lifecycleText`). */
  errorReason(detail: string): string;
  /** The error reply for a failed answer, when it is not `{"op":"error","reason":<reason>}`. */
  errorReply?(reason: string, err: unknown): Uint8Array;
  /** The `watch.log` line for a failed answer. Without it a failure is not logged. */
  failureLine?(reason: string, context: PeerOpContext, err: unknown): string;
  /**
   * The answer is asynchronous work on this machine (a capture, a file read),
   * and the pairing can end during it. After it, whether it succeeded or
   * failed, `deps.peerName` is read once more: when the requester is no longer
   * a peer, or that read fails, the connection closes with code 1 and the
   * reply is not sent (SPEC §20.4 "Allowlist").
   */
  recheckPairing?: true;
  /** Not timed (a start): every other op's answer of {@link SLOW_ANSWER_MS} or more is logged. */
  untimed?: true;
  /**
   * A right-pane read: it runs only while it holds one of the shared
   * {@link RightPaneReadSlots}, from right before its answer until its reply
   * is written or the pairing re-check after it closed the connection. With
   * none free it is refused at once with `busy, try again` and nothing runs.
   */
  rightPaneRead?: true;
  /** Runs once a successful answer's reply is written. */
  delivered?(context: PeerOpContext): void;
}

/** An op that writes its own reply (`watch-log`: a framed reply at the body priority, counted as a transfer). */
interface StreamingOp {
  serve(request: PeerRequest, context: PeerOpContext): Promise<void>;
}

type PeerOp = AnsweredOp | StreamingOp;

/** A pane request's line count, clamped (SPEC §20.4 "Agent pane"); `fallback` when the request has none. */
function paneLines(request: PeerRequest, fallback?: number): number {
  const count = request.lines === undefined ? fallback : request.lines;
  if (typeof count !== "number" || !Number.isInteger(count)) throw new Error("Expected an integer line count");
  return clampPaneLines(count);
}

/** A read's `repo` and `id`, which must be strings. */
function agentTarget(request: PeerRequest): { repo: string; id: string } {
  if (typeof request.repo !== "string" || typeof request.id !== "string") throw new Error("Expected repo and agent id");
  return { repo: request.repo, id: request.id };
}

/** An `agent-log` read's `file`: one of the closed set, by own key, so no path or inherited name (`constructor`) is one. */
function logFile(request: PeerRequest): PeerLogFile {
  const { file } = request;
  if (typeof file !== "string" || !Object.hasOwn(PEER_LOG_FILE_NAMES, file)) throw new Error("Unknown log file");
  return file as PeerLogFile;
}

/** An `agent-log` read's `window`: null for a size-only read, else the three integers inside {@link PEER_LOG_WINDOW_LIMITS}. */
function logWindow(request: PeerRequest): PeerLogWindowRequest | null {
  const { window } = request;
  if (window === null) return null;
  if (typeof window !== "object" || Array.isArray(window)) throw new Error("Expected a log window or null");
  const input = (key: keyof PeerLogWindowRequest): number => {
    const value = (window as Record<string, unknown>)[key];
    const { min, max } = PEER_LOG_WINDOW_LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Log window ${key} must be an integer from ${min} to ${max}`);
    }
    return value;
  };
  return { rows: input("rows"), scrollOffset: input("scrollOffset"), bufferRows: input("bufferRows") };
}

/**
 * Every JSON op the responder answers (SPEC §20.4 "Requests"), by its `op`.
 * Any other op gets `unknown op "<op>"` and the connection stays open.
 * `serveRequest` reads, decodes and re-checks the pairing before an entry
 * runs, then does what the entry asks: the error reply, the pairing re-check
 * after an asynchronous answer, the slow-answer line. To add an op, add its
 * entry here and its provider to {@link PeerResponderDeps}.
 */
const PEER_OPS: Readonly<Record<string, PeerOp>> = {
  agents: {
    answer: (_request, { deps }) => encodeAgentsReply(deps.snapshot()),
    errorReason: () => "internal error",
    failureLine: (_reason, { from }, err) => `peer link: could not build the agent list for ${from}: ${errorDetail(err)}`,
  },
  "coordinator-pane": {
    answer: async (request, { deps }) => {
      const lines = paneLines(request, 200);
      const pane = await deps.captureCoordinator?.(lines);
      if (!pane) throw new Error(PEER_NO_SYSTEM_COORDINATOR);
      return encodePane("coordinator-pane", pane);
    },
    errorReason: cleanRemoteText,
    // A tmux capture is asynchronous. Pairing must still hold before sending
    // either the capture or the reason it failed.
    recheckPairing: true,
    delivered: ({ conn, deps, peerName, from }) => {
      if (!deps.paneReaders || deps.paneReaders.has(conn.remoteId)) return;
      deps.paneReaders.add(conn.remoteId);
      deps.log(`peer link: ${peerName} (${from}) read the system coordinator pane`);
    },
  },
  "agent-pane": {
    answer: async (request, { deps }) => {
      const lines = paneLines(request);
      if (typeof request.repo !== "string" || typeof request.id !== "string") throw new Error("Expected repo and agent id");
      const pane = await deps.captureAgent?.(request.repo, request.id, lines);
      if (!pane) throw new Error("Agent pane unavailable");
      return encodePane("agent-pane", pane);
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
  },
  // `o` and `O` (SPEC §20.4 "Remote agent diffs"): bounded git, as the
  // right-pane reads run it, under the same shared slots. The reply's hashing
  // comes after the capture, its git all gone and its deadline disarmed: it
  // is paced, and its stop is the connection's signal, checked after each
  // yield. A deadline would add nothing there: the work is bounded by the
  // patches' caps and starts no process.
  "agent-diff": {
    answer: async (request, { deps, signal }) => {
      if (typeof request.repo !== "string" || typeof request.id !== "string") throw new Error("Malformed agent-diff request");
      if (!isAgentDiffBase(request.base)) throw new Error("Unknown diff base");
      if (!deps.captureDiff) throw new Error("Remote diffs are unavailable");
      const diff = await deps.captureDiff(request.repo, request.id, request.base, signal);
      return encodeDiffReply(diff, request.base, new Pacer({ ...deps.diffPace, check: () => signal.throwIfAborted() }));
    },
    errorReason: sendDiagnostic,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "watch-log": {
    // Old requesters only accept the three watch log names in the reply.
    serve: (request, { conn, stream, from, peerName, deps, stillPaired }) =>
      serveWatchLog(conn, stream, from, peerName, deps, stillPaired, request.includeCoordinatorStatus === true),
  },
  [USAGE_SNAPSHOT_OP]: {
    serve: (_request, context) => serveUsageSnapshot(context),
  },
  // `ib move --commits` from the machine that would receive one of this
  // machine's agents (SPEC §20.4 "Carrying commits"): the agent's commits
  // after the requester's shared commit, as a bundle streamed in the reply.
  "move-bundle-fetch": {
    serve: (request, context) => serveMoveBundleFetch(request, context),
  },
  // `ib move` from the machine that would receive one of this machine's
  // agents (SPEC §20.4 "Moving agents"): retire it here and stream its pack.
  "move-export": {
    serve: (request, context) => serveMoveExport(request, context),
  },
  // A pull that did not land (SPEC §20.4 "Moving an agent"): rehire the agent
  // this machine sent from exactly the archive its export made.
  [MOVE_RESTORE_OP]: {
    serve: (request, context) => serveMoveRestore(request, context),
  },
  // A pull that landed: the export of that archive is settled.
  [MOVE_SETTLED_OP]: {
    answer: async (request, { deps }) => {
      const { archiveKey } = parseMoveSettledRequest(request);
      (deps as ServedDeps).settleMove?.(archiveKey);
      return encodeJson({ op: MOVE_SETTLED_OP, ok: true });
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
  },
  [USAGE_SCAN_OP]: {
    answer: async (request, { deps, signal }) => {
      if (Object.keys(request).length !== 1) throw new Error("Usage scan takes no remote options");
      if (!deps.scanUsage) throw new Error("Remote usage scans are unavailable");
      signal.throwIfAborted();
      await deps.scanUsage();
      return encodeJson({ op: USAGE_SCAN_OP, ok: true });
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    untimed: true,
  },
  "agent-prompt": {
    answer: async (request, { deps }) => {
      if (typeof request.repo !== "string" || typeof request.id !== "string") throw new Error("Expected repo and agent id");
      if (!deps.readPrompt) throw new Error("Remote prompts are unavailable");
      const reply = encodeJson({ op: "agent-prompt", prompt: await deps.readPrompt(request.repo, request.id) });
      if (reply.length > PEER_MAX_REPLY_BYTES) throw new Error(`The prompt is over ${PEER_MAX_REPLY_BYTES} bytes`);
      return reply;
    },
    errorReason: cleanRemoteText,
    // Reading prompt.txt is asynchronous, as a capture is.
    recheckPairing: true,
  },
  // The right-pane reads (SPEC §20.4 "Agent right-pane reads"). Each runs git
  // or reads a file, asynchronously, as a capture does, and stops that work
  // when the connection closes. Each holds a shared slot while it runs.
  "agent-diff-text": {
    answer: async (request, { deps, signal }) => {
      const { repo, id } = agentTarget(request);
      if (!deps.readDiffText) throw new Error("Remote diff text is unavailable");
      return encodeTopText("agent-diff-text", await deps.readDiffText(repo, id, signal));
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "agent-status": {
    answer: async (request, { deps, signal }) => {
      const { repo, id } = agentTarget(request);
      if (!deps.readStatus) throw new Error("Remote status is unavailable");
      return encodeTopText("agent-status", await deps.readStatus(repo, id, signal));
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "agent-log": {
    answer: async (request, { deps, signal }) => {
      const { repo, id } = agentTarget(request);
      const file = logFile(request);
      const window = logWindow(request);
      if (!deps.readLog) throw new Error("Remote logs are unavailable");
      const read = await deps.readLog(repo, id, file, window, signal);
      // The dialer requires a window exactly when it asked for one.
      if ((read.window === null) !== (window === null)) throw new Error("Log read failed");
      return encodeLogReply(read, PEER_LOG_FILE_NAMES[file]);
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "agent-denials": {
    answer: async (request, { deps, signal }) => {
      const { repo, id } = agentTarget(request);
      if (!deps.readDenials) throw new Error("Remote denials are unavailable");
      return encodeDenialsReply(await deps.readDenials(repo, id, signal));
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    rightPaneRead: true,
  },
  // The info panel's probe (SPEC §20.4 "Agent probe"): bounded git, as the
  // right-pane reads run it, under the same shared slots.
  "agent-probe": {
    answer: async (request, { deps, signal }) => {
      const { repo, id } = agentTarget(request);
      if (!deps.readProbe) throw new Error("Remote probes are unavailable");
      return encodeProbeReply(await deps.readProbe(repo, id, signal));
    },
    errorReason: cleanRemoteText,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "new-agent": {
    answer: async (request, { conn, deps }) => encodeJson({ ok: true, id: await startAgentWithDeadline(deps, request, conn.remoteId) }),
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: new-agent from ${from} failed: ${reason}`,
    untimed: true,
  },
  // `r`'s picker on a paired dashboard (SPEC §20.4 "Remote nickname, nuke and
  // reassign"): this machine's own picker rule over the watcher's last
  // refresh, in memory and linear in its agents. It holds one of the
  // right-pane reads' slots, so a burst of them is refused as busy, and needs
  // no pairing re-check after its synchronous answer (the one before it
  // covers it).
  "reassign-candidates": {
    answer: (request, { deps }) => {
      const target = parseReassignCandidatesRequest(request);
      if (!deps.reassignCandidates) throw new Error("Remote reassign is unavailable");
      const candidates = deps.reassignCandidates(target);
      if (candidates.length > MAX_REASSIGN_CANDIDATES || !candidates.every(isRemoteManagerId)) throw new Error("Reassign candidates are malformed");
      return encodeJson({ op: "reassign-candidates", candidates });
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: reassign-candidates from ${from} failed: ${reason}`,
    rightPaneRead: true,
  },
  lifecycle: {
    answer: async (request, { conn, deps, from, readPeerName, signal }) => {
      if (!deps.lifecycle) throw new Error("Remote lifecycle commands are unavailable");
      const parsed = parseLifecycleWireRequest(request);
      const { notifyMergePush } = deps;
      const { output, pushFailure, warnings, cleanupError, backgroundPush } = await deps.lifecycle(notifyMergePush ? parsed : { ...parsed, pushToken: undefined }, readPeerName);
      const { pushToken, repo, id } = parsed;
      const pushPending = !!(pushToken && repo && notifyMergePush && backgroundPush);
      if (pushPending) {
        void backgroundPush.then(async result => {
          if (signal.aborted) return;
          await notifyMergePush(conn.remoteId, { token: pushToken, repo, id, ...result,
            ...(result.status === "failed" && { failure: lifecycleText(result.failure).trim() || "Unknown push error" }),
          }, signal);
        }).catch(err => deps.log(`peer link: merge push notification to ${from} failed: ${singleLine(errorDetail(err))}`));
      }
      return encodeJson({
        ok: true, output: lifecycleText(output),
        ...(pushFailure ? { pushFailure: lifecycleText(pushFailure) } : {}),
        ...(warnings ? { warnings: lifecycleText(warnings) } : {}),
        ...(cleanupError && { cleanupError: lifecycleText(cleanupError) }),
        ...(pushPending && { pushPending: true }),
      });
    },
    errorReason: lifecycleText,
    errorReply: (reason, err) => err instanceof AmbiguousRemoteRehire
      ? encodeJson({ op: "error", reason, candidates: err.candidates }) : encodeErrorReply(reason),
    failureLine: (reason, { from }) => `peer link: lifecycle request from ${from} failed: ${singleLine(reason)}`,
  },
  // `ib move --check` (SPEC §20.4 "Moving agents"): this machine's half of
  // the check. It reads agents, the registry and git and changes nothing; the
  // pairing is checked again after it, before the reply. It stops at its own
  // deadline, under the dialer's, or when the connection closes. The key is
  // a literal: move-check.ts and this module import each other, and an
  // imported constant is not yet initialized while this table is built.
  "move-check": {
    answer: async (request, { deps, signal }) => {
      if (!deps.moveCheck) throw new Error("Move checks are unavailable");
      const parsed = parseMoveCheckRequest(request);
      const deadline = new AbortController();
      const stop = deps.setTimer(MOVE_CHECK_HOST_DEADLINE_MS,
        () => deadline.abort(new Error(`Move check took longer than ${MOVE_CHECK_HOST_DEADLINE_MS / 1000} s`)));
      const stopping = AbortSignal.any([signal, deadline.signal]);
      try {
        stopping.throwIfAborted();
        // The half stops its own git and tmux; a stalled file read cannot hold
        // the answer past the deadline either.
        const stopped = new Promise<never>((_, reject) => stopping.addEventListener("abort", () => reject(stopping.reason), { once: true }));
        const checking = deps.moveCheck(parsed, stopping);
        stopped.catch(() => {});
        checking.catch(() => {});
        const reply = await Promise.race([checking, stopped]);
        return encodeJson({ op: MOVE_CHECK_OP, ...encodeMoveCheckReply(reply) });
      } finally { stop(); }
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: move-check from ${from} failed: ${reason}`,
    recheckPairing: true,
  },
  "merge-push": {
    answer: (request, { conn, deps }) => {
      if (!deps.receiveMergePush) throw new Error("Merge push notifications are unavailable");
      const result = parseMergePushNotification(request);
      if (result.status === "failed") result.failure = lifecycleText(result.failure).trim() || "Unknown push error";
      deps.receiveMergePush(conn.remoteId, result);
      return encodeJson({ ok: true });
    },
    errorReason: cleanRemoteText,
  },
  acknowledge: {
    answer: async (request, { deps, readPeerName }) => {
      if (!deps.acknowledgeQuestion) throw new Error("Remote acknowledgements are unavailable");
      await deps.acknowledgeQuestion(request.repo, request.id, readPeerName);
      return encodeJson({ ok: true });
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: acknowledge from ${from} failed: ${reason}`,
  },
  permissions: {
    answer: async (request, { deps, readPeerName }) => {
      if (!deps.permissions) throw new Error("Remote permissions are unavailable");
      const { canSpawnChildren, notifyError } = await deps.permissions(parsePermissionRequest(request), readPeerName);
      return encodeJson({ ok: true, canSpawnChildren, ...(notifyError !== undefined && { notifyError: sendDiagnostic(notifyError) }) });
    },
    errorReason: sendDiagnostic,
    failureLine: (reason, { from }) => `peer link: permissions request from ${from} failed: ${reason}`,
  },
  "agent-esc": {
    answer: async (request, { deps, readPeerName }) => {
      if (!deps.sendAgentEsc) throw new Error("Remote Esc is unavailable");
      await deps.sendAgentEsc(parseEscRequest(request), readPeerName);
      return encodeJson({ ok: true });
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: agent-esc from ${from} failed: ${reason}`,
  },
  // `S` (SPEC §20.4 "Remote snapshots"): a bounded tmux capture, paced
  // processing and staged file writes under one deadline, asynchronously,
  // under the right-pane reads' shared slots. The host builds the reply
  // (`snapshotReply` in remote-snapshot.ts) under that deadline too.
  "agent-snapshot": {
    answer: async (request, { deps, signal, readPeerName }) => {
      const parsed = parseSnapshotRequest(request);
      if (!deps.takeSnapshot) throw new Error("Remote snapshots are unavailable");
      return (await deps.takeSnapshot(parsed, signal, readPeerName)).reply;
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: agent-snapshot from ${from} failed: ${reason}`,
    recheckPairing: true,
    rightPaneRead: true,
  },
  "agent-snapshot-note": {
    answer: async (request, { deps, signal, readPeerName }) => {
      const parsed = parseSnapshotNoteRequest(request);
      if (!deps.saveSnapshotNote) throw new Error("Remote snapshot notes are unavailable");
      await deps.saveSnapshotNote(parsed, signal, readPeerName);
      return encodeJson({ ok: true });
    },
    errorReason: cleanRemoteText,
    failureLine: (reason, { from }) => `peer link: agent-snapshot-note from ${from} failed: ${reason}`,
    recheckPairing: true,
    rightPaneRead: true,
  },
};

/** The deps a request is served with: the connection's bounded pairing lookup, and the right-pane reads' slots. */
type ServedDeps = PeerResponderDeps & Required<Pick<PeerResponderDeps, "rightPaneReads" | "agentTypePublishSlot" | "moveBundleSlot">>;

/** The table's entry for `op`, by own property only, so `constructor` or `__proto__` is no op. */
function peerOp(op: string): PeerOp | undefined {
  return Object.hasOwn(PEER_OPS, op) ? PEER_OPS[op] : undefined;
}

/**
 * One request on its own stream. Every error stays here. `acceptedAt` is when
 * its stream was accepted; `stillPaired` is the connection's pairing re-check.
 */
async function serveRequest(conn: PairConnection, stream: PairStream, from: string, deps: ServedDeps, signal: AbortSignal,
  acceptedAt: number, stillPaired: () => Promise<string | null>, acceptedPeerName: string): Promise<void> {
  let request: PeerRequest;
  let reading: Promise<Uint8Array> | undefined;
  /** A served move's hold ({@link ServedDeps.holdMove}), let go once its reply is written or the stream given up. */
  let releaseMove: (() => void) | undefined;
  async function read(limit: number) {
    reading = stream.read(limit);
    try { return await reading; } finally { reading = undefined; }
  }
  try {
    // Every valid sized header begins with zero (the cap is 256 KiB).
    // Other ops begin with JSON. Peek one byte without waiting for FIN.
    const options = { setTimer: deps.setTimer };
    const first = await waitForIO(options, () => read(1));
    if (first[0] === TERMINAL_FRAME.open) {
      // A long-lived session: it holds no header-reader slot.
      deps.headerReaders?.delete(stream);
      await serveTerminal(conn.remoteId, stream, first, from, {
        ...(deps.terminal ?? TERMINALS_UNAVAILABLE),
        peerName: deps.peerName, setTimer: deps.setTimer, log: deps.log,
        closeNotPeer: () => closeQuietly(conn, PEER_CLOSE.notPeer, "not a peer"),
        closeError: (reason) => closeQuietly(conn, PEER_CLOSE.error, reason),
      });
      return;
    }
    if (first[0] === 0) {
      let prefix: Uint8Array | undefined = first;
      let receivedFin = false;
      const reader = { read: async (limit: number) => {
        const chunk = prefix ?? await read(limit);
        prefix = undefined;
        if (!chunk.length) receivedFin = true;
        return chunk;
      } };
      // Native QUIC can reject STOP_SENDING once the receive half reached FIN.
      let stopping: Promise<void> | undefined;
      const stopUnreadBody = () => {
        if (!receivedFin) stopping ??= stream.stopReceiving().catch(() => {});
      };
      let reply: Uint8Array;
      let stalledRead: Promise<Uint8Array> | undefined;
      let starting = false;
      let publishing = false;
      /** The bundle op this request is, once its frame is read: failures are logged under it. */
      let carrying: typeof MOVE_BUNDLE_OP | typeof MOVE_IMPORT_OP | null = null;
      let publishTransfer: ActiveTransfer | undefined;
      const readPeerName = async () => {
        const name = await deps.peerName(conn.remoteId);
        if (name === null) closeQuietly(conn, PEER_CLOSE.notPeer, "not a peer");
        return name;
      };
      const receipt = { ...options, signal, admitted: () => deps.headerReaders?.delete(stream), cancelStream: () => {
        stopping ??= stream.cancel().catch(() => {});
      } };
      try {
        // Decode the header once, then dispatch on its op.
        const frame = await decodeFrameHeader(reader, await readHeaderBytes(reader, 4, options), options);
        const op = typeof frame === "object" && frame !== null && "op" in frame ? frame.op : undefined;
        if (op === "send") {
          const header = parseSendHeader(frame);
          if (!header.files.length) await requireSendFin(reader, options);
          if (!deps.receiveMessage) throw new Error("Remote sends are unavailable");
          await deps.receiveMessage(header, conn.remoteId, readPeerName, reader, receipt);
          // A replay can acknowledge a previously queued attachment without
          // consuming its duplicate body.
          if (header.files.length) stopUnreadBody();
          reply = encodeJson({ ok: true, id: header.id });
        } else if (op === "new-agent") {
          starting = true;
          const header = parseNewAgentHeader(frame);
          if (!deps.startAgentWithFiles) throw new Error("Remote starts with attachments are unavailable");
          reply = encodeJson({ ok: true, id: await deps.startAgentWithFiles(header, conn.remoteId, readPeerName, reader, {
            ...receipt, filesReceived: () => writeWithProgress(stream, NEW_AGENT_FILES_RECEIVED, deps.setTimer),
          }) });
        } else if (op === MOVE_BUNDLE_OP || op === MOVE_IMPORT_OP) {
          // `ib move --commits` (SPEC §20.4 "Carrying commits"): one agent's
          // commits as a bundle, stored here under the hidden ref; or `ib move`
          // ("Moving agents"): a moved agent's pack, imported and rehired here.
          // Both hold the one bundle slot and report progress the same way.
          const importing = op === MOVE_IMPORT_OP;
          carrying = op;
          const header = importing ? parseMoveImportHeader(frame) : parseMoveBundleHeader(frame);
          if (importing ? !deps.receiveMoveImport : !deps.receiveMoveBundle) {
            throw new Error(importing ? "Moving agents is unavailable" : "Move bundles are unavailable");
          }
          if (importing) {
            // Held through the reply: quitting ib watch waits for it.
            const hold = deps.holdMove?.();
            if (hold === null) throw new Error("ib watch is quitting on this machine; try again");
            releaseMove = hold;
          }
          const slot = deps.moveBundleSlot;
          if (slot.busy) throw new Error("busy, try again");
          slot.busy = true;
          deps.headerReaders?.delete(stream);
          const transfer = deps.transfers?.begin({
            peerId: conn.remoteId, peerName: acceptedPeerName, op, direction: "from", files: 1, bytes: header.size,
          });
          // While the body arrives, a space now and then (JSON whitespace in
          // the reply) starts the sender's wait again: on a slow link the last
          // stream window can take longer than that wait to arrive.
          // One marker per KiB received at most (the sender's limit), at most
          // every 10 s, and one write outstanding: a backed-up reply path
          // does not queue more.
          const now = deps.now ?? Date.now;
          let nextMarkAt = -Infinity;
          let markedAt = 0;
          // The native write itself, until it settles: no other write starts behind it.
          let marking: Promise<void> | undefined;
          let markFailed = false;
          // Set once a write to the reply has stalled (a marker, or the receipt):
          // the stream is given up, and nothing more is written to it.
          let markStalled = false;
          // Giving the stream up, once: a reset that cannot settle behind the
          // stalled write within its grace closes the connection, so a
          // requester left waiting for that stream's teardown is not held on it.
          const markGivenUp = Promise.withResolvers<void>();
          const giveUp = async () => {
            if (markStalled) return;
            markStalled = true;
            markGivenUp.resolve();
            if (!await settledWithinGrace(stream.cancel(), deps)) closeQuietly(conn, PEER_CLOSE.error, "move bundle reply stalled");
          };
          // One marker write at a time, with its idle deadline armed as it
          // starts: one that does not go out by then is a reply path that
          // stalled, and the stream is given up rather than written into.
          const writeMarker = () => {
            const write: Promise<void> = stream.writeAll(MOVE_BUNDLE_PROGRESS).then(() => {}, () => { markFailed = true; })
              .finally(() => { if (marking === write) marking = undefined; stopWatch(); });
            marking = write;
            const stopWatch = deps.setTimer(IDLE_TIMEOUT_MS, () => { if (marking === write) void giveUp(); });
          };
          const mark = (bytes: number) => {
            const at = now();
            if (marking || markFailed || markStalled || at < nextMarkAt || bytes - markedAt < 1024) return;
            nextMarkAt = at + MOVE_BUNDLE_PROGRESS_INTERVAL_MS;
            markedAt = bytes;
            writeMarker();
          };
          // A marker write under way settles before the receipt or a refusal
          // starts, or meets its own deadline: never a second wait.
          const afterMarker = async () => {
            if (!markStalled && marking) await Promise.race([marking, markGivenUp.promise]);
            if (markStalled) throw new Error("The reply stream stalled");
          };
          // A space every 10 s while an import runs (a rehire can wait on a
          // slow checkout or a setup hook), unless a write is under way or the
          // reply's next write has the stream. A space that does not go out
          // within the idle timeout is a stalled reply path: the stream is
          // given up, and the transfer no longer counts as progressing.
          let replying = false;
          const beat = () => {
            if (marking || markFailed || markStalled || replying) return;
            transfer?.progress(header.size);
            writeMarker();
          };
          try {
            // The ref changes only while the pairing holds (receiveMoveBundle asks
            // right before). Once the body is in, a newline starts the sender's
            // wait again for the store.
            const bodyOptions = { ...options, signal, onProgress: (bytes: number) => { transfer?.progress(bytes); mark(bytes); } };
            const stillHeld = async () => await readPeerName() !== null;
            const bodyIn = async () => {
                replying = true;
                await afterMarker().catch(err => { replying = false; throw err; });
                try { await writeWithProgress(stream, BODY_RECEIVED, deps.setTimer, signal); }
                catch (err) {
                  await giveUp();
                  throw err;
                } finally { replying = false; }
              };
            // Between the store's phases, a space (JSON whitespace before the
            // reply) starts the sender's wait again: each phase has its own 45 s.
            const phaseDone = async () => {
                replying = true;
                await afterMarker().catch(err => { replying = false; throw err; });
                try { await writeWithProgress(stream, MOVE_BUNDLE_PROGRESS, deps.setTimer, signal); }
                catch (err) {
                  await giveUp();
                  throw err;
                } finally { replying = false; }
              };
            if (importing) {
              const moved = await deps.receiveMoveImport!(header as MoveImportHeader, reader, bodyOptions, stillHeld, bodyIn, phaseDone, beat);
              // Logged as it lands, whatever becomes of the reply.
              deps.log(`peer link: ${singleLine(acceptedPeerName)} moved ${header.id} here, into ${header.repo}`);
              replying = true;
              await afterMarker();
              transfer?.ok();
              reply = encodeJson({ op: MOVE_IMPORT_OP, ok: true, ...moved });
            } else {
              const carried = await deps.receiveMoveBundle!(header as MoveBundleHeader, reader, bodyOptions, stillHeld, bodyIn, phaseDone);
              transfer?.ok();
              reply = encodeJson({ op: MOVE_BUNDLE_OP, ok: true, ...carried });
              deps.log(`peer link: ${singleLine(acceptedPeerName)} carried the commits of ${header.id} into ${header.repo} (${carried.head.slice(0, 10)})`);
            }
          } catch (err) {
            transfer?.failed(err);
            // The refusal follows a marker write still under way, never inside
            // it. A stream already given up for a stalled marker gets none: it
            // ends here, and frees the slot.
            replying = true;
            await afterMarker().catch(() => {});
            if (markStalled) {
              deps.log(`peer link: ${op} from ${from} failed: The reply stream stalled`);
              return;
            }
            if (!(err instanceof RefUpdateUnfinished)) throw err;
            // Not a refusal: the update may still land, so the reply says the outcome is unknown.
            reply = encodeJson({ op, ok: false, unknown: true, reason: sendDiagnostic(err.message) });
            deps.log(`peer link: move-bundle from ${from} left its ref update running: ${err.message}`);
          } finally { slot.busy = false; }
        } else if (op === AGENT_TYPE_PUBLISH_OP) {
          publishing = true;
          if (!deps.replaceAgentTypePublishSnapshot) throw new Error(AGENT_TYPE_PUBLISH_UNAVAILABLE);
          const slot = deps.agentTypePublishSlot;
          if (slot.busy) throw new Error("busy, try again");
          slot.busy = true;
          deps.headerReaders?.delete(stream);
          try {
            const size = agentTypePublishSize(frame);
            publishTransfer = deps.transfers?.begin({ peerId: conn.remoteId, peerName: acceptedPeerName, op: AGENT_TYPE_PUBLISH_OP, direction: "from", bytes: size });
            let nextProgressAt = -Infinity;
            const now = deps.now ?? Date.now;
            const snapshot = await readAgentTypePublish(size, reader, { ...options, signal }, async bytes => {
              publishTransfer?.progress(bytes);
              const at = now();
              if (at >= nextProgressAt) {
                nextProgressAt = at + AGENT_TYPE_PUBLISH_PROGRESS_INTERVAL_MS;
                await writeWithProgress(stream, PUBLISH_PROGRESS, deps.setTimer, signal);
              }
            });
            const name = await stillPaired();
            if (name === null) {
              publishTransfer?.failed(new Error("Machine is no longer paired"));
              return;
            }
            // Receipt starts the sender's commit deadline after even a slow body reached FIN.
            await writeWithProgress(stream, BODY_RECEIVED, deps.setTimer, signal, () => publishTransfer?.progress(size));
            const backup = await deps.replaceAgentTypePublishSnapshot(snapshot, async () => {
              signal.throwIfAborted();
              const current = await deps.peerName(conn.remoteId);
              signal.throwIfAborted();
              if (current === null) throw new Error("Machine is no longer paired");
            });
            const ssh = snapshot.ssh === null ? "SSH config cleared" : "SSH config replaced";
            deps.log(`peer link: ${singleLine(name)} published ${snapshot.files.length} agent type files; ${ssh}; backup: ${singleLine(backup)}`);
            reply = encodeJson({ ok: true });
            publishTransfer?.ok();
          } finally { slot.busy = false; }
        } else throw new Error("Malformed frame header");
      } catch (err) {
        publishTransfer?.failed(err);
        if (err instanceof TransferIdleError) stalledRead = reading;
        // STOP_SENDING is independent of the send half. The error ACK can
        // finish even if the native reader is still unwinding a stalled read.
        stopUnreadBody();
        const reason = sendDiagnostic(errorDetail(err));
        if (starting) deps.log(`peer link: new-agent from ${from} failed: ${reason}`);
        if (publishing) deps.log(`peer link: agent type publish from ${from} failed: ${reason}`);
        if (carrying) deps.log(`peer link: ${carrying} from ${from} failed: ${reason}`);
        reply = encodeErrorReply(reason);
      }
      await sendReply(conn, stream, deps, reply, stopping, stalledRead);
      return;
    }
    let payload = Buffer.alloc(1024);
    payload.set(first);
    let length = first.length;
    while (true) {
      const limit = Math.min(CHUNK_BYTES, NEW_AGENT_MAX_REQUEST_BYTES - length + 1);
      const part = await waitForIO(options, () => read(limit));
      if (!part.length) break;
      if (part.length > limit || length + part.length > NEW_AGENT_MAX_REQUEST_BYTES) throw new PeerProtocolError(`request longer than ${NEW_AGENT_MAX_REQUEST_BYTES} bytes`);
      if (length + part.length > payload.length) {
        const next = Buffer.allocUnsafe(Math.min(NEW_AGENT_MAX_REQUEST_BYTES, Math.max(2 * payload.length, length + part.length)));
        payload.copy(next, 0, 0, length);
        payload = next;
      }
      payload.set(part, length);
      length += part.length;
    }
    request = decodePeerRequest(payload.subarray(0, length));
  } catch (err) {
    if (err instanceof PeerProtocolError || err instanceof PairProtocolError) {
      // PairProtocolError is the seam's readToEnd past its limit.
      const reason = err instanceof PairProtocolError ? `request longer than ${NEW_AGENT_MAX_REQUEST_BYTES} bytes` : err.message;
      deps.log(`peer link: ${reason}, from ${from}; closing`);
      closeQuietly(conn, PEER_CLOSE.error, reason);
    }
    else await sendReply(conn, stream, deps, encodeErrorReply(sendDiagnostic(errorDetail(err))), stream.stopReceiving(), reading);
    return;
  } finally {
    deps.headerReaders?.delete(stream);
    releaseMove?.();
  }

  // Again now, right before answering: the stream was accepted on its first
  // frame, and a client can hold it open across `ib peer remove` before it
  // finishes the request. The answer reflects peers.json as of this moment.
  const peerName = await stillPaired();
  if (peerName === null) return;

  const op = peerOp(request.op);
  if (op === undefined) {
    await sendReply(conn, stream, deps, encodeErrorReply(`unknown op ${JSON.stringify(cleanRemoteText(request.op))}`));
    return;
  }
  const context: PeerOpContext = { conn, stream, deps, from, peerName, stillPaired, readPeerName: () => deps.peerName(conn.remoteId), signal };
  if ("serve" in op) return op.serve(request, context);
  // A right-pane read past its peer's or this machine's cap is refused before
  // anything runs, and waits for nothing.
  const release = op.rightPaneRead ? deps.rightPaneReads.acquire(conn.remoteId) : undefined;
  if (release === null) {
    await sendReply(conn, stream, deps, encodeErrorReply("busy, try again"));
    return;
  }
  // The slot is held until the reply is written or nothing is to be sent; a
  // disconnect ends the read (it stops on `signal`) and so frees the slot.
  try {
    let reply: PeerReply;
    let answered = false;
    try {
      reply = await op.answer(request, context);
      answered = true;
    } catch (err) {
      const reason = op.errorReason(errorDetail(err));
      const line = op.failureLine?.(reason, context, err);
      if (line !== undefined) deps.log(line);
      reply = op.errorReply?.(reason, err) ?? encodeErrorReply(reason);
    }
    // The lookup is bound to the connection's life, so once it closed this
    // check fails too and nothing is written: an answer cut short by the
    // disconnect, as a right-pane read stopped by `signal` is, sends nothing.
    if (op.recheckPairing && await deps.peerName(conn.remoteId) === null) {
      closeQuietly(conn, PEER_CLOSE.notPeer, "not a peer");
      return;
    }
    const delivered = await sendReply(conn, stream, deps, reply);
    // From the stream's accept until the reply was written, or its write failed.
    const tookMs = (deps.now ?? Date.now)() - acceptedAt;
    if (!op.untimed && tookMs >= SLOW_ANSWER_MS) {
      deps.log(`peer link: answered ${request.op} for ${peerName} (${from}) in ${(tookMs / 1000).toFixed(1)} s${delivered ? "" : "; writing the reply failed"}`);
    }
    if (delivered && answered) op.delivered?.(context);
  } finally { release?.(); }
}

/**
 * Answer a `watch-log` request (SPEC §20.4 "Watch log copies"). Every file is
 * read into memory first, so a rotation during the reply cannot mix two
 * versions; then one framed reply in the style of `agent-diff`: the header
 * lists each file with its size and SHA-256 plus `now`, the `ib` version and
 * this machine's name, then the bodies in order, then FIN. The reply's
 * write is a transfer (`deps.transfers`), so a slow copy keeps the link
 * (SPEC "Slow links"), also for a window after FIN while its last bytes can
 * still be in flight. `stillPaired` is the connection's pairing re-check,
 * so a failed lookup after the read closes with code 3, not as "not a peer".
 */
async function serveWatchLog(conn: PairConnection, stream: PairStream, from: string, peerName: string, deps: PeerResponderDeps,
  stillPaired: () => Promise<string | null>, includeCoordinatorStatus: boolean): Promise<void> {
  let reply: Uint8Array[];
  let copied: string | undefined;
  let sizes = { files: 0, bytes: 0 };
  try {
    if (!deps.readWatchLog) throw new Error("Watch log copies are unavailable");
    const { name, version, files } = await deps.readWatchLog(includeCoordinatorStatus);
    const total = totalWatchLogBytes(files);
    if (total > WATCH_LOG_MAX_BYTES) throw new Error(`The watch log files total ${total} bytes, over the ${WATCH_LOG_MAX_BYTES}-byte limit`);
    const entries = files.map(file => ({ name: file.name, size: file.body.length, sha256: createHash("sha256").update(file.body).digest("hex") }));
    // `now` is read after the files and before the header is written, so the
    // requester's send and header times bound it.
    reply = [encodeFrameHeader({ op: "watch-log", now: (deps.now ?? Date.now)(), version, name, files: entries }), ...files.map(file => file.body)];
    copied = describeWatchLogFiles(files);
    sizes = { files: files.length, bytes: total };
  } catch (err) {
    const error = sendDiagnostic(errorDetail(err));
    deps.log(`peer link: watch log request from ${peerName} (${from}) failed: ${error}`);
    reply = [encodeErrorReply(error)];
  }
  // Reading the files is asynchronous, as a capture is. A refusal closes the connection and logs its line.
  if (await stillPaired() === null) return;
  if (copied === undefined) {
    await sendReply(conn, stream, deps, reply);
    return;
  }
  // Bulk bodies, like attachment bodies: other replies on this connection go out first.
  await waitForIO(deps, () => stream.setPriority(ATTACHMENT_BODY_PRIORITY)).catch(() => {});
  // No reply follows FIN, so the transfer ends when QUIC has accepted the
  // last write, with up to a stream window still in flight: `endsAtLastWrite`
  // keeps this peer's link through that tail.
  const transfer = deps.transfers?.begin({
    peerId: conn.remoteId, peerName: peerName || null, op: "watch-log", direction: "to", ...sizes, endsAtLastWrite: true,
  });
  const headerBytes = reply[0]!.length;
  const delivered = await sendReply(conn, stream, deps, reply, undefined, undefined, transfer && {
    // Body bytes only, as the transfer's total counts them.
    progress: bytes => transfer.progress(Math.max(0, bytes - headerBytes)),
    failed: err => transfer.failed(err),
  });
  if (delivered) transfer?.ok();
  else transfer?.failed(new Error("writing the reply failed"));
  deps.log(delivered ? `peer link: wrote the watch log to ${peerName} (${from}) (${copied})` : `peer link: sending the watch log to ${peerName} (${from}) failed`);
}

/** The open file pins a publication across concurrent publishes. */
/**
 * Serve a `move-bundle-fetch`: bundle the agent's commits after the
 * requester's shared commit and stream them as a framed reply, one bundle at
 * a time. A refusal before the reply's first byte is an error reply.
 */
async function serveMoveBundleFetch(request: PeerRequest, { conn, stream, deps, from, peerName, stillPaired, signal }: PeerOpContext): Promise<void> {
  let bundle: BuiltBundle | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let transfer: ActiveTransfer | undefined;
  let writing = false;
  let held = false;
  const slot = (deps as ServedDeps).moveBundleSlot;
  try {
    const parsed = parseMoveBundleRequest(request);
    if (!deps.bundleAgentCommits) throw new Error("Move bundles are unavailable");
    if (slot.busy) throw new Error("busy, try again");
    slot.busy = held = true;
    bundle = await deps.bundleAgentCommits(parsed, signal);
    // Everything that can fail before the reply's first byte, so its failure is a refusal.
    const body = bundle.file === null ? null : { handle: handle = await open(bundle.file, "r"), size: bundle.size };
    const { sha256 } = bundle;
    if (await stillPaired() === null) return;
    writing = true;
    const options = { signal, setTimer: deps.setTimer };
    if (body === null) {
      await writeWithProgress(stream, encodeFrameHeader({ op: MOVE_BUNDLE_FETCH_OP, head: bundle.head, size: 0 }), deps.setTimer, signal);
    } else {
      await waitForIO(options, () => stream.setPriority(ATTACHMENT_BODY_PRIORITY));
      transfer = deps.transfers?.begin({
        peerId: conn.remoteId, peerName: peerName || null, op: MOVE_BUNDLE_FETCH_OP, direction: "to",
        files: 1, bytes: bundle.size, endsAtLastWrite: true,
      });
      await writeWithProgress(stream, encodeFrameHeader({ op: MOVE_BUNDLE_FETCH_OP, head: bundle.head, size: bundle.size, sha256 }), deps.setTimer, signal);
      await sendFileBody(body, stream, { ...options, onProgress: bytes => transfer?.progress(bytes) });
    }
    await waitForIO(options, () => stream.finish());
    transfer?.ok();
    deps.log(`peer link: ${singleLine(peerName)} fetched the commits of ${parsed.id} in ${parsed.repo} (${bundle.head.slice(0, 10)})`);
  } catch (err) {
    if (writing) {
      transfer?.failed(err);
      if (!await settledWithinGrace(stream.cancel(), deps)) closeQuietly(conn, PEER_CLOSE.error, "move bundle reply stalled");
    } else if (await stillPaired() !== null) {
      const reason = sendDiagnostic(errorDetail(err));
      deps.log(`peer link: move-bundle-fetch from ${from} failed: ${reason}`);
      await sendReply(conn, stream, deps, encodeErrorReply(reason));
    }
  } finally {
    // Free the slot first: the reply is done, and a next request must not find it held during cleanup.
    if (held) slot.busy = false;
    await handle?.close().catch(() => {});
    await bundle?.cleanup().catch(err => deps.log(`peer link: could not remove a move bundle: ${errorDetail(err)}`));
  }
}

/**
 * Serve a `move-export`: retire one of this machine's agents and stream its
 * pack as a framed reply, holding the one bundle slot. A refusal before the
 * reply's first byte is an error reply; an export that failed after the
 * retirement has rehired the agent here already. A reply that fails before
 * its FIN is attempted rehires it here too: the requester cannot have it.
 * Once FIN may have gone out, the requester may have the whole pack and be
 * importing it, so the agent stays retired here until the requester says
 * how its import ended (`move-settled`, or a `move-restore`).
 */
async function serveMoveExport(request: PeerRequest, { conn, stream, deps, from, peerName, stillPaired, signal }: PeerOpContext): Promise<void> {
  let exported: ExportedAgent | undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let transfer: ActiveTransfer | undefined;
  let writing = false;
  let held = false;
  let releaseMove: (() => void) | undefined;
  /** Set once FIN may go out: settles when the requester says how its import ended (or a while passes). */
  let settling: Promise<void> | undefined;
  // Spaces before the frame while the agent is stopped, retired and packed.
  const heartbeat = moveHeartbeat(conn, stream, deps, "move export");
  const slot = (deps as ServedDeps).moveBundleSlot;
  try {
    const parsed = parseMoveExportRequest(request);
    if (!deps.exportForMove) throw new Error("Moving agents is unavailable");
    if (slot.busy) throw new Error("busy, try again");
    const hold = deps.holdMove?.();
    if (hold === null) throw new Error("ib watch is quitting on this machine; try again");
    releaseMove = hold;
    slot.busy = held = true;
    // The retirement changes this machine: only for a machine still paired.
    if (await stillPaired() === null) return;
    exported = await deps.exportForMove(parsed, {
      signal, setTimer: deps.setTimer,
      // Before the stop and right before the retirement: a requester whose
      // stream was already given up (a space that could not go out) is gone.
      allowed: async () => {
        if (await stillPaired() === null) throw new Error("Machine is no longer paired");
        if (heartbeat.stalled) throw new Error("The reply stream stalled");
      },
      onBeat: heartbeat.beat,
    });
    const body = { handle: handle = await open(exported.file, "r"), size: exported.size };
    if (await stillPaired() === null) throw new Error("Machine is no longer paired");
    writing = true;
    if (!await heartbeat.settle()) throw new Error("The reply stream stalled");
    const options = { signal, setTimer: deps.setTimer };
    await waitForIO(options, () => stream.setPriority(ATTACHMENT_BODY_PRIORITY));
    transfer = deps.transfers?.begin({
      peerId: conn.remoteId, peerName: peerName || null, op: MOVE_EXPORT_OP, direction: "to", files: 1, bytes: exported.size, endsAtLastWrite: true,
    });
    await writeWithProgress(stream, encodeFrameHeader({
      op: MOVE_EXPORT_OP, archiveKey: exported.archiveKey, size: exported.size, sha256: exported.sha256, running: exported.running,
    }), deps.setTimer, signal);
    await sendFileBody(body, stream, { ...options, onProgress: bytes => transfer?.progress(bytes) });
    // As the FIN is attempted, the requester may get the whole pack:
    // registered right then, so its word on the import (even an early one) is
    // never missed. A wait that ends before it is attempted leaves nothing
    // the requester could import.
    const archiveKey = exported.archiveKey;
    await waitForIO(options, () => {
      settling = deps.awaitSettle?.(archiveKey) ?? Promise.resolve();
      return stream.finish();
    });
    transfer?.ok();
    deps.log(`peer link: ${singleLine(peerName)} took ${parsed.id} from ${parsed.repo} (archive ${exported.archiveKey})`);
  } catch (err) {
    const id = (request as { id?: string }).id!;
    if (exported && settling) {
      // FIN may have gone out: the requester may be importing it. It stays
      // retired here until the requester says how its import ended.
      deps.log(`peer link: move-export of ${exported.archiveKey} to ${from} ended without a sure FIN (${sendDiagnostic(errorDetail(err))}); ` +
        `${id} stays retired here until ${from} says how its import ended`);
    } else if (exported) {
      // Retired here, but the pack did not go out whole: the agent stays here.
      deps.log(`peer link: move-export of ${exported.archiveKey} to ${from} failed; ${restoredText(await exported.restore(), id, "here", `ib rehire ${id} restores it`)}`);
    }
    // A refusal follows a space still under way; a stalled one ends the stream instead.
    if (!writing && !await heartbeat.settle()) return;
    if (writing) {
      transfer?.failed(err);
      if (!await settledWithinGrace(stream.cancel(), deps)) closeQuietly(conn, PEER_CLOSE.error, "move export reply stalled");
    } else if (await stillPaired() !== null) {
      const reason = sendDiagnostic(errorDetail(err));
      deps.log(`peer link: move-export from ${from} failed: ${reason}`);
      await sendReply(conn, stream, deps, encodeErrorReply(reason));
    }
  } finally {
    if (held) slot.busy = false;
    await handle?.close().catch(() => {});
    await exported?.cleanup().catch(() => {});
    // Held through the cleanup, and, once FIN may have gone out, until the requester settles it.
    const release = releaseMove;
    if (settling) void settling.finally(() => release?.());
    else release?.();
  }
}

/**
 * Heartbeat spaces on a move's reply stream before its reply (`move-export`,
 * `move-restore`): one write at a time. A space that does not go out within
 * the idle timeout gives the stream up (a reset, then the connection when
 * the reset does not settle), and none follows. `settle` waits for one under
 * way; it says false when the stream was given up.
 */
function moveHeartbeat(conn: PairConnection, stream: PairStream, deps: Pick<PeerResponderDeps, "setTimer">, label: string) {
  let beating: Promise<void> | undefined;
  let stalled = false;
  let closed = false;
  const givenUp = Promise.withResolvers<void>();
  const giveUp = () => {
    if (stalled) return;
    stalled = true;
    givenUp.resolve();
    void settledWithinGrace(stream.cancel(), deps).then(settled => { if (!settled) closeQuietly(conn, PEER_CLOSE.error, `${label} reply stalled`); });
  };
  return {
    beat: () => {
      if (beating || stalled || closed) return;
      const write: Promise<void> = stream.writeAll(MOVE_BUNDLE_PROGRESS).then(() => {}, () => giveUp())
        .finally(() => { if (beating === write) beating = undefined; stopWatch(); });
      beating = write;
      const stopWatch = deps.setTimer(IDLE_TIMEOUT_MS, () => { if (beating === write) giveUp(); });
    },
    /** No more spaces; a space under way settles first. False: the stream was given up. */
    settle: async (): Promise<boolean> => {
      closed = true;
      // A space under way settles, or meets its own deadline (which gives the stream up): never a second wait.
      if (beating && !stalled) await Promise.race([beating, givenUp.promise]);
      return !stalled;
    },
    get stalled() { return stalled; },
  };
}

/** How long a `move-restore` waits for the one bundle slot: an export of the agent may be restoring it itself. */
const MOVE_RESTORE_SLOT_WAIT_MS = 300_000;

/**
 * Serve a `move-restore`: rehire an agent this machine sent away in a pull
 * that did not land, from exactly the archive its export made. It takes the
 * one bundle slot, waiting while an export (perhaps of this agent, restoring
 * it itself) holds it, and sends a space every 10 s until it replies
 * `{op, ok: true, state, detail}`.
 */
async function serveMoveRestore(request: PeerRequest, { conn, stream, deps, from, peerName, stillPaired, signal }: PeerOpContext): Promise<void> {
  const slot = (deps as ServedDeps).moveBundleSlot;
  let held = false;
  let releaseMove: (() => void) | undefined;
  // A space every 10 s from the start, while it waits for the slot and rehires.
  const heartbeat = moveHeartbeat(conn, stream, deps, "move restore");
  let stopBeats: (() => void) | undefined;
  const tick = () => { heartbeat.beat(); stopBeats = deps.setTimer(MOVE_BUNDLE_PROGRESS_INTERVAL_MS, tick); };
  try {
    let reply: Uint8Array | null = null;
    try {
      const parsed = parseMoveRestoreRequest(request);
      if (!deps.restoreMove) throw new Error("Moving agents is unavailable");
      // A rollback: held even while ib watch is quitting.
      const hold = deps.holdMove?.(true);
      if (hold === null) throw new Error("ib watch is quitting on this machine; try again");
      releaseMove = hold;
      stopBeats = deps.setTimer(MOVE_BUNDLE_PROGRESS_INTERVAL_MS, tick);
      const now = deps.now ?? Date.now;
      const until = now() + MOVE_RESTORE_SLOT_WAIT_MS;
      while (slot.busy) {
        if (now() > until) throw new Error("busy, try again");
        await new Promise<void>(resolve => { deps.setTimer(250, resolve); });
        signal.throwIfAborted();
      }
      slot.busy = held = true;
      if (await stillPaired() === null) return;
      const outcome = await deps.restoreMove(parsed);
      (deps as ServedDeps).settleMove?.(parsed.archiveKey);
      deps.log(`peer link: ${singleLine(peerName)} had ${parsed.id} rehired here from ${parsed.archiveKey}: ${outcome.state}`);
      reply = encodeJson({ op: MOVE_RESTORE_OP, ok: true, state: outcome.state, detail: sendDiagnostic(outcome.detail) });
    } catch (err) {
      const reason = sendDiagnostic(errorDetail(err));
      deps.log(`peer link: move-restore from ${from} failed: ${reason}`);
      reply = encodeErrorReply(reason);
    } finally {
      if (held) slot.busy = false;
      stopBeats?.();
    }
    // The reply follows a space still under way, never inside it.
    if (await heartbeat.settle()) await sendReply(conn, stream, deps, reply);
  } finally {
    stopBeats?.();
    releaseMove?.();
  }
}

async function serveUsageSnapshot({ conn, stream, deps, from, peerName, stillPaired, signal }: PeerOpContext): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let transfer: ActiveTransfer | undefined;
  let writing = false;
  try {
    if (!deps.publishedUsagePath) throw new Error(USAGE_SNAPSHOT_UNAVAILABLE);
    handle = await open(deps.publishedUsagePath(), "r").catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(USAGE_SNAPSHOT_UNPUBLISHED);
      throw err;
    });
    const { size } = await handle.stat();
    if (size < 100 || size > MAX_USAGE_SNAPSHOT_BYTES) throw new Error("Invalid published usage snapshot size");
    const body = { handle, size };
    const sha256 = await hashFile(body, signal);
    if (await stillPaired() === null) return;
    writing = true;
    const options = { signal, setTimer: deps.setTimer };
    await waitForIO(options, () => stream.setPriority(ATTACHMENT_BODY_PRIORITY));
    transfer = deps.transfers?.begin({
      peerId: conn.remoteId, peerName: peerName || null, op: USAGE_SNAPSHOT_OP, direction: "to",
      files: 1, bytes: size, endsAtLastWrite: true,
    });
    const header = encodeFrameHeader({ op: USAGE_SNAPSHOT_OP, version: USAGE_SNAPSHOT_VERSION, size, sha256 });
    await writeWithProgress(stream, header, deps.setTimer, signal);
    await sendFileBody(body, stream, { ...options, onProgress: bytes => transfer?.progress(bytes) });
    await waitForIO(options, () => stream.finish());
    transfer?.ok();
  } catch (err) {
    if (writing) {
      transfer?.failed(err);
      if (!await settledWithinGrace(stream.cancel(), deps)) closeQuietly(conn, PEER_CLOSE.error, "usage snapshot reply stalled");
    } else if (await stillPaired() !== null) {
      const reason = errorDetail(err);
      if (reason === USAGE_SNAPSHOT_UNPUBLISHED || reason === USAGE_SNAPSHOT_UNAVAILABLE) {
        await sendReply(conn, stream, deps, encodeErrorReply(reason));
      } else {
        deps.log(`peer link: could not open published usage for ${from}: ${reason}`);
        await sendReply(conn, stream, deps, encodeErrorReply("Could not read the published usage snapshot"));
      }
    }
  } finally {
    await handle?.close().catch(err => deps.log(`peer link: could not close published usage: ${errorDetail(err)}`));
  }
}
