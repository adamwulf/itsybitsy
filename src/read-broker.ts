import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { agentStorageDir, detectAgentStates, readAgentTransient, type Agent, type BrokerLookupBudget, type PendingQuestion } from "./agents";
import { spawnCtx as stateSpawnCtx } from "./agent-lifecycle";
import { resolveReadBrokerCaller } from "./list-broker";
import { captureBrokerAgentPane, cleanBrokerOutput, readBrokerAgentPanePid } from "./look-broker";
import { runBoundedGitRead } from "./peers/agent-reads";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import { brokerAgentDirectory, brokerTmuxSession, readBrokerRepoId, resolveReadBrokerTarget, validBrokerAddress,
  verifyReadBrokerContext, withReadBrokerLookup, type ReadBrokerContext } from "./read-broker-context";
import { formatAgentInfo, formatAgentTree, formatQuestions } from "./read-command-format";
import { repoDisplayName } from "./registry";
import { buildTrackedSets, formatStateView, gatherAgentState, gatherOrphans, gatherStateRows, readProcessCwd } from "./state-command";
import * as runtimeNames from "./runtime-names";
import { brokerFail, SPAWN_CLIENT_TIMEOUT_MS, submitWatchdogRequest, type ReadBrokerOp, type SpawnServerDeps } from "./spawn-broker";
import { spawnCtx } from "./tmux-poller";

const MAX_REQUEST_BYTES = 4096;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 6 * MAX_STDOUT_BYTES + 512 * 1024;
const MAX_TREE_AGENTS = 1000;

export type ReadCommandOptions =
  | { op: "info"; target: string }
  | { op: "tree"; verbose: boolean; width: number }
  | { op: "questions"; all: boolean }
  | { op: "state"; json: boolean; verbose: boolean; manager?: string };

const fields = {
  info: ["target"],
  tree: ["verbose", "width"],
  questions: ["all"],
  state: ["json", "verbose", "manager"],
} satisfies Record<ReadBrokerOp, string[]>;

function validOptions(options: ReadCommandOptions): boolean {
  switch (options.op) {
    case "info": return validBrokerAddress(options.target);
    case "tree": return typeof options.verbose === "boolean" && Number.isInteger(options.width) && options.width >= 1 && options.width <= 1000;
    case "questions": return typeof options.all === "boolean";
    case "state": return typeof options.json === "boolean" && typeof options.verbose === "boolean" &&
      (options.manager === undefined || validBrokerAddress(options.manager));
  }
}

export async function routeReadThroughWatchdog(options: ReadCommandOptions) {
  const caller = await resolveReadBrokerCaller(options.op);
  if (!caller || !("agentDir" in caller)) return caller;
  const { op } = options;
  if (!validOptions(options)) return brokerFail(`Error: invalid 'ib ${op}' options`);
  const request = { v: 1 as const, id: randomBytes(16).toString("hex"), ...options };
  const result = await submitWatchdogRequest(caller.agentDir, caller.agentId, request, {
    request: op, action: `read 'ib ${op}' output`, alreadyStarted: `Retry 'ib ${op}' to request a fresh read.`,
  }, SPAWN_CLIENT_TIMEOUT_MS, { resultMaxBytes: MAX_RESULT_BYTES });
  if (!result.ok && /(?:lifecycle request has (?:unsupported field|an unsupported op)|spawn request has unsupported field 'op')/.test(result.stderr)) {
    return brokerFail(`Error: the watchdog for '${caller.agentId}' predates brokered 'ib ${op}'. Restart the agent and retry.`);
  }
  return result;
}

async function observeAgentStates(agents: Agent[], budget: BrokerLookupBudget, signal: AbortSignal) {
  const ids = new Map<string, Promise<string | null>>();
  function resolveSession(agent: Agent) {
    let repoId = ids.get(agent.repoPath);
    if (!repoId) {
      repoId = readBrokerRepoId(agent.repoPath).catch(() => null);
      ids.set(agent.repoPath, repoId);
    }
    return repoId.then(id => brokerTmuxSession(agent, id));
  }

  let sessions: Promise<Set<string> | null> | undefined;
  function readSessions() {
    sessions ??= runBoundedGitRead({ deadlineMs: 2_000, maxBytes: 256 * 1024 }, spawnCtx.runner, signal,
      () => new Error("Timed out listing tmux sessions"), async runner => {
        const result = await runner.run(["tmux", "list-sessions", "-F", "#{session_name}"]);
        if (runner.cut || result.exitCode !== 0) return null;
        return new Set(result.stdout.split("\n"));
      }).catch(() => null);
    return sessions;
  }

  const broker = {
    budget,
    observe: async (agent: Agent) => {
      const session = await resolveSession(agent);
      const live = session && await readSessions();
      return !session || !live ? "unknown" as const : live.has(session) ? "live" as const : "missing" as const;
    },
    capture: async (agent: Agent, lines: number) => {
      const session = await resolveSession(agent);
      const dir = brokerAgentDirectory(agent);
      return session && dir ? captureBrokerAgentPane(session, dir, lines, signal) : null;
    },
  };
  for (let i = 0; i < agents.length; i += 8) {
    budget.check();
    await detectAgentStates(agents.slice(i, i + 8), { broker });
  }
  budget.check();
  return { resolveSession, readSessions };
}

async function readBrokerQuestions(repoPath: string, all: boolean, active: Set<string>, budget: BrokerLookupBudget): Promise<PendingQuestion[]> {
  const path = runtimeNames.userQuestionsFile(repoPath);
  const data = await withPinnedDirectory(runtimeNames.runtimeDir(repoPath), false, async dir =>
    JSON.parse((await readBoundedRegularFile(join(dir, basename(path)), 4 * 1024 * 1024, false, budget.reserve)).text))
    .catch(() => null);
  budget.check();
  if (!Array.isArray(data?.questions)) return [];
  return data.questions.flatMap((q: Partial<PendingQuestion> | null): PendingQuestion[] => {
    if (!q || typeof q.id !== "string" || typeof q.agent !== "string" || !active.has(q.agent) ||
        typeof q.question !== "string" || typeof q.timestamp !== "string" ||
        (q.status !== "pending" && (!all || q.status !== "acknowledged"))) return [];
    return [{ ...q, id: cleanBrokerOutput(q.id), agent: cleanBrokerOutput(q.agent), question: cleanBrokerOutput(q.question),
      timestamp: cleanBrokerOutput(q.timestamp), repoPath, status: q.status }];
  });
}

function readSuccess(stdout: string, stderr = "") {
  return Buffer.byteLength(stdout) <= MAX_STDOUT_BYTES
    ? { ok: true, exitCode: 0, stdout, stderr }
    : brokerFail(`Error: read output exceeds ${MAX_STDOUT_BYTES} bytes`);
}

export async function handleReadRequest(ctx: ReadBrokerContext, op: ReadBrokerOp, deps: SpawnServerDeps) {
  if (Buffer.byteLength(ctx.text) > MAX_REQUEST_BYTES) return brokerFail(`Error: ${op} request is too large`);
  const request: (ReadCommandOptions & { v: number; id: string }) | null = JSON.parse(ctx.text);
  const allowed = fields[op];
  if (!request || request.v !== 1 || request.id !== ctx.id || request.op !== op || !validOptions(request) ||
      Object.keys(request).some(key => !["v", "id", "op"].includes(key) && !allowed.includes(key))) {
    return brokerFail(`Error: invalid ${op} request`);
  }

  return withReadBrokerLookup(deps.transferSignal, async signal => {
    const context = await verifyReadBrokerContext(ctx, op, deps, signal);
    if (!context.ok) return context.result;
    const { repos, budget } = context;
    if (request.op === "info") {
      const { agent, error } = await resolveReadBrokerTarget(context, request.target);
      if (!agent) return brokerFail(error ?? `Agent not found: ${request.target}`);
      if (!brokerAgentDirectory(agent)) return brokerFail("Error: cannot verify the resolved agent directory");
      await observeAgentStates([agent], budget, signal);
      return readSuccess(cleanBrokerOutput(formatAgentInfo(agent)));
    }

    const { agents, errors } = await context.readTargets(repos.map(r => ({ path: r.path, name: repoDisplayName(r), registryName: r.name })), request.op === "state");
    if (request.op === "questions") {
      const active = new Map<string, Set<string>>();
      for (const agent of agents) {
        if (!brokerAgentDirectory(agent)) continue;
        const ids = active.get(agent.repoPath) ?? new Set<string>();
        ids.add(agent.id);
        active.set(agent.repoPath, ids);
      }
      return readSuccess(await formatQuestions(repos, request.all, repo =>
        readBrokerQuestions(repo.path, request.all, active.get(repo.path) ?? new Set(), budget)));
    }

    const visible = agents.filter(brokerAgentDirectory);
    if (visible.length > MAX_TREE_AGENTS) return brokerFail(`Error: ${op} output is limited to ${MAX_TREE_AGENTS} agents`);
    const observations = await observeAgentStates(visible, budget, signal);
    const stderr = request.verbose ? errors.map(({ error }) => `Warning: ${cleanBrokerOutput(error.slice(0, 1024))}`).join("\n") : "";
    if (request.op === "state") {
      let manager: Agent | null = null;
      if (request.manager) {
        const { agent, error } = await resolveReadBrokerTarget(context, request.manager);
        if (!agent) return brokerFail(error ?? `Agent not found: ${request.manager}`);
        manager = agent;
      }
      return runBoundedGitRead({ deadlineMs: 4_000, maxBytes: 1024 * 1024 }, stateSpawnCtx.runner, signal,
        () => new Error("Timed out gathering state diagnostics"), async runner => {
          let calls = 0;
          const run = async (args: string[]) => {
            signal.throwIfAborted();
            if (++calls > 3000) throw new Error("State diagnostics exceed the process lookup limit");
            const result = await runner.runBounded(args);
            if (result.cut || result.halted) throw new Error("State process output exceeds its read limit");
            return result;
          };
          const readTransient = async (agent: Agent) => {
            budget.check();
            return readAgentTransient(agentStorageDir(agent), budget);
          };
          const rows = await gatherStateRows(repos, [...visible, ...agents.filter(agent => agent.archived)], manager, async agent => {
            const row = await gatherAgentState(agent, {
              run,
              readTransient: () => readTransient(agent),
              readPanePid: async () => {
                const dir = brokerAgentDirectory(agent);
                const session = dir && await observations.resolveSession(agent);
                return session && dir ? readBrokerAgentPanePid(session, dir, signal) : null;
              },
            });
            row.unexpected_children = row.unexpected_children.map(entry => ({ ...entry, command: cleanBrokerOutput(entry.command.slice(0, 4096)) }));
            return row;
          }, 4);
          const tracked = await buildTrackedSets(agents, readTransient);
          const repoPaths = repos.map(r => r.path);
          const orphans = await gatherOrphans(tracked, await observations.readSessions() ?? new Set(), repoPaths, run, pid => readProcessCwd(pid, run));
          for (const group of [orphans.claude_processes, orphans.watchdog_processes, orphans.ib_watch_processes]) {
            for (const entry of group) entry.command = cleanBrokerOutput(entry.command.slice(0, 4096));
          }
          budget.check();
          return readSuccess(formatStateView(rows, orphans, request.json), stderr);
        });
    }
    for (const agent of visible) {
      agent.meta.model = cleanBrokerOutput(agent.meta.model.slice(0, 256));
      agent.meta.prompt = cleanBrokerOutput(agent.meta.prompt.slice(0, request.width));
      if (agent.meta.summary) agent.meta.summary = cleanBrokerOutput(agent.meta.summary.slice(0, request.width));
      if (agent.meta.agentIcon) agent.meta.agentIcon = cleanBrokerOutput(agent.meta.agentIcon.slice(0, 32));
    }
    return readSuccess(formatAgentTree(visible, repos, request.width), stderr);
  });
}
