import { constants } from "fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile, type FileHandle } from "fs/promises";
import { dirname, join } from "path";
import { metadataCli } from "../agent-cli";
import { isSafeRetirementRelativePath, parseRetirementManifest, type RetiredAgentArchive, type RetirementManifestV1 } from "../agent-lifecycle";
import { readAgentMeta, type Agent, type AgentMeta } from "../agents";
import { encodeClaudeProjectPath } from "../claude-project-name";
import type { IbCommandResult } from "../ib-commands";
import * as runtimeNames from "../runtime-names";
import type { PathsConfig, SandboxConfig } from "../sandbox";
import { isStoredRepoName } from "../registry";
import { isValidAgentId } from "../validation";
import { hashFile } from "./attachment-manifest";
import {
  bundleScratch, prepareScratch, receiveBundleFile, registeredRepo, removeScratch, withinPhaseDeadline, writeWhole,
  type FileBodyStream, type MoveBundleDeps,
} from "./move-bundle";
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

/** The largest pack a move carries: the archive's files and its bundle together. */
export const MAX_MOVE_PACK_BYTES = 512 * 1024 * 1024;
const MAX_PACK_HEADER_BYTES = 4 * 1024 * 1024;
const MAX_PACK_ENTRIES = 100_000;
const MAX_TEXT = 4096;

export interface MovePackHeader {
  version: 1;
  agentId: string;
  archiveKey: string;
  /** Every regular file of the archive, in the order its body follows the header. */
  files: Array<{ path: string; size: number; executable: boolean }>;
  symlinks: Array<{ path: string; target: string }>;
  /** The size of the bundle after the files' bodies; 0 when there is none. */
  bundle: number;
  /** Where the agent lived, for the note it gets after the move. */
  from: { machine: string; worktree: string };
}

export interface MoveAgentDeps extends MoveBundleDeps {
  retire(agent: Agent): Promise<IbCommandResult>;
  rehire(id: string, opts: { repoPath: string; archiveKey: string }): Promise<IbCommandResult>;
  findArchives(repoPath: string, id: string): Promise<RetiredAgentArchive[]>;
  machineName(): Promise<string>;
  repoId(repoPath: string): Promise<string>;
  /** The agent type's sandbox and paths for an agent of `repoPath` (`deriveTypePolicy`). */
  derivePolicy(typeName: string, repoPath: string): Promise<{ sandbox: SandboxConfig; paths: PathsConfig; warnings: string[] } | { error: string }>;
  /** Claude's own folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  claudeHome(): string;
  /** Queue a note to agent `id` of `repoPath`. Best effort. */
  notify(id: string, repoPath: string, text: string): Promise<void>;
}

const isArchiveKey = (value: unknown, id: string): value is string =>
  typeof value === "string" && value.endsWith(`-${id}`) && /^\d{8}-\d{6}-[a-zA-Z0-9_-]+$/.test(value);
const isLine = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT && !/[\0\n\r]/.test(value);

// ── The pack ─────────────────────────────────────────────────────────────────

/**
 * Pack `archiveDir` (its regular files and symlinks; anything else is left
 * out) and `bundleFile` into `out`: a u32 big-endian header length, the JSON
 * header, each file's body in header order, then the bundle.
 */
export async function packArchive(archiveDir: string, bundleFile: string | null,
  about: Pick<MovePackHeader, "agentId" | "archiveKey" | "from">, out: string): Promise<{ size: number }> {
  const files: MovePackHeader["files"] = [];
  const symlinks: MovePackHeader["symlinks"] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const name of (await readdir(join(archiveDir, rel))).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const info = await lstat(join(archiveDir, path));
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) files.push({ path, size: info.size, executable: (info.mode & 0o111) !== 0 });
      else if (info.isSymbolicLink()) symlinks.push({ path, target: await readlink(join(archiveDir, path)) });
    }
  };
  await walk("");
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
    for (const file of files) await copyBody(join(archiveDir, file.path), file.size, handle);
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
  const { version, agentId, archiveKey, files, symlinks, bundle, from } = raw as Record<string, unknown>;
  if (version !== 1) throw bad("unknown version");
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
    const { path, size, executable } = file as Record<string, unknown>;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof executable !== "boolean") throw bad("file");
    return { path: add(path), size, executable };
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
    from: from as MovePackHeader["from"] };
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
      const out = await open(target, "wx", mode);
      try {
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
      await copyOut(target, file.size, file.executable ? 0o755 : 0o644);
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
  file: string;
  size: number;
  sha256: string;
  dir: string;
  cleanup(): Promise<void>;
  /** Rehire the agent here from its archive (a move that did not land). */
  restore(): Promise<IbCommandResult>;
}

/**
 * Retire agent `id` of registered repo `repo` (a Claude agent) and pack its
 * archive with a bundle of its retained HEAD's commits after `shared`. A
 * failure after the retirement rehires it here before it is reported.
 */
export async function exportForMove(request: MoveExportRequest, deps: MoveAgentDeps, signal?: AbortSignal): Promise<ExportedAgent> {
  const repo = await registeredRepo(deps, request.repo, signal);
  const { agent } = await deps.resolveAgent(request.id, repo);
  if (!agent || agent.id !== request.id) throw new Error(`Agent not found: ${request.id}`);
  if (agent.metadataError) throw new Error(`The metadata of ${agent.id} could not be read`);
  const cli = metadataCli(agent.meta.model);
  if (cli !== "claude") throw new Error(`Only Claude agents can move; ${agent.id} runs ${cli ?? "an unknown CLI"}`);
  signal?.throwIfAborted();
  const before = new Set((await deps.findArchives(repo.path, agent.id)).map(archive => archive.archiveKey));
  const retired = await deps.retire(agent);
  if (!retired.ok) throw new Error(retired.stderr || retired.stdout || `Could not retire ${agent.id}`);
  const made = (await deps.findArchives(repo.path, agent.id)).filter(archive => !before.has(archive.archiveKey) && archive.manifest);
  if (made.length !== 1) throw new Error(`Retired ${agent.id}, but could not find its archive: ib rehire ${agent.id} restores it`);
  const archive = made[0]!;
  const manifest = archive.manifest!;
  const restore = () => deps.rehire(agent.id, { repoPath: repo.path, archiveKey: archive.archiveKey });
  let dir: string | undefined;
  try {
    dir = await bundleScratch(repo.path);
    const bundleFile = join(dir, "bundle");
    let bundled = false;
    if (manifest.worktree && manifest.headRef) {
      const created = await createAgentBundle(deps.run, repo.path, agent.id, request.shared, bundleFile, signal, manifest.headRef);
      bundled = !created.empty;
    }
    // File `0`: the peer link streams a staged body by its index.
    const file = join(dir, "0");
    const from = { machine: await deps.machineName(), worktree: join(runtimeNames.agentDir(repo.path, agent.id), "repo") };
    const { size } = await packArchive(archive.archiveDir, bundled ? bundleFile : null,
      { agentId: agent.id, archiveKey: archive.archiveKey, from }, file);
    const handle = await open(file, "r");
    let sha256: string;
    try { sha256 = await hashFile({ handle, size }, signal); } finally { await handle.close(); }
    const scratch = dir;
    return { archiveKey: archive.archiveKey, file, size, sha256, dir: scratch, cleanup: () => removeScratch(scratch), restore };
  } catch (err) {
    if (dir) void removeScratch(dir);
    const restored = await restore().catch(() => null);
    const message = err instanceof Error ? err.message : String(err);
    // Said of the machine it was on, which may be the other end of the link.
    throw new Error(restored?.ok
      ? `${message}; ${agent.id} was rehired where it was`
      : `${message}; ${agent.id} is retired where it was: ib rehire ${agent.id} there restores it`);
  }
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
  const { message, resumed, warnings } = raw;
  if (typeof message !== "string" || typeof resumed !== "boolean" || !Array.isArray(warnings) ||
      !warnings.every(line => typeof line === "string")) return null;
  return { message, resumed, warnings: warnings as string[] };
}

/**
 * The receiving machine's side of a push: the header's repo must be
 * registered here once; the pack is checked, `received` is called (the
 * sender's wait then starts again), and the agent is imported and rehired
 * only while the pairing still holds. `phaseDone` runs between the import's
 * phases, as for a bundle.
 */
export async function receiveMoveImport(header: MoveImportHeader, body: FileBodyStream, options: FileBodyOptions,
  stillPaired: () => Promise<boolean>, deps: MoveAgentDeps, received?: () => Promise<void>,
  phaseDone?: () => Promise<void>): Promise<ImportedAgent> {
  const scratch = await prepareScratch(deps, header.repo, header.id, options.signal, options.setTimer);
  return receiveBundleFile(scratch, header.size, header.sha256, body, options, async file => {
    await received?.();
    return importMovedAgent(file, header, deps, {
      signal: options.signal, setTimer: options.setTimer, onPhase: phaseDone,
      allowed: async () => { if (!await stillPaired()) throw new Error("Machine is no longer paired"); },
    });
  });
}

/** What a move left on the receiving machine. `resumed` false: rehired, but its session has to be resumed by hand. */
export interface ImportedAgent { message: string; resumed: boolean; warnings: string[] }

/**
 * Place the moved agent's archive (pack `packFile`) in registered repo
 * `repo` and rehire it here. Nothing stays behind when it fails before the
 * agent exists here.
 */
export async function importMovedAgent(packFile: string, request: MoveImportRequest, deps: MoveAgentDeps,
  options: {
    signal?: AbortSignal; setTimer?: (ms: number, callback: () => void) => () => void; allowed?: () => Promise<void>;
    /** Called between the import's phases (storing the commits, then the rehire): each has its own wait. */
    onPhase?: () => unknown;
  } = {}): Promise<ImportedAgent> {
  const { signal } = options;
  const allowed = options.allowed ?? (async () => {});
  const repo = await registeredRepo(deps, request.repo, signal);
  const archiveRoot = runtimeNames.archiveDir(repo.path);
  const dest = join(archiveRoot, request.archiveKey);
  if (await lstat(dest).then(() => true, () => false)) throw new Error(`An archive ${request.archiveKey} is already here`);
  const scratch = await bundleScratch(repo.path);
  const placed: { transcript?: string; ref?: string; archive?: string } = {};
  const undo = async () => {
    if (placed.archive) await rm(placed.archive, { recursive: true, force: true }).catch(() => {});
    if (placed.ref) await deps.run(["git", "-c", "core.hooksPath=/dev/null", "-C", repo.path, "update-ref", "-d", placed.ref]).catch(() => {});
    if (placed.transcript) await rm(placed.transcript, { force: true }).catch(() => {});
  };
  try {
    const unpacked = join(scratch, "archive");
    const bundleFile = join(scratch, "bundle");
    const header = await unpackArchive(packFile, unpacked, bundleFile);
    if (header.agentId !== request.id || header.archiveKey !== request.archiveKey) throw new Error("The pack is not the archive asked for");
    const manifest = parseRetirementManifest(await readFile(join(unpacked, "retirement.json"), "utf8").then(JSON.parse, () => null), request.id);
    if (!manifest || manifest.archiveKey !== request.archiveKey) throw new Error(`The archive of ${request.id} has no retirement manifest a rehire reads`);
    const { meta } = await readAgentMeta(unpacked);
    if (!meta || meta.id !== request.id) throw new Error(`The archive of ${request.id} has no metadata a rehire reads`);
    if (metadataCli(meta.model) !== "claude") throw new Error(`Only Claude agents can move; ${request.id} does not run claude`);
    if (typeof meta.agentType !== "string" || !meta.agentType) throw new Error(`${request.id} has no agent type to derive its sandbox from here`);

    // Its commits: the retained HEAD must be here, from the bundle or already.
    const headRef = runtimeNames.retiredHeadRef(request.archiveKey);
    if (manifest.worktree) {
      const gitHead = manifest.gitHead!;
      if (header.bundle > 0) {
        await withinPhaseDeadline(`Storing the commits of ${request.id}`, stopping => storeAgentBundle(deps.run, repo.path, request.id, bundleFile, {
          ref: manifest.headRef!, expectedHead: gitHead, shared: request.shared, allowed,
        }, stopping), signal, options.setTimer);
      } else if (!await hasCommit(deps.run, repo.path, gitHead, signal)) {
        throw new Error(`The commits of ${request.id} are not all here (head ${gitHead.slice(0, 10)})`);
      }
    }

    // What names the other machine.
    const policy = await deps.derivePolicy(meta.agentType, repo.path);
    if ("error" in policy) throw new Error(`The sandbox of ${request.id} cannot be derived here: ${policy.error}`);
    const worktree = join(runtimeNames.agentDir(repo.path, request.id), "repo");
    const machine = await deps.machineName();
    const rewritten: AgentMeta = {
      ...meta,
      tmux_session: runtimeNames.tmuxSessionName(await deps.repoId(repo.path), request.id),
      queue_key: `${machine}/${repo.name}/${request.id}`,
      manager: null,
      claude_pid: "",
      sandbox: policy.sandbox,
      paths: policy.paths,
    };
    delete rewritten.shared_checkout_manager;
    delete rewritten.sandbox_proxy_port;
    delete rewritten.sandbox_proxy_pid;
    delete rewritten.watchdog_pid;

    // The Claude session, where Claude looks for it from the new worktree.
    const transcript = join(unpacked, "transcript.jsonl");
    if (await lstat(transcript).then(info => info.isFile(), () => false)) {
      const projectDir = join(deps.claudeHome(), "projects",
        encodeClaudeProjectPath(join(await realpath(repo.path), runtimeNames.RUNTIME_DIR_NAME, "agents", request.id, "repo")));
      const target = join(projectDir, `${meta.session_id}.jsonl`);
      const existing = await readFile(target).catch(() => null);
      if (existing === null) {
        await mkdir(projectDir, { recursive: true, mode: 0o700 });
        await copyFile(transcript, target, constants.COPYFILE_EXCL);
        placed.transcript = target;
      } else if (!existing.equals(await readFile(transcript))) {
        throw new Error(`A different Claude session ${meta.session_id} is already here`);
      }
      rewritten.transcript = { sessionId: meta.session_id, path: target };
    } else {
      delete rewritten.transcript;
    }
    const rewrittenManifest: RetirementManifestV1 = { ...manifest, repoPath: repo.path, headRef: manifest.worktree ? headRef : manifest.headRef };
    await writeFile(join(unpacked, "meta.json"), JSON.stringify(rewritten, null, 2) + "\n");
    await writeFile(join(unpacked, "retirement.json"), JSON.stringify(rewrittenManifest, null, 2) + "\n");

    await options.onPhase?.();
    await allowed();
    signal?.throwIfAborted();
    if (manifest.worktree) {
      await keepIncomingRef(deps.run, repo.path, request.id, manifest.gitHead!, headRef);
      placed.ref = headRef;
    }
    await mkdir(archiveRoot, { recursive: true });
    await rename(unpacked, dest);
    placed.archive = dest;

    const rehired = await deps.rehire(request.id, { repoPath: repo.path, archiveKey: request.archiveKey });
    // Reconstructed, but its session did not resume: the agent is here, stopped.
    const reconstructed = !rehired.ok && rehired.stdout.startsWith(`Reconstructed stopped agent '${request.id}'`);
    if (!rehired.ok && !reconstructed) throw new Error(`Could not rehire ${request.id} here: ${rehired.stderr || rehired.stdout}`);

    // Its carried commits now have a branch: the hidden ref has no job left.
    if (manifest.worktree) await dropIncomingRef(deps, repo.path, request.id, manifest.gitHead!);
    await deps.notify(request.id, repo.path,
      `You were moved from ${header.from.machine} to ${machine}. Your worktree is now ${worktree} (it was ${header.from.worktree}): ` +
      "paths under the old worktree in earlier messages are under the new one now.").catch(() => {});
    const warnings = [...policy.warnings, ...(rehired.stderr ? rehired.stderr.split("\n").filter(Boolean) : [])];
    return { message: rehired.stdout || `Rehired agent: ${request.id}`, resumed: rehired.ok, warnings };
  } catch (err) {
    await undo();
    throw err;
  } finally {
    void removeScratch(scratch);
  }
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
  const [{ localMoveCheckDeps }, ib, lifecycle, { readMachineName }, { getRepoId }, { userHome }, { sameRepoPath }] = await Promise.all([
    import("./move-check"), import("../ib-commands"), import("../agent-lifecycle"), import("../machine-name"), import("../repo-id"),
    import("../home"), import("../repo-identity"),
  ]);
  const check = await localMoveCheckDeps();
  return {
    listRepos: check.listRepos,
    resolveAgent: check.resolveAgent,
    run: check.run,
    retire: agent => ib.retireAgent(agent),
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
