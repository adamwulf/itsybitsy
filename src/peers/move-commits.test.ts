import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { newestSharedCommit, sampleBaseHistory, type RunCommand } from "./move-commits";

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
async function repoWithCommits(dir: string, count: number) {
  const repo = join(dir, "source");
  await run(["git", "init", "-q", "-b", "main", repo]);
  const commits: string[] = [];
  for (let n = 0; n < count; n++) {
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", `commit ${n}`);
    commits.push(await git(repo, "rev-parse", "HEAD"));
  }
  return { repo, commits };
}

describe("the commits a move carries", () => {
  test("the sample walks the merge base's first-parent line at distances 1, 2, 4, …", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-commits-")));
    try {
      const { repo, commits } = await repoWithCommits(dir, 10);
      const newestFirst = [...commits].reverse();
      expect(await sampleBaseHistory(run, repo, newestFirst[0]!)).toEqual([newestFirst[1]!, newestFirst[2]!, newestFirst[4]!, newestFirst[8]!]);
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
      // Distances 1, 2, 4, 8 behind commit 9 are commits 8, 7, 5 and 1: the newest it has is 5.
      expect(await newestSharedCommit(run, behind, base, history)).toBe(commits[5]!);
      // A clone with the base starts from the base.
      expect(await newestSharedCommit(run, repo, base, history)).toBe(base);
      // An unrelated repository shares nothing.
      const other = await repoWithCommits(join(dir, "other"), 1);
      expect(await newestSharedCommit(run, other.repo, base, history)).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
