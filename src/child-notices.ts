/**
 * Hold, recheck and merge the automatic "waiting" and "complete" notices a
 * manager or spawner gets about its children (SPEC §8.5.3).
 *
 * Every such notice starts a turn in the recipient. With several children
 * that pause and resume all the time, most of those turns had nothing to do.
 * So the recipient's watchdog leaves a notice in the queue until it is due
 * (CHILD_NOTICE_HOLD_MS, see reviewChildNotices for when that starts), drops it
 * when it no longer applies, and sends all the remaining ones as one message.
 *
 * The recheck runs in the recipient's watchdog, which is not sandboxed. The
 * Stop hook makes the same work-in-flight checks when it queues the notice, but
 * in a sandboxed agent that cannot spawn, tmux is denied, so it cannot see the
 * agent's background shells.
 */

import { dirname, join } from "path";
import { currentAck, isPidAliveCtx, readAgentTransient, TRANSIENT_FRESH_MS } from "./agents";
import type { ChildNotice, OutboxMessage } from "./outbox";
import { canonicalRepoPath } from "./repo-identity";
import * as runtimeNames from "./runtime-names";
import { WATCHDOG_SENTINEL } from "./watchdog";

/** How long a child must have been waiting or complete before its notice is due. */
export const CHILD_NOTICE_HOLD_MS = 30_000;

/** The child a queued message reports on, or undefined for any other message. */
export function childNoticeOf(message: OutboxMessage): ChildNotice | undefined {
  return message.fromAgent === WATCHDOG_SENTINEL && !message.peerSender ? message.watchdogNotice?.child : undefined;
}

export interface ReadyChildNotice {
  message: OutboxMessage;
  child: ChildNotice;
  /** When the child entered the reported state, or 0 when unknown. */
  sinceMs: number;
  due: boolean;
}

export interface ChildNoticeReview {
  /** Notices that no longer apply, to be removed from the queue. */
  stale: { message: OutboxMessage; reason: string }[];
  /** Notices that can be sent, in queue order, once one of them is due. The others stay queued. */
  ready: ReadyChildNotice[];
}

/**
 * The last completion of each child that this watchdog has delivered, as its
 * `state_updated_at` in ms. Both the Stop hook and the child's watchdog report a
 * completion. When the first notice went out early with another child's, the
 * second is queued after that and must not repeat it.
 */
const deliveredCompletions = new Map<string, number>();

/** The Stop hook and the child's watchdog can name a repo registered through a symlink differently. */
const childKey = (child: ChildNotice) => `${canonicalRepoPath(child.repoPath)}\0${child.id}`;

/** Call after the merged message for `notices` was delivered. */
export function recordDelivered(notices: ReadyChildNotice[]): void {
  for (const { child, sinceMs } of notices) {
    if (child.state === "complete" && sinceMs > 0) deliveredCompletions.set(childKey(child), sinceMs);
  }
}

/** Why the notice no longer applies, or when the child entered the reported state. */
async function checkChild(child: ChildNotice): Promise<{ stale: string } | { sinceMs: number }> {
  let meta: Record<string, unknown>;
  try {
    meta = await Bun.file(join(runtimeNames.agentDir(child.repoPath, child.id), "meta.json")).json();
  } catch (err) {
    // Retired or merged. Any other failure says nothing about the child: send the notice.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { stale: "it is closed" } : { sinceMs: 0 };
  }
  if (meta?.state !== child.state) return { stale: `its state is now ${meta?.state}` };
  if (currentAck(meta, child.repoPath)) return { stale: "it is acknowledged" };
  const sinceMs = typeof meta.state_updated_at === "number" ? meta.state_updated_at * 1000 : 0;
  if (child.state === "complete" && deliveredCompletions.get(childKey(child)) === sinceMs) return { stale: "it was already reported" };
  return { sinceMs };
}

/**
 * Work in flight (SPEC §8.5.1) for a waiting child. "unknown" means that there
 * is no usable reading of the child's pane: none at all, one that is no longer
 * fresh or whose watchdog has ended, or one that can be from before the child
 * began to wait and so can miss a shell started since.
 */
async function workInFlight(child: ChildNotice, sinceMs: number, now: number): Promise<"yes" | "no" | "unknown"> {
  if (child.state !== "waiting") return "no";
  const agentDir = runtimeNames.agentDir(child.repoPath, child.id);
  const { hasActiveChildren } = await import("./hooks/agent-status");
  if (await hasActiveChildren(child.id, dirname(agentDir))) return "yes";
  const transient = await readAgentTransient(agentDir);
  if (!transient || now - transient.updated_at_ms >= TRANSIENT_FRESH_MS) return "unknown";
  // Without its watchdog the child gets no reminders, so a wrong drop would be final.
  // A watchdog that exits normally leaves PID 0, which the probe takes for alive.
  if (transient.watchdog_pid <= 0 || !isPidAliveCtx.fn(transient.watchdog_pid)) return "unknown";
  // state_updated_at is in whole seconds, and the capture is a little older than updated_at_ms.
  if (transient.updated_at_ms < sinceMs + 2000) return "unknown";
  return transient.has_background_tasks ? "yes" : "no";
}

/**
 * Decide what to do with the queued child notices. Nothing is sent until one
 * of them is due. Then every notice that still applies goes with it, so a child
 * that stopped a moment ago does not start a second turn.
 */
export async function reviewChildNotices(notices: OutboxMessage[], now: number): Promise<ChildNoticeReview> {
  const stale: ChildNoticeReview["stale"] = [];
  const current: ReadyChildNotice[] = [];
  for (const message of notices) {
    const child = childNoticeOf(message)!;
    const result = await checkChild(child);
    if ("stale" in result) {
      stale.push({ message, reason: result.stale });
      continue;
    }
    // A child that resumed and stopped again starts a new hold. A completion
    // counts from when the child finished: its fallback notice is queued up to
    // 15s later, which must not be added to the hold. A waiting reminder is
    // queued minutes after the child stopped, so it counts from then.
    const start = child.state === "complete" && result.sinceMs > 0
      ? result.sinceMs
      : Math.max(message.enqueuedAtMs, result.sinceMs);
    const due = now - start >= CHILD_NOTICE_HOLD_MS;
    current.push({ message, child, sinceMs: result.sinceMs, due });
  }
  if (!current.some(notice => notice.due)) return { stale, ready: [] };

  const ready: ReadyChildNotice[] = [];
  for (const notice of current) {
    const inFlight = await workInFlight(notice.child, notice.sinceMs, now);
    if (inFlight === "no") ready.push(notice);
    // A notice that is not due yet stays queued: the work can end before then.
    else if (!notice.due) continue;
    else if (inFlight === "yes") stale.push({ message: notice.message, reason: "it has work in flight" });
    // A due notice about a child without a live watchdog still goes out.
    else ready.push(notice);
  }
  return { stale, ready };
}

/** One message for all the notices: the original text for one child, otherwise a list with each child once. */
export function mergeChildNotices(notices: OutboxMessage[]): string {
  const latest = new Map<string, OutboxMessage>();
  for (const message of notices) {
    const child = childNoticeOf(message)!;
    latest.set(childKey(child), message);
  }
  const messages = [...latest.values()];
  if (messages.length === 1) return messages[0]!.message;

  const children = messages.map(message => childNoticeOf(message)!);
  const sentence = (state: ChildNotice["state"], one: string, many: string): string[] => {
    const names = children.filter(child => child.state === state)
      .map(child => child.reminder ? `${child.address} (${child.reminder})` : child.address);
    return names.length ? [`${names.length} ${names.length === 1 ? one : many}: ${names.join(", ")}.`] : [];
  };
  return [
    ...sentence("waiting", "subtask is waiting for input", "subtasks are waiting for input"),
    ...sentence("complete", "subtask completed", "subtasks completed"),
    ...(children.some(child => child.ackHint) ? ["Use `ib ack <agent-id>` to silence future nudges."] : []),
  ].join(" ");
}
