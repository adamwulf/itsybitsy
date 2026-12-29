import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, open, readdir, rm, truncate } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { sealDir } from "./agent-seal";
import { isPidAliveCtx, readBrokerTargetAgents } from "./agents";
import { brokerGitInspection } from "./broker-git-read";
import { flock, LOCK_EX, LOCK_NB } from "./file-lock";
import { resetUserHome, setUserHome } from "./home";
import { diffStatusSpawnCtx } from "./ib-commands";
import { setRepoMergeBase } from "./registry";
import { agentDir, agentWorktree } from "./runtime-names";
import { createCliFixture, withFixtureWatchdog, type CliFixture } from "./test-cli-runner";
import { makeGitIdentity } from "./test-git-identity";
import type { SpawnFn } from "./types";

describe("watchdog Git inspection", () => {
  let cli: CliFixture;
  const deps = { verifySeal: async () => ({ ok: true as const }) };

  beforeEach(async () => {
    cli = await createCliFixture();
    setUserHome(cli.home);
    diffStatusSpawnCtx.set(Bun.spawn as SpawnFn);
  });
  afterEach(async () => {
    diffStatusSpawnCtx.reset();
    resetUserHome();
    await cli.cleanup();
  });

  async function expectScratchRemoved() {
    const scratch = join(sealDir(), "git-inspection");
    const deadline = performance.now() + 2_000;
    while (existsSync(scratch) && performance.now() < deadline) await Bun.sleep(20);
    expect(existsSync(scratch)).toBe(false);
  }

  async function makeCheckout(linkedParent = false) {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const common = await cli.addRepo("other");
    const repo = linkedParent ? join(cli.root, "linked") : common;
    const id = "target";
    const directory = agentDir(repo, id);
    const worktree = agentWorktree(repo, id);
    const { env } = await makeGitIdentity(cli.root);
    // Not Bun.spawnSync: under heavy CPU load, Bun 1.3.14 sometimes returns
    // exit code 0 with empty stdout from it.
    const git = async (cwd: string, ...args: string[]) => {
      const process = Bun.spawn(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr);
      return stdout;
    };
    await git(common, "init", "--initial-branch=main", "--template=");
    await Bun.write(join(common, "file.txt"), "original line\n");
    await git(common, "add", "file.txt");
    await git(common, "commit", "-m", "initial commit");
    if (linkedParent) {
      await git(common, "worktree", "add", "-b", "linked", repo);
      await cli.writeRegistry({ repos: [{ path: own, name: "own" }, { path: common, name: "common" }, { path: repo, name: "other" }] });
    }
    await mkdir(directory, { recursive: true });
    await git(repo, "worktree", "add", "-b", `agent/${id}`, worktree);
    await Bun.write(join(directory, "meta.json"), JSON.stringify({ id, nickname: "alias", worktree: true, claude_pid: "" }));
    await Bun.write(join(worktree, "file.txt"), "changed line\n");
    await git(worktree, "add", "file.txt");
    await git(worktree, "commit", "-m", "agent change");
    return { caller, common, directory, repo, id, worktree, git };
  }

  test("status and diff read the target from the watchdog without executing repo helpers", async () => {
    const { caller, repo, worktree, git } = await makeCheckout();
    await Bun.write(join(worktree, "dirty.txt"), "uncommitted\n");
    await Bun.write(join(worktree, "ignored.txt"), "ignored by this repository\n");
    await Bun.write(join(repo, ".git", "info", "exclude"), "ignored.txt\n");
    const marker = join(cli.root, "helper-ran");
    const helper = join(cli.root, "helper.sh");
    await Bun.write(helper, `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(helper, 0o700);
    await git(repo, "config", "core.fsmonitor", helper);
    await git(repo, "config", "diff.external", helper);
    await git(repo, "tag", "agent/target", "refs/heads/main");
    await git(repo, "tag", "main", "refs/heads/agent/target");
    await withFixtureWatchdog(caller, deps, async () => {
      const run = (...args: string[]) => cli.run(args, { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
      const diff = await run("diff", "@other/alias");
      expect(diff).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(diff.stdout).toContain("+changed line");
      const stat = await run("diff", "@other/alias", "--stat");
      expect(stat).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(stat.stdout).toContain("1 file changed");
      const status = await run("status", "@other/alias");
      expect(status).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(status.stdout).toContain("agent change");
      expect(status.stdout).toContain("?? dirty.txt");
      expect(status.stdout).not.toContain("ignored.txt");
    });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await readdir(sealDir())).toEqual(["git-inspection.lock"]);
  });

  test.each([false, true])("reviews a coordinator's worker from a non-main checkout (linked: %s)", async linked => {
    const { caller, directory, repo, worktree, git } = await makeCheckout(linked);
    if (!linked) await git(repo, "switch", "-c", "topic/shared");
    const branch = (await git(repo, "branch", "--show-current")).trim();
    await Bun.write(join(repo, "shared.txt"), "shared work\n");
    await git(repo, "add", "shared.txt");
    await git(repo, "commit", "-m", "shared commit");
    await git(worktree, "rebase", branch);
    await Bun.write(join(agentDir(repo, "repo-coord"), "meta.json"),
      JSON.stringify({ id: "repo-coord", worktree: false, claude_pid: "", agentType: "repo-coordinator" }));
    const meta = Bun.file(join(directory, "meta.json"));
    await Bun.write(meta, JSON.stringify({ ...await meta.json(), manager: "repo-coord" }));

    await withFixtureWatchdog(caller, deps, async () => {
      const run = (command: string) => cli.run([command, "@other/alias"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
      const diff = await run("diff");
      expect(diff).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(diff.stdout).toContain("+changed line");
      expect(diff.stdout).not.toContain("shared.txt");
      const status = await run("status");
      expect(status).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(status.stdout).toContain("Commits (1) vs shared checkout HEAD");
      const check = await run("merge-check");
      expect(check).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(check.stdout).toContain("Merge check passed: 1 commit(s)");
    });
  });

  test("compares with the repo's merge base branch, which the scratch refs include", async () => {
    const { caller, repo, worktree, git } = await makeCheckout();
    await git(repo, "switch", "-c", "muse");
    await Bun.write(join(repo, "muse.txt"), "muse work\n");
    await git(repo, "add", "muse.txt");
    await git(repo, "commit", "-m", "muse commit");
    await git(worktree, "rebase", "muse");
    expect((await setRepoMergeBase(repo, "muse")).ok).toBe(true);

    await withFixtureWatchdog(caller, deps, async () => {
      const run = (command: string) => cli.run([command, "@other/alias"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
      const diff = await run("diff");
      expect(diff).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(diff.stdout).not.toContain("muse.txt");
      const status = await run("status");
      expect(status).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(status.stdout).toContain("Commits (1) vs muse");
      const check = await run("merge-check");
      expect(check).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(check.stdout).toContain("Merge check passed: 1 commit(s)");
    });
  });

  test("a forged Git pointer cannot select another checkout", async () => {
    const { caller, worktree } = await makeCheckout();
    await Bun.write(join(worktree, ".git"), `gitdir: ${join(caller.repoPath, ".git", "worktrees", caller.id)}\n`);
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["status", "@other/alias"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
    expect(result.stderr).toContain("no verified Git worktree pointer");
  });

  test("the watchdog refuses a patch over its output limit", async () => {
    const { caller, worktree, git } = await makeCheckout();
    await Bun.write(join(worktree, "large.txt"), "a line of text\n".repeat(300_000));
    await git(worktree, "add", "large.txt");
    await git(worktree, "commit", "-m", "large patch");
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["diff", "@other/alias"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
    expect(result.stderr).toContain("Git inspection output exceeds its read limit");
  });

  test("cancelling a direct diff stops its child process", async () => {
    const { repo } = await makeCheckout();
    const { agents } = await readBrokerTargetAgents([{ path: repo, name: "other" }]);
    const started = Promise.withResolvers<ReturnType<SpawnFn>>();
    diffStatusSpawnCtx.set((cmd, opts) => {
      if (!cmd.includes("diff")) return (Bun.spawn as SpawnFn)(cmd, opts);
      const child = (Bun.spawn as SpawnFn)(["/bin/sleep", "60"], opts);
      started.resolve(child);
      return child;
    });
    const controller = new AbortController();
    const inspection = brokerGitInspection(agents[0]!, { op: "diff", stat: false }, controller.signal);
    const child = await started.promise;
    try {
      controller.abort(new Error("fixture diff cancelled"));
      expect((await inspection).stderr).toContain("fixture diff cancelled");
      expect(await child.exited).not.toBe(0);
    } finally { child.kill?.("SIGKILL"); }
  });

  test("watchdog Git selection ignores executables in the agent checkout", async () => {
    const { caller, worktree } = await makeCheckout();
    const marker = join(cli.root, "worktree-git-ran");
    const fake = join(worktree, "git");
    await Bun.write(fake, `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(fake, 0o700);
    const path = process.env.PATH;
    process.env.PATH = `.:${worktree}:${path ?? "/usr/bin:/bin"}`;
    try {
      const result = await withFixtureWatchdog(caller, deps, () => cli.run(["diff", "@other/alias"], {
        cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
      }));
      expect(result).toMatchObject({ exitCode: 0, violations: [] });
      expect(result.stdout).toContain("+changed line");
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
  });

  test("merge-check uses the lifecycle marker and confines its scratch trees to the private repo", async () => {
    const { caller, directory, repo, git } = await makeCheckout();
    const transient = join(directory, "meta.transient.json");
    await Bun.write(transient, JSON.stringify({
      tmux_compacting: false, tmux_rate_limited: false, has_background_tasks: false, updated_at_ms: Date.now(), watchdog_pid: process.pid,
      operation: { kind: "merging", pid: process.pid, started_at_ms: Date.now() },
    }));
    const run = () => cli.run(["merge-check", "@other/alias"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
    // Only the marker's pid is stubbed. The broker loop also checks the pid in
    // a temp file's name, such as the CLI's while it writes its request.
    const probes: number[] = [];
    const realProbe = isPidAliveCtx.fn;
    isPidAliveCtx.set(pid => {
      if (pid !== process.pid) return realProbe(pid);
      probes.push(pid);
      return false;
    });
    await withFixtureWatchdog(caller, deps, async () => {
      const busy = await run();
      expect(busy).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(busy.stderr).toContain("operation marker the watchdog cannot verify");
      expect(busy.stderr).not.toContain(String(process.pid));
      expect(probes).toEqual([]);
      await rm(transient);
      const clean = await run();
      expect(clean).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(clean.stdout).toContain("1 commit(s), no conflicts, no uncommitted changes");

      await Bun.write(join(repo, "file.txt"), "conflicting main line\n");
      await git(repo, "add", "file.txt");
      await git(repo, "commit", "-m", "competing main change");
      const objectRoot = join(repo, ".git", "objects");
      const before = (await readdir(objectRoot, { recursive: true })).sort();
      const conflict = await run();
      expect(conflict).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(conflict.stderr).toContain("Rebase conflict detected");
      expect(conflict.stderr).toContain("file.txt");
      expect((await readdir(objectRoot, { recursive: true })).sort()).toEqual(before);
    }).finally(() => isPidAliveCtx.reset());
    expect((await Bun.file(transient).json()).operation).toBeNull();
    expect(await readdir(sealDir())).toEqual(["git-inspection.lock"]);
  }, 15_000);

  test("merge-check refuses unsafe configuration instead of executing its driver", async () => {
    const { caller, repo, git } = await makeCheckout();
    const marker = join(cli.root, "driver-ran");
    await git(repo, "config", "merge.fixture.driver", `touch ${marker}`);
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["merge-check", "@other/alias"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
    expect(result.stderr).toContain("Git configuration 'merge.fixture.driver' cannot be reproduced safely");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("merge preflight bounds the tree entries before starting a scratch replay", async () => {
    const { repo, git } = await makeCheckout();
    await Bun.write(join(repo, "file.txt"), "new main line\n");
    await git(repo, "add", "file.txt");
    await git(repo, "commit", "-m", "diverge");
    const { agents } = await readBrokerTargetAgents([{ path: repo, name: "other" }]);
    const treeEntries = [2048, 2048, 1];
    let startedMerge = false;
    diffStatusSpawnCtx.set((cmd, options) => {
      if (cmd.includes("ls-tree")) {
        const entries = treeEntries.shift();
        if (entries === undefined) throw new Error("Unexpected extra merge preflight tree");
        return { stdout: new Response("entry\0".repeat(entries)).body, stderr: null, exited: Promise.resolve(0) };
      }
      if (cmd.includes("merge-tree")) startedMerge = true;
      return (Bun.spawn as SpawnFn)(cmd, options);
    });
    // This limit is enforced in the watchdog. Exercise that inspection directly
    // so the test runner never has a CLI driver or watchdog loop to interrupt.
    const result = await brokerGitInspection(agents[0]!, { op: "merge-check" });
    // The broker can return a deadline response while scratch cleanup is pending.
    await expectScratchRemoved();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("exceeds 4096 input tree entries per replay");
    expect(treeEntries).toEqual([]);
    expect(startedMerge).toBe(false);
  }, 25_000);

  test("diff without a target still runs in the current checkout", async () => {
    const { repo } = await makeCheckout();
    const result = await cli.run(["diff", "--stat"], { cwd: repo, sandboxed: true, allowedProcesses: [["git"]] });
    expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "", violations: [] });
  });

  test("a verified registered parent Gitfile supports inferred status and diff targets", async () => {
    const { repo, id, directory, worktree } = await makeCheckout(true);
    const own = { id, repoPath: repo, agentDir: directory, sessionCwd: worktree };
    await withFixtureWatchdog(own, deps, async () => {
      const run = (...args: string[]) => cli.run(args, { cwd: worktree, home: cli.cwd, sandboxed: true });
      const status = await run("status");
      expect(status).toMatchObject({ exitCode: 0, violations: [] });
      expect(status.stdout).toContain("agent change");
      const diff = await run("diff", "--stat");
      expect(diff).toMatchObject({ exitCode: 0, violations: [] });
      expect(diff.stdout).toContain("1 file changed");
    });
  }, 15_000);

  test("status reports split indexes and diff reads hard-linked Git objects", async () => {
    const { caller, repo, worktree, git } = await makeCheckout();
    const run = (...args: string[]) => cli.run(args, { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
    await git(worktree, "update-index", "--split-index");
    await withFixtureWatchdog(caller, deps, async () => {
      expect((await run("status", "@other/alias")).stderr).toContain("Split Git indexes");
      await git(worktree, "update-index", "--no-split-index");
      const [prefix, suffix] = (await git(worktree, "rev-parse", "HEAD")).trim().match(/^(.{2})(.*)$/)!.slice(1);
      await link(join(repo, ".git", "objects", prefix!, suffix!), join(cli.root, "object-alias"));
      const diff = await run("diff", "@other/alias");
      expect(diff).toMatchObject({ exitCode: 0, stderr: "" });
      expect(diff.stdout).toContain("+changed line");
    });
  });

  test("diff needs no scratch lease and all three inspections ignore unrelated oversized object files", async () => {
    const { caller, repo } = await makeCheckout();
    const path = join(sealDir(), "git-inspection");
    await mkdir(path, { recursive: true });
    const old = join(path, "leftover");
    await Bun.write(old, "abandoned inspection");
    const run = (op: string) => cli.run([op, "@other/alias"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
    const object = join(repo, ".git", "objects", "pack", `pack-${"a".repeat(40)}.pack`);
    await Bun.write(object, "");
    await truncate(object, 256 * 1024 * 1024 + 1);
    await withFixtureWatchdog(caller, deps, async () => {
      const lease = await open(join(sealDir(), "git-inspection.lock"), "wx", 0o600);
      try {
        expect(flock(lease.fd, LOCK_EX | LOCK_NB)).toBe(0);
        const diff = await run("diff");
        expect(diff).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
        expect(diff.stdout).toContain("+changed line");
        expect((await run("status")).stderr).toContain("inspection is busy");
        expect(await Bun.file(old).text()).toBe("abandoned inspection");
      } finally { await lease.close(); }
      expect((await run("status")).stdout).toContain("agent change");
      expect((await run("merge-check")).stdout).toContain("no conflicts");
      expect(await Bun.file(old).exists()).toBe(false);
      expect(await readdir(sealDir())).toEqual(["git-inspection.lock"]);
    });
  });

  test("an aborted status replies before a pending index copy settles and keeps its scratch lease", async () => {
    const { repo } = await makeCheckout();
    const { agents } = await readBrokerTargetAgents([{ path: repo, name: "other" }]);
    const controller = new AbortController();
    const cloning = Promise.withResolvers<void>();
    const releaseClone = Promise.withResolvers<void>();
    const clone = fs.copyFile;
    const copy = spyOn(fs, "copyFile").mockImplementation(async (source, destination, flags) => {
      if (String(destination).endsWith("/git-inspection/index")) {
        cloning.resolve();
        await releaseClone.promise;
      }
      return clone(source, destination, flags);
    });
    try {
      const inspection = brokerGitInspection(agents[0]!, { op: "status" }, controller.signal);
      await cloning.promise;
      controller.abort(new Error("fixture read cancelled"));
      expect((await inspection).stderr).toContain("fixture read cancelled");
      const overlapping = await brokerGitInspection(agents[0]!, { op: "status" });
      expect(overlapping.stderr).toContain("inspection is busy");
    } finally {
      releaseClone.resolve();
      copy.mockRestore();
    }
    await expectScratchRemoved();
    expect(await readdir(sealDir())).toEqual(["git-inspection.lock"]);
  });
});
