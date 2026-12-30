// Plan Phase 6 (docs/plans/local-remote-agent-sharing-plan.md, "Tests"): what
// every key and every palette command does on every row kind, written down
// here as the dashboard did it before the action table (c83451b6:
// src/tui/dashboard.ts, handleInput's dispatch chain, refuseOnRemoteRow and
// isRemoteAllowedKey). The expected outcomes below are that table, typed by
// hand. They are not read from ACTIONS, PALETTE_ORDER or the capability sets,
// so a wrong action-table entry or capability set fails here.
//
// Each case presses a real key (or picks a real palette command) on a real
// dashboard with the row selected through real navigation, after spying every
// agentActions function and the dashboard methods the table runs as no-ops.
// It then names the one handler that ran (with its arguments) or the notice
// that refused the key.
//
// 0. The palette lists every action, each label ending in its keys.
// 1. Row kind × every key, and × every palette command.
// 2. Default denial: an action with a capability no row lists, and a key that names no action.
// 3. The guard's contextual exceptions: QUESTIONS g / Enter / Esc, `c`, a peer
//    coordinator's resize and view keys, `;` / `l`.
// 4. A local and a remote agent with the same id: each reaches only its own
//    side of the type boundary (SPEC §20.5), with handlers left real.
import { test, expect, describe, beforeEach, afterEach, spyOn, mock, type Mock } from "bun:test";
import { join } from "path";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { matchesKey } from "@mariozechner/pi-tui";
import type { Agent, PendingQuestion } from "../agents";
import { makeAgent, makeFlatAgent, makeFlatRepoHeader, makeFlatSystemCoordinator, makeSpawnResult, waitFor } from "../test-utils";
import { DashboardComponent, usageFetchCtx } from "./dashboard";
import { spawnCtx as tmuxPollerSpawnCtx } from "../tmux-poller";
import * as tmuxPoller from "../tmux-poller";
import { gitStatusSpawnCtx } from "../git-status";
import { setUserHome, resetUserHome } from "../home";
import { setLayoutPath, cancelPendingSave } from "./layout";
import type { PeersDialogService } from "./peers-dialog";
import type { PeerServiceView } from "../peers/service";
import type { RemoteAgent, RemoteQuestion } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { peerEntryKey } from "./peer-repos";
import { PEERS_TAB } from "./dialog-handler";
import { assertDialog } from "./test-helpers";
import { RED, RESET } from "./colors";
import { ACTIONS, PALETTE_ORDER, type ActionId, type KeyAction } from "./action-table";
import * as actionTable from "./action-table";
import type { Capability } from "./row-access";
import { setStagedSenderForTests, resetStagedSenderForTests } from "./message-send";
import * as agentActions from "./agent-actions";
import * as ibCommands from "../ib-commands";
import * as agentPermissions from "../agent-permissions";
import * as ghostty from "../ghostty";
import * as terminalWindow from "../peers/terminal-window";

setLayoutPath(join(tmpdir(), `itsybitsy-layout-action-matrix-test-${process.pid}.json`));

const PEER_B = "0b".repeat(32);
const READ_ONLY_TEXT = "Read-only remote agent";

let home: string;
let origRows: number;
const dashboards: DashboardComponent[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ib-action-matrix-"));
  setUserHome(home);
  origRows = process.stdout.rows;
  Object.defineProperty(process.stdout, "rows", { value: 40, writable: true, configurable: true });
  // Selecting a row starts pollers; nothing here reaches a real tmux session or worktree.
  tmuxPollerSpawnCtx.set(() => makeSpawnResult(1));
  gitStatusSpawnCtx.set(() => makeSpawnResult(1));
  usageFetchCtx.set({
    readClaudeUsage: async () => ({ data: null, error: false }),
    fetchGeminiUsage: async () => ({ data: null, error: false }),
    readCodexLogUsage: async () => null,
    fetchCodexLiveUsage: async () => ({ reading: null, error: "inert test fetcher" }),
  });
});

afterEach(async () => {
  for (const d of dashboards.splice(0)) d.stopPolling();
  usageFetchCtx.reset();
  tmuxPollerSpawnCtx.reset();
  gitStatusSpawnCtx.reset();
  cancelPendingSave();
  Object.defineProperty(process.stdout, "rows", { value: origRows, writable: true, configurable: true });
  resetUserHome();
  await rm(home, { recursive: true, force: true });
});

// --- Fixtures ---

function makeDashboard(): DashboardComponent {
  const d = new DashboardComponent();
  d.setTerminalTitle = () => {};
  d.setMachineName("studio");
  dashboards.push(d);
  return d;
}

function remote(id: string, repo: string, overrides: Partial<RemoteAgent> = {}): RemoteAgent {
  return {
    id, nickname: null, repoName: repo, repoRegistryName: repo, repoPath: `/remote/${repo}`, state: "running", agentType: "worker",
    manager: null, createdEpoch: Math.floor(Date.now() / 1000), model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, ...overrides,
  };
}

const asked = (agent: string, repo: string): RemoteQuestion =>
  ({ id: `q-${agent}`, agent, repoRegistryName: repo, question: `${agent} asks?`, timestamp: "2026-11-24T10:00:00Z" });

/** Laptop B, connected, with its coordinator, one repo (`repo`) and `agents`. */
function laptopB(repo: string, agents: RemoteAgent[], questions: RemoteQuestion[] = []): PeerLinkState {
  const now = Date.now();
  return {
    id: PEER_B, name: "Laptop B", connected: true, connectedAt: now - 300_000, lastOkAt: now, lastError: null, coordinator: { state: "running" },
    repos: [{ registryName: repo, displayName: repo, remoteUrl: null, relPath: null }], agents, questions,
  };
}

/** A scripted peer service: the poller's state is fixed, and every peer request is a stub a test can spy on. */
class FakePeerService implements PeersDialogService {
  remoteStartDenial: string | null = null;
  publishAgentTypes: PeersDialogService["publishAgentTypes"] = async () => { throw new Error("Unexpected agent type publish"); };
  sendRemoteMessage: PeersDialogService["sendRemoteMessage"] = async (_id, header) => header.id;
  fetchPane: PeersDialogService["fetchPane"] = async () => ({ state: "running", text: "peer capture" });
  fetchAgentDiff: PeersDialogService["fetchAgentDiff"] = async () => { throw new Error("No changes to show — diff is empty"); };
  fetchAgentPrompt: PeersDialogService["fetchAgentPrompt"] = async (_peer, _repo, id) => `Prompt for ${id}`;
  fetchAgentDiffText: PeersDialogService["fetchAgentDiffText"] = async (_peer, _repo, id) => `diff of ${id}`;
  fetchAgentStatus: PeersDialogService["fetchAgentStatus"] = async (_peer, _repo, id) => `status of ${id}`;
  fetchAgentLog: PeersDialogService["fetchAgentLog"] = async (_peer, _repo, id, file, window) => ({
    size: 1,
    window: window && { lines: [`${file} of ${id}`], fileSize: 1, atTop: true, isPlaceholder: false, fileState: null },
  });
  fetchAgentDenials: PeersDialogService["fetchAgentDenials"] = async () => ({ total: 0, alerts: 0, denials: [] });
  fetchAgentProbe: PeersDialogService["fetchAgentProbe"] = async () => ({
    lights: { cli: true, watchdog: true, tmux: true }, git: { cleanliness: "clean", head: "abc1234", commits: 0 }, paths: { allowRead: [], allowWrite: [], deny: [] },
  });
  runRemoteLifecycle: PeersDialogService["runRemoteLifecycle"] = async () => { throw new Error("Unexpected lifecycle request"); };
  fetchReassignCandidates: PeersDialogService["fetchReassignCandidates"] = async () => { throw new Error("Unexpected reassign candidates request"); };
  acknowledgeRemoteQuestion: PeersDialogService["acknowledgeRemoteQuestion"] = async () => {};
  remotePermissions: PeersDialogService["remotePermissions"] = async () => { throw new Error("Unexpected permissions request"); };
  sendRemoteEsc: PeersDialogService["sendRemoteEsc"] = async () => { throw new Error("Unexpected Esc request"); };
  takeRemoteSnapshot: PeersDialogService["takeRemoteSnapshot"] = async () => { throw new Error("Unexpected snapshot request"); };
  saveRemoteSnapshotNote: PeersDialogService["saveRemoteSnapshotNote"] = async () => { throw new Error("Unexpected snapshot note request"); };
  startRemoteAgent: PeersDialogService["startRemoteAgent"] = async () => { throw new Error("Unexpected remote start"); };
  state: PeerServiceView;
  constructor(links: PeerLinkState[]) {
    this.state = {
      status: { kind: "listening" }, selfId: "5e".repeat(32), identityError: null, peersError: null, session: null,
      peers: links.map((link) => ({ id: link.id, name: link.name, pairedAt: "x" })), links,
    };
  }
  view(): PeerServiceView { return this.state; }
  openDialog(): void {}
  closeDialog(): void {}
  pairWith(): string | null { return null; }
  submitCode(): void {}
  submitName(): void {}
  cancel(): void {}
  dismiss(): void {}
  reconnectPeer(): string | null { return null; }
  removePeer(): Promise<string | null> { return Promise.resolve(null); }
  onChange(): () => void { return () => {}; }
}

const ROW_KINDS = [
  "local-agent", "local-header", "system-coordinator", "team-anchor", "team-member",
  "remote-agent", "remote-repo-coordinator", "remote-header", "peer-coordinator", "no-selection",
] as const;
type RowKind = (typeof ROW_KINDS)[number];

/** The remote rows by the one-letter flag the tables below use: the old guard's row kinds. */
const REMOTE_FLAG: Partial<Record<RowKind, string>> = {
  "remote-agent": "A", "remote-repo-coordinator": "C", "remote-header": "H", "peer-coordinator": "P",
};
const isRemote = (row: RowKind) => REMOTE_FLAG[row] !== undefined;

/** The Teams tab's member row: its agent is what `x` and `t` hand to the team pickers. */
const TEAM_AGENT = makeAgent({ id: "agent-tm", repoPath: "/repos/local", repoName: "local" });

interface AgentsFixture {
  dashboard: DashboardComponent;
  service: FakePeerService;
  local: Agent;
}

/**
 * The Agents tab: the system coordinator, Laptop B's coordinator under it, a
 * local repo `local` with `agent-1`, and Laptop B's repo `itsybitsy` (a
 * remote-only header) with `worker-abc` and any `extra` agents.
 */
function agentsFixture(options: { extra?: RemoteAgent[]; peerQuestions?: RemoteQuestion[]; localQuestions?: PendingQuestion[]; orphans?: string[] } = {}): AgentsFixture {
  const dashboard = makeDashboard();
  const local = makeAgent({ id: "agent-1", repoPath: "/repos/local", repoName: "local" });
  local.state = "running";
  dashboard.setRepos([{ name: "local", path: "/repos/local" }]);
  dashboard.onUpdate([local], [
    makeFlatSystemCoordinator(), makeFlatRepoHeader("local", "/repos/local", true), makeFlatAgent(local, { connector: "└── " }),
  ], options.localQuestions ?? [], options.orphans ?? []);
  const service = new FakePeerService([laptopB("itsybitsy", [remote("worker-abc", "itsybitsy"), ...options.extra ?? []], options.peerQuestions)]);
  dashboard.setPeerService(service);
  return { dashboard, service, local };
}

/** Press j (real navigation, through the guard) until `selected` holds. */
function selectWhere(d: DashboardComponent, what: string, selected: () => boolean): void {
  for (let i = 0; i < 20 && !selected(); i++) d.handleInput("j");
  if (!selected()) throw new Error(`could not select ${what}`);
}

const remoteKind = (d: DashboardComponent) => d.remoteSelection?.kind ?? null;

/** The row kinds of the Agents tab. */
type AgentsRow = Exclude<RowKind, "team-anchor" | "team-member">;

/** Select `row` in an agents fixture. */
function selectRow(f: AgentsFixture, row: AgentsRow): void {
  const d = f.dashboard;
  switch (row) {
    case "local-agent": return selectWhere(d, row, () => d.agentTree.selectedAgent === f.local);
    case "local-header": return selectWhere(d, row, () => d.agentTree.selectedRepoHeader === "local");
    case "system-coordinator": return selectWhere(d, row, () => d.agentTree.isSystemCoordinatorSelected);
    case "remote-agent": return selectWhere(d, row, () => d.remoteSelection?.kind === "remote-agent" && d.remoteSelection.remote.id === "worker-abc");
    case "remote-repo-coordinator": {
      selectRow(f, "remote-agent");
      // The tree hides a peer's repo coordinator (peer-repos.ts, as locally),
      // so this marks the selected row's record as one, the way the handle and
      // the old guard read it (`remote.agentType`).
      const selected = d.remoteSelection;
      if (selected?.kind !== "remote-agent") throw new Error("expected a remote agent");
      selected.remote.agentType = "repo-coordinator";
      return;
    }
    case "remote-header": return selectWhere(d, row, () => remoteKind(d) === "remote-repo-header");
    case "peer-coordinator": return selectWhere(d, row, () => remoteKind(d) === "remote-coordinator");
    case "no-selection":
      d.agentTree.deselect();
      d.syncSelectedAgent();
      return;
  }
}

/** The Teams tab with team `east` and its one member, TEAM_AGENT; `row` is selected in the Teams tree. */
function teamsFixture(row: "team-anchor" | "team-member"): DashboardComponent {
  const d = makeDashboard();
  // Both lists set directly: onUpdate would start an async Teams rebuild that lands mid-test.
  d.agentTree.setFlatList([makeFlatAgent(TEAM_AGENT)]);
  d.teamsTree.setFlatList([
    { kind: "team-header", teamName: "east", memberCount: 1, createdEpoch: 1700000000, createdBy: "user" },
    { kind: "team-member", teamName: "east", agent: TEAM_AGENT, connector: "  " },
  ]);
  d.handleInput("2");
  d.handleInput("j");
  if (row === "team-member") d.handleInput("j");
  expect(d.activeSelectionSource).toBe("teams");
  expect(d.teamsTree.selection?.kind).toBe(row === "team-anchor" ? "team" : "agent");
  return d;
}

/** A dashboard with `row` selected, focus on its tree. */
function rowFixture(row: RowKind): DashboardComponent {
  if (row === "team-anchor" || row === "team-member") return teamsFixture(row);
  const f = agentsFixture();
  selectRow(f, row);
  expect(f.dashboard.focus).toBe("agent-tree");
  return f.dashboard;
}

/** The selection, as a string to compare before and after a key. */
function selectionOf(d: DashboardComponent): string {
  if (d.activeSelectionSource === "teams") {
    const s = d.teamsTree.selection;
    return !s ? "teams:none" : s.kind === "team" ? `teams:team:${s.teamName}` : s.kind === "agent" ? `teams:agent:${s.agent.id}` : `teams:${s.kind}`;
  }
  const s = d.agentTree.selection;
  if (!s) return "agents:none";
  if (s.kind === "remote") return `agents:${s.entry.kind}:${peerEntryKey(s.entry)}`;
  if (s.kind === "agent") return `agents:agent:${s.agent.id}`;
  if (s.kind === "repo-header") return `agents:repo-header:${s.repoName}`;
  return `agents:${s.kind}`;
}

// --- The expected outcomes (the dashboard before Phase 6) ---

type Outcome =
  | { readonly kind: "ran"; readonly handler: string; readonly args: readonly unknown[]; readonly refreshed: boolean }
  | { readonly kind: "refused"; readonly notice: string; readonly noticeKind: "info" | "error" }
  | { readonly kind: "nothing" };

/** `handler` ran with `args` (after the ctx, for an agentActions handler). A `d.` handler is a dashboard method. */
const ran = (handler: string, ...args: unknown[]): Outcome => ({ kind: "ran", handler, args, refreshed: false });
/** handleRemoveRepoSafe, through executeAndRefresh (its error becomes a notice, then the watcher refreshes). */
const REMOVE_REPO: Outcome = { kind: "ran", handler: "handleRemoveRepoSafe", args: [], refreshed: true };
const NOTHING: Outcome = { kind: "nothing" };
/** A palette command picked where it cannot run: its notice says what it needs. */
const says = (notice: string): Outcome => ({ kind: "refused", notice, noticeKind: "info" });
const READ_ONLY: Outcome = { kind: "refused", notice: READ_ONLY_TEXT, noticeKind: "error" };
const RESIZE_FROM_LOCAL: Outcome = { kind: "refused", notice: "resize from a local row", noticeKind: "info" };
const VIEW_FIXED: Outcome = { kind: "refused", notice: "view mode is fixed for remote coordinators", noticeKind: "info" };

interface Case {
  /** What it does on a local agent in the Agents tab. */
  readonly local: Outcome;
  /** The rows on which it does something else. */
  readonly on?: Partial<Record<RowKind, Outcome>>;
  /**
   * The remote rows that take it, by REMOTE_FLAG (A remote agent, C remote
   * repo coordinator, H remote-only header, P peer coordinator); on them it
   * does what it does locally. Every other remote row refuses it read-only.
   */
  readonly remote: string;
}

interface KeyCase extends Case {
  readonly key: string;
  readonly data: string;
}

function expected(c: Case, row: RowKind): Outcome {
  const override = c.on?.[row];
  if (override) return override;
  const flag = REMOTE_FLAG[row];
  return flag !== undefined && !c.remote.includes(flag) ? READ_ONLY : c.local;
}

const ALL = "ACHP";
const k = (key: string, c: Case, data = key): KeyCase => ({ key, data, ...c });

/**
 * Every key of every action, and some that name none. The old guard
 * (refuseOnRemoteRow): a peer coordinator refuses `[ ] { }` with "resize from
 * a local row" and `p n ← → d e g` with "view mode is fixed for remote
 * coordinators"; `s` passes on a remote agent and a peer coordinator; the
 * isRemoteAllowedKey allowlist passes everywhere remote, `.` on every remote
 * row, `q` and `C` on a remote agent, `o m x R P b` on a remote agent that is
 * not a repo coordinator; `;` and `l` pass on every remote row but a
 * remote-only header, which alone takes `c`. Everything else is read-only.
 */
const KEYS: readonly KeyCase[] = [
  // Navigation
  k("j", { local: ran("d.navigateRow", 1), remote: ALL }),
  k("↓", { local: ran("d.navigateRow", 1), remote: ALL }, "\x1b[B"),
  k("k", { local: ran("d.navigateRow", -1), remote: ALL }),
  k("↑", { local: ran("d.navigateRow", -1), remote: ALL }, "\x1b[A"),
  k("J", { local: ran("d.navigateRepo", 1), remote: ALL }),
  k("K", { local: ran("d.navigateRepo", -1), remote: ALL }),
  k("Tab", { local: ran("d.cycleFocus", 1), remote: ALL }, "\t"),
  k("Shift+Tab", { local: ran("d.cycleFocus", -1), remote: ALL }, "\x1b[Z"),
  k("1", { local: ran("d.switchSidebarTab", "agents"), remote: ALL }),
  k("2", { local: ran("d.switchSidebarTab", "teams"), remote: ALL }),
  k("3", { local: ran("d.switchSidebarTab", "favorites"), remote: ALL }),
  k("@", { local: ran("handleFuzzyAgent"), remote: ALL }),
  k("/", { local: ran("d.handleCommandPalette"), remote: ALL }),
  // No transfer is arriving here, so it names no action (dashboard.test.ts has one arrive).
  k("Ctrl+T", { local: NOTHING, remote: "" }, "\x14"),
  // Panes: a peer coordinator's view is fixed, and it resizes nothing.
  k("p", { local: ran("d.cyclePane", 1), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }),
  k("←", { local: ran("d.cyclePane", 1), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }, "\x1b[D"),
  k("n", { local: ran("d.cyclePane", -1), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }),
  k("→", { local: ran("d.cyclePane", -1), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }, "\x1b[C"),
  k("[", { local: ran("d.resizeWidth", -1), remote: "ACH", on: { "peer-coordinator": RESIZE_FROM_LOCAL } }),
  k("]", { local: ran("d.resizeWidth", 1), remote: "ACH", on: { "peer-coordinator": RESIZE_FROM_LOCAL } }),
  k("{", { local: ran("d.resizeHeight", -1), remote: "ACH", on: { "peer-coordinator": RESIZE_FROM_LOCAL } }),
  k("}", { local: ran("d.resizeHeight", 1), remote: "ACH", on: { "peer-coordinator": RESIZE_FROM_LOCAL } }),
  k("d", { local: ran("d.jumpToMode", "DIFF", true), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }),
  // Outside QUESTIONS (its g, Enter and Esc are in the exceptions below).
  k("g", { local: ran("d.jumpToMode", "STATUS", true), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }),
  k("e", { local: ran("d.jumpToMode", "ERRORS", false), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } }),
  k("q", { local: ran("d.jumpToMode", "QUESTIONS", false), remote: "AC" }),
  // Enter and Esc act only on the QUESTIONS and ERRORS lists (the exceptions below).
  k("Enter", { local: NOTHING, remote: "" }, "\r"),
  k("Esc", { local: NOTHING, remote: "" }, "\x1b"),
  // Scroll
  k(";", { local: ran("d.scrollOutput", true), remote: "ACP" }),
  k("l", { local: ran("d.scrollOutput", false), remote: "ACP" }),
  k(":", { local: ran("d.jumpScrollToEdge", true), remote: "ACP" }),
  k("L", { local: ran("d.jumpScrollToEdge", false), remote: "ACP" }),
  k("\x1b[59;2u", { local: ran("d.jumpScrollToEdge", true), remote: "ACP" }),
  k("\x1b[108;2u", { local: ran("d.jumpScrollToEdge", false), remote: "ACP" }),
  // Actions
  k("s", { local: ran("handleSend"), remote: "ACP" }),
  k("E", { local: ran("handleCrossRepoSend"), remote: ALL }),
  k("T", { local: ran("handleCreateTeam"), remote: ALL }),
  k("t", {
    local: ran("handleAddAgentToTeam", undefined), remote: "",
    on: { "team-anchor": ran("handleManageRoster", "east"), "team-member": ran("handleAddAgentToTeam", TEAM_AGENT) },
  }),
  k("b", { local: ran("handleAddPermission"), remote: "A" }),
  k("m", { local: ran("handleMerge"), remote: "A" }),
  k("x", {
    local: ran("handleRetire"), remote: "A",
    on: {
      "local-header": REMOVE_REPO, "system-coordinator": ran("handleKillSystemCoordinator"),
      "team-anchor": ran("handleManageTeam", "east"), "team-member": ran("handleManageTeamMember", "east", TEAM_AGENT),
    },
  }),
  // A remote agent takes `!`, `r` and `N` since plan Phase 10, through its machine.
  k("!", { local: ran("handleNuke"), remote: "A" }),
  k("R", { local: ran("handleResume"), remote: "A" }),
  k("P", { local: ran("handlePause"), remote: "A" }),
  k("M", { local: ran("handleMove"), remote: "A" }),
  k("r", { local: ran("handleReassign"), remote: "A", on: { "local-header": ran("handleRenameRepo") } }),
  k("N", { local: ran("handleRename"), remote: "A" }),
  // Favorite an agent; pin a header. Elsewhere `.` says "Select an agent or repo header" (toggleFavorite).
  k(".", { local: ran("d.toggleFavorite"), remote: ALL, on: { "local-header": ran("d.togglePin"), "remote-header": ran("d.togglePin") } }),
  k("a", { local: ran("handleNewAgent"), remote: ALL }),
  // Repo
  k("A", { local: ran("handleAddRepo"), remote: ALL }),
  k("D", { local: REMOVE_REPO, remote: "" }),
  // Clear errors only in ERRORS (the exceptions below); Clone here on a remote-only header.
  // A remote agent has ERRORS' keys since plan Phase 8: they act on this dashboard's list.
  k("c", { local: NOTHING, remote: "AC", on: { "remote-header": ran("handleCloneHere") } }),
  k("f", { local: ran("handleResolveHealth"), remote: "" }),
  k("V", { local: ran("d.cycleRepoFilter"), remote: ALL }),
  k("H", { local: ran("d.recheckHealth"), remote: ALL }),
  // Open
  k("w", { local: ran("handleOpenWorktree"), remote: "" }),
  k("o", { local: ran("handleOpenDiffTool"), remote: "A" }),
  k("O", { local: ran("handleOpenDiffToolVsManager"), remote: "A" }),
  k("G", { local: ran("handleOpenGhostty"), remote: "" }),
  k("C", { local: ran("handleOpenGhosttyTmux"), remote: "AC" }),
  // Plan Phase 10: a remote agent's machine saves the snapshot.
  k("S", { local: ran("handleSnapshot"), remote: "A" }),
  // App
  k("?", { local: ran("handleHelp"), remote: ALL }),
  k("h", { local: ran("handleSetup"), remote: ALL }),
  k("I", { local: ran("handleSetup", PEERS_TAB), remote: ALL }),
  // The TUI's input listener quits on Ctrl-C before the dashboard sees it; the palette's quit runs the same.
  k("Ctrl+C", { local: ran("d.quit"), remote: ALL }, "\x03"),
  // Keys that name no action: text for an editor on a local row, read-only on a remote one.
  k("z", { local: NOTHING, remote: "" }),
  k("Z", { local: NOTHING, remote: "" }),
  k("space", { local: NOTHING, remote: "" }, " "),
  k("a pasted string", { local: NOTHING, remote: "" }, "\x1b[200~pasted text\x1b[201~"),
];

interface PaletteCase extends Case {
  readonly label: string;
}

/** A palette mode jump. Its guard key was `p`, so it passes wherever `p` did. */
const modeJump = (label: string, mode: string, force = false): PaletteCase =>
  ({ label, local: ran("d.jumpToMode", mode, force), remote: "ACH", on: { "peer-coordinator": VIEW_FIXED } });

/** `outcome` on each of `rows`. */
const onRows = (rows: readonly RowKind[], outcome: Outcome): Partial<Record<RowKind, Outcome>> => Object.fromEntries(rows.map((row) => [row, outcome]));
/** The local rows with no agent. */
const NO_AGENT: readonly RowKind[] = ["local-header", "system-coordinator", "team-anchor", "no-selection"];

/** A palette command on the selected agent: its key does nothing on a local row without one, and the palette says why. */
const agentCommand = (label: string, handler: string): PaletteCase =>
  ({ label, local: ran(handler), remote: "A", on: onRows(NO_AGENT, says("Select an agent first")) });

/** `p` / `n`'s palette command: a peer coordinator's view is fixed, and a team's has no panes. */
const cycleCommand = (label: string, delta: 1 | -1): PaletteCase => ({
  label, local: ran("d.cyclePane", delta), remote: "ACH",
  on: { "peer-coordinator": VIEW_FIXED, "team-anchor": says("A team's view has no panes to cycle") },
});

/** A resize key's palette command: a peer coordinator resizes nothing. */
const resizeCommand = (label: string, local: Outcome): PaletteCase =>
  ({ label, local, remote: "ACH", on: { "peer-coordinator": RESIZE_FROM_LOCAL } });

/**
 * The palette, in its order. A command runs its action directly (no key
 * resolution: retire is never remove repo) after the guard of its key: `p` for
 * a mode jump, `q` for QUESTIONS, its own key otherwise. One that needs
 * another row, focus or list on screen says so.
 */
const PALETTE: readonly PaletteCase[] = [
  modeJump("AGENT LOG — show agent log", "AGENT LOG"),
  modeJump("WATCHDOG LOG — show watchdog log", "WATCHDOG LOG"),
  modeJump("PROXY LOG — show sandbox proxy log", "PROXY LOG"),
  modeJump("INITIAL PROMPT — show initial prompt", "INITIAL PROMPT"),
  modeJump("DENIALS — show tool denials", "DENIALS"),
  modeJump("TREE — show full agent tree", "TREE"),
  modeJump("ERRORS — show errors — e", "ERRORS"),
  modeJump("DIFF — run ib diff — d", "DIFF", true),
  modeJump("STATUS — run ib status — g", "STATUS", true),
  { label: "QUESTIONS — show pending questions — q", local: ran("d.jumpToMode", "QUESTIONS", false), remote: "AC" },
  // The commands of the QUESTIONS and ERRORS lists, neither on screen here (the exceptions below).
  { label: "go to the question's agent (in QUESTIONS) — g", local: says("No question on screen: select an agent or repo, then q"), remote: "AC" },
  { label: "answer question (in QUESTIONS) — Enter", local: says("No question on screen: select an agent or repo, then q"), remote: "AC" },
  { label: "acknowledge question (in QUESTIONS) — Esc", local: says("No question on screen: select an agent or repo, then q"), remote: "AC" },
  { label: "clear errors (in ERRORS) — c", local: says("No error to clear on screen: select an agent or repo, then e"), remote: "AC" },
  { label: "kill orphaned tmux session (in ERRORS) — Enter", local: says("No orphaned tmux session on screen: select an agent or repo, then e"), remote: "AC" },
  { label: "select denial to approve / widen it (in DENIALS) — Space", local: says("Focus the DENIALS pane first (Tab)"), remote: "A" },
  { label: "approve selected denials and refresh sandbox (in DENIALS) — Enter", local: says("Focus the DENIALS pane first (Tab)"), remote: "A" },
  { label: "go to last denial (in DENIALS) — J", local: says("Focus the DENIALS pane first (Tab)"), remote: ALL },
  { label: "go to first denial (in DENIALS) — K", local: says("Focus the DENIALS pane first (Tab)"), remote: ALL },
  {
    label: "send message — s", local: ran("handleSend"), remote: "ACP",
    // The local header here has no coordinator to send to.
    on: onRows(["local-header", "no-selection"], says("Select an agent, team or coordinator first")),
  },
  { label: "cross-repo send — E", local: ran("handleCrossRepoSend"), remote: ALL },
  agentCommand("merge agent — m", "handleMerge"),
  agentCommand("retire agent — x", "handleRetire"),
  {
    label: "force kill agent (all if none selected) — !", local: ran("handleNuke"), remote: "A",
    on: { "system-coordinator": says("Kill the system coordinator with x") },
  },
  {
    label: "resume agent / restart coordinator — R", local: ran("handleResume"), remote: "A",
    on: onRows(["team-anchor", "no-selection"], says("Select an agent, coordinator or repo header first")),
  },
  agentCommand("pause agent — P", "handlePause"),
  { label: "move agent to another machine — M", local: ran("handleMove"), remote: "A" },
  agentCommand("reassign manager — r", "handleReassign"),
  agentCommand("nickname agent — N", "handleRename"),
  {
    label: "add permission / toggle sub-agent spawning — b", local: ran("handleAddPermission"), remote: "A",
    on: onRows(["system-coordinator", "team-anchor", "no-selection"], says("Select an agent or repo header first")),
  },
  { label: "favorite/unfavorite agent — .", local: ran("d.toggleFavorite"), remote: ALL },
  { label: "new agent — a", local: ran("handleNewAgent"), remote: ALL },
  { label: "clone repo here (peer-only repo) — c", local: ran("handleCloneHere"), remote: "H" },
  { label: "create team — T", local: ran("handleCreateTeam"), remote: ALL },
  {
    label: "add agent to team / remove from team — t", local: ran("handleAddAgentToTeam", undefined), remote: "",
    on: { ...onRows(NO_AGENT, says("Select an agent first")), "team-member": ran("handleAddAgentToTeam", TEAM_AGENT) },
  },
  {
    label: "edit team roster (on a team) — t", local: says("Select a team in the Teams tab first"), remote: "",
    on: { "team-anchor": ran("handleManageRoster", "east") },
  },
  {
    label: "disband team / remove a member (on a team) — x", local: says("Select a team in the Teams tab first"), remote: "",
    on: { "team-anchor": ran("handleManageTeam", "east") },
  },
  {
    label: "remove from team / retire (on a team member) — x", local: says("Select a team member in the Teams tab first"), remote: "",
    on: { "team-member": ran("handleManageTeamMember", "east", TEAM_AGENT) },
  },
  {
    label: "kill system coordinator (on its row) — x", local: says("Select the system coordinator first"), remote: "",
    on: { "system-coordinator": ran("handleKillSystemCoordinator") },
  },
  { label: "open worktree — w", local: ran("handleOpenWorktree"), remote: "" },
  { label: "open diff in tool — o", local: ran("handleOpenDiffTool"), remote: "A" },
  { label: "open diff vs manager in tool — O", local: ran("handleOpenDiffToolVsManager"), remote: "A" },
  { label: "open in Ghostty (repo/worktree) — G", local: ran("handleOpenGhostty"), remote: "" },
  { label: "open in Ghostty (Claude tmux) — C", local: ran("handleOpenGhosttyTmux"), remote: "AC" },
  { label: "debug snapshot — S", local: ran("handleSnapshot"), remote: "A" },
  { label: "fuzzy jump to agent/repo/coordinator — @", local: ran("handleFuzzyAgent"), remote: ALL },
  { label: "add repo — A", local: ran("handleAddRepo"), remote: ALL },
  { label: "remove repo (on header) — x / D", local: REMOVE_REPO, remote: "" },
  { label: "rename repo (on header) — r", local: says("Select a repo header first"), remote: "", on: { "local-header": ran("handleRenameRepo") } },
  {
    label: "pin/unpin repo (on header) — .", local: says("Select a repo header first"), remote: ALL,
    on: { "local-header": ran("d.togglePin"), "remote-header": ran("d.togglePin") },
  },
  { label: "cycle filter: all / non-empty / running-only — V", local: ran("d.cycleRepoFilter"), remote: ALL },
  { label: "fix resolvable health warnings — f", local: ran("handleResolveHealth"), remote: "" },
  { label: "re-check repo health — H", local: ran("d.recheckHealth"), remote: ALL },
  { label: "help — ?", local: ran("handleHelp"), remote: ALL },
  { label: "setup (Hooks, Config, Peers, Scheduled) — h", local: ran("handleSetup"), remote: ALL },
  { label: "setup: Peers tab — I", local: ran("handleSetup", PEERS_TAB), remote: ALL },
  { label: "scroll up — ;", local: ran("d.scrollOutput", true), remote: "ACP" },
  { label: "scroll down — l", local: ran("d.scrollOutput", false), remote: "ACP" },
  { label: "scroll all the way with ; — :", local: ran("d.jumpScrollToEdge", true), remote: "ACP" },
  { label: "scroll all the way with l — L", local: ran("d.jumpScrollToEdge", false), remote: "ACP" },
  { label: "select next row — j / ↓", local: ran("d.navigateRow", 1), remote: ALL },
  { label: "select previous row — k / ↑", local: ran("d.navigateRow", -1), remote: ALL },
  { label: "select next repo/team — J", local: ran("d.navigateRepo", 1), remote: ALL },
  { label: "select previous repo/team — K", local: ran("d.navigateRepo", -1), remote: ALL },
  { label: "focus next panel — Tab", local: ran("d.cycleFocus", 1), remote: ALL },
  { label: "focus previous panel — Shift+Tab", local: ran("d.cycleFocus", -1), remote: ALL },
  { label: "sidebar: Agents tab — 1", local: ran("d.switchSidebarTab", "agents"), remote: ALL },
  { label: "sidebar: Teams tab — 2", local: ran("d.switchSidebarTab", "teams"), remote: ALL },
  { label: "sidebar: Favorites tab — 3", local: ran("d.switchSidebarTab", "favorites"), remote: ALL },
  cycleCommand("cycle pane forward — p / ←", 1),
  cycleCommand("cycle pane backward — n / →", -1),
  resizeCommand("make sidebar or focused pane narrower — [", ran("d.resizeWidth", -1)),
  resizeCommand("make sidebar or focused pane wider — ]", ran("d.resizeWidth", 1)),
  // The focus here is on a sidebar tree (another focus: the exceptions below).
  resizeCommand("make sidebar panel or repo coordinator shorter — {", ran("d.resizeHeight", -1)),
  resizeCommand("make sidebar panel or repo coordinator taller — }", ran("d.resizeHeight", 1)),
  { label: "select incoming transfer — Ctrl-T", local: says("No incoming transfer"), remote: ALL },
  { label: "quit — Ctrl-C", local: ran("d.quit"), remote: ALL },
];

// --- Spies and observations ---

/** The dashboard methods the action table runs. */
const DASHBOARD_METHODS = [
  "navigateRow", "navigateRepo", "cycleFocus", "switchSidebarTab", "handleCommandPalette", "cyclePane", "resizeWidth",
  "resizeHeight", "jumpToMode", "scrollOutput", "jumpScrollToEdge", "toggleFavorite", "togglePin", "clearErrors", "cycleRepoFilter", "recheckHealth",
  "selectNextReceipt", "quit",
] as const;

/** What one key or command did: the handlers that ran, the notices, and the state it must leave alone. */
interface Observed {
  handlers: { name: string; args: unknown[] }[];
  notices: unknown[][];
  refreshed: boolean;
  dialog: string | null;
  selection: string;
}

/** A call's arguments as the tables write them: a jump's refresh flag defaults to false; trailing undefineds go. */
function normalizeArgs(name: string, args: readonly unknown[]): unknown[] {
  const out = [...args];
  if (name === "d.jumpToMode") out[1] = out[1] ?? false;
  while (out.length > 0 && out[out.length - 1] === undefined) out.pop();
  return out;
}

function toObserved(outcome: Outcome, selection: string): Observed {
  switch (outcome.kind) {
    case "ran":
      return { handlers: [{ name: outcome.handler, args: normalizeArgs(outcome.handler, outcome.args) }], notices: [], refreshed: outcome.refreshed, dialog: null, selection };
    case "refused":
      return { handlers: [], notices: [[outcome.notice, outcome.noticeKind]], refreshed: false, dialog: null, selection };
    case "nothing":
      return { handlers: [], notices: [], refreshed: false, dialog: null, selection };
  }
}

type AnySpy = Mock<(...args: any[]) => any>;

/**
 * Spy every agentActions function and the table's dashboard methods as no-ops
 * (but `except`), and setNotice and executeAndRefresh as pass-throughs.
 */
function spyHandlers(d: DashboardComponent, except: readonly string[] = []) {
  const handlers = new Map<string, AnySpy>();
  const actions = agentActions as unknown as Record<string, unknown>;
  for (const name of Object.keys(actions)) {
    if (typeof actions[name] !== "function") continue;
    handlers.set(name, spyOn(actions as Record<string, (...args: any[]) => any>, name).mockImplementation(() => undefined));
  }
  const methods = d as unknown as Record<string, (...args: any[]) => any>;
  for (const method of DASHBOARD_METHODS) {
    if (!except.includes(`d.${method}`)) handlers.set(`d.${method}`, spyOn(methods, method).mockImplementation(() => undefined));
  }
  const notices = spyOn(d, "setNotice");
  const refresh = spyOn(d, "executeAndRefresh");
  const all = [...handlers.values(), notices, refresh];
  return {
    handlers,
    clear() { for (const spy of all) spy.mockClear(); },
    observe(): Observed {
      const ran = [...handlers].flatMap(([name, spy]) => spy.mock.calls.map((call) => {
        const action = !name.startsWith("d.");
        return { name: action && call[0] !== d ? `${name} (on another ctx)` : name, args: normalizeArgs(name, action ? call.slice(1) : call) };
      }));
      return { handlers: ran, notices: notices.mock.calls, refreshed: refresh.mock.calls.length > 0, dialog: d.dialog?.type ?? null, selection: selectionOf(d) };
    },
    restore() { for (const spy of all) spy.mockRestore(); },
  };
}

/** The cases whose observation differs from the expectation, by name, with both: empty when all match. */
function mismatches(actual: Record<string, Observed>, wanted: Record<string, Observed>) {
  return Object.keys(wanted).filter((name) => !Bun.deepEquals(actual[name], wanted[name]))
    .map((name) => ({ case: name, actual: actual[name], wanted: wanted[name] }));
}

/** Every handler a table names must be spied, or a case could pass with nothing observed. */
function expectSpied(spies: ReturnType<typeof spyHandlers>, cases: readonly Case[]) {
  const named = new Set(cases.flatMap((c) => [c.local, ...Object.values(c.on ?? {})]).flatMap((o) => o.kind === "ran" ? [o.handler] : []));
  expect([...named].filter((name) => !spies.handlers.has(name))).toEqual([]);
}

/** A key as the palette labels write it. */
const KEY_NAMES: Record<string, string> = {
  " ": "Space", "\t": "Tab", tab: "Tab", "\x1b[Z": "Shift+Tab", "shift+tab": "Shift+Tab", up: "↑", down: "↓", left: "←", right: "→",
  enter: "Enter", escape: "Esc", "ctrl+c": "Ctrl-C", "ctrl+t": "Ctrl-T",
};

/** The action's keys as a palette label ends in them: ` — p / ←`, or nothing for a palette-only action. */
function keySuffix(actions: readonly KeyAction[]): string {
  const names = actions.flatMap((action) => action.keys.map((matcher) => {
    if (typeof matcher === "string") return KEY_NAMES[matcher] ?? matcher;
    const name = KEY_NAMES[matcher.named];
    if (!name) throw new Error(`KEY_NAMES has no name for ${matcher.named}`);
    return name;
  }));
  return names.length > 0 ? ` — ${[...new Set(names)].join(" / ")}` : "";
}

describe("the / palette lists every key command", () => {
  // The actions with no command of their own, and why.
  const NOT_LISTED: Partial<Record<ActionId, string>> = {
    palette: "/ opened the list",
    "remove-repo-x": "remove-repo's other key, in its label",
  };
  const all = ACTIONS as readonly KeyAction[];

  test("every action is in the palette once, but for the ones named above", () => {
    expect(all.filter((action) => !PALETTE_ORDER.includes(action.id as ActionId)).map((action) => action.id).sort())
      .toEqual(Object.keys(NOT_LISTED).sort());
    expect(new Set(PALETTE_ORDER).size).toBe(PALETTE_ORDER.length);
  });

  test("every label ends in exactly its action's keys, and no two labels are the same", () => {
    const labels = actionTable.paletteActions();
    const wrong = labels.flatMap(({ label, action }) => {
      const twin = action.id === "remove-repo" ? [actionTable.actionById("remove-repo-x")] : [];
      const suffix = keySuffix([...twin, action]);
      // A palette-only command names no key: what follows its ` — ` is a phrase.
      const right = suffix ? label?.endsWith(suffix) : !/ — \S+$/.test(label);
      return right ? [] : [{ id: action.id, label, suffix }];
    });
    expect(wrong).toEqual([]);
    expect(new Set(labels.map(({ label }) => label)).size).toBe(labels.length);
  });
});

// --- 1. Row kind × every key, and × every palette command ---

describe("action matrix: every key on every row kind (SPEC §20.5, plan Phase 6)", () => {
  test("the key table names every key of every action, and the palette table every palette command", () => {
    const uncovered = (ACTIONS as readonly KeyAction[]).flatMap((action) => action.keys
      .filter((matcher) => !KEYS.some((c) => typeof matcher === "string" ? c.data === matcher : matchesKey(c.data, matcher.named)))
      .map((matcher) => `${action.id}: ${JSON.stringify(matcher)}`));
    expect(uncovered).toEqual([]);
    const d = rowFixture("local-agent");
    d.handleInput("/");
    expect(assertDialog(d.dialog, "fuzzy").allItems).toEqual(PALETTE.map((c) => c.label));
  });

  for (const row of ROW_KINDS) {
    test(`${row}: each key runs the handler it ran before the action table, or its refusal`, () => {
      const d = rowFixture(row);
      const selection = selectionOf(d);
      const spies = spyHandlers(d);
      try {
        expectSpied(spies, KEYS);
        const actual: Record<string, Observed> = {};
        const wanted: Record<string, Observed> = {};
        for (const c of KEYS) {
          spies.clear();
          d.handleInput(c.data);
          actual[c.key] = spies.observe();
          wanted[c.key] = toObserved(expected(c, row), selection);
        }
        expect(mismatches(actual, wanted)).toEqual([]);
      } finally {
        spies.restore();
      }
    });

    test(`${row}: each palette command runs its action directly, or its refusal`, () => {
      const d = rowFixture(row);
      const selection = selectionOf(d);
      const spies = spyHandlers(d, ["d.handleCommandPalette"]);
      try {
        expectSpied(spies, PALETTE);
        const actual: Record<string, Observed> = {};
        const wanted: Record<string, Observed> = {};
        for (const c of PALETTE) {
          // `/` passes on every row and opens the real palette.
          d.handleInput("/");
          const palette = assertDialog(d.dialog, "fuzzy");
          spies.clear();
          palette.onSelect(palette.allItems.indexOf(c.label));
          actual[c.label] = spies.observe();
          wanted[c.label] = toObserved(expected(c, row), selection);
        }
        expect(mismatches(actual, wanted)).toEqual([]);
      } finally {
        spies.restore();
      }
    });
  }
});

// --- 2. Default denial ---

describe("action matrix: default denial", () => {
  test("an action whose capability no row lists is refused on every row kind, local ones included, by key and by palette", () => {
    for (const row of ROW_KINDS) {
      for (const capability of ["teleport" as Capability, "navigate" as const]) {
        const d = rowFixture(row);
        const run = mock(() => {});
        const action: KeyAction = { id: capability, keys: ["\x00"], capability, run };
        // The action reaches the guard as a table entry would: the key
        // resolves to it, and the palette lists it.
        const resolve = spyOn(actionTable, "resolveKeyAction").mockImplementation((_d, data) => data === "\x00" ? action : null);
        const palette = spyOn(actionTable, "paletteActions").mockReturnValue([{ label: capability, action }]);
        const notices = spyOn(d, "setNotice");
        try {
          const refused = d.refuseAction(action);
          d.handleInput("\x00");
          d.handleCommandPalette();
          assertDialog(d.dialog, "fuzzy").onSelect(0);
          const outcome = { refused, runs: run.mock.calls.length, notices: notices.mock.calls };
          if (capability === "navigate") {
            // The control: a capability every row has passes and runs, by key and by palette.
            expect({ row, ...outcome }).toEqual({ row, refused: false, runs: 2, notices: [] });
          } else {
            // A local row refuses it without a notice; a remote row says it is read-only.
            const notice: [string, "error"][] = isRemote(row) ? [[READ_ONLY_TEXT, "error"]] : [];
            expect({ row, ...outcome }).toEqual({ row, refused: true, runs: 0, notices: [...notice, ...notice, ...notice] });
          }
        } finally {
          resolve.mockRestore();
          palette.mockRestore();
          notices.mockRestore();
        }
      }
    }
  });

  test("a key that names no action passes on local rows and is refused read-only on remote rows", () => {
    for (const row of ROW_KINDS) {
      const d = rowFixture(row);
      const notices = spyOn(d, "setNotice");
      const outcome = ["z", " ", "\x1b[200~pasted text\x1b[201~"].map((key) => ({ key, refused: d.refuseKey(key) }));
      expect({ row, outcome, notices: notices.mock.calls }).toEqual({
        row,
        outcome: outcome.map(({ key }) => ({ key, refused: isRemote(row) })),
        notices: isRemote(row) ? Array(3).fill([READ_ONLY_TEXT, "error"]) : [],
      });
    }
  });
});

// --- 3. The contextual exceptions ---

/** A key, or a palette command by its label. */
type Press = string | { readonly palette: string };

/** Press each step's key (or pick its palette command) and compare what ran with its outcome. */
function pressSteps(d: DashboardComponent, spies: ReturnType<typeof spyHandlers>, steps: readonly (readonly [string, Press, Outcome])[]) {
  const actual: Record<string, Observed> = {};
  const wanted: Record<string, Observed> = {};
  const selection = selectionOf(d);
  for (const [name, press, outcome] of steps) {
    if (typeof press === "string") {
      spies.clear();
      d.handleInput(press);
    } else {
      d.handleInput("/");
      const palette = assertDialog(d.dialog, "fuzzy");
      spies.clear();
      palette.onSelect(palette.allItems.indexOf(press.palette));
    }
    actual[name] = spies.observe();
    wanted[name] = toObserved(outcome, selection);
  }
  return mismatches(actual, wanted);
}

describe("action matrix: the contextual exceptions", () => {
  test("QUESTIONS: g, Enter and Esc act on a remote agent's questions while they show, a remote repo coordinator's too", () => {
    for (const row of ["remote-agent", "remote-repo-coordinator"] as const) {
      const f = agentsFixture({ peerQuestions: [asked("worker-abc", "itsybitsy")] });
      selectRow(f, row);
      const d = f.dashboard;
      d.handleInput("q");
      expect(d.currentMode).toBe("QUESTIONS");
      expect(d.rightPane.filteredQuestions.map((q) => q.id)).toEqual(["q-worker-abc"]);
      const spies = spyHandlers(d, ["d.handleCommandPalette"]);
      try {
        expect({ row, mismatches: pressSteps(d, spies, [
          ["g", "g", ran("handleGoToQuestionAgent")],
          ["Enter", "\r", ran("handleAnswerQuestion")],
          ["Esc", "\x1b", ran("handleAcknowledgeQuestion")],
          ["palette g", { palette: "go to the question's agent (in QUESTIONS) — g" }, ran("handleGoToQuestionAgent")],
          ["palette Enter", { palette: "answer question (in QUESTIONS) — Enter" }, ran("handleAnswerQuestion")],
          ["palette Esc", { palette: "acknowledge question (in QUESTIONS) — Esc" }, ran("handleAcknowledgeQuestion")],
          // The palette's STATUS is a mode jump, not g: it leaves the questions.
          ["palette STATUS", { palette: "STATUS — run ib status — g" }, ran("d.jumpToMode", "STATUS", true)],
        ]) }).toEqual({ row, mismatches: [] });
      } finally {
        spies.restore();
      }
    }
  });

  test("QUESTIONS: a remote agent with no question of its own takes g (it never checked the list) but Enter and Esc do nothing", () => {
    const f = agentsFixture({ extra: [remote("scout", "itsybitsy")], peerQuestions: [asked("worker-abc", "itsybitsy")] });
    const d = f.dashboard;
    selectWhere(d, "scout", () => d.remoteSelection?.kind === "remote-agent" && d.remoteSelection.remote.id === "scout");
    d.handleInput("q");
    expect(d.currentMode).toBe("QUESTIONS");
    expect(d.rightPane.filteredQuestions).toEqual([]);
    const spies = spyHandlers(d);
    try {
      expect(pressSteps(d, spies, [
        ["g", "g", ran("handleGoToQuestionAgent")],
        ["Enter", "\r", NOTHING],
        ["Esc", "\x1b", NOTHING],
      ])).toEqual([]);
    } finally {
      spies.restore();
    }
  });

  test("QUESTIONS: a remote-only header left in QUESTIONS jumps g to STATUS and refuses Enter and Esc", () => {
    const f = agentsFixture({ peerQuestions: [asked("worker-abc", "itsybitsy")] });
    const d = f.dashboard;
    selectRow(f, "remote-agent");
    d.handleInput("q");
    for (let i = 0; i < 5 && remoteKind(d) !== "remote-repo-header"; i++) d.handleInput("k");
    expect(remoteKind(d)).toBe("remote-repo-header");
    expect(d.currentMode).toBe("QUESTIONS");
    expect(d.rightPane.questions.length).toBeGreaterThan(0);
    const spies = spyHandlers(d);
    try {
      expect(pressSteps(d, spies, [
        ["g", "g", ran("d.jumpToMode", "STATUS", true)],
        ["Enter", "\r", READ_ONLY],
        ["Esc", "\x1b", READ_ONLY],
      ])).toEqual([]);
    } finally {
      spies.restore();
    }
  });

  test("QUESTIONS: a peer coordinator is never left in QUESTIONS, so its g is a mode jump and Enter and Esc are read-only", () => {
    const f = agentsFixture({ peerQuestions: [asked("worker-abc", "itsybitsy")] });
    const d = f.dashboard;
    selectRow(f, "remote-agent");
    d.handleInput("q");
    for (let i = 0; i < 10 && remoteKind(d) !== "remote-coordinator"; i++) d.handleInput("k");
    expect(remoteKind(d)).toBe("remote-coordinator");
    // Selecting a peer coordinator resets its fixed view to the default mode (syncSelectedAgent).
    expect(d.currentMode).toBe("AGENT LOG");
    const spies = spyHandlers(d);
    try {
      expect(pressSteps(d, spies, [
        ["g", "g", VIEW_FIXED],
        ["Enter", "\r", READ_ONLY],
        ["Esc", "\x1b", READ_ONLY],
      ])).toEqual([]);
    } finally {
      spies.restore();
    }
  });

  test("c is Clone here on a remote-only header, in ERRORS too, and clears errors on a local row or a remote agent only in ERRORS", () => {
    // ERRORS is this dashboard's list, so its keys act on a remote agent's row as on a local one (plan Phase 8).
    const cases: { row: AgentsRow; errors: boolean; c: Outcome; enter: Outcome }[] = [
      { row: "local-agent", errors: false, c: NOTHING, enter: NOTHING },
      { row: "local-agent", errors: true, c: ran("d.clearErrors"), enter: ran("handleKillOrphanedSessions") },
      { row: "local-header", errors: true, c: ran("d.clearErrors"), enter: ran("handleKillOrphanedSessions") },
      { row: "remote-header", errors: false, c: ran("handleCloneHere"), enter: READ_ONLY },
      { row: "remote-header", errors: true, c: ran("handleCloneHere"), enter: READ_ONLY },
      { row: "remote-agent", errors: false, c: NOTHING, enter: READ_ONLY },
      { row: "remote-agent", errors: true, c: ran("d.clearErrors"), enter: ran("handleKillOrphanedSessions") },
      { row: "remote-repo-coordinator", errors: true, c: ran("d.clearErrors"), enter: ran("handleKillOrphanedSessions") },
      { row: "peer-coordinator", errors: false, c: READ_ONLY, enter: READ_ONLY },
    ];
    for (const { row, errors, c, enter } of cases) {
      // An orphaned tmux session, so Enter in ERRORS has something to kill.
      const f = agentsFixture({ orphans: ["ib-orphan-1"] });
      selectRow(f, row);
      const d = f.dashboard;
      if (errors) d.handleInput("e");
      expect(d.currentMode === "ERRORS").toBe(errors);
      const spies = spyHandlers(d);
      try {
        expect({ row, errors, mismatches: pressSteps(d, spies, [["c", "c", c], ["Enter", "\r", enter]]) })
          .toEqual({ row, errors, mismatches: [] });
      } finally {
        spies.restore();
      }
    }
  });

  test("the palette's clear errors and kill orphaned session run while ERRORS shows them, on a local row or a remote agent", () => {
    for (const row of ["local-agent", "local-header", "system-coordinator", "remote-agent", "remote-repo-coordinator"] as const) {
      const f = agentsFixture({ orphans: ["ib-orphan-1"] });
      selectRow(f, row);
      const d = f.dashboard;
      d.addError("boom");
      d.handleInput("e");
      const spies = spyHandlers(d, ["d.handleCommandPalette"]);
      try {
        expect({ row, mismatches: pressSteps(d, spies, [
          ["clear", { palette: "clear errors (in ERRORS) — c" }, ran("d.clearErrors")],
          ["kill", { palette: "kill orphaned tmux session (in ERRORS) — Enter" }, ran("handleKillOrphanedSessions")],
        ]) }).toEqual({ row, mismatches: [] });
      } finally {
        spies.restore();
      }
    }
  });

  test("the palette acts on no question or error the user cannot see: a covered list, or an empty one", () => {
    const question = (id: string): PendingQuestion => ({ id, agent: "agent-1", question: "go?", timestamp: "", status: "pending", repoPath: "/repos/local" });
    const noQuestion = says("No question on screen: select an agent or repo, then q");
    const questionSteps = ["go to the question's agent (in QUESTIONS) — g", "answer question (in QUESTIONS) — Enter", "acknowledge question (in QUESTIONS) — Esc"]
      .map((palette) => [palette, { palette }, noQuestion] as const);
    const errorSteps = [
      ["clear", { palette: "clear errors (in ERRORS) — c" }, says("No error to clear on screen: select an agent or repo, then e")],
      ["kill", { palette: "kill orphaned tmux session (in ERRORS) — Enter" }, says("No orphaned tmux session on screen: select an agent or repo, then e")],
    ] as const;
    const check = (name: string, d: DashboardComponent, mode: "QUESTIONS" | "ERRORS", steps: typeof questionSteps | typeof errorSteps) => {
      d.handleInput(mode === "QUESTIONS" ? "q" : "e");
      expect(d.currentMode).toBe(mode);
      const spies = spyHandlers(d, ["d.handleCommandPalette"]);
      try {
        expect({ name, mode, mismatches: pressSteps(d, spies, steps) }).toEqual({ name, mode, mismatches: [] });
      } finally {
        spies.restore();
      }
    };

    // The local coordinator can display both lists. Its dedicated views
    // still reject list actions, as does a team channel.
    const f = agentsFixture({ localQuestions: [question("q-1")], orphans: ["ib-orphan-1"] });
    selectRow(f, "system-coordinator");
    const system = f.dashboard;
    system.addError("boom");
    const checkPalette = (steps: Parameters<typeof pressSteps>[2]) => {
      const spies = spyHandlers(system, ["d.handleCommandPalette"]);
      try {
        expect(pressSteps(system, spies, steps)).toEqual([]);
      } finally {
        spies.restore();
      }
    };
    expect(system.coordinatorViewMode).toBe("TMUX");
    checkPalette(questionSteps);
    system.handleInput("p");
    expect(system.coordinatorViewMode).toBe("DASHBOARD");
    checkPalette(errorSteps);
    system.handleInput("q");
    expect(system.coordinatorViewMode).toBe("QUESTIONS");
    checkPalette([
      ["go", questionSteps[0]![1], ran("handleGoToQuestionAgent")],
      ["answer", questionSteps[1]![1], ran("handleAnswerQuestion")],
      ["acknowledge", questionSteps[2]![1], ran("handleAcknowledgeQuestion")],
    ]);
    const team = teamsFixture("team-anchor");
    team.rightPane.questions = [question("q-1")];
    team.rightPane.orphanedTmuxSessions = ["ib-orphan-1"];
    team.addError("boom");
    check("team-anchor", team, "QUESTIONS", questionSteps);
    expect(team.rightPane.filteredQuestions).toHaveLength(1);
    check("team-anchor", team, "ERRORS", errorSteps);

    // On screen, but with nothing to act on.
    const empty = agentsFixture();
    selectRow(empty, "local-agent");
    check("local-agent", empty.dashboard, "QUESTIONS", questionSteps);
    check("local-agent", empty.dashboard, "ERRORS", errorSteps);
    // An orphaned session is not an error to clear.
    empty.dashboard.rightPane.orphanedTmuxSessions = ["ib-orphan-1"];
    check("local-agent", empty.dashboard, "ERRORS", [errorSteps[0]]);
  });

  test("the palette's taller and shorter resize what their labels name, and say so when the focus has nothing to resize", () => {
    const f = agentsFixture();
    const d = f.dashboard;
    selectRow(f, "local-header");
    d.rightPane.repoCoordinatorAgent = makeAgent({ id: "coord-1", repoPath: "/repos/local", repoName: "local" });
    d.rightPane.displayHeight = 30;
    expect(d.currentMode).toBe("REPO");
    const notices = spyOn(d, "setNotice");
    const pick = (label: string) => {
      d.handleInput("/");
      const palette = assertDialog(d.dialog, "fuzzy");
      palette.onSelect(palette.allItems.indexOf(label));
    };
    const TALLER = "make sidebar panel or repo coordinator taller — }";
    const SHORTER = "make sidebar panel or repo coordinator shorter — {";
    const coordinatorHeight = () => d.rightPane.computeRepoCoordinatorSplit().coordinatorHeight;
    for (const focus of ["right-pane", "repo-coordinator"] as const) {
      d.focusManager.setFocus(focus);
      const before = coordinatorHeight();
      pick(TALLER);
      expect({ focus, height: coordinatorHeight() }).toEqual({ focus, height: before + 1 });
      pick(SHORTER);
      expect({ focus, height: coordinatorHeight() }).toEqual({ focus, height: before });
    }
    d.focusManager.setFocus("agent-tree");
    const tree = d.sidebar.heightOffsets.tree;
    pick(TALLER);
    expect(d.sidebar.heightOffsets.tree).toBe(tree + 1);
    expect(notices).not.toHaveBeenCalled();

    selectRow(f, "local-agent");
    d.focusManager.setFocus("active-agent");
    const offsets = { ...d.sidebar.heightOffsets };
    pick(TALLER);
    expect(notices.mock.calls).toEqual([["Focus a sidebar panel or a repo's coordinator first (Tab)", "info"]]);
    expect(d.sidebar.heightOffsets).toEqual(offsets);

    // TREE hides the sidebar tree, so its split is not on screen.
    d.focusManager.setFocus("agent-tree");
    d.jumpToMode("TREE");
    notices.mockClear();
    pick(TALLER);
    expect(notices.mock.calls).toEqual([["Leave TREE first: it hides the sidebar tree", "info"]]);
    expect(d.sidebar.heightOffsets).toEqual(offsets);
    notices.mockRestore();
  });

  test("a peer coordinator refuses resizing and pane modes by key and by palette, with their own notices; a local row resizes", () => {
    const f = agentsFixture();
    const d = f.dashboard;
    selectRow(f, "peer-coordinator");
    const width = d.sidebarWidth;
    const heights = { ...d.sidebar.heightOffsets };
    const mode = d.currentMode;
    const notices = spyOn(d, "setNotice");
    const refusal = (press: Press) => {
      notices.mockClear();
      if (typeof press === "string") d.handleInput(press);
      else {
        d.handleInput("/");
        const palette = assertDialog(d.dialog, "fuzzy");
        palette.onSelect(palette.allItems.indexOf(press.palette));
      }
      return notices.mock.calls.map(([text]) => text);
    };
    const resize = ["[", "]", "{", "}"].map((key) => [key, refusal(key)]);
    expect(resize).toEqual(["[", "]", "{", "}"].map((key) => [key, ["resize from a local row"]]));
    const view = ["p", "n", "\x1b[D", "\x1b[C", "d", "e", "g"].map((key) => [key, refusal(key)]);
    expect(view).toEqual(["p", "n", "\x1b[D", "\x1b[C", "d", "e", "g"].map((key) => [key, ["view mode is fixed for remote coordinators"]]));
    const jumps = PALETTE.slice(0, 9).map((c) => [c.label, refusal({ palette: c.label })]);
    expect(jumps).toEqual(PALETTE.slice(0, 9).map((c) => [c.label, ["view mode is fixed for remote coordinators"]]));
    // QUESTIONS is not a view of a coordinator: the palette's is read-only, as `q` is.
    expect(refusal({ palette: "QUESTIONS — show pending questions — q" })).toEqual([READ_ONLY_TEXT]);
    expect(d.sidebarWidth).toBe(width);
    expect(d.sidebar.heightOffsets).toEqual(heights);
    expect(d.currentMode).toBe(mode);
    expect(remoteKind(d)).toBe("remote-coordinator");

    // From a local row the same keys resize.
    selectRow(f, "local-agent");
    d.handleInput("]");
    expect(d.sidebarWidth).toBeGreaterThan(width);
    notices.mockRestore();
  });

  test("; and l scroll a remote agent's and a peer coordinator's capture by key and palette, and not a remote-only header", () => {
    const step = agentActions.SCROLL_STEP;
    const cases: { row: AgentsRow; scrolls: number[]; local: string[]; notices: string[] }[] = [
      { row: "remote-agent", scrolls: [step, -step, step, -step], local: [], notices: [] },
      { row: "peer-coordinator", scrolls: [step, -step, step, -step], local: [], notices: [] },
      { row: "remote-header", scrolls: [], local: [], notices: Array(4).fill(READ_ONLY_TEXT) },
      // A local agent scrolls its own pane.
      { row: "local-agent", scrolls: [], local: ["handleScrollUp", "handleScrollDown", "handleScrollUp", "handleScrollDown"], notices: [] },
    ];
    for (const { row, scrolls, local, notices: wanted } of cases) {
      const f = agentsFixture();
      selectRow(f, row);
      const d = f.dashboard;
      const pane = (d as unknown as { remotePane: { scroll(lines: number): void } }).remotePane;
      const scroll = spyOn(pane, "scroll");
      const localCalls: string[] = [];
      const up = spyOn(agentActions, "handleScrollUp").mockImplementation(() => { localCalls.push("handleScrollUp"); });
      const down = spyOn(agentActions, "handleScrollDown").mockImplementation(() => { localCalls.push("handleScrollDown"); });
      const notices = spyOn(d, "setNotice");
      try {
        d.handleInput(";");
        d.handleInput("l");
        for (const label of ["scroll up — ;", "scroll down — l"]) {
          d.handleInput("/");
          const palette = assertDialog(d.dialog, "fuzzy");
          palette.onSelect(palette.allItems.indexOf(label));
        }
        expect({ row, scrolls: scroll.mock.calls.map(([lines]) => lines), local: localCalls, notices: notices.mock.calls.map(([text]) => text) })
          .toEqual({ row, scrolls, local, notices: wanted });
      } finally {
        scroll.mockRestore();
        up.mockRestore();
        down.mockRestore();
        notices.mockRestore();
      }
    }
  });
});

// --- 4. A local and a remote agent with the same id ---

const OK = { ok: true, exitCode: 0, stdout: "", stderr: "" };

/**
 * `worker-abc` twice: on this machine in the registered repo `itsybitsy`, and
 * on Laptop B in its repo of the same registry name, each with a question.
 */
function twinsFixture() {
  const d = makeDashboard();
  const local = makeAgent({ id: "worker-abc", repoPath: "/repos/itsybitsy", repoName: "itsybitsy" });
  local.state = "running";
  local.meta.tmux_session = "itsybitsy-abcdef01-worker-abc";
  d.setRepos([{ name: "itsybitsy", path: "/repos/itsybitsy" }]);
  d.onUpdate([local], [makeFlatRepoHeader("itsybitsy", "/repos/itsybitsy", true), makeFlatAgent(local, { connector: "└── " })], [
    { id: "q-local", agent: "worker-abc", question: "Local asks?", timestamp: "2026-11-24T09:00:00Z", status: "pending", repoPath: "/repos/itsybitsy" },
  ]);
  const service = new FakePeerService([laptopB("itsybitsy", [remote("worker-abc", "itsybitsy")], [asked("worker-abc", "itsybitsy")])]);
  d.setPeerService(service);
  d.diffTool = "diff-tool";
  const selectLocal = () => selectWhere(d, "the local worker-abc", () => d.agentTree.selectedAgent === local);
  const selectRemote = () => selectWhere(d, "Laptop B's worker-abc",
    () => d.remoteSelection?.kind === "remote-agent" && d.remoteSelection.remote.id === "worker-abc");
  return { d, service, local, selectLocal, selectRemote };
}

/**
 * Spy both sides of the type boundary: what a local handle calls (ib-commands,
 * agent-permissions, the staged send, Ghostty) and what a remote handle calls
 * (the dashboard's peer requests, the peer service's diff, the remote
 * terminal). `take()` returns the calls since the last take, in order, with
 * their arguments named: an Agent by its id and repo path, a remote row by
 * its peer, repo and id.
 */
function spyBoundary(d: DashboardComponent, service: FakePeerService) {
  const log: [string, unknown[]][] = [];
  const named = (arg: unknown): unknown => {
    if (arg instanceof AbortController) return "an AbortController";
    if (typeof arg !== "object" || arg === null) return arg;
    if ("meta" in arg && "repoPath" in arg) return `agent ${(arg as Agent).id} in ${(arg as Agent).repoPath}`;
    if ("kind" in arg && arg.kind === "remote-agent" && "remote" in arg) {
      const row = arg as unknown as { peerName: string; remote: RemoteAgent };
      return `${row.peerName}'s row ${row.remote.repoRegistryName}/${row.remote.id}`;
    }
    if ("onBackgroundPush" in arg && typeof arg.onBackgroundPush === "function") {
      return { ...arg, onBackgroundPush: "callback" };
    }
    if (Object.values(arg).some((value) => typeof value === "function")) return "callbacks";
    return arg;
  };
  /** `reply`, logging the call under `name` first. */
  const recorded = <A extends unknown[], R>(name: string, reply: (...args: A) => R) => (...args: A): R => {
    log.push([name, args.map(named)]);
    return reply(...args);
  };
  setStagedSenderForTests(recorded("sendStagedMessage", async () => OK));
  const spies: AnySpy[] = [
    // A local handle's side.
    spyOn(ibCommands, "retireAgent").mockImplementation(recorded("retireAgent", async () => OK)),
    spyOn(ibCommands, "mergeCheckAgent").mockImplementation(recorded("mergeCheckAgent", async () => ({ ...OK, stdout: "ok to merge" }))),
    spyOn(ibCommands, "mergeAgent").mockImplementation(recorded("mergeAgent", async () => OK)),
    spyOn(ibCommands, "pauseAgent").mockImplementation(recorded("pauseAgent", async () => OK)),
    spyOn(ibCommands, "resumeAgent").mockImplementation(recorded("resumeAgent", async () => OK)),
    spyOn(ibCommands, "acknowledgeQuestion").mockImplementation(recorded("acknowledgeQuestion", async () => OK)),
    spyOn(ibCommands, "renameAgent").mockImplementation(recorded("renameAgent", async () => OK)),
    spyOn(ibCommands, "nukeAgent").mockImplementation(recorded("nukeAgent", async () => OK)),
    spyOn(ibCommands, "reassignAgent").mockImplementation(recorded("reassignAgent", async () => OK)),
    spyOn(agentPermissions, "effectiveSpawnCapability").mockImplementation(recorded("effectiveSpawnCapability", async () => true)),
    spyOn(agentPermissions, "grantAgentPermission").mockImplementation(recorded("grantAgentPermission", async () => ({ ok: true as const }))),
    spyOn(ghostty, "openInGhostty").mockImplementation(recorded("openInGhostty", async () => ({ ok: true, message: "Opened in Ghostty" }))),
    spyOn(tmuxPoller, "sendTmuxEscape").mockImplementation(recorded("sendTmuxEscape", async () => true)),
    // Nothing captured, so `S` writes no file.
    spyOn(tmuxPoller, "captureTmuxOutput").mockImplementation(recorded("captureTmuxOutput", async () => null)),
    // A remote handle's side.
    spyOn(d, "runRemoteRowCommand").mockImplementation(recorded("runRemoteRowCommand",
      async (_row: unknown, options: { checkOnly?: boolean }) => options.checkOnly ? "ready to merge" : "")),
    spyOn(d, "runRemotePermissions").mockImplementation(recorded("runRemotePermissions", async () => ({ canSpawnChildren: true }))),
    spyOn(d, "runRemoteEsc").mockImplementation(recorded("runRemoteEsc", async () => {})),
    spyOn(d, "runRemoteRowChange").mockImplementation(recorded("runRemoteRowChange", async () => ({ output: "" }))),
    spyOn(d, "readRemoteReassignCandidates").mockImplementation(recorded("readRemoteReassignCandidates", async () => ["lead-remote"])),
    // Its machine captured nothing, so `S` writes no copy.
    spyOn(d, "runRemoteSnapshot").mockImplementation(recorded("runRemoteSnapshot", async () => { throw new Error("No tmux output captured"); })),
    spyOn(d, "submitRemoteMessage").mockImplementation(recorded("submitRemoteMessage", async () => true)),
    spyOn(d, "acknowledgePeerQuestion").mockImplementation(recorded("acknowledgePeerQuestion", async () => {})),
    spyOn(service, "fetchAgentDiff").mockImplementation(recorded("fetchAgentDiff", async () => {
      throw new Error("No changes to show — diff is empty");
    })),
    spyOn(terminalWindow, "openRemoteTerminal").mockImplementation(recorded("openRemoteTerminal",
      async () => ({ ok: true, message: "Opened Laptop B/itsybitsy/worker-abc" }))),
  ];
  return {
    take: (): [string, unknown[]][] => log.splice(0),
    restore() {
      for (const spy of spies) spy.mockRestore();
      resetStagedSenderForTests();
    },
  };
}

describe("action matrix: a local and a remote agent with the same id never reach each other's handle", () => {
  const LOCAL = "agent worker-abc in /repos/itsybitsy";
  const ROW = "Laptop B's row itsybitsy/worker-abc";

  /** Press `key`, wait for the dialog of `type`, and return it. */
  async function dialogFor<T extends NonNullable<DashboardComponent["dialog"]>["type"]>(d: DashboardComponent, key: string, type: T) {
    d.handleInput(key);
    await waitFor(() => d.dialog?.type === type, { message: `the ${type} dialog after ${key}` });
    return assertDialog(d.dialog, type);
  }

  /** Wait for the in-flight actions, then for `notice`. */
  async function noticed(d: DashboardComponent, notice: string) {
    await d.flushPendingActions();
    await waitFor(() => d.notice === notice, { message: `the notice ${JSON.stringify(notice)} (now ${JSON.stringify(d.notice)})` });
  }

  for (const where of ["local", "remote"] as const) {
    const local = where === "local";
    const who = local ? LOCAL : ROW;
    const label = local ? "worker-abc" : "Laptop B/itsybitsy/worker-abc";

    test(`the ${where} worker-abc: x m P R b s o O C S . reach only its ${local ? "ib-commands and local paths" : "peer calls"}, named ${label}`, async () => {
      const f = twinsFixture();
      const d = f.d;
      if (local) f.selectLocal();
      else f.selectRemote();
      const boundary = spyBoundary(d, f.service);
      try {
        // x: the retire confirm, then the retire.
        const retire = await dialogFor(d, "x", "confirm");
        expect(retire.prompt).toBe(`Retire agent ${label}?`);
        retire.onYes();
        await d.flushPendingActions();
        expect(boundary.take()).toEqual(local ? [["retireAgent", [LOCAL]]] : [["runRemoteRowCommand", [ROW, { action: "retire" }]]]);
        if (local) expect(d.notice).toBe("Retired worker-abc");

        // m: the merge check, its confirm, then the merge.
        const merge = await dialogFor(d, "m", "confirm");
        expect(merge.prompt).toBe(`Merge ${label}?\n${local ? "ok to merge" : "ready to merge"}`);
        expect(boundary.take()).toEqual(local ? [["mergeCheckAgent", [LOCAL]]] : [["runRemoteRowCommand", [ROW, { action: "merge", checkOnly: true }]]]);
        merge.onYes();
        await d.flushPendingActions();
        expect(boundary.take()).toEqual(local
          ? [["mergeAgent", [LOCAL, "/repos/itsybitsy", { keep: false, onBackgroundPush: "callback" }]]]
          : [["runRemoteRowCommand", [ROW, { action: "merge", keep: false }]]]);
        if (local) expect(d.notice).toBe("Merged worker-abc");

        // P: the pause confirm, then the pause.
        const pause = await dialogFor(d, "P", "confirm");
        expect(pause.prompt).toBe(`Pause agent ${label}?`);
        pause.onYes();
        await d.flushPendingActions();
        expect(boundary.take()).toEqual(local ? [["pauseAgent", [LOCAL]]] : [["runRemoteRowCommand", [ROW, { action: "pause" }]]]);
        if (local) expect(d.notice).toBe("Paused worker-abc");

        // R: the resume.
        d.handleInput("R");
        await d.flushPendingActions();
        expect(boundary.take()).toEqual(local ? [["resumeAgent", [LOCAL]]] : [["runRemoteRowCommand", [ROW, { action: "resume" }]]]);
        if (local) expect(d.notice).toBe("Resumed worker-abc");

        // b: read the spawn capability, then add an allow entry.
        const permission = await dialogFor(d, "b", "add-permission");
        expect(permission.prompt).toBe(`Add permission to ${label}:`);
        expect(boundary.take()).toEqual(local ? [["effectiveSpawnCapability", [LOCAL]]] : [["runRemotePermissions", [ROW, {}]]]);
        permission.onSubmit("Read");
        await noticed(d, `Added Read to ${label} allow list`);
        expect(boundary.take()).toEqual(local ? [["grantAgentPermission", [LOCAL, "Read"]]] : [["runRemotePermissions", [ROW, { allow: "Read" }]]]);

        // s: the send dialog, then the send.
        const send = await dialogFor(d, "s", "textarea");
        expect(send.prompt).toBe(`Send message to ${local ? "worker-abc" : "Laptop B/worker-abc"}:`);
        // Both have [Send Esc] (SPEC §20.4 "Remote Esc") and the `To:` target field (plan Phase 12).
        expect([send.onSendEsc !== undefined, send.target !== undefined]).toEqual([true, true]);
        send.onSubmit("hello");
        await d.flushPendingActions();
        await waitFor(() => d.dialog === null, { message: "the send dialog to close" });
        expect(boundary.take()).toEqual(local
          ? [["sendStagedMessage", [LOCAL, "hello", { cwd: "/", attachmentBaseDir: "/repos/itsybitsy" }]]]
          : [["submitRemoteMessage", [ROW, "hello", "an AbortController", "callbacks"]]]);
        if (local) expect(d.notice).toBe("Sent to worker-abc");

        // s, then [Send Esc]: the local agent's session, or its machine.
        const esc = await dialogFor(d, "s", "textarea");
        esc.onSendEsc!();
        expect(d.dialog).toBeNull();
        await noticed(d, `Sent Esc to ${local ? "worker-abc" : "Laptop B/worker-abc"}`);
        expect(boundary.take()).toEqual(local ? [["sendTmuxEscape", ["itsybitsy-abcdef01-worker-abc"]]] : [["runRemoteEsc", [ROW]]]);

        // o: the worktree, or a copy of the diff from Laptop B.
        d.handleInput("o");
        await noticed(d, local ? "Worktree no longer exists — agent may have been merged" : "No changes to show — diff is empty");
        expect(boundary.take()).toEqual(local ? [] : [["fetchAgentDiff", [PEER_B, "itsybitsy", "worker-abc", "main"]]]);

        // O: the worktree against its manager's branch, or a copy of both from Laptop B.
        d.setNotice("before O", "info");
        d.handleInput("O");
        await noticed(d, local ? "Worktree no longer exists — agent may have been merged" : "No changes to show — diff is empty");
        expect(boundary.take()).toEqual(local ? [] : [["fetchAgentDiff", [PEER_B, "itsybitsy", "worker-abc", "manager"]]]);

        // C: its tmux session in Ghostty, or a terminal on Laptop B's.
        d.handleInput("C");
        await noticed(d, local ? "Opened in Ghostty" : "Opened Laptop B/itsybitsy/worker-abc");
        expect(boundary.take()).toEqual(local
          ? [["openInGhostty", ["itsybitsy-abcdef01-worker-abc"]]]
          : [["openRemoteTerminal", [{ peerId: PEER_B, peerName: "Laptop B", repo: "itsybitsy", agent: "worker-abc" }]]]);

        // S: its own session's capture, or a snapshot from Laptop B at the center pane's width (plan Phase 10).
        d.handleInput("S");
        await noticed(d, "No tmux output captured");
        expect(boundary.take()).toEqual(local
          ? [["captureTmuxOutput", ["itsybitsy-abcdef01-worker-abc"]]]
          : [["runRemoteSnapshot", [ROW, Math.min(1000, Math.max(17, d.getSnapshotPaneWidth()))]]]);

        // .: favorite it by its own fully qualified id.
        d.handleInput(".");
        expect(d.notice).toBe("Favorited worker-abc");
        expect([...d.agentTree.favoriteAgentIds]).toEqual([local ? "studio/itsybitsy/worker-abc" : "Laptop B/itsybitsy/worker-abc"]);
        expect(boundary.take()).toEqual([]);
      } finally {
        boundary.restore();
      }
    });

    // Plan Phase 10.
    test(`the ${where} worker-abc: N r ! reach only its ${local ? "ib-commands and the local picker" : "peer calls"}, named ${label}`, async () => {
      const f = twinsFixture();
      const d = f.d;
      if (local) f.selectLocal();
      else f.selectRemote();
      const boundary = spyBoundary(d, f.service);
      try {
        // N: the nickname dialog, then the change.
        const nickname = await dialogFor(d, "N", "input");
        expect(nickname.prompt).toBe(`Nickname for ${label} (empty to clear):`);
        expect(boundary.take()).toEqual([]);
        nickname.onSubmit("scout");
        await noticed(d, `Nicknamed ${label} "scout"`);
        expect(boundary.take()).toEqual(local
          ? [["renameAgent", [LOCAL, "scout"]]]
          : [["runRemoteRowChange", [ROW, { action: "nickname", nickname: "scout" }]]]);

        // r: the candidates (the local tree holds only itself; the peer offers its own), the picker, then the change.
        const picker = await dialogFor(d, "r", "fuzzy");
        expect(picker.prompt).toBe(`Reassign ${label} to:`);
        expect(picker.allItems).toEqual(["(No parent - make root)", ...local ? [] : ["lead-remote"]]);
        expect(boundary.take()).toEqual(local ? [] : [["readRemoteReassignCandidates", [ROW]]]);
        picker.onSelect(0);
        await noticed(d, `Reassigned ${label} → root`);
        expect(boundary.take()).toEqual(local
          ? [["reassignAgent", [LOCAL, null]]]
          : [["runRemoteRowChange", [ROW, { action: "reassign", manager: null }]]]);

        // !: the FORCE KILL confirm, then the nuke.
        const nuke = await dialogFor(d, "!", "confirm");
        expect(nuke.prompt).toBe(`${RED}FORCE KILL ${label}? This cannot be undone.${RESET}`);
        nuke.onYes();
        await noticed(d, `Nuked ${label}`);
        expect(boundary.take()).toEqual(local ? [["nukeAgent", [LOCAL]]] : [["runRemoteRowChange", [ROW, { action: "nuke" }]]]);
      } finally {
        boundary.restore();
      }
    });

    test(`the ${where} worker-abc: QUESTIONS lists only its question, and g, Enter and Esc stay on it`, async () => {
      const f = twinsFixture();
      const d = f.d;
      if (local) f.selectLocal();
      else f.selectRemote();
      const selection = selectionOf(d);
      const boundary = spyBoundary(d, f.service);
      try {
        d.handleInput("q");
        expect(d.rightPane.filteredQuestions.map((q) => q.id)).toEqual([local ? "q-local" : "q-worker-abc"]);

        // g: select the agent that asked, which is this one, not its twin.
        d.handleInput("g");
        expect(selectionOf(d)).toBe(selection);
        expect(d.currentMode).toBe("AGENT LOG");
        expect(d.agentTree.selectedAgent).toBe(local ? f.local : null);

        // Enter: answer it through this agent's send, then acknowledge it where it was asked.
        d.handleInput("q");
        const answer = await dialogFor(d, "\r", "textarea");
        expect(answer.prompt).toBe(`Answer ${local ? "worker-abc" : "Laptop B/worker-abc"}'s question:`);
        answer.onSubmit("yes");
        await waitFor(() => d.dialog === null, { message: "the answer dialog to close" });
        await d.flushPendingActions();
        expect(boundary.take()).toEqual(local
          ? [["sendStagedMessage", [LOCAL, "yes", { cwd: "/", attachmentBaseDir: "/repos/itsybitsy" }]], ["acknowledgeQuestion", ["/repos/itsybitsy", "q-local"]]]
          : [["submitRemoteMessage", [ROW, "yes", "an AbortController", "callbacks"]], ["acknowledgePeerQuestion", [{ id: PEER_B, name: "Laptop B", repo: "itsybitsy" }, "q-worker-abc"]]]);

        // Esc: acknowledge it where it was asked.
        d.handleInput("\x1b");
        await noticed(d, `Acknowledged ${local ? "q-local" : "q-worker-abc"}`);
        expect(boundary.take()).toEqual(local
          ? [["acknowledgeQuestion", ["/repos/itsybitsy", "q-local"]]]
          : [["acknowledgePeerQuestion", [{ id: PEER_B, name: "Laptop B", repo: "itsybitsy" }, "q-worker-abc"]]]);
        expect(selectionOf(d)).toBe(selection);
      } finally {
        boundary.restore();
      }
    });
  }

  test("with no agent selected, g on each twin's question selects that twin's row", () => {
    const f = twinsFixture();
    const d = f.d;
    const goTo = (questionId: string) => {
      d.agentTree.deselect();
      d.syncSelectedAgent();
      d.handleInput("q");
      const questions = d.rightPane.filteredQuestions;
      expect(questions.map((q) => q.id).sort()).toEqual(["q-local", "q-worker-abc"]);
      d.rightPane.questionsSelectedIndex = questions.findIndex((q) => q.id === questionId);
      d.handleInput("g");
      return selectionOf(d);
    };
    expect(goTo("q-worker-abc")).toBe("agents:remote-agent:Laptop B/itsybitsy/worker-abc");
    expect(d.agentTree.selectedAgent).toBeNull();
    expect(goTo("q-local")).toBe("agents:agent:worker-abc");
    expect(d.agentTree.selectedAgent).toBe(f.local);
    expect(d.remoteSelection).toBeNull();
  });
});
