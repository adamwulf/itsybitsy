import { test, expect, describe } from "bun:test";
import { SidebarComponent, SIDEBAR_WIDTH, MIN_SIDEBAR, computeSidebarHeights } from "./sidebar";
import { AgentTreeComponent } from "./agent-tree";
import { InfoPanelComponent } from "./info-panel";
import { InputFieldComponent } from "./input-field";
import { TmuxPaneComponent } from "./dashboard";
import { makeAgent, makeFlatAgent, makeFlatRepoHeader, makeFlatSystemCoordinator } from "../test-utils";
import { stripAnsi } from "../parse-state";
import type { FlatEntry } from "../agents";
import { REVERSE, DIM, UNDERLINE } from "./colors";
import { keyOf as treeKeyOf } from "./test-tree-keys";

function makeSidebar(): SidebarComponent {
  const tree = new AgentTreeComponent();
  const info = new InfoPanelComponent();
  return new SidebarComponent(tree, info);
}

describe("computeSidebarHeights", () => {
  test("allocates tree and info (coordinator always 0 in sidebar)", () => {
    const { treeHeight, infoHeight, coordinatorHeight } = computeSidebarHeights(30, 5);
    expect(treeHeight).toBe(5);
    // coordinatorHeight is always 0 — coordinator is never shown in sidebar
    expect(coordinatorHeight).toBe(0);
    // Info gets all remaining space after tree + headers
    expect(infoHeight).toBeGreaterThanOrEqual(1);
    // Total must fit: Agents header (1) + tree + Info header (1) + info = 30
    expect(1 + treeHeight + 1 + infoHeight).toBe(30);
  });

  test("caps tree at MAX_TREE_HEIGHT (7)", () => {
    const { treeHeight } = computeSidebarHeights(30, 15);
    expect(treeHeight).toBe(7);
  });

  test("tree uses actual count when fewer than MAX_TREE_HEIGHT", () => {
    const { treeHeight } = computeSidebarHeights(30, 3);
    expect(treeHeight).toBe(3);
  });

  test("handles very small available height", () => {
    const { treeHeight, infoHeight } = computeSidebarHeights(5, 10);
    expect(treeHeight).toBeGreaterThanOrEqual(1);
    // Content + section headers must fit within available height (Agents + Info only)
    const headers = infoHeight > 0 ? 2 : 1;
    expect(treeHeight + infoHeight + headers).toBeLessThanOrEqual(5);
  });

  test("coordinatorHeight is always 0 — coordinator never shown in sidebar", () => {
    const { coordinatorHeight } = computeSidebarHeights(20, 3);
    expect(coordinatorHeight).toBe(0);
  });
});

describe("SidebarComponent", () => {
  test("renders two sections with headers (no coordinator in sidebar)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;

    const agent = makeAgent({ id: "agent-a" });
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    sidebar.agentTree.setFlatList(flatList);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    expect(lines.length).toBe(25);

    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Agents");
    expect(text).toContain("Info");
    expect(text).not.toContain("System Coordinator");
  });

  test("renders agent tree in compact mode (width <= 60)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;

    const agent = makeAgent({ id: "agent-compact" });
    agent.meta.model = "sonnet";
    agent.meta.prompt = "This is a long prompt that should NOT appear in compact mode";
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    sidebar.agentTree.setFlatList(flatList);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    // Agent ID should be present
    expect(text).toContain("agent-compact");
    // Model and prompt should NOT be in the tree (they're in the info panel instead)
    // The agent tree renders in compact mode at width 60
    const treeArea = lines.slice(0, 1).map(stripAnsi).join("\n");
    expect(treeArea).not.toContain("sonnet");
    expect(treeArea).not.toContain("This is a long prompt");
  });

  test("coordinator section never renders in sidebar", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("System Coordinator");
  });

  test("hideTree: only Info section renders, no Agents section or tree rows", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.hideTree = true;

    const agent = makeAgent({ id: "agent-hidden" });
    const flatList: FlatEntry[] = [makeFlatAgent(agent), makeFlatRepoHeader("/some/repo")];
    sidebar.agentTree.setFlatList(flatList);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    expect(lines.length).toBe(25);

    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("Agents");
    expect(text).toContain("Info");
    expect(text).not.toContain("agent-hidden");
  });

  test("infoPanelDrawn records whether the last render drew the info panel, true before any render", () => {
    const sidebar = makeSidebar();
    expect(sidebar.infoPanelDrawn).toBe(true);
    const flatList: FlatEntry[] = Array.from({ length: 12 }, (_, i) => makeFlatAgent(makeAgent({ id: `agent-${i}` })));
    sidebar.agentTree.setFlatList(flatList);
    // The tree takes every row: no Info section.
    sidebar.displayHeight = 6;
    let text = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi).join("\n");
    expect(text).not.toContain("Info");
    expect(sidebar.infoPanelDrawn).toBe(false);
    // Room for it again.
    sidebar.displayHeight = 30;
    text = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi).join("\n");
    expect(text).toContain("Info");
    expect(sidebar.infoPanelDrawn).toBe(true);
    // TREE mode's hideTree: the info panel takes the whole sidebar.
    sidebar.displayHeight = 6;
    sidebar.hideTree = true;
    text = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi).join("\n");
    expect(text).toContain("Info");
    expect(sidebar.infoPanelDrawn).toBe(true);
  });

  test("output is exactly displayHeight lines", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 20;
    sidebar.agentTree.setFlatList([]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    expect(lines.length).toBe(20);
  });

  test("passes agent data to info panel", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;

    const agent = makeAgent({ id: "agent-info" });
    agent.meta.model = "opus";
    agent.meta.summary = "doing work";
    agent.meta.claude_pid = String(process.pid);
    const flatList: FlatEntry[] = [makeFlatAgent(agent)];
    sidebar.agentTree.setFlatList(flatList);

    // Simulate info panel having an agent selected
    sidebar.infoPanel.agent = agent;

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("opus");
    expect(text).toContain("doing work");
  });

  // §17.1 Phase 1: the tree-section tab header tracks sidebar VISIBILITY
  // (sidebarMode), not focus. Focus state is communicated separately (by the
  // Info separator and the active-pane chrome elsewhere). The two tests below
  // pin the new semantics: the Agents tab is highlighted iff sidebarMode is
  // "agents", regardless of which panel currently has focus.
  test("Agents tab is highlighted when sidebarMode is agents (default)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.focusTarget = "agent-tree";
    sidebar.agentTree.setFlatList([]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    // First line is the Agents/Teams tab header — Agents tab should be REVERSE.
    expect(lines[0]).toContain(REVERSE);
  });

  test("Agents tab uses underline when focus moves off the tree pane (sidebarMode=agents)", () => {
    // Phase 1: changing focus away from the sidebar must NOT de-highlight the
    // Agents tab entirely — the tab header still reflects which tree is
    // visible. But the dark high-contrast REVERSE highlight follows focus, so
    // when focus is on `active-agent` the active tab is marked with an
    // underline instead (theme-safe: no background colors).
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.focusTarget = "active-agent";
    sidebar.agentTree.setFlatList([]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    // Active tab is still distinguishable (underlined), but no REVERSE on the header.
    expect(lines[0]).toContain(UNDERLINE);
    expect(lines[0]).not.toContain(REVERSE);
  });

  test("Info separator is never focused regardless of focusTarget", () => {
    for (const target of ["agent-tree", "active-agent", "right-pane"] as const) {
      const sidebar = makeSidebar();
      sidebar.displayHeight = 25;
      sidebar.focusTarget = target;
      sidebar.agentTree.setFlatList([]);

      const lines = sidebar.render(SIDEBAR_WIDTH);
      const infoLine = lines.find(l => stripAnsi(l).includes("Info"));
      expect(infoLine).toBeDefined();
      expect(infoLine!).not.toContain(REVERSE);
    }
  });

  test("focusTarget defaults to agent-tree", () => {
    const sidebar = makeSidebar();
    expect(sidebar.focusTarget).toBe("agent-tree");
  });

  test("sidebar never renders any coordinator section header", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("System Coordinator");
    expect(text).not.toContain("Coordinator");
  });

  test("coordinator pane content never renders in sidebar", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);

    const coordPane = new TmuxPaneComponent();
    coordPane.rawOutput = "coordinator output line 1\ncoordinator output line 2";
    coordPane.hasPolled = true;
    sidebar.coordinatorPane = coordPane;

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    // Sidebar never renders coordinator output — it only shows in main area
    expect(text).not.toContain("coordinator output line 1");
    expect(text).not.toContain("coordinator output line 2");
  });

  test("coordinator fields can be set without affecting sidebar render", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);

    // These fields are kept for main area rendering
    sidebar.coordinatorPane = null;
    sidebar.coordinatorInputField = null;

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).not.toContain("System Coordinator");
    expect(text).toContain("Info");
  });

  test("render-path clamping: a tree offset that would cause zero-height renders a 1-row tree (BUG-3)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);
    // Compute base heights so we can set a definitely-too-negative tree offset
    const base = computeSidebarHeights(25, 0);
    // Set offset so that base.treeHeight + offset = -5 (way below 1)
    sidebar.heightOffsets.tree = -(base.treeHeight + 5);
    const lines = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi);
    // Tab line, one tree row, then the Info separator.
    expect(lines[2]).toContain("Info");
    // Render clamps a copy: the offset itself is left alone.
    expect(sidebar.heightOffsets.tree).toBe(-(base.treeHeight + 5));
  });

  test("render-path clamping: an info offset that would cause zero-height still renders the info panel (BUG-3)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);
    const base = computeSidebarHeights(25, 0);
    // Force info offset so that base.infoHeight + offset = 0
    sidebar.heightOffsets.info = -base.infoHeight;
    const lines = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi);
    expect(lines.some((l) => l.includes("Info"))).toBe(true);
    // Render clamps a copy: the offset itself is left alone.
    expect(sidebar.heightOffsets.info).toBe(-base.infoHeight);
  });

  test("a tree shrunk in the Agents tab keeps its offset after a visit to a short Favorites view", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    const agents = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((id) => makeAgent({ id }));
    sidebar.agentTree.setFlatList(agents.map((a) => makeFlatAgent(a)));
    // 7 rows → base tree height 7; the user shrank it to 3.
    sidebar.heightOffsets.tree = -4;
    sidebar.heightOffsets.info = 4;
    const treeRows = () => sidebar.render(SIDEBAR_WIDTH).map(stripAnsi).findIndex((l) => l.includes("Info")) - 1;
    expect(treeRows()).toBe(3);
    // Favorites with one favorite: base 1, the tree clamps to 1 row on screen.
    sidebar.agentTree.toggleFavorite(treeKeyOf(sidebar.agentTree, "a1"));
    sidebar.agentTree.setFavoritesOnly(true);
    sidebar.sidebarMode = "favorites";
    expect(treeRows()).toBe(1);
    // Back on Agents the shrink is still there.
    sidebar.agentTree.setFavoritesOnly(false);
    sidebar.sidebarMode = "agents";
    expect(treeRows()).toBe(3);
    expect(sidebar.heightOffsets).toEqual({ tree: -4, info: 4, coordinator: 0 });
  });

  test("treeItemCount counts the rows of the tab's tree", () => {
    const sidebar = makeSidebar();
    sidebar.agentTree.setFlatList([makeFlatAgent(makeAgent({ id: "a1" })), makeFlatAgent(makeAgent({ id: "a2" }))]);
    sidebar.teamsTree.setFlatList([
      { kind: "team-header", teamName: "backend", memberCount: 0, createdEpoch: 1, createdBy: "@system" },
    ]);
    expect(sidebar.treeItemCount("agents")).toBe(2);
    expect(sidebar.treeItemCount("teams")).toBe(1);
  });

  test("render-path clamping: panels remain fully visible after clamping (BUG-3)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.agentTree.setFlatList([]);
    const base = computeSidebarHeights(25, 0);
    // Apply extreme negative offsets to panels
    sidebar.heightOffsets.tree = -(base.treeHeight + 100);
    sidebar.heightOffsets.info = -(base.infoHeight + 100);
    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    // Both sections should still render (headers visible)
    expect(text).toContain("Agents");
    expect(text).toContain("Info");
  });
});

describe("SidebarComponent — §17 Teams panel rendering", () => {
  test("default focus renders both tab labels in the combined header (Agents content below)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.focusTarget = "agent-tree";
    const agent = makeAgent({ id: "agent-x" });
    sidebar.agentTree.setFlatList([makeFlatAgent(agent)]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    // Both tab labels are always shown; only the active tree renders below.
    expect(text).toContain("Agents");
    expect(text).toContain("Teams");
    // The Agents tree is active — its content (the test agent) should appear.
    expect(text).toContain("agent-x");
  });

  // §17.1 Phase 1: sidebar visibility is `sidebarMode`, independent of focus.
  test("sidebarMode=teams renders the Teams tree content (the Agents tree is hidden)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    // Populate both trees: only the Teams one should render content given
    // sidebarMode.
    const agent = makeAgent({ id: "agent-x" });
    sidebar.agentTree.setFlatList([makeFlatAgent(agent)]);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Agents");
    expect(text).toContain("Teams");
    // The Teams tree is empty by default — the Agents tree content must NOT
    // appear (its tree row is suppressed when sidebarMode === "teams").
    expect(text).not.toContain("agent-x");
  });

  test("sidebarMode=teams + empty teams registry renders the empty-state hint", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    // teamsTree is empty by default
    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("No teams");
    expect(text).toContain("Teams");
  });

  // §17.1 Phase 1: tab header tracks VISIBILITY (sidebarMode), not focus.
  test("Teams tab is highlighted when sidebarMode is teams", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    const lines = sidebar.render(SIDEBAR_WIDTH);
    // First line is the combined tab header. The focused tab uses REVERSE.
    // Confirm REVERSE precedes the Teams label, not the Agents label.
    const header = lines[0]!;
    const teamsIdx = header.indexOf("Teams");
    const agentsIdx = header.indexOf("Agents");
    expect(teamsIdx).toBeGreaterThan(0);
    expect(agentsIdx).toBeGreaterThan(0);
    // The REVERSE escape should appear between the Agents label and Teams label,
    // (right before Teams), not before Agents.
    const betweenAgentsAndTeams = header.slice(agentsIdx + "Agents".length, teamsIdx);
    expect(betweenAgentsAndTeams).toContain(REVERSE);
  });

  test("Teams tab is highlighted when sidebarMode=teams even if focus is on agent-tree (Phase 1 independence)", () => {
    // Realistic Phase-1 scenario: the user presses `2` (sidebarMode → teams)
    // but focus does NOT move (it stays on agent-tree). The Teams tab header
    // MUST still highlight Teams — it tracks visibility, not focus.
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    sidebar.focusTarget = "agent-tree";
    const lines = sidebar.render(SIDEBAR_WIDTH);
    const header = lines[0]!;
    const teamsIdx = header.indexOf("Teams");
    const agentsIdx = header.indexOf("Agents");
    expect(teamsIdx).toBeGreaterThan(0);
    expect(agentsIdx).toBeGreaterThan(0);
    // REVERSE highlights the Teams tab (between "Agents" label and "Teams"),
    // not the Agents tab — visibility, not focus.
    const beforeAgents = header.slice(0, agentsIdx);
    const betweenAgentsAndTeams = header.slice(agentsIdx + "Agents".length, teamsIdx);
    expect(betweenAgentsAndTeams).toContain(REVERSE);
    expect(beforeAgents).not.toContain(REVERSE);
  });

  test("Teams tab uses underline when sidebarMode=teams and focus moves off the tree pane", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    sidebar.focusTarget = "info";

    const lines = sidebar.render(SIDEBAR_WIDTH);
    // Tree pane not focused → header has no REVERSE; the active tab is still
    // distinguished via the underline.
    expect(lines[0]).toContain(UNDERLINE);
    expect(lines[0]).not.toContain(REVERSE);
  });

  test("teams-tree focus still uses REVERSE on the Teams tab", () => {
    // Symmetric to the agent-tree case: focusing the teams-tree pane gives the
    // active tab the dark high-contrast highlight.
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    sidebar.focusTarget = "teams-tree";

    const lines = sidebar.render(SIDEBAR_WIDTH);
    expect(lines[0]).toContain(REVERSE);
  });

  test("switching sidebarMode swaps tree content (Phase 1: independent of focus)", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "teams";
    let lines = sidebar.render(SIDEBAR_WIDTH);
    let text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Teams");
    expect(text).toContain("Agents");
    // Teams tree is empty → no-teams hint visible
    expect(text).toContain("No teams");

    sidebar.sidebarMode = "agents";
    const agent = makeAgent({ id: "agent-y" });
    sidebar.agentTree.setFlatList([makeFlatAgent(agent)]);
    lines = sidebar.render(SIDEBAR_WIDTH);
    text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("Teams");
    expect(text).toContain("Agents");
    // Now the Agents tree is active; its content should appear.
    expect(text).toContain("agent-y");
    // And the no-teams hint should be GONE (Teams tree no longer rendering).
    expect(text).not.toContain("No teams");
  });
});

describe("SidebarComponent — Favorites tab", () => {
  test("sidebarMode=favorites renders the Agents tree (filtered) and highlights the Favorites tab", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "favorites";
    const fav = makeAgent({ id: "agent-fav" });
    const plain = makeAgent({ id: "agent-plain" });
    sidebar.agentTree.setFlatList([makeFlatAgent(fav), makeFlatAgent(plain)]);
    // The dashboard turns the tree's filter on with the mode (setSidebarMode).
    sidebar.agentTree.toggleFavorite(treeKeyOf(sidebar.agentTree, "agent-fav"));
    sidebar.agentTree.setFavoritesOnly(true);

    const lines = sidebar.render(SIDEBAR_WIDTH);
    const text = lines.map(stripAnsi).join("\n");
    expect(text).toContain("agent-fav");
    expect(text).not.toContain("agent-plain");
    expect(text).not.toContain("No teams");
    // REVERSE marks the Favorites tab: it sits between the Teams and Favorites labels.
    const header = lines[0]!;
    const teamsIdx = header.indexOf("Teams");
    const favIdx = header.indexOf("Favorites");
    expect(favIdx).toBeGreaterThan(teamsIdx);
    expect(header.slice(teamsIdx + "Teams".length, favIdx)).toContain(REVERSE);
    expect(header.slice(0, teamsIdx)).not.toContain(REVERSE);
  });

  test("an empty Favorites view shows the favorites hint", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "favorites";
    sidebar.agentTree.setFlatList([makeFlatAgent(makeAgent({ id: "agent-plain" }))]);
    sidebar.agentTree.setFavoritesOnly(true);
    const text = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi).join("\n");
    expect(text).toContain("No favorites — press . on an agent");
  });

  test("with no favorites the tree has room for the hint under the system coordinator", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "favorites";
    sidebar.agentTree.setFlatList([makeFlatSystemCoordinator(), makeFlatAgent(makeAgent({ id: "agent-plain" }))]);
    sidebar.agentTree.setFavoritesOnly(true);
    const lines = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi);
    // Tab line, coordinator, hint, then the Info separator.
    expect(lines[1]).toContain("coordinator");
    expect(lines[2]).toContain("No favorites — press . on an agent");
    expect(lines[3]).toContain("Info");
  });

  test("with favorites hidden by V the hint under the coordinator names the V filter", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    sidebar.sidebarMode = "favorites";
    const stopped = makeAgent({ id: "agent-stopped", state: "stopped" });
    sidebar.agentTree.setFlatList([makeFlatSystemCoordinator(), makeFlatAgent(stopped)]);
    sidebar.agentTree.toggleFavorite(treeKeyOf(sidebar.agentTree, "agent-stopped"));
    sidebar.agentTree.setFavoritesOnly(true);
    sidebar.agentTree.setRepoFilter("running-only");
    const lines = sidebar.render(SIDEBAR_WIDTH).map(stripAnsi);
    expect(lines[1]).toContain("coordinator");
    expect(lines[2]).toContain("No favorites match the V filter");
  });

  test("the tab line shows all three labels at the minimum sidebar width", () => {
    const sidebar = makeSidebar();
    sidebar.displayHeight = 25;
    const header = stripAnsi(sidebar.render(MIN_SIDEBAR)[0]!);
    expect(header).toContain("Agents");
    expect(header).toContain("Teams");
    expect(header).toContain("Favorites");
    expect(header.length).toBe(MIN_SIDEBAR);
  });
});
