/**
 * InfoPanelComponent — displays details for the currently selected agent or repo header.
 * The Default Agent Type and Merge Base rows in repo-info mode are interactive
 * when this panel has focus (Space cycles the type or opens the branch picker,
 * Backspace/Delete clears).
 */

import type { Component } from "@mariozechner/pi-tui";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import type { Agent, FlatEntry, RemoteEntry } from "../agents";
import { peerLinkStateText } from "./peers-dialog";
import {
  agentProcessLights, PATHS_ENTRY_SEPARATOR, PATHS_LINE_LABELS, type AgentProbe, type GitStatusProbe, type ProcessDetails,
} from "../agent-probe";
import type { RepoHealthReport } from "../health-check";
import { getStateColors } from "./color-scheme";
import { displayState } from "./agent-tree";
import { wrapLines, padLines } from "./wrap";
import { RESET, BOLD, DIM, DIM_GRAY, GREEN, RED, YELLOW } from "./colors";
import type { WorktreeCleanliness } from "../git-status";
import { resolveDefaultAgentType } from "./default-agent-type";
import { NotesEditorComponent } from "./notes-editor";
import { _formatTimestamp } from "../agent-lifecycle";
import { cliDisplayName, kernelSandboxStatus, metadataCli } from "../agent-cli";
import { resolvePathsConfig, type PathsConfig } from "../sandbox";
import { FALLBACK_MACHINE_NAME } from "../machine-name";
import { DEFAULT_MERGE_BASE, mergeBaseHashLabel } from "../merge-base";
import { fullyQualifiedAgentId, localAgentKey } from "./row-keys";
import { truncatePeerField } from "./peer-repos";
import { cleanPeerName } from "../peers/store";

/**
 * Team-mode payload for the info panel (SPEC §17.3c). Parallel to the
 * `isSystemCoordinatorSelected` / `selectedRepoHeader` modes — the dashboard's
 * selection-sync populates this from the `Team` record on a team-anchor
 * selection and clears it to `null` otherwise. Holds exactly the data the team
 * render branch shows.
 */
export interface SelectedTeamInfo {
  /** Bare team name (no `@`). */
  name: string;
  /** `Team.created_epoch` — epoch SECONDS (§16.2). */
  createdEpoch: number;
  /** `Team.created_by` — an agent id, an `@`-sentinel, or `""` (a human). */
  createdBy: string;
  /** Live member count (`Team.members.length`). */
  memberCount: number;
}

/** Sub-field within the Info panel that has focus when the panel is focused. */
export type InfoSubField = "default-type" | "merge-base" | "notes";

/** The process lights as the panel draws them: each true (green), false (red) or null (unknown, grey). */
type LightValues = ProcessDetails & { cli: boolean | null; watchdog: boolean | null; tmux: boolean | null };

/** Every light unknown: a remote agent's before its first probe answers, and after a failed one. */
const UNKNOWN_LIGHTS: LightValues = { cli: null, watchdog: null, tmux: null };

/** The CLI light's label for an agent's model: its CLI's name, or `Agent` when the model names no known CLI. */
function cliLightLabel(model: unknown): string {
  // `claude_pid` holds the agent CLI's PID whichever CLI it is (codex and agy
  // spawns write it too), so only the label follows the model's CLI. An
  // unparseable model has no known CLI and gets a generic label.
  const cli = metadataCli(model);
  return cli ? cliDisplayName(cli) : "Agent";
}

/**
 * What the agent panel shows, as plain data. A local `Agent` and a peer's
 * agent each build one, so both share one renderer and neither is ever built
 * as the other's type.
 */
interface AgentInfoFields {
  /** Drawn lines above Full id: the process lights and Git Status, under the Machine line for a remote agent. */
  status: string[];
  fullId: string;
  type: string;
  model: string;
  /** Drawn lines below Model: Sandbox and Paths. */
  policy: string[];
  nickname: string | null;
  /** The manager the agent names but its tree does not have, and why; null when it has none or it is found. */
  orphan: { manager: string; reason: "archived" | "not found" } | null;
  /** The summary, else the prompt; empty shows no Summary section. */
  summary: string;
}

export class InfoPanelComponent implements Component {
  agent: Agent | null = null;
  /** This machine's name, as the Agents tree's: the first segment of the "Full id:" row. */
  machineName: string = FALLBACK_MACHINE_NAME;
  /**
   * The selected remote row (SPEC §20.5): a remote agent or a remote-only repo header.
   * The dashboard's selection sync sets it, and
   * clears it on any local or empty selection. It is never an `Agent`: a
   * remote agent's lights, Git Status and Paths come from `remoteProbe`,
   * its Sandbox from the row.
   */
  remote: RemoteEntry | null = null;
  /**
   * The selected remote agent's lights, watchdog PID, Git Status and paths
   * from its machine's last `agent-probe` answer (SPEC §20.5). Null, every
   * light grey and `Paths: unknown`, before the first answer and after a
   * failed probe. The dashboard resets it on every selection change, as it
   * resets the local git fields.
   */
  remoteProbe: AgentProbe | null = null;
  isSystemCoordinatorSelected = false;
  systemCoordinatorModel?: string;
  /**
   * Team mode (§17.3c): when set, the render branch shows team metadata. The
   * dashboard's selection-sync sets this on a team-anchor selection and clears
   * it to `null` on any non-team / no selection (parallel to
   * `isSystemCoordinatorSelected` / `selectedRepoHeader`).
   */
  selectedTeam: SelectedTeamInfo | null = null;
  selectedRepoHeader: string | null = null;
  selectedRepoPath: string | null = null;
  allAgents: FlatEntry[] = [];
  healthReport: RepoHealthReport | undefined = undefined;
  /** Set of live tmux session names — used to render the agent's tmux stoplight. */
  liveTmuxSessions: Set<string> = new Set();
  tmuxPanePids: ReadonlyMap<string, number> = new Map();
  /**
   * Cleanliness of the SELECTED agent's worktree — drives the "Git Status"
   * stoplight below Tmux (green = clean, yellow = uncommitted work). The
   * dashboard probes it on selection change and on a periodic tick
   * (`refreshGitStatus`) and resets it to `null` (unknown, grey) whenever the
   * selection changes, so a stale answer never shows for a different agent.
   */
  gitCleanliness: WorktreeCleanliness = null;
  /** Short HEAD hash, refreshed and cleared alongside gitCleanliness. */
  gitHead: string | null = null;
  /**
   * Commits on the worktree's HEAD since its merge base with the parent
   * agent's branch (or the repo's merge base branch with no parent). Refreshed and cleared alongside
   * gitCleanliness; shown inside the HEAD parentheses.
   */
  gitCommitCount: number | null = null;
  /**
   * Full hash of the selected repo's merge base branch (SPEC §8.11). Null,
   * with no row drawn, until probed and when the repo has no such branch.
   */
  repoMainHead: string | null = null;
  /** The selected repo's merge base branch (SPEC §3.8), `main` unless one is set. */
  repoMergeBase: string = DEFAULT_MERGE_BASE;
  /** The selected repo's coordinator agent, if any — drives the repo-info stoplights. */
  repoCoordinatorAgent: Agent | null = null;
  /** The currently saved default agent type for the selected repo, if any. */
  selectedRepoDefaultAgentType: string | undefined = undefined;
  /** Spawnable agent type names the cycle field can choose from. */
  availableAgentTypes: string[] = [];
  /** Whether this panel has focus (drives Default Agent Type sub-field styling). */
  focused = false;
  /** Which sub-field is focused when the panel is focused (repo-info mode only). */
  subField: InfoSubField = "default-type";
  /** Notes editor instance — owns its own TextBuffer; dashboard drives it. */
  notesEditor = new NotesEditorComponent();
  displayHeight = 5;

  invalidate(): void {}

  render(width: number): string[] {
    if (this.remote) {
      return this.renderRemoteInfo(this.remote, width);
    }
    if (this.agent) {
      return this.renderAgentInfo(width);
    }
    if (this.selectedTeam) {
      return this.renderTeamInfo(width);
    }
    if (this.isSystemCoordinatorSelected) {
      const lines = ["System Coordinator"];
      if (this.systemCoordinatorModel) lines.push(this.systemCoordinatorModel);
      return padLines(lines.map(line => truncateToWidth(`${DIM}${line}${RESET}`, width, "")), this.displayHeight);
    }
    if (this.selectedRepoHeader) {
      return this.renderRepoInfo(width);
    }
    return padLines([truncateToWidth(`${DIM}No selection${RESET}`, width, "")], this.displayHeight);
  }

  /** A local agent's process lights, computed on this machine (agentProcessLights). */
  private renderStoplights(agent: Agent, width: number, labelPrefix = ""): string[] {
    const pid = this.tmuxPanePids.get(agent.meta.tmux_session);
    return this.renderLights(agentProcessLights(agent, this.liveTmuxSessions, pid), cliLightLabel(agent.meta.model), width, labelPrefix);
  }

  /**
   * The process lights, one per line, local and remote: green
   * for true, red for false, grey for null (unknown). `labelPrefix` is the
   * repo header's `Coord `. Each `(PID <pid>)` suffix is dim, like the
   * panel's field labels, and starts in one column: every label with a PID
   * is padded to the widest of them.
   */
  private renderLights(lights: LightValues, cliLabel: string, width: number, labelPrefix = ""): string[] {
    const color = (alive: boolean | null) => alive === null ? DIM_GRAY : alive ? GREEN : RED;
    const rows: { alive: boolean | null; label: string; pid: number | undefined }[] = [
      { alive: lights.cli, label: cliLabel, pid: lights.cliPid },
      { alive: lights.watchdog, label: "Watchdog", pid: lights.watchdogPid },
      { alive: lights.tmux, label: "Tmux", pid: lights.tmuxPanePid },
      ...(lights.proxyPid === undefined ? [] : [
        { alive: lights.proxy ?? null, label: "Sandbox proxy", pid: lights.proxyPid },
      ]),
    ];
    const pidColumn = Math.max(0, ...rows.filter((r) => r.pid !== undefined).map((r) => visibleWidth(r.label)));
    return rows.map(({ alive, label, pid }) => {
      const suffix = pid === undefined ? "" : `${" ".repeat(pidColumn - visibleWidth(label))} ${DIM}(PID ${pid})${RESET}`;
      return truncateToWidth(`${color(alive)}●${RESET} ${labelPrefix}${label}${suffix}`, width, "");
    });
  }

  /**
   * The Git Status light, local and remote — green when the worktree has no
   * uncommitted work, yellow when it does, grey while unknown (not probed
   * yet, worktree gone, or not a git directory; null for a remote agent not
   * probed yet). The short HEAD hash and the commit count follow in
   * parentheses when known. Agent mode only: the repo-info coordinator
   * stoplights don't carry it because the dashboard only probes the
   * selected agent's worktree.
   */
  private renderGitStatus(git: GitStatusProbe | null, width: number): string {
    const gitColor = git?.cleanliness === "clean"
      ? GREEN
      : git?.cleanliness === "dirty"
        ? YELLOW
        : DIM_GRAY;
    const count = git?.commits ?? null;
    const commits = count === null ? "" : `, ${count} commit${count === 1 ? "" : "s"}`;
    const gitHead = git?.head ? ` (${git.head}${commits})` : "";
    return truncateToWidth(`${gitColor}●${RESET} Git Status${gitHead}`, width, "");
  }

  /**
   * The Sandbox and Paths lines, local and remote: the sandbox text, then
   * one compact line per non-empty path list, or one line stating the
   * deny-by-default meaning when all three are empty. Null paths are a
   * remote agent's before its first probe answers and after a failed one:
   * one `Paths: unknown` line, the value grey like an unknown light.
   */
  private renderPolicy(sandbox: string, paths: PathsConfig | null, width: number): string[] {
    // Keep the explicit sandbox state in the width-safe detail panel rather
    // than the tightly packed sidebar row.
    const policy = [truncateToWidth(`${DIM}Sandbox:${RESET} ${sandbox}`, width, "")];
    // Resolved path policy (SPEC-PATH-ALLOWLIST §6.11). Each non-empty list is
    // shown compact on one truncated line so the operator sees an agent's
    // fenced paths without leaving the dashboard; `ib info <id>` prints the
    // full untruncated lists.
    if (paths === null) {
      policy.push(truncateToWidth(`${DIM}Paths:${RESET} ${DIM_GRAY}unknown${RESET}`, width, ""));
    } else if (paths.allowRead.length + paths.allowWrite.length + paths.deny.length > 0) {
      // The labels and separator are shared with the agent-probe reply's
      // projection (pathsProjection), which cuts each list where this line ends.
      const summarizePaths = (label: string, entries: string[]): void => {
        if (entries.length === 0) return;
        policy.push(truncateToWidth(`${DIM}${label}:${RESET} ${entries.join(PATHS_ENTRY_SEPARATOR)}`, width, ""));
      };
      summarizePaths(PATHS_LINE_LABELS.allowRead, paths.allowRead);
      summarizePaths(PATHS_LINE_LABELS.allowWrite, paths.allowWrite);
      summarizePaths(PATHS_LINE_LABELS.deny, paths.deny);
    } else {
      policy.push(truncateToWidth(`${DIM}Paths:${RESET} runtime roots only`, width, ""));
    }
    return policy;
  }

  /**
   * Render the local or remote agent panel from plain fields. Each line
   * fits the panel's width.
   */
  private renderAgentFields(fields: AgentInfoFields, width: number): string[] {
    const lines = [...fields.status];

    // The agent's fully qualified id (SPEC §17.1): the machine's clean name
    // and the repo's registry name it belongs to. A local agent's is its row
    // key; a remote agent's row key keeps the peer's display name instead.
    // The tree shows only the name.
    const fullIdLabel = `${DIM}Full id:${RESET} `;
    const fullIdRow = `${fullIdLabel}${fields.fullId}`;
    if (fields.nickname && visibleWidth(fullIdRow) > width) {
      // Give the agent ID priority above the nickname without adding a row.
      const lastSlash = fields.fullId.lastIndexOf("/");
      const agentId = fields.fullId.slice(lastSlash + 1);
      const prefixWidth = width - visibleWidth(fullIdLabel) - visibleWidth(agentId) - 1;
      if (prefixWidth > 0) {
        const prefix = truncateToWidth(fields.fullId.slice(0, lastSlash), prefixWidth, "…");
        lines.push(`${fullIdLabel}${prefix}/${agentId}`);
      } else {
        lines.push(truncateToWidth(`${DIM}Id:${RESET} ${agentId}`, width, "…"));
      }
    } else {
      lines.push(truncateToWidth(fullIdRow, width, ""));
    }
    if (fields.nickname) {
      lines.push(truncateToWidth(`${DIM}Nickname:${RESET} ${fields.nickname}`, width, ""));
    }
    lines.push(truncateToWidth(`${DIM}Type:${RESET} ${fields.type}`, width, ""));
    lines.push(truncateToWidth(`${DIM}Model:${RESET} ${fields.model}`, width, ""));
    lines.push(...fields.policy);

    if (fields.orphan) {
      lines.push(truncateToWidth(`${YELLOW}⚠ Manager ${fields.orphan.reason}: ${fields.orphan.manager}${RESET}`, width, ""));
    }

    if (fields.summary) {
      lines.push(truncateToWidth(`${DIM}Summary:${RESET}`, width, ""));
      for (const wl of wrapLines(fields.summary.replace(/\n/g, " "), width)) {
        lines.push(truncateToWidth(wl, width, ""));
      }
    }

    return padLines(lines, this.displayHeight);
  }

  private renderAgentInfo(width: number): string[] {
    const agent = this.agent!;
    const lines: string[] = [];

    lines.push(...this.renderStoplights(agent, width));
    lines.push(this.renderGitStatus({ cleanliness: this.gitCleanliness, head: this.gitHead, commits: this.gitCommitCount }, width));

    // Legacy agents with no `agentType` fall back to the `worker` boolean,
    // same as `ib info`.
    const agentType = agent.meta.agentType ?? (agent.meta.worker ? "worker" : "manager");

    // A missing legacy sandbox block is disabled; the path policy is the one
    // frozen in meta.paths, and an absent block is three empty lists.
    const policy = this.renderPolicy(kernelSandboxStatus(agent.meta), resolvePathsConfig(agent.meta.paths), width);

    // Orphan warning: an archived manager is still listed, a missing one is not.
    let orphan: AgentInfoFields["orphan"] = null;
    if (agent.orphaned && agent.meta.manager) {
      const managerId = agent.meta.manager;
      const managerEntry = this.allAgents.find(
        (f) => f.kind === "agent" && f.agent.id === managerId
      );
      const reason =
        managerEntry && managerEntry.kind === "agent" && managerEntry.agent.archived
          ? "archived"
          : "not found";
      orphan = { manager: managerId, reason };
    }

    return this.renderAgentFields({
      status: lines,
      fullId: localAgentKey(this.machineName, agent),
      type: agentType,
      model: agent.meta.model,
      policy,
      nickname: agent.meta.nickname ?? null,
      orphan,
      summary: agent.meta.summary ?? agent.meta.prompt,
    }, width);
  }

  /**
   * A selected remote row (SPEC §20.5), read-only. A remote agent shows
   * every field of the local agent panel (renderAgentFields) under a
   * `Machine: <peer> · <link>` line: the lights, Git Status and Paths from
   * `remoteProbe` (grey, and `Paths: unknown`, while it is null), Sandbox
   * from the row.
   */
  private renderRemoteInfo(entry: RemoteEntry, width: number): string[] {
    const lines: string[] = [];
    const title = (text: string) => lines.push(truncateToWidth(`${BOLD}${text}${RESET} ${DIM}(read-only)${RESET}`, width, ""));
    const field = (label: string, value: string) => lines.push(truncateToWidth(`${DIM}${label}:${RESET} ${value}`, width, ""));
    switch (entry.kind) {
      case "remote-coordinator": {
        const connection = peerLinkStateText(entry.linkStatus);
        title("System coordinator");
        field("Machine", `${truncatePeerField(entry.peerName, width - visibleWidth(`Machine:  · ${entry.linkStatus}`))} · ${connection}`);
        if (entry.state !== null) field("State", entry.state);
        else if (entry.linkStatus === "connected") field("State", "unavailable");
        break;
      }
      case "remote-agent": {
        const agent = entry.remote;
        const connection = peerLinkStateText(entry.linkStatus);
        const nameWidth = width - visibleWidth(`Machine:  · ${connection}`);
        field("Machine", `${truncatePeerField(entry.peerName, nameWidth)} · ${connection}`);
        const probe = this.remoteProbe;
        const lights = probe?.lights ?? UNKNOWN_LIGHTS;
        lines.push(...this.renderLights(agent.sandbox === "enabled" ? lights : { ...lights, proxyPid: undefined },
          cliLightLabel(agent.model), width));
        lines.push(this.renderGitStatus(probe?.git ?? null, width));
        // Its install sends only active agents, so a manager it does not list is not found.
        return this.renderAgentFields({
          status: lines,
          // The address commands take: the peer's clean name, not the display
          // name its row key (peerEntryKey) and the Machine row use.
          fullId: fullyQualifiedAgentId(cleanPeerName({ id: entry.peerId, name: entry.peerName }), agent.repoRegistryName, agent.id),
          type: agent.agentType ?? "—",
          model: agent.model ?? "—",
          policy: this.renderPolicy(agent.sandbox, probe?.paths ?? null, width),
          nickname: agent.nickname,
          orphan: entry.orphaned && agent.manager ? { manager: agent.manager, reason: "not found" } : null,
          summary: agent.summary,
        }, width);
      }
      case "remote-repo-header":
        title("Remote repo");
        field("Peer", entry.peerName);
        field("Repo", entry.repoName);
        field("Agents", String(entry.agentCount));
        break;
    }
    return padLines(lines, this.displayHeight);
  }

  /**
   * Team mode (§17.3c) — renders the selected team's metadata: name (`@<name>`),
   * live member count, `created_by`, and creation date. Visual style mirrors the
   * other branches (same `DIM` label + value idiom, same `truncateToWidth`/
   * `padLines` width handling).
   */
  private renderTeamInfo(width: number): string[] {
    const team = this.selectedTeam!;
    const lines: string[] = [];

    // Team name as `@<name>`.
    lines.push(truncateToWidth(`${BOLD}@${team.name}${RESET}`, width, ""));

    // Live member count.
    lines.push(truncateToWidth(`${DIM}Members:${RESET} ${team.memberCount}`, width, ""));

    // created_by — an agent id, an `@`-sentinel (kept verbatim), or `""` → "user".
    const createdBy = team.createdBy === "" ? "user" : team.createdBy;
    lines.push(truncateToWidth(`${DIM}Created by:${RESET} ${createdBy}`, width, ""));

    // Creation date — created_epoch is SECONDS (§16.2), formatted with the
    // shared `_formatTimestamp` helper (`agent-lifecycle.ts`).
    const created = _formatTimestamp(new Date(team.createdEpoch * 1000));
    lines.push(truncateToWidth(`${DIM}Created:${RESET} ${created}`, width, ""));

    return padLines(lines, this.displayHeight);
  }

  // A saved value missing from `availableAgentTypes` renders as '(default)'
  // but the underlying value is preserved so a temporarily-missing type
  // (e.g. user editing agent-types/) comes back when restored.
  private renderDefaultAgentTypeRow(width: number): string[] {
    const saved = this.selectedRepoDefaultAgentType;
    const isValid = !!(saved && this.availableAgentTypes.includes(saved));
    const focused = this.focused && this.subField === "default-type";

    const valueText = isValid ? saved! : `${DIM}(default)${RESET}`;

    if (focused) {
      const cycleHint = ` ${DIM}[Space to cycle, Del to reset]${RESET}`;
      const valueColored = isValid ? `${BOLD}${GREEN}${saved}${RESET}` : valueText;
      return [
        truncateToWidth(
          `${BOLD}${GREEN}Default Agent Type:${RESET} ${valueColored}${cycleHint}`,
          width,
          "",
        ),
      ];
    }
    return [truncateToWidth(`${DIM}Default Agent Type:${RESET} ${valueText}`, width, "")];
  }

  private renderMergeBaseRow(width: number): string {
    const row = this.focused && this.subField === "merge-base"
      ? `${BOLD}${GREEN}Merge Base:${RESET} ${BOLD}${GREEN}${this.repoMergeBase}${RESET} ${DIM}[Space to choose, Del to reset]${RESET}`
      : `${DIM}Merge Base:${RESET} ${this.repoMergeBase}`;
    return truncateToWidth(row, width, "");
  }

  private renderNotesSection(width: number): string[] {
    const focused = this.focused && this.subField === "notes";
    const labelStyle = focused ? `${BOLD}${GREEN}` : DIM;
    const hint = focused ? ` ${DIM}[Esc to cancel]${RESET}` : "";
    const header = truncateToWidth(`${labelStyle}Notes:${RESET}${hint}`, width, "");
    this.notesEditor.active = focused;
    return [header, ...this.notesEditor.render(width)];
  }

  computeNextAgentType(): string | null {
    if (this.availableAgentTypes.length === 0) return null;
    const saved = this.selectedRepoDefaultAgentType;
    if (saved && !this.availableAgentTypes.includes(saved)) {
      return this.availableAgentTypes[0]!;
    }
    const startFrom = saved ?? resolveDefaultAgentType(undefined, this.availableAgentTypes);
    const idx = this.availableAgentTypes.indexOf(startFrom);
    return this.availableAgentTypes[(idx + 1) % this.availableAgentTypes.length]!;
  }

  private renderRepoInfo(width: number): string[] {
    const lines: string[] = [];

    // Coordinator stoplights — CLI/Watchdog/Tmux for the repo's coordinator agent
    if (this.repoCoordinatorAgent) {
      lines.push(...this.renderStoplights(this.repoCoordinatorAgent, width, "Coord "));
    }

    // Repo path
    const repoPath = this.selectedRepoPath ?? this.selectedRepoHeader ?? "";
    lines.push(truncateToWidth(`${DIM}Path:${RESET} ${repoPath}`, width, ""));

    // The hash is never cut short: a narrow panel wraps it under its label.
    if (this.repoMainHead) {
      const label = `${DIM}${mergeBaseHashLabel(this.repoMergeBase)}:${RESET}`;
      const row = `${label} ${this.repoMainHead}`;
      lines.push(...(visibleWidth(row) <= width
        ? [row]
        : [truncateToWidth(label, width, ""), ...wrapLines(this.repoMainHead, width)]));
    }

    // Default Agent Type — focusable cycle field
    lines.push(...this.renderDefaultAgentTypeRow(width));

    // Merge Base — focusable field that opens the branch picker
    lines.push(this.renderMergeBaseRow(width));

    // Notes — focusable multi-line editor
    lines.push(...this.renderNotesSection(width));
    // Scroll the panel just enough to keep the active notes cursor on screen.
    if (this.notesEditor.active && lines.length > this.displayHeight) {
      lines.splice(0, lines.length - this.displayHeight);
    }

    // Count active (non-archived) agents and state breakdown
    const agentsInRepo = this.allAgents.filter(
      (f): f is Extract<FlatEntry, { kind: "agent" }> =>
        f.kind === "agent" && f.agent.repoName === this.selectedRepoHeader && !f.agent.archived
    );
    lines.push(truncateToWidth(`${DIM}Agents:${RESET} ${agentsInRepo.length}`, width, ""));

    // Per-state breakdown
    const stateCounts = new Map<string, number>();
    for (const f of agentsInRepo) {
      const state = displayState(f.agent.state);
      stateCounts.set(state, (stateCounts.get(state) ?? 0) + 1);
    }
    if (stateCounts.size > 0) {
      const stateColors = getStateColors();
      const parts: string[] = [];
      for (const [state, count] of stateCounts) {
        const color = stateColors[state] ?? stateColors.unknown;
        parts.push(`${color}${state}: ${count}${RESET}`);
      }
      const breakdownStr = parts.join(", ");
      lines.push(truncateToWidth(breakdownStr, width, ""));
    }

    // Health summary
    if (this.healthReport) {
      const warnings = this.healthReport.warnings;
      if (warnings.length === 0) {
        lines.push(truncateToWidth(`${DIM}Health:${RESET} ✅ OK`, width, ""));
      } else {
        const errorCount = warnings.filter((w) => w.severity === "error").length;
        const warnCount = warnings.filter((w) => w.severity === "warning").length;
        const parts: string[] = [];
        if (errorCount > 0) parts.push(`🔴 ${errorCount} error${errorCount !== 1 ? "s" : ""}`);
        if (warnCount > 0) parts.push(`⚠️  ${warnCount} warning${warnCount !== 1 ? "s" : ""}`);
        if (parts.length === 0) {
          const infoCount = warnings.length;
          parts.push(`ℹ️  ${infoCount} info`);
        }
        lines.push(truncateToWidth(`${DIM}Health:${RESET} ${parts.join(", ")}`, width, ""));
      }
    }

    return padLines(lines, this.displayHeight);
  }
}
