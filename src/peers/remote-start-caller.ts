import type { RemoteLifecycleAction } from "./remote-lifecycle";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { CLAUDE_PID_START_MARGIN_SECONDS } from "../agents";
import { coordinatorSenderPanePid, getLocalVerifiedSystemCodexLaunch, hasSystemCodexLaunchRecord, localCoordinatorLaunchPanePid, localRegisteredCoordinatorPanePid, type SystemCodexLaunch, type SystemCodexPane } from "../coordinator";
import { resolveDashboardCaller } from "../no-worktree-caller";
import { processHasEnvironmentEntry, readProcessArgv0, readProcessTable, type ProcessRecord } from "../process-table";
import { InjectionContext } from "../types";

interface DashboardCaller {
  stdinTTY?: boolean;
  stdoutTTY?: boolean;
  stderrTTY?: boolean;
  hasControllingTerminal?: () => Promise<boolean>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  pid: number;
  processes?: ProcessAncestryReaders;
  resolveCaller: typeof resolveDashboardCaller;
}

type ProcessTableReader = (signal: AbortSignal) => ReturnType<typeof readProcessTable>;

export interface ProcessAncestryReaders {
  readTable: ProcessTableReader;
  readArgv0: typeof readProcessArgv0;
}

const processAncestry: ProcessAncestryReaders = { readTable: readProcessTable, readArgv0: readProcessArgv0 };
const TMUX_START_DENIAL = "Remote starts are disabled inside tmux";
export const TMUX_SEND_DENIAL = "Remote sends from a human are disabled inside tmux; run ib send from a terminal outside tmux";

interface Ancestor extends ProcessRecord {
  names: [string, string];
}

async function readProcesses(readTable: ProcessTableReader, signal: AbortSignal): Promise<Map<number, ProcessRecord> | null> {
  try {
    const processes = await readTable(signal);
    return signal.aborted ? null : processes;
  } catch {
    return null;
  }
}

/** Require an unbroken chain from the caller through PID 1 in one snapshot. */
async function readAncestors(pid: number, readers: ProcessAncestryReaders, signal: AbortSignal): Promise<Map<number, Ancestor> | null> {
  const processes = await readProcesses(readers.readTable, signal);
  if (!processes) return null;
  const ancestry = new Map<number, Ancestor>();
  while (pid > 0 && !ancestry.has(pid)) {
    const record = processes.get(pid);
    if (!record) break;
    // A root-owned ancestor such as launchd may expose only its kernel name.
    const names: Ancestor["names"] = [basename(record.name), basename(readers.readArgv0(record) ?? record.name)];
    if (names.some(name => !name)) break;
    ancestry.set(pid, { ...record, names });
    if (pid === 1) return ancestry;
    pid = record.ppid;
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

type CallerMode = "start" | "remote-send" | "local-send" | "local-peer";

async function classifyCaller(signal: AbortSignal, input: DashboardCaller | undefined, mode: CallerMode): Promise<string | null> {
  const forPeer = mode === "local-peer";
  const unverified = forPeer
    ? "Cannot verify operator ancestry for ib peer"
    : "Cannot verify the dashboard caller’s agent metadata for remote starts";
  try {
    const { stdinTTY, stdoutTTY, stderrTTY, hasControllingTerminal: controllingTTY, env, cwd, resolveCaller, pid, processes: readers = processAncestry } = input ?? {
      stdinTTY: process.stdin.isTTY, stdoutTTY: process.stdout.isTTY, stderrTTY: process.stderr.isTTY,
      hasControllingTerminal, env: process.env,
      cwd: process.cwd(), pid: process.pid, resolveCaller: resolveDashboardCaller,
    };
    const humanSend = mode !== "start";
    const local = mode === "local-send" || forPeer;
    if (!forPeer) {
      const interactive = humanSend ? stdoutTTY === true || stderrTTY === true || await controllingTTY?.() : stdinTTY === true && stdoutTTY === true;
      if (!interactive) return "Remote starts require an interactive terminal";
    }
    if (!local && env.TMUX !== undefined) return mode === "start" ? TMUX_START_DENIAL : TMUX_SEND_DENIAL;
    const ancestors = await readAncestors(pid, readers, signal);
    if (!ancestors) return forPeer ? unverified : "Cannot verify dashboard process ancestry for remote starts";
    for (const { names } of ancestors.values()) {
      const agent = names.find(name => ["claude", "codex", "agy"].includes(name.toLowerCase()));
      if (agent) return forPeer ? `Caller is running under ${agent}.` : `Remote starts are disabled under ${agent}`;
    }
    // Verify shared-repo PID epochs against this same snapshot, without
    // running the ordinary caller resolver's synchronous process probes.
    const caller = await resolveCaller(cwd, new Set(ancestors.keys()), {
      ...(humanSend && { humanSend }),
      ...(local && { localCheckout: true }),
      ...(forPeer && {
        requireCompleteLookup: true,
        includeWorktreePids: true,
        reportSkip: (path: string, reason: unknown) => console.error(`Warning: caller lookup skipped ${path}: ${reason}`),
      }),
      identityCurrent: (pid, epoch) => {
        const ancestor = ancestors.get(pid);
        return ancestor?.started != null && epoch !== undefined
          && Math.abs(ancestor.started - epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
      },
    });
    if (caller === "no-agent") return null;
    if (caller === "agent") return forPeer ? "Caller belongs to a registered agent." : "Only a human can start an agent on another machine";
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
async function terminalCallerDenial(input: DashboardCaller | undefined, clock: typeof startupClock, mode: CallerMode): Promise<string | null> {
  const timeout = mode === "local-peer"
    ? "Checking operator ancestry for ib peer timed out"
    : "Remote starts are disabled because checking the dashboard caller timed out";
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

/** Peer administration can be scripted, and the dashboard starts attach in tmux. */
export function localPeerOperatorDenial(input?: DashboardCaller): Promise<string | null> {
  return terminalCallerDenial(input, startupClock, "local-peer");
}

/** A cwd under the coordinator home identifies @system only inside its live pane's process tree. */
export async function isSystemPaneCaller(
  pid = process.pid,
  readPane = coordinatorSenderPanePid,
  readers: ProcessAncestryReaders = processAncestry,
): Promise<boolean> {
  if (readPane === coordinatorSenderPanePid && hasSystemCodexLaunchRecord()) {
    const launch = await getLocalVerifiedSystemCodexLaunch();
    return launch !== null && await isSystemCodexLaunchCaller(launch, pid, readers);
  }
  return await systemPaneAncestry(pid, async () => ({ pane: await readPane(), requireClaude: false }), readers);
}

/** Local attribution can identify the coordinator's launch pane before remote registration. */
export async function isLocalSystemPaneCaller(
  pid = process.pid,
  readRegisteredPane = localRegisteredCoordinatorPanePid,
  readLaunchPane = localCoordinatorLaunchPanePid,
  readers: ProcessAncestryReaders = processAncestry,
): Promise<boolean> {
  if (readRegisteredPane === localRegisteredCoordinatorPanePid && hasSystemCodexLaunchRecord()) {
    const launch = await getLocalVerifiedSystemCodexLaunch();
    return launch !== null && await isSystemCodexLaunchCaller(launch, pid, readers);
  }
  return await systemPaneAncestry(pid, async () => {
    const pane = await readRegisteredPane().catch(() => null);
    return pane === null
      ? { pane: await readLaunchPane(), requireClaude: true }
      : { pane, requireClaude: false };
  }, readers);
}

export const SYSTEM_CODEX_LAUNCH_ENV = "IB_SYSTEM_CODEX_LAUNCH";
const CODEX_PACKAGE_RUNNERS = new Set(["node", "bun"]);

/** Read the exec environment separately from argv, where a process could
 * include arbitrary strings that look like environment assignments. */
function hasSystemCodexNonce(pid: number, launchId: string): boolean {
  return processHasEnvironmentEntry(pid, `${SYSTEM_CODEX_LAUNCH_ENV}=${launchId}`);
}

export const systemCodexProcessTableCtx = new InjectionContext<ProcessTableReader>(readProcessTable);
export const systemCodexNonceCtx = new InjectionContext(hasSystemCodexNonce);

/** The package launcher has one direct native child. A direct install execs
 * in the pane process itself. Refuse either topology if it is ambiguous. */
export async function readSystemCodexNativeProcess(launch: SystemCodexPane): Promise<Pick<SystemCodexLaunch, "nativePid" | "nativeStartedAt"> | null> {
  const signal = AbortSignal.timeout(2_000);
  const processes = await readProcesses(systemCodexProcessTableCtx.fn, signal);
  const pane = processes?.get(launch.panePid);
  if (!processes || !pane || pane.started !== launch.startedAt || signal.aborted) return null;

  const candidates = [...processes].filter(([pid, row]) => basename(row.name) === "codex" &&
    (pid === launch.panePid || (CODEX_PACKAGE_RUNNERS.has(basename(pane.name)) && row.ppid === launch.panePid)));
  if (candidates.length !== 1) return null;
  const [nativePid, native] = candidates[0]!;
  const nativeStartedAt = native.started;
  if (nativeStartedAt === null || !Number.isSafeInteger(nativeStartedAt) || nativeStartedAt < launch.startedAt || !systemCodexNonceCtx.fn(nativePid, launch.launchId)) return null;
  return { nativePid, nativeStartedAt };
}

/** Verify the caller against the pinned native PID, even when the pane still
 * contains a live package launcher. */
export async function isSystemCodexLaunchCaller(
  launch: SystemCodexLaunch,
  pid = process.pid,
  readers: ProcessAncestryReaders = processAncestry,
): Promise<boolean> {
  if (pid === launch.nativePid) return false;
  const signal = AbortSignal.timeout(2_000);
  const ancestors = await readAncestors(pid, readers, signal);
  const native = ancestors?.get(launch.nativePid);
  const pane = ancestors?.get(launch.panePid);
  if (!ancestors || !native || !pane || signal.aborted || native.names[0] !== "codex" ||
      native.started !== launch.nativeStartedAt || pane.started !== launch.startedAt ||
      (launch.nativePid !== launch.panePid && (native.ppid !== launch.panePid || !CODEX_PACKAGE_RUNNERS.has(pane.names[0]!)))) return false;
  for (const [ancestorPid, { names }] of ancestors) {
    if (ancestorPid === launch.nativePid) return true;
    if (names[0] === "codex") return false;
  }
  return false;
}

async function systemPaneAncestry(
  pid: number,
  readPane: () => Promise<{ pane: number | null; requireClaude: boolean }>,
  readers: ProcessAncestryReaders,
): Promise<boolean> {
  const signal = AbortSignal.timeout(2000);
  try {
    const { pane, requireClaude } = await readPane();
    if (pane === null || signal.aborted) return false;
    const ancestors = await readAncestors(pid, readers, signal);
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
  readers: ProcessAncestryReaders = processAncestry,
): Promise<boolean> {
  const agent = Number(meta.claude_pid);
  if (!Number.isSafeInteger(agent) || agent <= 1 || agent === origin.pid || !meta.claude_pid_epoch || origin.start === null) return false;
  const signal = AbortSignal.timeout(2000);
  const ancestors = await readAncestors(origin.pid, readers, signal);
  const cli = ancestors?.get(origin.pid), parent = ancestors?.get(agent);
  return !signal.aborted && !!cli && parent?.started != null && cli.started === origin.start &&
    Math.abs(parent.started - meta.claude_pid_epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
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

export function remoteLifecycleDenial(reason: string, action: RemoteLifecycleAction | "acknowledge" | "move"): string {
  if (reason === TMUX_START_DENIAL) return `Remote ${action} is disabled inside tmux. Use a terminal outside tmux.`;
  return reason.replace("Remote starts are", `Remote ${action} is`)
    .replace("Remote starts require", `Remote ${action} requires`)
    .replace("remote starts are", `remote ${action} is`)
    .replace("remote starts", `remote ${action}`)
    .replace("start an agent on another machine", `${action} an agent on another machine`);
}
