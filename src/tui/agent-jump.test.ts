// Plan Phase 10 (docs/plans/local-remote-agent-sharing-plan.md): the `@` jump
// lists the remote agent rows of the Agents tree with the local ones, in tree
// order, and selects a remote one through its handle (SPEC §17.3, §20.5).
// These tests drive handleFuzzyAgent over a real AgentTreeComponent, with the
// dashboard's own rule for the remote selection (only the Agents tree owns one).
import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@mariozechner/pi-tui";
import { buildAgentTree, flattenAgentTree, type Agent, type FlatEntry } from "../agents";
import type { AgentState } from "../parse-state";
import { decodeAgentsReply, type RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { makeAgent } from "../test-utils";
import { handleFuzzyAgent, type ActionCtx } from "./agent-actions";
import { selectedAgentHandle } from "./agent-handle";
import { AgentTreeComponent } from "./agent-tree";
import { handleDialogInput, type DialogState } from "./dialog-handler";
import type { FocusTarget } from "./focus";
import type { SelectionSource, SidebarMode } from "./sidebar";
import { assertDialog } from "./test-helpers";

const PEER_A = "a1".repeat(32);
const PEER_B = "b2".repeat(32);
const NOW = Math.floor(Date.now() / 1000);

function remoteAgent(id: string, repo: string, createdEpoch: number, overrides: Partial<RemoteAgent> = {}): RemoteAgent {
  return { id, nickname: null, repoName: repo, repoRegistryName: repo, repoPath: `/r/${repo}`, state: "running",
    agentType: "worker", manager: null, createdEpoch, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, ...overrides };
}

function link(id: string, name: string, agents: RemoteAgent[]): PeerLinkState {
  const repos = [...new Set(agents.map((a) => a.repoRegistryName))]
    .map((registryName) => ({ registryName, displayName: registryName, remoteUrl: null, relPath: null }));
  return { id, name, connected: true, connectedAt: 1, lastOkAt: 1, coordinator: null, lastError: null, repos, agents, questions: [] };
}

function local(id: string, repo: string, createdEpoch: number, age: string, state: AgentState = "running"): Agent {
  const agent = makeAgent({ id, state, age, repoName: repo, repoPath: `/repos/${repo}` });
  agent.meta.created_epoch = createdEpoch;
  return agent;
}

/**
 * The fixture: one id, `worker-1`, on this machine in alpha, on peer A in
 * alpha and beta, and on peer B in alpha, among other agents, plus gamma, a
 * repo only peer A has. Remote ages are all `2m` (130-160 s old).
 */
function fixture() {
  const locals = {
    worker: local("worker-1", "alpha", NOW - 1000, "16m"),
    stopped: local("local-2", "alpha", NOW - 150, "2m", "stopped"),
    beta: local("beta-1", "beta", NOW - 120, "2m"),
  };
  const peerAAgents = [
    remoteAgent("worker-1", "alpha", NOW - 160, { nickname: "scout", summary: "scouting the alpha repo" }),
    remoteAgent("worker-1", "beta", NOW - 130, { summary: "beta work" }),
    remoteAgent("g-1", "gamma", NOW - 125, { summary: "gamma work" }),
  ];
  const peerB = link(PEER_B, "Laptop B", [
    remoteAgent("worker-1", "alpha", NOW - 140, { state: "stopped", summary: "done here" }),
  ]);
  return { locals, peerAAgents, peerB, links: [link(PEER_A, "Laptop A", peerAAgents), peerB] };
}

/** A tree with this machine's agents (alpha and beta registered, the system coordinator on top) and the peers' links. */
function treeOf(agents: Agent[], links: PeerLinkState[]): AgentTreeComponent {
  const tree = new AgentTreeComponent();
  tree.machineName = "studio";
  const repos = ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }));
  tree.setFlatList(flattenAgentTree(buildAgentTree(agents), repos, { state: "running", age: "5m" }));
  tree.setPeerLinks(links);
  return tree;
}

/**
 * What the jump reads and calls on the dashboard, over a real tree. The
 * remote selection follows the dashboard's getter (`remoteSelection`), and the
 * sidebar setter turns the Favorites view on and off as the dashboard's does.
 */
function jumpCtx(tree: AgentTreeComponent, start: { sidebarMode?: SidebarMode; source?: SelectionSource; focus?: FocusTarget } = {}) {
  let dialog: DialogState = null;
  let sidebarMode: SidebarMode = start.sidebarMode ?? "agents";
  let source: SelectionSource = start.source ?? "agents";
  let focus: FocusTarget = start.focus ?? "agent-tree";
  tree.setFavoritesOnly(sidebarMode === "favorites");
  const notices: string[] = [];
  const calls: string[] = [];
  const unexpected = (what: string) => () => { throw new Error(`Unexpected ${what}`); };
  const ctx = {
    agentTree: tree,
    get remoteSelection() { return source === "agents" ? tree.selectedRemote : null; },
    get dialog() { return dialog; },
    get sidebarMode() { return sidebarMode; },
    get activeSelectionSource() { return source; },
    focusManager: {
      current: () => focus,
      setFocus: (target: FocusTarget) => { focus = target; calls.push(`focus:${target}`); },
    },
    setActiveSelectionSource: (next: SelectionSource) => { source = next; calls.push(`source:${next}`); },
    setSidebarMode: (mode: SidebarMode) => {
      sidebarMode = mode;
      tree.setFavoritesOnly(mode === "favorites");
      calls.push(`sidebar:${mode}`);
    },
    showDialog: (d: NonNullable<DialogState>) => { dialog = d; },
    closeDialog: () => { dialog = null; },
    setNotice: (text: string) => { notices.push(text); },
    syncSelectedAgent: () => { calls.push("sync"); },
    jumpToMode: (mode: string) => { calls.push(`mode:${mode}`); },
    tui: { requestRender: () => { calls.push("render"); } },
    repos: [],
    peerService: null,
    executeAndRefresh: unexpected("executeAndRefresh"),
    submitRemoteMessage: unexpected("remote send"),
    runRemoteRowCommand: unexpected("remote command"),
    runRemotePermissions: unexpected("remote permissions request"),
    runRemoteEsc: unexpected("remote Esc"),
    acknowledgePeerQuestion: unexpected("peer acknowledge"),
  } satisfies Partial<ActionCtx>;
  return {
    ctx: ctx as unknown as ActionCtx,
    notices,
    calls,
    get dialog() { return dialog; },
    /** Open the jump and return its dialog. */
    open() {
      handleFuzzyAgent(ctx as unknown as ActionCtx);
      return assertDialog(dialog!, "fuzzy");
    },
    /** Type `keys` into the open dialog, as the dashboard hands it its keys. */
    type(keys: string) {
      const dialogCtx = { _dialog: dialog, repos: [], tui: null, closeDialog: () => { dialog = null; } };
      for (const key of keys) handleDialogInput(dialogCtx, key);
    },
  };
}

/** The visible remote agent rows of this peer, repo and id. */
function rowsOf(tree: AgentTreeComponent, peerId: string, repo: string, id: string): FlatEntry[] {
  return tree.visibleList.filter((f) =>
    f.kind === "remote-agent" && f.peerId === peerId && f.remote.repoRegistryName === repo && f.remote.id === id);
}

/** An item's name: the text before its first two-space gap. */
const nameOf = (item: string) => item.split("  ")[0]!;

/** The tree's visible agent rows, local and remote, as the jump names them. */
function visibleAgentNames(tree: AgentTreeComponent): string[] {
  return tree.visibleList.flatMap((f: FlatEntry) => {
    if (f.kind === "agent") return [`${f.agent.repoName}/${f.agent.id}`];
    if (f.kind === "remote-agent") return [`${f.peerName}/${f.remote.repoRegistryName}/${f.remote.id}`];
    return [];
  });
}

describe("@ jump: the list (SPEC §20.5)", () => {
  test("lists the coordinator, the local repo headers, then local and remote agents in tree order, each in the local columns", () => {
    const { locals, links } = fixture();
    const tree = treeOf(Object.values(locals), links);
    const d = jumpCtx(tree).open();
    expect(d.allItems).toEqual([
      "coordinator  running    5m  (system coordinator)",
      "alpha/  (repo)",
      "beta/  (repo)",
      "alpha/worker-1  running   16m  test prompt",
      "Laptop A/alpha/worker-1  scout  running    2m  scouting the alpha repo",
      "alpha/local-2  stopped    2m  test prompt",
      "Laptop B/alpha/worker-1  stopped    2m  done here",
      "Laptop A/beta/worker-1  running    2m  beta work",
      "beta/beta-1  running    2m  test prompt",
      "Laptop A/gamma/g-1  running    2m  gamma work",
    ]);
    // The agents are the tree's visible agent rows, in its order: neither
    // the remote-only gamma header nor a peer coordinator is listed.
    expect(d.allItems.slice(3).map(nameOf)).toEqual(visibleAgentNames(tree));
    expect(tree.visibleList.some((f) => f.kind === "remote-repo-header")).toBe(true);
    expect(tree.visibleList.some((f) => f.kind === "remote-coordinator")).toBe(true);
    expect(d.filteredItems).toEqual(d.allItems);
  });

  test("a peer's nickname is searchable, and its machine and repo tell the same id apart", () => {
    const { locals, links } = fixture();
    const d = jumpCtx(treeOf(Object.values(locals), links)).open();
    expect(d.allItems.filter((item) => item.includes("scout")).map(nameOf)).toEqual(["Laptop A/alpha/worker-1"]);
    expect(d.allItems.filter((item) => item.includes("worker-1")).map(nameOf)).toEqual([
      "alpha/worker-1", "Laptop A/alpha/worker-1", "Laptop B/alpha/worker-1", "Laptop A/beta/worker-1",
    ]);
  });

  test("a remote state shares the state column with the local rows, as in the tree", () => {
    const { locals } = fixture();
    const wide = link(PEER_A, "Laptop A", [remoteAgent("r-1", "alpha", NOW - 150, { state: "rate-limited-hard" })]);
    const d = jumpCtx(treeOf(Object.values(locals), [wide])).open();
    // A remote state widens the column to at most 16 cells and is cut to it.
    expect(d.allItems).toContain(`Laptop A/alpha/r-1  ${"rate-limited-ha…"}   2m  `);
    expect(d.allItems).toContain(`alpha/worker-1  ${"running".padEnd(16)}  16m  test prompt`);
    expect(d.allItems[0]).toBe(`coordinator  ${"running".padEnd(16)}   5m  (system coordinator)`);
  });

  test("the V filter's running-only view does not narrow the list: the stopped agents, local and remote, are listed", () => {
    const { locals, links } = fixture();
    const unfiltered = jumpCtx(treeOf(Object.values(locals), links)).open().allItems;
    const tree = treeOf(Object.values(locals), links);
    tree.setRepoFilter("running-only");
    const d = jumpCtx(tree).open();
    expect(d.allItems).toEqual(unfiltered);
    expect(d.allItems.slice(3).map(nameOf)).toEqual([
      "alpha/worker-1", "Laptop A/alpha/worker-1", "alpha/local-2", "Laptop B/alpha/worker-1",
      "Laptop A/beta/worker-1", "beta/beta-1", "Laptop A/gamma/g-1",
    ]);
    // The tree itself still hides them.
    expect(visibleAgentNames(tree)).toEqual(["alpha/worker-1", "Laptop A/alpha/worker-1", "Laptop A/beta/worker-1", "beta/beta-1", "Laptop A/gamma/g-1"]);
  });

  test("the V filter's non-empty view does not narrow the list: an empty repo's header is listed", () => {
    const { locals } = fixture();
    const tree = treeOf([locals.worker], []);
    tree.setRepoFilter("non-empty");
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoName === "beta")).toBe(false);
    expect(jumpCtx(tree).open().allItems).toContain("beta/  (repo)");
  });

  test("the Favorites tab does not narrow the list: every agent, local and remote, is listed", () => {
    const { locals, links } = fixture();
    const unfiltered = jumpCtx(treeOf(Object.values(locals), links)).open().allItems;
    const tree = treeOf(Object.values(locals), links);
    tree.addFavorite("studio/alpha/worker-1");
    tree.addFavorite("Laptop B/alpha/worker-1");
    const d = jumpCtx(tree, { sidebarMode: "favorites" }).open();
    expect(d.allItems).toEqual(unfiltered);
    // The tree itself still shows only the favorites.
    expect(visibleAgentNames(tree)).toEqual(["alpha/worker-1", "Laptop B/alpha/worker-1"]);
  });

  test("opens with only remote agents in the tree", () => {
    const tree = treeOf([], [link(PEER_A, "Laptop A", [remoteAgent("g-1", "gamma", NOW - 125)])]);
    // No local agent and no coordinator row: the alpha and beta headers stay.
    const j = jumpCtx(tree);
    expect(j.open().allItems.map(nameOf)).toContain("Laptop A/gamma/g-1");
    expect(j.notices).toEqual([]);
  });
});

describe("@ jump: the query reads a remote item's uncut fields, the list draws the cut ones (SPEC §20.5)", () => {
  // 40 characters each, and neither has an `s` or a `w`: only the id
  // `worker` or the nickname `Scout` can match those queries.
  const MACHINE = "Laptop-A-in-the-back-lab-next-to-the-hub";
  const REPO = "alpha-monorepo-for-the-billing-platform1";
  const longNames = () => link(PEER_A, MACHINE, [
    remoteAgent("worker", REPO, NOW - 150, { nickname: "Scout", summary: "fixing the invoice job" }),
  ]);

  test("long machine and repo names: the drawn name is cut before the id and nickname, and both still find the agent", () => {
    expect([MACHINE.length, REPO.length]).toEqual([40, 40]);
    for (const query of ["Scout", "worker"]) {
      const j = jumpCtx(treeOf([], [longNames()]));
      const d = j.open();
      const index = d.allItems.findIndex((item) => item.startsWith(`${MACHINE}/`));
      const label = d.allItems[index]!;
      // Drawn as before: the name and nickname cut together to 80 cells.
      expect(label).toBe(`${`${MACHINE}/${REPO}`.slice(0, 79)}…  running    2m  fixing the invoice job`);
      expect(visibleWidth(nameOf(label))).toBe(80);
      // Searched uncut: the `<peer>/<repo>/<id>`, nickname, state and summary.
      expect(d.searchItems?.[index]).toBe(`${MACHINE}/${REPO}/worker  Scout  running  fixing the invoice job`);

      j.type(query);
      expect(d.filteredItems).toEqual([label]);
      j.type("\r");
      expect(j.notices).toEqual([]);
      const remote = j.ctx.remoteSelection;
      expect(remote?.kind === "remote-agent" && [remote.peerName, remote.remote.repoRegistryName, remote.remote.id])
        .toEqual([MACHINE, REPO, "worker"]);
    }
  });

  test("a state cut to the column is searched whole", () => {
    const j = jumpCtx(treeOf([], [link(PEER_A, "Laptop A", [remoteAgent("r-1", "alpha", NOW - 150, { state: "rate-limited-hard" })])]));
    const d = j.open();
    // Not a subsequence of the drawn item, whose state ends `-ha…`.
    j.type("limited-hard");
    expect(d.filteredItems).toEqual([`Laptop A/alpha/r-1  ${"rate-limited-ha…"}   2m  `]);
  });

  test("the coordinator, the repo headers and the local agents are searched as they are drawn", () => {
    const { locals, links } = fixture();
    const tree = treeOf(Object.values(locals), links);
    const d = jumpCtx(tree).open();
    const localIndices = d.allItems.flatMap((item, i) => item.startsWith("Laptop ") ? [] : [i]);
    expect(localIndices.map((i) => nameOf(d.allItems[i]!))).toEqual([
      "coordinator", "alpha/", "beta/", "alpha/worker-1", "alpha/local-2", "beta/beta-1",
    ]);
    expect(localIndices.map((i) => d.searchItems?.[i])).toEqual(localIndices.map((i) => d.allItems[i]));
  });
});

describe("@ jump: hostile peer text stays one capped line (SPEC §20.4, §20.5)", () => {
  /** A remote agent as the wire parser (decodeAgentsReply) hands it over. */
  function fromWire(fields: Record<string, unknown>): RemoteAgent {
    const raw = { ...remoteAgent("x", "alpha", NOW - 150), ...fields };
    const reply = { op: "agents", repos: [{ registryName: "alpha", displayName: "alpha" }], agents: [raw], coordinator: null, questions: [] };
    return decodeAgentsReply(new TextEncoder().encode(JSON.stringify(reply))).agents[0]!;
  }

  test("control and format characters, a very long id and summary, and a `constructor` state", () => {
    const hostile = fromWire({
      id: `evil\x1b[31m‮​${"x".repeat(5000)}`,
      nickname: "nick\nname\x07",
      state: "constructor",
      summary: `line one\nline two\x1b[2J\t${"y".repeat(5000)}`,
    });
    const tree = treeOf([], [link(PEER_A, "Laptop A", [hostile])]);
    const j = jumpCtx(tree);
    const d = j.open();
    const item = d.allItems.find((i) => i.startsWith("Laptop A/alpha/evil"))!;
    expect(item).toBeDefined();
    expect(/[\p{Cc}\p{Cf}]/u.test(item)).toBe(false);
    // The name is cut to 80 cells; the state is text in its own column.
    expect(visibleWidth(nameOf(item))).toBe(80);
    expect(nameOf(item).endsWith("…")).toBe(true);
    expect(item).toContain("  constructor  ");
    expect(item).toContain("line one line two");
    expect(visibleWidth(item)).toBeLessThanOrEqual(80 + 2 + 16 + 2 + 3 + 2 + 160);
    // Its search text is the wire's cleaned fields, uncut: one line, no control or format characters.
    const search = d.searchItems?.[d.allItems.indexOf(item)];
    expect(search).toBe(`Laptop A/alpha/${hostile.id}  ${hostile.nickname}  constructor  ${hostile.summary}`);
    expect(/[\p{Cc}\p{Cf}]/u.test(search!)).toBe(false);
    expect(search).toContain("x".repeat(5000));

    // Choosing it still lands on its own row.
    d.onSelect(d.allItems.indexOf(item));
    expect(j.notices).toEqual([]);
    expect(j.ctx.remoteSelection?.kind === "remote-agent" && j.ctx.remoteSelection.remote.id).toBe(hostile.id);
  });

  test("a state wider than the column is cut to 16 cells", () => {
    const tree = treeOf([], [link(PEER_A, "Laptop A", [fromWire({ id: "w", state: "s".repeat(40) })])]);
    const item = jumpCtx(tree).open().allItems.find((i) => i.startsWith("Laptop A/alpha/w  "))!;
    expect(item).toBe(`Laptop A/alpha/w  ${"s".repeat(15)}…   2m  `);
  });
});

describe("@ jump: choosing an agent selects exactly its row (SPEC §17.3, §20.5)", () => {
  const TARGETS = [
    { name: "alpha/worker-1", key: "studio/alpha/worker-1", where: "local" },
    { name: "Laptop A/alpha/worker-1", key: "Laptop A/alpha/worker-1", where: "remote", peerId: PEER_A, repo: "alpha" },
    { name: "Laptop A/beta/worker-1", key: "Laptop A/beta/worker-1", where: "remote", peerId: PEER_A, repo: "beta" },
    { name: "Laptop B/alpha/worker-1", key: "Laptop B/alpha/worker-1", where: "remote", peerId: PEER_B, repo: "alpha" },
  ] as const;
  const FROM = [
    { tab: "Agents", start: {}, flips: [] as string[] },
    { tab: "Teams", start: { sidebarMode: "teams", source: "teams", focus: "teams-tree" }, flips: ["sidebar:agents"] },
  ] as const;

  for (const from of FROM) {
    for (const target of TARGETS) {
      test(`${target.name} from the ${from.tab} tab`, () => {
        const { locals, links } = fixture();
        const tree = treeOf(Object.values(locals), links);
        const j = jumpCtx(tree, from.start);
        const d = j.open();
        const index = d.allItems.findIndex((item) => nameOf(item) === target.name);
        expect(index).toBeGreaterThan(0);
        d.onSelect(index);

        expect(j.dialog).toBeNull();
        expect(j.notices).toEqual([]);
        expect(j.calls).toEqual(["focus:agent-tree", "source:agents", ...from.flips, "sync", "mode:AGENT LOG", "render"]);
        const handle = selectedAgentHandle(j.ctx);
        expect(handle?.key).toBe(target.key);
        expect(handle?.where).toBe(target.where);
        const remote = j.ctx.remoteSelection;
        if (target.where === "local") {
          expect(remote).toBeNull();
          expect(tree.selectedAgent).toBe(locals.worker);
        } else {
          expect(tree.selectedAgent).toBeNull();
          expect(remote?.kind).toBe("remote-agent");
          if (remote?.kind !== "remote-agent") return;
          expect([remote.peerId, remote.remote.repoRegistryName, remote.remote.id]).toEqual([target.peerId, target.repo, "worker-1"]);
          // The one row the tree shows for that peer, repo and id.
          expect(rowsOf(tree, target.peerId, target.repo, "worker-1")).toEqual([remote]);
        }
      });
    }
  }

  test("a remote agent whose row a poll replaced selects the current row, found by peer id", () => {
    const { locals, peerAAgents, peerB, links } = fixture();
    const tree = treeOf(Object.values(locals), links);
    const j = jumpCtx(tree);
    const d = j.open();
    // The peer was also renamed: the row's key changed, its peer id did not.
    tree.setPeerLinks([link(PEER_A, "Laptop A2", peerAAgents.map((a) => ({ ...a, state: "waiting" }))), peerB]);
    d.onSelect(d.allItems.findIndex((item) => nameOf(item) === "Laptop A/beta/worker-1"));
    expect(j.notices).toEqual([]);
    const remote = j.ctx.remoteSelection;
    expect(remote?.kind === "remote-agent" && [remote.peerName, remote.remote.state]).toEqual(["Laptop A2", "waiting"]);
    expect(selectedAgentHandle(j.ctx)?.key).toBe("Laptop A2/beta/worker-1");
    expect(rowsOf(tree, PEER_A, "beta", "worker-1")).toEqual([remote!]);
  });

  test("a remote agent that is gone by the time it is chosen shows the not-found notice and changes nothing", () => {
    const { locals, peerAAgents, peerB, links } = fixture();
    const tree = treeOf(Object.values(locals), links);
    const j = jumpCtx(tree, { sidebarMode: "teams", source: "teams", focus: "teams-tree" });
    const d = j.open();
    tree.setPeerLinks([link(PEER_A, "Laptop A", peerAAgents.filter((a) => a.repoRegistryName !== "beta")), peerB]);
    d.onSelect(d.allItems.findIndex((item) => nameOf(item) === "Laptop A/beta/worker-1"));
    expect(j.notices).toEqual(["Agent Laptop A/beta/worker-1 not found in tree"]);
    expect(j.dialog).toBeNull();
    expect(j.calls).toEqual([]);
    expect(tree.selection).toBeNull();
    expect(j.ctx.sidebarMode).toBe("teams");
  });
});

describe("@ jump: choosing a row a view filter hides selects it, and the tree shows it (SPEC §17.3)", () => {
  const HIDDEN = [
    { name: "alpha/local-2", key: "studio/alpha/local-2", where: "local" },
    { name: "Laptop B/alpha/worker-1", key: "Laptop B/alpha/worker-1", where: "remote" },
  ] as const;

  for (const target of HIDDEN) {
    test(`${target.name}, stopped, under running-only`, () => {
      const { locals, links } = fixture();
      const tree = treeOf(Object.values(locals), links);
      tree.setRepoFilter("running-only");
      expect(visibleAgentNames(tree)).not.toContain(target.name);
      const j = jumpCtx(tree);
      const d = j.open();
      d.onSelect(d.allItems.findIndex((item) => nameOf(item) === target.name));

      expect(j.notices).toEqual([]);
      expect(j.calls).toEqual(["focus:agent-tree", "source:agents", "sync", "mode:AGENT LOG", "render"]);
      expect(selectedAgentHandle(j.ctx)?.key).toBe(target.key);
      expect(selectedAgentHandle(j.ctx)?.where).toBe(target.where);
      // The filter stays on; the selected-row carve-out shows the row.
      expect(tree.repoFilter).toBe("running-only");
      expect(visibleAgentNames(tree)).toContain(target.name);
    });
  }

  test("a non-favorite from the Favorites tab: selected, shown, and the tab stays", () => {
    const { locals, links } = fixture();
    const tree = treeOf(Object.values(locals), links);
    tree.addFavorite("studio/alpha/worker-1");
    const j = jumpCtx(tree, { sidebarMode: "favorites" });
    const d = j.open();
    d.onSelect(d.allItems.findIndex((item) => nameOf(item) === "beta/beta-1"));

    expect(j.notices).toEqual([]);
    expect(tree.selectedAgent).toBe(locals.beta);
    expect(j.ctx.sidebarMode).toBe("favorites");
    expect(tree.favoritesOnly).toBe(true);
    expect(visibleAgentNames(tree)).toEqual(["alpha/worker-1", "beta/beta-1"]);
  });

  test("an empty repo's header under non-empty", () => {
    const { locals } = fixture();
    const tree = treeOf([locals.worker], []);
    tree.setRepoFilter("non-empty");
    const j = jumpCtx(tree);
    const d = j.open();
    d.onSelect(d.allItems.indexOf("beta/  (repo)"));

    expect(j.notices).toEqual([]);
    expect(j.calls).toEqual(["focus:agent-tree", "source:agents", "sync", "mode:REPO", "render"]);
    expect(tree.selectedRepoPath).toBe("/repos/beta");
    expect(tree.visibleList.some((f) => f.kind === "repo-header" && f.repoPath === "/repos/beta")).toBe(true);
  });
});
