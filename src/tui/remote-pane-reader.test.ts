import { test, expect, describe, mock } from "bun:test";
import { PEER_LOG_WINDOW_LIMITS, type PeerLogReply } from "../peers/agent-reads";
import { PeerBusyReply } from "../peers/peer-link";
import type { AgentProbe } from "../agent-probe";
import { PaneReadSkipped, type PaneMode } from "./pane-manager";
import { INFO_PANEL, PaneReadBusy, RemotePaneReaders, type RemotePaneReads, type RemoteReadServes } from "./remote-pane-reader";

const PROBE: AgentProbe = {
  lights: { cli: true, watchdog: false, tmux: true }, git: { cleanliness: "dirty", head: "abc1234", commits: 2 },
  paths: { allowRead: [], allowWrite: [], deny: [] },
};

const PEER = "0b".repeat(32);
const target = (id: string) => ({ key: `${PEER}/app/${id}`, peerId: PEER, repo: "app", id });

function fakeReads(overrides: Partial<RemotePaneReads> = {}): RemotePaneReads {
  return {
    fetchAgentDiffText: mock(async () => "diff"),
    fetchAgentStatus: mock(async () => "status"),
    fetchAgentLog: mock(async () => ({ size: 1, window: null })),
    fetchAgentDenials: mock(async () => ({ total: 0, alerts: 0, denials: [] })),
    fetchAgentPrompt: mock(async () => "prompt"),
    fetchAgentProbe: mock(async () => PROBE),
    ...overrides,
  };
}

describe("RemotePaneReaders", () => {
  test("a window keeps the host's fields, a null fileState left unset; a size read asks for no window", async () => {
    const replies: PeerLogReply[] = [
      { size: 10, window: { lines: ["a"], fileSize: 10, atTop: true, isPlaceholder: false, fileState: null } },
      { size: null, window: { lines: ["No watchdog.log found"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "missing" } },
      { size: 7, window: null },
    ];
    const reads = fakeReads({ fetchAgentLog: mock(async () => replies.shift()!) });
    const reader = new RemotePaneReaders(() => reads, () => true).reader(target("worker"));
    const window = await reader.readWindow("AGENT LOG", { rows: 5, scrollOffset: 0, bufferRows: 10 });
    expect(window).toEqual({ lines: ["a"], fileSize: 10, atTop: true, isPlaceholder: false });
    expect("fileState" in window).toBe(false);
    expect(await reader.readWindow("WATCHDOG LOG", { rows: 5, scrollOffset: 0, bufferRows: 10 }))
      .toEqual({ lines: ["No watchdog.log found"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "missing" });
    expect(await reader.fileSize("PROXY LOG")).toBe(7);
    expect((reads.fetchAgentLog as ReturnType<typeof mock>).mock.calls).toEqual([
      [PEER, "app", "worker", "agent-log", { rows: 5, scrollOffset: 0, bufferRows: 10 }],
      [PEER, "app", "worker", "watchdog-log", { rows: 5, scrollOffset: 0, bufferRows: 10 }],
      [PEER, "app", "worker", "proxy-log", null],
    ]);
  });

  test("the oldest available log window uses the existing peer request at its limits", async () => {
    const fetchAgentLog = mock(async () => ({
      size: 2_000_000,
      window: { lines: ["first available line"], fileSize: 2_000_000, atTop: false, isPlaceholder: false, fileState: null },
    }));
    const reads = fakeReads({ fetchAgentLog });
    const reader = new RemotePaneReaders(() => reads, () => true).reader(target("worker"));
    const window = await reader.readWindow("PROXY LOG", { rows: 5, scrollOffset: 100_000, bufferRows: 10, oldest: true });
    expect(window.lines).toEqual(["first available line"]);
    expect(fetchAgentLog).toHaveBeenCalledWith(PEER, "app", "worker", "proxy-log", {
      rows: PEER_LOG_WINDOW_LIMITS.rows.max,
      scrollOffset: PEER_LOG_WINDOW_LIMITS.scrollOffset.max,
      bufferRows: PEER_LOG_WINDOW_LIMITS.bufferRows.max,
    });
  });

  test("denials carry the reply's whole-log counts", async () => {
    const entry = { timestamp: "2026-11-27 10:00:00", epoch: 1, line: "[2026-11-27 10:00:00] [PreToolUse] Permission denied: x" };
    const reads = fakeReads({ fetchAgentDenials: mock(async () => ({ total: 9, alerts: 2, denials: [entry] })) });
    expect(await new RemotePaneReaders(() => reads, () => true).reader(target("worker")).denials())
      .toEqual({ entries: [entry], counts: { total: 9, alerts: 2 } });
  });

  test("a failure is rethrown as a plain Error with the reason cleaned to one line", async () => {
    const reads = fakeReads({ fetchAgentDiffText: mock(async () => { throw new TypeError("Machine is\ndisconnected"); }) });
    const failure = await new RemotePaneReaders(() => reads, () => true).reader(target("worker")).diff().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor).toBe(Error);
    expect(String(failure)).toBe("Error: Machine is disconnected");
    const none = await new RemotePaneReaders(() => null, () => true).reader(target("worker")).status().catch((err: unknown) => String(err));
    expect(none).toBe("Error: Remote reads are unavailable");
  });

  test("a read the agent's machine refused as busy rejects as skipped, not failed: every read, the prompt and the probe", async () => {
    const busy = mock(async (): Promise<never> => { throw new PeerBusyReply("busy, try again"); });
    const reads = fakeReads({ fetchAgentDiffText: busy, fetchAgentStatus: busy, fetchAgentLog: busy, fetchAgentDenials: busy, fetchAgentPrompt: busy, fetchAgentProbe: busy });
    const readers = new RemotePaneReaders(() => reads, () => true);
    const reader = readers.reader(target("worker"));
    const window = { rows: 5, scrollOffset: 0, bufferRows: 10 };
    const all = [reader.diff(), reader.status(), reader.fileSize("AGENT LOG"), reader.readWindow("WATCHDOG LOG", window),
      reader.denialsLogSize(), reader.denials(), readers.prompt(target("worker")), readers.probe(target("worker"))];
    for (const read of all) {
      const err = await read.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PaneReadBusy);
      expect(err).toBeInstanceOf(PaneReadSkipped);
    }
    expect(busy).toHaveBeenCalledTimes(8);
  });

  test("a failed probe is rethrown as a plain Error with the reason cleaned to one line", async () => {
    const reads = fakeReads({ fetchAgentProbe: mock(async () => { throw new TypeError("Machine is\ndisconnected"); }) });
    const failure = await new RemotePaneReaders(() => reads, () => true).probe(target("worker")).catch((err: unknown) => err);
    expect((failure as Error).constructor).toBe(Error);
    expect(String(failure)).toBe("Error: Machine is disconnected");
  });

  test("each request is checked against the mode it serves as it starts, also after waiting; one the check stops is not sent and rejects as skipped", async () => {
    const status = Promise.withResolvers<string>();
    const reads = fakeReads({ fetchAgentStatus: mock(() => status.promise) });
    const checked: string[] = [];
    let showing: PaneMode = "STATUS";
    const reader = new RemotePaneReaders(() => reads, (key, mode) => {
      checked.push(`${key.split("/").at(-1)} ${mode}`);
      return mode === showing;
    }).reader(target("worker"));
    const first = reader.status();
    const queued = reader.diff();
    // The queued request is checked when it starts, not when it was asked for.
    expect(checked).toEqual(["worker STATUS"]);
    status.resolve("clean");
    expect(await first).toBe("clean");
    const skipped = await queued.catch((err: unknown) => err);
    expect(skipped).toBeInstanceOf(PaneReadSkipped);
    expect(reads.fetchAgentDiffText).not.toHaveBeenCalled();
    expect(checked).toEqual(["worker STATUS", "worker DIFF"]);
    // DENIALS' agent.log size read is its own, checked against DENIALS; AGENT LOG's is not it.
    showing = "DENIALS";
    expect(await reader.denialsLogSize()).toBe(1);
    expect(await reader.fileSize("AGENT LOG").catch((err: unknown) => err)).toBeInstanceOf(PaneReadSkipped);
    expect(checked.slice(2)).toEqual(["worker DENIALS", "worker AGENT LOG"]);
    expect((reads.fetchAgentLog as ReturnType<typeof mock>).mock.calls).toEqual([[PEER, "app", "worker", "agent-log", null]]);
  });

  test("one request at a time per agent, the next starting once the outstanding one settles, failed or not; other agents do not wait", async () => {
    const pending = new Map<string, PromiseWithResolvers<string>>();
    const calls: string[] = [];
    const reads = fakeReads({
      fetchAgentStatus: mock((_peer: string, _repo: string, id: string) => {
        calls.push(id);
        const reply = Promise.withResolvers<string>();
        pending.set(id, reply);
        return reply.promise;
      }),
    });
    const readers = new RemotePaneReaders(() => reads, () => true);
    const first = readers.reader(target("worker")).status();
    const second = readers.reader(target("worker")).status();
    const other = readers.reader(target("manager")).status();
    expect(calls).toEqual(["worker", "manager"]);
    pending.get("worker")!.reject(new Error("timed out"));
    expect(await first.catch(String)).toBe("Error: timed out");
    await Bun.sleep(0);
    expect(calls).toEqual(["worker", "manager", "worker"]);
    pending.get("worker")!.resolve("clean");
    pending.get("manager")!.resolve("dirty");
    expect(await second).toBe("clean");
    expect(await other).toBe("dirty");
  });

  test("a prompt read is in its agent's queue and is checked against INITIAL PROMPT", async () => {
    const prompt = Promise.withResolvers<string>();
    const reads = fakeReads({ fetchAgentPrompt: mock(() => prompt.promise) });
    const checked: RemoteReadServes[] = [];
    const readers = new RemotePaneReaders(() => reads, (_key, mode) => {
      checked.push(mode);
      return true;
    });
    const read = readers.prompt(target("worker"));
    const status = readers.reader(target("worker")).status();
    expect((reads.fetchAgentPrompt as ReturnType<typeof mock>).mock.calls).toEqual([[PEER, "app", "worker"]]);
    expect(reads.fetchAgentStatus).not.toHaveBeenCalled();
    prompt.resolve("the prompt");
    expect(await read).toBe("the prompt");
    expect(await status).toBe("status");
    expect(checked).toEqual(["INITIAL PROMPT", "STATUS"]);
  });

  test("a probe waits in its agent's queue behind a right-pane read and is checked against the info panel as it starts", async () => {
    const status = Promise.withResolvers<string>();
    const reads = fakeReads({ fetchAgentStatus: mock(() => status.promise) });
    const checked: string[] = [];
    let infoShown = true;
    const readers = new RemotePaneReaders(() => reads, (key, serves) => {
      checked.push(`${key.split("/").at(-1)} ${serves}`);
      return serves === INFO_PANEL ? infoShown : true;
    });
    const statusRead = readers.reader(target("worker")).status();
    const probe = readers.probe(target("worker"));
    // Another agent's probe does not wait.
    expect(await readers.probe(target("manager"))).toEqual(PROBE);
    expect((reads.fetchAgentProbe as ReturnType<typeof mock>).mock.calls).toEqual([[PEER, "app", "manager"]]);
    expect(checked).toEqual(["worker STATUS", "manager INFO PANEL"]);
    status.resolve("clean");
    expect(await statusRead).toBe("clean");
    expect(await probe).toEqual(PROBE);
    expect(checked).toEqual(["worker STATUS", "manager INFO PANEL", "worker INFO PANEL"]);
    expect((reads.fetchAgentProbe as ReturnType<typeof mock>).mock.calls.at(-1)).toEqual([PEER, "app", "worker"]);
    // One the check stops as it starts is not sent and rejects as skipped,
    // and the right-pane read queued behind it still goes out.
    const held = Promise.withResolvers<string>();
    (reads.fetchAgentStatus as ReturnType<typeof mock>).mockImplementation(() => held.promise);
    const first = readers.reader(target("worker")).status();
    const hidden = readers.probe(target("worker"));
    const after = readers.reader(target("worker")).status();
    infoShown = false;
    held.resolve("dirty");
    expect(await first).toBe("dirty");
    expect(await hidden.catch((err: unknown) => err)).toBeInstanceOf(PaneReadSkipped);
    expect(await after).toBe("dirty");
    expect(reads.fetchAgentProbe).toHaveBeenCalledTimes(2);
    expect(checked.slice(3)).toEqual(["worker STATUS", "worker INFO PANEL", "worker STATUS"]);
  });
});
