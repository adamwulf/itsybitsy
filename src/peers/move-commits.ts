/**
 * How a move carries an agent's commits between paired machines without a
 * shared remote (SPEC §20.4 "Moving agents"): the machine that has the agent
 * samples its merge base's history, the receiving machine names the newest
 * sampled commit it already has, and a git bundle carries everything after
 * it. Nothing is pushed or pulled, and no branch is left on any remote.
 */

/** A git or other command, stopped when `signal` aborts. */
export type RunCommand = (cmd: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export const OBJECT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** How far behind the merge base the sample reaches, in first-parent commits. */
export const MAX_SAMPLE_DEPTH = 1024;
/** The most commits a sample holds: the distances 1, 2, 4, … up to MAX_SAMPLE_DEPTH. */
export const MAX_SAMPLED_COMMITS = Math.log2(MAX_SAMPLE_DEPTH) + 1;

/**
 * Commits on `base`'s first-parent line at distances 1, 2, 4, … up to
 * {@link MAX_SAMPLE_DEPTH} behind it, newest first, as far back as the line
 * goes. A receiving machine that lacks `base` usually has one of the newest:
 * the commits in between are what a move carries besides the agent's own.
 * Empty when git cannot list them.
 */
export async function sampleBaseHistory(run: RunCommand, gitDir: string, base: string, signal?: AbortSignal): Promise<string[]> {
  const listed = await run(["git", "-C", gitDir, "rev-list", "--first-parent", `--max-count=${MAX_SAMPLE_DEPTH + 1}`, base], signal);
  if (listed.exitCode !== 0) return [];
  const line = listed.stdout.split("\n").filter(commit => OBJECT_ID.test(commit));
  const sample: string[] = [];
  for (let distance = 1; distance < line.length; distance *= 2) sample.push(line[distance]!);
  return sample;
}

/** Whether `repoPath` has commit `commit`, asked without fetching it (the caller's env turns lazy fetching off). */
export async function hasCommit(run: RunCommand, repoPath: string, commit: string, signal?: AbortSignal): Promise<boolean> {
  return (await run(["git", "-C", repoPath, "cat-file", "-e", `${commit}^{commit}`], signal)).exitCode === 0;
}

/**
 * The newest of `base` and its sampled history that `repoPath` has: the
 * commit a bundle can start from. Null when it has none of them.
 */
export async function newestSharedCommit(run: RunCommand, repoPath: string, base: string, history: readonly string[], signal?: AbortSignal): Promise<string | null> {
  for (const commit of [base, ...history]) {
    if (await hasCommit(run, repoPath, commit, signal)) return commit;
    signal?.throwIfAborted();
  }
  return null;
}
