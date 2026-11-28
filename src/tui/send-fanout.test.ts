import { describe, expect, test } from "bun:test";
import { buildAgentTree, flattenAgentTree, type Agent, type RemoteEntry } from "../agents";
import { PeerErrorReply, SEND_UNKNOWN, type RemoteAgent } from "../peers/peer-link";
import type { PeerLinkState } from "../peers/poller";
import { makeAgent } from "../test-utils";
import { AgentTreeComponent } from "./agent-tree";
import {
  FANOUT_BUSY_PAUSE_MS, FanOutLedger, fanOutNotice, fanOutRecipients, localRecipient, MAX_FANOUT_TRIES, noRecipientsNotice,
  PendingFanOut, remoteRecipient, startFanOut, type FanOutDeps, type FanOutRecipient, type FanOutTransfer, type LocalRecipient,
  type RecipientSources, type RemoteRecipient,
} from "./send-fanout";

type RemoteAgentEntry = Extract<RemoteEntry, { kind: "remote-agent" }>;

const PEER_A = "a1".repeat(32);
const PEER_B = "b2".repeat(32);
const PEER_C = "c3".repeat(32);

function remoteAgent(id: string, overrides: Partial<RemoteAgent> = {}): RemoteAgent {
  return { id, nickname: null, repoName: "alpha", repoRegistryName: "alpha", repoPath: "/r/alpha", state: "running",
    agentType: "worker", manager: null, createdEpoch: 1, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, paths: { allowRead: [], allowWrite: [], deny: [] }, ...overrides };
}

function link(id: string, name: string, agents: RemoteAgent[], connected = true): PeerLinkState {
  const repos = [...new Set(agents.map((a) => a.repoRegistryName))]
    .map((registryName) => ({ registryName, displayName: registryName, remoteUrl: null, relPath: null }));
  return { id, name, connected, connectedAt: connected ? 1 : null, lastOkAt: 1, coordinator: null,
    lastError: connected ? null : "link lost", repos, agents, questions: [] };
}

function row(peerId: string, peerName: string, id: string, repo = "alpha"): RemoteAgentEntry {
  return { kind: "remote-agent", peerId, peerName, remote: remoteAgent(id, { repoRegistryName: repo, repoName: repo }),
    connector: "", linkStatus: "connected", orphaned: false };
}

function local(id: string, repo = "alpha", overrides: Partial<Agent> = {}): Agent {
  return makeAgent({ id, state: "running", repoName: repo, repoPath: `/repos/${repo}`, ...overrides });
}

/** A tree with this machine's agents and the peers' links, as the dashboard holds them. */
function treeOf(agents: Agent[], links: PeerLinkState[] = []): AgentTreeComponent {
  const tree = new AgentTreeComponent();
  tree.machineName = "studio";
  const repos = ["alpha", "beta"].map((name) => ({ name, path: `/repos/${name}` }));
  tree.setFlatList(flattenAgentTree(buildAgentTree(agents), repos));
  tree.setPeerLinks(links);
  return tree;
}

function sourcesOf(tree: AgentTreeComponent): RecipientSources {
  return { flatList: tree.flatList, machineName: tree.machineName, remoteRows: tree.remoteAgentRows() };
}

/** Run timers, and the microtasks they start, by hand. */
function fakeTimers() {
  const timers: { ms: number; fn: () => void; cleared: boolean }[] = [];
  return {
    timers,
    setTimer(ms: number, fn: () => void) {
      const timer = { ms, fn, cleared: false };
      timers.push(timer);
      return () => { timer.cleared = true; };
    },
    /** Live timers. */
    pending: () => timers.filter((t) => !t.cleared),
    fireAll() {
      for (const timer of timers.splice(0)) if (!timer.cleared) timer.fn();
    },
  };
}

/** One send the test settles by hand. */
interface Call<R> {
  recipient: R;
  transfer: FanOutTransfer;
  resolve(): void;
  reject(err: unknown): void;
  /** Fire onSent: the request is written; an abort now leaves the outcome unknown. */
  written(): void;
}

/**
 * Sends that wait for the test. An abort rejects a remote send with its
 * reason before the write, and with SEND_UNKNOWN after it, as requestSend does.
 */
function fakeSends() {
  const remote: Call<RemoteRecipient>[] = [];
  const localCalls: Call<LocalRecipient>[] = [];
  const deps = (timer: ReturnType<typeof fakeTimers>, onChange?: () => void): FanOutDeps => ({
    sendLocal(recipient) {
      const d = Promise.withResolvers<boolean>();
      localCalls.push({ recipient, transfer: undefined as never, resolve: () => d.resolve(true), reject: () => d.resolve(false), written: () => {} });
      return d.promise;
    },
    sendRemote(recipient, transfer) {
      const d = Promise.withResolvers<void>();
      let sent = false;
      transfer.signal.addEventListener("abort", () => d.reject(sent ? new Error(SEND_UNKNOWN) : transfer.signal.reason), { once: true });
      remote.push({ recipient, transfer, resolve: d.resolve, reject: d.reject, written: () => { sent = true; transfer.onSent(); } });
      return d.promise;
    },
    setTimer: timer.setTimer,
    onChange,
  });
  return { remote, local: localCalls, deps };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const busy = () => new PeerErrorReply("busy, try again");

describe("who each choice reaches", () => {
  test("local: every non-archived agent with a tmux session, in every repo, whatever V and Favorites show", () => {
    const stopped = local("stopped-but-live", "beta", { state: "stopped" });
    const agents = [local("one"), local("two", "beta"), stopped, local("archived", "alpha", { archived: true }),
      local("no-session", "alpha", { meta: { ...local("x").meta, tmux_session: "" } })];
    const tree = treeOf(agents);
    const expected = ["local:studio/alpha/one", "local:studio/beta/stopped-but-live", "local:studio/beta/two"];
    expect(fanOutRecipients("local", sourcesOf(tree)).map((r) => r.key).sort()).toEqual(expected);

    tree.setRepoFilter("running-only");
    tree.setFavoritesOnly(true);
    expect(tree.visibleList.some((f) => f.kind === "agent")).toBe(false);
    expect(fanOutRecipients("local", sourcesOf(tree)).map((r) => r.key).sort()).toEqual(expected);
  });

  test("remote: every non-stopped agent of a connected peer, in every repo, whatever V and Favorites show", () => {
    const tree = treeOf([], [
      link(PEER_A, "Laptop", [remoteAgent("live"), remoteAgent("idle", { state: "waiting", repoRegistryName: "beta", repoName: "beta" }),
        remoteAgent("done", { state: "stopped" }), remoteAgent("coord", { agentType: "repo-coordinator" })]),
      link(PEER_B, "Desk", [remoteAgent("away")], false),
    ]);
    const expected = [`remote:${PEER_A}/alpha/live`, `remote:${PEER_A}/beta/idle`];
    expect(fanOutRecipients("remote", sourcesOf(tree)).map((r) => r.key).sort()).toEqual(expected);
    expect(fanOutRecipients("remote", sourcesOf(tree)).map((r) => r.label).sort()).toEqual(["Laptop/alpha/live", "Laptop/beta/idle"]);

    tree.setRepoFilter("running-only");
    tree.setFavoritesOnly(true);
    expect(tree.visibleList.some((f) => f.kind === "remote-agent")).toBe(false);
    expect(fanOutRecipients("remote", sourcesOf(tree)).map((r) => r.key).sort()).toEqual(expected);
  });

  test("all: the local recipients, then the remote ones", () => {
    const tree = treeOf([local("mine")], [link(PEER_A, "Laptop", [remoteAgent("theirs")])]);
    expect(fanOutRecipients("all", sourcesOf(tree)).map((r) => `${r.kind} ${r.label}`)).toEqual(["local mine", "remote Laptop/alpha/theirs"]);
  });

  test("the same bare id in two repos, on two peers, and on a peer named like this machine: distinct recipients and ledger entries", () => {
    const tree = treeOf([local("dup"), local("dup", "beta")], [
      link(PEER_A, "Laptop", [remoteAgent("dup")]),
      link(PEER_B, "Desk", [remoteAgent("dup")]),
      link(PEER_C, "studio", [remoteAgent("dup")]),
    ]);
    const recipients = fanOutRecipients("all", sourcesOf(tree));
    expect(recipients.map((r) => r.key)).toEqual([
      "local:studio/alpha/dup", "local:studio/beta/dup",
      `remote:${PEER_A}/alpha/dup`, `remote:${PEER_B}/alpha/dup`, `remote:${PEER_C}/alpha/dup`,
    ]);
    // The peer named "studio" has the local agent's label, but not its key.
    expect(recipients.map((r) => r.label)).toEqual(["dup", "dup", "Laptop/alpha/dup", "Desk/alpha/dup", "studio/alpha/dup"]);

    const ledger = new FanOutLedger();
    ledger.useDraft("hi");
    ledger.record(recipients[0]!, "accepted");
    ledger.record(recipients[4]!, "unknown");
    expect(ledger.unsent(recipients).map((r) => r.key)).toEqual(recipients.slice(1, 4).map((r) => r.key));
  });

  test("the agents Phase 11 brought back to the tree are recipients, a repo coordinator never, on both machines", () => {
    // A manager cycle, a self-managed agent, and a coordinator's child and grandchild.
    const shapes: [string, string | null, string?][] = [
      ["cyc-a", "cyc-b"], ["cyc-b", "cyc-c"], ["cyc-c", "cyc-a"], ["self", "self"],
      ["coord", null, "repo-coordinator"], ["kid", "coord"], ["grandkid", "kid"],
    ];
    const agents = shapes.map(([id, manager, agentType]) => {
      const agent = local(id);
      agent.meta = { ...agent.meta, manager, ...(agentType ? { agentType } : {}) };
      return agent;
    });
    const remote = shapes.map(([id, manager, agentType]) => remoteAgent(id, { manager, agentType: agentType ?? "worker" }));
    const tree = treeOf(agents, [link(PEER_A, "Laptop", remote)]);
    const ids = ["cyc-a", "cyc-b", "cyc-c", "grandkid", "kid", "self"];
    const keys = (choice: "local" | "remote") => fanOutRecipients(choice, sourcesOf(tree)).map((r) => r.key).sort();
    expect(keys("local")).toEqual(ids.map((id) => `local:studio/alpha/${id}`));
    expect(keys("remote")).toEqual(ids.map((id) => `remote:${PEER_A}/alpha/${id}`));
  });

  test("a peer that reports one agent twice is one recipient", () => {
    const tree = treeOf([], [link(PEER_A, "Laptop", [remoteAgent("twice"), remoteAgent("twice")])]);
    expect(fanOutRecipients("remote", sourcesOf(tree)).map((r) => r.key)).toEqual([`remote:${PEER_A}/alpha/twice`]);
  });

  test("an empty set, per choice, and what the notice says", () => {
    const nobody = treeOf([local("archived", "alpha", { archived: true })], [link(PEER_A, "Laptop", [remoteAgent("off", { state: "stopped" })])]);
    for (const choice of ["all", "local", "remote"] as const) expect(fanOutRecipients(choice, sourcesOf(nobody))).toEqual([]);
    expect(noRecipientsNotice("all")).toBe("No active agents to send to");
    expect(noRecipientsNotice("local")).toBe("No active agents to send to");
    expect(noRecipientsNotice("remote")).toBe("No remote agents to send to");

    const localOnly = treeOf([local("mine")]);
    expect(fanOutRecipients("remote", sourcesOf(localOnly))).toEqual([]);
    expect(fanOutRecipients("all", sourcesOf(localOnly)).length).toBe(1);
  });
});

describe("the ledger and the notice", () => {
  const a = localRecipient("studio", local("a"));
  const b = localRecipient("studio", local("b"));
  const r = remoteRecipient(row(PEER_A, "Laptop", "r"));
  const s = remoteRecipient(row(PEER_A, "Laptop", "s"));

  test("a retry of the same draft skips the accepted and the unknown; an edited draft goes to everyone", () => {
    const ledger = new FanOutLedger();
    ledger.useDraft("hello");
    ledger.record(a, "accepted");
    ledger.record(b, "failed");
    ledger.record(r, "unknown");
    ledger.record(s, "cancelled");
    expect(ledger.unsent([a, b, r, s])).toEqual([b, s]);
    ledger.useDraft("hello");
    expect(ledger.unsent([a, b, r, s])).toEqual([b, s]);
    ledger.useDraft("hello!");
    expect(ledger.unsent([a, b, r, s])).toEqual([a, b, r, s]);
    expect(ledger.outcome(a.key)).toBeUndefined();
  });

  test("the notice: accepted and unknown over the draft, failed and cancelled for this round", () => {
    const ledger = new FanOutLedger();
    ledger.useDraft("hello");
    expect(fanOutNotice(ledger)).toEqual({ text: "Sent to 0 agents (0 local, 0 remote)", kind: "info" });
    ledger.record(a, "accepted");
    ledger.record(r, "accepted");
    ledger.record(b, "accepted");
    expect(fanOutNotice(ledger, { failed: 0, cancelled: 0 })).toEqual({ text: "Sent to 3 agents (2 local, 1 remote)", kind: "info" });
    expect(fanOutNotice(ledger, { failed: 2, cancelled: 0 })).toEqual({ text: "Sent to 3 agents (2 local, 1 remote), 2 failed", kind: "error" });
    expect(fanOutNotice(ledger, { failed: 0, cancelled: 1 })).toEqual({ text: "Sent to 3 agents (2 local, 1 remote), 1 cancelled", kind: "error" });
    ledger.record(s, "unknown");
    expect(fanOutNotice(ledger, { failed: 1, cancelled: 1 })).toEqual({
      text: "Sent to 3 agents (2 local, 1 remote), 1 failed, 1 cancelled, 1 unknown — check Laptop/alpha/s…", kind: "error",
    });
    // No round (every recipient already in the ledger): the unknown one still shows.
    expect(fanOutNotice(ledger)).toEqual({ text: "Sent to 3 agents (2 local, 1 remote), 1 unknown — check Laptop/alpha/s…", kind: "error" });
  });
});

describe("dispatch", () => {
  test("local recipients are sent one after another, in order", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const ledger = new FanOutLedger();
    ledger.useDraft("hi");
    const [x, y] = [localRecipient("studio", local("x")), localRecipient("studio", local("y"))];
    const round = startFanOut([x, y], ledger, sends.deps(timer));
    expect(sends.local.map((c) => c.recipient.label)).toEqual(["x"]);
    sends.local[0]!.resolve();
    await tick();
    expect(sends.local.map((c) => c.recipient.label)).toEqual(["x", "y"]);
    sends.local[1]!.reject(new Error("queue refused"));
    expect(await round.done).toEqual({ accepted: 1, failed: 1, cancelled: 0, unknown: 0 });
    expect([ledger.outcome(x.key), ledger.outcome(y.key)]).toEqual(["accepted", "failed"]);
  });

  test("a throwing local send is failed", async () => {
    const ledger = new FanOutLedger();
    const x = localRecipient("studio", local("x"));
    const round = startFanOut([x], ledger, { ...fakeSends().deps(fakeTimers()), sendLocal: () => Promise.reject(new Error("boom")) });
    expect(await round.done).toEqual({ accepted: 0, failed: 1, cancelled: 0, unknown: 0 });
  });

  test("one request at a time per peer, at most two peers at once, local recipients alongside", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const recipients: FanOutRecipient[] = [
      localRecipient("studio", local("mine")),
      remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_B, "Desk", "b1")),
      remoteRecipient(row(PEER_A, "Laptop", "a2")), remoteRecipient(row(PEER_C, "Mini", "c1")),
    ];
    const round = startFanOut(recipients, new FanOutLedger(), sends.deps(timer));
    expect(sends.local.length).toBe(1);
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/a1", "Desk/alpha/b1"]);

    sends.remote[0]!.resolve();
    await tick();
    // Laptop's next one; Mini waits for a free peer slot.
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/a1", "Desk/alpha/b1", "Laptop/alpha/a2"]);
    sends.remote[1]!.resolve();
    await tick();
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/a1", "Desk/alpha/b1", "Laptop/alpha/a2", "Mini/alpha/c1"]);

    sends.remote[2]!.resolve();
    sends.remote[3]!.resolve();
    sends.local[0]!.resolve();
    expect(await round.done).toEqual({ accepted: 5, failed: 0, cancelled: 0, unknown: 0 });
  });

  test("busy goes back to the end of its peer's queue, waits out the pause, and fails after the last try", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const ledger = new FanOutLedger();
    const [p, q] = [remoteRecipient(row(PEER_A, "Laptop", "p")), remoteRecipient(row(PEER_A, "Laptop", "q"))];
    const round = startFanOut([p, q], ledger, sends.deps(timer));
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/p"]);

    sends.remote[0]!.reject(busy());
    await tick();
    // The peer's other queued recipient goes first, while p pauses.
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/p", "Laptop/alpha/q"]);
    expect(timer.pending().map((t) => t.ms)).toEqual([FANOUT_BUSY_PAUSE_MS]);
    sends.remote[1]!.resolve();
    await tick();
    // Nothing else is queued: p is not tried again until its pause ends.
    expect(sends.remote.length).toBe(2);
    expect(round.progress()).toMatchObject({ done: 1, total: 2 });

    timer.fireAll();
    await tick();
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/p", "Laptop/alpha/q", "Laptop/alpha/p"]);
    sends.remote[2]!.reject(busy());
    await tick();
    expect(sends.remote.length).toBe(3);
    timer.fireAll();
    await tick();
    expect(sends.remote.length).toBe(MAX_FANOUT_TRIES + 1);
    sends.remote[3]!.reject(busy());
    // The third try's busy is final: no pause, no fourth try.
    expect(await round.done).toEqual({ accepted: 1, failed: 1, cancelled: 0, unknown: 0 });
    expect(timer.pending()).toEqual([]);
    expect(sends.remote.filter((c) => c.recipient === p).length).toBe(MAX_FANOUT_TRIES);
    expect(ledger.outcome(p.key)).toBe("failed");
  });

  test("contention with a single send in flight to the same peer: busy, then accepted once it ends", async () => {
    const timer = fakeTimers();
    let singleInFlight = true;
    const tries: string[] = [];
    const deps: FanOutDeps = {
      sendLocal: () => Promise.resolve(true),
      // The receiver allows one attachment transfer per peer.
      sendRemote: async (recipient) => {
        tries.push(recipient.label);
        if (singleInFlight) throw busy();
      },
      setTimer: timer.setTimer,
    };
    const round = startFanOut([remoteRecipient(row(PEER_A, "Laptop", "p"))], new FanOutLedger(), deps, 10);
    await tick();
    expect(tries).toEqual(["Laptop/alpha/p"]);
    singleInFlight = false;
    timer.fireAll();
    expect(await round.done).toEqual({ accepted: 1, failed: 0, cancelled: 0, unknown: 0 });
    expect(tries).toEqual(["Laptop/alpha/p", "Laptop/alpha/p"]);
  });

  test("the outcomes together; a retry resends only the failed one, an edited draft goes to everyone", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const ledger = new FanOutLedger();
    const mine = localRecipient("studio", local("mine"));
    const refused = remoteRecipient(row(PEER_A, "Laptop", "refused"));
    const lost = remoteRecipient(row(PEER_B, "Desk", "lost"));
    const all = [mine, refused, lost];

    ledger.useDraft("ship it");
    const first = startFanOut(ledger.unsent(all), ledger, sends.deps(timer));
    sends.local[0]!.resolve();
    sends.remote[0]!.reject(new PeerErrorReply("agent not found"));
    // The acknowledgement is lost after FIN.
    sends.remote[1]!.written();
    sends.remote[1]!.reject(new Error(SEND_UNKNOWN));
    const summary = await first.done;
    expect(summary).toEqual({ accepted: 1, failed: 1, cancelled: 0, unknown: 1 });
    expect(fanOutNotice(ledger, summary)).toEqual({
      text: "Sent to 1 agents (1 local, 0 remote), 1 failed, 1 unknown — check Desk/alpha/lost…", kind: "error",
    });

    ledger.useDraft("ship it");
    expect(ledger.unsent(all)).toEqual([refused]);
    const retry = startFanOut(ledger.unsent(all), ledger, sends.deps(timer));
    expect(sends.remote.map((c) => c.recipient.label)).toEqual(["Laptop/alpha/refused", "Desk/alpha/lost", "Laptop/alpha/refused"]);
    expect(sends.local.length).toBe(1);
    sends.remote[2]!.resolve();
    const again = await retry.done;
    expect(fanOutNotice(ledger, again)).toEqual({ text: "Sent to 2 agents (1 local, 1 remote), 1 unknown — check Desk/alpha/lost…", kind: "error" });

    ledger.useDraft("ship it now");
    expect(ledger.unsent(all)).toEqual(all);
  });

  test("cancel before any write: queued and in-flight unwritten ones are cancelled; a local send in flight runs to its outcome", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const ledger = new FanOutLedger();
    const recipients: FanOutRecipient[] = [
      localRecipient("studio", local("first")), localRecipient("studio", local("second")),
      remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_A, "Laptop", "a2")),
    ];
    const round = startFanOut(recipients, ledger, sends.deps(timer));
    expect(round.cancellable).toBe(true);
    expect(round.waitingFor).toBeNull();
    round.cancel();
    expect(round.cancellable).toBe(false);
    expect(sends.remote[0]!.transfer.signal.aborted).toBe(true);
    sends.local[0]!.resolve();
    expect(await round.done).toEqual({ accepted: 1, failed: 0, cancelled: 3, unknown: 0 });
    expect(sends.local.length).toBe(1);
    expect(sends.remote.length).toBe(1);
    expect(ledger.unsent(recipients).map((r) => r.label)).toEqual(["second", "Laptop/alpha/a1", "Laptop/alpha/a2"]);
  });

  test("cancel after a write: the written one runs to its outcome, and names its peer while it waits", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const recipients = [remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_A, "Laptop", "a2")),
      remoteRecipient(row(PEER_B, "Desk", "b1"))];
    const round = startFanOut(recipients, new FanOutLedger(), sends.deps(timer));
    sends.remote[0]!.written();
    expect(round.waitingFor).toBe("Laptop");
    expect(round.cancellable).toBe(true);
    round.cancel();
    expect(sends.remote[0]!.transfer.signal.aborted).toBe(false);
    expect(sends.remote[1]!.transfer.signal.aborted).toBe(true);
    expect(round.cancellable).toBe(false);
    await tick();
    // Nothing left to cancel; the written one still waits for Laptop.
    expect(round.waitingFor).toBe("Laptop");
    expect(round.progress()).toMatchObject({ done: 2, total: 3 });
    sends.remote[0]!.resolve();
    expect(await round.done).toEqual({ accepted: 1, failed: 0, cancelled: 2, unknown: 0 });
    expect(round.waitingFor).toBeNull();
  });

  test("cancel during the busy pause cancels the pausing recipient and clears its timer", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const round = startFanOut([remoteRecipient(row(PEER_A, "Laptop", "p"))], new FanOutLedger(), sends.deps(timer));
    sends.remote[0]!.reject(busy());
    await tick();
    expect(round.cancellable).toBe(true);
    round.cancel();
    expect(await round.done).toEqual({ accepted: 0, failed: 0, cancelled: 1, unknown: 0 });
    expect(timer.pending()).toEqual([]);
  });

  test("progress: recipients done of this round, and attachment bytes across the remote sends", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    let changes = 0;
    const recipients: FanOutRecipient[] = [localRecipient("studio", local("mine")),
      remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_B, "Desk", "b1"))];
    const round = startFanOut(recipients, new FanOutLedger(), sends.deps(timer, () => changes++), 100);
    expect(round.progress()).toEqual({ done: 0, total: 3, bytes: 0, totalBytes: 200 });
    sends.remote[0]!.transfer.onProgress(40);
    sends.remote[1]!.transfer.onProgress(100);
    expect(round.progress()).toEqual({ done: 0, total: 3, bytes: 140, totalBytes: 200 });
    const before = changes;
    sends.remote[1]!.resolve();
    sends.local[0]!.resolve();
    await tick();
    expect(changes).toBeGreaterThan(before);
    expect(round.progress()).toEqual({ done: 2, total: 3, bytes: 140, totalBytes: 200 });
    // A late callback from an ended try changes nothing.
    sends.remote[1]!.transfer.onProgress(7);
    expect(round.progress().bytes).toBe(140);
    sends.remote[0]!.transfer.onProgress(100);
    sends.remote[0]!.resolve();
    await round.done;
    expect(round.progress()).toEqual({ done: 3, total: 3, bytes: 200, totalBytes: 200 });
  });

  test("a busy retry starts its bytes again", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const round = startFanOut([remoteRecipient(row(PEER_A, "Laptop", "p"))], new FanOutLedger(), sends.deps(timer), 50);
    sends.remote[0]!.transfer.onProgress(10);
    sends.remote[0]!.reject(busy());
    await tick();
    expect(round.progress()).toEqual({ done: 0, total: 1, bytes: 0, totalBytes: 50 });
    timer.fireAll();
    await tick();
    sends.remote[1]!.transfer.onProgress(50);
    sends.remote[1]!.resolve();
    await round.done;
    expect(round.progress().bytes).toBe(50);
  });

  test("stop aborts the written ones too, whose outcome is then unknown", async () => {
    const timer = fakeTimers();
    const sends = fakeSends();
    const recipients = [remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_B, "Desk", "b1")),
      remoteRecipient(row(PEER_B, "Desk", "b2"))];
    const round = startFanOut(recipients, new FanOutLedger(), sends.deps(timer));
    sends.remote[0]!.written();
    round.stop(new Error("Dashboard shutting down"));
    expect(sends.remote.every((c) => c.transfer.signal.aborted)).toBe(true);
    expect(await round.done).toEqual({ accepted: 0, failed: 0, cancelled: 2, unknown: 1 });
  });

  test("acceptedCount counts this round's accepted recipients of each kind", async () => {
    const sends = fakeSends();
    const recipients: FanOutRecipient[] = [localRecipient("studio", local("ok")), localRecipient("studio", local("refused")),
      remoteRecipient(row(PEER_A, "Laptop", "a1")), remoteRecipient(row(PEER_B, "Desk", "b1"))];
    const round = startFanOut(recipients, new FanOutLedger(), sends.deps(fakeTimers()));
    expect([round.acceptedCount("local"), round.acceptedCount("remote")]).toEqual([0, 0]);
    sends.local[0]!.resolve();
    sends.remote[1]!.resolve();
    await tick();
    expect([round.acceptedCount("local"), round.acceptedCount("remote")]).toEqual([1, 1]);
    sends.local[1]!.reject(new Error("queue refused"));
    sends.remote[0]!.reject(new PeerErrorReply("agent not found"));
    await round.done;
    expect([round.acceptedCount("local"), round.acceptedCount("remote")]).toEqual([1, 1]);
  });

  test("an empty round is done at once", async () => {
    const round = startFanOut([], new FanOutLedger(), fakeSends().deps(fakeTimers()));
    expect(await round.done).toEqual({ accepted: 0, failed: 0, cancelled: 0, unknown: 0 });
    expect(round.cancellable).toBe(false);
  });
});

describe("the pending entry", () => {
  test("while staging: 0/N, cancellable through its controller; then the round's progress, bytes and Esc hint", async () => {
    const entry = new PendingFanOut(3);
    expect(entry.entry(true)).toBe("sending to 3 agents… 0/3  Esc: cancel");
    expect(entry.entry(false)).toBe("sending to 3 agents… 0/3");
    const sends = fakeSends();
    const recipients = [localRecipient("studio", local("mine")), remoteRecipient(row(PEER_A, "Laptop", "a1")),
      remoteRecipient(row(PEER_A, "Laptop", "a2"))];
    entry.round = startFanOut(recipients, new FanOutLedger(), sends.deps(fakeTimers()), 10);
    sends.local[0]!.resolve();
    await tick();
    sends.remote[0]!.transfer.onProgress(4);
    expect(entry.entry(true)).toBe("sending to 3 agents… 1/3 4 / 20 bytes  Esc: cancel");
    sends.remote[0]!.written();
    entry.cancel();
    expect(entry.cancellable).toBe(false);
    expect(entry.waitingFor).toBe("Laptop");
    expect(entry.entry(true)).toBe("sending to 3 agents… 2/3 4 / 20 bytes");
    sends.remote[0]!.resolve();
    await entry.round.done;
  });

  test("cancel and stop abort the staging before the round starts", () => {
    const cancelled = new PendingFanOut(1);
    cancelled.cancel();
    expect(cancelled.controller.signal.aborted).toBe(true);
    expect(cancelled.cancellable).toBe(false);
    const stopped = new PendingFanOut(1);
    const reason = new Error("Dashboard shutting down");
    stopped.stop(reason);
    expect(stopped.controller.signal.reason).toBe(reason);
  });
});
