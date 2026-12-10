import { expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { drainOutbox, resetSendSpawnRunner, setSendSpawnRunner } from "./ib-commands";
import { enqueueOutbox, readOutbox } from "./outbox";
import { repoCodexStartupPrompt, startRepoCodexConversation } from "./repo-codex-startup";
import { agentDir } from "./runtime-names";
import { makeAgent, makeSpawnResult } from "./test-utils";

test("an idle Codex pane with unavailable live hooks never receives the task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ib-repo-codex-startup-"));
  try {
    const launchId = crypto.randomUUID();
    const metaFile = join(dir, "meta.json");
    await Bun.write(metaFile, JSON.stringify({ repo_codex_startup: { launchId, phase: "starting" } }));
    const calls: string[][] = [];
    await expect(startRepoCodexConversation((cmd) => {
      calls.push(cmd);
      const screen = "╭─ OpenAI Codex (v0.174.0) ─╮\n\n›\n\n  gpt-5.4 high · Context 25% left\n";
      return makeSpawnResult(0, cmd[1] === "capture-pane" ? screen : "");
    }, "%40", dir, launchId, join(dir, "prompt.txt"), 500)).rejects.toThrow("did not verify its live hooks");
    expect(calls.filter(cmd => cmd[1] !== "capture-pane").map(cmd => cmd[1])).toEqual([
      "set-buffer", "paste-buffer", "send-keys",
    ]);
    expect(calls.find(cmd => cmd[1] === "set-buffer")?.at(-1)).toBe(repoCodexStartupPrompt(launchId));
    expect(await Bun.file(metaFile).json()).toMatchObject({ repo_codex_startup: { phase: "starting" } });
  } finally {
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
