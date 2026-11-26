import { truncateToWidth } from "@mariozechner/pi-tui";
import { metadataCliOrClaude } from "../agent-cli";
import type { PeerPane, PeerPaneTarget } from "../peers/peer-link";
import { remoteTerminalSessionFor } from "../peers/terminal-window";
import { remoteStateColor } from "./agent-tree";
import { CaptureView, captureBudget, captureErrorLine, noSessionPanel, openedInTerminalPanel } from "./capture-view";
import { DIM, RESET } from "./colors";
import { padLines, wordWrapSingleLine } from "./wrap";

/** `model` is the agent's `<cli>:<model>` as its peer reported it; a coordinator runs Claude. */
type Selection = { peerId: string; target: PeerPaneTarget; model?: string | null };

/**
 * Draws the selected remote agent's or peer coordinator's capture (SPEC
 * §20.5); a PeerPanePoller feeds it. The CLI's own input box is sliced off
 * the capture, as for a local agent, with the detector for the CLI its model
 * names (Claude when unknown): render() draws the transcript above it, and
 * statusLines() the CLI's status lines, which the dashboard draws below its
 * own input field.
 *
 * Scrolling back holds the requested offset, so the next read can ask the
 * peer for more history; what is shown is clamped to the capture at hand.
 */
export class RemotePane {
  private selectedKey: string | null = null;
  private denial: string | null = null;
  /** The selected remote agent's id; null for a peer coordinator. */
  private agentId: string | null = null;
  /** The local `ib-remote-…` session `C` opens for the selected agent (terminal-window.ts), or null. */
  terminalSession: string | null = null;
  /**
   * Whether terminalSession has an attached client. As on a local agent's
   * pane, the capture is then hidden: the remote window keeps that client's
   * size (SPEC §20.5). The dashboard sets it; select() clears it.
   */
  clientAttached = false;
  private view = new CaptureView();
  /** The agent's state from a reply saying it has no live session; null otherwise. */
  private noSessionState: string | null = null;
  private error: string | null = null;
  private scrollBack = 0;
  /** The largest offset the last drawn capture allowed. */
  private maxOffset = 0;
  /** The body's height at the last render: with the offset, it sizes the next read (captureLines). */
  displayHeight = 0;

  /**
   * A changed selection, model or denial drops the capture, the error and the
   * scroll offset. Returns whether it did, so the caller can have the poller
   * read again even when its source is unchanged (PeerPanePoller.refresh).
   */
  select(selection: Selection | null, denial: string | null = null): boolean {
    const key = selection && JSON.stringify([selection.peerId, selection.target, selection.model ?? null]);
    if (key === this.selectedKey && denial === this.denial) return false;
    this.selectedKey = key;
    this.denial = denial;
    const target = selection?.target;
    this.agentId = target?.op === "agent-pane" ? target.id : null;
    this.terminalSession = target?.op === "agent-pane"
      ? remoteTerminalSessionFor({ peerId: selection!.peerId, repo: target.repo, agent: target.id })
      : null;
    this.clientAttached = false;
    this.view.reset();
    this.view.cli = metadataCliOrClaude(selection?.model);
    this.noSessionState = null;
    this.error = null;
    this.scrollBack = 0;
    this.maxOffset = 0;
    return true;
  }

  /**
   * A reply for the selected pane: it replaces the capture and clears the
   * error. A null `text` says the agent has no live session (SPEC §20.4).
   */
  setPane(pane: PeerPane): void {
    if (pane.text === null) {
      this.view.reset();
      this.noSessionState = pane.state;
    } else {
      this.view.raw = pane.text;
      this.noSessionState = null;
    }
    this.error = null;
  }

  /** A failed read: the last capture stays, with this below it. */
  setError(message: string): void {
    this.error = message;
  }

  scroll(lines: number): void {
    // Scrolling up may ask beyond this capture. Scroll down from the top
    // actually displayed even if the peer has less history than requested.
    const from = lines < 0 ? Math.min(this.scrollBack, this.maxOffset) : this.scrollBack;
    this.scrollBack = Math.max(0, from + lines);
  }

  /** Lines of history for the next read: the capture budget for the requested offset. */
  captureLines(): number {
    return captureBudget(this.displayHeight, this.scrollBack);
  }

  /** The CLI's status lines from below its input box, each truncated to `width`, never wrapped. */
  statusLines(width: number): string[] {
    if (this.denial !== null) return [];
    return this.view.statusLines(width);
  }

  render(width: number, height: number): string[] {
    this.displayHeight = height;
    if (height <= 0) return [];
    if (this.denial !== null) return padLines(wordWrapSingleLine(this.denial, width), height);
    if (this.clientAttached && this.agentId !== null && this.terminalSession !== null) {
      return openedInTerminalPanel(width, height, this.agentId, this.terminalSession);
    }
    if (this.noSessionState !== null && this.agentId !== null) {
      // The local no-session panel, without the `Session:` line: the session
      // name stays on the agent's machine. The state is the peer's text, so
      // its color comes from the own-property lookup.
      const state = this.noSessionState;
      const panel = noSessionPanel(width, height - (this.error === null ? 0 : 1), { id: this.agentId, state, stateColor: remoteStateColor(state) });
      return this.error === null ? panel : [...panel, captureErrorLine(this.error, width)];
    }
    if (this.view.raw === null && this.error === null) {
      // The local panes' text: an agent's tmux pane, or the system coordinator's.
      const waiting = this.agentId !== null ? "Waiting for tmux output..." : "Waiting for output...";
      return padLines([truncateToWidth(`${DIM}${waiting}${RESET}`, width, "")], height);
    }
    // As on a local agent's tmux pane: scrolled back, the last row above the
    // error line says how many lines are below.
    const body = this.view.body({ width, height, scrollBack: this.scrollBack, trimChrome: true, error: this.error });
    this.maxOffset = body.maxOffset;
    return body.lines;
  }
}
