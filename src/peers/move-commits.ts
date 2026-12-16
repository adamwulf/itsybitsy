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

// ── The bundle ───────────────────────────────────────────────────────────────

/** The ref an agent's commits travel under in a bundle: its own branch. */
export const agentBranchRef = (id: string): string => `refs/heads/agent/${id}`;
/**
 * Where a receiving machine keeps an agent's carried commits until a move
 * places them: a hidden ref, outside the branches, that keeps them from
 * garbage collection.
 */
export const incomingCommitsRef = (id: string): string => `refs/itsybitsy/incoming/${id}`;
/** The largest bundle a move carries. */
export const MAX_MOVE_BUNDLE_BYTES = 256 * 1024 * 1024;

/**
 * Bundle agent `id`'s branch in `repoPath`, with every commit after `shared`,
 * into `file`. `empty` (and no file) when the branch adds no commit after
 * `shared`, which the receiving machine then already has.
 */
export async function createAgentBundle(run: RunCommand, repoPath: string, id: string, shared: string, file: string,
  signal?: AbortSignal): Promise<{ head: string; empty: boolean }> {
  const ref = agentBranchRef(id);
  const head = (await run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal)).stdout.trim();
  if (!OBJECT_ID.test(head)) throw new Error(`Branch agent/${id} was not found`);
  if ((await run(["git", "-C", repoPath, "merge-base", "--is-ancestor", head, shared], signal)).exitCode === 0) return { head, empty: true };
  const made = await run(["git", "-C", repoPath, "bundle", "create", "-q", file, ref, `^${shared}`], signal);
  if (made.exitCode !== 0) throw new Error(`Could not bundle the commits of ${id}`);
  return { head, empty: false };
}

/**
 * Fetch a bundle that holds exactly agent `id`'s branch into
 * {@link incomingCommitsRef} in `repoPath`, replacing an earlier one, after
 * checking that the repo has every commit the bundle starts from. Returns the
 * branch's head as it arrived.
 */
export async function importAgentBundle(run: RunCommand, repoPath: string, id: string, file: string, signal?: AbortSignal): Promise<string> {
  if ((await run(["git", "-C", repoPath, "bundle", "verify", "-q", file], signal)).exitCode !== 0) {
    throw new Error("The bundle starts from commits this repo does not have");
  }
  const ref = agentBranchRef(id);
  const listed = await run(["git", "-C", repoPath, "bundle", "list-heads", file], signal);
  const heads = listed.stdout.split("\n").filter(Boolean);
  const match = listed.exitCode === 0 && heads.length === 1 ? /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(heads[0]!) : null;
  if (!match || match[2] !== ref) throw new Error(`The bundle does not hold exactly the branch of ${id}`);
  const target = incomingCommitsRef(id);
  if ((await run(["git", "-C", repoPath, "fetch", "-q", "--no-tags", "--no-write-fetch-head", file, `+${ref}:${target}`], signal)).exitCode !== 0) {
    throw new Error(`Could not fetch the commits of ${id} from the bundle`);
  }
  const head = (await run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `${target}^{commit}`], signal)).stdout.trim();
  if (head !== match[1]) throw new Error(`The commits of ${id} did not arrive whole`);
  return head;
}
