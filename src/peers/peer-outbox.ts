import { parseHandoffLifecycleRequest, lifecycleTimeout, lifecyclePast, type HandoffLifecycleAction, type RemoteLifecycleRequest } from "./remote-lifecycle";
import { MOVE_CHECK_INTERRUPTED, MOVE_CHECK_NOT_RUNNING, MOVE_CHECK_TIMEOUT_MS, MOVE_AGENT_INTERRUPTED, MOVE_COMMITS_INTERRUPTED, parseMoveCheckRequest, type MoveCheckRequest } from "./move-check";
import { parseMoveCommitsRequest, type MoveCommitsRequest } from "./move-bundle";
import { parseMoveAgentRequest, type MoveAgentRequest } from "./move-agent";
import { incomingCommitsRef } from "./move-commits";
import { requestLookup } from "../request-lookup";
import { isPidAliveCtx } from "../agents";
import { transferOwnerState, type TransferOwner, finishRecovery, inspectTransferDirectory, reclaimTransfer, safeTransferParent, sweepEntries, sweepTransferDirectory, transferDirectoryBatch, writeTransferOwner, stagingOwnerStart } from "./transfer-owner";
import { cancellationPoll, cancellationMarkerExists, trackSendCleanup, warnSendCleanup } from "../send-cleanup";
import type { StageRemoteFiles } from "./remote-attachments";
import { interruptedSend, withdrawPublishedRequest } from "../spawn-broker";
import type { VerifiedSendCaller } from "./send-caller";
export { remoteCliCaller } from "./send-caller";
import { InjectionContext } from "../types";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { IDLE_TIMEOUT_MS, MAX_HEADER_BYTES } from "./transfer-limits";
import { access, mkdir, open, opendir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { IbCommandResult } from "../ib-commands";
import { readMachineName } from "../machine-name";
import { registeredQueueRepo } from "../outbox";
import { isSandboxedProcess } from "../sandbox-detect";
import type { RepoEntry } from "../registry";
import { peerOutboxDir } from "../runtime-names";
import { hasLivePeerWatcher } from "./endpoint-lock";
import { SEND_UNKNOWN, type OutgoingTransfer } from "./peer-link";
import { targetLabel } from "./receive-message";
import { encodeSendHeader, parseSendHeader, type SendHeader, type SendTarget } from "./send-frame";

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";
const detail = (err: unknown) => err instanceof Error ? err.message : String(err);
const fail = (stderr: string): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr });
const requestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const usageScanOutboxDir = () => join(peerOutboxDir(), "usage-scan");

function parseClaim(name: string) {
  const match = /^([a-f0-9-]+)@([1-9]\d*)-([1-9]\d*)$/i.exec(name);
  if (!match || !requestId.test(match[1]!)) return;
  const pid = Number(match[2]), start = Number(match[3]);
  if (Number.isSafeInteger(pid) && Number.isSafeInteger(start)) return { id: match[1]!, owner: { pid, start } };
}

async function findClaim(base: string, id: string) {
  try {
    const parent = join(base, ".claimed");
    for await (const entry of await opendir(parent)) {
      if (entry.isDirectory() && entry.name.startsWith(id + "@") && parseClaim(entry.name)) return join(parent, entry.name);
    }
  } catch (err) { if (!missing(err)) throw err; }
}

export async function qualifiedAgentSender(id: string, repoPath: string, repos: RepoEntry[]): Promise<SendHeader["from"]> {
  const repo = await registeredQueueRepo(repoPath, repos);
  if (!repo) throw new Error("Remote sends require the requester's repo to be registered");
  return { kind: "agent", id: `${await readMachineName()}/${repo}/${id}` };
}

type RemoteSender =
  | { kind: "direct"; from: SendHeader["from"] }
  | { kind: "worktree"; id: string; repoPath: string; agentDir: string };

export async function cliRemoteSender(repos: RepoEntry[], identity: VerifiedSendCaller, explicit?: string): Promise<RemoteSender> {
  let id = "";
  let sender: RemoteSender;
  if (identity.kind === "agent") {
    const { meta, repoPath, agentDir } = identity.caller;
    id = String(meta.id);
    if (meta.worktree === true) {
      sender = { kind: "worktree", id, repoPath, agentDir };
    } else {
      if (isSandboxedProcess()) throw new Error("remote sends from a sandboxed repo coordinator are not supported yet");
      sender = { kind: "direct", from: await qualifiedAgentSender(id, repoPath, repos) };
    }
  } else {
    id = identity.kind === "system" ? "@system" : "";
    sender = { kind: "direct", from: { kind: identity.kind } };
  }
  if (explicit !== undefined && explicit !== id) throw new Error("Remote --from must match the detected sender");
  return sender;
}

async function writeJson(dir: string, name: string, data: unknown) {
  const temp = join(dir, `${name}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(temp, join(dir, name));
  } finally { await rm(temp, { force: true }); }
}

export function textHeader(target: SendTarget, message: string, from: SendHeader["from"]): SendHeader {
  return { op: "send", id: randomUUID(), target, message, from, files: [] };
}

/** A claimed request might already have reached the other machine. Never re-submit it. */
export async function handoffRemoteMessage(peer: string, header: SendHeader, signal?: AbortSignal, stage?: StageRemoteFiles, onProgress?: () => void, beforePublish?: () => Promise<void>, origin?: TransferOwner): Promise<IbCommandResult> {
  return handoffPeerRequest({
    id: header.id, signal, onProgress, beforePublish,
    success: () => ({ stdout: `Sent to ${targetLabel(header.target)}`, stderr: "" }),
    validate: () => encodeSendHeader(parseSendHeader(header)),
    prepare: async staging => {
      if (stage) {
        header = { ...header, files: await stage(join(staging, "files")) };
        encodeSendHeader(parseSendHeader(header));
      }
      return { peer, header, origin };
    },
  });
}

export function handoffRemoteLifecycle(peer: string, machine: string, lifecycle: RemoteLifecycleRequest & { action: HandoffLifecycleAction }, signal: AbortSignal): Promise<IbCommandResult> {
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => lifecycle.keep
      ? { stdout: output, stderr: "" }
      : { stdout: `${machine} ${lifecyclePast[lifecycle.action]} ${lifecycle.id}`, stderr: output },
    overall: {
      machine, timeout: lifecycleTimeout(lifecycle.action), unknown: `outcome unknown — check ${machine}`,
      notRunning: "Remote lifecycle commands need ib watch running on this machine",
    },
    prepare: async () => ({ peer, lifecycle }),
  });
}

/** The claim window and the wire deadline, so ib watch's own timeout reaches the CLI first. */
export const MOVE_CHECK_HANDOFF_TIMEOUT_MS = MOVE_CHECK_TIMEOUT_MS + 15_000;

/**
 * Ask the endpoint-owning `ib watch` for paired machine `peer`'s half of a
 * move check (SPEC §20.4 "Moving agents"). On success the result's stdout is
 * the reply as JSON, which the CLI parses again (`parseMoveCheckReply`).
 */
export function handoffMoveCheck(peer: string, machine: string, request: MoveCheckRequest, signal: AbortSignal): Promise<IbCommandResult> {
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => ({ stdout: output, stderr: "" }),
    overall: {
      machine, timeout: MOVE_CHECK_HANDOFF_TIMEOUT_MS, unknown: `no move check result from ${machine}`,
      unclaimed: "ib watch did not take the request within 10 s", notRunning: MOVE_CHECK_NOT_RUNNING,
    },
    prepare: async () => ({ peer, moveCheck: request }),
  });
}

/**
 * Ask the endpoint-owning `ib watch` to carry an agent's commits to or from
 * paired machine `peer` (SPEC §20.4 "Carrying commits"). The wait is renewed
 * by the transfer's progress, as a usage snapshot's is. On success the result's
 * stdout is the carried commits as JSON (`parseCarriedCommits`). A carry that
 * ends without a result names the machine that may have the commits anyway:
 * `machine` for a push, this machine for a pull.
 */
export function handoffMoveCommits(peer: string, machine: string, request: MoveCommitsRequest, signal: AbortSignal): Promise<IbCommandResult> {
  const receiver = request.direction === "push" ? machine : "this machine";
  const where = `${incomingCommitsRef(request.id)} on ${receiver}`;
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => ({ stdout: output, stderr: "" }),
    overall: {
      machine: where, timeout: IDLE_TIMEOUT_MS, idle: true, unknown: `outcome unknown — check ${where}`,
      timedOut: `the commit transfer made no progress for ${IDLE_TIMEOUT_MS / 1000} s; ${receiver} may already have the commits (check ${incomingCommitsRef(request.id)})`,
      unclaimed: "ib watch did not take the request within 10 s",
      notRunning: MOVE_CHECK_NOT_RUNNING,
    },
    prepare: async () => ({ peer, moveCommits: request }),
    keepResultOnCancel: true,
    claimOwnerGone: MOVE_COMMITS_INTERRUPTED,
  });
}

/**
 * Ask the endpoint-owning `ib watch` to move an agent to or from paired
 * machine `peer` (SPEC §20.4 "Moving agents"). The wait is renewed by the
 * transfer's progress and by each phase of the move. On success the result's
 * stdout is what the move reports, as JSON (`parseImportedAgent`).
 */
export function handoffMoveAgent(peer: string, machine: string, request: MoveAgentRequest, signal: AbortSignal): Promise<IbCommandResult> {
  const where = request.direction === "push" ? `${machine} and this machine` : `this machine and ${machine}`;
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => ({ stdout: output, stderr: "" }),
    overall: {
      machine: where, timeout: IDLE_TIMEOUT_MS, idle: true, unknown: `outcome unknown — check ${where} for ${request.id}`,
      timedOut: `the move made no progress for ${IDLE_TIMEOUT_MS / 1000} s; check ${where} for ${request.id}`,
      unclaimed: "ib watch did not take the request within 10 s",
      notRunning: MOVE_CHECK_NOT_RUNNING,
    },
    prepare: async () => ({ peer, moveAgent: request }),
    keepResultOnCancel: true,
    claimOwnerGone: MOVE_AGENT_INTERRUPTED,
  });
}

/** Long enough for about 3 MB over a slow relay (tens of KB/s). */
export const WATCH_LOG_TIMEOUT_MS = 120_000;
/** How long a published request waits for `ib watch` to claim it (M2). */
export const PEER_CLAIM_WINDOW_MS = 10_000;
export const peerClaimWindowCtx = new InjectionContext<number>(PEER_CLAIM_WINDOW_MS);
export const WATCH_NOT_RUNNING = "no ib watch holds this machine's peer endpoint";

/**
 * Ask the endpoint-owning `ib watch` for a paired machine's watch log files
 * (SPEC §20.4 "Watch log copies"). On success the result's stdout is
 * `encodeWatchLogOutput`'s JSON (watch-log-files.ts).
 */
export function handoffWatchLog(peer: string, machine: string, signal: AbortSignal): Promise<IbCommandResult> {
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => ({ stdout: output, stderr: "" }),
    overall: {
      machine, timeout: WATCH_LOG_TIMEOUT_MS, unknown: "no result from ib watch",
      timedOut: `no result from ib watch within ${WATCH_LOG_TIMEOUT_MS / 1000} s`,
      unclaimed: "ib watch did not take the request within 10 s", notRunning: WATCH_NOT_RUNNING,
    },
    prepare: async () => ({ peer, watchLog: true, includeCoordinatorStatus: true }),
  });
}

export function handoffUsageSnapshot(peer: string, machine: string, signal: AbortSignal): Promise<IbCommandResult> {
  return handoffPeerRequest({
    signal, id: randomUUID(),
    success: output => ({ stdout: output, stderr: "" }),
    overall: {
      machine, timeout: IDLE_TIMEOUT_MS, idle: true, unknown: "no result from ib watch",
      timedOut: "usage snapshot transfer made no progress", unclaimed: "ib watch did not take the request within 10 s",
      notRunning: WATCH_NOT_RUNNING,
    },
    prepare: async () => ({ peer, usageSnapshot: true }),
  });
}

export function handoffUsageScan(peer: string, machine: string): Promise<IbCommandResult> {
  return handoffPeerRequest({
    id: randomUUID(),
    baseDir: usageScanOutboxDir,
    success: () => ({ stdout: "", stderr: "" }),
    overall: {
      machine, timeout: IDLE_TIMEOUT_MS, idle: true, unknown: "Usage scan outcome unknown (no result from ib watch)",
      unclaimed: "ib watch did not take the usage scan request within 10 s", notRunning: WATCH_NOT_RUNNING,
    },
    prepare: async () => ({ peer, usageScan: true }),
  });
}

/**
 * A request with one deadline from its publication and no progress record
 * (lifecycle commands, watch log copies), and what the CLI reports when it
 * ends without a result: `timedOut` once claimed, `unclaimed` when ib watch
 * never took it, `unknown` otherwise (each defaults to `unknown`).
 */
interface OverallDeadline { machine: string; timeout: number; idle?: boolean; unknown: string; timedOut?: string; unclaimed?: string; notRunning: string }

async function handoffPeerRequest(options: {
  id: string; success(output: string): Pick<IbCommandResult, "stdout" | "stderr">; validate?(): void; prepare(staging: string): Promise<object>;
  signal?: AbortSignal; onProgress?: () => void; beforePublish?: () => Promise<void>;
  /**
   * A result that came back is the outcome even when Ctrl-C comes with it: a
   * claimed request read one last time on cancel, and an outcome kept, not
   * replaced by "outcome unknown" (a carry of commits, which writes).
   */
  keepResultOnCancel?: boolean;
  /**
   * What to report, at once, when the ib watch that claimed the request is
   * gone (its pid, recorded in the claim's name, is not alive) and no result
   * was left: rather than waiting out the deadline for a timeout.
   */
  claimOwnerGone?: string;
  overall?: OverallDeadline;
  baseDir?: () => string;
}): Promise<IbCommandResult> {
  const { id, success, signal, onProgress, beforePublish, overall, keepResultOnCancel, claimOwnerGone } = options;
  const unknown = overall ? overall.unknown : SEND_UNKNOWN;
  let published = false;
  try {
    if (signal?.aborted) return interruptedSend("unpublished");
    options.validate?.();
    const live = await hasLivePeerWatcher();
    if (signal?.aborted) return interruptedSend("unpublished");
    if (!live) return fail(overall ? overall.notRunning : "remote sends need ib watch running on this machine");
    const base = (options.baseDir ?? peerOutboxDir)();
    const dir = join(base, id);
    const staging = join(base, ".staging", id + "." + process.pid);
    let claimed: string | undefined;
    await mkdir(join(base, ".staging"), { mode: 0o700, recursive: true });
    await mkdir(staging, { mode: 0o700 });
    try {
      // Worktree CLI requests arrive here through their unsandboxed watchdog.
      const start = stagingOwnerStart(process.pid);
      if (start === null) throw new Error("Cannot verify the peer-outbox owner");
      await writeTransferOwner(staging, { pid: process.pid, start });
      await writeJson(staging, "request.json", await options.prepare(staging));
      await beforePublish?.();
      signal?.throwIfAborted();
      await rename(staging, dir);
      published = true;
    } catch (err) {
      await rm(staging, { recursive: true, force: true });
      if (signal?.aborted) return interruptedSend("unpublished");
      throw err;
    }
    const publishedAt = performance.now();
    let deadline = publishedAt + peerClaimWindowCtx.fn; // M2 claim window. Transfer progress uses the wire idle interval.
    let claimedSeen = false;
    let lastSequence = 0;
    let warnedProgress = false;
    let progressRead: Promise<void> | undefined;
    let polling = true;

    let resultDiagnostic: string | undefined;
    const readResult = requestLookup(async (): Promise<IbCommandResult | undefined> => {
      if (!claimed) {
        try { await access(dir); return; } catch (err) { if (!missing(err)) throw err; }
        claimed = await findClaim(base, id);
      }
      if (!claimed) return;
      try {
        const result = JSON.parse(await readFile(join(claimed, "result.json"), "utf8"));
        return result.ok === true && result.id === id
          ? { ok: true, exitCode: 0, ...success(result.output ?? "") }
          : fail(result.error ?? unknown);
      } catch (err) {
        if (!missing(err)) resultDiagnostic = detail(err);
      }
    }, err => { resultDiagnostic = detail(err); });
    function consume(result: IbCommandResult) {
      polling = false;
      trackSendCleanup(rm(claimed!, { recursive: true, force: true }), "Peer send result cleanup failed");
      return result;
    }
    async function readProgress() {
      if (!claimed || (overall && !overall.idle)) return;
      try {
        const { sequence } = JSON.parse(await readFile(join(claimed, "progress"), "utf8"));
        if (polling && Number.isSafeInteger(sequence) && sequence > lastSequence) {
          onProgress?.();
          lastSequence = sequence;
          deadline = performance.now() + IDLE_TIMEOUT_MS;
        }
      } catch (err) {
        if (!missing(err) && !warnedProgress) {
          warnSendCleanup(`Remote send progress read failed: ${detail(err)}`);
          warnedProgress = true;
        }
      }
    }
    while (!signal?.aborted) {
      const result = await readResult.poll(deadline - performance.now(), signal);
      if (result && (!signal?.aborted || keepResultOnCancel)) return consume(result);
      if (signal?.aborted) break;
      if (!claimedSeen && claimed) {
        claimedSeen = true;
        deadline = overall && !overall.idle ? publishedAt + overall.timeout : performance.now() + IDLE_TIMEOUT_MS;
      }
      progressRead ??= readProgress().finally(() => { progressRead = undefined; });
      if (claimOwnerGone && claimed) {
        const owner = parseClaim(basename(claimed))?.owner;
        if (owner && !isPidAliveCtx.fn(owner.pid)) {
          const last = await readResult.final(150, signal);
          if (last && !signal?.aborted) return consume(last);
          polling = false;
          return fail(claimOwnerGone);
        }
      }
      if (performance.now() >= deadline) break;
      await Bun.sleep(50);
    }
    polling = false;
    const withdrawn = await withdrawPublishedRequest(dir, staging);
    if (!withdrawn) {
      // Reuse an outstanding lookup through the final check. A hung lookup
      // cannot hold Ctrl-C or extend an ordinary timeout indefinitely.
      if (!claimed || !signal?.aborted || keepResultOnCancel) {
        const result = await readResult.final(150, signal?.aborted ? undefined : signal);
        if (result && (!signal?.aborted || keepResultOnCancel)) return consume(result);
      }
      if (claimed) await writeFile(join(claimed, signal?.aborted ? "cancel" : "timeout"), "", { mode: 0o600 })
        .catch(err => { if (!missing(err)) warnSendCleanup(`Could not signal claimed send cancellation: ${err}`); });
      if (signal?.aborted) return interruptedSend("claimed", overall?.machine);
      if (overall) return fail(claimedSeen ? overall.timedOut ?? unknown : unknown);
      if (!signal?.aborted) {
        const last = await readResult.final(150, signal);
        if (last && !signal?.aborted) return consume(last);
      }
      if (resultDiagnostic && !signal?.aborted) return fail(`outcome unknown — check the recipient (${resultDiagnostic})`);
    }
    if (signal?.aborted) return interruptedSend(withdrawn ? "withdrawn" : "claimed", overall?.machine);
    if (overall) return fail(withdrawn ? overall.unclaimed ?? unknown : unknown);
    return fail(withdrawn ? "Remote send timed out before ib watch claimed the request" : "Remote send timed out: " + SEND_UNKNOWN);
  } catch (err) {
    if (signal?.aborted) return interruptedSend(published ? "claimed" : "unpublished", overall?.machine);
    return fail(published ? `${overall ? unknown : "outcome unknown — check the recipient"} (${detail(err)})` : detail(err));
  }
}

type Lifecycle = (peer: string, request: RemoteLifecycleRequest, transfer: OutgoingTransfer) => Promise<string>;
/** One half of a move check on `peer`; resolves to the reply as JSON. A read, so it changes nothing. */
type MoveCheck = (peer: string, request: MoveCheckRequest, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient">) => Promise<string>;
/** Carry an agent's commits to or from `peer`; resolves to the carried commits as JSON. */
type CarryCommits = (peer: string, request: MoveCommitsRequest, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">) => Promise<string>;
/** Move an agent to or from `peer`; resolves to what the move reports, as JSON. */
type MoveAgent = (peer: string, request: MoveAgentRequest, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient" | "onProgress">) => Promise<string>;

/** Copy the peer's watch log; resolves to `encodeWatchLogOutput`'s JSON. A read changes nothing, so it has no client check. */
type WatchLogFetch = (peer: string, options: { signal: AbortSignal; includeCoordinatorStatus: boolean }) => Promise<string>;
type UsageSnapshotFetch = (peer: string, transfer: OutgoingTransfer) => Promise<string>;
type UsageScan = (peer: string, transfer: Pick<OutgoingTransfer, "signal" | "verifyClient">) => Promise<void>;

type Send = (peer: string, header: SendHeader, transfer: OutgoingTransfer) => Promise<string>;

// A peer id (64 ASCII characters) and the JSON object wrapping the wire header.
const MAX_ENVELOPE_BYTES = MAX_HEADER_BYTES + 192;
async function readRequest(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular peer request file");
    if (info.size > MAX_ENVELOPE_BYTES) throw new Error("Peer request exceeds the envelope limit");
    const bytes = Buffer.alloc(MAX_ENVELOPE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length);
      if (!bytesRead) return JSON.parse(bytes.toString("utf8", 0, length));
      length += bytesRead;
    }
    throw new Error("Peer request exceeds the envelope limit");
  } finally { await file.close(); }
}

export function createPeerOutboxPoll(now = () => performance.now()) {
  const active = new Set<string>();
  type DeliveryResult = { ok: true; id: string; output?: string } | { ok: false; error: string };
  const ordinary = { path: peerOutboxDir, workers: 0 };
  const scans = { path: usageScanOutboxDir, workers: 0 };

  async function releaseBodies(dir: string, log: (line: string) => void, delay = 250): Promise<void> {
    try { await rm(join(dir, "files"), { recursive: true, force: true }); }
    catch (err) {
      log(`peer-outbox: retrying sent file cleanup: ${detail(err)}`);
      setTimeout(() => void releaseBodies(dir, log, Math.min(30_000, delay * 2)), delay).unref();
    }
  }

  async function finalize(dir: string, result: DeliveryResult, log: (line: string) => void, delay = 250): Promise<void> {
    try {
      if (!existsSync(join(dir, "result.json"))) {
        if (existsSync(join(dir, "cancel"))) await rm(dir, { recursive: true, force: true });
        else await writeJson(dir, "result.json", result);
      }
    } catch (err) {
      if (!missing(err) || existsSync(dir)) {
        log(`peer-outbox: retrying claim finalization: ${detail(err)}`);
        // This worker owns the result even after its endpoint and poller stop.
        setTimeout(() => void finalize(dir, result, log, Math.min(30_000, delay * 2)), delay).unref();
        return;
      }
    }
    active.delete(dir);
  }

  async function sweep(parent: string, staging = false) {
    await sweepEntries(parent, async name => {
      const id = staging ? name.replace(/\.[1-9]\d*$/, "") : name;
      const path = join(parent, name);
      if (requestId.test(id) && !active.has(path)) await sweepTransferDirectory(path, now());
    });
  }

  async function recoverClaim(parent: string, name: string) {
    const claim = parseClaim(name);
    const dir = join(parent, name);
    if (!claim || active.has(dir)) return;
    await safeTransferParent(dir);
    const client = await inspectTransferDirectory(dir);
    const published = existsSync(join(dir, "result.json"));
    if ((!published && existsSync(join(dir, "cancel"))) || reclaimTransfer(client.state, client.inode, now())) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    if (published) {
      await rm(join(dir, "files"), { recursive: true, force: true });
      return;
    }
    if (transferOwnerState(claim.owner, 0) === "proven-dead") {
      // A claim can survive a crash on either side of FIN. Never re-dispatch it.
      await rm(join(dir, "files"), { recursive: true, force: true });
      // A move check changes nothing, so its outcome is no result, not an unknown one.
      const kind = await readRequest(join(dir, "request.json")).then(
        request => request?.moveCheck !== undefined ? "check" : request?.moveCommits !== undefined ? "commits"
          : request?.moveAgent !== undefined ? "move" : null, () => null);
      await writeJson(dir, "result.json", {
        ok: false, error: kind === "check" ? MOVE_CHECK_INTERRUPTED : kind === "commits" ? MOVE_COMMITS_INTERRUPTED
          : kind === "move" ? MOVE_AGENT_INTERRUPTED : "outcome unknown — check the recipient",
      });
    }
  }

  async function recoverLane(base: string) {
    const claimed = join(base, ".claimed");
    await finishRecovery([sweep(base), sweepEntries(claimed, id => recoverClaim(claimed, id)), sweep(join(base, ".staging"), true)]);
  }

  async function recover() {
    await finishRecovery([recoverLane(ordinary.path()), recoverLane(scans.path())]);
  }

  // The scan callback selects a dedicated queue so busy transfer lanes cannot
  // delay scan claims. The claim and recovery rules are the same in both queues.
  async function poll(send: Send | undefined, log: (line: string) => void, ownsEndpoint = () => true, dispatchFinished?: () => void,
    runLifecycle?: Lifecycle, fetchWatchLog?: WatchLogFetch, fetchUsageSnapshot?: UsageSnapshotFetch, checkMove?: MoveCheck,
    carryCommits?: CarryCommits, scanUsage?: UsageScan, moveAgent?: MoveAgent): Promise<void> {
    const lane = scanUsage ? scans : ordinary;
    const base = lane.path();
    const claimed = join(base, ".claimed");
    if (!ownsEndpoint()) return;
    if (lane.workers >= 4) return;
    const ready = (await transferDirectoryBatch(base, "dispatch")).filter(name => requestId.test(name));
    if (!ready.length) return;
    await mkdir(claimed, { recursive: true, mode: 0o700 });
    await safeTransferParent(claimed);
    const ids = ready.values();
    const publications: Promise<void>[] = [];
    async function worker() {
      lane.workers++;
      try {
        for (const id of ids) {
          if (!ownsEndpoint()) return;
          const start = stagingOwnerStart(process.pid);
          if (start === null) { log("Cannot verify the peer-outbox worker"); continue; }
          const owner = { pid: process.pid, start };
          const dir = join(claimed, `${id}@${owner.pid}-${start}`);
          if (active.has(dir)) continue;
          active.add(dir);
          try {
            const readyDir = join(base, id);
            if ((await inspectTransferDirectory(readyDir)).state !== "verified-live") { active.delete(dir); continue; }
            await rename(readyDir, dir);
          } catch (err) {
            active.delete(dir);
            if (!missing(err)) log(`peer-outbox: ${detail(err)}`);
            continue;
          }
          let result: DeliveryResult;
          try {
            const submitter = await inspectTransferDirectory(dir);
            if (submitter.state !== "verified-live") throw new Error("Cannot verify the peer-outbox client");
            const request = await readRequest(join(dir, "request.json"));
            const { peer, header: raw, origin, lifecycle, watchLog, includeCoordinatorStatus, usageSnapshot, usageScan, moveCheck, moveCommits, moveAgent: moving } = request;
            const operationCount = [raw, lifecycle, watchLog, usageSnapshot, usageScan, moveCheck, moveCommits, moving].filter(value => value !== undefined).length;
            const header = raw === undefined ? undefined : parseSendHeader(raw);
            if (operationCount !== 1 || (header && header.id !== id) || typeof peer !== "string" ||
                (watchLog !== undefined && watchLog !== true) || (usageSnapshot !== undefined && usageSnapshot !== true) ||
                (moveCheck !== undefined && (typeof moveCheck !== "object" || moveCheck === null || Array.isArray(moveCheck))) ||
                (moveCommits !== undefined && (typeof moveCommits !== "object" || moveCommits === null || Array.isArray(moveCommits))) ||
                (moving !== undefined && (typeof moving !== "object" || moving === null || Array.isArray(moving))) ||
                (usageScan !== undefined && (usageScan !== true || Object.keys(request).length !== 2)) ||
                Boolean(scanUsage) !== (usageScan === true)) {
              throw new Error("Invalid peer-outbox request");
            }
            if (transferOwnerState(owner, 0) !== "verified-live") throw new Error("Cannot verify the peer-outbox worker");
            const verifyClient = () => {
              if (transferOwnerState(submitter.owner, 0) !== "verified-live") throw new Error("Cannot verify the peer-outbox client");
              if (origin !== undefined && transferOwnerState(origin, 0) !== "verified-live") throw new Error("Cannot verify the originating CLI");
            };
            verifyClient();
            if (usageScan) {
              if (!scanUsage) throw new Error("Usage scans are unavailable in this ib watch");
              // A long scan owns its claim, but releases the dispatch lane.
              // Each result is published separately as its peer finishes.
              publications.push(deliverUsageScan(dir, id, peer, scanUsage, verifyClient, ownsEndpoint, log));
              continue;
            }
            const controller = new AbortController();
            let bytes = 0;
            let sequence = 0;
            let recorded = -1;
            let writing: Promise<void> | undefined;
            let warned = false;
            const checkCancel = cancellationPoll(async () => await cancellationMarkerExists(join(dir, "cancel"))
              || await cancellationMarkerExists(join(dir, "timeout")), controller);
            const onProgress = (n: number) => { bytes = n; sequence++; };
            const tick = () => {
              if (!ownsEndpoint()) controller.abort(new Error("Send cancelled"));
              // A carry whose CLI is gone without a cancel (its terminal closed)
              // stops: it holds this watch's one bundle slot while it runs.
              if ((moveCommits !== undefined || moving !== undefined) && submitter.owner && !isPidAliveCtx.fn(submitter.owner.pid)) {
                controller.abort(new Error("Carry interrupted"));
              }
              checkCancel();
              if (writing || sequence === recorded) return;
              const next = sequence;
              writing = writeJson(dir, "progress", { bytes, sequence: next }).then(() => { recorded = next; }, err => {
                if (!warned && !missing(err)) warnSendCleanup(`Remote send progress update failed: ${detail(err)}`);
                warned = true;
              }).finally(() => { writing = undefined; });
            };
            tick();
            const timer = setInterval(tick, 250);
            try {
              if (header) {
                if (!send) throw new Error("Remote sends are unavailable");
                const sent = await send(peer, header, {
                  verifyClient, filesDir: join(dir, "files"), signal: controller.signal, onProgress,
                });
                result = { ok: true, id: sent };
              } else if (watchLog) {
                if (!fetchWatchLog) throw new Error("Watch log copies are unavailable");
                // Older CLIs publish no flag and only accept watch log files in the result.
                const output = await fetchWatchLog(peer, { signal: controller.signal, includeCoordinatorStatus: includeCoordinatorStatus === true });
                result = { ok: true, id, output };
              } else if (usageSnapshot) {
                if (!fetchUsageSnapshot) throw new Error("Usage snapshots are unavailable in this ib watch");
                const output = await fetchUsageSnapshot(peer, {
                  signal: controller.signal, onProgress,
                  verifyClient: () => {
                    verifyClient();
                    if (!ownsEndpoint() || existsSync(join(dir, "cancel")) || existsSync(join(dir, "timeout"))) {
                      throw new Error("Usage snapshot transfer interrupted");
                    }
                  },
                });
                result = { ok: true, id, output };
              } else if (moving !== undefined) {
                if (!moveAgent) throw new Error("Moving agents is unavailable in this ib watch");
                const output = await moveAgent(peer, parseMoveAgentRequest(moving), {
                  signal: controller.signal, onProgress,
                  // Asked before the move retires or writes anything, and again right
                  // before an import's ref update: a cancel the CLI recorded counts at once.
                  verifyClient: () => {
                    verifyClient();
                    if (!ownsEndpoint() || existsSync(join(dir, "cancel")) || existsSync(join(dir, "timeout"))) {
                      throw new Error("Move interrupted");
                    }
                  },
                });
                result = { ok: true, id, output };
              } else if (moveCommits !== undefined) {
                if (!carryCommits) throw new Error("Carrying commits is unavailable in this ib watch");
                const output = await carryCommits(peer, parseMoveCommitsRequest(moveCommits), {
                  signal: controller.signal, onProgress,
                  // Asked right before a pull writes the hidden ref: a cancel or
                  // timeout the CLI recorded counts at once, not at the next tick.
                  verifyClient: () => {
                    verifyClient();
                    if (!ownsEndpoint() || existsSync(join(dir, "cancel")) || existsSync(join(dir, "timeout"))) {
                      throw new Error("Carry interrupted");
                    }
                  },
                });
                result = { ok: true, id, output };
              } else if (moveCheck !== undefined) {
                if (!checkMove) throw new Error("Move checks are unavailable in this ib watch");
                result = { ok: true, id, output: await checkMove(peer, parseMoveCheckRequest(moveCheck), { verifyClient, signal: controller.signal }) };
              } else {
                if (!runLifecycle) throw new Error("Remote lifecycle commands are unavailable");
                result = { ok: true, id, output: await runLifecycle(peer, parseHandoffLifecycleRequest(lifecycle), { verifyClient, signal: controller.signal }) };
              }
              tick();
            } finally { clearInterval(timer); }
          } catch (err) { result = { ok: false, error: detail(err) }; }
          void releaseBodies(dir, log);
          publications.push(finalize(dir, result, log));
        }
      } finally { lane.workers--; }
    }
    await Promise.all(Array.from({ length: Math.max(0, Math.min(4 - lane.workers, ready.length)) }, worker));
    dispatchFinished?.();
    await Promise.all(publications);
  }

  async function deliverUsageScan(dir: string, id: string, peer: string, scanUsage: UsageScan,
    verifyClient: () => void, ownsEndpoint: () => boolean, log: (line: string) => void): Promise<void> {
    const controller = new AbortController();
    const checkCancel = cancellationPoll(async () => await cancellationMarkerExists(join(dir, "timeout")), controller);
    let lastHeartbeat = -Infinity;
    let sequence = 0;
    let writing: Promise<void> | undefined;
    const tick = () => {
      if (!ownsEndpoint()) controller.abort(new Error("Endpoint stopped"));
      checkCancel();
      if (writing || now() - lastHeartbeat < 5_000) return;
      lastHeartbeat = now();
      // Keep the local wait alive while this watch owns the claim, even when
      // the wire is quiet. This heartbeat conveys no scan result.
      writing = writeJson(dir, "progress", { sequence: ++sequence }).catch(err => {
        if (!missing(err)) log(`peer-outbox: could not write usage scan heartbeat: ${detail(err)}`);
      }).finally(() => { writing = undefined; });
    };
    tick();
    const timer = setInterval(tick, 250);
    let result: DeliveryResult;
    try {
      await scanUsage(peer, { verifyClient, signal: controller.signal });
      result = { ok: true, id };
    } catch (err) {
      result = { ok: false, error: detail(err) };
    } finally {
      clearInterval(timer);
      await writing;
    }
    await finalize(dir, result, log);
  }
  const pollUsageScans: UsageScanPoll = (scan, log, ownsEndpoint, dispatchFinished) =>
    poll(undefined, log, ownsEndpoint, dispatchFinished, undefined, undefined, undefined, undefined, undefined, scan);
  return Object.assign(poll, { recover, pollUsageScans });
}

type UsageScanPoll = (scan: UsageScan, log: (line: string) => void, ownsEndpoint: () => boolean, dispatchFinished: () => void) => Promise<void>;
export type PeerOutboxPoll = ((
  send: Send, log: (line: string) => void, ownsEndpoint?: () => boolean, dispatchFinished?: () => void,
  runLifecycle?: Lifecycle, fetchWatchLog?: WatchLogFetch, fetchUsageSnapshot?: UsageSnapshotFetch, checkMove?: MoveCheck,
  carryCommits?: CarryCommits, scanUsage?: UsageScan, moveAgent?: MoveAgent,
) => Promise<void>) & { pollUsageScans?: UsageScanPoll };
export const pollPeerOutbox: PeerOutboxPoll = createPeerOutboxPoll();
