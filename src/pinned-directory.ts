import { constants } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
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
export const openBrokerRequests = (agentDir: string) => openBrokerDirectory(agentDir, "spawn-requests", false);

/** Read a single-link regular file through its descriptor. The caller pins
 * the parent for privileged reads. Nonblocking open also refuses FIFOs safely. */
export async function readBoundedRegularFile(path: string, maxBytes: number, tail = false) {
  const file = await open(path, regularFileFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a single-link regular file");
    if (!tail && info.size > maxBytes) throw new Error("File exceeds the read limit");
    const start = tail ? Math.max(0, info.size - maxBytes) : 0;
    const buffer = Buffer.alloc(info.size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { text: buffer.toString("utf8", 0, offset), truncated: start > 0, birthtimeMs: info.birthtimeMs };
  } finally { await file.close(); }
}
