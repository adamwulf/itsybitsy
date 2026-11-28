import { buildAgentTree, collectManagedAgents, detectAgentStates, readAllAgents, resolveAgentIcon, type Agent } from "./agents";
import type { IbCommandResult } from "./ib-commands";
import { listRepos, repoDisplayName } from "./registry";
import { sameRepoPath } from "./repo-identity";
import { resolveAgentTarget } from "./resolve-target";

export interface ListOptions {
  /** An empty string represents a supplied manager flag with no address. */
  manager?: string;
  json: boolean;
  verbose: boolean;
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
  const repos = await listRepos();
  let manager: Agent | null = null;
  if (options.manager !== undefined) {
    if (options.manager === "") {
      return { ok: false, exitCode: 1, stdout: "", stderr: "Usage: ib <command> <agent-id>" };
    }
    const resolved = await resolveAgentTarget(options.manager, repos, cwd);
    if (!resolved.agent) {
      return { ok: false, exitCode: 1, stdout: "", stderr: resolved.error ?? `Agent not found: ${options.manager}` };
    }
    manager = resolved.agent;
  }

  if (repos.length === 0) {
    return { ok: true, exitCode: 0, stdout: "No repos registered. Use 'ib add <path>' to add one.", stderr: "" };
  }

  const { agents, errors } = await readAllAgents(repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })), false);
  const stderr = options.verbose ? errors.map((err) => `Warning: ${err.error}`).join("\n") : "";
  // Listing only observes agent state.
  await detectAgentStates(agents, { reap: false });
  const roots = buildAgentTree(agents);

  if (options.json) {
    const rows = manager ? collectManagedAgents(agents, manager) : [];
    if (!manager) for (const root of roots) collectAgents(root, 0, null, rows);
    const jsonData = rows.map(({ agent: a }) => ({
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
    return { ok: true, exitCode: 0, stdout: JSON.stringify(jsonData, null, 2), stderr };
  }

  const { BOLD, DIM, RESET } = await import("./tui/colors");
  const { displayState } = await import("./tui/agent-tree");
  const { getStateColors } = await import("./tui/color-scheme");
  const stateColors = getStateColors();
  const managedRows = manager ? collectManagedAgents(agents, manager) : [];
  const lines: string[] = [];

  for (const repo of repos) {
    const name = repoDisplayName(repo);

    if (lines.length > 0) lines.push("");
    lines.push(`${BOLD}${name}${RESET}  ${DIM}→  ${repo.path}${RESET}`);

    let rows: { agent: Agent; depth: number }[] = [];
    if (manager) {
      if (sameRepoPath(repo.path, manager.repoPath)) rows = managedRows;
    } else {
      const repoRoots = roots.filter((agent) => agent.repoName === name && !agent.archived);
      for (const root of repoRoots) collectAgents(root, 0, null, rows);
    }
    if (rows.length === 0) {
      lines.push(`  ${DIM}(no agents)${RESET}`);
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
  return { ok: true, exitCode: 0, stdout: lines.join("\n"), stderr };
}
