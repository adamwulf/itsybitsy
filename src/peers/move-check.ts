import { lstat } from "fs/promises";
import { join } from "path";
import { metadataCli } from "../agent-cli";
import type { Agent, AgentMeta, RepoReadInput } from "../agents";
import { isCoordinatorType } from "../coordinator-type-names";
import { isStoredRepoName, repoDisplayName, type RepoEntry } from "../registry";
import { sameRepoPath } from "../repo-identity";
import * as runtimeNames from "../runtime-names";
import { isValidAgentId, tmuxSessionTarget } from "../validation";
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
/** At most this many problems, and as many warnings, in one reply. */
export const MAX_MOVE_CHECK_LINES = 32;
/** Each problem or warning is one line of at most this many characters. */
export const MAX_MOVE_CHECK_LINE_CHARS = 300;
const MAX_ID_CHARS = 128;

/** What the machine that has the agent tells the machine that would receive it. */
export interface MoveAgentFacts {
  id: string;
  nickname: string | null;
  /** Null for a legacy agent created before agent types. */
  agentType: string | null;
  /** The repo's registry name: the receiving machine must have it registered too. */
  repo: string;
  /** The agent's merge base with main, which the receiving machine needs; null when it could not be found. */
  base: string | null;
}

/** Why the move cannot happen (`problems`), and what would change if it did (`warnings`). */
export interface MoveCheckFindings {
  problems: string[];
  warnings: string[];
}

export interface MoveSourceFindings extends MoveCheckFindings {
  /** Null when the agent could not be read well enough to describe it. */
  agent: MoveAgentFacts | null;
}

export type MoveCheckRequest =
  | { role: "source"; repo: string; id: string }
  | { role: "target"; agent: MoveAgentFacts };

export type MoveCheckReply<R extends MoveCheckRequest["role"] = MoveCheckRequest["role"]> =
  R extends "source" ? MoveSourceFindings : MoveCheckFindings;

export interface MoveCheckDeps {
  listRepos(): Promise<RepoEntry[]>;
  /** The active agents of these repos (no archives). */
  readAgents(repos: RepoReadInput[]): Promise<Agent[]>;
  /** One registered repo's agent `id` (exact id or nickname), as `ib retire` would find it. */
  resolveAgent(id: string, repo: RepoEntry): Promise<{ agent: Agent | null; error?: string }>;
  listSpawnableTypes(): string[];
  run(cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  findTranscript(meta: AgentMeta, checkout: string): Promise<string | undefined>;
  repoId(repoPath: string): Promise<string>;
  exists(path: string): Promise<boolean>;
}

const repoInput = (repo: RepoEntry): RepoReadInput => ({ path: repo.path, name: repoDisplayName(repo), registryName: repo.name });

/** One registered repo by registry name, ignoring case, as remote starts and lifecycle commands match it. */
function registeredRepos(repos: RepoEntry[], name: string): RepoEntry[] {
  return repos.filter(repo => repo.name.toLowerCase() === name.toLowerCase());
}

/** The merge base of `worktree`'s HEAD with main (master when the repo has no main), or null. */
async function mergeBase(worktree: string, deps: Pick<MoveCheckDeps, "run">): Promise<string | null> {
  for (const branch of ["main", "master"]) {
    const result = await deps.run(["git", "-C", worktree, "merge-base", "HEAD", branch]);
    const base = result.stdout.trim();
    if (result.exitCode === 0 && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) return base;
  }
  return null;
}

/**
 * The half of a move check run by the machine that has `agent`: whether it
 * is an agent that can move, and the facts the receiving machine checks.
 */
export async function checkMoveSource(agent: Agent, deps: MoveCheckDeps): Promise<MoveSourceFindings> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const { meta } = agent;
  // A placeholder or repaired record describes nothing that could travel.
  if (agent.metadataError) return { problems: [`The metadata of ${agent.id} could not be read`], warnings, agent: null };
  if (isCoordinatorType(meta.agentType)) problems.push("Coordinators cannot move");
  const cli = metadataCli(meta.model);
  if (cli !== "claude") problems.push(`Only Claude agents can move; ${agent.id} runs ${cli ?? "an unknown CLI"}`);
  if (meta.worktree === false) problems.push("Agents without their own worktree cannot move");
  const worktree = join(agent.storageDir ?? join(runtimeNames.agentsDir(agent.repoPath), agent.id), "repo");
  if (cli === "claude" && meta.worktree !== false && !await deps.findTranscript(meta, worktree)) {
    problems.push(`The Claude session of ${agent.id} was not found on this machine`);
  }
  const agents = await deps.readAgents([{ path: agent.repoPath, name: agent.repoName, registryName: agent.repoRegistryName }]);
  const managed = agents.filter(other => other.id !== agent.id && other.meta.manager === agent.id).map(other => other.id).sort();
  if (managed.length) {
    problems.push(`${agent.id} manages ${managed.join(", ")}: merge, retire or reassign ${managed.length === 1 ? "it" : "them"} first`);
  }
  const base = meta.worktree === false ? null : await mergeBase(worktree, deps);
  if (base === null && meta.worktree !== false) problems.push("Could not find the agent's merge base with main");
  if (meta.manager) warnings.push(`${agent.id} would no longer be managed by ${meta.manager}`);
  return {
    problems, warnings,
    agent: {
      id: agent.id,
      nickname: meta.nickname || null,
      agentType: typeof meta.agentType === "string" && meta.agentType ? meta.agentType : null,
      repo: agent.repoRegistryName,
      base,
    },
  };
}

/**
 * The half of a move check run by the machine that would receive the agent
 * `facts` describes: the same registered repo, the agent type, no agent,
 * directory, branch or tmux session already using the id, and the merge base.
 */
export async function checkMoveTarget(facts: MoveAgentFacts, deps: MoveCheckDeps): Promise<MoveCheckFindings> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const repos = await deps.listRepos();
  const matching = registeredRepos(repos, facts.repo);
  if (matching.length !== 1) {
    problems.push(matching.length ? `Repo ${facts.repo} is registered more than once` : `Repo ${facts.repo} is not registered`);
    return { problems, warnings };
  }
  const repo = matching[0]!;
  if (facts.agentType !== null && !deps.listSpawnableTypes().includes(facts.agentType)) {
    problems.push(`Agent type ${facts.agentType} is unknown or not spawnable`);
  }
  const agents = await deps.readAgents(repos.map(repoInput));
  if (agents.some(agent => agent.id === facts.id && sameRepoPath(agent.repoPath, repo.path))) {
    problems.push(`An agent ${facts.id} is already active in ${repo.name}`);
  } else if (await deps.exists(join(runtimeNames.agentsDir(repo.path), facts.id))) {
    problems.push(`The agent directory ${facts.id} already exists in ${repo.name}`);
  }
  const nicknamed = agents.find(agent => agent.meta.nickname === facts.id);
  if (nicknamed) problems.push(`Agent id ${facts.id} is the nickname of ${nicknamed.id}`);
  const branch = await deps.run(["git", "-C", repo.path, "branch", "--list", `agent/${facts.id}`]);
  if (branch.exitCode !== 0) problems.push(`Could not read the branches of ${repo.name}`);
  else if (branch.stdout.trim()) problems.push(`Branch agent/${facts.id} already exists in ${repo.name}`);
  const session = runtimeNames.tmuxSessionName(await deps.repoId(repo.path), facts.id);
  if ((await deps.run(["tmux", "has-session", "-t", tmuxSessionTarget(session)])).exitCode === 0) {
    problems.push(`A tmux session for ${facts.id} is already running`);
  }
  if (facts.base !== null) {
    const found = await deps.run(["git", "-C", repo.path, "cat-file", "-e", `${facts.base}^{commit}`]);
    if (found.exitCode !== 0) problems.push(`Commit ${facts.base.slice(0, 10)} (the agent's merge base) is not in ${repo.name}: pull ${repo.name} first`);
  }
  if (facts.nickname !== null) {
    const holder = agents.find(agent => agent.id === facts.nickname || agent.meta.nickname === facts.nickname);
    if (holder) warnings.push(`Nickname ${facts.nickname} is used by ${holder.id}; the moved agent would have none`);
  }
  return { problems, warnings };
}

/** The receiver's answer to a `move-check` request from a paired machine. */
export async function acceptMoveCheck(request: MoveCheckRequest, deps: MoveCheckDeps): Promise<MoveCheckReply> {
  if (request.role === "target") return checkMoveTarget(request.agent, deps);
  const matching = registeredRepos(await deps.listRepos(), request.repo);
  if (matching.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const { agent, error } = await deps.resolveAgent(request.id, matching[0]!);
  if (!agent || agent.id !== request.id) throw new Error(error ?? `Agent not found: ${request.id}`);
  return checkMoveSource(agent, deps);
}

// ── Wire ─────────────────────────────────────────────────────────────────────

const isLineText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

const isAgentId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_ID_CHARS && isValidAgentId(value);

const isRepoName = (value: unknown): value is string => isStoredRepoName(value) && !value.includes("\0");

function parseFacts(raw: unknown): MoveAgentFacts | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { id, nickname, agentType, repo, base } = raw as Record<string, unknown>;
  if (!isAgentId(id) || !isRepoName(repo)) return null;
  if (nickname !== null && !isLineText(nickname, MAX_ID_CHARS)) return null;
  if (agentType !== null && (!isLineText(agentType, MAX_ID_CHARS) || agentType.includes("/"))) return null;
  if (base !== null && (typeof base !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(base))) return null;
  return { id, nickname, agentType, repo, base };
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
  return { problems: cap(reply.problems), warnings: cap(reply.warnings), ...("agent" in reply && { agent: reply.agent }) };
}

/** A `move-check` reply for a request of `role`, or null when it is malformed. */
export function parseMoveCheckReply<R extends MoveCheckRequest["role"]>(raw: Record<string, unknown>, role: R): MoveCheckReply<R> | null {
  const problems = lines(raw.problems);
  const warnings = lines(raw.warnings);
  if (!problems || !warnings) return null;
  if (role === "target") return raw.agent === undefined ? { problems, warnings } as MoveCheckReply<R> : null;
  const agent = raw.agent === null ? null : parseFacts(raw.agent);
  if (agent === null && raw.agent !== null) return null;
  return { problems, warnings, agent } as MoveCheckReply<R>;
}

// ── This machine's dependencies ──────────────────────────────────────────────

export async function localMoveCheckDeps(): Promise<MoveCheckDeps> {
  const [{ readAgentsOfRepos }, { listRepos }, { listSpawnableTypeNamesSync }, { findClaudeTranscript }, { getRepoId }, { resolveAgentTarget }] =
    await Promise.all([import("../agents"), import("../registry"), import("../agent-types"), import("../agent-transcript"),
      import("../repo-id"), import("../resolve-target")]);
  return {
    listRepos,
    readAgents: async repos => (await readAgentsOfRepos(repos, false)).agents.filter(agent => !agent.archived && !agent.metadataError),
    resolveAgent: (id, repo) => resolveAgentTarget(id, [repo], "/", "agent", true),
    listSpawnableTypes: listSpawnableTypeNamesSync,
    run: async cmd => {
      try {
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { stdout, stderr, exitCode };
      } catch (err) {
        // A missing program (no tmux on this machine) is a failed command, not a failed check.
        return { stdout: "", stderr: err instanceof Error ? err.message : String(err), exitCode: 127 };
      }
    },
    findTranscript: findClaudeTranscript,
    repoId: getRepoId,
    exists: path => lstat(path).then(() => true, () => false),
  };
}
