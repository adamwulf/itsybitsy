import { expect, mock, test } from "bun:test";
import { PeerPanePoller } from "./peer-pane-poller";
import type { PeerPane, PeerPaneTarget } from "../peers/peer-link";

const coordinator = { peerId: "A", target: { op: "coordinator-pane" } } as const;

/** A poller whose interval is driven by hand: `tick()` runs the current timer once. */
function rig(fetch: (peerId: string, target: PeerPaneTarget, lines: number) => Promise<PeerPane>) {
  const events = { onOutput: mock((_pane: PeerPane) => {}), onError: mock((_message: string) => {}) };
  let tick: (() => void) | null = null;
  const every = mock((_ms: number, run: () => void) => { tick = run; return () => { tick = null; }; });
  const poller = new PeerPanePoller(fetch, events, every);
  return { poller, events, every, tick: () => tick?.() };
}

test("unchanged output and a repeated reason are delivered once; output after an error is delivered again", async () => {
  const fetch = mock(async (): Promise<PeerPane> => ({ state: "running", text: "same" }));
  const { poller, events, every, tick } = rig(fetch);
  poller.setTarget(coordinator, 200);
  expect(every.mock.calls[0]![0]).toBe(2_000);
  await Bun.sleep(0);
  tick();
  await Bun.sleep(0);
  expect(events.onOutput.mock.calls).toEqual([[{ state: "running", text: "same" }]]);
  fetch.mockRejectedValueOnce(new Error("down\u0007")).mockRejectedValueOnce(new Error("down"));
  tick();
  await Bun.sleep(0);
  tick();
  await Bun.sleep(0);
  // The reason is sanitized; the same reason twice is one delivery.
  expect(events.onError.mock.calls).toEqual([["down"]]);
  tick();
  await Bun.sleep(0);
  expect(events.onOutput).toHaveBeenCalledTimes(2);
});

test("the same source again is a no-op; null stops and discards the read in flight", async () => {
  const pending = Promise.withResolvers<PeerPane>();
  const fetch = mock((_peer: string, _target: PeerPaneTarget, _lines: number) => pending.promise);
  const { poller, events, every } = rig(fetch);
  poller.setTarget(coordinator, 200);
  poller.setTarget({ peerId: "A", target: { op: "coordinator-pane" } }, 200);
  expect(every).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  poller.setTarget(null, 200);
  pending.resolve({ state: "running", text: "late" });
  await Bun.sleep(0);
  expect(events.onOutput).not.toHaveBeenCalled();
});

test("refresh reads now and delivers an unchanged reply; the line count is clamped to the wire's range", async () => {
  const fetch = mock(async (_peer: string, _target: PeerPaneTarget, _lines: number): Promise<PeerPane> => ({ state: "running", text: "same" }));
  const { poller, events } = rig(fetch);
  poller.setTarget(coordinator, 9_000);
  await Bun.sleep(0);
  poller.refresh();
  await Bun.sleep(0);
  expect(fetch.mock.calls.map(call => call[2])).toEqual([5_000, 5_000]);
  expect(events.onOutput).toHaveBeenCalledTimes(2);
  poller.setTarget(null, 200);
  poller.refresh();
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("a no-session reply is delivered again when its state changes, not when it repeats", async () => {
  const agent = { peerId: "A", target: { op: "agent-pane", repo: "app", id: "worker" } } as const;
  const fetch = mock(async (): Promise<PeerPane> => ({ state: "waiting", text: null }));
  const { poller, events, tick } = rig(fetch);
  poller.setTarget(agent, 200);
  await Bun.sleep(0);
  tick();
  await Bun.sleep(0);
  fetch.mockResolvedValueOnce({ state: "stopped", text: null });
  tick();
  await Bun.sleep(0);
  expect(events.onOutput.mock.calls.map(([pane]) => pane.state)).toEqual(["waiting", "stopped"]);
});

test("setTarget applies the source and its line count as one change: the source being left is never read", async () => {
  const fetch = mock(async (_peer: string, _target: PeerPaneTarget, _lines: number): Promise<PeerPane> => ({ state: "running", text: "x" }));
  const { poller } = rig(fetch);
  const old = { peerId: "A", target: { op: "agent-pane", repo: "app", id: "old" } } as const;
  const next = { peerId: "A", target: { op: "agent-pane", repo: "app", id: "new" } } as const;
  const reads = () => fetch.mock.calls.map(([, target, lines]) => [target.op === "agent-pane" ? target.id : target.op, lines]);
  poller.setTarget(old, 520);
  await Bun.sleep(0);
  // Leaving a scrolled-back pane for a fresh one: one read, the new one's, with its count.
  poller.setTarget(next, 200);
  await Bun.sleep(0);
  // Covered by a dialog: the count is kept, nothing is read.
  poller.setTarget(null, 700);
  await Bun.sleep(0);
  expect(reads()).toEqual([["old", 520], ["new", 200]]);
  poller.setTarget(next, 300);
  await Bun.sleep(0);
  // The same source with a new count reads at once, as setLines does.
  poller.setTarget(next, 400);
  await Bun.sleep(0);
  poller.setTarget(next, 400);
  await Bun.sleep(0);
  expect(reads()).toEqual([["old", 520], ["new", 200], ["new", 300], ["new", 400]]);
});
