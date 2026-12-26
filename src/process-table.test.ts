import { expect, spyOn, test } from "bun:test";
import {
  formatDarwinProcessCommand,
  parseDarwinProcessArguments, parseDarwinProcessTable, parseDarwinProcessStart,
  readChildPids, readProcessArgv, readProcessArgv0, readProcessCommand, readProcessCommandRecord, readProcessCommands, readProcessCommandSync, readProcessParent,
  readProcessParents, readProcessParentsAsync, readProcessStart, readProcessStarts, readProcessTable,
} from "./process-table";
import { waitFor } from "./test-utils";

test("Darwin command formatting preserves printable Unicode in paths", () => {
  expect(formatDarwinProcessCommand(["ib", "sandbox-proxy", "--log", "/fixture/café/記録.log"]))
    .toBe("ib sandbox-proxy --log /fixture/café/記録.log");
});

test("Darwin command formatting escapes controls onto one line", () => {
  const command = formatDarwinProcessCommand(["ib", "fixture\tline\nnext\r\0\x1b\x7f\u0085\u009f"]);
  expect(command).toBe("ib fixture\\tline\\nnext\\r\\000\\033\\177\\205\\237");
  expect(command).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
});

test.skipIf(process.platform !== "darwin")("reads the kernel parent table, including launchd", () => {
  const parents = readProcessParents();
  expect(parents?.get(process.pid)).toBe(process.ppid);
  expect(parents?.get(1)).toBe(0);
});

test.skipIf(process.platform !== "darwin")("reads the kernel start time for live PIDs", () => {
  const expected = (Date.now() - process.uptime() * 1_000) / 1_000;
  const start = readProcessStart(process.pid);
  expect(start).not.toBeNull();
  expect(Math.abs(start! - expected)).toBeLessThan(5);
  expect(readProcessStart(0x7fffffff)).toBeNull();
});

function processRecord(pid: number, ppid: number): Buffer {
  const record = Buffer.alloc(648);
  record.writeBigInt64LE(1_700_000_000n, 0);
  record.writeInt32LE(234_567, 8);
  record.writeInt32LE(pid, 40);
  record.write("fixture", 243);
  record.writeInt32LE(ppid, 560);
  return record;
}

test("rejects the entire parent table if a record is partial or invalid", () => {
  const launchd = processRecord(1, 0);
  const child = processRecord(42, 1);
  expect(parseDarwinProcessTable(Buffer.concat([launchd, child]))?.get(42)).toEqual({
    pid: 42, ppid: 1, started: 1_700_000_000, name: "fixture",
  });
  expect(parseDarwinProcessTable(Buffer.alloc(0))).toBeNull();
  expect(parseDarwinProcessTable(Buffer.concat([launchd, child.subarray(0, -1)]))).toBeNull();
  expect(parseDarwinProcessTable(Buffer.concat([launchd, launchd]))).toBeNull();
  expect(parseDarwinProcessTable(Buffer.concat([launchd, processRecord(-1, 1)]))).toBeNull();
  expect(parseDarwinProcessTable(Buffer.concat([launchd, processRecord(42, -1)]))).toBeNull();
  expect(parseDarwinProcessTable(Buffer.concat([launchd, processRecord(42, 42)]))).toBeNull();
});

test("requires a complete start-time record for the requested PID", () => {
  const record = processRecord(42, 1);
  expect(parseDarwinProcessStart(record, 42)).toBe(1_700_000_000);
  expect(parseDarwinProcessStart(record.subarray(0, -1), 42)).toBeNull();
  expect(parseDarwinProcessStart(record, 43)).toBeNull();
  record.writeInt32LE(1_000_000, 8);
  expect(parseDarwinProcessStart(record, 42)).toBeNull();
  record.writeInt32LE(0, 8);
  record.writeBigInt64LE(0n, 0);
  expect(parseDarwinProcessStart(record, 42)).toBeNull();
});


test("preserves argument boundaries and distinguishes argv from the environment", () => {
  const argc = Buffer.alloc(4);
  argc.writeInt32LE(4);
  const data = Buffer.concat([argc, Buffer.from("/path/to/bun\0\0bun\0two words\0\0KEY=argv\0KEY=env\0")]);
  expect(parseDarwinProcessArguments(data)).toEqual({
    executable: "/path/to/bun", argv: ["bun", "two words", "", "KEY=argv"], environment: ["KEY=env"],
  });
  expect(parseDarwinProcessArguments(data.subarray(0, 20))).toBeNull();
});

test.skipIf(process.platform !== "darwin")("reads live command arguments and kernel names", async () => {
  expect(readProcessArgv(process.pid)?.[0]).toBeTruthy();
  const table = await readProcessTable();
  expect(table?.get(1)?.name).toBe("launchd");
  expect(table?.get(process.pid)?.started).toBe(readProcessStart(process.pid));
});

test.skipIf(process.platform !== "darwin")("child lookups find an owned child and skip the caller and its ancestors", async () => {
  const argv0 = "/fixture/Dev Projects/claude";
  const child = Bun.spawn(["/bin/bash", "-c", 'exec -a "$1" /bin/cat', "fixture", argv0], {
    stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  const record = { pid: child.pid, ppid: process.pid, started: null, name: "cat" };
  try {
    await waitFor(() => readProcessArgv(child.pid)?.[0] === argv0, {
      message: "cat to exec with the fixture argv0",
    });
    expect(readProcessStart(child.pid)).toBeGreaterThan(0);
    expect(readProcessArgv0(record)).toBe(argv0);
    expect(await readProcessCommandRecord(child.pid)).toEqual({ pid: child.pid, command: argv0, argv: [argv0] });
    expect(await readChildPids(process.pid, argv0)).toContain(child.pid);
    expect(await readChildPids(process.pid)).toContain(child.pid);

    const parent = process.ppid;
    const grandparent = readProcessParents()?.get(parent);
    expect(grandparent).toBeGreaterThan(0);
    // Filter by command only within the owned tree. An unfiltered ancestry
    // check does not read the argv of other parallel test workers.
    expect(await readChildPids(parent)).not.toContain(process.pid);
    expect(await readChildPids(grandparent!)).not.toContain(parent);
  } finally {
    child.stdin.end();
    await child.exited;
  }
});

test("portable process commands preserve each caller's PATH or absolute lookup", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
    stdout: new Response("").body, stderr: null, exited: Promise.resolve(0),
  })) as unknown as typeof Bun.spawn);
  const spawnSync = spyOn(Bun, "spawnSync").mockImplementation((() => ({
    stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, success: true,
  })) as unknown as typeof Bun.spawnSync);
  try {
    const pid = process.pid;
    await readProcessStarts([pid]);
    await readProcessCommands(true);
    await readProcessCommands();
    await readProcessCommand(pid);
    await readProcessCommand(pid, true);
    await readProcessParent(pid);
    expect(await readProcessParentsAsync()).toBeNull();
    expect(spawn.mock.calls.map(([argv]) => argv[0])).toEqual([
      "ps", "ps", "ps", "ps", "/bin/ps", "ps", "/bin/ps",
    ]);

    readProcessStart(pid);
    readProcessStart(pid, true);
    // ps always lists processes, so an empty reply is a failed read: Bun 1.3.14
    // sometimes loses the output of spawnSync under heavy CPU load.
    expect(readProcessParents()).toBeNull();
    readProcessCommandSync(pid);
    expect(spawnSync.mock.calls.map(([argv]) => argv[0])).toEqual(["ps", "/bin/ps", "/bin/ps", "/bin/ps"]);
  } finally {
    spawn.mockRestore();
    spawnSync.mockRestore();
    Object.defineProperty(process, "platform", descriptor);
  }
});
