import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { flock, LOCK_EX, LOCK_NB, LOCK_SH } from "../file-lock";
import { userHome } from "../home";
import { logWarning } from "../watch-log";

export type AgentTypeFile = { name: string; content: string };

export const AGENT_TYPE_FILE_LIMITS = {
  maxFiles: 128,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxNameBytes: 255,
} as const;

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

async function openIfPresent(path: string, flags: number) {
  try {
    return await open(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function withAgentTypeLock<T>(root: string, lock: number, action: () => Promise<T>): Promise<T | null> {
  // The machine-wide directory has a stable inode even on the first receive,
  // when agent-types itself may not exist.
  const directory = await openIfPresent(root, constants.O_RDONLY | constants.O_DIRECTORY);
  if (!directory) return null;
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (flock(directory.fd, lock | LOCK_NB) === 0) return await action();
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

export async function readAgentTypeFiles(): Promise<AgentTypeFile[]> {
  const root = join(userHome(), ".itsybitsy");
  const dir = join(root, "agent-types");
  const snapshot = await withAgentTypeLock(root, LOCK_SH, async () => {
    const entries = await markdownEntries(dir);
    if (!entries) return null;
    const symlink = entries.find(entry => entry.isSymbolicLink());
    if (symlink) throw new Error(`Cannot publish symlinked agent type ${JSON.stringify(symlink.name)}`);
    const names = entries.filter(entry => entry.isFile()).map(entry => entry.name).sort();
    if (names.length > AGENT_TYPE_FILE_LIMITS.maxFiles) throw new Error("Too many agent type files");
    const seen = new Set<string>();
    const files: AgentTypeFile[] = [];
    const buffer = Buffer.allocUnsafe(AGENT_TYPE_FILE_LIMITS.maxFileBytes + 1);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let total = 0;
    for (const name of names) {
      checkName(name, seen);
      const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error(`Agent type ${JSON.stringify(name)} changed during snapshot`);
        checkSize(name, stat.size, total);
        const limit = Math.min(buffer.length, AGENT_TYPE_FILE_LIMITS.maxTotalBytes - total + 1);
        let size = 0;
        while (size < limit) {
          const { bytesRead } = await file.read(buffer, size, limit - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        checkSize(name, size, total);
        files.push({ name, content: decoder.decode(buffer.subarray(0, size)) });
        total += size;
      } finally {
        await file.close();
      }
    }
    return files;
  });
  if (!snapshot) throw new Error("Agent type directory is missing. Run ib init-types before publishing.");
  return snapshot;
}

async function cleanStage(path: string) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    logWarning(`[peers] Could not clean agent type staging directory ${path}: ${error}`);
  }
}

async function saveBackup(root: string, previous: string, hasFiles: boolean) {
  const backups = join(root, "agent-types-backups");
  await mkdir(backups, { recursive: true, mode: 0o700 });
  if (!(await lstat(backups)).isDirectory()) throw new Error("Agent type backup path must be a plain directory");
  const staging = await mkdtemp(join(backups, ".publish-"));
  const archive = join(staging, "backup.zip");
  const backup = join(backups, `agent-types-${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}.zip`);
  try {
    if (hasFiles) {
      const zip = Bun.spawn({
        cmd: ["/usr/bin/zip", "-q", "-r", "-nw", "-MM", archive, "."],
        cwd: previous,
        env: { ...process.env, ZIP: "", ZIPOPT: "" },
        stdout: "ignore",
        stderr: "ignore",
      });
      const status = await zip.exited;
      if (status !== 0) throw new Error(`Agent type ZIP backup failed (zip exit ${status})`);
      await chmod(archive, 0o600);
    } else {
      // Info-ZIP refuses an empty input. A ZIP with zero entries consists of
      // the 22-byte end-of-central-directory record with all counts zero.
      const emptyZip = Buffer.alloc(22);
      emptyZip.writeUInt32LE(0x06054b50);
      await writeFile(archive, emptyZip, { flag: "wx", mode: 0o600 });
    }
    // Publish the complete archive without replacing any earlier backup.
    await link(archive, backup);
    return backup;
  } finally {
    await cleanStage(staging);
  }
}

async function applyFiles(
  dir: string, previous: string, next: string, oldNames: string[] | null, files: AgentTypeFile[], backup: string,
) {
  const before = new Set(oldNames);
  const after = new Set(files.map(file => file.name));
  const undo: (() => Promise<void>)[] = [];
  try {
    if (!oldNames) {
      await mkdir(dir, { mode: 0o700 });
      undo.push(() => rmdir(dir));
    }
    // Clear obsolete spellings first so a case-only rename works on APFS.
    for (const name of before) {
      if (after.has(name)) continue;
      const target = join(dir, name);
      await unlink(target);
      undo.push(() => link(join(previous, name), target));
    }
    for (const { name } of files) {
      const target = join(dir, name);
      const staged = join(next, name);
      if (before.has(name)) {
        await rename(staged, target);
        undo.push(() => rename(join(previous, name), target));
      } else {
        // Exclusive publication preserves unrelated entries, including a
        // directory or symlink that already has the incoming name.
        try {
          await link(staged, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error(`Agent type filename conflicts with an existing entry: ${JSON.stringify(name)}`, { cause: error });
          }
          throw error;
        }
        undo.push(() => unlink(target));
      }
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], `Could not roll back agent types. Backup: ${backup}`);
    }
    throw error;
  }
}

/** Replace the machine-wide regular Markdown files and return the backup path. */
export async function replaceAgentTypeFiles(files: AgentTypeFile[]): Promise<string> {
  validateAgentTypeFiles(files);
  const snapshot = files.map(({ name, content }) => ({ name, content }));
  const root = join(userHome(), ".itsybitsy");
  const dir = join(root, "agent-types");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const backup = await withAgentTypeLock(root, LOCK_EX, async () => {
    const entries = await markdownEntries(dir);
    const oldNames = entries?.filter(entry => entry.isFile()).map(entry => entry.name).sort() ?? null;
    const stage = await mkdtemp(join(oldNames ? dir : root, ".publish-"));
    const previous = join(stage, "previous");
    const next = join(stage, "next");
    try {
      await mkdir(previous);
      await mkdir(next);
      for (const name of oldNames ?? []) {
        const saved = join(previous, name);
        await link(join(dir, name), saved);
        if (!(await lstat(saved)).isFile()) throw new Error("Agent type file changed while staging backup");
      }
      for (const { name, content } of snapshot) {
        await writeFile(join(next, name), content, { flag: "wx", mode: 0o600 });
      }
      const backup = await saveBackup(root, previous, !!oldNames?.length);
      await applyFiles(dir, previous, next, oldNames, snapshot, backup);
      return backup;
    } finally {
      await cleanStage(stage);
    }
  });
  if (backup === null) throw new Error("Agent type directory disappeared before replacement");
  return backup;
}
