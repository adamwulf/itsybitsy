/**
 * InfoPanelComponent — displays details for the currently selected agent or repo header.
 * The Default Agent Type row in repo-info mode is interactive when this panel
 * has focus (Space cycles, Backspace/Delete clears).
 */

import type { Component } from "@mariozechner/pi-tui";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import type { Agent, FlatEntry, RemoteEntry } from "../agents";
import { peerLinkStateText } from "./peers-dialog";
import { isPidAliveCtx, isPidAliveSinceCtx } from "../agents";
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
import { resolvePathsConfig } from "../sandbox";
import { FALLBACK_MACHINE_NAME } from "../machine-name";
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
export type InfoSubField = "default-type" | "notes";

/**
 * What the agent panel shows, as plain data. A local `Agent` and a peer's
 * agent each build one, so both share one renderer and neither is ever built
 * as the other's type.
 */
interface AgentInfoFields {
  /** Drawn lines above Type: the process lights and Git Status locally, the Machine line for a remote agent. */
  status: string[];
  type: string;
  /** Drawn lines between Type and Full id: Sandbox and Paths locally, none yet for a remote agent. */
  policy: string[];
  fullId: string;
  id: string;
  nickname: string | null;
  /** The manager the agent names but its tree does not have, and why; null when it has none or it is found. */
  orphan: { manager: string; reason: "archived" | "not found" } | null;
  model: string;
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
   * clears it on any local or empty selection. It is never an `Agent`, so
   * none of the local agent rows below (stoplights, git, paths) can show for it.
   */
  remote: RemoteEntry | null = null;
  isSystemCoordinatorSelected = false;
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
   * agent's branch (or `main` with no parent). Refreshed and cleared alongside
   * gitCleanliness; shown inside the HEAD parentheses.
   */
  gitCommitCount: number | null = null;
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
      // System coordinator uses full-width mode; info panel renders empty/minimal
      return padLines([truncateToWidth(`${DIM}System Coordinator${RESET}`, width, "")], this.displayHeight);
    }
    if (this.selectedRepoHeader) {
      return this.renderRepoInfo(width);
    }
    return padLines([truncateToWidth(`${DIM}No selection${RESET}`, width, "")], this.displayHeight);
  }

  private renderStoplights(agent: Agent, width: number, labelPrefix = ""): string[] {
    const lines: string[] = [];

    const claudePid = agent.meta.claude_pid ? parseInt(agent.meta.claude_pid, 10) : NaN;
    const claudeAlive = !isNaN(claudePid) &&
      isPidAliveSinceCtx.fn(claudePid, agent.meta.claude_pid_epoch);
    const claudeColor = claudeAlive ? GREEN : RED;
    // `claude_pid` holds the agent CLI's PID whichever CLI it is (codex and agy
    // spawns write it too), so only the label follows the model's CLI. An
    // unparseable model has no known CLI and gets a generic label.
    const cli = metadataCli(agent.meta.model);
    const cliLabel = cli ? cliDisplayName(cli) : "Agent";
    lines.push(truncateToWidth(`${claudeColor}●${RESET} ${labelPrefix}${cliLabel}`, width, ""));

    // Watchdogs launched through the unsandboxed tmux server do not expose an
    // immediate child PID to the invoking process. Their self-written
    // transient PID is authoritative for liveness everywhere else; retain the
    // durable field only as a compatibility fallback for older agents/tests.
    const watchdogPid = agent.meta.watchdog_pid ?? agent.transient?.watchdog_pid;
    const watchdogAlive = typeof watchdogPid === "number" && isPidAliveCtx.fn(watchdogPid);
    const watchdogColor = watchdogAlive ? GREEN : RED;
    lines.push(truncateToWidth(`${watchdogColor}●${RESET} ${labelPrefix}Watchdog`, width, ""));

    const tmuxSession = agent.meta.tmux_session;
    const tmuxAlive = !!tmuxSession && this.liveTmuxSessions.has(tmuxSession);
    const tmuxColor = tmuxAlive ? GREEN : RED;
    lines.push(truncateToWidth(`${tmuxColor}●${RESET} ${labelPrefix}Tmux`, width, ""));

    return lines;
  }

  /**
   * The agent panel, local and remote, from plain fields: the status lines,
   * Type, the policy lines, Full id, the nickname line, the orphan warning,
   * Model and Summary. Every line is cut to the panel's width, so a long
   * value, a peer's included, cannot break the layout.
   */
  private renderAgentFields(fields: AgentInfoFields, width: number): string[] {
    const lines = [...fields.status];

    lines.push(truncateToWidth(`${DIM}Type:${RESET} ${fields.type}`, width, ""));
    lines.push(...fields.policy);

    // The agent's fully qualified id (SPEC §17.1): the machine's clean name
    // and the repo's registry name it belongs to. A local agent's is its row
    // key; a remote agent's row key keeps the peer's display name instead.
    // The tree shows only the name.
    lines.push(truncateToWidth(`${DIM}Full id:${RESET} ${fields.fullId}`, width, ""));

    // Identity line — only shown when a nickname is set, so the canonical id
    // stays visible/copyable: `nickname (id: <id>)`. The sidebar tree shows the
    // nickname ALONE, so without this the real id would be hidden. When there's
    // no nickname the id is already the tree label, so we omit the line to
    // avoid duplicating it in the sidebar.
    if (fields.nickname) {
      lines.push(truncateToWidth(`${BOLD}${fields.nickname}${RESET} ${DIM}(id: ${fields.id})${RESET}`, width, ""));
    }

    if (fields.orphan) {
      lines.push(truncateToWidth(`${YELLOW}⚠ Manager ${fields.orphan.reason}: ${fields.orphan.manager}${RESET}`, width, ""));
    }

    lines.push(truncateToWidth(`${DIM}Model:${RESET} ${fields.model}`, width, ""));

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

    // Git Status stoplight — green when the worktree has no uncommitted work,
    // yellow when it does, grey while unknown (not probed yet, worktree gone,
    // or not a git directory). Agent mode only: the repo-info coordinator
    // stoplights don't carry it because the dashboard only probes the
    // selected agent's worktree.
    const gitColor = this.gitCleanliness === "clean"
      ? GREEN
      : this.gitCleanliness === "dirty"
        ? YELLOW
        : DIM_GRAY;
    const commits = this.gitCommitCount === null
      ? ""
      : `, ${this.gitCommitCount} commit${this.gitCommitCount === 1 ? "" : "s"}`;
    const gitHead = this.gitHead ? ` (${this.gitHead}${commits})` : "";
    lines.push(truncateToWidth(`${gitColor}●${RESET} Git Status${gitHead}`, width, ""));

    // Agent type, directly under the stoplights. Legacy agents with no
    // `agentType` fall back to the `worker` boolean, same as `ib info`.
    const agentType = agent.meta.agentType ?? (agent.meta.worker ? "worker" : "manager");

    // Keep the explicit sandbox state in the width-safe detail panel rather
    // than the tightly packed sidebar row. A missing legacy block is disabled.
    const policy: string[] = [];
    const sandboxState = kernelSandboxStatus(agent.meta);
    policy.push(truncateToWidth(`${DIM}Sandbox:${RESET} ${sandboxState}`, width, ""));

    // Resolved path policy (SPEC-PATH-ALLOWLIST §6.11), frozen in meta.paths.
    // Each non-empty list is shown compact on one truncated line so the operator
    // sees an agent's fenced paths without leaving the dashboard; `ib info <id>`
    // prints the full untruncated lists. Absent/empty lists get one compact row
    // that states their deny-by-default meaning.
    const paths = resolvePathsConfig(agent.meta.paths);
    if (paths && paths.allowRead.length + paths.allowWrite.length + paths.deny.length > 0) {
      const summarizePaths = (label: string, entries: string[]): void => {
        if (entries.length === 0) return;
        policy.push(truncateToWidth(`${DIM}${label}:${RESET} ${entries.join(", ")}`, width, ""));
      };
      summarizePaths("Paths ro", paths.allowRead);
      summarizePaths("Paths rw", paths.allowWrite);
      summarizePaths("Paths deny", paths.deny);
    } else {
      policy.push(truncateToWidth(`${DIM}Paths:${RESET} runtime roots only`, width, ""));
    }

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
      type: agentType,
      policy,
      fullId: localAgentKey(this.machineName, agent),
      id: agent.id,
      nickname: agent.meta.nickname ?? null,
      orphan,
      model: agent.meta.model,
      summary: agent.meta.summary ?? agent.meta.prompt,
    }, width);
  }

  /**
   * A selected remote row (SPEC §20.5), read-only. A remote agent shows the
   * local agent panel's fields its install sends (renderAgentFields), under
   * a `Machine: <peer> · <link>` line in place of the local status lights.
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
        // Its install sends only active agents, so a manager it does not list is not found.
        return this.renderAgentFields({
          status: lines,
          type: agent.agentType ?? "—",
          policy: [],
          // The address commands take: the peer's clean name, not the display
          // name its row key (peerEntryKey) and the Machine row use.
          fullId: fullyQualifiedAgentId(cleanPeerName({ id: entry.peerId, name: entry.peerName }), agent.repoRegistryName, agent.id),
          id: agent.id,
          nickname: agent.nickname,
          orphan: entry.orphaned && agent.manager !== null ? { manager: agent.manager, reason: "not found" } : null,
          model: agent.model ?? "—",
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

    // Default Agent Type — focusable cycle field
    lines.push(...this.renderDefaultAgentTypeRow(width));

    // Notes — focusable multi-line editor
    lines.push(...this.renderNotesSection(width));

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
