import { describe, expect, mock, test } from "bun:test";
import { RemotePane } from "./remote-pane";
import { PeerPanePoller } from "./peer-pane-poller";
import { createFakeClock, createMemoryLink } from "../peers/test-pair-transport";
import { stripAnsi } from "../parse-state";
import { PEER_NO_SYSTEM_COORDINATOR, PeerErrorReply, requestPane, serveTrustedConnection, type PeerPane, type PeerPaneTarget } from "../peers/peer-link";
import { waitFor } from "../test-utils";
import { remoteStateColor } from "./agent-tree";
import { remoteTerminalSessionFor } from "../peers/terminal-window";

type Fetch = (peerId: string, target: PeerPaneTarget, lines: number) => Promise<PeerPane>;
type Every = (ms: number, tick: () => void) => () => void;
type Selection = Parameters<RemotePane["select"]>[0];

/** A RemotePane fed by a PeerPanePoller, wired as the dashboard wires them (syncRemotePane). */
function remotePane(fetch: Fetch, every: Every = () => () => {}) {
  const pane = new RemotePane();
  const poller = new PeerPanePoller(fetch, { onOutput: p => pane.setPane(p), onError: m => pane.setError(m) }, every);
  const select = (selection: Selection, denial: string | null = null) => {
    const dropped = pane.select(selection, denial);
    poller.setTarget(selection && denial === null ? { peerId: selection.peerId, target: selection.target } : null, pane.captureLines());
    if (dropped) poller.refresh();
  };
  return { pane, poller, select };
}

test("reads immediately and every two seconds, serializes per peer, and ignores stale completions", async () => {
  const clock = createFakeClock();
  const every = (ms: number, tick: () => void) => {
    const next = () => { tick(); cancel = clock.setTimer(ms, next); };
    let cancel = clock.setTimer(ms, next);
    return () => cancel();
  };
  const requests: { id: string; reply: ReturnType<typeof Promise.withResolvers<PeerPane>> }[] = [];
  const { pane, select } = remotePane(id => {
    const reply = Promise.withResolvers<PeerPane>();
    requests.push({ id, reply });
    return reply.promise;
  }, every);
  const output = () => stripAnsi(pane.render(60, 4).join("\n"));
  clock.advance(6_000);
  expect(requests).toHaveLength(0);
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  clock.advance(4_000);
  expect(requests.map(r => r.id)).toEqual(["A"]);
  select({ peerId: "B", target: { op: "coordinator-pane" } });
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  expect(requests.map(r => r.id)).toEqual(["A", "B"]);
  for (const { reply } of requests) reply.resolve({ state: "running", text: "stale" });
  await Promise.resolve();
  expect(output()).not.toContain("stale");
  clock.advance(1_999);
  expect(requests).toHaveLength(3);
  clock.advance(1);
  requests[2]!.reply.resolve({ state: "running", text: "latest capture" });
  await Promise.resolve();
  expect(output()).toContain("latest capture");
  clock.advance(2_000);
  requests[3]!.reply.reject(new Error("peer went offline"));
  await Promise.resolve();
  expect(output()).toContain("latest capture");
  expect(output().split("\n").at(-1)).toBe("peer went offline");
  clock.advance(2_000);
  requests[4]!.reply.resolve({ state: "running", text: "new capture" });
  await Promise.resolve();
  expect(output()).toContain("new capture");
  expect(output()).not.toContain("peer went offline");
  select(null);
  clock.advance(20_000);
  expect(requests).toHaveLength(5);
});

test("a denied selection displays the reason without scheduling a read", () => {
  const fetch = mock(async () => ({ state: "", text: "" }));
  const every = mock(() => () => {});
  const { pane, select } = remotePane(fetch, every);
  select({ peerId: "A", target: { op: "coordinator-pane" } }, "Human dashboard required");
  expect(pane.render(60, 2)).toContain("Human dashboard required");
  expect(fetch).not.toHaveBeenCalled();
  expect(every).not.toHaveBeenCalled();
});

test("the coordinator's input box is sliced off and its status lines are returned below it", async () => {
  const sep = "─".repeat(200);
  const text = ["reply one", "reply two", sep, "❯ ", sep, "  ⏵⏵ auto mode on (shift+tab to cycle)", "  Update available!", ""].join("\n");
  const { pane, select } = remotePane(async () => ({ state: "running", text }));
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  await Promise.resolve();
  expect(pane.render(40, 3).map(stripAnsi)).toEqual(["reply one", "reply two", ""]);
  expect(pane.statusLines(20).map(stripAnsi)).toEqual(["  ⏵⏵ auto mode on (s", "  Update available!"]);
  select({ peerId: "B", target: { op: "coordinator-pane" } }, "Human dashboard required");
  expect(pane.statusLines(20)).toEqual([]);
  // An agent without a model (Claude, as for a local agent) is sliced the same way.
  select({ peerId: "A", target: { op: "agent-pane", repo: "r", id: "a" }, model: null });
  await Promise.resolve();
  expect(pane.render(40, 3).map(stripAnsi)).toEqual(["reply one", "reply two", ""]);
  expect(pane.statusLines(20).map(stripAnsi)).toEqual(["  ⏵⏵ auto mode on (s", "  Update available!"]);
});

test("an agent's input box is sliced off by the detector for the CLI its model names", async () => {
  const codexStatus = "gpt-5-codex · ~/proj · Context 42% · 3h left";
  const text = ["codex reply", "› draft", codexStatus].join("\n");
  const { pane, select } = remotePane(async () => ({ state: "running", text }));
  const view = async (model: string) => {
    select({ peerId: "A", target: { op: "agent-pane", repo: "r", id: "a" }, model });
    await Promise.resolve();
    return { body: pane.render(60, 3).map(stripAnsi), status: pane.statusLines(60).map(stripAnsi) };
  };
  expect(await view("codex:gpt-5-codex")).toEqual({ body: ["codex reply", "", ""], status: [codexStatus] });
  expect(await view("fugu:gpt-5-codex")).toEqual({ body: ["codex reply", "", ""], status: [codexStatus] });
  // The Claude detector finds no input box in a codex capture, so it is shown whole.
  expect(await view("claude:opus")).toEqual({ body: ["codex reply", "› draft", codexStatus], status: [] });
});

test("an LM Studio agent's Codex footer is recognized before context usage appears", async () => {
  const status = "qwen/qwen4-35b-a3b high · ~/proj";
  const text = ["local reply", "› draft", status].join("\n");
  const { pane, select } = remotePane(async () => ({ state: "running", text }));
  select({ peerId: "A", target: { op: "agent-pane", repo: "r", id: "a" }, model: "lmstudio:qwen/qwen4-35b-a3b" });
  await Promise.resolve();
  expect(pane.render(60, 3).map(stripAnsi)).toEqual(["local reply", "", ""]);
  expect(pane.statusLines(60).map(stripAnsi)).toEqual([status]);
});

test("an agy agent's background-task section stays in its status lines, below the input box", async () => {
  const text = await Bun.file(new URL("../fixtures/agy-background-task.txt", import.meta.url)).text();
  const { pane, select } = remotePane(async () => ({ state: "running", text }));
  select({ peerId: "A", target: { op: "agent-pane", repo: "r", id: "a" }, model: "agy:default" });
  await Promise.resolve();
  expect(stripAnsi(pane.render(100, 20).join("\n")).trim()).toBe("WAITING");
  expect(pane.statusLines(100).map(stripAnsi)).toEqual([
    '  ● [23:31:06] python3 -c "import time; time.sleep(120)" running',
    "─".repeat(100),
    "Gemini 3.8 Flash (High) | Context: 21%",
  ]);
});

test("scrollback clamps at each wrap width, counts the lines below as a local pane does, and keeps the error line visible", async () => {
  let tick: () => void = () => {};
  const [a, b, c] = ["a", "b", "c"].map(ch => ch.repeat(22)) as [string, string, string];
  const fetch = mock(async () => ({ state: "running", text: `${a}${a}\n${b}${b}\n${c}${c}` }));
  const { pane, select } = remotePane(fetch, (_ms, poll) => { tick = poll; return () => {}; });
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  await Promise.resolve();
  const rows = (w: number) => pane.render(w, 4).map(stripAnsi);
  // Without an error line the indicator is the pane's last row. Six rows at
  // 22 columns in a 4-row pane clamp the offset at 3.
  pane.scroll(100);
  expect(rows(22)).toEqual([a, a, b, "── ↓ 3 lines below ──"]);
  pane.scroll(-100);
  expect(rows(22)).toEqual([b, b, c, c]);
  fetch.mockRejectedValueOnce(new Error("down"));
  tick();
  await Promise.resolve();
  expect(rows(44)).toEqual([a + a, b + b, c + c, "down"]);
  pane.scroll(100);
  // Everything fits at 44 columns: nothing to scroll, so no indicator.
  expect(rows(44)).toEqual([a + a, b + b, c + c, "down"]);
  // At 22 columns the three lines wrap into six rows: the offset clamps at 4,
  // and the indicator takes the last content row, as on a local agent's tmux pane.
  expect(rows(22)).toEqual([a, a, "── ↓ 4 lines below ──", "down"]);
  pane.scroll(-1);
  expect(rows(22)).toEqual([a, b, "── ↓ 3 lines below ──", "down"]);
  pane.scroll(-3);
  expect(rows(22)).toEqual([b, c, c, "down"]);
  select(null);
});


test("switching from the coordinator to an agent on the same peer discards the old read and shares its slot", async () => {
  let poll = () => {};
  const pending = Promise.withResolvers<PeerPane>();
  const fetch = mock((_peer: string, _target: import("../peers/peer-link").PeerPaneTarget, _lines: number) => pending.promise);
  const { pane, select } = remotePane(fetch, (_ms, tick) => { poll = tick; return () => {}; });
  const agent = { op: "agent-pane", repo: "app", id: "worker" } as const;
  pane.render(40, 250);
  select({ peerId: "B", target: { op: "coordinator-pane" } });
  select({ peerId: "B", target: agent });
  poll();
  expect(fetch.mock.calls).toEqual([["B", { op: "coordinator-pane" }, 260]]);
  fetch.mockResolvedValueOnce({ state: "running", text: "current worker" });
  pending.resolve({ state: "idle", text: "stale coordinator" });
  await Promise.resolve();
  expect(pane.render(40, 250).join(" ")).not.toContain("stale coordinator");
  await Promise.resolve();
  expect(fetch.mock.calls[1]).toEqual(["B", agent, 260]);
  expect(pane.render(40, 250)).toContain("current worker");
  select(null);
});

describe("larger captures", () => {
  const agent = { op: "agent-pane", repo: "app", id: "worker" } as const;
  /** The newest `lines` of a peer history of `count` numbered lines, as `capture-pane -S -<lines>` returns them. */
  const history = (count: number, lines: number, pad = 0) => {
    const first = count - Math.min(lines, count) + 1;
    return Array.from({ length: count - first + 1 }, (_, i) => `history ${first + i}`.padEnd(pad, "x")).join("\n");
  };
  const rowsOf = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => `history ${first + i}`);

  /** Reads through a real responder and dialer over a memory link: both ends clamp, and the responder trims with encodePane. */
  function linked(text: (lines: number) => string) {
    const link = createMemoryLink("a1".repeat(32), "b2".repeat(32));
    const asked: number[] = [];
    void serveTrustedConnection(link.b, {
      setTimer: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      peerName: async () => "Alice",
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      paneReaders: new Set(),
      captureAgent: async (_repo, _id, lines) => { asked.push(lines); return { state: "running", text: text(lines) }; },
      log: () => {},
    });
    const replies: PeerPane[] = [];
    const fetch: Fetch = async (_peer, target, lines) => {
      const pane = await requestPane(link.a, target, lines);
      replies.push(pane);
      return pane;
    };
    return { fetch, asked, replies, close: () => link.a.close(0, "done") };
  }

  test("scrolling back past the capture reads a larger one at once, one read per peer; until it arrives the shown offset is clamped to the capture at hand", async () => {
    const replies: { lines: number; reply: ReturnType<typeof Promise.withResolvers<PeerPane>> }[] = [];
    const fetch = mock((_peer: string, _target: PeerPaneTarget, lines: number) => {
      const reply = Promise.withResolvers<PeerPane>();
      replies.push({ lines, reply });
      return reply.promise;
    });
    const { pane, poller, select } = remotePane(fetch);
    const screen = () => pane.render(40, 10).map(stripAnsi);
    pane.render(40, 10);
    select({ peerId: "A", target: agent });
    expect(replies.map(r => r.lines)).toEqual([200]);
    replies[0]!.reply.resolve({ state: "running", text: history(1000, 200) });
    await Promise.resolve();
    expect(screen()).toEqual(rowsOf(991, 1000));

    // What the dashboard does on `;`: scroll, then size the next read. No tick is needed.
    pane.scroll(500);
    poller.setLines(pane.captureLines());
    expect(replies.map(r => r.lines)).toEqual([200, 520]);
    // Before the larger capture arrives: the top of the 200 lines at hand.
    expect(screen()).toEqual([...rowsOf(801, 809), "── ↓ 191 lines below ──"]);
    replies[1]!.reply.resolve({ state: "running", text: history(1000, 520) });
    await Promise.resolve();
    // After: the offset that was asked for.
    expect(screen()).toEqual([...rowsOf(492, 500), "── ↓ 500 lines below ──"]);

    // A count changed while the peer's read is out waits for it, then reads at once.
    pane.scroll(100);
    poller.setLines(pane.captureLines());
    pane.scroll(100);
    poller.setLines(pane.captureLines());
    expect(replies.map(r => r.lines)).toEqual([200, 520, 620]);
    replies[2]!.reply.resolve({ state: "running", text: history(1000, 620) });
    await Promise.resolve();
    await Promise.resolve();
    expect(replies.map(r => r.lines)).toEqual([200, 520, 620, 720]);
    select(null);
  });

  test("a resize while scrolled back keeps the requested offset and reads the new height's budget at once", async () => {
    const fetch = mock(async (_peer: string, _target: PeerPaneTarget, lines: number) => ({ state: "running", text: history(1000, lines) }));
    const { pane, poller, select } = remotePane(fetch);
    pane.render(40, 10);
    select({ peerId: "A", target: agent });
    pane.scroll(300);
    poller.setLines(pane.captureLines());
    await Bun.sleep(0);
    expect(pane.render(40, 10).map(stripAnsi).at(-1)).toBe("── ↓ 300 lines below ──");
    // Taller: the 320 lines at hand allow 291 rows below at 30 rows...
    expect(pane.render(40, 30).map(stripAnsi).slice(-2)).toEqual(["history 709", "── ↓ 291 lines below ──"]);
    // ...so the new height's budget (30 + 300 + 10) is read at once, and the offset asked for returns.
    poller.setLines(pane.captureLines());
    expect(fetch.mock.calls.at(-1)![2]).toBe(340);
    await Bun.sleep(0);
    expect(pane.render(40, 30).map(stripAnsi).slice(-2)).toEqual(["history 700", "── ↓ 300 lines below ──"]);
    // Narrower: each line still fits one row, so the offset holds.
    expect(pane.render(12, 30).map(stripAnsi).at(-1)).toBe("── ↓ 300 lin");
    select(null);
  });

  test("the wire caps a read at 5,000 lines: scrolled further, the pane shows the top of that capture and scrolls down from what it shows", async () => {
    const peer = linked(lines => history(9_000, lines));
    try {
      const { pane, poller, select } = remotePane(peer.fetch);
      pane.render(40, 10);
      select({ peerId: "A", target: agent });
      pane.scroll(6_000);
      poller.setLines(pane.captureLines());
      await waitFor(() => peer.replies.length === 2);
      // 10 + 6,000 + 10 lines were wanted; both ends clamp the request.
      expect(peer.asked).toEqual([200, 5_000]);
      expect(pane.render(40, 10).map(stripAnsi)).toEqual([...rowsOf(4_001, 4_009), "── ↓ 4991 lines below ──"]);
      pane.scroll(-1);
      expect(pane.render(40, 10).map(stripAnsi).at(-1)).toBe("── ↓ 4990 lines below ──");
      select(null);
    } finally { peer.close(); }
  });

  test("a reply trimmed by encodePane's byte cap shows from its oldest kept line, and scrolling down starts there", async () => {
    // 5,000 lines of 300 columns are over the 1 MiB reply cap: the responder keeps the newest lines that fit.
    const peer = linked(lines => history(5_000, lines, 300));
    try {
      const { pane, poller, select } = remotePane(peer.fetch);
      pane.render(400, 10);
      select({ peerId: "A", target: agent });
      const jumped = await pane.captureView.jumpToBeginning(current => poller.captureBeginning(current), () => true);
      expect(jumped).toBe(true);
      expect(peer.asked).toEqual([200, 5_000]);
      const kept = peer.replies[1]!.text!.split("\n");
      expect(kept.length).toBeLessThan(5_000);
      expect(kept.at(-1)).toStartWith("history 5000x");
      const oldest = 5_000 - kept.length + 1;
      expect(kept[0]).toStartWith(`history ${oldest}x`);
      const shown = pane.render(400, 10).map(stripAnsi);
      expect(shown[0]).toStartWith(`history ${oldest}x`);
      expect(shown.at(-1)).toBe(`── ↓ ${kept.length - 9} lines below ──`);
      pane.scroll(-1);
      expect(pane.render(400, 10).map(stripAnsi)[0]).toStartWith(`history ${oldest + 1}x`);
      expect(pane.captureLines()).toBe(200);
      select(null);
    } finally { peer.close(); }
  });
});

test("an agent with no live session shows the local no-session panel; a failed read keeps it with the error line", async () => {
  let tick = () => {};
  const fetch = mock(async (_peer: string, _target: PeerPaneTarget, _lines: number): Promise<PeerPane> => ({ state: "stopped", text: null }));
  const { pane, select } = remotePane(fetch, (_ms, poll) => { tick = poll; return () => {}; });
  select({ peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" }, model: null });
  await Promise.resolve();
  const screen = (height = 6) => pane.render(40, height).map(stripAnsi);
  expect(screen()).toEqual(["worker", "stopped", "", "No active tmux session", "Agent has stopped or been archived.", ""]);
  expect(pane.statusLines(40)).toEqual([]);
  // Another state: no stopped note, and no Session line (its name stays on the peer).
  fetch.mockResolvedValueOnce({ state: "waiting", text: null });
  tick();
  await Promise.resolve();
  expect(screen()).toEqual(["worker", "waiting", "", "No active tmux session", "", ""]);
  fetch.mockRejectedValueOnce(new Error("peer went offline"));
  tick();
  await Promise.resolve();
  expect(screen(5)).toEqual(["worker", "waiting", "", "No active tmux session", "peer went offline"]);
  // The session is back: its capture replaces the panel.
  fetch.mockResolvedValueOnce({ state: "running", text: "back again" });
  tick();
  await Promise.resolve();
  expect(screen(2)).toEqual(["back again", ""]);
  select(null);
});

test.each(["live", "history"] as const)("a missing session in the %s reply clears the remote history snapshot", async source => {
  let tick = () => {};
  const fetch = mock(async (): Promise<PeerPane> => ({ state: "running", text: "live tail" }));
  const { pane, poller, select } = remotePane(fetch, (_ms, poll) => { tick = poll; return () => {}; });
  select({ peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" } });
  await Promise.resolve();
  const screen = () => pane.render(40, 6).map(stripAnsi);
  expect(screen()[0]).toBe("live tail");

  const jump = () => pane.captureView.jumpToBeginning(current => poller.captureBeginning(current), () => true);
  const text = Array.from({ length: 20 }, (_, i) => `old row ${i}`).join("\n");
  fetch.mockResolvedValueOnce({ state: "running", text });
  expect(await jump()).toBe(true);
  expect(screen()[0]).toBe("old row 0");

  fetch.mockResolvedValueOnce({ state: "stopped", text: null });
  if (source === "history") {
    expect(await jump()).toBe(false);
  } else {
    tick();
    await Promise.resolve();
  }
  expect(pane.captureView.hasHistory).toBe(false);
  expect(screen()).toContain("No active tmux session");
  select(null);
});

test("a peer history timeout replays queued down input from the rendered capture boundary", async () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
  const fetch = mock(async (): Promise<PeerPane> => ({ state: "running", text }));
  const { pane, poller, select } = remotePane(fetch);
  select({ peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" } });
  await Promise.resolve();
  pane.scroll(500);
  expect(pane.render(40, 10)[0]).toBe("line 1");

  const reply = Promise.withResolvers<PeerPane>();
  fetch.mockImplementationOnce(() => reply.promise);
  const jump = pane.captureView.jumpToBeginning(current => poller.captureBeginning(current), () => true);
  pane.scroll(-10);
  reply.reject(new Error("Peer pane read timed out"));

  expect(await jump).toBe(true);
  expect(pane.captureView.scrollBack).toBe(81);
  const rows = pane.render(40, 10).map(stripAnsi);
  expect(rows[0]).toBe("line 12");
  expect(rows.at(-1)).toBe("Peer pane read timed out");
  select(null);
});

test("a missing peer coordinator discards scroll input queued for its history read", async () => {
  const fetch = mock(async (): Promise<PeerPane> => ({ state: "running", text: "previous coordinator output" }));
  const { pane, poller, select } = remotePane(fetch);
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  await Promise.resolve();
  pane.render(40, 10);

  const reply = Promise.withResolvers<PeerPane>();
  fetch.mockImplementationOnce(() => reply.promise);
  const jump = pane.captureView.jumpToBeginning(current => poller.captureBeginning(current), () => true);
  pane.scroll(10);
  reply.reject(new PeerErrorReply(PEER_NO_SYSTEM_COORDINATOR));

  expect(await jump).toBe(false);
  expect(pane.captureView.scrollBack).toBe(0);
  expect(stripAnsi(pane.render(40, 10).at(-1)!)).toBe(PEER_NO_SYSTEM_COORDINATOR);
  select(null);
});

test("the no-session panel colors a peer's state by its own entry only", async () => {
  const { pane, select } = remotePane(async () => ({ state: "constructor", text: null }));
  select({ peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" } });
  await Promise.resolve();
  const stateRow = pane.render(40, 5)[1]!;
  expect(stripAnsi(stateRow)).toBe("constructor");
  expect(stateRow).toStartWith(remoteStateColor("unknown"));
  expect(stateRow).not.toContain("function");
  select(null);
});

test("before the first reply a remote agent waits with a local agent's text, a peer coordinator with the local coordinator's", () => {
  const { pane, select } = remotePane(() => new Promise<PeerPane>(() => {}));
  select({ peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" } });
  expect(pane.render(40, 2).map(stripAnsi)).toEqual(["Waiting for tmux output...", ""]);
  select({ peerId: "A", target: { op: "coordinator-pane" } });
  expect(pane.render(40, 2).map(stripAnsi)).toEqual(["Waiting for output...", ""]);
  select(null);
});

test("while the agent's local terminal session has a client, the pane shows the local [opened in terminal] panel instead of the capture", async () => {
  const peerId = "0b".repeat(32);
  const { pane, select } = remotePane(async () => ({ state: "running", text: "capture" }));
  select({ peerId, target: { op: "agent-pane", repo: "app", id: "worker" } });
  await Promise.resolve();
  const session = remoteTerminalSessionFor({ peerId, repo: "app", agent: "worker" })!;
  expect(pane.terminalSession).toBe(session);
  expect(pane.render(80, 2).map(stripAnsi)).toEqual(["capture", ""]);
  pane.clientAttached = true;
  expect(pane.render(80, 6).map(line => stripAnsi(line).trim())).toEqual(["", "", "worker", session, "[opened in terminal]", ""]);
  // A new selection clears it, and a peer coordinator has no terminal session.
  select({ peerId, target: { op: "coordinator-pane" } });
  expect(pane.clientAttached).toBe(false);
  expect(pane.terminalSession).toBeNull();
  pane.clientAttached = true;
  await Promise.resolve();
  expect(pane.render(80, 2).map(stripAnsi)).toEqual(["capture", ""]);
  select(null);
});
