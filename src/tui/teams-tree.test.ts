import { test, expect, describe } from "bun:test";
import {
  TeamsTreeComponent,
  flattenTeamsTree,
  formatTeamMemberRow,
  formatTeamHeaderRow,
  type TeamFlatEntry,
} from "./teams-tree";
import { MAX_TREE_HEIGHT } from "./agent-tree";
import { RESET, REVERSE, YELLOW } from "./colors";
import { visibleWidth } from "@mariozechner/pi-tui";
import type { Agent } from "../agents";
import type { Team } from "../teams";
import { localAgentKey } from "./row-keys";

function makeAgent(
  id: string,
  repoName: string,
  model: string = "sonnet",
  state: string = "running",
): Agent {
  return {
    id,
    repoPath: `/repos/${repoName}/${id}`,
    repoName,
    repoRegistryName: repoName,
    meta: {
      id,
      session_id: `sess-${id}`,
      tmux_session: `itsybitsy-${repoName}-${id}`,
      prompt: `Task for ${id}`,
      manager: null,
      created: "2025-01-01T00:00:00Z",
      created_epoch: 1735689600,
      worktree: true,
      worker: false,
      model,
      claude_pid: "12345",
    },
    state: state as Agent["state"],
    age: "5m",
    archived: false,
    children: [],
  };
}

function makeTeam(name: string, members: string[], overrides: Partial<Team> = {}): { name: string } & Team {
  return {
    name,
    created_epoch: 1735689600,
    created_by: "@system",
    members,
    ...overrides,
  };
}

function byId(agents: Agent[]): Map<string, Agent> {
  return new Map(agents.map((a) => [a.id, a]));
}

// Two teams: "backend" has members across 2 repos; "frontend" is empty.
function fixture(): { tree: TeamsTreeComponent; flat: TeamFlatEntry[]; agents: Agent[] } {
  const agents = [
    makeAgent("a1", "api", "opus"),
    makeAgent("a2", "web", "sonnet"),
  ];
  const teams = [
    makeTeam("backend", ["a1", "a2"]),
    makeTeam("frontend", []),
  ];
  const flat = flattenTeamsTree(teams, byId(agents));
  const tree = new TeamsTreeComponent();
  tree.setFlatList(flat);
  return { tree, flat, agents };
}

describe("flattenTeamsTree", () => {
  test("emits a header followed by one member row per resolvable member", () => {
    const { flat } = fixture();
    // backend header + a1 + a2, then frontend header (empty), sorted by name.
    expect(flat.map((r) => r.kind)).toEqual([
      "team-header",
      "team-member",
      "team-member",
      "team-header",
    ]);
    const header0 = flat[0]!;
    expect(header0.kind).toBe("team-header");
    if (header0.kind === "team-header") {
      expect(header0.teamName).toBe("backend");
      expect(header0.memberCount).toBe(2);
    }
  });

  test("sorts teams by name for stable order", () => {
    const agents = [makeAgent("z1", "api")];
    const teams = [
      makeTeam("zeta", ["z1"]),
      makeTeam("alpha", ["z1"]),
    ];
    const flat = flattenTeamsTree(teams, byId(agents));
    const headers = flat.filter((r) => r.kind === "team-header") as Extract<TeamFlatEntry, { kind: "team-header" }>[];
    expect(headers.map((h) => h.teamName)).toEqual(["alpha", "zeta"]);
  });

  test("a member id with no matching live agent is omitted", () => {
    const agents = [makeAgent("a1", "api")];
    const teams = [makeTeam("backend", ["a1", "ghost"])];
    const flat = flattenTeamsTree(teams, byId(agents));
    const members = flat.filter((r) => r.kind === "team-member") as Extract<TeamFlatEntry, { kind: "team-member" }>[];
    expect(members.map((m) => m.agent.id)).toEqual(["a1"]);
    const header = flat[0]!;
    if (header.kind === "team-header") {
      // memberCount reflects the LIVE (resolvable) count, not the stored list.
      expect(header.memberCount).toBe(1);
    }
  });

  test("an empty team still emits its header with no child rows", () => {
    const flat = flattenTeamsTree([makeTeam("frontend", [])], new Map());
    expect(flat.length).toBe(1);
    expect(flat[0]!.kind).toBe("team-header");
    if (flat[0]!.kind === "team-header") expect(flat[0]!.memberCount).toBe(0);
  });
});

describe("TeamsTreeComponent selection", () => {
  test("starts in no-selection (§17.1)", () => {
    const { tree } = fixture();
    expect(tree.selection).toBeNull();
    expect(tree.selectedTeamName).toBeNull();
    expect(tree.selectedMemberAgent).toBeNull();
    expect(tree.selectedMember).toBeNull();
  });

  test("selectedMember names the team of the selected member ROW (an agent on two teams has two rows)", () => {
    const a = makeAgent("a1", "api");
    const tree = new TeamsTreeComponent();
    tree.setFlatList(flattenTeamsTree([makeTeam("alpha", ["a1"]), makeTeam("beta", ["a1"])], byId([a])));
    tree.navigate(1); // alpha header: a team anchor, not a member row
    expect(tree.selectedMember).toBeNull();
    tree.navigate(1); // a1 under alpha
    expect(tree.selectedMember).toEqual({ teamName: "alpha", agent: a });
    tree.navigate(1); // beta header
    tree.navigate(1); // a1 under beta — same agent, other team
    expect(tree.selectedMember).toEqual({ teamName: "beta", agent: a });
    // `selection` reports both rows identically; only selectedMember tells them apart.
    expect(tree.selection).toEqual({ kind: "agent", agent: a });
    tree.deselect();
    expect(tree.selectedMember).toBeNull();
  });

  test("navigate(1) from no-selection selects the first row (§17.1)", () => {
    const { tree } = fixture();
    tree.navigate(1);
    // First row is the backend team header.
    expect(tree.selection).toEqual({ kind: "team", teamName: "backend" });
  });

  test("navigate(-1) from no-selection selects the last row (§17.1)", () => {
    const { tree } = fixture();
    tree.navigate(-1);
    // Last row is the frontend (empty) team header.
    expect(tree.selection).toEqual({ kind: "team", teamName: "frontend" });
  });

  test("navigate moves one row at a time over headers and members", () => {
    const { tree } = fixture();
    tree.navigate(1); // backend header
    tree.navigate(1); // a1 member
    expect(tree.selection?.kind).toBe("agent");
    const sel = tree.selection;
    if (sel?.kind === "agent") expect(sel.agent.id).toBe("a1");
    tree.navigate(1); // a2 member
    const sel2 = tree.selection;
    if (sel2?.kind === "agent") expect(sel2.agent.id).toBe("a2");
    tree.navigate(1); // frontend header
    expect(tree.selection).toEqual({ kind: "team", teamName: "frontend" });
  });

  test("selecting a team-member row yields a {kind:'agent'} selection", () => {
    const { tree } = fixture();
    tree.navigate(1); // header
    tree.navigate(1); // first member
    const sel = tree.selection;
    expect(sel?.kind).toBe("agent");
    if (sel?.kind === "agent") {
      expect(sel.agent.id).toBe("a1");
      expect(tree.selectedMemberAgent?.id).toBe("a1");
    }
  });

  test("navigateAnchor moves between team headers and selects the header (§17.2)", () => {
    const { tree } = fixture();
    tree.navigateAnchor(1); // from no-selection -> first team anchor (backend)
    expect(tree.selection).toEqual({ kind: "team", teamName: "backend" });
    tree.navigateAnchor(1); // -> next team anchor (frontend)
    expect(tree.selection).toEqual({ kind: "team", teamName: "frontend" });
    tree.navigateAnchor(-1); // -> previous team anchor (backend)
    expect(tree.selection).toEqual({ kind: "team", teamName: "backend" });
  });

  test("navigateAnchor(-1) from no-selection lands on the last team anchor (§17.1)", () => {
    const { tree } = fixture();
    tree.navigateAnchor(-1);
    expect(tree.selection).toEqual({ kind: "team", teamName: "frontend" });
  });

  test("navigateAnchor from a member row jumps to the next team header", () => {
    const { tree } = fixture();
    tree.navigate(1); // backend header
    tree.navigate(1); // a1 member (under backend)
    tree.navigateAnchor(1); // jump to next team header (frontend)
    expect(tree.selection).toEqual({ kind: "team", teamName: "frontend" });
  });

  test("repopulating while in no-selection stays in no-selection (§17.1)", () => {
    const { tree, flat } = fixture();
    expect(tree.selection).toBeNull();
    tree.setFlatList(flat);
    expect(tree.selection).toBeNull();
  });
});

describe("TeamsTreeComponent render", () => {
  test("empty registry renders the placeholder line", () => {
    const tree = new TeamsTreeComponent();
    tree.setFlatList([]);
    const lines = tree.render(60);
    expect(lines[0]).toContain("No teams");
  });

  test("empty team renders (0 members) and no child rows", () => {
    const tree = new TeamsTreeComponent();
    tree.setFlatList(flattenTeamsTree([makeTeam("frontend", [])], new Map()));
    const lines = tree.render(80);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("@frontend");
    expect(lines[0]).toContain("(0 members)");
  });

  test("member row shows <repo>/<id> name and model column (§17.2)", () => {
    const { tree } = fixture();
    const joined = tree.render(80).join("\n");
    // a1 lives in repo "api" on model "opus" — repo qualifies the id, model is its own column.
    expect(joined).toContain("api/a1");
    expect(joined).toContain("opus");
    // a2 lives in repo "web" on model "sonnet".
    expect(joined).toContain("web/a2");
    expect(joined).toContain("sonnet");
  });

  test("header shows the live member count badge", () => {
    const { tree } = fixture();
    const joined = tree.render(80).join("\n");
    expect(joined).toContain("@backend");
    expect(joined).toContain("(2)");
  });

  test("no reverse-video row in no-selection, but a selected row highlights (§17.1)", () => {
    const { tree } = fixture();
    const reverse = "\x1b[7m";
    expect(tree.render(80).join("\n")).not.toContain(reverse);
    tree.navigate(1);
    expect(tree.render(80).join("\n")).toContain(reverse);
  });

  test("scroll indicators appear when rows exceed MAX_TREE_HEIGHT", () => {
    // Build enough teams to overflow the visible window.
    const agents: Agent[] = [];
    const teams: Array<{ name: string } & Team> = [];
    for (let i = 0; i < MAX_TREE_HEIGHT + 5; i++) {
      const id = `m${i}`;
      agents.push(makeAgent(id, "api"));
      teams.push(makeTeam(`team${i}`, [id]));
    }
    const tree = new TeamsTreeComponent();
    tree.setFlatList(flattenTeamsTree(teams, byId(agents)));
    // Navigate down past the window so a top "▲ N more" indicator appears.
    tree.navigate(1);
    for (let i = 0; i < MAX_TREE_HEIGHT + 4; i++) tree.navigate(1);
    const joined = tree.render(80).join("\n");
    expect(joined).toContain("more");
  });

  /** A tree whose rows (a header + one member per team) overflow the window. */
  function overflowingTree(): { tree: TeamsTreeComponent; flat: TeamFlatEntry[] } {
    const agents: Agent[] = [];
    const teams: Array<{ name: string } & Team> = [];
    for (let i = 0; i < MAX_TREE_HEIGHT + 5; i++) {
      const id = `m${i}`;
      agents.push(makeAgent(id, "api"));
      teams.push(makeTeam(`team${i}`, [id]));
    }
    const tree = new TeamsTreeComponent();
    const flat = flattenTeamsTree(teams, byId(agents));
    tree.setFlatList(flat);
    return { tree, flat };
  }

  test("scrolled to the last row, the window ends at the last row and fills the pane", () => {
    const { tree, flat } = overflowingTree();
    const last = flat[flat.length - 1]!;
    if (last.kind !== "team-member") throw new Error("expected a member row last");
    tree.navigate(-1); // no-selection -> last row
    const lines = tree.render(80);
    expect(lines.length).toBe(MAX_TREE_HEIGHT);
    expect(lines[lines.length - 1]).toContain(last.agent.id);
  });

  test("a pane grown tall enough for every row renders them unscrolled", () => {
    const { tree, flat } = overflowingTree();
    tree.navigate(-1); // no-selection -> last row
    expect(tree.render(80).join("\n")).toContain("▲");
    tree.maxHeight = flat.length + 5;
    const lines = tree.render(80);
    expect(lines.length).toBe(flat.length);
    expect(lines.join("\n")).not.toContain("more");
  });

  test("a pane that gets shorter keeps the selected row in view", () => {
    const { tree, flat } = overflowingTree();
    const last = flat[flat.length - 1]!;
    if (last.kind !== "team-member") throw new Error("expected a member row last");
    tree.maxHeight = flat.length + 5;
    tree.navigate(-1); // no-selection -> last row; every row fits, so no scroll
    tree.maxHeight = MAX_TREE_HEIGHT;
    const lines = tree.render(80);
    expect(lines[lines.length - 1]).toContain(last.agent.id);
  });
});

describe("teams-tree row formatters", () => {
  test("formatTeamHeaderRow uses (N) badge for populated teams", () => {
    const row = formatTeamHeaderRow("backend", 3, false, 80);
    expect(row).toContain("@backend");
    expect(row).toContain("(3)");
  });

  test("formatTeamHeaderRow uses (0 members) for empty teams", () => {
    const row = formatTeamHeaderRow("backend", 0, false, 80);
    expect(row).toContain("(0 members)");
  });

  test("formatTeamMemberRow includes <repo>/<id>, state, age, and model", () => {
    const agent = makeAgent("a1", "api", "opus", "waiting");
    const row = formatTeamMemberRow(agent, "  ", false, 80, 20);
    expect(row).toContain("api/a1");
    expect(row).toContain("waiting");
    // Full mode (width=80) appends the model column after age.
    expect(row).toContain("opus");
  });
});

describe("teams-tree fully qualified keys (SPEC §17.1)", () => {
  test("the mirror (selectMemberByKey) and the ★ match a member by its full id, never by its bare id", () => {
    // The roster's "dup" is web/dup; api/dup (the same bare id) is on no team.
    const webDup = makeAgent("dup", "web");
    const apiDup = makeAgent("dup", "api");
    const tree = new TeamsTreeComponent();
    tree.machineName = "studio";
    tree.setFlatList(flattenTeamsTree([makeTeam("backend", ["dup"])], byId([webDup])));
    expect(tree.selectMemberByKey(localAgentKey("studio", apiDup))).toBe(false);
    expect(tree.selectedMember).toBeNull();
    expect(tree.selectMemberByKey("studio/web/dup")).toBe(true);
    expect(tree.selectedMember?.agent).toBe(webDup);

    tree.favoriteAgentIds = new Set([localAgentKey("studio", apiDup)]);
    expect(tree.render(60).join("\n")).not.toContain("★");
    tree.favoriteAgentIds = new Set(["studio/web/dup"]);
    expect(tree.render(60).join("\n")).toContain("★");
    tree.scheduledAgentKeys = new Set([localAgentKey("studio", apiDup)]);
    expect(tree.render(60).join("\n")).not.toContain("⏱");
    tree.scheduledAgentKeys = new Set(["studio/web/dup"]);
    expect(tree.render(60).join("\n")).toContain("web/dup ⏱");
  });
});

describe("teams-tree favorite star", () => {
  const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

  test("formatTeamMemberRow puts a yellow ★ between the icon and <repo>/<id> for a favorite", () => {
    const agent = makeAgent("a1", "api");
    const row = formatTeamMemberRow(agent, "  ", false, 60, 20, 8, true);
    expect(plain(row).startsWith("  ◆ ★ api/a1")).toBe(true);
    expect(row).toContain(`${YELLOW}★${RESET} api/a1`);
    expect(formatTeamMemberRow(agent, "  ", false, 60, 20)).not.toContain("★");
  });

  test("member rows keep the state column aligned between favorite and non-favorite", () => {
    const { tree, agents } = fixture();
    tree.favoriteAgentIds = new Set([localAgentKey(tree.machineName, agents[0]!)]);
    const lines = tree.render(60).map(plain);
    const favLine = lines.find((l) => l.includes("api/a1"))!;
    const plainLine = lines.find((l) => l.includes("web/a2"))!;
    expect(favLine).toContain("◆ ★ api/a1");
    expect(plainLine).not.toContain("★");
    expect(favLine.indexOf("running")).toBe(plainLine.indexOf("running"));
  });

  test("a selected favorite member row has an uncolored star and fills the width", () => {
    const agent = makeAgent("a1", "api");
    const row = formatTeamMemberRow(agent, "  ", true, 40, 20, 8, true);
    expect(row.startsWith(REVERSE)).toBe(true);
    // No yellow under REVERSE (that paints a gold cell) — the star takes the row colors.
    expect(row).toContain("◆ ★ api/a1");
    expect(row).not.toContain(YELLOW);
    expect(row.endsWith(RESET)).toBe(true);
    expect(visibleWidth(row)).toBe(40);
  });
});
