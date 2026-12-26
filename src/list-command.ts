import { buildAgentTree, collectManagedAgents, detectAgentStates, readAllAgents, resolveAgentIcon, type Agent } from "./agents";
import type { IbCommandResult } from "./ib-commands";
import type { AgentState } from "./parse-state";
import type { PeerAgentGroup } from "./peer-listing";
import { listRepos, repoDisplayName, resolveRepo, type RepoEntry } from "./registry";
import { sameRepoPath } from "./repo-identity";
import { resolveAgentTarget } from "./resolve-target";

export interface ListOptions {
  manager?: string;
  /** Name, nickname or path of the one repo to list, here and on connected peers. */
  repo?: string;
  json: boolean;
  verbose: boolean;
  noPeers?: boolean;
  /** Only agents shown in this state (see `matchesStatus`), and only repos that have one. */
  status?: AgentState;
  /** With `status`, also the repos without a match. */
  showEmpty?: boolean;
}

/** The rows `keep` accepts, from rows in depth-first order. A kept row moves up one
 * level for each ancestor left out, so it is never indented beneath an unrelated row. */
export function filterRows<T extends { depth: number }>(rows: T[], keep: (row: T) => boolean): T[] {
  const ancestors: { depth: number; kept: boolean }[] = [];
  return rows.flatMap((row) => {
    while (ancestors.length > 0 && ancestors.at(-1)!.depth >= row.depth) ancestors.pop();
    const leftOut = ancestors.filter((ancestor) => !ancestor.kept).length;
    const kept = keep(row);
    ancestors.push({ depth: row.depth, kept });
    return kept ? [{ ...row, depth: row.depth - leftOut }] : [];
  });
}

/** Collect non-archived rows from the drawn tree. Manager listings use collectManagedAgents. */
export function collectAgents(
  agent: Agent,
  depth: number,
  managerFilter: string | null,
  result: { agent: Agent; depth: number }[],
): void {
  if (agent.archived) return;
  if (managerFilter) {
    if (agent.meta.manager !== managerFilter && agent.id !== managerFilter) return;
  }
  result.push({ agent, depth });
  for (const child of agent.children) {
    collectAgents(child, depth + 1, managerFilter, result);
  }
}

export async function listAgents(options: ListOptions, cwd: string): Promise<IbCommandResult> {
  const fail = (stderr: string): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr });
  const { readPeerAgentGroups, selectListedRepo, matchesStatus, peerAgentJson, formatPeerAgentGroups } = await import("./peer-listing");
  const { status } = options;
  const registered = await listRepos();
  // A manager is a local agent, so its listing has no peers.
  const noPeers = options.noPeers || options.manager !== undefined;
  let repos = registered;
  let selected: RepoEntry | undefined;
  let peers: PeerAgentGroup[];
  if (options.repo === undefined) {
    peers = await readPeerAgentGroups(noPeers);
  } else {
    const selection = await selectListedRepo(options.repo, resolveRepo(options.repo, registered, cwd), noPeers);
    if (selection.error !== undefined) return fail(selection.error);
    ({ repos, peers } = selection);
    selected = repos[0];
  }
  let manager: Agent | null = null;
  if (options.manager !== undefined) {
    // With --repo, only that repo is searched, whichever repo the caller is in.
    const resolved = await resolveAgentTarget(options.manager, repos, selected?.path ?? cwd, "local-agent");
    if (!resolved.agent) {
      const notFound = `Agent not found: ${options.manager}`;
      const error = resolved.error ?? notFound;
      if (!selected) return fail(error);
      // The resolver sees one repo here, so it calls the other registered repos unknown.
      const named = options.manager.startsWith("@")
        ? resolveRepo(options.manager.slice(1).split("/")[0]!, registered, cwd) : undefined;
      const namesOtherRepo = named?.ok && named.repo !== selected;
      return fail(namesOtherRepo || error === notFound ? `${notFound} in repo ${repoDisplayName(selected)}` : error);
    }
    manager = resolved.agent;
  }

  if (repos.length === 0 && peers.length === 0) {
    return { ok: true, exitCode: 0, stdout: "No repos registered. Use 'ib add <path>' to add one.", stderr: "" };
  }

  const { agents, errors } = repos.length
    ? await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false)
    : { agents: [], errors: [] };
  const stderr = options.verbose ? errors.map((err) => `Warning: ${err.error}`).join("\n") : "";
  // Listing only observes agent state.
  await detectAgentStates(agents, { reap: false });
  const roots = buildAgentTree(agents);
  // The system coordinator belongs to no repo, so a repo listing omits it; a manager listing is about that manager's team.
  const { readSystemCoordinatorListing } = await import("./coordinator");
  const system = manager || options.repo !== undefined || !repos.length ? null : await readSystemCoordinatorListing();
  const coordinator = system && matchesStatus(system.state, status) ? system : null;
  const withStatus = (rows: { agent: Agent; depth: number }[]) => filterRows(rows, ({ agent }) => matchesStatus(agent.state, status));

  if (options.json) {
    const rows = manager ? collectManagedAgents(agents, manager) : [];
    if (!manager) for (const root of roots) collectAgents(root, 0, null, rows);
    const jsonData = withStatus(rows).map(({ agent: a }) => ({
      id: a.id,
      nickname: a.meta.nickname ?? null,
      state: a.state,
      age: a.age,
      model: a.meta.model,
      worker: a.meta.worker,
      agentType: a.meta.agentType ?? null,
      manager: a.meta.manager ?? null,
      repo: a.repoName,
      repoPath: a.repoPath,
      prompt: a.meta.prompt,
      summary: a.meta.summary ?? null,
      orphaned: a.orphaned ?? false,
    }));
    if (coordinator) {
      jsonData.unshift({
        id: coordinator.id,
        nickname: null,
        state: coordinator.state,
        age: coordinator.age,
        model: coordinator.model,
        worker: null,
        agentType: "system-coordinator",
        manager: null,
        repo: null,
        repoPath: null,
        prompt: "",
        summary: null,
        orphaned: false,
      } as unknown as (typeof jsonData)[number]);
    }
    return { ok: true, exitCode: 0, stdout: JSON.stringify([...jsonData, ...peerAgentJson(peers, status)], null, 2), stderr };
  }

  const { BOLD, DIM, RESET } = await import("./tui/colors");
  const { displayState } = await import("./tui/agent-tree");
  const { getStateColors } = await import("./tui/color-scheme");
  const stateColors = getStateColors();
  const managedRows = manager ? collectManagedAgents(agents, manager) : [];
  const lines: string[] = [];
  if (coordinator) {
    const { SYSTEM_COORDINATOR_ICON } = await import("./read-command-format");
    const state = displayState(coordinator.state);
    const model = coordinator.model ? `  ${DIM}${coordinator.model}${RESET}` : "";
    lines.push(`${BOLD}System${RESET}`);
    lines.push(`${SYSTEM_COORDINATOR_ICON} ${coordinator.id}  ${stateColors[state] ?? DIM}${state}${RESET}  ${coordinator.age}${model}`);
  }

  for (const repo of repos) {
    const name = repoDisplayName(repo);
    let rows: { agent: Agent; depth: number }[] = [];
    if (manager) {
      if (sameRepoPath(repo.path, manager.repoPath)) rows = managedRows;
    } else {
      const repoRoots = roots.filter((agent) => agent.repoName === name && !agent.archived);
      for (const root of repoRoots) collectAgents(root, 0, null, rows);
    }
    rows = withStatus(rows);
    if (status && rows.length === 0 && !options.showEmpty) continue;

    if (lines.length > 0) lines.push("");
    lines.push(`${BOLD}${name}${RESET}  ${DIM}→  ${repo.path}${RESET}`);
    if (rows.length === 0) {
      lines.push(`  ${DIM}(no ${status ? `${status} ` : ""}agents)${RESET}`);
    }
    for (const { agent, depth } of rows) {
      const indent = "  ".repeat(depth);
      const icon = resolveAgentIcon(agent.meta);
      const state = displayState(agent.state);
      const colorCode = stateColors[state] ?? DIM;
      const orphanMark = agent.orphaned ? "⚠ " : "";
      const mgr = agent.meta.manager ? `  ${DIM}mgr:${agent.meta.manager.slice(-8)}${RESET}` : "";
      const nameLabel = agent.meta.nickname
        ? `${agent.meta.nickname} ${DIM}(${agent.id})${RESET}`
        : agent.id;
      lines.push(`${indent}${orphanMark}${icon} ${nameLabel}  ${colorCode}${state}${RESET}  ${agent.age}  ${DIM}${agent.meta.model}${RESET}${mgr}`);
    }
  }
  const stdout = [lines.join("\n"), formatPeerAgentGroups(peers, undefined, options)].filter(Boolean).join("\n\n");
  // A status that no agent has can leave nothing to print.
  const none = status ? `No ${status} agents found.` : "";
  return { ok: true, exitCode: 0, stdout: stdout || none, stderr };
}
