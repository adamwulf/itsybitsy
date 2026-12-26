import { visibleWidth } from "@mariozechner/pi-tui";
import { computeAge } from "./agents";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import { filterRows, type ListOptions } from "./list-command";
import type { AgentState } from "./parse-state";
import { readConnectedPeers, type CachedAgent } from "./peers/remote-agents";
import { cleanPeerName } from "./peers/store";
import { repoDisplayName, repoResolutionError, type RepoEntry, type RepoResolution } from "./registry";
import { nestByManager, treeConnectors } from "./tui/agent-forest";
import { displayState } from "./tui/agent-tree";
import { getStateColors } from "./tui/color-scheme";
import { BOLD, DIM, RESET } from "./tui/colors";
import { elideLeft } from "./tui/dialog-handler";
import { truncatePeerField } from "./tui/peer-repos";
import { fullyQualifiedAgentId } from "./tui/row-keys";

/** `repoName` keeps the groups of one repo, matched by registry name ignoring case, as everywhere else. */
export async function readPeerAgentGroups(noPeers: boolean | undefined, repoName?: string) {
  if (noPeers) return [];
  const wanted = repoName?.toLowerCase();
  return (await readConnectedPeers()).flatMap(peer =>
    [...Map.groupBy(peer.agents, agent => agent.repo)].map(([repo, agents]) => ({
      peer: cleanPeerName(peer),
      repo,
      agents,
    }))).filter(({ repo }) => wanted === undefined || repo.toLowerCase() === wanted);
}

export type PeerAgentGroup = Awaited<ReturnType<typeof readPeerAgentGroups>>[number];

/** What `--repo` lists: the registered repo and the peers' repos with its registry
 * name. A repo that only a peer has is selected by that name, and `repos` is empty.
 * Only its agents make a peer's repo known here, so one without agents is not found. */
export async function selectListedRepo(key: string, resolved: RepoResolution, noPeers: boolean | undefined): Promise<
  { error: string } | { error?: undefined; name: string; repos: RepoEntry[]; peers: PeerAgentGroup[] }> {
  if (!resolved.ok && resolved.reason === "ambiguous") return { error: repoResolutionError(key, resolved) };
  const peers = await readPeerAgentGroups(noPeers, resolved.ok ? resolved.repo.name : key.trim());
  if (!resolved.ok && !peers.length) return { error: repoResolutionError(key, resolved) };
  return resolved.ok
    ? { name: repoDisplayName(resolved.repo), repos: [resolved.repo], peers }
    : { name: peers[0]!.repo, repos: [], peers };
}

/** Whether `ib list --status` lists an agent in `state`: by the state the listing shows,
 * so `running` includes `unknown`, which it shows as running. `unknown` lists only those. */
export function matchesStatus(state: string | undefined, status: AgentState | undefined): boolean {
  const known = state ?? "unknown";
  return status === undefined || known === status || displayState(known) === status;
}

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

/** The rows of one peer repo in `ib list`. The filter runs on the nested rows, so an
 * agent whose manager is left out is not marked orphaned. */
function listedPeerRows(agents: CachedAgent[], status: AgentState | undefined) {
  return filterRows(peerAgentRows(agents), ({ agent }) => matchesStatus(agent.state, status));
}

export function peerAgentJson(groups: PeerAgentGroup[], status?: AgentState) {
  return groups.flatMap(({ peer, repo, agents }) => listedPeerRows(agents, status).map(({ agent, age, orphaned }) => ({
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

/** `status` and `showEmpty` are for the `ib list` form only; `ib tree`, which gives `treeWidth`, has no such flags. */
export function formatPeerAgentGroups(
  groups: PeerAgentGroup[], treeWidth?: number, { status, showEmpty }: Pick<ListOptions, "status" | "showEmpty"> = {},
): string {
  if (!groups.length) return "";
  const colors = getStateColors();
  return groups.flatMap(({ peer, repo, agents }) => {
    const rows = treeWidth === undefined ? listedPeerRows(agents, status) : peerAgentRows(agents, true);
    if (!rows.length && !(status && showEmpty)) return [];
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
      const stateWidth = visibleWidth(shownState);
      const stateOnNextLine = stateWidth > 0 && visibleWidth(address) + stateWidth + 2 > treeWidth;
      const stateColumn = shownState ? `${color}${shownState}${RESET}` : "";
      const labelWidth = stateOnNextLine || !stateColumn ? treeWidth : treeWidth - stateWidth - 2;
      const connectedAddress = prefix + address;
      const shownLabel = [label, addressLabel, connectedAddress, address].find(text => visibleWidth(text) <= labelWidth)
        ?? (visibleWidth(agent.id) === labelWidth ? agent.id : elideLeft(address, labelWidth));

      // Continue the connector when more siblings follow.
      const continuation = visibleWidth(connectedAddress) <= labelWidth
        ? prefix.replace(/├── $/, "│   ").replace(/└── $/, "    ") : "";
      const indent = continuation + "  ";
      const stateIndent = visibleWidth(indent) + stateWidth <= treeWidth ? indent : "";
      const line = stateOnNextLine ? stateIndent + stateColumn : shownLabel + (stateColumn ? `  ${stateColumn}` : "");

      const summary = agent.summary ?? "";
      const detailWidth = treeWidth - visibleWidth(line) - 2;
      const summaryFits = visibleWidth(tail) + 2 + visibleWidth(summary) <= detailWidth;
      const details = summary && summaryFits ? `${tail}  ${summary}` : tail;
      const shownDetails = detailWidth > 0 ? `  ${DIM}${truncatePeerField(details, detailWidth)}${RESET}` : "";
      const output = stateOnNextLine ? [shownLabel, line + shownDetails] : [line + shownDetails];
      if (summary && !summaryFits) {
        const summaryIndent = visibleWidth(indent) < treeWidth ? indent : "";
        output.push(`${summaryIndent}${DIM}${truncatePeerField(summary, treeWidth - visibleWidth(summaryIndent))}${RESET}`);
      }
      return output;
    });
    if (!rows.length) lines.push(`  ${DIM}(no ${status} agents)${RESET}`);
    const header = `${peer}/${repo}`;
    return [`${BOLD}${treeWidth === undefined ? header : truncatePeerField(header, treeWidth)}${RESET}`, ...lines].join("\n");
  }).join("\n\n");
}
