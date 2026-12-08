import { dlopen, FFIType, toArrayBuffer, type Pointer } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getSystemErrorName } from "node:util";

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

// Opening children relative to a directory descriptor prevents an ancestor
// swapped for a symlink during traversal from redirecting a read.
function loadDirectoryCalls() {
  const darwin = process.platform === "darwin";
  if (!darwin && (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch))) {
    throw new Error("SSH directory snapshots are unsupported on this platform");
  }
  const library = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const errnoFunction = { args: [], returns: FFIType.ptr } as const;
  const { symbols } = dlopen(library, {
    openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
  } as const);
  const errno = darwin
    ? dlopen(library, { __error: errnoFunction }).symbols.__error()
    : dlopen(library, { __errno_location: errnoFunction }).symbols.__errno_location();
  if (!errno) throw new Error("Could not initialize SSH directory snapshots");
  const fdopendir = { args: [FFIType.i32], returns: FFIType.ptr } as const;
  const readdir = { args: [FFIType.ptr], returns: FFIType.ptr } as const;
  const directories = darwin && process.arch === "x64"
    ? (() => {
      // Intel macOS exports the 64-bit dirent ABI under these symbol names.
      const { symbols } = dlopen(library, { "fdopendir$INODE64": fdopendir, "readdir$INODE64": readdir });
      return { fdopendir: symbols["fdopendir$INODE64"], readdir: symbols["readdir$INODE64"] };
    })()
    : dlopen(library, { fdopendir, readdir }).symbols;
  return {
    ...symbols,
    ...directories,
    errno: new Int32Array(toArrayBuffer(errno, 0, 4)),
    closeOnExec: darwin ? 0x1000000 : 0x80000,
    // The 64-bit Darwin dirent has d_namlen before d_type.
    typeOffset: darwin ? 20 : 18,
  };
}

let directoryCalls: ReturnType<typeof loadDirectoryCalls> | undefined;
const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const filenameDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DT_UNKNOWN = 0;
const DT_DIR = 4;
const DT_REG = 8;

function directoryError(path: string, errno: number) {
  const reason = errno ? `: ${getSystemErrorName(-errno)}` : "";
  return new Error(`Could not read plain SSH snapshot entry ${JSON.stringify(path)}${reason}`);
}

function* directoryNames(directory: Pointer, path: string, calls: ReturnType<typeof loadDirectoryCalls>) {
  for (;;) {
    calls.errno[0] = 0;
    const entry = calls.readdir(directory);
    if (!entry) {
      if (calls.errno[0]) throw directoryError(path, calls.errno[0]);
      return;
    }
    // d_reclen follows two 8-byte fields and includes the trailing NUL and padding.
    const recordLength = new Uint16Array(toArrayBuffer(entry, 16, 2))[0]!;
    if (recordLength <= calls.typeOffset + 1) throw new Error("Invalid SSH directory entry");
    const typeAndName = new Uint8Array(toArrayBuffer(entry, calls.typeOffset, recordLength - calls.typeOffset));
    const end = typeAndName.indexOf(0, 1);
    if (end < 0) throw new Error("Invalid SSH directory entry");
    const name = filenameDecoder.decode(typeAndName.subarray(1, end));
    if (name === "." || name === "..") continue;
    const type = typeAndName[0];
    if (type !== DT_UNKNOWN && type !== DT_DIR && type !== DT_REG) {
      throw new Error(`Cannot snapshot non-plain SSH entry ${JSON.stringify(path ? path + "/" + name : name)}`);
    }
    yield name;
  }
}

function sameStat(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

type SshTree = { snapshot: SshDirectorySnapshot; originals: Map<string, BigIntStats> };

function readSshTree(path: string, limits: Limits, previous?: SshTree): SshTree | null {
  const calls = directoryCalls ??= loadDirectoryCalls();
  let root: number;
  try {
    root = openSync(path, openFlags | constants.O_DIRECTORY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("SSH snapshot requires a plain directory", { cause: error });
  }
  const originals = new Map<string, BigIntStats>();
  const entries: SshEntry[] = [];
  const paths = new Set<string>();
  let total = 0;
  let device: bigint;

  function checkedStat(fd: number, path: string) {
    const stat = fstatSync(fd, { bigint: true });
    const old = previous?.originals.get(path);
    if (previous && (!old || !sameStat(old, stat))) {
      throw new Error(`SSH entry ${JSON.stringify(path)} changed while staging the replacement`);
    }
    originals.set(path, stat);
    return stat;
  }

  function visit(fd: number, path: string) {
    let directory: Pointer | null = null;
    try {
      const stat = checkedStat(fd, path);
      const mode = Number(stat.mode & 0o777n);
      if (path === "") device = stat.dev;
      if (stat.dev !== device) throw new Error("SSH snapshots require a directory tree on one filesystem");
      if (stat.isDirectory()) {
        if (path) entries.push({ kind: "directory", path, mode });
        directory = calls.fdopendir(fd);
        if (!directory) throw directoryError(path, calls.errno[0]!);
        for (const name of directoryNames(directory, path, calls)) {
          const childPath = path ? path + "/" + name : name;
          const key = sshPathKey(childPath);
          if (paths.has(key)) throw new Error(`Duplicate SSH snapshot path ${JSON.stringify(childPath)}`);
          if (paths.size >= limits.maxEntries) throw new Error("Too many SSH snapshot entries");
          paths.add(key);
          const child = calls.openat(fd, Buffer.from(name + "\0"), openFlags | calls.closeOnExec);
          if (child === -1) throw directoryError(childPath, calls.errno[0]!);
          visit(child, childPath);
        }
      } else if (stat.isFile()) {
        if (!previous) {
          const size = Number(stat.size);
          checkSshSize(path, size, total, limits);
          const bytes = Buffer.allocUnsafe(size + 1);
          let offset = 0;
          while (offset < bytes.length) {
            const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
            if (!count) break;
            offset += count;
          }
          if (offset !== size) throw new Error(`SSH file ${JSON.stringify(path)} changed while reading the snapshot`);
          entries.push({ kind: "file", path, mode, content: bytes.subarray(0, size).toString("base64") });
          total += size;
        }
      } else {
        throw new Error(`Cannot snapshot non-plain SSH entry ${JSON.stringify(path)}`);
      }
      if (!sameStat(stat, fstatSync(fd, { bigint: true }))) {
        throw new Error(`SSH entry ${JSON.stringify(path)} changed while reading the snapshot`);
      }
      return mode;
    } finally {
      if (directory) calls.closedir(directory);
      else closeSync(fd);
    }
  }

  const mode = visit(root, "");
  if (previous && previous.originals.size !== originals.size) {
    throw new Error("SSH directory changed while staging the replacement");
  }
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { snapshot: { mode, entries }, originals };
}

export function readSshDirectorySnapshot(path: string): SshDirectorySnapshot | null {
  return readSshTree(path, SSH_DIRECTORY_SNAPSHOT_LIMITS)?.snapshot ?? null;
}

export function readSshDirectoryBackup(path: string) {
  const previous = readSshTree(path, backupLimits);
  return {
    snapshot: previous?.snapshot ?? null,
    recheck() {
      const exists = previous
        ? readSshTree(path, backupLimits, previous) !== null
        : lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      if (exists !== Boolean(previous)) {
        throw new Error("SSH directory changed while staging the replacement");
      }
    },
  };
}

export async function stageSshDirectory(path: string, { mode, entries }: SshDirectorySnapshot) {
  await mkdir(path, { mode: 0o700 });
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
