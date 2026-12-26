import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { visibleWidth } from "@mariozechner/pi-tui";
import { brokerProcessParentCtx } from "./read-broker";
import { resetUserHome, setUserHome } from "./home";
import type { CachedAgent } from "./peers/remote-agents";
import { handleReadRequest } from "./read-broker";
import { userQuestionsFile } from "./runtime-names";
import { teamsPath, writeTeams } from "./teams";
import { createCliFixture, withFixtureWatchdog, type CliFixture } from "./test-cli-runner";

describe("typed watchdog views", () => {
  let cli: CliFixture;
  const deps = { verifySeal: async () => ({ ok: true as const }) };

  beforeEach(async () => {
    cli = await createCliFixture();
    setUserHome(cli.home);
  });
  afterEach(async () => {
    resetUserHome();
    await cli.cleanup();
  });

  test("info and tree use the watchdog's registered scope while preserving direct formatting", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller", { tmux_session: "" });
    await cli.addAgent(other, "target", { nickname: "alias", tmux_session: "", prompt: "Cross-repo prompt\nSecond line" });
    const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
    await withFixtureWatchdog(caller, deps, async () => {
      const info = await cli.run(["info", "@other/alias"], options);
      const direct = await cli.run(["info", "@other/alias"]);
      expect(info).toMatchObject({ exitCode: 0, stdout: direct.stdout, stderr: "", violations: [] });
      expect(info.stdout).toContain("Prompt:       Cross-repo prompt\n              Second line");
      for (const command of ["tree", "agents"]) {
        const view = await cli.run([command, "--verbose"], options);
        expect(view).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
        expect(view.stdout).toContain("Cross-repo prompt Second line");
      }
    });
  });

  test("list and tree read connected peers by default and honor --no-peers through the watchdog", async () => {
    const repo = await cli.addRepo("app");
    const caller = await cli.addAgent(repo, "caller", { tmux_session: "" });
    const generation = crypto.randomUUID();
    const peerDir = join(cli.home, ".itsybitsy", "peer");
    await Bun.write(join(peerDir, "endpoint.lock"), `${process.pid}\n${generation}`);
    const agent = { repo: "app", repoName: "Remote App", id: "agent-d1a2b3c4", nickname: "Helper", state: "waiting",
      model: "sonnet", summary: "Review the patch", createdEpoch: 1_700_000_001 };
    const address = "laptop-b/app/agent-d1a2b3c4";
    const coordinator = { ...agent, id: "lead", nickname: null, agentType: "repo-coordinator", createdEpoch: 1_700_000_000 };
    const agents: CachedAgent[] = [{ ...agent, manager: "lead" }, coordinator];
    const cacheFile = join(peerDir, "remote-agents.json");
    const snapshot = { generation, peers: [
      { name: "Laptop B", connected: true, agents },
      { name: "offline", connected: false, agents: [agent] },
    ] };
    await Bun.write(cacheFile, JSON.stringify(snapshot));

    const list = await cli.run(["ls", "--json"]);
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout).slice(-2)).toMatchObject([
      { address: "laptop-b/app/lead", agentType: "repo-coordinator" },
      { id: agent.id, address, peer: "laptop-b", repo: "Remote App",
        nickname: "Helper", manager: "lead", summary: "Review the patch", orphaned: false },
    ]);
    for (const command of ["list", "tree"]) {
      const direct = await cli.run([command]);
      expect(direct.exitCode).toBe(0);
      expect(direct.stdout).toContain(`${address} (Helper)`);
      expect(direct.stdout).not.toContain("offline/app");
      if (command === "tree") {
        expect(direct.stdout).toContain("Review the patch");
        expect(direct.stdout).not.toContain("laptop-b/app/lead");
      } else {
        expect(direct.stdout.indexOf("laptop-b/app/lead")).toBeLessThan(direct.stdout.indexOf(address));
      }
    }

    const id = "0".repeat(32);
    const narrowTree = (width: number) => handleReadRequest({
      ...caller, id, agentId: caller.id, text: JSON.stringify({ id, v: 1, op: "tree", verbose: false, width }),
    }, "tree", deps);
    for (const [width, expectedLabel, stateOffset] of [
      [36, address, 0],
      [29, address, 1],
      [20, "…/app/agent-d1a2b3c4", 1],
    ] as const) {
      const narrow = await narrowTree(width);
      expect(narrow.exitCode).toBe(0);
      const lines = narrow.stdout.split("\n");
      const row = lines.findIndex(line => line.includes(expectedLabel));
      expect(row).toBeGreaterThanOrEqual(0);
      expect(lines[row + stateOffset]).toContain("waiting");
      expect(lines[row + stateOffset + 1]).toContain("Review the patch");
      expect(lines.slice(row, row + stateOffset + 2).map(visibleWidth).every(columns => columns <= width)).toBe(true);
    }

    const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
    await withFixtureWatchdog(caller, deps, async () => {
      for (const command of ["list", "agents"]) {
        const withPeers = await cli.run([command], options);
        expect(withPeers.exitCode).toBe(0);
        expect(withPeers.stdout).toContain(address);
        const localOnly = await cli.run([command, "--no-peers"], options);
        expect(localOnly.exitCode).toBe(0);
        expect(localOnly.stdout).toContain("caller");
        expect(localOnly.stdout).not.toContain("laptop-b");
      }
    });

    const names = [
      "ios-production-release-notes-review",
      "macos-production-release-notes-review",
      "watch-os-production-release-notes-review",
    ];
    agents.push(...names.map(id => ({ ...agent, id })));
    await Bun.write(cacheFile, JSON.stringify(snapshot));
    const named = await narrowTree(40);
    expect(named.exitCode).toBe(0);
    const namedLines = named.stdout.split("\n");
    for (const name of names) {
      const row = namedLines.findIndex(line => line.includes(name));
      expect(row).toBeGreaterThanOrEqual(0);
      expect(namedLines[row + 1]).toContain("waiting");
      expect(namedLines.slice(row, row + 2).map(visibleWidth).every(columns => columns <= 40)).toBe(true);
    }

    agents.push({ ...agent, id: "release-ui", state: "rate_limited" });
    await Bun.write(cacheFile, JSON.stringify(snapshot));
    const narrowState = await narrowTree(14);
    expect(narrowState.exitCode).toBe(0);
    const stateLines = narrowState.stdout.split("\n");
    const releaseRow = stateLines.findIndex(line => line.includes("release-ui"));
    expect(releaseRow).toBeGreaterThanOrEqual(0);
    expect(stateLines[releaseRow + 1]).toContain("rate_limited");
    expect(visibleWidth(stateLines[releaseRow + 1]!)).toBeLessThanOrEqual(14);
  });

  // One brokered command per test: each takes a noticeable part of the 5 s limit on a busy machine.
  describe.each(["list", "tree"])("%s --repo through the watchdog", (command) => {
    async function runFiltered(key: (other: string, cwd: string) => string, flags: readonly string[] = []) {
      const own = await cli.addRepo("own");
      const other = await cli.addRepo("other");
      const caller = await cli.addAgent(own, "caller", { tmux_session: "" });
      await cli.addAgent(other, "target", { tmux_session: "" });
      const generation = crypto.randomUUID();
      const peerDir = join(cli.home, ".itsybitsy", "peer");
      await Bun.write(join(peerDir, "endpoint.lock"), `${process.pid}\n${generation}`);
      await Bun.write(join(peerDir, "remote-agents.json"), JSON.stringify({ generation, peers: [
        { name: "laptop-b", connected: true, agents: [
          { repo: "other", id: "remote-target", state: "waiting" },
          { repo: "elsewhere", id: "remote-only", state: "waiting" },
        ] },
      ] }));
      return withFixtureWatchdog(caller, deps, () =>
        cli.run([command, "--repo", key(other, caller.sessionCwd), ...flags], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true }));
    }
    const both = { shown: [" target ", "laptop-b/other/remote-target"], hidden: ["caller", "@system", "remote-only"] };

    test.each([
      { by: "a name", key: () => "other", ...both },
      { by: "a path", key: (other: string) => other, ...both },
      // Relative to the caller, not to its watchdog.
      { by: "a relative path", key: (other: string, cwd: string) => relative(cwd, other), ...both },
      { by: "a name with --no-peers", key: () => "other", flags: ["--no-peers"], shown: [" target "], hidden: ["laptop-b"] },
      { by: "the name of a repo that only a peer has", key: () => "elsewhere",
        shown: ["laptop-b/elsewhere/remote-only"], hidden: [" target ", "@system"] },
    ])("selects by $by", async ({ key, flags, shown, hidden }) => {
      const result = await runFiltered(key, flags);
      expect(result).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      for (const text of shown) expect(result.stdout).toContain(text);
      for (const text of hidden) expect(result.stdout).not.toContain(text);
    });

    test("refuses an unknown repo", async () => {
      expect(await runFiltered(() => "missing")).toMatchObject({
        exitCode: 1, stdout: "", stderr: "Repo not found: missing\n", violations: [],
      });
    });
  });

  test.each([
    { repo: "a linked repo by its registered path", key: "link", exitCode: 0, output: "linked" },
    { repo: "a linked repo by name", key: "target", exitCode: 0, output: "linked" },
    { repo: "a linked repo by its physical path", key: "physical", exitCode: 1, output: "Repo not found: " },
    { repo: "a missing folder by name", key: "gone", exitCode: 0, output: "No agents found in gone." },
    { repo: "a missing folder by a long path", key: "gonePath", exitCode: 0, output: "No agents found in gone." },
  ])("tree --repo resolves $repo like the direct command", async ({ key: which, exitCode, output }) => {
    const own = await cli.addRepo("own");
    const caller = await cli.addAgent(own, "caller", { tmux_session: "" });
    const target = await cli.addRepo("target");
    await cli.addAgent(target, "linked", { tmux_session: "" });
    const link = join(cli.root, "link");
    await symlink(target, link);
    const gone = join(cli.root, "x".repeat(200), "y".repeat(200), "gone");
    const registry = join(cli.home, ".itsybitsy", "repos.json");
    const { repos } = await Bun.file(registry).json();
    await Bun.write(registry, JSON.stringify({ repos: [...repos.map((repo: { path: string }) =>
      repo.path === target ? { ...repo, path: link } : repo), { path: gone, name: "gone" }] }));
    const paths: Record<string, string> = { link, physical: target, gonePath: gone };
    const key = paths[which] ?? which;

    const direct = await cli.run(["tree", "--repo", key]);
    expect(direct.exitCode).toBe(exitCode);
    expect(direct.stdout + direct.stderr).toContain(output);
    const brokered = await withFixtureWatchdog(caller, deps, () =>
      cli.run(["tree", "--repo", key], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true }));
    expect(brokered).toMatchObject({ exitCode, stdout: direct.stdout, stderr: direct.stderr, violations: [] });
  });

  test("questions keeps --all and active-agent filtering across repos", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller");
    await cli.addAgent(other, "target");
    const questions = [
      { id: "q1", agent: "target", question: "pending question", status: "pending", timestamp: "now" },
      { id: "q2", agent: "target", question: "answered question", status: "acknowledged", timestamp: "earlier" },
      { id: "q3", agent: "gone", question: "retired question", status: "pending", timestamp: "earliest" },
    ];
    await Bun.write(userQuestionsFile(other), JSON.stringify({ questions }));
    const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
    await withFixtureWatchdog(caller, deps, async () => {
      const pending = await cli.run(["questions"], options);
      expect(pending).toMatchObject({ exitCode: 0, stdout: "[other] target (q1)\n  pending question\n  now\n\n", violations: [] });
      const all = await cli.run(["q", "-a"], options);
      expect(all).toMatchObject({ exitCode: 0, violations: [] });
      expect(all.stdout).toContain("[other] target (q2) [acknowledged]");
      expect(all.stdout).not.toContain("retired question");
    });
  });

  test("roster and nickname inspect cross-repo agents without mutating team membership", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller", { tmux_session: "" });
    const target = await cli.addAgent(other, "target", { nickname: "alias", tmux_session: "" });
    await writeTeams({ teams: { team: { created_by: target.id, created_epoch: 1, members: [target.id, caller.id, "gone"] } } });
    const before = await Bun.file(teamsPath()).text();
    const options = { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true };
    await withFixtureWatchdog(caller, deps, async () => {
      const roster = await cli.run(["roster", "@team"], options);
      expect(roster).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(roster.stdout).toContain("target  other");
      expect(roster.stdout).toContain("caller  own");
      expect(roster.stdout).not.toContain("gone");
      expect(await Bun.file(teamsPath()).text()).toBe(before);
      expect(await cli.run(["nickname", "@other/alias"], options)).toMatchObject({ exitCode: 0, stdout: "alias\n", violations: [] });
      expect(await cli.run(["nickname", "@own/caller"], options)).toMatchObject({ exitCode: 0, stdout: "(no nickname set)\n", violations: [] });
    });
  });

  test("an external questions file cannot be read through a link", async () => {
    const repo = await cli.addRepo("own");
    const caller = await cli.addAgent(repo, "caller");
    const outside = join(cli.root, "outside.json");
    await Bun.write(outside, JSON.stringify({ questions: [
      { id: "q1", agent: caller.id, status: "pending", timestamp: "now", question: "unrelated file" },
    ] }));
    await symlink(outside, userQuestionsFile(repo));
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["questions"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "" });
    expect(result.stderr).toContain("Could not safely read questions");
  });

  test("oversized questions are reported as a read failure", async () => {
    const repo = await cli.addRepo("own");
    const caller = await cli.addAgent(repo, "caller");
    await Bun.write(userQuestionsFile(repo), "x".repeat(4 * 1024 * 1024 + 1));
    const result = await withFixtureWatchdog(caller, deps, () => cli.run(["questions"], {
      cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true,
    }));
    expect(result).toMatchObject({ exitCode: 1, stdout: "" });
    expect(result.stderr).toContain("File exceeds the read limit");
  });

  test("a malformed questions document fails while a missing file is empty", async () => {
    const repo = await cli.addRepo("own");
    const caller = await cli.addAgent(repo, "caller");
    await withFixtureWatchdog(caller, deps, async () => {
      const run = () => cli.run(["questions"], { cwd: caller.sessionCwd, home: cli.cwd, sandboxed: true });
      expect(await run()).toMatchObject({ exitCode: 0, stdout: "No pending questions\n", violations: [] });
      await Bun.write(userQuestionsFile(repo), '{"questions":"not an array"}');
      const result = await run();
      expect(result).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(result.stderr).toContain("expected a questions array");
      await Bun.write(userQuestionsFile(repo), JSON.stringify({ questions: [
        { id: "q1", agent: "retired", question: "old question", timestamp: "now", status: "acknowledged" },
        { id: "q2", agent: caller.id, question: "pending question", timestamp: null, status: "pending" },
      ] }));
      const invalidPending = await run();
      expect(invalidPending).toMatchObject({ exitCode: 1, stdout: "", violations: [] });
      expect(invalidPending.stderr).toContain(`Malformed questions file in ${repo}: invalid row at index 1`);
    });
  });

  test("untrusted request fields are rejected before requester or target lookup", async () => {
    const caller = await cli.addAgent(await cli.addRepo("own"), "caller");
    const id = "0".repeat(32);
    for (const request of [
      { op: "questions", all: true, file: "/etc/hosts" },
      { op: "tree", verbose: true, width: 1e10 },
      { op: "tree", verbose: true, width: 120, noPeers: "true" },
      { op: "tree", verbose: true, width: 120, repo: "" },
      { op: "tree", verbose: true, width: 120, repo: 42 },
      { op: "state", json: true, verbose: false, repo: "own" },
      { op: "info", target: caller.id, command: "git" },
      { op: "nickname", target: caller.id, clear: true },
      { op: "roster", team: "team", prune: true },
      { op: "state", json: true, verbose: false, cleanup: true },
    ] as const) {
      const ctx = { ...caller, id, agentId: caller.id, text: JSON.stringify({ id, v: 1, ...request }) };
      const result = await handleReadRequest(ctx, request.op, { verifySeal: async () => { throw new Error("must not verify"); } });
      expect(result).toMatchObject({ ok: false, stderr: `Error: invalid ${request.op} request` });
    }
  });

  test("read-only state handles a cross-repo manager and leaves cleanup direct", async () => {
    const own = await cli.addRepo("own");
    const other = await cli.addRepo("other");
    const caller = await cli.addAgent(own, "caller", { tmux_session: "" });
    await cli.addAgent(other, "manager", { nickname: "boss", tmux_session: "" });
    await cli.addAgent(other, "child", { manager: "manager", tmux_session: "", claude_pid: "42", watchdog_pid: 42 });
    await cli.addAgent(other, "other-worker", { tmux_session: "" });
    const lookedUp: number[] = [];
    brokerProcessParentCtx.set(async pid => {
      lookedUp.push(pid);
      return null;
    });
    try {
      const result = await withFixtureWatchdog(caller, deps, () => cli.run(["state", "--json", "-v", "--manager", "@other/boss"], {
        cwd: caller.sessionCwd, sandboxed: true, home: cli.cwd,
      }));
      expect(result).toMatchObject({ exitCode: 0, stderr: "", violations: [] });
      expect(JSON.parse(result.stdout)).toMatchObject({
        agents: [{ id: "child", repo: "other", claude_pid: null, watchdog_pid: null, unexpected_children: [] }],
      });
      expect(JSON.parse(result.stdout)).not.toHaveProperty("orphans");
      expect(JSON.parse(result.stdout)).not.toHaveProperty("cleanup_actions");
      expect(lookedUp).toEqual([]);
      const cleanup = await cli.run(["state", "--cleanup", "--dry-run"], { cwd: caller.sessionCwd, sandboxed: true, home: cli.cwd });
      expect(cleanup).toMatchObject({ exitCode: 0, stdout: "No repos registered. Use 'ib add <path>' to add one.\n" });
    } finally { brokerProcessParentCtx.reset(); }
  });
});
