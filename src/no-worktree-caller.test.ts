import { fixtureProcessAncestry } from "./test-utils";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsPromises from "fs/promises";
import { chmod, mkdtemp, mkdir, realpath, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { CLAUDE_PID_START_MARGIN_SECONDS } from "./agents";
import { remoteStartDenialAtStartup } from "./peers/remote-start-caller";
import { processIdentityCurrent, resolveDashboardCaller, resolveNoWorktreeCaller } from "./no-worktree-caller";
import { readProcessStart } from "./process-table";
import { getWatchLogPath, setWatchLogPath } from "./watch-log";

describe("trusted no-worktree caller attribution", () => {
  let repo: string;
  beforeEach(async () => {
    repo = await realpath(await mkdtemp(join(tmpdir(), "ib-caller-")));
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({ repos: [{ path: repo, name: "test" }] }));
  });
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function record(root = repo, id = "manager", overrides: Record<string, unknown> = {}) {
    const dir = join(root, ".itsybitsy", "agents", id);
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "meta.json"), JSON.stringify({
      id, worktree: false, claude_pid: "300", claude_pid_epoch: 12345,
      canSpawnChildren: true, ...overrides,
    }));
    return dir;
  }

  const parents = () => new Map([[500, 400], [400, 300], [300, 1]]);
  const deps = () => ({ registryHome: join(repo, "home"), pid: 500, readParents: parents, identityCurrent: () => true });

  async function worktree(root = repo, id = "worktree-manager", overrides: Record<string, unknown> = {}) {
    const agentDir = await record(root, id, { worktree: true, ...overrides });
    const cwd = join(agentDir, "repo");
    const gitDir = join(root, ".git", "worktrees", id);
    await mkdir(cwd, { recursive: true });
    await mkdir(gitDir, { recursive: true });
    await Bun.write(join(cwd, ".git"), `gitdir: ${gitDir}\n`);
    await Bun.write(join(gitDir, "gitdir"), `${join(cwd, ".git")}\n`);
    return { cwd, gitDir };
  }

  async function dashboardDenial(cwd: string) {
    return remoteStartDenialAtStartup({
      stdinTTY: true, stdoutTTY: true, env: {}, cwd, pid: 500,
      processes: fixtureProcessAncestry(async () => new Map([
        [500, { pid: 500, ppid: 400, started: 12_345, name: "ib", argv0: "ib" }],
        [400, { pid: 400, ppid: 300, started: 12_345, name: "sh", argv0: "sh" }],
        [300, { pid: 300, ppid: 1, started: 12_345, name: "Terminal", argv0: "Terminal" }],
        [1, { pid: 1, ppid: 0, started: 12_345, name: "launchd", argv0: "launchd" }],
      ])),
      resolveCaller: (path, ancestry, snapshot) => resolveDashboardCaller(path, ancestry, { ...deps(), ...snapshot }),
    });
  }

  async function expectDashboardCallers(path: string) {
    expect(await resolveDashboardCaller(path, new Set([500, 1]), deps())).toBe("no-agent");
    expect(await resolveDashboardCaller(path, new Set([500, 300, 1]), deps())).toBe("agent");
  }

  test.each(["missing", "invalid JSON", "invalid id", "missing worktree"])("the dashboard skips %s metadata and logs the path once", async damage => {
    await record();
    const { cwd } = await worktree();
    const file = join(cwd, "..", "meta.json");
    if (damage === "missing") await rm(file);
    else await Bun.write(file, damage === "invalid JSON" ? "{" :
      JSON.stringify({ id: damage === "invalid id" ? "wrong-id" : "worktree-manager", claude_pid: "300" }));
    const previousLog = getWatchLogPath();
    const log = join(repo, "watch.log");
    setWatchLogPath(log);
    try {
      for (const path of [cwd, repo]) await expectDashboardCallers(path);
      const skips = (await Bun.file(log).text()).trim().split("\n");
      expect(skips).toHaveLength(1);
      expect(skips[0]).toContain(file + ": ");
      expect(skips[0]).toMatch(/ENOENT|SyntaxError|agent id|worktree flag/);
    } finally {
      setWatchLogPath(previousLog);
    }
  });

  test.each(["0", "1", "9007199254740992", "3e2", 300, undefined])("the dashboard skips a damaged PID %j", async claude_pid => {
    await record(repo, "broken", { claude_pid });
    await record();
    await expectDashboardCallers(repo);
  });

  test("a coordinator lookup continues past a broken record with the same id in another repo", async () => {
    const other = join(repo, "other");
    await record(other, "manager", { claude_pid: "bad" });
    await record(repo, "manager", { agentType: "repo-coordinator" });
    const caller = await resolveNoWorktreeCaller(repo, { ...deps(), roots: [other, repo], coordinatorId: "manager" });
    expect(caller?.repoPath).toBe(repo);
  });

  test("a registered repo outside the dashboard's reach (EPERM) does not hide a valid caller", async () => {
    const blocked = join(repo, "blocked");
    await record(blocked, "hidden");
    await record();
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({
      repos: [{ path: blocked }, { path: repo }],
    }));
    const original = fsPromises.realpath;
    const probe = spyOn(fsPromises, "realpath").mockImplementation((async (path: string) => {
      if (path === blocked) throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      return original(path);
    }) as typeof original);
    try {
      await expectDashboardCallers(repo);
      expect(probe).toHaveBeenCalledWith(blocked);
    } finally {
      probe.mockRestore();
    }
  });

  test("the dashboard allows an explicit no-agent result and denies a verified shared-repo caller", async () => {
    await record(repo, "other", { claude_pid: "900" });
    expect(await dashboardDenial(repo)).toBeNull();
    await record();
    expect(await dashboardDenial(repo)).toContain("Only a human");
    const { cwd } = await worktree();
    expect(await dashboardDenial(cwd)).toContain("Only a human");
  });

  test.each([true, false])("registered worktree skips ps despite unrelated no-worktree records (canSpawnChildren=%s)", async (canSpawnChildren) => {
    await record(repo, "unrelated-shared-agent");
    const { cwd } = await worktree(repo, "worktree-agent", { canSpawnChildren });
    const nestedCwd = join(cwd, "src", "nested");
    await mkdir(nestedCwd, { recursive: true });
    expect(await resolveNoWorktreeCaller(nestedCwd, {
      ...deps(),
      readParents: () => { throw new Error("EPERM: posix_spawn /bin/ps"); },
      identityCurrent: () => { throw new Error("must not inspect processes"); },
    })).toBeNull();
    // null delegates to the ordinary worktree metadata/canSpawnChildren gate;
    // it does not grant spawn permission to a worker.
  });

  test.each([
    "verified worktree", "registered alias", "unverifiable alias", "mismatched backlink", "unregistered checkout",
  ])("worktree lookup with an inaccessible repo root: %s", async (checkout) => {
    const other = join(repo, "other");
    await record(other, "unrelated-shared-agent");
    const { cwd, gitDir } = await worktree();
    const nestedCwd = join(cwd, "src");
    await mkdir(nestedCwd);
    const registeredRoot = checkout.endsWith("alias") ? join(repo, "repo-alias") : repo;
    if (registeredRoot !== repo) await symlink(repo, registeredRoot);
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({
      repos: (checkout === "unregistered checkout" ? [other] : [registeredRoot, other]).map(path => ({ path })),
    }));
    if (checkout === "mismatched backlink") {
      const { cwd: wrongCwd } = await worktree(repo, "wrong-agent");
      await Bun.write(join(gitDir, "gitdir"), `${join(wrongCwd, ".git")}\n`);
    }
    const denial = () => Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
    const original = fsPromises.realpath;
    const probe = spyOn(fsPromises, "realpath").mockImplementation((async (path: string) => {
      if (path === registeredRoot) throw denial();
      return original(path);
    }) as typeof original);
    const stat = fsPromises.stat;
    const metadataProbe = checkout === "unverifiable alias" ? spyOn(fsPromises, "stat").mockImplementation((async (...args: Parameters<typeof stat>) => {
      if (args[0] === registeredRoot) throw denial();
      return stat(...args);
    }) as typeof stat) : undefined;
    try {
      const lookup = {
        ...deps(), includeVerifiedWorktree: true,
        readParents: () => { throw new Error("EPERM: posix_spawn /bin/ps"); },
      };
      if (checkout === "verified worktree" || checkout === "registered alias") {
        await expect(resolveNoWorktreeCaller(nestedCwd, lookup)).resolves.toMatchObject({
          repoPath: repo, agentDir: join(cwd, ".."), meta: { id: "worktree-manager" },
        });
        expect(probe).toHaveBeenCalledWith(registeredRoot);
      } else {
        await expect(resolveNoWorktreeCaller(nestedCwd, lookup)).rejects.toThrow("no registered Git worktree or verified process ancestry");
        await expect(resolveNoWorktreeCaller(nestedCwd, { ...lookup, readParents: parents })).resolves.toMatchObject({
          repoPath: other, meta: { id: "unrelated-shared-agent" },
        });
      }
    } finally {
      metadataProbe?.mockRestore();
      probe.mockRestore();
    }
  });

  test("a worktree-shaped directory without Git registration still resolves the shared leaf", async () => {
    await record(repo, "leaf", { canSpawnChildren: false });
    const dir = await record(repo, "fake-worktree", { worktree: true });
    await mkdir(join(dir, "repo"), { recursive: true });
    expect((await resolveNoWorktreeCaller(join(dir, "repo"), deps()))?.meta.id).toBe("leaf");
  });

  test("a Git worktree in an unregistered repository cannot skip caller verification", async () => {
    await record(repo, "leaf", { canSpawnChildren: false });
    const { cwd } = await worktree(join(repo, "unregistered"));
    expect((await resolveNoWorktreeCaller(cwd, deps()))?.meta.id).toBe("leaf");
  });

  test("a mismatched Git backlink cannot skip caller verification", async () => {
    await record(repo, "leaf", { canSpawnChildren: false });
    const { cwd, gitDir } = await worktree();
    await Bun.write(join(gitDir, "gitdir"), `${join(repo, "other", ".git")}\n`);
    expect((await resolveNoWorktreeCaller(cwd, deps()))?.meta.id).toBe("leaf");
  });

  test("worktree:false metadata cannot use the worktree shortcut", async () => {
    const { cwd } = await worktree(repo, "shared-leaf", { worktree: false, canSpawnChildren: false });
    expect((await resolveNoWorktreeCaller(cwd, deps()))?.meta.id).toBe("shared-leaf");
  });

  test("matches live process ancestry from a nested shared-repo cwd", async () => {
    const dir = await record();
    const cwd = join(repo, "packages", "app");
    await mkdir(cwd, { recursive: true });
    const checks: number[] = [];
    const caller = await resolveNoWorktreeCaller(cwd, {
      ...deps(), identityCurrent: (pid, epoch) => { checks.push(pid); return epoch === 12345; },
    });
    expect(caller?.agentDir).toBe(dir);
    expect(caller?.repoPath).toBe(repo);
    expect(caller?.meta.id).toBe("manager");
    expect(checks).toEqual([300, 300]);
  });

  test("returns leaf metadata so the caller gate can deny spawning", async () => {
    await record(repo, "leaf", { canSpawnChildren: false });
    expect((await resolveNoWorktreeCaller(repo, deps()))?.meta.canSpawnChildren).toBe(false);
  });

  test("a human in the same repository is not attributed to its running manager", async () => {
    await record(repo, "manager", { claude_pid: "900" });
    expect(await resolveNoWorktreeCaller(repo, deps())).toBeNull();
  });

  test("does not inspect processes when there are no no-worktree records", async () => {
    await record(repo, "ordinary", { worktree: true });
    expect(await resolveNoWorktreeCaller(repo, {
      ...deps(), readParents: () => { throw new Error("must not read processes"); },
    })).toBeNull();
  });

  test("unregistered nested policy cannot choose a different identity for the same process", async () => {
    await record();
    const nested = join(repo, "nested");
    await record(nested, "forged", { canSpawnChildren: true });
    expect((await resolveNoWorktreeCaller(nested, deps()))?.meta.id).toBe("manager");
  });

  test("a sole forged record in an arbitrary cwd cannot grant caller authority", async () => {
    const unregistered = join(repo, "fake");
    await record(unregistered, "forged", { canSpawnChildren: true });
    expect(await resolveNoWorktreeCaller(unregistered, deps())).toBeNull();
  });

  test("leaving the real repo for a forged cwd still resolves the registered leaf", async () => {
    const registered = join(repo, "registered");
    const fake = join(repo, "fake");
    await record(registered, "leaf", { canSpawnChildren: false });
    await record(fake, "forged", { canSpawnChildren: true });
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({ repos: [{ path: registered }] }));
    const caller = await resolveNoWorktreeCaller(fake, deps());
    expect(caller?.meta.id).toBe("leaf");
    expect(caller?.meta.canSpawnChildren).toBe(false);
  });

  test("ambiguous registered metadata cannot select a permissive caller", async () => {
    await record(repo, "leaf", { canSpawnChildren: false });
    await record(repo, "manager", { canSpawnChildren: true });
    await expect(resolveNoWorktreeCaller(repo, deps())).rejects.toThrow("ambiguous agent records");
  });

  test("malformed registry is an error rather than a human-caller fallback", async () => {
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), "{broken");
    await expect(resolveNoWorktreeCaller(repo, deps())).rejects.toThrow();
    expect(await resolveDashboardCaller(repo, new Set([500, 1]), deps())).toBe("unverifiable");
  });

  // A sandboxed agent can only read its own repo; every other registered repo
  // fails with EPERM/EACCES. Those repos must be skipped, not abort the lookup
  // (regression: `ib new-agent` failed with `EPERM ... lstat '<other repo>'`).
  // chmod 000 is the portable stand-in for the sandbox denial; root ignores it.
  const unreadableTest = process.getuid?.() === 0 ? test.skip : test;

  unreadableTest("a registered repo whose path cannot be resolved is skipped", async () => {
    await record();
    const blockedParent = join(repo, "blocked-parent");
    const blockedRepo = join(blockedParent, "other");
    await record(blockedRepo, "hidden-manager");
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({
      repos: [{ path: blockedRepo }, { path: repo }],
    }));
    await chmod(blockedParent, 0o000);
    try {
      // The unreadable repo comes first in the registry, as itsybitsy/LogDriver
      // did; the reachable repo's caller must still be found.
      expect((await resolveNoWorktreeCaller(repo, deps()))?.meta.id).toBe("manager");
    } finally {
      await chmod(blockedParent, 0o755);
    }
  });

  unreadableTest("a registered repo whose agents directory cannot be read is skipped", async () => {
    await record();
    const other = join(repo, "other");
    await record(other, "hidden-manager");
    await Bun.write(join(repo, "home", ".itsybitsy", "repos.json"), JSON.stringify({
      repos: [{ path: other }, { path: repo }],
    }));
    const blocked = join(other, ".itsybitsy");
    await chmod(blocked, 0o000);
    try {
      expect((await resolveNoWorktreeCaller(repo, deps()))?.meta.id).toBe("manager");
      await expectDashboardCallers(repo);
    } finally {
      await chmod(blocked, 0o755);
    }
  });

  test.each([undefined, 0, -1, "12345"])("matching PID with invalid epoch %j does not establish identity", async (epoch) => {
    await record(repo, "manager", { claude_pid_epoch: epoch });
    await expect(resolveNoWorktreeCaller(repo, deps())).rejects.toThrow("process identity");
  });

  test("stale PID identity is denied rather than mistaken for a primary caller", async () => {
    await record();
    await expect(resolveNoWorktreeCaller(repo, {
      ...deps(), identityCurrent: () => false,
    })).rejects.toThrow("process identity");
  });

  test.skipIf(process.platform !== "darwin")("checks the recorded epoch against the real Darwin process start", async () => {
    const pid = process.pid;
    const start = readProcessStart(pid);
    if (start === null) throw new Error("Cannot read the test process start time");
    const margin = CLAUDE_PID_START_MARGIN_SECONDS;
    const staleEpoch = start - 86_400;

    expect(processIdentityCurrent(pid, start)).toBe(true);
    expect(processIdentityCurrent(pid, start - margin)).toBe(true);
    expect(processIdentityCurrent(pid, start + margin)).toBe(true);
    expect(processIdentityCurrent(pid, start - margin - 1)).toBe(false);
    expect(processIdentityCurrent(pid, staleEpoch)).toBe(false);

    await record(repo, "stale", { claude_pid: String(pid), claude_pid_epoch: staleEpoch });
    await expect(resolveNoWorktreeCaller(repo, { registryHome: join(repo, "home") }))
      .rejects.toThrow("process identity");
  });

  test("reparenting during metadata verification is rejected", async () => {
    await record();
    let reads = 0;
    await expect(resolveNoWorktreeCaller(repo, {
      ...deps(), readParents: () => ++reads === 1 ? parents() : new Map([[500, 1]]),
    })).rejects.toThrow("process identity changed");
  });

  test("identity changing during verification is rejected", async () => {
    await record();
    let checks = 0;
    await expect(resolveNoWorktreeCaller(repo, {
      ...deps(), identityCurrent: () => ++checks === 1,
    })).rejects.toThrow("process identity changed");
  });

  test("unavailable process observation cannot grant caller authority", async () => {
    await record();
    await expect(resolveNoWorktreeCaller(repo, {
      ...deps(), readParents: () => { throw new Error("process observation unavailable"); },
    })).rejects.toThrow("process observation unavailable");
  });

  test("a cyclic process snapshot is rejected", async () => {
    await record();
    await expect(resolveNoWorktreeCaller(repo, {
      ...deps(), readParents: () => new Map([[500, 400], [400, 500]]),
    })).rejects.toThrow("invalid process ancestry");
  });

  test("caller PATH cannot redirect either authority probe to a fake ps", async () => {
    const originalPath = process.env.PATH;
    const fakeBin = join(repo, "fake-bin");
    await Bun.write(join(fakeBin, "ps"), "#!/bin/sh\nexit 99\n");
    const darwin = process.platform === "darwin";
    const start = "Wed Sep  9 12:00:00 2026";
    const epoch = darwin ? Math.floor(Date.now() / 1000 - process.uptime()) : Date.parse(start) / 1000;
    await record(repo, "live", { claude_pid: String(process.pid), claude_pid_epoch: epoch });
    const calls: string[][] = [];
    const probe = spyOn(Bun, "spawnSync").mockImplementation(((args: string[], options: { env: Record<string, string> }) => {
      if (darwin) throw new Error("Darwin authority probes must use sysctl");
      expect(args[0]).toBe("/bin/ps");
      expect(options.env).toEqual({ LC_ALL: "C", LC_TIME: "C" });
      calls.push(args);
      return { exitCode: 0, stdout: Buffer.from(args.includes("lstart=") ? start : `${process.pid} 1\n`) };
    }) as typeof Bun.spawnSync);
    try {
      process.env.PATH = fakeBin;
      const caller = await resolveNoWorktreeCaller(repo, { registryHome: join(repo, "home") });
      expect(caller?.meta.id).toBe("live");
      if (darwin) {
        expect(probe).not.toHaveBeenCalled();
      } else {
        expect(calls.filter(args => args.includes("lstart="))).toHaveLength(2);
        expect(calls.filter(args => args.includes("pid=,ppid="))).toHaveLength(2);
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      probe.mockRestore();
    }
  });

  // This opt-in probe can exercise the live ps fallback on other platforms.
  test.skipIf(process.env.IB_LIVE_CALLER !== "1")("reads actual OS ancestry without relying on caller environment variables", async () => {
    await record(repo, "live-test", { claude_pid: String(process.pid) });
    const caller = await resolveNoWorktreeCaller(repo, { registryHome: join(repo, "home"), identityCurrent: () => true });
    expect(caller?.meta.id).toBe("live-test");
  });
});
