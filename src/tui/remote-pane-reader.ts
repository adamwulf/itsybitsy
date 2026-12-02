/**
 * A remote agent's right-pane reader (plan Phase 8, SPEC §20.5): DIFF, STATUS,
 * the three tail logs and DENIALS, read through the PeerService requests
 * (SPEC §20.4) in the shapes the local loaders take (pane-manager.ts
 * PaneReader). The loaders are the local ones; only this reader knows the
 * agent is on another machine. INITIAL PROMPT's reads (RemotePrompt) and the
 * info panel's probes (RemoteInfoProbe) go through the same per-agent queue.
 */

import type { LogWindow } from "../agents";
import type { AgentProbe } from "../agent-probe";
import { PEER_LOG_WINDOW_LIMITS, type PeerLogFile, type PeerLogWindow } from "../peers/agent-reads";
import { cleanRemoteText, PeerBusyReply } from "../peers/peer-link";
import { PaneReadSkipped, type PaneMode, type PaneReader, type TailLogMode } from "./pane-manager";
import type { PeersDialogService } from "./peers-dialog";
import type { RemotePromptTarget } from "./remote-prompt";

/** The peer service requests a remote reader makes. */
export type RemotePaneReads = Pick<PeersDialogService, "fetchAgentDiffText" | "fetchAgentStatus" | "fetchAgentLog" | "fetchAgentDenials" | "fetchAgentPrompt" | "fetchAgentProbe">;

/** What the info panel's probe (`agent-probe`, its lights, Git Status and Paths) serves: the panel, not a right-pane mode. */
export const INFO_PANEL = "INFO PANEL";

/** What a request serves: a right-pane mode, or the info panel. */
export type RemoteReadServes = PaneMode | typeof INFO_PANEL;

/**
 * Whether a request for the agent with dashboard key `key`, serving
 * `serves`, may start now. For a right-pane mode: that agent is selected and
 * current, the right pane shows the mode, no dialog is open and the expanded
 * tree is not showing. For the info panel: that agent is selected and
 * current, no dialog is open and the sidebar draws the info panel.
 */
export type RemoteReadStartCheck = (key: string, serves: RemoteReadServes) => boolean;

/** The `agent-log` op's file for each tail-log mode. */
const PEER_LOG_FILE: Readonly<Record<TailLogMode, PeerLogFile>> = {
  "AGENT LOG": "agent-log",
  "WATCHDOG LOG": "watchdog-log",
  "PROXY LOG": "proxy-log",
};

const OLDEST_PEER_LOG_WINDOW = {
  rows: PEER_LOG_WINDOW_LIMITS.rows.max,
  scrollOffset: PEER_LOG_WINDOW_LIMITS.scrollOffset.max,
  bufferRows: PEER_LOG_WINDOW_LIMITS.bufferRows.max,
};

/**
 * A request the agent's machine refused as busy (`busy, try again`, SPEC
 * §20.4 "Agent right-pane reads"): nothing was read there. It is skipped like
 * one this reader did not start, so the loaders show no error, cache nothing
 * and read again at the mode's next load.
 */
export class PaneReadBusy extends PaneReadSkipped {
  constructor() {
    super();
    this.name = "PaneReadBusy";
    this.message = "busy, try again";
  }
}

/** A peer's window as `readAgentFileWindow` returns one: its null `fileState` is unset. */
function logWindow(window: PeerLogWindow): LogWindow {
  const { fileState, ...rest } = window;
  return fileState === null ? rest : { ...rest, fileState };
}

/**
 * Hands out remote agents' readers. Each agent's requests run one at a time:
 * a read that arrives while another for the same agent is outstanding waits
 * for it to settle. Each request serves one mode, or the info panel, and
 * checks `canStart` as it starts, also after waiting: one it stops is not sent and rejects with
 * {@link PaneReadSkipped}, and one the agent's machine refused as busy
 * rejects with {@link PaneReadBusy}. Any other failure is rethrown as a
 * plain `Error` carrying the reason, cleaned like other peer text, so the
 * loaders show it as they show a local error.
 */
export class RemotePaneReaders {
  /** Each agent's newest read, settled either way, by key: the next one starts after it. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly service: () => RemotePaneReads | null,
    private readonly canStart: RemoteReadStartCheck,
  ) {}

  /** The reader of `target`'s agent; its key is the dashboard's key for the agent. */
  reader(target: RemotePromptTarget): PaneReader {
    const { key, peerId, repo, id } = target;
    const run = <T>(mode: PaneMode, read: (service: RemotePaneReads) => Promise<T>) => this.run(key, mode, read);
    const logSize = async (mode: PaneMode, file: PeerLogFile) =>
      (await run(mode, (service) => service.fetchAgentLog(peerId, repo, id, file, null))).size;
    return {
      key,
      diff: () => run("DIFF", (service) => service.fetchAgentDiffText(peerId, repo, id)),
      status: () => run("STATUS", (service) => service.fetchAgentStatus(peerId, repo, id)),
      fileSize: (mode) => logSize(mode, PEER_LOG_FILE[mode]),
      readWindow: async (mode, request) => {
        // requestAgentLog clamps the window's inputs into PEER_LOG_WINDOW_LIMITS.
        const window = request.oldest ? OLDEST_PEER_LOG_WINDOW : request;
        const reply = await run(mode, (service) => service.fetchAgentLog(peerId, repo, id, PEER_LOG_FILE[mode], window));
        if (!reply.window) throw new Error("The reply has no log window");
        return logWindow(reply.window);
      },
      denialsLogSize: () => logSize("DENIALS", "agent-log"),
      denials: async () => {
        const reply = await run("DENIALS", (service) => service.fetchAgentDenials(peerId, repo, id));
        return { entries: reply.denials, counts: { total: reply.total, alerts: reply.alerts } };
      },
    };
  }

  /** `target`'s prompt for INITIAL PROMPT (RemotePrompt's read), in its agent's queue. */
  prompt(target: RemotePromptTarget): Promise<string> {
    const { key, peerId, repo, id } = target;
    return this.run(key, "INITIAL PROMPT", (service) => service.fetchAgentPrompt(peerId, repo, id));
  }

  /** `target`'s lights, Git Status and Paths for the info panel (RemoteInfoProbe's read), in its agent's queue. */
  probe(target: RemotePromptTarget): Promise<AgentProbe> {
    const { key, peerId, repo, id } = target;
    return this.run(key, INFO_PANEL, (service) => service.fetchAgentProbe(peerId, repo, id));
  }

  private run<T>(key: string, serves: RemoteReadServes, read: (service: RemotePaneReads) => Promise<T>): Promise<T> {
    const start = () => {
      // Checked here, as the request starts: one that waited in the queue, or
      // follows its loader's size read, reads nothing for a mode (or an info
      // panel) hidden since.
      if (!this.canStart(key, serves)) throw new PaneReadSkipped();
      const service = this.service();
      if (!service) throw new Error("Remote reads are unavailable");
      return read(service);
    };
    const previous = this.queues.get(key);
    // With nothing outstanding the request goes out at once.
    const result = (previous ? previous.then(start) : (async () => start())()).catch((err: unknown) => {
      if (err instanceof PaneReadSkipped) throw err;
      if (err instanceof PeerBusyReply) throw new PaneReadBusy();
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
