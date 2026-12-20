import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, rm, stat, utimes } from "fs/promises";
import { join } from "path";
import { CREATING_GRACE_PERIOD_MS, isPidAliveCtx, isRecentlyCreatedDirCtx, LIFECYCLE_LOCK_STALE_MS,
  processStartEpochSecondsCtx, readRepoAgents, SPAWN_IN_PROGRESS_WINDOW_MS } from "./agents";
import { PREPARED_RETIREMENT_FILE, RETIREMENT_PAYLOAD_DIR, spawnCtx } from "./agent-lifecycle";
import { formatCheck, gatherCheck, runCheck } from "./check-command";
import { setUserHome, resetUserHome } from "./home";
import { formatLogTimestamp } from "./log-timestamp";
import { MOVE_CHECK_GIT_ENV } from "./peers/move-check";
import { listRepos } from "./registry";
import * as runtimeNames from "./runtime-names";
import { setSandboxedProcessOverride } from "./sandbox-detect";
import { createCliFixture, type CliFixture } from "./test-cli-runner";
import { makeSpawnResult } from "./test-utils";

let fixture: CliFixture;
let repo: string;
const repoId = "abc12345";
const session = (id: string) => runtimeNames.tmuxSessionName(repoId, id);

beforeEach(async () => {
  fixture = await createCliFixture();
  setUserHome(fixture.home);
  repo = await fixture.addRepo("app");
  await Bun.write(runtimeNames.repoIdFile(repo), repoId + "\n");
  isRecentlyCreatedDirCtx.set(async () => false);
  setSandboxedProcessOverride(() => false);
  spawnCtx.set(cmd => {
    if (cmd[0] === "tmux") return makeSpawnResult(0, "", "");
    throw new Error(`Unexpected subprocess: ${cmd.join(" ")}`);
  });
});

afterEach(async () => {
  spawnCtx.reset();
  isPidAliveCtx.reset();
  processStartEpochSecondsCtx.reset();
  isRecentlyCreatedDirCtx.reset();
  setSandboxedProcessOverride(null);
  resetUserHome();
  await fixture.cleanup();
});

async function report() {
  return gatherCheck(await listRepos());
}

test("reports missing and corrupt records and an invalid claude_pid", async () => {
  const corrupt = runtimeNames.agentDir(repo, "corrupt");
  const missing = runtimeNames.agentDir(repo, "missing");
  await mkdir(corrupt);
  await mkdir(missing);
  await Bun.write(join(corrupt, "meta.json"), "not json");
  const invalid = await fixture.addAgent(repo, "bad-pid", { worktree: false, claude_pid: -42 });
  const result = await report();
  expect(result.summary).toEqual({ errors: 3, warnings: 0 });
  expect(result.repos[0]!.problems).toEqual([
    { agent: "bad-pid", kind: "metadata", severity: "error", message: "missing or invalid claude_pid", target: join(invalid.agentDir, "meta.json") },
    { agent: "corrupt", kind: "metadata", severity: "error", message: expect.stringContaining("Failed to read"), target: join(corrupt, "meta.json") },
    { agent: "missing", kind: "metadata", severity: "error", message: expect.stringContaining("Missing"), target: join(missing, "meta.json") },
  ]);
});

test("checks worktree directories and exact branches with the move-check git environment", async () => {
  const missing = await fixture.addAgent(repo, "missing-tree");
  await rm(missing.sessionCwd, { recursive: true });
  await fixture.addAgent(repo, "missing-branch");
  await fixture.addAgent(repo, "shared", { worktree: false });
  const checked: string[] = [];
  spawnCtx.set((cmd, opts) => {
    if (cmd[0] === "tmux") return makeSpawnResult(0, "", "");
    expect(cmd.slice(0, 4)).toEqual(["git", "rev-parse", "--verify", "--quiet"]);
    expect(opts?.cwd).toBe(repo);
    expect(opts?.env).toMatchObject(MOVE_CHECK_GIT_ENV);
    checked.push(cmd[4]!);
    return cmd[4] === "refs/heads/agent/missing-tree" ? makeSpawnResult(0, "a".repeat(40), "") : makeSpawnResult(1, "", "");
  });
  const result = await report();
  expect(checked.sort()).toEqual(["refs/heads/agent/missing-branch", `refs/heads/agent/missing-branch-${repoId}`, "refs/heads/agent/missing-tree"]);
  expect(result.repos[0]!.problems).toEqual([
    { agent: "missing-branch", kind: "branch", severity: "error", message: `Missing branch (also checked refs/heads/agent/missing-branch-${repoId})`, target: "refs/heads/agent/missing-branch" },
    { agent: "missing-tree", kind: "worktree", severity: "error", message: "Missing worktree directory", target: missing.sessionCwd },
  ]);
});

test("accepts the legacy suffixed branch for a worktree coordinator", async () => {
  await fixture.addAgent(repo, "coordinator", { agentType: "coordinator" });
  await fixture.addAgent(repo, "untagged");
  await fixture.addAgent(repo, "worker", { agentType: "worker" });
  const checked: string[] = [];
  spawnCtx.set(cmd => {
    if (cmd[0] === "tmux") return makeSpawnResult(0, "", "");
    checked.push(cmd[4]!);
    return [`refs/heads/agent/coordinator-${repoId}`, `refs/heads/agent/untagged-${repoId}`].includes(cmd[4]!)
      ? makeSpawnResult(0, "a".repeat(40), "") : makeSpawnResult(1, "", "");
  });
  const result = await report();
  expect(checked.sort()).toEqual(["refs/heads/agent/coordinator", `refs/heads/agent/coordinator-${repoId}`,
    "refs/heads/agent/untagged", `refs/heads/agent/untagged-${repoId}`, "refs/heads/agent/worker", `refs/heads/agent/worker-${repoId}`]);
  expect(result.repos[0]!.problems).toEqual([
    { agent: "worker", kind: "branch", severity: "error", message: `Missing branch (also checked refs/heads/agent/worker-${repoId})`, target: "refs/heads/agent/worker" },
  ]);
});

test("reports old dead-writer staging and reclaim staging files even without an agent directory", async () => {
  await fixture.addAgent(repo, "existing", { worktree: false });
  isPidAliveCtx.set(pid => pid !== 12345);
  const staging = (id: string, suffix: string) => `${runtimeNames.agentDir(repo, id)}.lifecycle.lock.${suffix}`;
  const removed = staging("removed", "staging.12345." + crypto.randomUUID());
  const reclaim = staging("existing", "reclaim.staging.12345." + crypto.randomUUID());
  const handoff = `${runtimeNames.agentDir(repo, "existing")}.watchdog-handoff.lifecycle.lock.staging.12345.${crypto.randomUUID()}`;
  const live = staging("existing", `staging.${process.pid}.${crypto.randomUUID()}`);
  const recent = staging("existing", "staging.12345." + crypto.randomUUID());
  const old = new Date(Date.now() - LIFECYCLE_LOCK_STALE_MS - 10_000);
  for (const file of [removed, reclaim, handoff, live, recent]) {
    await Bun.write(file, "fixture staging record");
    if (file !== recent) await utimes(file, old, old);
  }
  const result = await report();
  expect(result.summary).toEqual({ errors: 0, warnings: 3 });
  expect(result.repos[0]!.problems).toEqual([
    { agent: "existing", kind: "lifecycle_staging", severity: "warning", message: "Abandoned lifecycle staging file (writer PID 12345 is dead)", target: reclaim },
    { agent: "existing", kind: "lifecycle_staging", severity: "warning", message: "Abandoned lifecycle staging file (writer PID 12345 is dead)", target: handoff },
    { agent: "removed", kind: "lifecycle_staging", severity: "warning", message: "Abandoned lifecycle staging file (writer PID 12345 is dead, agent directory is gone)", target: removed },
  ]);
  for (const file of [removed, reclaim, handoff, live, recent]) expect(await Bun.file(file).text()).toBe("fixture staging record");
});

test("matches the list's missing-manager rule within each repo", async () => {
  const other = await fixture.addRepo("other");
  await fixture.addAgent(other, "gone", { worktree: false });
  await fixture.addAgent(repo, "child", { worktree: false, manager: "gone", state: "stopped" });
  await fixture.addAgent(repo, "self", { worktree: false, manager: "self" });
  const result = await report();
  expect(result.summary).toEqual({ errors: 0, warnings: 1 });
  expect(result.repos[0]!.problems).toEqual([
    { agent: "child", kind: "missing_manager", severity: "warning", message: "Missing manager", target: "gone" },
  ]);
});

test("skips agents still being created, including one whose meta.json has not been published", async () => {
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0")).join("-") + " " +
    [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  const unpublished = runtimeNames.agentDir(repo, "unpublished");
  const early = await fixture.addAgent(repo, "early", { state: "creating" });
  await rm(early.sessionCwd, { recursive: true });
  await mkdir(unpublished);
  for (const dir of [unpublished, early.agentDir]) await Bun.write(join(dir, "agent.log"), `[${stamp}] [spawn] start id=fixture\n`);
  const recent = runtimeNames.agentDir(repo, "recent");
  await mkdir(recent);
  isRecentlyCreatedDirCtx.set(async path => path === recent);
  spawnCtx.set(cmd => {
    expect(cmd).toEqual(["tmux", "list-sessions", "-F", "#{session_name}"]);
    return makeSpawnResult(0, [session("unpublished"), session("early"), session("recent")].join("\n"), "");
  });
  expect((await report()).summary).toEqual({ errors: 0, warnings: 0 });
});

test("rehire and move-in get the full spawn window for unpublished metadata, without changing the reader grace", async () => {
  const restoring = runtimeNames.agentDir(repo, "restoring");
  await mkdir(restoring);
  const birthtime = (await stat(restoring)).birthtimeMs;
  isRecentlyCreatedDirCtx.reset();
  const clock = spyOn(Date, "now").mockReturnValue(birthtime + CREATING_GRACE_PERIOD_MS + 60_000);
  try {
    const reader = await readRepoAgents(repo, "app", false);
    expect(reader.errors).toHaveLength(1);
    expect(reader.errors[0]?.agentDir).toBe(restoring);
    expect(await runCheck([])).toEqual({ exitCode: 0, stdout: "Everything checked out.", stderr: "" });
    const metaPath = join(restoring, "meta.json");
    await Bun.write(metaPath, "not json");
    expect((await runCheck([])).exitCode).toBe(1);
    await rm(metaPath);
    clock.mockReturnValue(birthtime + SPAWN_IN_PROGRESS_WINDOW_MS + 1_000);
    const result = await report();
    expect(result.summary).toEqual({ errors: 1, warnings: 0 });
    expect(result.repos[0]!.problems[0]).toMatchObject({ agent: "restoring", kind: "metadata", target: join(restoring, "meta.json") });
  } finally {
    clock.mockRestore();
  }
});

test("retirement payloads suppress checkout errors but preserve manager and session checks, using the manifest timestamp or mtime", async () => {
  const now = Date.now();
  const old = new Date(now - SPAWN_IN_PROGRESS_WINDOW_MS - 10_000);
  const epoch = Math.floor(now / 1000);
  const pid = 12345;
  isPidAliveCtx.set(value => value === pid);
  processStartEpochSecondsCtx.set(value => value === pid ? epoch : null);
  const payload = async (id: string, date?: Date) => {
    const agent = await fixture.addAgent(repo, id, { manager: "gone", tmux_session: session(id),
      ...(date && { claude_pid: String(pid), claude_pid_epoch: epoch }) });
    await rm(agent.sessionCwd, { recursive: true });
    const path = join(agent.agentDir, RETIREMENT_PAYLOAD_DIR);
    await mkdir(path);
    if (date) await Bun.write(join(path, PREPARED_RETIREMENT_FILE), JSON.stringify({ retiredAt: date.toISOString() }));
    return path;
  };
  const recentManifest = await payload("recent-manifest", new Date(now));
  await utimes(recentManifest, old, old);
  const staleManifest = await payload("stale-manifest", old);
  await payload("recent-unpublished");
  const staleUnpublished = await payload("stale-unpublished");
  await utimes(staleUnpublished, old, old);
  const commands: string[][] = [];
  spawnCtx.set(cmd => {
    commands.push(cmd);
    return makeSpawnResult(cmd[0] === "tmux" ? 0 : 1, "", "");
  });
  const result = await runCheck(["--json"]);
  expect(result.exitCode).toBe(0);
  expect(commands).toEqual([["tmux", "list-sessions", "-F", "#{session_name}"]]);
  expect(JSON.parse(result.stdout)).toEqual({ repos: [{ name: "app", path: repo, problems: [
    { agent: "recent-manifest", severity: "warning", kind: "missing_manager", message: "Missing manager", target: "gone" },
    { agent: "recent-manifest", severity: "warning", kind: "missing_session", message: "Agent process 12345 is alive but its tmux session is gone", target: session("recent-manifest") },
    { agent: "recent-unpublished", severity: "warning", kind: "missing_manager", message: "Missing manager", target: "gone" },
    { agent: "stale-manifest", severity: "warning", kind: "missing_manager", message: "Missing manager", target: "gone" },
    { agent: "stale-manifest", severity: "warning", kind: "missing_session", message: "Agent process 12345 is alive but its tmux session is gone", target: session("stale-manifest") },
    { agent: "stale-manifest", severity: "warning", kind: "unfinished_retirement", message: "Unfinished retirement", target: staleManifest },
    { agent: "stale-unpublished", severity: "warning", kind: "missing_manager", message: "Missing manager", target: "gone" },
    { agent: "stale-unpublished", severity: "warning", kind: "unfinished_retirement", message: "Unfinished retirement", target: staleUnpublished },
  ] }], summary: { errors: 0, warnings: 8 } });
  expect(await Bun.file(join(staleManifest, PREPARED_RETIREMENT_FILE)).exists()).toBe(true);
  expect((await stat(staleUnpublished)).isDirectory()).toBe(true);
});

test("closing retire, merge and nuke operations skip checkout errors after the retirement payload is gone", async () => {
  const recent = formatLogTimestamp();
  const old = formatLogTimestamp(new Date(Date.now() - SPAWN_IN_PROGRESS_WINDOW_MS - 10_000));
  for (const [id, log] of [
    ["retiring", `[${recent}] Agent retired\n`],
    ["merging", `[${recent}] Merge complete - archiving and closing agent\n[${recent}] Worktree removed\n`],
    ["nuking", `[${recent}] Agent nuked\n`],
    ["stale", `[${old}] Agent retired\n`],
    ["rehired", `[${recent}] Agent retired\n[${recent}] [rehire] Reconstructed from archive\n`],
  ] as const) {
    const agent = await fixture.addAgent(repo, id, id === "retiring" ? { manager: "gone" } : {});
    await rm(agent.sessionCwd, { recursive: true });
    await Bun.write(join(agent.agentDir, "agent.log"), log);
  }
  spawnCtx.set(cmd => makeSpawnResult(cmd[0] === "tmux" ? 0 : 1, "", ""));
  const result = await report();
  expect(result.summary).toEqual({ errors: 4, warnings: 1 });
  expect(result.repos[0]!.problems.map(({ agent, kind }) => [agent, kind])).toEqual([
    ["rehired", "branch"], ["rehired", "worktree"], ["retiring", "missing_manager"], ["stale", "branch"], ["stale", "worktree"],
  ]);
});

test("reports only orphan sessions under the checked repo prefix", async () => {
  await fixture.addAgent(repo, "live", { worktree: false, state: "running", tmux_session: session("live") });
  const archived = join(runtimeNames.archiveDir(repo), "archived");
  await mkdir(archived, { recursive: true });
  await Bun.write(join(archived, "meta.json"), JSON.stringify({ id: "archived", worktree: true, claude_pid: "", tmux_session: session("archived") }));
  spawnCtx.set(cmd => {
    expect(cmd).toEqual(["tmux", "list-sessions", "-F", "#{session_name}"]);
    return makeSpawnResult(0, [session("live"), session("archived"), session("orphan"), "itsybitsy-deadbeef-other", "ib-coordinator", "personal"].join("\n"), "");
  });
  const result = await report();
  expect(result.summary).toEqual({ errors: 0, warnings: 1 });
  expect(result.repos[0]!.problems).toEqual([
    { agent: "orphan", kind: "orphan_session", severity: "warning", message: "Orphan tmux session", target: session("orphan") },
  ]);
});

test("stale stored states, dead or missing PIDs, and unverifiable process identities are normal stopped agents", async () => {
  const epoch = Math.floor(Date.now() / 1000);
  const missingSession = async (id: string, meta: Record<string, unknown>) => fixture.addAgent(repo, id, {
    worktree: false, tmux_session: session(id), claude_pid_epoch: epoch, ...meta,
  });
  await missingSession("complete", { state: "complete", claude_pid: "12345" });
  await missingSession("running", { state: "running", claude_pid: "12346" });
  await missingSession("empty", { state: "running", claude_pid: "" });
  await missingSession("legacy", { state: "waiting", claude_pid: "12347", claude_pid_epoch: undefined });
  await missingSession("unknown-start", { state: "running", claude_pid: "12348" });
  await missingSession("recycled", { state: "complete", claude_pid: "12349" });
  isPidAliveCtx.set(pid => pid >= 12347);
  processStartEpochSecondsCtx.set(pid => pid === 12349 ? epoch - 120 : null);
  expect(await runCheck([])).toEqual({ exitCode: 0, stdout: "Everything checked out.", stderr: "" });
});

test("warns about an affirmatively live CLI process with a missing session in the checked repo", async () => {
  const pid = 12345;
  const epoch = Math.floor(Date.now() / 1000);
  isPidAliveCtx.set(value => value === pid);
  processStartEpochSecondsCtx.set(value => value === pid ? epoch : null);
  const meta = { worktree: false, state: "complete", claude_pid: String(pid), claude_pid_epoch: epoch };
  await fixture.addAgent(repo, "stranded", { ...meta, tmux_session: session("stranded") });
  await fixture.addAgent(repo, "present", { ...meta, tmux_session: session("present") });
  await fixture.addAgent(repo, "other-prefix", { ...meta, tmux_session: "itsybitsy-deadbeef-other" });
  await fixture.addAgent(repo, "creating", { ...meta, state: "creating", created_epoch: epoch, tmux_session: session("creating") });
  spawnCtx.set(cmd => {
    expect(cmd).toEqual(["tmux", "list-sessions", "-F", "#{session_name}"]);
    return makeSpawnResult(0, session("present"), "");
  });
  const result = await runCheck(["--json"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ repos: [{ name: "app", path: repo, problems: [
    { agent: "stranded", kind: "missing_session", severity: "warning", message: "Agent process 12345 is alive but its tmux session is gone", target: session("stranded") },
  ] }], summary: { errors: 0, warnings: 1 } });
  const text = await runCheck([]);
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toBe(`app (${repo})\n  stranded\n    warning: Agent process 12345 is alive but its tmux session is gone — ${session("stranded")}\nSummary: 0 errors, 1 warning`);
});

test("unavailable external reads are skipped", async () => {
  await fixture.addAgent(repo, "active", { state: "running", tmux_session: session("active") });
  spawnCtx.set(() => makeSpawnResult(128, "", "unavailable"));
  expect((await report()).summary).toEqual({ errors: 0, warnings: 0 });
});

test("CLI clean output, repo scope, JSON shape, and error/warning exit codes", async () => {
  // No stored id => no tmux server to query. The CLI driver must not touch a
  // live server, even a read-only list, from an isolated fixture.
  await rm(runtimeNames.repoIdFile(repo));
  const other = await fixture.addRepo("other");
  await fixture.addAgent(repo, "clean", { worktree: false });
  let result = await fixture.run(["check"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("Everything checked out.");
  const child = await fixture.addAgent(repo, "child", { worktree: false, manager: "gone" });
  await fixture.addAgent(other, "bad", { worktree: false, claude_pid: -42 });
  result = await fixture.run(["check", "--repo", "app", "--json"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ repos: [{ name: "app", path: repo, problems: [
    { agent: "child", severity: "warning", kind: "missing_manager", message: "Missing manager", target: "gone" },
  ] }], summary: { errors: 0, warnings: 1 } });
  result = await fixture.run(["check", "--repo", other]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("error: missing or invalid claude_pid");
  expect(result.stdout).toContain("Summary: 1 error, 0 warnings");
  result = await fixture.run(["check"]);
  expect(result.exitCode).toBe(1);
  const gathered = await report();
  expect(result.stdout.trim()).toBe(formatCheck(gathered, false));
  expect(await Bun.file(join(child.agentDir, "meta.json")).exists()).toBe(true);
  expect((await fixture.run(["check", "--fix"])).exitCode).toBe(1);
  expect((await fixture.run(["check", "--repo"])).exitCode).toBe(1);
  result = await fixture.run(["check"], { sandboxed: true });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Run it as the user outside the agent sandbox");
});
