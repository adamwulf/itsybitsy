/**
 * Codex SessionStart hook handler.
 *
 * Three responsibilities per SPEC §5.6:
 *   1. Write deterministic state ("running") to meta.json via writeAgentState —
 *      mirrors the Phase-42 flow on the claude side so detectAgentStates() can
 *      read the stored state without scraping codex's TUI.
 *   2. Capture session_id (defensively reading both `session_id` and
 *      `sessionId`) into meta.codex_session_id IF the field is empty. This
 *      is the PRIMARY session-id capture point — SessionStart always fires,
 *      regardless of whether the agent reaches a tool call (reviewer #1).
 *   3. Return the agent's role text as `additionalContext`, the same way the
 *      Claude session-start hook does. Codex runs this hook on startup, resume,
 *      /clear and after each compaction, and adds the text to the model context
 *      before the turn's user input.
 *
 * Codex's hook contract is FAIL-OPEN (any crash → tool call proceeds), so
 * the entire handler is wrapped in try/catch and always emits valid JSON +
 * exits 0.
 */

import { join, resolve } from "path";
import { isValidAgentId } from "../validation";
import { writeAgentState } from "../agents";
import { recordAgentTranscript } from "../agent-transcript";
import { captureCodexSessionId } from "./codex-pre-tool-use";
import { resolveCodexHookLocation, resolveCodexPreflightLocation, type ResolvedAgentContext } from "./agent-context";
import { detectRole } from "./session-start";
import { buildAgentRoleBody } from "../agent-instructions-shared";
import { parseRepoCodexStartup, recordRepoCodexSession } from "../repo-codex-startup";

const HOOK_EVENT_NAME = "SessionStart";

/** Read a value from data, accepting both snake_case and camelCase spellings. */
function readDefensive(
  data: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const k of keys) {
    const v = data[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function buildSessionStartOutput(additionalContext: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: HOOK_EVENT_NAME, additionalContext },
  });
}

function emitNoop(write: (chunk: string) => unknown = (c) => process.stdout.write(c)): void {
  write(buildSessionStartOutput(""));
}

export interface CodexSessionStartDeps {
  rawStdin?: string;
  agentDirOverride?: string;
  preflightContext?: ResolvedAgentContext;
  /** Skip mutating meta.json on disk (used by the dry-run path). */
  skipMetaWrites?: boolean;
  /** Optional stdout writer override (used by dry-run to capture output). */
  write?: (chunk: string) => unknown;
}

export async function hookCodexSessionStart(
  agentId: string,
  deps?: CodexSessionStartDeps,
): Promise<void> {
  const write = deps?.write ?? ((chunk: string) => process.stdout.write(chunk));
  try {
    if (!isValidAgentId(agentId)) {
      // Argv parse failure. Still emit a valid payload so codex doesn't fail open.
      emitNoop(write);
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
    } catch { /* malformed JSON — still proceed with the empty-state write */ }

    const cwd = typeof data.cwd === "string" ? data.cwd : process.cwd();
    const { agentDir, worktreePath, shared } = deps?.preflightContext
      ? { ...deps.preflightContext, shared: deps.preflightContext }
      : await resolveCodexHookLocation(agentId, cwd, deps?.agentDirOverride);

    if (!deps?.skipMetaWrites && !shared) {
      await writeAgentState(agentDir, "running");
      const sessionId = readDefensive(data, "session_id", "sessionId");
      if (sessionId) {
        await captureCodexSessionId(agentDir, sessionId);
      }
    }

    const meta = shared?.meta ?? await Bun.file(join(agentDir, "meta.json")).json();
    const roleText = await buildAgentRoleBody(detectRole(worktreePath, meta, agentId));
    const coordinatorGuidance = shared ? `

### Codex repo coordination

You are in the shared main checkout. Read files with Bash using single commands such as \`cat\`, \`head\`, \`tail\`, \`grep\`, or \`ls\`. Use \`ib new-agent\` for child work and \`ib merge\` to integrate it into this checkout.

Use \`ib list --manager ${agentId}\` and \`ib look <id>\` to check progress. Your local children's watchdogs deliver waiting and completion notices. End your turn with WAITING while they work. The scheduling tools described in the type instructions apply to Claude Code sessions.` : "";
    if (shared && !deps?.skipMetaWrites) {
      const sessionId = readDefensive(data, "session_id", "sessionId");
      if (!roleText || !shared.meta || !await recordRepoCodexSession(agentDir, shared.meta, sessionId)) {
        emitNoop(write);
        return;
      }
      if (parseRepoCodexStartup(shared.meta.repo_codex_startup)?.phase === "ready") {
        await writeAgentState(agentDir, "running");
      }
    }
    if (!deps?.skipMetaWrites) {
      const sqliteHome = process.env.CODEX_SQLITE_HOME?.trim();
      await recordAgentTranscript(agentDir, readDefensive(data, "session_id", "sessionId"),
        readDefensive(data, "transcript_path", "transcriptPath"), sqliteHome ? resolve(worktreePath, sqliteHome) : "");
    }
    write(buildSessionStartOutput(roleText + coordinatorGuidance));
  } catch {
    try {
      emitNoop(write);
    } catch { /* even stdout failed — exit 0 silently */ }
  }
}

/**
 * Spawn-time precheck (HIGH 3 from the Phase 4 review). Actually invokes
 * the real handler with a synthetic payload and verifies the resulting
 * stdout is valid JSON with the right hookEventName. Catches module-load
 * failures, runtime crashes, and output-contract regressions.
 */
export async function hookCodexSessionStartDryRun(agentId: string): Promise<void> {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Invalid agent id for codex-session-start dry-run: ${agentId}`);
  }
  const location = await resolveCodexPreflightLocation(agentId);
  // Actually invoke the handler with a synthetic SessionStart payload and
  // skipMetaWrites so we don't mutate the running agent's state.
  const buf: string[] = [];
  const syntheticInput = JSON.stringify({
    cwd: location.worktreePath,
    session_id: "dry-run-no-uuid",
  });
  await hookCodexSessionStart(agentId, {
    rawStdin: syntheticInput,
    agentDirOverride: location.agentDir,
    preflightContext: location.shared,
    skipMetaWrites: true,
    write: (chunk: string) => { buf.push(chunk); return chunk.length; },
  });
  const out = buf.join("");
  if (!out) {
    throw new Error("codex-session-start dry-run: handler produced no output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch (err) {
    throw new Error(`codex-session-start dry-run: handler emitted non-JSON output: ${(err as Error).message}`);
  }
  const hookOutput = (parsed as Record<string, unknown>)?.hookSpecificOutput as
    | Record<string, unknown>
    | undefined;
  if (!hookOutput || hookOutput.hookEventName !== "SessionStart") {
    throw new Error(
      `codex-session-start dry-run: handler output missing hookSpecificOutput.hookEventName="SessionStart" (got ${JSON.stringify(parsed)})`,
    );
  }
  if (location.shared && !hookOutput.additionalContext) {
    throw new Error("Codex coordinator preflight did not produce role instructions");
  }
}
