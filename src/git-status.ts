/**
 * Worktree cleanliness probe for the dashboard's "Git Status" stoplight
 * (SPEC §11.4).
 *
 * `checkWorktreeCleanliness(path)` answers one question about a git worktree:
 * does it hold uncommitted work? "Uncommitted" follows the same definition the
 * `ib new-agent` dirty-worktree gate uses — any line from
 * `git status --porcelain`, so staged, unstaged AND untracked files all count.
 *
 * Runs `--no-optional-locks` because this is a background poller: `git status`
 * otherwise refreshes the index and takes `index.lock`, which would contend
 * with the agent's own git commands in the same worktree.
 *
 * All subprocess calls go through `gitStatusSpawnCtx` so tests can inject a
 * fake runner. The global `bun test` preload (test-preload.ts) replaces its
 * reset baseline with the safe no-op stub, so a dashboard test that reaches
 * this probe never launches a real `git`. A paired machine's `agent-probe`
 * read (SPEC §20.4) runs the same commands through its own bounded runner,
 * passed as each probe's `run`.
 */

import type { GitStatusProbe } from "./agent-probe";
import { agentReviewBase } from "./agent-review-base";
import type { Agent } from "./agents";
import { SpawnContext } from "./types";

/** Injectable spawn context for the git status probe. */
export const gitStatusSpawnCtx = new SpawnContext();

/** Runs one probe command: its whole stdout, stderr and exit code. */
export type GitStatusRunner = (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

/** The default runner: each command through {@link gitStatusSpawnCtx}, as it is set when the command runs. */
const runGitStatus: GitStatusRunner = cmd => gitStatusSpawnCtx.run(cmd);

/**
 * How often the dashboard probes the selected agent's Git Status (SPEC §11.4),
 * and polls a selected remote agent's lights, Git Status and Paths (`agent-probe`,
 * SPEC §20.5) while its info panel shows it.
 */
export const GIT_STATUS_PROBE_MS = 3000;

/**
 * Result of a cleanliness probe. `null` means "unknown": the path is not a git
 * worktree, does not exist, or git failed — the caller should show neither
 * clean nor dirty.
 */
export type WorktreeCleanliness = "clean" | "dirty" | null;

/** Resolve the worktree's current HEAD, including detached HEAD; omit unavailable HEADs. */
export async function getWorktreeHead(cwd: string, run: GitStatusRunner = runGitStatus): Promise<string | null> {
  try {
    const { stdout, exitCode } = await run([
      "git", "-C", cwd, "rev-parse", "--short", "HEAD",
    ]);
    const hash = stdout.trim();
    return exitCode === 0 && /^[0-9a-f]+$/i.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/** The full commit hash of the repo's local branch `branch`; null when it has none or git fails. */
export async function getBranchHead(repoPath: string, branch: string, run: GitStatusRunner = runGitStatus): Promise<string | null> {
  try {
    const { stdout, exitCode } = await run([
      "git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`,
    ]);
    const hash = stdout.trim();
    return exitCode === 0 && /^[0-9a-f]+$/i.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/**
 * Count the commits on the worktree's HEAD since its merge base with
 * `parentBranch` — the commits HEAD has that the parent does not. `null` when
 * git fails, e.g. the parent branch no longer exists.
 */
export async function getCommitsSinceParent(cwd: string, parentBranch: string, run: GitStatusRunner = runGitStatus): Promise<number | null> {
  try {
    const { stdout, exitCode } = await run([
      "git", "-C", cwd, "rev-list", "--count", `${parentBranch}..HEAD`,
    ]);
    const count = stdout.trim();
    return exitCode === 0 && /^\d+$/.test(count) ? parseInt(count, 10) : null;
  } catch {
    return null;
  }
}

/** Count a worktree's commits against the same base used by `ib status`. */
export async function getAgentCommitCount(agent: Agent, cwd: string, run: GitStatusRunner = runGitStatus): Promise<number | null> {
  try {
    const base = await agentReviewBase(agent, run);
    return "ref" in base ? getCommitsSinceParent(cwd, base.ref, run) : null;
  } catch {
    return null;
  }
}

/**
 * Probe `cwd` for uncommitted work. Never throws — a missing directory (an
 * archived agent whose worktree is gone), a non-git directory, or a failing
 * `git` all resolve to `null`.
 */
export async function checkWorktreeCleanliness(cwd: string, run: GitStatusRunner = runGitStatus): Promise<WorktreeCleanliness> {
  try {
    const { stdout, exitCode } = await run([
      "git", "-C", cwd, "--no-optional-locks", "status", "--porcelain",
    ]);
    if (exitCode !== 0) return null;
    return stdout === "" ? "clean" : "dirty";
  } catch {
    return null;
  }
}

/**
 * The Git Status line of the worktree at `worktreePath` (SPEC §11.4): its
 * cleanliness, its short HEAD hash and its commits since the agent's review base,
 * the three commands run at once through `run`. Never throws: each field a
 * command could not give is null.
 */
export async function probeWorktreeGitStatus(worktreePath: string, agent: Agent,
  run: GitStatusRunner = runGitStatus): Promise<GitStatusProbe> {
  const [cleanliness, head, commits] = await Promise.all([
    checkWorktreeCleanliness(worktreePath, run),
    getWorktreeHead(worktreePath, run),
    getAgentCommitCount(agent, worktreePath, run),
  ]);
  return { cleanliness, head, commits };
}
