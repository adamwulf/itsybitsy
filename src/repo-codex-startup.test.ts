import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { drainOutbox, resetSendSpawnRunner, setSendSpawnRunner } from "./ib-commands";
import { enqueueOutbox, readOutbox } from "./outbox";
import { REPO_CODEX_PANE_FORMAT, parseRepoCodexPane, repoCodexLaunchCommand, repoCodexStartupPrompt, runRepoCodexPaneCommand, startRepoCodexConversation } from "./repo-codex-startup";
import { agentDir } from "./runtime-names";
import { makeAgent, makeSpawnResult } from "./test-utils";
import { runCmd, type SpawnFn } from "./types";

test.each([
  { obstacle: "hooks are unavailable", error: "did not verify its live hooks" },
  { obstacle: "the pane respawns after paste", error: "pane changed", replaced: true },
  { obstacle: "Codex requests folder trust", error: "unexpected folder trust", trust: true },
])("startup holds the task when $obstacle", async ({ error, replaced, trust }) => {
  const dir = await mkdtemp(join(tmpdir(), "ib-repo-codex-startup-"));
  try {
    const launchId = crypto.randomUUID();
    const metaFile = join(dir, "meta.json");
    await Bun.write(metaFile, JSON.stringify({ repo_codex_startup: { launchId, panePid: "4040", phase: "starting" } }));
    const socket = join(dir, "tmux");
    const launch = parseRepoCodexPane(`%40\t4040\t${socket}\t5050`, "repo-codex", launchId)!;
    const marker = `ib-repo-pane-${launchId}\n`;
    const loaded: string[] = [];
    const applied: string[] = [];
    let panePid = "4040";
    await expect(startRepoCodexConversation((cmd, opts) => {
      expect(cmd.slice(0, 3)).toEqual(["tmux", "-S", socket]);
      expect(cmd.slice(3, 7)).toEqual(["if-shell", "-F", "-t", "%40"]);
      expect(cmd[7]).toContain(`IB_REPO_CODEX_LAUNCH_ID=${launchId}`);
      // Model tmux evaluating the condition after the caller's check, while
      // preserving the socket, pane ID, and command across a respawn.
      if (!cmd[7]!.includes(`#{==:#{pane_pid},${panePid}}`)) return makeSpawnResult();
      if (cmd[8]!.includes("'capture-pane'")) {
        const screen = trust
          ? "› 1. Trust and continue\n  2. Back to Agent Command Center\nenter continue · esc back\n"
          : "╭─ OpenAI Codex (v0.174.0) ─╮\n\n›\n\n  gpt-5.4 high · Context 25% left\n";
        return makeSpawnResult(0, marker + screen);
      }
      const command = cmd[8]!.split(" ; ")[1]!;
      if (command.startsWith("'load-buffer'")) {
        expect(opts?.stdin).toBe("pipe");
        return { ...makeSpawnResult(0, marker), stdin: { write(text: string) { loaded.push(text); }, end() {} } };
      }
      applied.push(command);
      if (replaced && command.startsWith("'paste-buffer'")) panePid = "4141";
      return makeSpawnResult(0, marker);
    }, launch, dir, "private initial task", 500)).rejects.toThrow(error);
    expect(applied).toEqual(trust ? [] : [
      expect.stringContaining("'paste-buffer'"),
      ...(replaced ? [] : ["'send-keys' '-t' '%40' 'Enter'"]),
    ]);
    expect(loaded).toEqual(trust ? [] : [repoCodexStartupPrompt(launchId)]);
    expect(await Bun.file(metaFile).json()).toMatchObject({ repo_codex_startup: { phase: "starting" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("tmux"))("a real tmux guard refuses to kill a respawned pane or a pane on a replacement server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ib-repo-codex-tmux-"));
  const socket = join(dir, "tmux");
  const script = join(dir, "launch.sh");
  const spawn = Bun.spawn as SpawnFn;
  const run = (...args: string[]) => runCmd(spawn, ["tmux", "-f", "/dev/null", "-S", socket, ...args]);
  const launchId = crypto.randomUUID();
  const session = "repo-codex";
  const start = () => run("new-session", "-d", "-s", session, "-P", "-F", REPO_CODEX_PANE_FORMAT, ...repoCodexLaunchCommand(script, launchId));
  try {
    await Bun.write(script, "#!/bin/sh\nexec /bin/sleep 30\n");
    await chmod(script, 0o700);
    const original = await start();
    expect(original.exitCode, original.stderr).toBe(0);
    const launch = parseRepoCodexPane(original.stdout, session, launchId)!;
    expect(launch).toBeDefined();
    const display = ["display-message", "-p", "-t", launch.pane, "#{pane_id}"];
    const kill = ["kill-pane", "-t", launch.pane];
    expect(await runRepoCodexPaneCommand(spawn, launch, display)).toBe(`${launch.pane}\n`);
    await expect(runRepoCodexPaneCommand(spawn, { ...launch, launchId: crypto.randomUUID() }, kill)).rejects.toThrow("pane changed");
    const buffer = ["load-buffer", "-b", "fixture", "-"];
    await runRepoCodexPaneCommand(spawn, launch, buffer, { stdin: "line one\nline two\n" });
    expect((await run("show-buffer", "-b", "fixture")).stdout).toBe("line one\nline two");
    const hook = "run-shell \"echo 'pane #{pane_id} died'\"";
    await runRepoCodexPaneCommand(spawn, launch, ["set-hook", "-t", launch.pane, "pane-died", hook]);
    const hooks = await run("show-hooks", "-w", "-t", launch.pane);
    expect(hooks.exitCode, hooks.stderr).toBe(0);
    expect(hooks.stdout).toContain("pane-died");

    expect((await run("respawn-pane", "-k", "-t", launch.pane)).exitCode).toBe(0);
    await expect(runRepoCodexPaneCommand(spawn, launch, kill, { allowDead: true })).rejects.toThrow("pane changed");
    expect((await run(...display)).stdout).toBe(launch.pane);

    expect((await run("kill-server")).exitCode).toBe(0);
    const replacement = await start();
    expect(replacement.exitCode, replacement.stderr).toBe(0);
    const replacementLaunch = parseRepoCodexPane(replacement.stdout, session, launchId)!;
    expect(replacementLaunch.pane).toBe(launch.pane);
    await expect(runRepoCodexPaneCommand(spawn, launch, kill, { allowDead: true })).rejects.toThrow("pane changed");
    await expect(runRepoCodexPaneCommand(spawn, launch, buffer, { stdin: "private task" })).rejects.toThrow();
    expect((await run("show-buffer", "-b", "fixture")).exitCode).not.toBe(0);
    expect((await run(...display)).stdout).toBe(launch.pane);
    await runRepoCodexPaneCommand(spawn, replacementLaunch, kill, { allowDead: true });
    expect((await run(...display)).exitCode).not.toBe(0);
  } finally {
    await run("kill-server");
    await rm(dir, { recursive: true, force: true });
  }
});

test("outbox delivery waits for repo Codex startup even after the probe is verified", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ib-repo-codex-outbox-"));
  try {
    const agent = makeAgent({ id: "project", repoPath: repo });
    Object.assign(agent.meta, { model: "codex:gpt-5.4", agentType: "repo-coordinator", worktree: false });
    const launchId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const dir = agentDir(repo, agent.id);
    await Bun.write(join(dir, "meta.json"), JSON.stringify({
      ...agent.meta, repo_codex_startup: { launchId, sessionId, phase: "verified" },
    }));
    const queue = join(repo, "outbox");
    await enqueueOutbox(queue, { id: crypto.randomUUID(), message: "Wait for the task", fromAgent: "", raw: false, enqueuedAtMs: Date.now() });
    const calls: string[][] = [];
    setSendSpawnRunner((cmd) => {
      calls.push(cmd);
      return makeSpawnResult();
    });
    expect((await drainOutbox(agent, queue)).ok).toBe(true);
    expect(calls).toEqual([]);
    expect(await readOutbox(queue)).toMatchObject([{ message: "Wait for the task" }]);
  } finally {
    resetSendSpawnRunner();
    await rm(repo, { recursive: true, force: true });
  }
});
