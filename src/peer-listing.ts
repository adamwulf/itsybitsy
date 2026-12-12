import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { computeAge } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { readConnectedPeers, type CachedAgent } from "./peers/remote-agents";
import { cleanPeerName } from "./peers/store";
import { nestByManager, treeConnectors } from "./tui/agent-forest";
import { displayState } from "./tui/agent-tree";
import { getStateColors } from "./tui/color-scheme";
import { BOLD, DIM, RESET } from "./tui/colors";
import { fullyQualifiedAgentId } from "./tui/row-keys";

export async function readPeerAgentGroups(noPeers: boolean | undefined) {
  if (noPeers) return [];
  return (await readConnectedPeers()).flatMap(peer =>
    [...Map.groupBy(peer.agents, agent => agent.repo)].map(([repo, agents]) => ({
      peer: cleanPeerName(peer),
      repo,
      agents,
    })));
}

export type PeerAgentGroup = Awaited<ReturnType<typeof readPeerAgentGroups>>[number];

function peerAgentRows(agents: CachedAgent[], tree = false) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const { roots, children } = nestByManager(agents, {
    managerOf: agent => agent.manager ? byId.get(agent.manager) : undefined,
    createdEpoch: agent => agent.createdEpoch ?? 0,
    hidden: agent => tree && agent.agentType === REPO_COORDINATOR_TYPE,
  });
  const rows: { agent: CachedAgent; parent: number; depth: number; orphaned: boolean; age: string | null }[] = [];
  const stack = roots.toReversed().map(agent => ({ agent, parent: -1, depth: 0 }));
  while (stack.length) {
    const row = stack.pop()!;
    const { agent, depth } = row;
    const epoch = agent.createdEpoch;
    const age = epoch === undefined ? null : computeAge(Math.floor(Math.min(Date.now() / 1000, Math.max(0, epoch))));
    const orphaned = !!agent.manager && !byId.has(agent.manager);
    const parent = rows.push({ ...row, age, orphaned }) - 1;
    for (const child of (children.get(agent) ?? []).toReversed()) {
      stack.push({ agent: child, parent, depth: depth + 1 });
    }
  }
  return rows;
}

export function peerAgentJson(groups: PeerAgentGroup[]) {
  return groups.flatMap(({ peer, repo, agents }) => peerAgentRows(agents).map(({ agent, age, orphaned }) => ({
    id: agent.id,
    nickname: agent.nickname ?? null,
    state: agent.state,
    age,
    model: agent.model ?? null,
    worker: null,
    agentType: agent.agentType ?? null,
    manager: agent.manager ?? null,
    repo: agent.repoName ?? repo,
    repoPath: agent.repoPath ?? null,
    prompt: null,
    summary: agent.summary ?? null,
    orphaned,
    peer,
    address: fullyQualifiedAgentId(peer, repo, agent.id),
  })));
}

export function formatPeerAgentGroups(groups: PeerAgentGroup[], treeWidth?: number): string {
  if (!groups.length) return "";
  const colors = getStateColors();
  return groups.flatMap(({ peer, repo, agents }) => {
    const rows = peerAgentRows(agents, treeWidth !== undefined);
    if (!rows.length) return [];
    const connectors = treeWidth === undefined ? [] : treeConnectors(rows.map(row => row.parent), { capped: () => true });
    const lines = rows.map(({ agent, age, depth, orphaned }, i) => {
      const prefix = connectors[i] ?? "  ".repeat(Math.min(depth, 8));
      const address = fullyQualifiedAgentId(peer, repo, agent.id);
      const name = agent.nickname ? `${address} (${agent.nickname})` : address;
      const state = displayState(agent.state ?? "unknown");
      const color = Object.hasOwn(colors, state) ? colors[state] : DIM;
      const label = `${prefix}${orphaned ? "⚠ " : ""}${agent.icon || "●"} ${name}`;
      const tail = `${age ?? "—"}  ${agent.model ?? "—"}`;
      const summaryWidth = treeWidth === undefined ? 0 : treeWidth - visibleWidth(label + state + tail) - 6;
      const summary = agent.summary && summaryWidth > 0 ? `  ${truncateToWidth(agent.summary, summaryWidth)}` : "";
      return `${label}  ${color}${state}${RESET}  ${DIM}${tail}${RESET}${summary}`;
    });
    return [`${BOLD}${peer}/${repo}${RESET}`, ...lines].join("\n");
  }).join("\n\n");
}
