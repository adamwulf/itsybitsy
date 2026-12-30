import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "./agents";
import { agentsDir } from "./runtime-names";
import { makeAgent } from "./test-utils";
import { refreshAgentSandbox } from "./ib-commands";
import { REGULAR_AGENT_DEFAULT_ALLOW, REGULAR_AGENT_DEFAULT_DENY } from "./settings-builder";
import { agentSettingsLocalPath, approveDenials, grantAgentPermission, INVALID_PERMISSION_ENTRY, readAgentPolicy, setAgentSpawnCapability } from "./agent-permissions";

let repo: string;
let agent: Agent;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "ib-agent-permissions-"));
  agent = makeAgent({ id: "worker", repoPath: repo });
  // No tmux session: telling the agent fails at once, without reaching tmux.
  agent.meta.tmux_session = "";
});
afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

const allowList = async () => (await Bun.file(agentSettingsLocalPath(agent)).json()).permissions.allow;

test("grantAgentPermission adds the entry, then reports a failed notify without undoing it", async () => {
  expect(await grantAgentPermission(agent, "Bash(git status:*)")).toEqual({ ok: true, notifyError: "Agent has no tmux session" });
  expect(await allowList()).toEqual(["Bash(git status:*)"]);
});

test("grantAgentPermission refuses a listed entry, a malformed settings file and a disallowed entry with the dialog's notice", async () => {
  await grantAgentPermission(agent, "Read");
  expect(await grantAgentPermission(agent, "Read")).toEqual({ ok: false, error: "Already in allow list" });
  expect(await allowList()).toEqual(["Read"]);

  expect(await grantAgentPermission(agent, "Bash(foo; rm -rf /)")).toEqual({ ok: false, error: INVALID_PERMISSION_ENTRY });
  expect(await allowList()).toEqual(["Read"]);

  await Bun.write(agentSettingsLocalPath(agent), "{ not json");
  const malformed = await grantAgentPermission(agent, "Write");
  expect(malformed.ok).toBe(false);
  expect(!malformed.ok && malformed.error).toStartWith("Failed: Malformed JSON");
  expect(await Bun.file(agentSettingsLocalPath(agent)).text()).toBe("{ not json");
});

test("setAgentSpawnCapability writes the override and the in-memory record, or fails when meta.json is missing", async () => {
  expect(await setAgentSpawnCapability(agent, true)).toEqual({ ok: false, error: "Failed: meta.json missing for worker" });
  expect(agent.meta.canSpawnChildren).toBeUndefined();

  const metaPath = join(agentsDir(repo), "worker", "meta.json");
  await Bun.write(metaPath, JSON.stringify(agent.meta));
  expect(await setAgentSpawnCapability(agent, true)).toEqual({ ok: true, notifyError: "Agent has no tmux session" });
  expect((await Bun.file(metaPath).json()).canSpawnChildren).toBe(true);
  expect(agent.meta.canSpawnChildren).toBe(true);
});

test("approveDenials refuses archived agents and both representations of the system coordinator", async () => {
  const approvals = [{ kind: "tool", pattern: "Bash(git push:*)" }] as const;
  const archived = { ...agent, archived: true } as Agent;
  expect(await approveDenials(archived, approvals)).toMatchObject({ ok: false, stderr: "The agent is archived" });
  for (const system of [
    { ...agent, meta: { ...agent.meta, agentType: "system-coordinator" } },
    makeAgent({ id: "ib-coordinator", repoPath: repo, meta: { ...agent.meta, id: "ib-coordinator", tmux_session: "ib-coordinator" } }),
  ]) {
    await Bun.write(join(agentsDir(repo), system.id, "meta.json"), JSON.stringify(system.meta));
    const refused = await approveDenials(system, approvals);
    expect(refused.ok).toBe(false);
    expect(refused.stderr).toContain("system coordinator");
    expect((await refreshAgentSandbox(system)).stderr).toContain("system coordinator");
    expect(await Bun.file(agentSettingsLocalPath(system)).exists()).toBe(false);
  }
  expect(await Bun.file(agentSettingsLocalPath(archived)).exists()).toBe(false);
});

test("approvals for a repo coordinator cannot follow an R reset to its replacement", async () => {
  const selected = makeAgent({ id: "coord", repoPath: repo });
  Object.assign(selected.meta, { agentType: "repo-coordinator", worktree: false });
  const replacement = { ...selected.meta, session_id: crypto.randomUUID() };
  await Bun.write(join(agentsDir(repo), selected.id, "meta.json"), JSON.stringify(replacement));
  const result = await approveDenials(selected, [{ kind: "tool", pattern: "mcp__test__inspect" }]);
  expect(result.stderr).toContain("session changed");
  expect(await Bun.file(agentSettingsLocalPath(selected)).exists()).toBe(false);
});

test("approveDenials changes nothing for an agent that is gone", async () => {
  const result = await approveDenials(agent, [{ kind: "tool", pattern: "Bash(git push:*)" }]);
  expect(result).toMatchObject({ ok: false, stderr: "Agent 'worker' not found" });
  expect(await Bun.file(agentSettingsLocalPath(agent)).exists()).toBe(false);
});

test("approveDenials says which approvals are saved when the refresh fails", async () => {
  await Bun.write(join(agentsDir(repo), "worker", "meta.json"), JSON.stringify({ ...agent.meta, agentType: "no-such-type" }));
  const tool = { kind: "tool", pattern: "Bash(git push:*)" } as const;
  expect((await approveDenials(agent, [tool])).stderr).toStartWith("The approvals are saved, but the refresh failed: ");
  expect((await approveDenials(agent, [tool, { kind: "domain", domain: "a.example" }])).stderr)
    .toStartWith("Saved only Bash(git push:*), but the refresh failed: ");
  expect((await approveDenials(agent, [{ kind: "domain", domain: "a.example" }])).stderr).not.toContain("aved");
  expect(await allowList()).toEqual(["Bash(git push:*)"]);
});

test("readAgentPolicy reads what each CLI's hook does: the built-in defaults count for codex and agy", async () => {
  await Bun.write(agentSettingsLocalPath(agent), JSON.stringify({ permissions: { allow: ["Bash(make:*)"], deny: ["Bash(rm:*)"] } }));
  for (const model of ["claude:sonnet", "codex:gpt-5", "agy:default"]) {
    await Bun.write(join(agentsDir(repo), "worker", "meta.json"), JSON.stringify({ ...agent.meta, model, paths: { allowRead: [], allowWrite: [], deny: [] } }));
    const { allow, deny } = await readAgentPolicy(agent);
    expect(allow).toContain("Bash(make:*)");
    expect(deny).toContain("Bash(rm:*)");
    const defaults = model !== "claude:sonnet";
    expect(REGULAR_AGENT_DEFAULT_ALLOW.every(entry => allow.includes(entry))).toBe(defaults);
    expect(REGULAR_AGENT_DEFAULT_DENY.every(entry => deny.includes(entry))).toBe(defaults);
  }
});

test.if(process.platform === "darwin")("readAgentPolicy says whether the sandbox is on", async () => {
  for (const enabled of [true, false]) {
    await Bun.write(join(agentsDir(repo), "worker", "meta.json"), JSON.stringify({ ...agent.meta, sandbox: { enabled, rawAllow: [], domains: ["a.example"] } }));
    expect(await readAgentPolicy(agent)).toMatchObject({ sandboxed: enabled, domains: ["a.example"], agentsDir: realpathSync(agentsDir(repo)) });
  }
});
