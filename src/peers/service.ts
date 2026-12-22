import { waitForIO } from "./send-frame";
import { peerTerminalSocket, transferStagingRoot } from "../runtime-names";
import type { TerminalHostDeps } from "./terminal-host";
import { startTerminalRelay, type TerminalRelay } from "./terminal-relay";
import { finishRecovery, sweepDiffCopies, sweepOutgoingDirectories } from "./transfer-owner";
/**
 * The iroh endpoint inside `ib watch` (docs/plans/iroh-peering.md, "Process
 * model" and "Reconnection"; SPEC.md §20.3), the one pairing session it runs
 * at a time, and the trusted link's poller.
 *
 * - The endpoint binds at boot when `peers.json` lists at least one peer
 *   (`bootIfPaired`, which `ib watch` starts in the background once the
 *   watcher's first scan is done), or when the Peers tab opens
 *   (`openDialog`) with nothing bound yet, and again through the automatic
 *   rebind after a failure (below); one bind runs at a time, and a bound
 *   endpoint is never bound again. An install with no peers that never
 *   opens the dialog never loads the addon or touches the network. Before
 *   binding it takes the endpoint lock; when another live `ib watch` holds it,
 *   it does not bind and reports "peering disabled: ib watch pid N owns the
 *   endpoint". A disabled watcher retries the lock every 30 s and whenever
 *   the Peers dialog opens.
 * - After a failure (a bind that fails, or the accept loop failing once its
 *   endpoint is closed), the service rebinds on its own through the same
 *   path, after 5 s, then 10, 20, 40 and 60 s, staying at 60 s; a rebind
 *   whose endpoint stays up for 60 s resets that, while one whose accept
 *   loop dies sooner is one more failure, so a flapping endpoint backs off
 *   too. It retries only while something needs the endpoint:
 *   `peers.json` lists a peer, or the Peers tab is open. A live lock holder switches the watcher to the 30 s
 *   lock poll. Shutdown stops both retry paths. Opening the dialog while a retry is pending
 *   binds at once, in place of the retry. `binding` is held from the start of
 *   a bind (or of a failed endpoint's close) until its retry is armed, so two
 *   binds never run and each failure leaves at most one endpoint and one lock.
 *   Each failure is one watch.log line with its wait; at the 60 s cap a
 *   repeat of the same failure is not logged again. When that failure is an
 *   accept-loop failure, each rebind's bound, closing and closed lines are
 *   not logged either, including the bind that ends up staying up; its
 *   recovery is logged when the 60 s stability check fires. A bind after a
 *   bind-stage failure (identity, lock, bind) is always logged.
 * - Binding is async, but the first addon load is NOT off the event loop:
 *   iroh.ts's dynamic import of the package evaluates the napi module
 *   synchronously, so the first bind stalls the UI once, for about a third of
 *   a second (230-400 ms compiled). For a paired install that happens at boot,
 *   just after the first agent tree has drawn; otherwise on the first dialog open, after
 *   the dialog has drawn "starting…". The module stays loaded, so a later
 *   rebind does not stall.
 * - The endpoint accepts two ALPNs: pair (pairing.ts) and peer (peer-link.ts,
 *   the trusted link). Once bound, the poller (poller.ts) runs and asks each
 *   peer in `peers.json` for its agents every 5 s; the trusted ALPN answers
 *   from the injected `agents()` snapshot (the watcher's last fully detected
 *   agents).
 * - While bound, a 1 s timer runs; a tick that runs 5 s or more after it was
 *   due logs `peering: 1 s timer ran 9.8 s late`. That is the measurement
 *   only: a blocked event loop, a suspended process and a system sleep look
 *   the same from here. It starts with the bind and stops when the endpoint
 *   closes or on shutdown.
 * - While bound, it also listens on the `ib peer attach` socket
 *   (terminal-relay.ts), which relays remote terminals over the poller's
 *   connections; closing the endpoint closes the socket first.
 * - Once bound, the endpoint stays up until `ib watch` exits (`shutdown()`)
 *   or until the accept loop fails. Either way the poller stops, then the
 *   endpoint is closed (which resolves a pending `acceptNext`, which otherwise
 *   keeps Bun alive) and the lock is released; after an accept-loop failure,
 *   the retry above binds again.
 * - The accept loop hands each connection to its own task and catches errors
 *   per connection: one failed handshake or bad peer never stops it. It
 *   dispatches by ALPN and closes any other. If `acceptNext` itself fails, the
 *   endpoint is closed and the lock released before the retry is armed, so the
 *   rebind starts afresh instead of next to the old endpoint.
 * - Everything is logged through the injected `log` (watch.log in `ib watch`),
 *   never to stderr, which would corrupt the TUI.
 *
 * The id and the paired peers come from identity.ts and store.ts, so the
 * dialog shows them even when peering is disabled or the addon fails.
 */

import { createPeerOutboxPoll, type pollPeerOutbox } from "./peer-outbox";
import type { AttachmentEntry, SendHeader } from "./send-frame";
import { singleLine } from "./single-line";
import { PEER_CLOSE, PeerErrorReply, cleanRemoteText, closeQuietly, requestAcknowledge, requestAgentEsc, requestAgentSnapshot, requestAgentSnapshotNote, requestLifecycle, requestMergePush, requestMoveBundle, requestMoveBundleFetch, requestMoveCheck, requestMoveExport, requestMoveImport, requestMoveLanded, requestPermissions, requestSend, type OutgoingTransfer } from "./peer-link";
import {
  exportForMove, importMovedAgent, localMoveAgentDeps, MOVE_EXPORT_OP, MOVE_IMPORT_OP, pausedText, receiveMoveImport, retireMovedAgent,
  type ImportedAgent, type MoveAgentDeps, type MoveAgentRequest, type MoveExportRequest, type MoveLandedRequest, type RetiredCopy,
} from "./move-agent";
import { acceptMoveCheck, localMoveCheckDeps, MOVE_AGENT_INTERRUPTED, MOVE_COMMITS_INTERRUPTED, type MoveCheckDeps, type MoveCheckReply, type MoveCheckRequest } from "./move-check";
import {
  bundleAgentCommits, MOVE_BUNDLE_FETCH_OP, MOVE_BUNDLE_OP, prepareScratch, pullAgentBundle, receiveMoveBundle, removeScratch, writeWhole,
  type CarriedCommits, type MoveBundleDeps, type MoveBundleRequest, type MoveCommitsRequest,
} from "./move-bundle";
import type { RemoteSnapshotReply } from "./remote-snapshot";
import { createMessageReceiver, targetLabel } from "./receive-message";
import { createAttachmentReceiver, totalBytes } from "./receive-attachments";
import { remoteLifecycleDenial, remotePermissionDenial, remotePublishAgentTypesDenial, remoteSendDenial, remoteSnapshotDenial, remoteStartDenialAtStartup, remoteTerminalDenial } from "./remote-start-caller";
import { acquireEndpointLock, releaseEndpointLock, renewEndpointLease, type EndpointLockResult } from "./endpoint-lock";
import { loadOrCreateIdentity, type PeerIdentity } from "./identity";
import { isIrohTooLong, loadIroh, type IrohCloseInfo, type IrohPath } from "./iroh";
import { generatePairCode } from "./pair-code";
import {
  PAIR_ALPN,
  PAIR_CLOSE,
  PairInitiator,
  PairProtocolError,
  parsePairTarget,
  respondToPairing,
  type PairConnection,
  type PairRefusal,
  type PairResponder,
  type PairRole,
  type PairSession,
  type PairSessionDeps,
  type PairStage,
  type PairStream,
} from "./pairing";
import { acceptRemoteAgent, acceptRemoteAgentWithFiles, type RemoteSpawnDeps } from "./new-agent";
import {
  acceptRemoteLifecycle, DASHBOARD_ONLY_LIFECYCLE_ACTIONS, dashboardOnlyRefusal,
  type DashboardLifecycleOutcome, type DashboardMergePushResult, type MergePushNotification, type RemoteLifecycleRequest, type RemoteLifecycleDeps,
} from "./remote-lifecycle";
import { acceptRemoteAcknowledge, type RemoteQuestionDeps } from "./remote-questions";
import { acceptRemotePermission, type RemotePermissionDeps, type RemotePermissionOutcome, type RemotePermissionRequest } from "./remote-permissions";
import { acceptRemoteEsc, type RemoteEscDeps, type RemoteEscRequest } from "./remote-esc";
import { effectiveSpawnCapability, grantAgentPermission, setAgentSpawnCapability } from "../agent-permissions";
import { detectAgentStates, readRepoAgents } from "../agents";
import {
  acknowledgeQuestion, newAgent, mergeAgent, mergeCheckAgent, retireAgent, rehireAgent, resumeAgent, pauseAgent, renameAgent, nukeAgent, reassignAgent,
} from "../ib-commands";
import { listSpawnableTypeNamesSync } from "../agent-types";
import { listRepos } from "../registry";
import { PEER_ALPN, requestAgentDenials, requestAgentDiff, requestAgentProbe, requestAgentDiffText, requestAgentLog, requestAgentPrompt, requestAgentStatus, requestNewAgent, requestReassignCandidates, RightPaneReadSlots, serveTrustedConnection, type PeerPane, type PeerPaneTarget, type PeerResponderDeps, type PeerSnapshot, type RemoteNewAgentRequest } from "./peer-link";
import { prepareCoordinatorEscape, sendTmuxEscape } from "../tmux-poller";
import { captureSystemCoordinatorDisplay, classifyCoordinatorState, IB_COORDINATOR_SESSION } from "../coordinator";
import { stripAnsi } from "../parse-state";
import { writeRemoteAgents } from "./remote-agents";
import { PeerPoller, type PeerLinkState } from "./poller";
import { addPeer, cleanPeerName, normalizePeerId, readPeers, removePeer, shortPeerId, type Peer, type RemovePeerResult } from "./store";
import { cleanMachineName } from "../machine-name";
import { TransferActivity, type ActiveTransfer } from "./transfer-activity";
import { requestUsageScan, requestUsageSnapshot, requestWatchLog } from "./peer-link";
import { UsagePeerCache } from "../usage/peer-cache";
import { runLocalUsageScanProcess } from "../usage/remote-scan";
import { publishedUsagePath, type UsageFreshness } from "../usage/snapshot";
import type { PeerDenials, PeerLogFile, PeerLogReply, PeerLogWindowRequest } from "./agent-reads";
import type { AgentDiff, AgentDiffBase } from "./agent-diff";
import type { AgentProbe } from "../agent-probe";
import { encodeWatchLogOutput, readWatchLogFiles, type PeerWatchLog } from "./watch-log-files";
import { IB_VERSION } from "../ib-version";
import { readAgentTypePublishSnapshot, replaceAgentTypePublishSnapshot } from "./agent-type-files";
import { AgentTypePublishUnconfirmed, encodeAgentTypePublish, type AgentTypePublishRequest } from "./agent-type-publish";

// ---------------------------------------------------------------------------
// What the service needs from a bound endpoint. The wrapper's IrohEndpoint,
// IrohIncoming, IrohConnection and IrohBiStream satisfy these structurally;
// the tests use fakes.
// ---------------------------------------------------------------------------

export interface ServiceStream {
  write(bytes: Uint8Array): Promise<number>;
  resetSending(): Promise<void>;
  stopReceiving(): Promise<void>;
  read(limit: number): Promise<Uint8Array>;
  writeAll(bytes: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  readToEnd(limit: number): Promise<Uint8Array>;
  cancel(): Promise<void>;
  setPriority(priority: number): Promise<void>;
}

export interface ServiceConnection {
  remoteId(): { toString(): string };
  alpn(): string;
  openBi(): Promise<ServiceStream>;
  acceptBi(): Promise<ServiceStream>;
  close(code: number, reason: string): void;
  closed(): Promise<IrohCloseInfo>;
  closeInfo(): IrohCloseInfo | null;
  /** The open network paths, at most one selected (iroh.ts). */
  paths(): IrohPath[];
  /** Call `onChange` on each path event (opened, closed, selected); returns the stop function (iroh.ts). */
  watchPaths(onChange: () => void): () => void;
}

export interface ServiceIncoming {
  accept(): Promise<ServiceConnection>;
}

export interface ServiceEndpoint {
  acceptNext(): Promise<ServiceIncoming | null>;
  connect(id: string, alpn: string): Promise<ServiceConnection>;
  close(): Promise<void>;
}

export interface PeerServiceDeps {
  notice?(message: string): void;
  pollOutbox?: typeof pollPeerOutbox;
  recoverTransfers?(): Promise<void>;
  receiveMessage?: ReturnType<typeof createMessageReceiver>;
  captureCoordinator?: PeerResponderDeps["captureCoordinator"];
  captureAgent?: PeerResponderDeps["captureAgent"];
  captureDiff?: PeerResponderDeps["captureDiff"];
  readPrompt?: PeerResponderDeps["readPrompt"];
  /** The right-pane reads a peer may make of this machine's agents (agent-reads.ts). */
  readDiffText?: PeerResponderDeps["readDiffText"];
  readStatus?: PeerResponderDeps["readStatus"];
  readLog?: PeerResponderDeps["readLog"];
  readDenials?: PeerResponderDeps["readDenials"];
  /** The info panel's probe a peer may make of this machine's agents (`readAgentProbe`, agent-reads.ts). */
  readProbe?: PeerResponderDeps["readProbe"];
  /** The managers this machine's `r` picker offers one of its agents (`listReassignCandidates`, remote-reassign.ts). */
  reassignCandidates?: PeerResponderDeps["reassignCandidates"];
  /** This machine's watch log files for a peer's `watch-log` request (`ib export-logs`). */
  readWatchLog?: PeerResponderDeps["readWatchLog"];
  publishedUsagePath?: PeerResponderDeps["publishedUsagePath"];
  scanUsage?: PeerResponderDeps["scanUsage"];
  usageCache?: UsagePeerCache;
  /** `S` from a paired dashboard on this machine's agents, and its note (`takeRemoteSnapshot`, `saveRemoteSnapshotNote` in remote-snapshot.ts). */
  takeSnapshot?: PeerResponderDeps["takeSnapshot"];
  saveSnapshotNote?: PeerResponderDeps["saveSnapshotNote"];
  remoteStartDenial: string | null | Promise<string | null>;
  readAgentTypePublishSnapshot?: typeof readAgentTypePublishSnapshot;
  replaceAgentTypePublishSnapshot?: PeerResponderDeps["replaceAgentTypePublishSnapshot"];
  remoteLifecycle?: RemoteLifecycleDeps;
  /** This machine's half of a paired machine's move check (move-check.ts), made per request. Without it the request is refused. */
  moveCheck?: () => Promise<MoveCheckDeps>;
  /** Carrying an agent's commits as a bundle (move-bundle.ts), made per request. Without it both bundle ops are refused. */
  moveBundles?: () => Promise<MoveBundleDeps>;
  /** Moving an agent (move-agent.ts), made per request. Without it both move ops are refused. */
  moveAgents?: () => Promise<MoveAgentDeps>;
  remoteQuestions?: RemoteQuestionDeps;
  remotePermissions?: RemotePermissionDeps;
  /** [Send Esc] from a paired dashboard on this machine's agents (SPEC §20.4 "Remote Esc"). */
  remoteEsc?: RemoteEscDeps;
  remoteSpawn?: RemoteSpawnDeps;
  writeRemoteAgents?(states: PeerLinkState[], generation: string): void;
  renewLease?(): Promise<void>;
  acquireLock(): Promise<EndpointLockResult>;
  releaseLock(): Promise<unknown>;
  loadIdentity(): Promise<PeerIdentity>;
  /** Load the addon and bind an endpoint with this key, accepting these ALPNs. */
  bindEndpoint(secretKey: Uint8Array, alpns: string[]): Promise<ServiceEndpoint>;
  /** Hosting remote terminals on this install's agents (terminal-host.ts). Without it, opens are refused. */
  terminal?: TerminalHostDeps;
  /** Where `ib peer attach` reaches this endpoint (terminal-relay.ts); no socket without it. */
  terminalSocketPath?: string;
  readPeers(): Promise<Peer[]>;
  addPeer(peer: { id: string; name: string; pairedAt?: string }): Promise<Peer>;
  /** store.ts `removePeer`; the Peers tab passes a full id, never a name. */
  removePeer(target: string): Promise<RemovePeerResult>;
  generateCode(): string;
  now(): number;
  setTimer(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /**
   * The agents the trusted ALPN reports: in `ib watch`, the watcher's last
   * fully detected snapshot (`watcher.lastDetectedAgents`, never the
   * mid-refresh `lastAgents`), so an answer costs no extra IO.
   */
  snapshot(): PeerSnapshot;
}

/**
 * The real dependencies: the endpoint lock, ~/.itsybitsy/peer, the addon with
 * the n0 preset, and `agents` (the watcher's last fully detected agents in `ib watch`).
 */
export function defaultPeerServiceDeps(machine: string, log: (line: string) => void, snapshot: () => PeerSnapshot, notice: (message: string, kind?: "info" | "error") => void, remoteStartDenial: PeerServiceDeps["remoteStartDenial"] = remoteStartDenialAtStartup(), recoveryRoot = transferStagingRoot()): PeerServiceDeps {
  const poll = createPeerOutboxPoll();
  // Sends and remote starts share the busy rule and the /tmp reservation.
  const attachments = createAttachmentReceiver();
  let diffCleanup: Promise<void> | undefined;
  return {
    notice,
    pollOutbox: poll,
    recoverTransfers: async () => {
      // Once on startup (or lock takeover). The attachment sweeps also run on a timer.
      diffCleanup ??= sweepDiffCopies(recoveryRoot).catch(err => { diffCleanup = undefined; throw err; });
      await finishRecovery([diffCleanup, sweepOutgoingDirectories(recoveryRoot), poll.recover()]);
    },
    receiveMessage: createMessageReceiver(log, notice, () => performance.now(), 4096, attachments),
    remoteStartDenial,
    readAgentTypePublishSnapshot,
    replaceAgentTypePublishSnapshot,
    captureCoordinator: async lines => {
      let failure: string | undefined;
      const text = await captureSystemCoordinatorDisplay(IB_COORDINATOR_SESSION, lines, detail => { failure = detail; });
      if (failure !== undefined) {
        log(`[coordinator] Peer pane capture failed: ${failure}`);
        throw new Error("Coordinator capture failed");
      }
      return text === null ? null : { text, state: classifyCoordinatorState(stripAnsi(text)) };
    },
    remoteLifecycle: {
      listRepos, mergeAgent, mergeCheckAgent, retireAgent, rehireAgent, resumeAgent, pauseAgent, renameAgent, nukeAgent, reassignAgent,
      readRepoAgents, detectAgentStates, machine, notice,
    },
    moveCheck: localMoveCheckDeps,
    moveBundles: localMoveCheckDeps,
    moveAgents: localMoveAgentDeps,
    remoteQuestions: { listRepos, acknowledgeQuestion, notice },
    remotePermissions: { listRepos, effectiveSpawnCapability, grantAgentPermission, setAgentSpawnCapability, notice },
    remoteEsc: { listRepos, sendTmuxEscape, prepareCoordinatorEscape: () => prepareCoordinatorEscape(IB_COORDINATOR_SESSION, machine, log), notice },
    remoteSpawn: { listRepos, listSpawnableTypes: listSpawnableTypeNamesSync, newAgent, notice, attachments },
    readWatchLog: async (includeCoordinatorStatus) => ({
      name: machine, version: IB_VERSION, files: await readWatchLogFiles({ includeCoordinatorStatus }),
    }),
    publishedUsagePath: () => publishedUsagePath(),
    scanUsage: runLocalUsageScanProcess,
    usageCache: new UsagePeerCache(),
    writeRemoteAgents,
    renewLease: renewEndpointLease,
    acquireLock: () => acquireEndpointLock(),
    releaseLock: () => releaseEndpointLock(),
    loadIdentity: loadOrCreateIdentity,
    bindEndpoint: async (secretKey, alpns) => (await loadIroh()).Endpoint.bind({ secretKey, alpns, preset: { kind: "n0" } }),
    terminalSocketPath: peerTerminalSocket(),
    readPeers,
    addPeer,
    removePeer,
    generateCode: () => generatePairCode(),
    now: () => Date.now(),
    setTimer: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    log,
    snapshot,
  };
}

/** The first automatic rebind after a failure waits this long; each further failure doubles it. */
export const PEER_RETRY_INITIAL_MS = 5_000;
/** The longest wait between automatic rebinds. */
export const PEER_RETRY_MAX_MS = 60_000;
/** While the open Peers tab shows a pending retry, the service notifies this often, so its countdown moves. */
export const PEER_RETRY_COUNTDOWN_MS = 1_000;
/**
 * A rebind counts as recovered, and the backoff resets, only once its
 * endpoint has stayed up this long; an accept loop that dies sooner is one
 * more failure, so an endpoint that binds and then fails at once backs off
 * instead of rebinding every 5 s.
 */
export const PEER_RETRY_STABLE_MS = 60_000;

/** The wait before the automatic rebind after `failures` failures in the current run (1 or more): 5, 10, 20, 40, then 60 s. */
export function peerRetryDelayMs(failures: number): number {
  const doublings = Math.min(Math.max(failures - 1, 0), 16);
  return Math.min(PEER_RETRY_MAX_MS, PEER_RETRY_INITIAL_MS * 2 ** doublings);
}

/** While the endpoint is bound, a timer runs this often (startLateTimer). */
export const LATE_TIMER_INTERVAL_MS = 1_000;
/** A tick of that timer at least this late is one watch.log line. */
export const LATE_TIMER_LOG_MS = 5_000;

/** How an accept-loop failure's message starts (the status message and its watch.log lines). */
const ACCEPT_LOOP_STOPPED = "accept loop stopped: ";

/** How one bind ended. A failure carries its watch.log text, logged once with the retry it arms. */
type BindOutcome =
  | { kind: "bound" }
  | { kind: "disabled" }
  | { kind: "failed"; failure: string }
  | { kind: "shutting-down" };

/** The endpoint's state, as the dialog shows it. */
export type EndpointStatus =
  /** Not asked to bind yet. */
  | { kind: "idle" }
  /** Loading the identity, taking the lock, loading the addon and binding. */
  | { kind: "starting" }
  /** Bound; the accept loop runs. */
  | { kind: "listening" }
  /** Another live `ib watch` holds the endpoint lock. */
  | { kind: "disabled"; ownerPid: number }
  /**
   * The last bind, or the accept loop, failed. `retryAt` (on the injected
   * clock) is when the automatic rebind runs, or null when none is pending.
   */
  | { kind: "error"; message: string; retryAt: number | null };

export interface PeerSessionView {
  /** Increases with every new session, so the dialog can reset its inputs. */
  id: number;
  role: PairRole;
  /** The other install's id. */
  peerId: string;
  stage: PairStage;
}

export interface IncomingTransfer { id: string; label: string; bytes: number; total: number }

export interface PeerAgentTypePublishResult { name: string; error: string | null; unknown?: true }

export interface PeerServiceView {
  incoming?: IncomingTransfer[];
  status: EndpointStatus;
  /** This install's id, once loaded. */
  selfId: string | null;
  identityError: string | null;
  peers: Peer[];
  peersError: string | null;
  session: PeerSessionView | null;
  /**
   * Each polled peer's link state (poller.ts), in `peers.json` order. Empty
   * until the endpoint has bound; kept, disconnected, after it stops.
   */
  links: readonly PeerLinkState[];
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `1 failure`, `2 failures`. */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * A connection's paths for watch.log: the selected one, direct (`ip:port`) or
 * relayed (the relay URL), with its RTT. The accepting side of a connection
 * can have open paths and none selected for its whole life; then it is
 * direct if any direct path is open, else relayed. `key` changes only when
 * that answer does (a new selected path, or direct/relayed flipping), so
 * hole punching's burst of candidate paths is not logged.
 */
export function describePaths(paths: readonly IrohPath[]): { key: string; text: string } {
  const describe = (path: IrohPath) => `${path.relay ? "relayed via" : "direct to"} ${path.remoteAddr}, rtt ${path.rttMs} ms`;
  const selected = paths.find((path) => path.selected);
  if (selected) return { key: `selected\0${selected.relay}\0${selected.remoteAddr}`, text: describe(selected) };
  const shown = paths.find((path) => !path.relay) ?? paths[0];
  if (shown === undefined) return { key: "none", text: "no open path" };
  return { key: `open\0${shown.relay}`, text: `${describe(shown)} (none selected, ${paths.length} open)` };
}

/** How long ib watch waits on quitting for a move under way (SPEC §20.4 "Moving an agent"). */
export const MOVE_SHUTDOWN_WAIT_MS = 120_000;

/**
 * What to do about a move whose outcome is open: the agent is retired
 * `where`, and may be on `machine` (or still landing there).
 */
function moveUnresolved(id: string, machine: string): string {
  return `${id} is paused here and may have landed on ${machine}: check ${machine} (ib list on ${machine}); ` +
    `if it is there, ib retire ${id} here; if not, ib resume ${id} here starts it, or move it again`;
}

/** A paused copy left on the machine the agent came from, said as a warning of a move that landed. */
function copyLeft(id: string, machine: string | null, copy: RetiredCopy): string {
  const where = machine === null ? "here" : `on ${machine}`;
  return `${id}'s paused copy ${where} was not retired: ${copy.detail}; ib retire ${id}${machine === null ? "" : ` on ${machine}`} removes it`;
}

/** `transfer` with `progress` also told of each of its progress reports. */
/** One signal per connection that aborts when it closes: carries on it share it, so none adds a wait of its own. */
const connectionSignals = new WeakMap<PairConnection, AbortSignal>();
function connectionGone(conn: PairConnection, machine: string): AbortSignal {
  let signal = connectionSignals.get(conn);
  if (!signal) {
    const controller = new AbortController();
    void conn.closed().then(() => controller.abort(new Error(`${machine} is disconnected`)), () => {});
    connectionSignals.set(conn, signal = controller.signal);
  }
  return signal;
}

/**
 * Whether `err`, or an error it was raised for (an unknown outcome after FIN
 * keeps the failure as its cause), is this watch's own endpoint or shutdown
 * stopping the work.
 */
function stoppedHere(err: unknown): boolean {
  for (let at = err, depth = 0; at instanceof Error && depth < 4; at = at.cause, depth++) {
    if (at.message === "Endpoint stopped" || at.message === "Watcher shutting down") return true;
  }
  return false;
}

function reportingTo(progress: (bytes: number) => void, transfer: OutgoingTransfer = {}): OutgoingTransfer {
  return {
    ...transfer,
    onProgress: (bytes) => {
      progress(bytes);
      transfer.onProgress?.(bytes);
    },
  };
}

/** Adapt a wrapper connection to the pair protocol's seam. */
export function toPairConnection(conn: ServiceConnection): PairConnection {
  const stream = (s: ServiceStream): PairStream => ({
    read: (limit) => s.read(limit),
    write: bytes => s.write(bytes),
    resetSending: () => s.resetSending(),
    stopReceiving: () => s.stopReceiving(),
    writeAll: (bytes) => s.writeAll(bytes),
    finish: () => s.finish(),
    cancel: () => s.cancel(),
    setPriority: (priority) => s.setPriority(priority),
    readToEnd: async (limit) => {
      try {
        return await s.readToEnd(limit);
      } catch (err) {
        if (isIrohTooLong(err)) throw new PairProtocolError(`message longer than ${limit} bytes`);
        throw err;
      }
    },
  });
  return {
    remoteId: conn.remoteId().toString(),
    openBi: async () => stream(await conn.openBi()),
    acceptBi: async () => stream(await conn.acceptBi()),
    close: (code, reason) => conn.close(code, reason),
    closed: () => conn.closed(),
    closeInfo: () => conn.closeInfo(),
  };
}

const MERGE_PUSH_RESULT_TIMEOUT_MS = 10 * 60_000;

interface PendingMergePush {
  peerId: string;
  connection: PairConnection;
  repo: string;
  id: string;
  finish(result: DashboardMergePushResult): void;
}

export class PeerService {
  private status: EndpointStatus = { kind: "idle" };
  private endpoint: ServiceEndpoint | null = null;
  /**
   * A bind, or a failed endpoint's close, that is still running (with the
   * retry it arms); no other bind starts until it settles.
   */
  private binding: Promise<void> | null = null;
  /**
   * Failures in the current run, which sets the retry's wait: counted since
   * resetRetries last ran, on a recovery (armStableTimer, once a bind has
   * stayed up PEER_RETRY_STABLE_MS) or a give-up (stopRetrying, or
   * retryLater when nothing needs the endpoint). A bind does not reset it,
   * so it stays above 0 while listening during that stability window, until
   * the stable check fires.
   */
  private failures = 0;
  /** The failure last logged at the 60 s cap; the same one again is not logged (logFailure). */
  private quietFailure: string | null = null;
  /** Cancels the pending automatic rebind; null when none is pending. */
  private cancelRetryTimer: (() => void) | null = null;
  /** Cancels the open dialog's countdown tick; null when none is armed. */
  private cancelCountdown: (() => void) | null = null;
  /** Cancels the check that a rebind has stayed up for PEER_RETRY_STABLE_MS; null when none is armed. */
  private cancelStableTimer: (() => void) | null = null;
  private lockHeld = false;
  /**
   * The pid of the other live `ib watch` that held the endpoint lock at the
   * last lock attempt; null when this process took it, or before any attempt.
   * Unlike `status`, it does not pass through `starting` while a bind (the
   * 30 s lock poll's, say) asks for the lock again.
   */
  private lockOwnerElsewhere: number | null = null;
  private lockGeneration?: string;
  private recovery?: Promise<void>;
  private recoverTransfers(): Promise<void> {
    if (!this.lockHeld || this.shuttingDown || !this.deps.recoverTransfers) return Promise.resolve();
    return this.recovery ??= this.deps.recoverTransfers().catch(err => this.deps.log(`transfer cleanup: ${errorDetail(err)}`))
      .finally(() => { this.recovery = undefined; });
  }
  private shuttingDown = false;
  private dialogOpen = false;
  private selfId: string | null = null;
  private identityError: string | null = null;
  private peers: Peer[] = [];
  private readonly pendingMergePushes = new Map<string, PendingMergePush>();
  private peersError: string | null = null;
  private active: { id: number; session: PairSession } | null = null;
  private nextSessionId = 0;
  private readonly listeners = new Set<() => void>();
  /** Polls each peer's agents while the endpoint is bound. */
  private readonly poller: PeerPoller;
  /** Transfers per peer (attachments and watch-log copies): their watch.log lines, and recent progress for the poller. */
  private readonly transfers: TransferActivity;
  private readonly outboxPolls = new Set<Promise<void>>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private outboxOwner?: AbortController;
  private outboxTimer?: ReturnType<typeof setInterval>;
  private readonly receipts = new Map<string, { row?: IncomingTransfer; controller: AbortController; done: Promise<void> }>();
  cancelReceipt(id: string) {
    const receipt = this.receipts.get(id);
    if (receipt?.row) receipt.controller.abort(new Error("Receive cancelled"));
  }

  private readonly headerReaders = new Set<import("./pairing").PairStream>();
  private readonly agentTypePublishSlot = { busy: false };
  private readonly moveBundleSlot = { busy: false };
  /** Moves under way here, in either direction: {@link drainMoves} lets them finish or undo themselves first. */
  private readonly moves = new Set<Promise<void>>();
  /** Set once quitting starts: no new move, in or out (a rollback still comes in). */
  private movesClosed = false;
  /** The one drain of moves, once quitting starts ({@link drainMoves}). */
  private draining: Promise<void> | undefined;
  /** Sent exports, each held until the machine that took it says how its import ended, or a while has passed. */
  /** The packs this ib watch's exports may have sent whole (`sentMove`), by archive key: a `move-landed` for one retires its paused copy. */
  private readonly sentMoves = new Map<string, MoveLandedRequest>();
  /** The `ib peer attach` socket, from a successful bind until closeEndpoint. */
  private terminalRelay: Promise<TerminalRelay | null> | null = null;
  private readonly paneReaders = new Set<string>();
  /** The right-pane reads running for every peer, across their connections (SPEC §20.4 "Agent right-pane reads"). */
  private readonly rightPaneReads = new RightPaneReadSlots();
  /** Cancels the late-timer's next tick (startLateTimer); null while no endpoint is bound. */
  private cancelLateTimer: (() => void) | null = null;
  /** The accept loop's promise, for tests. */
  acceptLoopDone: Promise<void> = Promise.resolve();

  private callerDenial: string | null = "checking whether remote starts are allowed";

  get remoteStartDenial(): string | null {
    return this.callerDenial;
  }

  /**
   * True when the last endpoint-lock attempt found another live `ib watch`
   * holding the lock (SPEC §20.3), so that dashboard has the peer links. It
   * stays so through a later bind's `starting`, and a lock attempt that
   * throws keeps the previous answer. The scheduler leaves remote tasks to
   * the owner while it is true (SPEC §21.2).
   */
  get endpointOwnedElsewhere(): boolean {
    return this.lockOwnerElsewhere !== null;
  }

  constructor(private readonly deps: PeerServiceDeps) {
    const decision = deps.remoteStartDenial;
    if (decision === null || typeof decision === "string") {
      this.callerDenial = decision;
    } else {
      void decision.catch(() => "Cannot verify the dashboard caller for remote starts").then(denial => {
        this.callerDenial = denial;
        this.notify();
      });
    }
    this.transfers = new TransferActivity({ now: deps.now, log: deps.log });
    this.poller = new PeerPoller({
      readPeers: async () => {
        await deps.renewLease?.();
        const epoch = this.poller.peersEpoch;
        const peers = await deps.readPeers();
        // As the poller does: a read from before the Peers tab's removal may still list the peer.
        if (epoch === this.poller.peersEpoch) this.peers = peers;
        return peers;
      },
      dial: (id) => this.dialPeer(id),
      now: deps.now,
      setTimer: deps.setTimer,
      log: deps.log,
      transferProgressing: (id) => this.transfers.recentProgress(id),
    });
    this.poller.onChange(() => {
      for (const pending of this.pendingMergePushes.values()) {
        if (this.poller.connectedConnection(pending.peerId) !== pending.connection) pending.finish({ status: "unavailable" });
      }
      this.publishRemoteAgents();
      this.notify();
    });
  }

  private publishRemoteAgents(): void {
    try {
      if (this.lockHeld && this.lockGeneration) this.deps.writeRemoteAgents?.(this.poller.states(), this.lockGeneration);
    } catch (err) {
      this.deps.log(`peering: could not write remote-agents.json: ${errorDetail(err)}`);
    }
  }

  /** Subscribe to every change of {@link view}. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  view(): PeerServiceView {
    const active = this.active;
    return {
      status: this.status,
      selfId: this.selfId,
      identityError: this.identityError,
      peers: this.peers,
      peersError: this.peersError,
      session: active === null
        ? null
        : { id: active.id, role: active.session.role, peerId: active.session.peerId, stage: active.session.stage },
      links: this.poller.states(),
      ...(this.receipts.size && { incoming: Array.from(this.receipts.values()).flatMap(entry => entry.row ? [{ ...entry.row }] : []) }),
    };
  }

  /**
   * `ib watch` boot: bind when `peers.json` lists at least one peer. With no
   * peers nothing is loaded or bound. When another live `ib watch` holds the
   * endpoint lock, the status says so and nothing binds, as for the dialog.
   * Never throws.
   */
  async bootIfPaired(): Promise<void> {
    if (this.shuttingDown) return;
    if (this.deps.recoverTransfers && !this.recoveryTimer) {
      this.recoveryTimer = setInterval(() => {
        if (this.endpoint) void this.recoverTransfers();
        else if (!this.cancelRetryTimer) void this.bootIfPaired();
      }, 30_000);
    }
    if (this.endpoint) { await this.recoverTransfers(); return; }
    if (!this.deps.recoverTransfers && (!await this.readPeersAtBoot() || !this.peers.length)) return;
    this.startBind(false, !!this.deps.recoverTransfers);
    if (this.binding !== null) await this.binding;
  }

  private async readPeersAtBoot() {
    await this.refreshPeers();
    if (this.peersError) {
      this.deps.log(`peering: not binding at boot: ${this.peersError}`);
      return false;
    }
    if (this.peers.length) this.deps.log(`peering: binding at boot for ${this.peers.length} paired peer${this.peers.length === 1 ? "" : "s"}`);
    return true;
  }

  /**
   * The Peers tab opened: accept pairing requests, and bind if not bound
   * yet. A pending retry is replaced by this bind, which starts at once.
   */
  openDialog(): void {
    this.dialogOpen = true;
    void this.refreshPeers();
    this.startBind();
    this.notify();
  }

  /**
   * Start a bind unless one runs (or a failed endpoint is still closing), the
   * endpoint is up, or `ib watch` is exiting. It cancels a pending retry,
   * which it replaces. `retry` marks the retry timer's bind, which first
   * checks that something still needs the endpoint.
   */
  private startBind(retry = false, readPeersAtBoot = false): void {
    const kind = this.status.kind;
    if (this.shuttingDown || this.binding !== null || kind === "starting" || kind === "listening") return;
    this.cancelRetry();
    this.track(this.bindOrStop(retry, readPeersAtBoot));
  }

  /** Hold `binding` until `work` settles, so no bind starts meanwhile. */
  private track(work: Promise<void>): void {
    const tracked: Promise<void> = work.finally(() => {
      if (this.binding === tracked) this.binding = null;
    });
    this.binding = tracked;
  }

  /**
   * One bind, through the lock as at boot and on dialog open, then what its
   * outcome asks for: a retry after a failure, none when another `ib watch`
   * owns the endpoint. The retry timer's bind first re-reads `peers.json`.
   */
  private async bindOrStop(retry: boolean, readPeersAtBoot: boolean): Promise<void> {
    if (retry) {
      const notNeeded = await this.whyNotNeeded();
      if (this.shuttingDown) return;
      if (notNeeded !== null) {
        this.stopRetrying(notNeeded);
        return;
      }
    }
    const outcome = await this.bind(readPeersAtBoot);
    if (outcome.kind === "failed") this.retryLater(outcome.failure);
    else if (outcome.kind === "disabled" && this.failures > 0) this.stopRetrying("another ib watch owns the endpoint");
  }

  /**
   * Why nothing needs the endpoint, or null when something does: the Peers
   * dialog is open, or `peers.json` (re-read) lists a peer. A `peers.json`
   * that cannot be read is no reason to bind, as at boot.
   */
  private async whyNotNeeded(): Promise<string | null> {
    if (this.dialogOpen) return null;
    let readError: string | null = null;
    try {
      this.peers = await this.deps.readPeers();
      this.peersError = null;
    } catch (err) {
      readError = errorDetail(err);
      this.peersError = readError;
    }
    this.notify();
    if (this.dialogOpen) return null;
    if (readError !== null) return `could not read peers.json: ${readError}`;
    return this.peers.length === 0 ? "no paired peers and the Peers tab is hidden" : null;
  }

  /**
   * After a failure (a failed bind, or a failed accept loop once its endpoint
   * is closed): count it and arm the automatic rebind, unless `ib watch` is
   * exiting or nothing needs the endpoint (no peers known, the dialog closed;
   * the retry re-reads `peers.json` before it binds). `failure` is logged
   * here, once, with what happens next.
   */
  private retryLater(failure: string): void {
    if (this.shuttingDown) {
      this.deps.log(`peering: ${failure}`);
      return;
    }
    this.failures++;
    if (!this.dialogOpen && this.peers.length === 0) {
      this.deps.log(`peering: ${failure}; not retrying: no paired peers and the Peers tab is hidden`);
      this.resetRetries();
      return;
    }
    const delay = peerRetryDelayMs(this.failures);
    const retryAt = this.deps.now() + delay;
    this.cancelRetryTimer = this.deps.setTimer(delay, () => {
      this.cancelRetryTimer = null;
      // Clears the countdown and `retryAt` even if startBind finds a bind
      // already running (that bind arms its own retry if it fails).
      this.cancelRetry();
      this.startBind(true);
    });
    this.logFailure(failure, delay);
    if (this.status.kind === "error") this.setStatus({ ...this.status, retryAt });
    this.armCountdown();
  }

  /**
   * One watch.log line per failure, with the wait before the retry. At the
   * 60 s cap a failure identical to the last one logged there is not logged
   * again, so a permanent failure does not fill watch.log; a different one
   * is, and `recovered after N failures` gives the count. While an
   * accept-loop failure repeats like that, the other lines of each rebind
   * that repeats it (bound, closing, closed) are not logged either
   * ({@link quietFailureRepeats}, {@link quietBindCycle}).
   */
  private logFailure(failure: string, delay: number): void {
    if (delay < PEER_RETRY_MAX_MS) {
      this.deps.log(`peering: ${failure}; retrying in ${delay / 1000} s`);
      return;
    }
    if (failure === this.quietFailure) return;
    this.quietFailure = failure;
    this.deps.log(`peering: ${failure}; retrying every ${PEER_RETRY_MAX_MS / 1000} s, not logging this error again until it changes`);
  }

  /** Give up retrying until the next bind: log why, and start the next run of failures at 5 s. */
  private stopRetrying(why: string): void {
    this.deps.log(`peering: not retrying the bind: ${why}`);
    this.resetRetries();
  }

  /** `failure` repeats the failure no longer logged at the 60 s cap. */
  private quietFailureRepeats(failure: string): boolean {
    return this.quietFailure !== null && failure === this.quietFailure;
  }

  /**
   * The failure repeating unlogged at the cap is an accept-loop failure, so
   * each cycle binds before it fails again: such a bind is part of the
   * repeat and is not logged. A bind after a bind-stage failure (identity,
   * lock, bind) is a change, and is logged.
   */
  private quietBindCycle(): boolean {
    return this.quietFailure !== null && this.quietFailure.startsWith(ACCEPT_LOOP_STOPPED);
  }

  /**
   * After a bind that follows failures: once that endpoint has stayed up for
   * PEER_RETRY_STABLE_MS, log the recovery and reset the backoff. Closing the
   * endpoint sooner cancels it, so that failure continues the run.
   */
  private armStableTimer(ep: ServiceEndpoint): void {
    this.cancelStable();
    this.cancelStableTimer = this.deps.setTimer(PEER_RETRY_STABLE_MS, () => {
      this.cancelStableTimer = null;
      if (this.endpoint !== ep || this.shuttingDown) return;
      this.deps.log(
        `peering: recovered after ${plural(this.failures, "failure")}: the endpoint has stayed up for ${PEER_RETRY_STABLE_MS / 1000} s`,
      );
      this.resetRetries();
    });
  }

  private cancelStable(): void {
    this.cancelStableTimer?.();
    this.cancelStableTimer = null;
  }

  /** A new run of failures starts at 5 s, and logs its first failure at the cap again. */
  private resetRetries(): void {
    this.failures = 0;
    this.quietFailure = null;
  }

  /** Cancel the pending retry (and the dialog's countdown); the error stays shown. */
  private cancelRetry(): void {
    this.cancelRetryTimer?.();
    this.cancelRetryTimer = null;
    this.cancelCountdown?.();
    this.cancelCountdown = null;
    if (this.status.kind === "error" && this.status.retryAt !== null) this.setStatus({ ...this.status, retryAt: null });
  }

  /**
   * While the dialog is open and a retry is pending, notify every second, so
   * the dialog's "retrying in N s" counts down.
   */
  private armCountdown(): void {
    if (this.cancelCountdown !== null || !this.dialogOpen || this.cancelRetryTimer === null) return;
    this.cancelCountdown = this.deps.setTimer(PEER_RETRY_COUNTDOWN_MS, () => {
      this.cancelCountdown = null;
      if (this.cancelRetryTimer === null) return;
      this.notify();
      this.armCountdown();
    });
  }

  /**
   * The Peers tab closed: stop accepting, and cancel a pairing still in
   * progress. A pending retry stays; when it fires it binds only if
   * `peers.json` lists a peer.
   */
  closeDialog(): void {
    this.dialogOpen = false;
    this.cancelCountdown?.();
    this.cancelCountdown = null;
    this.cancel();
    this.active = null;
    this.notify();
  }

  /**
   * Start pairing with the id typed into "Pair with id". Returns the error to
   * show inline, or null once the session has started.
   */
  pairWith(input: string): string | null {
    const target = parsePairTarget(input, this.selfId);
    if (!target.ok) return target.error;
    const unavailable = this.unavailable();
    if (unavailable !== null) return unavailable;
    if (this.active?.session.isPending()) return "Another pairing is in progress.";
    const session = new PairInitiator(target.id, {
      ...this.sessionDeps(),
      dial: (peerId) => this.dial(peerId),
    });
    this.install(session);
    void session.start();
    return null;
  }

  /** Why the endpoint is not bound, as the Peers tab shows it inline; null once it listens. */
  private unavailable(): string | null {
    const status = this.status;
    if (status.kind === "starting" || status.kind === "idle") return "Peering is still starting; try again in a moment.";
    if (status.kind === "disabled") return `Peering is disabled: ib watch pid ${status.ownerPid} owns the endpoint.`;
    if (status.kind === "error") return `Peering is unavailable: ${status.message}`;
    return null;
  }

  /**
   * Enter on a paired peer in the Peers tab (SPEC §20.1): close its trusted
   * connection, if any, and poll it now (PeerPoller.reconnect). Returns the
   * error to show inline, or null once asked; an error changes nothing.
   */
  reconnectPeer(peerId: string): string | null {
    if (!this.poller.isRunning) return this.unavailable() ?? "Peering is not running.";
    if (this.poller.reconnect(peerId)) return null;
    return "Not polled yet: its first poll starts within 5 s.";
  }

  /**
   * The Peers tab's remove prompt, confirmed (SPEC §20.1): remove the peer
   * from `peers.json` by its full id, never its name, which can be ambiguous;
   * re-read the list, and have the poller drop the link now rather than on
   * its next tick. Local only: the other machine keeps its own entry.
   * Returns the error to show inline, or null once removed. Never rejects.
   */
  async removePeer(peerId: string): Promise<string | null> {
    const label = this.peers.find((peer) => peer.id === peerId)?.name ?? shortPeerId(peerId);
    let error: string | null = null;
    try {
      if (!(await this.deps.removePeer(peerId)).ok) error = `${label} was already removed.`;
    } catch (err) {
      error = `Could not remove ${label}: ${errorDetail(err)}`;
    }
    await this.refreshPeers();
    if (this.peersError === null) this.poller.update(this.peers);
    return error;
  }

  async fetchPane(peerId: string, target: PeerPaneTarget, lines: number): Promise<PeerPane> {
    if (this.remoteStartDenial !== null) throw new Error(this.remoteStartDenial);
    if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
    return this.poller.fetchPane(peerId, target, lines);
  }

  /**
   * The agent's diff from its machine for `o` (`main`) or `O` (`manager`),
   * under the caller decision, the pairing and the connected link, as a
   * right-pane read (`readLink`).
   */
  async fetchAgentDiff(peerId: string, repo: string, id: string, base: AgentDiffBase): Promise<AgentDiff> {
    return requestAgentDiff(await this.readLink(peerId), repo, id, base, this.deps.setTimer);
  }

  async fetchAgentPrompt(peerId: string, repo: string, id: string): Promise<string> {
    if (this.remoteStartDenial !== null) throw new Error(this.remoteStartDenial);
    if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Machine is disconnected");
    return requestAgentPrompt(conn, repo, id, this.deps.setTimer);
  }

  // The right-pane reads (plan Phase 8, SPEC §20.4 "Agent right-pane reads").
  // Each applies the startup caller decision, checks the pairing and needs
  // the connected link, as fetchAgentPrompt does.

  /** The connected link for a dashboard read of `peerId`'s agents; throws the read's refusal. */
  private async readLink(peerId: string): Promise<PairConnection> {
    if (this.remoteStartDenial !== null) throw new Error(this.remoteStartDenial);
    if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Machine is disconnected");
    return conn;
  }

  /** The agent's DIFF pane text as its own machine shows it: `diffAgent`'s output, cleaned and capped. */
  async fetchAgentDiffText(peerId: string, repo: string, id: string): Promise<string> {
    return requestAgentDiffText(await this.readLink(peerId), repo, id, this.deps.setTimer);
  }

  /** The agent's STATUS pane text as its own machine shows it: `statusAgent`'s output, cleaned and capped. */
  async fetchAgentStatus(peerId: string, repo: string, id: string): Promise<string> {
    return requestAgentStatus(await this.readLink(peerId), repo, id, this.deps.setTimer);
  }

  /** One of the agent's logs: its size, and with `window` the window `readAgentFileWindow` reads. */
  async fetchAgentLog(peerId: string, repo: string, id: string, file: PeerLogFile, window: PeerLogWindowRequest | null): Promise<PeerLogReply> {
    return requestAgentLog(await this.readLink(peerId), repo, id, file, window, this.deps.setTimer);
  }

  /** The denials `parseDenials` finds in the agent's whole `agent.log`, capped. */
  async fetchAgentDenials(peerId: string, repo: string, id: string): Promise<PeerDenials> {
    return requestAgentDenials(await this.readLink(peerId), repo, id, this.deps.setTimer);
  }

  /**
   * The agent's info-panel process lights, Git Status and path lists as its
   * own machine computes them (`agent-probe`, plan Phase 9, SPEC §20.4 "Agent probe").
   */
  async fetchAgentProbe(peerId: string, repo: string, id: string): Promise<AgentProbe> {
    return requestAgentProbe(await this.readLink(peerId), repo, id, this.deps.setTimer);
  }

  /**
   * Copy a paired machine's watch log files over the poller's live connection
   * (SPEC §20.4 "Watch log copies"). Only the peer outbox calls it, for
   * `ib export-logs`, which the hooks keep to humans and @system; so, unlike
   * the dashboard's reads, it does not apply the startup human-caller decision.
   * From its reply header to its end it is a transfer (transfer-activity.ts),
   * so the poller keeps the link through it (SPEC "Slow links").
   */
  async fetchWatchLog(peerId: string, { signal, includeCoordinatorStatus }: { signal?: AbortSignal; includeCoordinatorStatus?: boolean } = {}): Promise<PeerWatchLog> {
    const peerName = await this.peerName(peerId);
    if (peerName === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Machine is disconnected");
    let transfer: ActiveTransfer | undefined;
    try {
      const copy = await requestWatchLog(conn, this.deps.setTimer, signal, this.deps.now, {
        includeCoordinatorStatus,
        report: {
          header: (files, bytes) => { transfer = this.transfers.begin({ peerId, peerName: peerName || null, op: "watch-log", direction: "from", files, bytes }); },
          progress: bytes => transfer?.progress(bytes),
        },
      });
      transfer?.ok();
      return copy;
    } catch (err) {
      transfer?.failed(err);
      throw err;
    }
  }

  private usageScanRunning = false;

  private async scanLocalUsage(): Promise<void> {
    if (!this.deps.scanUsage) throw new Error("Remote usage scans are unavailable");
    if (this.usageScanRunning) throw new Error("A peer-requested usage scan is already running");
    this.usageScanRunning = true;
    try {
      await this.deps.scanUsage();
    } catch {
      // The paired watch-log export can read this log too.
      this.deps.log("peer link: local usage scan failed");
      throw new Error("Usage scan failed on peer (run ib usage scan there for details)");
    } finally {
      this.usageScanRunning = false;
    }
  }

  private async scanPeerUsage(peerId: string, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient">): Promise<void> {
    if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Peer is offline (link disconnected)");
    if (conn.remoteId !== peerId) throw new Error("Usage scan peer identity mismatch");
    await requestUsageScan(conn, this.deps.setTimer, transfer);
  }

  async fetchUsageSnapshot(peerId: string, { signal, verifyClient, onProgress }: OutgoingTransfer = {}): Promise<UsageFreshness> {
    const cache = this.deps.usageCache;
    if (!cache) throw new Error("Usage snapshots are unavailable in this ib watch");
    const peerName = await this.peerName(peerId);
    if (peerName === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Peer is offline (link disconnected)");
    if (conn.remoteId !== peerId) throw new Error("Usage snapshot peer identity mismatch");
    let transfer: ActiveTransfer | undefined;
    try {
      const freshness = await cache.refresh(conn.remoteId, sink => requestUsageSnapshot(conn, sink, this.deps.setTimer, signal, {
        header: (files, bytes) => {
          transfer = this.transfers.begin({ peerId, peerName, op: "usage-snapshot", direction: "from", files, bytes });
        },
        progress: bytes => { transfer?.progress(bytes); onProgress?.(bytes); },
      }), {
        now: this.deps.now, signal, verifyClient,
        commitAllowed: async () => {
          if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
        },
      });
      transfer?.ok();
      return freshness;
    } catch (err) {
      transfer?.failed(err);
      throw err;
    }
  }

  async receiveTracked(...args: Parameters<NonNullable<import("./peer-link").PeerResponderDeps["receiveMessage"]>>) {
    const [header, peer, name, body, options] = args;
    const receive = this.deps.receiveMessage!;
    await this.trackReceipt(peer, "send", targetLabel(header.target), header.files, options ?? {}, tracked => receive(header, peer, name, body, tracked));
  }

  /**
   * An inbound receipt (a send or a framed remote start): its row while it owns a body, Esc until commit, and shutdown.
   * Once it owns a body it is also a transfer (transfer-activity.ts) until its commit, when every body has
   * arrived and verified, so its line is the link's own rate. What follows the commit (an enqueue, a
   * remote start's spawn) neither counts toward it nor fails it. A receipt that fails first ends it failed.
   */
  private async trackReceipt<O extends import("./peer-link").ReceiptOptions, T>(peer: string, op: "send" | "new-agent", target: string, files: readonly AttachmentEntry[], options: O, receive: (options: O) => Promise<T>): Promise<T> {
    if (this.shuttingDown) throw new Error("Watcher shutting down");
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const peerName = this.peers.find(p => p.id === peer)?.name ?? null;
    const row = { id, label: cleanRemoteText((peerName ?? shortPeerId(peer)) + " → " + target), bytes: 0, total: totalBytes(files) };
    const done = Promise.withResolvers<void>();
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let transfer: ActiveTransfer | undefined;
    try {
      const value = await receive({ ...options, signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal, admitted: ownsBody => {
        if (this.shuttingDown) throw new Error("Watcher shutting down");
        this.receipts.set(id, { row: ownsBody ? row : undefined, controller, done: done.promise });
        if (ownsBody) {
          transfer = this.transfers.begin({ peerId: peer, peerName, op, direction: "from", files: files.length, bytes: row.total });
          if (options.cancelStream) controller.signal.addEventListener("abort", options.cancelStream, { once: true });
          this.notify();
        }
        options.admitted?.(ownsBody);
      }, committing: () => {
        transfer?.ok();
        const receipt = this.receipts.get(id);
        if (receipt?.row) { receipt.row = undefined; this.notify(); }
        options.committing?.();
      }, onProgress: bytes => {
        row.bytes = bytes;
        transfer?.progress(bytes);
        progressTimer ??= setTimeout(() => {
          progressTimer = undefined;
          this.notify();
        }, 100);
      } });
      transfer?.ok();
      return value;
    } catch (err) {
      transfer?.failed(err);
      throw err;
    } finally {
      clearTimeout(progressTimer);
      const visible = this.receipts.get(id)?.row;
      this.receipts.delete(id);
      if (visible) this.notify();
      done.resolve();
    }
  }

  async sendRemoteMessage(peerId: string, header: SendHeader, source: "dashboard" | "handoff" = "dashboard", transfer?: OutgoingTransfer): Promise<string> {
    if (source === "dashboard") {
      if (this.remoteStartDenial !== null) throw new Error(remoteSendDenial(this.remoteStartDenial));
      if (header.from.kind !== "user") throw new Error("Dashboard sends require a user sender");
    }
    const peer = await waitForIO({ setTimer: this.deps.setTimer, signal: transfer?.signal }, () => this.peerName(peerId));
    if (peer === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Machine is disconnected");
    const files = header.files;
    const id = files.length
      ? await this.transfers.track({ peerId, peerName: peer, op: "send", direction: "to", files: files.length, bytes: totalBytes(files) },
        progress => requestSend(conn, header, this.deps.setTimer, reportingTo(progress, transfer)))
      : await requestSend(conn, header, this.deps.setTimer, transfer);
    const line = `Sent a message to ${peer}/${targetLabel(header.target)}`;
    this.deps.log(line);
    if (source === "handoff") this.deps.notice?.(line);
    return id;
  }

  async runRemoteLifecycle(peerId: string, request: RemoteLifecycleRequest, source: "dashboard" | "handoff" = "dashboard", transfer?: OutgoingTransfer): Promise<DashboardLifecycleOutcome> {
    if (source === "dashboard" && this.remoteStartDenial !== null) throw new Error(remoteLifecycleDenial(this.remoteStartDenial, request.action));
    // The handoff skips the caller decision above, so it carries only the CLI's actions (the outbox poll refuses the others first).
    if (source === "handoff" && DASHBOARD_ONLY_LIFECYCLE_ACTIONS.has(request.action)) throw new Error(dashboardOnlyRefusal(request.action));
    const name = await this.peerName(peerId);
    if (name === null) throw new Error("Machine is no longer paired");
    // A CLI handoff's errors, and the rehire suggestions it builds, are
    // agent-visible, so they use the clean name. The dashboard's notices keep
    // the stored (display) name, as its success notice does.
    const machine = source === "handoff" ? cleanPeerName({ id: peerId, name }) : name;
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    const { repo, id } = request;
    if (source !== "dashboard" || request.action !== "merge" || request.checkOnly || repo === undefined) {
      return requestLifecycle(conn, request, machine, this.deps.setTimer, transfer);
    }
    if (conn.remoteId !== peerId) throw new Error(`Cannot verify the connection to ${machine}`);

    // Separate streams can deliver the notification before the lifecycle reply.
    // Register first, then expose the result only after a successful reply opts in.
    const pushToken = crypto.randomUUID();
    const result = Promise.withResolvers<DashboardMergePushResult>();
    let cancelTimeout: (() => void) | undefined;
    const pending: PendingMergePush = {
      peerId, connection: conn, repo, id,
      finish: outcome => {
        if (this.pendingMergePushes.delete(pushToken)) {
          cancelTimeout?.();
          result.resolve(outcome);
        }
      },
    };
    this.pendingMergePushes.set(pushToken, pending);
    let pushPending: true | undefined;
    try {
      const { pushPending: follows, ...reply } = await requestLifecycle(conn, { ...request, pushToken }, machine, this.deps.setTimer, transfer);
      pushPending = follows;
      if (!pushPending) return reply;
      if (this.pendingMergePushes.has(pushToken)) {
        cancelTimeout = this.deps.setTimer(MERGE_PUSH_RESULT_TIMEOUT_MS, () => pending.finish({ status: "unavailable" }));
      }
      return { ...reply, backgroundPush: result.promise };
    } finally {
      if (!pushPending) pending.finish({ status: "unavailable" });
    }
  }

  /**
   * Paired machine `peerId`'s half of a move check, for the CLI's handoff
   * (SPEC §20.4 "Moving agents"). Its errors are agent-visible CLI output, so
   * they name the machine by its clean name.
   */
  async runMoveCheck<R extends MoveCheckRequest>(peerId: string, request: R, transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient">): Promise<MoveCheckReply<R["role"]>> {
    const name = await this.peerName(peerId);
    // An endpoint that stopped during the lookup is this machine's failure, not a lost peer.
    transfer?.signal?.throwIfAborted();
    if (name === null) throw new Error("Machine is no longer paired");
    const machine = cleanPeerName({ id: peerId, name });
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    return requestMoveCheck(conn, request, machine, this.deps.setTimer, transfer);
  }

  /**
   * Carry an agent's commits to or from paired machine `peerId`, for the CLI's
   * handoff (SPEC §20.4 "Carrying commits"): push a bundle of this machine's
   * agent, or pull one of the paired machine's agent into this machine's repo.
   */
  async carryMoveCommits(peerId: string, request: MoveCommitsRequest,
    transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<CarriedCommits> {
    const name = await this.peerName(peerId);
    transfer?.signal?.throwIfAborted();
    if (name === null) throw new Error("Machine is no longer paired");
    const machine = cleanPeerName({ id: peerId, name });
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    if (!this.deps.moveBundles) throw new Error("Move bundles are unavailable");
    // One bundle at a time in this ib watch, in or out, so two carries never
    // update the same hidden ref at once.
    const slot = this.moveBundleSlot;
    if (slot.busy) throw new Error("Another carry of commits is running in this ib watch; try again");
    slot.busy = true;
    // The work before the transfer (packing here, preparing here) ends with
    // the connection it is for, so a dropped link frees the slot at once.
    const dropped = connectionGone(conn, machine);
    const carrying = { ...transfer, signal: transfer?.signal ? AbortSignal.any([transfer.signal, dropped]) : dropped };
    try {
      const deps = await this.deps.moveBundles();
      const { direction, ...wanted } = request;
      if (direction === "pull") return await this.pullMoveCommits(peerId, name, machine, conn, wanted, deps, carrying);
      const bundle = await bundleAgentCommits(wanted, deps, carrying.signal, this.deps.setTimer);
      try {
        if (bundle.file === null || bundle.sha256 === null) return { head: bundle.head, ref: null };
        const header = { op: MOVE_BUNDLE_OP, repo: wanted.repo, id: wanted.id, shared: wanted.shared, size: bundle.size, sha256: bundle.sha256 } as const;
        return await this.transfers.track({ peerId, peerName: name, op: MOVE_BUNDLE_OP, direction: "to", files: 1, bytes: bundle.size },
          progress => requestMoveBundle(conn, header, bundle.head, bundle.dir, machine, this.deps.setTimer, reportingTo(progress, carrying)));
      } finally {
        // Not awaited: removing it must not hold the bundle slot.
        void bundle.cleanup();
      }
    } catch (err) {
      // This ib watch stopping, or its endpoint, is its own failure, not the paired machine's.
      if (this.shuttingDown || stoppedHere(err)) throw new Error(MOVE_COMMITS_INTERRUPTED, { cause: err });
      throw err;
    } finally { slot.busy = false; }
  }

  /**
   * Move an agent to or from paired machine `peerId`, for the CLI's handoff
   * (SPEC §20.4 "Moving an agent"): retire and pack this machine's agent and
   * push it there, or take the paired machine's agent and rehire it here.
   * A move that did not land rehires the agent where it was, when nothing
   * says it may have landed.
   */
  async moveAgent(peerId: string, request: MoveAgentRequest,
    transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<ImportedAgent> {
    return this.trackMove(this.runMove(peerId, request, transfer));
  }

  private async runMove(peerId: string, request: MoveAgentRequest,
    transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<ImportedAgent> {
    const name = await this.peerName(peerId);
    transfer?.signal?.throwIfAborted();
    if (name === null) throw new Error("Machine is no longer paired");
    const machine = cleanPeerName({ id: peerId, name });
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    if (!this.deps.moveAgents) throw new Error("Moving agents is unavailable");
    if (this.movesClosed) throw new Error("ib watch is quitting; the move did not start");
    const slot = this.moveBundleSlot;
    if (slot.busy) throw new Error("Another carry of commits or move is running in this ib watch; try again");
    slot.busy = true;
    const dropped = connectionGone(conn, machine);
    const moving = { ...transfer, signal: transfer?.signal ? AbortSignal.any([transfer.signal, dropped]) : dropped };
    // Asked right before the agent is stopped: the CLI and the pairing still hold.
    const allowed = async () => {
      if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
      await transfer?.verifyClient?.();
      transfer?.signal?.throwIfAborted();
    };
    // While a phase runs here, the CLI's wait starts again every 10 s.
    const onBeat = () => transfer?.onProgress?.(0);
    try {
      const deps = await this.deps.moveAgents();
      const { direction, ...wanted } = request;
      if (direction === "pull") return await this.pullMovedAgent(peerId, name, machine, conn, wanted, deps, moving, transfer);
      const exported = await exportForMove(wanted, deps, { signal: moving.signal, setTimer: this.deps.setTimer, allowed, onBeat });
      let landed: ImportedAgent;
      try {
        const header = { op: MOVE_IMPORT_OP, ...wanted, archiveKey: exported.archiveKey, size: exported.size, sha256: exported.sha256 } as const;
        landed = await this.transfers.track({ peerId, peerName: name, op: MOVE_IMPORT_OP, direction: "to", files: 1, bytes: exported.size },
          progress => requestMoveImport(conn, header, exported.dir, machine, this.deps.setTimer, reportingTo(progress, moving)));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        // The agent is paused here, whatever became of the pack: after FIN it may have landed there too.
        if (why.startsWith("outcome unknown")) throw new Error(`${why}: ${moveUnresolved(wanted.id, machine)}`, { cause: err });
        throw new Error(`${why}; ${pausedText(wanted.id, null, exported.running)}`, { cause: err });
      } finally {
        void exported.cleanup();
      }
      // Landed there: the paused copy here is retired (its archive stays here).
      const copy = await retireMovedAgent(wanted, deps, machine);
      return copy.retired ? landed : { ...landed, warnings: [...landed.warnings, copyLeft(wanted.id, null, copy)] };
    } catch (err) {
      if (this.shuttingDown || stoppedHere(err)) throw new Error(MOVE_AGENT_INTERRUPTED, { cause: err });
      throw err;
    } finally { slot.busy = false; }
  }

  /**
   * Keep `move` among the moves {@link shutdown} waits for: an import cut off
   * half way can leave a half-made agent behind.
   */
  private trackMove<T>(move: Promise<T>): Promise<T> {
    const settled = move.then(() => {}, () => {});
    this.moves.add(settled);
    void settled.then(() => this.moves.delete(settled));
    return move;
  }

  /**
   * The pull half of {@link moveAgent}: the paired machine's pack, imported
   * and rehired here. `moving` ends with the connection; once the whole pack
   * is here the import needs only `caller` (the CLI, this ib watch).
   */
  private async pullMovedAgent(peerId: string, name: string, machine: string, conn: PairConnection, wanted: MoveExportRequest,
    deps: MoveAgentDeps, moving: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">,
    caller?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<ImportedAgent> {
    await moving.verifyClient?.();
    const scratch = await prepareScratch(deps, wanted.repo, wanted.id, moving.signal, this.deps.setTimer);
    /** The archive the paired machine's export made, once its frame is read: `move-landed` names exactly it. */
    let archiveKey: string | undefined;
    /** Whether the agent was running there: paused there, or stopped as it was, when the move did not land. */
    let running = true;
    let fetched = false;
    let active: ActiveTransfer | undefined;
    // The paired machine's spaces while it packs: the CLI's wait starts again,
    // and the link counts as busy for the slow-link rules.
    const beat = () => { this.transfers.heartbeat(peerId); moving.onProgress?.(0); };
    try {
      try {
        await requestMoveExport(conn, wanted, chunk => writeWhole(scratch.handle, chunk), machine, this.deps.setTimer, {
          signal: moving.signal, verifyClient: moving.verifyClient, onBeat: beat,
          onHeader: (bytes, key, wasRunning) => {
            archiveKey = key;
            running = wasRunning;
            active = this.transfers.begin({ peerId, peerName: name, op: MOVE_EXPORT_OP, direction: "from", files: 1, bytes });
            moving.onProgress?.(0);
          },
          onProgress: bytes => { active?.progress(bytes); moving.onProgress?.(bytes); },
        });
      } finally { await scratch.handle.close(); }
      fetched = true;
      active?.ok();
      moving.onProgress?.(0);
      const moved = await importMovedAgent(scratch.file, { ...wanted, archiveKey: archiveKey! }, deps, {
        signal: caller?.signal, setTimer: this.deps.setTimer, scratchDir: scratch.dir,
        onPhase: () => moving.onProgress?.(0), onBeat: () => moving.onProgress?.(0),
        allowed: async () => {
          if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
          await caller?.verifyClient?.();
          caller?.signal?.throwIfAborted();
        },
      });
      this.deps.log(`peer link: moved ${wanted.id} here from ${singleLine(name)}, into ${wanted.repo}`);
      // Landed: the paired machine retires the paused copy it kept (its archive stays there).
      const link = this.poller.connectedConnection(peerId);
      const copy: RetiredCopy = link === null ? { retired: false, detail: `${machine} is disconnected` }
        : await requestMoveLanded(link, { repo: wanted.repo, id: wanted.id, archiveKey: archiveKey! }, machine, this.deps.setTimer)
          .catch((err: unknown) => ({ retired: false, detail: err instanceof Error ? err.message : String(err) }));
      return copy.retired ? moved : { ...moved, warnings: [...moved.warnings, copyLeft(wanted.id, machine, copy)] };
    } catch (err) {
      active?.failed(err);
      // A refusal before the pack: it says what became of the agent there (resumed, or never stopped).
      if (!fetched && err instanceof PeerErrorReply) throw err;
      const why = err instanceof Error ? err.message : String(err);
      // Nothing landed here. With the frame read, the agent is paused there;
      // without it, the export may have stopped it or not.
      if (archiveKey === undefined) {
        throw new Error(`${why}; ${wanted.id} may be paused on ${machine}: check it there (ib list on ${machine}); ` +
          `ib resume ${wanted.id} on ${machine} starts it, or move it again`, { cause: err });
      }
      throw new Error(`${why}; nothing landed here, and ${pausedText(wanted.id, machine, running)}`, { cause: err });
    } finally {
      void removeScratch(scratch.dir);
    }
  }

  /**
   * Stop taking moves, and wait up to {@link MOVE_SHUTDOWN_WAIT_MS} for those
   * under way here, in either direction, to finish: an import cut off half
   * way can leave a half-made agent behind (the machine it came from keeps
   * it paused either way).
   * Quitting ib watch calls it first (the dashboard, then {@link shutdown}),
   * with the link and every claim still up; `say` hears that it waits.
   */
  /** Whether a move of an agent is under way here, in either direction (a Ctrl+C then asks for a second one). */
  movesUnderWay(): boolean {
    return this.moves.size > 0;
  }

  drainMoves(say?: (line: string) => void): Promise<void> {
    this.movesClosed = true;
    // One drain, one deadline: a second call (shutdown after the dashboard's) waits for the same one.
    return this.draining ??= (async () => {
      if (!this.moves.size) return;
      this.deps.log(`peering: waiting up to ${MOVE_SHUTDOWN_WAIT_MS / 1000} s for a move of an agent to finish`);
      say?.(`Waiting up to ${MOVE_SHUTDOWN_WAIT_MS / 1000} s for a move of an agent to finish…`);
      let waited: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"late">(resolve => { waited = setTimeout(() => resolve("late"), MOVE_SHUTDOWN_WAIT_MS); });
      try {
        // A rollback admitted meanwhile (a move-restore) is waited for too.
        while (this.moves.size) {
          if (await Promise.race([Promise.allSettled([...this.moves]).then(() => "done" as const), deadline]) === "late") return;
        }
      } finally { clearTimeout(waited); }
    })();
  }

  /** The pull half of {@link carryMoveCommits}: the paired machine's bundle, stored here once the CLI, the claim and the pairing still hold. */
  private async pullMoveCommits(peerId: string, name: string, machine: string, conn: PairConnection, wanted: MoveBundleRequest,
    deps: MoveBundleDeps, transfer?: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">): Promise<CarriedCommits> {
    await transfer?.verifyClient?.();
    let active: ActiveTransfer | undefined;
    try {
      const carried = await pullAgentBundle(wanted.repo, wanted.id, wanted.shared, deps, sink => requestMoveBundleFetch(conn, wanted, sink, machine, this.deps.setTimer, {
        signal: transfer?.signal, verifyClient: transfer?.verifyClient,
        onHeader: bytes => {
          active = this.transfers.begin({ peerId, peerName: name, op: MOVE_BUNDLE_FETCH_OP, direction: "from", files: 1, bytes });
          transfer?.onProgress?.(0);
        },
        onProgress: bytes => { active?.progress(bytes); transfer?.onProgress?.(bytes); },
      }), {
        signal: transfer?.signal, setTimer: this.deps.setTimer,
        // Each phase (preparing here, building there, storing here) has its own
        // 45 s; the CLI's 60 s wait starts again between them.
        onPhase: () => transfer?.onProgress?.(0),
        allowed: async () => {
          if (await this.peerName(peerId) === null) throw new Error("Machine is no longer paired");
          // After the pairing lookup, so a cancel the CLI recorded meanwhile still counts.
          await transfer?.verifyClient?.();
          transfer?.signal?.throwIfAborted();
        },
      });
      active?.ok();
      return carried;
    } catch (err) {
      active?.failed(err);
      throw err;
    }
  }

  private acceptMergePush(peerId: string, { token, repo, id, ...result }: MergePushNotification): void {
    const pending = this.pendingMergePushes.get(token);
    if (pending?.peerId !== peerId || pending.repo !== repo || pending.id !== id) return;
    if (this.poller.connectedConnection(peerId) !== pending.connection) {
      pending.finish({ status: "unavailable" });
      return;
    }
    pending.finish(result);
  }

  private async notifyMergePush(peerId: string, result: MergePushNotification, signal: AbortSignal): Promise<void> {
    const { setTimer } = this.deps;
    const io = { setTimer, signal };
    const paired = async () => !this.shuttingDown && await waitForIO(io, () => this.peerName(peerId)) !== null;
    if (!await paired()) return;
    const send = (conn: PairConnection) => {
      if (conn.remoteId !== peerId) throw new Error("Cannot verify the requesting peer");
      return requestMergePush(conn, result, setTimer, signal);
    };
    const connected = this.poller.connectedConnection(peerId);
    if (connected) {
      try {
        await send(connected);
        return;
      } catch (err) {
        // The request's own link may still be live after the reverse link
        // drops. One replay on a fresh link is safe: the token is single-use.
        if (connected.closeInfo() === null || signal.aborted) throw err;
        if (!await paired()) return;
      }
    }
    signal.throwIfAborted();
    const opening = this.dialPeer(peerId);
    try {
      const conn = await waitForIO(io, () => opening);
      if (await paired()) await send(conn);
    } finally {
      // A one-shot dial can finish after its deadline. Close it either way.
      void opening.then(opened => closeQuietly(opened, PEER_CLOSE.done, "merge push notification complete"), () => {});
    }
  }

  /** Publish one snapshot of agent types and SSH files to the peers paired when the dashboard action began. */
  async publishAgentTypes(): Promise<PeerAgentTypePublishResult[]> {
    if (this.remoteStartDenial !== null) throw new Error(remotePublishAgentTypesDenial(this.remoteStartDenial));
    const readCurrentPeers = () => waitForIO({ setTimer: this.deps.setTimer }, () => this.deps.readPeers());
    const peers = await readCurrentPeers();
    if (!peers.length) return [];
    const unavailable = this.unavailable() ?? (this.poller.isRunning ? null : "Peering is not running.");
    if (unavailable !== null) return peers.map(({ name }) => ({ name, error: unavailable }));

    let request: AgentTypePublishRequest;
    let stillPaired: Set<string>;
    const publishError = (err: unknown) => cleanRemoteText(errorDetail(err)) || "Agent type publish failed";
    try {
      if (!this.deps.readAgentTypePublishSnapshot) throw new Error("Reading local agent types and SSH files is unavailable");
      request = encodeAgentTypePublish(await this.deps.readAgentTypePublishSnapshot());
      stillPaired = new Set((await readCurrentPeers()).map(peer => peer.id));
    } catch (err) {
      const error = publishError(err);
      return peers.map(({ name }) => ({ name, error }));
    }

    return Promise.all(peers.map(async ({ id, name }): Promise<PeerAgentTypePublishResult> => {
      try {
        if (!stillPaired.has(id)) throw new Error("Machine is no longer paired");
        await this.poller.publishAgentTypes(id, request, name, this.transfers);
        return { name, error: null };
      } catch (err) {
        return { name, error: publishError(err), ...(err instanceof AgentTypePublishUnconfirmed && { unknown: true }) };
      }
    }));
  }

  /**
   * The managers `r` offers a paired machine's agent, as that machine's own
   * picker computes them (`reassign-candidates`, SPEC §20.4 "Remote nickname,
   * nuke and reassign"), gated like {@link runRemoteLifecycle}'s reassign.
   */
  async fetchReassignCandidates(peerId: string, repo: string, id: string): Promise<string[]> {
    if (this.remoteStartDenial !== null) throw new Error(remoteLifecycleDenial(this.remoteStartDenial, "reassign"));
    const machine = await this.peerName(peerId);
    if (machine === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    return requestReassignCandidates(conn, repo, id, this.deps.setTimer);
  }

  /** Acknowledge a pending question on the paired machine that owns it, gated like {@link runRemoteLifecycle}. */
  async acknowledgeRemoteQuestion(peerId: string, repo: string, questionId: string): Promise<void> {
    if (this.remoteStartDenial !== null) throw new Error(remoteLifecycleDenial(this.remoteStartDenial, "acknowledge"));
    const machine = await this.peerName(peerId);
    if (machine === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    await requestAcknowledge(conn, repo, questionId, this.deps.setTimer);
  }

  /** Read or change a paired machine's agent's permissions (`b`), gated like {@link runRemoteLifecycle}. */
  async remotePermissions(peerId: string, request: RemotePermissionRequest): Promise<RemotePermissionOutcome> {
    if (this.remoteStartDenial !== null) throw new Error(remotePermissionDenial(this.remoteStartDenial));
    const machine = await this.peerName(peerId);
    if (machine === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    return requestPermissions(conn, request, machine, this.deps.setTimer);
  }

  /**
   * [Send Esc] on a paired machine's agent or coordinator (SPEC §20.4 "Remote Esc"): the
   * startup caller decision worded as for a send, since the button sits in
   * the send dialog, then the pairing and the connected link.
   */
  async sendRemoteEsc(peerId: string, target: RemoteEscRequest): Promise<void> {
    if (this.remoteStartDenial !== null) throw new Error(remoteSendDenial(this.remoteStartDenial));
    const machine = await this.peerName(peerId);
    if (machine === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    await requestAgentEsc(conn, target, this.deps.setTimer);
  }

  /** The connected link for `S` on `peerId`'s agent: the startup caller decision worded for snapshots, the pairing, the link. */
  private async snapshotLink(peerId: string): Promise<PairConnection> {
    if (this.remoteStartDenial !== null) throw new Error(remoteSnapshotDenial(this.remoteStartDenial));
    const machine = await this.peerName(peerId);
    if (machine === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error(`${machine} is disconnected`);
    return conn;
  }

  /**
   * `S` on a paired machine's agent (SPEC §20.4 "Remote snapshots"): its
   * machine saves the snapshot, wrapped at `width`, and answers with what
   * the viewer's copy needs.
   */
  async takeRemoteSnapshot(peerId: string, repo: string, id: string, width: number): Promise<RemoteSnapshotReply> {
    return requestAgentSnapshot(await this.snapshotLink(peerId), repo, id, width, this.deps.setTimer);
  }

  /** `S`'s note on snapshot `name` that {@link takeRemoteSnapshot} saved on `peerId`. */
  async saveRemoteSnapshotNote(peerId: string, repo: string, id: string, name: string, note: string): Promise<void> {
    await requestAgentSnapshotNote(await this.snapshotLink(peerId), repo, id, name, note, this.deps.setTimer);
  }

  /** With `request.files`, `transfer.filesDir` holds the staged bodies, numbered as in {@link sendRemoteMessage}. */
  async startRemoteAgent(peerId: string, request: RemoteNewAgentRequest, transfer?: OutgoingTransfer): Promise<string> {
    if (this.remoteStartDenial !== null) throw new Error(this.remoteStartDenial);
    const peer = await waitForIO({ setTimer: this.deps.setTimer, signal: transfer?.signal }, () => this.peerName(peerId));
    if (peer === null) throw new Error("Machine is no longer paired");
    const conn = this.poller.connectedConnection(peerId);
    if (!conn) throw new Error("Machine is disconnected");
    const files = request.files ?? [];
    if (!files.length) return requestNewAgent(conn, request, this.deps.setTimer, transfer);
    return this.transfers.track({ peerId, peerName: peer, op: "new-agent", direction: "to", files: files.length, bytes: totalBytes(files) },
      progress => requestNewAgent(conn, request, this.deps.setTimer, reportingTo(progress, transfer)));
  }

  /** The code typed at A's prompt. */
  submitCode(code: string): void {
    const session = this.active?.session;
    if (session instanceof PairInitiator) void session.submitCode(code);
  }

  /** The name typed at the "Name for <short id>:" prompt; null keeps the saved name. */
  submitName(name: string | null): void {
    void this.active?.session.submitName(name);
  }

  /**
   * Esc while a pairing runs: cancel it and go back to the idle view. A session
   * that can no longer be cancelled (already paired: naming, or saving after
   * pair-ok) stays.
   */
  cancel(): void {
    const active = this.active;
    if (active === null) return;
    active.session.cancel();
    if (!active.session.isPending()) {
      this.active = null;
      this.notify();
    }
  }

  /** Leave a finished session's result: back to the idle view. */
  dismiss(): void {
    if (this.active !== null && !this.active.session.isPending()) {
      this.active = null;
      this.notify();
    }
  }

  /**
   * ib watch is exiting: cancel a pending retry and any pairing, stop the
   * poller, close the endpoint, release the lock.
   */
  async shutdown(abandonMoves = false): Promise<void> {
    // First, with the link and the claims still up. With no move under way
    // nothing is awaited, so what follows starts at once, as it always did.
    // A forced quit (a second Ctrl+C) does not wait for one.
    this.movesClosed = true;
    if (abandonMoves && this.moves.size) this.deps.log("peering: quitting with a move of an agent under way, not waiting for it (forced)");
    else if (this.moves.size || this.draining) await this.drainMoves();
    this.shuttingDown = true;
    clearInterval(this.recoveryTimer);
    this.stopLateTimer();
    const receipts = [...this.receipts.values()];
    for (const receipt of receipts) receipt.controller.abort(new Error("Watcher shutting down"));
    this.cancelRetry();
    this.active?.session.cancel();
    this.active = null;
    this.outboxOwner?.abort(new Error("Watcher shutting down"));
    const drain = async () => {
      if (this.binding !== null) await this.binding;
      await Promise.all([this.closeEndpoint(), Promise.allSettled(receipts.map(entry => entry.done)), Promise.allSettled(this.outboxPolls)]);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([drain(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); })]);
    } finally { clearTimeout(timer); }
  }

  /**
   * Stop the poller, then close the bound endpoint (if any) and release the
   * lock (if held), leaving the service unbound so a later bind starts clean.
   * The endpoint did not stay up long enough to count as recovered, so the
   * stable check is cancelled. `logClosed` false leaves out "endpoint closed".
   */
  private async closeEndpoint(logClosed = true): Promise<void> {
    this.cancelStable();
    this.stopLateTimer();
    clearInterval(this.outboxTimer);
    this.outboxOwner?.abort(new Error("Endpoint stopped"));
    this.poller.stop();
    const ep = this.endpoint;
    this.endpoint = null;
    const relay = this.terminalRelay;
    this.terminalRelay = null;
    try {
      await (await relay)?.close();
    } catch (err) {
      this.deps.log(`peering: closing the terminal socket failed: ${errorDetail(err)}`);
    }
    try {
      if (ep !== null) await ep.close();
    } catch (err) {
      this.deps.log(`peering: closing the endpoint failed: ${errorDetail(err)}`);
    } finally {
      await this.recovery;
      if (this.lockHeld) {
        this.lockHeld = false;
        try {
          await this.deps.releaseLock();
        } catch (err) {
          this.deps.log(`peering: releasing the endpoint lock failed: ${errorDetail(err)}`);
        }
      }
    }
    if (ep !== null && logClosed) this.deps.log("peering: endpoint closed");
  }

  /**
   * While the endpoint is bound, a {@link LATE_TIMER_INTERVAL_MS} timer;
   * a tick that runs {@link LATE_TIMER_LOG_MS} or more after it was due is
   * one watch.log line with the measured delay. It states only that: a
   * blocked event loop, a suspended process and a system sleep all look the
   * same from here.
   */
  private startLateTimer(): void {
    this.stopLateTimer();
    const arm = () => {
      const due = this.deps.now() + LATE_TIMER_INTERVAL_MS;
      this.cancelLateTimer = this.deps.setTimer(LATE_TIMER_INTERVAL_MS, () => {
        const late = this.deps.now() - due;
        if (late >= LATE_TIMER_LOG_MS) this.deps.log(`peering: 1 s timer ran ${(late / 1000).toFixed(1)} s late`);
        arm();
      });
    };
    arm();
  }

  private stopLateTimer(): void {
    this.cancelLateTimer?.();
    this.cancelLateTimer = null;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private setStatus(status: EndpointStatus): void {
    this.status = status;
    this.notify();
  }

  private async refreshPeers(): Promise<void> {
    try {
      this.peers = await this.deps.readPeers();
      this.peersError = null;
    } catch (err) {
      this.peersError = errorDetail(err);
    }
    this.notify();
  }

  /**
   * Load the identity, take the lock, bind, and start the accept loop and the
   * poller. Every failure is shown, leaves the lock released, and is returned
   * for the caller to log once with the retry it arms (retryLater).
   */
  private async bind(readPeersAtBoot: boolean): Promise<BindOutcome> {
    this.setStatus({ kind: "starting" });
    let lock: EndpointLockResult;
    try {
      lock = this.lockHeld ? { acquired: true, generation: this.lockGeneration } : await this.deps.acquireLock();
    } catch (err) {
      const message = `could not take the endpoint lock: ${errorDetail(err)}`;
      this.setStatus({ kind: "error", message, retryAt: null });
      return { kind: "failed", failure: message };
    }
    this.lockOwnerElsewhere = lock.acquired ? null : lock.ownerPid;
    if (!lock.acquired) {
      if (readPeersAtBoot) await this.refreshPeers();
      if (this.dialogOpen || this.peers.length) {
        try { this.selfId = (await this.deps.loadIdentity()).id; this.identityError = null; }
        catch (err) { this.identityError = errorDetail(err); }
      }
      this.deps.log(`peering disabled: ib watch pid ${lock.ownerPid} owns the endpoint`);
      this.setStatus({ kind: "disabled", ownerPid: lock.ownerPid });
      return { kind: "disabled" };
    }
    this.lockHeld = true;
    this.lockGeneration = lock.generation;
    await this.recoverTransfers();
    if (this.shuttingDown) return { kind: "shutting-down" };
    const readable = !readPeersAtBoot || await this.readPeersAtBoot();
    if (!readable || !this.dialogOpen && !this.peers.length) {
      this.setStatus({ kind: "idle" });
      return { kind: "bound" };
    }
    let identity: PeerIdentity;
    try {
      identity = await this.deps.loadIdentity();
      this.selfId = identity.id;
      this.identityError = null;
    } catch (err) {
      this.lockHeld = false;
      await this.deps.releaseLock().catch(() => {});
      this.identityError = errorDetail(err);
      this.setStatus({ kind: "error", message: this.identityError, retryAt: null });
      return { kind: "failed", failure: `could not load this install's identity: ${this.identityError}` };
    }

    this.publishRemoteAgents(); // replace any snapshot left by the previous lock owner
    if (lock.takenFromPid !== undefined) {
      this.deps.log(`peering: took over the endpoint lock from pid ${lock.takenFromPid}, which is gone`);
    }

    let ep: ServiceEndpoint;
    try {
      ep = await this.deps.bindEndpoint(identity.secretKey, [PAIR_ALPN, PEER_ALPN]);
    } catch (err) {
      const message = errorDetail(err);
      await this.recovery;
      this.lockHeld = false;
      await this.deps.releaseLock().catch(() => {});
      this.setStatus({ kind: "error", message, retryAt: null });
      return { kind: "failed", failure: `could not bind the endpoint: ${message}` };
    }
    if (this.shuttingDown) {
      // shutdown() waits for this bind and then closes `this.endpoint`.
      this.endpoint = ep;
      return { kind: "shutting-down" };
    }
    this.endpoint = ep;
    if (!this.quietBindCycle()) this.deps.log(`peering: endpoint bound as ${shortPeerId(identity.id)}`);
    // After failures, the run (and its backoff) ends only once this endpoint
    // has stayed up for PEER_RETRY_STABLE_MS, which also logs the recovery.
    if (this.failures > 0) this.armStableTimer(ep);
    this.setStatus({ kind: "listening" });
    this.acceptLoopDone = this.acceptLoop(ep);
    this.poller.start();
    this.startLateTimer();
    this.terminalRelay = this.startRelay();
    const poll = this.deps.pollOutbox;
    if (poll) {
      const owner = this.outboxOwner = new AbortController();
      const dispatches = new Set<symbol>();
      const scanDispatches = new Set<symbol>();
      const ownsEndpoint = () => !owner.signal.aborted && this.endpoint === ep && !this.shuttingDown;
      const dispatch = (pending: Set<symbol>, limit: number, run: (finished: () => void) => Promise<void>) => {
        if (pending.size >= limit) return;
        const token = Symbol();
        pending.add(token);
        const dispatchFinished = () => { pending.delete(token); };
        const work = run(dispatchFinished)
          .catch(err => this.deps.log(`peer-outbox: ${errorDetail(err)}`))
          .finally(() => { dispatchFinished(); this.outboxPolls.delete(work); });
        this.outboxPolls.add(work);
      };
      this.outboxTimer = setInterval(() => {
        if (!ownsEndpoint()) return;
        dispatch(dispatches, 4, finished => poll((peer, header, transfer) => this.sendRemoteMessage(peer, header, "handoff", {
          ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
        }), this.deps.log, ownsEndpoint, finished,
          // The CLI prints the output, which already names a failed push.
          (peer, request, transfer) => this.runRemoteLifecycle(peer, request, "handoff", transfer).then(outcome => outcome.output),
          (peer, { signal, includeCoordinatorStatus }) => this.fetchWatchLog(peer, {
            signal: AbortSignal.any([owner.signal, signal]), includeCoordinatorStatus,
          }).then(encodeWatchLogOutput),
          (peer, transfer) => this.fetchUsageSnapshot(peer, {
            ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
          }).then(freshness => JSON.stringify(freshness)),
          (peer, request, transfer) => this.runMoveCheck(peer, request, {
            ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
          }).then(reply => JSON.stringify(reply)),
          (peer, request, transfer) => this.carryMoveCommits(peer, request, {
            ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
          }).then(carried => JSON.stringify(carried)),
          undefined,
          (peer, request, transfer) => this.moveAgent(peer, request, {
            ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
          }).then(moved => JSON.stringify(moved))));
        const scanPoll = poll.pollUsageScans;
        if (scanPoll) dispatch(scanDispatches, 1, finished => scanPoll(
          (peer, transfer) => this.scanPeerUsage(peer, {
            ...transfer, signal: transfer.signal ? AbortSignal.any([owner.signal, transfer.signal]) : owner.signal,
          }), this.deps.log, ownsEndpoint, finished));
      }, 250);
    }
    return { kind: "bound" };
  }

  private async acceptLoop(ep: ServiceEndpoint): Promise<void> {
    for (;;) {
      let incoming: ServiceIncoming | null;
      try {
        incoming = await ep.acceptNext();
      } catch (err) {
        if (this.endpoint !== ep) return;
        // Without its accept loop the endpoint is useless: close it and give
        // the lock back, then arm the retry, so the rebind starts afresh
        // instead of binding a second endpoint with the same key next to
        // this one. `binding` keeps a dialog open from starting that bind
        // before the close has finished. The failure is logged now (a close
        // that hangs would otherwise hide it) and again with the retry; an
        // accept loop can fail at most once per successful bind.
        // A repeat of the failure that is no longer logged is not logged here
        // either.
        const message = `${ACCEPT_LOOP_STOPPED}${errorDetail(err)}`;
        const quiet = this.quietFailureRepeats(message);
        if (!quiet) this.deps.log(`peering: ${message}; closing the endpoint`);
        this.cancel();
        this.setStatus({ kind: "error", message, retryAt: null });
        this.track(this.closeEndpoint(!quiet).then(() => this.retryLater(message)));
        return;
      }
      if (incoming === null) return; // the endpoint closed
      void this.handleIncoming(incoming);
    }
  }

  /** One incoming connection. Every error stays here, so the accept loop goes on. */
  private async handleIncoming(incoming: ServiceIncoming): Promise<void> {
    let conn: ServiceConnection;
    try {
      conn = await incoming.accept();
    } catch (err) {
      this.deps.log(`peering: incoming connection failed: ${errorDetail(err)}`);
      return;
    }
    try {
      const alpn = conn.alpn();
      if (alpn === PAIR_ALPN) {
        await respondToPairing(toPairConnection(conn), {
          ...this.sessionDeps(),
          admit: (session) => this.admit(session),
          generateCode: this.deps.generateCode,
          now: this.deps.now,
        });
        return;
      }
      if (alpn === PEER_ALPN) {
        const remoteSpawn = this.deps.remoteSpawn;
        await serveTrustedConnection(toPairConnection(conn), {
          setTimer: this.deps.setTimer,
          now: this.deps.now,
          peerName: (id) => this.peerName(id),
          replaceAgentTypePublishSnapshot: this.deps.replaceAgentTypePublishSnapshot,
          agentTypePublishSlot: this.agentTypePublishSlot,
          moveBundleSlot: this.moveBundleSlot,
          lifecycle: this.deps.remoteLifecycle && ((request, readPeerName) =>
            acceptRemoteLifecycle(request, readPeerName, this.deps.remoteLifecycle!, this.deps.log)),
          moveCheck: this.deps.moveCheck && (async (request, signal) => acceptMoveCheck(request, await this.deps.moveCheck!(), signal)),
          receiveMoveBundle: this.deps.moveBundles && (async (header, body, options, stillPaired, received, phaseDone) =>
            receiveMoveBundle(header, body, options, stillPaired, await this.deps.moveBundles!(), received, phaseDone)),
          bundleAgentCommits: this.deps.moveBundles && (async (request, signal) =>
            bundleAgentCommits(request, await this.deps.moveBundles!(), signal, this.deps.setTimer)),
          receiveMoveImport: this.deps.moveAgents && (async (header, body, options, stillPaired, received, phaseDone, beat) =>
            receiveMoveImport(header, body, options, stillPaired, await this.deps.moveAgents!(), received, phaseDone, beat)),
          exportForMove: this.deps.moveAgents && (async (request, options) => exportForMove(request, await this.deps.moveAgents!(), options)),
          sentMove: sent => { this.sentMoves.set(sent.archiveKey, sent); },
          landedMove: this.deps.moveAgents && (async (landed, machine) => {
            const sent = this.sentMoves.get(landed.archiveKey);
            // Only a pack this ib watch sent, for that agent: never another copy of it.
            if (!sent || sent.repo !== landed.repo || sent.id !== landed.id) {
              return { retired: false, detail: `this machine's ib watch did not send archive ${landed.archiveKey} (restarted since?)` };
            }
            this.sentMoves.delete(landed.archiveKey);
            const copy = await retireMovedAgent(landed, await this.deps.moveAgents!(), machine);
            this.deps.log(copy.retired ? `peer link: retired ${landed.id} here: it landed on the paired machine (archive ${landed.archiveKey})`
              : `peer link: ${landed.id} landed on the paired machine; its paused copy here was not retired: ${singleLine(copy.detail)}`);
            return copy;
          }),
          // Each served move, held until its reply is written; none once quitting starts.
          holdMove: () => {
            if (this.movesClosed) return null;
            const held = Promise.withResolvers<void>();
            void this.trackMove(held.promise);
            return () => held.resolve();
          },
          notifyMergePush: (peerId, result, signal) => this.notifyMergePush(peerId, result, signal),
          receiveMergePush: (peerId, result) => this.acceptMergePush(peerId, result),
          acknowledgeQuestion: this.deps.remoteQuestions && ((repo, id, readPeerName) =>
            acceptRemoteAcknowledge(repo, id, readPeerName, this.deps.remoteQuestions!, this.deps.log)),
          permissions: this.deps.remotePermissions && ((request, readPeerName) =>
            acceptRemotePermission(request, readPeerName, this.deps.remotePermissions!, this.deps.log)),
          sendAgentEsc: this.deps.remoteEsc && ((request, readPeerName) =>
            acceptRemoteEsc(request, readPeerName, this.deps.remoteEsc!, this.deps.log)),
          startAgent: remoteSpawn && ((request, readPeerName) =>
            acceptRemoteAgent(request, readPeerName, remoteSpawn, this.deps.log)),
          startAgentWithFiles: remoteSpawn && ((header, peer, readPeerName, body, options) =>
            this.trackReceipt(peer, "new-agent", `new agent in ${header.repo}`, header.files, options, tracked =>
              acceptRemoteAgentWithFiles(header, peer, readPeerName, body, { ...options, ...tracked }, remoteSpawn, this.deps.log))),
          receiveMessage: this.deps.receiveMessage && ((...args) => this.receiveTracked(...args)),
          snapshot: this.deps.snapshot,
          captureCoordinator: this.deps.captureCoordinator,
          captureAgent: this.deps.captureAgent,
          captureDiff: this.deps.captureDiff,
          readPrompt: this.deps.readPrompt,
          readDiffText: this.deps.readDiffText,
          readStatus: this.deps.readStatus,
          readLog: this.deps.readLog,
          readDenials: this.deps.readDenials,
          readProbe: this.deps.readProbe,
          reassignCandidates: this.deps.reassignCandidates,
          takeSnapshot: this.deps.takeSnapshot,
          saveSnapshotNote: this.deps.saveSnapshotNote,
          readWatchLog: this.deps.readWatchLog,
          publishedUsagePath: this.deps.publishedUsagePath,
          scanUsage: () => this.scanLocalUsage(),
          transfers: this.transfers,
          terminal: this.deps.terminal,
          paneReaders: this.paneReaders, headerReaders: this.headerReaders, rightPaneReads: this.rightPaneReads,
          // Only a connection that passed the allowlist gets a path line and a path watch.
          trusted: () => this.logPath(conn, conn.remoteId().toString(), "accepted"),
          log: this.deps.log,
        });
        return;
      }
      this.deps.log(`peering: closed a connection on unknown ALPN ${JSON.stringify(alpn)}`);
      conn.close(PAIR_CLOSE.error, "unknown alpn");
    } catch (err) {
      this.deps.log(`peering: incoming connection failed: ${errorDetail(err)}`);
    }
  }

  /** The trusted ALPN's allowlist: `peers.json`, re-read on every call. A failed read refuses. */
  private async peerName(id: string): Promise<string | null> {
    try {
      return (await this.deps.readPeers()).find((peer) => peer.id === id)?.name ?? null;
    } catch (err) {
      this.deps.log(`peer link: could not read peers.json, so refusing: ${errorDetail(err)}`);
      return null;
    }
  }

  /** Listen for `ib peer attach` while this endpoint is up. A failure only costs the socket. */
  private async startRelay(): Promise<TerminalRelay | null> {
    const path = this.deps.terminalSocketPath;
    if (!path) return null;
    try {
      return await startTerminalRelay(path, {
        denial: () => this.remoteStartDenial === null ? null : remoteTerminalDenial(this.remoteStartDenial),
        resolvePeer: (target) => this.resolveTerminalPeer(target),
        connection: (id) => this.poller.connectedConnection(id),
        log: this.deps.log,
      });
    } catch (err) {
      this.deps.log(`peering: no terminal socket at ${path}: ${errorDetail(err)}`);
      return null;
    }
  }

  /** The peer `ib peer attach` names: its full id, or its name, compared in clean form (cleanPeerName). */
  private async resolveTerminalPeer(target: string): Promise<Peer> {
    const peers = await this.deps.readPeers();
    const id = normalizePeerId(target);
    const byId = id === null ? undefined : peers.find((peer) => peer.id === id);
    if (byId) return byId;
    const named = peers.filter((peer) => cleanPeerName(peer) === cleanMachineName(target));
    if (named.length === 1) return named[0]!;
    if (named.length > 1) throw new Error(`${named.length} peers are named ${JSON.stringify(target)}; use the full id`);
    throw new Error(`no paired peer has the name or id ${JSON.stringify(target)}`);
  }

  /** The poller's dial: the trusted ALPN, on the bound endpoint. */
  private async dialPeer(id: string): Promise<PairConnection> {
    const ep = this.endpoint;
    if (ep === null) throw new Error("the endpoint is closed");
    const conn = await ep.connect(id, PEER_ALPN);
    this.logPath(conn, id, "dialed");
    return toPairConnection(conn);
  }

  /**
   * A trusted connection's network path in watch.log (SPEC §20.4 "Slow
   * links"): one line when it opens, direct or relayed with the remote address
   * and RTT, and one per later change of the selected path (a relay to direct
   * upgrade, say). Changes are checked on the addon's path events, nothing
   * polls, and a line is written only when the selected path differs from the
   * last one logged.
   */
  private logPath(conn: ServiceConnection, peerId: string, how: "dialed" | "accepted"): void {
    const name = this.peers.find((peer) => peer.id === peerId)?.name;
    const prefix = `peer link: ${how} ${name === undefined ? "" : `${cleanRemoteText(name)} `}(${shortPeerId(peerId)})`;
    let shown: string | null = null;
    const log = (change: string) => {
      let path: { key: string; text: string };
      try {
        path = describePaths(conn.paths());
      } catch (err) {
        const text = `path unknown: ${errorDetail(err)}`;
        path = { key: text, text };
      }
      if (path.key === shown) return;
      shown = path.key;
      this.deps.log(`${prefix}: ${change}${path.text}`);
    };
    log("");
    try {
      const stop = conn.watchPaths(() => log("path changed: "));
      void conn.closed().then(stop, stop);
    } catch (err) {
      this.deps.log(`${prefix}: cannot watch for path changes: ${errorDetail(err)}`);
    }
  }

  /** B's admission rule: only while the dialog is open and no other pairing is pending. */
  private admit(session: PairResponder): PairRefusal | null {
    if (!this.dialogOpen || this.shuttingDown) return "not-accepting";
    if (this.active?.session.isPending()) return "busy";
    this.install(session);
    return null;
  }

  private install(session: PairSession): void {
    this.active = { id: ++this.nextSessionId, session };
    this.notify();
  }

  private async dial(peerId: string): Promise<PairConnection> {
    const ep = this.endpoint;
    if (ep === null) throw new Error("the endpoint is closed");
    return toPairConnection(await ep.connect(peerId, PAIR_ALPN));
  }

  private sessionDeps(): PairSessionDeps {
    return {
      readPeers: this.deps.readPeers,
      addPeer: async (peer) => {
        const stored = await this.deps.addPeer(peer);
        void this.refreshPeers();
        return stored;
      },
      log: this.deps.log,
      onChange: () => this.notify(),
      setTimer: this.deps.setTimer,
    };
  }
}
