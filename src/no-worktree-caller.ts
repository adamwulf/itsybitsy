import * as runtimeNames from "./runtime-names";
import { dirname, isAbsolute, join, resolve } from "path";
import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "fs/promises";
import { agentIdentityError, CLAUDE_PID_START_MARGIN_SECONDS, isPidAliveSinceUncached } from "./agents";
import { isCodexBackedCli, metadataCli } from "./agent-cli";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { isValidAgentId, isValidPeerSenderIdSegment } from "./validation";
import { userInfo } from "os";
import { logToWatchLog } from "./watch-log";
import { readDarwinParentPids, readDarwinProcessStart } from "./process-table";

export interface NoWorktreeCaller {
  meta: Record<string, unknown>;
  agentDir: string;
  repoPath: string;
  /** Set when the running CLI was matched to the caller's process ancestry. */
  verifiedAncestry?: true;
}

export interface CallerLookupOptions {
  includeWorktreePids?: boolean;
  /** Return the verified worktree record to callers that need its authority. */
  includeVerifiedWorktree?: boolean;
  /** A conflicting launch hint disqualifies the inaccessible-root worktree fallback. */
  worktreeLaunchDir?: string;
  /** A destructive command may classify a caller as human only after a complete lookup. */
  requireCompleteLookup?: boolean;
  /** Session hints are for local attribution when process ancestry is unavailable. */
  allowSessionFallback?: boolean;
}

interface CallerDeps extends CallerLookupOptions {
  coordinatorId?: string;
  /** The dashboard already observed the complete process chain. */
  dashboardAncestry?: ReadonlySet<number>;
  registryHome?: string;
  /**
   * Canonical repo roots to search instead of every registered repo. The hooks
   * pass the repos of the agent records they already found when they run inside
   * the agent's kernel sandbox, where no other registered repo is readable.
   */
  roots?: string[];
  pid?: number;
  readParents?: () => Map<number, number>;
  identityCurrent?: (pid: number, epoch: number | undefined) => boolean;
}

export class CallerRegistryReadError extends Error {
  constructor(cause: unknown) {
    super("Cannot read the account repository registry for caller verification", { cause });
  }
}

export class SharedCodexCallerVerificationError extends Error {
  constructor(cause?: unknown) {
    super("Cannot verify the shared-checkout Codex coordinator's process ancestry", { cause });
  }
}

export function isSharedCodexCoordinator(meta: Record<string, unknown>): boolean {
  const cli = metadataCli(meta.model);
  return meta.worktree === false && meta.agentType === REPO_COORDINATOR_TYPE && (cli === "codex" || cli === "lmstudio");
}

function readParentPids(): Map<number, number> {
  if (process.platform === "darwin") {
    try {
      const parents = readDarwinParentPids();
      if (parents) return parents;
    } catch (cause) {
      throw new Error("Cannot verify no-worktree caller process ancestry", { cause });
    }
    throw new Error("Cannot verify no-worktree caller process ancestry");
  }
  const result = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="], {
    stdout: "pipe", stderr: "pipe", timeout: 2_000,
    env: { LC_ALL: "C", LC_TIME: "C" },
  });
  if (result.exitCode !== 0 || result.stdout.length > 4 * 1024 * 1024) {
    throw new Error("Cannot verify no-worktree caller process ancestry");
  }
  return parseParentPids(result.stdout.toString());
}

export function parseParentPids(table: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of table.split("\n")) {
    const fields = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (fields) parents.set(Number(fields[1]), Number(fields[2]));
  }
  return parents;
}

export function processIdentityCurrent(pid: number, epoch: number | undefined): boolean {
  if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch <= 0) return false;
  if (process.platform === "darwin") {
    const start = readDarwinProcessStart(pid);
    return start !== null && Math.abs(start - epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
  }
  try {
    process.kill(pid, 0);
    const result = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
      stdout: "pipe", stderr: "pipe", timeout: 2_000,
      env: { LC_ALL: "C", LC_TIME: "C" },
    });
    if (result.exitCode !== 0 || result.stdout.length > 1_024) return false;
    const start = Date.parse(result.stdout.toString().trim()) / 1_000;
    return Number.isFinite(start) && Math.abs(start - epoch) <= CLAUDE_PID_START_MARGIN_SECONDS;
  } catch { return false; }
}

/** The launch environment identifies one registered agent directory across all CLIs.
 * Older launches may have only their CLI's own session ID. */
export function matchesLiveLaunch(caller: Pick<NoWorktreeCaller, "agentDir" | "meta">): boolean {
  const { IB_AGENT_DIR, CODEX_THREAD_ID, CLAUDE_SESSION_ID } = process.env;
  const { meta } = caller;
  if (isSharedCodexCoordinator(meta)) return false;
  if (IB_AGENT_DIR !== undefined) {
    if (caller.agentDir !== IB_AGENT_DIR) return false;
  } else {
    if ((!CODEX_THREAD_ID && !CLAUDE_SESSION_ID) || (CODEX_THREAD_ID && CLAUDE_SESSION_ID)) return false;
    const cli = metadataCli(meta.model);
    if (CODEX_THREAD_ID) {
      if (!cli || !isCodexBackedCli(cli) || CODEX_THREAD_ID !== meta.codex_session_id) return false;
    } else if (cli !== "claude" || CLAUDE_SESSION_ID !== meta.session_id) return false;
  }
  const owner = Number(meta.claude_pid);
  return Number.isSafeInteger(owner) && owner > 1 && typeof meta.claude_pid_epoch === "number" &&
    isPidAliveSinceUncached(owner, meta.claude_pid_epoch);
}

async function registeredRoots(registryHome: string, strict: boolean, worktreeRoot?: string): Promise<{
  roots: string[];
  deniedWorktreeRoot?: string;
  incomplete?: boolean;
}> {
  // Unlike the display-oriented registry reader, malformed/unreadable policy
  // must not silently become an empty registry and misclassify an agent as a
  // human. Missing registry is the ordinary pre-registration human case.
  const file = Bun.file(join(registryHome, ".itsybitsy", "repos.json"));
  if (!strict && !(await file.exists())) return { roots: [] };
  let registry;
  try {
    registry = await file.json();
  } catch (err) {
    if (strict && (err as NodeJS.ErrnoException).code === "ENOENT") return { roots: [] };
    if (strict && ["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw new CallerRegistryReadError(err);
    throw err;
  }
  if (!registry || !Array.isArray(registry.repos)) throw new Error("Cannot verify caller: invalid repository registry");
  const roots = new Set<string>();
  const deniedRoots: string[] = [];
  let incomplete = false;
  for (const entry of registry.repos) {
    if (!entry || typeof entry.path !== "string" || !isAbsolute(entry.path)) {
      throw new Error("Cannot verify caller: invalid registered repository path");
    }
    try {
      roots.add(await realpath(entry.path));
    } catch (error) {
      if (!isSkippableRepoError(error)) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") incomplete = true;
      if (worktreeRoot && (code === "EPERM" || code === "EACCES")) deniedRoots.push(entry.path);
      if (strict) logCallerSkip(entry.path, error);
    }
  }
  // Seatbelt can deny realpath of the parent while the checkout and Git admin
  // paths are readable. Retain an independently matched registration for the
  // Git proof only, without adding denied roots to the ancestry search.
  const deniedWorktreeRoot = worktreeRoot && !roots.has(worktreeRoot) &&
    await matchesDeniedRegistryRoot(worktreeRoot, deniedRoots) ? worktreeRoot : undefined;
  return { roots: [...roots], deniedWorktreeRoot, incomplete };
}

/** Follow registration aliases with metadata-only directory identity. */
export async function directoryIdentity(path: string): Promise<string | undefined> {
  try {
    const dir = await stat(path, { bigint: true });
    if (dir.isDirectory()) return `${dir.dev}:${dir.ino}`;
  } catch (error) {
    if (!isSkippableRepoError(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }
}

async function matchesDeniedRegistryRoot(worktreeRoot: string, deniedRoots: string[]): Promise<boolean> {
  if (deniedRoots.includes(worktreeRoot)) return true;
  if (!deniedRoots.length) return false;
  const identity = await directoryIdentity(worktreeRoot);
  if (!identity) return false;
  for (const path of deniedRoots) {
    if (await directoryIdentity(path) === identity) return true;
  }
  return false;
}

/**
 * A registered repo the current process cannot reach is not a candidate, so it
 * is skipped rather than failing the whole lookup. ENOENT covers a repo that was
 * moved or deleted; EPERM/EACCES cover a repo outside the caller's reach — a
 * sandboxed agent (kernel Seatbelt profile) can only read its own repo, so
 * other registered repos can fail `realpath`/`readdir` with EPERM. An exact
 * registered worktree match may still go through the separate Git proof above.
 * Malformed registry data and every other I/O error still throw (fail closed).
 */
function isSkippableRepoError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "EPERM" || code === "EACCES";
}

const loggedCallerSkips = new Set<string>();

function logCallerSkip(path: string, reason: unknown): void {
  if (loggedCallerSkips.has(path)) return;
  loggedCallerSkips.add(path);
  logToWatchLog(`[caller] skipping ${path}: ${reason}`);
}

async function readCallerRecord(agentDir: string, id: string, strict: boolean): Promise<Record<string, unknown> | null> {
  const path = join(agentDir, "meta.json");
  try {
    const meta = await Bun.file(path).json();
    if (strict) {
      const error = agentIdentityError(meta, id);
      if (error) {
        logCallerSkip(path, error);
        return null;
      }
    }
    return meta?.id === id ? meta : null;
  } catch (error) {
    if (strict) logCallerSkip(path, error);
    return null;
  }
}

export function ancestorPids(pid: number, parents: Map<number, number>): Set<number> {
  const ancestors = new Set<number>();
  while (pid > 1) {
    if (ancestors.has(pid) || ancestors.size >= 128) {
      throw new Error("Cannot verify no-worktree caller: invalid process ancestry");
    }
    ancestors.add(pid);
    const parent = parents.get(pid);
    if (parent === undefined || !Number.isSafeInteger(parent) || parent < 0) {
      throw new Error("Cannot verify no-worktree caller: incomplete process ancestry");
    }
    pid = parent;
  }
  return ancestors;
}

/** Git pointer files hold one path. Bound the read itself even if the file grows after fstat. */
async function readGitPointer(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const limit = 4096;
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new Error("Invalid Git pointer file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length);
      if (!bytesRead) return bytes.toString("utf8", 0, length).trim();
      length += bytesRead;
    }
    throw new Error("Git pointer file too large");
  } finally { await file.close(); }
}

/** Locate the candidate's own record without opening any Git admin files. */
export async function registeredWorktreeRecord(canonicalCwd: string, roots: string[]): Promise<NoWorktreeCaller | null> {
  const match = runtimeNames.matchWorktreeCaller(canonicalCwd);
  if (!match || !roots.includes(match[1]!) || !isValidAgentId(match[2]!)) return null;
  const repoPath = match[1]!;
  const agentId = match[2]!;
  const agentDir = runtimeNames.agentDir(repoPath, agentId);
  try {
    const meta = await Bun.file(join(agentDir, "meta.json")).json();
    if (!meta || Array.isArray(meta) || meta.id !== agentId || meta.worktree === false) return null;
    return { repoPath, agentDir, meta };
  } catch { return null; }
}

/** Verify Git's backlink before granting worktree authority. A CLI with a
 * frozen read policy checks each path before opening it; a watchdog verifies
 * under its own access. Neither needs process ancestry. */
export async function hasGitWorktreeBacklink(
  caller: NoWorktreeCaller, allowParentGitFile: boolean, checkRead: (path: string) => string = path => path,
): Promise<boolean> {
  try {
    const { repoPath, agentDir } = caller;
    const worktreePath = join(agentDir, "repo");
    const gitFile = join(worktreePath, ".git");
    const pointer = (await readGitPointer(checkRead(gitFile))).match(/^gitdir: (.+)$/);
    if (!pointer) return false;
    const gitDir = await realpath(checkRead(resolve(worktreePath, pointer[1]!)));
    let repoGitDir = join(repoPath, ".git");
    if (allowParentGitFile && (await stat(repoGitDir)).isFile()) {
      const parent = (await readGitPointer(checkRead(repoGitDir))).match(/^gitdir: (.+)$/);
      if (!parent) return false;
      repoGitDir = resolve(repoPath, parent[1]!);
    }
    const worktreesDir = await realpath(checkRead(join(repoGitDir, "worktrees")));
    if (dirname(gitDir) !== worktreesDir) return false;
    const backlink = await readGitPointer(checkRead(join(gitDir, "gitdir")));
    if (!backlink) return false;
    return await realpath(checkRead(resolve(gitDir, backlink))) === await realpath(checkRead(gitFile));
  } catch { return false; }
}

export async function isRegisteredAgentWorktree(cwd: string, roots: string[], allowParentGitFile = false): Promise<boolean> {
  const path = await realpath(cwd).catch(() => null);
  return path !== null && (await verifiedWorktreeRecord(path, roots, allowParentGitFile)) !== null;
}

async function verifiedWorktreeRecord(canonicalCwd: string, roots: string[], allowParentGitFile = false): Promise<NoWorktreeCaller | null> {
  const caller = await registeredWorktreeRecord(canonicalCwd, roots);
  return caller && await hasGitWorktreeBacklink(caller, allowParentGitFile) ? caller : null;
}

/**
 * Identify an agent that shares a repository cwd with human CLI callers.
 * A cwd or claimed environment/argument ID alone cannot distinguish them.
 * Match the actual process ancestry to a recorded live CLI PID/start epoch.
 * Recheck ancestry after metadata reads and identity validation so a vanished
 * or reparented process never supplies caller authority.
 *
 * Registered agent worktrees do not need process ancestry: their protected
 * metadata identifies the caller. Otherwise search canonical registered roots
 * (or `deps.roots`, see CallerDeps) independently of cwd so an unregistered
 * forged tree cannot replace it.
 * Multiple matching records are an error; filesystem order cannot choose which
 * caller policy wins.
 */
export async function resolveNoWorktreeCaller(
  cwd: string,
  deps: CallerDeps = {},
): Promise<NoWorktreeCaller | null> {
  const candidates: NoWorktreeCaller[] = [];
  const sharedCodexLaunch = process.env[runtimeNames.SHARED_CODEX_LAUNCH_ENV] === "1";
  // HOME is model-controlled. Resolve the operator home from the OS account.
  const strict = deps.coordinatorId !== undefined || deps.dashboardAncestry !== undefined || deps.requireCompleteLookup === true;
  const canonicalCwd = deps.dashboardAncestry ? null : await realpath(cwd).catch(() => null);
  const worktreeRoot = canonicalCwd ? runtimeNames.matchWorktreeCaller(canonicalCwd)?.[1] : undefined;
  const { roots, deniedWorktreeRoot, incomplete } = deps.roots ? { roots: deps.roots, deniedWorktreeRoot: undefined, incomplete: false }
    : await registeredRoots(deps.registryHome ?? userInfo().homedir, strict,
      deps.includeVerifiedWorktree ? worktreeRoot : undefined);
  if (canonicalCwd && worktreeRoot) {
    const worktree = await verifiedWorktreeRecord(
      canonicalCwd, deniedWorktreeRoot ? [deniedWorktreeRoot] : roots, deps.includeVerifiedWorktree,
    );
    if (worktree) {
      if (deniedWorktreeRoot && deps.worktreeLaunchDir !== undefined && deps.worktreeLaunchDir !== worktree.agentDir) {
        throw new Error("Cannot verify worktree caller: checkout conflicts with the agent launch directory");
      }
      // A live coordinator can run ib from elsewhere in its shared checkout.
      // If a launch marker conflicts with an apparent worktree, consult
      // ancestry before granting that worktree's identity.
      if (!sharedCodexLaunch) {
        return deps.includeVerifiedWorktree ? worktree : null;
      }
    }
  }
  // A launch/session hint cannot repair a failed worktree proof. The raw cwd
  // is only a reason to require stronger evidence if it could not resolve.
  const unverifiedWorktree = deps.includeVerifiedWorktree &&
    (worktreeRoot !== undefined || (canonicalCwd === null && runtimeNames.matchWorktreeCaller(cwd) !== null));
  const worktreeVerificationError = "Cannot verify worktree caller: no registered Git worktree or verified process ancestry";
  let missingEvidence = incomplete;
  for (const repoPath of roots) {
    const agentsDir = runtimeNames.agentsDir(repoPath);
    const entries = await readdir(agentsDir, { withFileTypes: true }).catch((error) => {
      if ((!strict && error.code === "ENOTDIR") || isSkippableRepoError(error)) {
        if (error.code !== "ENOENT") missingEvidence = true;
        if (strict) logCallerSkip(agentsDir, error);
        return [];
      }
      throw error;
    });
    for (const entry of entries) {
      if (deps.coordinatorId !== undefined && entry.name !== deps.coordinatorId) continue;
      const dottedCoordinator = entry.name.includes(".") && isValidPeerSenderIdSegment(entry.name);
      if (!entry.isDirectory() || (!isValidAgentId(entry.name) && !dottedCoordinator)) continue;
      const agentDir = join(agentsDir, entry.name);
      const meta = await readCallerRecord(agentDir, entry.name, strict);
      if (!meta) { missingEvidence = true; continue; }
      if (dottedCoordinator && (meta.worktree !== false || meta.agentType !== REPO_COORDINATOR_TYPE)) continue;
      if (meta.worktree !== false && !deps.includeWorktreePids) continue;
      if (deps.coordinatorId !== undefined && meta.agentType !== REPO_COORDINATOR_TYPE) continue;
      if (deps.includeWorktreePids && !meta.claude_pid) continue;
      candidates.push({ meta, agentDir, repoPath });
    }
  }
  if (!candidates.length) {
    if (sharedCodexLaunch) throw new SharedCodexCallerVerificationError();
    if (unverifiedWorktree) throw new Error(worktreeVerificationError);
    if (deps.requireCompleteLookup && missingEvidence) throw new Error("Cannot verify caller with unreadable agent records");
    return null;
  }

  const sharedCodexClaim = sharedCodexLaunch || candidates.some(({ meta, agentDir }) => isSharedCodexCoordinator(meta) &&
    (process.env.IB_AGENT_DIR === agentDir ||
      (process.env.CODEX_THREAD_ID && process.env.CODEX_THREAD_ID === meta.codex_session_id)));

  const readParents = deps.readParents ?? readParentPids;
  const identityCurrent = deps.identityCurrent ?? processIdentityCurrent;
  const pid = deps.pid ?? process.pid;
  let before: ReadonlySet<number>;
  try {
    before = deps.dashboardAncestry ?? ancestorPids(pid, readParents());
  } catch (error) {
    if (sharedCodexClaim) throw new SharedCodexCallerVerificationError(error);
    if (unverifiedWorktree) throw new Error(worktreeVerificationError, { cause: error });
    if (!deps.allowSessionFallback) throw error;
    const matches = candidates.filter(matchesLiveLaunch);
    if (matches.length === 1) return matches[0]!;
    throw error;
  }
  const matches = candidates.filter(({ meta }) => {
    const rawPid = meta.claude_pid;
    if (typeof rawPid !== "string" || !/^\d+$/.test(rawPid)) return false;
    const cliPid = Number(rawPid);
    return cliPid > 1 && Number.isSafeInteger(cliPid) && before.has(cliPid);
  });
  if (!matches.length) {
    if (sharedCodexClaim) throw new SharedCodexCallerVerificationError();
    if (unverifiedWorktree) throw new Error(worktreeVerificationError);
    if (deps.requireCompleteLookup && missingEvidence) throw new Error("Cannot verify caller with unreadable agent records");
    return null;
  }
  if (matches.length !== 1) {
    const error = new Error("Cannot verify no-worktree caller: ambiguous agent records");
    if (matches.some(({ meta }) => isSharedCodexCoordinator(meta))) throw new SharedCodexCallerVerificationError(error);
    throw error;
  }
  const caller = matches[0]!;
  if (sharedCodexLaunch && !isSharedCodexCoordinator(caller.meta)) throw new SharedCodexCallerVerificationError();
  const cliPid = Number(caller.meta.claude_pid);
  const epoch = caller.meta.claude_pid_epoch;
  if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch <= 0 || !identityCurrent(cliPid, epoch)) {
    if (isSharedCodexCoordinator(caller.meta)) throw new SharedCodexCallerVerificationError();
    throw new Error("Cannot verify no-worktree caller process identity; resume the agent before spawning children");
  }
  let after: ReadonlySet<number>;
  try {
    after = deps.dashboardAncestry ?? ancestorPids(pid, readParents());
  } catch (error) {
    if (isSharedCodexCoordinator(caller.meta)) throw new SharedCodexCallerVerificationError(error);
    throw error;
  }
  if (!after.has(cliPid) || !identityCurrent(cliPid, epoch)) {
    if (isSharedCodexCoordinator(caller.meta)) throw new SharedCodexCallerVerificationError();
    throw new Error("Cannot verify no-worktree caller: process identity changed");
  }
  return { ...caller, verifiedAncestry: true };
}

/** The dashboard distinguishes a clean negative lookup from an unreadable identity. */
export async function resolveDashboardCaller(
  cwd: string,
  ancestry: ReadonlySet<number>,
  deps: Pick<CallerDeps, "registryHome" | "identityCurrent"> & { humanSend?: boolean; localCheckout?: boolean } = {},
): Promise<"agent" | "no-agent" | "unverifiable"> {
  try {
    const path = await realpath(cwd);
    const worktree = runtimeNames.matchWorktreeCaller(path);
    let roots: string[] | undefined;
    const meta = worktree && await readCallerRecord(runtimeNames.worktreeAgentDir(path), worktree[2]!, true);
    if (worktree && meta) {
      if (meta.worktree !== true) return "unverifiable";
      if (!deps.humanSend) return "agent";
      // A human terminal can open a running agent's checkout. For sends,
      // attribute the process tree first, preserving the stricter start gate.
      ({ roots } = await registeredRoots(deps.registryHome ?? userInfo().homedir, true));
      if (!roots.includes(worktree[1]!)) return "unverifiable";
      // The local override concerns this checkout. An unrelated repo may be unreadable.
      if (deps.localCheckout) roots = [worktree[1]!];
      if (meta.claude_pid !== "" && ancestry.has(Number(meta.claude_pid))) return "agent";
    }
    const caller = await resolveNoWorktreeCaller(path, { ...deps, roots, dashboardAncestry: ancestry });
    return caller === null ? "no-agent" : "agent";
  } catch {
    return "unverifiable";
  }
}
