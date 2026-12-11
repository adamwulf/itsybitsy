/**
 * Dispatcher-layer fail-open hardening for the codex hook subcommands.
 *
 * Codex's hook contract is fail-open on most runner and response errors.
 * An exit status of 2 blocks PreToolUse and UserPromptSubmit. The argv parsing
 * + lazy-import scaffolding in src/index.ts therefore has to be just as
 * defensive as the handler bodies themselves: a thrown ENOENT during the
 * `await import()` of a handler module must NOT propagate, and a missing or
 * invalid `<agent-id>` must NOT trigger `process.exit(1)` (which codex would
 * treat as "proceed"). Both paths must emit a valid no-op or deny payload
 * and exit 0.
 *
 * This module owns:
 *   - A dispatcher that returns a Promise that never rejects and writes a
 *     valid stdout payload.
 *   - A test-only `runCodexDispatcher` entry point that takes the writer +
 *     loader as dependencies so the wiring is exercised end-to-end without
 *     spawning a subprocess.
 *
 * The matching cases in src/index.ts use the returned exit code.
 */

import { isValidAgentId } from "../validation";
import { buildCodexDenyOutput, SYSTEM_AGENT_ID } from "./shared";
import { REPO_CODEX_LAUNCH_ID_ENV, SHARED_CODEX_LAUNCH_ENV } from "../runtime-names";

const SESSION_START_NOOP = JSON.stringify({
  hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "" },
});
// Stop uses the common-output-fields shape (continue / stopReason / systemMessage /
// suppressOutput — all optional), NOT a hookSpecificOutput envelope. An empty
// object is a valid no-op. The earlier hookSpecificOutput shape triggered
// `Stop hook (failed) — error: hook returned invalid stop hook JSON output`.
// See developers.openai.com/codex/hooks#stop.
const STOP_NOOP = "{}";
// UserPromptSubmit output is parsed as JSON the same way as Stop's; `{}` is
// the no-op (never plain text or empty stdout).
const USER_PROMPT_SUBMIT_NOOP = "{}";

export type CodexDispatcherEvent = "pre-tool-use" | "session-start" | "user-prompt-submit" | "stop" | "pre-model-request";

export interface CodexDispatcherDeps {
  /** Where to write the response payload. Defaults to `process.stdout.write`. */
  write?: (chunk: string) => unknown;
  /**
   * Resolve+invoke the actual handler. Overridable so the test can simulate
   * an import failure (rejected promise) without juggling fake module paths.
   */
  invokeHandler?: (event: CodexDispatcherEvent, agentId: string) => Promise<void>;
  /** Resolve+invoke the dry-run companion. Defaults to dynamic import. */
  invokeDryRun?: (event: CodexDispatcherEvent, agentId: string) => Promise<void>;
}

/**
 * Pick the right no-op payload for SessionStart/UserPromptSubmit/Stop. PreToolUse has no
 * meaningful no-op — the only safe codex-side fail-open response is a
 * deny payload via `buildCodexDenyOutput`.
 */
function dispatcherFailureOutput(event: CodexDispatcherEvent, reason: string, blockPrompt = false): string {
  if (event === "pre-tool-use") return buildCodexDenyOutput(reason);
  if (event === "session-start") return SESSION_START_NOOP;
  if (event === "user-prompt-submit") return blockPrompt ? JSON.stringify({ decision: "block", reason }) : USER_PROMPT_SUBMIT_NOOP;
  return STOP_NOOP;
}

async function defaultInvokeHandler(
  event: CodexDispatcherEvent,
  agentId: string,
): Promise<void> {
  if (agentId === SYSTEM_AGENT_ID) {
    const { hookSystemCodexEvent } = await import("./system-codex");
    return hookSystemCodexEvent(event);
  }
  if (event === "pre-model-request") {
    process.stdout.write("{}");
    return;
  }
  if (event === "pre-tool-use") {
    const { hookCodexPreToolUse } = await import("./codex-pre-tool-use");
    return hookCodexPreToolUse(agentId);
  }
  if (event === "session-start") {
    const { hookCodexSessionStart } = await import("./codex-session-start");
    return hookCodexSessionStart(agentId);
  }
  if (event === "user-prompt-submit") {
    const { hookCodexUserPromptSubmit } = await import("./codex-user-prompt-submit");
    return hookCodexUserPromptSubmit(agentId);
  }
  const { hookCodexStop } = await import("./codex-stop");
  return hookCodexStop(agentId);
}

async function defaultInvokeDryRun(
  event: CodexDispatcherEvent,
  agentId: string,
): Promise<void> {
  if (agentId === SYSTEM_AGENT_ID) {
    const { hookSystemCodexDryRun } = await import("./system-codex");
    return hookSystemCodexDryRun(event);
  }
  if (event === "pre-model-request") return;
  if (event === "pre-tool-use") {
    const { hookCodexPreToolUseDryRun } = await import("./codex-pre-tool-use");
    return hookCodexPreToolUseDryRun(agentId);
  }
  if (event === "session-start") {
    const { hookCodexSessionStartDryRun } = await import("./codex-session-start");
    return hookCodexSessionStartDryRun(agentId);
  }
  if (event === "user-prompt-submit") {
    const { hookCodexUserPromptSubmitDryRun } = await import("./codex-user-prompt-submit");
    return hookCodexUserPromptSubmitDryRun(agentId);
  }
  const { hookCodexStopDryRun } = await import("./codex-stop");
  return hookCodexStopDryRun(agentId);
}

/**
 * Run a codex hook dispatcher. Never rejects. Returns `{ exitCode }` so the
 * caller can exit 2 if a coordinator's gating response cannot be written.
 * Dry runs return 1 if the spawn caller should refuse the launch.
 */
export async function runCodexDispatcher(
  event: CodexDispatcherEvent,
  rawAgentId: string | undefined,
  options: { dryRun?: boolean; deps?: CodexDispatcherDeps } = {},
): Promise<{ exitCode: number; wrote: string }> {
  const deps = options.deps ?? {};
  const write = deps.write ?? ((chunk: string) => process.stdout.write(chunk));
  const invokeHandler = deps.invokeHandler ?? defaultInvokeHandler;
  const invokeDryRun = deps.invokeDryRun ?? defaultInvokeDryRun;
  const repoLaunch = process.env[REPO_CODEX_LAUNCH_ID_ENV] !== undefined || process.env[SHARED_CODEX_LAUNCH_ENV] === "1";
  const coordinator = rawAgentId === SYSTEM_AGENT_ID || repoLaunch;
  const guarded = coordinator && (event === "pre-tool-use" || event === "user-prompt-submit");
  const writeFailure = (reason: string): { exitCode: number; wrote: string } => {
    const payload = dispatcherFailureOutput(event, reason, coordinator);
    try {
      write(payload);
    } catch {
      if (guarded) return { exitCode: 2, wrote: "" };
    }
    return { exitCode: 0, wrote: payload };
  };

  if (!rawAgentId || (rawAgentId !== SYSTEM_AGENT_ID && !isValidAgentId(rawAgentId))) {
    const reason = rawAgentId ? "invalid agent-id" : "missing agent-id";
    if (options.dryRun) {
      process.stderr.write(reason + "\n");
      return { exitCode: 1, wrote: "" };
    }
    return writeFailure(reason);
  }

  if (options.dryRun) {
    try {
      await invokeDryRun(event, rawAgentId);
      return { exitCode: 0, wrote: "" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // dry-run is consumed by the spawn-time caller, not by codex itself —
      // exit code 1 is the correct fail signal here. write to stderr via the
      // process.stderr default (callers route this elsewhere).
      process.stderr.write(msg + "\n");
      return { exitCode: 1, wrote: "" };
    }
  }

  try {
    await invokeHandler(event, rawAgentId);
    return { exitCode: 0, wrote: "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return writeFailure(`dispatcher load failed: ${msg}`);
  }
}
