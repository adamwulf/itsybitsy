import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { IbCommandResult } from "./ib-commands";
import { resolveReadBrokerCaller } from "./list-broker";
import { stripTrailingBlanks } from "./parse-state";
import { runBoundedGitRead, type BoundedGit } from "./peers/agent-reads";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import type { BrokerLookupBudget } from "./agents";
import { brokerAgentDirectory, brokerTmuxSession, readBrokerDirectoryIdentity, readBrokerRepoId, resolveReadBrokerTarget, validBrokerAddress, verifyReadBrokerContext, withReadBrokerLookup, type ReadBrokerContext } from "./read-broker-context";
import { InjectionContext } from "./types";
import { brokerFail, SPAWN_CLIENT_TIMEOUT_MS, submitWatchdogRequest, type SpawnServerDeps } from "./spawn-broker";
import { spawnCtx, tmuxCaptureCommand } from "./tmux-poller";
import { shellQuote, tmuxSessionTarget } from "./validation";

const MAX_LINES = 10_000;
const MAX_REQUEST_BYTES = 4096;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const CAPTURE_DEADLINE_MS = 4000;
const FOLLOW_INTERVAL_MS = 1000;
export const lookFollowIntervalCtx = new InjectionContext<number>(FOLLOW_INTERVAL_MS);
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

function validLineCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_LINES;
}

/** A follow keeps at most one snapshot in flight. The watchdog verifies a
 * binding to the first resolved agent before each subsequent capture. */
export async function routeLookThroughWatchdog(options: LookOptions): Promise<IbCommandResult | null> {
  const caller = await resolveReadBrokerCaller("look");
  if (!caller || !("agentDir" in caller)) return caller;
  if (!validBrokerAddress(options.target)) return brokerFail("Error: invalid agent address for 'ib look'");
  if (!validLineCount(options.lines)) return brokerFail(`Error: --lines must be an integer from 1 to ${MAX_LINES}`);

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  if (options.follow) process.on("SIGINT", interrupt);
  let source: string | undefined;
  let previous: string | undefined;
  let previousWarning = "";
  let busyDelay = 200;
  try {
    while (!controller.signal.aborted) {
      const request: LookRequest = { v: 1, id: randomBytes(16).toString("hex"), op: "look", ...options, source };
      const result = await submitWatchdogRequest(caller.agentDir, caller.agentId, request, {
        request: "look", action: "read the agent output", alreadyStarted: "Retry 'ib look' to request a fresh snapshot.",
      }, SPAWN_CLIENT_TIMEOUT_MS, { signal: controller.signal, resultMaxBytes: MAX_RESULT_BYTES });
      if (controller.signal.aborted) break;
      if (options.follow && !result.ok && result.stderr === "busy, try again") {
        await Bun.sleep(busyDelay);
        busyDelay = Math.min(lookFollowIntervalCtx.fn, busyDelay * 2);
        continue;
      }
      busyDelay = 200;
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
        if (output) await writeLookFrame(output, controller.signal);
      }
      if (!controller.signal.aborted) await Bun.sleep(lookFollowIntervalCtx.fn);
    }
    return { ok: false, exitCode: 130, stdout: "", stderr: "" };
  } finally {
    if (options.follow) {
      process.off("SIGINT", interrupt);
      if (previous !== undefined && process.stdout.isTTY) process.stdout.write("\n");
    }
  }
}

export function writeLookFrame(output: string, signal: AbortSignal,
  write: (text: string, callback: (err?: Error | null) => void) => unknown = (text, done) => process.stdout.write(text, done)): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { resolve(); return; }
    const interrupt = () => resolve();
    const finish = (err?: Error | null) => {
      signal.removeEventListener("abort", interrupt);
      if (err && !signal.aborted) reject(err);
      else resolve();
    };
    signal.addEventListener("abort", interrupt, { once: true });
    try { write(output, finish); }
    catch (err) { finish(err instanceof Error ? err : new Error(String(err))); }
  });
}

const PANE_PROOF_FORMAT = "#{pane_id}\t#{session_name}\t#{pane_start_command}";

async function findBrokerPane(session: string, agentDir: string, runner: BoundedGit, aliasDirs: readonly string[]) {
  const paths = [agentDir, ...aliasDirs].flatMap(dir => [join(dir, "start.sh"), join(dir, "resume.sh")]);
  const commands = new Set(paths.flatMap(script => {
    const quoted = shellQuote(script);
    return [script, quoted, JSON.stringify(quoted)];
  }));
  const panes = await runner.runBounded(["tmux", "list-panes", "-s", "-t", tmuxSessionTarget(session), "-F", PANE_PROOF_FORMAT]).catch(() => null);
  if (panes?.halted || runner.halted) throw new Error("Agent pane lookup stopped");
  if (panes?.exitCode !== 0 || panes.cut) return null;
  const candidates = panes.stdout.split("\n").filter(row => {
    const [id, name, command, extra] = row.split("\t");
    return !!id && /^%\d+$/.test(id) && name === session && command !== undefined && extra === undefined && commands.has(command);
  });
  if (candidates.length !== 1) return null;
  const proof = candidates[0]!;
  return { pane: proof.split("\t", 1)[0]!, proof };
}

export async function captureBrokerAgentPane(session: string, agentDir: string, lines: number, signal?: AbortSignal,
  aliasDirs: readonly string[] = []): Promise<string | null> {
  return runBoundedGitRead({ maxBytes: MAX_CAPTURE_BYTES, deadlineMs: CAPTURE_DEADLINE_MS }, spawnCtx.runner, signal,
    () => new Error("Timed out capturing the agent's tmux pane"), async runner => {
      const selected = await findBrokerPane(session, agentDir, runner, aliasDirs);
      if (!selected) return null;
      const { pane, proof } = selected;
      const captureCommand = ["capture-pane", "-t", pane, ...tmuxCaptureCommand(session, lines).slice(4)];
      // Check the pane's identity in the same tmux command queue as capture.
      // Never deliver pane output if the original launch proof has changed.
      const capture = await runner.runBounded([
        "tmux", "display-message", "-p", "-t", pane, PANE_PROOF_FORMAT, ";", ...captureCommand,
      ], undefined, true).catch(() => null);
      if (capture?.halted || runner.halted) throw new Error("Agent capture stopped");
      if (capture?.cut) throw new Error(`Agent capture exceeds ${MAX_CAPTURE_BYTES} bytes. Retry with fewer lines.`);
      return capture?.exitCode === 0 && capture.stdout.startsWith(proof + "\n")
        ? cleanBrokerOutput(capture.stdout.slice(proof.length + 1)) : null;
    });
}

export async function readBrokerAgentPanePid(session: string, agentDir: string, signal: AbortSignal,
  aliasDirs: readonly string[] = []): Promise<number | null> {
  return runBoundedGitRead({ maxBytes: 256 * 1024, deadlineMs: 2_000 }, spawnCtx.runner, signal,
    () => new Error("Timed out identifying the agent's tmux pane"), async runner => {
      const selected = await findBrokerPane(session, agentDir, runner, aliasDirs);
      if (!selected) return null;
      const { pane, proof } = selected;
      const result = await runner.run(["tmux", "display-message", "-p", "-t", pane, `${PANE_PROOF_FORMAT}\t#{pane_pid}\t#{pane_dead}`]);
      if (runner.cut || result.exitCode !== 0 || !result.stdout.startsWith(`${proof}\t`)) return null;
      const [pidText, dead] = result.stdout.slice(proof.length + 1).split("\t");
      const pid = Number(pidText);
      return dead === "0" && Number.isSafeInteger(pid) && pid > 1 ? pid : null;
    });
}

export function cleanBrokerOutput(text: string): string {
  // OSC/DCS payloads cannot cross a line or a second opener. In particular,
  // each dangling opener is consumed once even in a long malformed log.
  return text.replace(/\x1b(?:\[[\x20-\x3f]*[\x40-\x7e]|[\]P_^][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[()][AB012])|[^\P{Cc}\t\n]|\p{Cf}/gu, "");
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
  if (!nextLines.length) return "";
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

async function readLog(agentDir: string, lines: number, budget: BrokerLookupBudget): Promise<{ stdout: string; stderr: string }> {
  try {
    return await withPinnedDirectory(agentDir, false, async dir => {
      const { text, truncated } = await readBoundedRegularFile(join(dir, "agent.log"), MAX_LOG_BYTES, true, budget.reserve);
      const firstBreak = truncated ? text.indexOf("\n") : -1;
      const content = cleanBrokerOutput(firstBreak < 0 ? text : text.slice(firstBreak + 1));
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
export async function handleLookRequest(ctx: ReadBrokerContext, deps: SpawnServerDeps): Promise<IbCommandResult> {
  if (Buffer.byteLength(ctx.text) > MAX_REQUEST_BYTES) return brokerFail("Error: look request is too large");
  const request: Partial<LookRequest> | null = JSON.parse(ctx.text);
  if (!request || request.v !== 1 || request.id !== ctx.id || request.op !== "look" ||
      Object.keys(request).some(key => !lookFields.has(key)) || !validBrokerAddress(request.target) ||
      !validLineCount(request.lines) || typeof request.follow !== "boolean" ||
      (request.source !== undefined && (!request.follow || typeof request.source !== "string" || !sourcePattern.test(request.source)))) {
    return brokerFail("Error: invalid look request");
  }
  const { target, lines, follow } = request;
  try {
    return await withReadBrokerLookup(deps.transferSignal, async signal => {
      const requester = await verifyReadBrokerContext(ctx, "look", deps, signal);
      if (!requester.ok) return requester.result;
      const { agent, error } = await resolveReadBrokerTarget(requester, target);
      if (!agent) return brokerFail(error ?? `Agent not found: ${target}`);
      const agentDir = brokerAgentDirectory(agent);
      if (!agentDir) return brokerFail("Error: cannot verify the resolved agent directory");
      const generation = await readBrokerDirectoryIdentity(agentDir);
      const source = createHash("sha256").update(JSON.stringify([agent.repoPath, agent.id, generation, agent.meta.created_epoch])).digest("hex");
      if (request.source !== undefined && source !== request.source) return brokerFail("Error: the look address now resolves to a different agent");
      const repoId = await readBrokerRepoId(agent.repoPath).catch(() => null);
      signal.throwIfAborted();
      const session = brokerTmuxSession(agent, repoId);
      const capture = session ? await captureBrokerAgentPane(session, agentDir, lines, signal, requester.launchAliases(agent)) : null;
      const { stdout, stderr } = capture === null ? await readLog(agentDir, lines, requester.budget) : { stdout: capture, stderr: "" };
      requester.budget.check();
      const currentGeneration = await readBrokerDirectoryIdentity(agentDir).catch(() => null);
      if (currentGeneration !== generation) return brokerFail("Error: the look target changed before publication");
      signal.throwIfAborted();
      return { ok: true, exitCode: 0, stdout: follow ? JSON.stringify({ source, output: stdout }) : stdout, stderr };
    });
  } catch (err) {
    return brokerFail(`Error: ${err instanceof Error ? err.message : err}`);
  }
}
