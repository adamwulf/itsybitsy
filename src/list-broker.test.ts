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
    await cli.addAgent(other, "worker", { manager: "manager", prompt: "visible to the watchdog" });
    const unreadable = agentsDir(await cli.addRepo("broken"));
    await rmdir(unreadable);
    await Bun.write(unreadable, "fixture");

    const result = await withFixtureWatchdog(caller, { verifySeal: async () => ({ ok: true }) }, () =>
      cli.run(["ls", "--manager", "@other/boss", "--json", "-v"], {
        cwd: caller.sessionCwd, sandboxed: true,
        // The CLI sees an empty registry. Only the watchdog can produce these rows.
        home: cli.cwd,
      }));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject([{ id: "worker", prompt: "visible to the watchdog" }]);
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

  test("a stopped watchdog reports an error before local manager resolution", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const result = await cli.run(["list", "--manager", "missing"], { cwd: caller.sessionCwd, sandboxed: true });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("no fresh heartbeat");
    expect(result.stdout).toBe("");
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
    expect((await send({})).stderr).toContain("does not match its sealed record");
  });
});
