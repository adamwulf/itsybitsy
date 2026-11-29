import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const regularFileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

/** A live fd prevents inode recycling. Darwin volfs addresses the vnode by
 * device and inode; Linux procfs addresses the open directory by descriptor. */
export async function pinnedPath(handle: FileHandle) {
  if (process.platform !== "darwin") return `/proc/self/fd/${handle.fd}`;
  const info = await handle.stat({ bigint: true });
  return `/.vol/${info.dev}/${info.ino}`;
}

async function openDirectory(path: string, create: boolean): Promise<FileHandle> {
  if (path === "/") return open(path, directoryFlags);
  if (process.platform === "darwin") {
    try { return await open(path, constants.O_DIRECTORY | 0x20000000 /* O_NOFOLLOW_ANY */); }
    catch (err) { if (!create || (err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
  const parent = await openDirectory(dirname(path), create);
  try {
    const child = join(await pinnedPath(parent), basename(path));
    if (create) await mkdir(child, { mode: 0o700 }).catch(err => { if (err.code !== "EEXIST") throw err; });
    return await open(child, directoryFlags);
  } finally { await parent.close(); }
}

export async function withPinnedDirectory<T>(directory: string, create: boolean, use: (path: string, handle: FileHandle) => Promise<T>) {
  const path = resolve(directory);
  const physical = process.platform === "darwin" ? path.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : path;
  const handle = await openDirectory(physical, create);
  try { return await use(await pinnedPath(handle), handle); }
  finally { await handle.close(); }
}

/** The parent must already exist; an exited agent is never recreated. */
async function openBrokerDirectory(agentDir: string, name: string, create: boolean) {
  return withPinnedDirectory(agentDir, false, async parent => {
    const child = join(parent, name);
    if (create) await mkdir(child, { mode: 0o700 }).catch(err => { if (err.code !== "EEXIST") throw err; });
    return open(child, directoryFlags);
  });
}

export const openBrokerResults = (agentDir: string, create: boolean) => openBrokerDirectory(agentDir, "spawn-results", create);
export const openBrokerRequests = (agentDir: string, create = false) => openBrokerDirectory(agentDir, "spawn-requests", create);

/** Open a single-link regular file through its descriptor. The caller pins
 * the parent for privileged reads. Nonblocking open also refuses FIFOs safely. */
export async function withPinnedRegularFile<T>(path: string, use: (file: FileHandle, info: BigIntStats) => Promise<T>, append = false): Promise<T> {
  const flags = append ? constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK : regularFileFlags;
  const file = await open(path, flags, 0o600);
  try {
    const info = await file.stat({ bigint: true });
    const entry = await lstat(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || !entry.isFile() || entry.nlink !== 1n ||
        entry.dev !== info.dev || entry.ino !== info.ino) throw new Error("Expected the same single-link regular file");
    return await use(file, info);
  } finally { await file.close(); }
}

export async function readBoundedRegularFile(path: string, maxBytes: number, tail = false, reserve?: (bytes: number) => void) {
  return withPinnedRegularFile(path, async (file, info) => {
    const size = Number(info.size);
    if (!Number.isSafeInteger(size) || (!tail && size > maxBytes)) throw new Error("File exceeds the read limit");
    const start = tail ? Math.max(0, size - maxBytes) : 0;
    reserve?.(size - start);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { text: buffer.toString("utf8", 0, offset), truncated: start > 0, size,
      birthtimeMs: Number(info.birthtimeNs) / 1e6, mtimeMs: Number(info.mtimeNs) / 1e6 };
  });
}
