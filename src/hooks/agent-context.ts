import * as runtimeNames from "../runtime-names";
/**
 * Shared agent-context resolution for the codex and agy PreToolUse/state hooks.
 *
 * Both CLIs run their hooks in an unpredictable environment and pass the agent
 * id on argv rather than deriving it from cwd. This helper resolves the agent
 * directory, worktree, agents dir, root repo, and agent type from that id (and
 * the process cwd), canonicalizing paths with realpath so the different hook
 * events agree on path identity (which matters for the per-agent meta lock).
 *
 * The worktree resolver is also used by agy. Shared Codex coordinators use a
 * registered checkout and a separate runtime directory.
 */

import { dirname, isAbsolute, join, resolve } from "path";
import { lstat, realpath } from "fs/promises";
import { userInfo } from "os";
import { isValidAgentId } from "../validation";
import { isSharedCodexCoordinator, resolveNoWorktreeCaller, type NoWorktreeCaller } from "../no-worktree-caller";
import { metaKernelSandboxed } from "../sandbox";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";

export interface FindNoWorktreeAgentsDirDeps {
  /** OS-account home containing .itsybitsy/repos.json; test-only override. */
  registryHome?: string;
}

export type NoWorktreeRepoRootsLoader = () => Promise<string[]>;
let noWorktreeRepoRootsLoaderOverride: NoWorktreeRepoRootsLoader | null = null;

/** Test seam for handlers that call the shared resolver without dependency args. */
export function setNoWorktreeRepoRootsLoader(loader: NoWorktreeRepoRootsLoader): void {
  noWorktreeRepoRootsLoaderOverride = loader;
}

export function resetNoWorktreeRepoRootsLoader(): void {
  noWorktreeRepoRootsLoaderOverride = null;
}

export type BoundNoWorktreeCallerResolver = (cwd: string) => Promise<NoWorktreeCaller | null>;
let boundNoWorktreeCallerResolverOverride: BoundNoWorktreeCallerResolver | null = null;

export function setBoundNoWorktreeCallerResolver(resolver: BoundNoWorktreeCallerResolver): void {
  boundNoWorktreeCallerResolverOverride = resolver;
}

export function resetBoundNoWorktreeCallerResolver(): void {
  boundNoWorktreeCallerResolverOverride = null;
}

export interface RegisteredAgentContext {
  meta: Record<string, unknown>;
  agentDir: string;
  agentsDir: string;
  repoPath: string;
}

export interface BoundHookAgentContext extends RegisteredAgentContext {
  worktreePath: string;
}

export const CODEX_PREFLIGHT_DIR_ENV = "IB_CODEX_PREFLIGHT_DIR";

function sharedCodexContext(context: BoundHookAgentContext): ResolvedAgentContext {
  if (!isSharedCodexCoordinator(context.meta)) {
    throw new Error("Shared checkout requires a Codex or LM Studio repo coordinator");
  }
  return {
    ...context,
    rootRepo: context.repoPath,
    agentType: REPO_COORDINATOR_TYPE,
  };
}

/** Use the hook process's cwd for identity. The tool payload supplies paths, not identity. */
export async function resolveCodexHookLocation(
  agentId: string,
  cwd: string,
  override?: string,
): Promise<{ agentDir: string; worktreePath: string; shared?: ResolvedAgentContext }> {
  if (!override) {
    cwd = process.cwd();
    const ownWorktree = runtimeNames.matchWorktreeCaller(cwd);
    if (ownWorktree?.[2] === agentId && process.env[runtimeNames.SHARED_CODEX_LAUNCH_ENV] !== "1") {
      const agentDir = await resolveAgentDir(agentId, cwd);
      const meta = await Bun.file(join(agentDir, "meta.json")).json().catch(() => undefined);
      if (meta?.worktree !== false) return { agentDir, worktreePath: join(agentDir, "repo") };
    }
    const shared = sharedCodexContext(await resolveBoundHookAgent(agentId, cwd));
    return { agentDir: shared.agentDir, worktreePath: shared.worktreePath, shared };
  }
  const agentDir = await resolveAgentDir(agentId, cwd, override);
  return { agentDir, worktreePath: join(agentDir, "repo") };
}

/** Preflight is read-only and can inspect a proposal while another launch owns the live record. */
export async function resolveCodexPreflightLocation(agentId: string): Promise<{
  agentDir: string;
  worktreePath: string;
  shared?: ResolvedAgentContext;
}> {
  const worktreePath = process.cwd();
  const proposal = process.env[CODEX_PREFLIGHT_DIR_ENV];
  const agentDir = proposal === undefined
    ? await resolveAgentDir(agentId, worktreePath)
    : await realpath(proposal);
  const file = Bun.file(join(agentDir, "meta.json"));
  if (!(await file.exists())) throw new Error(`Codex hook preflight: meta.json not found at ${file.name}`);
  if (proposal === undefined) return { agentDir, worktreePath: join(agentDir, "repo") };
  const meta = await file.json();
  if (meta?.id !== agentId) throw new Error("Codex hook preflight: proposed agent ID does not match");
  const shared = sharedCodexContext({
    meta, agentDir, agentsDir: runtimeNames.agentsDir(worktreePath), repoPath: worktreePath, worktreePath,
  });
  return { agentDir, worktreePath, shared };
}

/**
 * Errors that mean a registered repo (or its agent dir) is unreachable from this
 * process: removed (ENOENT), a path through a file (ENOTDIR), or blocked by file
 * modes, macOS privacy protection or the agent's kernel sandbox (EACCES/EPERM —
 * e.g. a repo inside another app's ~/Library/Containers after a migration to a
 * new machine). Such a repo holds no agent this hook can serve, so it is skipped
 * rather than failing the lookup of every agent in every other repo. Agents in
 * the skipped repo still fail closed: they resolve to no registered record.
 */
const UNREACHABLE_REPO_ERROR_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

function isUnreachableRepoError(error: unknown): boolean {
  return UNREACHABLE_REPO_ERROR_CODES.has((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * The registered repo roots as written in repos.json (absolute, not resolved).
 * They are not realpath'd here: inside an agent's kernel sandbox a repo root is
 * not readable, and realpath opens it (see locateRegisteredAgentDir).
 */
export async function registeredRepoRoots(registryHome: string): Promise<string[]> {
  const registryFile = Bun.file(join(registryHome, ".itsybitsy", "repos.json"));
  if (!(await registryFile.exists())) return [];

  let registry: unknown;
  try {
    registry = await registryFile.json();
  } catch {
    throw new Error("Cannot resolve no-worktree agent: invalid repository registry");
  }
  if (
    !registry ||
    typeof registry !== "object" ||
    !Array.isArray((registry as { repos?: unknown }).repos)
  ) {
    throw new Error("Cannot resolve no-worktree agent: invalid repository registry");
  }

  const roots = new Set<string>();
  for (const entry of (registry as { repos: unknown[] }).repos) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof (entry as { path?: unknown }).path !== "string" ||
      !isAbsolute((entry as { path: string }).path)
    ) {
      throw new Error("Cannot resolve no-worktree agent: invalid registered repository path");
    }
    roots.add((entry as { path: string }).path);
  }
  return [...roots];
}

/**
 * Canonical paths of `<repoRoot>/.itsybitsy/agents/<agentId>`, or null when the
 * registered repo has no such agent dir or this process cannot reach it.
 *
 * realpath runs on the agent dir, not on the repo root. Inside an agent's
 * kernel sandbox the agent dir is a runtime root (readable) but the repo root
 * is not, so realpath(repoRoot) failed with EPERM — a kernel denial for every
 * registered repo on every hook call, and no record for the agent itself, so
 * every tool call was denied. For the layout ib creates (`.itsybitsy`,
 * `agents` and `<id>` are real directories, not symlinks — checked with lstat,
 * which is metadata only — with exactly those names on disk — checked by the
 * suffix), realpath(agent dir) is exactly realpath(repoRoot) +
 * "/.itsybitsy/agents/<id>", so this returns the same three paths
 * realpath(repoRoot) gave. Any other layout (a symlinked `.itsybitsy` or
 * `agents`, an id dir in a different letter case) falls back to
 * realpath(repoRoot), exactly as before.
 */
export async function locateRegisteredAgentDir(
  rawRepoRoot: string,
  agentId: string,
): Promise<{ agentDir: string; agentsDir: string; repoPath: string } | null> {
  const rawAgentDir = runtimeNames.agentDir(rawRepoRoot, agentId);
  let agentDir: string;
  try {
    agentDir = await realpath(rawAgentDir);
  } catch (error) {
    if (isUnreachableRepoError(error)) return null;
    throw error;
  }
  const suffix = runtimeNames.agentDirSuffix(agentId);
  const layoutLinks = await Promise.all(
    [dirname(dirname(rawAgentDir)), dirname(rawAgentDir), rawAgentDir]
      .map(async (path) => (await lstat(path)).isSymbolicLink()),
  );
  let repoPath: string;
  if (agentDir.endsWith(suffix) && !layoutLinks.includes(true)) {
    repoPath = agentDir.slice(0, -suffix.length) || "/";
  } else {
    try {
      repoPath = await realpath(rawRepoRoot);
    } catch (error) {
      if (isUnreachableRepoError(error)) return null;
      throw error;
    }
  }
  const agentsDir = runtimeNames.agentsDir(repoPath);
  return { agentDir: join(agentsDir, agentId), agentsDir, repoPath };
}

/**
 * Locate a worktree:false agent by explicit id under operator-registered repo
 * roots. Cwd and HOME are model-controlled and therefore supply no authority;
 * the optional registry-home dependency exists only for isolated tests.
 * Multiple matching records are ambiguous and fail closed.
 */
export async function resolveRegisteredAgentById(
  agentId: string,
  deps: FindNoWorktreeAgentsDirDeps = {},
): Promise<RegisteredAgentContext | null> {
  const matches = await registeredAgentCandidatesById(agentId, deps);
  if (matches.length > 1) {
    throw new Error(`Cannot resolve registered agent '${agentId}': ambiguous records`);
  }
  return matches[0] ?? null;
}

async function registeredAgentCandidatesById(
  agentId: string,
  deps: FindNoWorktreeAgentsDirDeps,
): Promise<RegisteredAgentContext[]> {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Cannot resolve registered agent: invalid id '${agentId}'`);
  }
  const matches: RegisteredAgentContext[] = [];
  const repoRoots = deps.registryHome !== undefined
    ? await registeredRepoRoots(deps.registryHome)
    : noWorktreeRepoRootsLoaderOverride !== null
      ? await noWorktreeRepoRootsLoaderOverride()
      : await registeredRepoRoots(userInfo().homedir);
  // One repo registered under two spellings (a symlink and its target) is one
  // candidate, as when the roots were deduplicated by realpath.
  const seenAgentDirs = new Set<string>();
  for (const rawRepoRoot of repoRoots) {
    if (!isAbsolute(rawRepoRoot)) {
      throw new Error("Cannot resolve no-worktree agent: invalid registered repository path");
    }
    const located = await locateRegisteredAgentDir(rawRepoRoot, agentId);
    if (!located || seenAgentDirs.has(located.agentDir)) continue;
    seenAgentDirs.add(located.agentDir);
    const { agentDir, agentsDir: candidateAgentsDir, repoPath: repoRoot } = located;
    const candidateMeta = Bun.file(join(agentDir, "meta.json"));
    try {
      if (!(await candidateMeta.exists())) continue;
      const meta = await candidateMeta.json();
      if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.id !== agentId) {
        throw new Error(`Cannot resolve no-worktree agent '${agentId}': invalid metadata`);
      }
      matches.push({
        meta: meta as Record<string, unknown>,
        agentDir,
        agentsDir: candidateAgentsDir,
        repoPath: repoRoot,
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Cannot resolve no-worktree agent")) {
        throw error;
      }
      throw new Error(`Cannot resolve no-worktree agent '${agentId}': unreadable metadata`);
    }
  }

  return matches;
}

/** Backward-compatible narrow lookup used by worktree:false hook handlers. */
export async function findNoWorktreeAgentsDir(
  agentId: string,
  _cwd: string,
  deps: FindNoWorktreeAgentsDirDeps = {},
): Promise<string | null> {
  const context = await resolveRegisteredAgentById(agentId, deps);
  return context?.meta.worktree === false ? context.agentsDir : null;
}

/**
 * Authenticate an explicit hook agent id. Worktree agents are bound to their
 * canonical registered worktree cwd. Shared-repo agents are bound to the
 * recorded live CLI process ancestry, so agent A cannot invoke a hook as B.
 */
export async function resolveBoundHookAgent(
  agentId: string,
  cwd: string,
  deps: FindNoWorktreeAgentsDirDeps & {
    noWorktreeCallerResolver?: BoundNoWorktreeCallerResolver;
  } = {},
): Promise<BoundHookAgentContext> {
  const candidates = await registeredAgentCandidatesById(agentId, deps);
  if (candidates.length === 0) {
    throw new Error(`Cannot authenticate hook agent '${agentId}': no registered record`);
  }

  // Process ancestry is stronger evidence than cwd shape. Resolve it first so
  // a shared-repo agent that enters a path resembling another registered
  // worktree cannot be rebound to that filesystem record.
  if (candidates.some((candidate) => candidate.meta.worktree === false)) {
    // When these shared-repo agents run inside the kernel sandbox, search only
    // the repos of the records found above. No other registered repo is
    // readable there: the full search skipped each one only after a realpath
    // that was a kernel denial, so the result is the same without one denial
    // per registered repo. (Their frozen policy, not isSandboxedProcess(),
    // whose bun:ffi load is itself a kernel denial.)
    const sandboxed = candidates
      .filter((candidate) => candidate.meta.worktree === false)
      .every((candidate) => metaKernelSandboxed(candidate.meta));
    const search = sandboxed
      ? { roots: [...new Set(candidates.map((candidate) => candidate.repoPath))] }
      : { registryHome: deps.registryHome };
    const caller = await (
      deps.noWorktreeCallerResolver ??
      boundNoWorktreeCallerResolverOverride ??
      ((path: string) => resolveNoWorktreeCaller(path, search))
    )(cwd);
    if (caller && caller.meta.id === agentId) {
      let callerDir: string;
      try {
        callerDir = await realpath(caller.agentDir);
      } catch {
        throw new Error(`Cannot authenticate hook agent '${agentId}': invalid shared-repo caller`);
      }
      const matchingNoWorktree = candidates.filter(
        (candidate) => candidate.meta.worktree === false && candidate.agentDir === callerDir,
      );
      if (matchingNoWorktree.length === 1) {
        const registered = matchingNoWorktree[0]!;
        return { ...registered, worktreePath: registered.repoPath };
      }
      throw new Error(`Cannot authenticate hook agent '${agentId}': process belongs to another agent`);
    }
    if (caller) {
      throw new Error(`Cannot authenticate hook agent '${agentId}': process belongs to another agent`);
    }
  }

  let canonicalCwd: string;
  try {
    canonicalCwd = await realpath(cwd);
  } catch {
    throw new Error(`Cannot authenticate hook agent '${agentId}': invalid worktree context`);
  }

  const worktreeMatches: BoundHookAgentContext[] = [];
  for (const registered of candidates) {
    if (registered.meta.worktree === false) continue;
    let worktreePath: string;
    try {
      worktreePath = await realpath(join(registered.agentDir, "repo"));
    } catch {
      continue;
    }
    if (canonicalCwd === worktreePath || canonicalCwd.startsWith(worktreePath + "/")) {
      worktreeMatches.push({ ...registered, worktreePath });
    }
  }
  if (worktreeMatches.length === 1) return worktreeMatches[0]!;
  if (worktreeMatches.length > 1) {
    throw new Error(`Cannot authenticate hook agent '${agentId}': ambiguous registered context`);
  }
  throw new Error(`Cannot authenticate hook agent '${agentId}': cwd is outside its worktree`);
}

/**
 * Resolve just the (canonicalized) agent directory from an agent id + cwd.
 * Shared by the codex and agy state hooks (SessionStart / PreInvocation / Stop)
 * which only need the agent dir, not the full worktree/root-repo context.
 * Extracted verbatim from those handlers' identical local copies.
 */
export async function resolveAgentDir(
  agentId: string,
  cwd: string,
  override?: string,
): Promise<string> {
  if (override) return override;
  const m = runtimeNames.matchAgentsPrefix(cwd);
  const agentsDir = m ? m[1]! : runtimeNames.agentsDir(process.cwd());
  let dir = join(agentsDir, agentId);
  try {
    dir = await realpath(dir);
  } catch { /* directory may not exist yet, or was removed mid-hook */ }
  return dir;
}

export interface ResolvedAgentContext {
  agentDir: string;
  agentsDir: string;
  worktreePath: string;
  rootRepo: string;
  agentType?: string;
  /**
   * The parsed `meta.json` object, or `undefined` when it is missing or
   * unparseable. The codex and agy PreToolUse handlers build their access table
   * from `meta.paths` (via buildAgentAccessTable) and must DENY when it is
   * absent — the invariant (missing == deny), never a permissive fallback.
   */
  meta?: Record<string, unknown>;
}

/**
 * Resolve `agentDir`/`agentsDir`/`worktreePath` from the agent id. Mirrors the
 * worktree resolution in hookCheckPath (agent-path.ts). Shared Codex
 * coordinators use resolveCodexHookLocation to authenticate first.
 */
export async function resolveAgentContext(
  agentId: string,
  cwd: string,
  agentDirOverride?: string,
): Promise<ResolvedAgentContext> {
  let agentDir: string;
  let agentsDir: string;
  if (agentDirOverride) {
    agentDir = agentDirOverride;
    agentsDir = join(agentDir, "..");
  } else {
    const cwdMatch = runtimeNames.matchAgentsPrefix(cwd);
    agentsDir = cwdMatch ? cwdMatch[1]! : runtimeNames.agentsDir(process.cwd());
    agentDir = join(agentsDir, agentId);
  }

  // Canonicalize agentDir so PreToolUse + the state hooks agree on path identity
  // (matters for the per-agent .meta.lock — different forms = different lock
  // files = no mutual exclusion).
  try {
    agentDir = await realpath(agentDir);
  } catch { /* directory may not exist yet (transient) */ }

  let worktreePath = join(agentDir, "repo");
  try {
    worktreePath = await realpath(worktreePath);
  } catch {
    // worktree directory may not exist (transient); fall through
  }

  let agentType: string | undefined;
  let meta: Record<string, unknown> | undefined;
  try {
    const metaFile = Bun.file(join(agentDir, "meta.json"));
    if (await metaFile.exists()) {
      const parsed = await metaFile.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
        if (typeof meta.agentType === "string") agentType = meta.agentType;
      }
    }
  } catch { /* ignore — meta stays undefined, handlers deny on missing meta */ }

  let rootRepo = "";
  try {
    const proc = Bun.spawn(
      ["git", "worktree", "list", "--porcelain"],
      { cwd: worktreePath, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    if ((await proc.exited) === 0) {
      const m = out.match(/^worktree (.+)$/m);
      if (m) rootRepo = m[1]!;
    }
  } catch { /* ignore */ }

  return { agentDir, agentsDir, worktreePath, rootRepo, agentType, meta };
}
