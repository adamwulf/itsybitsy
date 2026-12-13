import { dlopen, FFIType } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { constants, fstatSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { flock, LOCK_EX, LOCK_NB, LOCK_SH } from "../file-lock";
import { userHome } from "../home";
import { logWarning } from "../watch-log";
import {
  readSshDirectoryBackup, readSshDirectorySnapshot, stageSshDirectory,
  validateSshDirectorySnapshot, type SshDirectorySnapshot,
} from "./ssh-directory-snapshot";

export {
  SSH_DIRECTORY_SNAPSHOT_LIMITS, SSH_DIRECTORY_SNAPSHOT_MAX_BYTES, type SshDirectorySnapshot,
} from "./ssh-directory-snapshot";

export type AgentTypeFile = { name: string; content: string };
export type AgentTypePublishSnapshot = { files: AgentTypeFile[]; ssh: SshDirectorySnapshot | null };
type BackupFile = { path: string; stat: Stats };

export const AGENT_TYPE_FILE_LIMITS = {
  maxFiles: 128,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxNameBytes: 255,
} as const;

// Backups can preserve receiver sets that exceed the wire limits.
const BACKUP_MAX_FILES = 512;
const BACKUP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const BACKUP_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const BACKUP_TIMEOUT_MS = 5_000;

function agentTypeNameKey(name: unknown) {
  if (typeof name !== "string" || name.length <= 3 || !name.endsWith(".md") ||
    /[/\\:\p{Cc}\p{Cf}\p{Cs}]/u.test(name) || Buffer.byteLength(name) > AGENT_TYPE_FILE_LIMITS.maxNameBytes) {
    throw new Error("Invalid agent type filename");
  }
  // Use the same duplicate check on case-sensitive and case-insensitive hosts.
  return name.normalize("NFD").toLowerCase().normalize("NFD");
}

function checkName(name: unknown, names: Set<string>) {
  const key = agentTypeNameKey(name);
  if (names.has(key)) throw new Error(`Duplicate agent type filename ${JSON.stringify(name)}`);
  names.add(key);
}

function checkSize(name: string, size: number, total: number) {
  if (size > AGENT_TYPE_FILE_LIMITS.maxFileBytes) {
    throw new Error(`Agent type ${JSON.stringify(name)} exceeds the per-file byte limit`);
  }
  if (total + size > AGENT_TYPE_FILE_LIMITS.maxTotalBytes) {
    throw new Error("Agent type files exceed the total byte limit");
  }
}

export function validateAgentTypeFiles(files: unknown): asserts files is AgentTypeFile[] {
  if (!Array.isArray(files)) throw new Error("Expected an array of agent type files");
  if (files.length > AGENT_TYPE_FILE_LIMITS.maxFiles) throw new Error("Too many agent type files");
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (!file || typeof file !== "object" || typeof file.content !== "string" || !file.content.isWellFormed()) {
      throw new Error("Expected UTF-8 agent type file content");
    }
    checkName(file.name, names);
    const size = Buffer.byteLength(file.content);
    checkSize(file.name, size, total);
    total += size;
  }
}

export function validateAgentTypePublishSnapshot(snapshot: unknown): asserts snapshot is AgentTypePublishSnapshot {
  if (typeof snapshot !== "object" || snapshot === null || !("files" in snapshot) || !("ssh" in snapshot)) {
    throw new Error("Expected an agent type publish snapshot");
  }
  validateAgentTypeFiles(snapshot.files);
  if (snapshot.ssh !== null) validateSshDirectorySnapshot(snapshot.ssh);
}

async function openIfPresent(path: string, flags: number) {
  try {
    return await open(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function withAgentTypeLock<T>(root: string, lock: number,
  action: (checkRoot: () => void) => Promise<T>): Promise<T | null> {
  // The machine-wide directory has a stable inode even on the first receive,
  // when agent-types itself may not exist.
  const directory = await openIfPresent(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  if (!directory) return null;
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (flock(directory.fd, lock | LOCK_NB) === 0) {
        const original = fstatSync(directory.fd, { bigint: true });
        const checkRoot = () => {
          const current = lstatSync(root, { bigint: true, throwIfNoEntry: false });
          if (current?.dev !== original.dev || current.ino !== original.ino) {
            throw new Error("Agent type lock directory changed");
          }
        };
        checkRoot();
        return await action(checkRoot);
      }
      await Bun.sleep(10);
    }
    throw new Error("Agent type files are busy");
  } finally {
    await directory.close();
  }
}

async function markdownEntries(path: string) {
  const directory = await openIfPresent(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  if (!directory) return null;
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter(entry => entry.name.endsWith(".md"));
  } finally {
    await directory.close();
  }
}

function sameInode(before: Stats | undefined, after: Stats | undefined) {
  return before?.ino === after?.ino && before?.dev === after?.dev;
}

function sameFile(before: Stats | undefined, after: Stats | undefined) {
  return sameInode(before, after) && before?.size === after?.size &&
    before?.mtimeMs === after?.mtimeMs && before?.ctimeMs === after?.ctimeMs;
}

async function readMarkdown(path: string, buffer: Buffer, checkSize: (size: number) => void) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Agent type file changed while being read");
    checkSize(stat.size);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    checkSize(size);
    if (!sameFile(stat, await file.stat())) throw new Error("Agent type file changed while being read");
    return { contents: buffer.subarray(0, size), stat };
  } finally {
    await file.close();
  }
}

function rejectMarkdownSymlink(entries: readonly Dirent[], action: string) {
  const symlink = entries.find(entry => entry.isSymbolicLink());
  if (symlink) throw new Error(`Cannot ${action} symlinked agent type ${JSON.stringify(symlink.name)}`);
}

async function readMarkdownSet(dir: string): Promise<AgentTypeFile[]> {
  const entries = await markdownEntries(dir);
  if (!entries) throw new Error("Agent type directory is missing. Run ib init-types before publishing.");
  rejectMarkdownSymlink(entries, "publish");
  const names = entries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
  if (names.length > AGENT_TYPE_FILE_LIMITS.maxFiles) throw new Error("Too many agent type files");
  const seen = new Set<string>();
  const files: AgentTypeFile[] = [];
  const buffer = Buffer.allocUnsafe(AGENT_TYPE_FILE_LIMITS.maxFileBytes + 1);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let total = 0;
  for (const name of names) {
    checkName(name, seen);
    const limit = Math.min(buffer.length, AGENT_TYPE_FILE_LIMITS.maxTotalBytes - total + 1);
    const { contents } = await readMarkdown(join(dir, name), buffer.subarray(0, limit), size => checkSize(name, size, total));
    files.push({ name, content: decoder.decode(contents) });
    total += contents.length;
  }
  return files;
}

async function readPublishFiles(includeSsh: boolean): Promise<AgentTypePublishSnapshot> {
  const configuredRoot = join(userHome(), ".itsybitsy");
  const missing = "Agent type directory is missing. Run ib init-types before publishing.";
  const root = await realpath(configuredRoot).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(missing);
    throw error;
  });
  const snapshot = await withAgentTypeLock(root, LOCK_SH, async checkRoot => {
    const files = await readMarkdownSet(join(root, "agent-types"));
    const ssh = includeSsh ? readSshDirectorySnapshot(join(root, "ssh"), checkRoot) : null;
    checkRoot();
    return { files, ssh };
  });
  if (!snapshot) throw new Error(missing);
  return snapshot;
}

export async function readAgentTypeFiles(): Promise<AgentTypeFile[]> {
  return (await readPublishFiles(false)).files;
}

export function readAgentTypePublishSnapshot(): Promise<AgentTypePublishSnapshot> {
  return readPublishFiles(true);
}

async function cleanStage(path: string) {
  try {
    try {
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Bun on macOS can report ENOTEMPTY on the parent when it cannot
      // unlink an entry inside a read-only directory.
      if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY") throw error;
      // The old and new directory trees have distinct directory inodes.
      // Make only the discarded directories writable, without changing
      // permissions on hard-linked files or traversing symbolic links.
      await makeStageRemovable(path);
      await rm(path, { recursive: true, force: true });
    }
  } catch (error) {
    logWarning(`[peers] Could not clean agent type staging directory ${path}: ${error}`);
  }
}

async function makeStageRemovable(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) await chmod(path, stat.mode | 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeStageRemovable(join(path, entry.name));
  }
}

async function verifyLocalDirectories(path: string, device: number, deadline: number) {
  if (performance.now() > deadline) throw new Error("Agent type directory staging timed out");
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.dev !== device) {
    throw new Error("Agent type replacement requires a directory tree on one filesystem");
  }
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await verifyLocalDirectories(join(path, entry.name), device, deadline);
  }
}

async function runFileTool(cmd: string[], cwd: string, timeout: number, action: string) {
  const child = Bun.spawn({
    cmd, cwd, timeout, killSignal: "SIGKILL",
    env: { ...process.env, ZIP: "", ZIPOPT: "" },
    stdout: "ignore", stderr: "ignore",
  });
  const status = await child.exited;
  if (status !== 0) throw new Error(`${action} failed (${child.signalCode ?? `exit ${status}`})`);
}

async function saveBackup(root: string, previous: string, hasFiles: boolean): Promise<BackupFile> {
  const backups = join(root, "agent-types-backups");
  await mkdir(backups, { recursive: true, mode: 0o700 });
  if (!(await lstat(backups)).isDirectory()) throw new Error("Agent type backup path must be a plain directory");
  const staging = await mkdtemp(join(backups, ".publish-"));
  const archive = join(staging, "backup.zip");
  const backup = join(backups, `agent-types-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.zip`);
  try {
    if (hasFiles) {
      await runFileTool(["/usr/bin/zip", "-q", "-r", "-nw", "-MM", archive, "."], previous, BACKUP_TIMEOUT_MS, "Agent type ZIP backup");
      await chmod(archive, 0o600);
    } else {
      // Info-ZIP refuses an empty input. A ZIP with zero entries consists of
      // the 22-byte end-of-central-directory record with all counts zero.
      const emptyZip = Buffer.alloc(22);
      emptyZip.writeUInt32LE(0x06054b50);
      await writeFile(archive, emptyZip, { flag: "wx", mode: 0o600 });
    }
    // Publish the complete archive without replacing any earlier backup.
    const stat = await lstat(archive);
    await link(archive, backup);
    return { path: backup, stat };
  } finally {
    await cleanStage(staging);
  }
}

function discardBackup(backup: BackupFile) {
  try {
    if (sameInode(backup.stat, lstatSync(backup.path, { throwIfNoEntry: false }))) unlinkSync(backup.path);
  } catch (error) {
    logWarning(`[peers] Could not remove unused agent type backup ${backup.path}: ${error}`);
  }
}

async function stageMarkdown(dir: string, next: string, previous: string, oldNames: string[], files: AgentTypeFile[]) {
  const originals = new Map<string, Stats>();
  const buffer = Buffer.allocUnsafe(BACKUP_MAX_FILE_BYTES + 1);
  let total = 0;
  if (oldNames.length > BACKUP_MAX_FILES) throw new Error("Too many agent type files to back up");
  // Detach all staged hard links before reading the originals. Unlink changes
  // ctime, and several names can share one inode.
  for (const name of oldNames) await unlink(join(next, name));
  for (const name of oldNames) {
    const limit = Math.min(buffer.length, BACKUP_MAX_TOTAL_BYTES - total + 1);
    const { contents, stat } = await readMarkdown(join(dir, name), buffer.subarray(0, limit), size => {
      if (size > BACKUP_MAX_FILE_BYTES) throw new Error(`Agent type ${JSON.stringify(name)} exceeds the backup per-file byte limit`);
      if (total + size > BACKUP_MAX_TOTAL_BYTES) throw new Error("Agent type files exceed the backup total byte limit");
    });
    await writeFile(join(previous, name), contents, { flag: "wx", mode: 0o600 });
    originals.set(name, stat);
    total += contents.length;
  }
  for (const { name, content } of files) {
    const target = join(next, name);
    const mode = (originals.get(name)?.mode ?? 0o600) & 0o777;
    try {
      await writeFile(target, content, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`Agent type filename conflicts with an existing entry: ${JSON.stringify(name)}`, { cause: error });
      }
      throw error;
    }
    await chmod(target, mode);
  }
  return originals;
}

let exchangeDirectories: ((staged: Buffer, live: Buffer) => number) | undefined;
function directoryExchange() {
  if (exchangeDirectories) return exchangeDirectories;
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    return exchangeDirectories = (staged, live) => symbols.renamex_np(staged, live, 0x2); // RENAME_SWAP
  }
  if (process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", {
      renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const atCwd = -100; // AT_FDCWD
    return exchangeDirectories = (staged, live) => symbols.renameat2(atCwd, staged, atCwd, live, 0x2); // RENAME_EXCHANGE
  }
  throw new Error("Atomic agent type replacement is unsupported on this platform");
}

function directoryChange(live: string, staged: string, exists: boolean, install: boolean, name: string) {
  if (exists && install) {
    const swap = directoryExchange();
    const from = Buffer.from(staged + "\0");
    const to = Buffer.from(live + "\0");
    const exchange = () => {
      if (swap(from, to) !== 0) {
        throw new Error(`Could not atomically replace the ${name} directory on this filesystem`);
      }
    };
    return { apply: exchange, undo: exchange };
  }
  const [from, to] = install ? [staged, live] : [live, staged];
  return { apply: () => renameSync(from, to), undo: () => renameSync(to, from) };
}

async function replacePublishFiles(files: AgentTypeFile[], ssh: SshDirectorySnapshot | null | undefined,
  beforeCommit?: () => Promise<void>): Promise<string> {
  const configuredRoot = join(userHome(), ".itsybitsy");
  await mkdir(configuredRoot, { recursive: true, mode: 0o700 });
  // A user may symlink their machine-wide state directory into a dotfiles checkout.
  const root = await realpath(configuredRoot);
  const dir = join(root, "agent-types");
  const sshDir = join(root, "ssh");
  const backup = await withAgentTypeLock(root, LOCK_EX, async checkRoot => {
    const entries = await markdownEntries(dir);
    if (entries) {
      rejectMarkdownSymlink(entries, "replace");
      if (entries.filter(entry => entry.isFile()).length > BACKUP_MAX_FILES) {
        throw new Error("Too many agent type files to back up");
      }
    }
    const oldDirectory = entries ? await lstat(dir) : undefined;
    const oldSsh = ssh === undefined ? undefined : readSshDirectoryBackup(sshDir, checkRoot);
    const stage = await mkdtemp(join(root, ".agent-types-publish-"));
    const previous = join(stage, "previous");
    const next = join(stage, "next");
    let nextSsh: string | undefined;
    let cleanNextSsh = false;
    let unusedBackup: BackupFile | undefined;
    let keepRecoveryStage = false;
    try {
      await mkdir(previous);
      if (oldDirectory) {
        await verifyLocalDirectories(dir, (await lstat(stage)).dev, performance.now() + BACKUP_TIMEOUT_MS);
        // Preserve permissions and links, including opaque unrelated subtrees.
        // The archive form of cp does not dereference symbolic links.
        await runFileTool(["/bin/cp", "-al", dir, next], stage, BACKUP_TIMEOUT_MS, "Agent type directory staging");
      } else {
        await mkdir(next, { mode: 0o700 });
      }
      const stagedEntries = (await markdownEntries(next))!;
      rejectMarkdownSymlink(stagedEntries, "replace");
      const oldNames = stagedEntries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
      const originals = await stageMarkdown(dir, next, previous, oldNames, files);
      if (oldSsh?.snapshot) {
        const previousSsh = join(previous, "ssh");
        await mkdir(previousSsh, { mode: 0o700 });
        await stageSshDirectory(previousSsh, oldSsh.snapshot);
      }
      if (oldSsh?.snapshot || ssh) {
        // A cross-parent move can require write permission on the directory
        // being moved. Keep both SSH names in the same parent so mode 0500 works.
        nextSsh = await mkdtemp(join(root, ".ssh-publish-"));
        cleanNextSsh = true;
        if (ssh) {
          await stageSshDirectory(nextSsh, ssh);
        } else {
          // On APFS, renaming a read-only directory over an empty directory can
          // fail even within one parent. Park a deletion at an unused name.
          await rmdir(nextSsh);
          cleanNextSsh = false;
        }
      }
      const backup = await saveBackup(root, previous, oldNames.length > 0 || Boolean(oldSsh?.snapshot));
      unusedBackup = backup;
      const typesChange = directoryChange(dir, next, Boolean(oldDirectory), true, "agent types");
      const sshChange = nextSsh
        ? directoryChange(sshDir, nextSsh, Boolean(oldSsh?.snapshot), Boolean(ssh), "SSH")
        : undefined;
      await beforeCommit?.();
      checkRoot();
      oldSsh?.recheck();
      if (!sameFile(oldDirectory, lstatSync(dir, { throwIfNoEntry: false }))) {
        throw new Error("Agent type directory changed while staging the replacement");
      }
      for (const [name, stat] of originals) {
        if (!sameFile(stat, lstatSync(join(dir, name), { throwIfNoEntry: false }))) {
          throw new Error(`Agent type ${JSON.stringify(name)} changed while staging the replacement`);
        }
      }
      typesChange.apply();
      try {
        if (sshChange) {
          sshChange.apply();
          cleanNextSsh = Boolean(oldSsh?.snapshot);
        }
      } catch (error) {
        try {
          typesChange.undo();
        } catch (rollbackError) {
          // Keep both the archive and the displaced live tree for recovery.
          unusedBackup = undefined;
          keepRecoveryStage = true;
          throw new AggregateError([error, rollbackError],
            `SSH replacement failed and agent types could not be restored. Backup: ${backup.path}. Staging: ${stage}`);
        }
        throw error;
      }
      unusedBackup = undefined;
      return backup.path;
    } finally {
      if (unusedBackup) discardBackup(unusedBackup);
      if (nextSsh && cleanNextSsh) await cleanStage(nextSsh);
      if (!keepRecoveryStage) await cleanStage(stage);
    }
  });
  if (backup === null) throw new Error("Agent type directory disappeared before replacement");
  return backup;
}

/** Replace the machine-wide regular Markdown files and return the backup path. */
export async function replaceAgentTypeFiles(files: AgentTypeFile[], beforeCommit?: () => Promise<void>): Promise<string> {
  validateAgentTypeFiles(files);
  return replacePublishFiles(files.map(({ name, content }) => ({ name, content })), undefined, beforeCommit);
}

/** Replace the Markdown set and SSH tree together and return their backup path. */
export async function replaceAgentTypePublishSnapshot(snapshot: AgentTypePublishSnapshot,
  beforeCommit?: () => Promise<void>): Promise<string> {
  validateAgentTypePublishSnapshot(snapshot);
  const files = snapshot.files.map(({ name, content }) => ({ name, content }));
  const ssh = snapshot.ssh && {
    mode: snapshot.ssh.mode,
    entries: snapshot.ssh.entries.map(({ path, mode, ...entry }) =>
      entry.kind === "file" ? { kind: entry.kind, path, mode, content: entry.content } : { kind: entry.kind, path, mode }),
  };
  return replacePublishFiles(files, ssh, beforeCommit);
}
