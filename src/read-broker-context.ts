import { lstat, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { verifyMetaAgainstSealStrict } from "./agent-seal";
import { readAgentMeta, readBrokerTargetAgents, type Agent, type BrokerLookupBudget, type RepoReadInput } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import { readRegistryStrict, resolveRepo } from "./registry";
import { isRepoId } from "./repo-id";
import { resolveAgentTarget } from "./resolve-target";
import * as runtimeNames from "./runtime-names";
import { brokerFail, verifyBrokerRequester, type ReadBrokerOp, type SpawnServerDeps } from "./spawn-broker";
import { isValidAgentId, isValidPeerSenderIdSegment, isValidTmuxSession } from "./validation";

export interface ReadBrokerContext {
  agentId: string;
  repoPath: string;
  agentDir: string;
  id: string;
  text: string;
}

const LOOKUP_DEADLINE_MS = 5_000;
const MAX_REPOS = 512;
const MAX_AGENT_ENTRIES = 5_000;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;

export function validBrokerAddress(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function legacyCoordinatorId(agent: Agent): boolean {
  return agent.meta.worktree === false && agent.meta.agentType === REPO_COORDINATOR_TYPE &&
    isValidPeerSenderIdSegment(agent.id);
}

export function brokerAgentDirectory(agent: Agent): string | null {
  const dir = runtimeNames.agentDir(agent.repoPath, agent.id);
  return !agent.archived && (isValidAgentId(agent.id) || legacyCoordinatorId(agent)) &&
    (!agent.storageDir || agent.storageDir === dir) ? dir : null;
}

export function brokerTmuxSession(agent: Agent, repoId: string | null): string | null {
  if (!repoId) return null;
  const expected = runtimeNames.tmuxSessionName(repoId, agent.id);
  const legacy = legacyCoordinatorId(agent);
  const session = legacy ? expected.replaceAll(".", "_") : expected;
  const recorded = agent.meta.tmux_session === session || (legacy && agent.meta.tmux_session === expected);
  return recorded && isValidTmuxSession(session) ? session : null;
}

/** Resolve aliases from the trusted registry once. Every runtime component
 * beneath these physical checkout roots is still opened without symlinks. */
async function registeredRepos(signal: AbortSignal) {
  const { repos } = await readRegistryStrict();
  if (repos.length > MAX_REPOS) throw new Error(`Agent lookup is limited to ${MAX_REPOS} registered repositories`);
  const resolved: typeof repos = [];
  const aliases = new Map<string, string[]>();
  for (const repo of repos) {
    signal.throwIfAborted();
    const path = await realpath(repo.path).catch(() => null);
    if (!path || !await lstat(path).then(info => info.isDirectory()).catch(() => false)) continue;
    resolved.push({ ...repo, path });
    if (path !== repo.path) {
      const spellings = aliases.get(path) ?? [];
      spellings.push(repo.path);
      aliases.set(path, spellings);
    }
  }
  return { registered: repos, repos: resolved, aliases };
}

export async function readBrokerDirectoryIdentity(directory: string): Promise<string> {
  return withPinnedDirectory(directory, false, async (_, handle) => {
    const info = await handle.stat({ bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  });
}

export async function readBrokerRepoId(repoPath: string): Promise<string> {
  return withPinnedDirectory(runtimeNames.runtimeDir(repoPath), false, async dir => {
    const { text } = await readBoundedRegularFile(join(dir, basename(runtimeNames.repoIdFile(repoPath))), 64);
    const id = text.trim();
    if (!isRepoId(id)) throw new Error("Repository id is invalid");
    return id;
  });
}

function lookupBudget(signal: AbortSignal): BrokerLookupBudget {
  let entries = 0;
  let bytes = 0;
  let exhausted: Error | undefined;
  const check = () => {
    signal.throwIfAborted();
    if (exhausted) throw exhausted;
  };
  return {
    check,
    countEntry() {
      if (++entries > MAX_AGENT_ENTRIES) exhausted = new Error(`Agent lookup exceeds ${MAX_AGENT_ENTRIES} directory entries`);
      check();
    },
    reserve(size) {
      bytes += size;
      if (bytes > MAX_METADATA_BYTES) exhausted = new Error(`Agent lookup exceeds ${MAX_METADATA_BYTES} bytes of metadata`);
      check();
    },
  };
}

export function boundedBrokerTargetReader(signal: AbortSignal) {
  const budget = lookupBudget(signal);
  return (inputs: RepoReadInput[]) => readBrokerTargetAgents(inputs, budget);
}

/** Bound the verified requester and target lookup as a whole. Directory walks
 * also check the signal and budget, so a late read starts no further work. */
export async function withReadBrokerLookup<T>(lifetime: AbortSignal | undefined, lookup: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(LOOKUP_DEADLINE_MS);
  const signal = lifetime ? AbortSignal.any([deadline, lifetime]) : deadline;
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(deadline.aborted ? new Error("Agent lookup timed out") : signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([lookup(signal), aborted.promise]); }
  finally { signal.removeEventListener("abort", stop); }
}

export async function verifyReadBrokerContext(ctx: ReadBrokerContext, command: "look" | ReadBrokerOp, deps: SpawnServerDeps, signal: AbortSignal) {
  const { registered, repos, aliases } = await registeredRepos(signal);
  const repoPath = await realpath(ctx.repoPath);
  if (!repos.some(repo => repo.path === repoPath)) {
    return { ok: false as const, result: brokerFail(`Error: 'ib ${command}' requires a registered requester repository`) };
  }
  const agentDir = runtimeNames.agentDir(repoPath, ctx.agentId);
  const budget = lookupBudget(signal);
  const requester = await verifyBrokerRequester(ctx.agentId, repoPath, agentDir, command, {
    readMeta: deps.readMeta ?? (dir => readAgentMeta(dir, true, budget)),
    verifySeal: deps.verifySeal ?? (async (path, id, meta) => verifyMetaAgainstSealStrict(await readBrokerRepoId(path), id, meta)),
  });
  budget.check();
  if (!requester.ok) return requester;
  if (!requester.meta.worktree) return { ok: false as const, result: brokerFail(`Error: watchdog ${command} requests require a worktree agent`) };
  const physicalRoots = new Set(repos.map(repo => repo.path));
  const readTargets = (inputs: RepoReadInput[]) => {
    budget.check();
    if (inputs.some(input => !physicalRoots.has(input.path))) throw new Error("Refusing to read an unverified repository root");
    return readBrokerTargetAgents(inputs, budget);
  };
  const launchAliases = (agent: Agent) => (aliases.get(agent.repoPath) ?? []).map(path => runtimeNames.agentDir(path, agent.id));
  /** Resolve `--repo` against the registry as written, like the direct command.
   * `physical` is its entry in `repos`, absent when the repo's folder is missing. */
  const findRepo = (key: string) => {
    const resolved = resolveRepo(key, registered);
    if (!resolved.ok) return resolved;
    const { path } = resolved.repo;
    return { ...resolved, physical: repos.find(repo => repo.path === path || aliases.get(repo.path)?.includes(path)) };
  };
  return { ok: true as const, repoPath, agentDir, repos, findRepo, readTargets, budget, launchAliases };
}

export async function resolveReadBrokerTarget(context: Extract<Awaited<ReturnType<typeof verifyReadBrokerContext>>, { ok: true }>, target: string) {
  const { repoPath, repos, readTargets, budget } = context;
  // The verified worktree supplies own-repository precedence even when the
  // CLI launched outside that worktree.
  const resolved = await resolveAgentTarget(target, repos, repoPath, "agent", false, false, readTargets);
  budget.check();
  if (resolved.agent && !repos.some(repo => repo.path === resolved.agent!.repoPath)) {
    return { agent: null, error: "Error: the target agent must be in a registered repository" };
  }
  return resolved;
}
