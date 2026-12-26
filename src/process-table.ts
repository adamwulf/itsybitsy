/**
 * Process inspection. Snapshots and individual records carry PID, parent PID,
 * start time in whole epoch seconds, and the kernel's short process name.
 * Arguments and environment are read separately so an unreadable command
 * line does not hide a process from its ancestry. A null observation means
 * the process disappeared or the requested information could not be read.
 * Darwin command strings join argv with spaces. Only C0 controls, DEL and C1
 * controls are escaped (\t, \n, \r or octal) so printable Unicode paths
 * survive verbatim and control characters cannot start new output lines.
 * Darwin reads records and argv through sysctl. Cwd lookups use lsof on
 * macOS, and the denial collector uses the libproc subsecond birth reader.
 * Other platforms retain their ps backend and existing cwd readers.
 */
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { constants } from "node:os";
import { execFile } from "node:child_process";
import { readlink, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { runCmd, type SpawnFn } from "./types";

const CTL_KERN = 1;
const KERN_PROC = 14;
const KERN_PROC_ALL = 0;
const KERN_PROC_PID = 1;
const KERN_PROCARGS2 = 49;
// 16,000 processes occupy about 10 MiB, before the kernel's estimate padding.
const MAX_TABLE_BYTES = 16 * 1024 * 1024;

// The 64-bit Darwin kinfo_proc layout from sys/sysctl.h and sys/proc.h.
const RECORD_BYTES = 648;
const START_SECONDS_OFFSET = 0; // kp_proc.p_starttime.tv_sec
const START_MICROSECONDS_OFFSET = 8; // kp_proc.p_starttime.tv_usec
const PID_OFFSET = 40; // kp_proc.p_pid
const NAME_OFFSET = 243; // kp_proc.p_comm[17]
const PPID_OFFSET = 560; // kp_eproc.e_ppid

export interface ProcessRecord {
  pid: number;
  ppid: number;
  started: number | null;
  name: string;
  /** The portable snapshot's command name, when it supplies one. */
  argv0?: string;
}

export interface ProcessCommand {
  pid: number;
  command: string;
  /** Original argument boundaries when the reader can provide them. */
  argv?: string[];
}

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function openProcessSysctl() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  });
}

// Retain the handle for the module's lifetime. A process scan can make
// hundreds of calls and reopening libSystem for each one dominates the scan.
let processSysctl: ReturnType<typeof openProcessSysctl> | undefined;

function processSymbols() {
  return (processSysctl ??= openProcessSysctl()).symbols;
}

export function parseDarwinProcessTable(data: Buffer): Map<number, ProcessRecord> | null {
  if (!data.length || data.length > MAX_TABLE_BYTES || data.length % RECORD_BYTES !== 0) return null;
  const processes = new Map<number, ProcessRecord>();
  for (let offset = 0; offset < data.length; offset += RECORD_BYTES) {
    const row = parseDarwinRecord(data.subarray(offset, offset + RECORD_BYTES));
    if (!row || processes.has(row.pid)) return null;
    processes.set(row.pid, row);
  }
  return processes;
}

function readDarwinProcessTable(): Map<number, ProcessRecord> | null {
  const { sysctl, __error } = processSymbols();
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
      const processes = parseDarwinProcessTable(data.subarray(0, Number(size[0])));
      // Check known rows before trusting offsets for other PIDs.
      if (processes?.get(1)?.ppid !== 0 || processes.get(process.pid)?.ppid !== process.ppid) return null;
      return processes;
    }
    if (read.i32(__error()!) !== constants.errno.ENOMEM || capacity === MAX_TABLE_BYTES) return null;
    capacity = Math.min(MAX_TABLE_BYTES, capacity * 2);
  }
  return null;
}

function parseDarwinRecord(data: Buffer): ProcessRecord | null {
  if (data.length !== RECORD_BYTES) return null;
  const pid = data.readInt32LE(PID_OFFSET);
  const ppid = data.readInt32LE(PPID_OFFSET);
  if (pid < 0 || ppid < 0 || (pid !== 0 && pid === ppid)) return null;
  const seconds = Number(data.readBigInt64LE(START_SECONDS_OFFSET));
  const microseconds = data.readInt32LE(START_MICROSECONDS_OFFSET);
  const started = Number.isSafeInteger(seconds) && seconds > 0 && microseconds >= 0 && microseconds < 1_000_000
    ? seconds : null;
  const name = data.toString("utf8", NAME_OFFSET, NAME_OFFSET + 17).split("\0", 1)[0]!;
  return { pid, ppid, started, name };
}

export function parseDarwinProcessStart(data: Buffer, pid: number): number | null {
  const record = parseDarwinRecord(data);
  return record?.pid === pid ? record.started : null;
}

function readDarwinProcess(pid: number): ProcessRecord | null {
  try {
    const { sysctl } = processSymbols();
    const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]);
    const data = Buffer.alloc(RECORD_BYTES);
    const size = new BigUint64Array([BigInt(RECORD_BYTES)]);
    if (sysctl(ptr(mib), mib.length, ptr(data), ptr(size), null, 0) !== 0 ||
        size[0] !== BigInt(RECORD_BYTES)) return null;
    const record = parseDarwinRecord(data);
    return record?.pid === pid ? record : null;
  } catch {
    return null;
  }
}

export interface ProcessBirth {
  pid: number;
  ppid: number;
  birth: string;
}

/** The denial collector preserves libproc's same-user visibility and subsecond
 * birth identity. ABI: sys/proc_info.h proc_bsdinfo, PROC_PIDTBSDINFO=3.
 */
export function openProcessBirthReader() {
  const lib = dlopen("/usr/lib/libproc.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  const data = Buffer.alloc(136);
  return {
    read(pid: number): ProcessBirth | null {
      const length = lib.symbols.proc_pidinfo(pid, 3, 0, ptr(data), data.length);
      if (length !== data.length || data.readUInt32LE(12) !== pid) return null;
      const seconds = data.readBigUInt64LE(120);
      const micros = data.readBigUInt64LE(128);
      if (!seconds || micros >= 1_000_000n) return null;
      return { pid, ppid: data.readUInt32LE(16), birth: `${seconds}:${micros}` };
    },
    close: () => lib.close(),
  };
}

interface ProcessArguments {
  executable: string;
  argv: string[];
  environment: string[];
}

export function parseDarwinProcessArguments(bytes: Buffer): ProcessArguments | null {
  if (bytes.length < 4) return null;
  const argc = bytes.readInt32LE();
  const execEnd = bytes.indexOf(0, 4);
  if (argc <= 0 || execEnd <= 4) return null;
  let offset = execEnd + 1;
  while (offset < bytes.length && bytes[offset] === 0) offset++;
  const argv: string[] = [];
  for (let i = 0; i < argc; i++) {
    const end = bytes.indexOf(0, offset);
    if (end < 0) return null;
    argv.push(bytes.toString("utf8", offset, end));
    offset = end + 1;
  }
  return {
    executable: bytes.toString("utf8", 4, execEnd),
    argv,
    environment: bytes.toString("utf8", offset).split("\0").filter(Boolean),
  };
}

function readDarwinProcessArguments(pid: number): ProcessArguments | null {
  if (!validPid(pid)) return null;
  try {
    const { sysctl } = processSymbols();
    const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
    const size = new BigUint64Array(1);
    if (sysctl(ptr(mib), mib.length, null, ptr(size), null, 0) !== 0 || size[0]! < 4n || size[0]! > 8_388_608n) return null;
    const data = Buffer.alloc(Number(size[0]));
    if (sysctl(ptr(mib), mib.length, ptr(data), ptr(size), null, 0) !== 0 || size[0]! > data.length) return null;
    return parseDarwinProcessArguments(data.subarray(0, Number(size[0])));
  } catch {
    return null;
  }
}

/** Darwin can read argv for processes owned by this user. */
export function readProcessArgv(pid: number): string[] | null {
  return process.platform === "darwin" ? readDarwinProcessArguments(pid)?.argv ?? null : null;
}

export function formatDarwinProcessCommand(argv: string[]): string {
  return argv.join(" ").replace(/[\x00-\x1f\x7f-\x9f]/g, character => {
    switch (character) {
      case "\t": return "\\t";
      case "\n": return "\\n";
      case "\r": return "\\r";
      default: return "\\" + character.charCodeAt(0).toString(8).padStart(3, "0");
    }
  });
}

function readDarwinProcessCommand(pid: number): ProcessCommand | null {
  const argv = readProcessArgv(pid);
  return argv && { pid, command: formatDarwinProcessCommand(argv), argv };
}

export function processHasEnvironmentEntry(pid: number, entry: string): boolean {
  if (!validPid(pid)) return false;
  if (process.platform === "darwin") return readDarwinProcessArguments(pid)?.environment.includes(entry) ?? false;
  try {
    // Preserve the existing Linux exec-environment check.
    return process.platform === "linux" && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(entry);
  } catch {
    return false;
  }
}

const ABSOLUTE_PS = "/bin/ps";
const locale = { LC_ALL: "C", LC_TIME: "C" };
const execFileAsync = promisify(execFile);
const spawnProcess: SpawnFn = (cmd, opts) => Bun.spawn(cmd, opts) as ReturnType<SpawnFn>;

function parseStart(stdout: string): number | null {
  const epochMs = Date.parse(stdout.trim());
  return Number.isFinite(epochMs) ? Math.floor(epochMs / 1000) : null;
}

/** Read a set of start times, retaining the asynchronous batch on other platforms. */
export async function readProcessStarts(pids: number[]): Promise<Map<number, number | null>> {
  if (pids.length === 0) return new Map();
  if (process.platform === "darwin") return new Map(pids.map(pid => [pid, readProcessStart(pid)]));
  try {
    const proc = Bun.spawn(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], {
      stdout: "pipe", stderr: "ignore", env: { ...process.env, ...locale },
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    const starts = new Map<number, number | null>();
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match) starts.set(Number(match[1]), parseStart(match[2]!));
    }
    return starts;
  } catch {
    return new Map();
  }
}

export function readProcessStart(pid: number, identity = false): number | null {
  if (!validPid(pid)) return null;
  if (process.platform === "darwin") return readDarwinProcess(pid)?.started ?? null;
  try {
    // The shared caller identity check also requires signal 0 off Darwin.
    if (identity) process.kill(pid, 0);
    const result = Bun.spawnSync([identity ? ABSOLUTE_PS : "ps", "-o", "lstart=", "-p", String(pid)], {
      stdout: "pipe", stderr: identity ? "pipe" : "ignore",
      ...(identity ? { timeout: 2_000, env: locale } : { env: { ...process.env, ...locale } }),
    });
    return result.exitCode === 0 && (!identity || result.stdout.length <= 1_024) ? parseStart(result.stdout.toString()) : null;
  } catch {
    return null;
  }
}

/** A bounded probe distinguishes cancellation from an unavailable start. */
export async function readBoundedProcessStart(
  pid: number,
  halted: () => boolean,
  run: (cmd: string[], env: NodeJS.ProcessEnv) => Promise<{ exitCode: number; stdout: string; halted: boolean; cut: boolean }>,
): Promise<{ value: number | null } | null> {
  if (halted()) return null;
  if (process.platform === "darwin") {
    const value = readProcessStart(pid);
    return halted() ? null : { value };
  }
  try {
    const result = await run(["ps", "-o", "lstart=", "-p", String(pid)], { ...process.env, ...locale });
    if (result.halted || result.cut) return null;
    return { value: result.exitCode === 0 ? parseStart(result.stdout) : null };
  } catch {
    return halted() ? null : { value: null };
  }
}

/** Null for a table with no processes: ps always lists some, so its output was lost. */
function parseParentPids(table: string): Map<number, number> | null {
  const parents = new Map<number, number>();
  for (const line of table.split("\n")) {
    const fields = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (fields) parents.set(Number(fields[1]), Number(fields[2]));
  }
  return parents.size > 0 ? parents : null;
}

/** One ancestry snapshot, including the launching service at PID 1. */
export function readProcessParents(): Map<number, number> | null {
  if (process.platform === "darwin") {
    const records = readDarwinProcessTable();
    return records && new Map([...records].map(([pid, row]) => [pid, row.ppid]));
  }
  const result = Bun.spawnSync([ABSOLUTE_PS, "-axo", "pid=,ppid="], {
    stdout: "pipe", stderr: "pipe", timeout: 2_000, env: locale,
  });
  return result.exitCode === 0 && result.stdout.length <= 4 * 1024 * 1024 ? parseParentPids(result.stdout.toString()) : null;
}

/** Watchdog ancestry lookup. Retain the asynchronous fallback off Darwin. */
export async function readProcessParentsAsync(): Promise<Map<number, number> | null> {
  if (process.platform === "darwin") return readProcessParents();
  const result = await runCmd(spawnProcess, [ABSOLUTE_PS, "-axo", "pid=,ppid="]);
  return result.exitCode === 0 ? parseParentPids(result.stdout) : null;
}

export async function readProcessTable(signal?: AbortSignal): Promise<Map<number, ProcessRecord> | null> {
  if (signal?.aborted) return null;
  if (process.platform === "darwin") return readDarwinProcessTable();
  const { stdout } = await execFileAsync(ABSOLUTE_PS, ["-axww", "-o", "pid=PID,ppid=PPID,lstart=STARTED,ucomm=KERNEL,comm=COMMAND"], {
    signal, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: "C" },
  });
  const [header, ...rows] = stdout.split("\n");
  if (!header || !/^\s*PID\s+PPID\s+STARTED\s+KERNEL\s+COMMAND\s*$/.test(header)) return null;
  const kernel = header.indexOf("KERNEL");
  const command = header.indexOf("COMMAND");
  const processes = new Map<number, ProcessRecord>();
  for (const line of rows) {
    // Column widths are in bytes, including when a name contains spaces.
    const bytes = Buffer.from(line);
    const ids = /^\s*(\d+)\s+(\d+)\s+(.+?)\s+$/.exec(bytes.toString("utf8", 0, kernel));
    if (!ids) continue;
    const pid = Number(ids[1]);
    processes.set(pid, {
      pid, ppid: Number(ids[2]), started: parseStart(ids[3]!),
      name: bytes.toString("utf8", kernel, command).trim(),
      argv0: bytes.toString("utf8", command).trim(),
    });
  }
  return processes;
}

/** The invocation name used for the second name in caller ancestry. */
export function readProcessArgv0(record: ProcessRecord): string | null {
  return record.argv0 ?? readProcessArgv(record.pid)?.[0] ?? null;
}

export async function readProcessParent(
  pid: number,
  run: (cmd: string[]) => Promise<{ exitCode: number; stdout: string; halted?: boolean; cut?: boolean }> = cmd => runCmd(spawnProcess, cmd),
): Promise<number | null> {
  if (!validPid(pid)) return null;
  if (process.platform === "darwin") return readDarwinProcess(pid)?.ppid ?? null;
  const result = await run(["ps", "-o", "ppid=", "-p", String(pid)]);
  const parent = result.stdout.trim();
  return result.exitCode === 0 && !result.halted && !result.cut && /^\d+$/.test(parent) ? Number(parent) : null;
}

function processCommandArgs(pid: number, wide: boolean): string[] {
  return wide ? [ABSOLUTE_PS, "-ww", "-p", String(pid), "-o", "command="] : ["ps", "-o", "command=", "-p", String(pid)];
}

export function readProcessCommandSync(pid: number): string | null {
  if (!validPid(pid)) return null;
  if (process.platform === "darwin") return readDarwinProcessCommand(pid)?.command ?? null;
  const result = Bun.spawnSync(processCommandArgs(pid, true), { stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

export async function readProcessCommand(pid: number, wide = false): Promise<string | null> {
  return (await readProcessCommandRecord(pid, wide))?.command ?? null;
}

/** A command line and its argument boundaries when available. */
export async function readProcessCommandRecord(pid: number, wide = false): Promise<ProcessCommand | null> {
  if (!validPid(pid)) return null;
  if (process.platform === "darwin") return readDarwinProcessCommand(pid);
  const result = await runCmd(spawnProcess, processCommandArgs(pid, wide));
  if (result.exitCode !== 0) return null;
  return { pid, command: wide ? result.stdout : result.stdout.split("\n", 1)[0]!.trim() };
}

/** Read all command lines. Unreadable individual Darwin processes are skipped. */
export async function readProcessCommands(wide = false): Promise<ProcessCommand[]> {
  if (process.platform === "darwin") {
    const processes = readDarwinProcessTable();
    if (!processes) throw new Error("Cannot read process table");
    const commands: ProcessCommand[] = [];
    for (const pid of processes.keys()) {
      const process = readDarwinProcessCommand(pid);
      if (process?.command) commands.push(process);
    }
    return commands;
  }
  const argv = wide ? ["ps", "-A", "-ww", "-o", "pid=,command="] : ["ps", "-o", "pid=,command=", "-A"];
  const result = await runCmd(spawnProcess, argv);
  if (result.exitCode !== 0) throw new Error(`Process listing exited with status ${result.exitCode}`);
  const commands: ProcessCommand[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (match && Number(match[1]) > 0 && match[2]!.trim()) commands.push({ pid: Number(match[1]), command: match[2]!.trim() });
  }
  return commands;
}

/** Direct children, optionally matched by a regular expression against their command line. */
export async function readChildPids(parent: number, match?: string, spawn: SpawnFn = spawnProcess): Promise<number[]> {
  if (!validPid(parent)) return [];
  if (process.platform === "darwin") {
    const records = readDarwinProcessTable();
    if (!records) return [];
    // Match pgrep's exclusion of itself and all of its ancestors.
    const callerChain = new Set<number>();
    let pid = process.pid;
    while (pid > 0 && !callerChain.has(pid)) {
      callerChain.add(pid);
      pid = records.get(pid)?.ppid ?? 0;
    }
    const pattern = match === undefined ? null : new RegExp(match);
    return [...records.values()]
      .filter(row => row.ppid === parent && !callerChain.has(row.pid) && (!pattern || pattern.test(readDarwinProcessCommand(row.pid)?.command ?? "")))
      .map(row => row.pid)
      .sort((a, b) => a - b);
  }
  const result = await runCmd(spawn, ["pgrep", "-P", String(parent), ...(match === undefined ? [] : ["-f", match])]);
  return result.exitCode === 0 ? result.stdout.split("\n").map(Number).filter(validPid) : [];
}

export interface ProcessCwd {
  path: string;
  inode: bigint | null;
}

/**
 * Parse `lsof -Fpin` output into a pid → cwd map. A `p<pid>` line starts a
 * process set, an `i<inode>` line gives the inode and an `n<path>` line the
 * path of the current process's file; every other field lsof always emits
 * (e.g. `f<fd>`) is ignored. The first `i` and `n` line of a process win. A
 * process with no `n` line is absent from the map.
 */
function parseLsofCwds(stdout: string): Map<number, ProcessCwd> {
  const cwds = new Map<number, ProcessCwd>();
  const inodes = new Map<number, bigint>();
  let currentPid: number | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) {
      const pid = parseInt(line.slice(1), 10);
      currentPid = isNaN(pid) ? null : pid;
    } else if (currentPid === null) {
      continue;
    } else if (line.startsWith("i") && /^\d+$/.test(line.slice(1)) && !inodes.has(currentPid)) {
      inodes.set(currentPid, BigInt(line.slice(1)));
    } else if (line.startsWith("n") && !cwds.has(currentPid)) {
      cwds.set(currentPid, { path: line.slice(1), inode: null });
    }
  }
  for (const [pid, cwd] of cwds) cwd.inode = inodes.get(pid) ?? null;
  return cwds;
}

/** Linux: a process's cwd from /proc/<pid>/cwd, or null when unreadable. */
async function readProcCwd(pid: number): Promise<ProcessCwd | null> {
  try {
    const path = await readlink(`/proc/${pid}/cwd`);
    let inode: bigint | null = null;
    try {
      inode = (await stat(`/proc/${pid}/cwd`, { bigint: true })).ino;
    } catch { /* inode unknown: judged by the path alone */ }
    return { path, inode };
  } catch {
    return null;
  }
}

/** Create a cwd reader for the candidates from a process listing.
 * Darwin reads the candidate cwd and inode in one lsof call, accepting partial
 * output on exit 1. An escaped name is not a path we can safely check.
 * Other platforms preserve their existing per-PID cwd read.
 */
export async function readProcessCwds(
  pids: number[], spawn: SpawnFn = spawnProcess,
): Promise<(pid: number) => Promise<ProcessCwd | null>> {
  if (process.platform !== "darwin") return readProcCwd;
  const result = await runCmd(spawn, ["lsof", "-a", "-d", "cwd", "-p", pids.join(","), "-Fpin"]);
  const cwds = parseLsofCwds(result.stdout);
  return async pid => {
    const cwd = cwds.get(pid);
    return cwd && !/[\\^]/.test(cwd.path) ? cwd : null;
  };
}

/** A fresh cwd lookup for diagnostics, including their original lsof exit check. */
export async function readProcessCwd(pid: number, spawn: SpawnFn = spawnProcess): Promise<string | null> {
  if (!validPid(pid)) return null;
  if (process.platform !== "darwin") {
    try {
      return await readlink(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  const result = await runCmd(spawn, ["lsof", "-a", "-d", "cwd", "-p", String(pid), "-Fn"]);
  if (result.exitCode !== 0) return null;
  return result.stdout.split("\n").find(line => line.startsWith("n"))?.slice(1) ?? null;
}
