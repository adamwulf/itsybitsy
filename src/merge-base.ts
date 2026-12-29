/**
 * Each repo's merge base branch (SPEC §3.8): the branch its top-level agents
 * are checked, diffed and counted against, and the one `ib push`, `ib pull` and
 * a merge's own pull and push act on. The Info panel sets it per repo
 * (`RepoEntry.mergeBase`); a repo without a setting uses `main`.
 */

import { listRepos, type RepoEntry } from "./registry";
import { sameRepoPath } from "./repo-identity";
import { isValidBranchName } from "./validation";

export const DEFAULT_MERGE_BASE = "main";

type GitRunner = (cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

/** The branch set for `repo`, or null when it uses the default. */
export function savedMergeBase(repo: Pick<RepoEntry, "mergeBase"> | undefined): string | null {
  const saved = repo?.mergeBase;
  return typeof saved === "string" && isValidBranchName(saved) ? saved : null;
}

/** The branch set for the registered repo at `repoPath`, or null when it uses the default. */
export async function configuredMergeBase(repoPath: string): Promise<string | null> {
  const repos = await listRepos();
  return savedMergeBase(repos.find(repo => repo.path === repoPath) ?? repos.find(repo => sameRepoPath(repo.path, repoPath)));
}

/** The merge base branch of the repo at `repoPath`, whether or not it exists there. */
export async function repoMergeBase(repoPath: string): Promise<string> {
  return await configuredMergeBase(repoPath) ?? DEFAULT_MERGE_BASE;
}

/** The branches that can be the merge base, best first: only the one set, else `main`, then `master`. */
export function mergeBaseCandidates(configured: string | null): string[] {
  return configured === null ? [DEFAULT_MERGE_BASE, "master"] : [configured];
}

/** The label of the merge base's commit hash in the repo info: `Main`, or the branch set. */
export function mergeBaseHashLabel(branch: string): string {
  return branch === DEFAULT_MERGE_BASE ? "Main" : branch;
}

/** The first of `candidates` that is a local branch, or null. `gitDir` is git's `-C <dir>`, or empty for the current directory. */
export async function firstLocalBranch(candidates: string[], gitDir: string[], run: GitRunner): Promise<string | null> {
  for (const branch of candidates) {
    if ((await run(["git", ...gitDir, "show-ref", "--verify", `refs/heads/${branch}`])).exitCode === 0) return branch;
  }
  return null;
}

/**
 * The local branches of the repo at `repoPath` that the Info panel offers as
 * its merge base, the most recently committed first. Agents' own branches
 * (`agent/<id>`) are left out. Throws git's error when they cannot be listed.
 */
export async function listMergeBaseChoices(repoPath: string, run: GitRunner): Promise<string[]> {
  const listed = await run(["git", "-C", repoPath, "for-each-ref", "--sort=-committerdate", "--format=%(refname:lstrip=2)", "refs/heads"]);
  if (listed.exitCode !== 0) throw new Error(listed.stderr || `git exited with code ${listed.exitCode}`);
  return listed.stdout.split("\n").filter(branch => branch !== "" && !branch.startsWith("agent/"));
}
