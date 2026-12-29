import { randomUUID } from "crypto";
import { constants } from "fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile, type FileHandle } from "fs/promises";
import { dirname, join, resolve } from "path";
import { metadataCli } from "../agent-cli";
import { isSafeRetirementRelativePath, logAgent, newArchiveKey, parseRetirementManifest, type AgentArchiveSnapshot, type RetiredAgentArchive,
  type RetirementManifestV1 } from "../agent-lifecycle";
import { readAgentMeta, type Agent, type AgentMeta } from "../agents";
import type { OutboxMessage } from "../outbox";
import { encodeClaudeProjectPath } from "../claude-project-name";
import type { IbCommandResult } from "../ib-commands";
import * as runtimeNames from "../runtime-names";
import type { PathsConfig, SandboxConfig } from "../sandbox";
import { isStoredRepoName } from "../registry";
import { isValidAgentId, isValidSessionId, tmuxSessionTarget } from "../validation";
import { hashFile } from "./attachment-manifest";
import {
  bundleScratch, MOVE_BUNDLE_PROGRESS_INTERVAL_MS, prepareScratch, receiveBundleFile, registeredRepo, removeScratch, withinPhaseDeadline, writeWhole,
  type FileBodyStream, type MoveBundleDeps,
} from "./move-bundle";
import { isMovableTypeName, type MoveCheckFindings } from "./move-check";
import type { FileBodyOptions } from "./send-frame";
import {
  createAgentBundle, hasCommit, incomingCommitsRef, isAncestor, keepIncomingRef, OBJECT_ID, storeAgentBundle,
} from "./move-commits";

/**
 * Moving an agent between paired machines (SPEC §20.4 "Moving agents"): the
 * machine that has it retires it and packs the retirement archive, with a
 * bundle of the commits the other machine lacks, into one file; the machine
 * that receives it places the archive, rewrites what names the other
 * machine, puts the Claude session where Claude looks for it, and rehires the
 * agent from that archive.
 */

export const MOVE_IMPORT_OP = "move-import";
export const MOVE_EXPORT_OP = "move-export";
export const MOVE_LANDED_OP = "move-landed";

/** The largest pack a move carries: the archive's files and its bundle together. */
export const MAX_MOVE_PACK_BYTES = 512 * 1024 * 1024;
const MAX_PACK_HEADER_BYTES = 4 * 1024 * 1024;
const MAX_PACK_ENTRIES = 100_000;
const MAX_TEXT = 4096;
/** The most a moved archive's metadata or manifest may take: either is a few KiB. */
const MAX_RECORD_BYTES = 1024 * 1024;

export interface MovePackHeader {
  version: 1;
  agentId: string;
  archiveKey: string;
  /** Every regular file of the archive, in the order its body follows the header; `mode` its permission bits. */
  files: Array<{ path: string; size: number; mode: number }>;
  symlinks: Array<{ path: string; target: string }>;
  /** The size of the bundle after the files' bodies; 0 when there is none. */
  bundle: number;
  /** Where the agent lived, for the note it gets after the move. */
  from: { machine: string; worktree: string };
  /** Whether it was running there: a paused agent is rehired paused. */
  running: boolean;
}

export interface MoveAgentDeps extends MoveBundleDeps {
  /** The source half of the move check (`checkMoveSource`), asked again right before the agent is stopped. */
  checkSource(agent: Agent, signal?: AbortSignal): Promise<MoveCheckFindings>;
  /** Whether the agent's tmux session is there (a paused agent has none). */
  isRunning(agent: Agent): Promise<boolean>;
  /** Save its pane's scrollback where the retirement archives it (`output.log`). */
  capturePane(agent: Agent): Promise<void>;
  /** Stop the agent's Claude and tmux, keeping its worktree (`ib pause`). */
  pause(agent: Agent): Promise<IbCommandResult>;
  resume(agent: Agent): Promise<IbCommandResult>;
  /** The transcript of the session a rehire resumes (`findClaudeTranscript`). */
  findTranscript(meta: AgentMeta, checkout: string): Promise<string | undefined>;
  /**
   * A retirement's archive of the paused agent, written into `folder` while
   * the agent stays as it is (`snapshotAgentArchive`): what a move sends.
   */
  snapshot(agent: Agent, folder: string): Promise<AgentArchiveSnapshot>;
  /** `ib retire`: the paused copy a move leaves, once the agent landed on the other machine. */
  retire(agent: Agent): Promise<{ result: IbCommandResult; archiveKey: string | null }>;
  /** `ib rehire` from exactly `archiveKey`; `resume` false reconstructs it paused. */
  rehire(id: string, opts: { repoPath: string; archiveKey: string; resume: boolean }): Promise<IbCommandResult>;
  /**
   * What a retirement of agent `id` would not carry from its worktree
   * ({@link uncarriedWork}, an unfinished rebase, merge, cherry-pick or
   * revert, and submodule commits on no remote), or null when git could not
   * say.
   */
  worktreeProblems(worktree: string, id: string): Promise<string[] | null>;
  findArchives(repoPath: string, id: string): Promise<RetiredAgentArchive[]>;
  machineName(): Promise<string>;
  repoId(repoPath: string): Promise<string>;
  /** The agent type's sandbox and paths for an agent of `repoPath` (`deriveTypePolicy`). */
  derivePolicy(typeName: string, repoPath: string): Promise<{ sandbox: SandboxConfig; paths: PathsConfig; warnings: string[] } | { error: string }>;
  /** Claude's own folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  claudeHome(): string;
  /** Queue a note to agent `id` of `repoPath`. Best effort. */
  notify(id: string, repoPath: string, text: string): Promise<void>;
  /** The agent's queued messages, scheduled ones included (`readOutbox` of its queue). */
  readQueue(agent: Agent): Promise<OutboxMessage[]>;
  /** Queue a message a move carried to the agent here (`enqueueOutbox`, into its reserved queue). */
  enqueueMoved(agent: Agent, message: CarriedMessage): Promise<void>;
  /** Where a send stages attachments (`/tmp`, the default): a test's own folder. */
  attachmentRoot?: string;
}

/**
 * A queued message a move carries to the agent's queue on the other machine
 * (SPEC §20.4 "Moving an agent"): a scheduled one, or one not delivered yet.
 */
export interface CarriedMessage {
  message: string;
  /** As a paired machine's sender is named: `<machine>/<agent>` or `<machine>/@<sentinel>`, or "" for the user. */
  fromAgent: string;
  peerSender?: "agent" | "system";
  raw: boolean;
  enqueuedAtMs: number;
  deliverAtMs?: number;
  team?: string;
  noPassthrough?: true;
}

/** The carried queue in a pack, and the attachment folders its messages name. */
const QUEUE_RECORD = "queue.json";
const QUEUE_ATTACHMENTS = "queue-attachments";
const MAX_CARRIED_MESSAGES = 1000;
const STAGED_NAME = /^itsybitsy-attachments-[A-Za-z0-9_-]+$/;

/** A folder a send staged its attachments in under `root` (`/tmp`), as a message's text names it. */
function stagedAttachments(root: string): RegExp {
  return new RegExp(`(?:/private)?${escapeRegExp(root)}/(itsybitsy-attachments-[A-Za-z0-9_-]+)`, "g");
}

/**
 * The messages of the agent's queue a move carries: every one but those bound
 * to this machine's session and pane (a watchdog notice, an autoprompt, a
 * shell wakeup, a slash command's target, the watchdog's own), which the
 * retirement drops as it always did. A sender of this machine is named as a
 * paired machine's is (`<machine>/<agent>`, `<machine>/@system`).
 */
export function carriedMessages(queue: OutboxMessage[], machine: string): CarriedMessage[] {
  const carried: CarriedMessage[] = [];
  for (const queued of queue) {
    if (queued.watchdogNotice || queued.autoprompt || queued.codexShellWakeup || queued.systemCommandTarget !== undefined ||
        (!queued.peerSender && queued.fromAgent === "@watchdog")) continue;
    let { fromAgent, peerSender } = queued;
    if (!peerSender && fromAgent) {
      peerSender = fromAgent.startsWith("@") ? "system" : "agent";
      fromAgent = `${machine}/${fromAgent}`;
    }
    carried.push({
      message: queued.message, fromAgent, ...peerSender && { peerSender }, raw: queued.raw, enqueuedAtMs: queued.enqueuedAtMs,
      ...queued.deliverAtMs !== undefined && { deliverAtMs: queued.deliverAtMs }, ...queued.team !== undefined && { team: queued.team },
      ...queued.noPassthrough && { noPassthrough: true as const },
    });
  }
  return carried;
}

/**
 * Write the agent's carried queue into the pack's `folder`: `queue.json`, and
 * each staged attachment folder its messages name, its regular files only. A
 * queue that cannot be read stops the move: its messages would be lost.
 */
async function packQueue(deps: MoveAgentDeps, agent: Agent, folder: string, machine: string): Promise<void> {
  let queue: OutboxMessage[];
  try { queue = await deps.readQueue(agent); } catch (err) {
    throw new Error(`Could not read the message queue of ${agent.id}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const carried = carriedMessages(queue, machine);
  if (!carried.length) return;
  if (carried.length > MAX_CARRIED_MESSAGES) throw new Error(`${agent.id} has ${carried.length} queued messages; a move carries at most ${MAX_CARRIED_MESSAGES}`);
  const root = deps.attachmentRoot ?? "/tmp";
  const staged = new Set<string>();
  for (const { message } of carried) for (const match of message.matchAll(stagedAttachments(root))) staged.add(match[1]!);
  for (const name of staged) {
    const source = join(root, name);
    // Gone already: its message names it as it is.
    if (!(await lstat(source).catch(() => null))?.isDirectory()) continue;
    await cp(source, join(folder, QUEUE_ATTACHMENTS, name), { recursive: true, filter: async path => !(await lstat(path)).isSymbolicLink() });
  }
  await writeFile(join(folder, QUEUE_RECORD), JSON.stringify({ version: 1, messages: carried }));
}

/** The carried queue of an unpacked pack, checked field by field; [] when it carried none. */
async function readCarriedQueue(unpacked: string, id: string): Promise<CarriedMessage[]> {
  const text = await readRecord(unpacked, QUEUE_RECORD);
  if (text === null) return [];
  const bad = () => new Error(`Malformed move pack: the message queue of ${id}`);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw bad(); }
  const record = raw as { version?: unknown; messages?: unknown };
  if (record?.version !== 1 || !Array.isArray(record.messages) || record.messages.length > MAX_CARRIED_MESSAGES) throw bad();
  return record.messages.map((entry: unknown) => {
    const m = entry as Record<string, unknown>;
    if (typeof m !== "object" || m === null || typeof m.message !== "string" || typeof m.fromAgent !== "string" || typeof m.raw !== "boolean" ||
        !Number.isSafeInteger(m.enqueuedAtMs) || (m.deliverAtMs !== undefined && (!Number.isSafeInteger(m.deliverAtMs) || (m.deliverAtMs as number) <= 0)) ||
        (m.peerSender !== undefined && m.peerSender !== "agent" && m.peerSender !== "system") ||
        (m.team !== undefined && typeof m.team !== "string") || (m.noPassthrough !== undefined && m.noPassthrough !== true)) throw bad();
    return {
      message: m.message, fromAgent: m.fromAgent, ...m.peerSender !== undefined && { peerSender: m.peerSender as "agent" | "system" },
      raw: m.raw, enqueuedAtMs: m.enqueuedAtMs as number, ...m.deliverAtMs !== undefined && { deliverAtMs: m.deliverAtMs as number },
      ...m.team !== undefined && { team: m.team as string }, ...m.noPassthrough === true && { noPassthrough: true as const },
    };
  });
}

/**
 * Put the carried attachment folders of `dir` in /tmp, where an attachment
 * is read from: each at its own name, or at a fresh one when that is taken.
 * Says where each old name went.
 */
async function placeQueueAttachments(dir: string, placedDirs: string[], root: string): Promise<Map<string, string>> {
  const moved = new Map<string, string>();
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!STAGED_NAME.test(name)) throw new Error(`Malformed move pack: ${QUEUE_ATTACHMENTS}/${name}`);
    let target = join(root, name);
    try { await mkdir(target); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      target = await mkdtemp(join(root, "itsybitsy-attachments-"));
    }
    placedDirs.push(target);
    await cp(join(dir, name), target, { recursive: true });
    moved.set(name, target);
  }
  return moved;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A carried message's text with its attachment folders and the old worktree named as they are here. */
function relocated(text: string, attachments: Map<string, string>, fromWorktree: string, worktree: string, root: string): string {
  let out = text.replace(stagedAttachments(root), (whole, name: string) => attachments.get(name) ?? whole);
  if (fromWorktree && fromWorktree !== worktree) {
    out = out.replace(new RegExp(`${escapeRegExp(fromWorktree)}(?=$|[/\\s'"\`)\\],.;:])`, "g"), worktree);
  }
  return out;
}

/** How often a move says it is still at work while a phase runs: each beat renews the other side's wait. */
export const MOVE_HEARTBEAT_MS = MOVE_BUNDLE_PROGRESS_INTERVAL_MS;

type Timer = (ms: number, callback: () => void) => () => void;

/** Call `beat` every {@link MOVE_HEARTBEAT_MS} until the returned function is called. */
function heartbeat(setTimer: Timer | undefined, beat: (() => unknown) | undefined): () => void {
  if (!setTimer || !beat) return () => {};
  let stopped = false;
  let cancel: (() => void) | undefined;
  const arm = () => {
    cancel = setTimer(MOVE_HEARTBEAT_MS, () => {
      if (stopped) return;
      void Promise.resolve().then(beat).catch(() => {});
      arm();
    });
  };
  arm();
  return () => { stopped = true; cancel?.(); };
}

/** `run`, with `beat` called every {@link MOVE_HEARTBEAT_MS} until it settles. */
export async function withHeartbeat<T>(setTimer: Timer | undefined, beat: (() => unknown) | undefined, run: () => Promise<T>): Promise<T> {
  const stop = heartbeat(setTimer, beat);
  try { return await run(); } finally { stop(); }
}

/** A rehire asked not to start the agent: it is there, paused. */
export const isPausedRehire = (result: IbCommandResult, id: string): boolean =>
  result.ok && result.stdout.startsWith(`Reconstructed paused agent '${id}'`);

/** A rehire that reconstructed the agent but could not start it: it is there, stopped. */
export function isReconstructed(result: IbCommandResult, id: string): boolean {
  return !result.ok && result.stdout.startsWith(`Reconstructed stopped agent '${id}'`);
}

/**
 * Why a reconstructed agent did not start, and what starts it: a sandbox seal
 * that could not be written needs `ib sandbox refresh` before `ib resume`.
 */
export function stoppedReason(result: IbCommandResult, id: string): string {
  const reason = result.stderr.split("\n").find(Boolean) ?? "it did not start";
  const seal = reason.startsWith("Re-seal failed") || reason.startsWith("Could not remove stale disabled-agent seal");
  return `${reason} (${seal ? `ib sandbox refresh ${id}, then ib resume ${id}` : `ib resume ${id}`} starts it)`;
}

/**
 * What a rehire meant to undo a move left, said of `where` ("here", "where it
 * was", "on <machine>"); `again` is the command that restores it otherwise.
 */
export function restoredText(result: IbCommandResult | null, id: string, where: string, again: string): string {
  if (result?.ok && isPausedRehire(result, id)) return `${id} was rehired ${where}, paused as it was`;
  if (result?.ok) return `${id} was rehired ${where}`;
  if (result && isReconstructed(result, id)) return `${id} was rehired ${where} but is stopped: ${stoppedReason(result, id)}`;
  return `${id} is retired ${where}: ${again}`;
}

const failed = (err: unknown): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) });

const isArchiveKey = (value: unknown, id: string): value is string =>
  typeof value === "string" && value.endsWith(`-${id}`) && /^\d{8}-\d{6}-[a-zA-Z0-9_-]+$/.test(value);
const isLine = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT && !/[\0\n\r]/.test(value);

// ── The pack ─────────────────────────────────────────────────────────────────

/**
 * Pack `archiveDir` (its regular files and symlinks; anything else is left
 * out) and `bundleFile` into `out`: a u32 big-endian header length, the JSON
 * header, each file's body in header order, then the bundle. `replace` maps
 * an archive path to a regular file packed there instead.
 */
export async function packArchive(archiveDir: string, bundleFile: string | null,
  about: Pick<MovePackHeader, "agentId" | "archiveKey" | "from" | "running">, out: string,
  replace: Record<string, string> = {}): Promise<{ size: number }> {
  const files: MovePackHeader["files"] = [];
  const symlinks: MovePackHeader["symlinks"] = [];
  const sources = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    for (const name of (await readdir(join(archiveDir, rel))).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (Object.hasOwn(replace, path)) continue;
      const info = await lstat(join(archiveDir, path));
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) files.push({ path, size: info.size, mode: info.mode & 0o777 });
      else if (info.isSymbolicLink()) symlinks.push({ path, target: await readlink(join(archiveDir, path)) });
    }
  };
  await walk("");
  for (const [path, source] of Object.entries(replace)) {
    const info = await lstat(source);
    if (!info.isFile()) throw new Error(`${source} is not a regular file`);
    files.push({ path, size: info.size, mode: 0o600 });
    sources.set(path, source);
  }
  const bundle = bundleFile ? (await stat(bundleFile)).size : 0;
  const header: MovePackHeader = { version: 1, ...about, files, symlinks, bundle };
  const headerBytes = Buffer.from(JSON.stringify(header));
  const size = 4 + headerBytes.length + files.reduce((sum, file) => sum + file.size, 0) + bundle;
  if (headerBytes.length > MAX_PACK_HEADER_BYTES || files.length + symlinks.length > MAX_PACK_ENTRIES || size > MAX_MOVE_PACK_BYTES) {
    throw new Error(`The archive of ${about.agentId} is over ${MAX_MOVE_PACK_BYTES / 1024 / 1024} MiB to move`);
  }
  const handle = await open(out, "wx", 0o600);
  try {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(headerBytes.length);
    await writeWhole(handle, length);
    await writeWhole(handle, headerBytes);
    for (const file of files) await copyBody(sources.get(file.path) ?? join(archiveDir, file.path), file.size, handle);
    if (bundleFile) await copyBody(bundleFile, bundle, handle);
  } finally { await handle.close(); }
  return { size };
}

/** Copy exactly `size` bytes of `path` into `out`: a file that changed size since it was listed fails. */
async function copyBody(path: string, size: number, out: FileHandle): Promise<void> {
  const source = await open(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let left = size;
    while (left > 0) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, left), null);
      if (bytesRead === 0) throw new Error(`${path} changed while it was packed`);
      await writeWhole(out, buffer.subarray(0, bytesRead));
      left -= bytesRead;
    }
    if ((await source.read(buffer, 0, 1, null)).bytesRead !== 0) throw new Error(`${path} changed while it was packed`);
  } finally { await source.close(); }
}

/** A pack's header, every field checked before any file is written. */
function parsePackHeader(raw: unknown): MovePackHeader {
  const bad = (why: string) => new Error(`Malformed move pack: ${why}`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("no header");
  const { version, agentId, archiveKey, files, symlinks, bundle, from, running } = raw as Record<string, unknown>;
  if (version !== 1) throw bad("unknown version");
  if (typeof running !== "boolean") throw bad("running");
  if (typeof agentId !== "string" || agentId.length > 255 || !isValidAgentId(agentId)) throw bad("agent id");
  if (!isArchiveKey(archiveKey, agentId)) throw bad("archive key");
  if (!Array.isArray(files) || !Array.isArray(symlinks) || files.length + symlinks.length > MAX_PACK_ENTRIES) throw bad("entries");
  if (typeof bundle !== "number" || !Number.isSafeInteger(bundle) || bundle < 0) throw bad("bundle size");
  if (typeof from !== "object" || from === null || !isLine((from as Record<string, unknown>).machine) ||
      !isLine((from as Record<string, unknown>).worktree)) throw bad("origin");
  const seen = new Set<string>();
  const add = (path: unknown): string => {
    if (!isSafeRetirementRelativePath(path) || path.length > MAX_TEXT) throw bad("path");
    // Distinct on a case-insensitive volume too.
    if (seen.has(path.toLowerCase())) throw bad("repeated path");
    seen.add(path.toLowerCase());
    return path;
  };
  const parsedFiles = files.map(file => {
    if (typeof file !== "object" || file === null) throw bad("file");
    const { path, size, mode } = file as Record<string, unknown>;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
        typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw bad("file");
    return { path: add(path), size, mode };
  });
  const parsedLinks = symlinks.map(link => {
    if (typeof link !== "object" || link === null) throw bad("symlink");
    const { path, target } = link as Record<string, unknown>;
    if (!isLine(target)) throw bad("symlink target");
    return { path: add(path), target };
  });
  // Nothing is written below a symlink (a parent folder that is a link would
  // send the write elsewhere), nor below a file.
  const leaves = new Set([...parsedFiles, ...parsedLinks].map(entry => entry.path.toLowerCase()));
  for (const entry of [...parsedFiles, ...parsedLinks]) {
    const parts = entry.path.toLowerCase().split("/");
    for (let n = 1; n < parts.length; n++) if (leaves.has(parts.slice(0, n).join("/"))) throw bad("path below a file or symlink");
  }
  return { version: 1, agentId, archiveKey, files: parsedFiles, symlinks: parsedLinks, bundle,
    from: from as MovePackHeader["from"], running };
}

/**
 * Unpack `packFile` into `destDir`, which must not exist, and its bundle (if
 * any) into `bundleOut`. Files are written first, into folders made here,
 * and symlinks last, so no write follows one.
 */
export async function unpackArchive(packFile: string, destDir: string, bundleOut: string): Promise<MovePackHeader> {
  const pack = await open(packFile, "r");
  try {
    const total = (await pack.stat()).size;
    const length = Buffer.alloc(4);
    if ((await pack.read(length, 0, 4, 0)).bytesRead !== 4) throw new Error("Malformed move pack: too short");
    const headerLength = length.readUInt32BE();
    if (headerLength > MAX_PACK_HEADER_BYTES || 4 + headerLength > total) throw new Error("Malformed move pack: header length");
    const headerBytes = Buffer.alloc(headerLength);
    await pack.read(headerBytes, 0, headerLength, 4);
    let raw: unknown;
    try { raw = JSON.parse(headerBytes.toString("utf8")); } catch { throw new Error("Malformed move pack: header"); }
    const header = parsePackHeader(raw);
    if (4 + headerLength + header.files.reduce((sum, file) => sum + file.size, 0) + header.bundle !== total) {
      throw new Error("Malformed move pack: its size does not match its header");
    }
    await mkdir(destDir, { mode: 0o700 });
    let at = 4 + headerLength;
    const copyOut = async (target: string, size: number, mode: number) => {
      const out = await open(target, "wx", 0o600);
      try {
        // The permission bits the file had (no set-id or sticky bits), whatever the umask.
        await out.chmod(mode);
        const buffer = Buffer.alloc(64 * 1024);
        let left = size;
        while (left > 0) {
          const { bytesRead } = await pack.read(buffer, 0, Math.min(buffer.length, left), at);
          if (bytesRead === 0) throw new Error("Malformed move pack: truncated");
          await writeWhole(out, buffer.subarray(0, bytesRead));
          at += bytesRead;
          left -= bytesRead;
        }
      } finally { await out.close(); }
    };
    for (const file of header.files) {
      const target = join(destDir, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await copyOut(target, file.size, file.mode);
    }
    if (header.bundle > 0) await copyOut(bundleOut, header.bundle, 0o600);
    for (const link of header.symlinks) {
      const target = join(destDir, link.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await symlink(link.target, target);
    }
    return header;
  } finally { await pack.close(); }
}

// ── The machine that has the agent ───────────────────────────────────────────

export interface MoveExportRequest { repo: string; id: string; shared: string }

/** A packed agent, ready to send, and how to restore it here if the move fails. */
export interface ExportedAgent {
  archiveKey: string;
  /** Whether the agent was running here: a rehire, there or here again, keeps it paused when it was not. */
  running: boolean;
  file: string;
  size: number;
  sha256: string;
  dir: string;
  cleanup(): Promise<void>;
}

/** What can stop an export before it changes anything, and what hears it is still at work. */
export interface ExportOptions {
  signal?: AbortSignal;
  setTimer?: Timer;
  /** Throws when the move may no longer go ahead (the CLI gone, the pairing ended): asked right before the agent is stopped. */
  allowed?: () => Promise<void>;
  /** Called every {@link MOVE_HEARTBEAT_MS} until the export is packed. */
  onBeat?: () => unknown;
}

/**
 * Pause agent `id` of registered repo `repo` (a Claude agent) and pack a
 * retirement's archive of it (`snapshot`), the transcript of the session a
 * rehire resumes, and a bundle of its HEAD's commits after `shared`. The
 * agent itself stays here, paused: it is retired only once it landed on the
 * other machine (`retireMovedAgent`). The move check runs again first, then
 * the agent is stopped, so nothing it writes misses the snapshot. A failure
 * before the pack is made resumes it here before it is reported.
 */
export async function exportForMove(request: MoveExportRequest, deps: MoveAgentDeps, options: ExportOptions = {}): Promise<ExportedAgent> {
  const stopBeat = heartbeat(options.setTimer, options.onBeat);
  try { return await exportAgent(request, deps, options); } finally { stopBeat(); }
}

async function exportAgent(request: MoveExportRequest, deps: MoveAgentDeps, { signal, allowed }: ExportOptions): Promise<ExportedAgent> {
  const repo = await registeredRepo(deps, request.repo, signal);
  const { agent } = await deps.resolveAgent(request.id, repo);
  if (!agent || agent.id !== request.id) throw new Error(`Agent not found: ${request.id}`);
  if (agent.metadataError) throw new Error(`The metadata of ${agent.id} could not be read`);
  const cli = metadataCli(agent.meta.model);
  if (cli !== "claude") throw new Error(`Only Claude agents can move; ${agent.id} runs ${cli ?? "an unknown CLI"}`);
  // The CLI's check is seconds old: the agent may have spawned a child since.
  const findings = await deps.checkSource(agent, signal);
  if (findings.problems.length) throw new Error(`${agent.id} cannot move: ${findings.problems.join("; ")}`);
  await allowed?.();
  signal?.throwIfAborted();

  // Stopped before the snapshot: a commit or edit after it would not travel.
  // Whether it runs is its tmux session's being there: a paused agent stays paused.
  const wasRunning = await deps.isRunning(agent).catch(() => true);
  /** Undo the stop, when nothing was retired: the agent is still here, its worktree intact. */
  const resumeHere = async (): Promise<string> => {
    if (!wasRunning) return `${agent.id} is stopped where it was, as it was before`;
    const current = (await deps.resolveAgent(agent.id, repo).catch(() => ({ agent: null }))).agent ?? agent;
    const resumed = await deps.resume(current).catch(failed);
    return resumed.ok ? `${agent.id} was resumed where it was`
      : `${agent.id} is stopped where it was (${resumed.stderr || resumed.stdout}): ib resume ${agent.id} there restores it`;
  };
  if (wasRunning) {
    // Its pane's scrollback, which the retirement archives when it finds the pane.
    await deps.capturePane(agent).catch(() => {});
    const paused = await deps.pause(agent).catch(failed);
    if (!paused.ok) {
      // The stop can fail part way, with Claude and tmux already gone.
      const running = await deps.isRunning(agent).catch(() => true);
      throw new Error(`Could not stop ${agent.id} to move it: ${paused.stderr || paused.stdout}; ` +
        (running ? `${agent.id} is still running where it was` : await resumeHere()));
    }
  }
  const stopped = (await deps.resolveAgent(agent.id, repo)).agent ?? agent;
  const sourceWorktree = join(runtimeNames.agentDir(repo.path, agent.id), "repo");
  // A retirement keeps HEAD, the worktree's diff against it and its untracked
  // files: work held anywhere else would be lost, so it stops the move.
  const uncarried = await deps.worktreeProblems(sourceWorktree, agent.id).catch(() => null);
  if (uncarried === null) throw new Error(`Could not read the state of ${agent.id}'s worktree; ${await resumeHere()}`);
  if (uncarried.length) throw new Error(`${agent.id} cannot move: ${uncarried.join("; ")}; ${await resumeHere()}`);
  let transcript: string | undefined;
  try {
    // Found now, with Claude stopped: the session as it ends here.
    transcript = await deps.findTranscript(stopped.meta, sourceWorktree);
  } catch { /* reported below */ }
  if (!transcript) throw new Error(`The Claude session of ${agent.id} was not found on this machine; ${await resumeHere()}`);
  // Last, right before the snapshot: a cancel while it stopped or was
  // checked resumes it.
  try {
    await allowed?.();
    signal?.throwIfAborted();
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}; ${await resumeHere()}`, { cause: err });
  }

  let dir: string | undefined;
  let snapshot: AgentArchiveSnapshot | undefined;
  try {
    dir = await bundleScratch(repo.path);
    const folder = join(dir, "archive");
    snapshot = await deps.snapshot(stopped, folder);
    // Its queued messages, scheduled ones included: retiring it here would drop them.
    await packQueue(deps, stopped, folder, await deps.machineName());
    const bundleFile = join(dir, "bundle");
    let bundled = false;
    if (snapshot.manifest.worktree && snapshot.manifest.headRef) {
      const created = await createAgentBundle(deps.run, repo.path, agent.id, request.shared, bundleFile, signal, snapshot.manifest.headRef);
      bundled = !created.empty;
    }
    // File `0`: the peer link streams a staged body by its index.
    const file = join(dir, "0");
    const from = { machine: await deps.machineName(), worktree: sourceWorktree };
    const { size } = await packArchive(folder, bundled ? bundleFile : null,
      { agentId: agent.id, archiveKey: snapshot.archiveKey, from, running: wasRunning }, file, { "transcript.jsonl": transcript });
    const handle = await open(file, "r");
    let sha256: string;
    try { sha256 = await hashFile({ handle, size }, signal); } finally { await handle.close(); }
    const scratch = dir;
    return { archiveKey: snapshot.archiveKey, running: wasRunning, file, size, sha256, dir: scratch, cleanup: () => removeScratch(scratch) };
  } catch (err) {
    if (dir) void removeScratch(dir);
    // Nothing was sent: the agent is resumed here, as it was.
    throw new Error(`${err instanceof Error ? err.message : String(err)}; ${await resumeHere()}`, { cause: err });
  } finally {
    // The archive is packed (or given up): the retained ref and payload go.
    await snapshot?.release().catch(() => {});
  }
}

/**
 * Where a move that did not land leaves its agent: paused on the machine it
 * was on (`machine`, null for this one), or stopped there as it was.
 */
export function pausedText(id: string, machine: string | null, running: boolean): string {
  const where = machine === null ? "here" : `on ${machine}`;
  return running
    ? `${id} is paused ${where}: ib resume ${id}${machine === null ? "" : ` on ${machine}`} starts it, or move it again`
    : `${id} is stopped ${where}, as it was: move it again when you like`;
}

// ── The machine that receives it ─────────────────────────────────────────────

export interface MoveImportRequest { repo: string; id: string; archiveKey: string; shared: string }

/** The frame header of a pushed pack: its body follows, `size` bytes with this SHA-256. */
export interface MoveImportHeader extends MoveImportRequest { op: typeof MOVE_IMPORT_OP; size: number; sha256: string }

const isRepoName = (value: unknown): value is string => isStoredRepoName(value) && !value.includes("\0");
const isAgentId = (value: unknown): value is string => typeof value === "string" && value.length <= 255 && isValidAgentId(value);
const isCommit = (value: unknown): value is string => typeof value === "string" && OBJECT_ID.test(value);

/** A move the CLI hands to this machine's ib watch: push this machine's agent, or pull the paired machine's. */
export type MoveAgentRequest = MoveExportRequest & { direction: "push" | "pull" };

export function parseMoveAgentRequest(raw: Record<string, unknown>): MoveAgentRequest {
  const { direction } = raw;
  if (direction !== "push" && direction !== "pull") throw new Error("Unknown move direction");
  return { direction, ...parseMoveExportRequest(raw) };
}

/** A `move-export` request, from the link or the CLI's handoff. */
export function parseMoveExportRequest(raw: Record<string, unknown>): MoveExportRequest {
  const { repo, id, shared } = raw;
  if (!isRepoName(repo)) throw new Error("Invalid repo registry name");
  if (!isAgentId(id)) throw new Error("Invalid agent id");
  if (!isCommit(shared)) throw new Error("Invalid shared commit");
  return { repo, id, shared };
}

/** A pushed pack's header, every field checked before any body is read. */
export function parseMoveImportHeader(value: unknown): MoveImportHeader {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Malformed move-import header");
  const raw = value as Record<string, unknown>;
  const { op, archiveKey, size, sha256 } = raw;
  const request = parseMoveExportRequest(raw);
  if (op !== MOVE_IMPORT_OP || !isArchiveKey(archiveKey, request.id) || typeof size !== "number" || !Number.isSafeInteger(size) ||
      size < 1 || size > MAX_MOVE_PACK_BYTES || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Malformed move-import header");
  }
  return { op, ...request, archiveKey, size, sha256 };
}

/** What a move reports, as a reply or the handoff's output gives it; null when malformed. */
export function parseImportedAgent(raw: Record<string, unknown>): ImportedAgent | null {
  const { message, resumed, stopped, paused, warnings } = raw;
  if (typeof message !== "string" || typeof resumed !== "boolean" || !Array.isArray(warnings) ||
      !warnings.every(line => typeof line === "string") || (stopped !== undefined && typeof stopped !== "string") ||
      (paused !== undefined && paused !== true)) return null;
  return { message, resumed, ...stopped !== undefined && { stopped }, ...paused && { paused }, warnings: warnings as string[] };
}

/**
 * The receiving machine's side of a push: the header's repo must be
 * registered here once; the pack is checked, `received` is called (the
 * sender's wait then starts again), and the agent is imported and rehired
 * only while the pairing still holds. `phaseDone` runs between the import's
 * phases, as for a bundle, and `beat` every {@link MOVE_HEARTBEAT_MS} while
 * it imports.
 */
export async function receiveMoveImport(header: MoveImportHeader, body: FileBodyStream, options: FileBodyOptions,
  stillPaired: () => Promise<boolean>, deps: MoveAgentDeps, received?: () => Promise<void>,
  phaseDone?: () => Promise<void>, beat?: () => unknown): Promise<ImportedAgent> {
  const scratch = await prepareScratch(deps, header.repo, header.id, options.signal, options.setTimer);
  return receiveBundleFile(scratch, header.size, header.sha256, body, options, async file => {
    await received?.();
    return importMovedAgent(file, header, deps, {
      signal: options.signal, setTimer: options.setTimer, onPhase: phaseDone, onBeat: beat, scratchDir: scratch.dir,
      allowed: async () => { if (!await stillPaired()) throw new Error("Machine is no longer paired"); },
    });
  });
}

/**
 * What a move left on the receiving machine. `resumed` false: rehired, but
 * stopped there, for the reason `stopped` gives (with what starts it).
 */
export interface ImportedAgent { message: string; resumed: boolean; stopped?: string; paused?: boolean; warnings: string[] }

/** A file of the unpacked archive that the import reads: a regular file of a sane size, never a link. */
async function readRecord(dir: string, name: string): Promise<string | null> {
  const info = await lstat(join(dir, name)).catch(() => null);
  if (!info) return null;
  if (!info.isFile() || info.size > MAX_RECORD_BYTES) throw new Error(`Malformed move pack: ${name}`);
  return readFile(join(dir, name), "utf8");
}

/** Replace a record of the unpacked archive (its packed mode may not let it be written). */
async function rewriteRecord(dir: string, name: string, value: unknown): Promise<void> {
  await rm(join(dir, name), { force: true });
  await writeFile(join(dir, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o644 });
}



/**
 * Place the moved agent's archive (pack `packFile`) in registered repo
 * `repo`, under a new archive key from this machine's clock, and rehire it
 * here from exactly that archive. Nothing stays behind when it fails before
 * the agent exists here.
 */
export async function importMovedAgent(packFile: string, request: MoveImportRequest, deps: MoveAgentDeps,
  options: {
    signal?: AbortSignal; setTimer?: Timer; allowed?: () => Promise<void>;
    /** Called between the import's phases (storing the commits, then the rehire): each has its own wait. */
    onPhase?: () => unknown;
    /** Called every {@link MOVE_HEARTBEAT_MS} until the import is done. */
    onBeat?: () => unknown;
    /**
     * The scratch folder the pack was received into, which the import works
     * in and its caller removes: a new one would sweep old scratch folders,
     * and a pack that took long to arrive can look old.
     */
    scratchDir?: string;
  } = {}): Promise<ImportedAgent> {
  const stopBeat = heartbeat(options.setTimer, options.onBeat);
  try { return await importAgent(packFile, request, deps, options); } finally { stopBeat(); }
}

async function importAgent(packFile: string, request: MoveImportRequest, deps: MoveAgentDeps,
  options: { signal?: AbortSignal; setTimer?: Timer; allowed?: () => Promise<void>; onPhase?: () => unknown; scratchDir?: string }): Promise<ImportedAgent> {
  const { signal } = options;
  const allowed = options.allowed ?? (async () => {});
  const repo = await registeredRepo(deps, request.repo, signal);
  const archiveRoot = runtimeNames.archiveDir(repo.path);
  // This machine's clock, as its own retirements have: rehire takes the newest key.
  const archiveKey = newArchiveKey(request.id);
  const dest = join(archiveRoot, archiveKey);
  if (await lstat(dest).then(() => true, () => false)) throw new Error(`An archive ${archiveKey} is already here; try again`);
  const ownScratch = options.scratchDir === undefined;
  const scratch = options.scratchDir ?? await bundleScratch(repo.path);
  const placed: { transcript?: PlacedTranscript; ref?: string; archive?: string; attachments: string[] } = { attachments: [] };
  let carried: CarriedMessage[] = [];
  let attachments = new Map<string, string>();
  const undo = async () => {
    if (placed.archive) await rm(placed.archive, { recursive: true, force: true }).catch(() => {});
    for (const dir of placed.attachments) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (placed.ref) await deps.run(["git", "-c", "core.hooksPath=/dev/null", "-C", repo.path, "update-ref", "-d", placed.ref]).catch(() => {});
    await placed.transcript?.undo().catch(() => {});
  };
  let rehired: IbCommandResult;
  let manifest: RetirementManifestV1;
  let header: MovePackHeader;
  let policy: { warnings: string[] };
  const worktree = join(runtimeNames.agentDir(repo.path, request.id), "repo");
  const machine = await deps.machineName();
  try {
    // Beside the pack in its scratch folder, where `bundle` is the pack itself.
    const unpacked = join(scratch, "import");
    const bundleFile = join(scratch, "import.bundle");
    header = await unpackArchive(packFile, unpacked, bundleFile);
    if (header.agentId !== request.id || header.archiveKey !== request.archiveKey) throw new Error("The pack is not the archive asked for");
    const parsed = parseRetirementManifest(await readRecord(unpacked, "retirement.json").then(text => text === null ? null : JSON.parse(text), () => null), request.id);
    if (!parsed || parsed.archiveKey !== request.archiveKey) throw new Error(`The archive of ${request.id} has no retirement manifest a rehire reads`);
    manifest = parsed;
    // What rehire reads from the archive is what the pack carried: regular
    // files where it expects them, and nothing reached through a link.
    const packed = new Set(header.files.map(file => file.path));
    const linked = new Set(header.symlinks.map(link => link.path));
    // A retirement keeps symlinks only among the untracked files: one anywhere
    // else would be a folder rehire looks into (`.claude`, say).
    const strayLink = header.symlinks.find(link => !link.path.startsWith("untracked/"));
    if (strayLink) throw new Error(`Malformed move pack: ${strayLink.path}`);
    if (!manifest.worktree || !packed.has("worktree.patch")) throw new Error(`Only agents with their own worktree can move; the archive of ${request.id} has none`);
    for (const path of manifest.untrackedFiles) {
      if (!packed.has(`untracked/${path}`) && !linked.has(`untracked/${path}`)) throw new Error(`Malformed move pack: untracked/${path}`);
    }
    if (await readRecord(unpacked, "meta.json") === null) throw new Error(`The archive of ${request.id} has no metadata a rehire reads`);
    const { meta } = await readAgentMeta(unpacked);
    if (!meta || meta.id !== request.id) throw new Error(`The archive of ${request.id} has no metadata a rehire reads`);
    if (metadataCli(meta.model) !== "claude") throw new Error(`Only Claude agents can move; ${request.id} does not run claude`);
    if (meta.worktree === false) throw new Error(`Only agents with their own worktree can move; ${request.id} has none`);
    if (!isMovableTypeName(meta.agentType)) throw new Error(`${request.id} has no agent type to derive its sandbox from here`);
    if (typeof meta.session_id !== "string" || !isValidSessionId(meta.session_id) || meta.session_id.length > 128) {
      throw new Error(`${request.id} has no Claude session to resume`);
    }
    if (!packed.has("transcript.jsonl")) throw new Error(`The pack of ${request.id} has no Claude session`);
    carried = await readCarriedQueue(unpacked, request.id);

    // Its commits: the retained HEAD must be here, from the bundle or already.
    const headRef = runtimeNames.retiredHeadRef(archiveKey);
    const gitHead = manifest.gitHead!;
    if (header.bundle > 0) {
      await withinPhaseDeadline(`Storing the commits of ${request.id}`, stopping => storeAgentBundle(deps.run, repo.path, request.id, bundleFile, {
        ref: manifest.headRef!, expectedHead: gitHead, shared: request.shared, allowed,
      }, stopping), signal, options.setTimer);
    } else if (!await hasCommit(deps.run, repo.path, gitHead, signal)) {
      throw new Error(`The commits of ${request.id} are not all here (head ${gitHead.slice(0, 10)})`);
    }

    // What names the other machine, or ties the agent to what stayed there.
    const derived = await deps.derivePolicy(meta.agentType, repo.path);
    if ("error" in derived) throw new Error(`The sandbox of ${request.id} cannot be derived here: ${derived.error}`);
    policy = derived;
    const sessionId = meta.session_id;
    const projectDir = join(deps.claudeHome(), "projects",
      encodeClaudeProjectPath(join(await realpath(repo.path), runtimeNames.RUNTIME_DIR_NAME, "agents", request.id, "repo")));
    const transcript = join(projectDir, `${sessionId}.jsonl`);
    const rewritten: AgentMeta = {
      ...meta,
      tmux_session: runtimeNames.tmuxSessionName(await deps.repoId(repo.path), request.id),
      queue_key: `${machine}/${repo.name}/${request.id}`,
      // The manager and the spawner stay behind: hooks and the watchdog would route to them here.
      manager: null,
      claude_pid: "",
      sandbox: derived.sandbox,
      paths: derived.paths,
      transcript: { sessionId, path: transcript },
    };
    // Approved paths name the other machine's files; the policy above starts from the type alone.
    delete rewritten.grants;
    delete rewritten.spawned_by;
    delete rewritten.shared_checkout_manager;
    delete rewritten.sandbox_proxy_port;
    delete rewritten.sandbox_proxy_pid;
    delete rewritten.watchdog_pid;
    // Teams are this machine's own: one of the same name here is not the agent's.
    const rewrittenManifest: RetirementManifestV1 = { ...manifest, archiveKey, repoPath: repo.path, headRef, prunedTeams: [] };
    await rewriteRecord(unpacked, "meta.json", rewritten);
    await rewriteRecord(unpacked, "retirement.json", rewrittenManifest);

    await options.onPhase?.();
    await allowed();
    signal?.throwIfAborted();
    // The Claude session, where Claude looks for it from the new worktree.
    placed.transcript = await placeTranscript(join(unpacked, "transcript.jsonl"), transcript, sessionId);
    // Its queued messages' attachments, where attachments are read from; the
    // messages are queued once it is rehired. Neither stays in the archive.
    attachments = await placeQueueAttachments(join(unpacked, QUEUE_ATTACHMENTS), placed.attachments, deps.attachmentRoot ?? "/tmp");
    await rm(join(unpacked, QUEUE_ATTACHMENTS), { recursive: true, force: true });
    await rm(join(unpacked, QUEUE_RECORD), { force: true });
    await keepIncomingRef(deps.run, repo.path, request.id, gitHead, headRef);
    placed.ref = headRef;
    await mkdir(archiveRoot, { recursive: true });
    await rename(unpacked, dest);
    placed.archive = dest;

    const folder = runtimeNames.agentDir(repo.path, request.id);
    const existed = await lstat(folder).then(() => true, () => false);
    rehired = await deps.rehire(request.id, { repoPath: repo.path, archiveKey, resume: header.running }).catch(failed);
    // Reconstructed, but it did not start: the agent is here, stopped. So is
    // one whose rehire failed once the agent's metadata was in a folder that
    // was not there before: it landed (a bare folder is not enough).
    if (!rehired.ok && !isReconstructed(rehired, request.id)) {
      if (existed || !await lstat(join(folder, "meta.json")).then(() => true, () => false)) {
        throw new Error(`Could not rehire ${request.id} here: ${rehired.stderr || rehired.stdout}`);
      }
      rehired = { ...rehired, stdout: `Reconstructed stopped agent '${request.id}' from ${archiveKey}`, stderr: rehired.stderr || "it did not start" };
    }
  } catch (err) {
    await undo();
    throw err;
  } finally {
    if (ownScratch) void removeScratch(scratch);
    else for (const name of ["import", "import.bundle"]) void rm(join(scratch, name), { recursive: true, force: true }).catch(() => {});
  }

  // The agent exists here now: nothing after this may undo the move.
  await placed.transcript?.done().catch(() => {});
  // Its carried commits now have a branch: the hidden ref has no job left.
  await dropIncomingRef(deps, repo.path, request.id, manifest.gitHead!).catch(() => {});
  await deps.notify(request.id, repo.path,
    `You were moved from ${header.from.machine} to ${machine}. Your worktree is now ${worktree} (it was ${header.from.worktree}): ` +
    "paths under the old worktree in earlier messages are under the new one now.").catch(() => {});
  // What deriving its sandbox policy here warned of concerns its type's
  // settings, not this move: the agent's log keeps it, the move says nothing.
  for (const warning of policy.warnings) {
    await logAgent(runtimeNames.agentDir(repo.path, request.id), `Warning: sandbox policy derived after a move here: ${warning}`).catch(() => {});
  }
  const warnings = rehired.stderr ? rehired.stderr.split("\n").filter(Boolean) : [];
  // Its queued messages, scheduled ones included, into its queue here.
  if (carried.length) {
    const { agent } = await deps.resolveAgent(request.id, repo).catch(() => ({ agent: null }));
    let failedCount = 0;
    let why = agent ? "" : "the agent was not found here";
    for (const message of carried) {
      if (!agent) { failedCount++; continue; }
      try {
        await deps.enqueueMoved(agent, { ...message, message: relocated(message.message, attachments, header.from.worktree, worktree,
          deps.attachmentRoot ?? "/tmp") });
      } catch (err) { failedCount++; why = err instanceof Error ? err.message : String(err); }
    }
    if (failedCount) warnings.push(`${failedCount} of the ${carried.length} queued messages of ${request.id} could not be queued here: ${why}`);
  }
  const paused = isPausedRehire(rehired, request.id);
  return {
    message: rehired.stdout || `Rehired agent: ${request.id}`, resumed: rehired.ok && !paused,
    ...!rehired.ok && { stopped: stoppedReason(rehired, request.id) }, ...paused && { paused: true }, warnings,
  };
}

/** A transcript the import put in place: `undo` puts back what was there, `done` lets go of it. */
interface PlacedTranscript { undo(): Promise<void>; done(): Promise<void> }

/**
 * Put session `sessionId`'s transcript `source` at `target`. A copy of the
 * same session already there (this machine's, from before the agent moved
 * away) is replaced when `source` continues it, and kept aside until the
 * move is done. Any other file there is refused.
 */
async function placeTranscript(source: string, target: string, sessionId: string): Promise<PlacedTranscript> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await lstat(target).catch(() => null);
  if (existing === null) {
    await copyFile(source, target, constants.COPYFILE_EXCL);
    return { undo: () => rm(target, { force: true }), done: async () => {} };
  }
  if (!existing.isFile() || !await continues(target, source)) throw new Error(`A different Claude session ${sessionId} is already here`);
  if (existing.size === (await lstat(source)).size) return { undo: async () => {}, done: async () => {} };
  // Hidden names that do not end in .jsonl: Claude lists neither.
  const tag = randomUUID();
  const incoming = join(dir, `.${sessionId}.jsonl.ib-move-${tag}`);
  const earlier = join(dir, `.${sessionId}.jsonl.ib-move-before-${tag}`);
  await copyFile(source, incoming, constants.COPYFILE_EXCL);
  try {
    await rename(target, earlier);
  } catch (err) {
    await rm(incoming, { force: true });
    throw err;
  }
  try {
    await rename(incoming, target);
  } catch (err) {
    await rename(earlier, target).catch(() => {});
    await rm(incoming, { force: true });
    throw err;
  }
  return { undo: () => rename(earlier, target), done: () => rm(earlier, { force: true }) };
}

/** Whether file `longer` starts with every byte of file `shorter` (an append-only transcript that grew). */
async function continues(shorter: string, longer: string): Promise<boolean> {
  const [a, b] = await Promise.all([open(shorter, "r"), open(longer, "r")]);
  try {
    const [sizeA, sizeB] = [(await a.stat()).size, (await b.stat()).size];
    if (sizeA > sizeB) return false;
    const bufA = Buffer.alloc(64 * 1024);
    const bufB = Buffer.alloc(64 * 1024);
    for (let at = 0; at < sizeA;) {
      const want = Math.min(bufA.length, sizeA - at);
      const [readA, readB] = await Promise.all([a.read(bufA, 0, want, at), b.read(bufB, 0, want, at)]);
      if (readA.bytesRead !== want || readB.bytesRead !== want || !bufA.subarray(0, want).equals(bufB.subarray(0, want))) return false;
      at += want;
    }
    return true;
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

/** The word that a pull landed (`move-landed`): the machine it came from retires its paused copy. */
export interface MoveLandedRequest { repo: string; id: string; archiveKey: string }

export function parseMoveLandedRequest(raw: Record<string, unknown>): MoveLandedRequest {
  const { repo, id, archiveKey } = raw;
  if (!isRepoName(repo)) throw new Error("Invalid repo registry name");
  if (!isAgentId(id)) throw new Error("Invalid agent id");
  if (!isArchiveKey(archiveKey, id)) throw new Error("Invalid archive key");
  return { repo, id, archiveKey };
}

/** Whether a move's paused copy was retired here, and what `ib retire` said or why it was not. */
export interface RetiredCopy { retired: boolean; detail: string }

/**
 * Beside the archive of a paused copy retired once it moved away: where it
 * went, and the session the move carried. That session is counted where it
 * went, so usage here leaves it out (`src/usage`).
 */
export const MOVED_RECORD = "moved.json";

/**
 * Retire the paused copy of agent `id` of registered repo `repo` that a move
 * left here, once the agent landed on the other machine: an ordinary
 * retirement, whose archive stays here. Not one that is running again (it
 * was resumed meanwhile), nor one that is gone.
 */
export async function retireMovedAgent(request: { repo: string; id: string }, deps: MoveAgentDeps, movedTo: string): Promise<RetiredCopy> {
  const repo = await registeredRepo(deps, request.repo);
  const { agent } = await deps.resolveAgent(request.id, repo).catch(() => ({ agent: null }));
  if (!agent || agent.id !== request.id) return { retired: false, detail: `${request.id} is no longer here` };
  if (await deps.isRunning(agent).catch(() => true)) return { retired: false, detail: `${request.id} is running here again` };
  const { result, archiveKey } = await deps.retire(agent).catch(err => ({ result: failed(err), archiveKey: null }));
  if (!result.ok) return { retired: false, detail: (result.stderr || result.stdout).trim() || "ib retire failed" };
  // Best effort: without it, usage here also counts the session it took with it.
  if (archiveKey) {
    const record = { version: 1, machine: movedTo, movedAt: new Date().toISOString(), sessionId: agent.meta.session_id || null };
    await writeFile(join(runtimeNames.archiveDir(repo.path), archiveKey, MOVED_RECORD), JSON.stringify(record) + "\n").catch(() => {});
  }
  return { retired: true, detail: result.stdout.trim() };
}

/**
 * What a retirement of agent `id` would not carry, from `git status
 * --porcelain=v2 -z --branch --ignore-submodules=none` in its worktree. A
 * retirement keeps HEAD (and deletes `agent/<id>`), the diff of the files
 * against HEAD, and the untracked files. So it loses: commits on
 * `agent/<id>` when HEAD is elsewhere (a rebase stops detached), unmerged
 * entries, staged content that differs from the file, and anything about a
 * submodule (its pointer, staged or not, and the work inside it).
 */
export function uncarriedWork(porcelain: string, id: string,
  /** Paths deleted from the index whose files are still there (a `git rm --cached`): staged state the diff would lose. */
  keptAfterUnstage: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = [];
  const unmerged: string[] = [];
  const staged: string[] = [];
  const submodules: string[] = [];
  const fields = porcelain.split("\0");
  for (let at = 0; at < fields.length; at++) {
    const entry = fields[at]!;
    if (entry.startsWith("# branch.head ")) {
      const head = entry.slice("# branch.head ".length);
      if (head !== `agent/${id}`) {
        problems.push(`its worktree is on ${head === "(detached)" ? "a detached HEAD" : head}, not agent/${id}: a retirement keeps only HEAD`);
      }
      continue;
    }
    const parts = entry.split(" ");
    // The path follows a fixed number of fields: 8 for a change, 9 for a rename (its old path is the next entry), 10 for a conflict.
    const before = parts[0] === "1" ? 8 : parts[0] === "2" ? 9 : parts[0] === "u" ? 10 : null;
    if (before === null) continue;
    if (parts[0] === "2") at++;
    const path = parts.slice(before).join(" ");
    const xy = parts[1] ?? "..";
    const sub = parts[2] ?? "N...";
    if (parts[0] === "u") unmerged.push(path);
    else if (sub.startsWith("S") && (sub !== "S..." || xy !== "..")) submodules.push(path);
    else if (!sub.startsWith("S") && ((xy[0] !== "." && xy[1] !== ".") || (xy[0] === "D" && keptAfterUnstage.has(path)))) staged.push(path);
  }
  if (unmerged.length) problems.push(`it has unmerged files (${unmerged.join(", ")})`);
  if (staged.length) {
    problems.push(`it has staged changes that differ from the files (${staged.join(", ")}), which a retirement does not keep: commit or unstage them`);
  }
  if (submodules.length) {
    problems.push(`a move does not carry changes to submodules (${submodules.join(", ")}): commit and push them in the submodule, ` +
      "then commit the new submodule commit in the agent's worktree");
  }
  return problems;
}

/** The paths a porcelain v2 status lists as deleted from the index (`D` staged). */
export function indexDeletions(porcelain: string): string[] {
  const deleted: string[] = [];
  const fields = porcelain.split("\0");
  for (let at = 0; at < fields.length; at++) {
    const parts = fields[at]!.split(" ");
    if (parts[0] === "2") at++;
    if (parts[0] === "1" && parts[1]?.[0] === "D") deleted.push(parts.slice(8).join(" "));
  }
  return deleted;
}

/**
 * The git operations whose unfinished state a retirement would drop, by
 * what each leaves in the worktree's git folder (the sequencer keeps the
 * rest of a multi-commit cherry-pick or revert once one step is committed).
 */
const UNFINISHED = [["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"], ["MERGE_HEAD", "a merge"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"], ["REVERT_HEAD", "a revert"], ["sequencer", "a cherry-pick or revert"]] as const;

/**
 * {@link MoveAgentDeps.worktreeProblems} with `run` (git): the status, the
 * unfinished operations, tracked files present but marked assume-unchanged
 * or skip-worktree (their edits are hidden from the retirement's diff; a
 * sparse checkout's absent files are fine), and each initialized
 * submodule's commits (HEAD, branches, stash) that no remote-tracking ref
 * has: its repository leaves with the worktree.
 */
export async function readWorktreeProblems(run: MoveBundleDeps["run"], worktree: string, id: string): Promise<string[] | null> {
  // Untracked files shown everywhere: a submodule's own `status.showUntrackedFiles=no` would hide its drafts.
  // No optional locks: a check runs it while the agent works, and a status
  // that refreshed the index would take its lock.
  const status = await run(["git", "--no-optional-locks", "-c", "status.showUntrackedFiles=all", "-C", worktree, "status", "--porcelain=v2", "-z",
    "--branch", "--ignore-submodules=none"]);
  if (status.exitCode !== 0) return null;
  const kept = new Set<string>();
  for (const path of indexDeletions(status.stdout)) {
    if (await lstat(join(worktree, path)).then(() => true, () => false)) kept.add(path);
  }
  const problems = uncarriedWork(status.stdout, id, kept);
  const paths = await run(["git", "-C", worktree, "rev-parse", ...UNFINISHED.flatMap(([name]) => ["--git-path", name])]);
  if (paths.exitCode !== 0) return null;
  const found = new Set<string>();
  for (const [n, line] of paths.stdout.trim().split("\n").entries()) {
    if (await lstat(resolve(worktree, line)).then(() => true, () => false)) found.add(UNFINISHED[n]![1]);
  }
  for (const what of found) problems.push(`${what} is unfinished in its worktree`);
  const flagged = await run(["git", "-C", worktree, "ls-files", "-v", "-z"]);
  if (flagged.exitCode !== 0) return null;
  const hidden: string[] = [];
  for (const entry of flagged.stdout.split("\0")) {
    // `h` (and any lowercase tag): assume-unchanged; `S`: skip-worktree.
    const tag = entry[0];
    if (!tag || entry[1] !== " " || !(tag === "S" || (tag >= "a" && tag <= "z"))) continue;
    const path = entry.slice(2);
    if (await lstat(join(worktree, path)).then(() => true, () => false)) hidden.push(path);
  }
  if (hidden.length) {
    problems.push(`its tracked files ${hidden.join(", ")} are marked assume-unchanged or skip-worktree, which hides their edits from a retirement: ` +
      "clear the marks (git update-index --no-assume-unchanged / --no-skip-worktree) and review them first");
  }
  // Every stash entry (a --glob would miss refs/stash itself), HEAD and the
  // branches. A failed git fails the whole scan, rather than reading as none.
  const local = await run(["git", "-C", worktree, "submodule", "foreach", "--quiet", "--recursive",
    'stashes=$(git stash list --format=%H) || exit 1; ' +
    'out=$(git rev-list -n 1 HEAD --branches $stashes --not --remotes) || exit 1; test -z "$out" || echo "$displaypath"']);
  if (local.exitCode !== 0) return null;
  const only = local.stdout.split("\n").filter(Boolean);
  if (only.length) {
    problems.push(`submodules hold commits no remote has (${only.join(", ")}: on HEAD, a branch or a stash), which leave with the worktree: ` +
      "push or drop them first");
  }
  return problems;
}

/** Delete `refs/itsybitsy/incoming/<id>` when the head it keeps is `head` or in its history. Best effort. */
async function dropIncomingRef(deps: Pick<MoveAgentDeps, "run">, repoPath: string, id: string, head: string): Promise<void> {
  const ref = incomingCommitsRef(id);
  const kept = (await deps.run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", ref])).stdout.trim();
  if (!OBJECT_ID.test(kept)) return;
  if (kept !== head && await isAncestor(deps.run, repoPath, kept, head) !== 0) return;
  await deps.run(["git", "-c", "core.hooksPath=/dev/null", "-C", repoPath, "update-ref", "-d", ref, kept]).catch(() => {});
}


/** This machine's dependencies for a move, loaded on use: retiring and rehiring pull in most of ib. */
export async function localMoveAgentDeps(): Promise<MoveAgentDeps> {
  const [{ localMoveCheckDeps, checkMoveSource }, ib, lifecycle, { readMachineName }, { getRepoId }, { userHome }, { sameRepoPath }, outbox] = await Promise.all([
    import("./move-check"), import("../ib-commands"), import("../agent-lifecycle"), import("../machine-name"), import("../repo-id"),
    import("../home"), import("../repo-identity"), import("../outbox"),
  ]);
  const check = await localMoveCheckDeps();
  return {
    listRepos: check.listRepos,
    resolveAgent: check.resolveAgent,
    run: check.run,
    checkSource: (agent, signal) => checkMoveSource(agent, check, signal),
    isRunning: async agent => (await check.run(["tmux", "has-session", "-t", tmuxSessionTarget(agent.meta.tmux_session)])).exitCode === 0,
    capturePane: async agent => {
      await lifecycle.captureTmuxOutputToFile(agent.meta.tmux_session, join(runtimeNames.agentDir(agent.repoPath, agent.id), "output.log"));
    },
    pause: agent => ib.pauseAgent(agent),
    resume: agent => ib.resumeAgent(agent),
    findTranscript: check.findTranscript,
    readQueue: async agent => outbox.readOutbox(outbox.agentOutboxDir(agent)),
    enqueueMoved: async (agent, message) => { await outbox.enqueueOutbox(outbox.agentOutboxDir(agent), message, agent.meta.queue_key); },
    worktreeProblems: (worktree, id) => readWorktreeProblems(check.run, worktree, id),
    snapshot: (agent, folder) => lifecycle.snapshotAgentArchive(agent.repoPath, agent.id,
      agent.storageDir ?? runtimeNames.agentDir(agent.repoPath, agent.id), folder),
    retire: async agent => {
      let archiveKey: string | null = null;
      const result = await ib.retireAgent(agent, { onArchiveKey: key => { archiveKey = key; } });
      return { result, archiveKey };
    },
    rehire: (id, opts) => ib.rehireAgent(id, opts),
    findArchives: lifecycle.findRetiredAgentArchives,
    machineName: readMachineName,
    repoId: getRepoId,
    derivePolicy: ib.deriveTypePolicy,
    claudeHome: () => process.env.CLAUDE_CONFIG_DIR || join(userHome(), ".claude"),
    notify: async (id, repoPath, text) => {
      const repo = (await check.listRepos()).find(entry => sameRepoPath(entry.path, repoPath));
      const { agent } = repo ? await check.resolveAgent(id, repo) : { agent: null };
      if (agent) await ib.sendMessage(agent, text);
    },
  };
}
