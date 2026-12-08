import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, type BigIntStats } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

type SshEntry = { path: string; mode: number } & (
  { kind: "directory" } | { kind: "file"; content: string }
);
export type SshDirectorySnapshot = { mode: number; entries: SshEntry[] };

export const SSH_DIRECTORY_SNAPSHOT_LIMITS = {
  maxEntries: 128,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxPathBytes: 1024,
  maxComponentBytes: 255,
  maxDepth: 16,
} as const;

const backupLimits = {
  maxEntries: 512,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
};
type Limits = typeof backupLimits;

const { maxEntries, maxPathBytes, maxTotalBytes } = SSH_DIRECTORY_SNAPSHOT_LIMITS;
// Upper bound for canonical JSON, allowing up to six bytes of escaping per path byte
// and rounding each file's base64 length up independently.
export const SSH_DIRECTORY_SNAPSHOT_MAX_BYTES = '{"mode":511,"entries":[]}'.length +
  maxEntries * (6 * maxPathBytes + ',{"kind":"directory","path":"","mode":511,"content":""}'.length + 4) +
  4 * Math.ceil(maxTotalBytes / 3);

function sshPathKey(path: unknown): string {
  if (typeof path !== "string" || /[\\:\p{Cc}\p{Cf}\p{Cs}]/u.test(path) ||
    Buffer.byteLength(path) > SSH_DIRECTORY_SNAPSHOT_LIMITS.maxPathBytes) {
    throw new Error("Invalid SSH snapshot path");
  }
  const parts = path.split("/");
  if (parts.length > SSH_DIRECTORY_SNAPSHOT_LIMITS.maxDepth || parts.some(part =>
    part === "" || part === "." || part === ".." ||
    Buffer.byteLength(part) > SSH_DIRECTORY_SNAPSHOT_LIMITS.maxComponentBytes
  )) {
    throw new Error("Invalid SSH snapshot path");
  }
  return path.normalize("NFD").toLowerCase().normalize("NFD");
}

function isSshMode(mode: unknown): mode is number {
  return typeof mode === "number" && Number.isInteger(mode) && mode >= 0 && mode <= 0o777;
}

function checkSshSize(path: string, size: number, total: number, limits: Limits) {
  if (size > limits.maxFileBytes) throw new Error(`SSH file ${JSON.stringify(path)} exceeds the per-file byte limit`);
  if (total + size > limits.maxTotalBytes) throw new Error("SSH files exceed the total byte limit");
}

function sshFileSize(content: unknown, path: string, total: number): number {
  if (typeof content !== "string") throw new Error("Expected base64 SSH file content");
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  const size = content.length * 3 / 4 - padding;
  checkSshSize(path, size, total, SSH_DIRECTORY_SNAPSHOT_LIMITS);
  // The round-trip rejects ignored characters, missing padding and nonzero pad bits.
  if (Buffer.from(content, "base64").toString("base64") !== content) {
    throw new Error("Expected canonical base64 SSH file content");
  }
  return size;
}

export function validateSshDirectorySnapshot(snapshot: unknown): asserts snapshot is SshDirectorySnapshot {
  if (typeof snapshot !== "object" || snapshot === null || !("mode" in snapshot) ||
    !isSshMode(snapshot.mode) || !("entries" in snapshot) || !Array.isArray(snapshot.entries)) {
    throw new Error("Expected an SSH directory snapshot");
  }
  if (snapshot.entries.length > maxEntries) throw new Error("Too many SSH snapshot entries");
  const paths = new Set<string>();
  const directories = new Set<string>();
  let total = 0;
  for (const entry of snapshot.entries) {
    if (!entry || typeof entry !== "object" || !isSshMode(entry.mode)) throw new Error("Invalid SSH snapshot entry");
    const key = sshPathKey(entry.path);
    if (paths.has(key)) throw new Error(`Duplicate SSH snapshot path ${JSON.stringify(entry.path)}`);
    paths.add(key);
    if (entry.kind === "directory") {
      directories.add(entry.path);
    } else if (entry.kind === "file") {
      total += sshFileSize(entry.content, entry.path, total);
    } else {
      throw new Error("Invalid SSH snapshot entry kind");
    }
  }
  for (const { path } of snapshot.entries) {
    const slash = path.lastIndexOf("/");
    if (slash !== -1 && !directories.has(path.slice(0, slash))) {
      throw new Error(`Missing parent directory for SSH snapshot entry ${JSON.stringify(path)}`);
    }
  }
}

const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const filenameDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function sameStat(a: BigIntStats, b: BigIntStats | undefined) {
  return b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

type SshTree = { snapshot: SshDirectorySnapshot; originals: Map<string, BigIntStats> };

function changedEntry(relative: string) {
  const entry = relative ? `entry ${JSON.stringify(relative)}` : "directory";
  return new Error(`SSH ${entry} changed while reading or staging the snapshot`);
}

function readSshTree(root: string, limits: Limits, checkRoot: () => void, previous?: SshTree): SshTree | null {
  checkRoot();
  const rootStat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!rootStat) return null;
  if (!rootStat.isDirectory()) throw new Error("SSH snapshot requires a plain directory");
  const device = rootStat.dev;
  const originals = new Map<string, BigIntStats>();
  const entries: SshEntry[] = [];
  const ancestry = new Map<string, BigIntStats>();
  const paths = new Set<string>();
  let total = 0;

  function checkAncestry() {
    checkRoot();
    for (const [relative, stat] of ancestry) {
      if (!sameStat(stat, lstatSync(join(root, relative), { bigint: true, throwIfNoEntry: false }))) {
        throw changedEntry(relative);
      }
    }
  }

  function readFile(path: string, relative: string, stat: BigIntStats) {
    const size = Number(stat.size);
    checkSshSize(relative, size, total, limits);
    const fd = openSync(path, openFlags);
    try {
      if (!sameStat(stat, fstatSync(fd, { bigint: true }))) throw changedEntry(relative);
      checkAncestry();
      const bytes = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      if (offset !== size || !sameStat(stat, fstatSync(fd, { bigint: true }))) {
        throw changedEntry(relative);
      }
      checkAncestry();
      if (!sameStat(stat, lstatSync(path, { bigint: true, throwIfNoEntry: false }))) throw changedEntry(relative);
      total += size;
      return bytes.subarray(0, size).toString("base64");
    } finally {
      closeSync(fd);
    }
  }

  function visit(path: string, relative: string, stat: BigIntStats) {
    const old = previous?.originals.get(relative);
    if (previous && (!old || !sameStat(old, stat))) throw changedEntry(relative);
    if (stat.dev !== device) throw new Error("SSH snapshots require a directory tree on one filesystem");
    originals.set(relative, stat);
    const mode = Number(stat.mode & 0o777n);
    if (stat.isFile()) {
      if (!previous) entries.push({ kind: "file", path: relative, mode, content: readFile(path, relative, stat) });
      return;
    }
    if (!stat.isDirectory()) throw new Error(`Cannot snapshot non-plain SSH entry ${JSON.stringify(relative)}`);

    if (relative) entries.push({ kind: "directory", path: relative, mode });
    ancestry.set(relative, stat);
    checkAncestry();
    // Read incrementally to bound oversized directories. Latin-1 preserves the
    // filename bytes so the UTF-8 decoder can reject invalid names.
    const directory = opendirSync(path, { encoding: "latin1", bufferSize: 16 });
    try {
      checkAncestry();
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        const name = filenameDecoder.decode(Buffer.from(entry.name, "latin1"));
        const childRelative = relative ? relative + "/" + name : name;
        const key = sshPathKey(childRelative);
        if (paths.has(key)) throw new Error(`Duplicate SSH snapshot path ${JSON.stringify(childRelative)}`);
        if (paths.size >= limits.maxEntries) throw new Error("Too many SSH snapshot entries");
        paths.add(key);
        checkAncestry();
        const child = join(path, name);
        visit(child, childRelative, lstatSync(child, { bigint: true }));
      }
      checkAncestry();
    } finally {
      directory.closeSync();
      ancestry.delete(relative);
    }
  }

  visit(root, "", rootStat);
  if (previous && previous.originals.size !== originals.size) throw changedEntry("");
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { snapshot: { mode: Number(rootStat.mode & 0o777n), entries }, originals };
}

export function readSshDirectorySnapshot(path: string, checkRoot: () => void): SshDirectorySnapshot | null {
  return readSshTree(path, SSH_DIRECTORY_SNAPSHOT_LIMITS, checkRoot)?.snapshot ?? null;
}

export function readSshDirectoryBackup(path: string, checkRoot: () => void) {
  const previous = readSshTree(path, backupLimits, checkRoot);
  return {
    snapshot: previous?.snapshot ?? null,
    recheck() {
      const exists = previous
        ? readSshTree(path, backupLimits, checkRoot, previous) !== null
        : lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      if (exists !== Boolean(previous)) throw changedEntry("");
    },
  };
}

export async function stageSshDirectory(path: string, { mode, entries }: SshDirectorySnapshot) {
  const directories = entries.filter(entry => entry.kind === "directory").sort((a, b) => a.path.length - b.path.length);
  for (const entry of directories) await mkdir(join(path, entry.path), { mode: 0o700 });
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const target = join(path, entry.path);
    await writeFile(target, Buffer.from(entry.content, "base64"), { flag: "wx", mode: 0o600 });
    await chmod(target, entry.mode);
  }
  // Restrictive directory permissions are applied after creating descendants.
  for (const entry of directories.reverse()) await chmod(join(path, entry.path), entry.mode);
  await chmod(path, mode);
}
