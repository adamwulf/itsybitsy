import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync, readdirSync } from "fs";
import { chmod, mkdir, mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  pullRepo, pullSpawnCtx, repoHasRemotes, resetBackgroundPullsStopped, stopBackgroundPulls, terminateBackgroundFetchesNow,
} from "./ib-commands";
import { createCliFixture, runIsolatedCli } from "./test-cli-runner";
import { makeGitIdentity, type GitIdentity } from "./test-git-identity";
import { waitFor } from "./test-utils";
import { isSandboxedProcess } from "./sandbox-detect";
import * as runtimeNames from "./runtime-names";
import type { SpawnFn, SpawnResult } from "./types";

const canSignalDescendants = !isSandboxedProcess();

// These tests run REAL git against throwaway repos: a bare "origin", the clone
// `ib pull` updates ("local"), and a second clone ("other") standing in for
// whoever else pushes to origin. Both the setup commands and pullRepo's own
// git calls use a throwaway identity from makeGitIdentity, never the
// developer's git config.
let identity: GitIdentity;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await Bun.$`git ${args}`.cwd(cwd).env(identity.env).quiet().text()).trim();
}

async function commitFile(repo: string, name: string, content: string, message: string): Promise<string> {
  await Bun.write(join(repo, name), content);
  await git(repo, "add", name);
  await git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

let root: string;
let origin: string;
let local: string;
let other: string;

/** Give "local" one more remote, and a main that tracks none, so a pull goes to every remote. */
async function addUntrackedRemote(name: string, url: string): Promise<void> {
  await git(local, "remote", "add", name, url);
  await git(local, "branch", "--unset-upstream", "main");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ib-pull-"));
  identity = await makeGitIdentity(root);
  pullSpawnCtx.set(identity.spawn);
  origin = join(root, "origin.git");
  local = join(root, "local");
  other = join(root, "other");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "init", "-q", "-b", "main", other);
  await commitFile(other, "a.txt", "one\n", "first");
  await git(other, "remote", "add", "origin", origin);
  await git(other, "push", "-q", "origin", "main");
  await git(root, "clone", "-q", origin, local);
});

afterEach(async () => {
  pullSpawnCtx.reset();
  await rm(root, { recursive: true, force: true });
});

describe("pullRepo", () => {
  test("fast-forwards main to the remote's new commits", async () => {
    const upstream = await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.stdout).toStartWith("✓ origin: pulled main");
    expect(result.stdout).toContain("Fast-forward");
    expect(await git(local, "rev-parse", "main")).toBe(upstream);
    expect(await Bun.file(join(local, "a.txt")).text()).toBe("two\n");
  });

  // SPEC.md §3.7: ib watch shows ↓ on the repo while a pull runs.
  test("holds a pull marker in the repo while it fetches, and removes it after", async () => {
    await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    await mkdir(runtimeNames.runtimeDir(local));
    const syncDir = runtimeNames.repoSyncDir(local);
    const atFetch: string[][] = [];
    const spawn = identity.spawn;
    pullSpawnCtx.set((cmd, opts) => {
      if (cmd[3] === "fetch") atFetch.push(readdirSync(syncDir));
      return spawn(cmd, opts);
    });

    const result = await pullRepo(local, false, { background: true });

    expect(result.ok).toBe(true);
    expect(atFetch).toHaveLength(1);
    expect(atFetch[0]).toHaveLength(1);
    expect(atFetch[0]![0]).toMatch(new RegExp(`^pull-${process.pid}-`));
    expect(readdirSync(syncDir)).toEqual([]);
  });

  test("the Codex system coordinator can pull a registered repo from its own home", async () => {
    const cli = await createCliFixture();
    try {
      const cwd = join(cli.home, ".itsybitsy");
      await Bun.write(join(cwd, "coordinator-codex-launch.json"), "{}");
      await cli.writeRegistry({ version: 1, repos: [{ name: "app", path: local }] });
      await Bun.write(join(cwd, "agent-types", "_all.md"), "---\nname: _all\nspawnable: false\n---\n");
      const typeFile = join(cwd, "agent-types", "system-coordinator.md");
      await Bun.write(typeFile,
        '---\nname: system-coordinator\nspawnable: false\npermissions:\n  deny: ["Bash(ib pull app:*)"]\n---\n');
      const upstream = await commitFile(other, "a.txt", "two\n", "second");
      await git(other, "push", "-q", "origin", "main");

      const options = {
        cwd,
        ancestry: { pid: 300, parents: [[300, 200], [200, 1]] as [number, number][], systemPanePid: 200, identityCurrent: true },
        allowedProcesses: [["git", "-C", local]],
      };
      const denied = await cli.run(["pull", "app"], options);
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("Tool denied by system coordinator permissions");
      expect(await git(local, "rev-parse", "main")).not.toBe(upstream);

      await Bun.write(typeFile,
        '---\nname: system-coordinator\nspawnable: false\npermissions:\n  allow: ["Bash(ib:*)"]\n---\n');
      const result = await cli.run(["pull", "app"], options);

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("✓ origin: pulled main");
      expect(await git(local, "rev-parse", "main")).toBe(upstream);
    } finally {
      await cli.cleanup();
    }
  });

  test("an up-to-date main is a success", async () => {
    const before = await git(local, "rev-parse", "main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("✓ origin: pulled main");
    expect(result.stdout).toContain("Already up to date.");
    expect(await git(local, "rev-parse", "main")).toBe(before);
  });

  test("diverged history is rebased onto the remote, without a merge commit", async () => {
    const upstream = await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    await commitFile(local, "c.txt", "mine\n", "mine");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.stdout).toStartWith("✓ origin: rebased main onto origin/main");
    expect(await git(local, "rev-parse", "main~1")).toBe(upstream);
    expect(await git(local, "log", "-1", "--format=%s", "main")).toBe("mine");
    expect(await git(local, "rev-list", "--merges", "--count", "main")).toBe("0");
  });

  test("the rebase keeps local merge commits", async () => {
    const upstream = await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    await git(local, "switch", "-q", "-c", "feature");
    await commitFile(local, "c.txt", "feature\n", "feature work");
    await git(local, "switch", "-q", "main");
    await git(local, "merge", "-q", "--no-ff", "-m", "merge feature", "feature");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("✓ origin: rebased main onto origin/main");
    expect(await git(local, "rev-list", "--merges", "--count", `${upstream}..main`)).toBe("1");
    expect(await git(local, "log", "-1", "--format=%s", "main")).toBe("merge feature");
    expect(await git(local, "merge-base", upstream, "main")).toBe(upstream);
  });

  test("a rebase that hits conflicts is aborted, leaving main as it was", async () => {
    await commitFile(other, "a.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    const mine = await commitFile(local, "a.txt", "mine\n", "mine");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.stdout).toBe(
      "✗ origin: rebase of main onto origin/main hit conflicts, aborted; main left as it was. Conflicted:\n  a.txt",
    );
    expect(await git(local, "rev-parse", "HEAD")).toBe(mine);
    expect(await git(local, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(existsSync(join(local, ".git", "rebase-merge"))).toBe(false);
    expect(await git(local, "status", "--porcelain")).toBe("");
  });

  test("--interactive leaves a conflicted rebase in progress and says how to finish it", async () => {
    await commitFile(other, "a.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    const mine = await commitFile(local, "a.txt", "mine\n", "mine");
    // Sorts after "origin", so it would be attempted next.
    await addUntrackedRemote("upstream", origin);

    const result = await pullRepo(local, true);

    expect(result.exitCode).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.stdout).toBe(
      "✗ origin: rebase of main onto origin/main stopped on conflicts, left in progress:\n" +
      "  a.txt\n" +
      "  Resolve each file, git add it, then git rebase --continue (or git rebase --abort to give up).",
    );
    expect(existsSync(join(local, ".git", "rebase-merge"))).toBe(true);
    expect(await git(local, "diff", "--name-only", "--diff-filter=U")).toBe("a.txt");

    const rerun = await pullRepo(local, true);
    expect(rerun.exitCode).toBe(1);
    expect(rerun.stderr).toBe(
      `A rebase is already in progress in ${local}; finish it with git rebase --continue or git rebase --abort`,
    );

    await git(local, "rebase", "--abort");
    expect(await git(local, "rev-parse", "main")).toBe(mine);
  });

  test("a rebase that fails without conflicts is aborted, even with --interactive", async () => {
    await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    const mine = await commitFile(local, "c.txt", "mine\n", "mine");
    // Signing fails when the rebase replays "mine", which stops it mid-way with
    // no unmerged files, as a missing pinentry does in an agent's session.
    await git(local, "config", "commit.gpgsign", "true");
    await git(local, "config", "gpg.program", "false");

    const result = await pullRepo(local, true);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toStartWith(
      "✗ origin: rebase of main onto origin/main failed, aborted; main left as it was:\n  ",
    );
    expect(result.stdout).toContain("sign");
    expect(await git(local, "rev-parse", "HEAD")).toBe(mine);
    expect(await git(local, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(existsSync(join(local, ".git", "rebase-merge"))).toBe(false);
  });

  test("with a fork and its upstream, unpublished commits are rebased onto upstream", async () => {
    // origin is the user's fork, upstream the project it was forked from.
    const upstreamRepo = join(root, "upstream.git");
    await git(root, "clone", "-q", "--bare", origin, upstreamRepo);
    await addUntrackedRemote("upstream", upstreamRepo);
    await commitFile(local, "c.txt", "mine\n", "mine");
    await git(other, "remote", "add", "upstream", upstreamRepo);
    const theirs = await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "upstream", "main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    const statusLines = result.stdout.split("\n").filter((line) => !line.startsWith("  "));
    expect(statusLines).toEqual(["✓ origin: pulled main", "✓ upstream: rebased main onto upstream/main"]);
    expect(await git(local, "rev-parse", "main~1")).toBe(theirs);
    expect(await git(local, "log", "-1", "--format=%s", "main")).toBe("mine");
  });

  test("a main that tracks a remote is pulled from that remote alone", async () => {
    // Neither other remote could be pulled: one has no main, one is not there.
    await git(root, "init", "-q", "--bare", "-b", "main", join(root, "empty.git"));
    await git(local, "remote", "add", "empty", join(root, "empty.git"));
    await git(local, "remote", "add", "broken", join(root, "missing.git"));
    const theirs = await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").filter((line) => !line.startsWith("  "))).toEqual(["✓ origin: pulled main"]);
    expect(await git(local, "rev-parse", "main")).toBe(theirs);

    // The tracked remote is the one that counts, not the one named origin.
    await git(local, "config", "branch.main.remote", "broken");
    const broken = await pullRepo(local);
    expect(broken.exitCode).toBe(1);
    expect(broken.stdout).toStartWith("✗ broken: ");
    expect(broken.stdout).not.toContain("origin:");
  });

  test("a remote branch that merely ends in /main does not count as a remote's main", async () => {
    await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    await commitFile(local, "c.txt", "mine\n", "mine");
    await git(local, "push", "-q", "origin", "main:feature/main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("✓ origin: rebased main onto origin/main");
  });

  test("a remote with no main is reported with git's own error, not as an aborted rebase", async () => {
    await git(root, "init", "-q", "--bare", "-b", "main", join(root, "empty.git"));
    await addUntrackedRemote("empty", join(root, "empty.git"));
    await commitFile(local, "c.txt", "mine\n", "mine");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    const statusLines = result.stdout.split("\n").filter((line) => !line.startsWith("  "));
    expect(statusLines).toEqual([expect.stringMatching(/^✗ empty: .*empty\/main/), "✓ origin: pulled main"]);
    expect(result.stdout).not.toContain("aborted");
  });

  test("never rebases away commits another remote's main already has", async () => {
    // origin is the user's fork, upstream the project it was forked from.
    const upstreamRepo = join(root, "upstream.git");
    await git(root, "clone", "-q", "--bare", origin, upstreamRepo);
    await addUntrackedRemote("upstream", upstreamRepo);
    const mine = await commitFile(local, "c.txt", "mine\n", "mine");
    await git(local, "push", "-q", "origin", "main");
    await git(other, "remote", "add", "upstream", upstreamRepo);
    await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "upstream", "main");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe(
      "✓ origin: pulled main\n  Already up to date.\n" +
      "✗ upstream: main has diverged from upstream/main, and rebasing onto it would rewrite commits already on another remote's main; not rebasing",
    );
    expect(await git(local, "rev-parse", "main")).toBe(mine);
  });

  test("uncommitted changes stop the pull before anything is fetched", async () => {
    await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    const before = await git(local, "rev-parse", "main");
    const tracking = await git(local, "rev-parse", "origin/main");
    await Bun.write(join(local, "a.txt"), "local edit\n");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`Uncommitted changes in ${local}; commit or stash them before pulling`);
    expect(await git(local, "rev-parse", "main")).toBe(before);
    expect(await git(local, "rev-parse", "origin/main")).toBe(tracking);
    expect(await Bun.file(join(local, "a.txt")).text()).toBe("local edit\n");
  });

  test("untracked files do not count as uncommitted changes", async () => {
    const upstream = await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    await Bun.write(join(local, "scratch.txt"), "untracked\n");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    expect(await git(local, "rev-parse", "main")).toBe(upstream);
    expect(await Bun.file(join(local, "scratch.txt")).text()).toBe("untracked\n");
  });

  test("every remote gets its own line and is attempted independently", async () => {
    const upstream = await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    await addUntrackedRemote("broken", join(root, "missing.git"));

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    expect(result.ok).toBe(false);
    const statusLines = result.stdout.split("\n").filter((line) => !line.startsWith("  "));
    expect(statusLines).toEqual([expect.stringMatching(/^✗ broken: /), "✓ origin: pulled main"]);
    expect(await git(local, "rev-parse", "main")).toBe(upstream);
  });

  test("refuses when main is not checked out, without touching it", async () => {
    await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    const before = await git(local, "rev-parse", "main");
    await git(local, "switch", "-q", "-c", "feature");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`'main' is not checked out in ${local}`);
    expect(await git(local, "rev-parse", "main")).toBe(before);
    expect(await git(local, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  });

  test("ib pull --interactive without a repo prints usage instead of taking the flag as one", async () => {
    const { stderr, exitCode } = await runIsolatedCli(["pull", "--interactive"]);
    expect(stderr).toContain("Usage: ib pull <repo-id> [--interactive]");
    expect(exitCode).toBe(1);
  }, 60_000); // a real `bun` subprocess, as in help-flag.test.ts

  test("a repo with no remotes is an error", async () => {
    const lonely = join(root, "lonely");
    await git(root, "init", "-q", "-b", "main", lonely);
    await commitFile(lonely, "a.txt", "one\n", "first");

    const result = await pullRepo(lonely);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`No remotes configured in ${lonely}`);
  });

  // A config setting alone (here repo-local; in practice often a global
  // `remote.origin.tagopt` or `remote.origin.prune`) makes `git remote` list a
  // remote that has no URL and cannot be fetched.
  test("a remote that config names but gives no URL is not a remote", async () => {
    const lonely = join(root, "lonely");
    await git(root, "init", "-q", "-b", "main", lonely);
    await commitFile(lonely, "a.txt", "one\n", "first");
    await git(lonely, "config", "remote.origin.tagopt", "--tags");

    const result = await pullRepo(lonely);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(`No remotes configured in ${lonely}`);
  });

  // The dashboard's pull after a peer merge skips a repo with none (SPEC §20.4).
  test("repoHasRemotes counts the remotes pullRepo would pull from", async () => {
    const lonely = join(root, "lonely");
    await git(root, "init", "-q", "-b", "main", lonely);
    await commitFile(lonely, "a.txt", "one\n", "first");
    expect(await repoHasRemotes(lonely)).toBe(false);
    await git(lonely, "config", "remote.origin.tagopt", "--tags");
    expect(await repoHasRemotes(lonely)).toBe(false);
    expect(await repoHasRemotes(local)).toBe(true);
    // A listing that fails counts as a remote, so the pull runs and reports it.
    expect(await repoHasRemotes(join(root, "missing"))).toBe(true);
  });

  // ib watch's automatic pulls (SPEC §20.4): a remote that stops answering
  // fails the pull instead of holding it, and ssh goes with the stopped git.
  describe("a background pull's fetch from a remote that stops answering", () => {
    /** The stand-in ssh sleeps this long, so a stop that only waited it out would show in the elapsed time. */
    const SSH_SLEEP_S = 10;
    /** A stop's bound in these tests: the time limit or the quit, plus FETCH_STOP_GRACE_MS (2 s), with room, well under SSH_SLEEP_S. */
    const STOP_BOUND_MS = 6_000;
    let pidFile: string;
    let userSsh: string | undefined;
    /** Every command pullRepo spawned, with its process. */
    let spawned: { cmd: string[]; proc: SpawnResult }[];
    beforeEach(async () => {
      // A stand-in ssh that never answers and ignores SIGTERM, as a wrapper
      // can, so only the SIGKILL after git has gone ends it.
      pidFile = join(root, "ssh.pid");
      const stalledSsh = join(root, "stalled-ssh");
      await Bun.write(stalledSsh, `#!/bin/sh\ntrap '' TERM\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep ${SSH_SLEEP_S}\n`);
      await chmod(stalledSsh, 0o755);
      await addUntrackedRemote("stalled", "ssh://example.invalid/repo.git");
      await git(local, "config", "core.sshCommand", stalledSsh);
      // The background env's GIT_SSH_COMMAND comes from the checkout's
      // core.sshCommand, unless the developer's own GIT_SSH_COMMAND is set.
      userSsh = process.env.GIT_SSH_COMMAND;
      delete process.env.GIT_SSH_COMMAND;
      // identity.spawn would replace the background env; keep it, plus the test identity.
      spawned = [];
      const spawn = Bun.spawn as SpawnFn;
      pullSpawnCtx.set((cmd, opts) => {
        const proc = spawn(cmd, {
          stdout: "pipe", stderr: "pipe", ...opts,
          env: { ...(opts?.env ?? process.env), GIT_CONFIG_GLOBAL: identity.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: "1" },
        });
        spawned.push({ cmd, proc });
        return proc;
      });
    });
    afterEach(async () => {
      // End any fetch a failed test left running, then allow fetches again.
      await stopBackgroundPulls();
      if (userSsh !== undefined) process.env.GIT_SSH_COMMAND = userSsh;
      resetBackgroundPullsStopped();
    });
    const fetches = () => spawned.filter(({ cmd }) => cmd[3] === "fetch");

    /**
     * The stand-in ssh is gone once the pull returns: stopped with git, not
     * left sleeping. A sandboxed process (an agent running this suite) may
     * signal only its own children, so git's ssh is out of its reach there;
     * ib watch runs unsandboxed.
     */
    async function expectSshGone() {
      if (!canSignalDescendants) return;
      const pid = Number((await Bun.file(pidFile).text()).trim());
      await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } },
        { timeoutMs: 1_000, message: "the stand-in ssh to be gone" });
    }

    test("is stopped at the time limit, with the ssh it started, and reported", async () => {
      const started = performance.now();
      const result = await pullRepo(local, false, { background: true, fetchTimeoutMs: 500, fetchStopGraceMs: 300 });
      expect(performance.now() - started).toBeLessThan(STOP_BOUND_MS);
      expect(result.ok).toBe(false);
      expect(result.stdout).toContain("✓ origin: pulled main");
      expect(result.stdout).toContain("✗ stalled: git fetch stalled timed out after 0.5 s");
      await expectSshGone();
    }, 20_000);

    test("is stopped by ib watch's quit, and no fetch starts once the quit has begun", async () => {
      const pull = pullRepo(local, false, { background: true, fetchTimeoutMs: 60_000, fetchStopGraceMs: 300 });
      await waitFor(async () => Bun.file(pidFile).exists(), { message: "the stalled fetch to start" });
      const started = performance.now();
      const stopping = stopBackgroundPulls();
      // While the stalled fetch is still being stopped (its stand-in ssh
      // ignores SIGTERM, so that takes the grace period), a new pull fetches nothing.
      const before = fetches().length;
      const during = await pullRepo(local, false, { background: true });
      expect(during.ok).toBe(false);
      expect(during.stdout).toContain("✗ origin: git fetch origin stopped: ib watch is quitting");
      expect(fetches()).toHaveLength(before);
      await stopping;
      expect(performance.now() - started).toBeLessThan(STOP_BOUND_MS);
      const result = await pull;
      expect(result.stdout).toContain("✗ stalled: git fetch stalled stopped: ib watch is quitting");
      await expectSshGone();
    }, 20_000);

    // A hangup (the terminal closed) or SIGTERM exits ib watch without its quit.
    test("gets SIGTERM, ssh included, from the exit backstop, the first exit listener while a fetch runs", async () => {
      // A stand-in ssh that, like ssh itself, ends on SIGTERM.
      await Bun.write(join(root, "stalled-ssh"), `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep ${SSH_SLEEP_S}\n`);
      // Registered before any fetch, as the terminal's exit drain is.
      const earlier = () => {};
      process.on("exit", earlier);
      try {
        expect(process.listeners("exit")).not.toContain(terminateBackgroundFetchesNow);
        const pull = pullRepo(local, false, { background: true, fetchTimeoutMs: 60_000, fetchStopGraceMs: 300 });
        await waitFor(async () => Bun.file(pidFile).exists(), { message: "the stalled fetch to start" });
        expect(process.listeners("exit")[0]).toBe(terminateBackgroundFetchesNow);
        const [fetch] = fetches().filter(({ cmd }) => cmd[4] === "stalled");
        terminateBackgroundFetchesNow();
        // git is this process's own child, so this holds in a sandbox too.
        expect(await fetch!.proc.exited).toBe(143);
        await expectSshGone();
        // In a sandbox the ssh is out of reach and keeps git's stderr open; the quit ends the wait.
        await stopBackgroundPulls();
        await pull;
        expect(process.listeners("exit")).not.toContain(terminateBackgroundFetchesNow);
      } finally {
        process.off("exit", earlier);
      }
    }, 20_000);
  });

  // ib watch's quit lets a pull past its fetch finish, so a conflicted rebase
  // is still aborted before the dashboard exits.
  test("a branch checked out while the fetch runs is not updated in main's place", async () => {
    await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    // A second remote, after origin, that the pull must not go on to.
    await addUntrackedRemote("upstream", origin);
    const before = await git(local, "rev-parse", "main");
    const fetched: string[] = [];
    const spawn = identity.spawn;
    pullSpawnCtx.set((cmd, opts) => {
      if (cmd[3] !== "fetch") return spawn(cmd, opts);
      fetched.push(cmd[4]!);
      // The user switches branches while the first fetch is under way.
      return fetched.length === 1
        ? spawn(["sh", "-c", 'git -C "$0" checkout -q -b feature && exec "$@"', local, ...cmd], opts)
        : spawn(cmd, opts);
    });

    const result = await pullRepo(local, false, { background: true });

    expect(result.ok).toBe(false);
    expect(result.stdout).toBe(`✗ origin: 'main' is no longer checked out in ${local}; not updating it`);
    expect(fetched).toEqual(["origin"]);
    expect(await git(local, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    expect(await git(local, "rev-parse", "feature")).toBe(before);
    expect(await git(local, "rev-parse", "main")).toBe(before);
  });

  test("a branch checked out while a diverged pull weighs its rebase is not rebased", async () => {
    await commitFile(other, "b.txt", "theirs\n", "theirs");
    await git(other, "push", "-q", "origin", "main");
    const mine = await commitFile(local, "c.txt", "mine\n", "mine");
    // A second remote, after origin, that the pull must not go on to.
    await addUntrackedRemote("upstream", origin);
    const fetched: string[] = [];
    const revLists: string[][] = [];
    const spawn = identity.spawn;
    pullSpawnCtx.set((cmd, opts) => {
      if (cmd[3] === "fetch") fetched.push(cmd[4]!);
      if (cmd[3] !== "rev-list") return spawn(cmd, opts);
      revLists.push(cmd.slice(3));
      if (revLists.length > 1) return spawn(cmd, opts);
      // The user switches branches after the merge could not fast-forward.
      return spawn(["sh", "-c", 'git -C "$0" checkout -q -b feature && exec "$@"', local, ...cmd], opts);
    });

    const result = await pullRepo(local, false, { background: true });

    expect(result.ok).toBe(false);
    expect(result.stdout).toBe(`✗ origin: 'main' is no longer checked out in ${local}; not updating it`);
    expect(fetched).toEqual(["origin"]);
    // The history checks count main's own commits, whatever is checked out.
    expect(revLists.map((cmd) => cmd[2])).toEqual(["origin/main..refs/heads/main", "origin/main..refs/heads/main"]);
    expect(await git(local, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    expect(await git(local, "rev-parse", "feature")).toBe(mine);
    expect(await git(local, "rev-parse", "main")).toBe(mine);
  });

  describe("ib watch's quit and a background pull past its fetch", () => {
    let upstream: string;
    let gate: string;
    let merges: number;
    /** The held pull, settled or not, so teardown can wait for it. */
    let held: Promise<unknown> | undefined;
    beforeEach(async () => {
      upstream = await commitFile(other, "a.txt", "two\n", "second");
      await git(other, "push", "-q", "origin", "main");
      // The fast-forward, held until the gate file exists (10 s at most, so a
      // failed test cannot leave it polling), as a slow rebase would be.
      gate = join(root, "merge-gate");
      merges = 0;
      held = undefined;
      const spawn = identity.spawn;
      pullSpawnCtx.set((cmd, opts) => {
        if (cmd[3] !== "merge") return spawn(cmd, opts);
        merges++;
        return spawn(["sh", "-c",
          'i=0; while [ ! -e "$0" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; exec "$@"', gate, ...cmd], opts);
      });
    });
    afterEach(async () => {
      // Open the gate and let the held pull end before the repos are removed.
      await Bun.write(gate, "");
      await held;
      resetBackgroundPullsStopped();
    });

    /** A background pull, held in its merge, and whether it has finished. */
    async function heldPull() {
      const state = { finished: false };
      const pull = pullRepo(local, false, { background: true }).then((result) => { state.finished = true; return result; });
      held = pull.catch(() => {});
      await waitFor(() => merges === 1, { message: "the pull to reach its merge" });
      return { pull, state };
    }

    test("waits for it to finish its local steps", async () => {
      const { pull, state } = await heldPull();
      setTimeout(() => void Bun.write(gate, ""), 300);
      await stopBackgroundPulls();
      expect(state.finished).toBe(true);
      expect((await pull).ok).toBe(true);
      expect(await git(local, "rev-parse", "main")).toBe(upstream);
    });

    test("waits for it until its limit, and no longer", async () => {
      const { pull, state } = await heldPull();
      const started = performance.now();
      await stopBackgroundPulls(300);
      const waited = performance.now() - started;
      expect(waited).toBeGreaterThanOrEqual(250);
      expect(waited).toBeLessThan(2_000);
      expect(state.finished).toBe(false);
      await Bun.write(gate, "");
      expect((await pull).ok).toBe(true);
    });
  });

  test("a URL-less remote beside a real one is skipped, not reported as failed", async () => {
    const upstream = await commitFile(other, "a.txt", "two\n", "second");
    await git(other, "push", "-q", "origin", "main");
    await git(local, "config", "remote.ghost.prune", "true");

    const result = await pullRepo(local);

    expect(result.exitCode).toBe(0);
    const statusLines = result.stdout.split("\n").filter((line) => !line.startsWith("  "));
    expect(statusLines).toEqual(["✓ origin: pulled main"]);
    expect(await git(local, "rev-parse", "main")).toBe(upstream);
  });
});
