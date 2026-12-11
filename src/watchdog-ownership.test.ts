import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealDir } from "./agent-seal";
import {
  acquireWatchdogOwnership,
  readLiveWatchdogOwner,
  readWatchdogRuntime,
  setWatchdogLaunch,
  type WatchdogIdentity,
  type WatchdogOwnership,
} from "./watchdog-ownership";

const first = { pid: process.pid, startedAt: 123, build: "build-a" };
const second = { ...first, startedAt: null, build: "build-b" };

let home: string;
let agentDir: string;
let acquired: WatchdogOwnership[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "watchdog-ownership-"));
  agentDir = join(home, "agents", "worker");
  await mkdir(agentDir, { recursive: true });
  acquired = [];
});

afterEach(async () => {
  try {
    for (const handle of acquired) await handle.release();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function acquire(launchId: string, identity: WatchdogIdentity = first, dir = agentDir) {
  const handle = await acquireWatchdogOwnership(dir, launchId, identity, home);
  if (handle) acquired.push(handle);
  return handle;
}

test("only one overlapping start publishes an owner, which becomes ready separately", async () => {
  expect(await readWatchdogRuntime(agentDir, home)).toBeNull();
  expect(await readLiveWatchdogOwner(agentDir, home)).toBeNull();
  expect(await acquire("launch")).toBeNull();
  await setWatchdogLaunch(agentDir, "launch", home);
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "launch", owner: null });

  const [a, b] = await Promise.all([acquire("launch", first), acquire("launch", second)]);
  expect(Number(a !== null) + Number(b !== null)).toBe(1);
  const owner = { ...(a ? first : second), launchId: "launch", ready: false };
  const handle = (a ?? b)!;
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "launch", owner });
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual(owner);
  expect(await handle.markReady()).toBe(true);
  expect(await handle.markReady()).toBe(true);
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual({ ...owner, ready: true });
  await handle.release();
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "launch", owner: null });

  const next = await acquire("launch", owner);
  expect(next).not.toBeNull();
  expect(await handle.markReady()).toBe(false);
  await handle.release();
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual(owner);
});

test("invalidation preserves the old owner until release and fences stale starts and readiness", async () => {
  await setWatchdogLaunch(agentDir, "old", home);
  const old = await acquire("old");
  expect(old).not.toBeNull();
  const owner = { ...first, launchId: "old", ready: false };

  await setWatchdogLaunch(agentDir, null, home);
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: null, owner });
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual(owner);
  expect(await old!.markReady()).toBe(false);
  expect(await acquire("old")).toBeNull();

  await setWatchdogLaunch(agentDir, "new", home);
  expect(await acquire("old")).toBeNull();
  expect(await acquire("new")).toBeNull();
  await old!.release();
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "new", owner: null });
  expect(await acquire("new", second)).not.toBeNull();
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual({ ...second, launchId: "new", ready: false });
});

test("a launch update racing with an acquisition preserves the final desired launch and any owner", async () => {
  await setWatchdogLaunch(agentDir, "old", home);
  const [old] = await Promise.all([acquire("old"), setWatchdogLaunch(agentDir, "new", home)]);
  const owner = old ? { ...first, launchId: "old", ready: false } : null;
  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "new", owner });
  expect(await old?.markReady()).toBe(old ? false : undefined);
  await old?.release();
  expect(await acquire("new")).not.toBeNull();
});

test("the canonical directory keeps its lock inodes across agent recreation", async () => {
  const alias = join(home, "alias");
  await symlink(agentDir, alias);
  await setWatchdogLaunch(alias, "first", home);
  const original = await acquire("first");
  expect(original).not.toBeNull();
  expect(await acquire("first", first, alias)).toBeNull();

  const watchdogs = join(sealDir(home), "watchdogs");
  const lockFiles = (await readdir(watchdogs)).filter((file) => file.endsWith(".lock"));
  expect(lockFiles).toHaveLength(2);
  const lockInodes = () => Promise.all(lockFiles.map(async (file) => (await stat(join(watchdogs, file))).ino));
  const originalInodes = await lockInodes();

  await rm(agentDir, { recursive: true });
  await setWatchdogLaunch(agentDir, "recreated", home);
  await mkdir(agentDir);
  expect(await acquire("first")).toBeNull();
  expect(await acquire("recreated")).toBeNull();
  await original!.release();
  expect(await acquire("recreated", first, alias)).not.toBeNull();
  expect(await lockInodes()).toEqual(originalInodes);
});

test("a crash leaves the record but releases the lock for a replacement", async () => {
  await setWatchdogLaunch(agentDir, "launch", home);
  const child = Bun.spawn([process.execPath, "-e", `
    import { acquireWatchdogOwnership } from ${JSON.stringify(join(import.meta.dir, "watchdog-ownership.ts"))};
    const [agentDir, home] = process.argv.slice(1);
    const owner = await acquireWatchdogOwnership(agentDir, "launch", {
      pid: process.pid, startedAt: null, build: "child",
    }, home);
    if (!owner || !await owner.markReady()) process.exit(1);
    console.log("ready");
    setInterval(() => {}, 1000);
  `, agentDir, home], { stdout: "pipe", stderr: "inherit" });
  const output = child.stdout.getReader();
  const crashed = { launchId: "launch", pid: child.pid, startedAt: null, build: "child", ready: true };
  try {
    expect(new TextDecoder().decode((await output.read()).value)).toBe("ready\n");
    expect(await readLiveWatchdogOwner(agentDir, home)).toEqual(crashed);
    expect(await acquire("launch")).toBeNull();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await output.cancel();
  }

  expect(await readWatchdogRuntime(agentDir, home)).toEqual({ launchId: "launch", owner: crashed });
  expect(await readLiveWatchdogOwner(agentDir, home)).toBeNull();
  expect(await acquire("launch")).not.toBeNull();
  expect(await readLiveWatchdogOwner(agentDir, home)).toEqual({ ...first, launchId: "launch", ready: false });
});
