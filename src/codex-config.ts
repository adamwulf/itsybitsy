/**
 * Builds the codex CLI launch argument array per SPEC-CODEX-MODEL.md §5.4.
 *
 * Codex has no `permissions.allow/deny` array equivalent and no on-disk
 * config layer that itsybitsy uses: per the Phase 2 spike, the only reliable
 * way to register a PreToolUse hook in a per-agent worktree is via inline
 * `-c hooks.PreToolUse=[...]` CLI overrides. This module emits exactly those
 * `-c` flags for itsybitsy's hook events, each pointing at an `ib hooks codex-<event>
 * <agentId>` dispatcher.
 *
 * Coordinator launches trust their exact generated handlers and verify the
 * resulting hook inventory before starting the interactive CLI.
 */

import { userHome } from "./home";
import { createHash } from "node:crypto";
import { isAbsolute, join } from "path";
import { isValidAgentId, isValidContextWindow, isValidSessionId, shellQuote } from "./validation";
import { getCoordinatorHome } from "./coordinator";
import { orderedEntryMatches, prepareAccessTable } from "./sandbox";
import type { CodexBackedCli } from "./agent-cli";
import { LM_STUDIO_BASE_URL } from "./lmstudio";
import { SYSTEM_AGENT_ID } from "./hooks/shared";
import { runCoordinatorCommand } from "./tmux-poller";
import type { SpawnFn } from "./types";
import { REPO_CODEX_LAUNCH_ID_ENV } from "./runtime-names";
import { probeCodexAppServer } from "./codex-live-usage";

/** Hook events codex fires that itsybitsy registers a handler for. */
export type CodexHookEvent = "PreToolUse" | "SessionStart" | "UserPromptSubmit" | "Stop" | "Interrupt" | "PreModelRequest";

/** Default hook timeout in seconds; matches the Phase 2 spike's verified value. */
export const DEFAULT_CODEX_HOOK_TIMEOUT_SECS = 30;

/** Map each hook event to the ib subcommand that handles it. */
const HOOK_DISPATCHER: Record<CodexHookEvent, string> = {
  PreToolUse: "codex-pre-tool-use",
  SessionStart: "codex-session-start",
  UserPromptSubmit: "codex-user-prompt-submit",
  Stop: "codex-stop",
  Interrupt: "codex-stop",
  PreModelRequest: "codex-pre-model-request",
};

export function codexHookSubcommand(event: CodexHookEvent): string {
  return HOOK_DISPATCHER[event];
}

const COORDINATOR_HOOK_SOURCE = "/<session-flags>/config.toml";
const HOOK_STATE_LABEL: Record<CodexHookEvent, string> = {
  PreToolUse: "pre_tool_use",
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
  Interrupt: "interrupt",
  PreModelRequest: "pre_model_request",
};

function coordinatorHookKey(event: CodexHookEvent): string {
  return `${COORDINATOR_HOOK_SOURCE}:${HOOK_STATE_LABEL[event]}:0:0`;
}

/**
 * Hook events registered on every codex agent spawn, in stable order.
 * The order is documented (PreToolUse first, then state hooks in turn
 * order) so the resulting CLI line is deterministic across runs.
 */
export const CODEX_REGISTERED_EVENTS: readonly CodexHookEvent[] = [
  "PreToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
];

export const SYSTEM_CODEX_REGISTERED_EVENTS: readonly CodexHookEvent[] = [...CODEX_REGISTERED_EVENTS, "Interrupt"];

export interface BuildCodexLaunchArgsInput {
  /** Model selector prefix. Omission uses Codex's default provider settings. */
  cli?: CodexBackedCli;
  /** Model context window override for an LM Studio agent. */
  contextWindow?: number;
  /** Absolute path to the `ib` binary used to dispatch hook calls. */
  ibBinaryPath: string;
  /** Agent ID — must satisfy `isValidAgentId`. Interpolated into the hook command. */
  agentId: string;
  /** Unique startup check for this shared-checkout repo coordinator launch. */
  repoLaunchId?: string;
  /** Working directory used to scope project trust for a repo coordinator. */
  repoCwd?: string;
  /**
   * Absolute path to the agent's directory (the directory that already
   * houses meta.json, agent.log, claude.stderr.log, watchdog.log). Codex's
   * `log_dir` is set to `<agentDir>/codex` so its plaintext TUI log lives
   * alongside the rest of the per-agent diagnostics. archiveAgent moves
   * `<agentDir>` wholesale, so no separate cleanup is needed.
   *
   * Must be quote-safe: the path is interpolated into a TOML string literal
   * which sits inside a shell single-quoted argument. `'`, `"`, `\`, and
   * control characters are rejected at build time.
   */
  agentDir: string;
  /** Optional override for the per-hook timeout in seconds. */
  timeoutSecs?: number;
  /**
   * Already-mapped codex reasoning-effort value — one of `low`/`medium`/`high`
   * (codex has no `xhigh`/`max`). The itsybitsy 5-level scale is mapped down by
   * `mapEffortForCodex` (agent-cli.ts) BEFORE it reaches here, so this file
   * stays a thin `-c` pusher. When set, pushed as `-c model_reasoning_effort="…"`.
   * Absent → no override (codex uses its own default). Re-validated defensively
   * against the codex subset before interpolation into the TOML string literal.
   */
  effort?: string;
  /**
   * Extra directories passed as `--add-dir` writable roots. Used for git
   * worktrees: the working tree lives under the agent dir, but git metadata
   * writes go through the resolved common git dir.
   */
  extraWritableRoots?: string[];
  /**
   * Present only when itsybitsy's kernel sandbox is off: select the
   * `CODEX_PERMISSION_PROFILE` native profile, which grants these Git
   * directories (see `renderCodexPermissionProfileOverrides`). Absent, the
   * launch runs under our Seatbelt with `-s danger-full-access`.
   */
  permissionProfileGitRoots?: CodexGitRoots;
  /** Resolved path grants, forwarded only into the disabled-mode native profile. */
  permissionProfilePathGrants?: Record<string, "read" | "write" | "deny">;
}

/**
 * The Git directories a linked worktree writes for `git add` / `git commit`.
 * Both are canonical absolute paths from `git rev-parse`, never derived from
 * the agent id: the admin dir's name is Git's choice (e.g. `worktrees/repo4`).
 */
export interface CodexGitRoots {
  /** `git rev-parse --git-dir`: the per-worktree index, HEAD, logs/HEAD, COMMIT_EDITMSG. */
  gitDir: string;
  /** `git rev-parse --git-common-dir`: the shared objects, refs and ref logs. */
  commonDir: string;
}

/**
 * Name of the native Codex permission profile used when itsybitsy's kernel
 * sandbox is off. Defined entirely by inline `-c` flags on each launch; no
 * Codex config file is written.
 */
export const CODEX_PERMISSION_PROFILE = "itsybitsy_agent";

/** Coordinator launches need a stable CLI that resolves model-supplied shell
 * names to known shells and supports the current native permission profiles. */
export function assertSupportedCoordinatorCodexVersion(stdout: string): void {
  const version = /^codex-cli (\d+)\.(\d+)\.(\d+)$/.exec(stdout.trim());
  if (!version || (Number(version[1]) === 0 && Number(version[2]) < 165)) {
    throw new Error("Coordinators require stable Codex CLI 0.165.0 or newer");
  }
}

export async function preflightCoordinatorCodexVersion(executable: string, spawn: SpawnFn): Promise<void> {
  const result = await runCoordinatorCommand([executable, "--version"], 5_000, spawn, "Codex version check timed out");
  if (result.code !== 0) throw new Error(`Could not read the Codex CLI version: ${result.error.trim() || `exit ${result.code}`}`);
  assertSupportedCoordinatorCodexVersion(result.text);
}

/** The dashboard and an existing tmux server can have different environments.
 * Keep the Codex configuration and credential store on the home we inspected. */
export function coordinatorCodexEnvironment(cli?: CodexBackedCli): Record<string, string | undefined> {
  return {
    HOME: userHome(),
    CODEX_HOME: process.env.CODEX_HOME || undefined,
    ...(cli === "codex" ? { OPENAI_BASE_URL: undefined } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Codex returned an unreadable configuration or hook inventory");
  }
  return value as Record<string, unknown>;
}

/** Verify the same inline declarations and cwd that will be used by the TUI.
 * This starts no thread. The TUI loads its own configuration after this check,
 * so runtime trust still relies on the exact hashes and Codex's normal checks. */
export async function preflightCoordinatorCodexConfig(
  executable: string, cwd: string, args: readonly string[], spawn: SpawnFn,
  events: readonly CodexHookEvent[] = CODEX_REGISTERED_EVENTS,
): Promise<void> {
  const overrides = new Map<string, string>();
  const argv: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-c") continue;
    const flag = args[++index]!;
    argv.push("-c", flag);
    const equals = flag.indexOf("=");
    overrides.set(flag.slice(0, equals), flag.slice(equals + 1));
  }
  const provider = JSON.parse(overrides.get("model_provider") ?? '"openai"') as string;
  const expectedHooks = new Map(events.map((event) => {
    const { value: [{ hooks: [hook] }] } = Bun.TOML.parse(`value=${overrides.get(`hooks.${event}`)}`) as {
      value: [{ hooks: [{ command: string; timeout: number }] }];
    };
    return [coordinatorHookKey(event), { event, ...hook }] as const;
  }));
  const env: Record<string, string | undefined> = { ...process.env, CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1" };
  for (const [name, value] of Object.entries(coordinatorCodexEnvironment(provider === "openai" ? "codex" : undefined))) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const error = await probeCodexAppServer({
    command: [executable, ...argv, "app-server", "--listen", "stdio://"],
    cwd,
    env,
    spawn,
    timeoutMs: 15_000,
    omitStderr: true,
    experimentalApi: true,
    requests: [
      {
        method: "configRequirements/read",
        read(result) {
          const { requirements } = asRecord(result);
          if (requirements === null) return;
          const managed = asRecord(requirements);
          if (managed.allowManagedHooksOnly === true || managed.hooks != null) {
            throw new Error("managed hook requirements prevent running only the generated coordinator hooks");
          }
          if (managed.featureRequirements != null && asRecord(managed.featureRequirements).plugins === true) {
            throw new Error("managed configuration requires Codex plugins, which can supply hidden hooks");
          }
          if (managed.modelProvider != null && managed.modelProvider !== provider) {
            throw new Error(`managed configuration requires a different model provider than ${provider}`);
          }
        },
      },
      {
        method: "config/read",
        params: { cwd },
        read(result) {
          const config = asRecord(asRecord(result).config);
          if (asRecord(config.features).plugins !== false) {
            throw new Error("could not disable Codex plugin discovery for the coordinator");
          }
          if (!Array.isArray(config.notify) || config.notify.length !== 0) {
            throw new Error("could not disable the inherited Codex notify command for the coordinator");
          }
          if (config.check_for_update_on_startup !== false) {
            throw new Error("could not disable the interactive Codex update prompt for the coordinator");
          }
          if ((config.model_provider ?? "openai") !== provider) {
            throw new Error(`effective Codex configuration does not select the ${provider} model provider`);
          }
          if (provider === "openai" && (config.openai_base_url !== "" || config.chatgpt_base_url !== CHATGPT_BASE_URL)) {
            throw new Error("effective Codex configuration overrides the official OpenAI endpoint");
          }
          if (provider === LM_STUDIO_PROVIDER) {
            const definition = asRecord(asRecord(config.model_providers)[provider]);
            if (definition.base_url !== LM_STUDIO_BASE_URL || definition.wire_api !== "responses" ||
                definition.requires_openai_auth !== false || definition.auth != null || definition.env_key != null ||
                definition.experimental_bearer_token != null || definition.http_headers != null || definition.env_http_headers != null) {
              throw new Error("effective Codex configuration overrides the LM Studio endpoint or authentication");
            }
          }
        },
      },
      {
        method: "hooks/list",
        params: { cwds: [cwd] },
        read(result) {
          const { data } = asRecord(result);
          if (!Array.isArray(data) || data.length !== 1) throw new Error("Codex returned no hook inventory for the coordinator directory");
          const entry = asRecord(data[0]);
          if (entry.cwd !== cwd || !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) ||
              entry.errors.length || !Array.isArray(entry.warnings) || entry.warnings.length) {
            throw new Error("could not load the coordinator hook inventory cleanly; check the Codex hook configuration");
          }
          for (const row of entry.hooks) {
            const hook = asRecord(row);
            const expected = typeof hook.key === "string" ? expectedHooks.get(hook.key) : undefined;
            if (!expected) {
              // Managed handlers are always enabled. Codex's startup review also
              // includes disabled hooks whose declaration has no current approval.
              const path = typeof hook.sourcePath === "string" ? ` in ${JSON.stringify(hook.sourcePath.slice(0, 512))}` : "";
              if (hook.enabled !== false || hook.isManaged !== false) {
                throw new Error(`unexpected enabled Codex hook${path}; remove it, review and disable it, or choose a different coordinator CLI`);
              }
              if (hook.trustStatus !== "trusted") {
                throw new Error(`unreviewed disabled Codex hook${path} would open the startup review; remove it or choose a different coordinator CLI`);
              }
              continue;
            }
            const eventName = expected.event[0]!.toLowerCase() + expected.event.slice(1);
            const matcher = expected.event === "PreToolUse" || expected.event === "SessionStart" ? ".*" : null;
            if (hook.eventName !== eventName || hook.source !== "sessionFlags" || hook.sourcePath !== COORDINATOR_HOOK_SOURCE ||
                hook.enabled !== true || hook.isManaged !== false || hook.trustStatus !== "trusted" ||
                hook.handlerType !== "command" || hook.command !== expected.command ||
                hook.async !== (expected.event === "PreModelRequest") ||
                hook.matcher !== matcher || hook.timeoutSec !== expected.timeout ||
                hook.currentHash !== coordinatorHookHash(expected.event, expected.command, expected.timeout)) {
              throw new Error(`generated Codex ${expected.event} hook is disabled, untrusted, or does not match its coordinator declaration`);
            }
            expectedHooks.delete(hook.key as string);
          }
          if (expectedHooks.size) {
            throw new Error(`Codex did not register the generated ${[...expectedHooks.values()].map(({ event }) => event).join(", ")} coordinator hooks`);
          }
        },
      },
    ],
  });
  if (error) throw new Error(`Cannot safely launch the Codex coordinator: ${error}`);
}

export interface CodexLaunchArgs {
  /** Final flat argv suffix (already includes the `-c flag` pairs). */
  args: string[];
}

/**
 * The codex `model_reasoning_effort` value set. Codex has no `xhigh`/`max` — the
 * itsybitsy 5-level scale is collapsed to this subset by `mapEffortForCodex`
 * (agent-cli.ts). Used as a defensive allowlist before interpolating the value
 * into the `-c model_reasoning_effort="…"` TOML string literal.
 */
const CODEX_EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high"]);

/**
 * Inline configuration for Sakana's OpenAI-compatible Responses API. The API
 * key is deliberately excluded: the start/resume wrapper exports it from the
 * owner-only itsybitsy settings file immediately before launching Codex.
 */
export const FUGU_CODEX_CONFIG_OVERRIDES: readonly string[] = [
  'model_provider="sakana"',
  'model_providers.sakana.name="Sakana API"',
  'model_providers.sakana.base_url="https://api.sakana.ai/v1"',
  'model_providers.sakana.env_key="SAKANA_API_KEY"',
  'model_providers.sakana.wire_api="responses"',
  "model_providers.sakana.stream_idle_timeout_ms=7200000",
  "model_providers.sakana.stream_max_retries=5",
  "model_providers.sakana.request_max_retries=4",
  // Disable Codex's built-in non-function tools for the Sakana/Fugu provider.
  // Sakana's OpenAI-compatible Responses API ONLY accepts tool types `function`
  // and `custom`; any other type aborts the WHOLE request before the model runs:
  //   {"error":{"message":"Invalid value: 'image_generation'. Supported values
  //    are: 'function' and 'custom'.","type":"invalid_request_error",
  //    "param":"tools","code":null}}
  // By default (codex-cli 0.141.0) Codex emits two such API-typed tools in the
  // Responses `tools` array: `image_generation` (gated by features.image_generation)
  // and `web_search` (gated by the top-level `web_search` enum). Both are turned
  // off here. The third API-typed tool, the `namespace` multi-agent group
  // (`multi_agent_v1`), is already suppressed by `features.multi_agent=false`,
  // which buildCodexLaunchArgs() pushes for every codex agent — so it needs no
  // entry here. Codex's `view_image` tool is emitted as a plain `function` (it
  // just reads a local image file), so Sakana accepts it and it is left enabled.
  //
  // Keys verified against codex-cli 0.141.0:
  //   - `codex --help` documents `--disable <FEATURE>` ≡ `-c features.<name>=false`.
  //   - `codex features list` lists `image_generation` (stable, default-on).
  //   - `web_search` is a string enum: codex rejected `web_search=false` with
  //     "expected string only" and `web_search="off"` with
  //     "unknown variant `off`, expected one of `disabled`, `cached`, `live`".
  //   - All three keys load cleanly under `codex --strict-config ... doctor`.
  //   - Empirically captured Responses payload: removing these drops the
  //     `image_generation` and `web_search` entries, leaving an all-`function`
  //     tools array that Sakana accepts.
  "features.image_generation=false",
  'web_search="disabled"',
];

// Codex reserves the built-in `lmstudio` provider name. A dedicated provider
// sets the exact URL on launch and resume without `--oss` model downloads.
const LM_STUDIO_PROVIDER = "itsybitsy_lmstudio";
const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/";
const LM_STUDIO_CODEX_CONFIG_OVERRIDES = [
  `model_provider="${LM_STUDIO_PROVIDER}"`,
  `model_providers.${LM_STUDIO_PROVIDER}={name="LM Studio",base_url="${LM_STUDIO_BASE_URL}",wire_api="responses",requires_openai_auth=false}`,
  'web_search="disabled"',
  "features.image_generation=false",
];

/**
 * Reject ib-binary paths that would break the TOML-in-shell quoting in the
 * inline `-c` payload. The path lives inside a TOML double-quoted string,
 * which itself sits inside a shell single-quoted argument. A `'` would close
 * the shell argument; a `"` or `\` would corrupt the TOML; control characters
 * are rejected as defense-in-depth.
 *
 * itsybitsy's default install paths are safe; this guards user-customized
 * installs in paths with apostrophes or quotes.
 */
export function isCodexSafeBinaryPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.includes("'") || path.includes('"') || path.includes("\\")) return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Throw if the codex permission profile cannot name one of the paths. */
export function assertCodexProfilePaths(pathGrants: Record<string, unknown>): void {
  for (const target of Object.keys(pathGrants)) {
    if (!target.startsWith("/") || !isCodexSafeBinaryPath(target)) {
      throw new Error(
        `Unsafe path for the codex permission profile: ${JSON.stringify(target)} must be absolute and contain no quotes, backslashes, or control characters.`,
      );
    }
  }
}

/**
 * Render a single inline `-c hooks.<event>=[...]` flag payload (without the
 * leading `-c` token). Splitting this out lets the tests parse-and-inspect
 * the TOML body for each event independently.
 *
 * SessionStart returns the agent's role text as `additionalContext`. Codex
 * cuts additionalContext above 2,500 estimated tokens (~10 KB) down to a
 * preview plus a file path; `additionalContextLimit=0` turns that off so the
 * whole role text reaches the model.
 */
export function renderCodexHookFlagPayload(
  event: CodexHookEvent,
  ibBinaryPath: string,
  agentId: string,
  timeoutSecs: number,
  repoLaunchId?: string,
): string {
  const cmd = codexHookCommand(event, ibBinaryPath, agentId, repoLaunchId);
  if (event === "Interrupt") {
    return `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(cmd)},timeout=${Math.min(timeoutSecs, 3)}}]}]`;
  }
  if (event === "PreModelRequest") {
    return `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(cmd)},timeout=${timeoutSecs},async=true}]}]`;
  }
  const contextLimit = event === "SessionStart" ? ",additionalContextLimit=0" : "";
  return `hooks.${event}=[{matcher=".*",hooks=[{type="command",command=${JSON.stringify(cmd)},timeout=${timeoutSecs}${contextLimit}}]}]`;
}

function codexHookCommand(
  event: CodexHookEvent, ibBinaryPath: string, agentId: string, repoLaunchId?: string,
): string {
  const system = agentId === SYSTEM_AGENT_ID;
  const protect = system || repoLaunchId !== undefined;
  const launchEnv = repoLaunchId === undefined ? "" : `${REPO_CODEX_LAUNCH_ID_ENV}=${shellQuote(repoLaunchId)} `;
  const dispatch = `${launchEnv}${protect ? shellQuote(ibBinaryPath) : ibBinaryPath} hooks ${HOOK_DISPATCHER[event]} ${agentId}`;
  // Codex treats exit 2 as a block for PreToolUse. Keep the guard in the
  // command interpreted by Codex so it still runs if ib cannot be started.
  return protect && (event === "PreToolUse" || event === "UserPromptSubmit")
    ? `${dispatch} || exit 2`
    : dispatch;
}

/** Codex rust-v0.165.0 hashes the sorted JSON form of the normalized matcher
 * group with one handler. Only PreToolUse and SessionStart use our matcher. */
function coordinatorHookHash(event: CodexHookEvent, command: string, timeout: number): string {
  const handler = {
    ...(event === "SessionStart" ? { additionalContextLimit: 0 } : {}),
    async: event === "PreModelRequest",
    command,
    timeout,
    type: "command",
  };
  const identity = {
    event_name: HOOK_STATE_LABEL[event],
    hooks: [handler],
    ...(event === "PreToolUse" || event === "SessionStart" ? { matcher: ".*" } : {}),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

/**
 * Render the `-c` payloads (without the leading `-c` tokens) that define and
 * select `CODEX_PERMISSION_PROFILE` for a launch outside itsybitsy's kernel
 * sandbox. Verified against codex 0.165.0 source:
 *   - `:workspace` writes the cwd, each `--add-dir` root and the temp dirs, but
 *     keeps `.git` under each root read-only, as well as the resolved `gitdir:`
 *     target of the worktree's `.git` file. That gitdir holds index.lock,
 *     logs/HEAD and COMMIT_EDITMSG, so `git commit` fails without this profile.
 *     An entry for that exact path removes the protection.
 *   - The profile lists the common dir's objects/refs/logs too, so it names
 *     every Git directory that add/commit write. `--add-dir <commonDir>`
 *     already grants them.
 *   - `:workspace` has no network. The legacy `sandbox_workspace_write.*` keys
 *     are ignored once a profile is selected, so network is enabled here.
 *   - `-s` would switch Codex back to the legacy settings, and Codex refuses
 *     `-s` together with `default_permissions`, so the launch omits `-s`.
 *   - Codex splits a `-c` key on every `.`, so paths (which contain `.git`,
 *     `.itsybitsy`, ...) go in ONE inline-table value, never in the key.
 */
export function renderCodexPermissionProfileOverrides(
  git: CodexGitRoots,
  pathGrants: Record<string, "read" | "write" | "deny"> = {},
): string[] {
  const writeTargets = [
    git.gitDir,
    join(git.commonDir, "objects"),
    join(git.commonDir, "refs"),
    join(git.commonDir, "logs"),
  ];
  for (const target of writeTargets) {
    // Each target becomes a TOML string key inside a shell single-quoted
    // argument, so it gets the same quote-safety check as every other path.
    if (!target.startsWith("/") || !isCodexSafeBinaryPath(target)) {
      throw new Error(
        `Unsafe Git directory for the codex permission profile: ${JSON.stringify(target)} must be absolute and contain no quotes, backslashes, or control characters.`,
      );
    }
  }
  assertCodexProfilePaths(pathGrants);
  for (const [target, access] of Object.entries(pathGrants)) {
    if (access !== "read" && access !== "write" && access !== "deny") {
      throw new Error(`Invalid codex path permission for ${JSON.stringify(target)}: ${JSON.stringify(access)}`);
    }
  }
  const denies = prepareAccessTable({
    allowRead: [],
    allowWrite: [],
    deny: Object.keys(pathGrants).filter((target) => pathGrants[target] === "deny"),
    runtimeRoots: [],
    runtimeDenyRoots: [],
  }).deny;
  // Keep Git's stable order and deduplicate exact keys. A runtime write wins
  // an equal-path read, but must never reopen a configured denied ancestor.
  // Narrower authored reads remain intact; --add-dir/:workspace roots and
  // their protected children remain Codex's responsibility.
  const grants = new Map<string, "read" | "write" | "deny">();
  for (const target of writeTargets) {
    if (!denies.some((entry) => orderedEntryMatches(entry, target))) grants.set(target, "write");
  }
  for (const target of Object.keys(pathGrants).sort()) {
    const access = pathGrants[target]!;
    if (access === "read" && grants.get(target) === "write") continue;
    grants.set(target, access);
  }
  const filesystem = [...grants].map(([target, access]) => `"${target}"="${access}"`).join(",");
  return [
    `default_permissions="${CODEX_PERMISSION_PROFILE}"`,
    `permissions.${CODEX_PERMISSION_PROFILE}.extends=":workspace"`,
    `permissions.${CODEX_PERMISSION_PROFILE}.network.enabled=true`,
    `permissions.${CODEX_PERMISSION_PROFILE}.filesystem={${filesystem}}`,
  ];
}

/**
 * Build the `-c` flag array that codex consumes to register itsybitsy's
 * PreToolUse + SessionStart + Stop hooks for a given agent.
 *
 * Per SPEC §5.4:
 *   - One `-c 'hooks.<Event>=[{...}]'` flag per registered event.
 *   - `command` interpolates the absolute path to `ib` with the agent ID.
 *   - `<abs ib>` MUST be path-safe (no apostrophes/quotes/backslashes/control chars).
 *   - `<agentId>` MUST satisfy `isValidAgentId` (no shell-metachar risk).
 *
 * Throws a descriptive error rather than returning a malformed flag list when
 * any precondition fails — callers handle the spawn rejection.
 */
export function buildCodexLaunchArgs(input: BuildCodexLaunchArgsInput): CodexLaunchArgs {
  const { ibBinaryPath, agentId, agentDir } = input;
  const system = agentId === SYSTEM_AGENT_ID;
  const repoLaunchId = input.repoLaunchId;
  const coordinator = system || repoLaunchId !== undefined;
  const timeoutSecs = input.timeoutSecs ?? DEFAULT_CODEX_HOOK_TIMEOUT_SECS;

  if (!isCodexSafeBinaryPath(ibBinaryPath)) {
    throw new Error(
      `Unsafe ib binary path for codex launch: ${JSON.stringify(ibBinaryPath)} contains quotes, backslashes, or control characters. ` +
        `Reinstall ib to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
    );
  }
  if (!system && !isValidAgentId(agentId)) {
    throw new Error(`Invalid agent id for codex launch: ${JSON.stringify(agentId)}`);
  }
  if (repoLaunchId !== undefined && (system || !isValidSessionId(repoLaunchId))) {
    throw new Error("Invalid repo coordinator Codex launch ID");
  }
  // agentDir is interpolated into the inline `-c log_dir="…"` TOML string
  // which itself sits inside a shell single-quoted argument. Reuse the
  // ib-binary-path safety predicate — the character set we forbid (apostrophe,
  // double-quote, backslash, control chars) is the same for both contexts.
  if (!isCodexSafeBinaryPath(agentDir)) {
    throw new Error(
      `Unsafe agent directory path for codex launch: ${JSON.stringify(agentDir)} contains quotes, backslashes, or control characters. ` +
        `Move the agent directory to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
    );
  }
  if (!Number.isFinite(timeoutSecs) || timeoutSecs <= 0 || !Number.isInteger(timeoutSecs)) {
    throw new Error(`Invalid codex hook timeout: ${timeoutSecs}`);
  }

  const args: string[] = [];
  if (input.cli === "fugu") {
    for (const override of FUGU_CODEX_CONFIG_OVERRIDES) args.push("-c", override);
  } else if (input.cli === "lmstudio") {
    for (const override of LM_STUDIO_CODEX_CONFIG_OVERRIDES) args.push("-c", override);
    if (input.contextWindow !== undefined) {
      if (!isValidContextWindow(input.contextWindow)) {
        throw new Error("LM Studio contextWindow must be a positive whole number of tokens");
      }
      args.push("-c", `model_context_window=${input.contextWindow}`);
    }
  } else if (coordinator && input.cli === "codex") {
    // Codex uses its official auth-dependent inference endpoint when
    // openai_base_url is empty. Preserve API key and ChatGPT login support.
    args.push("-c", 'model_provider="openai"', "-c", 'openai_base_url=""', "-c", `chatgpt_base_url="${CHATGPT_BASE_URL}"`);
  }
  // Always grant the codex agent write access to the entire coordinator home
  // (`~/.itsybitsy/`). Outside our kernel sandbox Codex's own sandbox only
  // permits writes inside the worktree and explicit `--add-dir` roots — without
  // this, `ib send <other-agent> ...` (per-agent outbox under `agents/`),
  // `ib send @<team>` (team channels under `teams/`), and team membership writes
  // (`teams.json`) would all fail with EPERM. One root covers every piece of
  // centralized state and any future additions. The trust boundary is identical
  // to giving the agent the `ib` binary at all.
  const coordinatorHome = getCoordinatorHome();
  if (!isCodexSafeBinaryPath(coordinatorHome)) {
    throw new Error(
      `Unsafe coordinator home for codex launch: ${JSON.stringify(coordinatorHome)} contains quotes, backslashes, or control characters. ` +
        `Reinstall ib so the coordinator home lives at a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
    );
  }
  if (!system) args.push("--add-dir", coordinatorHome);
  // macOS only: grant write access to ~/Library/Caches. macOS toolchains
  // (SwiftPM, xcodebuild's manifest loader, Homebrew helpers, Xcode itself)
  // write diagnostics, package manifests, and intermediate artifacts here
  // BEFORE any `-derivedDataPath` redirection takes effect. Without this,
  // even a simple `xcodebuild build` aborts during package resolution with
  // EPERM on ~/Library/Caches/org.swift.swiftpm. The directory is shared
  // user state (every macOS app writes to it), so the trust boundary is no
  // narrower than giving the agent the `ib` binary at all. On Linux this
  // path does not exist and pushing it would just be noise (or worse, get
  // silently created by some unrelated tool later), so guard on darwin.
  //
  // The `userHome()` seam resolves an empty-string $HOME (env -i, systemd unit,
  // some sandboxes) to homedir() rather than producing the RELATIVE path
  // `Library/Caches` — which codex would either reject or resolve relative to
  // its cwd (the worktree), silently widening the worktree allowlist without
  // granting the intended cache directory.
  if (!system && process.platform === "darwin") {
    const libraryCaches = join(userHome(), "Library", "Caches");
    if (!isCodexSafeBinaryPath(libraryCaches)) {
      throw new Error(
        `Unsafe Library/Caches path for codex launch: ${JSON.stringify(libraryCaches)} contains quotes, backslashes, or control characters. ` +
          `Move $HOME to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
      );
    }
    args.push("--add-dir", libraryCaches);
  }
  for (const root of input.extraWritableRoots ?? []) {
    if (!isCodexSafeBinaryPath(root)) {
      throw new Error(
        `Unsafe extra writable root for codex launch: ${JSON.stringify(root)} contains quotes, backslashes, or control characters. ` +
          `Move the directory to a path made of printable ASCII with no apostrophes, quotes, or backslashes.`,
      );
    }
    args.push("--add-dir", root);
  }
  const events = system ? SYSTEM_CODEX_REGISTERED_EVENTS : CODEX_REGISTERED_EVENTS;
  for (const event of events) {
    args.push("-c", renderCodexHookFlagPayload(event, ibBinaryPath, agentId, timeoutSecs, repoLaunchId));
  }
  // Disable codex's native multi-agent collaboration tools (spawn_agent,
  // send_input, resume_agent, wait_agent, close_agent). All sub-agent spawning
  // MUST go through `ib new-agent` so the harness owns the lifecycle
  // (meta.json, watchdog, path-isolation, tracked tmux session). The claude
  // side enforces this via the intercept-task hook; this is the codex
  // equivalent — codex's native tools cannot fire if the feature is off.
  args.push("-c", "features.multi_agent=false");
  if (coordinator) {
    const cwd = system ? getCoordinatorHome() : input.repoCwd;
    if (!cwd || !isAbsolute(cwd) || !isCodexSafeBinaryPath(cwd)) {
      throw new Error("Codex coordinator requires an absolute, quote-safe working directory");
    }
    const states = events.map((event) => {
      const timeout = event === "Interrupt" ? Math.min(timeoutSecs, 3) : timeoutSecs;
      const hash = coordinatorHookHash(event, codexHookCommand(event, ibBinaryPath, agentId, repoLaunchId), timeout);
      return `${JSON.stringify(coordinatorHookKey(event))}={enabled=true,trusted_hash="${hash}"}`;
    });
    args.push(
      "-c", `hooks.state={${states.join(",")}}`,
      "-c", `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
      "-c", "features.hooks=true",
      "-c", "features.plugins=false",
      "-c", "notify=[]",
      "-c", "check_for_update_on_startup=false",
      // A shared daemon can keep an already-running thread's old config on resume.
      "--no-daemon",
    );
  }
  if (system) {
    args.push("-c", 'web_search="disabled"', "-c", "features.image_generation=false", "-c", "allow_login_shell=false");
  }
  if (repoLaunchId !== undefined) {
    args.push("-c", "allow_login_shell=false");
    if (input.cli !== "lmstudio" && input.cli !== "fugu") {
      args.push("-c", 'web_search="disabled"', "-c", "features.image_generation=false");
    }
  }
  // Allow outbound network access. Claude agents already have unrestricted
  // network; matching that for codex unblocks SwiftPM / package-manager
  // fetches (e.g. xcodebuild resolving GitHub-hosted deps). Outside our kernel
  // sandbox the permission profile carries both the network grant and the Git
  // write grants. Under our Seatbelt (`-s danger-full-access`) the legacy key
  // stays as it always was.
  if (input.permissionProfileGitRoots) {
    for (const override of renderCodexPermissionProfileOverrides(input.permissionProfileGitRoots, input.permissionProfilePathGrants)) {
      args.push("-c", override);
    }
  } else {
    args.push("-c", "sandbox_workspace_write.network_access=true");
  }
  // Reasoning effort: push `-c model_reasoning_effort="<level>"` following the
  // same TOML-string-literal convention as log_dir. The
  // value is the already-mapped codex subset (low/medium/high) from
  // mapEffortForCodex. Re-validate defensively here — this file is paranoid
  // about anything it interpolates into a TOML-in-shell string, and the codex
  // subset is narrower than the itsybitsy 5-level set, so an unmapped value
  // slipping through would be a bug we want to catch, not quote away.
  if (input.effort) {
    if (!CODEX_EFFORT_LEVELS.has(input.effort)) {
      throw new Error(
        `Invalid codex reasoning effort ${JSON.stringify(input.effort)}: expected one of ${[...CODEX_EFFORT_LEVELS].join(", ")}. ` +
          `The itsybitsy effort level must be mapped via mapEffortForCodex() before reaching buildCodexLaunchArgs.`,
      );
    }
    args.push("-c", `model_reasoning_effort="${input.effort}"`);
  }
  // Redirect codex's log dir into <agentDir>/codex so the plaintext TUI log
  // (codex-tui.log, opt-in only when log_dir is set explicitly) lives next
  // to the other per-agent diagnostics. archiveAgent() moves <agentDir>
  // wholesale, so the codex/ subdir gets cleaned up with the agent. Codex
  // creates the directory on first write — we don't pre-create it.
  args.push("-c", `log_dir="${agentDir}/codex"`);
  // Suppress codex's onboarding tooltips on the TUI welcome screen — they
  // clutter the pane the watchdog scrapes for state.
  args.push("-c", "tui.show_tooltips=false");
  // LM Studio has no ChatGPT limits. The directory also anchors the footer
  // before the first turn reports any context usage.
  const statusLine = ["model-with-reasoning"];
  if (system || input.cli === "lmstudio") statusLine.push("current-dir");
  statusLine.push("context-remaining");
  if (input.cli !== "lmstudio") statusLine.push("five-hour-limit", "weekly-limit");
  args.push("-c", `tui.status_line=${JSON.stringify(statusLine)}`);
  // Keep codex on the terminal's normal screen instead of the alternate
  // screen. Since codex 0.158.0 the TUI defaults to the alternate screen, and
  // tmux keeps NO scrollback for an alternate-screen pane (measured:
  // `#{alternate_on}`=1, `#{history_size}`=0, versus 0 / 984 for a pane
  // started on an older codex). itsybitsy reads agent history with
  // `tmux capture-pane -J -S -` (scrollback + reflow), so without this flag
  // the dashboard only sees the visible screen. `--no-alt-screen` is a
  // valueless flag ("Disable alternate screen mode") accepted by both
  // `codex` and `codex resume`; verified on 0.158.0 that history grows and
  // capture-pane returns the full transcript. It is a bare flag rather than a
  // `-c` pair on purpose: the config-key spelling is not documented.
  args.push("--no-alt-screen");
  return { args };
}
