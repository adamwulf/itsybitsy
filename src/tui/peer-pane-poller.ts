import { clampPaneLines, cleanRemoteText, type PeerPane, type PeerPaneTarget } from "../peers/peer-link";

/** A pane on a paired machine: a remote agent's or the peer's system coordinator. */
export interface PeerPaneSource {
  peerId: string;
  target: PeerPaneTarget;
}

export interface PeerPanePollerEvents {
  /** A reply for the current source that differs from the last delivery since it was set (or refresh()). */
  onOutput(pane: PeerPane): void;
  /** A failed read for the current source, sanitized; a reason repeated with nothing between is delivered once. */
  onError(message: string): void;
}

type Delivery = { kind: "output"; state: string; text: string | null } | { kind: "error"; message: string };

/**
 * Polls one remote pane over the peer link, the remote counterpart of
 * TmuxPoller (SPEC §20.5): a new source reads at once, then every 2 s, and
 * null stops. A result for a source no longer current (a new selection, or a
 * pane covered by a dialog, which the dashboard passes as null) is discarded.
 *
 * At most one read per peer is outstanding. A read survives a source change
 * until the service settles it, so returning to a peer cannot start a second
 * one; when it settles, a source on the same peer that waited for the slot
 * reads at once. The request deadline and the keep rule live in the service's
 * poller (SPEC §20.4 **Slow links**).
 */
export class PeerPanePoller {
  private source: PeerPaneSource | null = null;
  private key: string | null = null;
  private cancel: (() => void) | null = null;
  private inFlight = new Set<string>();
  private lines = clampPaneLines(200);
  private last: Delivery | null = null;

  constructor(
    private fetch: (peerId: string, target: PeerPaneTarget, lines: number) => Promise<PeerPane>,
    private events: PeerPanePollerEvents,
    private every = (ms: number, tick: () => void) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
  ) {}

  /**
   * Poll `source` for `lines` of history, or nothing: one change, so a new
   * line count never reads the source being left. A new source reads once at
   * once, with these lines. The same source again only takes the line count
   * (setLines); null stops reads and keeps the count.
   */
  setTarget(source: PeerPaneSource | null, lines: number): void {
    const key = source && JSON.stringify([source.peerId, source.target]);
    if (key === this.key) {
      this.setLines(lines);
      return;
    }
    this.cancel?.();
    this.cancel = null;
    this.key = key;
    this.source = null;
    this.last = null;
    this.lines = clampPaneLines(lines);
    if (source === null) return;
    // A fresh identity, so a result for an earlier selection of the same pane is stale.
    const active = { ...source };
    this.source = active;
    const tick = () => void this.poll(active);
    this.cancel = this.every(2_000, tick);
    tick();
  }

  /**
   * Lines of history to request from the current source, clamped to the
   * wire's 200–5,000. A changed count reads at once, as TmuxPoller.setLines
   * does, or as soon as the peer's read slot frees. A caller changing the
   * source too passes both to setTarget instead.
   */
  setLines(lines: number): void {
    const clamped = clampPaneLines(lines);
    if (clamped === this.lines) return;
    this.lines = clamped;
    if (this.source) void this.poll(this.source);
  }

  /**
   * Read the current source again now (or once the peer's slot frees), and
   * deliver the result even if it equals the last one: the pane dropped its
   * copy without the source changing (a new model for the same agent).
   */
  refresh(): void {
    this.last = null;
    if (this.source) void this.poll(this.source);
  }

  private async poll(source: PeerPaneSource): Promise<void> {
    const id = source.peerId;
    if (this.source !== source || this.inFlight.has(id)) return;
    this.inFlight.add(id);
    const lines = this.lines;
    try {
      const pane = await this.fetch(id, source.target, lines);
      if (source !== this.source) return;
      this.deliver({ kind: "output", state: pane.state, text: pane.text }, () => this.events.onOutput(pane));
    } catch (err) {
      if (source !== this.source) return;
      const message = cleanRemoteText(err instanceof Error ? err.message : String(err)) || "Pane read failed";
      this.deliver({ kind: "error", message }, () => this.events.onError(message));
    } finally {
      this.inFlight.delete(id);
      // Another pane on this peer, or a new line count, may have waited for the slot.
      const current = this.source;
      if (current?.peerId === id && (current !== source || this.lines !== lines)) void this.poll(current);
    }
  }

  private deliver(next: Delivery, emit: () => void): void {
    const last = this.last;
    // A capture is drawn without its state; a no-session reply (null text) shows it.
    const same = last?.kind === "output" && next.kind === "output"
      ? last.text === next.text && (next.text !== null || last.state === next.state)
      : last?.kind === "error" && next.kind === "error" ? last.message === next.message
      : false;
    if (same) return;
    this.last = next;
    emit();
  }
}
