/**
 * Codex PreToolUse hook handler — the deny-by-default gate for codex agents.
 *
 * Codex's hook contract is documented at developers.openai.com/codex/hooks
 * and verified empirically in the Phase 2 spike (CODEX-CLI-NOTES.md). The
 * load-bearing properties this file enforces:
 *
 *   1. Deny-by-default. Any tool call that doesn't match the merged allow
 *      list from the agent-type layers (_all.md / _non_coordinator.md /
 *      <type>.md) is denied. Deny patterns override grants in both kernel modes;
 *      apply_patch accepts its raw name or Write/Edit aliases for tool policy.
 *   2. Path isolation. Bash commands are run through the existing
 *      checkPathAccess matcher; apply_patch's patch body is parsed for
 *      `*** Add/Update/Delete File:` directives and each target path is
 *      gated by the same matcher.
 *   3. Allow == echo-back. Per Phase 2 spike B1, codex rejects standalone
 *      permissionDecision:"allow" as "unsupported" and FAILS OPEN. The
 *      only documented allow form is `permissionDecision:"allow"` paired
 *      with `updatedInput` echoing the original tool_input.
 *   4. Fail-OPEN mitigation. Codex treats any crash / malformed JSON /
 *      unsupported decision / non-zero exit as "proceed with the call"
 *      (the opposite of fail-safe). This handler wraps every code path
 *      in try/catch, validates the agentId argv before any work, and
 *      always emits valid JSON + exits 0.
 *   5. Session id capture. The PreToolUse handler captures session_id (or
 *      sessionId, defensively) into meta.codex_session_id only if it's
 *      empty — Phase 7 resume support. The SessionStart handler is the
 *      primary capture point (it fires regardless of tool calls); this
 *      is the fallback for sessions where SessionStart somehow misses.
 */

import { join, resolve } from "path";
import { realpath } from "fs/promises";
import { isValidAgentId } from "../validation";
import { mutateAgentMeta } from "../agents";
import { metaCanSpawnChildren } from "../agent-types";
import { logAgent } from "../agent-lifecycle";
import { userHome } from "../home";
import { REPO_CODEX_LAUNCH_ID_ENV, SHARED_CODEX_LAUNCH_ENV } from "../runtime-names";
import { buildPerRepoCoordinatorSettings } from "../coordinator";
import { resolveAgentContext, resolveCodexHookLocation, resolveCodexPreflightLocation, type ResolvedAgentContext } from "./agent-context";
import {
  REGULAR_AGENT_DEFAULT_ALLOW,
  REGULAR_AGENT_DEFAULT_DENY,
} from "../settings-builder";
import {
  allowListDenialReason,
  buildCodexAllowOutput,
  buildCodexDenyOutput,
  coordinatorShellDenial,
  extractApplyPatchPaths,
  formatDenialLog,
  loadMergedAgentTypePermissions,
} from "./shared";
import {
  accessTableDenyReason,
  agentProtectedWritePaths,
  checkPathAccess,
  checkIbCommandAccess,
  repoCoordinatorGitRead,
  toolMatchesPattern,
  META_UNREADABLE_DENY_REASON,
  type HookDecision,
  type PathCheckContext,
} from "./agent-path";
import { buildAgentAccessTable } from "./paths-table";
import { repoCodexHookSession } from "../repo-codex-startup";

// Codex exposes file inspection through Bash. These commands only read, with
// shell redirections and composition blocked independently of any grants.
const COORDINATOR_CODEX_READS = ["cat", "head", "tail", "grep"].map((command) => `Bash(${command}:*)`);
const COORDINATOR_CODEX_SHELL = /^(?:ib|pwd|ls|cat|head|tail|grep|git (?:status|log|diff|show|ls-files))(?: |$)/;

/** Read a value from data, accepting both snake_case and camelCase spellings. */
function readDefensive(
  data: Record<string, unknown>,
  ...keys: string[]
): unknown {
  for (const k of keys) {
    if (k in data && data[k] !== undefined && data[k] !== null && data[k] !== "") {
      return data[k];
    }
  }
  return undefined;
}

/**
 * Pure decision function for the codex PreToolUse handler. Mirrors the layout
 * of checkPathAccess but is split so the io-free portion can be unit-tested.
 *
 * Inputs:
 *   - toolName/toolInput/cwd — from codex's stdin payload
 *   - allowList — merged allow patterns from the agent-type layers
 *   - ctx — the same PathCheckContext the claude-side hook uses
 *
 * Behavior:
 *   - Bash: defer entirely to checkPathAccess (handles cd and shell-path
 *     parsing). Async ib-command authorization is applied by the dispatcher.
 *   - Deny patterns take precedence over every tool grant, including the
 *     Write/Edit aliases for apply_patch.
 *   - apply_patch: require a tool grant, then parse every target path from the patch body; deny if any
 *     extracted path resolves outside the worktree (or fails the allow list).
 *     A patch with no extractable paths is denied (an apply_patch with no
 *     targets is either malformed or a probe — neither belongs in production).
 *   - Other tools: delegate to checkPathAccess.
 *
 * Returns the same { decision, reason } shape as checkPathAccess.
 */
export function checkCodexPreToolUse(
  input: { toolName: string; toolInput: Record<string, unknown>; cwd: string },
  ctx: PathCheckContext,
  denyList: string[] = [],
): HookDecision {
  const { toolName, toolInput, cwd } = input;

  // Codex has no native agent-type deny list. Enforce it here in both kernel
  // modes, before any allow or path decision. apply_patch combines Write and
  // Edit, so either alias can prohibit it as well as its raw tool name.
  const policyTools = toolName === "apply_patch" ? [toolName, "Write", "Edit"] : [toolName];
  if (denyList.some((pattern) => pattern && policyTools.some(
    (name) => toolMatchesPattern(name, toolInput, pattern),
  ))) {
    return { decision: "deny", reason: "tool denied by agent-type deny list" };
  }

  if (toolName === "apply_patch") {
    if (!ctx.allowList.some((pattern) => policyTools.some(
      (name) => toolMatchesPattern(name, toolInput, pattern),
    ))) {
      return { decision: "deny", reason: allowListDenialReason(toolName) };
    }
    if (typeof toolInput.command !== "string") {
      return {
        decision: "deny",
        reason: "Invalid tool input schema: apply_patch requires a string command",
      };
    }
    const patchBody = toolInput.command;
    const targets = extractApplyPatchPaths(patchBody);
    if (targets.length === 0) {
      return {
        decision: "deny",
        reason: "apply_patch payload contained no Add/Update/Delete File directives",
      };
    }
    // SPEC §3.2: codex's `-s workspace-write` sandbox leaks /tmp, $TMPDIR, and
    // ~/.codex/memories. Per SPEC we MUST do path-isolation in the hook. Each
    // apply_patch target is a synthesized Write: it resolves through
    // checkPathAccess against ctx.access (meta.paths ∪ the runtime roots), which
    // denies by default — the worktree, project dir and scratchpad pass as
    // runtime roots, everything else is denied. The tool policy above accepts
    // the raw apply_patch name or its Write/Edit aliases; the synthetic Write
    // below checks paths without requiring a second tool grant.
    for (const target of targets) {
      const synthesized = {
        toolName: "Write",
        toolInput: { file_path: target },
        cwd,
      };
      const decision = checkPathAccess(synthesized, {
        ...ctx,
        allowList: ["Write", ...ctx.allowList],
      });
      if (decision.decision === "deny") {
        return {
          decision: "deny",
          reason: `apply_patch target rejected (${target}): ${decision.reason}`,
        };
      }
    }
    return { decision: "allow", reason: "apply_patch targets in worktree" };
  }

  return checkPathAccess({ toolName, toolInput, cwd }, ctx);
}

/**
 * Persist the codex session id into meta.codex_session_id if it is currently
 * empty. Idempotent: an already-set field is left untouched (the first hook
 * firing wins). Best-effort — any I/O error is swallowed because a hook MUST
 * NOT crash (codex would fail open).
 */
export async function captureCodexSessionId(
  agentDir: string,
  sessionId: string,
): Promise<boolean> {
  if (!sessionId) return false;
  return mutateAgentMeta(agentDir, (meta) => {
    if (typeof meta.codex_session_id === "string" && (meta.codex_session_id as string).length > 0) {
      return null;
    }
    meta.codex_session_id = sessionId;
  });
}

/**
 * The codex agent's allow/deny lists and `toolsIgnoringPaths`, resolved live
 * from the agent-type layers on every call. The dynamic grant file adds allow
 * and deny entries only; `toolsIgnoringPaths` comes from the type files alone
 * (codex sends MCP tools as `mcp__<server>__<tool>`, the same name Claude uses,
 * so one entry covers both CLIs).
 */
export async function loadCodexEffectivePermissions(
  context: Pick<ResolvedAgentContext, "agentDir" | "agentType" | "worktreePath">,
  sharedCoordinator: boolean,
): Promise<{ allow: string[]; deny: string[]; toolsIgnoringPaths: string[] }> {
  const permissions = await loadMergedAgentTypePermissions(context.agentType);
  if (sharedCoordinator) {
    const settings = await buildPerRepoCoordinatorSettings();
    permissions.allow = [...settings.permissions.allow, ...COORDINATOR_CODEX_READS];
    permissions.deny = [...settings.permissions.deny, "MultiEdit", "apply_patch"];
  } else {
    permissions.allow.unshift(...REGULAR_AGENT_DEFAULT_ALLOW);
    permissions.deny.unshift(...REGULAR_AGENT_DEFAULT_DENY);
  }
  try {
    const settingsRoot = sharedCoordinator ? context.agentDir : context.worktreePath;
    const settingsFile = Bun.file(join(settingsRoot, ".claude", "settings.local.json"));
    if (await settingsFile.exists()) {
      const settings = await settingsFile.json();
      if (Array.isArray(settings?.permissions?.allow)) {
        for (const entry of settings.permissions.allow) {
          if (typeof entry === "string") permissions.allow.push(entry);
        }
      }
      if (Array.isArray(settings?.permissions?.deny)) {
        for (const entry of settings.permissions.deny) {
          if (typeof entry === "string") permissions.deny.push(entry);
        }
      }
    }
  } catch { /* dynamic grant file is best-effort; static permissions still apply */ }

  return {
    allow: [...new Set(permissions.allow)],
    deny: [...new Set(permissions.deny)],
    toolsIgnoringPaths: permissions.toolsIgnoringPaths,
  };
}

interface DispatcherDeps {
  /** Override stdin read; tests inject a synchronous string. */
  rawStdin?: string;
  /** Override the resolved agent dir (rarely used; agents.ts already resolves it). */
  agentDirOverride?: string;
  /** Proposed shared checkout context. Used only by the read-only dry run. */
  preflightContext?: ResolvedAgentContext;
  /** Disable the on-disk side-effects (session-id capture) — tests with no fs. */
  skipSessionIdCapture?: boolean;
  /**
   * Optional stdout writer override. Default is `process.stdout.write`.
   * The dry-run path injects a buffer-collector so it can validate the
   * handler's JSON output without leaking to the dispatcher's stdout.
   */
  write?: (chunk: string) => unknown;
}

/**
 * CLI entry: `ib hooks codex-pre-tool-use <agentId> [--dry-run]`. Always
 * emits valid JSON to stdout and always exits 0, even on error — codex's
 * documented hook failure mode is FAIL-OPEN so any unhandled exception
 * would mean the tool call PROCEEDS.
 *
 * `--dry-run` is the spawn-time precheck path (SPEC §5.4 step 7 / §5.5
 * fail-open hardening): verify the dispatcher resolves and meta.json
 * exists, then exit 0 WITHOUT reading stdin. Used by the Phase 4 spawn
 * code to refuse the launch if our handler can't be invoked.
 */
export async function hookCodexPreToolUse(
  agentId: string,
  deps?: DispatcherDeps,
): Promise<void> {
  const write = deps?.write ?? ((chunk: string) => process.stdout.write(chunk));
  // Wrap EVERYTHING in try/catch — any uncaught error in codex fails open.
  try {
    if (!isValidAgentId(agentId)) {
      write(buildCodexDenyOutput("Invalid agent id passed to codex-pre-tool-use"));
      return;
    }

    const rawStdin =
      deps?.rawStdin ?? (await new Response(Bun.stdin.stream()).text());
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawStdin);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        write(buildCodexDenyOutput("Invalid stdin schema: expected a JSON object"));
        return;
      }
      data = parsed as Record<string, unknown>;
    } catch {
      // Codex sent malformed JSON. Per fail-safe-on-the-itsybitsy-side, deny.
      write(buildCodexDenyOutput("codex hook stdin was not valid JSON"));
      return;
    }

    if (typeof data.tool_name !== "string") {
      write(buildCodexDenyOutput("Invalid stdin schema: tool_name must be a string"));
      return;
    }
    if (
      data.tool_input !== undefined &&
      (typeof data.tool_input !== "object" || data.tool_input === null || Array.isArray(data.tool_input))
    ) {
      write(buildCodexDenyOutput("Invalid stdin schema: tool_input must be an object"));
      return;
    }
    if (data.cwd !== undefined && typeof data.cwd !== "string") {
      write(buildCodexDenyOutput("Invalid stdin schema: cwd must be a string"));
      return;
    }

    const toolName = data.tool_name;
    const toolInput = (data.tool_input as Record<string, unknown> | undefined) ?? {};
    let cwd = (data.cwd as string | undefined) ?? process.cwd();
    const location = deps?.preflightContext
      ? { agentDir: deps.preflightContext.agentDir, shared: deps.preflightContext }
      : await resolveCodexHookLocation(agentId, cwd, deps?.agentDirOverride);
    const sharedCoordinator = location.shared !== undefined;
    const ctxResolved = location.shared ?? await resolveAgentContext(agentId, cwd, location.agentDir);
    if (sharedCoordinator && !deps?.preflightContext) {
      const startup = repoCodexHookSession(ctxResolved.meta, data.session_id ?? data.sessionId);
      if (!startup || startup.phase === "starting") {
        write(buildCodexDenyOutput("Repo Codex coordinator startup has not been verified"));
        return;
      }
    }
    let approvedToolInput = toolInput;

    if (sharedCoordinator && toolName === "Bash") {
      if (typeof toolInput.command !== "string" || toolInput.command.includes("\0") ||
          (toolInput.workdir !== undefined && typeof toolInput.workdir !== "string")) {
        write(buildCodexDenyOutput("Invalid coordinator Bash input"));
        return;
      }
      const denyShell = async (reason: string) => {
        if (!deps?.preflightContext) await logAgent(ctxResolved.agentDir, formatDenialLog(toolName, toolInput, reason));
        write(buildCodexDenyOutput(reason));
      };
      const root = ctxResolved.worktreePath;
      try {
        cwd = await realpath(resolve(cwd, typeof toolInput.workdir === "string" ? toolInput.workdir : "."));
      } catch {
        await denyShell("Cannot resolve coordinator Bash workdir. Use an existing, accessible directory in the shared checkout.");
        return;
      }
      if (cwd !== root && (!cwd.startsWith(root + "/") || cwd === ctxResolved.agentsDir || cwd.startsWith(ctxResolved.agentsDir + "/"))) {
        await denyShell("Coordinator Bash workdir must be in its shared checkout");
        return;
      }
      const command = toolInput.command;
      const gitRead = command.startsWith("git ") && COORDINATOR_CODEX_SHELL.test(command) ? repoCoordinatorGitRead(command) : null;
      const shellDenial = coordinatorShellDenial(command) ?? (!COORDINATOR_CODEX_SHELL.test(command)
        ? "Coordinator Bash only permits ib and read-only checkout commands"
        : command.startsWith("git ") && gitRead === null
          ? "Coordinator git reads require literal arguments and cannot write output or invoke external programs"
          : null);
      if (shellDenial) {
        await denyShell(shellDenial);
        return;
      }
      if (gitRead !== null) approvedToolInput = { ...toolInput, command: gitRead };
    }

    // Defensive session-id capture (fallback to SessionStart handler).
    if (!sharedCoordinator && !deps?.skipSessionIdCapture) {
      const sessionId = readDefensive(data, "session_id", "sessionId");
      if (typeof sessionId === "string" && sessionId.length > 0) {
        await captureCodexSessionId(ctxResolved.agentDir, sessionId);
      }
    }

    // A missing/unparseable meta.json DENIES — the hook resolves its path lists
    // from meta.paths, so there is no permissive fallback (the invariant).
    if (!ctxResolved.meta) {
      await logAgent(
        ctxResolved.agentDir,
        `[PreToolUse] Permission denied: ${toolName} — ${META_UNREADABLE_DENY_REASON}`,
      );
      write(buildCodexDenyOutput(META_UNREADABLE_DENY_REASON));
      return;
    }

    const permissions = await loadCodexEffectivePermissions(ctxResolved, sharedCoordinator);

    let buildError: unknown;
    const access = await buildAgentAccessTable({
      meta: ctxResolved.meta,
      agentDir: ctxResolved.agentDir,
      worktreePath: ctxResolved.worktreePath,
      agentsDir: ctxResolved.agentsDir,
      rootRepo: ctxResolved.rootRepo,
      home: userHome(),
    }).catch((error: unknown) => {
      buildError = error;
      return null;
    });
    if (!access) {
      const reason = accessTableDenyReason(agentId, buildError);
      await logAgent(ctxResolved.agentDir, `[PreToolUse] Permission denied: ${toolName} — ${reason}`);
      write(buildCodexDenyOutput(reason));
      return;
    }

    const ctx: PathCheckContext = {
      agentId,
      agentDir: ctxResolved.agentDir,
      worktreePath: ctxResolved.worktreePath,
      agentsDir: ctxResolved.agentsDir,
      rootRepo: ctxResolved.rootRepo,
      allowList: permissions.allow,
      canSpawnChildren: location.shared?.meta ? await metaCanSpawnChildren(location.shared.meta) : undefined,
      toolsIgnoringPaths: permissions.toolsIgnoringPaths,
      access,
      protectedWritePaths: agentProtectedWritePaths(ctxResolved.agentDir, sharedCoordinator, access),
    };

    // Relationship and internal-command authorization is asynchronous and
    // must run before the pure path decision.  Codex agents otherwise receive
    // Bash(ib:*) and could bypass manager-only lifecycle restrictions.
    const ibDecision = toolName === "Bash"
      ? await checkIbCommandAccess(String(toolInput.command ?? ""), agentId, ctxResolved.agentsDir, cwd, location.shared?.meta)
      : null;
    const decision = ibDecision ?? checkCodexPreToolUse({ toolName, toolInput, cwd }, ctx, permissions.deny);

    if (decision.decision === "allow") {
      write(buildCodexAllowOutput(approvedToolInput));
    } else {
      if (!deps?.preflightContext) await logAgent(ctxResolved.agentDir, formatDenialLog(toolName, toolInput, decision.reason));
      const reason = toolName === "request_user_input" || toolName === "request_user_input_async"
        ? `${decision.reason}. If you have an active manager, use \`ib send <manager> "question"\`. ` +
          'Otherwise, use `ib ask "question"`.'
        : decision.reason;
      write(buildCodexDenyOutput(reason));
    }
  } catch (err) {
    // Last-ditch deny. Never let the process throw — codex would fail open.
    const msg = err instanceof Error ? err.message : String(err);
    try {
      write(buildCodexDenyOutput(`codex-pre-tool-use crashed: ${msg}`));
    } catch (writeError) {
      // Let the coordinator dispatcher return Codex's blocking exit status.
      if (process.env[REPO_CODEX_LAUNCH_ID_ENV] !== undefined || process.env[SHARED_CODEX_LAUNCH_ENV] === "1") throw writeError;
    }
  }
}

/**
 * Spawn-time precheck (SPEC §5.4 step 7 / §5.5 fail-open mitigation, plus
 * HIGH 3 from the Phase 4 review). Actually invokes the real handler with
 * a synthetic stdin payload and verifies the resulting stdout is valid
 * JSON — not just "meta.json exists". This catches:
 *   - Module-load failures (syntax error, missing import) — surfaced at
 *     the `await import` boundary in the dispatcher above.
 *   - Runtime errors inside the handler (missing function, bad regex,
 *     path-extraction crash) — surfaced when we exercise the deny path
 *     with a synthetic Bash payload.
 *   - Output contract failures (non-JSON, missing required keys) —
 *     surfaced by the JSON.parse + shape check on the captured output.
 *
 * Throws on failure so the spawn caller can abort.
 */
export async function hookCodexPreToolUseDryRun(agentId: string): Promise<void> {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Invalid agent id for codex-pre-tool-use dry-run: ${agentId}`);
  }
  const location = await resolveCodexPreflightLocation(agentId);
  // Exercise the actual handler with a synthetic payload that will be
  // denied (a Bash echo). The handler must produce valid JSON whose
  // hookSpecificOutput names PreToolUse — anything else is a regression
  // that would fail-open in production.
  const buf: string[] = [];
  const syntheticInput = JSON.stringify({
    tool_name: location.shared ? "apply_patch" : "Bash",
    tool_input: { command: location.shared ? "*** Update File: dry-run.txt" : "echo dry-run-probe" },
    cwd: location.worktreePath,
    session_id: "dry-run-no-uuid",
  });
  await hookCodexPreToolUse(agentId, {
    rawStdin: syntheticInput,
    agentDirOverride: location.agentDir,
    preflightContext: location.shared,
    skipSessionIdCapture: true,
    write: (chunk: string) => { buf.push(chunk); return chunk.length; },
  });
  const out = buf.join("");
  if (!out) {
    throw new Error("codex-pre-tool-use dry-run: handler produced no output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch (err) {
    throw new Error(`codex-pre-tool-use dry-run: handler emitted non-JSON output: ${(err as Error).message}`);
  }
  const hookOutput = (parsed as Record<string, unknown>)?.hookSpecificOutput as
    | Record<string, unknown>
    | undefined;
  if (!hookOutput || hookOutput.hookEventName !== "PreToolUse") {
    throw new Error(
      `codex-pre-tool-use dry-run: handler output missing hookSpecificOutput.hookEventName="PreToolUse" (got ${JSON.stringify(parsed)})`,
    );
  }
  if (location.shared && (hookOutput.permissionDecision !== "deny" ||
      hookOutput.permissionDecisionReason !== "tool denied by agent-type deny list")) {
    throw new Error(`Codex coordinator preflight failed to enforce the write denial: ${out}`);
  }
}
