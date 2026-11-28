import { createHash, randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { readAgentMeta, readBrokerTargetAgents } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import type { IbCommandResult } from "./ib-commands";
import { resolveReadBrokerCaller } from "./list-broker";
import { stripAnsi, stripTrailingBlanks } from "./parse-state";
import { runBoundedGitRead } from "./peers/agent-reads";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import { listRepos } from "./registry";
import { isRepoId } from "./repo-id";
import { canonicalRepoPath } from "./repo-identity";
import { resolveAgentTarget } from "./resolve-target";
import * as runtimeNames from "./runtime-names";
import { brokerFail, SPAWN_CLIENT_TIMEOUT_MS, submitWatchdogRequest, verifyBrokerRequester, type SpawnServerDeps } from "./spawn-broker";
import { spawnCtx, tmuxCaptureCommand } from "./tmux-poller";
import { isValidAgentId, isValidPeerSenderIdSegment, isValidTmuxSession } from "./validation";

const MAX_LINES = 10_000;
const MAX_TARGET_CHARS = 256;
const MAX_REQUEST_BYTES = 4096;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const CAPTURE_DEADLINE_MS = 4000;
const FOLLOW_INTERVAL_MS = 1000;
// Includes the worst-case escaping of a snapshot inside the result envelope.
const MAX_RESULT_BYTES = 8 * MAX_CAPTURE_BYTES + 512 * 1024;
const sourcePattern = /^[a-f0-9]{64}$/;
const lookFields = new Set(["v", "id", "op", "target", "lines", "follow", "source"]);

interface LookOptions {
  target: string;
  lines: number;
  follow: boolean;
}

interface LookRequest extends LookOptions {
  v: 1;
  id: string;
  op: "look";
  source?: string;
}

interface LookSnapshot {
  source: string;
  output: string;
}

function validTarget(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TARGET_CHARS &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function validLineCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_LINES;
}

/** A follow keeps at most one snapshot in flight. The watchdog verifies a
 * binding to the first resolved agent before each subsequent capture. */
export async function routeLookThroughWatchdog(options: LookOptions): Promise<IbCommandResult | null> {
  const caller = await resolveReadBrokerCaller("look");
  if (!caller || !("agentDir" in caller)) return caller;
  if (!validTarget(options.target)) return brokerFail("Error: invalid agent address for 'ib look'");
  if (!validLineCount(options.lines)) return brokerFail(`Error: --lines must be an integer from 1 to ${MAX_LINES}`);

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  if (options.follow) process.on("SIGINT", interrupt);
  let source: string | undefined;
  let previous: string | undefined;
  let previousWarning = "";
  try {
    while (!controller.signal.aborted) {
      const request: LookRequest = { v: 1, id: randomBytes(16).toString("hex"), op: "look", ...options, source };
      const result = await submitWatchdogRequest(caller.agentDir, caller.agentId, request, {
        request: "look", action: "read the agent output", alreadyStarted: "Retry 'ib look' to request a fresh snapshot.",
      }, SPAWN_CLIENT_TIMEOUT_MS, { signal: controller.signal, resultMaxBytes: MAX_RESULT_BYTES });
      if (controller.signal.aborted) break;
      if (!result.ok && (result.stderr.startsWith("Error: lifecycle request has unsupported field") ||
          result.stderr === "Error: spawn request has unsupported field 'op'")) {
        return brokerFail(`Error: the watchdog for '${caller.agentId}' predates brokered 'ib look'. Restart the agent and retry.`);
      }
      if (!options.follow || !result.ok) return result;

      let snapshot: Partial<LookSnapshot> | null;
      try { snapshot = JSON.parse(result.stdout); }
      catch { snapshot = null; }
      if (!snapshot || typeof snapshot.source !== "string" || !sourcePattern.test(snapshot.source) ||
          (source && snapshot.source !== source) || typeof snapshot.output !== "string") {
        return brokerFail("Error: the watchdog returned a malformed look snapshot");
      }
      source = snapshot.source;
      if (result.stderr && result.stderr !== previousWarning) console.error(result.stderr);
      previousWarning = result.stderr;
      if (snapshot.output !== previous) {
        const output = process.stdout.isTTY
          ? `\x1b[H\x1b[J${tailLines(snapshot.output, process.stdout.rows || 24).replace(/\n$/, "")}`
          : followDelta(previous, snapshot.output);
        previous = snapshot.output;
        if (output) await new Promise<void>((resolve, reject) => process.stdout.write(output, err => err ? reject(err) : resolve()));
      }
      if (!controller.signal.aborted) await Bun.sleep(FOLLOW_INTERVAL_MS);
    }
    return { ok: false, exitCode: 130, stdout: "", stderr: "" };
  } finally {
    if (options.follow) process.off("SIGINT", interrupt);
  }
}

async function captureOutput(session: string, lines: number, signal?: AbortSignal): Promise<string | null> {
  return runBoundedGitRead({ maxBytes: MAX_CAPTURE_BYTES, deadlineMs: CAPTURE_DEADLINE_MS }, spawnCtx.runner, signal,
    () => new Error("Timed out capturing the agent's tmux pane"), async runner => {
      const capture = await runner.runBounded(tmuxCaptureCommand(session, lines), undefined, true).catch(() => null);
      if (capture?.halted || runner.halted) throw new Error("Agent capture stopped");
      if (capture?.cut) throw new Error(`Agent capture exceeds ${MAX_CAPTURE_BYTES} bytes. Retry with fewer lines.`);
      return capture?.exitCode === 0 ? cleanOutput(capture.stdout) : null;
    });
}

function cleanOutput(text: string): string {
  return stripAnsi(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function tailLines(text: string, lines: number): string {
  let start = text.endsWith("\n") ? text.length - 1 : text.length;
  for (let i = 0; i < lines && start >= 0; i++) start = start === 0 ? -1 : text.lastIndexOf("\n", start - 1);
  return text.slice(start + 1);
}

/** Match the next snapshot's longest leading run of lines that was already at
 * the end of the last snapshot. A prefix table keeps repeated lines linear. */
function followDelta(previous: string | undefined, next: string): string {
  if (previous === undefined) return next;
  const nextLines = stripTrailingBlanks(next.split("\n"));
  const failure = new Uint32Array(nextLines.length);
  for (let i = 1, matched = 0; i < nextLines.length; i++) {
    while (matched && nextLines[i] !== nextLines[matched]) matched = failure[matched - 1]!;
    if (nextLines[i] === nextLines[matched]) matched++;
    failure[i] = matched;
  }
  let overlap = 0;
  for (const line of stripTrailingBlanks(previous.split("\n"))) {
    while (overlap && line !== nextLines[overlap]) overlap = failure[overlap - 1]!;
    if (line === nextLines[overlap]) overlap++;
  }
  return overlap < nextLines.length ? `${nextLines.slice(overlap).join("\n")}\n` : "";
}

async function readLog(agentDir: string, lines: number): Promise<{ stdout: string; stderr: string }> {
  try {
    return await withPinnedDirectory(agentDir, false, async dir => {
      const { text, truncated } = await readBoundedRegularFile(join(dir, "agent.log"), MAX_LOG_BYTES, true);
      const firstBreak = truncated ? text.indexOf("\n") : -1;
      const content = cleanOutput(firstBreak < 0 ? text : text.slice(firstBreak + 1));
      const output = content.trim() ? tailLines(content, lines) : "agent.log is empty";
      return {
        stdout: output.endsWith("\n") ? output : `${output}\n`,
        stderr: truncated ? `Warning: agent.log snapshot limited to the last ${MAX_LOG_BYTES} bytes` : "",
      };
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { stdout: "No agent.log found\n", stderr: "" };
    throw new Error("Failed to safely read agent.log");
  }
}

/** Resolve the address as an ordinary look from the verified requester's repo.
 * Its mutable metadata cannot select a tmux session or log path. */
export async function handleLookRequest(
  ctx: { id: string; text: string; agentId: string; repoPath: string; agentDir: string },
  deps: SpawnServerDeps,
): Promise<IbCommandResult> {
  if (Buffer.byteLength(ctx.text) > MAX_REQUEST_BYTES) return brokerFail("Error: look request is too large");
  const request: Partial<LookRequest> | null = JSON.parse(ctx.text);
  if (!request || request.v !== 1 || request.id !== ctx.id || request.op !== "look" ||
      Object.keys(request).some(key => !lookFields.has(key)) || !validTarget(request.target) ||
      !validLineCount(request.lines) || typeof request.follow !== "boolean" ||
      (request.source !== undefined && (!request.follow || typeof request.source !== "string" || !sourcePattern.test(request.source)))) {
    return brokerFail("Error: invalid look request");
  }
  const requester = await verifyBrokerRequester(ctx.agentId, ctx.repoPath, ctx.agentDir, "look", {
    ...deps, readMeta: deps.readMeta ?? (dir => readAgentMeta(dir, true)),
  });
  if (!requester.ok) return requester.result;
  if (!requester.meta.worktree) return brokerFail("Error: watchdog look requests require a worktree agent");

  const { agent, error } = await resolveAgentTarget(request.target, await listRepos(), runtimeNames.agentWorktree(ctx.repoPath, ctx.agentId),
    "agent", false, false, readBrokerTargetAgents);
  if (!agent) return brokerFail(error ?? `Agent not found: ${request.target}`);
  const agentDir = runtimeNames.agentDir(agent.repoPath, agent.id);
  const legacyCoordinator = agent.meta.worktree === false && agent.meta.agentType === REPO_COORDINATOR_TYPE &&
    isValidPeerSenderIdSegment(agent.id);
  if (agent.archived || (!isValidAgentId(agent.id) && !legacyCoordinator) || (agent.storageDir && agent.storageDir !== agentDir)) {
    return brokerFail("Error: cannot verify the resolved agent directory");
  }
  const repoPath = canonicalRepoPath(agent.repoPath);
  const source = createHash("sha256").update(JSON.stringify([repoPath, agent.id, agent.meta.created_epoch])).digest("hex");
  if (request.source !== undefined && source !== request.source) {
    return brokerFail("Error: the look address now resolves to a different agent");
  }

  try {
    const session = await withPinnedDirectory(runtimeNames.runtimeDir(agent.repoPath), false, async dir => {
      const { text } = await readBoundedRegularFile(join(dir, basename(runtimeNames.repoIdFile(agent.repoPath))), 64);
      const repoId = text.trim();
      return isRepoId(repoId) ? runtimeNames.tmuxSessionName(repoId, agent.id) : null;
    }).catch(() => null);
    const capture = session && isValidTmuxSession(session) && session === agent.meta.tmux_session
      ? await captureOutput(session, request.lines, deps.transferSignal) : null;
    const { stdout, stderr } = capture === null ? await readLog(agentDir, request.lines) : { stdout: capture, stderr: "" };
    return { ok: true, exitCode: 0, stdout: request.follow ? JSON.stringify({ source, output: stdout }) : stdout, stderr };
  } catch (err) {
    return brokerFail(`Error: ${err instanceof Error ? err.message : err}`);
  }
}
