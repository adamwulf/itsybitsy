import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sealDir } from "./agent-seal";
import { flock, LOCK_EX, LOCK_NB, LOCK_SH } from "./file-lock";
import { canonicalizeSandboxPath } from "./sandbox";

export interface WatchdogIdentity {
  pid: number;
  /** Process start time in epoch seconds, when available. */
  startedAt: number | null;
  build: string;
}

export interface WatchdogOwner extends WatchdogIdentity {
  launchId: string;
  ready: boolean;
}

export interface WatchdogRuntime {
  launchId: string | null;
  owner: WatchdogOwner | null;
}

export interface WatchdogOwnership {
  markReady(): Promise<boolean>;
  release(): Promise<void>;
}

function runtimePaths(agentDir: string, home?: string) {
  const key = createHash("sha256").update(canonicalizeSandboxPath(agentDir)).digest("hex");
  const base = join(sealDir(home), "watchdogs", key);
  // Only the JSON is replaced. Both lock inodes survive release and agent recreation.
  return { state: base + ".json", stateLock: base + ".state.lock", lifetimeLock: base + ".lifetime.lock" };
}

type RuntimePaths = ReturnType<typeof runtimePaths>;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readRuntime(path: string): Promise<WatchdogRuntime | null> {
  try {
    const runtime: WatchdogRuntime | null = await Bun.file(path).json();
    if (!runtime || (runtime.launchId !== null && typeof runtime.launchId !== "string") ||
        (runtime.owner !== null && !isOwner(runtime.owner))) {
      throw new Error(`Invalid watchdog runtime: ${path}`);
    }
    return runtime;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function isOwner(owner: WatchdogOwner | undefined): boolean {
  return !!owner && typeof owner.launchId === "string" && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
    (owner.startedAt === null || Number.isFinite(owner.startedAt)) &&
    typeof owner.build === "string" && typeof owner.ready === "boolean";
}

async function writeRuntime(path: string, runtime: WatchdogRuntime): Promise<void> {
  const temporary = path + "." + randomUUID();
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(runtime) + "\n");
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function openExisting(path: string, flags: "r" | "r+"): Promise<FileHandle | null> {
  try {
    return await open(path, flags);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function acquireStateLock(path: string, create: boolean): Promise<FileHandle | null> {
  const lock = create ? await open(path, "a+", 0o600) : await openExisting(path, "r+");
  if (!lock) return null;
  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (flock(lock.fd, LOCK_EX | LOCK_NB) === 0) return lock;
      await Bun.sleep(10);
    }
    throw new Error(`Watchdog runtime update is busy: ${path}`);
  } catch (error) {
    await lock.close();
    throw error;
  }
}

async function withStateLock<T>(path: string, create: boolean, action: () => Promise<T>): Promise<T | null> {
  const lock = await acquireStateLock(path, create);
  if (!lock) return null;
  try {
    return await action();
  } finally {
    await lock.close();
  }
}

/** The last published state. A crash can leave an owner record behind. */
export async function readWatchdogRuntime(agentDir: string, home?: string): Promise<WatchdogRuntime | null> {
  return readRuntime(runtimePaths(agentDir, home).state);
}

/** The recorded owner whose lifetime lock is still held, even after launch invalidation. */
export async function readLiveWatchdogOwner(agentDir: string, home?: string): Promise<WatchdogOwner | null> {
  const paths = runtimePaths(agentDir, home);
  return withStateLock(paths.stateLock, false, async () => {
    const owner = (await readRuntime(paths.state))?.owner;
    if (!owner) return null;
    const lifetime = await openExisting(paths.lifetimeLock, "r");
    if (!lifetime) return null;
    try {
      return flock(lifetime.fd, LOCK_SH | LOCK_NB) === 0 ? null : owner;
    } finally {
      await lifetime.close();
    }
  });
}

export async function setWatchdogLaunch(agentDir: string, launchId: string | null, home?: string): Promise<void> {
  const paths = runtimePaths(agentDir, home);
  await mkdir(dirname(paths.state), { recursive: true, mode: 0o700 });
  await withStateLock(paths.stateLock, true, async () => {
    const runtime = await readRuntime(paths.state);
    await writeRuntime(paths.state, { launchId, owner: runtime?.owner ?? null });
  });
}

function matchesOwner(record: WatchdogOwner | null, owner: WatchdogOwner): record is WatchdogOwner {
  return record?.launchId === owner.launchId && record.pid === owner.pid &&
    record.startedAt === owner.startedAt && record.build === owner.build;
}

function ownershipHandle(paths: RuntimePaths, lifetime: FileHandle, owner: WatchdogOwner): WatchdogOwnership {
  let releasing: Promise<void> | undefined;
  async function release(): Promise<void> {
    let lock: FileHandle | null = null;
    try {
      lock = await acquireStateLock(paths.stateLock, false);
      if (!lock) return;
      const runtime = await readRuntime(paths.state);
      if (runtime && matchesOwner(runtime.owner, owner)) {
        await writeRuntime(paths.state, { ...runtime, owner: null });
      }
    } finally {
      try {
        await lifetime.close();
      } finally {
        await lock?.close();
      }
    }
  }

  return {
    async markReady() {
      if (releasing) return false;
      return (await withStateLock(paths.stateLock, false, async () => {
        const runtime = await readRuntime(paths.state);
        if (releasing || runtime?.launchId !== owner.launchId || !matchesOwner(runtime.owner, owner)) return false;
        if (!runtime.owner.ready) {
          await writeRuntime(paths.state, { ...runtime, owner: { ...owner, ready: true } });
        }
        return true;
      })) ?? false;
    },
    release() {
      return releasing ??= release();
    },
  };
}

export async function acquireWatchdogOwnership(
  agentDir: string,
  launchId: string,
  identity: WatchdogIdentity,
  home?: string,
): Promise<WatchdogOwnership | null> {
  const { pid, startedAt, build } = identity;
  const owner: WatchdogOwner = { pid, startedAt, build, launchId, ready: false };
  if (!isOwner(owner)) throw new Error("Invalid watchdog owner");
  const paths = runtimePaths(agentDir, home);
  const lock = await acquireStateLock(paths.stateLock, false);
  if (!lock) return null;
  let lifetime: FileHandle | undefined;
  let ownership: WatchdogOwnership | null = null;
  try {
    try {
      const runtime = await readRuntime(paths.state);
      if (runtime?.launchId !== launchId) return null;
      lifetime = await open(paths.lifetimeLock, "a+", 0o600);
      if (flock(lifetime.fd, LOCK_EX | LOCK_NB) !== 0) return null;
      // A leftover owner is stale once the kernel grants this lock.
      await writeRuntime(paths.state, { launchId, owner });
    } finally {
      await lock.close();
    }
    ownership = ownershipHandle(paths, lifetime, owner);
    return ownership;
  } finally {
    if (!ownership) await lifetime?.close();
  }
}
