import { copyFile, mkdtemp, mkdir, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, resolve } from "node:path";
import { userHome } from "../home";
import { truncateToWidth } from "@mariozechner/pi-tui";
import { dialogTitleMaxWidth, MULTI_SELECT_WIDTH, type DialogState } from "./dialog-handler";
import { references, spellPath, type PathReference } from "../message-attachments";

export interface CandidateAttachment {
  start: number;
  end: number;
  path: string;
  source: string;
  quote?: string;
}

export function resolveCandidatePath(path: string, baseDir?: string): string {
  if (path.startsWith("~/")) {
    return resolve(userHome(), path.slice(2));
  }
  if (path.startsWith("/")) {
    return resolve(path);
  }
  return resolve(baseDir ?? process.cwd(), path);
}

export function isTmpPath(path: string, resolvedPath?: string): boolean {
  const p = path.toLowerCase();
  if (
    p.startsWith("/tmp/") ||
    p === "/tmp" ||
    p.startsWith("/private/tmp/") ||
    p === "/private/tmp" ||
    p.startsWith("tmp/") ||
    p === "tmp" ||
    p.startsWith("./tmp/") ||
    p === "./tmp" ||
    p.startsWith("../tmp/") ||
    p === "../tmp"
  ) {
    return true;
  }
  if (resolvedPath) {
    const r = resolvedPath.toLowerCase();
    if (
      r.startsWith("/tmp/") ||
      r === "/tmp" ||
      r.startsWith("/private/tmp/") ||
      r === "/private/tmp"
    ) {
      return true;
    }
  }
  return false;
}

export async function checkCandidateFile(
  ref: PathReference,
  baseDir?: string,
): Promise<{ path: string; source: string; end: number } | null> {
  let path = ref.path;
  let end = ref.end;

  if (isTmpPath(path)) return null;

  for (;;) {
    const resolved = resolveCandidatePath(path, baseDir);
    if (isTmpPath(path, resolved)) return null;

    try {
      const info = await stat(resolved);
      if (!info.isFile()) return null;
      const realSource = await realpath(resolved);
      if (isTmpPath(realSource)) return null;
      return { path, source: realSource, end };
    } catch {
      if (!ref.quote && /[.,;:!\)\]}]$/.test(path)) {
        path = path.slice(0, -1);
        end--;
        continue;
      }
      return null;
    }
  }
}

export async function findCandidateAttachments(
  text: string,
  baseDir?: string,
): Promise<CandidateAttachment[]> {
  let refs: PathReference[];
  try {
    refs = references(text);
  } catch {
    return [];
  }
  return candidatesAmong(refs, baseDir);
}

/** The local rules of {@link findCandidateAttachments} applied to `refs`, already parsed from the text. */
export async function candidatesAmong(
  refs: readonly PathReference[],
  baseDir?: string,
): Promise<CandidateAttachment[]> {
  const candidates: CandidateAttachment[] = [];
  for (const ref of refs) {
    const fileInfo = await checkCandidateFile(ref, baseDir);
    if (fileInfo) {
      candidates.push({
        start: ref.start,
        end: fileInfo.end,
        path: fileInfo.path,
        source: fileInfo.source,
        quote: ref.quote,
      });
    }
  }
  return candidates;
}

/** Where a local send's copies go: `mkdtemp` makes a fresh `/tmp/itsybitsy-attachments-XXXX` for each. */
export const LOCAL_ATTACHMENT_PREFIX = "/tmp/itsybitsy-attachments-";

/** After the picker rewrites selected paths, a leading file must be delivered
 * as user text. Keep slash commands such as /compact verbatim. */
export async function startsWithAttachment(text: string): Promise<boolean> {
  if (!text.startsWith("/")) return false;
  try {
    // A malformed path later in the prose cannot turn the leading file
    // into a slash command.
    const first = references(text, { firstOnly: true })[0];
    if (first?.start !== 0) return false;
    // Multi-component paths (including staged copies) and filenames with
    // extensions stay text even if the file moves before the user edits.
    if (first.path.includes("/", 1) || /\.\w/.test(first.path)) return true;
    return !!await checkCandidateFile(first);
  } catch {
    // As in findCandidateAttachments, incomplete path syntax is ordinary text.
    return false;
  }
}

export async function stageSelectedAttachments(
  message: string,
  selectedPaths: Set<string>,
  candidates: CandidateAttachment[],
): Promise<{ text: string; directory?: string }> {
  if (selectedPaths.size === 0) return { text: message };

  const toStage = candidates.filter((c) => selectedPaths.has(c.path));
  if (toStage.length === 0) return { text: message };

  const directory = await mkdtemp(LOCAL_ATTACHMENT_PREFIX);
  const text = await copySelectedAttachments(message, selectedPaths, toStage, directory);
  return { text, directory };
}

/**
 * {@link stageSelectedAttachments} into `directory`, made by the caller: copy
 * each selected file once, into `<directory>/<n>/<name>`, and return `message`
 * with every selected spelling rewritten to its copy. A failure leaves what it
 * copied for the caller to remove.
 */
export async function copySelectedAttachments(
  message: string,
  selectedPaths: Set<string>,
  candidates: CandidateAttachment[],
  directory: string,
): Promise<string> {
  const destinations = new Map<string, string>();

  const sorted = [...candidates].sort((a, b) => a.start - b.start);

  let result = "";
  let cursor = 0;
  for (const file of sorted) {
    if (selectedPaths.has(file.path)) {
      let destination = destinations.get(file.source);
      if (!destination) {
        const fileDir = join(directory, String(destinations.size));
        await mkdir(fileDir);
        destination = join(fileDir, basename(file.path));
        await copyFile(file.source, destination, constants.COPYFILE_EXCL);
        destinations.set(file.source, destination);
      }
      result += message.slice(cursor, file.start) + spellPath(destination, file.quote);
      cursor = file.end;
    } else {
      result += message.slice(cursor, file.end);
      cursor = file.end;
    }
  }
  result += message.slice(cursor);
  return result;
}

export interface AttachmentPromptOptions {
  text: string;
  baseDir?: string;
  prompt?: string;
  showDialog: (dialog: NonNullable<DialogState>) => void;
  closeDialog: () => void;
  setNotice?: (text: string, kind: "info" | "error") => void;
  onConfirm: (processedText: string, stagedDirectory?: string) => void | boolean | Promise<void | boolean>;
  onCancel?: () => void;
}

export interface PathDialogOptions {
  /** Paths in message order. A path listed more than once is offered once. */
  paths: readonly string[];
  /** Initial checked state, parallel to `paths`. Unchecked when omitted. */
  checked?: readonly boolean[];
  prompt: string;
  /** A title that follows the rows checked now (the multi-select dialog's `promptFor`), parallel to the rows shown. */
  promptFor?: (checked: readonly boolean[]) => string;
  showDialog: (dialog: NonNullable<DialogState>) => void;
  closeDialog: () => void;
}

/**
 * Show the multi-select path dialog. It closes (`closeDialog`) before
 * `onCancel` or `onSubmit` runs; the dialog's own onSubmit returns the
 * promise `onSubmit` returns.
 */
export function showPathDialog(opts: PathDialogOptions & {
  onCancel: () => void;
  onSubmit: (selected: Set<string>) => void | Promise<void>;
}): void {
  const items: string[] = [];
  const checked: boolean[] = [];
  opts.paths.forEach((path, i) => {
    if (items.includes(path)) return;
    items.push(path);
    checked.push(opts.checked?.[i] ?? false);
  });
  opts.showDialog({
    type: "multi-select",
    prompt: opts.prompt,
    ...(opts.promptFor ? { promptFor: opts.promptFor } : {}),
    items,
    checked,
    selectedIndex: 0,
    onCancel: () => {
      opts.closeDialog();
      opts.onCancel();
    },
    onSubmit: (checkedIndices: number[]) => {
      opts.closeDialog();
      const selected = new Set<string>();
      for (const idx of checkedIndices) {
        if (items[idx] !== undefined) selected.add(items[idx]!);
      }
      return opts.onSubmit(selected);
    },
  });
}

/**
 * {@link showPathDialog} as a promise: the checked paths, or null on cancel.
 * Aborting `signal` resolves null too, closing the dialog when `openDialog`
 * (the host's open dialog) still shows it, so a caller waiting on its own
 * shutdown never waits on a key press.
 */
export function choosePaths(opts: PathDialogOptions & { signal?: AbortSignal; openDialog?: () => DialogState }): Promise<Set<string> | null> {
  return new Promise((resolvePromise) => {
    const { signal } = opts;
    if (signal?.aborted) { resolvePromise(null); return; }
    let shown: DialogState = null;
    const settle = (selected: Set<string> | null) => {
      signal?.removeEventListener("abort", abort);
      resolvePromise(selected);
    };
    const abort = () => {
      if (shown && (!opts.openDialog || opts.openDialog() === shown)) opts.closeDialog();
      settle(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    showPathDialog({
      ...opts, showDialog: dialog => { shown = dialog; opts.showDialog(dialog); },
      onCancel: () => settle(null), onSubmit: settle,
    });
  });
}

/** Title of the path dialog for a send to a peer, cut to fit the dialog's border. */
export function peerAttachmentPrompt(peerName: string): string {
  const prefix = "Send as attachments to ";
  const suffix = ":";
  const room = dialogTitleMaxWidth(MULTI_SELECT_WIDTH) - prefix.length - suffix.length;
  return `${prefix}${truncateToWidth(peerName, room, "…")}${suffix}`;
}

export function hasPossibleCandidates(text: string): boolean {
  try {
    const refs = references(text);
    return refs.some((r) => !isTmpPath(r.path));
  } catch {
    return false;
  }
}

export async function promptAndStageAttachmentsIfNeeded(
  opts: AttachmentPromptOptions,
): Promise<boolean> {
  const { text, baseDir, prompt, showDialog, closeDialog, setNotice, onConfirm, onCancel } = opts;

  if (!hasPossibleCandidates(text)) {
    const res = onConfirm(text);
    if (res instanceof Promise) {
      return (await res) ?? true;
    }
    return res ?? true;
  }

  let candidates: CandidateAttachment[];
  try {
    candidates = await findCandidateAttachments(text, baseDir);
  } catch {
    candidates = [];
  }

  if (candidates.length === 0) {
    const res = await onConfirm(text);
    return res ?? true;
  }

  return new Promise<boolean>((resolvePromise) => {
    showPathDialog({
      paths: candidates.map((c) => c.path),
      prompt: prompt ?? "Copy paths to /tmp:",
      showDialog,
      closeDialog,
      onCancel: () => {
        onCancel?.();
        resolvePromise(false);
      },
      onSubmit: async (selectedPaths) => {
        try {
          const staged = await stageSelectedAttachments(text, selectedPaths, candidates);
          const res = await onConfirm(staged.text, staged.directory);
          resolvePromise(res ?? true);
        } catch (err) {
          setNotice?.(
            `Failed to copy attachments: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
          resolvePromise(false);
        }
      },
    });
  });
}
