/** Boot and Seatbelt checks for the unsandboxed denial collector. */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { openProcessBirthReader, type ProcessBirth } from "./process-table";

export type ProcessObservation = ProcessBirth;

/** PID alone can be reused after a crash or reboot; PID + birth within one boot cannot. */
export const processIdentity = (p: Pick<ProcessObservation, "pid" | "birth">) => `${p.pid}:${p.birth}`;

export function openSandboxProcessReader() {
  if (process.platform !== "darwin") throw new Error("kernel denial collection requires macOS");
  const proc = openProcessBirthReader();
  const system = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    sandbox_check: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  const uuid = Buffer.alloc(64);
  const size = new BigUint64Array([64n]);
  const name = Buffer.from("kern.bootsessionuuid\0");
  if (system.symbols.sysctlbyname(ptr(name), ptr(uuid), ptr(size), null, 0) !== 0) {
    proc.close(); system.close(); throw new Error("cannot read kernel boot identity");
  }
  const boot = uuid.toString("utf8").split("\0")[0]!.toLowerCase();
  if (!/^[a-f0-9-]{36}$/.test(boot)) { proc.close(); system.close(); throw new Error("invalid kernel boot identity"); }
  // The kernel's answer for any process of this user: 0 = unsandboxed. Errors
  // (no such process) are non-zero too, so callers that require 0 fail closed.
  const sandboxed = (pid: number): boolean => system.symbols.sandbox_check(pid, null, 0) !== 0;
  return { boot, read: proc.read, sandboxed, close: () => { proc.close(); system.close(); } };
}
