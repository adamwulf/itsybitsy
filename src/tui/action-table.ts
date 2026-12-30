/**
 * The dashboard's action table (plan Phase 6, SPEC §20.5 "Read-only guard").
 * One list maps each key to the action it runs, the capability that action
 * needs (row-access.ts), and the action's palette label, footer hint and help
 * row. The key dispatch (DashboardComponent.handleInput), the read-only guard,
 * the command palette, the footer and the `?` help all read it.
 *
 * - **Resolution.** A key resolves to the first entry whose keys match and
 *   whose `when` holds, trying the entries that have a `when` before the one
 *   without (the fallback). A key that resolves to no entry names no action:
 *   its capability is `input`.
 * - **Guard.** An action runs only when the effective selection's capabilities
 *   (selectedRowAccess) have its capability; otherwise the row's refusal notice
 *   shows. Every remote row lacks `input`, and lacks every capability its set
 *   does not name, so the guard is default-deny: a new entry reaches no remote
 *   row until that row's set names its capability.
 * - **Palette.** PALETTE_ORDER lists the entries the palette shows, by id:
 *   every action, but for `/` itself and the `x` that repeats `D`. Each label
 *   ends in its action's keys, if it has any. A palette entry runs its action directly,
 *   without key resolution, and passes the same guard; one that needs another
 *   selection, focus or list on screen (`unavailable`) shows a notice instead.
 * - **Footer.** FOOTER_LAYOUTS lists, by id, the hints of the two footer
 *   layouts. A hint shows when the row has its entry's capability and the
 *   entry's `when`, if it has one, holds.
 * - **Help.** HELP_SECTIONS orders the help sections; each section lists the
 *   help rows of its entries in table order.
 *
 * `run` calls handlers through the agentActions namespace at call time (tests
 * spy on it), or a public dashboard method that holds the body.
 *
 * Adding a remote action means a handle method (agent-handle.ts) plus an entry
 * here, with its capability in the remote row's set.
 */

import { Key, matchesKey, type KeyId } from "@mariozechner/pi-tui";
import * as agentActions from "./agent-actions";
import type { DashboardComponent } from "./dashboard";
import { PEERS_TAB } from "./dialog-handler";
import type { PaneMode } from "./pane-manager";
import type { Capability, RowAccess } from "./row-access";
import { selectedAgentHandle, selectedRowAccess } from "./agent-handle";

/** A key an entry answers to: literal input, or a key matchesKey recognizes. */
export type KeyMatcher = string | { readonly named: KeyId };

const named = (key: KeyId): KeyMatcher => ({ named: key });

function matches(data: string, matcher: KeyMatcher): boolean {
  return typeof matcher === "string" ? data === matcher : matchesKey(data, matcher.named);
}

export type HelpSection = "Navigation" | "Panes" | "Scroll" | "Actions" | "Team (Teams tab)" | "Repo" | "Open" | "App";

/** The help dialog's sections, in order. */
export const HELP_SECTIONS: readonly HelpSection[] = ["Navigation", "Panes", "Scroll", "Actions", "Team (Teams tab)", "Repo", "Open", "App"];

/** A help row: its key label may name several keys, as `x / !`. */
export interface HelpRow {
  readonly section: HelpSection;
  readonly key: string;
  readonly text: string;
}

/** What a footer hint reads from the status bar. */
export interface FooterState {
  readonly pendingQuestions: number;
  readonly hasResolvableWarnings: boolean;
  /** J/K then move in DENIALS, not between repos. */
  readonly denialsFocused: boolean;
}

export interface KeyAction {
  readonly id: string;
  /** The keys that run it; empty for a palette-only entry. */
  readonly keys: readonly KeyMatcher[];
  readonly capability: Capability;
  /** When it applies; an entry without one is its keys' fallback. */
  readonly when?: (d: DashboardComponent) => boolean;
  readonly run: (d: DashboardComponent) => void;
  /** Its palette label, ending in ` — ` and its keys when it has any. */
  readonly palette?: string;
  /** Why the palette cannot run it now, shown as a notice, or null when it can. */
  readonly unavailable?: (d: DashboardComponent) => string | null;
  /** Its footer hint, or null to leave it out. */
  readonly footer?: string | ((state: FooterState) => string | null);
  readonly help?: HelpRow;
}

/** A pane jump. Every one needs `mode-jump`; QUESTIONS has its own entry. */
function modeJump(id: string, keys: readonly KeyMatcher[], mode: PaneMode, palette: string, forceRefresh = false) {
  return {
    id, keys, capability: "mode-jump", palette,
    run: (d: DashboardComponent) => {
      d.jumpToMode(mode, forceRefresh);
      d.tui?.requestRender();
    },
  } as const;
}

type Predicate = (d: DashboardComponent) => boolean;

/** An `unavailable`: picked in the palette where `ok` does not hold, the command shows `notice` and runs nothing. */
const needs = (ok: Predicate, notice: string) => (d: DashboardComponent): string | null => ok(d) ? null : notice;

/** A `when` the palette explains with `notice`. */
function onlyWhen(when: Predicate, notice: string) {
  return { when, unavailable: needs(when, notice) } as const;
}

/** The team anchor that is the active selection, or null. */
function activeTeam(d: DashboardComponent): string | null {
  const team = d.activeSelectionSource === "teams" ? d.teamsTree.selection : null;
  return team?.kind === "team" ? team.teamName : null;
}

/** A local repo header selected in the Agents tree, with no agent. */
const localHeaderSelected = (d: DashboardComponent): boolean => !d.agentTree.selectedAgent && !!d.agentTree.selectedRepoHeader;

/** The agent of the team-member row that is the active selection, or undefined. */
function activeTeamMember(d: DashboardComponent) {
  const selection = d.activeSelectionSource === "teams" ? d.teamsTree.selection : null;
  return selection?.kind === "agent" ? selection.agent : undefined;
}

const SELECT_TEAM = "Select a team in the Teams tab first";
const SELECT_HEADER = "Select a repo header first";
const needsAgent = needs(d => selectedAgentHandle(d) !== null, "Select an agent first");
/** `s` sends to an agent, a team, the system coordinator, a repo header's coordinator, or a remote row's recipient. */
const needsRecipient = needs(d => !!d.remoteSelection || activeTeam(d) !== null || !!activeTeamMember(d) || !!d.agentTree.selectedAgent
  || d.agentTree.isSystemCoordinatorSelected || (!!d.agentTree.selectedRepoHeader && !!d.rightPane.repoCoordinatorAgent),
"Select an agent, team or coordinator first");
const needsPanes = needs(d => d.activeSelectionSource === "agents" || !!activeTeamMember(d), "A team's view has no panes to cycle");
/** TREE hides the sidebar tree, so `{` / `}` move a split that is not on screen. */
const needsHeightTarget = (d: DashboardComponent): string | null => d.expandedAgentsTreeVisible ? "Leave TREE first: it hides the sidebar tree"
  : d.heightResizeTarget === null ? "Focus a sidebar panel or a repo's coordinator first (Tab)" : null;
/**
 * The lists of QUESTIONS and ERRORS. Their keys do not check whether a team's
 * or the system coordinator's view covers the pane. The palette does, and needs
 * something in the list to act on, so it never changes what the user cannot see.
 */
const needsQuestion = needs(d => d.rightPaneVisible && d.rightPane.mode === "QUESTIONS"
  && !!d.rightPane.filteredQuestions[d.rightPane.questionsSelectedIndex], "No question on screen: select an agent or repo, then q");
const errorsVisible: Predicate = d => d.rightPaneVisible && d.rightPane.mode === "ERRORS";

/**
 * Every action, grouped as the help sections are. Order matters only within
 * a key's entries that have a `when` (the first that holds wins) and for the
 * help rows within a section.
 */
export const ACTIONS = [
  // Navigation
  { id: "row-down", keys: ["j", named(Key.down)], capability: "navigate", run: d => d.navigateRow(1), palette: "select next row — j / ↓", footer: "j/k: select",
    help: { section: "Navigation", key: "j / k / ↑↓", text: "select agent" } },
  { id: "row-up", keys: ["k", named(Key.up)], capability: "navigate", run: d => d.navigateRow(-1), palette: "select previous row — k / ↑" },
  { id: "repo-down", keys: ["J"], capability: "navigate", run: d => d.navigateRepo(1), palette: "select next repo/team — J",
    footer: s => s.denialsFocused ? "J/K: last/first" : "J/K: repo" },
  { id: "repo-up", keys: ["K"], capability: "navigate", run: d => d.navigateRepo(-1), palette: "select previous repo/team — K" },
  { id: "focus-next", keys: ["\t", named(Key.tab)], capability: "navigate", run: d => d.cycleFocus(1), palette: "focus next panel — Tab" },
  { id: "focus-prev", keys: ["\x1b[Z", named(Key.shift("tab"))], capability: "navigate", run: d => d.cycleFocus(-1), palette: "focus previous panel — Shift+Tab" },
  { id: "tab-agents", keys: ["1"], capability: "sidebar-tab", run: d => d.switchSidebarTab("agents"), palette: "sidebar: Agents tab — 1",
    help: { section: "Navigation", key: "1 / 2 / 3", text: "switch sidebar (Agents / Teams / Favorites)" } },
  { id: "tab-teams", keys: ["2"], capability: "sidebar-tab", run: d => d.switchSidebarTab("teams"), palette: "sidebar: Teams tab — 2" },
  { id: "tab-favorites", keys: ["3"], capability: "sidebar-tab", run: d => d.switchSidebarTab("favorites"), palette: "sidebar: Favorites tab — 3" },
  { id: "jump", keys: ["@"], capability: "jump", run: d => agentActions.handleFuzzyAgent(d),
    palette: "fuzzy jump to agent/repo/coordinator — @", footer: "@: jump",
    help: { section: "Navigation", key: "@", text: "fuzzy jump to agent/repo/coordinator" } },
  { id: "palette", keys: ["/"], capability: "palette", run: d => d.handleCommandPalette(), footer: "/: commands",
    help: { section: "Navigation", key: "/", text: "command palette: search every command" } },
  // handleInput takes Ctrl-T ahead of the editors, so it works while typing.
  { id: "select-transfer", keys: [named(Key.ctrl("t"))], capability: "navigate", ...onlyWhen(d => d.incomingTransfers.length > 0, "No incoming transfer"),
    run: d => d.selectNextReceipt(), palette: "select incoming transfer — Ctrl-T" },

  // Panes
  { id: "pane-left", keys: ["p", named(Key.left)], capability: "pane-cycle", run: d => d.cyclePane(1), palette: "cycle pane forward — p / ←", unavailable: needsPanes, footer: "p/n: pane",
    help: { section: "Panes", key: "p / n / ←→", text: "cycle pane left/right" } },
  { id: "pane-right", keys: ["n", named(Key.right)], capability: "pane-cycle", run: d => d.cyclePane(-1), palette: "cycle pane backward — n / →", unavailable: needsPanes },
  { id: "resize-narrow", keys: ["["], capability: "resize", run: d => d.resizeWidth(-1), palette: "make sidebar or focused pane narrower — [",
    help: { section: "Panes", key: "[ / ]", text: "resize tmux/right split" } },
  { id: "resize-widen", keys: ["]"], capability: "resize", run: d => d.resizeWidth(1), palette: "make sidebar or focused pane wider — ]" },
  { id: "resize-shorter", keys: ["{"], capability: "resize", run: d => d.resizeHeight(-1), palette: "make sidebar panel or repo coordinator shorter — {",
    unavailable: needsHeightTarget },
  { id: "resize-taller", keys: ["}"], capability: "resize", run: d => d.resizeHeight(1), palette: "make sidebar panel or repo coordinator taller — }",
    unavailable: needsHeightTarget },
  { ...modeJump("mode-diff", ["d"], "DIFF", "DIFF — run ib diff — d", true),
    help: { section: "Panes", key: "d / g / e / q", text: "diff / status / errors / questions" } },
  // Only a list on screen: a remote-only header in QUESTIONS hides it (SPEC §20.5).
  { id: "go-to-question", keys: ["g"], capability: "questions",
    when: d => d.rightPane.mode === "QUESTIONS" && (!d.remoteSelection || d.remoteQuestionsVisible), unavailable: needsQuestion,
    run: d => agentActions.handleGoToQuestionAgent(d), palette: "go to the question's agent (in QUESTIONS) — g" },
  modeJump("mode-status", ["g"], "STATUS", "STATUS — run ib status — g", true),
  modeJump("mode-errors", ["e"], "ERRORS", "ERRORS — show errors — e"),
  { id: "questions", keys: ["q"], capability: "questions", palette: "QUESTIONS — show pending questions — q",
    run: d => {
      d.jumpToMode("QUESTIONS");
      d.tui?.requestRender();
    },
    footer: s => s.pendingQuestions > 0 ? `q: questions (${s.pendingQuestions})` : "q: questions" },
  modeJump("mode-agent-log", [], "AGENT LOG", "AGENT LOG — show agent log"),
  modeJump("mode-watchdog-log", [], "WATCHDOG LOG", "WATCHDOG LOG — show watchdog log"),
  modeJump("mode-proxy-log", [], "PROXY LOG", "PROXY LOG — show sandbox proxy log"),
  modeJump("mode-initial-prompt", [], "INITIAL PROMPT", "INITIAL PROMPT — show initial prompt"),
  modeJump("mode-denials", [], "DENIALS", "DENIALS — show tool denials"),
  modeJump("mode-tree", [], "TREE", "TREE — show full agent tree"),
  // The lists on QUESTIONS and ERRORS.
  { id: "kill-orphans", keys: [named(Key.enter)], capability: "kill-orphans",
    when: d => d.rightPane.mode === "ERRORS" && d.rightPane.orphanedTmuxSessions.length > 0,
    unavailable: needs(d => errorsVisible(d) && d.rightPane.orphanedTmuxSessions.length > 0,
      "No orphaned tmux session on screen: select an agent or repo, then e"),
    run: d => agentActions.handleKillOrphanedSessions(d), palette: "kill orphaned tmux session (in ERRORS) — Enter" },
  { id: "answer", keys: [named(Key.enter)], capability: "questions", when: d => d.rightPane.mode === "QUESTIONS", unavailable: needsQuestion,
    palette: "answer question (in QUESTIONS) — Enter",
    run: d => {
      if (d.rightPane.filteredQuestions.length > 0) agentActions.handleAnswerQuestion(d);
    } },
  { id: "acknowledge", keys: [named(Key.escape)], capability: "questions", when: d => d.rightPane.mode === "QUESTIONS", unavailable: needsQuestion,
    palette: "acknowledge question (in QUESTIONS) — Esc",
    run: d => {
      if (d.rightPane.filteredQuestions.length > 0) agentActions.handleAcknowledgeQuestion(d);
    } },

  // The list in DENIALS, once Tab has focused the pane.
  { id: "select-denial", keys: [" "], capability: "permissions", ...onlyWhen(d => d.denialsFocused, "Focus the DENIALS pane first (Tab)"),
    run: d => agentActions.handleSelectDenial(d), palette: "select denial to approve / widen it (in DENIALS) — Space",
    help: { section: "Panes", key: "Space / Enter", text: "in DENIALS (Tab): select or widen / confirm" } },
  { id: "confirm-denials", keys: [named(Key.enter)], capability: "permissions", ...onlyWhen(d => d.denialsFocused, "Focus the DENIALS pane first (Tab)"),
    run: d => agentActions.handleConfirmDenials(d), palette: "approve selected denials and refresh sandbox (in DENIALS) — Enter" },
  { id: "last-denial", keys: ["J"], capability: "navigate", ...onlyWhen(d => d.denialsFocused, "Focus the DENIALS pane first (Tab)"),
    run: d => d.jumpDenials("last"), palette: "go to last denial (in DENIALS) — J",
    help: { section: "Panes", key: "J / K", text: "in DENIALS (Tab): last / first row" } },
  { id: "first-denial", keys: ["K"], capability: "navigate", ...onlyWhen(d => d.denialsFocused, "Focus the DENIALS pane first (Tab)"),
    run: d => d.jumpDenials("first"), palette: "go to first denial (in DENIALS) — K" },

  // Scroll
  { id: "scroll-up", keys: [";"], capability: "scroll", run: d => d.scrollOutput(true), palette: "scroll up — ;", footer: ";/l: scroll",
    help: { section: "Scroll", key: ";", text: "scroll up" } },
  { id: "scroll-down", keys: ["l"], capability: "scroll", run: d => d.scrollOutput(false), palette: "scroll down — l",
    help: { section: "Scroll", key: "l", text: "scroll down" } },
  { id: "scroll-start", keys: [":"], capability: "scroll", run: d => d.jumpScrollToEdge(true), palette: "scroll all the way with ; — :",
    help: { section: "Scroll", key: "Shift+; (:)", text: "scroll all the way with ;" } },
  { id: "scroll-end", keys: ["L"], capability: "scroll", run: d => d.jumpScrollToEdge(false), palette: "scroll all the way with l — L",
    help: { section: "Scroll", key: "Shift+L", text: "scroll all the way with l" } },

  // Actions
  { id: "send", keys: ["s"], capability: "send", run: d => agentActions.handleSend(d), palette: "send message — s", unavailable: needsRecipient, footer: "s: send",
    help: { section: "Actions", key: "s", text: "send message" } },
  { id: "cross-repo-send", keys: ["E"], capability: "cross-repo-send", run: d => agentActions.handleCrossRepoSend(d), palette: "cross-repo send — E",
    help: { section: "Actions", key: "E", text: "cross-repo send" } },
  { id: "create-team", keys: ["T"], capability: "create-team", run: d => agentActions.handleCreateTeam(d), palette: "create team — T",
    help: { section: "Actions", key: "T", text: "create team" } },
  // A team MEMBER row that owns the selection hands its own agent to the picker.
  { id: "add-to-team", keys: ["t"], capability: "team", run: d => agentActions.handleAddAgentToTeam(d, activeTeamMember(d)),
    palette: "add agent to team / remove from team — t",
    unavailable: needs(d => !!activeTeamMember(d) || !!d.agentTree.selectedAgent, "Select an agent first"),
    help: { section: "Actions", key: "t", text: "add agent to team / remove from team" } },
  { id: "permissions", keys: ["b"], capability: "permissions", run: d => agentActions.handleAddPermission(d),
    palette: "add permission / toggle sub-agent spawning — b",
    unavailable: needs(d => selectedAgentHandle(d) !== null || !!d.agentTree.selectedRepoHeader, "Select an agent or repo header first"),
    help: { section: "Actions", key: "b", text: "add permission / toggle sub-agent spawning (Tab)" } },
  { id: "merge", keys: ["m"], capability: "merge", run: d => agentActions.handleMerge(d), palette: "merge agent — m", unavailable: needsAgent, footer: "m: merge",
    help: { section: "Actions", key: "m", text: "merge" } },
  { id: "retire", keys: ["x"], capability: "retire", run: d => agentActions.handleRetire(d), palette: "retire agent — x", unavailable: needsAgent, footer: "x: retire",
    help: { section: "Actions", key: "x / !", text: "retire / nuke (all if none selected)" } },
  { id: "nuke", keys: ["!"], capability: "nuke", run: d => agentActions.handleNuke(d), palette: "force kill agent (all if none selected) — !",
    unavailable: needs(d => !d.agentTree.isSystemCoordinatorSelected, "Kill the system coordinator with x") },
  { id: "resume", keys: ["R"], capability: "resume", run: d => agentActions.handleResume(d), palette: "resume agent / restart coordinator — R",
    unavailable: needs(d => selectedAgentHandle(d) !== null || d.agentTree.isSystemCoordinatorSelected || !!d.agentTree.selectedRepoPath,
      "Select an agent, coordinator or repo header first"),
    help: { section: "Actions", key: "R", text: "resume agent / reset repo coordinator (loses grants)" } },
  { id: "pause", keys: ["P"], capability: "pause", run: d => agentActions.handlePause(d), palette: "pause agent — P", unavailable: needsAgent,
    help: { section: "Actions", key: "P", text: "pause" } },
  { id: "move", keys: ["M"], capability: "move", run: d => agentActions.handleMove(d), palette: "move agent to another machine — M",
    help: { section: "Actions", key: "M", text: "move to another machine" } },
  { id: "reassign", keys: ["r"], capability: "reassign", run: d => agentActions.handleReassign(d), palette: "reassign manager — r", unavailable: needsAgent,
    help: { section: "Actions", key: "r", text: "reassign" } },
  { id: "nickname", keys: ["N"], capability: "nickname", run: d => agentActions.handleRename(d), palette: "nickname agent — N", unavailable: needsAgent,
    help: { section: "Actions", key: "N", text: "nickname agent" } },
  { id: "favorite", keys: ["."], capability: "mark", run: d => d.toggleFavorite(), palette: "favorite/unfavorite agent — .",
    help: { section: "Actions", key: ".", text: "favorite/unfavorite agent (★, Favorites tab)" } },
  { id: "new-agent", keys: ["a"], capability: "new-agent", run: d => agentActions.handleNewAgent(d), palette: "new agent — a",
    footer: "a: new agent", help: { section: "Actions", key: "a", text: "new agent" } },

  // Team (Teams tab): on a team anchor that is the active selection, or a member row.
  { id: "manage-roster", keys: ["t"], capability: "team", ...onlyWhen(d => activeTeam(d) !== null, SELECT_TEAM),
    run: d => agentActions.handleManageRoster(d, activeTeam(d)!), palette: "edit team roster (on a team) — t",
    help: { section: "Team (Teams tab)", key: "t", text: "edit roster (on a team)" } },
  { id: "manage-team", keys: ["x"], capability: "team", ...onlyWhen(d => activeTeam(d) !== null, SELECT_TEAM),
    run: d => agentActions.handleManageTeam(d, activeTeam(d)!), palette: "disband team / remove a member (on a team) — x",
    help: { section: "Team (Teams tab)", key: "x", text: "disband / remove a member (on a team)" } },
  { id: "manage-member", keys: ["x"], capability: "team", ...onlyWhen(d => d.teamMemberRowForX() !== null, "Select a team member in the Teams tab first"),
    palette: "remove from team / retire (on a team member) — x",
    run: d => {
      const row = d.teamMemberRowForX()!;
      agentActions.handleManageTeamMember(d, row.teamName, row.agent);
    },
    help: { section: "Team (Teams tab)", key: "x", text: "remove from team / retire (on a member)" } },
  { id: "kill-coordinator", keys: ["x"], capability: "kill-coordinator", ...onlyWhen(d => d.agentTree.isSystemCoordinatorSelected, "Select the system coordinator first"),
    run: d => agentActions.handleKillSystemCoordinator(d), palette: "kill system coordinator (on its row) — x" },

  // Repo
  { id: "add-repo", keys: ["A"], capability: "add-repo", run: d => agentActions.handleAddRepo(d), palette: "add repo — A",
    footer: "A: add repo", help: { section: "Repo", key: "+ / A", text: "add repo" } },
  { id: "remove-repo-x", keys: ["x"], capability: "remove-repo", when: localHeaderSelected,
    run: d => void d.executeAndRefresh(() => agentActions.handleRemoveRepoSafe(d)) },
  { id: "remove-repo", keys: ["D"], capability: "remove-repo", run: d => void d.executeAndRefresh(() => agentActions.handleRemoveRepoSafe(d)),
    palette: "remove repo (on header) — x / D", help: { section: "Repo", key: "x / D", text: "remove repo (on header)" } },
  { id: "rename-repo", keys: ["r"], capability: "rename-repo", ...onlyWhen(localHeaderSelected, SELECT_HEADER),
    run: d => agentActions.handleRenameRepo(d), palette: "rename repo (on header) — r",
    help: { section: "Repo", key: "r", text: "rename repo (on header)" } },
  { id: "clone-here", keys: ["c"], capability: "clone-here", when: d => d.remoteSelection?.kind === "remote-repo-header",
    run: d => void agentActions.handleCloneHere(d), palette: "clone repo here (peer-only repo) — c", footer: "c: clone here",
    help: { section: "Repo", key: "c", text: "clone here (on a repo only a peer has)" } },
  { id: "clear-errors", keys: ["c"], capability: "clear-errors",
    run: d => {
      if (d.rightPane.mode === "ERRORS") d.clearErrors();
    },
    palette: "clear errors (in ERRORS) — c", 
    unavailable: needs(d => errorsVisible(d) && d.rightPane.errors.length > 0, "No error to clear on screen: select an agent or repo, then e") },
  { id: "fix-health", keys: ["f"], capability: "fix-health", run: d => agentActions.handleResolveHealth(d), palette: "fix resolvable health warnings — f",
    footer: s => s.hasResolvableWarnings ? "f: fix" : null, help: { section: "Repo", key: "f", text: "fix resolvable health warnings" } },
  { id: "filter", keys: ["V"], capability: "filter", run: d => d.cycleRepoFilter(), palette: "cycle filter: all / non-empty / running-only — V",
    help: { section: "Repo", key: "V", text: "cycle filter: all / non-empty / running-only" } },
  { id: "pin", keys: ["."], capability: "mark", ...onlyWhen(d => d.pinTarget !== null, SELECT_HEADER),
    run: d => d.togglePin(), palette: "pin/unpin repo (on header) — .",
    help: { section: "Repo", key: ".", text: "pin/unpin repo (on header; stays visible under V)" } },
  { id: "health-recheck", keys: ["H"], capability: "health-recheck", run: d => d.recheckHealth(), palette: "re-check repo health — H" },

  // Open
  { id: "worktree", keys: ["w"], capability: "worktree", run: d => agentActions.handleOpenWorktree(d), palette: "open worktree — w",
    help: { section: "Open", key: "w", text: "worktree" } },
  { id: "diff", keys: ["o"], capability: "diff", run: d => agentActions.handleOpenDiffTool(d), palette: "open diff in tool — o",
    help: { section: "Open", key: "o", text: "diff tool" } },
  { id: "diff-vs-manager", keys: ["O"], capability: "diff-vs-manager", run: d => agentActions.handleOpenDiffToolVsManager(d),
    palette: "open diff vs manager in tool — O", help: { section: "Open", key: "O", text: "diff tool vs manager" } },
  { id: "ghostty", keys: ["G"], capability: "ghostty", run: d => agentActions.handleOpenGhostty(d), palette: "open in Ghostty (repo/worktree) — G",
    help: { section: "Open", key: "G", text: "Ghostty (repo/worktree)" } },
  { id: "terminal", keys: ["C"], capability: "terminal", run: d => agentActions.handleOpenGhosttyTmux(d), palette: "open in Ghostty (Claude tmux) — C",
    help: { section: "Open", key: "C", text: "Ghostty (Claude tmux; remote agent: its terminal)" } },
  { id: "snapshot", keys: ["S"], capability: "snapshot", run: d => agentActions.handleSnapshot(d), palette: "debug snapshot — S",
    help: { section: "Open", key: "S", text: "snapshot" } },

  // App
  { id: "help", keys: ["?"], capability: "help", run: d => agentActions.handleHelp(d), palette: "help — ?", footer: "?: help",
    help: { section: "App", key: "?", text: "help" } },
  { id: "setup", keys: ["h"], capability: "setup", run: d => agentActions.handleSetup(d), palette: "setup (Hooks, Config, Peers, Scheduled) — h",
    footer: "h: setup", help: { section: "App", key: "h", text: "setup (Hooks, Config, Peers, Scheduled)" } },
  { id: "peers", keys: ["I"], capability: "peers", run: d => agentActions.handleSetup(d, PEERS_TAB), palette: "setup: Peers tab — I",
    help: { section: "App", key: "I", text: "setup: Peers tab (pair and publish)" } },
  // The TUI's input listener quits on Ctrl-C before the dashboard sees it; the palette's quit runs here.
  { id: "quit", keys: [named(Key.ctrl("c"))], capability: "navigate", run: d => d.quit(), palette: "quit — Ctrl-C",
    help: { section: "App", key: "Ctrl-C", text: "quit" } },
] as const satisfies readonly KeyAction[];

export type ActionId = (typeof ACTIONS)[number]["id"];

const BY_ID = new Map<string, KeyAction>(ACTIONS.map((action) => [action.id, action]));

export function actionById(id: ActionId): KeyAction {
  return BY_ID.get(id)!;
}

/** The action `data` runs on the dashboard as it is now, or null when it names none. */
export function resolveKeyAction(d: DashboardComponent, data: string): KeyAction | null {
  let fallback: KeyAction | null = null;
  for (const action of ACTIONS as readonly KeyAction[]) {
    if (!action.keys.some((matcher) => matches(data, matcher))) continue;
    if (!action.when) fallback ??= action;
    else if (action.when(d)) return action;
  }
  return fallback;
}

/** The capability the guard checks for an action; a key that names none is `input`. */
export function actionCapability(action: KeyAction | null): Capability {
  return action?.capability ?? "input";
}

/** Whether `key`, pressed now, passes the guard on a row with `access` (the selection's, by default). */
export function rowAllowsKey(d: DashboardComponent, key: string, access: RowAccess = selectedRowAccess(d)): boolean {
  return access.capabilities.has(actionCapability(resolveKeyAction(d, key)));
}

/**
 * The palette's commands, in order: every action except `palette` (`/`, which
 * opened it) and `remove-repo-x` (the `x` of `remove-repo`, whose label names
 * it). A test in action-matrix.test.ts fails when an action is missing.
 */
export const PALETTE_ORDER: readonly ActionId[] = [
  "mode-agent-log", "mode-watchdog-log", "mode-proxy-log", "mode-initial-prompt", "mode-denials", "mode-tree",
  "mode-errors", "mode-diff", "mode-status", "questions",
  "go-to-question", "answer", "acknowledge", "clear-errors", "kill-orphans", "select-denial", "confirm-denials", "last-denial", "first-denial",
  "send", "cross-repo-send", "merge", "retire", "nuke", "resume", "pause", "move", "reassign", "nickname", "permissions", "favorite",
  "new-agent", "clone-here",
  "create-team", "add-to-team", "manage-roster", "manage-team", "manage-member", "kill-coordinator",
  "worktree", "diff", "diff-vs-manager", "ghostty", "terminal", "snapshot",
  "jump", "add-repo", "remove-repo", "rename-repo", "pin", "filter", "fix-health", "health-recheck",
  "help", "setup", "peers", "scroll-up", "scroll-down", "scroll-start", "scroll-end",
  "row-down", "row-up", "repo-down", "repo-up", "focus-next", "focus-prev", "tab-agents", "tab-teams", "tab-favorites",
  "pane-left", "pane-right", "resize-narrow", "resize-widen", "resize-shorter", "resize-taller",
  "select-transfer", "quit",
];

/** The palette's entries with their labels, in PALETTE_ORDER. */
export function paletteActions(): { label: string; action: KeyAction }[] {
  return PALETTE_ORDER.map((id) => {
    const action = actionById(id);
    return { label: action.palette!, action };
  });
}

/**
 * The footer's two layouts: the repo-header one (a local or remote-only
 * header) and the agent one (every other row). Each row lists hints in order.
 */
export type FooterLayout = "agent" | "header";

export const FOOTER_LAYOUTS: Record<FooterLayout, readonly [readonly ActionId[], readonly ActionId[]]> = {
  agent: [
    ["row-down", "repo-down", "scroll-up", "pane-left", "questions", "send", "merge"],
    ["jump", "palette", "new-agent", "help", "setup", "retire"],
  ],
  header: [
    ["row-down", "repo-down", "scroll-up", "pane-left", "questions"],
    ["jump", "palette", "new-agent", "help", "setup", "add-repo", "fix-health", "clone-here"],
  ],
};

/** Whether the footer lists `action`'s hint: the row has its capability, and its `when`, if any, holds. */
export function footerShows(d: DashboardComponent, access: RowAccess, action: KeyAction): boolean {
  return access.capabilities.has(action.capability) && (!action.when || action.when(d));
}

/** The hints of `layout`'s two rows that `shows` keeps. */
export function footerHints(layout: FooterLayout, shows: (action: KeyAction) => boolean, state: FooterState): [string[], string[]] {
  const hints = (ids: readonly ActionId[]) => ids.flatMap((id) => {
    const action = actionById(id);
    if (!shows(action)) return [];
    const hint = typeof action.footer === "function" ? action.footer(state) : action.footer;
    return hint ? [hint] : [];
  });
  const [row1, row2] = FOOTER_LAYOUTS[layout];
  return [hints(row1), hints(row2)];
}

/** The help rows of each section, in HELP_SECTIONS order. */
export function helpSections(): { section: HelpSection; rows: HelpRow[] }[] {
  const rows = (ACTIONS as readonly KeyAction[]).flatMap((action) => action.help ? [action.help] : []);
  return HELP_SECTIONS.map((section) => ({ section, rows: rows.filter((row) => row.section === section) }));
}
