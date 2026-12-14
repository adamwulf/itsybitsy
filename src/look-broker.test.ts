import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, readdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { resetUserHome, setUserHome } from "./home";
import { handleLookRequest, writeLookFrame } from "./look-broker";
import { agentsDir, machineNameFile, repoIdFile, tmuxSessionName } from "./runtime-names";
import { ensureSpawnBrokerDirs, processSpawnRequests, spawnRequestDir, spawnResultDir } from "./spawn-broker";
import { createCliFixture, withFixtureWatchdog, type CliFixture } from "./test-cli-runner";
import { spawnCtx } from "./tmux-poller";

const requester = { verifySeal: async () => ({ ok: true as const }) };
const repoId = "fedcba98";
const requestId = "0".repeat(32);

describe("ib look watchdog broker", () => {
  let cli: CliFixture;
  let captures: string[][];
  let probes: string[][];
  let panes: Map<string, string>;

  const paneFormat = "#{pane_id}\t#{session_name}\t#{pane_start_command}";
  const expectedCapture = (lines: number) => [
    "tmux", "display-message", "-p", "-t", "%15", paneFormat, ";",
    "capture-pane", "-t", "%15", "-p", "-J", "-S", `-${lines}`, "-E", "-",
  ];

  function tmux(output: (index: number) => string, changedProof?: string) {
    let proof: string | undefined;
    spawnCtx.set(cmd => {
      if (cmd[1] === "list-panes") {
        probes.push(cmd);
        const session = cmd[4]!.slice(1, -1);
        const launch = panes.get(session);
        proof = launch && `%15\t${session}\t${join(launch, "start.sh")}\n`;
        return {
          stdout: new Response((proof ?? "") + `%42\t${session}\toperator shell\n`).body,
          stderr: null, exited: Promise.resolve(0),
        };
      }
      captures.push(cmd);
      return { stdout: new Response((changedProof ?? proof) + output(captures.length)).body, stderr: null, exited: Promise.resolve(0) };
    });
  }

  beforeEach(async () => {
    cli = await createCliFixture();
    setUserHome(cli.home);
    captures = [];
    probes = [];
    panes = new Map();
    tmux(() => "");
  });
  afterEach(async () => {
    spawnCtx.reset();
    resetUserHome();
    await cli.cleanup();
  });

  test("the sandboxed CLI resolves a cross-repo alias and returns default, --lines and --all captures", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const other = await cli.addRepo("other", { nickname: "elsewhere" });
    const session = tmuxSessionName(repoId, "worker");
    await Bun.write(repoIdFile(other), `${repoId}\n`);
    const target = await cli.addAgent(other, "worker", { nickname: "alias", tmux_session: session });
    panes.set(session, target.agentDir);
    const history = "older output still retained\n".repeat(3000);
    tmux(index => index >= 3 ? history : "\x1b[32mcurrent output\x1b[0m\n");

    await withFixtureWatchdog(caller, requester, async () => {
      // No registry or launch marker in the client, only its own worktree.
      const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
      for (const [flags, stdout] of [[[], "current output\n"], [["--lines", "7"], "current output\n"], [["--all", "--lines", "bad"], history], [["--lines", "10000"], history]] as const) {
        const result = await cli.run(["look", "@elsewhere/alias", ...flags], options);
        expect(result).toMatchObject({ exitCode: 0, stdout, stderr: "", violations: [] });
      }
      const tooMany = await cli.run(["look", "@elsewhere/alias", "--lines", "10001"], options);
      expect(tooMany).toMatchObject({ exitCode: 1, stderr: "Error: --lines must be an integer from 1 to 10000\n" });
    }, { heartbeat: false });
    expect(probes).toEqual([100, 7, 10000, 10000].map(() =>
      ["tmux", "list-panes", "-s", "-t", `=${session}:`, "-F", paneFormat]));
    expect(captures).toEqual([100, 7, 10000, 10000].map(expectedCapture));
  }, 15_000);

  test("the verified own repo wins bare names and coordinator and machine addresses keep their scope", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller", { sandbox: { enabled: false } });
    const ownTarget = await cli.addAgent(own, "target");
    const otherTarget = await cli.addAgent(other, "target", { agentType: REPO_COORDINATOR_TYPE });
    const ownCoordinator = await cli.addAgent(own, "coord", { agentType: REPO_COORDINATOR_TYPE });
    await Bun.write(join(ownTarget.agentDir, "agent.log"), "own\n");
    await Bun.write(join(otherTarget.agentDir, "agent.log"), "other\n");
    await Bun.write(join(ownCoordinator.agentDir, "agent.log"), "own coordinator\n");
    await Bun.write(machineNameFile(), "Test Machine\n");

    await withFixtureWatchdog(caller, {
      verifySeal: async () => ({ ok: false, field: "(missing)", reason: "sandbox disabled" }),
    }, async () => {
      for (const [target, stdout] of [
        ["target", "own\n"], ["@coordinator", "own coordinator\n"],
        ["@other", "other\n"], ["Test Machine/other/target", "other\n"],
      ]) {
        const result = await cli.run(["look", target!], { env: { IB_AGENT_DIR: caller.agentDir }, home: cli.cwd });
        expect(result).toMatchObject({ exitCode: 0, stdout, stderr: "" });
      }
    });
    expect(captures).toEqual([]);
  });

  test("follow prints fresh read-only snapshots and refuses a reassigned alias", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const other = await cli.addRepo("other");
    const session = tmuxSessionName(repoId, "worker");
    await Bun.write(repoIdFile(other), `${repoId}\n`);
    const target = await cli.addAgent(other, "worker", { nickname: "alias", tmux_session: session });
    panes.set(session, target.agentDir);
    await cli.addAgent(other, "next", { tmux_session: tmuxSessionName(repoId, "next") });
    tmux(index => index === 1 ? "first\nshared\nshared\n\n" : "shared\nshared\nsecond\n\n");
    let snapshots = 0;

    const result = await withFixtureWatchdog(caller, {
      verifySeal: async () => {
        if (++snapshots === 3) {
          await cli.addAgent(other, "worker", { tmux_session: session });
          await cli.addAgent(other, "next", { nickname: "alias", tmux_session: tmuxSessionName(repoId, "next") });
        }
        return { ok: true };
      },
    }, () => cli.run(["look", "@other/alias", "--follow", "--lines", "5"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true, waits: { lookFollowMs: 100 },
    }));

    expect(result).toMatchObject({
      exitCode: 1, stdout: "first\nshared\nshared\n\nsecond\n", violations: [],
      stderr: "Error: the look address now resolves to a different agent\n",
    });
    expect(captures).toEqual([expectedCapture(5), expectedCapture(5)]);
  });

  test("an established coordinator with a dotted ID is reachable and retains its exact log", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const other = await cli.addRepo("legacy.site");
    const coordinator = await cli.addAgent(other, "legacy.site", {
      agentType: REPO_COORDINATOR_TYPE,
      worktree: false,
      tmux_session: tmuxSessionName(repoId, "legacy_site"),
    });
    await Bun.write(repoIdFile(other), `${repoId}\n`);
    await Bun.write(join(coordinator.agentDir, "agent.log"), "coordinator log\n");
    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", "@legacy.site"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 0, stdout: "coordinator log\n", stderr: "" });
    expect(captures).toEqual([]);
  });

  test("registered requester and target checkout aliases preserve the real queue and pane", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const other = await cli.addRepo("other");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(other, "target", { tmux_session: session });
    const ownAlias = join(cli.root, "requester-alias");
    const alias = join(cli.root, "checkout-alias");
    await symlink(own, ownAlias);
    await symlink(other, alias);
    await Bun.write(repoIdFile(other), `${repoId}\n`);
    panes.set(session, join(agentsDir(alias), target.id));
    tmux(() => "aliased launch pane\n");
    await cli.writeRegistry({ repos: [{ path: ownAlias, name: "own" }, { path: alias, name: "other" }] });
    await Bun.write(join(target.agentDir, "agent.log"), "aliased checkout log\n");
    await symlink(target.agentDir, join(agentsDir(other), "redirect"));
    const agentDir = join(agentsDir(ownAlias), caller.id);
    expect((await ensureSpawnBrokerDirs(agentDir)).requestDir).toBe(spawnRequestDir(caller.agentDir));
    await withFixtureWatchdog({ ...caller, repoPath: ownAlias, agentDir }, requester, async () => {
      const run = (address: string) => cli.run(["look", address], {
        cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true, env: { IB_AGENT_DIR: agentDir },
      });
      expect(await run("@other/target")).toMatchObject({ exitCode: 0, stdout: "aliased launch pane\n" });
      expect(await run("@other/redirect")).toMatchObject({ exitCode: 1, stdout: "" });
    });
  });

  test("a watchdog stays bound to its original queue when a registered checkout alias changes", async () => {
    const original = await cli.addRepo("original");
    const replacement = await cli.addRepo("replacement");
    const caller = await cli.addAgent(original, "caller");
    const different = await cli.addAgent(replacement, caller.id);
    const alias = join(cli.root, "registered-alias");
    await symlink(original, alias);
    await cli.writeRegistry({ repos: [{ path: original, name: "original" }, { path: alias, name: "alias" }] });
    const binding = await ensureSpawnBrokerDirs(join(agentsDir(alias), caller.id));
    await ensureSpawnBrokerDirs(different.agentDir);
    await unlink(alias);
    await symlink(replacement, alias);
    await Bun.write(join(caller.agentDir, "agent.log"), "original queue\n");
    const id = "9".repeat(32);
    for (const path of [caller.agentDir, different.agentDir]) {
      await Bun.write(join(spawnRequestDir(path), `${id}.json`), JSON.stringify({ v: 1, id, op: "look", target: "caller", lines: 1, follow: false }));
    }
    expect(await processSpawnRequests(caller.id, alias, requester, binding)).toBe(1);
    expect(await Bun.file(join(spawnResultDir(caller.agentDir), `${id}.json`)).json()).toMatchObject({ ok: true, stdout: "original queue\n" });
    expect(await Bun.file(join(spawnRequestDir(different.agentDir), `${id}.json`)).exists()).toBe(true);
    expect(await Bun.file(join(spawnResultDir(different.agentDir), `${id}.json`)).exists()).toBe(false);
  });

  test("interrupt releases a follow frame waiting on stdout backpressure", async () => {
    const interrupt = new AbortController();
    let complete: ((err?: Error | null) => void) | undefined;
    const frame = writeLookFrame("output", interrupt.signal, (text, callback) => {
      expect(text).toBe("output");
      complete = callback;
      return false;
    });
    expect(complete).toBeDefined();
    interrupt.abort();
    await frame;
    complete?.(new Error("closed pipe"));
  });

  test("a replacement target directory cannot publish during a capture", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(own, "target", { tmux_session: session });
    panes.set(session, target.agentDir);
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    tmux(() => {
      renameSync(target.agentDir, join(cli.root, "retired-target"));
      mkdirSync(target.agentDir);
      writeFileSync(join(target.agentDir, "meta.json"), JSON.stringify({ id: target.id, worktree: true, tmux_session: session }));
      return "replacement snapshot\n";
    });
    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", stderr: "Error: the look target changed before publication\n" });
  });

  test("the watchdog refuses unregistered requesters and never creates a repository ID during a read", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const run = () => cli.run(["look", caller.id], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
    const missing = await withFixtureWatchdog(caller, {}, run);
    expect(missing).toMatchObject({ exitCode: 1, stdout: "" });
    expect(missing.stderr).toContain("could not verify the sealed record");
    expect(await Bun.file(repoIdFile(own)).exists()).toBe(false);
    await cli.writeRegistry({ repos: [] });
    const unregistered = await withFixtureWatchdog(caller, requester, run);
    expect(unregistered).toMatchObject({ exitCode: 1, stdout: "" });
    expect(unregistered.stderr).toContain("requires a registered requester repository");
  });

  test("a changed launch pane proof falls back to the agent log", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(own, "target", { tmux_session: session });
    panes.set(session, target.agentDir);
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    await Bun.write(join(target.agentDir, "agent.log"), "exact agent log\n");
    tmux(() => "unrelated pane\n", `%15\t${session}\toperator shell\n`);
    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 0, stdout: "exact agent log\n", stderr: "" });
    expect(captures).toEqual([expectedCapture(100)]);
  });

  test("an oversized directory scan stops before capturing or reading the selected target log", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    for (let i = 0; i < 5000; i += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, offset) => mkdir(join(agentsDir(own), `unused-${i + offset}`))));
    }
    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", caller.id], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "" });
    expect(result.stderr).toContain("exceeds 5000 directory entries");
    expect(probes).toEqual([]);
  }, 15_000);

  test("invalid --lines tokens report a CLI error before opening the broker queue", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    for (const args of [[], ["0"], ["1.5"], ["other"], ["10garbage"]]) {
      const result = await cli.run(["look", caller.id, "--lines", ...args], { cwd: caller.sessionCwd, sandboxed: true });
      expect(result).toMatchObject({ exitCode: 1, stdout: "", stderr: "Error: --lines requires a positive integer\n" });
    }
    expect((await readdir(caller.agentDir)).includes("spawn-requests")).toBe(false);
  });

  test("follow stops on SIGINT", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(own, "target", { tmux_session: session });
    panes.set(session, target.agentDir);
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    const interrupt = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    tmux(() => {
      timer ??= setTimeout(() => interrupt.abort(), 400);
      return "first snapshot\n";
    });
    try {
      const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id, "--follow"], {
        cwd: caller.sessionCwd, sandboxed: true, interrupt: interrupt.signal,
      }));
      expect(result).toMatchObject({ exitCode: 130, stdout: "first snapshot\n", stderr: "", violations: [] });
      expect(captures).toHaveLength(1);
    } finally { clearTimeout(timer); }
  });

  test("a human in a worktree still reads directly with the original log behavior", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const target = await cli.addAgent(own, "target", { tmux_session: "" });
    await Bun.write(join(target.agentDir, "agent.log"), "first line\nlast line\n");
    const result = await cli.run(["look", target.id, "--lines", "1"], { cwd: caller.sessionCwd });
    expect(result).toMatchObject({ exitCode: 0, stdout: "first line\nlast line\n\n", stderr: "", violations: [] });
    expect(await Bun.file(spawnRequestDir(caller.agentDir)).exists()).toBe(false);
    expect(captures).toEqual([]);
  });

  test("a human can still follow with a direct read-only attach", async () => {
    const own = await cli.addRepo("own");
    const target = await cli.addAgent(own, "target", { tmux_session: "fixture-session" });
    const stub = join(cli.cwd, "tmux");
    await Bun.write(stub, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    await chmod(stub, 0o700);
    const result = await cli.run(["look", target.id, "--follow"], {
      env: { PATH: cli.cwd }, allowedProcesses: [["tmux", "attach", "-t", "=fixture-session:", "-r"]],
    });
    expect(result).toMatchObject({
      exitCode: 0, stdout: "attach\n-t\n=fixture-session:\n-r\n", violations: [],
      stderr: "Attaching to target (Ctrl+b d to detach)...\n",
    });
  });

  test("a foreign session in metadata cannot select the pane or redirect the bounded log fallback", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const foreignSession = tmuxSessionName(repoId, caller.id);
    const target = await cli.addAgent(own, "target", { tmux_session: foreignSession, logPath: join(cli.root, "outside") });
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    await Bun.write(join(target.agentDir, "agent.log"), `${"ignored content\n".repeat(80_000)}${"\x1b]bad".repeat(40_000)}\nnewest line\n`);
    await Bun.write(join(cli.root, "outside"), "outside content\n");

    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id, "--lines", "1"], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 0, stdout: "newest line\n" });
    expect(result.stderr).toContain("agent.log snapshot limited");
    expect(captures).toEqual([]);
  });

  test.each([symlink, link])("a linked target log is refused when the exact session has disappeared", async linkLog => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const target = await cli.addAgent(own, "target", { tmux_session: tmuxSessionName(repoId, "target") });
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    const outside = join(cli.root, "outside");
    await Bun.write(outside, "external data\n");
    await linkLog(outside, join(target.agentDir, "agent.log"));

    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "", stderr: "Error: Failed to safely read agent.log\n" });
    expect(captures).toEqual([]);
    expect(probes[0]?.slice(0, 5)).toEqual(["tmux", "list-panes", "-s", "-t", `=${tmuxSessionName(repoId, "target")}:`]);
    expect(await Bun.file(outside).text()).toBe("external data\n");
  });

  test("the watchdog rejects invalid fields and failed seals before resolving or capturing", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const ctx = { ...caller, agentId: caller.id, id: requestId };
    const request = { id: ctx.id, v: 1, op: "look", target: caller.id, lines: 100, follow: false };
    let verified = 0;
    const send = (fields: object) => handleLookRequest({ ...ctx, text: JSON.stringify({ ...request, ...fields }) }, {
      verifySeal: async () => {
        verified++;
        return { ok: false, field: "paths", reason: "mismatch" };
      },
    });
    for (const fields of [
      { command: "list-sessions" }, { tmuxSession: "foreign" }, { cwd: cli.root }, { logPath: "/tmp/other" },
      { target: "x".repeat(257) }, { target: "x\ny" }, { lines: 0 }, { lines: 10001 }, { lines: 1.5 },
      { lines: "5" }, { follow: "true" }, { source: "0".repeat(64) }, { v: 2 }, { id: "1".repeat(32) },
    ]) expect((await send(fields)).stderr).toBe("Error: invalid look request");
    expect(verified).toBe(0);
    expect((await send({})).stderr).toContain("does not match its sealed record");
    expect(verified).toBe(1);
    expect(captures).toEqual([]);
  });

  test("an oversized pane capture is refused before publication", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(own, "target", { tmux_session: session });
    panes.set(session, target.agentDir);
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    tmux(() => "x".repeat(8 * 1024 * 1024 + 1));
    const result = await withFixtureWatchdog(caller, requester, () => cli.run(["look", target.id, "--all"], {
      cwd: caller.sessionCwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "" });
    expect(result.stderr).toContain("Agent capture exceeds");
    expect(captures).toHaveLength(1);
  });

  test("a symlink request file cannot make the watchdog read or dispatch an external request", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const outside = join(cli.root, "external-request");
    const request = { id: requestId, v: 1, op: "look", target: caller.id, lines: 100, follow: false };
    await Bun.write(outside, JSON.stringify(request));
    const dir = spawnRequestDir(caller.agentDir);
    await mkdir(dir);
    await symlink(outside, join(dir, `${requestId}.json`));
    const verifySeal = async () => { throw new Error("request reached seal verification"); };
    expect(await processSpawnRequests(caller.id, caller.repoPath, { verifySeal })).toBe(1);
    const result = await Bun.file(join(spawnResultDir(caller.agentDir), `${requestId}.json`)).json();
    expect(result.stderr).toContain("Cannot read claimed request");
    expect(await Bun.file(outside).json()).toEqual(request);
    expect(await readdir(dir)).toEqual([]);
    expect(captures).toEqual([]);
  });

  test("a linked result directory cannot redirect a watchdog look result", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    await Bun.write(join(caller.agentDir, "agent.log"), "private snapshot\n");
    const resultsDir = spawnResultDir(caller.agentDir);
    const outside = join(cli.root, "outside-results");
    await mkdir(outside);
    await symlink(outside, resultsDir);
    await Bun.write(join(spawnRequestDir(caller.agentDir), `${requestId}.json`), JSON.stringify({
      id: requestId, v: 1, op: "look", target: caller.id, lines: 100, follow: false,
    }));
    expect(await processSpawnRequests(caller.id, caller.repoPath, requester)).toBe(1);
    expect(await readdir(outside)).toEqual([]);
  });

  test("a slow look occupies one read slot without blocking other queued operations", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const second = "1".repeat(32);
    const list = "2".repeat(32);
    const hold = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const jobs = new Map<string, Promise<void>>();
    const dir = spawnRequestDir(caller.agentDir);
    const results = spawnResultDir(caller.agentDir);
    const writeLook = (id: string) => Bun.write(join(dir, `${id}.json`), JSON.stringify({ id, v: 1, op: "look", target: caller.id, lines: 100, follow: false }));
    let checks = 0;
    const process = () => processSpawnRequests(caller.id, caller.repoPath, {
      transferJobs: jobs,
      verifySeal: async () => {
        if (++checks === 1) { entered.resolve(); await hold.promise; }
        return { ok: true };
      },
      listAgents: async () => ({ ok: true, exitCode: 0, stdout: "listed", stderr: "" }),
    });
    try {
      await writeLook(requestId);
      expect(await process()).toBe(1);
      await entered.promise;
      await writeLook(second);
      await Bun.write(join(dir, `${list}.json`), JSON.stringify({ id: list, v: 1, op: "list", json: true, verbose: false }));
      expect(await process()).toBe(2);
      expect(jobs.size).toBe(1);
      expect(await Bun.file(join(results, `${second}.json`)).json()).toMatchObject({ ok: false, stderr: "busy, try again" });
      expect(await Bun.file(join(results, `${list}.json`)).json()).toMatchObject({ ok: true, stdout: "listed" });
    } finally {
      hold.resolve();
      await Promise.all(jobs.values());
    }
    expect(await Bun.file(join(results, `${requestId}.json`)).json()).toMatchObject({ ok: true, stdout: "No agent.log found\n" });
  });

  test("follow retries a busy read slot without dropping its first target binding", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const session = tmuxSessionName(repoId, "target");
    const target = await cli.addAgent(own, "target", { nickname: "alias", tmux_session: session });
    panes.set(session, target.agentDir);
    await Bun.write(repoIdFile(own), `${repoId}\n`);
    const captured = Promise.withResolvers<void>();
    const otherStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const interrupt = new AbortController();
    const jobs = new Map<string, Promise<void>>();
    let checks = 0;
    tmux(() => { captured.resolve(); return "original output\n"; });
    const result = await withFixtureWatchdog(caller, {
      transferJobs: jobs,
      verifySeal: async () => {
        if (++checks === 2) { otherStarted.resolve(); await release.promise; }
        return { ok: true };
      },
    }, async () => {
      const client = cli.run(["look", "alias", "--follow"], { cwd: caller.sessionCwd, sandboxed: true, interrupt: interrupt.signal,
        waits: { lookFollowMs: 100 } });
      try {
        await captured.promise;
        await Promise.all(jobs.values());
        await Bun.write(join(spawnRequestDir(caller.agentDir), `${requestId}.json`), JSON.stringify({
          v: 1, id: requestId, op: "info", target: caller.id,
        }));
        await otherStarted.promise;
        // Long enough for the client to meet the busy slot several times.
        await Bun.sleep(500);
        await cli.addAgent(own, target.id, { tmux_session: session });
        await cli.addAgent(own, "replacement", { nickname: "alias" });
        release.resolve();
        return await client;
      } finally {
        release.resolve();
        interrupt.abort();
      }
    });
    expect(result).toMatchObject({ exitCode: 1, stdout: "original output\n", stderr: "Error: the look address now resolves to a different agent\n" });
    expect(captures).toHaveLength(1);
  }, 15_000);
});
