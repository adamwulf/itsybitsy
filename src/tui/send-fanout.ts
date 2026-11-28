/**
 * The `s` dialog's fan-out (plan Phase 12, SPEC §20.5): who a send to all,
 * local or remote agents reaches, how it is dispatched, and what became of
 * each recipient. It is pure apart from the send functions and the timer it is
 * given. The dialog (agent-actions.ts `fanOutSend`, `runFanOut`) owns one
 * {@link FanOutLedger} per dialog and starts a {@link FanOutRound} for each
 * Send. Each Send is one {@link PendingFanOut} from Send on, which the
 * dashboard stops at shutdown. Once one with remote recipients shows, the
 * dashboard also draws it in its header alert and routes Esc to it
 * (dashboard.ts `trackFanOut`, `escapeFanOut`, `stopRemoteSends`).
 *
 * - **Recipients** are read from unfiltered sources when Send is pressed, never
 *   from the visible tree, so the V filter and Favorites do not change them.
 *   Each has a {@link FanOutRecipient.key} that is its full id, tagged with its
 *   kind, so a local and a remote agent can never share one, even when a peer
 *   has this machine's name.
 * - **Dispatch:** local recipients are sent in order. Remote recipients go one
 *   at a time per peer (the receiver allows one attachment transfer per peer,
 *   SPEC §20.4 "Message sends"), at most {@link MAX_FANOUT_PEERS} peers at once.
 *   A `busy, try again` reply puts the recipient back at the end of its peer's
 *   queue, up to {@link MAX_FANOUT_TRIES} tries in all; it is not tried again
 *   until {@link FANOUT_BUSY_PAUSE_MS} have passed, so its peer's other queued
 *   recipients go first and three tries are never spent back to back.
 * - **Outcomes:** each recipient ends a round accepted, failed (refused, an
 *   error, or busy after the last try), cancelled (before its request was fully
 *   written), or unknown (written, but the acknowledgement was lost:
 *   {@link SEND_UNKNOWN}). The ledger keeps them for the exact draft text; a
 *   retry of that draft skips the accepted and the unknown ones, since
 *   resending an unknown one could deliver it twice.
 */

import type { Agent, FlatEntry, RemoteEntry } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { PeerErrorReply, SEND_UNKNOWN } from "../peers/peer-link";
import { localAgentKey } from "./row-keys";
import type { SendTargetChoice } from "./send-target";

/** The `To:` choices that fan out; `agent` (this agent) is the single-target send. */
export type FanOutChoice = Exclude<SendTargetChoice, "agent">;

type RemoteAgentEntry = Extract<RemoteEntry, { kind: "remote-agent" }>;

export interface LocalRecipient {
  readonly kind: "local";
  /** `local:<machine>/<repo>/<agent>` (localAgentKey). */
  readonly key: string;
  /** How the notice names it: its id. */
  readonly label: string;
  readonly agent: Agent;
}

export interface RemoteRecipient {
  readonly kind: "remote";
  /** `remote:<peerId>/<repo>/<agent>`. */
  readonly key: string;
  /** How the notice names it: `<peer>/<repo>/<id>`. */
  readonly label: string;
  readonly peerId: string;
  readonly peerName: string;
  readonly row: RemoteAgentEntry;
}

export type FanOutRecipient = LocalRecipient | RemoteRecipient;

/** Where recipients are read from: the unfiltered lists, never the visible tree. */
export interface RecipientSources {
  /** The watcher's full flat list (AgentTreeComponent.flatList), across repos. */
  readonly flatList: readonly FlatEntry[];
  /** This machine's name, the first segment of a local agent's full id. */
  readonly machineName: string;
  /** Every remote agent row of every peer repo, shown or not (AgentTreeComponent.remoteAgentRows). */
  readonly remoteRows: readonly RemoteAgentEntry[];
}

/** The local recipient of `agent`. */
export function localRecipient(machineName: string, agent: Agent): LocalRecipient {
  return { kind: "local", key: `local:${localAgentKey(machineName, agent)}`, label: agent.id, agent };
}

/** The remote recipient of `row`. */
export function remoteRecipient(row: RemoteAgentEntry): RemoteRecipient {
  const { peerId, peerName, remote: { repoRegistryName: repo, id } } = row;
  return { kind: "remote", key: `remote:${peerId}/${repo}/${id}`, label: `${peerName}/${repo}/${id}`, peerId, peerName, row };
}

/** Today's send-to-all set: every non-archived local agent with an active tmux session. */
export function localRecipients(sources: Pick<RecipientSources, "flatList" | "machineName">): LocalRecipient[] {
  return sources.flatList
    .filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent" && !f.agent.archived && !!f.agent.meta.tmux_session)
    .map((f) => localRecipient(sources.machineName, f.agent));
}

/**
 * Every remote agent of a connected peer whose state is not `stopped`. Repo
 * coordinators are left out, as collectPeerRepos already leaves them out of
 * the rows; the check here keeps that true if it ever changes.
 */
export function remoteRecipients(rows: readonly RemoteAgentEntry[]): RemoteRecipient[] {
  return rows
    .filter((row) => row.linkStatus === "connected" && row.remote.state !== "stopped" && row.remote.agentType !== REPO_COORDINATOR_TYPE)
    .map(remoteRecipient);
}

/** Who `choice` reaches, local recipients first, each key once. */
export function fanOutRecipients(choice: FanOutChoice, sources: RecipientSources): FanOutRecipient[] {
  const all = [
    ...(choice === "remote" ? [] : localRecipients(sources)),
    ...(choice === "local" ? [] : remoteRecipients(sources.remoteRows)),
  ];
  const seen = new Set<string>();
  return all.filter((r) => !seen.has(r.key) && !!seen.add(r.key));
}

/** The notice of a choice that reaches nobody. */
export function noRecipientsNotice(choice: FanOutChoice): string {
  return choice === "remote" ? "No remote agents to send to" : "No active agents to send to";
}

export type FanOutOutcome = "accepted" | "failed" | "cancelled" | "unknown";

/**
 * What each recipient of one draft ended as, over every round of that draft.
 * It is scoped to the exact draft text, and cleared the moment the text
 * changes, so an edited draft goes to everyone. Entries keep the order in
 * which their recipients were first recorded.
 */
export class FanOutLedger {
  private draftText: string | null = null;
  private readonly entries = new Map<string, { recipient: FanOutRecipient; outcome: FanOutOutcome }>();

  /** Scope the ledger to `text`; a different text clears it. */
  useDraft(text: string): void {
    if (text === this.draftText) return;
    this.draftText = text;
    this.entries.clear();
  }

  /** The recipients a send of this draft must still reach: neither accepted nor unknown. */
  unsent<R extends FanOutRecipient>(recipients: readonly R[]): R[] {
    return recipients.filter((r) => {
      const outcome = this.entries.get(r.key)?.outcome;
      return outcome !== "accepted" && outcome !== "unknown";
    });
  }

  outcome(key: string): FanOutOutcome | undefined {
    return this.entries.get(key)?.outcome;
  }

  record(recipient: FanOutRecipient, outcome: FanOutOutcome): void {
    const entry = this.entries.get(recipient.key);
    if (entry) entry.outcome = outcome;
    else this.entries.set(recipient.key, { recipient, outcome });
  }

  /** The draft's accepted recipients, by kind, and its unknown ones, in ledger order. */
  totals(): { local: number; remote: number; unknown: FanOutRecipient[] } {
    let local = 0;
    let remote = 0;
    const unknown: FanOutRecipient[] = [];
    for (const { recipient, outcome } of this.entries.values()) {
      if (outcome === "accepted") {
        if (recipient.kind === "local") local++;
        else remote++;
      } else if (outcome === "unknown") unknown.push(recipient);
    }
    return { local, remote, unknown };
  }
}

/** One round's outcome counts. */
export interface FanOutSummary {
  accepted: number;
  failed: number;
  cancelled: number;
  unknown: number;
}

/**
 * The notice after a round, or after a Send that found every recipient
 * already in the ledger (no `round`). The accepted and unknown counts are the
 * draft's, over every round, since a retry never resends those; the failed
 * and cancelled counts are this round's, since a retry resends those and this
 * round says what became of them:
 * `Sent to A agents (L local, R remote)[, F failed][, C cancelled][, U unknown — check <first>…]`.
 * It is an error when any failed, was cancelled, or is unknown.
 */
export function fanOutNotice(ledger: FanOutLedger, round?: Pick<FanOutSummary, "failed" | "cancelled">): { text: string; kind: "info" | "error" } {
  const { local, remote, unknown } = ledger.totals();
  const failed = round?.failed ?? 0;
  const cancelled = round?.cancelled ?? 0;
  let text = `Sent to ${local + remote} agents (${local} local, ${remote} remote)`;
  if (failed) text += `, ${failed} failed`;
  if (cancelled) text += `, ${cancelled} cancelled`;
  if (unknown.length) text += `, ${unknown.length} unknown — check ${unknown[0]!.label}…`;
  return { text, kind: failed || cancelled || unknown.length ? "error" : "info" };
}

/** Remote recipients' peers sent to at once. */
export const MAX_FANOUT_PEERS = 2;
/** Tries per remote recipient while its peer replies `busy, try again`. */
export const MAX_FANOUT_TRIES = 3;
/** How long a recipient that got `busy, try again` waits before its next try. */
export const FANOUT_BUSY_PAUSE_MS = 2000;

/** The receiver's refusal while it is at its transfer or header-read limit (SPEC §20.4 "Message sends"). */
const BUSY_REASON = "busy, try again";

/** Whether `err` is a peer's `busy, try again` refusal. */
export function isBusyReply(err: unknown): boolean {
  return err instanceof PeerErrorReply && err.message === BUSY_REASON;
}

/** Whether `err` says the request was written but its acknowledgement was lost. */
export function isUnknownOutcome(err: unknown): boolean {
  return err instanceof Error && err.message === SEND_UNKNOWN;
}

/** What a remote send is given: PeerService.sendRemoteMessage's transfer options. */
export interface FanOutTransfer {
  /** Aborted when the round cancels this recipient (or stops). */
  signal: AbortSignal;
  /** Attachment bytes written so far for this recipient. */
  onProgress(bytes: number): void;
  /** The request, its bodies and FIN are written: a cancel no longer reaches it. */
  onSent(): void;
}

export interface FanOutDeps {
  /** Send to a local recipient; resolves true once it accepts. A throw counts as failed. */
  sendLocal(recipient: LocalRecipient): Promise<boolean>;
  /** Send to a remote recipient; resolves once the peer accepts, rejects with why not. */
  sendRemote(recipient: RemoteRecipient, transfer: FanOutTransfer): Promise<unknown>;
  /** Run `fn` after `ms`; the result clears it. */
  setTimer(ms: number, fn: () => void): () => void;
  /** Progress, an outcome, or what Esc would do changed. */
  onChange?(): void;
}

export interface FanOutProgress {
  /** This round's recipients that have an outcome, of `total`. */
  done: number;
  total: number;
  /** Attachment bytes written across this round's remote sends, of `totalBytes` (0 without attachments). */
  bytes: number;
  totalBytes: number;
}

type SlotState = "queued" | "paused" | "sending" | "written" | "ended";

interface Slot {
  recipient: FanOutRecipient;
  state: SlotState;
  tries: number;
  bytes: number;
  controller?: AbortController;
  clearPause?: () => void;
  outcome?: FanOutOutcome;
}

/**
 * One Send of a fan-out: this round's recipients (the ledger's unsent ones),
 * dispatched at once. Each outcome is recorded in the ledger as it ends.
 */
export class FanOutRound {
  readonly recipients: readonly FanOutRecipient[];
  /** Settles once every recipient has an outcome, with this round's counts. */
  readonly done: Promise<FanOutSummary>;

  private readonly slots: Slot[];
  private readonly queues = new Map<string, Slot[]>();
  private readonly waitingPeers: string[] = [];
  private readonly wakers = new Map<string, () => void>();
  private activePeers = 0;
  private ended = 0;
  private cancelled = false;
  private readonly settle: (summary: FanOutSummary) => void;

  constructor(
    recipients: readonly FanOutRecipient[],
    private readonly ledger: FanOutLedger,
    private readonly deps: FanOutDeps,
    private readonly bytesPerCopy = 0,
  ) {
    this.recipients = recipients;
    this.slots = recipients.map((recipient) => ({ recipient, state: "queued", tries: 0, bytes: 0 }));
    const done = Promise.withResolvers<FanOutSummary>();
    this.done = done.promise;
    this.settle = done.resolve;
    for (const slot of this.slots) {
      if (slot.recipient.kind !== "remote") continue;
      const queue = this.queues.get(slot.recipient.peerId);
      if (queue) queue.push(slot);
      else {
        this.queues.set(slot.recipient.peerId, [slot]);
        this.waitingPeers.push(slot.recipient.peerId);
      }
    }
    if (!this.slots.length) this.settle(this.summary());
    void this.runLocal();
    this.startPeers();
  }

  progress(): FanOutProgress {
    let bytes = 0;
    let remote = 0;
    for (const slot of this.slots) {
      if (slot.recipient.kind !== "remote") continue;
      remote++;
      bytes += slot.bytes;
    }
    return { done: this.ended, total: this.slots.length, bytes, totalBytes: this.bytesPerCopy * remote };
  }

  /** Whether {@link cancel} would stop anything: a recipient not started yet, or a remote one not yet fully written. */
  get cancellable(): boolean {
    if (this.cancelled) return false;
    return this.slots.some((s) => s.state === "queued" || s.state === "paused" || (s.state === "sending" && s.recipient.kind === "remote"));
  }

  /** The peer of the first recipient whose request is written and not yet confirmed, or null. */
  get waitingFor(): string | null {
    const slot = this.slots.find((s) => s.state === "written");
    return slot?.recipient.kind === "remote" ? slot.recipient.peerName : null;
  }

  /** This round's recipients of `kind` that have accepted so far (a fan-out keeps its local copy once one local one has). */
  acceptedCount(kind: FanOutRecipient["kind"]): number {
    return this.slots.filter((s) => s.outcome === "accepted" && s.recipient.kind === kind).length;
  }

  /**
   * Stop the unwritten remainder: every recipient not started yet is
   * cancelled, and every remote one in flight and not yet fully written is
   * aborted (cancelled). A written one runs to its outcome, and so does a
   * local one in flight, which cannot be aborted.
   */
  cancel(): void {
    this.stopQueued();
    for (const slot of this.slots) {
      if (slot.state === "sending" && slot.recipient.kind === "remote") slot.controller?.abort(new Error("Send cancelled"));
    }
  }

  /** Shutdown: {@link cancel}, and abort the written ones too, whose outcome is then unknown. */
  stop(reason: Error): void {
    this.stopQueued();
    for (const slot of this.slots) {
      if (slot.state === "sending" || slot.state === "written") slot.controller?.abort(reason);
    }
  }

  private stopQueued() {
    this.cancelled = true;
    for (const slot of this.slots) {
      if (slot.state !== "queued" && slot.state !== "paused") continue;
      slot.clearPause?.();
      this.end(slot, "cancelled");
    }
    for (const queue of this.queues.values()) queue.length = 0;
    this.waitingPeers.length = 0;
    for (const wake of [...this.wakers.values()]) wake();
    this.deps.onChange?.();
  }

  private summary(): FanOutSummary {
    const summary: FanOutSummary = { accepted: 0, failed: 0, cancelled: 0, unknown: 0 };
    for (const slot of this.slots) if (slot.outcome) summary[slot.outcome]++;
    return summary;
  }

  private end(slot: Slot, outcome: FanOutOutcome) {
    if (slot.state === "ended") return;
    slot.state = "ended";
    slot.outcome = outcome;
    slot.controller = undefined;
    this.ledger.record(slot.recipient, outcome);
    this.ended++;
    this.deps.onChange?.();
    if (this.ended === this.slots.length) this.settle(this.summary());
  }

  private async runLocal() {
    for (const slot of this.slots) {
      if (slot.recipient.kind !== "local" || slot.state !== "queued") continue;
      slot.state = "sending";
      this.deps.onChange?.();
      let ok = false;
      try { ok = await this.deps.sendLocal(slot.recipient); } catch { ok = false; }
      this.end(slot, ok ? "accepted" : "failed");
    }
  }

  private startPeers() {
    while (this.activePeers < MAX_FANOUT_PEERS && this.waitingPeers.length) {
      const peerId = this.waitingPeers.shift()!;
      this.activePeers++;
      void this.drainPeer(peerId).finally(() => {
        this.activePeers--;
        this.startPeers();
      });
    }
  }

  /** Send to `peerId`'s recipients one at a time, until its queue is empty. */
  private async drainPeer(peerId: string) {
    const queue = this.queues.get(peerId)!;
    for (;;) {
      const index = queue.findIndex((s) => s.state === "queued");
      if (index >= 0) {
        const [slot] = queue.splice(index, 1);
        await this.sendRemote(slot!, queue);
        continue;
      }
      if (!queue.length) return;
      // Only recipients pausing after `busy`: wait for the first to be ready.
      await new Promise<void>((resolve) => this.wakers.set(peerId, resolve));
      this.wakers.delete(peerId);
    }
  }

  private async sendRemote(slot: Slot, queue: Slot[]) {
    const recipient = slot.recipient as RemoteRecipient;
    const controller = new AbortController();
    slot.controller = controller;
    slot.state = "sending";
    slot.tries++;
    slot.bytes = 0;
    this.deps.onChange?.();
    try {
      await this.deps.sendRemote(recipient, {
        signal: controller.signal,
        // Only this try's callbacks count: a late one from an ended try is ignored.
        onProgress: (bytes) => {
          if (slot.controller !== controller) return;
          slot.bytes = bytes;
          this.deps.onChange?.();
        },
        onSent: () => {
          if (slot.controller !== controller || slot.state !== "sending") return;
          slot.state = "written";
          this.deps.onChange?.();
        },
      });
      this.end(slot, "accepted");
    } catch (err) {
      if (isUnknownOutcome(err)) this.end(slot, "unknown");
      else if (controller.signal.aborted) this.end(slot, "cancelled");
      else if (isBusyReply(err) && slot.tries < MAX_FANOUT_TRIES && !this.cancelled) this.requeue(slot, queue, recipient.peerId);
      else this.end(slot, "failed");
    }
  }

  /** Back to the end of its peer's queue, ready again after the busy pause. */
  private requeue(slot: Slot, queue: Slot[], peerId: string) {
    slot.state = "paused";
    slot.controller = undefined;
    slot.bytes = 0;
    queue.push(slot);
    slot.clearPause = this.deps.setTimer(FANOUT_BUSY_PAUSE_MS, () => {
      slot.clearPause = undefined;
      if (slot.state !== "paused") return;
      slot.state = "queued";
      this.wakers.get(peerId)?.();
    });
    this.deps.onChange?.();
  }
}

/** Start a round to `recipients`; `bytesPerCopy` is one remote copy's attachment bytes. */
export function startFanOut(recipients: readonly FanOutRecipient[], ledger: FanOutLedger, deps: FanOutDeps, bytesPerCopy = 0): FanOutRound {
  return new FanOutRound(recipients, ledger, deps, bytesPerCopy);
}

/**
 * One Send of a fan-out (SPEC §20.5), from Send until its round has ended and
 * its cleanup has finished. The dashboard holds every one, shown or not, so
 * shutdown stops it and waits for {@link done} up to the dashboard's 2 s quit
 * bound (dashboard.ts `shutdownPeerTransfers`). One cut off at the bound
 * leaves its remote staging to the next startup's sweep and an unaccepted
 * local copy to OS cleanup. One with remote recipients
 * {@link show}s as one pending entry in the header alert once the dialog
 * closes for it, and Esc acts on the newest one that shows; a local-only one
 * never shows, and Esc in its frozen dialog cancels it.
 */
export class PendingFanOut {
  /** Set once the sends start; null while the attachments are looked for and staged. */
  round: FanOutRound | null = null;
  /** Aborts the attachment search's picker and the staging, before the round starts. */
  readonly controller = new AbortController();
  private readonly finished = Promise.withResolvers<void>();
  /**
   * Settles once the round has ended and its cleanup (the staging, an
   * unaccepted local copy) has finished. Shutdown waits for it only up to the
   * quit bound, so a process that exits first never sees it settle.
   */
  readonly done: Promise<void> = this.finished.promise;
  private shown = false;

  /** `total`: the recipients this Send reaches. */
  constructor(readonly total: number) {}

  /** Whether its entry shows in the header alert, where Esc can reach it. */
  get visible(): boolean {
    return this.shown;
  }

  /** Show its entry in the header alert; it stays until {@link done}. */
  show(): void {
    this.shown = true;
  }

  finish(): void {
    this.finished.resolve();
  }

  /** Whether {@link cancel} would stop anything: the staging, or the round's unwritten remainder. */
  get cancellable(): boolean {
    return this.round ? this.round.cancellable : !this.controller.signal.aborted;
  }

  /** The peer of the first recipient written and not yet confirmed, or null. */
  get waitingFor(): string | null {
    return this.round?.waitingFor ?? null;
  }

  cancel(): void {
    if (!this.controller.signal.aborted) this.controller.abort(new Error("Send cancelled"));
    this.round?.cancel();
  }

  /**
   * Shutdown: abort the picker and the staging, so no round starts, and stop
   * the round: no recipient starts, local ones included, and every remote one
   * in flight is aborted, written ones too. A local send in flight cannot be
   * aborted and runs to its outcome; {@link done} waits for it, and shutdown
   * waits for {@link done} only up to the quit bound.
   */
  stop(reason: Error): void {
    if (!this.controller.signal.aborted) this.controller.abort(reason);
    this.round?.stop(reason);
  }

  /**
   * The entry: `sending to N agents… k/N`, then ` B / T bytes` with
   * attachments, then `  Esc: cancel` when `esc` (Esc acts on this fan-out)
   * and something is left to cancel.
   */
  entry(esc: boolean): string {
    const { done, totalBytes, bytes } = this.round?.progress() ?? { done: 0, totalBytes: 0, bytes: 0 };
    const transfer = totalBytes ? ` ${bytes} / ${totalBytes} bytes` : "";
    return `sending to ${this.total} agents… ${done}/${this.total}${transfer}${esc && this.cancellable ? "  Esc: cancel" : ""}`;
  }
}
