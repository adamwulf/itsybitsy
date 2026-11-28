import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { sealDir } from "./agent-seal";
import { resetUserHome, setUserHome } from "./home";
import { diffStatusSpawnCtx } from "./ib-commands";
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

  async function makeCheckout() {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const repo = await cli.addRepo("other");
    const id = "target";
    const directory = agentDir(repo, id);
    const worktree = agentWorktree(repo, id);
    const { env } = await makeGitIdentity(cli.root);
    const git = (cwd: string, ...args: string[]) => {
      const process = Bun.spawnSync(["git", ...args], { cwd, env });
      if (process.exitCode !== 0) throw new Error(process.stderr.toString());
      return process.stdout.toString();
    };
    git(repo, "init", "--initial-branch=main", "--template=");
    await Bun.write(join(repo, "file.txt"), "original line\n");
    git(repo, "add", "file.txt");
    git(repo, "commit", "-m", "initial commit");
    await mkdir(directory);
    git(repo, "worktree", "add", "-b", `agent/${id}`, worktree);
    await Bun.write(join(directory, "meta.json"), JSON.stringify({ id, nickname: "alias", worktree: true, claude_pid: "" }));
    await Bun.write(join(worktree, "file.txt"), "changed line\n");
    git(worktree, "add", "file.txt");
    git(worktree, "commit", "-m", "agent change");
    return { caller, directory, repo, worktree, git };
  }

  test("status and diff read the target from the watchdog without executing repo helpers", async () => {
    const { caller, repo, worktree, git } = await makeCheckout();
    await Bun.write(join(worktree, "dirty.txt"), "uncommitted\n");
    const marker = join(cli.root, "helper-ran");
    const helper = join(cli.root, "helper.sh");
    await Bun.write(helper, `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(helper, 0o700);
    git(repo, "config", "core.fsmonitor", helper);
    git(repo, "config", "diff.external", helper);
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
    });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await readdir(sealDir())).toEqual([]);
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

  test("merge-check uses the lifecycle marker and confines its scratch trees to the private repo", async () => {
    const { caller, directory, repo, git } = await makeCheckout();
    const transient = join(directory, "meta.transient.json");
    await Bun.write(transient, JSON.stringify({
      tmux_compacting: false, tmux_rate_limited: false, has_background_tasks: false, updated_at_ms: Date.now(), watchdog_pid: process.pid,
      operation: { kind: "merging", pid: process.pid, started_at_ms: Date.now() },
    }));
    const run = () => cli.run(["merge-check", "@other/alias"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
    await withFixtureWatchdog(caller, deps, async () => {
      const busy = await run();
      expect(busy).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(busy.stderr).toContain("Agent is currently merging");
      await rm(transient);
      const clean = await run();
      expect(clean).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(clean.stdout).toContain("1 commit(s), no conflicts, no uncommitted changes");

      await Bun.write(join(repo, "file.txt"), "conflicting main line\n");
      git(repo, "add", "file.txt");
      git(repo, "commit", "-m", "competing main change");
      const objectRoot = join(repo, ".git", "objects");
      const before = (await readdir(objectRoot, { recursive: true })).sort();
      const conflict = await run();
      expect(conflict).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(conflict.stderr).toContain("Rebase conflict detected");
      expect(conflict.stderr).toContain("file.txt");
      expect((await readdir(objectRoot, { recursive: true })).sort()).toEqual(before);
    });
    expect((await Bun.file(transient).json()).operation).toBeNull();
    expect(await readdir(sealDir())).toEqual([]);
  }, 15_000);

  test("merge-check refuses unsafe configuration instead of executing its driver", async () => {
    const { caller, repo, git } = await makeCheckout();
    const marker = join(cli.root, "driver-ran");
    git(repo, "config", "merge.fixture.driver", `touch ${marker}`);
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["merge-check", "@other/alias"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
    expect(result.stderr).toContain("Git configuration 'merge.fixture.driver' cannot be reproduced safely");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("diff without a target still runs in the current checkout", async () => {
    const { repo } = await makeCheckout();
    const result = await cli.run(["diff", "--stat"], { cwd: repo, sandboxed: true, allowedProcesses: [["git"]] });
    expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "", violations: [] });
  });
});
