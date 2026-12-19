// Plan Phase 6 (docs/plans/local-remote-agent-sharing-plan.md): the agent
// handle a dashboard handler acts through, local or remote, and the remote-row
// handle of a remote-only header and a peer coordinator.
import { describe, expect, test } from "bun:test";
import type { Agent, FlatEntry, PendingQuestion, RemoteEntry } from "../agents";
import type { RepoEntry } from "../registry";
import { makeAgent, makeFlatAgent } from "../test-utils";
import {
  localAgentHandle, questionAsker, remoteAgentHandle, selectedAgentHandle, selectedRemoteRow, selectedRowAccess,
  type HandleCtx, type RemoteAgentEntry, type SendDialogControls,
} from "./agent-handle";
import {
  ALL_CAPABILITIES, LOCAL_ROW_ACCESS, PEER_COORDINATOR_ACCESS, READ_ONLY, REMOTE_REPO_HEADER_ACCESS, REMOTE_ROW_CAPABILITIES,
  type Capability,
} from "./row-access";
import type { RemoteMessageEntry } from "./peer-repos";
import type { DialogState } from "./dialog-handler";
import type { RemoteLifecycleOutcome, RemoteRowChange } from "../peers/remote-lifecycle";

function remoteRow(overrides: Partial<RemoteAgentEntry["remote"]> = {}): RemoteAgentEntry {
  return {
    kind: "remote-agent", peerId: "peer-b", peerName: "Laptop B", connector: "", linkStatus: "connected", orphaned: false,
    remote: {
      id: "worker-abc", nickname: null, repoName: "ItsyBitsy", repoRegistryName: "itsybitsy", repoPath: "/remote/itsybitsy",
      state: "running", agentType: "worker", manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const,
      ...overrides,
    },
  };
}

const remoteHeader: Extract<RemoteEntry, { kind: "remote-repo-header" }> = {
  kind: "remote-repo-header", peerName: "Laptop B", repoName: "Widgets", repoRegistryName: "widgets", agentCount: 2,
  remoteUrl: "git@example.com:org/widgets.git", relPath: "src/widgets", remoteUrlPeer: null,
};

const peerCoordinator: Extract<RemoteEntry, { kind: "remote-coordinator" }> = {
  kind: "remote-coordinator", peerId: "peer-b", peerName: "Laptop B", state: "running",
  linkStatus: "connected", connectedAt: null, lastOkAt: null,
};

/** A local agent with the remote row's id, in a repo of the same registry name. */
function twinAgent(): Agent {
  return makeAgent({ id: "worker-abc", repoPath: "/repos/itsybitsy", repoName: "itsybitsy" });
}

/** A handle context that records every call a handle makes on it. */
function makeCtx(options: { agent?: Agent | null; remote?: RemoteEntry | null; flatList?: FlatEntry[]; rows?: RemoteAgentEntry[]; repos?: RepoEntry[] } = {}) {
  const calls = {
    selectAgent: [] as Agent[],
    selectAgentByKey: [] as string[],
    remoteCommands: [] as Array<[RemoteAgentEntry, unknown]>,
    remotePermissions: [] as Array<[RemoteAgentEntry, unknown]>,
    remoteEsc: [] as RemoteMessageEntry[],
    remoteChanges: [] as Array<[RemoteAgentEntry, RemoteRowChange]>,
    remoteCandidateReads: [] as RemoteAgentEntry[],
    remoteSends: [] as Array<[RemoteEntry, string]>,
    peerAcks: [] as Array<[NonNullable<PendingQuestion["peer"]>, string]>,
    notices: [] as string[],
  };
  const flatList = options.flatList ?? [];
  const rows = options.rows ?? [];
  let dialog: DialogState = null;
  let remoteSelection: RemoteEntry | null = options.remote ?? null;
  let commandOutput = Promise.resolve("check output");
  let permissionRead = Promise.resolve({ canSpawnChildren: true });
  let escSent = Promise.resolve();
  let changeOutcome: Promise<RemoteLifecycleOutcome> = Promise.resolve({ output: "" });
  let candidates: Promise<string[]> = Promise.resolve([]);
  const ctx: HandleCtx = {
    agentTree: {
      selectedAgent: options.agent ?? null,
      selectedRepoHeader: null,
      selectedRepoPath: null,
      isSystemCoordinatorSelected: false,
      flatList,
      unfilteredList: flatList,
      machineName: "studio",
      selectAgent: (agent) => { calls.selectAgent.push(agent); return true; },
      selectAgentByKey: (key) => { calls.selectAgentByKey.push(key); return true; },
      selectByRepoPath: () => true,
      selectSystemCoordinator: () => true,
      remoteAgentRow: (peerId, repo, id) =>
        rows.find((row) => row.peerId === peerId && row.remote.repoRegistryName === repo && row.remote.id === id) ?? null,
      remoteAgentRows: () => rows,
    },
    get remoteSelection() { return remoteSelection; },
    repos: options.repos ?? [],
    peerService: null,
    get dialog() { return dialog; },
    tui: null,
    setNotice: (text) => { calls.notices.push(text); },
    showDialog: (d) => { dialog = d; },
    closeDialog: () => { dialog = null; },
    executeAndRefresh: async (fn) => { await fn(); },
    submitRemoteMessage: async (remote, text) => { calls.remoteSends.push([remote, text]); return true; },
    runRemoteRowCommand: (row, command) => { calls.remoteCommands.push([row, command]); return commandOutput; },
    runRemotePermissions: (row, change) => { calls.remotePermissions.push([row, change]); return permissionRead; },
    runRemoteEsc: (row) => { calls.remoteEsc.push(row); return escSent; },
    runRemoteRowChange: (row, change) => { calls.remoteChanges.push([row, change]); return changeOutcome; },
    readRemoteReassignCandidates: (row) => { calls.remoteCandidateReads.push(row); return candidates; },
    runRemoteSnapshot: async () => { throw new Error("Unexpected remote snapshot"); },
    runRemoteSnapshotNote: async () => { throw new Error("Unexpected remote snapshot note"); },
    acknowledgePeerQuestion: async (peer, id) => { calls.peerAcks.push([peer, id]); },
    pullForRemoteDiff: async () => { throw new Error("Unexpected pull for a remote diff"); },
  };
  return {
    ctx,
    calls,
    setDialog(d: DialogState) { dialog = d; },
    select(entry: RemoteEntry | null) { remoteSelection = entry; },
    scriptCommand(output: Promise<string>) { commandOutput = output; },
    scriptPermissionRead(read: Promise<{ canSpawnChildren: boolean }>) { permissionRead = read; },
    scriptEsc(sent: Promise<void>) { escSent = sent; },
    scriptChange(outcome: Promise<RemoteLifecycleOutcome>) { changeOutcome = outcome; },
    scriptCandidates(read: Promise<string[]>) { candidates = read; },
  };
}

const controls = (): SendDialogControls & { acceptedCalls: number } => {
  const c = {
    acceptedCalls: 0,
    setCancel: () => {},
    setNote: () => {},
    pending: () => {},
    accepted: () => { c.acceptedCalls++; },
  };
  return c;
};

const sorted = (set: ReadonlySet<Capability>) => [...set].sort();

describe("agent handle: labels and keys", () => {
  test("a local agent is named by its id and keyed by this machine's fully qualified id", () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/repos/api", repoName: "api", meta: { nickname: "Builder" } as Agent["meta"] });
    const handle = localAgentHandle(makeCtx().ctx, agent);
    expect(handle.where).toBe("local");
    expect(handle.id).toBe("agent-1");
    expect(handle.label).toBe("agent-1");
    expect(handle.sendLabel).toBe("agent-1");
    expect(handle.key).toBe("studio/api/agent-1");
    expect(handle.name).toBe("Builder");
    expect(handle.sendEsc).toBeFunction();
  });

  test("a remote agent is named <peer>/<repo>/<id> in lifecycle notices and <peer>/<name> in the send dialog", () => {
    const handle = remoteAgentHandle(makeCtx().ctx, remoteRow({ nickname: "Scout" }));
    expect(handle.where).toBe("remote");
    expect(handle.id).toBe("worker-abc");
    expect(handle.label).toBe("Laptop B/itsybitsy/worker-abc");
    expect(handle.sendLabel).toBe("Laptop B/Scout");
    expect(handle.key).toBe("Laptop B/itsybitsy/worker-abc");
    expect(handle.name).toBe("Scout");
    // [Send Esc] reaches the agent through its machine (SPEC §20.4 "Remote Esc").
    expect(handle.sendEsc).toBeFunction();
    expect(remoteAgentHandle(makeCtx().ctx, remoteRow()).name).toBe("worker-abc");
  });
});

describe("agent handle: capability sets", () => {
  test("a local agent has every capability, input included, and refuses nothing with a notice", () => {
    const handle = localAgentHandle(makeCtx().ctx, makeAgent({ id: "agent-1" }));
    expect(sorted(handle.capabilities)).toEqual([...ALL_CAPABILITIES].sort());
    expect(handle.capabilities.has("input")).toBe(true);
    expect(handle.refusal("nuke")).toBeNull();
  });

  test("a remote agent has the remote set, its row actions, ERRORS' keys and the peer lifecycle actions, and refuses the rest as read-only", () => {
    const handle = remoteAgentHandle(makeCtx().ctx, remoteRow());
    expect(sorted(handle.capabilities)).toEqual([
      ...REMOTE_ROW_CAPABILITIES,
      "scroll", "questions", "send", "terminal", "mark", "clear-errors", "kill-orphans",
      "merge", "retire", "pause", "resume", "move", "permissions", "diff", "nickname", "nuke", "reassign", "diff-vs-manager",
      "snapshot",
    ].sort() as Capability[]);
    for (const local of ["input", "worktree", "ghostty", "clone-here"] as const) {
      expect(handle.capabilities.has(local)).toBe(false);
      expect(handle.refusal(local)).toEqual(READ_ONLY);
    }
  });

  test("a remote repo coordinator keeps send, scroll, questions, terminal, mark and ERRORS' keys, but no lifecycle action", () => {
    const handle = remoteAgentHandle(makeCtx().ctx, remoteRow({ agentType: "repo-coordinator" }));
    expect(sorted(handle.capabilities)).toEqual([...REMOTE_ROW_CAPABILITIES, "scroll", "questions", "send", "terminal", "mark", "clear-errors", "kill-orphans"].sort() as Capability[]);
    for (const action of ["merge", "retire", "pause", "resume", "move", "permissions", "diff", "nickname", "nuke", "reassign", "diff-vs-manager", "snapshot"] as const) {
      expect(handle.capabilities.has(action)).toBe(false);
      expect(handle.refusal(action)).toEqual(READ_ONLY);
    }
  });

  test("the effective selection's access: a remote agent's handle, a remote header's, a peer coordinator's, or a local row's", () => {
    expect(sorted(selectedRowAccess(makeCtx({ remote: remoteRow() }).ctx).capabilities))
      .toEqual(sorted(remoteAgentHandle(makeCtx().ctx, remoteRow()).capabilities));
    expect(sorted(selectedRowAccess(makeCtx({ remote: remoteRow({ agentType: "repo-coordinator" }) }).ctx).capabilities))
      .not.toContain("retire");

    const header = selectedRowAccess(makeCtx({ remote: remoteHeader }).ctx);
    expect(sorted(header.capabilities)).toEqual(sorted(REMOTE_REPO_HEADER_ACCESS.capabilities));
    expect(header.capabilities.has("clone-here")).toBe(true);
    expect(header.capabilities.has("send")).toBe(false);
    expect(header.refusal("send")).toEqual(READ_ONLY);

    const coordinator = selectedRowAccess(makeCtx({ remote: peerCoordinator }).ctx);
    expect(sorted(coordinator.capabilities)).toEqual(sorted(PEER_COORDINATOR_ACCESS.capabilities));
    expect(coordinator.refusal("resize")).toEqual({ text: "resize from a local row", kind: "info" });
    expect(coordinator.refusal("mode-jump")).toEqual({ text: "view mode is fixed for remote coordinators", kind: "info" });
    expect(coordinator.refusal("retire")).toEqual(READ_ONLY);

    expect(selectedRowAccess(makeCtx().ctx)).toBe(LOCAL_ROW_ACCESS);
    expect(selectedRowAccess(makeCtx({ agent: makeAgent({ id: "agent-1" }) }).ctx)).toBe(LOCAL_ROW_ACCESS);
  });
});

describe("agent handle: the type boundary", () => {
  test("a remote selection never resolves to the local agent with the same id, and acts only through the peer", async () => {
    const local = twinAgent();
    const row = remoteRow();
    const { ctx, calls } = makeCtx({ agent: local, remote: row, flatList: [makeFlatAgent(local)], rows: [row] });
    const handle = selectedAgentHandle(ctx)!;
    expect(handle.where).toBe("remote");
    expect(handle.key).toBe("Laptop B/itsybitsy/worker-abc");

    await handle.retire();
    await handle.resume();
    expect(calls.remoteCommands).toEqual([[row, { action: "retire" }], [row, { action: "resume" }]]);
    handle.sendEsc!();
    expect(calls.remoteEsc).toEqual([row]);
    expect(handle.select()).toBe(true);
    expect(calls.selectAgentByKey).toEqual(["Laptop B/itsybitsy/worker-abc"]);
    expect(calls.selectAgent).toEqual([]);
  });

  test("a remote-only header or a peer coordinator has no agent handle, even with a local agent in the tree", () => {
    const local = twinAgent();
    for (const remote of [remoteHeader, peerCoordinator]) {
      expect(selectedAgentHandle(makeCtx({ agent: local, remote }).ctx)).toBeNull();
    }
  });

  test("a local selection is the local agent's handle, and it selects that agent", () => {
    const local = twinAgent();
    const { ctx, calls } = makeCtx({ agent: local, rows: [remoteRow()] });
    const handle = selectedAgentHandle(ctx)!;
    expect(handle.where).toBe("local");
    expect(handle.key).toBe("studio/itsybitsy/worker-abc");
    expect(handle.select()).toBe(true);
    expect(calls.selectAgent).toEqual([local]);
    expect(calls.selectAgentByKey).toEqual([]);
    expect(selectedAgentHandle(makeCtx().ctx)).toBeNull();
  });

  test("a question's asker is the agent of the machine that asked, even when the other machine has the same path and id", async () => {
    const local = twinAgent();
    const row = remoteRow({ repoPath: local.repoPath });
    const { ctx, calls } = makeCtx({ flatList: [makeFlatAgent(local)], rows: [row] });
    const base = { agent: "worker-abc", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending" as const, repoPath: local.repoPath };

    const peer = questionAsker(ctx, { ...base, id: "q-peer", peer: { id: "peer-b", name: "Laptop B", repo: "itsybitsy" } });
    expect(peer.label).toBe("Laptop B/worker-abc");
    expect(peer.handle?.where).toBe("remote");
    expect(peer.handle?.key).toBe("Laptop B/itsybitsy/worker-abc");
    expect(await peer.acknowledge!()).toBeUndefined();
    expect(calls.peerAcks).toEqual([[{ id: "peer-b", name: "Laptop B", repo: "itsybitsy" }, "q-peer"]]);

    const mine = questionAsker(ctx, { ...base, id: "q-local" });
    expect(mine.label).toBe("worker-abc");
    expect(mine.handle?.where).toBe("local");
    expect(mine.handle?.key).toBe("studio/itsybitsy/worker-abc");
    expect(mine.acknowledge).toBeFunction();
  });

  test("an asker missing from the tree has no handle; a peer's question is still acknowledged on its machine", async () => {
    const { ctx, calls } = makeCtx();
    const base = { agent: "worker-abc", question: "?", timestamp: "2026-01-01T00:00:00Z", status: "pending" as const, repoPath: "/repos/itsybitsy" };
    const local = questionAsker(ctx, { ...base, id: "q-local" });
    expect(local.handle).toBeNull();
    expect(local.acknowledge).toBeNull();

    const peer = questionAsker(ctx, { ...base, id: "q-peer", peer: { id: "peer-b", name: "Laptop B", repo: "itsybitsy" } });
    expect(peer.handle).toBeNull();
    await peer.acknowledge!();
    expect(calls.peerAcks.map(([, id]) => id)).toEqual(["q-peer"]);
  });
});

describe("remote agent handle: peer requests", () => {
  test("pause is refused on a row its peer reports stopped", () => {
    expect(remoteAgentHandle(makeCtx().ctx, remoteRow()).canPause).toBe(true);
    expect(remoteAgentHandle(makeCtx().ctx, remoteRow({ state: "stopped" })).canPause).toBe(false);
    expect(localAgentHandle(makeCtx().ctx, makeAgent({ id: "a", state: "stopped" })).canPause).toBe(false);
    expect(localAgentHandle(makeCtx().ctx, makeAgent({ id: "a", state: "running", archived: true })).canPause).toBe(false);
    expect(localAgentHandle(makeCtx().ctx, makeAgent({ id: "a", state: "running" })).canPause).toBe(true);
  });

  test("a result may open its dialog only while the row stays selected and no other dialog is open", () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    expect(handle.canOpenResult()).toBe(true);
    // The same row, read again from the tree, is still the selection.
    fixture.select(remoteRow());
    expect(handle.canOpenResult()).toBe(true);
    fixture.select(remoteRow({ id: "worker-other" }));
    expect(handle.canOpenResult()).toBe(false);
    fixture.select(peerCoordinator);
    expect(handle.canOpenResult()).toBe(false);
    fixture.select(row);
    fixture.setDialog({ type: "help", lines: ["help"] });
    expect(handle.canOpenResult()).toBe(false);
    // A local result opens whatever happened meanwhile, as before Phase 6.
    expect(localAgentHandle(fixture.ctx, makeAgent({ id: "a" })).canOpenResult()).toBe(true);
  });

  test("the merge check asks the peer and returns its output; merge sends the keep choice", async () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    expect(await handle.mergeCheck()).toBe("check output");
    expect(fixture.calls.remoteCommands).toEqual([[row, { action: "merge", checkOnly: true }]]);
    await handle.merge(true);
    expect(fixture.calls.remoteCommands.at(-1)).toEqual([row, { action: "merge", keep: true }]);
  });

  test("the permission read returns the peer's capability; a failed read shows its reason", async () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    expect(await handle.readSpawnCapability()).toBe(true);
    expect(fixture.calls.remotePermissions).toEqual([[row, {}]]);

    fixture.scriptPermissionRead(Promise.reject(new Error("Remote permissions are unavailable")));
    expect(await handle.readSpawnCapability()).toBeNull();
    expect(fixture.calls.notices).toEqual(["Remote permissions are unavailable"]);
  });

  test("a permission change reports the peer's answer as the local dialog's outcome", async () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    fixture.scriptPermissionRead(Promise.resolve({ canSpawnChildren: false, notifyError: "agent offline" } as { canSpawnChildren: boolean }));
    expect(await handle.changePermission({ allow: "Bash(ls:*)" })).toEqual({ ok: true, notifyError: "agent offline" });
    expect(fixture.calls.remotePermissions).toEqual([[row, { allow: "Bash(ls:*)" }]]);
    fixture.scriptPermissionRead(Promise.reject(new Error("Already in allow list")));
    expect(await handle.changePermission({ canSpawnChildren: true })).toEqual({ ok: false, error: "Already in allow list" });
  });

  test("[Send Esc] closes the dialog, asks the agent's machine, and names the agent as the send dialog does", async () => {
    const row = remoteRow({ nickname: "Scout" });
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    fixture.setDialog({ type: "help", lines: ["the send dialog"] });
    const sent = Promise.withResolvers<void>();
    fixture.scriptEsc(sent.promise);
    handle.sendEsc!();
    expect(fixture.ctx.dialog).toBeNull();
    expect(fixture.calls.remoteEsc).toEqual([row]);
    expect(fixture.calls.notices).toEqual([]);
    sent.resolve();
    await Bun.sleep(0);
    expect(fixture.calls.notices).toEqual(["Sent Esc to Laptop B/Scout"]);

    fixture.scriptEsc(Promise.reject(new Error("No active tmux session")));
    handle.sendEsc!();
    await Bun.sleep(0);
    expect(fixture.calls.notices.at(-1)).toBe("Failed to send Esc to Laptop B/Scout: No active tmux session");
    expect(fixture.calls.remoteEsc).toEqual([row, row]);
  });

  test("diff, diff vs manager and terminal refuse at once without a peer service", () => {
    const { ctx, calls } = makeCtx();
    const handle = remoteAgentHandle(ctx, remoteRow());
    expect(() => handle.diffDirectory()).toThrow("Remote diffs are unavailable");
    expect(() => handle.diffVsManager()).toThrow("Remote diffs are unavailable");
    expect(handle.openTerminal()).toBe(false);
    expect(calls.notices).toHaveLength(1);
  });

  // Plan Phase 10.
  test("N, ! and r make their change on the agent's machine and show the local notices, naming it <peer>/<repo>/<id>", async () => {
    const row = remoteRow({ nickname: "Scout" });
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    expect(handle.nickname).toBe("Scout");
    await handle.setNickname("ranger");
    await handle.setNickname(null);
    await handle.reassign("lead");
    await handle.reassign(null);
    expect(fixture.calls.remoteChanges).toEqual([
      [row, { action: "nickname", nickname: "ranger" }],
      [row, { action: "nickname", nickname: null }],
      [row, { action: "reassign", manager: "lead" }],
      [row, { action: "reassign", manager: null }],
    ]);
    expect(fixture.calls.notices).toEqual([
      'Nicknamed Laptop B/itsybitsy/worker-abc "ranger"',
      "Cleared nickname for Laptop B/itsybitsy/worker-abc",
      "Reassigned Laptop B/itsybitsy/worker-abc → lead",
      "Reassigned Laptop B/itsybitsy/worker-abc → root",
    ]);
    // A nuke's reply output is its teardown warnings: the local warnings dialog.
    fixture.scriptChange(Promise.resolve({ output: "Could not remove the worktree" }));
    await handle.nuke();
    expect(fixture.calls.remoteChanges.at(-1)).toEqual([row, { action: "nuke" }]);
    expect(fixture.calls.notices.at(-1)).toBe("Nuked Laptop B/itsybitsy/worker-abc");
    expect(fixture.ctx.dialog).toEqual({ type: "cleanup-warnings", text: "Nuked Laptop B/itsybitsy/worker-abc\n\nCould not remove the worktree", offset: 0 });
  });

  test("a refused or failed change is the local `… failed: <reason>` notice", async () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    for (const [run, notice] of [
      [() => handle.setNickname("x"), "Nickname failed: Remote coordinators are read-only"],
      [() => handle.nuke(), "Nuke failed: Remote coordinators are read-only"],
      [() => handle.reassign("lead"), "Reassign failed: Remote coordinators are read-only"],
    ] as const) {
      fixture.scriptChange(Promise.reject(new Error("Remote coordinators are read-only")));
      await run();
      expect(fixture.calls.notices.at(-1)).toBe(notice);
    }
    expect(fixture.ctx.dialog).toBeNull();
  });

  test("r hands the peer's candidates to the picker once it answers; a failed read shows its reason and hands nothing", async () => {
    const row = remoteRow();
    const fixture = makeCtx({ remote: row });
    const handle = remoteAgentHandle(fixture.ctx, row);
    const opened: (readonly string[])[] = [];
    const read = Promise.withResolvers<string[]>();
    fixture.scriptCandidates(read.promise);
    handle.reassignCandidates((candidates) => opened.push(candidates));
    expect(fixture.calls.remoteCandidateReads).toEqual([row]);
    expect(opened).toEqual([]);
    read.resolve(["lead", "manager-def"]);
    await Bun.sleep(0);
    expect(opened).toEqual([["lead", "manager-def"]]);

    fixture.scriptCandidates(Promise.reject(new Error("Laptop B is disconnected")));
    handle.reassignCandidates((candidates) => opened.push(candidates));
    await Bun.sleep(0);
    expect(opened).toHaveLength(1);
    expect(fixture.calls.notices).toEqual(["Laptop B is disconnected"]);
  });

  test("a local agent's candidates are the tree's rows by the shared rule, handed over before reassignCandidates returns", () => {
    const agent = makeAgent({ id: "agent-1", repoPath: "/repos/api", repoName: "api" });
    const lead = makeAgent({ id: "lead", repoPath: "/repos/api", repoName: "api" });
    const worker = makeAgent({ id: "helper", repoPath: "/repos/api", repoName: "api", meta: { worker: true } as Agent["meta"] });
    const other = makeAgent({ id: "elsewhere", repoPath: "/repos/web", repoName: "web" });
    const { ctx, calls } = makeCtx({ flatList: [agent, lead, worker, other].map((a) => makeFlatAgent(a)) });
    const handle = localAgentHandle(ctx, agent);
    let opened: readonly string[] | null = null;
    handle.reassignCandidates((candidates) => { opened = candidates; });
    expect(opened as readonly string[] | null).toEqual(["lead"]);
    expect(calls.remoteCandidateReads).toEqual([]);
  });
});

describe("remote row handle", () => {
  test("a remote agent's row: its handle, which takes messages, and its repo for New Agent with this machine's repo of that name", async () => {
    const localRepo: RepoEntry = { name: "ItsyBitsy", path: "/repos/itsybitsy" } as RepoEntry;
    const row = remoteRow();
    const { ctx, calls } = makeCtx({ remote: row, repos: [localRepo] });
    const remote = selectedRemoteRow(ctx)!;
    expect(remote.agent?.key).toBe("Laptop B/itsybitsy/worker-abc");
    expect(remote.recipient).toBe(remote.agent);
    expect(remote.newAgentRepo).toEqual({ local: localRepo, registryName: "itsybitsy", displayName: "ItsyBitsy" });
    expect(remote.cloneSource).toBeNull();

    const c = controls();
    await remote.recipient!.send("hello", c);
    expect(calls.remoteSends).toEqual([[row, "hello"]]);
    expect(c.acceptedCalls).toBe(1);

    // Not registered here: the form offers only the peers, under the peer's display name.
    expect(selectedRemoteRow(makeCtx({ remote: row }).ctx)!.newAgentRepo)
      .toEqual({ local: null, registryName: "itsybitsy", displayName: "ItsyBitsy" });
  });

  test("a remote-only header: no agent and no recipient, its repo for New Agent, and itself as Clone here's source", () => {
    const remote = selectedRemoteRow(makeCtx({ remote: remoteHeader }).ctx)!;
    expect(remote.agent).toBeNull();
    expect(remote.recipient).toBeNull();
    expect(remote.newAgentRepo).toEqual({ local: null, registryName: "widgets", displayName: "Widgets" });
    expect(remote.cloneSource).toBe(remoteHeader);
  });

  test("a peer coordinator: a recipient named <peer>/@system, and nothing else", async () => {
    const { ctx, calls } = makeCtx({ remote: peerCoordinator });
    const remote = selectedRemoteRow(ctx)!;
    expect(remote.agent).toBeNull();
    expect(remote.newAgentRepo).toBeNull();
    expect(remote.cloneSource).toBeNull();
    expect(remote.recipient?.sendLabel).toBe("Laptop B/@system");
    expect(remote.recipient?.sendEsc).toBeFunction();
    await remote.recipient!.send("status?", controls());
    expect(calls.remoteSends).toEqual([[peerCoordinator, "status?"]]);
  });

  test("a local row or no selection has no remote row", () => {
    expect(selectedRemoteRow(makeCtx().ctx)).toBeNull();
    expect(selectedRemoteRow(makeCtx({ agent: makeAgent({ id: "agent-1" }) }).ctx)).toBeNull();
  });
});
