import { test, expect, describe, mock } from "bun:test";
import { PEER_LOG_WINDOW_LIMITS, type PeerLogReply } from "../peers/agent-reads";
import { RemotePaneReaders, peerWindowRequest, type RemotePaneReads } from "./remote-pane-reader";

const PEER = "0b".repeat(32);
const target = (id: string) => ({ key: `${PEER}/app/${id}`, peerId: PEER, repo: "app", id });

function fakeReads(overrides: Partial<RemotePaneReads> = {}): RemotePaneReads {
  return {
    fetchAgentDiffText: mock(async () => "diff"),
    fetchAgentStatus: mock(async () => "status"),
    fetchAgentLog: mock(async () => ({ size: 1, window: null })),
    fetchAgentDenials: mock(async () => ({ total: 0, alerts: 0, denials: [] })),
    ...overrides,
  };
}

describe("peerWindowRequest", () => {
  test("clamps each input into the host's bounds and keeps those inside them", () => {
    expect(peerWindowRequest({ rows: 0, scrollOffset: -5, bufferRows: -1 })).toEqual({
      rows: PEER_LOG_WINDOW_LIMITS.rows.min, scrollOffset: 0, bufferRows: 0,
    });
    expect(peerWindowRequest({ rows: 5000, scrollOffset: 9000, bufferRows: 9000 })).toEqual({
      rows: PEER_LOG_WINDOW_LIMITS.rows.max,
      scrollOffset: PEER_LOG_WINDOW_LIMITS.scrollOffset.max,
      bufferRows: PEER_LOG_WINDOW_LIMITS.bufferRows.max,
    });
    expect(peerWindowRequest({ rows: 30, scrollOffset: 10, bufferRows: 60 })).toEqual({ rows: 30, scrollOffset: 10, bufferRows: 60 });
  });
});

describe("RemotePaneReaders", () => {
  test("a window keeps the host's fields, a null fileState left unset; a size read asks for no window", async () => {
    const replies: PeerLogReply[] = [
      { size: 10, window: { lines: ["a"], fileSize: 10, atTop: true, isPlaceholder: false, fileState: null } },
      { size: null, window: { lines: ["No watchdog.log found"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "missing" } },
      { size: 7, window: null },
    ];
    const reads = fakeReads({ fetchAgentLog: mock(async () => replies.shift()!) });
    const reader = new RemotePaneReaders(() => reads).reader(target("worker"));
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

  test("denials carry the reply's whole-log counts", async () => {
    const entry = { timestamp: "2026-11-27 10:00:00", epoch: 1, line: "[2026-11-27 10:00:00] [PreToolUse] Permission denied: x" };
    const reads = fakeReads({ fetchAgentDenials: mock(async () => ({ total: 9, alerts: 2, denials: [entry] })) });
    expect(await new RemotePaneReaders(() => reads).reader(target("worker")).denials())
      .toEqual({ entries: [entry], counts: { total: 9, alerts: 2 } });
  });

  test("a failure is rethrown as a plain Error with the reason cleaned to one line", async () => {
    const reads = fakeReads({ fetchAgentDiffText: mock(async () => { throw new TypeError("Machine is\ndisconnected"); }) });
    const failure = await new RemotePaneReaders(() => reads).reader(target("worker")).diff().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).constructor).toBe(Error);
    expect(String(failure)).toBe("Error: Machine is disconnected");
    const none = await new RemotePaneReaders(() => null).reader(target("worker")).status().catch((err: unknown) => String(err));
    expect(none).toBe("Error: Remote reads are unavailable");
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
    const readers = new RemotePaneReaders(() => reads);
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
});
