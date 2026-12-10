import { join } from "path";
import { mutateAgentMeta } from "./agents";
import { hasReadyCodexComposer } from "./autoprompt-pane";
import { codexFolderTrustSelection, stripAnsi } from "./parse-state";
import { REPO_CODEX_LAUNCH_ID_ENV } from "./runtime-names";
import { runCoordinatorCommand } from "./tmux-poller";
import type { SpawnFn } from "./types";
import { isValidSessionId } from "./validation";

export interface RepoCodexStartup {
  launchId: string;
  sessionId?: string;
  phase: "starting" | "verified" | "ready";
}

export function repoCodexStartupPrompt(launchId: string): string {
  return `ItsyBitsy repo startup check ${launchId}. Do not use tools. Reply with only READY.`;
}

export function parseRepoCodexStartup(value: unknown): RepoCodexStartup | undefined {
  if (!value || typeof value !== "object") return;
  const { launchId, sessionId, phase } = value as Partial<RepoCodexStartup>;
  if (typeof launchId !== "string" || !isValidSessionId(launchId) ||
      (phase !== "starting" && phase !== "verified" && phase !== "ready")) return;
  if (sessionId === undefined && phase === "starting") return { launchId, phase };
  if (typeof sessionId === "string" && isValidSessionId(sessionId)) return { launchId, sessionId, phase };
}

/** Called only after the hook has resolved the shared coordinator by live ancestry. */
export async function recordRepoCodexSession(
  agentDir: string, callerMeta: Record<string, unknown>, sessionId: unknown,
): Promise<boolean> {
  if (typeof sessionId !== "string" || !isValidSessionId(sessionId)) return false;
  return mutateAgentMeta(agentDir, (meta) => {
    const startup = parseRepoCodexStartup(meta.repo_codex_startup);
    if (!startup || startup.launchId !== process.env[REPO_CODEX_LAUNCH_ID_ENV] ||
        meta.claude_pid !== callerMeta.claude_pid || meta.claude_pid_epoch !== callerMeta.claude_pid_epoch) return null;
    // Rehire must resume the archived session. Later SessionStart events
    // from this same process (such as /clear) may rotate the live session.
    if (startup.phase !== "ready" && (startup.sessionId ?? meta.codex_session_id ?? sessionId) !== sessionId) return null;
    meta.repo_codex_startup = { ...startup, sessionId };
    if (!meta.codex_session_id) meta.codex_session_id = sessionId;
  });
}

export function repoCodexHookSession(meta: Record<string, unknown> | undefined, sessionId: unknown): RepoCodexStartup | undefined {
  const startup = parseRepoCodexStartup(meta?.repo_codex_startup);
  if (startup && startup.launchId === process.env[REPO_CODEX_LAUNCH_ID_ENV] &&
      startup.sessionId !== undefined && startup.sessionId === sessionId) return startup;
}

export async function acknowledgeRepoCodexStartup(
  agentDir: string, callerMeta: Record<string, unknown>, sessionId: unknown,
): Promise<boolean> {
  return mutateAgentMeta(agentDir, (meta) => {
    const startup = repoCodexHookSession(meta, sessionId);
    if (!startup || startup.phase !== "starting" ||
        meta.claude_pid !== callerMeta.claude_pid || meta.claude_pid_epoch !== callerMeta.claude_pid_epoch) return null;
    meta.repo_codex_startup = { ...startup, phase: "verified" };
  });
}

export async function readRepoCodexStartup(agentDir: string): Promise<RepoCodexStartup | undefined> {
  const meta = await Bun.file(join(agentDir, "meta.json")).json().catch(() => null);
  return parseRepoCodexStartup(meta?.repo_codex_startup);
}

/** Verify both live hooks before giving the specific new pane its first task. */
export async function startRepoCodexConversation(
  spawn: SpawnFn,
  pane: string,
  agentDir: string,
  launchId: string,
  promptFile?: string,
  timeoutMs = 15_000,
): Promise<void> {
  if (!/^%\d+$/.test(pane)) throw new Error("Could not identify the repo Codex coordinator pane");
  const run = async (command: string[]) => {
    const result = await runCoordinatorCommand(["tmux", ...command], 2_000, spawn, "Repo Codex coordinator tmux command timed out");
    if (result.code !== 0) throw new Error(result.error.trim() || "Repo Codex coordinator pane is unavailable");
    return result.text;
  };
  const submit = async (command: "load-buffer" | "set-buffer", ...args: string[]) => {
    // Bracketed paste gives Codex one literal draft, including newlines.
    // Submit separately once the Codex TUI has consumed the paste.
    const buffer = `ib-repo-start-${launchId}`;
    await run([command, "-b", buffer, ...args]);
    try {
      await run(["paste-buffer", "-d", "-p", "-r", "-b", buffer, "-t", pane]);
    } catch (error) {
      await run(["delete-buffer", "-b", buffer]).catch(() => {});
      throw error;
    }
    await Bun.sleep(100);
    await run(["send-keys", "-t", pane, "Enter"]);
  };

  let submitted = false;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const startup = await readRepoCodexStartup(agentDir);
    if (startup?.launchId !== launchId) throw new Error("Repo Codex coordinator launch changed during its startup check");
    const output = await run(["capture-pane", "-p", "-e", "-J", "-t", pane]);
    const trust = codexFolderTrustSelection(stripAnsi(output));
    if (trust === "trust") {
      await run(["send-keys", "-t", pane, "Enter"]);
    } else if (hasReadyCodexComposer(output, { allowCompletedTurn: true })) {
      if (submitted && startup.phase === "verified") {
        if (promptFile) await submit("load-buffer", promptFile);
        const published = await mutateAgentMeta(agentDir, (meta) => {
          const current = parseRepoCodexStartup(meta.repo_codex_startup);
          if (current?.launchId !== launchId || current.phase !== "verified" || current.sessionId !== startup.sessionId) return null;
          meta.repo_codex_startup = { ...current, phase: "ready" };
          if (meta.state === "creating" || meta.state === "stopped") {
            delete meta.ack;
            meta.state = "running";
            meta.state_updated_at = Math.floor(Date.now() / 1000);
          }
        });
        if (!published) throw new Error("Could not publish repo Codex coordinator readiness");
        return;
      }
      if (!submitted && startup.phase === "starting") {
        await submit("set-buffer", "--", repoCodexStartupPrompt(launchId));
        submitted = true;
      }
    }
    await Bun.sleep(200);
  }
  throw new Error("Repo Codex coordinator did not verify its live hooks. Check Codex startup and whether SessionStart and UserPromptSubmit hooks are enabled.");
}
