import { visibleWidth } from "@mariozechner/pi-tui";
import { computeAge } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { readConnectedPeers, type CachedAgent } from "./peers/remote-agents";
import { cleanPeerName } from "./peers/store";
import { nestByManager, treeConnectors } from "./tui/agent-forest";
import { displayState } from "./tui/agent-tree";
import { getStateColors } from "./tui/color-scheme";
import { BOLD, DIM, RESET } from "./tui/colors";
import { elideLeft } from "./tui/dialog-handler";
import { truncatePeerField } from "./tui/peer-repos";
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
    const lines = rows.flatMap(({ agent, age, depth, orphaned }, i) => {
      const prefix = connectors[i] ?? "  ".repeat(Math.min(depth, 8));
      const address = fullyQualifiedAgentId(peer, repo, agent.id);
      const addressLabel = `${prefix}${orphaned ? "⚠ " : ""}${agent.icon || "●"} ${address}`;
      const label = agent.nickname ? `${addressLabel} (${agent.nickname})` : addressLabel;
      const state = displayState(agent.state ?? "unknown");
      const color = (Object.hasOwn(colors, state) ? colors[state] : undefined) ?? DIM;
      const tail = `${age ?? "—"}  ${agent.model ?? "—"}`;
      if (treeWidth === undefined) return `${label}  ${color}${state}${RESET}  ${DIM}${tail}${RESET}`;

      const shownState = truncatePeerField(state, Math.min(16, treeWidth));
      const idWidth = visibleWidth(agent.id);
      const stateFits = !shownState || idWidth + visibleWidth(shownState) + 2 <= treeWidth;
      const stateColumn = stateFits && shownState ? `  ${color}${shownState}${RESET}` : "";
      const labelWidth = treeWidth - visibleWidth(stateColumn);
      const connectedAddress = prefix + address;
      const shownLabel = [label, addressLabel, connectedAddress, address].find(text => visibleWidth(text) <= labelWidth)
        ?? (idWidth === labelWidth ? agent.id : elideLeft(address, labelWidth));
      const summary = agent.summary ?? "";
      // Continue the connector when more siblings follow.
      const continuation = visibleWidth(connectedAddress) <= labelWidth
        ? prefix.replace(/├── $/, "│   ").replace(/└── $/, "    ") : "";
      const indent = continuation + "  ";
      const continuationLine = (body: string, tint: string, minWidth = 1) => {
        const lineIndent = visibleWidth(indent) + minWidth <= treeWidth ? indent : "";
        return `${lineIndent}${tint}${truncatePeerField(body, treeWidth - visibleWidth(lineIndent))}${RESET}`;
      };
      if (!stateFits) {
        const stateLine = continuationLine(`${shownState}  ${tail}`, color, visibleWidth(shownState));
        return summary ? [shownLabel, stateLine, continuationLine(summary, DIM)] : [shownLabel, stateLine];
      }

      const detailWidth = labelWidth - visibleWidth(shownLabel) - 2;
      const summaryFits = visibleWidth(tail) + 2 + visibleWidth(summary) <= detailWidth;
      const details = summary && summaryFits ? `${tail}  ${summary}` : tail;
      const shownDetails = detailWidth > 0 ? `  ${DIM}${truncatePeerField(details, detailWidth)}${RESET}` : "";
      const line = shownLabel + stateColumn + shownDetails;
      return !summary || summaryFits ? line : [line, continuationLine(summary, DIM)];
    });
    const header = `${peer}/${repo}`;
    return [`${BOLD}${treeWidth === undefined ? header : truncatePeerField(header, treeWidth)}${RESET}`, ...lines].join("\n");
  }).join("\n\n");
}
