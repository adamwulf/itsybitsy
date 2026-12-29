/**
 * `o` and `O` on a paired machine's agent (SPEC §20.4 "Remote agent diffs").
 *
 * The agent's machine captures binary patches with {@link captureAgentDiff}:
 * the agent's worktree against its merge base, plus a patch from that base to
 * the manager's tip for `O`. The viewer rebuilds both sides in a local copy
 * with {@link prepareDiffCopy} and opens its diff tool there.
 */

import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentWorktreePath, type Agent } from "../agents";
import { hasSharedCheckoutManager, sharedCheckoutHead, SHARED_CHECKOUT_HEAD_LABEL } from "../agent-review-base";
import { isCoordinatorType } from "../coordinator-type-names";
import { transferStagingRoot } from "../runtime-names";
import type { SpawnFn } from "../types";
import { repoMergeBase } from "../merge-base";
import { isValidAgentId } from "../validation";
import { findSharedAgent, runBoundedGitRead, type BoundedGit, type GitReadBounds, type HostReadOptions } from "./agent-reads";
import { stagingArea } from "./transfer-owner";

export const MAX_AGENT_DIFF_BYTES = 64 * 1024 * 1024;
export const EMPTY_DIFF = "No changes to show — diff is empty";

/**
 * What an `agent-diff` request diffs against, a closed set: `main` (`o`, the
 * agent's merge base with main) or `manager` (`O`, its manager's current commit).
 */
export const AGENT_DIFF_BASES = ["main", "manager"] as const;
export type AgentDiffBase = (typeof AGENT_DIFF_BASES)[number];

/** Whether `value` is one of {@link AGENT_DIFF_BASES}: an own entry, so no inherited name (`constructor`) is one. */
export function isAgentDiffBase(value: unknown): value is AgentDiffBase {
  return typeof value === "string" && (AGENT_DIFF_BASES as readonly string[]).includes(value);
}

/** The most characters of a manager's branch name (`agent/<id>`) a reply may carry: a ref file name fits in 255 bytes. */
export const MAX_MANAGER_REF_CHARS = 256;
/** The ref a remote diff copy uses to represent the host's shared checkout HEAD. */
export const SHARED_CHECKOUT_DIFF_REF = "shared-checkout";

/** The shared checkout ref or a manager's `agent/<valid agent id>` branch. */
export function isManagerRef(ref: unknown): ref is string {
  return ref === SHARED_CHECKOUT_DIFF_REF ||
    (typeof ref === "string" && ref.length <= MAX_MANAGER_REF_CHARS && ref.startsWith("agent/") && isValidAgentId(ref.slice("agent/".length)));
}

/** The ref for the manager in the copy and the binary patch from the merge base to that tip. */
export interface ManagerDiff {
  ref: string;
  patch: Buffer;
}

/**
 * A captured diff: the merge base commit, the binary patch from it to the
 * agent's worktree, and the manager's tip patch when requested.
 */
export interface AgentDiff {
  base: string;
  patch: Buffer;
  manager: ManagerDiff | null;
}

/** The host's deadline for one whole capture: under the dialer's 60 s wait for the reply's first bytes (`IDLE_TIMEOUT_MS`). */
export const PEER_AGENT_DIFF_DEADLINE_MS = 50_000;
/** The most bytes a capture keeps of a small command's output (a commit id) and of any command's error output. */
export const PEER_AGENT_DIFF_OUTPUT_BYTES = 64 * 1024;

/** The bounds of a capture: {@link GitReadBounds} for its small commands and every error output, and `patchBytes` for each patch. */
export interface AgentDiffBounds extends GitReadBounds {
  /** The most bytes of each patch: one byte more stops that `git diff` and refuses the capture. */
  patchBytes: number;
}

const AGENT_DIFF_BOUNDS: AgentDiffBounds = {
  deadlineMs: PEER_AGENT_DIFF_DEADLINE_MS, maxBytes: PEER_AGENT_DIFF_OUTPUT_BYTES, patchBytes: MAX_AGENT_DIFF_BYTES,
};

/** What a capture takes besides its target. */
export interface AgentDiffOptions extends HostReadOptions {
  /** {@link AGENT_DIFF_BOUNDS} when unset. Tests shrink them and inject `spawn` and `deadlineTimer`. */
  bounds?: AgentDiffBounds;
}

/**
 * The options of each patch: a Git-applicable patch independent of the
 * host's display settings, and git's own patch, so a peer's request runs no
 * program the host's git config names for a diff (an external diff, a
 * textconv filter).
 */
const PATCH_OPTIONS = [
  "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "color.ui=never", "-c", "core.quotePath=true",
  "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/",
];

/** A full commit id, as `merge-base` and `rev-parse` print one (SHA-1 or SHA-256). */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const defaultSpawn: SpawnFn = (cmd, opts) => Bun.spawn(cmd, opts) as ReturnType<SpawnFn>;

/**
 * The agent a request names, as the right-pane reads resolve it (an agent
 * the `agents` reply lists, by exact id, its repo by registry name ignoring
 * case), and not a coordinator: locally neither `o` nor `O` reaches one.
 */
function findDiffAgent(agents: readonly Agent[], repo: string, id: string): Agent {
  const agent = findSharedAgent(agents, repo, id);
  if (agent.archived) throw new Error("Agent not found");
  if (isCoordinatorType(agent.meta.agentType)) throw new Error("Remote coordinators are read-only");
  return agent;
}

/**
 * Capture agent `id`'s diff in registered repo `repo` for `base` (SPEC §20.4
 * "Remote agent diffs"), with the checks and notices of the local key:
 * - `main` (`o`): its merge base with main and the patch from it to the
 *   worktree; an empty patch is {@link EMPTY_DIFF}.
 * - `manager` (`O`): the current commit of the manager from `meta.manager`
 *   (its branch or shared checkout HEAD), the local `O`'s
 *   refusals (no manager, no branch, an empty `git diff` against it), then
 *   the merge base and both patches: merge base to worktree, and merge base
 *   to the manager's tip.
 * Every git runs in its own process group under one deadline for the whole
 * capture ({@link runBoundedGitRead}), each patch kept up to `patchBytes` and
 * every other output up to `maxBytes`; `options.signal` (the requester
 * disconnected) halts it the same way, and it then throws the signal's
 * reason, which gets no reply.
 */
export async function captureAgentDiff(agents: readonly Agent[], repo: string, id: string, base: AgentDiffBase,
  options: AgentDiffOptions = {}): Promise<AgentDiff> {
  const agent = findDiffAgent(agents, repo, id);
  const bounds = options.bounds ?? AGENT_DIFF_BOUNDS;
  return runBoundedGitRead(bounds, defaultSpawn, options.signal,
    () => new Error(`Agent diff took longer than ${bounds.deadlineMs / 1000} s`),
    git => capture(git, agent, base, bounds.patchBytes));
}

async function capture(git: BoundedGit, agent: Agent, base: AgentDiffBase, patchBytes: number): Promise<AgentDiff> {
  const cwd = agentWorktreePath(agent);
  // One stat, never a listing, as the right-pane reads check a worktree.
  if (!await stat(join(cwd, ".git")).then(() => true, () => false)) throw new Error("Worktree no longer exists — agent may have been merged");
  /** A small command's run: a halted one fails the capture. */
  const runGit = async (cmd: string[]) => {
    const result = await git.runBounded(cmd);
    if (result.halted) throw new Error("The capture was stopped");
    return result;
  };
  const run = (args: string[]) => runGit(["git", "-C", cwd, ...args]);
  /** A patch: past `patchBytes` it is `tooLarge`; a failed `git diff` fails the capture with its first error line. */
  const patch = async (revs: string[], tooLarge: string): Promise<Buffer> => {
    const result = await git.runBinary(["git", "-C", cwd, ...PATCH_OPTIONS, ...revs, "--"], patchBytes);
    if (result.halted) throw new Error("The capture was stopped");
    if (result.stdoutCut) throw new Error(tooLarge);
    if (result.exitCode !== 0) throw new Error(result.stderr.split("\n")[0] || `git diff exited with code ${result.exitCode}`);
    return result.stdout;
  };

  let manager: { ref: string; tip: string } | null = null;
  if (base === "manager") {
    // The local O's checks, in its order, on the host's own record of the agent.
    const id = agent.meta.manager;
    if (!id) throw new Error(`Agent has no manager — use 'o' to diff against ${await repoMergeBase(agent.repoPath)}`);
    if (await hasSharedCheckoutManager(agent)) {
      const head = await sharedCheckoutHead(agent.repoPath, runGit);
      if ("error" in head) throw new Error(head.error);
      manager = { ref: SHARED_CHECKOUT_DIFF_REF, tip: head.ref };
    } else {
      const ref = `agent/${id}`;
      const notFound = new Error(`Manager branch ${ref} not found — manager may have been merged or retired`);
      if (!isManagerRef(ref)) throw notFound;
      const tip = await run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (tip.exitCode !== 0 || tip.cut || !COMMIT_ID.test(tip.stdout)) throw notFound;
      manager = { ref, tip: tip.stdout };
    }
    const same = await run(["diff", "--quiet", "--no-ext-diff", "--no-textconv", manager.tip, "--"]);
    if (same.exitCode === 0) throw new Error(EMPTY_DIFF);
  }
  const sharedHead = manager?.ref === SHARED_CHECKOUT_DIFF_REF ? manager.tip : null;
  const branch = await repoMergeBase(agent.repoPath);
  const mergeBase = await run(["merge-base", "HEAD", sharedHead ?? `refs/heads/${branch}`]);
  if (mergeBase.exitCode !== 0 || !COMMIT_ID.test(mergeBase.stdout)) {
    throw new Error(`Could not determine merge-base with ${sharedHead ? SHARED_CHECKOUT_HEAD_LABEL : branch}`);
  }
  const worktree = await patch([mergeBase.stdout], "Agent diff exceeds 64 MiB");
  if (!manager) {
    if (!worktree.length) throw new Error(EMPTY_DIFF);
    return { base: mergeBase.stdout, patch: worktree, manager: null };
  }
  const managerPatch = await patch([mergeBase.stdout, manager.tip], "Manager branch diff exceeds 64 MiB");
  return { base: mergeBase.stdout, patch: worktree, manager: { ref: manager.ref, patch: managerPatch } };
}

/** `git <args>` in `cwd` on this machine, with `stdin` and `env` when given: its stdout trimmed, or its first error line thrown. */
async function runGit(cwd: string, args: string[], options: { stdin?: Buffer; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: options.stdin ?? "ignore", stdout: "pipe", stderr: "pipe", ...(options.env && { env: options.env }) });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code) throw new Error(stderr.trim().split("\n")[0] || `git ${args[0]} exited with code ${code}`);
  return stdout.trim();
}

/**
 * {@link prepareDiffCopy}'s refusal when this machine's repo lacks the merge
 * base the agent's machine sent: a pull can bring it, so the remote handle
 * pulls and tries once more (SPEC §20.4 "Remote agent diffs").
 */
export class MissingDiffBaseError extends Error {
  constructor(readonly repo: string, readonly base: string, readonly machine: string) {
    super(`Fetch or pull ${repo} first: commit ${base} from ${machine} is not in your copy`);
    this.name = "MissingDiffBaseError";
  }
}

/** The identity of the copy's manager-tip commit: `commit-tree` needs one, and the user's may be unset. */
const COPY_COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: "itsybitsy", GIT_AUTHOR_EMAIL: "ib@localhost", GIT_COMMITTER_NAME: "itsybitsy", GIT_COMMITTER_EMAIL: "ib@localhost",
};

/**
 * The manager's branch in the copy at `cwd`: a commit on `base` whose tree is
 * the manager tip's tree on its machine. The patch from `base` to that tip
 * is applied in a temporary index (`read-tree`, `apply --cached`), written
 * as a tree and committed with `base` as its parent, and `ref` names it. So
 * the copy's `git diff <ref>` is the agent machine's, whatever history the
 * tip has there: only its tree crosses.
 */
async function branchManagerTip(dir: string, cwd: string, base: string, { ref, patch }: ManagerDiff, machine: string): Promise<void> {
  const index = { ...process.env, GIT_INDEX_FILE: join(dir, "manager.index") };
  await runGit(cwd, ["read-tree", base], { env: index });
  if (patch.length) await runGit(cwd, ["apply", "--cached", "--binary", "--whitespace=nowarn"], { stdin: patch, env: index });
  const tree = await runGit(cwd, ["write-tree"], { env: index });
  // Unsigned whatever commit.gpgSign says: a signing prompt would hold the copy.
  const commit = await runGit(cwd, ["commit-tree", "--no-gpg-sign", tree, "-p", base, "-m", `${ref} on ${machine}`],
    { env: { ...process.env, ...COPY_COMMIT_IDENTITY } });
  await runGit(cwd, ["branch", "-f", ref, commit]);
}

/**
 * A local copy of `repoPath` showing the captured diff (SPEC §20.4): a shared
 * clone under the protected staging root, HEAD detached at the merge base,
 * `main` set to it, for the `manager` base the manager's branch built on it
 * ({@link branchManagerTip}), then the worktree patch applied to the index
 * and the working tree. Returns the copy's directory; on any failure the
 * copy is removed. Without the merge base it throws {@link MissingDiffBaseError}.
 */
export async function prepareDiffCopy(repoPath: string, repo: string, machine: string, { base, patch, manager }: AgentDiff, root = transferStagingRoot()) {
  const dir = await mkdtemp(join(await stagingArea(root, "diffs"), "copy-"));
  const cwd = join(dir, "repo");
  try {
    await runGit(dir, ["clone", "--shared", "--no-checkout", "--", repoPath, cwd]);
    const check = await Bun.$`git cat-file -e ${base + "^{commit}"}`.cwd(cwd).quiet().nothrow();
    if (check.exitCode) throw new MissingDiffBaseError(repo, base, machine);
    await runGit(cwd, ["checkout", "--detach", base]);
    // The object can exist locally even when this machine's main is behind.
    await runGit(cwd, ["branch", "-f", "main", base]);
    if (manager) await branchManagerTip(dir, cwd, base, manager, machine);
    // Track new files too, so git diff <base> includes them in the tool. The
    // manager base's worktree patch is empty when the agent changed nothing.
    if (patch.length) await runGit(cwd, ["apply", "--index", "--binary", "--whitespace=nowarn"], { stdin: patch });
    return cwd;
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}
