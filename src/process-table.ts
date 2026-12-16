import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { constants } from "node:os";

const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_ALL = 0;
const KERN_PROC_PID = 1;
// 16,000 processes occupy about 10 MiB, before the kernel's estimate padding.
const MAX_TABLE_BYTES = 16 * 1024 * 1024;

// The 64-bit Darwin kinfo_proc layout from sys/sysctl.h and sys/proc.h.
const RECORD_BYTES = 648;
const START_SECONDS_OFFSET = 0; // kp_proc.p_starttime.tv_sec
const START_MICROSECONDS_OFFSET = 8; // kp_proc.p_starttime.tv_usec
const PID_OFFSET = 40; // kp_proc.p_pid
const PPID_OFFSET = 560; // kp_eproc.e_ppid

function openProcessSysctl() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  });
}

export function parseDarwinParentPids(data: Buffer): Map<number, number> | null {
  if (!data.length || data.length > MAX_TABLE_BYTES || data.length % RECORD_BYTES !== 0) return null;
  const parents = new Map<number, number>();
  for (let offset = 0; offset < data.length; offset += RECORD_BYTES) {
    const pid = data.readInt32LE(offset + PID_OFFSET);
    const ppid = data.readInt32LE(offset + PPID_OFFSET);
    if (pid < 0 || ppid < 0 || (pid !== 0 && pid === ppid) || parents.has(pid)) return null;
    parents.set(pid, ppid);
  }
  return parents;
}

/** Take one fresh Darwin process snapshot. */
export function readDarwinParentPids(): Map<number, number> | null {
  if (process.platform !== "darwin") return null;
  const lib = openProcessSysctl();
  try {
    const { sysctl, __error } = lib.symbols;
    const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_ALL]);
    const size = new BigUint64Array(1);
    if (sysctl(ptr(mib), mib.length, null, ptr(size), null, 0) !== 0) return null;
    const estimate = Number(size[0]);
    // The estimate includes slack. Try the capped read even when the estimate
    // exceeds the cap, so only the actual table length determines whether it fits.
    let capacity = Math.min(MAX_TABLE_BYTES, Math.max(RECORD_BYTES, estimate + Math.ceil(estimate / 4)));
    // Forks between the size query and the read can exhaust the spare space.
    for (let attempt = 0; attempt < 3; attempt++) {
      const data = Buffer.alloc(capacity);
      size[0] = BigInt(capacity);
      if (sysctl(ptr(mib), mib.length, ptr(data), ptr(size), null, 0) === 0) {
        if (size[0]! > capacity) return null;
        const parents = parseDarwinParentPids(data.subarray(0, Number(size[0])));
        // Check known rows before trusting offsets for other PIDs.
        if (parents?.get(1) !== 0 || parents.get(process.pid) !== process.ppid) return null;
        return parents;
      }
      if (read.i32(__error()!) !== constants.errno.ENOMEM || capacity === MAX_TABLE_BYTES) return null;
      capacity = Math.min(MAX_TABLE_BYTES, capacity * 2);
    }
    return null;
  } finally {
    lib.close();
  }
}

export function parseDarwinProcessStart(data: Buffer, pid: number): number | null {
  if (data.length !== RECORD_BYTES || data.readInt32LE(PID_OFFSET) !== pid) return null;
  const seconds = Number(data.readBigInt64LE(START_SECONDS_OFFSET));
  const microseconds = data.readInt32LE(START_MICROSECONDS_OFFSET);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || microseconds < 0 || microseconds >= 1_000_000) return null;
  // The caller's PID-write epoch and the previous ps check use whole seconds.
  return seconds;
}

/** Read a fresh start time for a Darwin PID, including root-owned processes. */
export function readDarwinProcessStart(pid: number): number | null {
  if (process.platform !== "darwin" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  try {
    const lib = openProcessSysctl();
    try {
      const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]);
      const data = Buffer.alloc(RECORD_BYTES);
      const size = new BigUint64Array([BigInt(RECORD_BYTES)]);
      if (lib.symbols.sysctl(ptr(mib), mib.length, ptr(data), ptr(size), null, 0) !== 0 ||
          size[0] !== BigInt(RECORD_BYTES)) return null;
      return parseDarwinProcessStart(data, pid);
    } finally {
      lib.close();
    }
  } catch {
    return null;
  }
}
