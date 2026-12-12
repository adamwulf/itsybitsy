import type { SpawnResult } from "./types";

/** Reply to the coordinator's read-only Codex app-server preflight without a real CLI. */
export function mockCoordinatorCodexConfig(
  command: string[], cwd: string,
  alter?: (method: string, result: Record<string, unknown>) => Record<string, unknown>,
): SpawnResult {
  const config = { features: {} } as Record<string, unknown> & { features: Record<string, boolean> };
  type Declaration = { command: string; timeout: number; async?: boolean };
  const declarations = new Map<string, Declaration>();
  let states: Record<string, { enabled: boolean; trusted_hash: string }> = {};
  for (let index = 0; index < command.length - 1; index++) {
    if (command[index] !== "-c") continue;
    const override = command[++index]!;
    const equals = override.indexOf("=");
    const key = override.slice(0, equals);
    const { value } = Bun.TOML.parse(`value=${override.slice(equals + 1)}`) as { value: unknown };
    if (key === "hooks.state") states = value as typeof states;
    else if (key.startsWith("hooks.")) {
      declarations.set(key.slice(6), (value as [{ hooks: [Declaration] }])[0].hooks[0]);
    } else if (key.startsWith("features.")) config.features[key.slice(9)] = value as boolean;
    else if (key.startsWith("model_providers.")) config.model_providers = { [key.slice(16)]: value };
    else config[key] = value;
  }
  const labels = {
    PreToolUse: "pre_tool_use", SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit",
    Stop: "stop", Interrupt: "interrupt", PreModelRequest: "pre_model_request",
  };
  const sourcePath = "/<session-flags>/config.toml";
  const hooks = Object.entries(labels).flatMap(([event, label]) => {
    const declaration = declarations.get(event);
    if (!declaration) return [];
    const key = `${sourcePath}:${label}:0:0`;
    const state = states[key];
    return [{
      key, sourcePath, source: "sessionFlags", isManaged: false, enabled: state?.enabled ?? true,
      trustStatus: state?.trusted_hash ? "trusted" : "untrusted", currentHash: state?.trusted_hash,
      eventName: event[0]!.toLowerCase() + event.slice(1),
      handlerType: "command", async: declaration.async ?? false, command: declaration.command, timeoutSec: declaration.timeout,
      matcher: event === "PreToolUse" || event === "SessionStart" ? ".*" : null,
    }];
  });
  const replies: Record<string, Record<string, unknown>> = {
    initialize: {},
    "configRequirements/read": { requirements: null },
    "config/read": { config },
    "hooks/list": { data: [{ cwd, hooks, warnings: [], errors: [] }] },
  };
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start: controller => { output = controller; } });
  return {
    stdout,
    stderr: null,
    exited: Promise.resolve(0),
    stdin: {
      write(chunk) {
        const { id, method } = JSON.parse(chunk) as { id?: number; method: string };
        if (id === undefined) return;
        const reply = replies[method];
        if (!reply) throw new Error(`Unexpected Codex preflight method ${method}`);
        output.enqueue(new TextEncoder().encode(JSON.stringify({ id, result: alter?.(method, reply) ?? reply }) + "\n"));
      },
    },
  };
}
