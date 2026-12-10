/**
 * Codex UserPromptSubmit hook handler.
 *
 * Fires when a prompt is submitted — typed by a human in the pane or delivered
 * by `ib send` — before codex processes it. It applies the same rule as
 * Claude's UserPromptSubmit hook (`markRunningOnPrompt`, SPEC §6.6): write
 * `running` unless the agent is `stopped`. Without it a codex agent had no
 * turn-start state write after SessionStart, so a direct human turn that ended
 * in the same state kept a manager's `ib ack` (SPEC §8.5.2) forever.
 *
 * Output contract: `{}`. Codex parses this event's stdout as JSON ("hook
 * returned invalid user prompt submit JSON output"), the same family as Stop,
 * where `{}` is the verified no-op. Never plain text, never empty stdout.
 *
 * Codex's hook contract is FAIL-OPEN, so the handler is wrapped in try/catch
 * and always emits valid JSON + exits 0.
 */

import { isValidAgentId } from "../validation";
import { resolveCodexHookLocation, resolveCodexPreflightLocation } from "./agent-context";
import { markRunningOnPrompt } from "./mark-running";
import { acknowledgeRepoCodexStartup, repoCodexHookSession, repoCodexStartupPrompt } from "../repo-codex-startup";
import { REPO_CODEX_LAUNCH_ID_ENV, SHARED_CODEX_LAUNCH_ENV } from "../runtime-names";

const NOOP = "{}";
const UNVERIFIED = "Repo Codex coordinator startup has not been verified";
const blocked = (reason: string) => JSON.stringify({ decision: "block", reason });

export interface CodexUserPromptSubmitDeps {
  rawStdin?: string;
  agentDirOverride?: string;
  /** Skip mutating meta.json on disk (used by the dry-run path). */
  skipMetaWrites?: boolean;
  /** Optional stdout writer override (used by dry-run to capture output). */
  write?: (chunk: string) => unknown;
}

export async function hookCodexUserPromptSubmit(
  agentId: string,
  deps?: CodexUserPromptSubmitDeps,
): Promise<void> {
  const write = deps?.write ?? ((chunk: string) => process.stdout.write(chunk));
  let sharedLaunch = !deps?.skipMetaWrites &&
    (process.env[REPO_CODEX_LAUNCH_ID_ENV] !== undefined || process.env[SHARED_CODEX_LAUNCH_ENV] === "1");
  try {
    if (!isValidAgentId(agentId)) {
      write(sharedLaunch ? blocked(UNVERIFIED) : NOOP);
      return;
    }

    const rawStdin =
      deps?.rawStdin ?? (await new Response(Bun.stdin.stream()).text());
    let data: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawStdin);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch { /* malformed JSON — still apply the prompt rule */ }

    const cwd = typeof data.cwd === "string" ? data.cwd : process.cwd();
    const { agentDir, shared } = await resolveCodexHookLocation(agentId, cwd, deps?.agentDirOverride);
    sharedLaunch ||= shared !== undefined;
    if (sharedLaunch) {
      const sessionId = data.session_id ?? data.sessionId;
      const startup = repoCodexHookSession(shared?.meta, sessionId);
      if (startup && shared?.meta && data.prompt === repoCodexStartupPrompt(startup.launchId)) {
        const verified = await acknowledgeRepoCodexStartup(agentDir, shared.meta, sessionId);
        write(blocked(verified ? "ItsyBitsy repo hooks verified" : UNVERIFIED));
        return;
      }
      if (!startup || startup.phase === "starting") {
        write(blocked(UNVERIFIED));
        return;
      }
    }
    if (!deps?.skipMetaWrites) {
      await markRunningOnPrompt(agentDir);
    }
    write(NOOP);
  } catch {
    try {
      write(sharedLaunch ? blocked(UNVERIFIED) : NOOP);
    } catch (writeError) {
      if (sharedLaunch) throw writeError;
    }
  }
}

/**
 * Spawn-time precheck: invoke the real handler with a synthetic payload (no
 * meta writes) and check it emits a JSON object with no hookSpecificOutput
 * envelope. Catches module-load failures, crashes, and output regressions.
 */
export async function hookCodexUserPromptSubmitDryRun(agentId: string): Promise<void> {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Invalid agent id for codex-user-prompt-submit dry-run: ${agentId}`);
  }
  const location = await resolveCodexPreflightLocation(agentId);
  const buf: string[] = [];
  await hookCodexUserPromptSubmit(agentId, {
    rawStdin: JSON.stringify({ cwd: location.worktreePath, prompt: "dry-run" }),
    agentDirOverride: location.agentDir,
    skipMetaWrites: true,
    write: (chunk: string) => { buf.push(chunk); return chunk.length; },
  });
  const out = buf.join("");
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch (err) {
    throw new Error(`codex-user-prompt-submit dry-run: handler emitted non-JSON output: ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || "hookSpecificOutput" in parsed) {
    throw new Error(`codex-user-prompt-submit dry-run: handler output must be a plain JSON object (got ${out})`);
  }
}
