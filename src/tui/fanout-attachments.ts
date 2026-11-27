/**
 * The attachment decision of a fan-out send from the `s` dialog (plan Phase 12
 * item 3; SPEC §4.1.2 "Dashboard input" and §20.5). The fan-out calls
 * {@link prepareFanOutAttachments} once per submit, before it sends anything,
 * and gives every recipient of that submit the result.
 *
 * Contract:
 * - One decision, from the original text. Paths resolve once, against
 *   `checkout` (the selected agent's repo on this machine; for a remote row,
 *   this machine's checkout of the same registry name). Without one, relative
 *   references are not offered, for local recipients too: never `process.cwd()`.
 * - One picker (`choose`) lists each candidate file once, under its first
 *   spelling, every row unchecked. With local recipients only it offers what a
 *   local send offers (`candidatesAmong`: existing regular files, not /tmp);
 *   with any remote recipient, what a remote send offers
 *   (`peerAttachmentCandidates`: /tmp included), plus any file only the local
 *   rules found. No candidates: no picker, and the text goes out unchanged.
 * - Its title is `Copy paths to /tmp:` with local recipients only. With remote
 *   recipients it is `Send as attachments to N remote agents (B bytes):`, B
 *   the checked files' sizes times N, since each remote recipient gets its own
 *   copy. It follows the checked rows (`promptFor`).
 * - A checked file reaches local recipients as one local copy under
 *   `/tmp/itsybitsy-attachments-XXXX`, every spelling of it rewritten in
 *   `localText`, unless the local rules do not offer it (a /tmp file, which a
 *   local agent reads where it is), when its spellings stay as typed. It
 *   reaches remote recipients as an attachment, /tmp included, staged once
 *   with `stagePeerAttachments`; each remote recipient's header carries the
 *   original text and the same `files`, and each send streams from the same
 *   `filesDir`. Sending only opens and reads `files/<n>`, so one staging
 *   serves every remote recipient. A kind with no recipients stages nothing.
 * - Resolves null when the picker is cancelled (nothing staged). Rejects, with
 *   whatever it staged removed, when staging fails: `Failed to copy
 *   attachments: <reason>` for the local copy, the peer staging's own error
 *   for the remote one; and with `signal.reason` when `signal` is aborted
 *   before or during staging. It also rejects with the error of a remote
 *   candidate search that cannot read a path (not a missing one), before any
 *   picker, as a single remote send does. A rejection sends nothing.
 * - On success the caller owns the local copy. Once a local recipient has
 *   accepted a message that refers to it, it stays, as for a local send (SPEC
 *   §4.1.2: it remains until OS cleanup). When none did (each failed, or was
 *   cancelled or stopped), nothing refers to it, and the caller removes it
 *   with `discardLocalCopy()` after the last local delivery has ended. The
 *   caller calls `release()` once, after the last remote recipient finishes,
 *   to remove the remote staging.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { references, type PathReference } from "../message-attachments";
import {
  peerAttachmentCandidates, stagePeerAttachments,
  type PeerAttachmentCandidate, type StagedPeerAttachments,
} from "../peers/dashboard-attachments";
import type { SendHeader } from "../peers/send-frame";
import {
  candidatesAmong, copySelectedAttachments, LOCAL_ATTACHMENT_PREFIX, type CandidateAttachment,
} from "./attachment-prompt";

/** What the picker shows; spread it into `choosePaths` with the host's dialog functions. */
export interface FanOutPicker {
  /** One row per file, its first spelling, in message order. */
  paths: string[];
  /** The title when nothing is checked yet. */
  prompt: string;
  /** With remote recipients: the title for the rows checked now (parallel to `paths`). */
  promptFor?: (checked: readonly boolean[]) => string;
}

export interface FanOutAttachmentRequest {
  /** The original draft, trimmed. */
  text: string;
  /** The one checkout paths resolve against (see the contract above), or undefined when there is none. */
  checkout: string | undefined;
  /** How many local and remote recipients this submit sends to (after the retry ledger). */
  localCount: number;
  remoteCount: number;
  /** Show the one picker; the caller puts back the dialog it replaced. The checked rows, or null on cancel. */
  choose(picker: FanOutPicker): Promise<Set<string> | null>;
  signal?: AbortSignal;
  /** A staging directory that could not be removed. */
  onCleanupError?(err: unknown): void;
}

export interface FanOutAttachments {
  /** What local recipients get: each checked file the local rules offer rewritten to its local copy, in every spelling. */
  localText: string;
  /** What each remote recipient's send header carries. */
  remote: {
    /** The original text: the peer rewrites the spellings of what it receives. */
    text: string;
    /** Set the header's `noPassthrough` (a leading path, as for a single remote send). */
    noPassthrough: boolean;
    /** The header's `files`, the same for every remote recipient; empty with nothing attached. */
    files: SendHeader["files"];
    /** The staged bodies for `OutgoingTransfer.filesDir`, undefined with nothing attached. */
    filesDir: string | undefined;
    /** The bytes one remote recipient's transfer carries (the sum of `files` sizes). */
    totalBytes: number;
  };
  /** Remove the remote staging. Call once, after the last remote recipient finishes; idempotent, never rejects. */
  release(): Promise<void>;
  /**
   * Remove the local copy that `localText` refers to, when no local recipient
   * accepted it; call it after the last local delivery has ended. Idempotent,
   * never rejects; a directory that cannot be removed goes to
   * `onCleanupError`. Does nothing when nothing was copied.
   */
  discardLocalCopy(): Promise<void>;
}

/** One picker row: a file the message names, however many ways it spells it. */
interface Row {
  path: string;
  source: string;
  /** Its occurrences the local rules offer, for the local copy. */
  local: CandidateAttachment[];
  /** Its peer candidate, for the remote staging. */
  peer?: PeerAttachmentCandidate;
  /** Its size, for the title. */
  size: number;
}

/** The picker title of a send that reaches `remoteCount` remote agents, `bytes` the checked files' sizes. */
export function fanOutAttachmentPrompt(remoteCount: number, bytes: number): string {
  return `Send as attachments to ${remoteCount} remote agent${remoteCount === 1 ? "" : "s"} (${bytes * remoteCount} bytes):`;
}

function relative(path: string) {
  return !path.startsWith("/") && !path.startsWith("~/");
}

/** The local rules' candidates in `text`, relative references only with a checkout. */
async function localCandidates(text: string, checkout: string | undefined): Promise<CandidateAttachment[]> {
  let refs: PathReference[];
  try { refs = references(text); }
  catch { return []; }
  return candidatesAmong(checkout ? refs : refs.filter(ref => !relative(ref.path)), checkout);
}

async function pickerRows(req: FanOutAttachmentRequest) {
  const local = req.localCount > 0 ? await localCandidates(req.text, req.checkout) : [];
  const peer = req.remoteCount > 0
    ? await peerAttachmentCandidates(req.text, req.checkout)
    : { candidates: [], noPassthrough: false };
  const rows = new Map<string, Row>();
  for (const candidate of peer.candidates) {
    rows.set(candidate.source, { path: candidate.argument, source: candidate.source, local: [], peer: candidate, size: 0 });
  }
  for (const candidate of local) {
    const row = rows.get(candidate.source);
    if (row) row.local.push(candidate);
    else rows.set(candidate.source, { path: candidate.path, source: candidate.source, local: [candidate], size: 0 });
  }
  if (req.remoteCount > 0) {
    // Only an attachment crosses the link; a vanished file counts as nothing until staging finds it gone.
    await Promise.all([...rows.values()].map(async row => {
      if (row.peer) row.size = await stat(row.source).then(info => info.size, () => 0);
    }));
  }
  return { rows: [...rows.values()], noPassthrough: peer.noPassthrough };
}

async function removeLocalCopy(directory: string | undefined, onCleanupError?: (err: unknown) => void) {
  if (!directory) return;
  try { await rm(directory, { recursive: true, force: true }); }
  catch (err) { onCleanupError?.(err); }
}

/** Copy the checked files the local rules offer once, and rewrite their spellings. */
async function stageLocalCopy(text: string, chosen: readonly Row[], onCleanupError?: (err: unknown) => void) {
  const candidates = chosen.flatMap(row => row.local);
  if (!candidates.length) return { localText: text, directory: undefined };
  let directory: string | undefined;
  try {
    directory = await mkdtemp(LOCAL_ATTACHMENT_PREFIX);
    const localText = await copySelectedAttachments(text, new Set(candidates.map(c => c.path)), candidates, directory);
    return { localText, directory };
  } catch (err) {
    await removeLocalCopy(directory, onCleanupError);
    throw new Error(`Failed to copy attachments: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/** The attachments of one fan-out submit. See the contract at the top of this file. */
export async function prepareFanOutAttachments(req: FanOutAttachmentRequest): Promise<FanOutAttachments | null> {
  const { text, signal, onCleanupError } = req;
  signal?.throwIfAborted();
  const { rows, noPassthrough } = await pickerRows(req);
  signal?.throwIfAborted();
  const outcome = (localText: string, staged?: StagedPeerAttachments, directory?: string): FanOutAttachments => {
    let released: Promise<void> | undefined;
    let discarded: Promise<void> | undefined;
    const files = staged?.files ?? [];
    return {
      localText,
      remote: { text, noPassthrough, files, filesDir: staged?.filesDir, totalBytes: files.reduce((sum, file) => sum + file.size, 0) },
      release: () => released ??= staged ? staged.cleanup() : Promise.resolve(),
      discardLocalCopy: () => discarded ??= removeLocalCopy(directory, onCleanupError),
    };
  };
  if (!rows.length) return outcome(text);

  const paths = rows.map(row => row.path);
  const picker: FanOutPicker = req.remoteCount > 0
    ? {
      paths,
      prompt: fanOutAttachmentPrompt(req.remoteCount, 0),
      promptFor: checked => fanOutAttachmentPrompt(req.remoteCount, rows.reduce((sum, row, i) => sum + (checked[i] ? row.size : 0), 0)),
    }
    : { paths, prompt: "Copy paths to /tmp:" };
  const selected = await req.choose(picker);
  if (!selected) return null;
  signal?.throwIfAborted();
  const chosen = rows.filter(row => selected.has(row.path));
  if (!chosen.length) return outcome(text);

  const { localText, directory } = req.localCount > 0
    ? await stageLocalCopy(text, chosen, onCleanupError)
    : { localText: text, directory: undefined };
  let staged: StagedPeerAttachments | undefined;
  try {
    signal?.throwIfAborted();
    const attached = req.remoteCount > 0 ? chosen.flatMap(row => row.peer ? [row.peer] : []) : [];
    if (attached.length) {
      staged = await stagePeerAttachments(attached, { signal, onCleanupError });
      signal?.throwIfAborted();
    }
  } catch (err) {
    await staged?.cleanup();
    await removeLocalCopy(directory, onCleanupError);
    throw err;
  }
  return outcome(localText, staged, directory);
}
