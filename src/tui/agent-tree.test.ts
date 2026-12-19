import { test, expect, describe } from "bun:test";
import {
  AgentTreeComponent,
  COMPACT_WIDTH_THRESHOLD,
  formatAgentRow,
  formatRemoteAgentRow,
  displayState,
  computeStateColWidth,
  MAX_TREE_HEIGHT,
  nextRepoFilter,
  remoteRowFields,
  remoteStateColor,
} from "./agent-tree";
import { isRunningState, isVisibleUnderRunningFilter, buildAgentTree, flattenAgentTree, type Agent, type FlatEntry, type RemoteEntry } from "../agents";
import { decodeAgentsReply, type RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { getStateColors } from "./color-scheme";
import { DIM, ITALIC, RED, RESET, REVERSE, YELLOW } from "./colors";
import { visibleWidth } from "@mariozechner/pi-tui";
import { keyOf, selectById } from "./test-tree-keys";
import { localAgentKey } from "./row-keys";
import { peerEntryKey } from "./peer-repos";
import { stripAnsi } from "../parse-state";
import { PEER_LINK_WORD_WIDTH } from "./peers-dialog";

function makeAgent(id: string, state: string = "running", overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    repoPath: `/repos/${id}`,
    repoName: "myrepo",
    // A repo with no nickname: the registry name is the display name.
    repoRegistryName: overrides.repoName ?? "myrepo",
    meta: {
      id,
      session_id: `sess-${id}`,
      tmux_session: `itsybitsy-myrepo-${id}`,
      prompt: `Task for ${id}`,
      manager: null,
      created: "2025-01-01T00:00:00Z",
      created_epoch: 1735689600,
      worktree: true,
      worker: false,
      model: "sonnet",
      claude_pid: "12345",
    },
    state: state as Agent["state"],
    age: "5m",
    archived: false,
    children: [],
    ...overrides,
  };
}

function makeFlat(agents: Agent[]): FlatEntry[] {
  return agents.map((agent) => ({
    kind: "agent" as const,
    agent,
    depth: 0,
    connector: "",
  }));
}

/** A flat list with a repo header anchor preceding each repo group. */
function makeFlatWithHeaders(groups: Array<{ repoName: string; repoPath: string; agents: Agent[] }>): FlatEntry[] {
  const result: FlatEntry[] = [];
  for (const g of groups) {
    const hasRunningAgents = g.agents.some((a) => isRunningState(a.state));
    const hasNonStoppedAgents = g.agents.some((a) => isVisibleUnderRunningFilter(a.state));
    result.push({ kind: "repo-header", repoName: g.repoName, repoRegistryName: g.repoName, repoPath: g.repoPath, hasAgents: g.agents.length > 0, hasRunningAgents, hasNonStoppedAgents });
    for (const agent of g.agents) {
      result.push({ kind: "agent", agent, depth: 1, connector: "" });
    }
  }
  return result;
}

describe("AgentTreeComponent", () => {
  test("starts empty", () => {
    const tree = new AgentTreeComponent();
    expect(tree.flatList).toEqual([]);
  });

  test("setFlatList populates the list", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    expect(tree.flatList.length).toBe(2);
  });

  // §17.1: the Agents panel STARTS in no-selection — no row is auto-selected
  // on first populate.
  test("starts in no-selection after first populate (§17.1)", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    expect(tree.selection).toBeNull();
    expect(tree.selectedAgent).toBeNull();
  });

  // §17.1: repopulating while in no-selection STAYS in no-selection — setFlatList
  // must not silently re-assert a selection.
  test("repopulating while in no-selection stays in no-selection (§17.1)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat([makeAgent("agent-1")]));
    expect(tree.selection).toBeNull();
    tree.setFlatList(makeFlat([makeAgent("agent-1"), makeAgent("agent-2")]));
    expect(tree.selection).toBeNull();
    expect(tree.selectedAgent).toBeNull();
  });

  // §17.1: j (delta>0) from no-selection selects the FIRST visible row.
  test("j from no-selection selects the first row (§17.1)", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2"), makeAgent("agent-3")];
    tree.setFlatList(makeFlat(agents));
    tree.moveSelection(1);
    expect(tree.selectedAgent?.id).toBe("agent-1");
  });

  // §17.1: k (delta<0) from no-selection selects the LAST visible row.
  test("k from no-selection selects the last row (§17.1)", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2"), makeAgent("agent-3")];
    tree.setFlatList(makeFlat(agents));
    tree.moveSelection(-1);
    expect(tree.selectedAgent?.id).toBe("agent-3");
  });

  // Once a selection exists, j/k behave as before (move + wrap-around).
  test("moveSelection moves down once a selection exists", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    tree.moveSelection(1); // no-selection -> first (agent-1)
    expect(tree.selectedAgent?.id).toBe("agent-1");
    tree.moveSelection(1); // first -> second (agent-2)
    expect(tree.selectedAgent?.id).toBe("agent-2");
  });

  test("moveSelection wraps around once a selection exists", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    tree.moveSelection(1); // -> agent-1
    tree.moveSelection(-1); // wrap up from first -> last (agent-2)
    expect(tree.selectedAgent?.id).toBe("agent-2");
  });

  test("selectAgentByKey selects by id and sets a selection (§17.1)", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2"), makeAgent("agent-3")];
    tree.setFlatList(makeFlat(agents));
    expect(tree.selection).toBeNull(); // starts in no-selection
    const found = selectById(tree, "agent-2");
    expect(found).toBe(true);
    expect(tree.selectedAgent?.id).toBe("agent-2");
    expect(tree.selection).not.toBeNull();
  });

  test("selectAgentByKey returns false for unknown id and leaves no-selection", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1")];
    tree.setFlatList(makeFlat(agents));
    const found = selectById(tree, "nonexistent");
    expect(found).toBe(false);
    expect(tree.selection).toBeNull();
  });

  // §17.1: shift+j (moveToRepo +1) from no-selection lands on the FIRST anchor.
  test("shift+j from no-selection lands on the first anchor (§17.1)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithHeaders([
      { repoName: "alpha", repoPath: "/repos/alpha", agents: [makeAgent("a1"), makeAgent("a2")] },
      { repoName: "beta", repoPath: "/repos/beta", agents: [makeAgent("b1"), makeAgent("b2")] },
    ]));
    expect(tree.selection).toBeNull();
    tree.moveToRepo(1);
    // First anchor (alpha) -> its first agent.
    expect(tree.selectedAgent?.id).toBe("a1");
  });

  // §17.1: shift+k (moveToRepo -1) from no-selection lands on the LAST anchor.
  test("shift+k from no-selection lands on the last anchor (§17.1)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithHeaders([
      { repoName: "alpha", repoPath: "/repos/alpha", agents: [makeAgent("a1"), makeAgent("a2")] },
      { repoName: "beta", repoPath: "/repos/beta", agents: [makeAgent("b1"), makeAgent("b2")] },
    ]));
    expect(tree.selection).toBeNull();
    tree.moveToRepo(-1);
    // Last anchor (beta) -> its last agent.
    expect(tree.selectedAgent?.id).toBe("b2");
  });

  test("render shows agents", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    const lines = tree.render(80);
    expect(lines.length).toBeGreaterThan(0);
  });

  // §17.1: with no selection, no row is rendered in reverse video.
  test("render shows no reverse-video row in no-selection (§17.1)", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    const reverse = "\x1b[7m";
    const joined = tree.render(80).join("\n");
    expect(joined).not.toContain(reverse);
    // After selecting, the selected row DOES render in reverse video.
    tree.moveSelection(1);
    const joined2 = tree.render(80).join("\n");
    expect(joined2).toContain(reverse);
  });

  test("render shows empty message", () => {
    const tree = new AgentTreeComponent();
    const lines = tree.render(80);
    expect(lines[0]).toContain("No agents found");
  });

  test("scroll indicators appear with many agents", () => {
    const tree = new AgentTreeComponent();
    const agents = Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`));
    tree.setFlatList(makeFlat(agents));
    tree.moveSelection(1); // need a selection to anchor the scroll window
    const lines = tree.render(80);
    const joined = lines.join("\n");
    expect(joined).toContain("more");
  });

  test("scrolled to the last row, the window ends at the last row and fills the pane", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    selectById(tree, "agent-19");
    const lines = tree.render(80);
    expect(lines.length).toBe(MAX_TREE_HEIGHT);
    expect(lines[lines.length - 1]).toContain("agent-19");
  });

  test("a pane grown tall enough for the whole list renders it unscrolled", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    selectById(tree, "agent-19");
    expect(tree.render(80).join("\n")).toContain("▲");
    tree.maxHeight = 30;
    const lines = tree.render(80);
    expect(lines.length).toBe(20);
    expect(lines.join("\n")).not.toContain("more");
  });

  // TREE mode sets a tall maxHeight and the sidebar hides its tree, so list
  // updates re-scroll the selection for the tall pane. Back in the sidebar,
  // the selected row must be in view again.
  test("the selected row is in view again after a tall-pane round trip", () => {
    const tree = new AgentTreeComponent();
    const flat = makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`)));
    tree.setFlatList(flat);
    selectById(tree, "agent-14");
    tree.maxHeight = 40;
    tree.setFlatList(flat); // a watcher update while in TREE mode
    tree.maxHeight = MAX_TREE_HEIGHT;
    const lines = tree.render(80);
    expect(lines.some((l) => l.includes("agent-14") && l.includes(REVERSE))).toBe(true);
  });

  test("moveToRepo with no repo headers does nothing harmful", () => {
    const tree = new AgentTreeComponent();
    const agents = [makeAgent("agent-1"), makeAgent("agent-2")];
    tree.setFlatList(makeFlat(agents));
    tree.moveToRepo(1);
    // With no repo headers, selection should remain valid (an agent row).
    expect(tree.selectedAgent).toBeTruthy();
  });

  // HIGH 1 regression: moving off a selected-empty-repo header must leave
  // selectedIndex, selectedId, and visibleList[selectedIndex] mutually
  // consistent. Pre-fix, the sticky-reveal repo path was derived from the
  // live selectedId inside visibleList, so visibleList shrank between the
  // updateSelectedId and ensureSelectedVisible reads — leaving selectedIndex
  // pointing one row past the intended landing in the shrunken list.
  test("HIGH 1: j off a selected empty repo header keeps selection consistent", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      // Non-empty repo A with one agent
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      // Empty repo X (this is the one we'll sit on)
      { kind: "repo-header", repoName: "xerox", repoRegistryName: "xerox", repoPath: "/repos/xerox", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
      // Non-empty repo Z with one agent
      { kind: "repo-header", repoName: "zulu", repoRegistryName: "zulu", repoPath: "/repos/zulu", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("z1", "running", { repoName: "zulu", repoPath: "/repos/zulu" }), depth: 1, connector: "" },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("non-empty");
    // Sit on the empty repo header. With "non-empty" filter on, it remains
    // visible because it is the current selection — visibleList is
    // [headerA, agentA1, headerX (sticky), headerZ, agentZ1] = length 5.
    expect(tree.selectByRepoPath("/repos/xerox")).toBe(true);
    expect(tree.visibleList.length).toBe(5);
    expect(tree.selectedRepoPath).toBe("/repos/xerox");

    // Press j — should land on the next visible row (headerZ).
    tree.moveSelection(1);

    // headerX should now be hidden again (selection moved off it). visibleList
    // is now [headerA, agentA1, headerZ, agentZ1] (length 4), and selection
    // should be on headerZ at index 2.
    const visible = tree.visibleList;
    expect(visible.length).toBe(4);
    expect(visible.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/xerox")).toBe(false);
    expect(tree.selectedRepoPath).toBe("/repos/zulu");
    // Crux: selectedIndex must point to the row matching selectedId in the
    // POST-mutation visibleList.
    const sel = tree.selection;
    expect(sel?.kind).toBe("repo-header");
    if (sel?.kind === "repo-header") {
      expect(sel.repoPath).toBe("/repos/zulu");
    }
    const matched = visible.findIndex(
      (f) => f.kind === "repo-header" && f.repoPath === "/repos/zulu"
    );
    expect(matched).not.toBe(-1);
    // The visibleList row reachable via the public selection getter must be
    // the same row identified by selectedRepoPath/selectedId — that's the
    // consistency invariant the bug violated.
    const selRepoPath = (sel?.kind === "repo-header") ? sel.repoPath : null;
    expect(selRepoPath).toBe(visible[matched]!.kind === "repo-header" ? "/repos/zulu" : null);
  });

  // Cycling repoFilter back to "all" while sitting on an empty header should
  // leave the selection intact (the header was visible-when-selected, and is
  // now visible unconditionally).
  test("setRepoFilter('all') while on an empty header preserves selection", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "repo-header", repoName: "xerox", repoRegistryName: "xerox", repoPath: "/repos/xerox", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("non-empty");
    tree.selectByRepoPath("/repos/xerox");
    expect(tree.selectedRepoPath).toBe("/repos/xerox");
    tree.setRepoFilter("all");
    expect(tree.selectedRepoPath).toBe("/repos/xerox");
    expect(tree.visibleList.length).toBe(3); // both headers + one agent
  });

  // The @ fuzzy-jump scenario: selecting an agent in an otherwise-hidden empty
  // repo should reveal that repo's header. (The repo has an agent so it isn't
  // strictly "empty", but this also covers the case where selectAgentById is
  // called on a freshly-spawned agent in a previously-empty repo before the
  // flatList catches up — sticky stays null and the header reappears via
  // hasAgents on the next setFlatList.)
  test("selectAgentByKey on an agent in a non-empty repo leaves sticky null", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "running", { repoName: "beta", repoPath: "/repos/beta" }), depth: 1, connector: "" },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("non-empty");
    // Alpha is hidden (empty, not selected). Beta is visible.
    expect(tree.visibleList.length).toBe(2);
    // Select b1 — beta is already visible via hasAgents.
    expect(selectById(tree, "b1")).toBe(true);
    expect(tree.selectedAgent?.id).toBe("b1");
    // Alpha is still hidden because nothing in alpha is selected.
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/alpha")).toBe(false);
  });

  // --- running-only filter -------------------------------------------------

  // running-only now hides ONLY stopped agents (and repos whose agents are
  // ALL stopped). A repo with a waiting/complete agent is NON-stopped, so it
  // stays visible; only the all-stopped repo (and the empty repo) drop out.
  test("running-only hides repos whose agents are all stopped", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      // Repo with a running agent
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      // Repo with only waiting agents (no running, but NON-stopped) — now shown.
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "waiting", { repoName: "beta", repoPath: "/repos/beta" }), depth: 1, connector: "" },
      // Repo whose only agent is stopped — hidden (all agents stopped).
      { kind: "repo-header", repoName: "delta", repoRegistryName: "delta", repoPath: "/repos/delta", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("d1", "stopped", { repoName: "delta", repoPath: "/repos/delta" }), depth: 1, connector: "" },
      // Empty repo — hidden.
      { kind: "repo-header", repoName: "gamma", repoRegistryName: "gamma", repoPath: "/repos/gamma", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    // alpha (running) + a1, and beta (waiting) + b1 remain; delta and gamma drop.
    const repoPaths = visible.filter((f) => f.kind === "repo-header").map((f) => (f as Extract<FlatEntry, { kind: "repo-header" }>).repoPath);
    expect(repoPaths).toEqual(["/repos/alpha", "/repos/beta"]);
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["a1", "b1"]);
  });

  // running-only hides ONLY stopped agents within a visible repo; every other
  // state (running/waiting/complete/creating/compacting) stays shown.
  test("running-only hides only stopped agents within visible repos", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a2", "waiting", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a3", "creating", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a4", "compacting", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a5", "complete", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a6", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    // All non-stopped agents shown (a1..a5); only a6 (stopped) is hidden.
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });

  // A STOPPED agent (the only state running-only hides) that is SELECTED stays
  // visible via the selection carve-out, along with its sticky-revealed header;
  // the other, unselected stopped agent stays hidden.
  test("running-only keeps the selected stopped agent visible (sticky)", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("a1", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a2", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
    ];
    tree.setFlatList(flat);
    expect(selectById(tree, "a1")).toBe(true);
    tree.setRepoFilter("running-only");
    // Alpha's header has no non-stopped agents but is sticky-revealed because
    // a1 is selected. a1 itself stays visible; a2 (also stopped, not selected)
    // is hidden.
    const visible = tree.visibleList;
    expect(visible.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/alpha")).toBe(true);
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["a1"]);
  });

  // running-only must show the ancestors of a running agent — a 'waiting'
  // manager with a 'running' child stays visible so the child isn't orphaned
  // under a hidden parent.
  test("running-only keeps a waiting manager whose child is running visible", () => {
    const tree = new AgentTreeComponent();
    const child = makeAgent("child-1", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: {
        ...makeAgent("child-1").meta,
        manager: "mgr-1",
      },
    });
    const mgr = makeAgent("mgr-1", "waiting", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      children: [child],
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: mgr, depth: 0, connector: "└── " },
      { kind: "agent", agent: child, depth: 1, connector: "    └── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["mgr-1", "child-1"]);
  });

  // After filtering, connectors must reflect ONLY the visible subset: a single
  // visible child of a single visible parent gets a '└── ' connector under its
  // parent, not '├── ' pointing at hidden siblings.
  test("running-only recomputes connectors for the visible subset", () => {
    const tree = new AgentTreeComponent();
    // Tree: mgr (waiting)
    //   ├── child-a (running)
    //   ├── child-b (stopped)   <-- hidden by filter
    //   └── child-c (stopped)   <-- hidden by filter
    const childA = makeAgent("child-a", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("child-a").meta, manager: "mgr-1" },
    });
    const childB = makeAgent("child-b", "stopped", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("child-b").meta, manager: "mgr-1" },
    });
    const childC = makeAgent("child-c", "stopped", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("child-c").meta, manager: "mgr-1" },
    });
    const mgr = makeAgent("mgr-1", "waiting", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      children: [childA, childB, childC],
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: mgr, depth: 0, connector: "└── " },
      { kind: "agent", agent: childA, depth: 1, connector: "    ├── " },
      { kind: "agent", agent: childB, depth: 1, connector: "    ├── " },
      { kind: "agent", agent: childC, depth: 1, connector: "    └── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["mgr-1", "child-a"]);
    // mgr is the sole visible root in its repo group → its connector starts with the root marker.
    expect(agentEntries[0]!.connector).toBe("└── ");
    // child-a is the sole visible child of mgr → '└── ' under mgr (which itself was last),
    // so the prefix for mgr's level is 4 spaces, then '└── ' for child-a.
    expect(agentEntries[1]!.connector).toBe("    └── ");
  });

  // The 'non-empty' and 'all' modes must NOT recompute connectors — they use
  // the precomputed values from flattenAgentTree as-is.
  test("non-empty and all modes preserve precomputed connectors", () => {
    const tree = new AgentTreeComponent();
    const childA = makeAgent("child-a", "waiting", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("child-a").meta, manager: "mgr-1" },
    });
    const childB = makeAgent("child-b", "waiting", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("child-b").meta, manager: "mgr-1" },
    });
    const mgr = makeAgent("mgr-1", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      children: [childA, childB],
    });
    // Use deliberately-distinctive sentinel connectors so a recomputation
    // would replace them with the canonical box-drawing strings and fail.
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: mgr, depth: 0, connector: "SENTINEL-MGR" },
      { kind: "agent", agent: childA, depth: 1, connector: "SENTINEL-A" },
      { kind: "agent", agent: childB, depth: 1, connector: "SENTINEL-B" },
    ];
    tree.setFlatList(flat);
    for (const mode of ["all", "non-empty"] as const) {
      tree.setRepoFilter(mode);
      const visible = tree.visibleList;
      const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
      expect(agentEntries.map((e) => e.connector)).toEqual(["SENTINEL-MGR", "SENTINEL-A", "SENTINEL-B"]);
    }
  });

  // Defensive: a cycle in meta.manager (self-reference or A→B→A) must NOT
  // hang the connector walk. visibleList is called every render — an infinite
  // loop here would freeze the TUI. The chief guarantee is termination with a
  // valid connector for every visible agent; the specific shape under a
  // degenerate cycle is whatever the chain walk happens to produce.
  test("running-only handles meta.manager cycles without hanging", () => {
    const tree = new AgentTreeComponent();
    // Self-cycle: agent's manager is itself. The walk drops the self-edge
    // immediately, so this agent has no effective ancestors (a root).
    const selfCycle = makeAgent("self-cycle", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("self-cycle").meta, manager: "self-cycle" },
    });
    // Two-cycle: A.manager=B, B.manager=A. Each walk takes one step into the
    // other before the visited-set guard breaks the loop.
    const cycleA = makeAgent("cycle-a", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("cycle-a").meta, manager: "cycle-b" },
    });
    const cycleB = makeAgent("cycle-b", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("cycle-b").meta, manager: "cycle-a" },
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: selfCycle, depth: 0, connector: "├── " },
      { kind: "agent", agent: cycleA, depth: 0, connector: "├── " },
      { kind: "agent", agent: cycleB, depth: 0, connector: "└── " },
    ];
    tree.setFlatList(flat);
    // The real assertion is that the call returns (i.e. does not hang).
    const visible = tree.visibleList;
    tree.setRepoFilter("running-only");
    const filtered = tree.visibleList;
    expect(visible.length).toBeGreaterThan(0);
    const agentEntries = filtered.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["self-cycle", "cycle-a", "cycle-b"]);
    // Every visible agent must have a non-empty, well-formed connector
    // (ending in '└── ' or '├── '); we don't pin the exact shape under a
    // pathological cycle.
    for (const entry of agentEntries) {
      expect(entry.connector.endsWith("└── ") || entry.connector.endsWith("├── ")).toBe(true);
    }
  });

  // Orphaned manager: meta.manager points at a non-existent id. The chain
  // walker must drop it and treat the agent as a visible root.
  test("running-only treats an orphaned manager id as a root", () => {
    const tree = new AgentTreeComponent();
    const orphan = makeAgent("orphan", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("orphan").meta, manager: "ghost-id-does-not-exist" },
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: orphan, depth: 0, connector: "└── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["orphan"]);
    // Sole visible root in a repo group → '└── '.
    expect(agentEntries[0]!.connector).toBe("└── ");
  });

  // Cross-repo meta.manager: an agent in repo alpha whose meta.manager points
  // at an agent in repo beta must be treated as a root inside repo alpha. The
  // beta agent must NOT be admitted to alpha's ancestor chain (which would
  // produce a phantom indent referencing a parent that isn't in the group).
  test("running-only does not connect agents across repo boundaries", () => {
    const tree = new AgentTreeComponent();
    const betaMgr = makeAgent("beta-mgr", "running", {
      repoName: "beta",
      repoPath: "/repos/beta",
    });
    const alphaChild = makeAgent("alpha-child", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
      meta: { ...makeAgent("alpha-child").meta, manager: "beta-mgr" },
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: alphaChild, depth: 0, connector: "└── " },
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: betaMgr, depth: 0, connector: "└── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["alpha-child", "beta-mgr"]);
    // Both should be effective roots in their own repo group → '└── '.
    expect(agentEntries[0]!.connector).toBe("└── ");
    expect(agentEntries[1]!.connector).toBe("└── ");
  });

  // Multi-root single-repo (no repo headers): two visible running roots must
  // both get depth-0 ├── / └── connectors — exercises the visibleRootCount > 1
  // path, which is the branch that must NOT fall into the empty-connector
  // carve-out.
  test("running-only single-repo multi-root produces ├── / └──", () => {
    const tree = new AgentTreeComponent();
    const rootA = makeAgent("root-a", "running", {
      repoName: "myrepo",
      repoPath: "/repos/myrepo",
    });
    const rootB = makeAgent("root-b", "running", {
      repoName: "myrepo",
      repoPath: "/repos/myrepo",
    });
    const flat: FlatEntry[] = [
      { kind: "agent", agent: rootA, depth: 0, connector: "├── " },
      { kind: "agent", agent: rootB, depth: 0, connector: "└── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["root-a", "root-b"]);
    expect(agentEntries[0]!.connector).toBe("├── ");
    expect(agentEntries[1]!.connector).toBe("└── ");
  });

  // Multi-repo: sibling state must reset at each group boundary. Two agents
  // share the same effective parent (null) in their own repo, and each is the
  // sole / last sibling in its repo group — neither should bleed lastByParent
  // from the other repo.
  test("running-only resets sibling state across repo groups", () => {
    const tree = new AgentTreeComponent();
    const alphaChild = makeAgent("child-a", "running", {
      repoName: "alpha",
      repoPath: "/repos/alpha",
    });
    const betaChild = makeAgent("child-X", "running", {
      repoName: "beta",
      repoPath: "/repos/beta",
    });
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: alphaChild, depth: 0, connector: "└── " },
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: betaChild, depth: 0, connector: "└── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const agentEntries = visible.filter((f): f is Extract<FlatEntry, { kind: "agent" }> => f.kind === "agent");
    expect(agentEntries.map((e) => e.agent.id)).toEqual(["child-a", "child-X"]);
    // Each is the sole visible root within its own repo group → '└── '. If
    // group state bled across, child-a would become non-last ('├── ').
    expect(agentEntries[0]!.connector).toBe("└── ");
    expect(agentEntries[1]!.connector).toBe("└── ");
  });

  // --- pinned repos --------------------------------------------------------

  test("togglePinnedRepo flips membership true then false", () => {
    const tree = new AgentTreeComponent();
    expect(tree.pinnedRepoPaths.has("/repos/alpha")).toBe(false);
    expect(tree.togglePinnedRepo("/repos/alpha")).toBe(true);
    expect(tree.pinnedRepoPaths.has("/repos/alpha")).toBe(true);
    expect(tree.togglePinnedRepo("/repos/alpha")).toBe(false);
    expect(tree.pinnedRepoPaths.has("/repos/alpha")).toBe(false);
  });

  test("a pinned empty repo header stays visible under 'non-empty'", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      // Empty repo — normally hidden under 'non-empty'.
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("non-empty");
    // beta is hidden before pinning.
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/beta")).toBe(false);
    // Pin beta — its header now appears despite being empty.
    tree.togglePinnedRepo("/repos/beta");
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/beta")).toBe(true);
  });

  test("a pinned repo's stopped children still filter out under 'running-only'", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      // Repo with only stopped agents — the only state running-only hides.
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("a1", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
      { kind: "agent", agent: makeAgent("a2", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "" },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    // Header is hidden before pinning (all agents stopped, nothing selected).
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/alpha")).toBe(false);
    tree.togglePinnedRepo("/repos/alpha");
    const visible = tree.visibleList;
    // The pinned header is force-shown...
    expect(visible.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/alpha")).toBe(true);
    // ...but its stopped children remain filtered out (children filter normally).
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual([]);
  });

  // BUG-2 acceptance: running-only shows EVERY non-stopped state — running,
  // waiting, complete, and the transient states (merging, rate_limited, …) —
  // and hides ONLY stopped. Nothing but 'stopped' should ever drop out.
  test("running-only shows all non-stopped states and hides only stopped", () => {
    const tree = new AgentTreeComponent();
    const states = [
      "running", "waiting", "complete", "creating", "compacting",
      "rate_limited", "api_error", "api_terms", "api_safeguard", "merging", "restarting",
      "op_stuck", "unknown", "stopped",
    ];
    const flat: FlatEntry[] = [
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      ...states.map((s, i) => ({
        kind: "agent" as const,
        agent: makeAgent(`a-${s}`, s, { repoName: "alpha", repoPath: "/repos/alpha" }),
        depth: 1,
        connector: i === states.length - 1 ? "└── " : "├── ",
      })),
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visibleIds = tree.visibleList
      .filter((f) => f.kind === "agent")
      .map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    // Every state except 'stopped' is shown, in order.
    expect(visibleIds).toEqual(states.filter((s) => s !== "stopped").map((s) => `a-${s}`));
    expect(visibleIds).not.toContain("a-stopped");
  });

  // BUG-2 acceptance: a repo whose agents are ALL stopped is hidden under
  // running-only, while a repo with a (non-running) waiting agent is shown.
  test("running-only hides an all-stopped repo but shows a waiting-only repo", () => {
    const tree = new AgentTreeComponent();
    const flat: FlatEntry[] = [
      // Repo whose only agents are stopped — must be HIDDEN.
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("a1", "stopped", { repoName: "alpha", repoPath: "/repos/alpha" }), depth: 1, connector: "└── " },
      // Repo with a single waiting agent (non-running, non-stopped) — must be SHOWN.
      { kind: "repo-header", repoName: "beta", repoRegistryName: "beta", repoPath: "/repos/beta", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "waiting", { repoName: "beta", repoPath: "/repos/beta" }), depth: 1, connector: "└── " },
    ];
    tree.setFlatList(flat);
    tree.setRepoFilter("running-only");
    const visible = tree.visibleList;
    const repoPaths = visible.filter((f) => f.kind === "repo-header").map((f) => (f as Extract<FlatEntry, { kind: "repo-header" }>).repoPath);
    expect(repoPaths).toEqual(["/repos/beta"]);
    const agentIds = visible.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["b1"]);
  });

  test("nextRepoFilter cycles all → non-empty → running-only → all", () => {
    expect(nextRepoFilter("all")).toBe("non-empty");
    expect(nextRepoFilter("non-empty")).toBe("running-only");
    expect(nextRepoFilter("running-only")).toBe("all");
  });
});

describe("AgentTreeComponent parent-header (groupByParent)", () => {
  /** A flat list with a parent-header above two repo groups nested under it. */
  function makeFlatWithParent(): FlatEntry[] {
    return [
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      { kind: "repo-header", repoName: "bravo", repoRegistryName: "bravo", repoPath: "/Users/x/Developer/bravo", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "running", { repoName: "bravo", repoPath: "/Users/x/Developer/bravo" }), depth: 0, connector: "" },
    ];
  }

  test("visibleList passes parent-header through under filter=all", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    const kinds = tree.visibleList.map((f) => f.kind);
    expect(kinds[0]).toBe("parent-header");
    expect(tree.visibleList.some((f) => f.kind === "parent-header")).toBe(true);
  });

  test("visibleList passes parent-header through under running-only filter", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    tree.setRepoFilter("running-only");
    // Parent-header survives even the strictest filter (it's a pure display device).
    expect(tree.visibleList.some((f) => f.kind === "parent-header")).toBe(true);
    // ...and the running agents/repos are still there.
    const agentIds = tree.visibleList.filter((f) => f.kind === "agent").map((f) => (f as Extract<FlatEntry, { kind: "agent" }>).agent.id);
    expect(agentIds).toEqual(["a1", "b1"]);
  });

  test("running-only still hides a stopped repo but keeps the parent-header", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList([
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("a1", "stopped", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      { kind: "repo-header", repoName: "bravo", repoRegistryName: "bravo", repoPath: "/Users/x/Developer/bravo", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "running", { repoName: "bravo", repoPath: "/Users/x/Developer/bravo" }), depth: 0, connector: "" },
    ]);
    tree.setRepoFilter("running-only");
    const repoPaths = tree.visibleList.filter((f) => f.kind === "repo-header").map((f) => (f as Extract<FlatEntry, { kind: "repo-header" }>).repoPath);
    // Stopped 'alpha' repo hidden; 'bravo' kept. The parent-header stays because
    // 'bravo' (one of its repos) survives.
    expect(repoPaths).toEqual(["/Users/x/Developer/bravo"]);
    expect(tree.visibleList.some((f) => f.kind === "parent-header")).toBe(true);
  });

  // BUG (2026-07-19): under 'running-only', a parent-header whose repos ALL get
  // filtered out (empty or all-stopped) must NOT keep rendering an empty group.
  // Repro from the screenshot: 'automerge'/'ruby' parent groups (no running
  // agents) still appeared as bold-underlined headers with no rows beneath.
  test("running-only hides a parent-header when ALL its repos are filtered out", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList([
      // Group 1: 'Developer' — has a running repo, so it must survive.
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      // Group 2: 'automerge' — a single repo with only stopped agents. Its lone
      // repo-header is hidden, so the parent-header must be hidden too.
      { kind: "parent-header", parentDir: "/Users/x/automerge", displayName: "automerge" },
      { kind: "repo-header", repoName: "amr", repoRegistryName: "amr", repoPath: "/Users/x/automerge/amr", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("m1", "stopped", { repoName: "amr", repoPath: "/Users/x/automerge/amr" }), depth: 0, connector: "" },
      // Group 3: 'ruby' — a single EMPTY repo (no agents at all). Under
      // running-only its repo-header is hidden, so the parent-header must be too.
      { kind: "parent-header", parentDir: "/Users/x/ruby", displayName: "ruby" },
      { kind: "repo-header", repoName: "rb", repoRegistryName: "rb", repoPath: "/Users/x/ruby/rb", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
    ]);
    tree.setRepoFilter("running-only");
    const parentNames = tree.visibleList
      .filter((f) => f.kind === "parent-header")
      .map((f) => (f as Extract<FlatEntry, { kind: "parent-header" }>).displayName);
    // Only 'Developer' (with a surviving repo) remains; the two empty groups go.
    expect(parentNames).toEqual(["Developer"]);
    const repoPaths = tree.visibleList
      .filter((f) => f.kind === "repo-header")
      .map((f) => (f as Extract<FlatEntry, { kind: "repo-header" }>).repoPath);
    expect(repoPaths).toEqual(["/Users/x/Developer/alpha"]);
  });

  // Same rule under the milder 'non-empty' filter: a parent-header whose repos
  // are ALL empty (0 agents) must be hidden.
  test("non-empty hides a parent-header when all its repos are empty", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList([
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      // 'empty' group: a single repo with no agents — hidden under non-empty.
      { kind: "parent-header", parentDir: "/Users/x/empty", displayName: "empty" },
      { kind: "repo-header", repoName: "e1", repoRegistryName: "e1", repoPath: "/Users/x/empty/e1", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
    ]);
    tree.setRepoFilter("non-empty");
    const parentNames = tree.visibleList
      .filter((f) => f.kind === "parent-header")
      .map((f) => (f as Extract<FlatEntry, { kind: "parent-header" }>).displayName);
    expect(parentNames).toEqual(["Developer"]);
  });

  // A parent-header with a SURVIVING repo but also a filtered-out repo must
  // still render (survives because at least one child repo survives).
  test("running-only keeps a parent-header when at least one of its repos survives", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList([
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      // Stopped repo — hidden.
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("a1", "stopped", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      // Running repo — kept, so the parent-header must be kept.
      { kind: "repo-header", repoName: "bravo", repoRegistryName: "bravo", repoPath: "/Users/x/Developer/bravo", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("b1", "running", { repoName: "bravo", repoPath: "/Users/x/Developer/bravo" }), depth: 0, connector: "" },
    ]);
    tree.setRepoFilter("running-only");
    const parentNames = tree.visibleList
      .filter((f) => f.kind === "parent-header")
      .map((f) => (f as Extract<FlatEntry, { kind: "parent-header" }>).displayName);
    expect(parentNames).toEqual(["Developer"]);
  });

  // A pinned repo keeps its parent-header visible even under running-only, since
  // the pinned repo-header itself survives the filter.
  test("running-only keeps a parent-header whose only surviving repo is pinned", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList([
      { kind: "parent-header", parentDir: "/Users/x/pinned", displayName: "pinned" },
      { kind: "repo-header", repoName: "p1", repoRegistryName: "p1", repoPath: "/Users/x/pinned/p1", hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false },
      { kind: "agent", agent: makeAgent("p1a", "stopped", { repoName: "p1", repoPath: "/Users/x/pinned/p1" }), depth: 0, connector: "" },
    ]);
    tree.pinnedRepoPaths.add("/Users/x/pinned/p1");
    tree.setRepoFilter("running-only");
    // The pinned repo survives → its parent-header must survive too.
    expect(tree.visibleList.some((f) => f.kind === "parent-header")).toBe(true);
    const repoPaths = tree.visibleList
      .filter((f) => f.kind === "repo-header")
      .map((f) => (f as Extract<FlatEntry, { kind: "repo-header" }>).repoPath);
    expect(repoPaths).toEqual(["/Users/x/pinned/p1"]);
  });

  test("render does not crash and shows the parent displayName + indented repos", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    const lines = tree.render(80);
    const joined = lines.join("\n");
    expect(joined).toContain("Developer");
    // Repo-headers are indented 2 spaces under the parent when grouping is active.
    const alphaLine = lines.find((l) => l.includes("alpha"));
    expect(alphaLine).toBeDefined();
    expect(alphaLine!).toContain("  ");
  });

  test("moveSelection skips the inert parent-header (never selects it)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    // j from no-selection selects the FIRST row; index 0 is a parent-header,
    // which must be skipped — selection lands on the alpha repo-header instead.
    tree.moveSelection(1);
    expect(tree.selection).not.toBeNull();
    expect(tree.selection?.kind).not.toBe("parent-header");
    expect(tree.selection?.kind).toBe("repo-header");
    expect((tree.selection as { repoPath: string }).repoPath).toBe("/Users/x/Developer/alpha");
  });

  test("cycling j all the way down never crashes on the parent-header", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    // Press j through the whole list twice; must never throw or select the parent-header.
    for (let i = 0; i < 12; i++) {
      tree.moveSelection(1);
      expect(tree.selection?.kind).not.toBe("parent-header");
    }
  });

  test("selectByRepoPath works with a parent-header in the list", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatWithParent());
    const found = tree.selectByRepoPath("/Users/x/Developer/bravo");
    expect(found).toBe(true);
    expect(tree.selectedRepoPath).toBe("/Users/x/Developer/bravo");
  });

  // Reviewer's exact repro layout: TWO parent groups, each with one repo + one
  // agent, so a parent-header sits BETWEEN two selectable regions. This is what
  // exposes the up-navigation dead-end.
  //   0 parent Developer / 1 repo alpha / 2 agent a1
  //   3 parent Projects  / 4 repo charlie / 5 agent c1
  function makeFlatTwoGroups(): FlatEntry[] {
    return [
      { kind: "parent-header", parentDir: "/Users/x/Developer", displayName: "Developer" },
      { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/Users/x/Developer/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("a1", "running", { repoName: "alpha", repoPath: "/Users/x/Developer/alpha" }), depth: 0, connector: "" },
      { kind: "parent-header", parentDir: "/Users/x/Projects", displayName: "Projects" },
      { kind: "repo-header", repoName: "charlie", repoRegistryName: "charlie", repoPath: "/Users/x/Projects/charlie", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
      { kind: "agent", agent: makeAgent("c1", "running", { repoName: "charlie", repoPath: "/Users/x/Projects/charlie" }), depth: 0, connector: "" },
    ];
  }

  // BLOCKER regression: moveSelection(-1) INTO a parent-header must continue
  // UPWARD (skip past it) instead of bouncing back down.
  test("k (up) into a parent-header lands on the previous group's last agent", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatTwoGroups());
    // Land on 'charlie' repo-header (idx 4), the first selectable row after the
    // 'Projects' parent-header at idx 3.
    tree.selectByRepoPath("/Users/x/Projects/charlie");
    expect(tree.selectedRepoPath).toBe("/Users/x/Projects/charlie");
    // Press k: idx 4 → 3 (parent-header) must be SKIPPED UPWARD to idx 2 (a1),
    // NOT bounced back to charlie.
    tree.moveSelection(-1);
    expect(tree.selection?.kind).toBe("agent");
    expect(tree.selectedAgent?.id).toBe("a1");
  });

  // BLOCKER regression: k from the FIRST selectable row (with a parent-header
  // above it at idx 0) must WRAP to the last row, not dead-end.
  test("k from the first selectable row wraps past the top parent-header to the last row", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatTwoGroups());
    // Select alpha (idx 1) — the first selectable row (idx 0 is a parent-header).
    tree.selectByRepoPath("/Users/x/Developer/alpha");
    expect(tree.selectedRepoPath).toBe("/Users/x/Developer/alpha");
    // Press k: idx 1 → 0 (parent-header) → wrap to last selectable (idx 5, c1).
    tree.moveSelection(-1);
    expect(tree.selection?.kind).toBe("agent");
    expect(tree.selectedAgent?.id).toBe("c1");
  });

  // Down-navigation still works (j across a parent-header boundary).
  test("j (down) across a parent-header lands on the next group's repo-header", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatTwoGroups());
    // Select a1 (idx 2), the last row of the first group.
    selectById(tree, "a1");
    expect(tree.selectedAgent?.id).toBe("a1");
    // Press j: idx 2 → 3 (Projects parent-header) skipped DOWN to idx 4 (charlie).
    tree.moveSelection(1);
    expect(tree.selection?.kind).toBe("repo-header");
    expect(tree.selectedRepoPath).toBe("/Users/x/Projects/charlie");
  });

  // Full up-cycle never crashes and never lands on a parent-header.
  test("cycling k all the way up never crashes on a parent-header", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatTwoGroups());
    tree.moveSelection(-1); // no-selection + k → last row (c1)
    for (let i = 0; i < 12; i++) {
      tree.moveSelection(-1);
      expect(tree.selection?.kind).not.toBe("parent-header");
      expect(tree.selection).not.toBeNull();
    }
  });

  test("render: agent rows indent under their repo (agent not left of its repo-header)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlatTwoGroups());
    const lines = tree.render(80);
    const parentLine = lines.find((l) => l.includes("Developer"))!;
    const repoLine = lines.find((l) => l.includes("alpha"))!;
    const agentLine = lines.find((l) => l.includes("a1"))!;
    // Leading-space count: parent (0) < repo (2) <= agent (2). The agent must
    // NOT sit left of its repo-header.
    const lead = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").match(/^ */)![0].length;
    expect(lead(parentLine)).toBe(0);
    expect(lead(repoLine)).toBe(2);
    expect(lead(agentLine)).toBeGreaterThanOrEqual(2);
  });
});

describe("AgentTreeComponent favorites view", () => {
  type AgentEntry = Extract<FlatEntry, { kind: "agent" }>;

  function agentIn(id: string, repo: string, manager: string | null, state = "running"): Agent {
    return makeAgent(id, state, {
      repoName: repo,
      repoPath: `/repos/${repo}`,
      meta: { ...makeAgent(id).meta, manager },
    });
  }

  function header(repo: string, agents: Agent[]): FlatEntry {
    return {
      kind: "repo-header",
      repoName: repo,
      repoRegistryName: repo,
      repoPath: `/repos/${repo}`,
      hasAgents: agents.length > 0,
      hasRunningAgents: agents.some((a) => isRunningState(a.state)),
      hasNonStoppedAgents: agents.some((a) => isVisibleUnderRunningFilter(a.state)),
    };
  }

  function row(agent: Agent, connector: string): FlatEntry {
    return { kind: "agent", agent, depth: 0, connector };
  }

  /**
   * Built with the real buildAgentTree + flattenAgentTree: coordinator, then
   *   alpha: mgr → child → grandchild (meta.manager), plus an unrelated root `other`
   *   beta:  x-spawned (spawned by mgr from alpha via `ib new-agent --repo`:
   *          meta.spawned_by only, no meta.manager), plus an unrelated `beta-solo`
   *   gamma: empty repo
   */
  function makeFixture(states: Record<string, string> = {}): FlatEntry[] {
    const s = (id: string) => states[id] ?? "running";
    const agents = [
      agentIn("mgr", "alpha", null, s("mgr")),
      agentIn("child", "alpha", "mgr", s("child")),
      agentIn("grandchild", "alpha", "child", s("grandchild")),
      agentIn("other", "alpha", null, s("other")),
      agentIn("x-spawned", "beta", null, s("x-spawned")),
      agentIn("beta-solo", "beta", null, s("beta-solo")),
    ];
    // Distinct creation times keep sibling order deterministic (oldest first).
    agents.forEach((a, i) => { a.meta.created_epoch = 1735689600 + i; });
    agents[4]!.meta.spawned_by = { agent_id: "mgr", repo_path: "/repos/alpha" };
    const repos = ["alpha", "beta", "gamma"].map((name) => ({ name, path: `/repos/${name}` }));
    return flattenAgentTree(buildAgentTree(agents), repos, { state: "running", age: "1m" });
  }

  const agentIds = (tree: AgentTreeComponent) =>
    tree.visibleList.filter((f): f is AgentEntry => f.kind === "agent").map((f) => f.agent.id);
  const repoPaths = (tree: AgentTreeComponent) =>
    tree.visibleList
      .filter((f): f is Extract<FlatEntry, { kind: "repo-header" }> => f.kind === "repo-header")
      .map((f) => f.repoPath);
  const connectorOf = (tree: AgentTreeComponent, id: string) =>
    tree.visibleList.find((f): f is AgentEntry => f.kind === "agent" && f.agent.id === id)?.connector;

  test("shows a favorite and all its same-repo descendants, recursively", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["mgr", "child", "grandchild"]);
    // Repo headers only for repos with a shown agent.
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
    // The system coordinator always shows, first.
    expect(tree.visibleList[0]!.kind).toBe("system-coordinator");
  });

  // The scroll offset is shared with the Agents tab. A Favorites list that
  // fits the pane must render from its top, even when the Agents tab was
  // scrolled far down to the selected row.
  test("switching to a Favorites list that fits the pane shows it unscrolled", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    for (let i = 10; i < 15; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    selectById(tree, "agent-14");
    expect(tree.render(80).join("\n")).toContain("▲");
    tree.setFavoritesOnly(true);
    const lines = tree.render(80);
    expect(lines.length).toBe(5);
    expect(lines.join("\n")).not.toContain("more");
    expect(lines[0]).toContain("agent-10");
    // Back on the Agents tab, the selected row is scrolled into view again.
    tree.setFavoritesOnly(false);
    const back = tree.render(80);
    expect(back.some((l) => l.includes("agent-14") && l.includes(REVERSE))).toBe(true);
  });

  // The sidebar sets each tab's maxHeight only at the next render. With the
  // tree shrunk ({), Agents gets 5 lines and a 6-row Favorites list gets 4:
  // the tab switch scrolls at height 5, the render draws at height 4.
  test("switching to a Favorites list drawn at a smaller height keeps the selected row in view", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    for (let i = 10; i < 15; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    tree.maxHeight = 5;
    selectById(tree, "agent-15"); // not a favorite: kept by the selected-row carve-out
    tree.setFavoritesOnly(true);
    tree.maxHeight = 4;
    const lines = tree.render(80);
    expect(lines.length).toBe(4);
    expect(lines.some((l) => l.includes("agent-15") && l.includes(REVERSE))).toBe(true);
  });

  test("a Favorites list that fits and then grows past the pane still shows from its top", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    for (let i = 10; i < 15; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    selectById(tree, "agent-14");
    tree.setFavoritesOnly(true);
    for (let i = 15; i < 18; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    const lines = tree.render(80);
    expect(lines[0]).toContain("agent-10");
    expect(lines.join("\n")).not.toContain("▲");
    expect(lines[lines.length - 1]).toContain("▼");
  });

  // Same, with no selection: a Teams team-anchor selection deselects the
  // Agents tree (mirrorSelectionToVisibleTree) and leaves its offset behind.
  test("with no selection, a Favorites list that fits and then grows still shows from its top", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat(Array.from({ length: 20 }, (_, i) => makeAgent(`agent-${i}`))));
    for (let i = 10; i < 15; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    selectById(tree, "agent-14");
    tree.deselect();
    tree.setFavoritesOnly(true);
    for (let i = 15; i < 18; i++) tree.toggleFavorite(keyOf(tree, `agent-${i}`));
    const lines = tree.render(80);
    expect(lines[0]).toContain("agent-10");
    expect(lines.join("\n")).not.toContain("▲");
    expect(lines[lines.length - 1]).toContain("▼");
  });

  test("an agent a favorite spawned in another repo (meta.spawned_by only) is not shown", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.toggleFavorite(keyOf(tree, "beta-solo"));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["mgr", "child", "grandchild", "beta-solo"]);
    expect(agentIds(tree)).not.toContain("x-spawned");
    // Favoriting it directly does show it.
    tree.toggleFavorite(keyOf(tree, "x-spawned"));
    expect(agentIds(tree)).toContain("x-spawned");
  });

  test("the ancestor walk stops at a manager in another repo", () => {
    // Defensive: meta.manager is never cross-repo in practice. If it were, the
    // manager is looked up in the agent's own repo (buildAgentTree too, which
    // leaves `foreign` an orphan root of beta), so it is not in the favorite
    // manager's view.
    const mgr = agentIn("mgr", "alpha", null);
    const foreign = agentIn("foreign", "beta", "mgr");
    foreign.meta.created_epoch = mgr.meta.created_epoch + 1;
    const repos = ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }));
    const tree = new AgentTreeComponent();
    tree.setFlatList(flattenAgentTree(buildAgentTree([mgr, foreign]), repos));
    expect(tree.visibleList.some((f) => f.kind === "agent" && f.agent.id === "foreign")).toBe(true);
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["mgr"]);
  });

  test("orphans of a gone favorite manager still show", () => {
    // `mgr` was retired/merged (not in the flat list) while still a favorite;
    // ib does not cascade, so its children live on as orphans in the repo.
    const child = agentIn("child", "alpha", "mgr");
    const grandchild = agentIn("grandchild", "alpha", "child");
    const unrelated = agentIn("unrelated", "alpha", null);
    grandchild.meta.created_epoch = child.meta.created_epoch + 1;
    unrelated.meta.created_epoch = child.meta.created_epoch + 2;
    const repos = [{ name: "alpha", path: "/repos/alpha" }];
    const tree = new AgentTreeComponent();
    tree.setFlatList(flattenAgentTree(buildAgentTree([child, grandchild, unrelated]), repos));
    tree.toggleFavorite(localAgentKey(tree.machineName, { repoRegistryName: "alpha", id: "mgr" }));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["child", "grandchild"]);
  });

  test("a gone favorite manager counts only in its own repo: the same id in another repo does not", () => {
    const child = agentIn("child", "alpha", "mgr");
    const otherChild = agentIn("other-child", "beta", "mgr");
    otherChild.meta.created_epoch = child.meta.created_epoch + 1;
    const repos = ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }));
    const tree = new AgentTreeComponent();
    tree.setFlatList(flattenAgentTree(buildAgentTree([child, otherChild]), repos));
    tree.toggleFavorite(localAgentKey(tree.machineName, { repoRegistryName: "alpha", id: "mgr" }));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["child"]);
  });

  test("a favorite descendant does not bring in its ancestors or siblings", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "grandchild"));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["grandchild"]);
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
  });

  test("a pinned repo without favorites is hidden", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "other"));
    tree.togglePinnedRepo("/repos/beta");
    tree.togglePinnedRepo("/repos/gamma");
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["other"]);
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
    // Pins still apply outside the Favorites view.
    tree.setFavoritesOnly(false);
    tree.setRepoFilter("non-empty");
    expect(repoPaths(tree)).toEqual(["/repos/alpha", "/repos/beta", "/repos/gamma"]);
  });

  test("turning the view off restores the full list", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.setFavoritesOnly(true);
    tree.setFavoritesOnly(false);
    expect(agentIds(tree)).toEqual(["mgr", "child", "grandchild", "other", "x-spawned", "beta-solo"]);
    expect(repoPaths(tree)).toEqual(["/repos/alpha", "/repos/beta", "/repos/gamma"]);
    expect(tree.visibleList[0]!.kind).toBe("system-coordinator");
  });

  test("the selected non-favorite agent stays visible and selected until the selection moves away", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.toggleFavorite(keyOf(tree, "beta-solo"));
    expect(selectById(tree, "other")).toBe(true);
    tree.setFavoritesOnly(true);
    // Switching to the view never changes the selection.
    expect(tree.selectedAgent?.id).toBe("other");
    expect(agentIds(tree)).toEqual(["mgr", "child", "grandchild", "other", "beta-solo"]);
    // j moves to the next visible row (the beta header); `other` then drops out
    // and the index re-resolves against the shorter list.
    tree.moveSelection(1);
    expect(tree.selectedRepoPath).toBe("/repos/beta");
    expect(agentIds(tree)).toEqual(["mgr", "child", "grandchild", "beta-solo"]);
    tree.moveSelection(-1);
    expect(tree.selectedAgent?.id).toBe("grandchild");
  });

  test("a selected favoriteless repo header stays visible until the selection moves away", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    expect(tree.selectByRepoPath("/repos/gamma")).toBe(true);
    tree.setFavoritesOnly(true);
    expect(tree.selectedRepoPath).toBe("/repos/gamma");
    expect(repoPaths(tree)).toEqual(["/repos/alpha", "/repos/gamma"]);
    tree.moveSelection(-1);
    expect(tree.selectedAgent?.id).toBe("grandchild");
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
  });

  test("the system coordinator always shows, selected or not, with or without favorites", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.setFavoritesOnly(true);
    // No favorites: the coordinator is the only row.
    expect(tree.visibleList.map((f) => f.kind)).toEqual(["system-coordinator"]);
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.selectFirstRow();
    expect(tree.isSystemCoordinatorSelected).toBe(true);
    tree.moveSelection(1);
    expect(tree.selectedRepoPath).toBe("/repos/alpha");
    expect(tree.visibleList[0]!.kind).toBe("system-coordinator");
    // It also shows under the V filter.
    tree.setRepoFilter("running-only");
    expect(tree.visibleList[0]!.kind).toBe("system-coordinator");
    // j/k reach it from the favorites.
    tree.moveSelection(-1);
    expect(tree.isSystemCoordinatorSelected).toBe(true);
  });

  test("selectSystemCoordinator force-selects the coordinator (the @-jump)", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.setFavoritesOnly(true);
    // From a sticky-revealed favoriteless header: the jump lands on the
    // coordinator and the header drops out again.
    expect(tree.selectByRepoPath("/repos/gamma")).toBe(true);
    expect(tree.selectSystemCoordinator()).toBe(true);
    expect(tree.isSystemCoordinatorSelected).toBe(true);
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
    // From no-selection.
    tree.deselect();
    expect(tree.selectSystemCoordinator()).toBe(true);
    expect(tree.isSystemCoordinatorSelected).toBe(true);
  });

  test("selectSystemCoordinator returns false when there is no coordinator row", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture().filter((f) => f.kind !== "system-coordinator"));
    expect(tree.selectSystemCoordinator()).toBe(false);
    expect(tree.selection).toBeNull();
  });

  test("connectors are rebuilt when a non-favorite manager is hidden", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "child"));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["child", "grandchild"]);
    // child's manager is hidden, so child is the sole visible root of alpha.
    expect(connectorOf(tree, "child")).toBe("└── ");
    expect(connectorOf(tree, "grandchild")).toBe("    └── ");
  });

  test("composes with running-only: favorites first, then the V filter", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture({ grandchild: "stopped", "x-spawned": "stopped" }));
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.toggleFavorite(keyOf(tree, "x-spawned"));
    tree.setFavoritesOnly(true);
    tree.setRepoFilter("running-only");
    expect(agentIds(tree)).toEqual(["mgr", "child"]);
    // beta still has a running agent (beta-solo), so the V filter alone would
    // keep its header — but beta's only favorite is stopped, so it is hidden.
    expect(repoPaths(tree)).toEqual(["/repos/alpha"]);
  });

  test("toggleFavorite adds and removes rows in the view", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.setFavoritesOnly(true);
    const kinds = () => tree.visibleList.map((f) => f.kind);
    expect(kinds()).toEqual(["system-coordinator"]);
    expect(tree.toggleFavorite(keyOf(tree, "beta-solo"))).toBe(true);
    expect(tree.favoriteAgentIds.has(keyOf(tree, "beta-solo"))).toBe(true);
    expect(agentIds(tree)).toEqual(["beta-solo"]);
    expect(tree.toggleFavorite(keyOf(tree, "beta-solo"))).toBe(false);
    expect(tree.favoriteAgentIds.has(keyOf(tree, "beta-solo"))).toBe(false);
    expect(kinds()).toEqual(["system-coordinator"]);
  });

  test("addFavorite adds a row to the view and never unfavorites", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.setFavoritesOnly(true);
    tree.addFavorite(keyOf(tree, "beta-solo"));
    expect(tree.favoriteAgentIds.has(keyOf(tree, "beta-solo"))).toBe(true);
    expect(agentIds(tree)).toEqual(["beta-solo"]);
    // A second call keeps it a favorite (unlike toggleFavorite).
    tree.addFavorite(keyOf(tree, "beta-solo"));
    expect(tree.favoriteAgentIds.has(keyOf(tree, "beta-solo"))).toBe(true);
    expect(agentIds(tree)).toEqual(["beta-solo"]);
  });

  test("unfavoriting the selected agent keeps it visible until the selection moves away", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.toggleFavorite(keyOf(tree, "other"));
    tree.setFavoritesOnly(true);
    expect(selectById(tree, "other")).toBe(true);
    tree.toggleFavorite(keyOf(tree, "other"));
    expect(tree.selectedAgent?.id).toBe("other");
    expect(agentIds(tree)).toContain("other");
    tree.moveSelection(-1);
    expect(tree.selectedAgent?.id).toBe("grandchild");
    expect(agentIds(tree)).not.toContain("other");
  });

  test("hides a parent-header whose repos have no favorites", () => {
    const tree = new AgentTreeComponent();
    const a1 = agentIn("a1", "alpha", null);
    const b1 = agentIn("b1", "bravo", null);
    tree.setFlatList([
      { kind: "parent-header", parentDir: "/x/Developer", displayName: "Developer" },
      header("alpha", [a1]),
      row(a1, "└── "),
      { kind: "parent-header", parentDir: "/x/Other", displayName: "Other" },
      header("bravo", [b1]),
      row(b1, "└── "),
    ]);
    tree.toggleFavorite(keyOf(tree, "a1"));
    tree.setFavoritesOnly(true);
    const parents = tree.visibleList
      .filter((f): f is Extract<FlatEntry, { kind: "parent-header" }> => f.kind === "parent-header")
      .map((f) => f.displayName);
    expect(parents).toEqual(["Developer"]);
    expect(agentIds(tree)).toEqual(["a1"]);
  });

  test("meta.manager cycles do not hang the ancestor walk", () => {
    const tree = new AgentTreeComponent();
    const a = agentIn("cyc-a", "alpha", "cyc-b");
    const b = agentIn("cyc-b", "alpha", "cyc-a");
    const self = agentIn("cyc-self", "alpha", "cyc-self");
    tree.setFlatList([header("alpha", [a, b, self]), row(a, "├── "), row(b, "├── "), row(self, "└── ")]);
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual([]);
    tree.toggleFavorite(keyOf(tree, "cyc-a"));
    expect(agentIds(tree)).toEqual(["cyc-a", "cyc-b"]);
  });

  test("an empty view renders the favorites hint instead of 'No agents found'", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.setFavoritesOnly(true);
    const text = tree.render(60).join("\n");
    expect(text).toContain("No favorites — press . on an agent");
    expect(text).not.toContain("No agents found");
    tree.setFavoritesOnly(false);
    tree.setFlatList([]);
    expect(tree.render(60).join("\n")).toContain("No agents found");
  });

  test("the hint renders under the coordinator row, and goes away once a favorite shows", () => {
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.setFavoritesOnly(true);
    const lines = tree.render(60).map(plain);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("coordinator");
    expect(lines[1]).toContain("No favorites — press . on an agent");
    // The sidebar sizes the tree from renderRowCount, which counts the hint row.
    expect(tree.renderRowCount).toBe(2);
    tree.toggleFavorite(keyOf(tree, "mgr"));
    expect(tree.render(60).join("\n")).not.toContain("No favorites");
    expect(tree.renderRowCount).toBe(tree.visibleList.length);
    // A tree forced to one row (the user shrank it with `{`) keeps the
    // coordinator row only.
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.maxHeight = 1;
    expect(tree.render(60).map(plain)).toHaveLength(1);
  });

  test("an empty view says the V filter hides the favorites when favorites exist", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture({ mgr: "stopped", child: "stopped", grandchild: "stopped" }));
    tree.toggleFavorite(keyOf(tree, "mgr"));
    tree.setFavoritesOnly(true);
    tree.setRepoFilter("running-only");
    expect(tree.visibleList.map((f) => f.kind)).toEqual(["system-coordinator"]);
    const text = tree.render(60).join("\n");
    expect(text).toContain("No favorites match the V filter");
    expect(text).not.toContain("press . on an agent");
  });

  test("an empty view says the V filter hides the stopped orphans of a gone favorite manager", () => {
    // `mgr` is gone from the flat list but still a favorite; its orphan
    // `child` counts as a favorite row, and running-only hides it.
    const child = agentIn("child", "alpha", "mgr", "stopped");
    const unrelated = agentIn("unrelated", "alpha", null);
    unrelated.meta.created_epoch = child.meta.created_epoch + 1;
    const tree = new AgentTreeComponent();
    tree.setFlatList(flattenAgentTree(buildAgentTree([child, unrelated]), [{ name: "alpha", path: "/repos/alpha" }]));
    tree.toggleFavorite(localAgentKey(tree.machineName, { repoRegistryName: "alpha", id: "mgr" }));
    tree.setFavoritesOnly(true);
    expect(agentIds(tree)).toEqual(["child"]);
    tree.setRepoFilter("running-only");
    expect(tree.visibleList).toEqual([]);
    const text = tree.render(60).join("\n");
    expect(text).toContain("No favorites match the V filter");
    expect(text).not.toContain("press . on an agent");
  });

  test("an empty view with only ids of gone agents shows the press-'.' hint", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFixture());
    tree.toggleFavorite(localAgentKey(tree.machineName, { repoRegistryName: "alpha", id: "agent-that-is-gone" }));
    tree.setFavoritesOnly(true);
    tree.setRepoFilter("running-only");
    const text = tree.render(60).join("\n");
    expect(text).toContain("No favorites — press . on an agent");
    expect(text).not.toContain("V filter");
  });
});

describe("agent-tree helpers", () => {
  test("displayState maps unknown to running", () => {
    expect(displayState("unknown")).toBe("running");
    expect(displayState("waiting")).toBe("waiting");
  });

  test("computeStateColWidth respects the minimum", () => {
    const flat = makeFlat([makeAgent("a", "running")]);
    expect(computeStateColWidth(flat)).toBeGreaterThanOrEqual(8);
  });

  test("computeStateColWidth sizes a peer row for the longest link word whatever its link status, so the tree does not shift", () => {
    for (const linkStatus of ["connecting", "connected", "offline"] as const) {
      expect(PEER_LINK_WORD_WIDTH).toBeGreaterThanOrEqual(linkStatus.length);
      const peer: FlatEntry = { kind: "remote-coordinator", peerId: "a1".repeat(32), peerName: "Laptop", state: null, linkStatus, connectedAt: null, lastOkAt: null };
      expect(computeStateColWidth([...makeFlat([makeAgent("a", "running")]), peer])).toBe(PEER_LINK_WORD_WIDTH);
    }
  });

  test("formatAgentRow renders the id", () => {
    const row = formatAgentRow(makeAgent("agent-x"), "", false, 80, 20);
    expect(row).toContain("agent-x");
  });

  test("formatAgentRow puts a yellow ★ between the icon and the name for a favorite only", () => {
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const fav = formatAgentRow(makeAgent("agent-x"), "├── ", false, 60, 20, 8, false, true);
    expect(plain(fav).startsWith("├── ◆ ★ agent-x")).toBe(true);
    expect(fav).toContain(`${YELLOW}★${RESET} agent-x`);
    const notFav = formatAgentRow(makeAgent("agent-x"), "├── ", false, 60, 20);
    expect(plain(notFav).startsWith("├── ◆ agent-x")).toBe(true);
    expect(notFav).not.toContain("★");
  });

  test("the star keeps the question-red name and works on a selected row", () => {
    const row = formatAgentRow(makeAgent("agent-x"), "", true, 40, 20, 8, true, true);
    // Selected: starts REVERSE, the star is uncolored (no yellow under REVERSE), full width.
    expect(row.startsWith(REVERSE)).toBe(true);
    expect(row).toContain(`★ ${RED}agent-x`);
    expect(row).not.toContain(YELLOW);
    expect(row.endsWith(RESET)).toBe(true);
    expect(visibleWidth(row)).toBe(40);
  });

  test("tree render keeps the state column aligned between favorite and non-favorite rows", () => {
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat([makeAgent("agent-fav"), makeAgent("agent-plain")]));
    tree.favoriteAgentIds.add(keyOf(tree, "agent-fav"));
    for (const width of [50, 100]) {
      const lines = tree.render(width).map(plain);
      const favLine = lines.find((l) => l.includes("agent-fav"))!;
      const plainLine = lines.find((l) => l.includes("agent-plain"))!;
      expect(favLine).toContain("◆ ★ agent-fav");
      expect(plainLine).not.toContain("★");
      expect(favLine.indexOf("running")).toBe(plainLine.indexOf("running"));
    }
  });

  test("a selected favorite row in the tree is reversed across its full width", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(makeFlat([makeAgent("agent-fav"), makeAgent("agent-plain")]));
    tree.toggleFavorite(keyOf(tree, "agent-fav"));
    tree.moveSelection(1);
    const line = tree.render(50).find((l) => l.includes("agent-fav"))!;
    expect(line.startsWith(REVERSE)).toBe(true);
    expect(line).toContain("◆ ★ agent-fav");
    expect(line).not.toContain(YELLOW);
    expect(visibleWidth(line)).toBe(50);
  });

  test("MAX_TREE_HEIGHT is 7", () => {
    expect(MAX_TREE_HEIGHT).toBe(7);
  });
});

// SPEC §17.1: every agent row is keyed by its fully qualified id
// `<machine>/<repo>/<agent>`, so the same agent id in two repos, or on a peer,
// is a row of its own.
describe("fully qualified row keys", () => {
  type AgentEntry = Extract<FlatEntry, { kind: "agent" }>;

  function inRepo(id: string, repo: string, manager: string | null, order: number): Agent {
    const agent = makeAgent(id, "running", { repoName: repo, repoPath: `/repos/${repo}` });
    agent.meta = { ...agent.meta, manager, created_epoch: 1735689600 + order };
    return agent;
  }

  /** Repos alpha and beta each have an agent `dup`; alpha's has a child `kid`. On machine "studio". */
  function twoRepos(): { tree: AgentTreeComponent; alphaDup: Agent; betaDup: Agent } {
    const alphaDup = inRepo("dup", "alpha", null, 0);
    const kid = inRepo("kid", "alpha", "dup", 1);
    const betaDup = inRepo("dup", "beta", null, 2);
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    const repos = ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }));
    tree.setFlatList(flattenAgentTree(buildAgentTree([alphaDup, kid, betaDup]), repos));
    return { tree, alphaDup, betaDup };
  }

  const rows = (tree: AgentTreeComponent) =>
    tree.visibleList.map((f) => (f.kind === "agent" ? `${f.connector}${tree.agentKey(f.agent)}` : f.kind === "repo-header" ? `[${f.repoName}]` : f.kind));

  test("the same id in two local repos is two rows; a child nests only under its own repo's manager", () => {
    const { tree, alphaDup, betaDup } = twoRepos();
    expect(rows(tree)).toEqual(["[alpha]", "└── studio/alpha/dup", "    └── studio/alpha/kid", "[beta]", "└── studio/beta/dup"]);
    expect(betaDup.children).toEqual([]);
    expect(alphaDup.children.map((a) => a.id)).toEqual(["kid"]);
  });

  test("a scheduled message marks only the matching repo's agent and preserves state alignment", () => {
    const { tree, alphaDup, betaDup } = twoRepos();
    betaDup.meta.nickname = "scheduled";
    tree.scheduledAgentKeys = new Set([tree.agentKey(betaDup)]);
    const lines = tree.render(60).map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const first = lines.find(l => l.includes("dup"))!;
    const second = lines.find(l => l.includes("scheduled"))!;
    expect(first).not.toContain("⏱");
    expect(second).toContain("scheduled ⏱");
    expect(visibleWidth(first.slice(0, first.indexOf(alphaDup.state))))
      .toBe(visibleWidth(second.slice(0, second.indexOf(betaDup.state))));
  });

  test("each row can be selected on its own, and stays selected when the list is rebuilt", () => {
    const { tree, alphaDup, betaDup } = twoRepos();
    expect(tree.selectAgent(betaDup)).toBe(true);
    expect(tree.selectedAgent).toBe(betaDup);
    expect(tree.selectAgent(alphaDup)).toBe(true);
    expect(tree.selectedAgent).toBe(alphaDup);
    tree.selectAgentByKey("studio/beta/dup");
    tree.setFlatList([...tree.flatList]);
    expect(tree.selectedAgent).toBe(betaDup);
    expect(tree.selectAgentByKey("studio/gamma/dup")).toBe(false);
  });

  test("j reaches both rows, and k comes back", () => {
    const { tree } = twoRepos();
    const down: string[] = [];
    for (let i = 0; i < tree.visibleList.length; i++) {
      tree.moveSelection(1);
      const agent = tree.selectedAgent;
      down.push(agent ? tree.agentKey(agent) : tree.selection?.kind ?? "none");
    }
    expect(down).toEqual(["repo-header", "studio/alpha/dup", "studio/alpha/kid", "repo-header", "studio/beta/dup"]);
    tree.moveSelection(-1);
    tree.moveSelection(-1);
    expect(tree.agentKey(tree.selectedAgent!)).toBe("studio/alpha/kid");
  });

  test("favoriting one does not favorite the other: star, Favorites view and V-filter connectors", () => {
    const { tree, alphaDup, betaDup } = twoRepos();
    tree.toggleFavorite(tree.agentKey(betaDup));
    expect([...tree.favoriteAgentIds]).toEqual(["studio/beta/dup"]);
    expect(tree.isFavorite(betaDup)).toBe(true);
    expect(tree.isFavorite(alphaDup)).toBe(false);
    const lines = tree.render(80);
    const starred = lines.filter((l) => l.includes("★"));
    expect(starred).toHaveLength(1);
    expect(lines.indexOf(starred[0]!)).toBe(lines.length - 1);

    tree.setFavoritesOnly(true);
    expect(rows(tree)).toEqual(["[beta]", "└── studio/beta/dup"]);
    tree.setFavoritesOnly(false);
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(["[alpha]", "└── studio/alpha/dup", "    └── studio/alpha/kid", "[beta]", "└── studio/beta/dup"]);
  });

  test("the same agent id locally, on a peer, and on two peers is a row of its own each", () => {
    const { tree } = twoRepos();
    const remote = { id: "dup", nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", state: "running", agentType: "worker", manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const };
    const link = (id: string, name: string) => ({ id, name, connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, repos: [{ registryName: remote.repoRegistryName, displayName: remote.repoName, remoteUrl: null, relPath: null }], agents: [remote], questions: [] });
    tree.setPeerLinks([link("a1".repeat(32), "Laptop"), link("b2".repeat(32), "Desk")]);
    const keys: string[] = [];
    for (let i = 0; i < tree.visibleList.length; i++) {
      tree.moveSelection(1);
      const sel = tree.selection;
      if (sel?.kind === "agent") keys.push(tree.agentKey(sel.agent));
      if (sel?.kind === "remote" && sel.entry.kind === "remote-agent") keys.push(peerEntryKey(sel.entry));
    }
    expect(keys).toEqual(["studio/alpha/dup", "studio/alpha/kid", "Laptop/alpha/dup", "Desk/alpha/dup", "studio/beta/dup"]);
    expect(tree.selectedAgent?.repoRegistryName).toBe("beta");
  });

  test("local and peer agents under one header draw in their roots' spawn order, each subtree whole", () => {
    const local = (id: string, manager: string | null, epoch: number, state = "running", repo = "alpha") => {
      const agent = makeAgent(id, state, { repoName: repo, repoPath: `/repos/${repo}` });
      agent.meta = { ...agent.meta, manager, created_epoch: epoch };
      return agent;
    };
    const remote = (id: string, manager: string | null, createdEpoch: number) =>
      ({ id, nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha", state: "running", agentType: "worker", manager, createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    const peer = (agents: ReturnType<typeof remote>[]) => [{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1,
      coordinator: null, lastError: null, repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], agents, questions: [] }];
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    const agents = [local("old", null, 100), local("old-kid", "old", 150), local("new", null, 400, "stopped"), local("solo", null, 0, "running", "beta")];
    tree.setFlatList(flattenAgentTree(buildAgentTree(agents), ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }))));
    const drawn = () => tree.visibleList.map((f) => f.kind === "agent" ? `${f.connector}${tree.agentKey(f.agent)}`
      : f.kind === "remote-agent" ? `${f.connector}${peerEntryKey(f)}` : f.kind === "repo-header" ? `[${f.repoName}]` : f.kind);

    // The peer sends its newest agent first.
    tree.setPeerLinks(peer([remote("newest", null, 500), remote("mid", null, 200), remote("mid-kid", "mid", 250)]));
    expect(drawn()).toEqual([
      "[alpha]",
      "├── studio/alpha/old", "│   └── studio/alpha/old-kid",
      "├── Laptop/alpha/mid", "│   └── Laptop/alpha/mid-kid",
      "├── studio/alpha/new",
      "└── Laptop/alpha/newest",
      "[beta]", "└── studio/beta/solo",
    ]);

    // A local root after the peer's last root ends the branch instead.
    tree.setPeerLinks(peer([remote("mid", null, 200), remote("mid-kid", "mid", 250)]));
    expect(drawn().slice(3, 6)).toEqual(["├── Laptop/alpha/mid", "│   └── Laptop/alpha/mid-kid", "└── studio/alpha/new"]);
    // Hiding that local root hands the end of the branch back to the peer's.
    tree.setRepoFilter("running-only");
    expect(drawn().slice(0, 5)).toEqual([
      "[alpha]", "├── studio/alpha/old", "│   └── studio/alpha/old-kid", "└── Laptop/alpha/mid", "    └── Laptop/alpha/mid-kid",
    ]);
  });

  test("a peer agent moved up past its hidden manager keeps its tree's place, so the last root still ends the branch", () => {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    const old = makeAgent("old", "running", { repoName: "alpha", repoPath: "/repos/alpha" });
    old.meta = { ...old.meta, created_epoch: 50 };
    tree.setFlatList(flattenAgentTree(buildAgentTree([old]), ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }))));
    const remote = (id: string, manager: string | null, createdEpoch: number, state = "running") =>
      ({ id, nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha", state, agentType: "worker", manager, createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    // The manager is older than "other"; its worker is newer.
    tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
      repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], questions: [],
      agents: [remote("mgr", null, 100, "stopped"), remote("kid", "mgr", 500), remote("kid-kid", "kid", 600), remote("other", null, 300)] }]);
    const drawn = () => tree.visibleList.map((f) => f.kind === "agent" ? `${f.connector}${tree.agentKey(f.agent)}`
      : f.kind === "remote-agent" ? `${f.connector}${peerEntryKey(f)}` : f.kind === "repo-header" ? `[${f.repoName}]` : f.kind);
    const expected = ["[alpha]", "├── studio/alpha/old", "├── Laptop/alpha/kid", "│   └── Laptop/alpha/kid-kid", "└── Laptop/alpha/other"];

    // Plan Phase 11: running-only keeps a stopped remote manager with a live
    // descendant, as it keeps a local one, so only Favorites hides it here.
    tree.setRepoFilter("running-only");
    expect(drawn()).toEqual(["[alpha]", "├── studio/alpha/old", "├── Laptop/alpha/mgr", "│   └── Laptop/alpha/kid",
      "│       └── Laptop/alpha/kid-kid", "└── Laptop/alpha/other"]);

    tree.setRepoFilter("all");
    for (const key of ["studio/alpha/old", "Laptop/alpha/kid", "Laptop/alpha/other"]) tree.toggleFavorite(key);
    tree.setFavoritesOnly(true);
    expect(drawn()).toEqual(expected);
  });

  test("under parent grouping, remote rows share the local state column and their indent counts in the name column", () => {
    const { tree } = twoRepos();
    tree.setFlatList([{ kind: "parent-header", parentDir: "/repos", displayName: "repos" }, ...tree.flatList]);
    const remote = (id: string, repo: string, nickname: string | null = null) =>
      ({ id, nickname, repoName: repo, repoRegistryName: repo, repoPath: `/r/${repo}`, state: "waiting", agentType: "worker", manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    tree.setPeerLinks([{
      id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
      repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }, { registryName: "zeta", displayName: "zeta", remoteUrl: null, relPath: null }],
      // The widest name, under the shared (indented) alpha header; zeta is remote-only, indented under Peer Only.
      agents: [remote("r1", "alpha", "the-longest-name"), remote("r2", "zeta")],
      questions: [],
    }]);
    tree.maxHeight = 100;
    const lines = tree.render(60).map((line) => stripAnsi(line).trimEnd());
    expect(lines.some((line) => line.includes("  └── ⚙ the-longest-name"))).toBe(true);
    const stateCols = lines.filter((line) => / (running|waiting)\b/.test(line)).map((line) => line.search(/ (running|waiting)\b/));
    expect(stateCols).toHaveLength(5);
    expect(new Set(stateCols).size).toBe(1);
  });

  test("under parent grouping, repos only on peers sit under a Peer Only header styled like a parent-directory header", () => {
    const remote = (id: string, repo: string, state = "running") =>
      ({ id, nickname: null, repoName: repo, repoRegistryName: repo, repoPath: `/r/${repo}`, state, agentType: "worker", manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    const link = (zetaState = "running") => ({
      id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
      repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }, { registryName: "zeta", displayName: "zeta", remoteUrl: null, relPath: null }],
      agents: [remote("r1", "alpha"), remote("r2", "zeta", zetaState)], questions: [],
    });
    const headers = (tree: AgentTreeComponent) =>
      tree.visibleList.flatMap((f) => (f.kind === "parent-header" ? [f.displayName] : []));

    // Without grouping the remote-only repo follows the local ones flat.
    const flat = twoRepos().tree;
    flat.setPeerLinks([link()]);
    flat.maxHeight = 100;
    expect(headers(flat)).toEqual([]);
    expect(flat.render(60).map((line) => stripAnsi(line).trimEnd())).toContain("▾ zeta");

    const { tree } = twoRepos();
    tree.setFlatList([{ kind: "parent-header", parentDir: "/repos", displayName: "repos" }, ...tree.flatList]);
    tree.setPeerLinks([link()]);
    tree.maxHeight = 100;
    expect(headers(tree)).toEqual(["repos", "Peer Only"]);
    // The shared alpha stays in its local group; only zeta moves under Peer Only.
    expect(tree.visibleList.slice(-3).map((f) => f.kind)).toEqual(["parent-header", "remote-repo-header", "remote-agent"]);
    const lines = tree.render(60);
    const plain = lines.map((line) => stripAnsi(line).trimEnd());
    const at = plain.indexOf("Peer Only");
    expect(lines[at]).toBe(lines[0]!.replace("repos", "Peer Only"));
    expect(plain[at + 1]).toBe("  ▾ zeta");
    expect(plain[at + 2]).toMatch(/^  └── ⚙ r2 +running +\d+[smhd]$/);

    // The header is inert: j/k step over it between the last local row and zeta.
    expect(tree.selectAgentByKey("studio/beta/dup")).toBe(true);
    tree.moveSelection(1);
    expect(tree.selection?.kind === "remote" && peerEntryKey(tree.selection.entry)).toBe("/zeta");
    tree.moveSelection(-1);
    expect(tree.selectedAgent && tree.agentKey(tree.selectedAgent)).toBe("studio/beta/dup");

    // Once the V filter hides every remote-only repo, the header goes with them.
    tree.setPeerLinks([link("stopped")]);
    tree.setRepoFilter("running-only");
    expect(headers(tree)).toEqual(["repos"]);
  });

  test("a selected remote row colors only its state word, not the state column's padding, like a local row", () => {
    // Under REVERSE the state color is the background, so the text between
    // the state color and the next escape is exactly what gets the colored
    // cell. "waiting" is shorter than the state column, so a color left on
    // through the padding would paint past the word.
    const coloredRun = (line: string, state: string): string => {
      const start = line.indexOf(remoteStateColor(state));
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = line.slice(start + remoteStateColor(state).length);
      return rest.slice(0, rest.indexOf("\x1b"));
    };
    const { tree } = twoRepos();
    const remote = { id: "remote-x", nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha", state: "waiting", agentType: "worker", manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const };
    tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], agents: [remote], questions: [] }]);
    tree.maxHeight = 100;
    expect(computeStateColWidth(tree.visibleList)).toBeGreaterThan("waiting".length);

    const onRemoteRow = () => tree.selection?.kind === "remote" && peerEntryKey(tree.selection.entry) === "Laptop/alpha/remote-x";
    for (let i = 0; i < tree.visibleList.length && !onRemoteRow(); i++) tree.moveSelection(1);
    expect(onRemoteRow()).toBe(true);
    const remoteLine = tree.render(60).find((line) => line.includes("remote-x"))!;
    expect(remoteLine.startsWith(REVERSE)).toBe(true);
    expect(coloredRun(remoteLine, "waiting")).toBe("waiting");

    tree.selectAgentByKey("studio/alpha/dup");
    const localLine = tree.render(60).find((line) => line.includes("dup") && line.startsWith(REVERSE))!;
    expect(coloredRun(localLine, "running")).toBe("running");
  });

  test("a remote row in questionAgentKeys renders its name red, and selectAgentByKey selects it", () => {
    const { tree } = twoRepos();
    const remote = (id: string) => ({ id, nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha", state: "waiting", agentType: "worker", manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
      repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], agents: [remote("asker"), remote("quiet")], questions: [] }]);
    tree.questionAgentKeys = new Set(["Laptop/alpha/asker"]);
    tree.maxHeight = 100;
    const line = (id: string) => tree.render(60).find((row) => stripAnsi(row).includes(id))!;
    expect(line("asker")).toContain(`${RED}asker${RESET}`);
    expect(line("quiet")).not.toContain(RED);
    expect(tree.remoteAgentRow("a1".repeat(32), "alpha", "asker")).toMatchObject({ kind: "remote-agent", peerName: "Laptop" });
    expect(tree.remoteAgentRow("a1".repeat(32), "alpha", "nobody")).toBeNull();
    expect(tree.selectAgentByKey("Laptop/alpha/asker")).toBe(true);
    expect(tree.selection?.kind === "remote" && peerEntryKey(tree.selection.entry)).toBe("Laptop/alpha/asker");
    expect(line("asker").startsWith(REVERSE)).toBe(true);
    expect(tree.selectAgentByKey("Laptop/alpha/nobody")).toBe(false);
    expect(tree.selection?.kind === "remote" && peerEntryKey(tree.selection.entry)).toBe("Laptop/alpha/asker");
  });

  test("remoteAgentRows lists every peer's agent rows in every repo, shown or not, without repo coordinators", () => {
    const { tree } = twoRepos();
    const remote = (id: string, repo: string, state = "running", agentType = "worker") => ({ id, nickname: null, repoName: repo, repoRegistryName: repo,
      repoPath: `/r/${repo}`, state, agentType, manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
    const repos = ["alpha", "gamma"].map((registryName) => ({ registryName, displayName: registryName, remoteUrl: null, relPath: null }));
    tree.setPeerLinks([
      { id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, repos, questions: [],
        agents: [remote("live", "alpha"), remote("done", "gamma", "stopped"), remote("coord", "alpha", "running", "repo-coordinator")] },
      { id: "b2".repeat(32), name: "Desk", connected: false, connectedAt: null, lastOkAt: 1, coordinator: null, lastError: "lost", repos, questions: [],
        agents: [remote("away", "alpha")] },
    ]);
    tree.setRepoFilter("running-only");
    tree.setFavoritesOnly(true);
    expect(tree.visibleList.some((f) => f.kind === "remote-agent")).toBe(false);
    expect(tree.remoteAgentRows().map(peerEntryKey).sort()).toEqual(["Desk/alpha/away", "Laptop/alpha/live", "Laptop/gamma/done"]);
  });

  test("a vanished local row clamps within the local rows (local keys start with this machine's name)", () => {
    const { tree, betaDup } = twoRepos();
    const remote = { id: "x", nickname: null, repoName: "r", repoRegistryName: "r", repoPath: "/r", state: "running", agentType: null, manager: null, createdEpoch: 1_800_000_000, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const };
    tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, repos: [{ registryName: remote.repoRegistryName, displayName: remote.repoName, remoteUrl: null, relPath: null }], agents: [remote], questions: [] }]);
    tree.selectAgent(betaDup);
    tree.setFlatList(tree.flatList.filter((f) => !(f.kind === "agent" && f.agent === betaDup)));
    expect(tree.selection?.kind).toBe("repo-header");
  });
});

// Two repos registered under one name before names were unique: their
// headers share a key (SPEC §17.1 Row keys). No migration; selection still
// stays on the row the user chose.
describe("rows that share a key (duplicate registry names from before)", () => {
  function header(path: string, agents: Agent[]): FlatEntry {
    return {
      kind: "repo-header", repoName: "app", repoRegistryName: "app", repoPath: path,
      hasAgents: agents.length > 0, hasRunningAgents: agents.length > 0, hasNonStoppedAgents: agents.length > 0,
    };
  }
  function list(withSecondAgent = true): FlatEntry[] {
    const a = makeAgent("a1", "running", { repoName: "app", repoPath: "/x/app" });
    const b = makeAgent("b1", "running", { repoName: "app", repoPath: "/y/app" });
    const second = withSecondAgent ? [b] : [];
    return [header("/x/app", [a]), { kind: "agent", agent: a, depth: 0, connector: "└── " },
      header("/y/app", second), ...second.map((agent) => ({ kind: "agent" as const, agent, depth: 0, connector: "└── " }))];
  }
  const where = (tree: AgentTreeComponent): string => {
    const sel = tree.selection;
    return sel?.kind === "repo-header" ? `header ${sel.repoPath}` : sel?.kind === "agent" ? `agent ${sel.agent.id}` : String(sel?.kind);
  };

  test("j passes the second header instead of jumping back to the first", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(list());
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      tree.moveSelection(1);
      seen.push(where(tree));
    }
    expect(seen).toEqual(["header /x/app", "agent a1", "header /y/app", "agent b1", "header /x/app"]);
    tree.moveSelection(-1);
    expect(where(tree)).toBe("agent b1");
    tree.moveSelection(-1);
    expect(where(tree)).toBe("header /y/app");
  });

  test("under the V filter, a refresh keeps the second header and never reveals the hidden first one", () => {
    const tree = new AgentTreeComponent();
    // The first /x/app is empty (hidden by "non-empty"); the second has an agent.
    const b = makeAgent("b1", "running", { repoName: "app", repoPath: "/y/app" });
    const rows = (): FlatEntry[] => [header("/x/app", []), header("/y/app", [b]), { kind: "agent", agent: b, depth: 0, connector: "└── " }];
    tree.setFlatList(rows());
    tree.setRepoFilter("non-empty");
    expect(tree.selectByRepoPath("/y/app")).toBe(true);
    tree.setFlatList(rows());
    expect(where(tree)).toBe("header /y/app");
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/x/app")).toBe(false);
    tree.moveSelection(1);
    expect(where(tree)).toBe("agent b1");
    tree.setFlatList(rows());
    expect(where(tree)).toBe("agent b1");
  });

  test("rows added or removed above keep the second header selected", () => {
    const a = makeAgent("a1", "running", { repoName: "app", repoPath: "/x/app" });
    const a2 = makeAgent("a2", "running", { repoName: "app", repoPath: "/x/app" });
    const b = makeAgent("b1", "running", { repoName: "app", repoPath: "/y/app" });
    const row = (agent: Agent): FlatEntry => ({ kind: "agent", agent, depth: 0, connector: "├── " });
    const tree = new AgentTreeComponent();
    tree.setFlatList([header("/x/app", [a]), row(a), header("/y/app", [b]), row(b)]);
    expect(tree.selectByRepoPath("/y/app")).toBe(true);
    // An agent spawned higher up: the second header moves down a row.
    tree.setFlatList([header("/x/app", [a, a2]), row(a), row(a2), header("/y/app", [b]), row(b)]);
    expect(where(tree)).toBe("header /y/app");
    // Both of the first repo's agents retired: it moves up two rows.
    tree.setFlatList([header("/x/app", []), header("/y/app", [b]), row(b)]);
    expect(where(tree)).toBe("header /y/app");
    // An agent row selected in the second repo stays put too.
    tree.moveSelection(1);
    expect(where(tree)).toBe("agent b1");
    tree.setFlatList([header("/x/app", [a]), row(a), header("/y/app", [b]), row(b)]);
    expect(where(tree)).toBe("agent b1");
  });

  test("a refresh keeps the second header selected, and selectByRepoPath selects by path", () => {
    const tree = new AgentTreeComponent();
    tree.setFlatList(list());
    expect(tree.selectByRepoPath("/y/app")).toBe(true);
    expect(where(tree)).toBe("header /y/app");
    tree.setFlatList(list());
    expect(where(tree)).toBe("header /y/app");
    // Under the V filter an empty second repo is revealed for its own selection.
    tree.setFlatList(list(false));
    tree.setRepoFilter("non-empty");
    expect(tree.selectByRepoPath("/y/app")).toBe(true);
    expect(where(tree)).toBe("header /y/app");
    tree.setFlatList(list(false));
    expect(where(tree)).toBe("header /y/app");
  });
});

describe("AgentTreeComponent agent keys", () => {
  test("agentKey is machine/registry name/id; the default machine name is the fallback", () => {
    const tree = new AgentTreeComponent();
    const agent = makeAgent("a1", "running", { repoName: "web" });
    expect(tree.agentKey(agent)).toBe("local/web/a1");
    tree.machineName = "Studio";
    expect(tree.agentKey(agent)).toBe("Studio/web/a1");
    // A nicknamed repo is keyed by its registry name, never the nickname shown.
    const nicknamed = makeAgent("a2", "running", { repoName: "Website", repoRegistryName: "web" });
    expect(tree.agentKey(nicknamed)).toBe("Studio/web/a2");
    expect(keyOf(new AgentTreeComponent(), "missing")).not.toBe(tree.agentKey(agent));
  });

  test("a nickname rename re-keys nothing: the favorite and the selected header survive it", () => {
    const list = (display: string): FlatEntry[] => {
      const agent = makeAgent("a1", "running", { repoName: display, repoRegistryName: "web", repoPath: "/repos/web" });
      const other = makeAgent("b1", "running", { repoName: "zz", repoRegistryName: "zz", repoPath: "/repos/zz" });
      return flattenAgentTree(buildAgentTree([agent, other]), [
        { name: display, path: "/repos/web", registryName: "web" },
        { name: "zz", path: "/repos/zz" },
      ]);
    };
    const tree = new AgentTreeComponent();
    tree.machineName = "Studio";
    tree.setFlatList(list("web"));
    tree.toggleFavorite(keyOf(tree, "a1"));
    expect([...tree.favoriteAgentIds]).toEqual(["Studio/web/a1"]);
    expect(tree.selectByRepoPath("/repos/web")).toBe(true);

    // Renamed to a nickname that sorts after "zz": a new row order and display name, the same keys.
    tree.setFlatList(list("zweb"));
    expect(tree.selection).toEqual({ kind: "repo-header", repoName: "zweb", repoPath: "/repos/web" });
    const renamed = tree.flatList.find((f) => f.kind === "agent" && f.agent.id === "a1");
    expect(renamed?.kind === "agent" && tree.isFavorite(renamed.agent)).toBe(true);
    tree.setFavoritesOnly(true);
    expect(tree.visibleList.filter((f) => f.kind === "agent").map((f) => f.kind === "agent" && f.agent.repoName)).toEqual(["zweb"]);
  });
});

// Phase 3 of docs/plans/local-remote-agent-sharing-plan.md: a remote agent
// row is drawn by the local row's presenter, from plain fields, with the
// remote marker and the guards for the other install's text.
describe("one row layout for local and remote agents", () => {
  type RemoteRow = Extract<RemoteEntry, { kind: "remote-agent" }>;
  const now = () => Math.floor(Date.now() / 1000);
  const remoteAgent = (overrides: Partial<RemoteAgent> = {}): RemoteAgent => ({
    id: "twin", nickname: null, repoName: "myrepo", repoRegistryName: "myrepo", repoPath: "/r/myrepo", state: "waiting",
    agentType: "worker", manager: null, createdEpoch: now() - 120, model: "sonnet", icon: "◆", summary: "Builds the parser", sandbox: "disabled" as const, ...overrides,
  });
  const remoteRow = (remote: RemoteAgent, overrides: Partial<RemoteRow> = {}): RemoteRow => ({
    kind: "remote-agent", peerId: "a1".repeat(32), peerName: "Laptop", remote, connector: "└── ", linkStatus: "connected", orphaned: false, ...overrides,
  });
  /** Every reset but the row's last re-applies `style`, so the marker runs the whole row. */
  const styledThroughout = (line: string, style: string): boolean =>
    line.startsWith(style) && line.split(RESET).slice(1, -1).every((part) => part.startsWith(style));

  test("a remote row draws the local row's text: ⚠, icon, star, name, state, age, model and summary", () => {
    const local = makeAgent("twin", "waiting", { age: "2m", orphaned: true });
    local.meta = { ...local.meta, manager: "gone", summary: "Builds\nthe parser" };
    const remote = remoteRow(remoteAgent({ manager: "gone" }), { orphaned: true });
    for (const width of [COMPACT_WIDTH_THRESHOLD, 120]) {
      for (const [selected, favorite, question] of [[false, false, false], [true, true, true], [false, true, false]] as const) {
        const localLine = formatAgentRow(local, "└── ", selected, width, 20, 10, question, favorite);
        const remoteLine = formatRemoteAgentRow(remote, selected, width, 20, 10, favorite, question);
        expect(stripAnsi(remoteLine)).toBe(stripAnsi(localLine));
        expect(localLine).not.toContain(ITALIC);
        if (selected) expect(remoteLine.startsWith(REVERSE + ITALIC)).toBe(true);
        else expect(styledThroughout(remoteLine, ITALIC)).toBe(true);
      }
    }
    expect(stripAnsi(formatRemoteAgentRow(remote, false, 120, 20, 10)).trimEnd())
      .toBe("└── ⚠ ◆ twin          waiting      2m  sonnet  Builds the parser");
    expect(stripAnsi(formatRemoteAgentRow(remote, false, COMPACT_WIDTH_THRESHOLD, 20, 10)).trimEnd())
      .toBe("└── ⚠ ◆ twin          waiting      2m");
  });

  test("an offline peer's row is italic and dim throughout, its state uncolored; a connected one's state takes the local color", () => {
    const connected = formatRemoteAgentRow(remoteRow(remoteAgent()), false, 120, 20, 10, true, true);
    expect(connected).toContain(`${getStateColors().waiting}waiting${RESET}`);
    expect(connected).toContain(`${RED}twin${RESET}`);
    for (const linkStatus of ["offline", "connecting"] as const) {
      const offline = formatRemoteAgentRow(remoteRow(remoteAgent(), { linkStatus }), false, 120, 20, 10, true, true);
      expect(styledThroughout(offline, ITALIC + DIM)).toBe(true);
      expect(offline).toContain(`${ITALIC}${DIM}          waiting${RESET}`);
    }
  });

  test("a state named after an inherited property is drawn as text in the unknown color, on a peer's row and a local one", () => {
    const colors = getStateColors();
    for (const state of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const lines = [
        formatRemoteAgentRow(remoteRow(remoteAgent({ state })), false, 120, 20, 16),
        formatAgentRow(makeAgent("twin", state), "", false, 120, 20, 16),
      ];
      for (const line of lines) {
        expect(stripAnsi(line)).toContain(` ${state} `);
        expect(line).toContain(`${colors.unknown}${state}${RESET}`);
        expect(line).not.toContain("function");
        expect(line).not.toContain("[object");
      }
    }
  });

  test("a peer's state is cut to the state column; a local state is not", () => {
    const remote = formatRemoteAgentRow(remoteRow(remoteAgent({ state: "s".repeat(50) })), false, 120, 20, 16);
    expect(stripAnsi(remote)).toContain(`  ${"s".repeat(15)}…  `);
    const local = formatAgentRow(makeAgent("twin", "rate_limited"), "", false, 120, 20, 8);
    expect(stripAnsi(local)).toContain("  rate_limited  ");
  });

  test("a remote age counts from createdEpoch, clamped to between 0 and now; a missing model shows —", () => {
    const age = (createdEpoch: number) => remoteRowFields(remoteRow(remoteAgent({ createdEpoch }))).age;
    expect(age(now() - 3 * 3600)).toBe("3h");
    expect(age(now() + 3600)).toBe("0s");
    expect(age(Number.MAX_VALUE)).toBe("0s");
    expect(age(-Number.MAX_VALUE)).toBe(`${Math.floor(now() / 86400)}d`);
    expect(remoteRowFields(remoteRow(remoteAgent({ model: null }))).model).toBe("—");
  });

  test("the ⚠ and a two-cell icon count in the shared name column, so every state starts at one column", () => {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    const local = makeAgent("local-a", "running", { repoName: "alpha", repoPath: "/repos/alpha" });
    tree.setFlatList(flattenAgentTree(buildAgentTree([local]), ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }))));
    tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
      repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], questions: [],
      agents: [
        remoteAgent({ id: "bot", repoName: "alpha", repoRegistryName: "alpha", icon: "🤖", state: "running" }),
        remoteAgent({ id: "lost", repoName: "alpha", repoRegistryName: "alpha", manager: "nobody", state: "running" }),
      ] }]);
    tree.maxHeight = 100;
    const rows = tree.render(60).map(stripAnsi).filter((row) => row.includes(" running "));
    expect(rows.map((row) => row.trim().replace(/ +/g, " "))).toEqual([
      "├── ◆ local-a running 5m", "├── 🤖 bot running 2m", "└── ⚠ ◆ lost running 2m",
    ]);
    const stateColumns = rows.map((row) => visibleWidth(row.slice(0, row.indexOf(" running ") + 1)));
    expect(new Set(stateColumns).size).toBe(1);
  });
});

test("a fractional createdEpoch from the wire draws a whole-second age, and the model and summary keep their place", () => {
  const now = Math.floor(Date.now() / 1000);
  const entry = (id: string, createdEpoch: number) => ({ id, nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha",
    state: "running", agentType: "worker", manager: null, createdEpoch, model: "sonnet", icon: "⚙", summary: "Builds the parser", sandbox: "disabled" as const });
  const { agents } = decodeAgentsReply(new TextEncoder().encode(JSON.stringify({
    op: "agents", coordinator: null, questions: [], repos: [{ registryName: "alpha", displayName: "alpha" }],
    // Just under now (2.4e-7 s is the step between doubles here): it once drew `2.384185791015625e-7s`.
    agents: [entry("tiny", now - 2.5e-7), entry("half", now - 120.5), entry("ahead", now + 0.5)],
  })));
  expect(agents.map((agent) => agent.createdEpoch % 1 !== 0)).toEqual([true, true, true]);
  const tree = new AgentTreeComponent();
  tree.setPeerLinks([{ id: "a1".repeat(32), name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null,
    repos: [{ registryName: "alpha", displayName: "alpha", remoteUrl: null, relPath: null }], agents, questions: [] }]);
  tree.maxHeight = 100;
  const rows = tree.render(120).map(stripAnsi).filter((row) => row.includes("sonnet"));
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row.trimEnd()).toMatch(/ running +\d+[smhd]  sonnet  Builds the parser$/);
  // Every age is a whole number of seconds, so the model starts at one column.
  expect(new Set(rows.map((row) => row.indexOf("sonnet"))).size).toBe(1);
});

// Two local repos registered under one name before names were unique (SPEC
// §17.1 Row keys): different nicknames and paths, one registry name, so their
// agents' full ids can collide. A manager is always its agent's own repo's
// (buildAgentTree nests by repo path), so the same id in the other repo never
// nests, inherits a favorite, or shares a connector. The tree before Phase 4
// looked managers up by full id across the whole flat list, so a repeated
// manager id could resolve to the other repo's agent. That is the one
// deliberate difference from it (see src/tui/agent-tree-equivalence.test.ts).
describe("one legacy registry name for two local repos: managers stay in their own repo", () => {
  type Selection = { name: string; select: (tree: AgentTreeComponent, agents: Record<string, Agent>) => void };
  function inRepo(id: string, repo: "Alpha" | "Beta", manager: string | null, state = "running"): Agent {
    const agent = makeAgent(id, state, { repoName: repo, repoRegistryName: "same", repoPath: repo === "Alpha" ? "/x/same" : "/y/same" });
    agent.meta = { ...agent.meta, manager };
    return agent;
  }
  function makeTree(agents: Agent[], favorites: string[]): AgentTreeComponent {
    const tree = new AgentTreeComponent();
    tree.machineName = "Studio";
    tree.setFlatList(flattenAgentTree(buildAgentTree(agents), [
      { name: "Alpha", path: "/x/same", registryName: "same" },
      { name: "Beta", path: "/y/same", registryName: "same" },
    ]));
    for (const key of favorites) tree.toggleFavorite(key);
    return tree;
  }
  const rows = (tree: AgentTreeComponent) => tree.visibleList.flatMap((f) =>
    f.kind === "agent" ? [`${f.connector}${f.agent.repoName}:${f.agent.id}`] : f.kind === "repo-header" ? [`[${f.repoName}]`] : []);
  const filters = ["all", "non-empty", "running-only"] as const;
  const none: Selection = { name: "no selection", select: () => {} };

  function check(build: () => { agents: Record<string, Agent>; favorites: string[] }, cases: { selection: Selection; favorites: string[]; plain: string[] }[]): void {
    for (const filter of filters) {
      for (const { selection, favorites, plain } of cases) {
        const { agents, favorites: favs } = build();
        const tree = makeTree(Object.values(agents), favs);
        tree.setRepoFilter(filter);
        selection.select(tree, agents);
        const label = `${filter}, ${selection.name}`;
        expect({ label, rows: rows(tree) }).toEqual({ label, rows: plain });
        tree.setFavoritesOnly(true);
        expect({ label, rows: rows(tree) }).toEqual({ label, rows: favorites });
      }
    }
  }

  test("a favorite manager that is gone from one repo gives no favorite to the other repo's agents of the same ids", () => {
    // Alpha: p → kid. Beta: p, whose manager "gone" is a favorite.
    const build = () => ({
      agents: { alphaP: inRepo("p", "Alpha", null), kid: inRepo("kid", "Alpha", "p"), betaP: inRepo("p", "Beta", "gone") },
      favorites: ["Studio/same/gone"],
    });
    const plain = ["[Alpha]", "└── Alpha:p", "    └── Alpha:kid", "[Beta]", "└── Beta:p"];
    check(build, [
      { selection: none, plain, favorites: ["[Beta]", "└── Beta:p"] },
      // Beta's p shares Alpha's p's key; selecting it reveals only itself.
      { selection: { name: "Beta's p selected", select: (tree, a) => { tree.selectAgent(a.betaP!); } }, plain, favorites: ["[Beta]", "└── Beta:p"] },
      // The carve-out shows Alpha's p, but its child inherits nothing from it.
      { selection: { name: "Alpha's p selected", select: (tree, a) => { tree.selectAgent(a.alphaP!); } }, plain,
        favorites: ["[Alpha]", "└── Alpha:p", "[Beta]", "└── Beta:p"] },
    ]);
  });

  test("a favorite's descendants show whole, whatever the other repo has under the same manager id", () => {
    // Alpha: fav → manager → leaf, the manager stopped. Beta: a root also named manager.
    const build = () => ({
      agents: {
        fav: inRepo("fav", "Alpha", null), alphaManager: inRepo("manager", "Alpha", "fav", "stopped"),
        leaf: inRepo("leaf", "Alpha", "manager"), betaManager: inRepo("manager", "Beta", null),
      },
      favorites: ["Studio/same/fav"],
    });
    const plain = ["[Alpha]", "└── Alpha:fav", "    └── Alpha:manager", "        └── Alpha:leaf", "[Beta]", "└── Beta:manager"];
    const favorites = ["[Alpha]", "└── Alpha:fav", "    └── Alpha:manager", "        └── Alpha:leaf"];
    check(build, [
      { selection: none, plain, favorites },
      { selection: { name: "the leaf selected", select: (tree, a) => { tree.selectAgent(a.leaf!); } }, plain, favorites },
      { selection: { name: "Beta's manager selected", select: (tree, a) => { tree.selectAgent(a.betaManager!); } }, plain,
        favorites: [...favorites, "[Beta]", "└── Beta:manager"] },
    ]);
  });
});

// The watcher never sends archived agents: it reads only each repo's active
// agents dir (readAllAgents with includeArchived false), and flattenAgentTree
// leaves archived agents and their subtrees out. So in production localRows'
// archived filter never removes a row. For a hand-built list that holds
// archived rows anyway, they are dropped before the tree is built: they do
// not show, and they pass no favorite down to a live row beneath them.
test("archived rows in a hand-built flat list never enter the tree, so they pass no favorite down", () => {
  const fav = makeAgent("fav", "running", { repoName: "alpha", repoPath: "/repos/alpha", archived: true });
  const manager = makeAgent("manager", "running", { repoName: "alpha", repoPath: "/repos/alpha", archived: true });
  manager.meta = { ...manager.meta, manager: "fav" };
  const leaf = makeAgent("leaf", "running", { repoName: "alpha", repoPath: "/repos/alpha" });
  leaf.meta = { ...leaf.meta, manager: "manager" };
  const tree = new AgentTreeComponent();
  tree.setFlatList([
    { kind: "repo-header", repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
    { kind: "agent", agent: fav, depth: 0, connector: "└── " },
    { kind: "agent", agent: manager, depth: 1, connector: "    └── " },
    { kind: "agent", agent: leaf, depth: 2, connector: "        └── " },
  ]);
  tree.toggleFavorite(keyOf(tree, "fav"));
  const ids = () => tree.visibleList.flatMap((f) => (f.kind === "agent" ? [f.agent.id] : []));
  expect(ids()).toEqual(["leaf"]);
  tree.setFavoritesOnly(true);
  expect(ids()).toEqual([]);
  expect(tree.render(60).join("\n")).toContain("No favorites — press . on an agent");
});

// Plan Phase 11: the local tree follows SPEC §20.5's one nesting rule, as the
// remote tree did. Every fixture runs the production pipeline,
// flattenAgentTree(buildAgentTree(...)) and setPeerLinks, over a three- and a
// two-agent manager cycle, a self-managed agent, and a repo coordinator's
// children and grandchild, locally and on a peer.
describe("manager cycles, self managers and repo coordinators through the production pipeline", () => {
  const PEER_ID = "a1".repeat(32);
  type Shape = { id: string; manager: string | null; state: string; type?: string };
  // Spawned in this order, one second apart. Drawn: cyc-a → cyc-c → cyc-b,
  // pair-p → pair-q, self-mgr → self-kid; coord is hidden and its children
  // sit at the root. Under running-only the stopped managers above cyc-b,
  // self-kid and coord-grandkid stay; the pair and coord-kid2 hide.
  const SHAPES: Shape[] = [
    { id: "cyc-a", manager: "cyc-b", state: "stopped" }, { id: "cyc-b", manager: "cyc-c", state: "running" },
    { id: "cyc-c", manager: "cyc-a", state: "stopped" },
    { id: "pair-p", manager: "pair-q", state: "stopped" }, { id: "pair-q", manager: "pair-p", state: "stopped" },
    { id: "self-mgr", manager: "self-mgr", state: "stopped" }, { id: "self-kid", manager: "self-mgr", state: "waiting" },
    { id: "coord", manager: null, state: "running", type: REPO_COORDINATOR_TYPE },
    { id: "coord-kid", manager: "coord", state: "stopped" }, { id: "coord-grandkid", manager: "coord-kid", state: "running" },
    { id: "coord-kid2", manager: "coord", state: "stopped" },
  ];
  const REPOS = ["alpha", "beta", "gamma"].map((name) => ({ name, path: `/repos/${name}` }));

  function localOf(shape: Shape, epoch: number, repo = "alpha"): Agent {
    const agent = makeAgent(shape.id, shape.state, { repoName: repo, repoPath: `/repos/${repo}` });
    agent.meta = { ...agent.meta, manager: shape.manager, created_epoch: epoch, ...(shape.type ? { agentType: shape.type } : {}) };
    return agent;
  }
  /** Fresh local agents: the shapes (and `extra`) in alpha, a running `solo` in beta; gamma is empty. */
  const localAgents = (extra: Shape[] = []): Agent[] =>
    [...[...SHAPES, ...extra].map((shape, i) => localOf(shape, 1 + i)), localOf({ id: "solo", manager: null, state: "running" }, 50, "beta")];
  const remoteOf = (shape: Shape, createdEpoch: number, repo = "alpha"): RemoteAgent => ({ id: shape.id, nickname: null,
    repoName: repo, repoRegistryName: repo, repoPath: `/r/${repo}`, state: shape.state, agentType: shape.type ?? "worker",
    manager: shape.manager, createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
  /** Fresh remote agents: the same shapes (and `extra`) in alpha, spawned after every local agent. */
  const remoteAgents = (extra: Shape[] = []): RemoteAgent[] => [...SHAPES, ...extra].map((shape, i) => remoteOf(shape, 101 + i));
  const peer = (agents: RemoteAgent[], repos = ["alpha"]): PeerLinkState => ({ id: PEER_ID, name: "Laptop", connected: true,
    connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, agents, questions: [],
    repos: repos.map((name) => ({ registryName: name, displayName: name, remoteUrl: null, relPath: null })) });
  /** Republish the local list, as the watcher does, from these agents. */
  const publish = (tree: AgentTreeComponent, agents: Agent[] = localAgents()): void =>
    tree.setFlatList(flattenAgentTree(buildAgentTree(agents), REPOS));
  function makeTree(withPeer = false): AgentTreeComponent {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    publish(tree);
    if (withPeer) tree.setPeerLinks([peer(remoteAgents())]);
    return tree;
  }

  /** The visible rows: `<connector><id>` for a local agent, `<connector>Laptop/<id>` for a remote one, `[<repo>]` for a header. */
  const rows = (tree: AgentTreeComponent) => tree.visibleList.flatMap((f) =>
    f.kind === "agent" ? [`${f.connector}${f.agent.id}`]
      : f.kind === "remote-agent" ? [`${f.connector}${f.peerName}/${f.remote.id}`]
        : f.kind === "repo-header" || f.kind === "remote-repo-header" ? [`[${f.repoName}]`] : []);
  /** The selected row, named as `rows` names it without the connector. */
  const selected = (tree: AgentTreeComponent): string => {
    const sel = tree.selection;
    if (sel?.kind === "agent") return sel.agent.id;
    if (sel?.kind === "remote" && sel.entry.kind === "remote-agent") return `${sel.entry.peerName}/${sel.entry.remote.id}`;
    return sel?.kind === "repo-header" ? `[${sel.repoName}]` : sel?.kind ?? "none";
  };
  /** The same rows drawn for the peer's agents. */
  const onLaptop = (lines: readonly string[]) => lines.map((line) => (line.startsWith("[") ? line : line.replace(/^([│├└─ ]*)/, "$1Laptop/")));

  const LOCAL_ALL = [
    "[alpha]",
    "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b",
    "├── pair-p", "│   └── pair-q",
    "├── self-mgr", "│   └── self-kid",
    "├── coord-kid", "│   └── coord-grandkid",
    "└── coord-kid2",
    "[beta]", "└── solo",
    "[gamma]",
  ];
  const LOCAL_RUNNING = [
    "[alpha]",
    "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b",
    "├── self-mgr", "│   └── self-kid",
    "└── coord-kid", "    └── coord-grandkid",
    "[beta]", "└── solo",
  ];
  const PEER_ALL = [
    "[alpha]",
    "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b",
    "├── pair-p", "│   └── pair-q",
    "├── self-mgr", "│   └── self-kid",
    "├── coord-kid", "│   └── coord-grandkid",
    "├── coord-kid2",
    "├── Laptop/cyc-a", "│   └── Laptop/cyc-c", "│       └── Laptop/cyc-b",
    "├── Laptop/pair-p", "│   └── Laptop/pair-q",
    "├── Laptop/self-mgr", "│   └── Laptop/self-kid",
    "├── Laptop/coord-kid", "│   └── Laptop/coord-grandkid",
    "└── Laptop/coord-kid2",
    "[beta]", "└── solo",
    "[gamma]",
  ];
  const PEER_RUNNING = [
    "[alpha]",
    "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b",
    "├── self-mgr", "│   └── self-kid",
    "├── coord-kid", "│   └── coord-grandkid",
    "├── Laptop/cyc-a", "│   └── Laptop/cyc-c", "│       └── Laptop/cyc-b",
    "├── Laptop/self-mgr", "│   └── Laptop/self-kid",
    "└── Laptop/coord-kid", "    └── Laptop/coord-grandkid",
    "[beta]", "└── solo",
  ];

  test("local cycles, a self-managed agent and a coordinator's children show under every V filter, with their connectors", () => {
    const tree = makeTree();
    expect(rows(tree)).toEqual(LOCAL_ALL);
    tree.setRepoFilter("non-empty");
    expect(rows(tree)).toEqual(LOCAL_ALL.filter((row) => row !== "[gamma]"));
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(LOCAL_RUNNING);
  });

  test("the same shapes on a peer show under the shared header after the local trees, under every V filter", () => {
    const tree = makeTree(true);
    expect(rows(tree)).toEqual(PEER_ALL);
    tree.setRepoFilter("non-empty");
    expect(rows(tree)).toEqual(PEER_ALL.filter((row) => row !== "[gamma]"));
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(PEER_RUNNING);
  });

  // SPEC §3.7: the push after a merge starts once the merged agent is gone,
  // maybe the repo's last, so a V filter keeps a header whose repo is pushing.
  test("a V filter keeps an agentless local repo while it pushes or pulls, local and peered, and drops it once that ends", () => {
    for (const withPeer of [false, true]) {
      const tree = makeTree(withPeer);
      const cases = [
        ["non-empty", (withPeer ? PEER_ALL : LOCAL_ALL).filter((row) => row !== "[gamma]")],
        ["running-only", withPeer ? PEER_RUNNING : LOCAL_RUNNING],
      ] as const;
      for (const [filter, without] of cases) {
        tree.setRepoFilter(filter);
        for (const state of [{ push: true, pull: false }, { push: false, pull: true }]) {
          // The watcher publishes a new Map each refresh.
          tree.repoSync = new Map([["/repos/gamma", state]]);
          expect({ withPeer, filter, state, rows: rows(tree) }).toEqual({ withPeer, filter, state, rows: [...without, "[gamma]"] });
          tree.repoSync = new Map();
          expect({ withPeer, filter, state, rows: rows(tree) }).toEqual({ withPeer, filter, state, rows: without });
        }
      }
    }
  });

  test("Favorites keeps its own rule: an agentless repo stays hidden while it pushes", () => {
    const tree = makeTree();
    tree.toggleFavorite("studio/beta/solo");
    tree.setFavoritesOnly(true);
    tree.repoSync = new Map([["/repos/gamma", { push: true, pull: false }]]);
    expect(rows(tree)).toEqual(["[beta]", "└── solo"]);
  });

  test("Favorites: any member of a cycle shows the whole cycle, and a coordinator's child shows with its own, under every V filter, local and remote", () => {
    // Per favorite: the Favorites rows, and those rows under running-only.
    const cycle = ["[alpha]", "└── cyc-a", "    └── cyc-c", "        └── cyc-b"];
    const pair = ["[alpha]", "└── pair-p", "    └── pair-q"];
    const cases: { favorite: string; shown: string[]; running: string[] }[] = [
      ...["cyc-a", "cyc-b", "cyc-c"].map((favorite) => ({ favorite, shown: cycle, running: cycle })),
      ...["pair-p", "pair-q"].map((favorite) => ({ favorite, shown: pair, running: [] })),
      { favorite: "self-mgr", shown: ["[alpha]", "└── self-mgr", "    └── self-kid"], running: ["[alpha]", "└── self-mgr", "    └── self-kid"] },
      { favorite: "self-kid", shown: ["[alpha]", "└── self-kid"], running: ["[alpha]", "└── self-kid"] },
      { favorite: "coord-kid", shown: ["[alpha]", "└── coord-kid", "    └── coord-grandkid"], running: ["[alpha]", "└── coord-kid", "    └── coord-grandkid"] },
      { favorite: "coord-grandkid", shown: ["[alpha]", "└── coord-grandkid"], running: ["[alpha]", "└── coord-grandkid"] },
      { favorite: "coord-kid2", shown: ["[alpha]", "└── coord-kid2"], running: [] },
    ];
    for (const machine of ["studio", "Laptop"]) {
      for (const { favorite, shown, running } of cases) {
        for (const filter of ["all", "non-empty", "running-only"] as const) {
          const tree = makeTree(true);
          tree.toggleFavorite(`${machine}/alpha/${favorite}`);
          tree.setRepoFilter(filter);
          tree.setFavoritesOnly(true);
          const expected = filter === "running-only" ? running : shown;
          const label = `${machine}/${favorite}, ${filter}`;
          expect({ label, rows: rows(tree) }).toEqual({ label, rows: machine === "Laptop" ? onLaptop(expected) : expected });
        }
      }
    }
  });

  test("the selected row shows under every filter: a hidden cycle member, a stopped coordinator's child, a non-favorite, local and remote", () => {
    // Under running-only the selected pair-q, its manager hidden, takes the pair's place.
    const tree = makeTree();
    tree.setRepoFilter("running-only");
    expect(tree.selectAgentByKey("studio/alpha/pair-q")).toBe(true);
    expect(rows(tree)).toEqual([...LOCAL_RUNNING.slice(0, 4), "├── pair-q", ...LOCAL_RUNNING.slice(4)]);
    // Once the selection moves away, it hides again.
    tree.moveSelection(1);
    expect(selected(tree)).toBe("self-mgr");
    expect(rows(tree)).toEqual(LOCAL_RUNNING);

    const favorites = makeTree();
    favorites.toggleFavorite("studio/alpha/cyc-c");
    favorites.setFavoritesOnly(true);
    expect(favorites.selectAgentByKey("studio/alpha/coord-kid2")).toBe(true);
    expect(rows(favorites)).toEqual(["[alpha]", "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b", "└── coord-kid2"]);
    favorites.setFavoritesOnly(false);
    favorites.setRepoFilter("running-only");
    favorites.setFavoritesOnly(true);
    favorites.toggleFavorite("studio/alpha/cyc-c");
    favorites.toggleFavorite("studio/alpha/self-kid");
    expect(favorites.selectAgentByKey("studio/alpha/pair-p")).toBe(true);
    expect(rows(favorites)).toEqual(["[alpha]", "├── pair-p", "└── self-kid"]);

    const remote = makeTree(true);
    remote.setRepoFilter("running-only");
    expect(remote.selectAgentByKey("Laptop/alpha/pair-q")).toBe(true);
    expect(rows(remote)).toEqual([...PEER_RUNNING.slice(0, 11), "├── Laptop/pair-q", ...PEER_RUNNING.slice(11)]);
    remote.toggleFavorite("Laptop/alpha/cyc-c");
    remote.setFavoritesOnly(true);
    expect(remote.selectAgentByKey("Laptop/alpha/coord-kid2")).toBe(true);
    expect(rows(remote)).toEqual(onLaptop(["[alpha]", "├── cyc-a", "│   └── cyc-c", "│       └── cyc-b", "└── coord-kid2"]));
  });

  test("the ⚠ marks only an orphan, never a cycle member, a self-managed agent or a coordinator's child, local or remote", () => {
    const lost: Shape = { id: "lost", manager: "gone", state: "running" };
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    publish(tree, localAgents([lost]));
    tree.setPeerLinks([peer(remoteAgents([lost]))]);
    tree.maxHeight = 100;
    const lines = tree.render(100).map(stripAnsi);
    // `<connector>[⚠ ]<icon> <name>`: the name of each agent row.
    const nameOf = (line: string) => line.match(/^[│├└─ ]*(?:⚠ )?\S+ (\S+)  /)?.[1];
    const agentLines = lines.filter((line) => /^[│├└─ ]+/.test(line));
    expect(agentLines.filter((line) => line.includes("⚠")).map(nameOf)).toEqual(["lost", "lost"]);
    const unmarked = agentLines.filter((line) => !line.includes("⚠")).map(nameOf);
    for (const id of ["cyc-a", "cyc-b", "cyc-c", "pair-p", "pair-q", "self-mgr", "self-kid", "coord-kid", "coord-grandkid", "coord-kid2"]) {
      expect({ id, rows: unmarked.filter((name) => name === id).length }).toEqual({ id, rows: 2 });
    }
  });

  test("the Favorites empty hint: press '.' with no favorites, the V filter when the favorite is a stopped cycle, local or remote", () => {
    const tree = makeTree(true);
    tree.setFavoritesOnly(true);
    expect(rows(tree)).toEqual([]);
    expect(tree.render(80).join("\n")).toContain("No favorites — press . on an agent");

    for (const key of ["studio/alpha/pair-q", "Laptop/alpha/pair-p"]) {
      const filtered = makeTree(true);
      filtered.toggleFavorite(key);
      filtered.setFavoritesOnly(true);
      filtered.setRepoFilter("running-only");
      expect({ key, rows: rows(filtered) }).toEqual({ key, rows: [] });
      const text = filtered.render(80).join("\n");
      expect({ key, hint: text.includes("No favorites match the V filter"), press: text.includes("press . on an agent") })
        .toEqual({ key, hint: true, press: false });
    }

    // A stopped cycle member with a live member beneath it is no empty view.
    const live = makeTree(true);
    live.toggleFavorite("studio/alpha/cyc-a");
    live.setFavoritesOnly(true);
    live.setRepoFilter("running-only");
    expect(live.render(80).join("\n")).not.toContain("No favorites");
  });

  test("after a republish with fresh agents, the selection stays on a cycle member and a coordinator's grandchild, and j/k walk the drawn order", () => {
    const tree = makeTree(true);
    const walkDown = (): string[] => {
      tree.deselect();
      const seen: string[] = [];
      for (let i = 0; i < tree.visibleList.length; i++) {
        tree.moveSelection(1);
        seen.push(selected(tree));
      }
      return seen;
    };
    const drawnOrder = () => rows(tree).map((row) => row.replace(/^[│├└─ ]*/, ""));
    expect(walkDown()).toEqual(drawnOrder());

    expect(tree.selectAgentByKey("studio/alpha/pair-q")).toBe(true);
    const fresh = localAgents();
    publish(tree, fresh);
    tree.setPeerLinks([peer(remoteAgents())]);
    expect(tree.selectedAgent).toBe(fresh.find((agent) => agent.id === "pair-q")!);
    tree.moveSelection(1);
    expect(selected(tree)).toBe("self-mgr");
    tree.moveSelection(-1);
    tree.moveSelection(-1);
    expect(selected(tree)).toBe("pair-p");
    publish(tree);
    expect(selected(tree)).toBe("pair-p");

    // A remote cycle member, republished by the peer.
    expect(tree.selectAgentByKey("Laptop/alpha/cyc-b")).toBe(true);
    const freshRemote = remoteAgents();
    tree.setPeerLinks([peer(freshRemote)]);
    expect(tree.selectedRemote?.kind === "remote-agent" && tree.selectedRemote.remote).toBe(freshRemote[1]!);
    tree.moveSelection(1);
    expect(selected(tree)).toBe("Laptop/pair-p");
    tree.moveSelection(-2);
    expect(selected(tree)).toBe("Laptop/cyc-c");

    // Under running-only: a coordinator's grandchild, then the rows above it.
    tree.setRepoFilter("running-only");
    expect(walkDown()).toEqual(drawnOrder());
    expect(tree.selectAgentByKey("studio/alpha/coord-grandkid")).toBe(true);
    publish(tree);
    tree.setPeerLinks([peer(remoteAgents())]);
    expect(selected(tree)).toBe("coord-grandkid");
    tree.moveSelection(-1);
    expect(selected(tree)).toBe("coord-kid");
    tree.moveSelection(-1);
    expect(selected(tree)).toBe("self-kid");
  });

  test("J and K land on a cycle member and on a coordinator's grandchild as the repo's first and last live agent, also after a republish", () => {
    for (const withPeer of [false, true]) {
      const tree = makeTree(withPeer);
      expect(tree.selectAgentByKey("studio/beta/solo")).toBe(true);
      // gamma has no agent, so J wraps to alpha, whose first live agent is cyc-b, drawn below its stopped managers.
      tree.moveToRepo(1);
      expect({ withPeer, at: selected(tree) }).toEqual({ withPeer, at: "cyc-b" });
      publish(tree);
      if (withPeer) tree.setPeerLinks([peer(remoteAgents())]);
      tree.moveToRepo(-1);
      expect({ withPeer, at: selected(tree) }).toEqual({ withPeer, at: "solo" });
      // alpha's last live agent: a coordinator's grandchild (coord-kid2 below it is stopped).
      tree.moveToRepo(-1);
      expect({ withPeer, at: selected(tree) }).toEqual({ withPeer, at: withPeer ? "Laptop/coord-grandkid" : "coord-grandkid" });
    }
  });

  test("selectAgentByKey reaches a cycle member and a coordinator's grandchild, local and remote; a hidden coordinator has no row", () => {
    const tree = makeTree(true);
    for (const [key, at] of [["studio/alpha/cyc-c", "cyc-c"], ["studio/alpha/coord-grandkid", "coord-grandkid"],
      ["Laptop/alpha/cyc-c", "Laptop/cyc-c"], ["Laptop/alpha/coord-grandkid", "Laptop/coord-grandkid"]] as const) {
      expect(tree.selectAgentByKey(key)).toBe(true);
      expect(selected(tree)).toBe(at);
    }
    expect(tree.selectAgentByKey("studio/alpha/coord")).toBe(false);
    expect(tree.selectAgentByKey("Laptop/alpha/coord")).toBe(false);
    expect(selected(tree)).toBe("Laptop/coord-grandkid");
    // A hidden cycle member under running-only is revealed by the selection.
    tree.setRepoFilter("running-only");
    expect(tree.selectAgentByKey("studio/alpha/pair-p")).toBe(true);
    expect(rows(tree)).toContain("├── pair-p");
  });

  test("in the headerless single-repo layout a lone cycle or coordinator's child draws no branch, flush unfiltered and indented under running-only and Favorites", () => {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    const single = (agents: Agent[]) => tree.setFlatList(flattenAgentTree(buildAgentTree(agents), [{ name: "alpha", path: "/repos/alpha" }]));
    const shapes = (prefix: string) => localAgents().filter((agent) => agent.repoName === "alpha" && agent.id.startsWith(prefix));

    single(shapes("cyc"));
    expect(rows(tree)).toEqual(["cyc-a", "└── cyc-c", "    └── cyc-b"]);
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(["cyc-a", "    └── cyc-c", "        └── cyc-b"]);

    tree.setRepoFilter("all");
    single([...shapes("cyc"), ...shapes("coord")]);
    expect(rows(tree)).toEqual(["├── cyc-a", "│   └── cyc-c", "│       └── cyc-b", "├── coord-kid", "│   └── coord-grandkid", "└── coord-kid2"]);
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(["├── cyc-a", "│   └── cyc-c", "│       └── cyc-b", "└── coord-kid", "    └── coord-grandkid"]);
    tree.setFavoritesOnly(true);
    tree.toggleFavorite("studio/alpha/coord-kid");
    expect(rows(tree)).toEqual(["coord-kid", "    └── coord-grandkid"]);
    tree.setRepoFilter("all");
    tree.toggleFavorite("studio/alpha/coord-kid");
    tree.toggleFavorite("studio/alpha/cyc-b");
    expect(rows(tree)).toEqual(["cyc-a", "    └── cyc-c", "        └── cyc-b"]);
  });

  test("running-only keeps a stopped remote manager with a live child, with and without Favorites, under a shared and a remote-only header", () => {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    tree.setFlatList(flattenAgentTree(buildAgentTree([localOf({ id: "old", manager: null, state: "running" }, 1)]), REPOS.slice(0, 2)));
    const r = (id: string, manager: string | null, epoch: number, state: string, repo = "alpha") => remoteOf({ id, manager, state }, epoch, repo);
    tree.setPeerLinks([peer([
      r("mgr", null, 100, "stopped"), r("kid", "mgr", 200, "running"), r("kid-kid", "kid", 300, "stopped"),
      r("idle", null, 150, "stopped"), r("idle-kid", "idle", 160, "stopped"),
      r("zmgr", null, 100, "stopped", "zeta"), r("zkid", "zmgr", 200, "waiting", "zeta"),
    ], ["alpha", "zeta"])]);
    expect(rows(tree)).toEqual([
      "[alpha]", "├── old", "├── Laptop/mgr", "│   └── Laptop/kid", "│       └── Laptop/kid-kid", "└── Laptop/idle", "    └── Laptop/idle-kid",
      "[beta]",
      "[zeta]", "└── Laptop/zmgr", "    └── Laptop/zkid",
    ]);
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(["[alpha]", "├── old", "└── Laptop/mgr", "    └── Laptop/kid", "[zeta]", "└── Laptop/zmgr", "    └── Laptop/zkid"]);

    tree.setFavoritesOnly(true);
    tree.toggleFavorite("Laptop/alpha/mgr");
    tree.toggleFavorite("Laptop/zeta/zmgr");
    expect(rows(tree)).toEqual(["[alpha]", "└── Laptop/mgr", "    └── Laptop/kid", "[zeta]", "└── Laptop/zmgr", "    └── Laptop/zkid"]);
    tree.setRepoFilter("all");
    expect(rows(tree)).toEqual(["[alpha]", "└── Laptop/mgr", "    └── Laptop/kid", "        └── Laptop/kid-kid", "[zeta]", "└── Laptop/zmgr", "    └── Laptop/zkid"]);
    // A favorite live child alone: its stopped manager is no favorite, so it hides and the child moves up.
    tree.toggleFavorite("Laptop/alpha/mgr");
    tree.toggleFavorite("Laptop/zeta/zmgr");
    tree.toggleFavorite("Laptop/alpha/kid");
    tree.setRepoFilter("running-only");
    expect(rows(tree)).toEqual(["[alpha]", "└── Laptop/kid"]);
  });

  test("a shared header whose only running or non-stopped agent is remote takes its flags from that row, and running-only keeps it", () => {
    type Header = Extract<FlatEntry, { kind: "repo-header" }>;
    const flags = (header: Header | undefined) => header && { hasAgents: header.hasAgents, hasRunningAgents: header.hasRunningAgents, hasNonStoppedAgents: header.hasNonStoppedAgents };
    const alphaHeader = (list: readonly FlatEntry[]) => list.find((f): f is Header => f.kind === "repo-header" && f.repoName === "alpha");
    const cases = [
      { state: "running", visible: { hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true }, keptByRunningOnly: true },
      { state: "waiting", visible: { hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: true }, keptByRunningOnly: true },
      { state: "stopped", visible: { hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false }, keptByRunningOnly: false },
    ];
    for (const { state, visible, keptByRunningOnly } of cases) {
      const tree = new AgentTreeComponent();
      tree.machineName = "studio";
      tree.setFlatList(flattenAgentTree(buildAgentTree([
        localOf({ id: "old", manager: null, state: "stopped" }, 1), localOf({ id: "solo", manager: null, state: "running" }, 2, "beta"),
      ]), REPOS.slice(0, 2)));
      // flattenAgentTree's header counts the local agents only.
      expect({ state, flat: flags(alphaHeader(tree.flatList)) })
        .toEqual({ state, flat: { hasAgents: true, hasRunningAgents: false, hasNonStoppedAgents: false } });
      tree.setPeerLinks([peer([remoteOf({ id: "far", manager: null, state }, 50)])]);
      expect({ state, all: flags(alphaHeader(tree.visibleList)) }).toEqual({ state, all: visible });

      tree.setRepoFilter("running-only");
      const expected = keptByRunningOnly ? ["[alpha]", "└── Laptop/far", "[beta]", "└── solo"] : ["[beta]", "└── solo"];
      expect({ state, rows: rows(tree) }).toEqual({ state, rows: expected });
      if (keptByRunningOnly) expect({ state, runningOnly: flags(alphaHeader(tree.visibleList)) }).toEqual({ state, runningOnly: visible });
    }
  });
});

// Plan Phase 11, review round 1: "who manages whom" reads the manager
// relation (meta.manager, Agent.managerAgent), never the tree drawn from it,
// which cuts a cycle to draw it. Findings 1, 2 and 5.
describe("the manager relation, not the drawn tree (review round 1)", () => {
  const PEER_ID = "b2".repeat(32);
  type Shape = { id: string; manager: string | null; state: string; type?: string };
  const localOf = (shape: Shape, epoch: number, repo = "alpha", repoPath = `/repos/${repo}`): Agent => {
    const agent = makeAgent(shape.id, shape.state, { repoName: repo, repoRegistryName: repo, repoPath });
    agent.meta = { ...agent.meta, manager: shape.manager, created_epoch: epoch, ...(shape.type ? { agentType: shape.type } : {}) };
    return agent;
  };
  const remoteOf = (shape: Shape, createdEpoch: number, repo: string): RemoteAgent => ({ id: shape.id, nickname: null,
    repoName: repo, repoRegistryName: repo, repoPath: `/r/${repo}`, state: shape.state, agentType: shape.type ?? "worker",
    manager: shape.manager, createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const });
  const peer = (agents: RemoteAgent[], repo: string): PeerLinkState => ({ id: PEER_ID, name: "Laptop", connected: true,
    connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, agents, questions: [],
    repos: [{ registryName: repo, displayName: repo, remoteUrl: null, relPath: null }] });
  /** The same shapes locally in alpha and on the peer in the remote-only zeta, in this order. */
  function both(shapes: Shape[]): AgentTreeComponent {
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    tree.setFlatList(flattenAgentTree(buildAgentTree(shapes.map((shape, i) => localOf(shape, 1 + i))),
      ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }))));
    tree.setPeerLinks([peer(shapes.map((shape, i) => remoteOf(shape, 1 + i, "zeta")), "zeta")]);
    return tree;
  }
  /** Each repo's rows, `<connector><id>`, local (alpha) and remote (zeta) apart. */
  function sections(tree: AgentTreeComponent): { local: string[]; remote: string[] } {
    const local: string[] = [];
    const remote: string[] = [];
    for (const f of tree.visibleList) {
      if (f.kind === "agent" && f.agent.repoName === "alpha") local.push(`${f.connector}${f.agent.id}`);
      if (f.kind === "remote-agent") remote.push(`${f.connector}${f.remote.id}`);
    }
    return { local, remote };
  }

  describe("finding 1: a cycle through a repo coordinator nests alike, local and remote", () => {
    // a.manager = b, b.manager = coord, coord.manager = a, listed in that
    // order. Hiding coord first leaves b a root with a beneath it.
    const CYCLE: Shape[] = [
      { id: "a", manager: "b", state: "running" },
      { id: "b", manager: "coord", state: "stopped" },
      { id: "coord", manager: "a", state: "running", type: REPO_COORDINATOR_TYPE },
    ];
    const DRAWN = ["└── b", "    └── a"];

    test("under every V filter: b is a root with a beneath it on both machines, and running-only keeps stopped b", () => {
      for (const filter of ["all", "non-empty", "running-only"] as const) {
        const tree = both(CYCLE);
        tree.setRepoFilter(filter);
        expect({ filter, ...sections(tree) }).toEqual({ filter, local: DRAWN, remote: DRAWN });
      }
    });

    test("under Favorites: favoriting a, b or the hidden coordinator shows both, on both machines", () => {
      for (const favorite of ["a", "b", "coord"]) {
        const tree = both(CYCLE);
        tree.toggleFavorite(`studio/alpha/${favorite}`);
        tree.toggleFavorite(`Laptop/zeta/${favorite}`);
        tree.setFavoritesOnly(true);
        expect({ favorite, ...sections(tree) }).toEqual({ favorite, local: DRAWN, remote: DRAWN });
      }
    });

    test("flattenAgentTree draws the same forest in both layouts, with b's link to a's chain intact", () => {
      const agents = CYCLE.map((shape, i) => localOf(shape, 1 + i));
      const roots = buildAgentTree(agents);
      const ids = (rows: FlatEntry[]) => rows.flatMap((f) => (f.kind === "agent" ? [`${f.depth}:${f.agent.id}`] : []));
      expect(ids(flattenAgentTree(roots, [{ name: "alpha", path: "/repos/alpha" }]))).toEqual(["0:b", "1:a"]);
      expect(ids(flattenAgentTree(roots, ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }))))).toEqual(["0:b", "1:a"]);
      // The relation itself is kept on every agent, the coordinator's too.
      expect(agents.map((agent) => `${agent.id}→${agent.managerAgent?.id ?? "-"}`)).toEqual(["a→b", "b→coord", "coord→a"]);
    });
  });

  describe("finding 2: the Favorites chain passes a hidden repo coordinator, on both machines", () => {
    // p manages the coordinator, which manages kid; other is unrelated.
    const SHAPES: Shape[] = [
      { id: "p", manager: null, state: "running" },
      { id: "coord", manager: "p", state: "running", type: REPO_COORDINATOR_TYPE },
      { id: "kid", manager: "coord", state: "running" },
      { id: "grandkid", manager: "kid", state: "running" },
      { id: "other", manager: null, state: "running" },
    ];

    test("favoriting p shows the agents its hidden coordinator manages, and not the unrelated root", () => {
      const tree = both(SHAPES);
      tree.toggleFavorite("studio/alpha/p");
      tree.toggleFavorite("Laptop/zeta/p");
      tree.setFavoritesOnly(true);
      const drawn = ["├── p", "└── kid", "    └── grandkid"];
      expect(sections(tree)).toEqual({ local: drawn, remote: drawn });
    });

    test("favoriting the coordinator itself still shows its agents, and favoriting nothing above shows none", () => {
      const tree = both(SHAPES);
      tree.toggleFavorite("studio/alpha/coord");
      tree.toggleFavorite("Laptop/zeta/coord");
      tree.setFavoritesOnly(true);
      const drawn = ["└── kid", "    └── grandkid"];
      expect(sections(tree)).toEqual({ local: drawn, remote: drawn });

      const none = both(SHAPES);
      none.toggleFavorite("studio/alpha/other");
      none.setFavoritesOnly(true);
      expect(sections(none).local).toEqual(["└── other"]);
    });
  });

  describe("finding 5: two repos under one legacy registry and display name never lend each other a manager", () => {
    // Both registered as `same`, with no nickname, so flattenAgentTree draws
    // them under one header. /x/same: p manages m. /y/same: another m manages kid.
    function legacy(): AgentTreeComponent {
      const tree = new AgentTreeComponent();
      tree.machineName = "Studio";
      const agents = [
        localOf({ id: "p", manager: null, state: "running" }, 1, "same", "/x/same"),
        localOf({ id: "m", manager: "p", state: "running" }, 2, "same", "/x/same"),
        localOf({ id: "m", manager: null, state: "running" }, 3, "same", "/y/same"),
        localOf({ id: "kid", manager: "m", state: "running" }, 4, "same", "/y/same"),
      ];
      tree.setFlatList(flattenAgentTree(buildAgentTree(agents), [
        { name: "same", path: "/x/same" }, { name: "same", path: "/y/same" }, { name: "zzz", path: "/repos/zzz" },
      ]));
      return tree;
    }
    const rowsOf = (tree: AgentTreeComponent) =>
      tree.visibleList.flatMap((f) => (f.kind === "agent" ? [`${f.connector}${f.agent.repoPath}:${f.agent.id}`] : []));

    test("favoriting p shows p and its own m, not the other repo's m or kid", () => {
      const tree = legacy();
      expect(rowsOf(tree)).toEqual(["├── /x/same:p", "│   └── /x/same:m", "└── /y/same:m", "    └── /y/same:kid"]);
      tree.toggleFavorite("Studio/same/p");
      tree.setFavoritesOnly(true);
      expect(rowsOf(tree)).toEqual(["└── /x/same:p", "    └── /x/same:m"]);
    });

    test("a hand-built list (no buildAgentTree) looks the manager up in the agent's own repo too", () => {
      const tree = new AgentTreeComponent();
      tree.machineName = "Studio";
      const row = (id: string, repoPath: string, manager: string | null, depth: number, connector: string): FlatEntry => {
        const agent = makeAgent(id, "running", { repoName: "same", repoRegistryName: "same", repoPath });
        agent.meta = { ...agent.meta, manager };
        return { kind: "agent", agent, depth, connector };
      };
      tree.setFlatList([
        { kind: "repo-header", repoName: "same", repoRegistryName: "same", repoPath: "/x/same", hasAgents: true, hasRunningAgents: true, hasNonStoppedAgents: true },
        row("p", "/x/same", null, 0, "├── "), row("m", "/x/same", "p", 1, "│   └── "),
        row("m", "/y/same", null, 0, "└── "), row("kid", "/y/same", "m", 1, "    └── "),
        { kind: "repo-header", repoName: "zzz", repoRegistryName: "zzz", repoPath: "/repos/zzz", hasAgents: false, hasRunningAgents: false, hasNonStoppedAgents: false },
      ]);
      tree.toggleFavorite("Studio/same/p");
      tree.setFavoritesOnly(true);
      expect(rowsOf(tree)).toEqual(["└── /x/same:p", "    └── /x/same:m"]);
    });
  });
});

// Plan Phase 11, review round 2: a peer can send a long chain of hidden repo
// coordinators with many agents beneath its last one. The Favorites chain
// must cost one step per agent, and nothing at all while Favorites is off:
// every node of a machine and repo shares one manager relation, and no node
// stores a copy of the chain above it.
describe("a long chain of hidden coordinators costs linear work, and none with Favorites off (review round 2)", () => {
  const HIDDEN = 2400;
  const WORKERS = 2400;
  const PEER_ID = "c3".repeat(32);
  /** c0 ← c1 ← … (each coordinator managed by the one before), and every worker managed by the last. */
  const chain = (): { id: string; manager: string | null; coordinator: boolean }[] => [
    ...Array.from({ length: HIDDEN }, (_, i) => ({ id: `c${i}`, manager: i === 0 ? null : `c${i - 1}`, coordinator: true })),
    ...Array.from({ length: WORKERS }, (_, i) => ({ id: `w${i}`, manager: `c${HIDDEN - 1}`, coordinator: false })),
  ];
  const links = (): PeerLinkState[] => [{
    id: PEER_ID, name: "Laptop", connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, questions: [],
    repos: [{ registryName: "zeta", displayName: "zeta", remoteUrl: null, relPath: null }],
    agents: chain().map(({ id, manager, coordinator }, i) => ({ id, nickname: null, repoName: "zeta", repoRegistryName: "zeta",
      repoPath: "/r/zeta", state: "running", agentType: coordinator ? REPO_COORDINATOR_TYPE : "worker", manager, createdEpoch: i,
      model: null, icon: "⚙", summary: "", sandbox: "disabled" as const })),
  }];
  type Internals = { peerRepos: Map<string, { nodes: { relation: import("./agent-forest").ManagerRelation }[] }> };

  /** A tree with the chain locally (alpha) and on a peer (zeta); `reads` counts every manager link followed, on both. */
  function build(): { tree: AgentTreeComponent; reads: { local: number; remote: number } } {
    const reads = { local: 0, remote: 0 };
    const agents = chain().map(({ id, manager, coordinator }, i) => {
      const agent = makeAgent(id, "running", { repoName: "alpha", repoRegistryName: "alpha", repoPath: "/repos/alpha" });
      agent.meta = { ...agent.meta, manager, created_epoch: i, ...(coordinator ? { agentType: REPO_COORDINATOR_TYPE } : {}) };
      return agent;
    });
    const flat = flattenAgentTree(buildAgentTree(agents), ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` })));
    // Count every later read of the local relation (Agent.managerAgent).
    for (const agent of agents) {
      const manager = agent.managerAgent;
      Object.defineProperty(agent, "managerAgent", { get: () => (reads.local++, manager), configurable: true });
    }
    const tree = new AgentTreeComponent();
    tree.machineName = "studio";
    tree.setFlatList(flat);
    tree.setPeerLinks(links());
    // Every remote node shares its machine's one relation: count its manager lookups.
    const nodes = [...(tree as unknown as Internals).peerRepos.values()].flatMap((repo) => repo.nodes);
    const shared = nodes[0]!.relation;
    expect(nodes.every((node) => node.relation === shared)).toBe(true);
    const counted = { ...shared, managerOf: (agent: Parameters<typeof shared.managerOf>[0]) => (reads.remote++, shared.managerOf(agent)) };
    for (const node of nodes) node.relation = counted;
    return { tree, reads };
  }
  const workerRows = (tree: AgentTreeComponent) => tree.visibleList.filter((f) => f.kind === "agent" || f.kind === "remote-agent").length;

  test("Favorites off: the rows draw without following a single manager link, locally or remotely", () => {
    const { tree, reads } = build();
    expect(workerRows(tree)).toBe(2 * WORKERS);
    tree.setRepoFilter("running-only");
    expect(workerRows(tree)).toBe(2 * WORKERS);
    expect(reads).toEqual({ local: 0, remote: 0 });
  });

  test("Favorites on: each agent and each hidden coordinator is visited about once, however long the chain", () => {
    for (const [favorite, shown] of [["c0", WORKERS], ["w7", 1], ["nobody", 0]] as const) {
      const { tree, reads } = build();
      tree.toggleFavorite(`studio/alpha/${favorite}`);
      tree.toggleFavorite(`Laptop/zeta/${favorite}`);
      tree.setFavoritesOnly(true);
      expect({ favorite, rows: workerRows(tree) }).toEqual({ favorite, rows: 2 * shown });
      // A copy of the chain per worker would be HIDDEN × WORKERS (5.76 million) reads.
      const bound = 2 * (HIDDEN + WORKERS);
      expect({ favorite, local: reads.local <= bound, remote: reads.remote <= bound }).toEqual({ favorite, local: true, remote: true });
    }
  });

  test("no node stores the chain above it: its only array is its children", () => {
    const tree = build().tree;
    const nodes = [...(tree as unknown as Internals).peerRepos.values()].flatMap((repo) => repo.nodes);
    for (const node of nodes) {
      const arrays = Object.entries(node).filter(([, value]) => Array.isArray(value)).map(([name]) => name);
      expect(arrays).toEqual(["children"]);
    }
  });
});
