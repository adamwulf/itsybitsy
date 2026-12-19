import { lstat, open, readdir, readlink } from "fs/promises";
import { basename, isAbsolute, join } from "path";
import { metadataCli, parseModel } from "../agent-cli";
import type { Agent, AgentMeta, RepoReadInput } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import { isStoredRepoName, repoDisplayName, type RepoEntry } from "../registry";
import { sameRepoPath } from "../repo-identity";
import * as runtimeNames from "../runtime-names";
import { isValidAgentId, isValidModel, tmuxSessionTarget } from "../validation";
import { killProcessGroup, processGroupGone } from "../process-group";
import { agentBranchRef, isPartialClone, MAX_SAMPLED_COMMITS, newestSharedCommit, OBJECT_ID, sampleBaseHistory } from "./move-commits";
import { singleLine } from "./single-line";

/**
 * `ib move <agent> <machine> --check` (SPEC §20.4 "Moving agents"): can this
 * agent move between this machine and a paired one? Each side checks its own
 * half. The machine that has the agent runs {@link checkMoveSource}; the
 * machine that would receive it runs {@link checkMoveTarget} on the facts the
 * first one found. Whichever side is the paired machine answers its half over
 * the trusted link (`move-check`); the CLI runs the local half itself.
 * Nothing here changes anything on either machine.
 */

export const MOVE_CHECK_OP = "move-check";
/** The dialer's wait for a `move-check` reply. A check is a read: a timeout is a failure. */
export const MOVE_CHECK_TIMEOUT_MS = 30_000;
/** The receiver's own deadline for its half, under the dialer's, so its refusal can still cross. */
export const MOVE_CHECK_HOST_DEADLINE_MS = 20_000;
/** At most this many problems, and as many warnings, in one reply. */
export const MAX_MOVE_CHECK_LINES = 32;
/** Each problem or warning is one line of at most this many characters. */
export const MAX_MOVE_CHECK_LINE_CHARS = 300;
/** What the CLI says when no ib watch here can ask the paired machine. */
export const MOVE_CHECK_NOT_RUNNING = "Moving agents needs ib watch running on this machine";
/** A move check whose ib watch here stopped after taking it (recovery, or a shutdown). */
export const MOVE_CHECK_INTERRUPTED = "ib watch stopped during the move check";
/** This machine's ib watch stopped while it moved an agent: check both machines for it. */
export const MOVE_AGENT_INTERRUPTED = "ib watch stopped while moving the agent; it may have landed on the other machine, and is paused on the " +
  "one it came from: check the other machine (ib list there); if it is there, ib retire it where it came from; if not, ib resume it there or move it again";
/** This machine's ib watch stopped while it carried commits: the receiving machine may have them already. */
export const MOVE_COMMITS_INTERRUPTED = "ib watch stopped while carrying commits; the receiving machine may already have them";
/** Ids, nicknames and type names are file and directory names here: at most 255 characters. */
const MAX_ID_CHARS = 255;

/**
 * The environment of the check's git: it asks what is here and changes
 * nothing, so no lazy fetch in a partial clone, no fsmonitor daemon started,
 * and no index refresh written.
 */
export const MOVE_CHECK_GIT_ENV = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_OPTIONAL_LOCKS: "0",
  // The objects themselves: a replacement (`git replace --graft`) would give
  // ancestry that exists only on this machine.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
  // No transport at all: some git versions fetch missing objects (index-pack
  // prefetching delta bases) by a path GIT_NO_LAZY_FETCH does not cover. An
  // empty allowlist also overrides any `protocol.<name>.allow` setting.
  GIT_CONFIG_KEY_1: "protocol.allow",
  GIT_CONFIG_VALUE_1: "never",
  GIT_ALLOW_PROTOCOL: "",
  // Git's messages in English: a carry reads some of them (a missing object).
  LC_ALL: "C",
  LANGUAGE: "",
} as const;

/**
 * Variables that make git use another repository, object store or config
 * than the one `-C` names (`git rev-parse --local-env-vars`): an `ib watch`
 * started from a shell that set one must still read and write the repo it
 * names.
 */
const GIT_REPO_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_INTERNAL_SUPER_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE",
];

/** This process's environment for the move's git: its repo-selecting variables dropped, {@link MOVE_CHECK_GIT_ENV} set. */
export function moveGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_REPO_ENV) delete env[name];
  for (const name of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete env[name];
  return { ...env, ...MOVE_CHECK_GIT_ENV };
}

/** What the machine that has the agent tells the machine that would receive it. */
export interface MoveAgentFacts {
  id: string;
  nickname: string | null;
  /** Null for a legacy agent created before agent types. */
  agentType: string | null;
  /** The repo's registry name: the receiving machine must have it registered too. */
  repo: string;
  /** The agent's merge base with main; null when it could not be found. */
  base: string | null;
  /**
   * Commits on the merge base's first-parent line at growing distances behind
   * it (`sampleBaseHistory`), newest first; empty without a base. The
   * receiving machine finds the newest of the base and these that it has: a
   * move carries every commit after it. Absent from an ib before bundles (or
   * relayed by an ib watch from before them), which sends the base alone.
   */
  history?: string[];
  /**
   * Whether the volume of the agent's repo tells file names apart by case
   * ({@link volumeCaseSensitive}). The receiving machine refuses the move when
   * its own volume differs, or when this is absent (an ib that does not say).
   */
  caseSensitive?: boolean;
}

/**
 * Whether the volume `repoPath` is on tells file names apart by case: its
 * `.GIT` is looked up, which only a case-insensitive volume finds (as
 * `.git`). Null when that could not be read.
 */
export async function volumeCaseSensitive(deps: Pick<MoveCheckDeps, "pathState">, repoPath: string): Promise<boolean | null> {
  const state = await deps.pathState(join(repoPath, ".GIT"));
  return state === "unreadable" ? null : state === "missing";
}

const caseKind = (sensitive: boolean) => sensitive ? "case-sensitive" : "case-insensitive";

/**
 * The agents that could not be read in `repoPaths`, and why, as a problem's
 * tail (` (<id>: <why>; …)`, at most 5 named), so the folder to fix is named;
 * empty when the reader did not say.
 */
function unreadableNamed(read: { unreadableAgents?: Record<string, string[]> }, repoPaths: string[]): string {
  const named = Object.entries(read.unreadableAgents ?? {})
    .filter(([path]) => repoPaths.some(repoPath => sameRepoPath(path, repoPath))).flatMap(([, entries]) => entries);
  if (!named.length) return "";
  return ` (${named.slice(0, 5).join("; ")}${named.length > 5 ? `; and ${named.length - 5} more` : ""})`;
}

/** Why the move cannot happen (`problems`), and what would change if it did (`warnings`). */
export interface MoveCheckFindings {
  problems: string[];
  warnings: string[];
}

export interface MoveSourceFindings extends MoveCheckFindings {
  /** Null when the agent could not be read well enough to describe it; there is then at least one problem. */
  agent: MoveAgentFacts | null;
}

export type MoveCheckRequest =
  | { role: "source"; repo: string; id: string }
  | { role: "target"; agent: MoveAgentFacts };

/**
 * The receiving half's findings, and `shared`: the newest of the merge base
 * and its sampled history that the repo has, from which a bundle of the
 * agent's commits starts; null when there is none (or no merge base).
 * Absent from the reply of an ib before bundles.
 */
export interface MoveTargetFindings extends MoveCheckFindings {
  shared?: string | null;
}

export type MoveCheckReply<R extends MoveCheckRequest["role"] = MoveCheckRequest["role"]> =
  R extends "source" ? MoveSourceFindings : MoveTargetFindings;

export type PathState = "missing" | "present" | "unreadable";

export interface MoveCheckDeps {
  listRepos(): Promise<RepoEntry[]>;
  /** The active agents of these repos (no archives), and the repo paths with an agent directory that could not be read. */
  readAgents(repos: RepoReadInput[]): Promise<{ agents: Agent[]; unreadableRepos: string[]; unreadableAgents?: Record<string, string[]> }>;
  /**
   * One registered repo's agent `id` (exact id or nickname), as `ib retire`
   * would find it. `incompleteVisibility` when an agent directory of the repo
   * could not be read, so a miss may be an unreadable agent.
   */
  resolveAgent(id: string, repo: RepoEntry): Promise<{ agent: Agent | null; incompleteVisibility?: unknown }>;
  /**
   * Whether an agent of type `name` gets the kernel sandbox here, as `ib
   * sandbox refresh` derives it (the `_all` and `_non_coordinator` layers,
   * then the type with its inherits chain). Throws when the type does not load.
   */
  typeSandbox(name: string): Promise<boolean>;
  /** A git or tmux command, stopped when `signal` aborts. */
  run(cmd: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** The transcript a rehire resumes (`findClaudeTranscript`); throws when one is there but cannot be opened. */
  findTranscript(meta: AgentMeta, checkout: string): Promise<string | undefined>;
  /**
   * What a retirement of agent `id` would drop from its worktree, one line
   * each (`readWorktreeProblems`), or null when git could not say. Stops
   * its git once `signal` aborts.
   */
  worktreeProblems(worktree: string, id: string, signal?: AbortSignal): Promise<string[] | null>;
  /** Why a retirement of the agent could not start (its own preconditions), or null. Stops its git once `signal` aborts. */
  retirementProblem(agentDir: string, worktree: string, signal?: AbortSignal): Promise<string | null>;
  /** The repo's id, or null when none was assigned yet; never assigns one. Throws when it cannot be read. */
  repoId(repoPath: string): Promise<string | null>;
  /** The queue directory of a queue key (`queueDirForKey`); throws for a key it refuses. */
  queueDir(key: string, id: string): string;
  machineName(): Promise<string>;
  pathState(path: string): Promise<PathState>;
  /** Whether `dir` holds an entry named exactly `name` (case included, unlike a lookup on a case-insensitive volume). */
  hasEntry(dir: string, name: string): Promise<boolean>;
  /** Whether `name` is on this process's PATH. */
  onPath(name: string): boolean;
  /** Why this machine cannot run an agent's kernel sandbox (not macOS, no sandbox-exec), or null. */
  sandboxUnavailable(): string | null;
}

/**
 * An agent type a move can carry: a type file's name (letters, digits, `.`,
 * `_`, `-`; not a `_` layer), not a coordinator's. The check on both
 * machines and the import use this one rule.
 */
export const isMovableTypeName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) && !value.includes("..") && !isCoordinatorType(value);

const repoInput = (repo: RepoEntry): RepoReadInput => ({ path: repo.path, name: repoDisplayName(repo), registryName: repo.name });

/** One registered repo by registry name, ignoring case, as remote starts and lifecycle commands match it. */
function registeredRepos(repos: RepoEntry[], name: string): RepoEntry[] {
  return repos.filter(repo => repo.name.toLowerCase() === name.toLowerCase());
}

/** How long a stopped git's helpers get to be gone once git itself is. */
const MOVE_GIT_GROUP_EXIT_WAIT_MS = 2_000;

/**
 * The merge base of agent `id`'s branch with the repo's main branch: `main`,
 * or `master` only when git lists no `main`. The branch, not the worktree's
 * HEAD, since the branch is what a move carries (an agent mid-rebase has
 * another HEAD), asked in the registered checkout, where a carry builds its
 * bundle. Null when the branches cannot be listed, neither exists, or they
 * share no history.
 */
async function mergeBase(repoPath: string, id: string, deps: Pick<MoveCheckDeps, "run">, signal?: AbortSignal): Promise<string | null> {
  const listed = await deps.run(["git", "-C", repoPath, "for-each-ref", "--format=%(refname)", "refs/heads/main", "refs/heads/master"], signal);
  if (listed.exitCode !== 0) return null;
  const refs = listed.stdout.split("\n");
  const ref = ["refs/heads/main", "refs/heads/master"].find(name => refs.includes(name));
  if (!ref) return null;
  const result = await deps.run(["git", "-C", repoPath, "merge-base", agentBranchRef(id), ref], signal);
  const base = result.stdout.trim();
  return result.exitCode === 0 && OBJECT_ID.test(base) ? base : null;
}

/**
 * The half of a move check run by the machine that has `agent`: whether it
 * is an agent that can move, and the facts the receiving machine checks.
 */
export async function checkMoveSource(agent: Agent, deps: MoveCheckDeps, signal?: AbortSignal): Promise<MoveSourceFindings> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const { meta } = agent;
  // A placeholder or repaired record describes nothing that could travel.
  if (agent.metadataError) return { problems: [`The metadata of ${agent.id} could not be read`], warnings, agent: null };
  // The receiving machine matches the repo by its registry name, so the agent's
  // repo must be the one registered under that name here (a bare id resolved
  // in an unregistered checkout carries only the folder's name).
  const registered = registeredRepos(await deps.listRepos(), agent.repoRegistryName);
  if (registered.length !== 1 || !sameRepoPath(registered[0]!.path, agent.repoPath)) {
    return { problems: [`The repo of ${agent.id} is not registered on this machine`], warnings, agent: null };
  }
  if (isCoordinatorType(meta.agentType)) problems.push("Coordinators cannot move");
  const cli = metadataCli(meta.model);
  if (cli !== "claude") problems.push(`Only Claude agents can move; ${agent.id} runs ${cli ?? "an unknown CLI"}`);
  if (meta.worktree === false) problems.push("Agents without their own worktree cannot move");
  // What resume refuses before it starts anything (resumeAgent): a saved model
  // that is not `<cli>:<model>`. (Its frozen sandbox policy names this
  // machine's paths; a move derives it again on the receiving machine from
  // the agent's type, as `ib sandbox refresh` does, which needs a type.)
  const rawModel = typeof meta.model === "string" && meta.model !== "null" ? meta.model : "";
  if (cli === "claude" && rawModel && !resumableModel(rawModel)) {
    problems.push(`${agent.id} would not resume: its saved model ${rawModel} is not <cli>:<model>`);
  }
  const agentType = typeof meta.agentType === "string" && meta.agentType ? meta.agentType : null;
  if (agentType === null && !isCoordinatorType(meta.agentType)) {
    problems.push(`${agent.id} has no agent type: a move derives its sandbox policy from its type`);
  } else if (agentType !== null && !isCoordinatorType(agentType) && !isMovableTypeName(agentType)) {
    problems.push(`${agent.id}'s agent type ${agentType} is not a type name a move can carry`);
  }
  const agentDir = agent.storageDir ?? join(runtimeNames.agentsDir(agent.repoPath), agent.id);
  const worktree = join(agentDir, "repo");
  if (meta.worktree !== false) {
    const retirement = await deps.retirementProblem(agentDir, worktree, signal);
    if (retirement) problems.push(`${agent.id} cannot be retired: ${retirement}`);
    signal?.throwIfAborted();
    // Work a retirement would drop, found now as the move finds it again once
    // the agent is paused (it can change meanwhile). Its status takes no
    // index lock; a clean filter it runs (Git LFS's) may store content in its
    // own cache, as the move's own scan does.
    const lost = await deps.worktreeProblems(worktree, agent.id, signal).catch(() => null);
    if (lost === null) problems.push(`Could not read the state of ${agent.id}'s worktree`);
    else problems.push(...lost.map(problem => `${agent.id} cannot move: ${problem}`));
    signal?.throwIfAborted();
    if (cli === "claude") {
      try {
        if (!await deps.findTranscript(meta, worktree)) problems.push(`The Claude session of ${agent.id} was not found on this machine`);
      } catch {
        problems.push(`The Claude session of ${agent.id} could not be read on this machine`);
      }
    }
  }
  signal?.throwIfAborted();
  const read = await deps.readAgents([{ path: agent.repoPath, name: agent.repoName, registryName: agent.repoRegistryName }]);
  const { agents, unreadableRepos } = read;
  // Only this agent's children concern the move: another agent that could
  // not be read is named, in case it is one, and does not stop the move.
  if (unreadableRepos.some(path => sameRepoPath(path, agent.repoPath))) {
    warnings.push(`Could not read some agents of ${agent.repoRegistryName}${unreadableNamed(read, [agent.repoPath])}: ` +
      `one that ${agent.id} manages would no longer be managed by it`);
  }
  const managed = agents.filter(other => other.id !== agent.id && other.meta.manager === agent.id).map(other => other.id).sort();
  if (managed.length) {
    problems.push(`${agent.id} manages ${managed.join(", ")}: merge, retire or reassign ${managed.length === 1 ? "it" : "them"} first`);
  }
  signal?.throwIfAborted();
  const base = meta.worktree === false ? null : await mergeBase(agent.repoPath, agent.id, deps, signal);
  signal?.throwIfAborted();
  const history = base === null ? [] : await sampleBaseHistory(deps.run, agent.repoPath, base, signal);
  signal?.throwIfAborted();
  if (base === null && meta.worktree !== false) problems.push("Could not find the agent's merge base with main");
  // A carry sends every object in the commits after the shared one, which a partial clone may never have fetched.
  if (base !== null && await isPartialClone(deps.run, agent.repoPath, signal)) {
    warnings.push(`${agent.repoRegistryName} here is a partial clone: a carry needs every object in the commits it sends (fetch them, then carry)`);
  }
  // The bundle carries LFS pointers, not their content: the receiving
  // machine's checkout fetches that from the LFS server.
  if (meta.worktree !== false && (await deps.run(["git", "-C", agent.repoPath, "grep", "-q", "-I", "-e", "filter=lfs",
    `refs/heads/agent/${agent.id}`, "--", ":(glob)**/.gitattributes"], signal)).exitCode === 0) {
    warnings.push(`${agent.repoRegistryName} uses Git LFS: a move carries LFS files as pointers, so commit them and push their content ` +
      `first (git lfs push --all <remote> agent/${agent.id})`);
  }
  if (meta.manager) warnings.push(`${agent.id} would no longer be managed by ${meta.manager}`);
  // Names that differ only in case, or a rename that changes only case, do
  // not survive a move between volumes that differ in this: the receiving
  // machine refuses one.
  const caseSensitive = await volumeCaseSensitive(deps, agent.repoPath);
  if (caseSensitive === null) problems.push(`Could not tell whether the volume of ${agent.repoRegistryName} here tells file names apart by case`);
  return {
    problems, warnings,
    agent: {
      id: agent.id,
      nickname: meta.nickname || null,
      agentType,
      repo: agent.repoRegistryName,
      base,
      history,
      ...caseSensitive !== null && { caseSensitive },
    },
  };
}

/**
 * The receiving half's warning that its repo lacks the agent's merge base,
 * which a carry brings along: once a carry has done that, the warning no
 * longer applies (`isMergeBaseCarriedWarning`).
 */
export const mergeBaseCarriedWarning = (repo: string, base: string, shared: string): string =>
  `${repo} here lacks the agent's merge base ${base.slice(0, 10)}: a move carries it, with the commits after ${shared.slice(0, 10)}`;
export const isMergeBaseCarriedWarning = (text: string, base: string): boolean =>
  text.includes(` here lacks the agent's merge base ${base.slice(0, 10)}: a move carries it, `);

/** A saved model resume accepts (`isValidModel`, then `parseModel`). */
function resumableModel(model: string): boolean {
  if (!isValidModel(model)) return false;
  try { parseModel(model); return true; } catch { return false; }
}

/** tmux's answer for a session that does not exist, or for no server or socket (as the tmux poller reads it). */
const NO_TMUX_SESSION = /^(?:can't find session:.*|no sessions|no server running on .+|error connecting to .+ \(No such file or directory\))$/i;

/**
 * The half of a move check run by the machine that would receive the agent
 * `facts` describes: the same registered repo, the agent type, the id free
 * (agent, directory, branch, tmux session, message queue, nickname), and the
 * merge base. The tmux session and the queue are the ones the agent would get
 * here: a move gives it this repo's session name and this machine's queue key.
 */
export async function checkMoveTarget(facts: MoveAgentFacts, deps: MoveCheckDeps, signal?: AbortSignal): Promise<MoveTargetFindings> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const repos = await deps.listRepos();
  const matching = registeredRepos(repos, facts.repo);
  if (matching.length !== 1) {
    problems.push(matching.length ? `Repo ${facts.repo} is registered more than once` : `Repo ${facts.repo} is not registered`);
    return { problems, warnings, shared: null };
  }
  const repo = matching[0]!;
  // Only between volumes alike in telling names apart by case: across them,
  // files whose names differ only in case could be lost or merged.
  const caseSensitive = await volumeCaseSensitive(deps, repo.path);
  if (facts.caseSensitive === undefined) {
    problems.push("The agent's machine did not say whether its volume tells file names apart by case: update ib there");
  } else if (caseSensitive === null) {
    problems.push(`Could not tell whether the volume of ${repo.name} here tells file names apart by case`);
  } else if (caseSensitive !== facts.caseSensitive) {
    problems.push(`${repo.name} is on a ${caseKind(caseSensitive)} volume here and a ${caseKind(facts.caseSensitive)} one on the agent's machine: ` +
      "a move between them could lose files whose names differ only in case");
  }
  // The type gives the agent its sandbox policy here (a move derives it again),
  // and an enabled sandbox needs Seatbelt on this machine.
  if (facts.agentType !== null && !isMovableTypeName(facts.agentType)) {
    problems.push(`Agent type ${facts.agentType} is not a type name a move can carry`);
  } else if (facts.agentType !== null) {
    let sandboxed = false;
    try { sandboxed = await deps.typeSandbox(facts.agentType); }
    catch { problems.push(`Agent type ${facts.agentType} could not be loaded here, with its inherits chain`); }
    const reason = sandboxed ? deps.sandboxUnavailable() : null;
    if (reason) problems.push(`This machine cannot run the sandbox of ${facts.id}: ${reason}`);
  }
  signal?.throwIfAborted();
  // An agent here that could not be read does not stop the move: the id is
  // checked by its folder below, whatever its record says.
  const { agents } = await deps.readAgents(repos.map(repoInput));
  if (agents.some(agent => agent.id === facts.id && sameRepoPath(agent.repoPath, repo.path))) {
    problems.push(`An agent ${facts.id} is already active in ${repo.name}`);
  } else {
    const state = await deps.pathState(join(runtimeNames.agentsDir(repo.path), facts.id));
    if (state === "present") problems.push(`The agent directory ${facts.id} already exists in ${repo.name}`);
    if (state === "unreadable") problems.push(`Could not read the agents directory of ${repo.name}`);
  }
  const nicknamed = agents.find(agent => agent.meta.nickname === facts.id);
  if (nicknamed) problems.push(`Agent id ${facts.id} is the nickname of ${nicknamed.id}`);
  signal?.throwIfAborted();
  // Rehire creates agent/<id>; that branch, a branch named agent, or one
  // below agent/<id>/ stops it (git keeps a branch name and a folder of
  // branches apart). Names are compared exactly: whether a branch that
  // differs only in case also stops it depends on the volume and on whether
  // git has packed that ref, which the check does not model.
  const branch = `refs/heads/agent/${facts.id}`;
  const listed = await deps.run(["git", "-C", repo.path, "for-each-ref", "--format=%(refname)", "refs/heads/agent"], signal);
  if (listed.exitCode !== 0) problems.push(`Could not read the branches of ${repo.name}`);
  else {
    const refs = listed.stdout.split("\n").filter(Boolean);
    if (refs.includes(branch)) problems.push(`Branch agent/${facts.id} already exists in ${repo.name}`);
    const blocking = refs.find(ref => ref === "refs/heads/agent" || ref.startsWith(`${branch}/`));
    if (blocking) problems.push(`Branch ${blocking.slice("refs/heads/".length)} in ${repo.name} stops creating agent/${facts.id}`);
  }
  signal?.throwIfAborted();
  let repoId: string | null = null;
  try { repoId = await deps.repoId(repo.path); }
  catch { problems.push(`Could not read the repository id of ${repo.name}`); }
  // Rehire runs the agent in tmux, whether or not this repo has had an agent here.
  if (!deps.onPath("tmux")) problems.push("tmux was not found on this machine's PATH");
  // No id yet: no agent ever ran in this repo here, so no session has its name.
  else if (repoId !== null) {
    const probe = await deps.run(["tmux", "has-session", "-t", tmuxSessionTarget(runtimeNames.tmuxSessionName(repoId, facts.id))], signal);
    if (probe.exitCode === 0) problems.push(`A tmux session for ${facts.id} is already running`);
    else if (!NO_TMUX_SESSION.test(probe.stderr.trim())) problems.push(`Could not ask tmux whether ${facts.id} has a session here`);
  }
  signal?.throwIfAborted();
  try {
    const key = `${await deps.machineName()}/${repo.name}/${facts.id}`;
    const state = await deps.pathState(deps.queueDir(key, facts.id));
    if (state === "present") problems.push(`The message queue ${key} is already reserved here`);
    if (state === "unreadable") problems.push(`Could not read the message queue ${key}`);
  } catch {
    problems.push(`Could not find the message queue ${facts.id} would get here`);
  }
  signal?.throwIfAborted();
  // A move carries the commits this repo lacks (a git bundle over the link),
  // starting from the newest of the merge base and its sampled history here.
  let shared: string | null = null;
  if (facts.base !== null) {
    shared = await newestSharedCommit(deps.run, repo.path, facts.base, facts.history ?? [], signal);
    if (shared === null) {
      problems.push(`${repo.name} here has none of the agent's recent history (its merge base ${facts.base.slice(0, 10)} and the commits sampled behind it): pull ${repo.name} first`);
    } else if (shared !== facts.base) {
      warnings.push(mergeBaseCarriedWarning(repo.name, facts.base, shared));
    }
    // A partial clone can lack objects of its own history that the agent's commits reuse.
    if (await isPartialClone(deps.run, repo.path, signal)) {
      warnings.push(`${repo.name} here is a partial clone: a carry can need objects it never fetched (fetch them, then carry)`);
    }
    // A bundle can also start from older commits, such as the fork point of a
    // branch the agent merged, which a shallow clone may not have.
    if ((await deps.run(["git", "-C", repo.path, "rev-parse", "--is-shallow-repository"], signal)).stdout.trim() === "true") {
      warnings.push(`${repo.name} here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)`);
    }
  }
  signal?.throwIfAborted();
  if (facts.nickname !== null) {
    const holder = agents.find(agent => agent.id === facts.nickname || agent.meta.nickname === facts.nickname);
    if (holder) warnings.push(`Nickname ${facts.nickname} is used by ${holder.id}; the moved agent would have none`);
  }
  // The agent's launch finds claude on its tmux shell's PATH, which can differ from this one.
  if (!deps.onPath("claude")) warnings.push("claude was not found on this machine's PATH");
  return { problems, warnings, shared };
}

/**
 * The receiver's answer to a `move-check` request from a paired machine. A
 * source request names an agent by exact id in its one registered repo of
 * that name. Its refusals name no path of this machine.
 */
export async function acceptMoveCheck(request: MoveCheckRequest, deps: MoveCheckDeps, signal?: AbortSignal): Promise<MoveCheckReply> {
  if (request.role === "target") return checkMoveTarget(request.agent, deps, signal);
  const matching = registeredRepos(await deps.listRepos(), request.repo);
  if (matching.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const repo = matching[0]!;
  const { agent, incompleteVisibility } = await deps.resolveAgent(request.id, repo);
  if (!agent || agent.id !== request.id) {
    // An agent the lookup cannot read is not an absent one.
    if (await deps.hasEntry(runtimeNames.agentsDir(repo.path), request.id)) {
      throw new Error(`The metadata of ${request.id} could not be read`);
    }
    if (!agent && incompleteVisibility) throw new Error(`Could not read every agent of ${repo.name}`);
    throw new Error(`Agent not found: ${request.id}`);
  }
  return checkMoveSource(agent, deps, signal);
}

// ── Wire ─────────────────────────────────────────────────────────────────────

const isLineText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

const isAgentId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_ID_CHARS && isValidAgentId(value);

const isRepoName = (value: unknown): value is string => isStoredRepoName(value) && !value.includes("\0");

function parseFacts(raw: unknown): MoveAgentFacts | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { id, nickname, agentType, repo, base, history, caseSensitive } = raw as Record<string, unknown>;
  if (!isAgentId(id) || !isRepoName(repo)) return null;
  if (caseSensitive !== undefined && typeof caseSensitive !== "boolean") return null;
  const volume = caseSensitive === undefined ? {} : { caseSensitive };
  if (nickname !== null && !isLineText(nickname, MAX_ID_CHARS)) return null;
  if (agentType !== null && (!isLineText(agentType, MAX_ID_CHARS) || agentType.includes("/"))) return null;
  if (base !== null && (typeof base !== "string" || !OBJECT_ID.test(base))) return null;
  // An ib from before bundles sends no history: the merge base alone, then, and the absence is kept.
  if (history === undefined) return { id, nickname, agentType, repo, base, ...volume };
  if (!Array.isArray(history) || history.length > MAX_SAMPLED_COMMITS || (base === null && history.length) ||
      !history.every(commit => typeof commit === "string" && OBJECT_ID.test(commit))) return null;
  return { id, nickname, agentType, repo, base, history: [...history], ...volume };
}

/** A `move-check` request, from the trusted link or the peer outbox. Every field is checked before anything is read. */
export function parseMoveCheckRequest(raw: Record<string, unknown>): MoveCheckRequest {
  const { role, repo, id, agent } = raw;
  if (role === "source") {
    if (!isRepoName(repo)) throw new Error("Invalid repo registry name");
    if (!isAgentId(id)) throw new Error("Invalid agent id");
    if (agent !== undefined) throw new Error("A source check carries no agent");
    return { role, repo, id };
  }
  if (role === "target") {
    if (repo !== undefined || id !== undefined) throw new Error("A target check carries only the agent");
    const facts = parseFacts(agent);
    if (!facts) throw new Error("Invalid agent description");
    return { role, agent: facts };
  }
  throw new Error("Unknown move-check role");
}

/** One problem or warning as it crosses the link: one line, cut to {@link MAX_MOVE_CHECK_LINE_CHARS}. */
export function moveCheckLine(text: string): string {
  const flat = singleLine(text);
  return flat.length > MAX_MOVE_CHECK_LINE_CHARS ? `${flat.slice(0, MAX_MOVE_CHECK_LINE_CHARS - 1)}…` : flat;
}

function lines(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_MOVE_CHECK_LINES || !value.every(line => typeof line === "string")) return null;
  return value.map(moveCheckLine).filter(Boolean);
}

/** The reply's fields, cleaned and capped: what the receiver writes and what the dialer accepts. */
export function encodeMoveCheckReply(reply: MoveCheckReply): Record<string, unknown> {
  const cap = (list: string[]) => list.map(moveCheckLine).filter(Boolean).slice(0, MAX_MOVE_CHECK_LINES);
  return {
    problems: cap(reply.problems), warnings: cap(reply.warnings),
    ...("agent" in reply && { agent: reply.agent }),
    ...("shared" in reply && { shared: reply.shared }),
  };
}

/**
 * The answer to `request`, or null when it is not one: a target reply carries
 * no agent; a source reply carries the facts of the agent it asked about (its
 * id, and its repo ignoring case), or null facts with at least one problem.
 */
export function parseMoveCheckReply<R extends MoveCheckRequest>(raw: Record<string, unknown>, request: R): MoveCheckReply<R["role"]> | null {
  const problems = lines(raw.problems);
  const warnings = lines(raw.warnings);
  if (!problems || !warnings) return null;
  if (request.role === "target") {
    // An ib from before bundles sends no `shared`, which stays absent.
    const { shared } = raw;
    if (raw.agent !== undefined || (shared !== undefined && shared !== null && !(typeof shared === "string" && OBJECT_ID.test(shared)))) return null;
    return { problems, warnings, ...(shared !== undefined && { shared }) } as MoveCheckReply<R["role"]>;
  }
  if (raw.agent === null) return problems.length ? { problems, warnings, agent: null } as MoveCheckReply<R["role"]> : null;
  const agent = parseFacts(raw.agent);
  if (!agent || agent.id !== request.id || agent.repo.toLowerCase() !== request.repo.toLowerCase()) return null;
  return { problems, warnings, agent } as MoveCheckReply<R["role"]>;
}

// ── This machine's dependencies ──────────────────────────────────────────────

/**
 * Retirement's own preconditions, as `prepareAgentRetirement` checks them,
 * worded without this machine's paths: no unfinished retirement, and every
 * untracked entry one it can copy (checked by retirement's own walk, then
 * opened for reading or seen to be a symlink, as its copy needs).
 */
async function localRetirementProblem(agentDir: string, worktree: string, signal?: AbortSignal): Promise<string | null> {
  const { hasUnfinishedRetirement, retirementFileProblem, visitRetirementUntracked } = await import("../agent-lifecycle");
  if (await hasUnfinishedRetirement(agentDir)) return "an unfinished retirement left its recovery state; resolve it first";
  const file = await retirementFileProblem(agentDir, worktree);
  if (file) return file;
  try {
    await visitRetirementUntracked(worktree, async (relativePath, source) => {
      const info = await lstat(source);
      // A link to an absolute path inside the worktree passes retirement's
      // check, but names this machine's path: rehire elsewhere refuses it.
      if (info.isSymbolicLink()) {
        if (isAbsolute(await readlink(source))) throw new Error(`untracked symlink has an absolute target: ${relativePath}`);
        return;
      }
      if (!info.isFile()) throw new Error(`unsupported untracked file type: ${relativePath}`);
      try { await (await open(source, "r")).close(); }
      catch { throw new Error(`untracked file cannot be read: ${relativePath}`); }
    }, { signal, env: moveGitEnv() });
    return null;
  } catch (err) {
    signal?.throwIfAborted();
    const message = err instanceof Error ? err.message : String(err);
    // These name a path relative to the worktree; anything else (git's own errors) may name this machine's paths.
    return /^(untracked (symlink|path) escapes worktree|untracked symlink has an absolute target|unsafe untracked path|untracked filenames must be valid UTF-8|unsupported untracked file type|untracked file cannot be read)/.test(message)
      ? message : "its untracked files could not be listed";
  }
}

export async function localMoveCheckDeps(): Promise<MoveCheckDeps> {
  const [{ readAgentsOfRepos }, { listRepos }, { loadAgentType }, { findClaudeTranscript }, { storedRepoId }, { resolveAgentTarget },
    { queueDirForKey }, { readMachineName }] =
    await Promise.all([import("../agents"), import("../registry"), import("../agent-types"), import("../agent-transcript"),
      import("../repo-id"), import("../resolve-target"), import("../outbox"), import("../machine-name")]);
  const local: MoveCheckDeps = {
    listRepos,
    readAgents: async repos => {
      const { agents, errors } = await readAgentsOfRepos(repos, false);
      const active = agents.filter(agent => !agent.archived);
      // A placeholder or repaired record (an unreadable meta.json, a spawn still
      // writing it) has no manager or nickname to check: its repo is not fully read.
      const unread = (path: string) => active.some(agent => agent.metadataError && sameRepoPath(agent.repoPath, path)) ||
        errors.some(error => error.agentDir === runtimeNames.agentsDir(path) || error.agentDir.startsWith(runtimeNames.agentsDir(path) + "/"));
      // Which ones, and why, for the problem that names them.
      const unreadableAgents: Record<string, string[]> = {};
      for (const repo of repos) {
        const inRepo = (dir: string) => dir === runtimeNames.agentsDir(repo.path) || dir.startsWith(runtimeNames.agentsDir(repo.path) + "/");
        const named = [
          ...active.filter(agent => agent.metadataError && sameRepoPath(agent.repoPath, repo.path))
            .map(agent => `${agent.id}: ${agent.state === "creating" ? "still being created" : singleLine(agent.metadataError!)}`),
          ...errors.filter(error => inRepo(error.agentDir))
            .map(error => `${error.agentDir === runtimeNames.agentsDir(repo.path) ? "the agents folder" : basename(error.agentDir)}: ${singleLine(error.error)}`),
        ];
        if (named.length) unreadableAgents[repo.path] = named;
      }
      return {
        agents: active.filter(agent => !agent.metadataError),
        unreadableRepos: repos.filter(repo => unread(repo.path)).map(repo => repo.path),
        unreadableAgents,
      };
    },
    resolveAgent: (id, repo) => resolveAgentTarget(id, [repo], "/", "agent", true),
    typeSandbox: async name => {
      const { mergeSandboxLayerConfigs } = await import("../ib-commands");
      const layer = (layerName: string) => loadAgentType(layerName).catch(() => undefined);
      return mergeSandboxLayerConfigs([await layer("_all"), await layer("_non_coordinator"), await loadAgentType(name)]).sandbox.enabled;
    },
    run: async (cmd, signal) => {
      // An abort before the spawn starts nothing; the checks then stop at their next step.
      signal?.throwIfAborted();
      try {
        // The check asks what is here: see MOVE_CHECK_GIT_ENV.
        const env = cmd[0] === "git" ? moveGitEnv() : undefined;
        // Its own process group: a stop takes git's helpers (pack-objects,
        // index-pack) with it, which could otherwise run on and hold the pipes.
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env, detached: true });
        let stopped: Promise<void> | undefined;
        const stop = () => {
          stopped ??= (async () => {
            killProcessGroup(proc);
            await proc.exited;
            await processGroupGone(proc.pid, MOVE_GIT_GROUP_EXIT_WAIT_MS);
          })();
        };
        signal?.addEventListener("abort", stop, { once: true });
        try {
          const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          await stopped;
          return { stdout, stderr, exitCode };
        } finally { signal?.removeEventListener("abort", stop); }
      } catch (err) {
        // A missing program (no tmux on this machine) is a failed command, not a failed check.
        return { stdout: "", stderr: err instanceof Error ? err.message : String(err), exitCode: 127 };
      }
    },
    findTranscript: findClaudeTranscript,
    worktreeProblems: async (worktree, id, signal) =>
      (await import("./move-agent")).readWorktreeProblems(cmd => local.run(cmd, signal), worktree, id),
    retirementProblem: localRetirementProblem,
    repoId: storedRepoId,
    queueDir: queueDirForKey,
    machineName: readMachineName,
    pathState: path => lstat(path).then((): PathState => "present",
      (err: NodeJS.ErrnoException): PathState => err.code === "ENOENT" || err.code === "ENOTDIR" ? "missing" : "unreadable"),
    onPath: name => Bun.which(name) !== null,
    hasEntry: (dir, name) => readdir(dir).then(names => names.includes(name), () => false),
    // As resolveSandboxExecPath decides it, without launching anything.
    sandboxUnavailable: () => process.platform !== "darwin" ? `Seatbelt requires macOS (this machine is ${process.platform})`
      : Bun.which("sandbox-exec") ? null : "sandbox-exec was not found",
  };
  return local;
}
