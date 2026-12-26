import { readProcessParent } from "./process-table";
import { InjectionContext } from "./types";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { collectManagedAgents, detectAgentStates, type Agent, type BrokerLookupBudget, type PendingQuestion } from "./agents";
import { spawnCtx as stateSpawnCtx } from "./agent-lifecycle";
import { brokerGitInspection } from "./broker-git-read";
import { resolveReadBrokerCaller } from "./list-broker";
import { captureBrokerAgentPane, cleanBrokerOutput, readBrokerAgentPanePid } from "./look-broker";
import { runBoundedGitRead } from "./peers/agent-reads";
import { readBoundedRegularFile, withPinnedDirectory } from "./pinned-directory";
import { brokerAgentDirectory, brokerTmuxSession, readBrokerRepoId, resolveReadBrokerTarget, validBrokerAddress,
  verifyReadBrokerContext, withReadBrokerLookup, type ReadBrokerContext } from "./read-broker-context";
import { formatAgentInfo, formatAgentTree, formatQuestions, formatTeamRoster } from "./read-command-format";
import type { PeerAgentGroup } from "./peer-listing";
import { repoDisplayName } from "./registry";
import { formatStateView, gatherStateRows } from "./state-command";
import * as runtimeNames from "./runtime-names";
import { brokerFail, SPAWN_CLIENT_TIMEOUT_MS, submitWatchdogRequest, type ReadBrokerOp, type SpawnServerDeps } from "./spawn-broker";
import { spawnCtx } from "./tmux-poller";
import { isValidTeamName, normalizeTeamName, parseTeamsRegistry, teamsPath } from "./teams";

const MAX_REQUEST_BYTES = 4096;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 6 * MAX_STDOUT_BYTES + 512 * 1024;
const MAX_TREE_AGENTS = 1000;

const cleanField = (text: string, limit: number) => cleanBrokerOutput(text.slice(0, limit)).replace(/[\n\t\p{Cf}]/gu, " ");

function cleanAgentDisplay(agent: Agent, promptLimit: number): Agent {
  const m = agent.meta;
  return { ...agent, meta: {
    ...m,
    model: cleanField(m.model, 256),
    prompt: cleanBrokerOutput(m.prompt.slice(0, promptLimit)),
    summary: m.summary === undefined ? undefined : cleanBrokerOutput(m.summary.slice(0, promptLimit)),
    agentIcon: m.agentIcon ? cleanField(m.agentIcon, 32) : undefined,
    agentType: m.agentType ? cleanField(m.agentType, 128) : undefined,
    manager: m.manager === null ? null : cleanField(m.manager, 256),
    created: cleanField(m.created, 128),
    tmux_session: cleanField(m.tmux_session, 512),
    paths: m.paths && {
      allowRead: m.paths.allowRead?.map(path => cleanField(path, 4096)),
      allowWrite: m.paths.allowWrite?.map(path => cleanField(path, 4096)),
      deny: m.paths.deny?.map(path => cleanField(path, 4096)),
    },
  } };
}

export type ReadCommandOptions =
  | { op: "info"; target: string }
  | { op: "nickname"; target: string }
  | { op: "status"; target?: string }
  | { op: "merge-check"; target: string }
  | { op: "diff"; target?: string; stat: boolean }
  | { op: "tree"; verbose: boolean; width: number; noPeers?: boolean; repo?: string }
  | { op: "questions"; all: boolean }
  | { op: "roster"; team: string }
  | { op: "state"; json: boolean; verbose: boolean; manager?: string };

const fields = {
  info: ["target"],
  nickname: ["target"],
  status: ["target"],
  "merge-check": ["target"],
  diff: ["target", "stat"],
  tree: ["verbose", "width", "noPeers", "repo"],
  questions: ["all"],
  roster: ["team"],
  state: ["json", "verbose", "manager"],
} satisfies Record<ReadBrokerOp, string[]>;

function validOptions(options: ReadCommandOptions): boolean {
  switch (options.op) {
    case "info":
    case "nickname":
    case "merge-check": return validBrokerAddress(options.target);
    case "status": return options.target === undefined || validBrokerAddress(options.target);
    case "diff": return (options.target === undefined || validBrokerAddress(options.target)) && typeof options.stat === "boolean";
    case "tree": return typeof options.verbose === "boolean" && Number.isInteger(options.width) &&
      options.width >= 1 && options.width <= 1000 && (options.noPeers === undefined || typeof options.noPeers === "boolean") &&
      (options.repo === undefined || (typeof options.repo === "string" && !!options.repo));
    case "questions": return typeof options.all === "boolean";
    case "roster": return typeof options.team === "string" && options.team.length <= 65 && isValidTeamName(normalizeTeamName(options.team));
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

async function observeAgentStates(agents: Agent[], budget: BrokerLookupBudget, signal: AbortSignal, launchAliases: (agent: Agent) => string[]) {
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
      return session && dir ? captureBrokerAgentPane(session, dir, lines, signal, launchAliases(agent)) : null;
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
    .catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`Could not safely read questions in ${repoPath}: ${err instanceof Error ? err.message : String(err)}`);
    });
  budget.check();
  if (data === undefined) return [];
  if (!Array.isArray(data?.questions)) throw new Error(`Malformed questions file in ${repoPath}: expected a questions array`);
  return data.questions.flatMap((q: Partial<PendingQuestion> | null, index: number): PendingQuestion[] => {
    if (!q || typeof q.id !== "string" || typeof q.agent !== "string" ||
        typeof q.question !== "string" || typeof q.timestamp !== "string" ||
        (q.status !== "pending" && q.status !== "acknowledged")) {
      throw new Error(`Malformed questions file in ${repoPath}: invalid row at index ${index}`);
    }
    if (!active.has(q.agent) || (!all && q.status !== "pending")) return [];
    return [{ ...q, id: cleanBrokerOutput(q.id), agent: cleanBrokerOutput(q.agent), question: cleanBrokerOutput(q.question),
      timestamp: cleanBrokerOutput(q.timestamp), repoPath, status: q.status }];
  });
}

async function readBrokerTeam(name: string, budget: BrokerLookupBudget) {
  const path = teamsPath();
  const content = await withPinnedDirectory(dirname(path), false, dir => readBoundedRegularFile(join(dir, basename(path)), 4 * 1024 * 1024, false, budget.reserve))
    .catch(err => { if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; throw err; });
  budget.check();
  const teams = content ? parseTeamsRegistry(content.text).teams : {};
  return Object.hasOwn(teams, name) ? teams[name] : undefined;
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

  if (request.op === "status" || request.op === "diff" || request.op === "merge-check") {
    const selected = await withReadBrokerLookup(deps.transferSignal, async signal => {
      const context = await verifyReadBrokerContext(ctx, op, deps, signal);
      if (!context.ok) return context.result;
      if (request.target === undefined) {
        const own = context.repos.find(repo => repo.path === context.repoPath)!;
        const { agents } = await context.readTargets([{ path: own.path, name: repoDisplayName(own), registryName: own.name }]);
        const agent = agents.find(record => record.storageDir === context.agentDir && record.id === ctx.agentId);
        return agent ? { agent, roots: context.repos.map(repo => repo.path) } : brokerFail("Error: cannot resolve the requesting agent's checkout");
      }
      const { agent, error } = await resolveReadBrokerTarget(context, request.target);
      return agent ? { agent, roots: context.repos.map(repo => repo.path) } : brokerFail(error ?? `Agent not found: ${request.target}`);
    });
    if (!("agent" in selected)) return selected;
    const result = await brokerGitInspection(selected.agent, request, deps.transferSignal, selected.roots);
    const stdout = cleanBrokerOutput(result.stdout);
    const stderr = cleanBrokerOutput(result.stderr);
    return Buffer.byteLength(stdout) <= MAX_STDOUT_BYTES ? { ...result, stdout, stderr }
      : brokerFail(`Error: read output exceeds ${MAX_STDOUT_BYTES} bytes`);
  }

  return withReadBrokerLookup(deps.transferSignal, async signal => {
    const context = await verifyReadBrokerContext(ctx, op, deps, signal);
    if (!context.ok) return context.result;
    const { budget } = context;
    let { repos } = context;
    if (request.op === "info" || request.op === "nickname") {
      const { agent, error } = await resolveReadBrokerTarget(context, request.target);
      if (!agent) return brokerFail(error ?? `Agent not found: ${request.target}`);
      if (!brokerAgentDirectory(agent)) return brokerFail("Error: cannot verify the resolved agent directory");
      if (request.op === "nickname") {
        return readSuccess(agent.meta.nickname === undefined ? "(no nickname set)" : cleanField(agent.meta.nickname, 256));
      }
      await observeAgentStates([agent], budget, signal, context.launchAliases);
      const prompt = agent.meta.prompt;
      const formattedPromptBytes = Buffer.byteLength(prompt) + (prompt.length - prompt.replaceAll("\n", "").length) * 14;
      if (formattedPromptBytes > MAX_STDOUT_BYTES) return brokerFail(`Error: read output exceeds ${MAX_STDOUT_BYTES} bytes`);
      return readSuccess(formatAgentInfo(cleanAgentDisplay(agent, MAX_STDOUT_BYTES)));
    }

    let selected: { name: string; peers: PeerAgentGroup[] } | undefined;
    if (request.op === "tree" && request.repo !== undefined) {
      const { selectListedRepo } = await import("./peer-listing");
      const found = context.findRepo(request.repo);
      const selection = await selectListedRepo(request.repo, found, request.noPeers);
      if (selection.error !== undefined) return brokerFail(cleanBrokerOutput(selection.error));
      if (!found.ok || !found.physical) {
        return readSuccess(formatAgentTree([], selection.repos, request.width, undefined, selection.peers, selection.name));
      }
      repos = [found.physical];
      selected = selection;
    }
    let manager: Agent | null = null;
    if (request.op === "state" && request.manager) {
      const { agent, error } = await resolveReadBrokerTarget(context, request.manager);
      if (!agent) return brokerFail(error ?? `Agent not found: ${request.manager}`);
      manager = agent;
    }
    const scope = manager ? repos.filter(repo => repo.path === manager!.repoPath) : repos;
    const { agents, errors } = await context.readTargets(scope.map(r => ({ path: r.path, name: repoDisplayName(r), registryName: r.name })));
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
    if (request.op === "roster") {
      const name = normalizeTeamName(request.team);
      const team = await readBrokerTeam(name, budget);
      if (!team) return brokerFail(`Error: team @${name} not found`);
      const byId = new Map(visible.map(agent => [agent.id, agent]));
      // The direct command may lazily prune. The broker filters a snapshot
      // for display and never mutates the team registry.
      const members = team.members.filter(id => byId.has(id));
      if (members.length > MAX_TREE_AGENTS) return brokerFail(`Error: roster output is limited to ${MAX_TREE_AGENTS} members`);
      const rosterAgents = members.map(id => byId.get(id)!);
      await observeAgentStates(rosterAgents, budget, signal, context.launchAliases);
      const display = new Map(rosterAgents.map(agent => [agent.id, { ...agent, repoName: cleanField(agent.repoName, 256) }]));
      return readSuccess(formatTeamRoster(name, members, display));
    }
    if (visible.length > MAX_TREE_AGENTS) return brokerFail(`Error: ${op} output is limited to ${MAX_TREE_AGENTS} agents`);
    const observed = manager ? collectManagedAgents(visible, manager).map(({ agent }) => agent) : visible;
    const observations = await observeAgentStates(observed, budget, signal, context.launchAliases);
    const stderr = request.verbose ? errors.map(({ error }) => `Warning: ${cleanBrokerOutput(error.slice(0, 1024))}`).join("\n") : "";
    if (request.op === "state") {
      return runBoundedGitRead({ deadlineMs: 4_000, maxBytes: 1024 * 1024 }, stateSpawnCtx.runner, signal,
        () => new Error("Timed out gathering state diagnostics"), async runner => {
          const rows = await gatherStateRows(repos, visible, manager, async agent => {
            const dir = brokerAgentDirectory(agent);
            const session = dir && await observations.resolveSession(agent);
            const panePid = session && dir ? await readBrokerAgentPanePid(session, dir, signal, context.launchAliases(agent)) : null;
            const claimed = /^\d+$/.test(agent.meta.claude_pid) ? Number(agent.meta.claude_pid) : 0;
            let claudePid: number | null = null;
            if (panePid && Number.isSafeInteger(claimed) && claimed > 1) {
              const parent = await brokerProcessParentCtx.fn(claimed, cmd => runner.runBounded(cmd));
              if (parent === panePid) claudePid = claimed;
            }
            const watchdogPid = agent.id === ctx.agentId && agent.repoPath === context.repoPath ? process.pid : null;
            return {
              id: agent.id, state: agent.state, age: agent.age, repo: agent.repoName, tmux_session: session || null,
              tmux_pane_pid: panePid, tmux_pane_alive: panePid === null ? null : true,
              claude_pid: claudePid, claude_alive: claudePid === null ? null : true,
              watchdog_pid: watchdogPid, watchdog_alive: watchdogPid === null ? null : true,
              unexpected_children: [],
            };
          }, 4);
          for (const group of rows) for (const row of group.rows) row.agent = cleanAgentDisplay(row.agent, 0);
          budget.check();
          return readSuccess(formatStateView(rows, null, request.json), stderr);
        });
    }
    const { readSystemCoordinatorListing } = await import("./coordinator");
    const { readPeerAgentGroups } = await import("./peer-listing");
    const peers = selected?.peers ?? await readPeerAgentGroups(request.noPeers);
    const coordinator = request.repo === undefined ? await readSystemCoordinatorListing() : undefined;
    return readSuccess(formatAgentTree(visible.map(agent => cleanAgentDisplay(agent, request.width)), repos,
      request.width, coordinator, peers, selected?.name), stderr);
  });
}

export const brokerProcessParentCtx = new InjectionContext(readProcessParent);
