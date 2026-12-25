import { visibleWidth } from "@mariozechner/pi-tui";
import { kernelSandboxStatus } from "./agent-cli";
import { buildAgentTree, flattenAgentTree, resolveAgentIcon, type Agent, type AgentMeta, type FlatEntry, type PendingQuestion } from "./agents";
import { repoDisplayName, type RepoEntry } from "./registry";
import { formatPeerAgentGroups, type PeerAgentGroup } from "./peer-listing";
import { resolvePathsConfig } from "./sandbox";
import { computeStateColWidth, displayState } from "./tui/agent-tree";
import { getStateColors } from "./tui/color-scheme";
import { BOLD, DIM, RESET } from "./tui/colors";

/** Icon for the system coordinator row in `ib list` and `ib tree`. */
export const SYSTEM_COORDINATOR_ICON = "⚙";

export function formatAgentPathPolicy(meta: Pick<AgentMeta, "paths" | "sandbox"> & Partial<Pick<AgentMeta, "model">>): string[] {
  const lines = [`Sandbox:      ${kernelSandboxStatus(meta)}`];
  if (!meta.paths) {
    lines.push("Paths:        none (worktree and runtime roots only)");
    return lines;
  }
  const paths = resolvePathsConfig(meta.paths);
  lines.push("Paths:");
  for (const [label, entries] of [["read-only", paths.allowRead], ["read+write", paths.allowWrite], ["deny", paths.deny]] as const) {
    lines.push(`  ${label}:`);
    if (!entries.length) lines.push("    (none)");
    for (const entry of entries) lines.push(`    - ${entry}`);
  }
  return lines;
}

export function formatAgentInfo(agent: Agent): string {
  const m = agent.meta;
  return [
    `Agent:        ${agent.id}`,
    `Repo:         ${agent.repoName} (${agent.repoPath})`,
    `State:        ${agent.state}`,
    `Model:        ${m.model}`,
    `Agent Type:   ${m.agentType ?? (m.worker ? "worker" : "manager")}`,
    `Worker:       ${m.worker}`,
    `Manager:      ${m.manager ?? "none"}`,
    `Created:      ${m.created}`,
    `Age:          ${agent.age}`,
    `Tmux session: ${m.tmux_session || "none"}`,
    `Worktree:     ${m.worktree}`,
    `Archived:     ${agent.archived}`,
    ...formatAgentPathPolicy(m),
    `Prompt:       ${m.prompt.replace(/\n/g, "\n              ")}`,
  ].join("\n");
}

export function formatAgentTree(
  agents: Agent[],
  repos: RepoEntry[],
  terminalWidth: number,
  coordinator?: { state: string; age: string; model: string },
  peers: PeerAgentGroup[] = [],
): string {
  const remote = formatPeerAgentGroups(peers, terminalWidth);
  if (repos.length === 0) {
    // A peer's repo coordinator is hidden here, so peers can have no row to show.
    return remote || (peers.length ? "No agents found." : "No repos registered. Use 'ib add <path>' to add one.");
  }
  const flat = flattenAgentTree(buildAgentTree(agents), repos.map(r => ({ name: repoDisplayName(r), path: r.path })), coordinator);
  if (flat.length === 0) {
    return remote || (repos.length === 1 ? `No agents found in ${repoDisplayName(repos[0]!)}.` : "No agents found across registered repos.");
  }

  type AgentEntry = Extract<FlatEntry, { kind: "agent" }>;
  const rowByEntry = new Map<AgentEntry, { prefix: string; state: string; age: string; model: string }>();
  let maxPrefix = 0, maxAge = 0, maxModel = 0;
  const coordinatorPrefix = `${SYSTEM_COORDINATOR_ICON} @system`;
  if (coordinator) {
    maxPrefix = visibleWidth(coordinatorPrefix);
    maxAge = coordinator.age.length;
    maxModel = coordinator.model.length;
  }
  for (const entry of flat) {
    if (entry.kind !== "agent") continue;
    const orphaned = entry.agent.orphaned ? "⚠ " : "";
    const icon = resolveAgentIcon(entry.agent.meta);
    const prefix = `${entry.connector}${orphaned}${icon} ${entry.agent.id}`;
    const row = { prefix, state: displayState(entry.agent.state), age: entry.agent.age, model: entry.agent.meta.model };
    rowByEntry.set(entry, row);
    maxPrefix = Math.max(maxPrefix, visibleWidth(prefix));
    maxAge = Math.max(maxAge, row.age.length);
    maxModel = Math.max(maxModel, row.model.length);
  }
  const maxState = computeStateColWidth(flat);
  const promptWidth = Math.max(20, terminalWidth - maxPrefix - maxState - maxAge - maxModel - 8);
  const colors = getStateColors();
  const lines: string[] = [];
  let sawRepo = false;
  for (const entry of flat) {
    if (entry.kind === "system-coordinator") {
      const state = displayState(entry.state);
      const paddedPrefix = coordinatorPrefix + " ".repeat(maxPrefix - visibleWidth(coordinatorPrefix));
      lines.push([paddedPrefix, `${(colors[state] ?? DIM)}${state.padEnd(maxState)}${RESET}`, entry.age.padEnd(maxAge), (entry.model ?? "").padEnd(maxModel), "System coordinator"].join("  "));
    } else if (entry.kind === "repo-header") {
      if (sawRepo || coordinator) lines.push("");
      sawRepo = true;
      lines.push(`${BOLD}${entry.repoName}${RESET}  ${DIM}→  ${entry.repoPath}${RESET}`);
      if (!entry.hasAgents) lines.push(`  ${DIM}(no agents)${RESET}`);
    } else if (entry.kind === "agent") {
      const row = rowByEntry.get(entry)!;
      const paddedPrefix = row.prefix + " ".repeat(maxPrefix - visibleWidth(row.prefix));
      const color = colors[row.state] ?? DIM;
      const prompt = (entry.agent.meta.summary ?? entry.agent.meta.prompt).slice(0, promptWidth).replace(/\n/g, " ");
      const archived = entry.agent.archived ? ` ${DIM}[archived]${RESET}` : "";
      lines.push([paddedPrefix, `${color}${row.state.padEnd(maxState)}${RESET}`, row.age.padEnd(maxAge), row.model.padEnd(maxModel), prompt + archived].join("  "));
    }
  }
  return [lines.join("\n"), remote].filter(Boolean).join("\n\n");
}

export async function formatQuestions(repos: RepoEntry[], all: boolean, read: (repo: RepoEntry) => Promise<PendingQuestion[]>): Promise<string> {
  if (!repos.length) return "No repos registered.";
  const lines: string[] = [];
  for (const repo of repos) {
    for (const q of await read(repo)) {
      const acknowledged = q.status === "acknowledged" ? " [acknowledged]" : "";
      lines.push(`[${repo.name}] ${q.agent} (${q.id})${acknowledged}`, `  ${q.question}`, `  ${q.timestamp}`, "");
    }
  }
  return lines.length ? lines.join("\n") : all ? "No questions yet." : "No pending questions";
}

export function formatTeamRoster(name: string, members: string[], agents: Map<string, Agent>): string {
  if (!members.length) return `@${name} (0 members)`;
  const lines = [`@${name} (${members.length} members):`];
  for (const id of members) {
    const agent = agents.get(id);
    lines.push(agent ? `  ${id}  ${agent.repoName}  ${agent.state}` : `  ${id}`);
  }
  return lines.join("\n");
}
