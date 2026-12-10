/**
 * Codex spawn-path helpers — pure functions that the `newAgent()` codex
 * branch (SPEC-CODEX-MODEL.md §6 Phase 4) composes into the start.sh script
 * and the worktree on disk. Splitting them out keeps the codex-specific
 * spawn logic unit-testable without booting a real codex / tmux session.
 *
 * Two responsibilities:
 *   1. Render the codex launch line that goes into start.sh — shell-quoted
 *      argv per SPEC §3.3, with the inline `-c hooks.*=[...]` flags from
 *      `buildCodexLaunchArgs()` already in place.
 *   2. Append `.codex/` to the worktree's `.gitignore` so any incidental
 *      files codex itself drops don't end up tracked.
 *
 * The agent's role text does not travel on the launch line: the codex
 * SessionStart hook (`hooks/codex-session-start.ts`) returns it as
 * `additionalContext`, as the Claude session-start hook does. itsybitsy never
 * writes an `AGENTS.md`: codex reads the repo's own `AGENTS.md` natively.
 *
 * No subprocesses are spawned from this module — the precheck that runs
 * `ib hooks codex-* --dry-run` lives in `ib-commands.ts` so it can share
 * `newAgentSpawnCtx` with the rest of the spawn flow.
 */

import * as runtimeNames from "./runtime-names";
import { shellQuote } from "./validation";
import type { CodexBackedCli } from "./agent-cli";
import {
  buildCodexLaunchArgs,
  coordinatorCodexEnvironment,
  isCodexSafeBinaryPath,
  type CodexGitRoots,
} from "./codex-config";
import { appendGitignoreEntries, type GitignoreEntryOutcome } from "./worktree-gitignore";

// The kernel wrapper already exempts loopback. Native-mode LM Studio launches
// need the same exemption even when the operator's shell has a proxy set.
// Codex uses NO_PROXY and matches literal IPs separately from `*`. Keep the
// lowercase wildcard standalone for curl, which gives lowercase precedence.
export const LM_STUDIO_LOOPBACK_ENV = [
  '',
  'NO_PROXY="${NO_PROXY:-${no_proxy:-}}"',
  'no_proxy="${no_proxy:-$NO_PROXY}"',
  'NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1"',
  '[[ "$no_proxy" == "*" ]] || no_proxy="${no_proxy:+$no_proxy,}127.0.0.1"',
  'export NO_PROXY no_proxy',
  '',
].join('\n');

export interface CodexSharedCheckout {
  path: string;
  codexBinary: string;
  launchId: string;
}

function codexLaunchCommand(
  input: { sharedCheckout?: CodexSharedCheckout; agentId: string; ibBinaryPath: string; cli?: CodexBackedCli },
  sandboxPrefix: string,
  args: string,
): string {
  if (!input.sharedCheckout) return `${sandboxPrefix}codex ${args}`;
  // Register the exact PID before Codex can call SessionStart. The child
  // execs the wrapper/CLI in place, so hooks and ib see this process in
  // their ancestry. Keep the Bun helper off Codex's terminal input.
  const register = `${shellQuote(input.ibBinaryPath)} write-pid ${shellQuote(input.agentId)} "$$" </dev/null 1>&2 || exit 1`;
  const launch = `exec ${sandboxPrefix}${shellQuote(input.sharedCheckout.codexBinary)} ${args}`;
  const environment = Object.entries(coordinatorCodexEnvironment(input.cli)).map(([name, value]) =>
    value === undefined ? `unset ${name}` : `export ${name}=${shellQuote(value)}`,
  ).join("\n");
  return `/bin/sh -c ${shellQuote(`${register}\nexport ${runtimeNames.SHARED_CODEX_LAUNCH_ENV}=1\n${environment}\n${launch}`)}`;
}

/**
 * Codex's native protection for one start or resume, shared so both select the
 * same mode. Codex agents run unattended, so `-a never` suppresses native
 * approval prompts in both modes while the generated hooks remain the
 * permission boundary.
 *   - Enabled: our outer Seatbelt replaces Codex's sandbox (`-s danger-full-access`).
 *   - Disabled: Codex keeps its own sandbox through the itsybitsy permission
 *     profile, which needs the worktree's Git dirs. There is no fallback: a
 *     missing `gitRoots` refuses the launch instead of loosening it, and `-s`
 *     is omitted because it would override the profile.
 */
function codexNativeProtection(
  sandboxEnabled: boolean,
  gitRoots: CodexGitRoots | undefined,
  action: "launch" | "resume",
): { flags: string; permissionProfileGitRoots?: CodexGitRoots } {
  if (sandboxEnabled) return { flags: " -a never -s danger-full-access" };
  if (!gitRoots) {
    throw new Error(`Sandbox-disabled codex ${action} requires the worktree's Git dirs for its permission profile`);
  }
  return { flags: " -a never", permissionProfileGitRoots: gitRoots };
}

/**
 * Resolve the absolute path to the `ib` binary suitable for codex hook
 * dispatch. Codex runs hooks in an unpredictable environment — we MUST give
 * it an absolute path; bare `ib` may not resolve to the current install.
 *
 * Prefers `Bun.which("ib")` (PATH lookup) so dev-mode `ib` shell wrappers
 * resolve correctly; falls back to `process.execPath` only when `which`
 * comes up empty. Returns null when nothing resolves — caller fails the
 * spawn rather than guess.
 */
export function resolveIbBinaryPath(
  whichFn: (cmd: string) => string | null = Bun.which.bind(Bun),
): string | null {
  const fromWhich = whichFn("ib");
  if (fromWhich && typeof fromWhich === "string") return fromWhich;
  // execPath is the running interpreter; for the compiled `ib` binary it IS
  // the binary, so this is a reasonable fallback before we give up entirely.
  if (process.execPath && process.execPath.endsWith("/ib")) {
    return process.execPath;
  }
  return null;
}

export interface BuildCodexStartContentInput {
  /** Agent id — used by the inline `-c` hook payloads. */
  agentId: string;
  /** Absolute, path-safe path to the `ib` binary. */
  ibBinaryPath: string;
  /**
   * Absolute path to the agent's directory (parent of meta.json / agent.log
   * etc.). Threaded through `buildCodexLaunchArgs` so codex's `log_dir`
   * lands at `<agentDir>/codex`. Quote-safety is enforced inside that helper.
   */
  agentDir: string;
  sharedCheckout?: CodexSharedCheckout;
  /** Model half from `parseModel(model).model` — e.g. `gpt-5.4-mini`. */
  codexModel: string;
  /**
   * Already-mapped codex reasoning-effort value (`low`/`medium`/`high`) from
   * `mapEffortForCodex`. Threaded into `buildCodexLaunchArgs` so codex launches
   * with `-c model_reasoning_effort="…"`. Optional — absent means no override.
   */
  codexEffort?: string;
  /** Absolute path to prompt.txt — passed as `"$(cat <quoted>)"`. */
  absPromptFile: string;
  /** Absolute path to meta.json — pid is written here. */
  absMetaJson: string;
  /** Absolute path to exit-check.sh. */
  absExitScript: string;
  /** Absolute path to agent.log. */
  absAgentLog: string;
  /** Absolute path to claude.stderr.log (sidecar; reused name for back-compat). */
  absStderrLog: string;
  /** Extra directories passed to codex as `--add-dir` writable roots. */
  extraWritableRoots?: string[];
  /** The worktree's Git dirs; required when `sandboxEnabled` is false. */
  gitRoots?: CodexGitRoots;
  /** Translated frozen path policy; used only when our kernel sandbox is off. */
  pathGrants?: Record<string, "read" | "write" | "deny">;
  /** Model selector prefix, used to select the provider on launch. */
  cli?: CodexBackedCli;
  /** Model context window in tokens for LM Studio. */
  contextWindow?: number;
  /** Whether itsybitsy's kernel sandbox wraps this launch. */
  sandboxEnabled: boolean;
  /**
   * Proxy startup + environment exports rendered by the shared sandbox wiring.
   * Required when `sandboxEnabled` is true and omitted when it is false.
   */
  sandboxScriptPreamble?: string;
  worktreeHooks?: string;
  /** `sandbox-exec -f ... -D ...` prefix; required only in enabled mode. */
  sandboxExecPrefix?: string;
}

/**
 * Render the codex start.sh body for an agent. Mirrors the claude start.sh
 * skeleton (setsid + SIGHUP ignore + pid capture + meta-json write + wait
 * + exit-check) but launches codex with:
 *   - `-m <model> -a never --dangerously-bypass-hook-trust`, with `-s
 *     danger-full-access` beneath itsybitsy's Seatbelt profile and, when that
 *     outer wrapper is disabled, no `-s` but the itsybitsy permission profile
 *   - inline `-c 'hooks.<Event>=[...]'` flags from buildCodexLaunchArgs
 *   - the prompt as a positional `"$(cat <prompt-file>)"`
 *
 * The PID variable is kept as `CLAUDE_PID` (and stored as `claude_pid` in
 * meta.json) intentionally — renaming touches the watchdog, dashboard, and
 * every reader of `claude_pid`. That cleanup is out of Phase 4 scope.
 *
 * Throws if the launch-args builder rejects the binary path or agent id.
 */
export function buildCodexStartContent(input: BuildCodexStartContentInput): string {
  return prepareCodexStartContent(input).content;
}

export function prepareCodexStartContent(input: BuildCodexStartContentInput): { content: string; args: string[] } {
  if (!isCodexSafeBinaryPath(input.ibBinaryPath)) {
    throw new Error(
      `Unsafe ib binary path for codex launch: ${JSON.stringify(input.ibBinaryPath)} contains quotes, backslashes, or control characters. ` +
        `Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
    );
  }

  const nativeProtection = codexNativeProtection(input.sandboxEnabled, input.gitRoots, "launch");
  const { args } = buildCodexLaunchArgs({
    cli: input.cli,
    contextWindow: input.contextWindow,
    ibBinaryPath: input.ibBinaryPath,
    agentId: input.agentId,
    agentDir: input.agentDir,
    repoLaunchId: input.sharedCheckout?.launchId,
    repoCwd: input.sharedCheckout?.path,
    effort: input.codexEffort,
    extraWritableRoots: input.extraWritableRoots,
    permissionProfileGitRoots: nativeProtection.permissionProfileGitRoots,
    permissionProfilePathGrants: input.sandboxEnabled ? undefined : input.pathGrants,
  });

  // Shell-quote each codex argv element so the resulting `codex ... ` line is
  // robust against an attacker-controlled model string or path component. The
  // generated config flags alternate `-c` and the payload; quote both.
  const modelArg = input.cli === "lmstudio"
    ? shellQuote(`--model=${input.codexModel}`)
    : `-m ${shellQuote(input.codexModel)}`;
  const qFlagArgs = args.map(shellQuote).join(" ");
  const qAbsPromptFile = shellQuote(input.absPromptFile);
  const qStartMetaJson = shellQuote(input.absMetaJson);
  const qStartExitScript = shellQuote(input.absExitScript);
  const qStartAgentLog = shellQuote(input.absAgentLog);
  const qStartStderrLog = shellQuote(input.absStderrLog);
  if (input.sandboxEnabled && (!input.sandboxScriptPreamble?.trim() || !input.sandboxExecPrefix?.trim())) {
    throw new Error("Sandbox-enabled codex launch requires the proxy preamble and sandbox-exec prefix");
  }
  const nativeProtectionOverrides = nativeProtection.flags;
  const sandboxPreamble = input.sandboxEnabled ? input.sandboxScriptPreamble! : "";
  const loopbackEnv = !input.sandboxEnabled && input.cli === "lmstudio" ? LM_STUDIO_LOOPBACK_ENV : "";
  const sandboxLaunchPrefix = input.sandboxEnabled ? `${input.sandboxExecPrefix} ` : "";
  // The shared-checkout launcher submits prompt.txt only after the live
  // hook check. Worktree agents retain the positional prompt.
  const promptArg = input.sharedCheckout ? "" : ` "$(cat ${qAbsPromptFile})"`;
  const hookTrustBypass = input.sharedCheckout ? "" : " --dangerously-bypass-hook-trust";
  const launchCommand = codexLaunchCommand(input, sandboxLaunchPrefix,
    `${modelArg}${nativeProtectionOverrides}${hookTrustBypass} ${qFlagArgs}${promptArg}`);

  // The launch line. Per SPEC §3.3:
  //   codex -m <MODEL> -a never [-s danger-full-access] \
  //         --dangerously-bypass-hook-trust \
  //         <inline -c flags, incl. the permission profile when disabled> "<prompt>"
  // We log only the model + sentinel rather than the prompt content so a leak
  // of agent.log doesn't disclose the prompt.
  const content = `${runtimeNames.AGENT_LAUNCH_HEADER}
# Clear Claude Code nesting detection so agents can start their own claude process
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
${input.sharedCheckout ? `cd -- ${shellQuote(input.sharedCheckout.path)} || exit 1\n` : ""}

AGENT_LOG=${qStartAgentLog}
STDERR_LOG=${qStartStderrLog}
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [start.sh] $1" >> "$AGENT_LOG"; }${sandboxPreamble}${loopbackEnv}${input.worktreeHooks ?? ""}

log ${shellQuote(`Starting codex -m ${input.codexModel}${nativeProtectionOverrides} (codex agent id=${input.agentId})`)}
log "PWD=$(pwd) which_codex=$(which codex 2>&1)"

${input.cli === "fugu" ? `# Read the Fugu key only at launch time. It stays in the owner-only
# ~/.itsybitsy/config.json file and this shell environment; it is never written
# into the agent directory, logs, or Codex argv.
SAKANA_API_KEY="$( ${shellQuote(input.ibBinaryPath)} config get providers.fugu.api_key )"
if [[ -z "$SAKANA_API_KEY" ]]; then
    log "Fugu launch refused: providers.fugu.api_key is not configured"
    exit 1
fi
export SAKANA_API_KEY
` : ""}

# Ignore SIGHUP for the lifetime of this script. When spawn is triggered from
# inside another tmux pane (the ib-coordinator, another agent, or a watchdog
# spawned from one), that launcher pane's pty can deliver a SIGHUP to this fresh
# process group as it churns/redraws/closes. The old kill-on-HUP trap turned that
# stray signal into an exit-129 crash. SIG_IGN is inherited by the codex child,
# so this protects both halves. setsid (below) is the belt to this suspenders —
# it gives codex its own session so the pty SIGHUP can't reach it at all, but
# the trap stands alone on hosts where setsid is unavailable.
trap '' HUP
log "SIGHUP ignored (spawn insulated from launcher pane teardown)"

# Start codex in background and capture PID. Stderr is redirected to a sidecar
# file so we can tail it into agent.log on exit (helps diagnose crashes / 429s).
# Launch under setsid when present so codex leads its own session, fully
# detached from the launcher's controlling terminal.
#
# <&0: explicitly re-inherit the tmux pane pty as stdin; bash bg-jobs without
# job-control silently redirect stdin to /dev/null otherwise, which makes codex
# bail with "stdin is not a terminal". Using <&0 instead of </dev/tty avoids
# the "no controlling terminal" risk after setsid detaches the process group.
: > "$STDERR_LOG"
if command -v setsid >/dev/null 2>&1; then
    SETSID=setsid
else
    SETSID=none
fi
if [[ "$SETSID" == "setsid" ]]; then
    setsid ${launchCommand} <&0 2> "$STDERR_LOG" &
else
    ${launchCommand} <&0 2> "$STDERR_LOG" &
fi
CLAUDE_PID=$!
log "Codex PID: $CLAUDE_PID (setsid=$SETSID)"
trap 'log "script received SIGTERM; sending SIGTERM to Codex PID=$CLAUDE_PID"; kill $CLAUDE_PID 2>/dev/null' TERM
trap 'log "script received SIGINT; sending SIGINT to Codex PID=$CLAUDE_PID"; kill -INT $CLAUDE_PID 2>/dev/null' INT

# Store PID in meta.json — route through "ib write-pid" which uses
# mutateAgentMeta + the meta-lock so the write does not lose a concurrent
# codex SessionStart write of codex_session_id (HIGH 2 from the Phase 4
# review). The absolute ib path is used because codex's PATH may not match
# the spawn shell's.
#
# CRITICAL: write-pid runs with stdin redirected from /dev/null so it NEVER
# touches the tmux pane pty. write-pid is a bun process; codex was backgrounded
# just above and switches the pane pty to RAW mode shortly after spawn. bun
# snapshots the tty settings (still COOKED) when it starts and restores them on
# exit — if write-pid ran on the pane tty that restore would land AFTER codex
# went raw, putting the pty back into COOKED mode, so Enter inserts a newline
# instead of submitting and the agent wedges. </dev/null keeps write-pid off the
# tty entirely; its stdout/stderr go to the agent log so nothing is lost.
META_JSON=${qStartMetaJson}
${input.sharedCheckout ? "# The launch child registered its PID before exec." : `if [[ -f "$META_JSON" ]]; then
    ${shellQuote(input.ibBinaryPath)} write-pid ${shellQuote(input.agentId)} "$CLAUDE_PID" </dev/null >> "$AGENT_LOG" 2>&1 || log "write-pid failed (exit=$?); meta.json claude_pid not set"
fi`}

# Wait for codex to complete
wait $CLAUDE_PID
EXIT_CODE=$?
SIGNAL=$(kill -l $EXIT_CODE 2>/dev/null || echo "none")
log "Codex exited: code=$EXIT_CODE signal=$SIGNAL"

# Annotate common exit codes so the cause is obvious in agent.log.
case $EXIT_CODE in
    0)   log "exit=0 → clean exit" ;;
    1)   log "exit=1 → generic codex error (check stderr tail below)" ;;
    2)   log "exit=2 → codex usage / argument error" ;;
    127) log "exit=127 → command not found ('codex' missing from PATH?)" ;;
    129) log "exit=129 → SIGHUP (tmux pane closed or controlling terminal lost)" ;;
    130) log "exit=130 → SIGINT (Ctrl-C)" ;;
    137) log "exit=137 → SIGKILL (likely OOM kill or 'kill -9'; check Console.app for 'low memory')" ;;
    139) log "exit=139 → SIGSEGV (codex segfault)" ;;
    143) log "exit=143 → SIGTERM (graceful kill, e.g. ib retire / pause)" ;;
    *)   log "exit=$EXIT_CODE → unrecognized; SIGNAL=$SIGNAL" ;;
esac

# If codex exited non-cleanly and wrote anything to stderr, dump the tail into
# agent.log so the post-mortem doesn't depend on the (now-dying) tmux pane.
if [[ "$EXIT_CODE" -ne 0 && -s "$STDERR_LOG" ]]; then
    log "── codex stderr (last 50 lines) ──"
    tail -n 50 "$STDERR_LOG" >> "$AGENT_LOG"
    log "── end codex stderr ──"
fi

# Run exit check
${qStartExitScript}
`;
  return { content, args };
}

export interface BuildCodexResumeContentInput {
  /** Agent id — used by the inline `-c` hook payloads. */
  agentId: string;
  /** Absolute, path-safe path to the `ib` binary. */
  ibBinaryPath: string;
  /**
   * Absolute path to the agent's directory (parent of meta.json / agent.log
   * etc.). Threaded through `buildCodexLaunchArgs` so codex's `log_dir`
   * lands at `<agentDir>/codex` on resume too. Quote-safety is enforced
   * inside that helper.
   */
  agentDir: string;
  sharedCheckout?: CodexSharedCheckout;
  /** Codex rollout/session UUID from meta.codex_session_id. Already validated upstream by isValidSessionId. */
  codexSessionId: string;
  /**
   * Already-mapped codex reasoning-effort value (`low`/`medium`/`high`) from
   * `mapEffortForCodex`, re-derived from the persisted meta.effort. Threaded
   * into `buildCodexLaunchArgs` so a resumed codex session re-applies the
   * `-c model_reasoning_effort="…"` override. Optional — absent (legacy
   * agents) means no override.
   */
  codexEffort?: string;
  /** Absolute path to meta.json — pid is written here. */
  absMetaJson: string;
  /** Absolute path to exit-check.sh. */
  absExitScript: string;
  /** Absolute path to agent.log. */
  absAgentLog: string;
  /** Absolute path to claude.stderr.log (sidecar; reused name for back-compat). */
  absStderrLog: string;
  /** Extra directories passed to codex as `--add-dir` writable roots. */
  extraWritableRoots?: string[];
  /** The worktree's Git dirs; required when `sandboxEnabled` is false. */
  gitRoots?: CodexGitRoots;
  /** Translated frozen path policy; used only when our kernel sandbox is off. */
  pathGrants?: Record<string, "read" | "write" | "deny">;
  /** Persisted model selector prefix, used to restore the provider on resume. */
  cli?: CodexBackedCli;
  /** Exact model ID from metadata, required for LM Studio resume. */
  codexModel?: string;
  /** Current LM Studio context window in tokens. */
  contextWindow?: number;
  /** Whether itsybitsy's kernel sandbox wraps this resume. */
  sandboxEnabled: boolean;
  /**
   * Proxy startup + environment exports rendered by the shared sandbox wiring.
   * Required when `sandboxEnabled` is true and omitted when it is false.
   */
  sandboxScriptPreamble?: string;
  worktreeHooks?: string;
  /** `sandbox-exec -f ... -D ...` prefix; required only in enabled mode. */
  sandboxExecPrefix?: string;
}

/**
 * Render the codex resume.sh body for an agent. Mirrors `buildCodexStartContent`
 * exactly (same setsid + SIGHUP ignore + pid capture + meta-json write + wait
 * + exit-check skeleton) but the launch line is:
 *   `codex resume "<UUID>" -a never [-s danger-full-access] --dangerously-bypass-hook-trust <inline -c flags>`
 *
 * Differences from start.sh:
 *   - Subcommand form (`codex resume <UUID>`), not the top-level `codex` invocation.
 *   - LM Studio re-passes its saved model ID and provider. A Codex repo
 *     coordinator also re-passes its saved model. Worktree Codex agents let
 *     Codex select the resumed model.
 *   - No positional prompt — `codex resume` continues an existing session.
 *   - Re-passes the inline `-c` hook flags and `--dangerously-bypass-hook-trust`
 *     defensively (Q1 in the Phase 7 prompt): we cannot rely on codex
 *     persisting the original spawn's hook registration across resume; passing
 *     them again is a no-op if codex DOES persist them and safety-critical if
 *     it doesn't (without hooks every PreToolUse silently fail-opens).
 *   - Re-passes `-a never` in both modes so unattended resumes never prompt.
 *     Enabled mode uses `-s danger-full-access` beneath itsybitsy's outer
 *     Seatbelt profile; disabled mode re-passes the same permission profile
 *     flags as start.sh. Codex restores a session's saved permissions only
 *     when the resume request carries no permission override. The TUI sends
 *     these `-c default_permissions`/`permissions.*` keys with the request,
 *     which counts as one, so the profile defined here applies. That holds
 *     whether the session began under it or under the old
 *     `-s workspace-write` (codex 0.165.0 source; not run live).
 *
 * The PID variable is kept as `CLAUDE_PID` (and stored as `claude_pid` in
 * meta.json) intentionally — see `buildCodexStartContent` rationale.
 *
 * Throws if the launch-args builder rejects the binary path or agent id.
 */
export function buildCodexResumeContent(input: BuildCodexResumeContentInput): string {
  return prepareCodexResumeContent(input).content;
}

export function prepareCodexResumeContent(input: BuildCodexResumeContentInput): { content: string; args: string[] } {
  if (!isCodexSafeBinaryPath(input.ibBinaryPath)) {
    throw new Error(
      `Unsafe ib binary path for codex resume: ${JSON.stringify(input.ibBinaryPath)} contains quotes, backslashes, or control characters. ` +
        `Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
    );
  }

  const nativeProtection = codexNativeProtection(input.sandboxEnabled, input.gitRoots, "resume");
  const { args } = buildCodexLaunchArgs({
    cli: input.cli,
    contextWindow: input.contextWindow,
    ibBinaryPath: input.ibBinaryPath,
    agentId: input.agentId,
    agentDir: input.agentDir,
    repoLaunchId: input.sharedCheckout?.launchId,
    repoCwd: input.sharedCheckout?.path,
    effort: input.codexEffort,
    extraWritableRoots: input.extraWritableRoots,
    permissionProfileGitRoots: nativeProtection.permissionProfileGitRoots,
    permissionProfilePathGrants: input.sandboxEnabled ? undefined : input.pathGrants,
  });

  const qSessionId = shellQuote(input.codexSessionId);
  if (input.cli === "lmstudio" && !input.codexModel) {
    throw new Error("LM Studio resume requires the model ID saved in agent metadata");
  }
  const modelOverride = input.cli === "lmstudio" ? ` ${shellQuote(`--model=${input.codexModel}`)}`
    : input.sharedCheckout && input.codexModel ? ` -m ${shellQuote(input.codexModel)}` : "";
  const qFlagArgs = args.map(shellQuote).join(" ");
  const qResumeMetaJson = shellQuote(input.absMetaJson);
  const qResumeExitScript = shellQuote(input.absExitScript);
  const qResumeAgentLog = shellQuote(input.absAgentLog);
  const qResumeStderrLog = shellQuote(input.absStderrLog);
  if (input.sandboxEnabled && (!input.sandboxScriptPreamble?.trim() || !input.sandboxExecPrefix?.trim())) {
    throw new Error("Sandbox-enabled codex resume requires the proxy preamble and sandbox-exec prefix");
  }
  const nativeProtectionOverrides = nativeProtection.flags;
  const sandboxPreamble = input.sandboxEnabled ? input.sandboxScriptPreamble! : "";
  const loopbackEnv = !input.sandboxEnabled && input.cli === "lmstudio" ? LM_STUDIO_LOOPBACK_ENV : "";
  const sandboxLaunchPrefix = input.sandboxEnabled ? `${input.sandboxExecPrefix} ` : "";
  const hookTrustBypass = input.sharedCheckout ? "" : " --dangerously-bypass-hook-trust";
  const launchCommand = codexLaunchCommand(input, sandboxLaunchPrefix,
    `resume ${qSessionId}${modelOverride}${nativeProtectionOverrides}${hookTrustBypass} ${qFlagArgs}`);

  const content = `${runtimeNames.AGENT_LAUNCH_HEADER}
# Clear Claude Code nesting detection so agents can start their own claude process
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT
${input.sharedCheckout ? `cd -- ${shellQuote(input.sharedCheckout.path)} || exit 1\n` : ""}

AGENT_LOG=${qResumeAgentLog}
STDERR_LOG=${qResumeStderrLog}
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [resume.sh] $1" >> "$AGENT_LOG"; }${sandboxPreamble}${loopbackEnv}${input.worktreeHooks ?? ""}

log "Resuming codex resume ${input.codexSessionId} (codex agent id=${input.agentId})"
log "PWD=$(pwd) which_codex=$(which codex 2>&1)"

${input.cli === "fugu" ? `# Read the Fugu key only at resume time. It is not persisted in the
# agent's files, logs, or command arguments.
SAKANA_API_KEY="$( ${shellQuote(input.ibBinaryPath)} config get providers.fugu.api_key )"
if [[ -z "$SAKANA_API_KEY" ]]; then
    log "Fugu resume refused: providers.fugu.api_key is not configured"
    exit 1
fi
export SAKANA_API_KEY
` : ""}

# Ignore SIGHUP for the lifetime of this script. When resume is triggered from
# inside another tmux pane (the ib-coordinator, another agent, or a watchdog
# spawned from one), that launcher pane's pty can deliver a SIGHUP to this fresh
# process group as it churns/redraws/closes. The old kill-on-HUP trap turned that
# stray signal into an exit-129 crash-resume loop. SIG_IGN is inherited by the
# codex child, so this protects both halves. setsid (below) is the belt to this
# suspenders — it gives codex its own session so the pty SIGHUP can't reach it
# at all, but the trap stands alone on hosts where setsid is unavailable.
trap '' HUP
log "SIGHUP ignored (resume insulated from launcher pane teardown)"

# Start codex in background and capture PID. Stderr is redirected to a sidecar
# file so we can tail it into agent.log on exit (helps diagnose crashes / 429s).
# Launch under setsid when present so codex leads its own session, fully
# detached from the launcher's controlling terminal.
#
# <&0: explicitly re-inherit the tmux pane pty as stdin; bash bg-jobs without
# job-control silently redirect stdin to /dev/null otherwise, which makes codex
# bail with "stdin is not a terminal". Using <&0 instead of </dev/tty avoids
# the "no controlling terminal" risk after setsid detaches the process group.
: > "$STDERR_LOG"
if command -v setsid >/dev/null 2>&1; then
    SETSID=setsid
else
    SETSID=none
fi
if [[ "$SETSID" == "setsid" ]]; then
    setsid ${launchCommand} <&0 2> "$STDERR_LOG" &
else
    ${launchCommand} <&0 2> "$STDERR_LOG" &
fi
CLAUDE_PID=$!
log "Codex PID: $CLAUDE_PID (setsid=$SETSID)"
trap 'log "script received SIGTERM; sending SIGTERM to Codex PID=$CLAUDE_PID"; kill $CLAUDE_PID 2>/dev/null' TERM
trap 'log "script received SIGINT; sending SIGINT to Codex PID=$CLAUDE_PID"; kill -INT $CLAUDE_PID 2>/dev/null' INT

# Store PID in meta.json — route through "ib write-pid" which uses
# mutateAgentMeta + the meta-lock so the write does not lose a concurrent
# codex SessionStart write of codex_session_id (HIGH 2 from the Phase 4
# review). The absolute ib path is used because codex's PATH may not match
# the spawn shell's.
#
# CRITICAL: write-pid runs with stdin redirected from /dev/null so it NEVER
# touches the tmux pane pty. write-pid is a bun process; codex was backgrounded
# just above and switches the pane pty to RAW mode shortly after spawn. bun
# snapshots the tty settings (still COOKED) when it starts and restores them on
# exit — if write-pid ran on the pane tty that restore would land AFTER codex
# went raw, putting the pty back into COOKED mode, so Enter inserts a newline
# instead of submitting and the agent wedges. </dev/null keeps write-pid off the
# tty entirely; its stdout/stderr go to the agent log so nothing is lost.
META_JSON=${qResumeMetaJson}
${input.sharedCheckout ? "# The launch child registered its PID before exec." : `if [[ -f "$META_JSON" ]]; then
    ${shellQuote(input.ibBinaryPath)} write-pid ${shellQuote(input.agentId)} "$CLAUDE_PID" </dev/null >> "$AGENT_LOG" 2>&1 || log "write-pid failed (exit=$?); meta.json claude_pid not set"
fi`}

# Wait for codex to complete
wait $CLAUDE_PID
EXIT_CODE=$?
SIGNAL=$(kill -l $EXIT_CODE 2>/dev/null || echo "none")
log "Codex exited: code=$EXIT_CODE signal=$SIGNAL"

# Annotate common exit codes so the cause is obvious in agent.log.
case $EXIT_CODE in
    0)   log "exit=0 → clean exit" ;;
    1)   log "exit=1 → generic codex error (check stderr tail below)" ;;
    2)   log "exit=2 → codex usage / argument error" ;;
    127) log "exit=127 → command not found ('codex' missing from PATH?)" ;;
    129) log "exit=129 → SIGHUP (tmux pane closed or controlling terminal lost)" ;;
    130) log "exit=130 → SIGINT (Ctrl-C)" ;;
    137) log "exit=137 → SIGKILL (likely OOM kill or 'kill -9'; check Console.app for 'low memory')" ;;
    139) log "exit=139 → SIGSEGV (codex segfault)" ;;
    143) log "exit=143 → SIGTERM (graceful kill, e.g. ib retire / pause)" ;;
    *)   log "exit=$EXIT_CODE → unrecognized; SIGNAL=$SIGNAL" ;;
esac

# If codex exited non-cleanly and wrote anything to stderr, dump the tail into
# agent.log so the post-mortem doesn't depend on the (now-dying) tmux pane.
if [[ "$EXIT_CODE" -ne 0 && -s "$STDERR_LOG" ]]; then
    log "── codex stderr (last 50 lines) ──"
    tail -n 50 "$STDERR_LOG" >> "$AGENT_LOG"
    log "── end codex stderr ──"
fi

# Run exit check
${qResumeExitScript}
`;
  return { content, args };
}

export type AppendCodexGitignoreResult = GitignoreEntryOutcome;

/**
 * Append `.codex/` to <worktree>/.gitignore if not already present. Now a thin
 * wrapper over the generalized `appendGitignoreEntries` (worktree-gitignore.ts)
 * — the codex path is just the single-entry `[".codex/"]` case. Idempotent; respects
 * an explicit `!.codex/` / `!.codex` negation (MED 3 from the Phase 4 review).
 *
 * Returns:
 *   - "appended"          file was created or `.codex/` was appended.
 *   - "already-present"   `.codex/` or `.codex` already in the file.
 *   - "negation-respected" the file has an explicit `!.codex/` or `!.codex`
 *                          negation; we did not append.
 */
export async function appendCodexGitignoreEntry(worktreePath: string): Promise<AppendCodexGitignoreResult> {
  const results = await appendGitignoreEntries(worktreePath, [".codex/"]);
  return results[".codex/"]!;
}
