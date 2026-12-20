import { lstat, readdir, stat } from "fs/promises";
import { basename, join } from "path";
import { buildAgentTree, classifySpawnLogCtx, isAbandonedLifecycleStaging, isPidIdentityCurrentCtx, isRecentlyCreated,
  isRecentlyCreatedDirCtx, readAgentFileWindow, readRepoAgents, SPAWN_IN_PROGRESS_WINDOW_MS, type Agent } from "./agents";
import { hasUnfinishedRetirement, PREPARED_RETIREMENT_FILE, RETIREMENT_PAYLOAD_DIR, spawnCtx } from "./agent-lifecycle";
import { runBoundedGitRead } from "./peers/agent-reads";
import { moveGitEnv } from "./peers/move-check";
import { storedRepoId } from "./repo-id";
import { listRepos, repoDisplayName, repoResolutionError, resolveRepo, type RepoEntry } from "./registry";
import * as runtimeNames from "./runtime-names";
import { isSandboxedProcess } from "./sandbox-detect";
import { gatherOrphanTmuxSessions, sanitizeForDisplay, trackedTmuxSessions } from "./state-command";

export interface CheckProblem {
  agent: string | null;
  severity: "error" | "warning";
  kind: "metadata" | "worktree" | "branch" | "unfinished_retirement" | "lifecycle_staging" | "missing_manager" | "missing_session" | "orphan_session";
  message: string;
  target: string;
}

export interface CheckReport {
  repos: { name: string; path: string; problems: CheckProblem[] }[];
  summary: { errors: number; warnings: number };
}

const READ_DEADLINE_MS = 2_000;

async function branchExists(repo: string, ref: string): Promise<boolean | null> {
  return runBoundedGitRead({ deadlineMs: READ_DEADLINE_MS, maxBytes: 4096 },
    (cmd, options) => spawnCtx.runner(cmd, { ...options!, cwd: repo }), undefined,
    () => new Error("Timed out checking branch"), async runner => {
      const result = await runner.runBounded(["git", "rev-parse", "--verify", "--quiet", ref], moveGitEnv());
      if (result.cut) return null;
      if (result.exitCode === 0) return true;
      return result.exitCode === 1 && !result.stderr ? false : null;
    }).catch(() => null);
}

async function listSessions(): Promise<Set<string> | null> {
  return runBoundedGitRead({ deadlineMs: READ_DEADLINE_MS, maxBytes: 256 * 1024 },
    spawnCtx.runner, undefined,
    () => new Error("Timed out listing tmux sessions"), async runner => {
      const result = await runner.runBounded(["tmux", "list-sessions", "-F", "#{session_name}"]);
      if (result.cut) return null;
      if (result.exitCode === 0) return new Set(result.stdout.split("\n").filter(Boolean));
      // An absent server is a successful observation of zero live sessions.
      if (result.exitCode === 1 && /no server running on|No such file or directory/.test(result.stderr)) return new Set<string>();
      return null;
    }).catch(() => null);
}

async function isCreating(agent: Agent): Promise<boolean> {
  if (agent.state === "creating" || isRecentlyCreated(agent.meta.created_epoch)) return true;
  if (agent.meta.state !== "creating") return false;
  const dir = agent.storageDir ?? runtimeNames.agentDir(agent.repoPath, agent.id);
  return await isRecentlyCreatedDirCtx.fn(dir) || (await classifySpawnLogCtx.fn(dir)).kind === "in_progress";
}

async function isMissingPath(path: string): Promise<boolean> {
  return lstat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
}

/** Rehire and move-in can spend minutes reconstructing a checkout before publishing meta.json. */
async function isUnpublishedRecentRecord(dir: string): Promise<boolean> {
  return await isMissingPath(join(dir, "meta.json")) && await isRecentlyCreatedDirCtx.fn(dir, SPAWN_IN_PROGRESS_WINDOW_MS);
}

/** A prepared payload can be left behind by a failed retirement. Before the
 * manifest is published, use the payload directory's modification time. */
async function retirementIsStale(path: string): Promise<boolean> {
  const manifest = await Bun.file(join(path, PREPARED_RETIREMENT_FILE)).json().catch(() => null);
  const retiredAt = typeof manifest?.retiredAt === "string" ? Date.parse(manifest.retiredAt) : NaN;
  const stamp = Number.isFinite(retiredAt) ? retiredAt : (await lstat(path).catch(() => null))?.mtimeMs;
  return stamp !== undefined && Date.now() - stamp > SPAWN_IN_PROGRESS_WINDOW_MS;
}

/** Retire and closing merge remove their prepared payload on archive
 * publication, before the worktree/branch removal. Nuke has no prepared
 * payload. Their existing lifecycle log lines cover this final interval.
 * Only consult a bounded tail when a checkout probe would report an error. */
async function hasRecentTeardownLog(agent: Agent): Promise<boolean> {
  const { lines } = await readAgentFileWindow(agent, "agent.log", { rows: 200, scrollOffset: 0 });
  for (const line of lines.reverse()) {
    const match = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] (.*)$/.exec(line);
    if (!match) continue;
    const [, stamp, message] = match;
    // A rehire can copy the previous retirement's log into its new directory.
    if (message!.startsWith("[rehire] Reconstructed from ") || message!.startsWith("[spawn] start ")) return false;
    if (message === "Agent retired" || message === "Agent nuked" || message === "Merge complete - archiving and closing agent") {
      return Date.now() - Date.parse(stamp!.replace(" ", "T")) <= SPAWN_IN_PROGRESS_WINDOW_MS;
    }
  }
  return false;
}

async function checkRepo(repo: RepoEntry, sessions: Set<string> | null, repoId: string | null): Promise<CheckProblem[]> {
  const problems: CheckProblem[] = [];
  const agentsDir = runtimeNames.agentsDir(repo.path);
  // Like ib state, preserve historical session ownership for orphan detection.
  const { agents, errors } = await readRepoAgents(repo.path, repoDisplayName(repo), true, repo.name);
  const active = agents.filter(agent => !agent.archived);
  buildAgentTree(active);
  for (const error of errors) {
    if (error.agentDir !== agentsDir && !error.agentDir.startsWith(agentsDir + "/")) continue;
    const agent = error.agentDir === agentsDir ? null : basename(error.agentDir);
    if (agent !== null && (await isUnpublishedRecentRecord(error.agentDir) || await isMissingPath(error.agentDir))) continue;
    problems.push({ agent, severity: "error", kind: "metadata", message: error.error,
      target: agent === null ? error.agentDir : join(error.agentDir, "meta.json") });
  }

  for (const agent of active) {
    if (await isCreating(agent)) continue;
    const dir = agent.storageDir ?? runtimeNames.agentDir(repo.path, agent.id);
    const id = basename(dir);
    if (agent.metadataError) {
      problems.push({ agent: id, severity: "error", kind: "metadata", message: agent.metadataError, target: join(dir, "meta.json") });
      continue; // Identity defaults on a broken record cannot establish checkout ownership.
    }
    const unfinishedRetirement = await hasUnfinishedRetirement(dir);
    if (unfinishedRetirement) {
      const path = join(dir, RETIREMENT_PAYLOAD_DIR);
      if (await retirementIsStale(path)) {
        problems.push({ agent: id, severity: "warning", kind: "unfinished_retirement", message: "Unfinished retirement", target: path });
      }
    }
    if (!unfinishedRetirement && agent.meta.worktree) {
      const worktree = runtimeNames.agentWorktree(repo.path, id);
      const exists = await stat(worktree).then(info => info.isDirectory(), (error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" || error.code === "ENOTDIR" ? false : null);
      const ref = `refs/heads/agent/${id}`;
      let branchPresent = await branchExists(repo.path, ref);
      // Historical coordinator records can predate the current type names.
      const legacyRef = repoId ? `${ref}-${repoId}` : null;
      if (branchPresent === false && legacyRef) {
        branchPresent = await branchExists(repo.path, legacyRef);
      }
      if (exists === false || branchPresent === false) {
        if (await isMissingPath(dir)) continue;
        if (!await hasRecentTeardownLog(agent)) {
          if (exists === false) problems.push({ agent: id, severity: "error", kind: "worktree", message: "Missing worktree directory", target: worktree });
          if (branchPresent === false) {
            problems.push({ agent: id, severity: "error", kind: "branch", message: legacyRef ? `Missing branch (also checked ${legacyRef})` : "Missing branch", target: ref });
          }
        }
      }
    }
    if (agent.orphaned) {
      problems.push({ agent: id, severity: "warning", kind: "missing_manager", message: "Missing manager", target: agent.meta.manager! });
    }
    const expectedSession = agent.meta.tmux_session || (repoId && runtimeNames.tmuxSessionName(repoId, id));
    const pid = Number(agent.meta.claude_pid);
    if (sessions && repoId && expectedSession?.startsWith(runtimeNames.tmuxSessionName(repoId, "")) &&
        !sessions.has(expectedSession) && pid > 1 && isPidIdentityCurrentCtx.fn(pid, agent.meta.claude_pid_epoch)) {
      // The stored state can survive a normal exit or reboot. Require fresh
      // PID identity evidence before reporting a stranded CLI process.
      problems.push({ agent: id, severity: "warning", kind: "missing_session", message: `Agent process ${pid} is alive but its tmux session is gone`, target: expectedSession });
    }
  }

  const entries = await readdir(agentsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? [] : null);
  if (entries) {
    const directories = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^([^.]+)(?:\.watchdog-handoff)?\.lifecycle\.lock\.(?:reclaim\.)?staging\.(\d+)\..+$/.exec(entry.name);
      if (!match) continue;
      const [, id, pid] = match;
      const path = join(agentsDir, entry.name);
      if (!await isAbandonedLifecycleStaging(path, Number(pid))) continue;
      const missing = !directories.has(id!);
      problems.push({ agent: id!, severity: "warning", kind: "lifecycle_staging",
        message: `Abandoned lifecycle staging file (writer PID ${pid} is dead${missing ? ", agent directory is gone" : ""})`, target: path });
    }

    if (sessions && repoId) {
      const prefix = runtimeNames.tmuxSessionName(repoId, "");
      const tracked = trackedTmuxSessions(agents);
      // While a spawn is publishing its record, the directory already owns
      // the canonical session name. This also avoids duplicate orphan reports
      // when that record is unreadable.
      for (const id of directories) tracked.add(runtimeNames.tmuxSessionName(repoId, id));
      for (const session of gatherOrphanTmuxSessions(tracked, sessions)) {
        if (!session.startsWith(prefix)) continue;
        problems.push({ agent: runtimeNames.agentIdFromTmuxSession(session), severity: "warning", kind: "orphan_session", message: "Orphan tmux session", target: session });
      }
    }
  }
  return problems.sort((a, b) => (a.agent ?? "").localeCompare(b.agent ?? "") || a.kind.localeCompare(b.kind) || a.target.localeCompare(b.target));
}

export async function gatherCheck(repos: RepoEntry[]): Promise<CheckReport> {
  const repoIds = await Promise.all(repos.map(repo => storedRepoId(repo.path).catch(() => null)));
  const sessions = repoIds.some(Boolean) ? await listSessions() : null;
  const report: CheckReport = { repos: [], summary: { errors: 0, warnings: 0 } };
  for (const [index, repo] of repos.entries()) {
    const problems = await checkRepo(repo, sessions, repoIds[index] ?? null);
    report.repos.push({ name: repo.name, path: repo.path, problems });
    for (const { severity } of problems) report.summary[severity === "error" ? "errors" : "warnings"]++;
  }
  return report;
}

export function formatCheck(report: CheckReport, json: boolean): string {
  if (json) return JSON.stringify(report, null, 2);
  const { errors, warnings } = report.summary;
  if (!errors && !warnings) return "Everything checked out.";
  const lines: string[] = [];
  for (const repo of report.repos) {
    if (!repo.problems.length) continue;
    lines.push(`${repo.name} (${repo.path})`);
    let previousAgent: string | null | undefined;
    for (const problem of repo.problems) {
      if (problem.agent !== previousAgent) lines.push(`  ${problem.agent ?? "Repository"}`);
      previousAgent = problem.agent;
      lines.push(`    ${problem.severity}: ${problem.message} — ${problem.target}`);
    }
  }
  lines.push(`Summary: ${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}`);
  return lines.map(sanitizeForDisplay).join("\n");
}

export async function runCheck(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const fail = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });
  if (isSandboxedProcess()) return fail("ib check requires access to all checked agent folders, git refs and tmux sessions. Run it as the user outside the agent sandbox.");
  let repoKey: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") json = true;
    else if (arg === "--repo" && repoKey === undefined && args[i + 1] && !args[i + 1]!.startsWith("-")) repoKey = args[++i];
    else return fail("Usage: ib check [--repo <name|path>] [--json]");
  }
  let repos = await listRepos();
  if (repoKey !== undefined) {
    const resolved = resolveRepo(repoKey, repos);
    if (!resolved.ok) return fail(repoResolutionError(repoKey, resolved));
    repos = [resolved.repo];
  }
  const report = await gatherCheck(repos);
  return { exitCode: report.summary.errors > 0 ? 1 : 0, stdout: formatCheck(report, json), stderr: "" };
}
