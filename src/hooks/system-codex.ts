import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { acknowledgeSystemCodexStartup, getCoordinatorHome, buildSystemCoordinatorSettings, getVerifiedSystemCodexLaunch, isSystemCodexSession, observeSystemCodexPrompt, recordSystemCodexSession, systemCodexStartupPrompt, type SystemCodexLaunch } from "../coordinator";
import { userHome } from "../home";
import { isValidSessionId } from "../validation";
import { writeSystemTurnState } from "../system-coordinator-state";
import { isSystemCodexLaunchCaller } from "../peers/remote-start-caller";
import { checkIbCommandAccess, checkPathAccess, checkSystemFileOperand, checkSystemTelegramFilePath, literalIbWords, systemProtectedWritePaths, toolMatchesPattern, type HookDecision, type PathCheckContext } from "./agent-path";
import type { CodexDispatcherEvent } from "./codex-dispatcher";
import { buildSystemHookPolicy } from "./paths-table";
import { buildSystemSessionStartContext } from "./session-start";
import { buildCodexAllowOutput, buildCodexDenyOutput, coordinatorShellDenial, SYSTEM_AGENT_ID } from "./shared";
import { isBusyWaitBashCommand } from "./wait-hint";

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function isSystemCwd(value: unknown, home: string): value is string {
  try {
    return typeof value === "string" && isAbsolute(value) && realpathSync(value) === realpathSync(home);
  } catch {
    return false;
  }
}

const CHECK_IN = "In Codex, ask workers to report back with ib send, then end your turn with WAITING. The watchdog sends waiting reminders for agents you started. If you need a later check on other agents, ask the user to prompt you again. ScheduleWakeup and the Cron tools are Claude tools. Do not sleep or poll.";

async function systemContext(source: unknown, home: string): Promise<string> {
  return await buildSystemSessionStartContext(source, home) + "\n\n" + CHECK_IN;
}

async function loadSystemPolicy(home: string): Promise<PathCheckContext> {
  const { permissions } = await buildSystemCoordinatorSettings();
  const { access, toolsIgnoringPaths } = await buildSystemHookPolicy(userHome());
  return {
    agentId: SYSTEM_AGENT_ID,
    agentDir: home,
    worktreePath: home,
    agentsDir: join(home, "agents"),
    rootRepo: home,
    allowList: permissions.allow,
    denyList: permissions.deny,
    toolsIgnoringPaths,
    access,
    protectedWritePaths: systemProtectedWritePaths(home),
  };
}

const SYSTEM_SHELL_TOOLS = new Set(["Bash", "exec_command", "shell_command"]);

// The layered Bash permissions authorize ordinary commands. These exceptions
// protect the operator's registry, access settings, local usage data and
// dashboard, plus commands that can act as another agent.
const SYSTEM_CODEX_OPERATOR_COMMANDS = new Set([
  "add", "clone", "remove", "peer", "tgallow", "tgdeny",
  "init-types", "init-agent-types", "usage", "watch", "ask", "acknowledge",
]);
const SYSTEM_CODEX_INTERNAL_COMMANDS = new Set([
  "hooks", "hook-check-path", "hook-status", "hook-permission-denied", "hook-mark-running",
  "watchdog", "write-pid", "write-proxy-pid", "respawn-self", "generate-summary", "parse-state",
  "sandbox", "sandbox-collector", "sandbox-log-stream", "sandbox-proxy", "sandbox-proxy-launch", "sandbox-proxy-stop",
]);

function systemCodexProtectedOperationDenial(verb: string): string | null {
  if (SYSTEM_CODEX_OPERATOR_COMMANDS.has(verb)) return `Only the user can run ib ${verb} from the system coordinator.`;
  if (SYSTEM_CODEX_INTERNAL_COMMANDS.has(verb)) return `ib ${verb} is an internal operation.`;
  return null;
}

/** Apply literal Bash denies to both shell words and the CLI's expanded argv. */
function deniesSystemCodexIb(words: readonly (string | undefined)[], denyList: readonly string[]): boolean {
  return denyList.some(pattern => {
    if (pattern === "Bash") return true;
    const prefix = /^Bash\(([^:]+):\*\)$/.exec(pattern);
    const command = prefix?.[1] ?? /^Bash\((.+)\)$/.exec(pattern)?.[1];
    if (!command) return false;
    const denied = literalIbWords(command);
    if (denied[0] !== "ib" || (!prefix && denied.length !== words.length)) return false;
    return denied.every((word, index) => word !== undefined && word === words[index]);
  });
}

export async function assertSystemCodexCommand(verb: string, args: readonly string[]): Promise<void> {
  const protectedOperation = systemCodexProtectedOperationDenial(verb);
  if (protectedOperation) throw new Error(protectedOperation);
  const { permissions } = await buildSystemCoordinatorSettings();
  if (deniesSystemCodexIb(["ib", ...args], permissions.deny)) {
    throw new Error("Tool denied by system coordinator permissions");
  }
}

/** The CLI calls this against the actual operand after parsing and shell expansion. */
export async function assertSystemCodexFileOperand(path: string, tool: "Read" | "Write" = "Read"): Promise<void> {
  const result = checkSystemFileOperand(path, process.cwd(), await loadSystemPolicy(getCoordinatorHome()), tool);
  if (result?.decision === "deny") throw new Error(result.reason);
}

async function checkSystemCodexTool(
  name: string,
  input: Record<string, unknown>,
  ctx: PathCheckContext,
): Promise<HookDecision> {
  const deny = (reason: string): HookDecision => ({ decision: "deny", reason });
  const shell = SYSTEM_SHELL_TOOLS.has(name);
  const policyName = shell ? "Bash" : name;
  if (ctx.denyList?.some(pattern => toolMatchesPattern(name, input, pattern) || toolMatchesPattern(policyName, input, pattern))) {
    return deny("Tool denied by system coordinator permissions");
  }
  if (!shell && name !== "ToolSearch" && !name.startsWith("mcp__")) {
    return deny("This tool is unavailable to the system coordinator. Use an allowed ib command.");
  }
  const cwd = ctx.worktreePath;
  if (shell) {
    const { command, workdir, shell: requestedShell, sandbox_permissions } = input;
    if (typeof command === "string" && isBusyWaitBashCommand(command)) return deny(CHECK_IN);
    if (typeof command !== "string" || !/^ib(?: |$)/.test(command)) return deny("System coordinator shell commands must run ib");
    if (workdir !== undefined && !isSystemCwd(workdir, cwd)) return deny("Run ib from the system coordinator home");
    if (requestedShell !== undefined && requestedShell !== "/bin/bash") return deny("System coordinator shell commands use the configured shell");
    if (sandbox_permissions !== undefined && sandbox_permissions !== "use_default") return deny("System coordinator shell commands cannot change sandbox permissions");
    const restriction = coordinatorShellDenial(command);
    if (restriction) return deny(restriction);
    const ibDecision = await checkIbCommandAccess(command, SYSTEM_AGENT_ID, ctx.agentsDir, cwd)
      ?? checkSystemTelegramFilePath(command, ctx);
    if (ibDecision) return ibDecision;
    const words = literalIbWords(command);
    if (deniesSystemCodexIb(words, ctx.denyList ?? [])) return deny("Tool denied by system coordinator permissions");
    if (command.trim() !== "ib") {
      const verb = words[1];
      if (verb === undefined) return deny("ib requires a literal command");
      const protectedOperation = systemCodexProtectedOperationDenial(verb);
      if (protectedOperation) return deny(protectedOperation);
    }
  }
  return checkPathAccess({ toolName: policyName, invokedToolName: name, toolInput: input, cwd }, ctx);
}

interface HookOptions {
  rawStdin?: string;
  cwd?: string;
  write?: (output: string) => unknown;
  verifyCaller?: (launch: SystemCodexLaunch) => Promise<boolean>;
}

function sessionStartOutput(additionalContext = ""): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
}

function promptBlocked(reason: string): string {
  return JSON.stringify({ decision: "block", reason });
}

export async function hookSystemCodexEvent(event: CodexDispatcherEvent, options: HookOptions = {}): Promise<void> {
  const write = options.write ?? (output => process.stdout.write(output));
  // A Stop only means the coordinator is waiting; the pane still decides
  // stopped, compacting and rate-limited. Record it for `ib watch` once the
  // launch and session check out, and always answer with the no-op.
  if (event === "stop") {
    await recordSystemCodexTurn(options, "waiting");
    write("{}");
    return;
  }
  if (event === "session-start" || event === "pre-model-request") {
    write(await systemCodexOutput(event, options));
    return;
  }
  // Codex treats its own hook timeout as a failed hook and proceeds. Settle
  // first with a valid deny output even if a policy or process lookup stalls.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<string>(resolve => {
      const deny = event === "pre-tool-use" ? buildCodexDenyOutput : promptBlocked;
      timer = setTimeout(() => resolve(deny("System Codex permission check timed out")), 10_000);
    });
    write(await Promise.race([systemCodexOutput(event, options), timeout]));
  } finally {
    clearTimeout(timer);
  }
}

/** Best effort and fail-open: a Stop must never block the coordinator. */
async function recordSystemCodexTurn(options: HookOptions, state: "running" | "waiting"): Promise<void> {
  try {
    const home = getCoordinatorHome();
    const raw = options.rawStdin ?? await new Response(Bun.stdin.stream()).text();
    const data = object(JSON.parse(raw));
    const sessionId = data?.session_id ?? data?.sessionId;
    if (!data || !isSystemCwd(options.cwd ?? process.cwd(), home) || typeof sessionId !== "string" || !isValidSessionId(sessionId)) return;
    const launch = await getVerifiedSystemCodexLaunch(home);
    if (!launch || !await (options.verifyCaller ?? isSystemCodexLaunchCaller)(launch)) return;
    if (!isSystemCodexSession(launch, sessionId, home)) return;
    writeSystemTurnState(state, home);
    await (await import("../channels/bot-name-status")).syncBotNameStatus(state, home);
  } catch { /* leave the recorded state as it was */ }
}

async function systemCodexOutput(event: Exclude<CodexDispatcherEvent, "stop">, options: HookOptions): Promise<string> {
  const deny = event === "pre-tool-use" ? buildCodexDenyOutput
    : event === "user-prompt-submit" ? promptBlocked
    : event === "session-start" ? () => sessionStartOutput() : () => "{}";
  const home = getCoordinatorHome();
  try {
    const raw = options.rawStdin ?? await new Response(Bun.stdin.stream()).text();
    const data = object(JSON.parse(raw));
    const sessionId = data?.session_id ?? data?.sessionId;
    if (!data || !isSystemCwd(options.cwd ?? process.cwd(), home) || !isSystemCwd(data.cwd, home) ||
        typeof sessionId !== "string" || !isValidSessionId(sessionId)) {
      return deny("Invalid system Codex hook session or working directory");
    }
    const launch = await getVerifiedSystemCodexLaunch(home);
    const verify = options.verifyCaller ?? isSystemCodexLaunchCaller;
    if (!launch || !await verify(launch)) {
      return deny("Cannot verify the system Codex launch and caller");
    }
    if (event === "session-start") {
      const context = await systemContext(data.source, home);
      if (!await recordSystemCodexSession(launch, sessionId, home, data.source)) {
        return deny("System Codex session does not match the launch");
      }
      return sessionStartOutput(context);
    }
    if (event === "user-prompt-submit" && data.prompt === systemCodexStartupPrompt(launch.launchId)) {
      return acknowledgeSystemCodexStartup(launch, sessionId, home)
        ? promptBlocked("ItsyBitsy system hooks verified")
        : promptBlocked("The system coordinator SessionStart hook has not been verified");
    }
    if (!isSystemCodexSession(launch, sessionId, home)) {
      return deny("System Codex has no verified hook handshake for this session");
    }
    if (event === "pre-model-request") {
      if (data.hook_event_name === "PreModelRequest") {
        const { telegramFireTypingAction } = await import("../ib-commands");
        await telegramFireTypingAction();
      }
      return "{}";
    }
    if (event === "user-prompt-submit") {
      observeSystemCodexPrompt(launch, sessionId);
      writeSystemTurnState("running", home);
      await (await import("../channels/bot-name-status")).syncBotNameStatus("running", home);
      return "{}";
    }
    const toolInput = object(data.tool_input);
    if (typeof data.tool_name !== "string" || !toolInput) {
      return deny("Invalid system Codex tool input");
    }
    const decision = await checkSystemCodexTool(data.tool_name, toolInput, await loadSystemPolicy(home));
    if (decision.decision === "deny") return deny(decision.reason);
    return buildCodexAllowOutput(toolInput);
  } catch (error) {
    return deny(`System Codex hook failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Exercise the same policy and role builders without claiming a live identity. */
export async function hookSystemCodexDryRun(event: CodexDispatcherEvent): Promise<void> {
  const home = getCoordinatorHome();
  if (!isSystemCwd(process.cwd(), home)) throw new Error("Run the system Codex hook preflight from the coordinator home");
  if (event === "pre-tool-use") {
    const policy = await loadSystemPolicy(home);
    // Probe hook execution independently of the operator's command permissions.
    policy.allowList = ["Bash(ib:*)"];
    policy.denyList = [];
    const allow = await checkSystemCodexTool("Bash", { command: "ib list" }, policy);
    const deny = await checkSystemCodexTool("apply_patch", { command: "*** Begin Patch" }, policy);
    if (allow.decision !== "allow" || deny.decision !== "deny") {
      throw new Error(`System Codex hook policy preflight failed (${allow.reason}, ${deny.reason})`);
    }
    JSON.parse(buildCodexAllowOutput({ command: "ib list" }));
    JSON.parse(buildCodexDenyOutput(deny.reason));
  } else if (event === "session-start") {
    const context = await systemContext("compact", home);
    JSON.parse(sessionStartOutput(context));
  } else if (event === "user-prompt-submit") {
    JSON.parse(promptBlocked("ItsyBitsy system hook preflight"));
  }
}
