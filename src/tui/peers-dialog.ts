/**
 * The Peers tab of setup (`h`, or `I` to open it directly; SPEC.md §20.1): this install's id, the
 * paired peers with each one's connection state, a "Pair with id" input, a
 * publish button, and the pairing stages on either side. The protocol, the
 * endpoint and the poller live in src/peers/ (pairing.ts, service.ts, poller.ts).
 * This module renders the service's view and maps keys to its calls. Its inputs are
 * the plain dialog input's editing rules, so a pasted id works the same way,
 * bracketed paste included.
 *
 * Esc cancels pairing or a confirmation, keeps the saved name at the name
 * prompt, dismisses a result, and closes the dialog from the idle view.
 *
 * In the idle view, Up/k and Down/j move between the listed peers, the
 * "Pair with id" input (focused by default), and the publish button. On a
 * peer, Enter reconnects it and Delete or Backspace asks to remove it.
 */

import { matchesKey, Key, visibleWidth } from "@mariozechner/pi-tui";
import { describePairFailure } from "../peers/pairing";
import { formatPairCode, isWellFormedPairCode, normalizePairCode } from "../peers/pair-code";
import type { OutgoingTransfer, PeerPane, PeerPaneTarget, RemoteNewAgentRequest } from "../peers/peer-link";
import { peerLinkStatus, type PeerLinkStatus } from "../peers/poller";
import { remotePublishAgentTypesDenial } from "../peers/remote-start-caller";
import type { EndpointStatus, PeerServiceView } from "../peers/service";
import { singleLine } from "../peers/single-line";
import { peerNameProblem, shortPeerId, SHORT_ID_LENGTH, type Peer } from "../peers/store";
import { cancelPaste, extractBracketedPaste, isPasteInProgress, resolvePasteText, sanitizePasteForSingleLine } from "./clipboard";
import { BOLD, DIM, GREEN, RED, RESET, YELLOW } from "./colors";
import type { DialogCtx, DialogViewport } from "./dialog-handler";
import { truncatePeerField } from "./peer-repos";
import { deleteWord } from "./text-buffer";
import { wordWrapSingleLine, wrapSingleLine } from "./wrap";

/** What the dialog needs from the endpoint service (src/peers/service.ts PeerService). */
export interface PeersDialogService {
  readonly remoteStartDenial: string | null;
  view(): PeerServiceView;
  cancelReceipt?(id: string): void;
  sendRemoteMessage: import("../peers/service").PeerService["sendRemoteMessage"];
  fetchPane(peerId: string, target: PeerPaneTarget, lines: number): Promise<PeerPane>;
  runRemoteLifecycle: import("../peers/service").PeerService["runRemoteLifecycle"];
  /** The managers `r` offers a remote agent, from its machine (`reassign-candidates`, plan Phase 10). */
  fetchReassignCandidates: import("../peers/service").PeerService["fetchReassignCandidates"];
  acknowledgeRemoteQuestion(peerId: string, repo: string, questionId: string): Promise<void>;
  remotePermissions: import("../peers/service").PeerService["remotePermissions"];
  sendRemoteEsc: import("../peers/service").PeerService["sendRemoteEsc"];
  /** `S` on a remote agent and its note (`agent-snapshot`, plan Phase 10). */
  takeRemoteSnapshot: import("../peers/service").PeerService["takeRemoteSnapshot"];
  saveRemoteSnapshotNote: import("../peers/service").PeerService["saveRemoteSnapshotNote"];
  fetchAgentDiff: import("../peers/service").PeerService["fetchAgentDiff"];
  fetchAgentPrompt: import("../peers/service").PeerService["fetchAgentPrompt"];
  /** The right pane's reads of a remote agent (remote-pane-reader.ts, plan Phase 8). */
  fetchAgentDiffText: import("../peers/service").PeerService["fetchAgentDiffText"];
  fetchAgentStatus: import("../peers/service").PeerService["fetchAgentStatus"];
  fetchAgentLog: import("../peers/service").PeerService["fetchAgentLog"];
  fetchAgentDenials: import("../peers/service").PeerService["fetchAgentDenials"];
  /** A remote agent's info-panel lights, Git Status and Paths (`agent-probe`, plan Phase 9). */
  fetchAgentProbe: import("../peers/service").PeerService["fetchAgentProbe"];
  startRemoteAgent(peerId: string, request: RemoteNewAgentRequest, transfer?: OutgoingTransfer): Promise<string>;
  openDialog(): void;
  closeDialog(): void;
  /** Start pairing with the typed id; returns the inline error, or null once started. */
  pairWith(input: string): string | null;
  /** Close a peer's connection and poll it now; returns the inline error, or null once asked. */
  reconnectPeer(peerId: string): string | null;
  /** Remove a peer from peers.json by its full id; resolves to the inline error, or null once removed. */
  removePeer(peerId: string): Promise<string | null>;
  publishAgentTypes(): Promise<{ name: string; error: string | null; unknown?: true }[]>;
  submitCode(code: string): void;
  submitName(name: string | null): void;
  cancel(): void;
  dismiss(): void;
  onChange(listener: () => void): () => void;
}

type PublishProgress =
  | { stage: "pending" }
  | { stage: "result"; summary: string; color: string; details: { text: string; color: string }[]; offset: number };
type PublishConfirmation = { stage: "confirm"; shownAt: DialogViewport | null };
type PublishState = PublishConfirmation | PublishProgress;

const PUBLISH_SCOPE = "agent types and SSH files";

// Following the service keeps a confirmed publish visible across setup tab switches or reopens.
const publications = new WeakMap<PeersDialogService, PublishProgress>();

export type PeersDialogState = {
  service: PeersDialogService;
  /** The "Pair with id" input. */
  idValue: string;
  /** The current session's input: the code (initiator) or the name. */
  sessionValue: string;
  /**
   * The session and stage `sessionValue` belongs to (`<id>:<stage>`); a new
   * session or stage starts it empty, so the name prompt never inherits the code.
   */
  inputKey: string | null;
  /** Shown in red under the active input. */
  error: string | null;
  /** This machine's name (src/machine-name.ts): the name prompt refuses it. */
  machineName: string;
  /** The selected paired peer's id; null while the input or publish button has focus. */
  selectedPeerId: string | null;
  publishFocused: boolean;
  publishConfirmation: PublishConfirmation | null;
  /** The remove prompt shown in place of the input: the peer it names, and whether its removal runs. */
  removing: { peer: Peer; pending: boolean } | null;
};

/** Most peers listed; the rest are counted. */
const MAX_LISTED_PEERS = 10;

export function newPeersDialog(service: PeersDialogService, machineName: string): PeersDialogState {
  return {
    service, idValue: "", sessionValue: "", inputKey: null, error: null, machineName,
    selectedPeerId: null, publishFocused: false, publishConfirmation: null, removing: null,
  };
}

/** The peers the list shows, which Up and Down move through. */
function listedPeers(view: PeerServiceView): Peer[] {
  return view.peersError === null ? view.peers.slice(0, MAX_LISTED_PEERS) : [];
}

/**
 * Start each session stage's input empty; a session starting or ending
 * gives the input focus. A selected peer, or one the remove prompt names,
 * that is no longer listed gives it focus too. Called on every service
 * change and before every key.
 */
export function syncPeersDialog(d: PeersDialogState): void {
  const view = d.service.view();
  const session = view.session;
  const key = session === null ? null : `${session.id}:${session.stage.stage}`;
  if (key !== d.inputKey) {
    d.inputKey = key;
    d.sessionValue = "";
    d.error = null;
    d.selectedPeerId = null;
    d.publishFocused = false;
    d.publishConfirmation = null;
    d.removing = null;
  }
  const listed = (id: string) => listedPeers(view).some(peer => peer.id === id);
  if (d.selectedPeerId !== null && !listed(d.selectedPeerId)) d.selectedPeerId = null;
  // A confirmed removal takes its peer off the list; its own outcome moves the selection.
  if (d.removing !== null && !d.removing.pending && !listed(d.removing.peer.id)) d.removing = null;
}

/** Whether digits type (the id input, the code or the name has focus) rather than switch setup tabs. */
export function peersDialogEditing(d: PeersDialogState): boolean {
  syncPeersDialog(d);
  const stage = d.service.view().session?.stage.stage;
  if (stage === undefined) {
    return d.selectedPeerId === null && !d.publishFocused && d.removing === null && !publications.has(d.service);
  }
  return stage === "code-entry" || stage === "naming";
}

/** Only the confirmation captures setup tab navigation. */
export function peersDialogConfirmingPublish(d: PeersDialogState): boolean {
  return d.publishConfirmation !== null && d.service.view().session === null;
}

/** Single-line editing, the same rules as the plain input dialog. Returns whether `data` edited the field. */
function editLine(ctx: DialogCtx, d: PeersDialogState, field: "idValue" | "sessionValue", data: string): boolean {
  if (matchesKey(data, Key.alt("backspace"))) {
    d[field] = deleteWord(d[field]);
    return true;
  }
  if (matchesKey(data, Key.backspace) || data === "\x7f") {
    d[field] = d[field].slice(0, -1);
    return true;
  }
  const apply = (text: string) => {
    d[field] += sanitizePasteForSingleLine(text);
    d.error = null;
    ctx.tui?.requestRender();
  };
  const pasted = resolvePasteText(data, apply);
  if (pasted !== null) {
    d[field] += sanitizePasteForSingleLine(pasted);
    return true;
  }
  if (!isPasteInProgress() && data.length === 1 && data >= " ") {
    d[field] += data;
    return true;
  }
  return false;
}

/**
 * Up/k and Down/j follow the display order: listed peers, pairing input, publish
 * button. j and k never type, since an id is hex. Returns whether `data` was a navigation key.
 */
function moveSelection(d: PeersDialogState, listed: Peer[], data: string): boolean {
  if (isPasteInProgress()) return false;
  const up = matchesKey(data, Key.up) || data === "k";
  if (!up && !matchesKey(data, Key.down) && data !== "j") return false;
  const index = listed.findIndex(peer => peer.id === d.selectedPeerId);
  const pairIndex = listed.length;
  const current = index >= 0 ? index : pairIndex + Number(d.publishFocused);
  const next = Math.min(pairIndex + 1, Math.max(0, current + (up ? -1 : 1)));
  if (current !== next) {
    d.selectedPeerId = listed[next]?.id ?? null;
    d.publishFocused = next > pairIndex;
    d.error = null;
  }
  return true;
}

/** Keys on a selected peer row: Enter reconnects it; Delete, or Backspace (the Mac "delete" key), opens the remove prompt. */
function handlePeerRow(d: PeersDialogState, view: PeerServiceView, peerId: string, data: string, enter: boolean): void {
  if (enter) {
    d.error = d.service.reconnectPeer(peerId);
  } else if (matchesKey(data, Key.delete) || matchesKey(data, Key.backspace) || data === "\x7f") {
    const peer = view.peers.find(p => p.id === peerId);
    if (peer) d.removing = { peer, pending: false };
    d.error = null;
  }
}

/** The remove prompt's keys: Enter or y removes, Esc or n cancels. While the removal runs, only Esc (closing the dialog) acts. */
function handleRemovePrompt(ctx: DialogCtx, d: PeersDialogState, data: string, escape: boolean, enter: boolean): void {
  const removing = d.removing!;
  if (removing.pending) {
    if (escape) ctx.closeDialog();
    return;
  }
  if (escape || data === "n" || data === "N") {
    d.removing = null;
    return;
  }
  if (!enter && data !== "y" && data !== "Y") return;
  removing.pending = true;
  const index = listedPeers(d.service.view()).findIndex(peer => peer.id === removing.peer.id);
  void d.service.removePeer(removing.peer.id).then(error => {
    // A pairing session that started meanwhile took over the pairing area.
    if (d.removing !== removing) return;
    d.removing = null;
    d.error = error;
    // Select the peer that took its place, else the new last one, else the input.
    const listed = listedPeers(d.service.view());
    if (!listed.some(peer => peer.id === removing.peer.id)) d.selectedPeerId = (listed[index] ?? listed.at(-1))?.id ?? null;
    ctx.tui?.requestRender();
  });
}

function publishDenial(service: PeersDialogService): string | null {
  const reason = service.remoteStartDenial;
  return reason === null ? null : remotePublishAgentTypesDenial(reason);
}

async function publishAgentTypes(ctx: DialogCtx, d: PeersDialogState): Promise<void> {
  // Re-check at confirmation in case the service's caller decision changed.
  d.publishConfirmation = null;
  d.error = publishDenial(d.service);
  if (d.error !== null || publications.has(d.service)) return;

  publications.set(d.service, { stage: "pending" });
  try {
    const results = await d.service.publishAgentTypes();
    const details = results.map(({ name, error, unknown }) => {
      const outcome = unknown ? `Unconfirmed. ${error ?? ""}` : error ?? "Published";
      return { text: singleLine(`${name}: ${outcome}`), color: unknown ? YELLOW : error === null ? GREEN : RED };
    });
    const succeeded = results.filter(({ error, unknown }) => error === null && !unknown).length;
    const unconfirmed = results.filter(({ unknown }) => unknown).length;
    const failed = results.length - succeeded - unconfirmed;
    const peers = `${results.length} paired ${results.length === 1 ? "peer" : "peers"}`;
    let summary: string;
    let color: string;
    if (unconfirmed > 0) {
      summary = `Published ${PUBLISH_SCOPE} to ${succeeded} of ${peers}. ${failed} failed, ${unconfirmed} unconfirmed.`;
      color = YELLOW;
    } else if (results.length === 0) {
      summary = `No paired peers to receive ${PUBLISH_SCOPE}.`;
      color = DIM;
    } else if (failed === 0) {
      summary = `Published ${PUBLISH_SCOPE} to ${peers}.`;
      color = GREEN;
    } else if (succeeded === 0) {
      summary = `Could not publish ${PUBLISH_SCOPE} to ${peers}.`;
      color = RED;
    } else {
      summary = `Published ${PUBLISH_SCOPE} to ${succeeded} of ${peers}. ${failed} failed.`;
      color = YELLOW;
    }
    publications.set(d.service, { stage: "result", summary, color, details, offset: 0 });
  } catch (error) {
    const text = singleLine(error instanceof Error ? error.message : String(error));
    publications.set(d.service, { stage: "result", summary: `Could not publish ${PUBLISH_SCOPE}.`, color: RED, details: [{ text, color: RED }], offset: 0 });
  }
  ctx.tui?.requestRender();
}

function handlePublishInput(ctx: DialogCtx, d: PeersDialogState, publish: PublishState, data: string, escape: boolean, enter: boolean): void {
  if (publish.stage === "confirm") {
    // Require a separate key so a repeated Enter or Space cannot confirm.
    if (escape || data === "n" || data === "N") d.publishConfirmation = null;
    else if ((data === "y" || data === "Y") && publish.shownAt !== null) {
      // A resize can arrive before the redraw. Wait until the warning and keys fit again.
      const { columns, rows } = ctx.tui?.terminal ?? process.stdout;
      if (columns === publish.shownAt.columns && rows === publish.shownAt.rows) void publishAgentTypes(ctx, d);
    }
  } else if (publish.stage === "pending") {
    if (escape) ctx.closeDialog();
  } else {
    if (escape || enter) publications.delete(d.service);
    else if (data === "j" || matchesKey(data, Key.down)) publish.offset++;
    else if (data === "k" || matchesKey(data, Key.up)) publish.offset = Math.max(0, publish.offset - 1);
  }
}

/** Handle a key in the Peers tab after setup navigation. */
export function handlePeersDialogInput(ctx: DialogCtx, d: PeersDialogState, data: string): boolean {
  syncPeersDialog(d);
  const view = d.service.view();
  const session = view.session;
  const publish = d.publishConfirmation ?? publications.get(d.service);
  const escape = matchesKey(data, Key.escape);
  const enter = matchesKey(data, Key.enter);
  if (!escape && session === null && (publish || d.publishFocused)
      && (isPasteInProgress() || extractBracketedPaste(data) !== null)) {
    // Discard pasted keys, including a confirmation key delivered in its own chunk.
    resolvePasteText(data, () => {});
    return true;
  }
  if (escape || enter) cancelPaste();

  if (session === null) {
    if (publish) {
      handlePublishInput(ctx, d, publish, data, escape, enter);
    } else if (d.removing !== null) {
      handleRemovePrompt(ctx, d, data, escape, enter);
    } else if (escape) {
      ctx.closeDialog();
      return true;
    } else if (!moveSelection(d, listedPeers(view), data)) {
      if (d.selectedPeerId !== null) {
        handlePeerRow(d, view, d.selectedPeerId, data, enter);
      } else if (d.publishFocused) {
        if (enter || matchesKey(data, Key.space)) {
          d.error = publishDenial(d.service);
          if (d.error === null) d.publishConfirmation = { stage: "confirm", shownAt: null };
        }
      } else if (enter) {
        d.error = d.service.pairWith(d.idValue);
        if (d.error === null) d.idValue = "";
        syncPeersDialog(d);
      } else if (editLine(ctx, d, "idValue", data)) {
        d.error = null;
      }
    }
    ctx.tui?.requestRender();
    return true;
  }

  switch (session.stage.stage) {
    case "code-entry":
      if (escape) {
        d.service.cancel();
      } else if (enter) {
        const code = normalizePairCode(d.sessionValue);
        if (isWellFormedPairCode(code)) {
          d.error = null;
          d.service.submitCode(code);
        } else {
          d.error = "A code is 8 characters, like ABCD-1234.";
        }
      } else if (editLine(ctx, d, "sessionValue", data)) {
        d.error = null;
      }
      break;
    case "naming":
      if (escape) {
        d.service.submitName(null);
      } else if (enter) {
        // A blank name keeps the saved one, like Esc. Any other is refused
        // inline when another peer or this machine has it (SPEC §20.2).
        d.error = d.sessionValue.trim() === ""
          ? null
          : peerNameProblem(d.sessionValue, session.peerId, d.service.view().peers, d.machineName);
        if (d.error === null) d.service.submitName(d.sessionValue);
      } else if (editLine(ctx, d, "sessionValue", data)) {
        d.error = null;
      }
      break;
    case "done":
    case "failed":
      if (enter || escape) d.service.dismiss();
      break;
    default:
      // connecting, verifying, incoming, code-shown: only Esc does anything.
      if (escape) d.service.cancel();
  }
  ctx.tui?.requestRender();
  return true;
}

/** The endpoint status: one line, plus the last error on its own line(s) while a retry is pending. */
function statusLines(status: EndpointStatus, now: number): Array<{ text: string; color?: string }> {
  switch (status.kind) {
    case "idle":
    case "starting":
      return [{ text: `${YELLOW}●${RESET} starting…` }];
    case "listening":
      return [{ text: `${GREEN}●${RESET} accepting pairing requests while this tab is visible` }];
    case "disabled":
      return [{ text: `${YELLOW}●${RESET} peering disabled: ib watch pid ${status.ownerPid} owns the endpoint` }];
    case "error":
      if (status.retryAt === null) return [{ text: `${RED}●${RESET} peering unavailable: ${status.message}` }];
      return [
        { text: `${YELLOW}●${RESET} peering unavailable; retrying in ${retrySeconds(status.retryAt, now)} s` },
        { text: `last error: ${status.message}`, color: RED },
      ];
  }
}

/** Whole seconds until `retryAt`, rounded up, at least 1 (the retry is still pending). */
function retrySeconds(retryAt: number, now: number): number {
  return Math.max(1, Math.ceil((retryAt - now) / 1000));
}

const linkColors: Record<PeerLinkStatus, string> = { connected: GREEN, connecting: YELLOW, offline: RED };

/** The width of the longest link status word, so a column sized for it holds any status. */
export const PEER_LINK_WORD_WIDTH = Math.max(...Object.keys(linkColors).map((word) => word.length));

/** The same colored word appears in the Peers tab and the remote agent's Machine line. */
export function peerLinkStateText(status: PeerLinkStatus): string {
  return `${linkColors[status]}${status}${RESET}`;
}

/** The input line: the end of the value stays visible. Unfocused, it has no cursor. */
function inputLine(value: string, innerWidth: number, focused = true): string {
  const line = `> ${value}${focused ? "█" : ""}`;
  if (visibleWidth(line) <= innerWidth) return line;
  const tail = Array.from(line);
  while (tail.length > 0 && visibleWidth(`…${tail.join("")}`) > innerWidth) tail.shift();
  return `…${tail.join("")}`;
}

function proseLines(text: string, width: number, color = ""): string[] {
  return wordWrapSingleLine(text, width).map(line => color ? `${color}${line}${RESET}` : line);
}

function peerListLines(view: PeerServiceView, innerWidth: number, available: number, maxLines: number, selectedId: string | null): string[] {
  if (view.peersError !== null) return proseLines(view.peersError, innerWidth, RED).slice(0, available);
  if (view.peers.length === 0) return [`${DIM}  none yet${RESET}`].slice(0, available);
  const listed = listedPeers(view);
  // Reserve the indent, both gaps, the short id and the longest status word.
  const availableNameWidth = innerWidth - 6 - SHORT_ID_LENGTH - PEER_LINK_WORD_WIDTH;
  const nameWidth = Math.min(availableNameWidth, Math.max(...listed.map(p => visibleWidth(p.name))));
  const links = new Map(view.links.map((link) => [link.id, link]));
  const groups = listed.map(peer => {
    const lines: string[] = [];
    const link = links.get(peer.id);
    const state = peerLinkStateText(peerLinkStatus(link));
    const id = `${DIM}${shortPeerId(peer.id)}${RESET}`;
    // The selected row is marked as on the Scheduled tab.
    const mark = (text: string) => peer.id === selectedId ? `${GREEN}> ${BOLD}${text}${RESET}` : `  ${text}`;
    if (nameWidth > 0) {
      const name = truncatePeerField(peer.name, nameWidth);
      const pad = " ".repeat(nameWidth - visibleWidth(name));
      lines.push(`${mark(name + pad)}  ${id}  ${state}`);
    } else {
      const name = peer.id === selectedId ? mark(truncatePeerField(peer.name, innerWidth - 2)) : truncatePeerField(peer.name, innerWidth);
      lines.push(name, ...wordWrapSingleLine(`${id}  ${state}`, innerWidth));
    }
    if (peer.name.startsWith("@")) lines.push(...wordWrapSingleLine("Remove and re-pair this machine with a name that does not start with @.", innerWidth));
    const error = link && !link.connected && link.lastError !== null
      ? wordWrapSingleLine(link.lastError, Math.max(1, innerWidth - 4)).map(line => `    ${RED}${line}${RESET}`)
      : [];
    return { lines, error };
  });

  /** The rows from `from` on that fit, and how many peers they show. */
  const window = (from: number) => {
    // Reclaim header space if needed for the window's first peer, its first error line and the count.
    const first = groups[from]!;
    const firstMinimum = first.lines.length + Math.min(1, first.error.length);
    const budget = Math.min(maxLines, Math.max(available, firstMinimum + (view.peers.length > 1 ? 1 : 0)));
    const overflow = (hidden: number) => {
      if (hidden === 0) return [];
      const count = `…and ${hidden} more`;
      const full = proseLines(`  ${count} (ib peer list shows all)`, innerWidth, DIM);
      return first.lines.length + first.error.length + full.length <= budget ? full : [`${DIM}  ${count}${RESET}`];
    };
    const result: string[] = [];
    let shown = 0;
    for (const group of groups.slice(from)) {
      const room = budget - result.length - overflow(view.peers.length - shown - 1).length;
      if (group.lines.length + Math.min(1, group.error.length) > room) break;
      result.push(...group.lines, ...group.error.slice(0, room - group.lines.length));
      shown++;
    }
    return { lines: [...result, ...overflow(view.peers.length - shown)].slice(0, budget), shown };
  };
  // Drop rows from the top until the selected one is on screen; the count includes them.
  const selected = listed.findIndex(peer => peer.id === selectedId);
  let from = 0;
  let shown = window(0);
  while (from < selected && selected >= from + shown.shown) shown = window(++from);
  return shown.lines;
}

export function buildPeersDialogContent(d: PeersDialogState, innerWidth: number, maxLines: number, viewport: DialogViewport): string[] {
  const view = d.service.view();
  const publish = d.publishConfirmation ?? publications.get(d.service);
  if (view.session === null && publish) {
    return publish.stage === "confirm"
      ? buildPublishConfirmation(publish, innerWidth, maxLines, viewport)
      : buildPublishContent(publish, innerWidth, maxLines);
  }
  const header = [`${BOLD}This install's id${RESET}`];
  if (view.selfId !== null) {
    header.push(...wrapSingleLine(view.selfId, innerWidth));
  } else if (view.identityError !== null) {
    header.push(...proseLines(`unavailable: ${view.identityError}`, innerWidth, RED));
  } else {
    header.push(`${DIM}loading…${RESET}`);
  }
  for (const line of statusLines(view.status, Date.now())) header.push(...proseLines(line.text, innerWidth, line.color));
  header.push("");

  const pairing = buildPairingContent(d, view, innerWidth);
  // Leave the active input, error and key hint together at the bottom of the overlay.
  const room = Math.max(0, maxLines - pairing.length - 2); // Paired peers heading and separator
  const peers = peerListLines(view, innerWidth, Math.max(1, room - header.length), room, d.selectedPeerId);
  const top = header.slice(0, Math.max(0, room - peers.length));
  return [...top, `${BOLD}Paired peers${RESET}`, ...peers, "", ...pairing];
}

function buildPublishConfirmation(publish: PublishConfirmation, innerWidth: number, maxLines: number, viewport: DialogViewport): string[] {
  const hint = proseLines("y: publish    Esc or n: cancel", innerWidth, DIM);
  const full = [
    ...proseLines(`Publish ${PUBLISH_SCOPE} to all paired peers?`, innerWidth, BOLD),
    ...proseLines("Each receiver mirrors this machine's top-level Markdown files in ~/.itsybitsy/agent-types/ and its entire ~/.itsybitsy/ssh/ directory. Files absent from the copy are removed.", innerWidth),
    ...proseLines("If this machine has no ~/.itsybitsy/ssh/, the peer's SSH directory is deleted.", innerWidth, YELLOW),
    ...proseLines("Each receiver first saves a ZIP backup of its existing agent types and SSH files in ~/.itsybitsy/agent-types-backups/.", innerWidth),
    "",
    ...hint,
  ];
  const lines = full.length <= maxLines ? full : [
    ...proseLines("Publish to all paired peers?", innerWidth, BOLD),
    ...proseLines("Mirror ~/.itsybitsy/agent-types/*.md and the entire ~/.itsybitsy/ssh/.", innerWidth),
    ...proseLines("With no local SSH directory, each peer's SSH directory is deleted.", innerWidth, YELLOW),
    ...proseLines("Extra peer files are removed.", innerWidth),
    ...proseLines("Peers save a ZIP backup first.", innerWidth),
    ...hint,
  ];
  if (lines.length <= maxLines) {
    publish.shownAt = { columns: viewport.columns, rows: viewport.rows };
    return lines;
  }

  publish.shownAt = null;
  return [
    ...proseLines("Resize to review publish.", innerWidth, YELLOW),
    ...proseLines("Esc or n: cancel", innerWidth, DIM),
  ].slice(0, Math.max(0, maxLines));
}

function buildPublishContent(publish: PublishProgress, innerWidth: number, maxLines: number): string[] {
  if (publish.stage === "pending") return [
    ...proseLines(`Publishing ${PUBLISH_SCOPE}…`, innerWidth, YELLOW),
    "",
    ...proseLines("Esc: close setup", innerWidth, DIM),
  ];

  const summary = proseLines(publish.summary, innerWidth, publish.color);
  const details = publish.details.flatMap(({ text, color }) => proseLines(text, innerWidth, color));
  const dismiss = "Enter or Esc: return to Peers";
  const dismissHint = proseLines(dismiss, innerWidth, DIM);
  const scroll = details.length > maxLines - summary.length - dismissHint.length - 1;
  const hint = scroll ? proseLines(`↑/↓ or k/j: scroll    ${dismiss}`, innerWidth, DIM) : dismissHint;
  const height = Math.max(1, maxLines - summary.length - hint.length - 1);
  publish.offset = Math.min(publish.offset, Math.max(0, details.length - height));
  return [...summary, ...details.slice(publish.offset, publish.offset + height), "", ...hint];
}

function buildPairingContent(d: PeersDialogState, view: PeerServiceView, innerWidth: number): string[] {
  const lines: string[] = [];
  const prose = (text: string, color = "") => lines.push(...proseLines(text, innerWidth, color));
  const error = () => {
    if (d.error !== null) prose(d.error, RED);
  };
  let hint: string;
  const session = view.session;
  if (session === null && d.removing !== null) {
    const { peer, pending } = d.removing;
    prose(`Remove ${JSON.stringify(peer.name)} (${shortPeerId(peer.id)})?`, BOLD);
    prose("This machine stops polling it. The other machine keeps its own entry until it removes this one.");
    if (pending) prose("Removing…", DIM);
    hint = pending ? "Esc: close" : "Enter or y: remove    Esc or n: cancel";
  } else if (session === null) {
    const focused = d.selectedPeerId === null && !d.publishFocused;
    lines.push(`${BOLD}Pair with id${RESET}`);
    lines.push(inputLine(d.idValue, innerWidth, focused));
    lines.push("");
    const publishButton = truncatePeerField(`[ Publish ${PUBLISH_SCOPE} ]`, innerWidth);
    lines.push(d.publishFocused ? `${BOLD}${GREEN}${publishButton}${RESET}` : publishButton);
    error();
    if (d.selectedPeerId !== null) hint = "Enter: reconnect    Delete: remove    Esc: close";
    else if (d.publishFocused) hint = "Enter/Space: review publish    ↑/k: pair input    Esc: close";
    else {
      const select = listedPeers(view).length > 0 ? "    ↑/k: select a peer" : "";
      hint = `Enter: pair${select}    Esc: close    ↓/j: focus Publish`;
    }
  } else {
    const peer = shortPeerId(session.peerId);
    const stage = session.stage;
    switch (stage.stage) {
      case "connecting":
        prose(`Connecting to ${peer}…`);
        hint = "Esc: cancel";
        break;
      case "code-entry": {
        prose(`${peer} is showing a pairing code. Type it here.`);
        const self = view.selfId !== null ? shortPeerId(view.selfId) : "?";
        lines.push(`${BOLD}Code${RESET}  ${DIM}(your id: ${self})${RESET}`);
        lines.push(inputLine(d.sessionValue, innerWidth));
        error();
        hint = "Enter: send code    Esc: cancel";
        break;
      }
      case "verifying":
        prose(`Checking the code with ${peer}…`);
        hint = "Esc: cancel";
        break;
      case "incoming":
        prose(`Pairing request from ${peer}…`);
        hint = "Esc: cancel";
        break;
      case "code-shown":
        prose(`Pairing request from ${peer}. Code: ${BOLD}${formatPairCode(stage.code)}${RESET}. Expires in 2 min.`);
        hint = "Esc: cancel";
        break;
      case "naming":
        prose(`Paired with ${peer}.`, GREEN);
        lines.push(`${BOLD}Name for ${peer}:${RESET}`);
        lines.push(inputLine(d.sessionValue, innerWidth));
        error();
        hint = `Enter: save    Esc: keep ${JSON.stringify(stage.savedName)}`;
        break;
      case "done":
        prose(
          stage.alreadyPaired
            ? `${peer} was already paired, as ${JSON.stringify(stage.name)}.`
            : `Paired with ${JSON.stringify(stage.name)} (${peer}).`,
          GREEN,
        );
        hint = "Enter or Esc: return to Peers";
        break;
      case "failed":
        prose(describePairFailure(stage.failure, peer), RED);
        hint = "Enter or Esc: return to Peers";
        break;
    }
    const publish = publications.get(d.service);
    if (publish?.stage === "pending") prose(`Publishing ${PUBLISH_SCOPE}…`, YELLOW);
    if (publish?.stage === "result") prose("Publish result available after pairing.", DIM);
  }
  lines.push("");
  prose(hint, DIM);
  return lines;
}
