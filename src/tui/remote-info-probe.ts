import type { AgentProbe } from "../agent-probe";
import { GIT_STATUS_PROBE_MS } from "../git-status";
import { PaneReadSkipped } from "./pane-manager";
import type { RemotePromptTarget } from "./remote-prompt";

/** Two path lists with the same entries in the same order. */
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((entry, i) => entry === b[i]);

/** Whether two probe answers (or nulls) draw the same lights, PIDs, Git Status and Paths. */
export function sameAgentProbe(a: AgentProbe | null, b: AgentProbe | null): boolean {
  if (a === null || b === null) return a === b;
  return a.lights.cli === b.lights.cli && a.lights.watchdog === b.lights.watchdog && a.lights.tmux === b.lights.tmux
    && a.lights.watchdogPid === b.lights.watchdogPid
    && a.lights.cliPid === b.lights.cliPid && a.lights.tmuxPanePid === b.lights.tmuxPanePid
    && a.lights.proxyPid === b.lights.proxyPid && a.lights.proxy === b.lights.proxy
    && a.git.cleanliness === b.git.cleanliness && a.git.head === b.git.head && a.git.commits === b.git.commits
    && sameList(a.paths.allowRead, b.paths.allowRead) && sameList(a.paths.allowWrite, b.paths.allowWrite)
    && sameList(a.paths.deny, b.paths.deny);
}

/**
 * A selected remote agent's info-panel lights, Git Status and Paths (SPEC §20.5),
 * polled from its machine's `agent-probe` read: at once on selection, then
 * every {@link GIT_STATUS_PROBE_MS}, the local probe's interval, until another
 * selection or `select(null)`. At most one probe is outstanding per agent,
 * so one that does not settle never stacks. `show` receives `key`'s answer,
 * or null after any failure, so the lights go grey (unknown) as a failed
 * local git probe does; the dashboard drops it when that agent is no longer
 * selected. The dashboard's `fetch` is the agent's right-pane queue
 * (RemotePaneReaders.probe), which may skip a probe whose info panel no
 * longer shows by the time it starts, or one the agent's machine refused as
 * busy ({@link PaneReadSkipped}): that probe shows nothing and changes
 * nothing, and the next tick probes again.
 */
export class RemoteInfoProbe {
  private readonly inFlight = new Set<string>();
  private selectedKey: string | null = null;
  private cancel: (() => void) | null = null;

  constructor(
    private fetch: (target: RemotePromptTarget) => Promise<AgentProbe>,
    private show: (key: string, probe: AgentProbe | null) => void,
    private every = (ms: number, tick: () => void) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
  ) {}

  /** The remote agent whose info panel may show its lights now, or null to probe none. */
  select(target: RemotePromptTarget | null): void {
    const key = target?.key ?? null;
    if (key === this.selectedKey) return;
    this.cancel?.();
    this.cancel = null;
    this.selectedKey = key;
    if (target === null) return;
    const tick = () => void this.probe(target);
    this.cancel = this.every(GIT_STATUS_PROBE_MS, tick);
    tick();
  }

  private async probe(target: RemotePromptTarget): Promise<void> {
    const { key } = target;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    let probe: AgentProbe | null;
    try {
      probe = await this.fetch(target);
    } catch (err) {
      if (err instanceof PaneReadSkipped) return;
      probe = null;
    } finally {
      this.inFlight.delete(key);
    }
    this.show(key, probe);
  }
}
