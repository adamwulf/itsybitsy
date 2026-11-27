/**
 * A remote agent's right-pane reader (plan Phase 8, SPEC §20.5): DIFF, STATUS,
 * the three tail logs and DENIALS, read through the PeerService requests
 * (SPEC §20.4) in the shapes the local loaders take (pane-manager.ts
 * PaneReader). The loaders are the local ones; only this reader knows the
 * agent is on another machine.
 */

import type { LogWindow } from "../agents";
import { PEER_LOG_WINDOW_LIMITS, type PeerLogFile, type PeerLogWindow, type PeerLogWindowRequest } from "../peers/agent-reads";
import { cleanRemoteText } from "../peers/peer-link";
import type { PaneReader, PaneWindowRequest, TailLogMode } from "./pane-manager";
import type { PeersDialogService } from "./peers-dialog";
import type { RemotePromptTarget } from "./remote-prompt";

/** The peer service requests a remote reader makes. */
export type RemotePaneReads = Pick<PeersDialogService, "fetchAgentDiffText" | "fetchAgentStatus" | "fetchAgentLog" | "fetchAgentDenials">;

/** The `agent-log` op's file for each tail-log mode. */
const PEER_LOG_FILE: Readonly<Record<TailLogMode, PeerLogFile>> = {
  "AGENT LOG": "agent-log",
  "WATCHDOG LOG": "watchdog-log",
  "PROXY LOG": "proxy-log",
};

function clamp(value: number, limits: { readonly min: number; readonly max: number }): number {
  return Math.min(limits.max, Math.max(limits.min, Math.trunc(value)));
}

/** A tail-log load's window, each input clamped into the bounds the host accepts (PEER_LOG_WINDOW_LIMITS). */
export function peerWindowRequest(request: PaneWindowRequest): PeerLogWindowRequest {
  return {
    rows: clamp(request.rows, PEER_LOG_WINDOW_LIMITS.rows),
    scrollOffset: clamp(request.scrollOffset, PEER_LOG_WINDOW_LIMITS.scrollOffset),
    bufferRows: clamp(request.bufferRows, PEER_LOG_WINDOW_LIMITS.bufferRows),
  };
}

/** A peer's window as `readAgentFileWindow` returns one: its null `fileState` is unset. */
function logWindow(window: PeerLogWindow): LogWindow {
  const { fileState, ...rest } = window;
  return fileState === null ? rest : { ...rest, fileState };
}

/**
 * Hands out remote agents' readers. Each agent's requests run one at a time:
 * a read that arrives while another for the same agent is outstanding waits
 * for it to settle. A failure is rethrown as a plain `Error` carrying the
 * reason, cleaned like other peer text, so the loaders show it as they show a
 * local error.
 */
export class RemotePaneReaders {
  /** Each agent's newest read, settled either way, by key: the next one starts after it. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly service: () => RemotePaneReads | null) {}

  /** The reader of `target`'s agent; its key is the dashboard's key for the agent. */
  reader(target: RemotePromptTarget): PaneReader {
    const { key, peerId, repo, id } = target;
    const run = <T>(read: (service: RemotePaneReads) => Promise<T>) => this.run(key, read);
    return {
      key,
      diff: () => run((service) => service.fetchAgentDiffText(peerId, repo, id)),
      status: () => run((service) => service.fetchAgentStatus(peerId, repo, id)),
      fileSize: async (mode) => (await run((service) => service.fetchAgentLog(peerId, repo, id, PEER_LOG_FILE[mode], null))).size,
      readWindow: async (mode, request) => {
        const reply = await run((service) => service.fetchAgentLog(peerId, repo, id, PEER_LOG_FILE[mode], peerWindowRequest(request)));
        if (!reply.window) throw new Error("The reply has no log window");
        return logWindow(reply.window);
      },
      denials: async () => {
        const reply = await run((service) => service.fetchAgentDenials(peerId, repo, id));
        return { entries: reply.denials, counts: { total: reply.total, alerts: reply.alerts } };
      },
    };
  }

  private run<T>(key: string, read: (service: RemotePaneReads) => Promise<T>): Promise<T> {
    const start = () => {
      const service = this.service();
      if (!service) throw new Error("Remote reads are unavailable");
      return read(service);
    };
    const previous = this.queues.get(key);
    // With nothing outstanding the request goes out at once.
    const result = (previous ? previous.then(start) : (async () => start())()).catch((err: unknown) => {
      throw new Error(cleanRemoteText(err instanceof Error ? err.message : String(err)));
    });
    const settled = result.then(() => {}, () => {});
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return result;
  }
}
