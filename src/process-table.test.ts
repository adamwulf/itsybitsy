import { expect, test } from "bun:test";
import {
  parseDarwinParentPids, parseDarwinProcessStart, readDarwinParentPids, readDarwinProcessStart,
} from "./process-table";

test.skipIf(process.platform !== "darwin")("reads the kernel parent table, including launchd", () => {
  const parents = readDarwinParentPids();
  expect(parents?.get(process.pid)).toBe(process.ppid);
  expect(parents?.get(1)).toBe(0);
});

test.skipIf(process.platform !== "darwin")("reads the kernel start time for live PIDs", () => {
  const expected = (Date.now() - process.uptime() * 1_000) / 1_000;
  const start = readDarwinProcessStart(process.pid);
  expect(start).not.toBeNull();
  expect(Math.abs(start! - expected)).toBeLessThan(5);
  expect(readDarwinProcessStart(1)).toBeGreaterThan(0);
  expect(readDarwinProcessStart(0x7fffffff)).toBeNull();
});

function processRecord(pid: number, ppid: number): Buffer {
  const record = Buffer.alloc(648);
  record.writeBigInt64LE(1_700_000_000n, 0);
  record.writeInt32LE(234_567, 8);
  record.writeInt32LE(pid, 40);
  record.writeInt32LE(ppid, 560);
  return record;
}

test("rejects the entire parent table if a record is partial or invalid", () => {
  const launchd = processRecord(1, 0);
  const child = processRecord(42, 1);
  expect(parseDarwinParentPids(Buffer.concat([launchd, child]))).toEqual(new Map([[1, 0], [42, 1]]));
  expect(parseDarwinParentPids(Buffer.alloc(0))).toBeNull();
  expect(parseDarwinParentPids(Buffer.concat([launchd, child.subarray(0, -1)]))).toBeNull();
  expect(parseDarwinParentPids(Buffer.concat([launchd, launchd]))).toBeNull();
  expect(parseDarwinParentPids(Buffer.concat([launchd, processRecord(-1, 1)]))).toBeNull();
  expect(parseDarwinParentPids(Buffer.concat([launchd, processRecord(42, -1)]))).toBeNull();
  expect(parseDarwinParentPids(Buffer.concat([launchd, processRecord(42, 42)]))).toBeNull();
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
