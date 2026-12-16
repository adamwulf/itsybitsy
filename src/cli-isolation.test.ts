/**
 * The regression tests for CLI test isolation, and the routing the old tests could
 * only reach by accident.
 *
 * The observed failure: a parsing test launched the CLI from the real agent's
 * worktree with only HOME overridden, inside that agent's sandbox. Routing
 * identified the real agent from the cwd, found its live watchdog and queued a
 * spawn, so three tests that expected "spawn fails: no repos" created three real
 * agents. Nothing here touches a real agent, queue, registry or tmux server: the
 * "live" state is a sentinel fixture, shaped so that it WOULD receive traffic (one
 * test proves that it does), and compared byte for byte after every run.
 *
 * Client side: the real main(), the real brokers and the real caller check. Server
 * side: the real queue handling (processSpawnRequests) with fake terminal operations.
 */

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "fs/promises";
import { realpathSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { writeAgentTransient, type Agent } from "./agents";
import { resetUserHome, setUserHome } from "./home";
import { ensureSpawnBrokerDirs, spawnRequestDir, spawnResultDir, type SpawnServerDeps } from "./spawn-broker";
import { CLI_DRIVER_CONFIG_ENV, type CliActionName, type CliDriverConfig } from "./test-cli-driver";
import {
  createCliFixture,
  isInertCliCommand,
  runEntryPointImport,
  runInertEntryPoint,
  runIsolatedCli,
  withFixtureWatchdog,
  type CliFixture,
  type FixtureAgent,
} from "./test-cli-runner";
import { makeAgent } from "./test-utils";

setDefaultTimeout(60_000);

const REPO_ROOT = join(import.meta.dir, "..");

interface BrokerCall {
  op: string;
  args: unknown[];
}

/**
 * A watchdog's dependencies, with every terminal operation recorded and nothing
 * real behind it. The seal check and the lookups that would read the real registry
 * are fixed; callers override what a test is about.
 */
function fakeWatchdogDeps(calls: BrokerCall[], repoPath: string, overrides: Partial<SpawnServerDeps> = {}): SpawnServerDeps {
  const record = (op: string) => async (...args: unknown[]) => {
    calls.push({ op, args });
    return { ok: true, exitCode: 0, stdout: `fake ${op} done`, stderr: "" };
  };
  return {
    verifySeal: async () => ({ ok: true }),
    listAgents: record("listAgents"),
    newAgent: record("newAgent"),
    askQuestion: record("askQuestion"),
    lifecycle: {
      authorize: async () => null,
      findAgent: async (repo, id) => makeAgent({ id, repoPath: repo, storageDir: join(repo, ".itsybitsy", "agents", id) }),
      retire: record("retire"),
      merge: record("merge"),
      rehire: record("rehire"),
    },
    send: {
      listRepos: async () => [{ path: repoPath, name: "caller-repo" }],
      sendMessage: record("sendMessage"),
      teamSend: record("teamSend"),
      sendToSystemCoordinator: record("sendToSystemCoordinator"),
    },
    ...overrides,
  };
}

/** A heartbeat that says this agent's watchdog is alive, with nothing serving its queue. */
async function writeHeartbeat(agent: FixtureAgent): Promise<void> {
  await writeAgentTransient(agent.agentDir, {
    tmux_compacting: false,
    tmux_rate_limited: false,
    tmux_api_error: false,
    tmux_api_terms: false,
    tmux_api_safeguard: false,
    has_background_tasks: false,
    updated_at_ms: Date.now(),
    watchdog_pid: process.pid,
  });
}

/** Every path under a directory with its mtime and content, to prove nothing changed. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const { mtimeMs } = await stat(path);
      if (entry.isDirectory()) {
        result[relative(root, path)] = `dir ${mtimeMs}`;
        await walk(path);
      } else {
        result[relative(root, path)] = `file ${mtimeMs} ${await readFile(path, "utf-8")}`;
      }
    }
  };
  await walk(root);
  return result;
}

async function queueEntries(agent: FixtureAgent): Promise<string[]> {
  const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
  return [...await list(spawnRequestDir(agent.agentDir)), ...await list(spawnResultDir(agent.agentDir))];
}

describe("the isolated CLI runner", () => {
  test("the child gets only an explicit environment, a temporary cwd and HOME, and an absolute entry", async () => {
    process.env.IB_TEST_SENTINEL_INHERITED = "must-not-reach-the-child";
    try {
      const { context } = await runIsolatedCli(["list-models"]);
      expect(context.envKeys).toEqual(["HOME", CLI_DRIVER_CONFIG_ENV, "PATH", "TMPDIR"].sort());
      const temp = realpathSync(tmpdir());
      expect(context.cwd.startsWith(`${temp}/`)).toBe(true);
      expect(context.home.startsWith(`${temp}/`)).toBe(true);
      expect(context.cwd).not.toBe(context.home);
      expect(context.cwd).not.toBe(realpathSync(process.cwd()));
      expect(context.entry).toBe(join(import.meta.dir, "test-cli-driver.ts"));
      expect(context.execPath).toBe(process.execPath);
    } finally {
      delete process.env.IB_TEST_SENTINEL_INHERITED;
    }
  });

  test("refuses this checkout as cwd or HOME before launching anything", async () => {
    await expect(runIsolatedCli(["new-agent", "x"], { cwd: process.cwd(), sandboxed: true })).rejects.toThrow("must be a temporary directory");
    await expect(runIsolatedCli(["new-agent", "x"], { cwd: REPO_ROOT })).rejects.toThrow("must be a temporary directory");
    await expect(runIsolatedCli(["list"], { home: process.cwd() })).rejects.toThrow("must be a temporary directory");
    await expect(runInertEntryPoint("index.ts", ["list-types"], { cwd: process.cwd() })).rejects.toThrow("must be a temporary directory");
  });

  test("refuses an agent-shaped temp directory, which would make every fixture look like that agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "ib-cli-agent-tmp-"));
    const agentShaped = join(root, ".itsybitsy", "agents", "agent-tmp", "repo");
    await mkdir(agentShaped, { recursive: true });
    const realTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = agentShaped;
    try {
      await expect(runIsolatedCli(["list"])).rejects.toThrow("is inside an agent directory");
    } finally {
      if (realTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmpdir;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a real entry point runs inert commands only", () => {
    expect(() => runInertEntryPoint("index.ts", ["new-agent", "x"])).toThrow("use runIsolatedCli");
    expect(() => runInertEntryPoint("src/index.ts", ["send", "agent-x", "hi"])).toThrow("use runIsolatedCli");
    expect(isInertCliCommand(["init-types"])).toBe(false);
    expect(isInertCliCommand(["init-types", "--check"])).toBe(true);
    expect(isInertCliCommand(["retire", "agent-x", "--help"])).toBe(true);
    expect(isInertCliCommand([])).toBe(true);
  });

  test("a real entry point dispatches an inert command and importing one dispatches nothing", async () => {
    const run = await runInertEntryPoint("index.ts", ["list-models"]);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("claude:opus");
    const imported = await runEntryPointImport("src/index.ts");
    expect(imported.exitCode).toBe(0);
    expect(imported.stdout).toBe("IMPORT_OK\n");
  });

  test("the driver will not run without its config, or outside the fixture the config names", async () => {
    const dir = realpathSync(await mkdtemp(join(tmpdir(), "ib-cli-driver-direct-")));
    const driver = join(import.meta.dir, "test-cli-driver.ts");
    const launch = async (env: Record<string, string>) => {
      const proc = Bun.spawn([process.execPath, "run", driver, "list-models"], {
        cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { HOME: dir, PATH: "/usr/bin:/bin", ...env },
      });
      const stderr = await new Response(proc.stderr).text();
      return { stderr, exitCode: await proc.exited };
    };
    try {
      const unconfigured = await launch({});
      expect(unconfigured.exitCode).toBe(2);
      expect(unconfigured.stderr).toContain(`${CLI_DRIVER_CONFIG_ENV} is not set`);

      const config: CliDriverConfig = { cwd: join(dir, "elsewhere"), home: dir, logDir: dir, sandboxed: false, actions: {}, allowedProcesses: [] };
      const misplaced = await launch({ [CLI_DRIVER_CONFIG_ENV]: JSON.stringify(config) });
      expect(misplaced.exitCode).toBe(2);
      expect(misplaced.stderr).toContain("started outside its fixture");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("production code never reads the driver's config or imports the test modules", async () => {
    const offenders: string[] = [];
    for await (const path of new Bun.Glob("**/*.ts").scan({ cwd: REPO_ROOT, followSymlinks: false })) {
      if (path.startsWith("node_modules/") || path.startsWith(".itsybitsy/")) continue;
      if (path.endsWith(".test.ts") || path === "test-preload.ts") continue;
      if (path === "src/test-cli-driver.ts" || path === "src/test-cli-runner.ts" || path === "src/test-utils.ts") continue;
      const source = await Bun.file(join(REPO_ROOT, path)).text();
      if (source.includes(CLI_DRIVER_CONFIG_ENV) || /(from\s+|import\(\s*|require\(\s*)["'][^"'\n]*test-cli-/.test(source)) {
        offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no test launches a CLI entry point except through this runner", async () => {
    // A direct launch inherits the agent's cwd, environment and live routing. The
    // one exception starts the real proxy helper, which has no routing or caller check.
    const allowed = new Set(["src/sandbox-proxy.test.ts"]);
    const offenders: string[] = [];
    for await (const path of new Bun.Glob("src/**/*.test.ts").scan({ cwd: REPO_ROOT, followSymlinks: false })) {
      if (allowed.has(path)) continue;
      const source = await Bun.file(join(REPO_ROOT, path)).text();
      const launches = source.match(/\[\s*(?:"bun"|process\.execPath)\s*,[^\]\n]*index\.ts[^\]\n]*\]/g) ?? [];
      offenders.push(...launches.filter((launch) => !launch.includes('"build"')).map((launch) => `${path}: ${launch}`));
    }
    expect(offenders).toEqual([]);
  });
});

describe("CLI routing cannot reach a live agent", () => {
  let cli: CliFixture;
  let live: CliFixture;
  let liveAgent: FixtureAgent;
  let liveBefore: Record<string, string>;
  let repo: string;
  let caller: FixtureAgent;
  let peer: FixtureAgent;
  let livePeer: FixtureAgent;
  let calls: BrokerCall[];
  /** What the observed failure inherited: a harness context that names the live agent. */
  let inheritedContext: Record<string, string>;

  beforeEach(async () => {
    live = await createCliFixture();
    liveAgent = await live.addAgent(await live.addRepo("live-repo"), "agent-live", { canSpawnChildren: true });
    livePeer = await live.addAgent(liveAgent.repoPath, "agent-peer", { manager: "agent-live" });
    await ensureSpawnBrokerDirs(liveAgent.agentDir);
    await writeHeartbeat(liveAgent);
    liveBefore = await snapshot(live.root);
    inheritedContext = {
      PWD: liveAgent.sessionCwd,
      OLDPWD: liveAgent.sessionCwd,
      CLAUDE_PROJECT_DIR: liveAgent.sessionCwd,
      CLAUDE_SESSION_ID: "live-session",
      TMUX: join(live.root, "tmux-socket,1,0"),
      TMUX_PANE: "%0",
    };

    cli = await createCliFixture();
    repo = await cli.addRepo("caller-repo");
    caller = await cli.addAgent(repo, "agent-caller", { canSpawnChildren: true });
    peer = await cli.addAgent(repo, "agent-peer", { manager: "agent-caller" });
    await Bun.write(join(repo, ".itsybitsy", "archive", "retired", "meta.json"), JSON.stringify({ id: "agent-gone" }));
    calls = [];
  });

  afterEach(async () => {
    await cli.cleanup();
    await live.cleanup();
  });

  const brokerRoutes: { args: string[]; op: string; expectArgs: (args: unknown[]) => void }[] = [
    {
      args: ["new-agent", "--type", "worker", "--name", "kid", "--effort", "high", "--manager", "agent-caller", "--no-worktree", "spawn", "this"],
      op: "newAgent",
      expectArgs: (args) => {
        expect(args[1]).toBe("spawn this");
        expect(args[2]).toMatchObject({ type: "worker", name: "kid", effort: "high", manager: "agent-caller", noWorktree: true });
      },
    },
    {
      args: ["send", "agent-peer", "hello", "peer"],
      op: "sendMessage",
      expectArgs: (args) => {
        expect((args[0] as Agent).id).toBe("agent-peer");
        expect(args[1]).toBe("hello peer");
        expect(args[2]).toEqual({ fromAgent: "agent-caller" });
      },
    },
    { args: ["retire", "agent-peer", "--force"], op: "retire", expectArgs: (args) => expect((args[0] as Agent).id).toBe("agent-peer") },
    {
      args: ["merge", "agent-peer", "--keep"],
      op: "merge",
      expectArgs: (args) => {
        expect((args[0] as Agent).id).toBe("agent-peer");
        expect(args[2]).toMatchObject({ keep: true });
      },
    },
    { args: ["rehire", "agent-gone"], op: "rehire", expectArgs: (args) => expect(args[0]).toBe("agent-gone") },
    { args: ["ask", "a", "question"], op: "askQuestion", expectArgs: (args) => expect(args.slice(1)).toEqual(["agent-caller", "a question"]) },
  ];

  test.each(brokerRoutes)("sandboxed $args.0 from an agent-shaped cwd uses only the fixture's queue", async ({ args, op, expectArgs }) => {
    const result = await withFixtureWatchdog(caller, fakeWatchdogDeps(calls, repo), () =>
      cli.run(args, { cwd: caller.sessionCwd, sandboxed: true, env: inheritedContext }));

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`fake ${op} done`);
    expect(result.actions).toEqual([]); // the broker, not the direct path
    expect(calls.map((call) => call.op)).toEqual([op]);
    expectArgs(calls[0]!.args);
    expect(await queueEntries(caller)).toEqual([]);
    expect(await snapshot(live.root)).toEqual(liveBefore);
  });

  const deniedProcessProbe = { pid: 500, parents: [], identityCurrent: false, denyProcessProbe: true };

  test.each(["directory", "file"])("sandboxed new-agent reaches its watchdog when Seatbelt denies realpath of the registered root and ps (parent .git %s)", async (parentGit) => {
    if (parentGit === "file") {
      // Replace the standard fixture's stub with Git's actual separate admin
      // directory and reciprocal pointers. Git also uses this layout for submodules.
      await rm(join(repo, ".git"), { recursive: true });
      await rm(join(caller.sessionCwd, ".git"));
      const runGit = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], {
          cwd: repo, env: { PATH: process.env.PATH, HOME: cli.home, GIT_CONFIG_NOSYSTEM: "1" },
          stdout: "pipe", stderr: "pipe",
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
      };
      runGit("init", "-q", "--separate-git-dir", join(cli.root, "git-admin"));
      runGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
      runGit("worktree", "add", "--detach", caller.sessionCwd);
      expect((await stat(join(repo, ".git"))).isFile()).toBe(true);
    }
    // A readable unrelated record would make the old caller lookup invoke ps
    // after it dropped the inaccessible registered root.
    const other = await cli.addRepo("other-repo");
    await cli.addAgent(other, "agent-shared", { worktree: false, claude_pid: "300" });
    const cwd = join(caller.sessionCwd, "src");
    await mkdir(cwd);
    const result = await withFixtureWatchdog(caller, fakeWatchdogDeps(calls, repo), () =>
      cli.run(["new-agent", "--spawned-by", caller.id, "nested task"], {
        cwd, sandboxed: true, deniedRepoRoot: repo, ancestry: deniedProcessProbe,
      }));

    expect(result).toMatchObject({ exitCode: 0, stdout: "fake newAgent done\n", stderr: "", actions: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      op: "newAgent", args: [repo, "nested task", {
        _cwd: caller.sessionCwd,
        _trustedCaller: { agentDir: caller.agentDir, repoPath: repo, meta: { id: caller.id } },
      }],
    });
    expect(await queueEntries(caller)).toEqual([]);
    expect(await snapshot(live.root)).toEqual(liveBefore);
  });

  test("a direct spawn keeps its agent attribution when the Git backlink is unavailable", async () => {
    await rm(join(repo, ".git", "worktrees", caller.id, "gitdir"));
    const result = await cli.run(["new-agent", "direct task"], {
      cwd: caller.sessionCwd, actions: { newAgent: "record" },
    });
    expect(result).toMatchObject({ exitCode: 0, actions: [
      { name: "newAgent", args: [repo, "direct task", { _trustedCaller: { agentDir: caller.agentDir } }] },
    ] });
  });

  test.each([
    { damage: "mismatched backlink", error: "no registered Git worktree or verified process ancestry" },
    { damage: "unregistered checkout", error: "no registered Git worktree or verified process ancestry" },
    { damage: "conflicting launch hint", error: "checkout conflicts with the agent launch directory" },
  ])("an unreadable repo root with $damage gives new-agent no watchdog authority", async ({ damage, error }) => {
    if (damage === "mismatched backlink") {
      await Bun.write(join(repo, ".git", "worktrees", caller.id, "gitdir"), `${join(peer.sessionCwd, ".git")}\n`);
    } else if (damage === "unregistered checkout") {
      await cli.writeRegistry({ repos: [] });
    }
    // Leave both destinations live, so accidentally picking either would
    // complete the request and be recorded instead of failing at a heartbeat.
    const deps = fakeWatchdogDeps(calls, repo);
    const result = await withFixtureWatchdog(peer, deps, () => withFixtureWatchdog(caller, deps, () =>
      cli.run(["new-agent", "must not spawn"], {
        cwd: caller.sessionCwd, sandboxed: true, deniedRepoRoot: repo, ancestry: deniedProcessProbe,
        env: { IB_AGENT_DIR: damage === "conflicting launch hint" ? peer.agentDir : caller.agentDir },
      })));

    expect(result).toMatchObject({ exitCode: 1, actions: [] });
    expect(result.stderr).toContain(error);
    expect(calls).toEqual([]);
    expect(await queueEntries(caller)).toEqual([]);
    expect(await queueEntries(peer)).toEqual([]);
  });

  test.each([
    { hint: "IB_AGENT_DIR", denyRoot: true },
    { hint: "CODEX_THREAD_ID", denyRoot: true },
    { hint: "IB_AGENT_DIR", denyRoot: false },
  ])("ps denial from an unverified worktree cannot select a different live watchdog with $hint (root denied=$denyRoot)", async ({ hint, denyRoot }) => {
    const otherRepo = await cli.addRepo("other-repo");
    const session = crypto.randomUUID();
    const alternate = await cli.addAgent(otherRepo, "agent-alternate", {
      model: "codex:test", codex_session_id: session, canSpawnChildren: true,
      claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000),
    });
    await Bun.write(join(repo, ".git", "worktrees", caller.id, "gitdir"), `${join(peer.sessionCwd, ".git")}\n`);
    const deps = fakeWatchdogDeps(calls, otherRepo);
    const result = await withFixtureWatchdog(alternate, deps, () => withFixtureWatchdog(caller, deps, () =>
      cli.run(["new-agent", "must not spawn"], {
        cwd: caller.sessionCwd, sandboxed: true, deniedRepoRoot: denyRoot ? repo : undefined, ancestry: deniedProcessProbe,
        env: { [hint]: hint === "IB_AGENT_DIR" ? alternate.agentDir : session },
      })));

    expect(result).toMatchObject({ exitCode: 1, actions: [] });
    expect(result.stderr).toContain("no registered Git worktree or verified process ancestry");
    expect(result.stderr).toContain("fixture denied ps");
    expect(calls).toEqual([]);
    expect(await queueEntries(caller)).toEqual([]);
    expect(await queueEntries(alternate)).toEqual([]);
  });

  const directRoutes: { args: string[]; action: CliActionName }[] = [
    { args: ["new-agent", "spawn this"], action: "newAgent" },
    { args: ["send", "agent-peer", "hello peer"], action: "sendMessage" },
    { args: ["retire", "agent-peer"], action: "retireAgent" },
    { args: ["merge", "agent-peer"], action: "mergeAgent" },
    { args: ["rehire", "agent-gone"], action: "rehireAgent" },
    { args: ["ask", "a question"], action: "askQuestion" },
  ];

  test.each(directRoutes)("unsandboxed $args.0 from an agent-shaped cwd takes the direct path", async ({ args, action }) => {
    await writeHeartbeat(caller);
    const result = await cli.run(args, { cwd: caller.sessionCwd, env: inheritedContext, actions: { [action]: "record" } });

    expect(result.exitCode).toBe(0);
    expect(result.actions.map((recorded) => recorded.name)).toEqual([action]);
    expect(await queueEntries(caller)).toEqual([]);
    expect(await snapshot(live.root)).toEqual(liveBefore);
  });

  test("the observed failure, on sentinel data: the route follows the account registry, whatever HOME says", async () => {
    // What the old helper did: launch from the agent's worktree and override HOME.
    // The sentinel really does receive the request, which is why a temporary HOME
    // was never enough, and why the assertions above can be trusted.
    const result = await withFixtureWatchdog(liveAgent, fakeWatchdogDeps(calls, liveAgent.repoPath), () =>
      cli.run(["new-agent", "accidental spawn"], {
        cwd: liveAgent.sessionCwd, accountHome: live.home, sandboxed: true, env: inheritedContext,
      }));

    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => call.op)).toEqual(["newAgent"]);
    const opts = calls[0]!.args[2] as { _trustedCaller: { agentDir: string; meta: { id: string } } };
    expect(opts._trustedCaller.agentDir).toBe(liveAgent.agentDir);
    expect(opts._trustedCaller.meta.id).toBe("agent-live");
    // HOME was the fixture's, with no sign of the live repo in its registry.
    expect(await Bun.file(join(cli.home, ".itsybitsy", "repos.json")).text()).not.toContain("live-repo");
    expect(await queueEntries(caller)).toEqual([]);
    // And the snapshot every other test compares does notice this traffic.
    expect(await snapshot(live.root)).not.toEqual(liveBefore);
  });

  test("a run that outlives its deadline is killed and reported", async () => {
    await writeHeartbeat(caller); // looks alive, but nobody serves the queue
    await expect(
      cli.run(["retire", "agent-peer"], { cwd: caller.sessionCwd, sandboxed: true, timeoutMs: 500 }),
    ).rejects.toThrow("did not finish within 500ms");
    expect(await snapshot(live.root)).toEqual(liveBefore);
  });

  describe("permissions on the broker route", () => {
    test.each([
      { args: ["new-agent", "--model", "claude:opus", "x"], message: "cannot pass --model" },
      { args: ["new-agent", "--repo", "caller-repo", "x"], message: "--repo is not supported inside the sandbox" },
      { args: ["new-agent", "--spawned-by", "agent-x", "x"], message: "drop --spawned-by" },
      { args: ["send", "--from", "agent-other", "agent-peer", "x"], message: "drop --from" },
      { args: ["ask", "--id", "agent-peer", "x"], message: "drop --id" },
    ])("the client refuses `ib $args.0 $args.1` before anything is queued", async ({ args, message }) => {
      await writeHeartbeat(caller);
      const result = await cli.run([...args], { cwd: caller.sessionCwd, sandboxed: true });
      expect(result.stderr).toContain(message);
      expect(result.exitCode).toBe(1);
      expect(result.actions).toEqual([]);
      expect(await queueEntries(caller)).toEqual([]);
    });

    test("a sandboxed shell that is not an agent cannot spawn: there is no watchdog to ask", async () => {
      const result = await cli.run(["new-agent", "x"], { sandboxed: true });
      expect(result.stderr).toContain("this shell is not inside a registered agent");
      expect(result.exitCode).toBe(1);
    });

    test("a request the watchdog's seal check rejects does nothing", async () => {
      const deps = fakeWatchdogDeps(calls, repo, {
        verifySeal: async () => ({ ok: false, field: "canSpawnChildren", reason: "edited" }),
      });
      const result = await withFixtureWatchdog(caller, deps, () =>
        cli.run(["new-agent", "x"], { cwd: caller.sessionCwd, sandboxed: true }));
      expect(result.stderr).toContain("does not match its sealed record (canSpawnChildren)");
      expect(result.exitCode).toBe(1);
      expect(calls).toEqual([]);
    });

    test("the real lifecycle rule lets a manager retire its child, and nobody else", async () => {
      const deps = (() => {
        const base = fakeWatchdogDeps(calls, repo);
        return { ...base, lifecycle: { ...base.lifecycle, authorize: undefined } };
      })();
      await cli.addAgent(repo, "agent-stranger", { manager: "agent-someone-else" });

      const denied = await withFixtureWatchdog(caller, deps, () =>
        cli.run(["retire", "agent-stranger"], { cwd: caller.sessionCwd, sandboxed: true }));
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).not.toBe("");
      expect(calls).toEqual([]);

      const allowed = await withFixtureWatchdog(caller, deps, () =>
        cli.run(["retire", "agent-peer"], { cwd: caller.sessionCwd, sandboxed: true }));
      expect(allowed.exitCode).toBe(0);
      expect(calls.map((call) => call.op)).toEqual(["retire"]);
    });
  });

  describe("local CLI actor", () => {
    const ancestry = { pid: 5000, parents: [[5000, 4242], [4242, 1]] as [number, number][], identityCurrent: true };
    const processMeta = { claude_pid: "4242", claude_pid_epoch: 1_700_000_000 };

    test.each([
      ["send", "--from", "agent-peer", "@system", "hello"],
      ["ask", "--id", "agent-peer", "question"],
      ["log", "--id", "agent-peer", "note"],
      ["new-agent", "--spawned-by", "agent-peer", "task"],
    ].map(args => ({ command: args[0], args })))("direct $command rejects a different agent before dispatch", async ({ args }) => {
      const result = await cli.run(args, { cwd: caller.sessionCwd });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("drop " + args[1]);
      expect(result.actions).toEqual([]);
    });

    test.each([true, false])("send, ask and spawn use the same agent (worktree=%s)", async worktree => {
      const actor = await cli.addAgent(repo, "manager", { ...processMeta, worktree, canSpawnChildren: true });
      const opts = { cwd: actor.sessionCwd, ancestry };
      const send = await cli.run(["send", peer.id, "hi"], { ...opts, actions: { sendMessage: "record" } });
      expect(send.actions[0]?.args[2]).toEqual({ fromAgent: actor.id });
      const ask = await cli.run(["ask", "question"], { ...opts, actions: { askQuestion: "record" } });
      expect(ask.actions[0]?.args).toEqual([repo, actor.id, "question"]);
      const spawn = await cli.run(["new-agent", "task"], { ...opts, actions: { newAgent: "record" } });
      expect(spawn.actions[0]?.args).toMatchObject([repo, "task", { _trustedCaller: { repoPath: repo, meta: { id: actor.id } } }]);
    });

    test("a sandboxed Codex manager spawning from scratch with ps denied reaches its own watchdog", async () => {
      const manager = await cli.addAgent(repo, "codex-manager", {
        model: "codex:test", canSpawnChildren: true, claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000),
      });
      const result = await withFixtureWatchdog(manager, fakeWatchdogDeps(calls, repo), () =>
        cli.run(["new-agent", "child task"], {
          cwd: cli.cwd, sandboxed: true, env: { IB_AGENT_DIR: manager.agentDir }, ancestry: { ...ancestry, denyProcessProbe: true },
        }));
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.actions).toEqual([]);
      expect(calls).toMatchObject([{ op: "newAgent", args: [repo, "child task", {
        _trustedCaller: { repoPath: repo, agentDir: manager.agentDir, meta: { id: manager.id, canSpawnChildren: true } },
      }] }]);
    });

    test("a worktree agent that moved to a scratch cwd retains its sender id", async () => {
      const actor = await cli.addAgent(repo, "scratch-worker", processMeta);
      const result = await cli.run(["send", peer.id, "hi"], { ancestry, actions: { sendMessage: "record" } });
      expect(result.actions[0]?.args[2]).toEqual({ fromAgent: actor.id });
    });

    test("a Codex agent sending from scratch with ps denied retains its queue attribution", async () => {
      const sessionId = crypto.randomUUID();
      const actor = await cli.addAgent(repo, "codex-worker", {
        model: "codex:test", codex_session_id: sessionId, claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000),
      });
      await writeHeartbeat(peer);
      const result = await cli.run(["send", peer.id, "from scratch"], {
        env: { CODEX_THREAD_ID: sessionId }, ancestry: { ...ancestry, denyProcessProbe: true }, actions: { sendMessage: "real" },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const queue = Bun.file(join(cli.home, ".itsybitsy/agents", peer.id, "outbox.jsonl"));
      expect(JSON.parse(await queue.text())).toMatchObject({ fromAgent: actor.id, message: "from scratch" });
    });

    test("an agy launch keeps its repo and sender in a shared checkout and scratch with ps denied", async () => {
      const live = { claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000) };
      const agent = await cli.addAgent(repo, "agy-worker", { ...live, worktree: false, model: "agy:default" });
      const thread = crypto.randomUUID();
      await cli.addAgent(await cli.addRepo("other"), "codex-worker", { ...live, model: "codex:test", codex_session_id: thread });
      await writeHeartbeat(peer);
      for (const cwd of [repo, cli.cwd]) {
        const result = await cli.run(["send", peer.id, cwd], {
          cwd, env: { IB_AGENT_DIR: agent.agentDir, CODEX_THREAD_ID: thread },
          ancestry: { ...ancestry, denyProcessProbe: true }, actions: { sendMessage: "real" },
        });
        expect(result.exitCode, result.stderr).toBe(0);
      }
      const queue = await Bun.file(join(cli.home, ".itsybitsy/agents", peer.id, "outbox.jsonl")).text();
      expect(queue.trim().split("\n").map(line => JSON.parse(line))).toMatchObject([
        { fromAgent: agent.id, message: repo }, { fromAgent: agent.id, message: cli.cwd },
      ]);
    });

    test("a legacy Claude session hint cannot identify a Codex agent", async () => {
      const session = crypto.randomUUID();
      await cli.addAgent(repo, "codex-worker", {
        model: "codex:test", session_id: session, claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000),
      });
      const result = await cli.run(["send", peer.id, "notice"], {
        env: { CLAUDE_SESSION_ID: session }, ancestry: { ...ancestry, denyProcessProbe: true }, actions: { sendMessage: "record" },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.actions[0]?.args[2]).toEqual({ fromAgent: "" });
    });

    test("an agent launch keeps its identity in a detached personal tmux process tree", async () => {
      const agent = await cli.addAgent(repo, "nested", {
        claude_pid: String(process.pid), claude_pid_epoch: Math.floor(Date.now() / 1000),
      });
      const result = await cli.run(["send", "--from", peer.id, peer.id, "notice"], {
        cwd: agent.sessionCwd, env: { IB_AGENT_DIR: agent.agentDir, TMUX: "/tmp/fixture,1,0", TMUX_PANE: "%1" },
        ancestry: { ...ancestry, terminal: "tmux", tmuxSession: "nested-shells" },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("drop --from");
    });

    test("a dotted coordinator can bootstrap write-pid and report to @system", async () => {
      const dotted = await cli.addAgent(await cli.addRepo("project.dev"), "project.dev", { worktree: false, agentType: "repo-coordinator" });
      const pid = await cli.run(["write-pid", dotted.id, "4242"], { cwd: dotted.repoPath });
      expect(pid.exitCode, pid.stderr).toBe(0);
      expect(await Bun.file(join(dotted.agentDir, "meta.json")).json()).toMatchObject({ claude_pid: "4242", claude_pid_epoch: expect.any(Number) });
      const result = await cli.run(["send", "@system", "status"], { cwd: dotted.repoPath, ancestry, actions: { sendToSystemCoordinator: "record" } });
      expect(result.actions[0]?.args).toEqual(["status", { fromAgent: dotted.id }]);
    });

    test("a shared agent is recorded in both the team creation audit and channel history", async () => {
      const actor = await cli.addAgent(repo, "shared", { ...processMeta, worktree: false });
      const opts = { cwd: repo, ancestry };
      const create = await cli.run(["team", "create", "room"], opts);
      expect(create.exitCode, create.stderr).toBe(0);
      const teamDir = join(cli.home, ".itsybitsy/teams");
      expect(await Bun.file(join(teamDir, "room.log")).text()).toContain("team created by " + actor.id);
      const send = await cli.run(["send", "@room", "hello"], { ...opts, actions: { teamSend: "real" } });
      expect(send.exitCode, send.stderr).toBe(0);
      const history = (await Bun.file(join(teamDir, "room.channel.jsonl")).text()).trim().split("\n");
      expect(JSON.parse(history.at(-1)!)).toMatchObject({ fromAgent: actor.id, message: "hello" });
    });

    test("ask and log accept self nicknames and qualified addresses and reject another repo's same ID", async () => {
      const self = await cli.addAgent(repo, "manager", { nickname: "captain" });
      const other = await cli.addRepo("other");
      await cli.addAgent(other, self.id);
      const opts = { cwd: self.sessionCwd, actions: { askQuestion: "record" as const } };
      for (const id of ["captain", "@caller-repo/manager"]) {
        const ask = await cli.run(["ask", "--id", id, "question"], opts);
        expect(ask.actions[0]?.args).toEqual([repo, self.id, "question"]);
        const log = await cli.run(["log", "--id", id, id], opts);
        expect(log.exitCode, log.stderr).toBe(0);
        expect(await Bun.file(join(self.agentDir, "agent.log")).text()).toContain(id);
      }
      for (const cmd of ["ask", "log"]) {
        const denied = await cli.run([cmd, "--id", "@other/manager", "wrong repo"], opts);
        expect(denied.exitCode).toBe(1);
        expect(denied.stderr).toContain("drop --id");
      }
    });

    test.each([false, true])("a human in an agent checkout can attribute commands and create a team (tmux=%s)", async tmux => {
      const opts = {
        cwd: caller.sessionCwd,
        env: tmux ? { TMUX: "/tmp/fixture,1,0", TMUX_PANE: "%1" } : undefined,
        ancestry: { ...ancestry, terminal: tmux ? "tmux" as const : "human" as const, tmuxSession: tmux ? "my-shells" : undefined },
      };
      const send = await cli.run(["send", peer.id, "--from", "@watchdog", "notice"], { ...opts, actions: { sendMessage: "record" } });
      expect(send.actions[0]?.args[2]).toEqual({ fromAgent: "@watchdog" });
      const ask = await cli.run(["ask", "--id", peer.id, "question"], { ...opts, actions: { askQuestion: "record" } });
      expect(ask.actions[0]?.args).toEqual([repo, peer.id, "question"]);
      const log = await cli.run(["log", "--id", peer.id, "human note"], opts);
      expect(log.exitCode, log.stderr).toBe(0);
      expect(await Bun.file(join(peer.agentDir, "agent.log")).text()).toContain("human note");
      const spawn = await cli.run(["new-agent", "--spawned-by", peer.id, "task"], { ...opts, actions: { newAgent: "record" } });
      expect(spawn.actions[0]?.args[2]).toMatchObject({ _trustedCaller: null, spawnedBy: { agent_id: peer.id } });
      const team = await cli.run(["team", "create", "room"], opts);
      expect(team.exitCode, team.stderr).toBe(0);
      expect(await Bun.file(join(cli.home, ".itsybitsy/teams/room.log")).text()).toContain("team created by user");
    });

    test("a human in a personal tmux session can use --from when another registered repo is unreadable", async () => {
      const other = await cli.addRepo("unreadable");
      await chmod(other, 0);
      try {
        const result = await cli.run(["send", "--from", "@watchdog", peer.id, "notice"], {
          cwd: caller.sessionCwd, env: { TMUX: "/tmp/fixture,1,0", TMUX_PANE: "%1" },
          ancestry: { ...ancestry, terminal: "tmux", tmuxSession: "personal" }, actions: { sendMessage: "record" },
        });
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.actions[0]?.args[2]).toEqual({ fromAgent: "@watchdog" });
      } finally {
        await chmod(other, 0o700);
      }
    });

    test.each([false, true])("a nested personal tmux session cannot unlock an agent's --from (ps denied=%s)", async denyProcessProbe => {
      const result = await cli.run(["send", "--from", peer.id, peer.id, "notice"], {
        cwd: caller.sessionCwd, env: { TMUX: "/tmp/fixture,1,0", TMUX_PANE: "%1" },
        ancestry: { ...ancestry, terminal: "agent", tmuxSession: "nested-shells", denyProcessProbe },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("drop --from");
      expect(result.actions).toEqual([]);
    });

    test.each([
      { pane: "sibling window", flag: [], expected: "" },
      { pane: "sibling window", flag: ["--from", "@watchdog"], expected: "@watchdog" },
      { pane: "agent launch pane", flag: [], expected: "agent-caller" },
    ])("a send from the $pane with $flag queues the correct sender", async ({ pane, flag, expected }) => {
      const sibling = pane === "sibling window";
      await writeHeartbeat(peer);
      const result = await cli.run(["send", ...flag, peer.id, "hello"], {
        cwd: caller.sessionCwd, env: { TMUX: "/tmp/fixture,1,0", TMUX_PANE: sibling ? "%2" : "%1" },
        ancestry: { ...ancestry, terminal: "tmux", tmuxSession: "ib-fixture-agent-caller",
          paneStartCommand: sibling ? "" : join(caller.agentDir, "start.sh") },
        actions: { sendMessage: "real" },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const queue = Bun.file(join(cli.home, ".itsybitsy/agents", peer.id, "outbox.jsonl"));
      expect(JSON.parse(await queue.text())).toMatchObject({ message: "hello", fromAgent: expected });
    });

    test.each(["ib-fixture-agent-caller", "itsybitsy-deadbeef-agent-caller"])("a managed tmux session %s retains agent attribution", async tmuxSession => {
      const deny = await cli.run(["log", "--id", peer.id, "note"], {
        cwd: caller.sessionCwd, env: { TMUX: "/tmp/fixture,1,0", TMUX_PANE: "%1" }, ancestry: { ...ancestry, terminal: "tmux", tmuxSession, paneStartCommand: join(caller.agentDir, "start.sh") },
      });
      expect(deny.stderr).toContain("drop --id");
    });

    test("a human terminal keeps local --from and the system pane keeps its own label", async () => {
      const actions = { sendMessage: "record" as const };
      const human = await cli.run(["send", "--from", "@watchdog", peer.id, "notice"], { actions, ancestry: { ...ancestry, terminal: "human" } });
      expect(human.actions[0]?.args[2]).toEqual({ fromAgent: "@watchdog" });
      const inCheckout = await cli.run(["send", "--from", "@watchdog", peer.id, "notice"], {
        cwd: caller.sessionCwd, actions, ancestry: { ...ancestry, terminal: "human" },
      });
      expect(inCheckout.actions[0]?.args[2]).toEqual({ fromAgent: "@watchdog" });
      const system = await cli.run(["send", peer.id, "notice"], { actions, ancestry: { pid: 300, parents: [[300, 200], [200, 1]], identityCurrent: true, systemPanePid: 200 } });
      expect(system.actions[0]?.args[2]).toEqual({ fromAgent: "@system" });
    });

    test("local send and spawn recognize the system launch pane without remote registration", async () => {
      const systemAncestry = {
        pid: 300,
        parents: [[300, 250], [250, 200], [200, 1]] as [number, number][],
        identityCurrent: true,
        localSystemPanePid: 200,
        systemClaudePid: 250,
      };
      const send = await cli.run(["send", peer.id, "notice"], {
        actions: { sendMessage: "record" }, ancestry: systemAncestry,
      });
      expect(send.exitCode, send.stderr).toBe(0);
      expect(send.actions[0]?.args[2]).toEqual({ fromAgent: "@system" });

      const spawn = await cli.run(["new-agent", "prompt"], {
        actions: { newAgent: "record" }, ancestry: systemAncestry,
      });
      expect(spawn.exitCode, spawn.stderr).toBe(0);
      expect(spawn.actions[0]?.args[2]).toMatchObject({ spawnedBy: { agent_id: "@system", repo_path: null } });
    });
  });

  describe("when the watchdog is not live", () => {
    test.each([
      { args: ["new-agent", "x"], message: "the watchdog for 'agent-caller' is not running" },
      { args: ["retire", "agent-peer"], message: "the watchdog for 'agent-caller' is not running" },
      { args: ["ask", "x"], message: "the watchdog for 'agent-caller' is not running" },
    ])("`ib $args.0` fails at once and queues nothing", async ({ args, message }) => {
      const result = await cli.run([...args], { cwd: caller.sessionCwd, sandboxed: true });
      expect(result.stderr).toContain(message);
      expect(result.exitCode).toBe(1);
      expect(result.actions).toEqual([]);
      expect(await queueEntries(caller)).toEqual([]);
    });

    test("`ib send` falls back to the direct path", async () => {
      const result = await cli.run(["send", "agent-peer", "hello"], {
        cwd: caller.sessionCwd,
        sandboxed: true,
        actions: { sendMessage: "record" },
      });
      expect(result.exitCode).toBe(0);
      expect(result.actions.map((recorded) => recorded.name)).toEqual(["sendMessage"]);
      expect(await queueEntries(caller)).toEqual([]);
    });
  });

  describe("who is routed", () => {
    test("a send to the caller itself stays direct", async () => {
      await writeHeartbeat(caller);
      const result = await cli.run(["send", "agent-caller", "note to self"], {
        cwd: caller.sessionCwd,
        sandboxed: true,
        actions: { sendMessage: "record" },
      });
      expect(result.actions.map((recorded) => recorded.name)).toEqual(["sendMessage"]);
      expect(await queueEntries(caller)).toEqual([]);
    });

    test("a sandboxed shell that is not an agent runs lifecycle commands directly", async () => {
      const result = await cli.run(["retire", "agent-peer"], { sandboxed: true, actions: { retireAgent: "record" } });
      expect(result.actions.map((recorded) => recorded.name)).toEqual(["retireAgent"]);
    });

    test("an authorized native Codex manager runs lifecycle commands directly but still spawns through the broker", async () => {
      const disabled = await cli.addAgent(repo, "agent-disabled", {
        model: "codex:gpt-5.1-codex", sandbox: { enabled: false },
      });
      const child = await cli.addAgent(repo, "agent-native-child", { manager: disabled.id });
      const retire = await cli.run(["retire", child.id], {
        cwd: disabled.sessionCwd,
        sandboxed: true,
        actions: { retireAgent: "record" },
      });
      expect(retire.actions.map(action => action.name)).toEqual(["retireAgent"]);
      expect(retire.actions[0]?.args[0]).toMatchObject({ id: child.id });

      const spawn = await withFixtureWatchdog(disabled, fakeWatchdogDeps(calls, repo), () =>
        cli.run(["new-agent", "x"], { cwd: disabled.sessionCwd, sandboxed: true }));
      expect(spawn.exitCode).toBe(0);
      expect(spawn.actions).toEqual([]);
      expect(calls.map((call) => call.op)).toEqual(["newAgent"]);
    });
  });

  describe("process ancestry with a registered shared-checkout agent", () => {
    const CLI_PID = 4242;
    const ownAncestry = { pid: 5000, parents: [[5000, CLI_PID], [CLI_PID, 1]] as [number, number][], identityCurrent: true };
    let shared: FixtureAgent;

    beforeEach(async () => {
      shared = await cli.addAgent(repo, "agent-shared", {
        worktree: false,
        claude_pid: String(CLI_PID),
        claude_pid_epoch: 1_700_000_000,
      });
    });

    test("the real caller check finds the shared-checkout agent through the fixture registry and ancestry", async () => {
      // Only the fixture's HOME has this record: if the driver read the OS account's
      // registry, or the real ancestry, this caller would look human and nuke would run.
      const result = await cli.run(["nuke", "agent-peer"], { cwd: repo, ancestry: ownAncestry, actions: { nukeAgent: "record" } });
      expect(result.stderr).toContain("'agent-shared' cannot run 'ib nuke'");
      expect(result.exitCode).toBe(1);
      expect(result.actions).toEqual([]);
    });

    test("nuke refuses a sandboxed worktree agent calling from scratch", async () => {
      const worktreePid = CLI_PID + 1;
      const worktree = await cli.addAgent(repo, "agent-worktree", {
        claude_pid: String(worktreePid),
        claude_pid_epoch: 1_700_000_000,
      });
      const result = await cli.run(["nuke", "agent-peer"], {
        cwd: cli.cwd,
        sandboxed: true,
        ancestry: { pid: 5000, parents: [[5000, worktreePid], [worktreePid, 1]], identityCurrent: true },
        actions: { nukeAgent: "record" },
      });
      expect(result.stderr).toContain(`'${worktree.id}' cannot run 'ib nuke'`);
      expect(result).toMatchObject({ exitCode: 1, actions: [], violations: [] });
    });

    test("a human can nuke despite an unrelated corrupt agent record", async () => {
      const corrupt = await cli.addAgent(repo, "agent-corrupt");
      await Bun.write(join(corrupt.agentDir, "meta.json"), "{");
      const result = await cli.run(["nuke", "agent-peer"], {
        cwd: repo,
        ancestry: { pid: 5000, parents: [[5000, 1]], identityCurrent: true },
        actions: { nukeAgent: "record" },
      });
      expect(result.exitCode).toBe(0);
      expect(result.actions.map((recorded) => recorded.name)).toEqual(["nukeAgent"]);
    });

    test("a process whose identity changed fails closed", async () => {
      const result = await cli.run(["nuke", "agent-peer"], {
        cwd: repo,
        ancestry: { ...ownAncestry, identityCurrent: false },
        actions: { nukeAgent: "record" },
      });
      expect(result.stderr).toContain("cannot verify caller");
      expect(result.exitCode).toBe(1);
      expect(result.actions).toEqual([]);
    });

    test("sandboxed, it spawns through its own queue and runs lifecycle commands directly", async () => {
      const spawn = await withFixtureWatchdog(shared, fakeWatchdogDeps(calls, repo), () =>
        cli.run(["new-agent", "x"], { cwd: repo, sandboxed: true, ancestry: ownAncestry }));
      expect(spawn.exitCode).toBe(0);
      expect(calls.map((call) => call.op)).toEqual(["newAgent"]);

      const child = await cli.addAgent(repo, "agent-shared-child", { manager: shared.id });
      const retire = await cli.run(["retire", child.id], {
        cwd: repo,
        sandboxed: true,
        ancestry: ownAncestry,
        actions: { retireAgent: "record" },
      });
      expect(retire).toMatchObject({ exitCode: 0, violations: [] });
      expect(retire.actions.map((recorded) => recorded.name)).toEqual(["retireAgent"]);
      expect(retire.actions[0]?.args[0]).toMatchObject({ id: child.id, storageDir: child.agentDir });
    });

    test("an unforeseen ancestry read is a violation, not a guess", async () => {
      const result = await cli.run(["nuke", "agent-peer"], { cwd: repo, expectViolations: true, actions: { nukeAgent: "record" } });
      expect(result.violations.map((violation) => violation.kind)).toEqual(["process-ancestry"]);
      expect(result.stderr).toContain("cannot verify caller");
      expect(result.exitCode).toBe(1);
      expect(result.actions).toEqual([]);
    });
  });

  describe("the real send handler writes only the fixture's outbox", () => {
    // The routes above stop at a recorded sendMessage or a fake watchdog handler,
    // and the driver does not guard file writes, so only these tests can see where
    // the real handler's queue write lands. A recipient with a live watchdog gets
    // its message queued and nothing typed: sendMessage leaves delivery to it.
    const RECIPIENT = "agent-peer";

    const outboxFile = (home: string, id: string) => join(home, ".itsybitsy", "agents", id, "outbox.jsonl");
    const readOutboxRecords = async (home: string, id: string) =>
      (await readFile(outboxFile(home, id), "utf-8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

    beforeEach(async () => {
      for (const home of [cli.home, live.home]) await Bun.write(join(home, ".itsybitsy", "machine-name"), "studio");
      // The live recipient has the same id and already has a queue: a write that
      // followed the id, or a HOME it should not have, changes these bytes.
      await Bun.write(
        outboxFile(live.home, RECIPIENT),
        `${JSON.stringify({ id: "sentinel", message: "live message", fromAgent: "agent-live", raw: false, enqueuedAtMs: 1 })}\n`,
      );
      liveBefore = await snapshot(live.root);
    });

    test("direct: queues for the recipient as the cwd's agent, with no broker request", async () => {
      const recipientMeta = await readFile(join(peer.agentDir, "meta.json"), "utf-8");
      const deps = fakeWatchdogDeps(calls, repo);
      // The caller's watchdog is live too, so a wrong turn into the broker would be served and seen.
      const result = await withFixtureWatchdog(caller, deps, () => withFixtureWatchdog(peer, deps, () =>
        cli.run(["send", RECIPIENT, "real", "delivery"], {
          cwd: caller.sessionCwd,
          env: inheritedContext,
          actions: { sendMessage: "real" },
        })));

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.actions).toEqual([]);
      expect(await readOutboxRecords(cli.home, RECIPIENT)).toEqual([
        expect.objectContaining({ message: "real delivery", fromAgent: "agent-caller", raw: false }),
      ]);
      expect(await readdir(join(cli.home, ".itsybitsy", "agents"))).toEqual([RECIPIENT]);
      expect(calls).toEqual([]);
      expect(await queueEntries(caller)).toEqual([]);
      expect(await queueEntries(peer)).toEqual([]);
      expect(await readFile(join(peer.agentDir, "meta.json"), "utf-8")).toBe(recipientMeta);
      expect(await snapshot(live.root)).toEqual(liveBefore);
    });

    test("sandboxed with no live watchdog: falls back to the direct path, reusing the message it read", async () => {
      // The broker reads stdin before it finds no watchdog; a second read would be empty.
      const result = await withFixtureWatchdog(peer, fakeWatchdogDeps(calls, repo), () =>
        cli.run(["send", RECIPIENT], {
          cwd: caller.sessionCwd,
          sandboxed: true,
          stdin: "from stdin\n",
          env: inheritedContext,
          actions: { sendMessage: "real" },
        }));

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(await readOutboxRecords(cli.home, RECIPIENT)).toEqual([
        expect.objectContaining({ message: "from stdin", fromAgent: "agent-caller" }),
      ]);
      expect(calls).toEqual([]);
      expect(await queueEntries(caller)).toEqual([]);
      expect(await snapshot(live.root)).toEqual(liveBefore);
    });

    test("sandboxed self-send: stays direct even with a live watchdog, and queues for the caller", async () => {
      const result = await withFixtureWatchdog(caller, fakeWatchdogDeps(calls, repo), () =>
        cli.run(["send", caller.id, "note to self"], {
          cwd: caller.sessionCwd,
          sandboxed: true,
          env: inheritedContext,
          actions: { sendMessage: "real" },
        }));

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(await readOutboxRecords(cli.home, caller.id)).toEqual([
        expect.objectContaining({ message: "note to self", fromAgent: caller.id }),
      ]);
      expect(calls).toEqual([]);
      expect(await queueEntries(caller)).toEqual([]);
      expect(await snapshot(live.root)).toEqual(liveBefore);
    });

    test("with no live watchdog on the recipient, the send fails honestly: no real tmux, message still queued", async () => {
      // The sender becomes the drainer, asks tmux whether the session exists, and
      // a fixture has no tmux server. Any other tmux command would make the runner throw.
      const bin = join(cli.root, "bin");
      const marker = join(cli.root, "tmux-ran");
      await mkdir(bin);
      await Bun.write(join(bin, "tmux"), `#!/bin/sh\necho tmux >> '${marker}'\n`);
      await chmod(join(bin, "tmux"), 0o755);

      const result = await cli.run(["send", RECIPIENT, "no drainer"], {
        cwd: caller.sessionCwd,
        env: { ...inheritedContext, PATH: `${bin}:/usr/bin:/bin` },
        actions: { sendMessage: "real" },
      });

      expect(result.stderr).toContain("Agent 'agent-peer' is not running");
      expect(result.exitCode).toBe(1);
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await readOutboxRecords(cli.home, RECIPIENT)).toEqual([
        expect.objectContaining({ message: "no drainer", fromAgent: "agent-caller" }),
      ]);
      expect(await snapshot(live.root)).toEqual(liveBefore);
    });

    test("the control: the queue follows HOME, and the snapshot notices a write to it", async () => {
      const result = await withFixtureWatchdog(livePeer, fakeWatchdogDeps(calls, livePeer.repoPath), () =>
        cli.run(["send", RECIPIENT, "aimed at the sentinel"], {
          home: live.home,
          cwd: liveAgent.sessionCwd,
          actions: { sendMessage: "real" },
        }));

      expect(result.exitCode).toBe(0);
      expect((await readOutboxRecords(live.home, RECIPIENT)).map((record) => record.message)).toEqual([
        "live message",
        "aimed at the sentinel",
      ]);
      expect(await Bun.file(outboxFile(cli.home, RECIPIENT)).exists()).toBe(false);
      expect(await snapshot(live.root)).not.toEqual(liveBefore);
    });
  });

  describe("every CLI route stays inside the fixture", () => {
    /** Run forever, or take over the terminal; a test has no reason to launch them. */
    const NOT_SWEPT = new Set(["watch", "watchdog"]);
    const PEER = "agent-peer";
    const SELF = "agent-caller";
    /** `$ROOT` is the fixture root, `$AGENT` the caller's agent directory. */
    const ROUTES: string[][] = [
      ["add", "$ROOT"], ["clone", "https://fixture.invalid/owner/app"], ["remove", "caller-repo"],
      ["push", "caller-repo"], ["pull", "caller-repo"],
      ["notes", "show", "caller-repo"], ["notes", "set", "caller-repo", "x"], ["notes", "clear", "caller-repo"],
      ["list"], ["ls"], ["list-repos"], ["repos"], ["agents"], ["tree"], ["questions"], ["q"],
      ["state"], ["state", "--cleanup"], ["usage", "scan", "--json"], ["bounce"],
      ["generate-summary", "$AGENT"],
      ["sandbox-log-stream", "--predicate", "x"],
      ["sandbox-collector", "status"], ["sandbox-collector", "stop"], ["sandbox-collector", "restart"],
      ["sandbox-collector", "serve"],
      ["sandbox-collector", "attach", "--dir", "$ROOT/sandbox-log.abc", "--owner", "1", "--agent-log", "$ROOT/agent.log"],
      ...["sandbox-proxy", "sandbox-proxy-launch", "sandbox-proxy-stop"].map((command) => [
        command, "--port", "49152", "--domains", "$ROOT/domains.txt", "--log", "$ROOT/proxy.log",
        "--agent-log", "$ROOT/agent.log", "--pid-file", "$ROOT/proxy.pid", "--ready-file", "$ROOT/proxy.ready",
        ...(command === "sandbox-proxy-stop" ? ["--pid", "1"] : []),
      ]),
      ["write-proxy-pid", SELF, "1234", "4321"], ["write-pid", SELF, "1234"],
      ["look", PEER], ["info", PEER], ["diff", PEER], ["status", PEER],
      ["diff", "--stat"], ["status"],
      ["send", PEER, "x"], ["send", "@system", "x"], ["send", "@coordinator", "x"],
      ["nickname", PEER], ["nickname", PEER, "nick"],
      ["retire", PEER], ["rehire", PEER], ["nuke", PEER], ["merge-check", PEER], ["merge", PEER],
      ["sandbox", "refresh", PEER], ["sandbox", "refresh", "--all"],
      ["resume", PEER], ["respawn", PEER], ["restart", PEER], ["respawn-self", SELF],
      ["new-agent", "x"], ["new", "x"],
      ["ack"], ["ack", PEER], ["acknowledge", "q1"], ["ask", "q"], ["log", "msg"], ["parse-state"],
      ["hook-check-path", SELF], ["hook-status", SELF], ["hook-permission-denied", SELF], ["hook-mark-running", SELF],
      ["init-types"], ["init-agent-types"], ["list-types"], ["list-agent-types"],
      ["show-type", "worker"], ["show-agent-type", "worker"], ["list-models"], ["models"],
      ["config", "set", "hooks.injectTimestamp", "true"],
      ["hooks", "install"], ["hooks", "uninstall"], ["hooks", "intercept-install"], ["hooks", "intercept-uninstall"],
      ["hooks", "session-start", SELF], ["hooks", "main-path"], ["hooks", "inject-status"], ["hooks", "inject-timestamp", SELF],
      ["hooks", "statusline", SELF], ["hooks", "intercept-task", SELF],
      ["team", "create", "t1"], ["team", "add", "t1", PEER], ["team", "remove", "t1", PEER], ["team", "delete", "t1"],
      ["roster", "t1"],
      ["peer", "id"], ["peer", "list"], ["peer", "remove", "x"], ["export-logs"],
      ["tgallow", "1"], ["tgdeny", "1"], ["tgsend", "x"], ["tgreact", "x"], ["tgsendfile", "$ROOT/domains.txt"], ["tgtyping"],
    ];

    test("the sweep covers every command the dispatcher handles", async () => {
      const source = await Bun.file(join(import.meta.dir, "index.ts")).text();
      const dispatched = [...source.matchAll(/^ {4}case "([^"]+)":/gm)].map((match) => match[1]!);
      expect(dispatched.length).toBeGreaterThan(50);
      const swept = new Set(ROUTES.map((route) => route[0]!));
      expect(dispatched.filter((command) => !swept.has(command) && !NOT_SWEPT.has(command))).toEqual([]);
    });

    test.each(ROUTES.flatMap((route) => [
      { route, label: "sandboxed", sandboxed: true },
      { route, label: "unsandboxed", sandboxed: false },
    ]))("$label: ib $route", async ({ route, sandboxed }) => {
      await Bun.write(join(cli.root, "domains.txt"), "allowed.example\n");
      const args = route.map((arg) => arg.replace("$ROOT", cli.root).replace("$AGENT", caller.agentDir));
      // Every external effect is blocked and logged, so the only question left is
      // whether a route found its way to state that is not the fixture's.
      const run = () => cli.run(args, { cwd: caller.sessionCwd, sandboxed, stdin: "{}", expectViolations: true,
        waits: { telegramResultMs: 100 } });
      const brokeredList = sandboxed && (args[0] === "list" || args[0] === "ls");
      const brokeredLook = sandboxed && args[0] === "look";
      const brokeredView = sandboxed && (["info", "agents", "tree", "questions", "q", "state", "roster"].includes(args[0]!) ||
        (args[0] === "nickname" && args.length === 2)) && !args.includes("--cleanup");
      const brokeredGit = sandboxed && ["diff", "status", "merge-check"].includes(args[0]!);
      if (brokeredLook) await Bun.write(join(peer.agentDir, "agent.log"), "fixture look output\n");
      if (brokeredView && args[0] === "roster") {
        await Bun.write(join(cli.home, ".itsybitsy", "teams.json"), JSON.stringify({ teams: { t1: { members: [peer.id] } } }));
      }
      if (brokeredLook || brokeredView || brokeredGit) setUserHome(cli.home);
      const result = await (brokeredList || brokeredLook || brokeredView || brokeredGit ? withFixtureWatchdog(caller, fakeWatchdogDeps(calls, repo), run) : run())
        .finally(() => { if (brokeredLook || brokeredView || brokeredGit) resetUserHome(); });
      if (brokeredList) expect(calls.map(call => call.op)).toEqual(["listAgents"]);
      if (brokeredLook) expect(result).toMatchObject({ exitCode: 0, stdout: "fixture look output\n", violations: [] });
      if (brokeredView) expect(result).toMatchObject({ exitCode: 0, violations: [] });
      if (brokeredGit) expect(result.stderr).toContain(`could not safely run 'ib ${args[0]}'`);
      expect(await snapshot(live.root)).toEqual(liveBefore);
      expect(result.context.home).toBe(cli.home);
    });
  });

  describe("unexpected external effects fail loudly", () => {
    test("a handler the test did not name refuses, and the runner throws", async () => {
      await expect(cli.run(["retire", "agent-peer"])).rejects.toThrow("attempted blocked external effects");
    });

    test("the refusal is a failure of the command, not a fabricated success", async () => {
      const result = await cli.run(["retire", "agent-peer"], { expectViolations: true });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("test-cli-driver blocked action");
      expect(result.actions).toEqual([]);
      expect(result.violations[0]).toMatchObject({ kind: "action", detail: { name: "retireAgent" } });
    });

    test("a real handler's commands are blocked, not run, even with fakes first on PATH", async () => {
      const bin = join(cli.root, "bin");
      const marker = join(cli.root, "external-command-ran");
      await mkdir(bin);
      for (const name of ["tmux", "git", "ib", "ps", "say"]) {
        await Bun.write(join(bin, name), `#!/bin/sh\necho ${name} >> '${marker}'\n`);
        await chmod(join(bin, name), 0o755);
      }
      const result = await cli.run(["retire", "agent-peer"], {
        env: { PATH: `${bin}:/usr/bin:/bin` },
        actions: { retireAgent: "real" },
        expectViolations: true,
      });
      expect(result.violations.length).toBeGreaterThan(0);
      expect(result.violations.every((violation) => violation.kind === "process")).toBe(true);
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await snapshot(live.root)).toEqual(liveBefore);
    });

    test("asking which tmux sessions exist does not start tmux", async () => {
      const bin = join(cli.root, "bin");
      const marker = join(cli.root, "tmux-ran");
      await mkdir(bin);
      await Bun.write(join(bin, "tmux"), `#!/bin/sh\necho tmux >> '${marker}'\n`);
      await chmod(join(bin, "tmux"), 0o755);
      const result = await cli.run(["list"], { env: { PATH: `${bin}:/usr/bin:/bin` } });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("caller-repo");
      expect(await Bun.file(marker).exists()).toBe(false);
    });

    test("the legacy typing hook has no effects with Telegram configured", async () => {
      await Bun.write(join(cli.home, ".itsybitsy", "config.json"), JSON.stringify({ channels: { telegram: { bot_token: "fixture-token" } } }));
      await Bun.write(
        join(cli.home, ".itsybitsy", "channels", "telegram", "chat-id-cache.json"),
        JSON.stringify({ chat_id: "12345", cached_at: "2026-01-01T00:00:00Z" }),
      );
      await Bun.write(
        join(cli.home, ".itsybitsy", "channels", "telegram", "access.json"),
        JSON.stringify({ allowed_chat_ids: ["12345"], allowed_user_ids: [] }),
      );
      const seen = await cli.run(["tgtyping"]);
      expect(seen.exitCode).toBe(0);
      expect(seen.stderr).toBe("");
      expect(seen.violations).toEqual([]);
    });

    test("a command a test owns may run, and only that command", async () => {
      await writeUserStatusline(cli.home);
      const allowed = await cli.run(["hooks", "statusline", "agent-cli"], {
        stdin: "{}",
        allowedProcesses: [["/bin/sh", "-c"]],
      });
      expect(allowed.stdout).toBe("from the fixture statusline");

      const blocked = await cli.run(["hooks", "statusline", "agent-cli"], {
        stdin: "{}",
        allowedProcesses: [["/bin/sh", "-c", "something else"]],
        expectViolations: true,
      });
      expect(blocked.violations.map((violation) => violation.kind)).toEqual(["process"]);
    });
  });
});

async function writeUserStatusline(home: string): Promise<void> {
  await Bun.write(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ statusLine: { type: "command", command: "printf 'from the fixture statusline'" } }),
  );
}
