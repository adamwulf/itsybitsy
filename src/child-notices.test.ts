import { test, expect, describe, beforeEach, afterEach, setSystemTime } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { readAgentMeta, writeAgentState, writeAgentTransient, type Agent } from "./agents";
import { CHILD_NOTICE_HOLD_MS, mergeChildNotices } from "./child-notices";
import { executeResultActions, processStopHook } from "./hooks/agent-status";
import { setUserHome, resetUserHome } from "./home";
import { drainOutbox, sendMessage, setSendSpawnRunner, resetSendSpawnRunner } from "./ib-commands";
import { agentOutboxDir, readOutbox, type ChildNotice, type OutboxMessage } from "./outbox";
import { createCliFixture, type CliFixture } from "./test-cli-runner";
import { makeAgent, makeSpawnResult } from "./test-utils";
import {
  clearAllAgentsCache,
  clearTrackers,
  COMPLETE_FALLBACK_DELAY_TICKS,
  INITIAL_NOTIFY_TICKS,
  POLL_INTERVAL_MS,
  resetPerAgentCaptureTmux,
  resetPerAgentDrain,
  resetPerAgentExistsSync,
  resetPerAgentProbeTmuxPane,
  resetPerAgentSleep,
  resetPerAgentSpawnBroker,
  resetPerAgentVisibleCaptureTmux,
  resetWatchdogCaptureTmux,
  runPerAgentWatchdog,
  setPerAgentCaptureTmux,
  setPerAgentExistsSync,
  setPerAgentProbeTmuxPane,
  setPerAgentSleep,
  setPerAgentSpawnBroker,
  setPerAgentVisibleCaptureTmux,
  setWatchdogCaptureTmux,
  tick,
  WATCHDOG_SENTINEL,
} from "./watchdog";

/** A whole second, because state_updated_at is stored in seconds. */
const START = Date.UTC(2026, 11, 21, 12, 0, 0);

describe("child notices in a manager's queue", () => {
  let cli: CliFixture;
  let repo: string;
  let manager: Agent;
  let queue: string;
  let typed: string[];
  /** tmux sessions whose pane shows a Gemini quota screen. */
  let quotaSessions: Set<string>;
  let quotaScreen: string;

  const at = (ms: number) => { setSystemTime(START + ms); };
  const dirOf = (id: string) => join(repo, ".itsybitsy", "agents", id);
  const heartbeat = (id: string, shells = false, watchdogPid = process.pid) => writeAgentTransient(dirOf(id), {
    watchdog_pid: watchdogPid, updated_at_ms: Date.now(), has_background_tasks: shells,
    tmux_compacting: false, tmux_rate_limited: false, tmux_api_error: false,
    tmux_api_terms: false, tmux_api_safeguard: false,
  });
  /** One drain as the manager's watchdog runs it on every tick. */
  const watchdogDrain = () => drainOutbox(manager, queue, { holdChildNotices: true });
  const queued = async () => (await readOutbox(queue)).map(message => message.message);
  const managerLog = () => Bun.file(join(dirOf("mgr"), "agent.log")).text();

  async function addChild(id: string, meta: Record<string, unknown> = {}) {
    await cli.addAgent(repo, id, { manager: "mgr", state: "running", created_epoch: 1, ...meta });
  }

  const waitingText = (id: string) => `Your subtask ${id} is now waiting for input. Use \`ib ack ${id}\` to silence future nudges.`;
  const completeText = (id: string) => `Your subtask ${id} just completed. Use \`ib ack ${id}\` to silence future nudges.`;

  /** The child ends a turn: its Stop hook runs, by default with the manager's watchdog alive. */
  async function stop(id: string, state: "waiting" | "complete" = "waiting", managerAlive = true) {
    if (managerAlive) await heartbeat("mgr");
    const agentsDir = join(repo, ".itsybitsy", "agents");
    // No pane capture, as in a sandboxed agent that cannot reach tmux.
    const result = await processStopHook(id, state === "waiting" ? "WAITING" : "I HAVE COMPLETED THE GOAL", dirOf(id), agentsDir, {
      captureOutput: async () => null, checkGitStatus: async () => "",
    });
    await executeResultActions(result, dirOf(id), agentsDir);
  }

  /** The agent as its own watchdog sees it. */
  function watched(id: string, state: "waiting" | "complete"): Agent {
    const child = makeAgent({ id, repoPath: repo, state });
    child.meta.manager = "mgr";
    return child;
  }

  beforeEach(async () => {
    cli = await createCliFixture();
    clearTrackers();
    clearAllAgentsCache(); // it expires by the clock, which every test sets back
    setWatchdogCaptureTmux(async () => "");
    setUserHome(cli.home);
    at(0);
    repo = await cli.addRepo("project");
    await cli.addAgent(repo, "mgr", { state: "waiting", tmux_session: "session-mgr", created_epoch: 1 });
    manager = makeAgent({ id: "mgr", repoPath: repo });
    manager.meta.tmux_session = "session-mgr";
    queue = agentOutboxDir(manager);
    typed = [];
    quotaSessions = new Set();
    quotaScreen = await Bun.file(import.meta.dir + "/fixtures/agy-individual-quota.txt").text();
    setSendSpawnRunner((cmd) => {
      const literal = cmd.indexOf("-l");
      if (cmd.includes("send-keys") && literal >= 0) typed.push(cmd.at(-1)!);
      const quota = cmd.includes("capture-pane") && [...quotaSessions].some(session => cmd.includes(`=${session}:`));
      return makeSpawnResult(0, quota ? quotaScreen : "");
    });
  });

  afterEach(async () => {
    setSystemTime();
    clearTrackers();
    resetWatchdogCaptureTmux();
    resetSendSpawnRunner();
    resetUserHome();
    await cli.cleanup();
  });

  test("notices are held for 30 s, then every child goes out in one message", async () => {
    expect(CHILD_NOTICE_HOLD_MS).toBe(30_000);
    for (const id of ["a", "b", "c"]) await addChild(id);
    await stop("a");
    at(20_000);
    await stop("b");
    await stop("c", "complete");
    at(CHILD_NOTICE_HOLD_MS - 1);
    await watchdogDrain();
    expect(typed).toEqual([]);

    // b and c have not waited the full time, but join the message for a.
    at(CHILD_NOTICE_HOLD_MS);
    for (const id of ["a", "b", "c"]) await heartbeat(id);
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: 2 subtasks are waiting for input: a, b. 1 subtask completed: c. "
      + "Use `ib ack <agent-id>` to silence future nudges."]);
    expect(await queued()).toEqual([]);

    at(10 * CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toHaveLength(1);
  });

  test("other messages are not held", async () => {
    await addChild("a");
    await stop("a");
    await sendMessage(manager, "need a decision", { fromAgent: "a", cwd: "/" });
    await sendMessage(manager, "hello", { fromAgent: "", cwd: "/" });
    await watchdogDrain();
    expect(typed).toEqual(["[sent by agent a]: need a decision", "[sent by user]: hello"]);
    expect(await queued()).toEqual([waitingText("a")]);
  });

  test("a due notice goes first, and only messages scheduled for later stay queued", async () => {
    await heartbeat("mgr");
    await sendMessage(manager, "on time", { fromAgent: "", cwd: "/", deliverAtMs: START + CHILD_NOTICE_HOLD_MS });
    await sendMessage(manager, "later", { fromAgent: "", cwd: "/", deliverAtMs: START + 10 * CHILD_NOTICE_HOLD_MS });
    await addChild("a");
    await stop("a");
    at(CHILD_NOTICE_HOLD_MS);
    await heartbeat("mgr");
    await sendMessage(manager, "hello", { fromAgent: "", cwd: "/" });
    await watchdogDrain();
    expect(typed).toEqual([`[sent by watchdog]: ${waitingText("a")}`, "[sent by user]: on time", "[sent by user]: hello"]);
    expect(await queued()).toEqual(["later"]);
  });

  test("queueing leaves the manager's state alone, and delivery sets it to running", async () => {
    await addChild("a");
    await stop("a");
    const state = async () => (await readAgentMeta(dirOf("mgr"))).meta?.state;
    await watchdogDrain();
    expect(await state()).toBe("waiting");
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([`[sent by watchdog]: ${waitingText("a")}`]);
    expect(await state()).toBe("running");
  });

  test("a child that resumed is dropped, and the manager is never woken", async () => {
    await addChild("a");
    await stop("a");
    at(10_000);
    await writeAgentState(dirOf("a"), "running");
    await watchdogDrain();
    expect(await queued()).toEqual([]);
    expect(await managerLog()).toContain("Dropped the waiting notice about a: its state is now running");
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([]);
    expect((await readAgentMeta(dirOf("mgr"))).meta?.state).toBe("waiting");
  });

  test("a child that resumed and stopped between two drains starts a new hold", async () => {
    await addChild("a");
    await stop("a");
    at(28_000);
    await writeAgentState(dirOf("a"), "running");
    await stop("a");
    expect(await queued()).toHaveLength(1);
    at(CHILD_NOTICE_HOLD_MS + 5_000);
    await watchdogDrain();
    expect(typed).toEqual([]);
    at(28_000 + CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toHaveLength(1);
  });

  test("acknowledged and closed children are dropped, and the others still go out", async () => {
    for (const id of ["acked", "closed", "a"]) {
      await addChild(id);
      await stop(id, "complete");
    }
    const metaPath = join(dirOf("acked"), "meta.json");
    await Bun.write(metaPath, JSON.stringify({ ...await Bun.file(metaPath).json(), ack: { state: "complete", by: "mgr", at: 1 } }));
    await rm(dirOf("closed"), { recursive: true });
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([`[sent by watchdog]: ${completeText("a")}`]);
    expect(await queued()).toEqual([]);
    expect(await managerLog()).toContain("notice about acked: it is acknowledged");
    expect(await managerLog()).toContain("notice about closed: it is closed");
  });

  describe("work in flight", () => {
    test("a waiting child with a background shell is dropped", async () => {
      await addChild("builder");
      await stop("builder");
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("builder", true);
      await watchdogDrain();
      expect(typed).toEqual([]);
      expect(await queued()).toEqual([]);
      expect(await managerLog()).toContain("notice about builder: it has work in flight");
    });

    test("a notice that is not due stays queued while the child has a background shell", async () => {
      for (const id of ["a", "builder"]) await addChild(id);
      await stop("a");
      at(20_000);
      await stop("builder");
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("a");
      await heartbeat("builder", true);
      await watchdogDrain();
      expect(typed).toEqual([`[sent by watchdog]: ${waitingText("a")}`]);
      expect(await queued()).toEqual([waitingText("builder")]);

      at(20_000 + CHILD_NOTICE_HOLD_MS);
      await heartbeat("builder");
      await watchdogDrain();
      expect(typed.at(-1)).toBe(`[sent by watchdog]: ${waitingText("builder")}`);
    });

    test("a waiting child with a running child of its own is dropped", async () => {
      await addChild("lead");
      await stop("lead");
      await cli.addAgent(repo, "grandchild", { manager: "lead", state: "running", created_epoch: 1 });
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("lead");
      await watchdogDrain();
      expect(typed).toEqual([]);
      expect(await queued()).toEqual([]);
    });

    test.each([["exited", 0], ["died", 2147483647]])("a reading from a watchdog that has %s is not used", async (_how, watchdogPid) => {
      await addChild("builder");
      await stop("builder");
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("builder", true, watchdogPid);
      await watchdogDrain();
      expect(typed).toEqual([`[sent by watchdog]: ${waitingText("builder")}`]);
    });

    test("a complete child is reported whatever its pane shows", async () => {
      await addChild("a");
      await stop("a", "complete");
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("a", true);
      await watchdogDrain();
      expect(typed).toEqual([`[sent by watchdog]: ${completeText("a")}`]);
    });

    test("a reading from before the child began to wait is not used", async () => {
      for (const id of ["a", "b"]) await addChild(id);
      await stop("a");
      at(CHILD_NOTICE_HOLD_MS - 1_000);
      await heartbeat("b"); // the build started right after this reading
      await stop("b");
      at(CHILD_NOTICE_HOLD_MS);
      await heartbeat("a");
      await watchdogDrain();
      expect(typed).toEqual([`[sent by watchdog]: ${waitingText("a")}`]);
      expect(await queued()).toEqual([waitingText("b")]);

      // Due by now. With no newer reading at all, the notice still goes out.
      at(2 * CHILD_NOTICE_HOLD_MS);
      await watchdogDrain();
      expect(typed).toHaveLength(2);
      expect(await queued()).toEqual([]);
    });
  });

  test("the completion fallback joins the Stop hook's notice", async () => {
    await addChild("a");
    await stop("a", "complete");
    const child = watched("a", "complete");
    for (let i = 1; i <= COMPLETE_FALLBACK_DELAY_TICKS; i++) {
      at(i * POLL_INTERVAL_MS);
      await heartbeat("mgr");
      await tick([manager, child]);
    }
    expect(Date.now()).toBeLessThan(START + CHILD_NOTICE_HOLD_MS);
    expect(await queued()).toHaveLength(2);
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: Your subtask a recently completed. Use `ib ack a` to silence future nudges."]);
    expect(await queued()).toEqual([]);
  });

  test("the fallback does not repeat a completion that went out early with another notice", async () => {
    for (const id of ["a", "c"]) await addChild(id);
    await stop("a");
    at(CHILD_NOTICE_HOLD_MS - 5_000);
    await stop("c", "complete");
    at(CHILD_NOTICE_HOLD_MS);
    await heartbeat("a");
    await watchdogDrain();
    expect(typed).toHaveLength(1);
    expect(typed[0]).toContain("1 subtask completed: c.");

    const fallback = async () => {
      await heartbeat("mgr");
      const { meta } = await readAgentMeta(dirOf("c"));
      const child = watched("c", "complete");
      child.meta.state_updated_at = meta!.state_updated_at;
      for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick([manager, child]);
      expect(await queued()).toHaveLength(1);
    };
    at(CHILD_NOTICE_HOLD_MS + 10_000);
    await fallback();
    at(3 * CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toHaveLength(1);
    expect(await queued()).toEqual([]);
    expect(await managerLog()).toContain("Dropped the complete notice about c: it was already reported");

    // The next completion is reported again.
    await writeAgentState(dirOf("c"), "running");
    await writeAgentState(dirOf("c"), "complete");
    await fallback();
    at(4 * CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toHaveLength(2);
  });

  test("waiting reminders are merged and keep their position in the schedule", async () => {
    const children = ["a", "b"].map(id => watched(id, "waiting"));
    const waitingSince = START / 1000 - 240;
    for (const { id } of children) await addChild(id, { state: "waiting", state_updated_at: waitingSince });
    await heartbeat("mgr");
    for (let i = 0; i < INITIAL_NOTIFY_TICKS; i++) await tick([manager, ...children]);
    // The hold starts when a reminder is queued, not when the child stopped.
    at(CHILD_NOTICE_HOLD_MS - 1);
    await watchdogDrain();
    expect(typed).toEqual([]);
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: 2 subtasks are waiting for input: a (reminder 1/5), b (reminder 1/5). "
      + "Use `ib ack <agent-id>` to silence future nudges."]);
  });

  test("a spawner in another repo gets the child's full address", async () => {
    const other = await cli.addRepo("other");
    await cli.addAgent(other, "boss", { state: "waiting", tmux_session: "session-boss", created_epoch: 1 });
    const boss = makeAgent({ id: "boss", repoPath: other });
    await writeAgentTransient(join(other, ".itsybitsy", "agents", "boss"), {
      watchdog_pid: process.pid, updated_at_ms: Date.now(), has_background_tasks: false,
      tmux_compacting: false, tmux_rate_limited: false, tmux_api_error: false,
      tmux_api_terms: false, tmux_api_safeguard: false,
    });
    const child = watched("a", "complete");
    child.meta.manager = null;
    child.meta.spawned_by = { agent_id: "boss", repo_path: other };
    await addChild("a", { manager: null, state: "complete" });
    for (let i = 0; i < COMPLETE_FALLBACK_DELAY_TICKS; i++) await tick([boss, child]);
    const [notice] = await readOutbox(agentOutboxDir(boss));
    expect(notice?.watchdogNotice?.child).toEqual({
      id: "a", repoPath: repo, state: "complete", address: "@project/a", ackHint: true,
    });
  });

  test("a child on a Gemini quota screen does not hold back the others", async () => {
    for (const id of ["a", "limited"]) await addChild(id);
    await heartbeat("mgr");
    for (const id of ["a", "limited"]) {
      await writeAgentState(dirOf(id), "complete");
      await sendMessage(manager, completeText(id), {
        fromAgent: WATCHDOG_SENTINEL, cwd: "/",
        watchdogNotice: { geminiSession: `session-${id}`, child: { id, repoPath: repo, state: "complete", address: id } },
      });
    }
    quotaSessions.add("session-limited");
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([`[sent by watchdog]: ${completeText("a")}`]);
    expect(await queued()).toEqual([completeText("limited")]);
    quotaSessions.clear();
    await watchdogDrain();
    expect(typed).toHaveLength(2);
    expect(await queued()).toEqual([]);
  });

  test("a due notice on a Gemini quota screen does not release a younger one", async () => {
    for (const id of ["limited", "a"]) await addChild(id);
    await heartbeat("mgr");
    await writeAgentState(dirOf("limited"), "complete");
    await sendMessage(manager, completeText("limited"), {
      fromAgent: WATCHDOG_SENTINEL, cwd: "/",
      watchdogNotice: { geminiSession: "session-limited", child: { id: "limited", repoPath: repo, state: "complete", address: "limited" } },
    });
    quotaSessions.add("session-limited");
    at(20_000);
    await stop("a", "complete");
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([]);
    expect(await queued()).toHaveLength(2);
    at(20_000 + CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual([`[sent by watchdog]: ${completeText("a")}`]);
  });

  test("a failed delivery keeps every merged notice", async () => {
    for (const id of ["a", "b"]) {
      await addChild(id);
      await stop(id, "complete");
    }
    at(CHILD_NOTICE_HOLD_MS);
    setSendSpawnRunner(() => makeSpawnResult(1, "", "no server"));
    expect((await watchdogDrain()).ok).toBe(false);
    expect(await queued()).toHaveLength(2);

    setSendSpawnRunner((cmd) => {
      if (cmd.includes("send-keys") && cmd.includes("-l")) typed.push(cmd.at(-1)!);
      return makeSpawnResult(0, "");
    });
    typed = [];
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: 2 subtasks completed: a, b. Use `ib ack <agent-id>` to silence future nudges."]);
    expect(await queued()).toEqual([]);
  });

  test("without a live watchdog for the manager, a notice is delivered at once", async () => {
    await addChild("a");
    await stop("a", "waiting", false);
    expect(typed).toEqual([`[sent by watchdog]: ${waitingText("a")}`]);
    expect(await queued()).toEqual([]);
  });

  /** Run the real watchdog process loop of `id` for `count` polls. */
  async function runWatchdog(id: string, count: number, afterPoll: (poll: number) => Promise<void> = async () => {}) {
    let polls = 0;
    setPerAgentExistsSync(() => polls < count);
    setPerAgentCaptureTmux(async () => { polls++; return ""; });
    setPerAgentVisibleCaptureTmux(async () => "");
    setPerAgentProbeTmuxPane(async () => ({ status: "live" }));
    setPerAgentSleep(() => afterPoll(polls));
    setPerAgentSpawnBroker({ setup: async () => null, process: async () => {} });
    try {
      await runPerAgentWatchdog(id, repo);
      expect(polls).toBe(count);
    } finally {
      resetPerAgentExistsSync();
      resetPerAgentCaptureTmux();
      resetPerAgentVisibleCaptureTmux();
      resetPerAgentProbeTmuxPane();
      resetPerAgentSleep();
      resetPerAgentSpawnBroker();
      resetPerAgentDrain();
    }
  }

  test("the watchdog loop holds child notices while it delivers other messages", async () => {
    await addChild("a");
    await stop("a");
    await sendMessage(manager, "hello", { fromAgent: "", cwd: "/" });
    await runWatchdog("mgr", 3);
    expect(typed).toEqual(["[sent by user]: hello"]);
    expect(await queued()).toEqual([waitingText("a")]);
  });

  test("a Codex completion goes out 30 s after the child finished, not after its notice was queued", async () => {
    await addChild("c", { model: "codex:gpt-6.2-sol" });
    await writeAgentState(dirOf("c"), "complete");
    await heartbeat("mgr");
    await runWatchdog("c", COMPLETE_FALLBACK_DELAY_TICKS, async poll => {
      at(poll * POLL_INTERVAL_MS);
      await heartbeat("mgr");
    });
    const [notice] = await readOutbox(queue);
    expect(notice!.enqueuedAtMs).toBeGreaterThan(START);
    at(CHILD_NOTICE_HOLD_MS - 1);
    await watchdogDrain();
    expect(typed).toEqual([]);
    at(CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: Your subtask c recently completed. Use `ib ack c` to silence future nudges."]);
  });

  test("a Codex child that runs and completes again between two polls is reported", async () => {
    await addChild("c", { model: "codex:gpt-6.2-sol" });
    await writeAgentState(dirOf("c"), "complete");
    await heartbeat("mgr");
    await runWatchdog("c", 2 * COMPLETE_FALLBACK_DELAY_TICKS, async poll => {
      if (poll !== COMPLETE_FALLBACK_DELAY_TICKS) return;
      expect(await queued()).toHaveLength(1);
      // The manager's watchdog sees the child running. The child's own never does.
      await writeAgentState(dirOf("c"), "running");
      await watchdogDrain();
      expect(await queued()).toEqual([]);
      at(4_000);
      await writeAgentState(dirOf("c"), "complete");
    });
    expect(await queued()).toHaveLength(1);
    at(4_000 + CHILD_NOTICE_HOLD_MS);
    await watchdogDrain();
    expect(typed).toEqual(["[sent by watchdog]: Your subtask c recently completed. Use `ib ack c` to silence future nudges."]);
  });

  test("a record with an invalid child is an ordinary message", async () => {
    await mkdir(queue, { recursive: true });
    const record = (child: unknown) => JSON.stringify({
      id: crypto.randomUUID(), message: "notice", fromAgent: WATCHDOG_SENTINEL, raw: false, enqueuedAtMs: START, watchdogNotice: { child },
    });
    const valid = { id: "a", repoPath: repo, state: "waiting", address: "a" };
    const invalid = [{ ...valid, id: "../a" }, { ...valid, repoPath: "relative" }, { ...valid, state: "running" }, { ...valid, address: 1 }, "a"];
    await Bun.write(join(queue, "outbox.jsonl"), [valid, ...invalid].map(record).join("\n") + "\n");
    expect((await readOutbox(queue)).map(message => message.watchdogNotice?.child)).toEqual([valid as ChildNotice, ...invalid.map(() => undefined)]);
  });
});

describe("mergeChildNotices", () => {
  const notice = (child: Partial<ChildNotice> & { id: string }, message = `about ${child.id}`): OutboxMessage => ({
    id: crypto.randomUUID(), message, fromAgent: WATCHDOG_SENTINEL, raw: false, enqueuedAtMs: 0,
    watchdogNotice: { child: { repoPath: "/repo", state: "waiting", address: child.id, ...child } },
  });

  test("one child keeps the text of its latest notice", () => {
    expect(mergeChildNotices([notice({ id: "a" }, "first"), notice({ id: "a" }, "second")])).toBe("second");
  });

  test("lists each child once, with its reminder and one ack hint", () => {
    expect(mergeChildNotices([
      notice({ id: "a" }),
      notice({ id: "b", address: "@other/b", repoPath: "/other", reminder: "reminder 2/5", ackHint: true }),
      notice({ id: "a", reminder: "reminder 1/5", ackHint: true }),
      notice({ id: "c", state: "complete" }),
      notice({ id: "d", state: "complete" }),
    ])).toBe("2 subtasks are waiting for input: a (reminder 1/5), @other/b (reminder 2/5). 2 subtasks completed: c, d. "
      + "Use `ib ack <agent-id>` to silence future nudges.");
  });

  test("a repo path through a symlink is the same child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-child-notices-"));
    try {
      await mkdir(join(dir, "repo"));
      await symlink(join(dir, "repo"), join(dir, "link"));
      expect(mergeChildNotices([
        notice({ id: "a", state: "complete", repoPath: join(dir, "repo") }, "first"),
        notice({ id: "a", state: "complete", repoPath: join(dir, "link") }, "second"),
      ])).toBe("second");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("agents with the same id in two repos stay separate", () => {
    expect(mergeChildNotices([
      notice({ id: "a", state: "complete" }),
      notice({ id: "a", state: "complete", repoPath: "/other", address: "@other/a" }),
    ])).toBe("2 subtasks completed: a, @other/a.");
  });
});
