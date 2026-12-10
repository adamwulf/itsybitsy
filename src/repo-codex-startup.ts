import { isAbsolute, join } from "path";
import { mutateAgentMeta } from "./agents";
import { hasReadyCodexComposer } from "./autoprompt-pane";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { codexFolderTrustSelection, stripAnsi } from "./parse-state";
import { withPinnedDirectory } from "./pinned-directory";
import { REPO_CODEX_LAUNCH_ID_ENV } from "./runtime-names";
import { runCoordinatorCommand } from "./tmux-poller";
import type { SpawnFn } from "./types";
import { isValidSessionId, isValidTmuxSession, sanitizeTmuxInput, shellQuote } from "./validation";

export const REPO_CODEX_PANE_PID_ENV = "IB_REPO_CODEX_PANE_PID";

export interface RepoCodexStartup {
  launchId: string;
  panePid?: string;
  sessionId?: string;
  phase: "starting" | "verified" | "ready";
}

export function repoCodexStartupPrompt(launchId: string): string {
  return `ItsyBitsy repo startup check ${launchId}. Do not use tools. Reply with only READY.`;
}

export function parseRepoCodexStartup(value: unknown): RepoCodexStartup | undefined {
  if (!value || typeof value !== "object") return;
  const { launchId, panePid, sessionId, phase } = value as Partial<RepoCodexStartup>;
  if (typeof launchId !== "string" || !isValidSessionId(launchId) ||
      (phase !== "starting" && phase !== "verified" && phase !== "ready")) return;
  if (panePid !== undefined && (typeof panePid !== "string" || !/^[1-9]\d*$/.test(panePid))) return;
  const startup = { launchId, phase, ...(panePid !== undefined ? { panePid } : {}) };
  if (sessionId === undefined && phase === "starting") return startup;
  if (typeof sessionId === "string" && isValidSessionId(sessionId)) return { ...startup, sessionId };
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
    meta.codex_session_id = sessionId;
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

export async function mutateRepoCodexLaunchMeta(agentDir: string, mutate: Parameters<typeof mutateAgentMeta>[1]): Promise<boolean> {
  try {
    return await withPinnedDirectory(agentDir, false, (pinned) => mutateAgentMeta(pinned, mutate));
  } catch {
    return false;
  }
}

export const REPO_CODEX_PANE_FORMAT = "#{pane_id}\t#{pane_pid}\t#{socket_path}\t#{pid}";

export interface RepoCodexPane {
  pane: string;
  panePid: string;
  socket: string;
  serverPid: string;
  session: string;
  launchId: string;
}

export function repoCodexLaunchCommand(script: string, launchId: string): string[] {
  return ["/usr/bin/env", `${REPO_CODEX_LAUNCH_ID_ENV}=${launchId}`, script];
}

/** Refuse to run newer launcher contents if the script was replaced before exec. */
export function bindRepoCodexLaunchScript(script: string, launchId: string): string {
  return script.replace("#!/bin/bash\n", () =>
    `#!/bin/bash\n[[ "\${${REPO_CODEX_LAUNCH_ID_ENV}:-}" == ${shellQuote(launchId)} ]] || exit 1\nexport ${REPO_CODEX_PANE_PID_ENV}="$$"\n`);
}

/** Both the launcher and tmux must identify the same wrapper process. */
export function bindRepoCodexPaneMeta(agentDir: string, launch: RepoCodexPane): Promise<boolean> {
  return mutateRepoCodexLaunchMeta(agentDir, (meta) => {
    const startup = parseRepoCodexStartup(meta.repo_codex_startup);
    if (startup?.launchId !== launch.launchId || (startup.panePid && startup.panePid !== launch.panePid)) return null;
    meta.repo_codex_startup = { ...startup, panePid: launch.panePid };
  });
}

/** Called inside the launcher PID registration's metadata lock. */
export function bindRepoCodexLauncherMeta(meta: Record<string, unknown>): boolean {
  const launchId = process.env[REPO_CODEX_LAUNCH_ID_ENV];
  if (meta.agentType !== REPO_COORDINATOR_TYPE || (meta.repo_codex_startup === undefined && launchId === undefined)) return true;
  const startup = parseRepoCodexStartup(meta.repo_codex_startup);
  const panePid = process.env[REPO_CODEX_PANE_PID_ENV];
  if (!startup || startup.launchId !== launchId || !panePid || !/^[1-9]\d*$/.test(panePid) ||
      (startup.panePid !== undefined && startup.panePid !== panePid)) return false;
  meta.repo_codex_startup = { ...startup, panePid };
  return true;
}

export function parseRepoCodexPane(output: string, session: string, launchId: string): RepoCodexPane | undefined {
  const [pane, panePid, socket, serverPid, ...extra] = output.trimEnd().split("\t");
  if (extra.length || !pane || !/^%\d+$/.test(pane) || !panePid || !/^[1-9]\d*$/.test(panePid) ||
      !socket || !isAbsolute(socket) || /[\r\n\0]/.test(socket) || !serverPid || !/^[1-9]\d*$/.test(serverPid) ||
      !isValidTmuxSession(session) || !isValidSessionId(launchId)) return;
  return { pane, panePid, socket, serverPid, session, launchId };
}

async function runRepoCodexTmux(spawn: SpawnFn, launch: RepoCodexPane, args: string[], stdin?: string): Promise<string> {
  const runner: SpawnFn = stdin === undefined ? spawn : (cmd) => {
    const proc = spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "pipe" });
    void (async () => {
      if (!proc.stdin?.end) throw new Error("Could not open tmux stdin");
      await proc.stdin.write(stdin);
      await proc.stdin.end();
    })().catch(() => proc.kill?.("SIGKILL"));
    return proc;
  };
  const result = await runCoordinatorCommand(["tmux", "-S", launch.socket, ...args], 2_000, runner, "Repo Codex coordinator tmux command timed out");
  if (result.code !== 0) throw new Error(result.error.trim() || "Repo Codex coordinator pane is unavailable");
  return result.text;
}

/** Evaluate the binding inside tmux in the same command queue as the pane operation. */
export async function runRepoCodexPaneCommand(
  spawn: SpawnFn, launch: RepoCodexPane, command: string[], options: { allowDead?: boolean; stdin?: string } = {},
): Promise<string> {
  const { pane, panePid, serverPid, session, launchId } = launch;
  const condition = [
    `#{==:#{pid},${serverPid}}`,
    `#{==:#{session_name},${session}}`,
    `#{==:#{pane_id},${pane}}`,
    `#{==:#{pane_pid},${panePid}}`,
    `#{m:*${REPO_CODEX_LAUNCH_ID_ENV}=${launchId} *,#{pane_start_command}}`,
    ...(options.allowDead ? [] : ["#{==:#{pane_dead},0}", "#{==:#{pane_in_mode},0}"]),
  ].reduce((left, right) => `#{&&:${left},${right}}`);
  const marker = `ib-repo-pane-${launchId}\n`;
  const output = await runRepoCodexTmux(spawn, launch, [
    "if-shell", "-F", "-t", pane, condition,
    `display-message -p ib-repo-pane-${launchId} ; ${command.map(shellQuote).join(" ")}`,
  ], options.stdin);
  if (!output.startsWith(marker)) throw new Error("Repo Codex coordinator pane changed during startup");
  return output.slice(marker.length);
}

/** Verify both live hooks before giving the specific new pane its first task. */
export async function startRepoCodexConversation(
  spawn: SpawnFn,
  launch: RepoCodexPane,
  agentDir: string,
  initialPrompt?: string,
  timeoutMs = 15_000,
): Promise<void> {
  const { pane, launchId } = launch;
  const readCurrent = async () => {
    const startup = await readRepoCodexStartup(agentDir);
    if (startup?.launchId !== launchId || startup.panePid !== launch.panePid) {
      throw new Error("Repo Codex coordinator launch changed during its startup check");
    }
    return startup;
  };
  const run = (command: string[]) => runRepoCodexPaneCommand(spawn, launch, command);
  const enter = async () => {
    await readCurrent();
    await run(["send-keys", "-t", pane, "Enter"]);
  };
  const submit = async (text: string) => {
    // Bracketed paste gives Codex one literal draft, including newlines.
    // Submit separately once the Codex TUI has consumed the paste.
    const buffer = `ib-repo-start-${launchId}`;
    try {
      await readCurrent();
      await runRepoCodexPaneCommand(spawn, launch, ["load-buffer", "-b", buffer, "-"], { stdin: text });
      await readCurrent();
      await run(["paste-buffer", "-d", "-p", "-r", "-b", buffer, "-t", pane]);
    } catch (error) {
      await runRepoCodexTmux(spawn, launch, ["delete-buffer", "-b", buffer]).catch(() => {});
      throw error;
    }
    await Bun.sleep(100);
    await enter();
  };

  let submitted = false;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const startup = await readCurrent();
    const output = await run(["capture-pane", "-p", "-e", "-J", "-t", pane]);
    if (codexFolderTrustSelection(stripAnsi(output))) throw new Error("Repo Codex coordinator requested unexpected folder trust");
    if (hasReadyCodexComposer(output, { allowCompletedTurn: true })) {
      if (submitted && startup.phase === "verified") {
        if (initialPrompt !== undefined) {
          const prompt = sanitizeTmuxInput(initialPrompt, { multiline: true });
          if (prompt.trim()) await submit(prompt);
        }
        const published = await mutateRepoCodexLaunchMeta(agentDir, (meta) => {
          const current = parseRepoCodexStartup(meta.repo_codex_startup);
          if (current?.launchId !== launchId || current.panePid !== launch.panePid ||
              current.phase !== "verified" || current.sessionId !== startup.sessionId) return null;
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
        await submit(repoCodexStartupPrompt(launchId));
        submitted = true;
      }
    }
    await Bun.sleep(200);
  }
  throw new Error("Repo Codex coordinator did not verify its live hooks. Check Codex startup and whether SessionStart and UserPromptSubmit hooks are enabled.");
}
