/**
 * How a move carries an agent's commits between paired machines without a
 * shared remote (SPEC §20.4 "Moving agents"): the machine that has the agent
 * samples its merge base's history, the receiving machine names the newest
 * sampled commit it already has, and a git bundle carries everything after
 * it. Nothing is pushed or pulled, and no branch is left on any remote.
 */

import { open, stat } from "fs/promises";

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
 * A line that ends inside that reach adds its oldest commit (the root), which
 * a young repo may share and nothing else. Empty when git cannot list them.
 */
export async function sampleBaseHistory(run: RunCommand, gitDir: string, base: string, signal?: AbortSignal): Promise<string[]> {
  const listed = await run(["git", "-C", gitDir, "rev-list", "--first-parent", `--max-count=${MAX_SAMPLE_DEPTH + 1}`, base], signal);
  if (listed.exitCode !== 0) return [];
  const line = listed.stdout.split("\n").filter(commit => OBJECT_ID.test(commit));
  const sample: string[] = [];
  for (let distance = 1; distance < line.length; distance *= 2) sample.push(line[distance]!);
  const oldest = line.at(-1);
  if (line.length > 1 && line.length <= MAX_SAMPLE_DEPTH && sample.at(-1) !== oldest) sample.push(oldest!);
  return sample;
}

/**
 * Whether `repoPath` has commit `commit`, that very object: not a tag naming
 * a commit, nor a longer id that a 40-digit one abbreviates in a SHA-256
 * repo. Asked without fetching it (the caller's env turns lazy fetching off).
 */
export async function hasCommit(run: RunCommand, repoPath: string, commit: string, signal?: AbortSignal): Promise<boolean> {
  const full = await run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", "--end-of-options", commit], signal);
  if (full.exitCode !== 0 || full.stdout.trim() !== commit) return false;
  const typed = await run(["git", "-C", repoPath, "cat-file", "-t", commit], signal);
  return typed.exitCode === 0 && typed.stdout.trim() === "commit";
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

export const bundleTooLarge = (id: string): string => `The commits of ${id} make a bundle over ${MAX_MOVE_BUNDLE_BYTES / 1024 / 1024} MiB`;

/** The head of agent `id`'s branch in bundle `file`, which must hold exactly that branch. */
/** How the messages name `ref`: the agent's branch as `agent/<id>`, any other ref as itself. */
const refLabel = (ref: string, id: string): string => ref === agentBranchRef(id) ? `agent/${id}` : ref;

async function bundleHead(run: RunCommand, repoPath: string, id: string, file: string, signal?: AbortSignal,
  ref = agentBranchRef(id)): Promise<string> {
  const listed = await run(["git", "-C", repoPath, "bundle", "list-heads", file], signal);
  const heads = listed.stdout.split("\n").filter(Boolean);
  const match = listed.exitCode === 0 && heads.length === 1 ? /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(heads[0]!) : null;
  if (!match || match[2] !== ref) throw new Error(`The bundle does not hold exactly the ${ref === agentBranchRef(id) ? "branch" : "commits"} of ${id}`);
  return match[1]!;
}

/** How often a bundle being written is measured against {@link MAX_MOVE_BUNDLE_BYTES}. */
const BUNDLE_SIZE_POLL_MS = 100;

/**
 * Whether `repoPath` is a partial clone (blobless, treeless): it can lack
 * objects of its own commits. Git marks one by a promisor remote
 * (`remote.<name>.promisor`), or, in older clones, `extensions.partialClone`.
 */
export async function isPartialClone(run: RunCommand, repoPath: string, signal?: AbortSignal): Promise<boolean> {
  // Git reads `promisor` as a boolean (`yes`, `on`, `1` too): let it say which are true.
  const promisors = await run(["git", "-C", repoPath, "config", "--type=bool", "--get-regexp", PROMISOR_KEYS], signal);
  if (promisors.stdout.split("\n").some(line => line.trim().endsWith(" true"))) return true;
  return (await run(["git", "-C", repoPath, "config", "--get", "extensions.partialClone"], signal)).stdout.trim() !== "";
}
export const PROMISOR_KEYS = "^remote\\..*\\.promisor$";

/** Git's word that an object is not here (missing, or one a partial clone would have to fetch). */
const MISSING_OBJECT = /missing|bad (tree|blob|commit|tag) object|could not fetch|promisor|lazy fetch/i;

/** Why a partial clone could not take part: it lacks objects the agent's commits need, which it never fetched. */
export const partialCloneLacks = (id: string): string =>
  `This repo is a partial clone that lacks objects the commits of ${id} need: fetch them here (check out or diff those commits), then carry again`;

/** `git merge-base --is-ancestor`: 0 yes, 1 no, anything else git's own failure. */
export const isAncestor = async (run: RunCommand, repoPath: string, older: string, newer: string, signal?: AbortSignal) =>
  (await run(["git", "-C", repoPath, "merge-base", "--is-ancestor", older, newer], signal)).exitCode;

/**
 * Bundle agent `id`'s branch in `repoPath`, with every commit after `shared`,
 * into `file`. `shared` must be a commit in the branch's history. `empty`
 * (and no file) when the branch adds no commit after `shared`, which the
 * receiving machine then already has. The head is the one the bundle holds:
 * the branch can move while git packs it, so it is checked again. A bundle
 * that grows past {@link MAX_MOVE_BUNDLE_BYTES} while git writes it is stopped.
 * `ref` is the agent's branch unless given: a move bundles the ref a
 * retirement keeps its HEAD under.
 */
export async function createAgentBundle(run: RunCommand, repoPath: string, id: string, shared: string, file: string,
  signal?: AbortSignal, ref = agentBranchRef(id)): Promise<{ head: string; empty: boolean }> {
  const label = refLabel(ref, id);
  const tip = (await run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal)).stdout.trim();
  if (!OBJECT_ID.test(tip)) throw new Error(ref === agentBranchRef(id) ? `Branch agent/${id} was not found` : `${ref} was not found`);
  if (!await hasCommit(run, repoPath, shared, signal)) throw new Error(`Commit ${shared.slice(0, 10)} is not in the history of ${label}`);
  const covered = await isAncestor(run, repoPath, tip, shared, signal);
  if (covered === 0) return { head: tip, empty: true };
  const behind = covered === 1 ? await isAncestor(run, repoPath, shared, tip, signal) : covered;
  if (behind === 1) throw new Error(`Commit ${shared.slice(0, 10)} is not in the history of ${label}`);
  if (behind !== 0) throw new Error(`Could not find commit ${shared.slice(0, 10)} in the history of ${label}`);
  // Git writes the bundle to `<file>.lock`, then renames it.
  const tooLarge = new AbortController();
  const measure = setInterval(() => {
    for (const path of [file, `${file}.lock`]) {
      void stat(path).then(info => { if (info.size > MAX_MOVE_BUNDLE_BYTES) tooLarge.abort(new Error(bundleTooLarge(id))); }, () => {});
    }
  }, BUNDLE_SIZE_POLL_MS);
  let made: Awaited<ReturnType<RunCommand>>;
  try {
    // No delta against a base outside the bundle: that base can be an older
    // blob a partial (blobless) clone on the receiving machine never
    // downloaded. No new deltas (`pack.window=0`), and no reuse through
    // bitmaps, which would copy this repo's stored deltas as they are; a
    // stored delta whose base travels in the same bundle can still be reused.
    made = await run(["git", "-c", "pack.window=0", "-c", "pack.useBitmaps=false", "-c", "pack.allowPackReuse=false",
      "-C", repoPath, "bundle", "create", "-q", file, ref, `^${shared}`],
      signal ? AbortSignal.any([signal, tooLarge.signal]) : tooLarge.signal);
  } finally { clearInterval(measure); }
  if (tooLarge.signal.aborted) throw tooLarge.signal.reason;
  if (made.exitCode !== 0) {
    // A partial clone can lack objects in the range it must send: it never
    // fetched them. Said only when git says an object is missing.
    const lacks = MISSING_OBJECT.test(made.stderr) && await isPartialClone(run, repoPath, signal);
    throw new Error(lacks ? partialCloneLacks(id) : `Could not bundle the commits of ${id}`);
  }
  const head = await bundleHead(run, repoPath, id, file, signal, ref);
  if (head !== tip && await isAncestor(run, repoPath, shared, head, signal) !== 0) {
    throw new Error(`${ref === agentBranchRef(id) ? `Branch agent/${id}` : ref} changed while it was bundled; try again`);
  }
  return { head, empty: false };
}

/** The longest bundle header a move reads: one branch and its few prerequisites take well under it. */
const MAX_BUNDLE_HEADER_BYTES = 64 * 1024;

/**
 * Refuse bundle `file` unless its whole header (up to its first blank line)
 * fits in {@link MAX_BUNDLE_HEADER_BYTES} and says nothing is left out (no v3
 * `@filter` line): for a filtered bundle the receiving repo would record a
 * promisor pack. A move never makes one.
 */
async function checkBundleHeader(file: string, id: string): Promise<void> {
  const handle = await open(file, "r");
  let text: string;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_BUNDLE_HEADER_BYTES), 0, MAX_BUNDLE_HEADER_BYTES, 0);
    text = buffer.subarray(0, bytesRead).toString("latin1");
  } finally { await handle.close(); }
  const end = text.indexOf("\n\n");
  if (end < 0) throw new Error(`The bundle of ${id} has no header this ib reads`);
  if (text.slice(0, end).split("\n").some(line => line.startsWith("@filter"))) throw new Error(`The bundle of ${id} leaves objects out`);
}

export interface ImportOptions {
  /** The ref the bundle holds: the agent's branch unless given (a move's holds its retained HEAD's ref). */
  ref?: string;
  /** The head the other machine announced; a bundle that holds another is refused before anything is stored. */
  expectedHead?: string;
  /** The commit the bundle was asked to start after: the head must have it in its history. */
  shared?: string;
  /**
   * Run before anything is stored and again right before the ref is
   * updated: a pairing or requester that is gone throws.
   */
  allowed?: () => Promise<void>;
}

/**
 * Store a bundle that holds exactly agent `id`'s branch in `repoPath`, and
 * return its head, ready for {@link keepIncomingRef}. The repo must have
 * every commit the bundle starts from. `git bundle unbundle` only adds the
 * objects: unlike a fetch, it touches no ref, no submodule and no remote. The
 * head must then be a commit whose objects are all here, down to the history
 * the repo's refs already hold (a partial clone's own missing objects stay
 * missing, as under its other commits), and follow from `shared` when given.
 * No ref changes here.
 */
export async function storeAgentBundle(run: RunCommand, repoPath: string, id: string, file: string, options: ImportOptions = {},
  signal?: AbortSignal): Promise<string> {
  await checkBundleHeader(file, id);
  // Git's exit status does not say which check failed: the start commits, or the bundle itself.
  if ((await run(["git", "-C", repoPath, "bundle", "verify", "-q", file], signal)).exitCode !== 0) {
    throw new Error("This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed");
  }
  const head = await bundleHead(run, repoPath, id, file, signal, options.ref);
  const whole = `The commits of ${id} did not arrive whole`;
  if (options.expectedHead !== undefined && head !== options.expectedHead) throw new Error(whole);
  // `shared` must be a commit already here, that very object: not a tag naming
  // one, nor one the bundle itself would bring.
  if (options.shared !== undefined && !await hasCommit(run, repoPath, options.shared, signal)) {
    throw new Error(`The commits of ${id} do not follow from ${options.shared.slice(0, 10)}`);
  }
  await options.allowed?.();
  signal?.throwIfAborted();
  if ((await run(["git", "-C", repoPath, "bundle", "unbundle", file], signal)).exitCode !== 0) {
    throw new Error(`Could not store the commits of ${id} from the bundle`);
  }
  if (!await hasCommit(run, repoPath, head, signal)) throw new Error(whole);
  const connected = await run(["git", "-C", repoPath, "rev-list", "--objects", "--quiet", head, "--not", "--all"], signal);
  if (connected.exitCode !== 0) {
    // A partial clone can lack objects of its own history that the commits reuse (a tree a treeless clone never fetched).
    const lacks = MISSING_OBJECT.test(connected.stderr) && await isPartialClone(run, repoPath, signal);
    throw new Error(lacks ? partialCloneLacks(id) : whole);
  }
  if (options.shared !== undefined && await isAncestor(run, repoPath, options.shared, head, signal) !== 0) {
    throw new Error(`The commits of ${id} do not follow from ${options.shared.slice(0, 10)}`);
  }
  return head;
}

/**
 * Point {@link incomingCommitsRef} at `head`, replacing an earlier one: the
 * carry's one write. No hook from the hooks directory runs
 * (`core.hooksPath=/dev/null`); a hook defined in the repo's config (Git
 * 2.54's `hook.<name>.*`) still does, as for any ref update there: it is the
 * receiving user's own configuration, and can refuse the update. Not
 * stopped once begun (it takes milliseconds): a kill mid-update would leave
 * the ref's lock file behind and refuse the next carry. A caller that stops
 * waiting for it reports an unknown outcome, since it may still land.
 */
export async function keepIncomingRef(run: RunCommand, repoPath: string, id: string, head: string,
  target = incomingCommitsRef(id)): Promise<void> {
  if ((await run(["git", "-c", "core.hooksPath=/dev/null", "-C", repoPath, "update-ref", target, head])).exitCode !== 0) {
    throw new Error(`Could not keep the commits of ${id} as ${target}`);
  }
}

/** {@link storeAgentBundle}, `allowed` once more, then {@link keepIncomingRef}: returns the head. */
export async function importAgentBundle(run: RunCommand, repoPath: string, id: string, file: string, options: ImportOptions = {},
  signal?: AbortSignal): Promise<string> {
  const head = await storeAgentBundle(run, repoPath, id, file, options, signal);
  await options.allowed?.();
  signal?.throwIfAborted();
  await keepIncomingRef(run, repoPath, id, head);
  return head;
}
