import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { resetListTmuxSessionsCache } from "./agents";
import { resetUserHome, setUserHome } from "./home";
import { handleListRequest } from "./list-broker";
import { agentsDir } from "./runtime-names";
import { createCliFixture, withFixtureWatchdog, type CliFixture } from "./test-cli-runner";
import { spawnCtx } from "./tmux-poller";

describe("ib list watchdog broker", () => {
  let cli: CliFixture;
  beforeEach(async () => {
    cli = await createCliFixture();
    setUserHome(cli.home);
    resetListTmuxSessionsCache();
    spawnCtx.set(() => { throw new Error("no tmux in fixture"); });
  });
  afterEach(async () => {
    spawnCtx.reset();
    resetListTmuxSessionsCache();
    resetUserHome();
    await cli.cleanup();
  });

  test("ls resolves a manager in another repo and returns JSON and verbose warnings from the watchdog", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller");
    await cli.addAgent(other, "manager", { nickname: "boss" });
    const prompt = "visible to the watchdog ".repeat(4096);
    await cli.addAgent(other, "worker", { manager: "manager", prompt });
    const unreadable = agentsDir(await cli.addRepo("broken"));
    await rmdir(unreadable);
    await Bun.write(unreadable, "fixture");

    const result = await withFixtureWatchdog(caller, { verifySeal: async () => ({ ok: true }) }, () =>
      cli.run(["ls", "--manager", "@other/boss", "--json", "-v"], {
        cwd: caller.sessionCwd, sandboxed: true,
        // The CLI sees an empty registry. Only the watchdog can produce these rows.
        home: cli.cwd,
      }), { heartbeat: false });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([{ id: "worker", prompt }]);
    expect(result.stderr).toContain("Warning: Failed to read directory");
    expect(result.stderr).toContain(unreadable);
  });

  test("an unsandboxed launch in a scratch directory uses its watchdog and its own repo for --manager", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "manager", { sandbox: { enabled: false } });
    await cli.addAgent(own, "own-child", { manager: caller.id });
    const other = await cli.addRepo("other");
    await cli.addAgent(other, "manager");
    await cli.addAgent(other, "other-child", { manager: caller.id });
    const result = await withFixtureWatchdog(caller, {
      verifySeal: async () => ({ ok: false, field: "(missing)", reason: "sandbox disabled" }),
    }, () => cli.run(["list", "--manager", caller.id], {
      cwd: cli.cwd, home: cli.cwd, env: { IB_AGENT_DIR: caller.agentDir },
    }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("own-child");
    expect(result.stdout).not.toContain("other-child");
  });

  test("the watchdog applies --status and --show-empty", async () => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller", { state: "running" });
    await cli.addAgent(own, "idle", { tmux_session: "" });
    const result = await withFixtureWatchdog(caller, { verifySeal: async () => ({ ok: true }) }, () =>
      cli.run(["list", "--json", "--repo", "own", "--status", "stopped"], {
        cwd: caller.sessionCwd, sandboxed: true, home: cli.cwd,
      }));
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toMatchObject([{ id: "idle", state: "stopped" }]);

    const empty = await withFixtureWatchdog(caller, { verifySeal: async () => ({ ok: true }) }, () =>
      cli.run(["list", "--repo", "own", "--status", "merging", "--show-empty"], {
        cwd: caller.sessionCwd, sandboxed: true, home: cli.cwd,
      }));
    expect(Bun.stripANSI(empty.stdout)).toBe(`own  →  ${own}\n  (no merging agents)\n`);
  });

  test("a shared checkout lists directly even with a fresh watchdog heartbeat", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller", { worktree: false });
    const result = await withFixtureWatchdog(caller, {}, () => cli.run(["list"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true, env: { IB_AGENT_DIR: caller.agentDir },
    }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("No repos registered");
  });

  test("a missing manager argument reports usage without contacting a watchdog", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const result = await cli.run(["list", "--manager"], { cwd: caller.sessionCwd, sandboxed: true });
    expect(result).toMatchObject({ exitCode: 1, stdout: "", stderr: "Usage: ib <command> <agent-id>\n" });
  });

  test("an unsandboxed agent with its CLI session but no launch marker uses its watchdog", async () => {
    const session = "fixture-session";
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller", {
      model: "sonnet", session_id: session, claude_pid: String(process.pid), claude_pid_epoch: Date.now() / 1000,
    });
    const result = await withFixtureWatchdog(caller, { verifySeal: async () => ({ ok: true }) }, () =>
      cli.run(["list"], { cwd: caller.sessionCwd, home: cli.cwd, env: { CLAUDE_SESSION_ID: session } }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("caller");
  });

  test("the watchdog rejects additional fields and a requester whose seal fails", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const ctx = { ...caller, agentId: caller.id, id: "0".repeat(32) };
    const request = { op: "list", v: 1, id: ctx.id, json: true, verbose: false };
    const send = (fields: object) => handleListRequest({ ...ctx, text: JSON.stringify({ ...request, ...fields }) }, {
      verifySeal: async () => ({ ok: false, field: "paths", reason: "mismatch" }),
    });
    expect((await send({ cwd: join(cli.root, "other") })).stderr).toContain("invalid list request");
    expect((await send({ manager: 42 })).stderr).toContain("invalid list request");
    expect((await send({ noPeers: "true" })).stderr).toContain("invalid list request");
    expect((await send({ repo: 42 })).stderr).toContain("invalid list request");
    expect((await send({ repo: "" })).stderr).toContain("invalid list request");
    expect((await send({ showEmpty: "true" })).stderr).toContain("invalid list request");
    for (const status of ["runing", "", 42, ["running"]]) {
      expect((await send({ status })).stderr).toContain("invalid list request");
    }
    expect((await send({})).stderr).toContain("does not match its sealed record");
  });
});
