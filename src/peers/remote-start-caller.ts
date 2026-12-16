import type { RemoteLifecycleAction } from "./remote-lifecycle";
import { constants, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { CLAUDE_PID_START_MARGIN_SECONDS } from "../agents";
import { coordinatorSenderPanePid, getLocalVerifiedSystemCodexLaunch, hasSystemCodexLaunchRecord, localCoordinatorLaunchPanePid, localRegisteredCoordinatorPanePid, type SystemCodexLaunch, type SystemCodexPane } from "../coordinator";
import { resolveDashboardCaller } from "../no-worktree-caller";
import { InjectionContext } from "../types";

interface DashboardCaller {
  stdinTTY?: boolean;
  stdoutTTY?: boolean;
  stderrTTY?: boolean;
  hasControllingTerminal?: () => Promise<boolean>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  pid: number;
  readProcessTable?(command: [string, ...string[]], signal: AbortSignal): Promise<string>;
  resolveCaller: typeof resolveDashboardCaller;
}

const execFileAsync = promisify(execFile);
const TMUX_START_DENIAL = "Remote starts are disabled inside tmux";
export const TMUX_SEND_DENIAL = "Remote sends from a human are disabled inside tmux; run ib send from a terminal outside tmux";

async function readProcessTable([file, ...args]: [string, ...string[]], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync(file, args, { signal, maxBuffer: 4 * 1024 * 1024, env: { LC_ALL: "C" } });
  return stdout;
}

interface Ancestor {
  parent: number;
  names: string[];
  started: string;
}

async function readProcesses(readTable: NonNullable<DashboardCaller["readProcessTable"]>, signal: AbortSignal): Promise<Map<number, Ancestor> | null> {
  const processes = new Map<number, Ancestor>();
  try {
    // ps pads columns in bytes. Use the headings so spaces within either name
    // are preserved and a blank field cannot borrow text from the next one.
    const table = await readTable(["/bin/ps", "-axww", "-o", "pid=PID,ppid=PPID,lstart=STARTED,ucomm=KERNEL,comm=COMMAND"], signal);
    if (signal.aborted) return null;
    const [header, ...rows] = table.split("\n");
    if (!header || !/^\s*PID\s+PPID\s+STARTED\s+KERNEL\s+COMMAND\s*$/.test(header)) return null;
    const kernel = header.indexOf("KERNEL");
    const command = header.indexOf("COMMAND");
    for (const line of rows) {
      const bytes = Buffer.from(line);
      const ids = /^\s*(\d+)\s+(\d+)\s+(.+?)\s+$/.exec(bytes.toString("utf8", 0, kernel));
      if (!ids) continue;
      const names = [bytes.toString("utf8", kernel, command).trim(), bytes.toString("utf8", command).trim()];
      processes.set(Number(ids[1]), { parent: Number(ids[2]), started: ids[3]!, names: names.map(name => basename(name)) });
    }
  } catch {
    return null;
  }
  return processes;
}

/** One ps snapshot. Require an unbroken chain from this process through PID 1. */
async function readAncestors(pid: number, readTable: NonNullable<DashboardCaller["readProcessTable"]>, signal: AbortSignal): Promise<Map<number, Ancestor> | null> {
  const processes = await readProcesses(readTable, signal);
  if (!processes) return null;
  const ancestry = new Map<number, Ancestor>();
  while (pid > 0 && !ancestry.has(pid)) {
    const process = processes.get(pid);
    // macOS ps may show "(launchd)" in comm when another user's argv is unreadable.
    // We also check ucomm, the kernel p_comm that a process cannot set. Agent
    // CLIs run as the same user, so ps can read their argv.
    if (!process || process.names.some(name => !name)) break;
    ancestry.set(pid, process);
    if (pid === 1) return ancestry;
    pid = process.parent;
  }
  return null;
}

async function hasControllingTerminal(): Promise<boolean> {
  try {
    const tty = await open("/dev/tty", constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
    await tty.close();
    return true;
  } catch { return false; }
}

async function classifyCaller(signal: AbortSignal, input: DashboardCaller | undefined, mode: "start" | "remote-send" | "local-send"): Promise<string | null> {
  const unverified = "Cannot verify the dashboard caller’s agent metadata for remote starts";
  try {
    const { stdinTTY, stdoutTTY, stderrTTY, hasControllingTerminal: controllingTTY, env, cwd, resolveCaller, pid, readProcessTable: readTable = readProcessTable } = input ?? {
      stdinTTY: process.stdin.isTTY, stdoutTTY: process.stdout.isTTY, stderrTTY: process.stderr.isTTY,
      hasControllingTerminal, env: process.env,
      cwd: process.cwd(), pid: process.pid, readProcessTable, resolveCaller: resolveDashboardCaller,
    };
    const humanSend = mode !== "start";
    const interactive = humanSend ? stdoutTTY === true || stderrTTY === true || await controllingTTY?.() : stdinTTY === true && stdoutTTY === true;
    if (!interactive) return "Remote starts require an interactive terminal";
    if (mode !== "local-send" && env.TMUX !== undefined) return mode === "start" ? TMUX_START_DENIAL : TMUX_SEND_DENIAL;
    const ancestors = await readAncestors(pid, readTable, signal);
    if (!ancestors) return "Cannot verify dashboard process ancestry for remote starts";
    for (const { names } of ancestors.values()) {
      const agent = names.find(name => ["claude", "codex", "agy"].includes(name.toLowerCase()));
      if (agent) return `Remote starts are disabled under ${agent}`;
    }
    // Verify shared-repo PID epochs against this same snapshot, without
    // running the ordinary caller resolver's synchronous process probes.
    const caller = await resolveCaller(cwd, new Set(ancestors.keys()), {
      ...(humanSend && { humanSend }),
      ...(mode === "local-send" && { localCheckout: true }),
      identityCurrent: (pid, epoch) => {
        const ancestor = ancestors.get(pid);
        return ancestor !== undefined && epoch !== undefined
          && Math.abs(Date.parse(ancestor.started) / 1_000 - epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
      },
    });
    if (caller === "no-agent") return null;
    if (caller === "agent") return "Only a human can start an agent on another machine";
    return unverified;
  } catch {
    return unverified;
  }
}

const startupClock = {
  now: () => performance.now(),
  setTimer(ms: number, callback: () => void) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

/** One startup decision, including process and filesystem reads, under one deadline. */
async function terminalCallerDenial(input: DashboardCaller | undefined, clock: typeof startupClock, mode: "start" | "remote-send" | "local-send"): Promise<string | null> {
  const timeout = "Remote starts are disabled because checking the dashboard caller timed out";
  const timeoutMs = 2_000;
  const deadline = clock.now() + timeoutMs;
  const controller = new AbortController();
  const expired = Promise.withResolvers<string>();
  const cancelTimer = clock.setTimer(timeoutMs, () => {
    expired.resolve(timeout);
    controller.abort();
  });
  try {
    const result = await Promise.race([expired.promise, classifyCaller(controller.signal, input, mode)]);
    return clock.now() >= deadline ? timeout : result;
  } finally {
    cancelTimer();
  }
}

export function remoteStartDenialAtStartup(input?: DashboardCaller, clock = startupClock): Promise<string | null> {
  return terminalCallerDenial(input, clock, "start");
}

export function humanSendTerminalDenial(input?: DashboardCaller, mode: "remote-send" | "local-send" = "remote-send"): Promise<string | null> {
  return terminalCallerDenial(input, startupClock, mode);
}

/** A cwd under the coordinator home identifies @system only inside its live pane's process tree. */
export async function isSystemPaneCaller(
  pid = process.pid,
  readPane = coordinatorSenderPanePid,
  readTable = readProcessTable,
): Promise<boolean> {
  if (readPane === coordinatorSenderPanePid && hasSystemCodexLaunchRecord()) {
    const launch = await getLocalVerifiedSystemCodexLaunch();
    return launch !== null && await isSystemCodexLaunchCaller(launch, pid, readTable);
  }
  return await systemPaneAncestry(pid, async () => ({ pane: await readPane(), requireClaude: false }), readTable);
}

/** Local attribution can identify the coordinator's launch pane before remote registration. */
export async function isLocalSystemPaneCaller(
  pid = process.pid,
  readRegisteredPane = localRegisteredCoordinatorPanePid,
  readLaunchPane = localCoordinatorLaunchPanePid,
  readTable = readProcessTable,
): Promise<boolean> {
  if (readRegisteredPane === localRegisteredCoordinatorPanePid && hasSystemCodexLaunchRecord()) {
    const launch = await getLocalVerifiedSystemCodexLaunch();
    return launch !== null && await isSystemCodexLaunchCaller(launch, pid, readTable);
  }
  return await systemPaneAncestry(pid, async () => {
    const pane = await readRegisteredPane().catch(() => null);
    return pane === null
      ? { pane: await readLaunchPane(), requireClaude: true }
      : { pane, requireClaude: false };
  }, readTable);
}

export const SYSTEM_CODEX_LAUNCH_ENV = "IB_SYSTEM_CODEX_LAUNCH";
const CODEX_PACKAGE_RUNNERS = new Set(["node", "bun"]);

/** Read the exec environment separately from argv, where a process could
 * include arbitrary strings that look like environment assignments. */
function hasSystemCodexNonce(pid: number, launchId: string): boolean {
  const token = `${SYSTEM_CODEX_LAUNCH_ENV}=${launchId}`;
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(token);
    }
    if (process.platform !== "darwin") return false;
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      // CTL_KERN / KERN_PROCARGS2: argc, exec path, NUL padding, argv, env.
      const mib = new Int32Array([1, 49, pid]);
      const size = new BigUint64Array(1);
      const sysctl = lib.symbols.sysctl;
      if (sysctl(ptr(mib), mib.length, null, ptr(size), null, 0) !== 0 || size[0]! < 4n || size[0]! > 8_388_608n) return false;
      const data = Buffer.alloc(Number(size[0]));
      if (sysctl(ptr(mib), mib.length, ptr(data), ptr(size), null, 0) !== 0) return false;
      const bytes = data.subarray(0, Number(size[0]));
      if (bytes.length < 4) return false;
      const argc = bytes.readInt32LE();
      const execEnd = bytes.indexOf(0, 4);
      if (argc <= 0 || execEnd < 0) return false;
      let offset = execEnd + 1;
      while (offset < bytes.length && bytes[offset] === 0) offset++;
      for (let i = 0; i < argc; i++) {
        const end = bytes.indexOf(0, offset);
        if (end < 0) return false;
        offset = end + 1;
      }
      return bytes.toString("utf8", offset).split("\0").includes(token);
    } finally {
      lib.close();
    }
  } catch {
    return false;
  }
}

export const systemCodexProcessTableCtx = new InjectionContext(readProcessTable);
export const systemCodexNonceCtx = new InjectionContext(hasSystemCodexNonce);

/** The package launcher has one direct native child. A direct install execs
 * in the pane process itself. Refuse either topology if it is ambiguous. */
export async function readSystemCodexNativeProcess(launch: SystemCodexPane): Promise<Pick<SystemCodexLaunch, "nativePid" | "nativeStartedAt"> | null> {
  const signal = AbortSignal.timeout(2_000);
  const processes = await readProcesses(systemCodexProcessTableCtx.fn, signal);
  const pane = processes?.get(launch.panePid);
  if (!processes || !pane || Date.parse(pane.started) / 1000 !== launch.startedAt || signal.aborted) return null;

  const candidates = [...processes].filter(([pid, row]) => row.names[0] === "codex" &&
    (pid === launch.panePid || (CODEX_PACKAGE_RUNNERS.has(pane.names[0]!) && row.parent === launch.panePid)));
  if (candidates.length !== 1) return null;
  const [nativePid, native] = candidates[0]!;
  const nativeStartedAt = Date.parse(native.started) / 1000;
  if (!Number.isSafeInteger(nativeStartedAt) || nativeStartedAt < launch.startedAt || !systemCodexNonceCtx.fn(nativePid, launch.launchId)) return null;
  return { nativePid, nativeStartedAt };
}

/** Verify the caller against the pinned native PID, even when the pane still
 * contains a live package launcher. */
export async function isSystemCodexLaunchCaller(
  launch: SystemCodexLaunch,
  pid = process.pid,
  readTable = readProcessTable,
): Promise<boolean> {
  if (pid === launch.nativePid) return false;
  const signal = AbortSignal.timeout(2_000);
  const ancestors = await readAncestors(pid, readTable, signal);
  const native = ancestors?.get(launch.nativePid);
  const pane = ancestors?.get(launch.panePid);
  if (!ancestors || !native || !pane || signal.aborted || native.names[0] !== "codex" ||
      Date.parse(native.started) / 1000 !== launch.nativeStartedAt || Date.parse(pane.started) / 1000 !== launch.startedAt ||
      (launch.nativePid !== launch.panePid && (native.parent !== launch.panePid || !CODEX_PACKAGE_RUNNERS.has(pane.names[0]!)))) return false;
  for (const [ancestorPid, { names }] of ancestors) {
    if (ancestorPid === launch.nativePid) return true;
    if (names[0] === "codex") return false;
  }
  return false;
}

async function systemPaneAncestry(
  pid: number,
  readPane: () => Promise<{ pane: number | null; requireClaude: boolean }>,
  readTable: typeof readProcessTable,
): Promise<boolean> {
  const signal = AbortSignal.timeout(2000);
  try {
    const { pane, requireClaude } = await readPane();
    if (pane === null || signal.aborted) return false;
    const ancestors = await readAncestors(pid, readTable, signal);
    if (signal.aborted || !ancestors) return false;
    let underClaude = false;
    for (const [ancestorPid, { names }] of ancestors) {
      if (ancestorPid === pane) return !requireClaude || underClaude;
      if (ancestorPid !== pid && names.some(name => name.toLowerCase() === "claude")) underClaude = true;
    }
    return false;
  } catch { return false; }
}

/** Check the named CLI and its recorded agent ancestor in one process snapshot.
 * This verifies the named process tree, not the writer of a broker record. */
export async function isAgentSendProcess(
  origin: { pid: number; start: number | null }, meta: { claude_pid: string; claude_pid_epoch?: number },
  readTable = readProcessTable,
): Promise<boolean> {
  const agent = Number(meta.claude_pid);
  if (!Number.isSafeInteger(agent) || agent <= 1 || agent === origin.pid || !meta.claude_pid_epoch || origin.start === null) return false;
  const signal = AbortSignal.timeout(2000);
  const ancestors = await readAncestors(origin.pid, readTable, signal);
  const cli = ancestors?.get(origin.pid), parent = ancestors?.get(agent);
  return !signal.aborted && !!cli && !!parent && Date.parse(cli.started) / 1000 === origin.start &&
    Math.abs(Date.parse(parent.started) / 1000 - meta.claude_pid_epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
}

/** Use the same startup decision when the dashboard sends a message. */
export function remoteSendDenial(reason: string): string {
  if (reason === TMUX_START_DENIAL) return "Remote sends are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux";
  return reason.replace(/remote starts/gi, match => match === "Remote starts" ? "Remote sends" : "remote sends")
    .replace("start an agent on another machine", "send to another machine");
}

/** The startup decision worded for remote terminals (SPEC §20.4 "Remote terminal"). */
export function remoteTerminalDenial(reason: string): string {
  if (reason === TMUX_START_DENIAL) return "Remote terminals are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux";
  return reason.replace(/remote starts/gi, match => match === "Remote starts" ? "Remote terminals" : "remote terminals")
    .replace("start an agent on another machine", "open a terminal on another machine");
}

/** The startup decision worded for `b` on a remote agent (SPEC §20.4 "Remote permissions"). */
export function remotePermissionDenial(reason: string): string {
  if (reason === TMUX_START_DENIAL) return "Remote permission changes are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux";
  return reason.replace(/remote starts/gi, match => match === "Remote starts" ? "Remote permission changes" : "remote permission changes")
    .replace("start an agent on another machine", "change an agent's permissions on another machine");
}

/** The startup decision worded for `S` on a remote agent (SPEC §20.4 "Remote snapshots"). */
export function remoteSnapshotDenial(reason: string): string {
  if (reason === TMUX_START_DENIAL) return "Remote snapshots are disabled while ib watch runs inside tmux; restart ib watch from a terminal outside tmux";
  return reason.replace(/remote starts/gi, match => match === "Remote starts" ? "Remote snapshots" : "remote snapshots")
    .replace("start an agent on another machine", "save a snapshot of an agent on another machine");
}

/** The startup decision worded for publishing agent types and SSH files to paired machines. */
export function remotePublishAgentTypesDenial(reason: string): string {
  if (reason === TMUX_START_DENIAL) return "Publishing agent types and SSH files is disabled while ib watch runs inside tmux. Restart ib watch from a terminal outside tmux.";
  return reason.replace("Remote starts are", "Publishing agent types and SSH files is")
    .replace("Remote starts require", "Publishing agent types and SSH files requires")
    .replace("remote starts are", "publishing agent types and SSH files is")
    .replace("remote starts", "publishing agent types and SSH files")
    .replace("start an agent on another machine", "publish agent types and SSH files to paired machines");
}

export function remoteLifecycleDenial(reason: string, action: RemoteLifecycleAction | "acknowledge"): string {
  if (reason === TMUX_START_DENIAL) return `Remote ${action} is disabled inside tmux. Use a terminal outside tmux.`;
  return reason.replace("Remote starts are", `Remote ${action} is`)
    .replace("Remote starts require", `Remote ${action} requires`)
    .replace("remote starts are", `remote ${action} is`)
    .replace("remote starts", `remote ${action}`)
    .replace("start an agent on another machine", `${action} an agent on another machine`);
}
