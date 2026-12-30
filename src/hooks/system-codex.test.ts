import { fixtureProcessAncestry } from "../test-utils";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDenials } from "../agents";
import { addChat } from "../channels/access";
import { writeCachedChatId } from "../channels/chat-id-cache";
import { fetchCtx } from "../channels/telegram-client";
import { coordinatorSpawnCtx, isClearedSystemCommandTarget, recordClearedSystemCommandTarget, resetCoordinatorHome, setCoordinatorHome, systemCodexStartupPrompt, type SystemCodexLaunch } from "../coordinator";
import { resetUserHome, setUserHome } from "../home";
import * as systemCaller from "../peers/remote-start-caller";
import { isSystemCodexLaunchCaller, systemCodexNonceCtx, systemCodexProcessTableCtx } from "../peers/remote-start-caller";
import { readSystemTurnState } from "../system-coordinator-state";
import { runIsolatedCli } from "../test-cli-runner";
import { runCodexDispatcher } from "./codex-dispatcher";
import { hookSystemCodexEvent } from "./system-codex";

describe("system Codex hooks", () => {
  const session = "10000000-0000-4000-8000-000000000001";
  const nextSession = "10000000-0000-4000-8000-000000000002";
  const started = "Sat Nov 21 12:01:00 2026";
  const launch: SystemCodexLaunch = {
    paneId: "%2", socket: "/fixture/tmux.sock", executable: "/fixture/tmux", ibBinaryPath: "/fixture/ib",
    panePid: 201, startedAt: Date.parse(started) / 1000,
    nativePid: 201, nativeStartedAt: Date.parse(started) / 1000,
    launchId: "10000000-0000-4000-8000-000000000003", model: "codex:gpt-5.4",
  };
  let user: string;
  let home: string;

  beforeEach(async () => {
    user = await mkdtemp(join(tmpdir(), "system-codex-hook-"));
    launch.ibBinaryPath = join(user, "test ib");
    home = join(user, ".itsybitsy");
    setUserHome(user);
    setCoordinatorHome(home);
    await mkdir(join(home, "agent-types"), { recursive: true });
    await Bun.write(join(home, "agent-types", "_all.md"),
      '---\nname: _all\nspawnable: false\npaths:\n  deny: ["~/.itsybitsy/peer/secret.key"]\n---\n');
    await Bun.write(join(home, "agent-types", "system-coordinator.md"),
      '---\nname: system-coordinator\nspawnable: false\npermissions:\n  allow: ["Bash(ib:*)", apply_patch, view_image, Bash(cat:*)]\n  deny: ["Bash(ib pull private-repo:*)", "Bash(ib export-logs --out=./blocked-logs:*)"]\n---\nSystem fixture instructions.\n');
    await Bun.write(join(home, "coordinator-codex-launch.json"), JSON.stringify(launch));
    systemCodexProcessTableCtx.set(ancestors(201).readTable);
    systemCodexNonceCtx.set((pid, nonce) => pid === launch.nativePid && nonce === launch.launchId);
    coordinatorSpawnCtx.set(cmd => ({
      stdout: new Response(cmd.at(-1)?.endsWith("ib-conversation-set") ? "ib-conversation-set\n"
        : `ib-coordinator\t%2\t0\t201\tcodex\t${launch.launchId}\t${launch.nativePid}:${launch.nativeStartedAt}\n`).body!,
      stderr: new Response("").body!,
      exited: Promise.resolve(0),
    }));
  });

  afterEach(async () => {
    fetchCtx.reset();
    systemCodexProcessTableCtx.reset();
    systemCodexNonceCtx.reset();
    coordinatorSpawnCtx.reset();
    resetCoordinatorHome();
    resetUserHome();
    await rm(user, { recursive: true, force: true });
  });

  const ancestors = (parent: number, command = "codex", native = 203) => fixtureProcessAncestry(async () => new Map([
    [300, { pid: 300, ppid: parent, started: launch.startedAt, name: "ib", argv0: "ib" }],
    [201, { pid: 201, ppid: 1, started: launch.startedAt, name: command, argv0: command }],
    [202, { pid: 202, ppid: 1, started: launch.startedAt, name: "bash", argv0: "bash" }],
    [native, { pid: native, ppid: 201, started: launch.startedAt, name: "codex", argv0: "codex" }],
    [1, { pid: 1, ppid: 0, started: launch.startedAt, name: "launchd", argv0: "launchd" }],
  ]));

  async function run(
    event: "pre-tool-use" | "session-start" | "user-prompt-submit" | "pre-model-request" | "stop",
    data: Record<string, unknown> = {},
    parent = 201,
    cwd = home,
  ) {
    let output = "";
    await hookSystemCodexEvent(event, {
      rawStdin: JSON.stringify({ cwd: home, session_id: session, ...data }),
      cwd,
      verifyCaller: bound => isSystemCodexLaunchCaller(bound, 300, ancestors(parent)),
      write: value => { output += value; },
    });
    const payload = JSON.parse(output);
    return payload.hookSpecificOutput ?? payload;
  }

  function bash(command: string, options: Record<string, unknown> = {}) {
    return { tool_name: "Bash", tool_input: { command, ...options } };
  }

  const startup = () => ({ prompt: systemCodexStartupPrompt(launch.launchId) });

  test.each(["codex:gpt-5.4", "lmstudio:local/model"])("%s records completed and interrupted turns with Telegram configured", async model => {
    await Bun.write(join(home, "coordinator-codex-launch.json"), JSON.stringify({ ...launch, model }));
    await Bun.write(join(home, "config.json"), JSON.stringify({ channels: { telegram: { bot_token: "fake-token" } } }));
    const requests: string[] = [];
    fetchCtx.set(async url => {
      requests.push(String(url));
      return Response.json({ ok: true, result: true });
    });

    await run("session-start", { source: "startup" });
    await run("user-prompt-submit", startup());
    expect(readSystemTurnState(home)).toBeNull();
    await run("user-prompt-submit", { prompt: "real request" });
    expect(readSystemTurnState(home)).toBe("running");
    await run("stop");
    expect(readSystemTurnState(home)).toBe("waiting");
    await run("user-prompt-submit", { prompt: "interrupted request" });
    expect(readSystemTurnState(home)).toBe("running");
    await run("stop", { hook_event_name: "Interrupt" });
    expect(readSystemTurnState(home)).toBe("waiting");
    expect(requests).toEqual([]);
  });

  test("authenticates Codex descendants of a package launcher bound to the pane", async () => {
    const wrapped = { ...launch, nativePid: 203 };
    expect(await isSystemCodexLaunchCaller(wrapped, 300, ancestors(203, "node"))).toBe(true);
    expect(await isSystemCodexLaunchCaller(wrapped, 300, ancestors(201, "node"))).toBe(false);
    expect(await isSystemCodexLaunchCaller(wrapped, 300, ancestors(203, "bash"))).toBe(false);
    const replacement = ancestors(204, "node", 204);
    expect(await isSystemCodexLaunchCaller(wrapped, 300, replacement)).toBe(false);
    expect(await isSystemCodexLaunchCaller({ ...wrapped, nativeStartedAt: wrapped.nativeStartedAt + 1 }, 300, ancestors(203, "node"))).toBe(false);
  });

  test("denies missing or unrelated process identity and binds role, bounce and session rollover", async () => {
    const marker = join(home, "coordinator-bounce.json");
    await Bun.write(marker, JSON.stringify({ bounced_at: Date.now() - 10_000 }));
    expect((await run("session-start", {}, 202)).additionalContext).toBe("");
    expect((await run("session-start", {}, 201, user)).additionalContext).toBe("");
    expect(await Bun.file(marker).exists()).toBe(true);
    expect((await run("pre-tool-use", bash("ib list"))).permissionDecision).toBe("deny");
    const started = await run("session-start", { source: "startup" });
    expect(started.additionalContext).toContain("System fixture instructions.");
    expect(started.additionalContext).toContain("ib watch was bounced");
    expect(started.additionalContext).toContain("ask workers to report back with ib send");
    expect(await Bun.file(marker).exists()).toBe(false);
    expect((await run("pre-tool-use", bash("ib list"))).permissionDecision).toBe("deny");
    expect(await run("user-prompt-submit", startup(), 202)).toMatchObject({ decision: "block", reason: expect.stringContaining("Cannot verify") });
    expect(await run("user-prompt-submit", startup())).toEqual({ decision: "block", reason: "ItsyBitsy system hooks verified" });
    expect(await run("user-prompt-submit", { prompt: "real request" })).toEqual({});
    expect((await run("pre-tool-use", bash("ib list"), 202)).permissionDecision).toBe("deny");
    expect(await isSystemCodexLaunchCaller(launch, 300, ancestors(201, "bash"))).toBe(false);
    expect(await isSystemCodexLaunchCaller({ ...launch, startedAt: launch.startedAt + 1 }, 300, ancestors(201))).toBe(false);
    expect((await run("session-start", { session_id: nextSession, source: "clear" })).additionalContext).not.toContain("ib watch was bounced");
    expect((await run("pre-tool-use", bash("ib list"))).permissionDecision).toBe("deny");
    expect((await run("pre-tool-use", { ...bash("ib list"), session_id: nextSession })).permissionDecision).toBe("allow");
    expect(await Bun.file(join(home, "agent.log")).exists()).toBe(false);
  });

  test.each(["codex:gpt-5.4", "lmstudio:local/model"])("%s logs only verified tool denials in the coordinator home", async model => {
    await Bun.write(join(home, "coordinator-codex-launch.json"), JSON.stringify({ ...launch, model }));
    await run("session-start");
    await run("user-prompt-submit", startup());
    expect((await run("pre-tool-use", bash("ib list"))).permissionDecision).toBe("allow");
    expect((await run("pre-tool-use", { ...bash("ib watch"), cwd: user })).permissionDecision).toBe("deny");
    expect((await run("pre-tool-use", { tool_name: "Bash", tool_input: null })).permissionDecision).toBe("deny");

    const shell = await run("pre-tool-use", bash("ib pull private-repo"));
    const patch = await run("pre-tool-use", { tool_name: "apply_patch", tool_input: { input: "line one\nline two" } });
    expect(shell.permissionDecision).toBe("deny");
    expect(patch.permissionDecision).toBe("deny");
    const lines = (await Bun.file(join(home, "agent.log")).text()).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(parseDenials(lines).map(entry => entry.line)).toEqual([
      expect.stringContaining(`[PreToolUse] Permission denied: Bash (command="ib pull private-repo") — ${shell.permissionDecisionReason}`),
      expect.stringContaining(`[PreToolUse] Permission denied: apply_patch (input=line one\\nline two) — ${patch.permissionDecisionReason}`),
    ]);
  });

  test("an unwritable log leaves the verified tool denial intact", async () => {
    await run("session-start");
    await run("user-prompt-submit", startup());
    await mkdir(join(home, "agent.log"));
    expect(await run("pre-tool-use", bash("ib watch"))).toMatchObject({
      permissionDecision: "deny", permissionDecisionReason: "Only the user can run ib watch from the system coordinator.",
    });
  });

  test.each(["codex:gpt-5.4", "lmstudio:local/model"])("%s permits cross-repo ib commands and Telegram while enforcing system-only tool restrictions", async (model) => {
    await Bun.write(join(home, "coordinator-codex-launch.json"), JSON.stringify({ ...launch, model }));
    await run("session-start");
    await run("user-prompt-submit", startup());
    await Bun.write(join(home, "report.txt"), "report");
    const repo = join(user, "another-repo");
    await Bun.write(join(home, "repos.json"), JSON.stringify({ version: 1, repos: [{ path: repo, name: "another-repo" }] }));
    await Bun.write(join(repo, ".itsybitsy", "agents", "agent-worker", "meta.json"), JSON.stringify({ id: "agent-worker" }));
    for (const command of [
      "ib new-agent --repo another-repo 'review this'",
      "ib send @another-repo/agent-worker 'text; literal'",
      "ib send @another-repo/agent-worker 'ib nuke and ib config are user commands'",
      "ib merge @another-repo/agent-worker",
      "ib pull another-repo",
      "ib peer list",
      "ib 'peer' 'list'",
      "ib list",
      "ib tgsend 'check completed'",
      "ib tgreact 120 👍",
      "ib tgsendfile report.txt --document",
      "ib tgsendfile report.txt 'single quote: '\\'' and $HOME'",
      "ib bounce",
    ]) {
      const result = await run("pre-tool-use", bash(command));
      expect(result.permissionDecision, `${command}: ${result.permissionDecisionReason ?? ""}`).toBe("allow");
      expect(result.updatedInput).toEqual({ command });
    }
    for (const command of [
      "cat report.txt",
      "ib list; echo bypass",
      "ib list>peer/peers.json",
      "ib tgsendfile peer/secret.key",
      "ib 'tgsendfile' --photo ./peer/secret.key",
      "ib tgsendfile \"$SECRET_FILE\"",
      "ib tgsendfile config.json",
      "ib peer id",
      "ib peer remove laptop-b",
      "ib peer attach laptop-b/worker",
      "ib peer unknown",
      "ib peer list --unknown",
      "ib peer list $EXTRA",
      "ib hooks codex-session-start @system",
      "ib nuke",
      "ib 'nuke'",
      "ib 'config' get channels.telegram.bot_token",
      "ib config set user.name Example",
      "ib tgallow 1234",
      "ib tgdeny 1234",
      "ib watch",
      "ib sandbox-proxy-stop",
    ]) {
      expect((await run("pre-tool-use", bash(command))).permissionDecision, command).toBe("deny");
    }
    for (const command of [
      "ib pull private-repo",
      "ib 'pull' \"private-repo\" --interactive",
      "ib export-logs '--out=./blocked-logs'",
    ]) {
      expect(await run("pre-tool-use", {
        tool_name: "exec_command",
        tool_input: { command },
      })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: "Tool denied by system coordinator permissions" });
    }
    for (const tool_name of ["apply_patch", "view_image", "spawn_agent", "web_search", "write_stdin"]) {
      expect((await run("pre-tool-use", { tool_name, tool_input: {} })).permissionDecision, tool_name).toBe("deny");
    }
    expect((await run("pre-tool-use", bash("ib list", { workdir: user }))).permissionDecision).toBe("deny");
    expect((await run("pre-tool-use", { ...bash("ib list"), cwd: user })).permissionDecision).toBe("deny");
    expect((await run("pre-tool-use", bash("ib list", { sandbox_permissions: "require_escalated" }))).permissionDecision).toBe("deny");
    expect((await run("pre-tool-use", bash("ib list", { shell: "/usr/bin/fake" }))).permissionDecision).toBe("deny");
  });

  test("peer discovery applies a CRLF deny and refuses unterminated permission frontmatter", async () => {
    await run("session-start");
    await run("user-prompt-submit", startup());
    const typeFile = join(home, "agent-types", "system-coordinator.md");
    const deny = '---\nname: system-coordinator\npermissions:\n  deny: ["Bash(ib peer list)"]\n';
    for (const [content, reason] of [
      [deny, "Unterminated agent type frontmatter"],
      [`${deny}---\n`.replaceAll("\n", "\r\n"), "Tool denied by system coordinator permissions"],
    ] as const) {
      await Bun.write(typeFile, content);
      expect(await run("pre-tool-use", bash("ib peer list"))).toMatchObject({
        permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(reason),
      });
      expect((await run("pre-tool-use", bash("ib list"))).permissionDecision).toBe("allow");
    }
    await Bun.write(typeFile, '---\r\nname: system-coordinator\r\npermissions:\r\n  deny:\r\n    # Rules disabled by the operator.\r\n---\r\n');
    expect((await run("pre-tool-use", bash("ib peer list"))).permissionDecision).toBe("allow");
    const denials = parseDenials((await Bun.file(join(home, "agent.log")).text()).split("\n"));
    expect(denials).toHaveLength(2);
    expect(denials[0]!.line).toContain("Unterminated agent type frontmatter");
    expect(denials[1]!.line).toContain("Tool denied by system coordinator permissions");
  });

  test("keeps old slash commands invalid until a verified Codex prompt observes the conversation", async () => {
    await run("session-start");
    await run("user-prompt-submit", startup());
    const target = `codex:${Bun.SHA256.hash(`${launch.launchId}:${session}`, "hex")}`;
    const later = Date.now() + 60_000;
    recordClearedSystemCommandTarget(target);
    expect(isClearedSystemCommandTarget(target, later)).toBe(true);
    await run("user-prompt-submit", { prompt: "a message", session_id: nextSession });
    expect(isClearedSystemCommandTarget(target, later)).toBe(true);
    expect(await run("user-prompt-submit", { prompt: "a message in the unchanged conversation" })).toEqual({});
    expect(isClearedSystemCommandTarget(target, later)).toBe(false);
    expect(isClearedSystemCommandTarget(target, later - 61_000)).toBe(true);
  });

  test("an adopted system session's old model-request hook returns without sending a typing action", async () => {
    await Bun.write(join(home, "config.json"), JSON.stringify({
      channels: { telegram: { bot_token: "TESTTOKEN" } },
    }));
    await writeCachedChatId("12345");
    await addChat("12345");
    const requests: Array<{ method: string; action: unknown }> = [];
    fetchCtx.set(async (input, init) => {
      requests.push({ method: String(input).split("/").at(-1)!, action: JSON.parse(init?.body as string) });
      return new Response(JSON.stringify({ ok: true, result: true }));
    });
    const modelRequest = { hook_event_name: "PreModelRequest" };
    await run("session-start");
    expect(await run("pre-model-request", modelRequest)).toEqual({});
    await run("user-prompt-submit", startup());
    expect(await run("pre-model-request", modelRequest, 202)).toEqual({});
    expect(await run("pre-model-request", { ...modelRequest, session_id: nextSession })).toEqual({});
    expect(await run("pre-model-request", { hook_event_name: "PostModelRequest" })).toEqual({});
    expect(requests).toEqual([]);

    expect(await run("pre-model-request", modelRequest)).toEqual({});
    // Exercise the dispatcher's real handler selection and stdin/stdout with
    // the same verified launch represented in this process's fixture.
    const verify = isSystemCodexLaunchCaller;
    const caller = spyOn(systemCaller, "isSystemCodexLaunchCaller").mockImplementation(bound =>
      verify(bound, 300, ancestors(201)));
    const cwd = spyOn(process, "cwd").mockReturnValue(home);
    const stdin = spyOn(Bun.stdin, "stream").mockImplementation(() =>
      new Response(JSON.stringify({ cwd: home, session_id: session, ...modelRequest })).body!);
    const stdout = spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect((await runCodexDispatcher("pre-model-request", "@system")).exitCode).toBe(0);
      expect(stdout).toHaveBeenCalledWith("{}");
      expect(caller).toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stdin.mockRestore();
      cwd.mockRestore();
      caller.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  test("isolated CLI preflight runs the system dispatchers and unauthenticated hook calls deny", async () => {
    await rm(join(home, "coordinator-codex-launch.json"));
    await Bun.write(join(home, "agent-types", "system-coordinator.md"),
      '---\nname: system-coordinator\nspawnable: false\npermissions:\n  deny: ["Bash(ib list:*)"]\n---\n');
    for (const event of ["codex-pre-tool-use", "codex-session-start", "codex-user-prompt-submit", "codex-stop", "codex-pre-model-request"]) {
      const result = await runIsolatedCli(["hooks", event, "@system", "--dry-run"], { cwd: home, home: user });
      expect(result.exitCode, result.stderr).toBe(0);
    }
    const denied = await runIsolatedCli(["hooks", "codex-pre-tool-use", "@system"], {
      cwd: home, home: user, stdin: JSON.stringify({ cwd: home, session_id: session, ...bash("ib tgsend hi") }),
    });
    expect(denied.exitCode).toBe(0);
    expect(JSON.parse(denied.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("Cannot verify"),
    });
    expect(await Bun.file(join(home, "agent.log")).exists()).toBe(false);
  }, 30_000);

  test("CLI dispatches the model request hook without typing for unverified and ordinary callers", async () => {
    await rm(join(home, "coordinator-codex-launch.json"));
    await Bun.write(join(home, "config.json"), JSON.stringify({
      channels: { telegram: { bot_token: "TESTTOKEN" } },
    }));
    await writeCachedChatId("12345");
    await addChat("12345");
    const stdin = JSON.stringify({ cwd: home, session_id: session, hook_event_name: "PreModelRequest" });
    for (const agentId of ["@system", "worker"]) {
      const result = await runIsolatedCli(["hooks", "codex-pre-model-request", agentId], {
        cwd: home, home: user, stdin,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({});
      expect(result.stderr).toBe("");
    }
  });
});
