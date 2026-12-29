/**
 * The per-repo merge base branch (SPEC §3.8), over a real git repo whose
 * agents work from `muse` while `main` stays behind: every command that used
 * to assume `main` acts on the branch set.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserConfigPath, setUserConfigPath } from "./config";
import { resetUserHome, setUserHome } from "./home";
import { generateInstructions, detectRole } from "./hooks/session-start";
import { diffAgent, diffCwd, mergeAgent, mergeCheckAgent, pullRepo, pushRepo, statusAgent } from "./ib-commands";
import { configuredMergeBase, listMergeBaseChoices, repoMergeBase, savedMergeBase } from "./merge-base";
import { captureAgentDiff } from "./peers/agent-diff";
import { saveRegistry, setRepoMergeBase } from "./registry";
import { agentDir, agentWorktree } from "./runtime-names";
import { setSandboxedProcessOverride } from "./sandbox-detect";
import { gitStdout, makeAgent } from "./test-utils";
import { worktreeDiff } from "./tui/agent-handle";

let root: string;
let repo: string;
let origin: string;
let worktree: string;

const git = async (cwd: string, ...args: string[]) => (await gitStdout(cwd, ...args)).toString().trim();

async function commit(cwd: string, file: string): Promise<string> {
  await Bun.write(join(cwd, file), `${file}\n`);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

const agent = () => makeAgent({ id: "worker", repoPath: repo, repoName: "app", repoRegistryName: "app" });

const IDENTITY = "[user]\n\tname = test\n\temail = test@example.org\n[commit]\n\tgpgsign = false\n";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ib-merge-base-"));
  repo = join(root, "app");
  origin = join(root, "origin.git");
  worktree = agentWorktree(repo, "worker");
  setUserHome(join(root, "home"));
  setUserConfigPath(join(root, "home", ".itsybitsy", "config.json"));
  setSandboxedProcessOverride(() => false);
  await mkdir(repo);
  await saveRegistry({ repos: [{ path: repo, name: "app", mergeBase: "muse" }] });
});

/** `main` has one commit; `muse`, checked out, one more; the agent one more on top of `muse`. */
async function setUpRepo(): Promise<void> {
  await git(repo, "init", "-qb", "main", "--template=");
  await appendFile(join(repo, ".git", "config"), IDENTITY);
  await Bun.write(join(repo, ".git", "info", "exclude"), ".itsybitsy/\n");
  await commit(repo, "base.txt");
  await git(repo, "switch", "-qc", "muse");
  await commit(repo, "muse.txt");
  await Bun.write(join(agentDir(repo, "worker"), "meta.json"), JSON.stringify({ id: "worker", state: "running" }));
  await git(repo, "worktree", "add", "-qb", "agent/worker", worktree, "muse");
  await commit(worktree, "work.txt");
}

/** A bare `origin` with both branches. */
async function addOrigin(): Promise<void> {
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "origin", "main", "muse");
}

afterEach(async () => {
  setSandboxedProcessOverride(null);
  resetUserConfigPath();
  resetUserHome();
  await rm(root, { recursive: true, force: true });
});

describe("the setting", () => {
  test("is main for a repo without one, or not registered, and a name git could misread is not used", async () => {
    expect(await repoMergeBase(repo)).toBe("muse");
    expect(await repoMergeBase(join(root, "elsewhere"))).toBe("main");
    for (const mergeBase of ["-f", "../HEAD", "a..b", "", "two words"]) expect(savedMergeBase({ mergeBase })).toBeNull();
    expect((await setRepoMergeBase(repo, null)).ok).toBe(true);
    expect(await configuredMergeBase(repo)).toBeNull();
    expect(await repoMergeBase(repo)).toBe("main");
  });

  test("is found for another spelling of the repo's path", async () => {
    await symlink(repo, join(root, "alias"));
    expect(await repoMergeBase(join(root, "alias"))).toBe("muse");
  });

  test("the choices are the repo's branches, newest first, without the agents' own", async () => {
    await git(repo, "init", "-q", "--template=");
    await appendFile(join(repo, ".git", "config"), IDENTITY);
    for (const [index, branch] of ["main", "feature/login", "muse", "agent/worker"].entries()) {
      await git(repo, "checkout", "-q", "--orphan", branch);
      await Bun.$`git commit -q --allow-empty -m ${branch}`.cwd(repo).env({ ...process.env, GIT_COMMITTER_DATE: `${2001 + index}-01-01T00:00:00Z` }).quiet();
    }
    const run = async (cmd: string[]) => ({ stdout: await git(repo, ...cmd.slice(1)), stderr: "", exitCode: 0 });
    expect(await listMergeBaseChoices(repo, run)).toEqual(["muse", "feature/login", "main"]);
    await expect(listMergeBaseChoices(repo, async () => ({ stdout: "", stderr: "fatal: no repo", exitCode: 128 }))).rejects.toThrow("fatal: no repo");
  });
});

test("merge-check, status and diff compare the agent with the branch set, and with main without one", async () => {
  await setUpRepo();
  expect((await mergeCheckAgent(agent())).stdout).toContain("Merge check passed: 1 commit(s)");
  expect((await statusAgent(agent())).stdout).toContain("Commits (1) vs muse");
  expect((await diffAgent(agent(), { stat: true })).stdout).toContain("1 file changed");

  await setRepoMergeBase(repo, null);
  expect((await mergeCheckAgent(agent())).stdout).toContain("Merge check passed: 2 commit(s)");
  expect((await statusAgent(agent())).stdout).toContain("Commits (2) vs main");
  expect((await diffAgent(agent(), { stat: true })).stdout).toContain("2 files changed");
});

test("a tag named like the branch set is not taken for it", async () => {
  await setUpRepo();
  await git(repo, "tag", "muse", "main");
  expect((await mergeCheckAgent(agent())).stdout).toContain("Merge check passed: 1 commit(s)");
  expect((await statusAgent(agent())).stdout).toContain("Commits (1) vs muse");
  const fork = await git(repo, "rev-parse", "refs/heads/muse");
  expect((await worktreeDiff(agent())).ref).toBe(fork);
  expect((await captureAgentDiff([agent()], "app", "worker", "main")).base).toBe(fork);
});

test("a branch set that is gone fails by name instead of falling back to main", async () => {
  await setUpRepo();
  await setRepoMergeBase(repo, "gone");
  expect(await mergeCheckAgent(agent())).toMatchObject({ ok: false, stderr: "Merge base branch 'gone' not found" });
  const status = await statusAgent(agent());
  expect(status.ok).toBe(false);
  expect(status.stderr).toStartWith("Failed to find merge-base between gone and agent/worker: ");
  expect(await pushRepo(repo)).toMatchObject({ ok: false, stderr: `No 'gone' branch in ${repo}` });
  expect(await pullRepo(repo)).toMatchObject({ ok: false, stderr: `No 'gone' branch in ${repo}` });
  await git(repo, "switch", "-q", "--detach");
  expect(await mergeAgent(agent(), repo, { keep: true })).toMatchObject({
    ok: false, stderr: "Could not determine target branch (detached HEAD with no gone)",
  });
});

/** Someone else's commit on origin's `branch`. */
async function pushFromOther(branch: string, file: string): Promise<string> {
  const other = join(root, `other-${branch}`);
  await git(root, "clone", "-q", "-b", branch, origin, other);
  await appendFile(join(other, ".git", "config"), IDENTITY);
  const head = await commit(other, file);
  await git(other, "push", "-q", "origin", branch);
  return head;
}

test("a merge into the branch set pulls it first and pushes it after, and leaves main alone", async () => {
  await setUpRepo();
  await addOrigin();
  await Bun.write(join(root, "home", ".itsybitsy", "config.json"), JSON.stringify({ merge: { pushAfterMerge: true } }));
  const main = await git(repo, "rev-parse", "main");
  const remote = await pushFromOther("muse", "remote.txt");

  const result = await mergeAgent(agent(), repo, { keep: true });

  expect(result).toMatchObject({ ok: true });
  expect(result.stdout).toContain("into muse at");
  expect(result.stdout).toContain("✓ origin: pulled muse");
  expect(result.stdout).toContain("✓ origin: pushed muse");
  expect(await git(repo, "rev-parse", "agent/worker^")).toBe(remote);
  expect(await git(origin, "rev-parse", "muse")).toBe(await git(repo, "rev-parse", "muse"));
  expect(await git(repo, "rev-parse", "main")).toBe(main);
  expect(await git(origin, "rev-parse", "main")).toBe(main);
});

test("in a fork, a merge pulls and pushes only the remote the branch tracks", async () => {
  await setUpRepo();
  await addOrigin();
  // The project the fork was made from has no muse, so pulling it there fails.
  const upstream = join(root, "upstream.git");
  await git(root, "init", "-q", "--bare", "-b", "main", upstream);
  await git(repo, "remote", "add", "upstream", upstream);
  await git(repo, "push", "-q", "upstream", "main");
  await git(repo, "branch", "-q", "--set-upstream-to=origin/muse", "muse");
  await Bun.write(join(root, "home", ".itsybitsy", "config.json"), JSON.stringify({ merge: { pushAfterMerge: true } }));

  const result = await mergeAgent(agent(), repo, { keep: true });

  expect(result).toMatchObject({ ok: true });
  expect(result.pushFailure).toBeUndefined();
  expect(result.stdout).toContain("✓ origin: pulled muse");
  expect(result.stdout).toContain("✓ origin: pushed muse");
  expect(result.stdout).not.toContain("upstream:");
  expect(await git(upstream, "branch", "--format=%(refname:short)")).toBe("main");
});

test("with muse set, a checkout on main still merges into main, without pulling or pushing it", async () => {
  await setUpRepo();
  await addOrigin();
  await Bun.write(join(root, "home", ".itsybitsy", "config.json"), JSON.stringify({ merge: { pushAfterMerge: true } }));
  await git(repo, "switch", "-q", "main");
  const before = await git(origin, "rev-parse", "main");
  const result = await mergeAgent(agent(), repo, { keep: true });
  expect(result.stdout).toMatch(/^Merged agent worker into main at [0-9a-f]{40} \(2 commit\(s\), agent kept running\)$/);
  expect(await git(origin, "rev-parse", "main")).toBe(before);
});

test("a merge from a detached HEAD targets the branch set", async () => {
  await setUpRepo();
  await git(repo, "switch", "-q", "--detach");
  // ib watch merges from its own directory, another repo's.
  expect(process.cwd()).not.toStartWith(root);
  const result = await mergeAgent(agent(), repo, { keep: true });
  expect(result.stdout).toMatch(/^Merged agent worker into muse at /);
});

test("ib push and ib pull act on the branch set", async () => {
  await setUpRepo();
  await addOrigin();
  const local = await commit(repo, "local.txt");
  expect((await pushRepo(repo)).stdout).toContain("✓ origin: pushed muse");
  expect(await git(origin, "rev-parse", "muse")).toBe(local);
  const remote = await pushFromOther("muse", "remote.txt");
  expect((await pullRepo(repo)).stdout).toContain("✓ origin: pulled muse");
  expect(await git(repo, "rev-parse", "muse")).toBe(remote);
});

test("ib diff outside an agent, the o key and a paired machine's o diff from the fork of the branch set", async () => {
  await setUpRepo();
  const fork = await git(repo, "rev-parse", "muse");
  expect(await worktreeDiff(agent())).toEqual({ cwd: worktree, ref: fork, label: "merge-base with muse" });
  expect((await captureAgentDiff([agent()], "app", "worker", "main")).base).toBe(fork);

  await git(repo, "switch", "-qc", "topic");
  await commit(repo, "topic.txt");
  const linked = join(root, "linked");
  await git(repo, "worktree", "add", "-q", "--detach", linked, "topic");
  const diffIn = async (dir: string) => {
    const cwd = spyOn(process, "cwd").mockReturnValue(dir);
    try {
      return (await diffCwd({ stat: true })).stdout;
    } finally {
      cwd.mockRestore();
    }
  };
  expect(await diffIn(repo)).toContain("1 file changed");
  expect(await diffIn(linked)).toContain("1 file changed");
  // A linked worktree can be the registered checkout itself.
  await saveRegistry({ repos: [{ path: linked, name: "linked", mergeBase: "muse" }] });
  expect(await diffIn(linked)).toContain("1 file changed");
});

test("an agent's instructions name the branch set as its parent, and its manager's branch when it has one", async () => {
  expect(await generateInstructions(detectRole(worktree, { id: "worker" }))).toContain("forked from `muse`");
  expect(await generateInstructions(detectRole(worktree, { id: "worker", manager: "boss" }))).toContain("forked from `agent/boss`");
  await setRepoMergeBase(repo, null);
  expect(await generateInstructions(detectRole(worktree, { id: "worker" }))).toContain("forked from `main`");
});
