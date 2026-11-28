import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { resetUserHome, setUserHome } from "./home";
import { handleLookRequest } from "./look-broker";
import { machineNameFile, repoIdFile, tmuxSessionName } from "./runtime-names";
import { processSpawnRequests, spawnRequestDir, spawnResultDir } from "./spawn-broker";
import { createCliFixture, withFixtureWatchdog, type CliFixture } from "./test-cli-runner";
import { spawnCtx } from "./tmux-poller";

const requester = { verifySeal: async () => ({ ok: true as const }) };
const repoId = "fedcba98";
const requestId = "0".repeat(32);

describe("ib look watchdog broker", () => {
  let cli: CliFixture;
  let captures: string[][];

  function tmux(output: (index: number) => string, code = 0) {
    spawnCtx.set(cmd => {
      captures.push(cmd);
      return { stdout: new Response(output(captures.length)).body, stderr: null, exited: Promise.resolve(code) };
    });
  }

  beforeEach(async () => {
    cli = await createCliFixture();
    setUserHome(cli.home);
    captures = [];
    tmux(() => "", 1);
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
    await cli.addAgent(other, "worker", { nickname: "alias", tmux_session: session });
    const history = "older output still retained\n".repeat(3000);
    tmux(index => index === 3 ? history : "\x1b[32mcurrent output\x1b[0m\n");

    await withFixtureWatchdog(caller, requester, async () => {
      // No registry or launch marker in the client, only its own worktree.
      const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
      for (const [flags, stdout] of [[[], "current output\n"], [["--lines", "7"], "current output\n"], [["--all"], history]] as const) {
        const result = await cli.run(["look", "@elsewhere/alias", ...flags], options);
        expect(result).toMatchObject({ exitCode: 0, stdout, stderr: "", violations: [] });
      }
    }, { heartbeat: false });
    expect(captures).toEqual([100, 7, 10000].map(lines =>
      ["tmux", "capture-pane", "-t", `=${session}:`, "-p", "-J", "-S", `-${lines}`, "-E", "-"]));
  });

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
    await cli.addAgent(other, "worker", { nickname: "alias", tmux_session: session });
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
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));

    expect(result).toMatchObject({
      exitCode: 1, stdout: "first\nshared\nshared\n\nsecond\n", violations: [],
      stderr: "Error: the look address now resolves to a different agent\n",
    });
    const capture = ["tmux", "capture-pane", "-t", `=${session}:`, "-p", "-J", "-S", "-5", "-E", "-"];
    expect(captures).toEqual([capture, capture]);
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

  test("follow stops on SIGINT", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller");
    const target = await cli.addAgent(own, "target", { tmux_session: tmuxSessionName(repoId, "target") });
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
    await Bun.write(join(target.agentDir, "agent.log"), `${"ignored content\n".repeat(80_000)}newest line\n`);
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
    expect(captures).toHaveLength(1);
    expect(captures[0]?.slice(0, 4)).toEqual(["tmux", "capture-pane", "-t", `=${tmuxSessionName(repoId, "target")}:`]);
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
    const target = await cli.addAgent(own, "target", { tmux_session: tmuxSessionName(repoId, "target") });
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
});
