import { expect, test } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { parseDenials } from "../agents";
import { createCliFixture } from "../test-cli-runner";
import type { CliAncestry } from "../test-cli-driver";
import { REPO_CODEX_LAUNCH_ID_ENV, SHARED_CODEX_LAUNCH_ENV } from "../runtime-names";
import { repoCodexStartupPrompt } from "../repo-codex-startup";
import { CODEX_PREFLIGHT_DIR_ENV } from "./agent-context";

const ancestry: CliAncestry = { pid: 310, parents: [[310, 210], [210, 1]], identityCurrent: true };
const sessionId = "019e7b21-cb7d-7f23-8674-11036ed141ef";

test.each(["codex:gpt-5.4-mini", "lmstudio:qwen/qwen4"])("%s repo coordinator hooks use verified identity and coordinator-only permissions", async (model) => {
  const cli = await createCliFixture();
  try {
    const repo = await cli.addRepo("project");
    const cwd = join(repo, "src");
    await mkdir(cwd);
    await Bun.write(join(cwd, "example.ts"), "const example = true;\n");
    const launchId = crypto.randomUUID();
    const startupPrompt = repoCodexStartupPrompt(launchId);
    const agent = await cli.addAgent(repo, "project-2afe", {
      model, worktree: false, agentType: "repo-coordinator", claude_pid: "210", claude_pid_epoch: 100,
      paths: { allowRead: [], allowWrite: [], deny: [] }, sandbox: { enabled: false },
      repo_codex_startup: { launchId, phase: "starting" },
    });
    const child = await cli.addAgent(repo, "daughter", { manager: agent.id });
    const peer = await cli.addAgent(repo, "peer");
    const agentTypes = join(cli.home, ".itsybitsy", "agent-types");
    await Bun.write(join(agentTypes, "_all.md"), "---\nname: _all\nspawnable: false\n---\n");
    await Bun.write(join(agentTypes, "repo-coordinator.md"), `---
name: repo-coordinator
canSpawnChildren: true
permissions:
  allow: [Write, apply_patch, "Bash(touch:*)"]
---
Repo role for {{agentId}} in {{repoName}}.
`);
    await Bun.write(join(agentTypes, "_non_coordinator.md"), `---
name: _non_coordinator
permissions:
  deny: ["Bash(grep:*)"]
---
`);
    await Bun.write(join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Bash(cat:*)"] } }));
    await Bun.write(join(agent.agentDir, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Bash(head:*)"] } }));

    const hook = (event: string, input: object, evidence = ancestry, env?: Record<string, string>) =>
      cli.run(["hooks", `codex-${event}`, agent.id], {
        cwd, ancestry: evidence, env: { [REPO_CODEX_LAUNCH_ID_ENV]: launchId, ...env },
        stdin: JSON.stringify({ cwd, session_id: sessionId, ...input }),
        allowedProcesses: [["git", "rev-parse", "--git-common-dir"]],
      });
    const tool = async (tool_name: string, tool_input: object, evidence = ancestry, env?: Record<string, string>) => {
      const response = await hook("pre-tool-use", { tool_name, tool_input }, evidence, env);
      expect(response.exitCode, response.stderr).toBe(0);
      return JSON.parse(response.stdout).hookSpecificOutput;
    };

    const meta = () => Bun.file(join(agent.agentDir, "meta.json")).json();
    const human: CliAncestry = { ...ancestry, parents: [[310, 1]] };
    const submit = async (input: object, evidence = ancestry, env?: Record<string, string>) =>
      JSON.parse((await hook("user-prompt-submit", input, evidence, env)).stdout);
    expect(await submit({ prompt: startupPrompt })).toMatchObject({ decision: "block", reason: expect.stringContaining("has not been verified") });
    const start = await hook("session-start", { source: "startup" });
    expect(JSON.parse(start.stdout).hookSpecificOutput.additionalContext).toContain(`Repo role for ${agent.id} in project.`);
    expect(await meta()).toMatchObject({ codex_session_id: sessionId, repo_codex_startup: { launchId, sessionId, phase: "starting" } });
    expect(await submit({ prompt: "user task" })).toMatchObject({ decision: "block" });
    expect(await submit({ prompt: startupPrompt }, human)).toMatchObject({ decision: "block" });
    expect(await submit({ prompt: startupPrompt }, ancestry, { [REPO_CODEX_LAUNCH_ID_ENV]: crypto.randomUUID() })).toMatchObject({ decision: "block" });
    expect(await submit({ prompt: startupPrompt, session_id: crypto.randomUUID() })).toMatchObject({ decision: "block" });
    expect(await meta()).toMatchObject({ repo_codex_startup: { phase: "starting" } });
    expect(await tool("Bash", { command: "cat example.ts" })).toMatchObject({ permissionDecision: "deny" });
    expect(await submit({ prompt: startupPrompt })).toEqual({ decision: "block", reason: "ItsyBitsy repo hooks verified" });
    expect(await meta()).toMatchObject({ repo_codex_startup: { phase: "verified" } });
    expect(await submit({ prompt: "user task" })).toEqual({});

    const allowedRead = await tool("Bash", { command: "cat example.ts" });
    expect(allowedRead).toMatchObject({ permissionDecision: "allow" });
    expect(allowedRead.updatedInput).toEqual({ command: "cat example.ts" });
    expect(await tool("Bash", { command: "grep example example.ts" })).toMatchObject({ permissionDecision: "allow" });
    const reason = "Coordinator Bash workdir must be in its shared checkout";
    for (const workdir of [child.sessionCwd, cli.home]) {
      expect(await tool("Bash", { command: "ls", workdir })).toMatchObject({
        permissionDecision: "deny", permissionDecisionReason: reason,
      });
    }
    const unresolved = "Cannot resolve coordinator Bash workdir. Use an existing, accessible directory in the shared checkout.";
    expect(await tool("Bash", { command: "ls", workdir: "missing-directory" })).toMatchObject({
      permissionDecision: "deny", permissionDecisionReason: unresolved,
    });
    const denials = parseDenials((await Bun.file(join(agent.agentDir, "agent.log")).text()).split("\n"));
    expect(denials).toHaveLength(3);
    for (const { line } of denials.slice(0, 2)) {
      expect(line).toContain('Bash (command="ls", workdir=');
      expect(line).toContain(reason);
    }
    expect(denials[2]!.line).toContain(`Bash (command="ls", workdir=missing-directory) — ${unresolved}`);
    expect(await tool("Bash", { command: "head example.ts" })).toMatchObject({ permissionDecision: "deny" });
    expect(await tool("Bash", { command: "cat /etc/passwd" })).toMatchObject({ permissionDecision: "deny" });
    const gitRead = await tool("Bash", { command: "git status --short" });
    expect(gitRead).toMatchObject({ permissionDecision: "allow" });
    expect(gitRead.updatedInput.command).toBe("GIT_OPTIONAL_LOCKS=0 git --no-pager -c core.fsmonitor=false status '--short'");
    const gitLog = await tool("Bash", { command: "git log --format='%h %s' -1" });
    expect(gitLog).toMatchObject({ permissionDecision: "allow" });
    expect(gitLog.updatedInput.command).toBe(
      "GIT_OPTIONAL_LOCKS=0 git --no-pager -c core.fsmonitor=false -c log.showSignature=false -c format.pretty=medium log --no-ext-diff --no-textconv '--format=%h %s' '-1'",
    );
    for (const command of ["git show --show-signature", "git log --format='%G?'", "git log --pretty=custom"]) {
      expect(await tool("Bash", { command })).toMatchObject({ permissionDecision: "deny" });
    }
    const spawnCommand = "ib new-agent --type worker 'review the code'";
    expect(await tool("Bash", { command: spawnCommand })).toMatchObject({ permissionDecision: "allow", updatedInput: { command: spawnCommand } });
    expect(await tool("Bash", { command: `ib merge ${child.id}` })).toMatchObject({ permissionDecision: "allow" });
    expect(await tool("Bash", { command: `ib merge ${peer.id}` })).toMatchObject({ permissionDecision: "deny" });
    for (const command of ["cat example.ts > output.ts", "touch output.ts", "bash script.sh", "git diff --ou''tput=output.ts", "git diff --ex", "ib tgsend 'message'", "ib tgreact 1 2", "ib tgsendfile example.ts", "ib new-agent --model claude:opus task"]) {
      expect(await tool("Bash", { command })).toMatchObject({ permissionDecision: "deny" });
    }
    expect(await tool("apply_patch", { command: "*** Update File: example.ts\n@@\n+write\n" })).toMatchObject({ permissionDecision: "deny" });
    expect(await tool("Write", { file_path: "example.ts" })).toMatchObject({ permissionDecision: "deny" });

    const hints = { IB_AGENT_DIR: agent.agentDir, CODEX_THREAD_ID: sessionId, [CODEX_PREFLIGHT_DIR_ENV]: agent.agentDir, [SHARED_CODEX_LAUNCH_ENV]: "1" };
    expect(await tool("Bash", { command: "pwd" }, human, hints)).toMatchObject({ permissionDecision: "deny" });
    expect(await tool("Bash", { command: "pwd" }, { ...ancestry, identityCurrent: false })).toMatchObject({ permissionDecision: "deny" });
    await hook("stop", { last_assistant_message: "WAITING" });
    expect(await Bun.file(join(agent.agentDir, "meta.json")).json()).toMatchObject({ state: "waiting" });
    await hook("user-prompt-submit", { prompt: "status" });
    expect(await Bun.file(join(agent.agentDir, "meta.json")).json()).toMatchObject({ state: "running" });

    const spawn = (evidence: typeof ancestry, env?: Record<string, string>) => cli.run(["new-agent", "review"], {
      actions: { newAgent: "record" }, cwd, ancestry: evidence, env,
    });
    expect((await spawn(ancestry)).actions).toMatchObject([{ name: "newAgent", args: [repo, "review", { _trustedCaller: { agentDir: agent.agentDir, verifiedAncestry: true } }] }]);
    expect((await spawn(human)).actions).toMatchObject([{ name: "newAgent", args: [repo, "review", { _trustedCaller: null }] }]);
    const unverified = await spawn({ ...ancestry, denyProcessProbe: true }, hints);
    expect(unverified).toMatchObject({ exitCode: 1, actions: [] });
    expect(unverified.stderr).toContain("process ancestry");

    const merge = (evidence: CliAncestry) => cli.run(["merge", child.id], {
      actions: { mergeAgent: "record" }, cwd, ancestry: evidence, env: hints, sandboxed: true,
    });
    expect((await merge(ancestry)).actions).toMatchObject([{ name: "mergeAgent", args: [{ id: child.id, repoPath: repo }, cwd, { keep: false }] }]);
    expect(await merge(human)).toMatchObject({ exitCode: 1, actions: [], stderr: expect.stringContaining("cannot verify the shared-checkout") });

    const nextSessionId = crypto.randomUUID();
    const launcherMeta = await meta();
    launcherMeta.repo_codex_startup.phase = "ready";
    await Bun.write(join(agent.agentDir, "meta.json"), JSON.stringify(launcherMeta));
    await hook("session-start", { source: "clear", session_id: nextSessionId });
    expect(await meta()).toMatchObject({
      codex_session_id: nextSessionId, repo_codex_startup: { phase: "ready", sessionId: nextSessionId },
    });
  } finally {
    await cli.cleanup();
  }
}, 30_000);
