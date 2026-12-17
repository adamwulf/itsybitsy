import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, realpath, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  createAgentBundle, importAgentBundle, incomingCommitsRef, isPartialClone, newestSharedCommit, sampleBaseHistory, type RunCommand,
} from "./move-commits";
import { moveGitEnv } from "./move-check";

const run: RunCommand = async cmd => {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repo with `count` commits on main; returns its path and the commits, oldest first. */
async function repoWithCommits(dir: string, count: number, label = "commit") {
  const repo = join(dir, "source");
  await run(["git", "init", "-q", "-b", "main", repo]);
  const commits: string[] = [];
  for (let n = 0; n < count; n++) {
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", `${label} ${n}`);
    commits.push(await git(repo, "rev-parse", "HEAD"));
  }
  return { repo, commits };
}

// Each test runs dozens of git commands: on a loaded machine that takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

describe("the commits a move carries", () => {
  test("the sample walks the merge base's first-parent line at distances 1, 2, 4, …", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-commits-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 10);
      const newestFirst = [...commits].reverse();
      // A line that ends inside the reach adds its root, which a young repo may share and nothing else.
      expect(await sampleBaseHistory(run, repo, newestFirst[0]!))
        .toEqual([newestFirst[1]!, newestFirst[2]!, newestFirst[4]!, newestFirst[8]!, newestFirst[9]!]);
      expect(await sampleBaseHistory(run, repo, commits[3]!)).toEqual([commits[2]!, commits[1]!, commits[0]!]);
      expect(await sampleBaseHistory(run, repo, commits[4]!)).toEqual([commits[3]!, commits[2]!, commits[0]!]);
      // The root has no history behind it.
      expect(await sampleBaseHistory(run, repo, commits[0]!)).toEqual([]);
      expect(await sampleBaseHistory(run, repo, "f".repeat(40))).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a machine behind the merge base finds the newest sampled commit it has", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-commits-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 10);
      // The receiving clone stops at commit 6; the source's main went on to 9.
      const behind = join(dir, "behind");
      await run(["git", "clone", "-q", "--no-local", repo, behind]);
      await git(behind, "reset", "-q", "--hard", commits[6]!);
      // Forget the source's newer commits: its remote-tracking ref would keep them.
      await git(behind, "remote", "remove", "origin");
      await git(behind, "reflog", "expire", "--expire=now", "--all");
      await git(behind, "gc", "-q", "--prune=now");
      const base = commits[9]!;
      const history = await sampleBaseHistory(run, repo, base);
      // Distances 1, 2, 4, 8 behind commit 9 are commits 8, 7, 5 and 1 (then the root): the newest it has is 5.
      expect(await newestSharedCommit(run, behind, base, history)).toBe(commits[5]!);
      // A clone with the base starts from the base.
      expect(await newestSharedCommit(run, repo, base, history)).toBe(base);
      // An unrelated repository shares nothing.
      const other = await repoWithCommits(join(dir, "other"), 1, "unrelated");
      expect(await newestSharedCommit(run, other.repo, base, history)).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a bundle carries the agent's branch and the main commits the other machine lacks, into a hidden ref", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 6);
      const commit = (cwd: string, message: string) =>
        git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", message);
      // The receiving machine has main up to commit 4; the source then committed 5 to main, unpushed.
      const behind = join(dir, "behind");
      await run(["git", "clone", "-q", "--no-local", repo, behind]);
      await git(behind, "reset", "-q", "--hard", commits[4]!);
      await git(behind, "remote", "remove", "origin");
      await git(behind, "reflog", "expire", "--expire=now", "--all");
      await git(behind, "gc", "-q", "--prune=now");
      // The agent branched from commit 5 and made two commits of its own.
      await git(repo, "branch", "agent/worker-1", commits[5]!);
      await git(repo, "checkout", "-q", "agent/worker-1");
      await commit(repo, "agent 1");
      await commit(repo, "agent 2");
      const head = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "-q", "main");

      const base = commits[5]!;
      const shared = await newestSharedCommit(run, behind, base, await sampleBaseHistory(run, repo, base));
      expect(shared).toBe(commits[4]!);
      const file = join(dir, "worker-1.bundle");
      expect(await createAgentBundle(run, repo, "worker-1", shared!, file)).toEqual({ head, empty: false });
      expect(await importAgentBundle(run, behind, "worker-1", file)).toBe(head);
      expect(await git(behind, "rev-parse", incomingCommitsRef("worker-1"))).toBe(head);
      // The merge base came with it, and no branch was made.
      expect((await run(["git", "-C", behind, "cat-file", "-e", `${base}^{commit}`])).exitCode).toBe(0);
      expect(await git(behind, "branch", "--list", "agent/*")).toBe("");
      // A second carry replaces the hidden ref.
      await git(repo, "checkout", "-q", "agent/worker-1");
      await commit(repo, "agent 3");
      const next = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "-q", "main");
      const again = join(dir, "again.bundle");
      await createAgentBundle(run, repo, "worker-1", shared!, again);
      expect(await importAgentBundle(run, behind, "worker-1", again)).toBe(next);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a carry changes only the hidden ref, and only once every check passed", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 4);
      const commit = (cwd: string, message: string) =>
        git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", message);
      const clone = join(dir, "clone");
      await run(["git", "clone", "-q", "--no-local", repo, clone]);
      await git(repo, "checkout", "-q", "-b", "agent/worker-1", commits[3]!);
      await commit(repo, "agent 1");
      const head = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "-q", "-b", "side", commits[1]!);
      await commit(repo, "side");
      const side = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "-q", "main");
      // The clone has the side commit too: a shared commit it holds, off the agent's history.
      await git(clone, "fetch", "-q", "origin", "side");
      const refs = async () => (await git(clone, "for-each-ref", "--format=%(refname) %(objectname)")).split("\n").sort();
      const config = () => git(clone, "config", "--local", "--list");
      const [refsBefore, configBefore] = [await refs(), await config()];

      const file = join(dir, "worker-1.bundle");
      expect(await createAgentBundle(run, repo, "worker-1", commits[3]!, file)).toEqual({ head, empty: false });
      // Another head than the one announced: refused before any ref changes.
      await expect(importAgentBundle(run, clone, "worker-1", file, { expectedHead: commits[3]! })).rejects.toThrow("The commits of worker-1 did not arrive whole");
      // A pairing gone before anything is stored: refused, nothing stored or changed.
      await expect(importAgentBundle(run, clone, "worker-1", file, {
        allowed: async () => { throw new Error("Machine is no longer paired"); },
      })).rejects.toThrow("Machine is no longer paired");
      expect((await run(["git", "-C", clone, "cat-file", "-e", head])).exitCode).not.toBe(0);
      // Gone right before the update: the objects are stored, the ref is not changed.
      let asked = 0;
      await expect(importAgentBundle(run, clone, "worker-1", file, {
        allowed: async () => { if (++asked === 2) throw new Error("Machine is no longer paired"); },
      })).rejects.toThrow("Machine is no longer paired");
      expect(await refs()).toEqual(refsBefore);
      // The ref update runs no hook.
      const hooks = join(clone, ".git", "hooks");
      const marker = join(dir, "hook-ran");
      await Bun.write(join(hooks, "reference-transaction"), `#!/bin/sh\ntouch '${marker}'\n`);
      await run(["chmod", "+x", join(hooks, "reference-transaction")]);
      expect(await importAgentBundle(run, clone, "worker-1", file, { expectedHead: head })).toBe(head);
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await refs()).toEqual([...refsBefore, `${incomingCommitsRef("worker-1")} ${head}`].sort());
      expect(await config()).toBe(configBefore);
      // A start that is not in the agent's history is refused before anything is bundled, as is a tag naming a commit that is.
      await expect(createAgentBundle(run, repo, "worker-1", side, join(dir, "side.bundle")))
        .rejects.toThrow(`Commit ${side.slice(0, 10)} is not in the history of agent/worker-1`);
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "tag", "-a", "-m", "release", "v1", commits[3]!);
      const tag = await git(repo, "rev-parse", "v1");
      await expect(createAgentBundle(run, repo, "worker-1", tag, join(dir, "tag.bundle")))
        .rejects.toThrow(`Commit ${tag.slice(0, 10)} is not in the history of agent/worker-1`);
      // A pull asked to start after `side` refuses a bundle whose head does not follow from it.
      await expect(importAgentBundle(run, clone, "worker-1", file, { shared: side }))
        .rejects.toThrow(`The commits of worker-1 do not follow from ${side.slice(0, 10)}`);
      // A header whose end this ib does not see is refused before git reads it.
      const long = join(dir, "long.bundle");
      await Bun.write(long, `# v2 git bundle\n${`-${"0".repeat(40)} padding\n`.repeat(2000)}`);
      await expect(importAgentBundle(run, clone, "worker-1", long)).rejects.toThrow("The bundle of worker-1 has no header this ib reads");
      // A bundle that says it leaves objects out is refused before git reads it.
      const filtered = join(dir, "filtered.bundle");
      await Bun.write(filtered, `# v3 git bundle\n@object-format=sha1\n@filter=blob:none\n${head} ${"refs/heads/agent/worker-1"}\n\nPACK`);
      await expect(importAgentBundle(run, clone, "worker-1", filtered)).rejects.toThrow("The bundle of worker-1 leaves objects out");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a blobless clone takes a bundle of a file whose older version it never downloaded, from a repacked source", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo } = await repoWithCommits(dir, 1);
      const commit = (cwd: string, message: string) =>
        git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
      const text = (seed: string) => Array.from({ length: 400 }, (_, n) => `${seed} line ${n}: ${"x".repeat(n % 50)}`).join("\n");
      // Version 1, then an unrelated version 2 on main; the agent brings back a shorter version 1.
      await Bun.write(join(repo, "file.txt"), text("first"));
      await git(repo, "add", "file.txt");
      await commit(repo, "v1");
      const v1 = await git(repo, "rev-parse", "HEAD:file.txt");
      await Bun.write(join(repo, "file.txt"), text("second"));
      await git(repo, "add", "file.txt");
      await commit(repo, "v2");
      const shared = await git(repo, "rev-parse", "HEAD");
      await git(repo, "config", "uploadpack.allowFilter", "true");
      // Blobless, and not checked out: it has the commits and trees, and neither version of the file.
      const clone = join(dir, "blobless");
      await git(dir, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${repo}`, clone);
      await git(repo, "checkout", "-q", "-b", "agent/worker-1");
      await Bun.write(join(repo, "file.txt"), text("first").split("\n").slice(0, 350).join("\n"));
      await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-a", "-m", "agent");
      const head = await git(repo, "rev-parse", "HEAD");
      const v3 = await git(repo, "rev-parse", "HEAD:file.txt");
      await git(repo, "checkout", "-q", "main");
      // Repacked with bitmaps: the agent's version is stored as a delta against version 1, which the clone lacks.
      await git(repo, "repack", "-q", "-adb");
      const stored = (await git(repo, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(deltabase)")).split("\n");
      expect(stored).toContain(`${v3} ${v1}`);
      const file = join(dir, "worker-1.bundle");
      expect(await createAgentBundle(run, repo, "worker-1", shared, file)).toEqual({ head, empty: false });
      // With no fetching (no transport, no lazy fetch), the bundle alone must do.
      const isolated: RunCommand = async cmd => {
        const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: {
          ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.allow", GIT_CONFIG_VALUE_0: "never",
        } });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { stdout, stderr, exitCode };
      };
      expect(await importAgentBundle(isolated, clone, "worker-1", file)).toBe(head);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a partial clone missing objects a carry needs says so, on either side", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo: origin, commits } = await repoWithCommits(dir, 1);
      const commit = (cwd: string, message: string) =>
        git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
      // A directory the agent keeps, which main then removes; the agent branches before the removal.
      await Bun.write(join(origin, "dir", "kept.txt"), "kept");
      await git(origin, "add", "dir");
      await commit(origin, "add dir");
      const fork = await git(origin, "rev-parse", "HEAD");
      await git(origin, "rm", "-q", "-r", "dir");
      await commit(origin, "remove dir");
      await git(origin, "branch", "agent/worker-1", fork);
      await git(origin, "checkout", "-q", "agent/worker-1");
      await git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "agent");
      await git(origin, "checkout", "-q", "main");
      await git(origin, "config", "uploadpack.allowFilter", "true");
      // The receiving side: a partial clone whose connectivity check finds an object of its own history missing.
      const receiver = join(dir, "receiver");
      await git(dir, "clone", "-q", "--no-local", origin, receiver);
      const file = join(dir, "worker-1.bundle");
      await createAgentBundle(run, origin, "worker-1", fork, file);
      const partial: RunCommand = async (cmd, signal) => {
        if (cmd.includes("--get-regexp")) return { stdout: "remote.origin.promisor true\n", stderr: "", exitCode: 0 };
        if (cmd.includes("extensions.partialClone")) return { stdout: "", stderr: "", exitCode: 1 };
        if (cmd.includes("rev-list") && cmd.includes("--quiet")) return { stdout: "", stderr: "fatal: bad tree object", exitCode: 128 };
        return run(cmd, signal);
      };
      await expect(importAgentBundle(partial, receiver, "worker-1", file))
        .rejects.toThrow("This repo is a partial clone that lacks objects the commits of worker-1 need: fetch them here (check out or diff those commits), then carry again");
      // Not a partial clone: the same failure is the bundle's.
      const whole: RunCommand = async (cmd, signal) =>
        cmd.includes("rev-list") && cmd.includes("--quiet") ? { stdout: "", stderr: "fatal: bad tree object", exitCode: 128 } : run(cmd, signal);
      await expect(importAgentBundle(whole, receiver, "worker-1", file)).rejects.toThrow("The commits of worker-1 did not arrive whole");
      // The sending side: blobless, asked to send main commits whose blobs it never downloaded.
      const blobless = join(dir, "blobless");
      await git(dir, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, blobless);
      await git(blobless, "branch", "agent/worker-1", `origin/agent/worker-1`);
      await expect(createAgentBundle(run, blobless, "worker-1", commits[0]!, join(dir, "sent.bundle")))
        .rejects.toThrow("This repo is a partial clone that lacks objects the commits of worker-1 need: fetch them here (check out or diff those commits), then carry again");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a partial clone is known by any boolean git reads as true, and only a missing object is blamed on it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 2);
      expect(await isPartialClone(run, repo)).toBe(false);
      await git(repo, "config", "remote.origin.promisor", "yes");
      expect(await isPartialClone(run, repo)).toBe(true);
      // A bundle that fails for another reason (a full volume) keeps the generic failure.
      await git(repo, "branch", "agent/worker-1", commits[1]!);
      const full: RunCommand = async (cmd, signal) => cmd.includes("bundle") && cmd.includes("create")
        ? { stdout: "", stderr: "fatal: write error: No space left on device", exitCode: 128 } : run(cmd, signal);
      await expect(createAgentBundle(full, repo, "worker-1", commits[0]!, join(dir, "w.bundle"))).rejects.toThrow("Could not bundle the commits of worker-1");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("the move's git can use no transport, whatever the repo's own protocol settings allow", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo } = await repoWithCommits(dir, 1);
      const proc = Bun.spawn(["git", "-c", "protocol.file.allow=always", "-C", repo, "ls-remote", `file://${repo}`],
        { stdout: "pipe", stderr: "pipe", env: moveGitEnv() });
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("transport 'file' not allowed");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("nothing to carry when the branch adds no commit; a bundle for another agent, or missing its start, is refused", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 3);
      await git(repo, "branch", "agent/idle", commits[1]!);
      expect(await createAgentBundle(run, repo, "idle", commits[2]!, join(dir, "idle.bundle"))).toEqual({ head: commits[1]!, empty: true });
      await expect(createAgentBundle(run, repo, "nobody", commits[2]!, join(dir, "none.bundle"))).rejects.toThrow("Branch agent/nobody was not found");

      await git(repo, "branch", "agent/worker-2", commits[2]!);
      const file = join(dir, "worker-2.bundle");
      await createAgentBundle(run, repo, "worker-2", commits[1]!, file);
      const target = await repoWithCommits(join(dir, "target"), 1);
      // The target has none of the source's history: the bundle's start is missing.
      await expect(importAgentBundle(run, target.repo, "worker-2", file)).rejects.toThrow("This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed");
      // The right history, but asked for as another agent's branch.
      const clone = join(dir, "clone");
      await run(["git", "clone", "-q", "--no-local", repo, clone]);
      await expect(importAgentBundle(run, clone, "worker-3", file)).rejects.toThrow("The bundle does not hold exactly the branch of worker-3");
      expect(await importAgentBundle(run, clone, "worker-2", file)).toBe(commits[2]!);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
