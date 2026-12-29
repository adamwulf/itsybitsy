/**
 * The right-pane reads of a paired machine's agent (plan Phase 8a, SPEC §20.4
 * "Agent right-pane reads"): the host readers in agent-reads.ts over real git
 * repos and files, served by the responder's op entries and read back by the
 * dialer's `request…` functions over the in-memory link. The op table's
 * shared rules (pairing re-checks, error cleaning, malformed replies) are in
 * peer-link-helpers.test.ts.
 */
import { mock, afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Subprocess } from "bun";
import { chmod, mkdir, mkdtemp, rm, symlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProcessLights, pathsProjection, type AgentProbe, type GitStatusProbe } from "../agent-probe";
import {
  agentWorktreePath, isPidAliveCtx, isPidAliveSinceCtx, isPidAliveSinceUncached, parseDenials, processStartEpochSecondsCtx, readAgentFileWindow,
  readAgentLog, readCachedProcessStart, resetProcessStartEpochSecondsCache, statAgentFileSize, writeCachedProcessStart,
  type Agent, type DenialEntry, type LogWindow,
} from "../agents";
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { gitStatusSpawnCtx, probeWorktreeGitStatus } from "../git-status";
import { diffAgent, diffStatusSpawnCtx, statusAgent } from "../ib-commands";
import { readBoundedProcessStart, readProcessStart } from "../process-table";
import { agentWorktree } from "../runtime-names";
import { resolvePathsConfig, type PathsConfig } from "../sandbox";
import { isSandboxedProcess } from "../sandbox-detect";
import { processGroupHelperReady, testGroupExitWaitMs, useProcessGroupAssertions } from "../test-process-group";
import { makeAgent, waitFor } from "../test-utils";
import { runCmd, type SpawnFn, type SpawnResult } from "../types";
import {
  isCollectorAlert, MAX_PEER_DENIALS, PEER_DENIALS_DEADLINE_MS, PEER_GIT_DEADLINE_MS, PEER_LOG_FILE_NAMES, PEER_LOG_FILES, PEER_LOG_WINDOW_LIMITS,
  PEER_PROBE_DEADLINE_MS, PEER_PROBE_OUTPUT_BYTES, readAgentDenials, readAgentDiffText, readAgentLogWindow, readAgentProbe, readAgentStatusText,
  type AgentLogRead, type AgentTextRead, type DeadlineTimer, type GitReadBounds, type PeerDenials, type PeerLogFile, type PeerLogWindowRequest,
} from "./agent-reads";
import { irohAddonLoaderCtx } from "./iroh";
import {
  PEER_CLOSE, PEER_MAX_REPLY_BYTES, PEER_TEXT_CUT_LINE, PeerErrorReply, requestAgentDenials, requestAgentDiffText,
  requestAgentLog, requestAgentProbe, requestAgentStatus, RightPaneReadSlots, serveTrustedConnection, toRemoteAgents, type PeerResponderDeps,
} from "./peer-link";
import { catchDefaultDeadline } from "./test-default-deadline";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("an agent-reads test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

/**
 * B serves the trusted ALPN with `deps` on its end of a memory link; A's end
 * dials. `written` records every write and finish B's responder makes on a
 * request stream, attempted ones included (after a close they throw).
 */
function serve(deps: Partial<PeerResponderDeps>) {
  const link = createMemoryLink(ID_A, ID_B);
  const written: string[] = [];
  const acceptBi = link.b.acceptBi.bind(link.b);
  link.b.acceptBi = async () => {
    const stream = await acceptBi();
    const write = stream.write.bind(stream);
    const finish = stream.finish.bind(stream);
    stream.write = async bytes => { written.push(new TextDecoder().decode(bytes)); return write(bytes); };
    stream.finish = async () => { written.push("FIN"); return finish(); };
    return stream;
  };
  const done = serveTrustedConnection(link.b, {
    setTimer: createFakeClock().setTimer,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    peerName: async () => "Alice",
    log: () => {},
    ...deps,
  });
  return {
    a: link.a,
    written,
    close: async () => { link.a.close(PEER_CLOSE.done, "done"); await done; },
  };
}

/** Send `request` on a new stream of A's end without waiting for its reply (the test then disconnects). */
async function sendRequest(conn: MemoryConnection, request: unknown): Promise<void> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
}

/** The four readers and the probe over `agents`, as `startDashboard` gives them to the responder. */
function readers(agents: Agent[]): Partial<PeerResponderDeps> {
  return {
    readDiffText: (repo, id, signal) => readAgentDiffText(agents, repo, id, { signal }),
    readStatus: (repo, id, signal) => readAgentStatusText(agents, repo, id, { signal }),
    readLog: (repo, id, file, window, signal) => readAgentLogWindow(agents, repo, id, file, window, { signal }),
    readDenials: (repo, id, signal) => readAgentDenials(agents, repo, id, { signal }),
    readProbe: (repo, id, signal) => readAgentProbe(() => ({ agents, liveTmuxSessions: new Set() }), repo, id, { signal }),
  };
}

/** One raw JSON request on A's end: the reply bytes, or the error. */
async function rawRequest(conn: MemoryConnection, request: unknown): Promise<Uint8Array> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
  return stream.readToEnd(PEER_MAX_REPLY_BYTES);
}

const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));

const commit = (cwd: string, message: string) =>
  Bun.$`git -c user.name=test -c user.email=test@example.org -c commit.gpgsign=false commit -qm ${message}`.cwd(cwd).quiet();

const { startHelper, expectGroupsStopped } = useProcessGroupAssertions();
const groupExitWaitMs = await testGroupExitWaitMs();
const helperGit = (pidFile: string, then: string) => ["sh", "-c", startHelper(pidFile) + "\nexec " + then];

/**
 * A read's deadline that only the test fires: `deadlineTimer` is the bounds'
 * seam, and `fire()` fires every deadline armed and not yet cancelled. A test
 * fires it once the read has reached the point it tests, so load can only
 * make the test slower, never fire the deadline early.
 */
function testDeadline() {
  const armed: { fire: () => void; over: boolean }[] = [];
  const deadlineTimer: DeadlineTimer = (_ms, fire) => {
    const deadline = { fire, over: false };
    armed.push(deadline);
    return () => { deadline.over = true; };
  };
  const fire = () => {
    const due = armed.filter(deadline => !deadline.over);
    if (due.length === 0) throw new Error("no read's deadline is armed");
    for (const deadline of due) {
      deadline.over = true;
      deadline.fire();
    }
  };
  return { deadlineTimer, fire };
}

describe("DIFF and STATUS over real git repos", () => {
  let root: string;
  let repo: string;
  let worker: Agent;
  let idle: Agent;
  let unmade: Agent;

  /**
   * A repo whose manager `mgr` (the main checkout, on `agent/mgr`) has the
   * worker `worker` and the worker `idle`, both forked from it. The manager
   * commits again after they fork; `worker` commits a text and a binary
   * change, then edits and adds files without committing; `idle` commits
   * nothing. `unmade` has no worktree.
   */
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ib-agent-reads-git-"));
    repo = join(root, "app");
    await mkdir(repo);
    await Bun.$`git init -qb main`.cwd(repo).quiet();
    await Bun.write(join(repo, "base.txt"), "base\n");
    await Bun.$`git add base.txt`.cwd(repo).quiet();
    await commit(repo, "base");
    await Bun.$`git checkout -qb agent/mgr`.cwd(repo).quiet();
    await Bun.write(join(repo, "manager.txt"), "manager work before the fork\n");
    await Bun.$`git add manager.txt`.cwd(repo).quiet();
    await commit(repo, "manager work");

    const agent = (id: string) => {
      const a = makeAgent({ id, repoName: "App", repoRegistryName: "App", repoPath: repo, state: "running" });
      a.meta.manager = "mgr";
      return a;
    };
    worker = agent("worker");
    idle = agent("idle");
    unmade = agent("unmade");
    for (const id of ["worker", "idle"]) {
      await Bun.$`git worktree add -qb agent/${id} ${agentWorktree(repo, id)} agent/mgr`.cwd(repo).quiet();
    }

    // The parent's later commit: in the parent only, so neither worker's diff shows it.
    await Bun.write(join(repo, "manager-later.txt"), "manager only, after the fork\n");
    await Bun.$`git add manager-later.txt`.cwd(repo).quiet();
    await commit(repo, "manager later");

    const tree = agentWorktree(repo, "worker");
    await Bun.write(join(tree, "worker.txt"), "committed by the worker\n");
    await Bun.write(join(tree, "image.bin"), Uint8Array.of(0, 1, 2, 0xff, 0, 0x1b, 0x5b));
    await Bun.$`git add worker.txt image.bin`.cwd(tree).quiet();
    await commit(tree, "worker change");
    await Bun.write(join(tree, "worker.txt"), "an uncommitted edit\n");
    await Bun.write(join(tree, "untracked.txt"), "never added\n");
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  test("DIFF is the committed branch against its parent: not the parent's later commits, not uncommitted edits, a binary change as git's line", async () => {
    const side = serve(readers([worker, idle]));
    try {
      const text = await requestAgentDiffText(side.a, "app", "worker");
      // Exactly what the local DIFF pane shows before its colors.
      expect(text).toBe((await diffAgent(worker)).stdout);
      expect(text).toContain("+committed by the worker");
      expect(text).toContain("Binary files /dev/null and b/image.bin differ");
      expect(text).not.toContain("manager");
      expect(text).not.toContain("uncommitted");
      expect(text).not.toContain("untracked");
      expect(text).not.toMatch(/[\x00\x1b\xff]/);
    } finally { await side.close(); }
  });

  test("an empty DIFF is `(no output)`, and a git failure is its stderr, as locally", async () => {
    const side = serve(readers([worker, idle, unmade]));
    try {
      expect(await requestAgentDiffText(side.a, "App", "idle")).toBe("(no output)");
      expect(await requestAgentDiffText(side.a, "App", "unmade")).toBe("Agent 'unmade' has no worktree");
      expect(await requestAgentStatus(side.a, "App", "unmade")).toBe("Agent 'unmade' has no worktree");
    } finally { await side.close(); }
  });

  test("STATUS is statusAgent's output: worktree path, branch, commit subjects, uncommitted file names", async () => {
    const side = serve(readers([worker, idle]));
    try {
      const text = await requestAgentStatus(side.a, "app", "worker");
      expect(text).toBe((await statusAgent(worker)).stdout);
      expect(text).toStartWith(`Agent: worker\nBranch: agent/worker\nWorktree: ${agentWorktree(repo, "worker")}\n`);
      expect(text).toContain("═══ Commits (1) vs agent/mgr ═══");
      // statusAgent trims each git output, so a section's first line loses its indent.
      expect(text).toMatch(/^ *[0-9a-f]+ worker change$/m);
      expect(text).toMatch(/^ ?M worker\.txt$/m);
      expect(text).toContain("?? untracked.txt");
      expect(await requestAgentStatus(side.a, "app", "idle")).toContain("═══ No commits vs agent/mgr ═══");
    } finally { await side.close(); }
  });

  /**
   * A spawn that runs each git command, except that the `sub` subcommand
   * (`git -C <tree> <sub> …`) runs `stand_in` instead, both with the options
   * the read gives (its own process group). It records every command it was
   * given and every stand-in process.
   */
  function standIn(sub: string, stand_in: string[]) {
    const spawned: string[][] = [];
    const procs: Subprocess[] = [];
    const spawn: SpawnFn = (cmd, opts) => {
      spawned.push(cmd);
      if (cmd[3] !== sub) return Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...opts }) as SpawnResult;
      const proc = Bun.spawn(stand_in, { stdout: "pipe", stderr: "pipe", ...opts });
      procs.push(proc);
      return proc as SpawnResult;
    };
    return { spawn, spawned, procs };
  }

  /** Real git with `config` added through GIT_CONFIG_COUNT, with the options the read gives. */
  function gitWithConfig(config: Record<string, string>): SpawnFn {
    const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_COUNT: String(Object.keys(config).length) };
    Object.entries(config).forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    return (cmd, opts) => Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...opts, env }) as SpawnResult;
  }

  /** The two git reads over `[worker]`, each under `bounds` and the connection's signal; `reads` gets each read's promise. */
  function boundedReaders(bounds: GitReadBounds, reads: Promise<AgentTextRead>[] = []): Partial<PeerResponderDeps> {
    const kept = (read: Promise<AgentTextRead>) => { reads.push(read); return read; };
    bounds = { groupExitWaitMs, ...bounds };
    return {
      readDiffText: (repo, id, signal) => kept(readAgentDiffText([worker], repo, id, { signal, bounds })),
      readStatus: (repo, id, signal) => kept(readAgentStatusText([worker], repo, id, { signal, bounds })),
    };
  }

  // DIFF hangs in `git diff`; STATUS in its first `git log`, after its merge-base.
  test.each([["agent-diff-text", "diff", "Agent diff"], ["agent-status", "log", "Agent status"]] as const)(
    "%s past the host deadline: the group is signaled, git is reaped, and the read is refused", async (op, sub, what) => {
      const pidFile = join(root, `${op}-deadline.pid`);
      const { spawn, spawned, procs } = standIn(sub, helperGit(pidFile, "sleep 60"));
      const deadline = testDeadline();
      const side = serve(boundedReaders({ deadlineMs: 300, maxBytes: PEER_MAX_REPLY_BYTES, spawn, deadlineTimer: deadline.deadlineTimer }));
      try {
        const reply = rawRequest(side.a, { op, repo: "app", id: "worker" });
        // The deadline passes once merge-base is done and git hangs in the command under test, its helper started.
        await waitFor(async () => procs.length === 1 && await processGroupHelperReady(pidFile), { message: "the stand-in git and its helper" });
        deadline.fire();
        expect(decode(await reply)).toEqual({ op: "error", reason: `${what} took longer than 0.3 s` });
        // Git is reaped before the reply goes out.
        expect(procs).toHaveLength(1);
        expect(procs[0]!.signalCode).toBe("SIGKILL");
        await expectGroupsStopped(pidFile, procs);
        expect(spawned.map(cmd => cmd[3])).toEqual(["merge-base", sub]);
        await Bun.sleep(100);
        expect(spawned).toHaveLength(2);
      } finally { await side.close(); }
    });

  test("without a deadline timer in its bounds, the host deadline is a setTimeout of deadlineMs, cleared once the read is refused", async () => {
    // merge-base, the first command, hangs until the test fires the deadline.
    const { spawn, spawned, procs } = standIn("merge-base", ["sleep", "60"]);
    // A length nothing else in the test arms.
    const deadlineMs = 4321;
    const side = serve(boundedReaders({ deadlineMs, maxBytes: PEER_MAX_REPLY_BYTES, spawn }));
    const timeouts = catchDefaultDeadline(deadlineMs);
    try {
      const reply = rawRequest(side.a, { op: "agent-diff-text", repo: "app", id: "worker" });
      await waitFor(() => procs.length === 1, { message: "the stand-in git merge-base" });
      // Armed once, with the bounds' deadlineMs, before the read's first git.
      expect(timeouts.caught.map(t => [t.fired, t.cleared])).toEqual([[false, false]]);
      timeouts.fire();
      expect(decode(await reply)).toEqual({ op: "error", reason: "Agent diff took longer than 4.321 s" });
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      expect(spawned.map(cmd => cmd[3])).toEqual(["merge-base"]);
      // The read's finally cleared it.
      expect(timeouts.caught.map(t => [t.fired, t.cleared])).toEqual([[true, true]]);
    } finally {
      timeouts.restore();
      await side.close();
    }
  });

  test("a DIFF read refused at the host deadline frees its slot: the peer's next read is admitted and runs git again", async () => {
    const { spawn, spawned, procs } = standIn("diff", ["sleep", "60"]);
    // One slot, so a slot the refused read kept would refuse the next read as busy.
    const slots = new RightPaneReadSlots(1, 1);
    const deadline = testDeadline();
    const side = serve({ ...boundedReaders({ deadlineMs: 300, maxBytes: PEER_MAX_REPLY_BYTES, spawn, deadlineTimer: deadline.deadlineTimer }), rightPaneReads: slots });
    try {
      const refused = { op: "error", reason: "Agent diff took longer than 0.3 s" };
      // Each read's deadline passes once its merge-base is done and its `git diff` hangs.
      let reply = rawRequest(side.a, { op: "agent-diff-text", repo: "app", id: "worker" });
      await waitFor(() => procs.length === 1, { message: "the first read's stand-in git diff" });
      deadline.fire();
      expect(decode(await reply)).toEqual(refused);
      await waitFor(() => slots.size === 0, { message: "the slot released" });
      reply = rawRequest(side.a, { op: "agent-diff-text", repo: "app", id: "worker" });
      await waitFor(() => procs.length === 2, { message: "the second read's stand-in git diff" });
      deadline.fire();
      expect(decode(await reply)).toEqual(refused);
      expect(spawned.map(cmd => cmd[3])).toEqual(["merge-base", "diff", "merge-base", "diff"]);
    } finally { await side.close(); }
  });

  test("a read refused as busy runs no git", async () => {
    const { spawn, spawned } = standIn("diff", ["sleep", "60"]);
    const slots = new RightPaneReadSlots(1, 1);
    const side = serve({ ...boundedReaders({ deadlineMs: 300, maxBytes: PEER_MAX_REPLY_BYTES, spawn }), rightPaneReads: slots });
    const release = slots.acquire(ID_A)!;
    try {
      for (const op of ["agent-diff-text", "agent-status"]) {
        expect(decode(await rawRequest(side.a, { op, repo: "app", id: "worker" }))).toEqual({ op: "error", reason: "busy, try again" });
      }
      await Bun.sleep(50);
      expect(spawned).toEqual([]);
    } finally {
      release();
      await side.close();
    }
  });

  test.each([["agent-diff-text", "diff"], ["agent-status", "log"]] as const)(
    "%s whose requester disconnects mid-read: the group is signaled, git is reaped, and nothing is sent", async (op, sub) => {
      const pidFile = join(root, `${op}-disconnect.pid`);
      const { spawn, spawned, procs } = standIn(sub, helperGit(pidFile, "sleep 60"));
      const reads: Promise<AgentTextRead>[] = [];
      // A deadline far past the test's: only the disconnect stops this read.
      const side = serve(boundedReaders({ deadlineMs: 60_000, maxBytes: PEER_MAX_REPLY_BYTES, spawn }, reads));
      try {
        await sendRequest(side.a, { op, repo: "app", id: "worker" });
        await waitFor(async () => procs.length === 1 && await processGroupHelperReady(pidFile),
          { message: "the stand-in git and its helper" });
        side.a.close(PEER_CLOSE.done, "requester gone");
        // The read waits for git to exit before giving up.
        await expect(reads[0]!).rejects.toThrow("Peer connection closed");
        expect(procs[0]!.signalCode).toBe("SIGKILL");
        await expectGroupsStopped(pidFile, procs);
        await Bun.sleep(100);
        expect(spawned.map(cmd => cmd[3])).toEqual(["merge-base", sub]);
        expect(side.written).toEqual([]);
      } finally { await side.close(); }
    });

  test.each([["agent-diff-text", "diff"], ["agent-status", "log"]] as const)(
    "%s output past the bound: the group is signaled and the text is cut", async (op, sub) => {
      const pidFile = join(root, `${op}-cap.pid`);
      const { spawn, procs } = standIn(sub, helperGit(pidFile, "yes +line"));
      const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: 1000, spawn }));
      try {
        const shown: string[] = decode(await rawRequest(side.a, { op, repo: "app", id: "worker" })).text.split("\n");
        expect(shown.at(-1)).toBe(PEER_TEXT_CUT_LINE);
        expect(shown.filter(line => line.startsWith("+"))).toContain("+line");
        expect(procs.length).toBeGreaterThan(0);
        expect(procs.every(proc => proc.signalCode === "SIGKILL")).toBe(true);
        await expectGroupsStopped(pidFile, procs);
      } finally { await side.close(); }
    });

  test("the deadline signals the group of a real git status running an fsmonitor hook", async () => {
    // core.fsmonitor names a hook that git status runs and waits for: it starts a child and blocks.
    const hook = join(root, "fsmonitor-hook.sh");
    const pidFile = join(root, "fsmonitor-child.pid");
    await Bun.write(hook, "#!/bin/sh\n" + startHelper(pidFile) + "\nwait\n");
    await chmod(hook, 0o755);
    const git = gitWithConfig({ "core.fsmonitor": hook });
    const procs: SpawnResult[] = [];
    const spawn: SpawnFn = (cmd, opts) => {
      const proc = git(cmd, opts);
      if (cmd[3] === "status") procs.push(proc);
      return proc;
    };
    const deadline = testDeadline();
    const side = serve(boundedReaders({ deadlineMs: 2000, maxBytes: PEER_MAX_REPLY_BYTES, spawn, deadlineTimer: deadline.deadlineTimer }));
    try {
      const reply = rawRequest(side.a, { op: "agent-status", repo: "app", id: "worker" });
      // The deadline passes once git status runs the hook and the hook has started its child.
      await waitFor(() => processGroupHelperReady(pidFile), { message: "the fsmonitor hook and its child" });
      deadline.fire();
      expect(decode(await reply)).toEqual({ op: "error", reason: "Agent status took longer than 2 s" });
      await expectGroupsStopped(pidFile, procs);
    } finally { await side.close(); }
  });

  test.each([
    ["an external diff", (dir: string) => ({ "diff.external": join(dir, "helper.sh") })],
    ["a textconv filter", (dir: string) => ({ "core.attributesFile": join(dir, "attributes"), "diff.hex.textconv": join(dir, "helper.sh") })],
  ] as const)("with %s configured, the host's DIFF is git's own patch and runs no helper; STATUS is the local text", async (_name, config) => {
    const dir = await mkdtemp(join(root, "helper-"));
    const ran = join(dir, "ran");
    await Bun.write(join(dir, "helper.sh"), `#!/bin/sh\necho ran >> '${ran}'\necho "HELPER OUTPUT"\n`);
    await chmod(join(dir, "helper.sh"), 0o755);
    await Bun.write(join(dir, "attributes"), "*.bin diff=hex\n");
    const spawn = gitWithConfig(config(dir));
    const local = { run: (cmd: string[]) => runCmd(spawn, cmd) };
    // The local pane, under the same config, runs the helper.
    expect((await diffAgent(worker, local)).stdout).toContain("HELPER OUTPUT");
    expect(await Bun.file(ran).exists()).toBe(true);
    await rm(ran);
    const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: PEER_MAX_REPLY_BYTES, spawn }));
    try {
      // The text a default config gives, locally and remotely.
      expect(await requestAgentDiffText(side.a, "app", "worker")).toBe((await diffAgent(worker)).stdout);
      expect(await requestAgentStatus(side.a, "app", "worker")).toBe((await statusAgent(worker, local)).stdout);
      // STATUS's diffs (stat, numstat, name-status) run no helper locally either.
      expect(await Bun.file(ran).exists()).toBe(false);
    } finally { await side.close(); }
  });

  test("the default host deadline is 25 s, under the requester's 30 s", () => {
    expect(PEER_GIT_DEADLINE_MS).toBe(25_000);
  });

  test("DIFF output past a small bound: collection stops there and kills git, the partial line is dropped, the cut line ends it", async () => {
    // `yes` never ends: only the bound stops the read.
    const { spawn, procs } = standIn("diff", ["yes", "+line"]);
    const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: 1000, spawn }));
    try {
      // 1000 bytes are 166 whole `+line` lines and the partial `+lin`. The text fits the reply, and is still cut.
      expect(await requestAgentDiffText(side.a, "app", "worker")).toBe([...Array<string>(166).fill("+line"), PEER_TEXT_CUT_LINE].join("\n"));
      expect(procs).toHaveLength(1);
      expect(procs[0]!.signalCode).toBe("SIGKILL");
    } finally { await side.close(); }
  });

  test("error output past the bound while the output holds a partial line: the stop drops that partial line too", async () => {
    // The output's fragment arrives first; then the error output floods past the bound and stops the command.
    const { spawn, procs } = standIn("diff", ["sh", "-c", "printf '+whole\\n+partial'; sleep 0.3; yes err >&2"]);
    const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: 1000, spawn }));
    try {
      expect(await requestAgentDiffText(side.a, "app", "worker")).toBe(`+whole\n${PEER_TEXT_CUT_LINE}`);
      expect(procs).toHaveLength(1);
      expect(procs[0]!.signalCode).toBe("SIGKILL");
    } finally { await side.close(); }
  });

  test("STATUS whose commit log is cut mid-text: that output ends on a whole line, the later sections are intact, the cut line ends the text", async () => {
    const { spawn, procs } = standIn("log", ["yes", "+line"]);
    const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: 1000, spawn }));
    try {
      const text = await requestAgentStatus(side.a, "app", "worker");
      // What statusAgent prints when each `git log` gives the 166 whole lines the bound keeps.
      const whole = Array<string>(166).fill("+line").join("\n");
      const expected = await statusAgent(worker, { run: async cmd => cmd[3] === "log" ? { stdout: whole, stderr: "", exitCode: 0 } : diffStatusSpawnCtx.run(cmd) });
      expect(text).toBe(`${expected.stdout}\n${PEER_TEXT_CUT_LINE}`);
      expect(text).toContain("═══ Commits (166) vs agent/mgr ═══");
      expect(text).toContain("═══ Uncommitted Changes ═══\n");
      expect(text).toMatch(/═══ Files Changed ═══\n {2}2 files changed.*\n\n {2}added {4}image\.bin\n {2}added {4}worker\.txt +\(\+1\)\n── cut/);
      expect(text.split("\n").filter(line => line.startsWith("+"))).toEqual(Array<string>(166).fill("+line"));
      // Both `git log` stand-ins were stopped at the bound.
      expect(procs.map(proc => proc.signalCode)).toEqual(["SIGKILL", "SIGKILL"]);
    } finally { await side.close(); }
  });

  test.each([["agent-diff-text", "diff"], ["agent-status", "log"]] as const)(
    "%s output past the default bound: the reply fits, every kept line is whole, the cut line ends it", async (op, sub) => {
      const { spawn, procs } = standIn(sub, ["yes", "+line"]);
      const side = serve(boundedReaders({ deadlineMs: 10_000, maxBytes: PEER_MAX_REPLY_BYTES, spawn }));
      try {
        const bytes = await rawRequest(side.a, { op, repo: "app", id: "worker" });
        expect(bytes.length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
        const shown: string[] = decode(bytes).text.split("\n");
        expect(shown.at(-1)).toBe(PEER_TEXT_CUT_LINE);
        const output = shown.filter(line => line.startsWith("+"));
        expect(output.length).toBeGreaterThan(100_000);
        expect(output.every(line => line === "+line")).toBe(true);
        expect(procs.length).toBeGreaterThan(0);
        expect(procs.every(proc => proc.signalCode === "SIGKILL")).toBe(true);
      } finally { await side.close(); }
    });
});

describe("agent-probe over real git repos", () => {
  let root: string;
  let repo: string;
  let clean: Agent;
  let dirty: Agent;
  let managed: Agent;
  let orphan: Agent;
  let unmade: Agent;
  /** The responder's live tmux sessions: the watcher's last refresh replaces the set, as `live = …` does here. */
  let live = new Set<string>();

  /** Real git, with the options the read gives (its own process group). */
  const realGit: SpawnFn = (cmd, opts) => Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...opts }) as SpawnResult;
  const BOUNDS: GitReadBounds = { deadlineMs: 10_000, maxBytes: PEER_PROBE_OUTPUT_BYTES, spawn: realGit };

  /**
   * A repo on `main` whose manager branch `agent/mgr` is one commit ahead.
   * `clean` (no manager) commits twice and leaves nothing uncommitted;
   * `dirty` (no manager) commits nothing and has an untracked file;
   * `managed` (manager `mgr`) commits once on `agent/mgr`; `orphan`'s
   * manager `gone` has no branch; `unmade` has no worktree.
   */
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ib-agent-probe-git-"));
    repo = join(root, "app");
    await mkdir(repo);
    await Bun.$`git init -qb main`.cwd(repo).quiet();
    await Bun.write(join(repo, "base.txt"), "base\n");
    await Bun.$`git add base.txt`.cwd(repo).quiet();
    await commit(repo, "base");
    await Bun.$`git checkout -qb agent/mgr`.cwd(repo).quiet();
    await Bun.write(join(repo, "manager.txt"), "manager work\n");
    await Bun.$`git add manager.txt`.cwd(repo).quiet();
    await commit(repo, "manager work");
    await Bun.$`git checkout -q main`.cwd(repo).quiet();

    const agent = (id: string, manager: string | null) => {
      const a = makeAgent({ id, repoName: "App", repoRegistryName: "App", repoPath: repo, state: "running" });
      a.meta.manager = manager;
      a.meta.claude_pid = "";
      return a;
    };
    clean = agent("clean", null);
    dirty = agent("dirty", null);
    managed = agent("managed", "mgr");
    orphan = agent("orphan", "gone");
    unmade = agent("unmade", null);
    for (const [id, base] of [["clean", "main"], ["dirty", "main"], ["managed", "agent/mgr"], ["orphan", "main"]]) {
      await Bun.$`git worktree add -qb agent/${id} ${agentWorktree(repo, id!)} ${base}`.cwd(repo).quiet();
    }
    const work = async (id: string, files: string[]) => {
      const tree = agentWorktree(repo, id);
      for (const file of files) {
        await Bun.write(join(tree, file), `${file}\n`);
        await Bun.$`git add ${file}`.cwd(tree).quiet();
        await commit(tree, file);
      }
    };
    await work("clean", ["one.txt", "two.txt"]);
    await work("managed", ["worker.txt"]);
    await work("orphan", ["orphan.txt"]);
    await Bun.write(join(agentWorktree(repo, "dirty"), "untracked.txt"), "never added\n");
  });
  afterAll(() => rm(root, { recursive: true, force: true }));
  // The CLI light reads and writes the shared process-start cache.
  beforeEach(() => resetProcessStartEpochSecondsCache());
  afterEach(() => {
    isPidAliveCtx.reset();
    isPidAliveSinceCtx.reset();
    processStartEpochSecondsCtx.reset();
    resetProcessStartEpochSecondsCache();
    live = new Set();
  });

  /** The probe over `agents`, as `startDashboard` gives it to the responder, under `bounds`; `reads` gets each read's promise. */
  function probeReaders(agents: Agent[], bounds: GitReadBounds & { readStart?: NonNullable<Parameters<typeof readAgentProbe>[3]>["readStart"] } = BOUNDS, reads: Promise<AgentProbe>[] = [],
    readPanePids?: () => ReadonlyMap<string, number>): Partial<PeerResponderDeps> {
    bounds = { groupExitWaitMs, ...bounds };
    return {
      readProbe: (repo, id, signal) => {
        const read = readAgentProbe(() => ({ agents, liveTmuxSessions: live, tmuxPanePids: readPanePids?.() }), repo, id, { signal, bounds, readStart: bounds.readStart });
        reads.push(read);
        return read;
      },
    };
  }

  /** The worktree's short HEAD hash, as git prints it. */
  const headOf = async (id: string) => (await Bun.$`git rev-parse --short HEAD`.cwd(agentWorktree(repo, id)).text()).trim();

  /** The subcommand of a probe command: `git -C <tree> [--no-optional-locks] <sub> …`. */
  const subcommand = (cmd: string[]) => cmd[3] === "--no-optional-locks" ? cmd[4] : cmd[3];

  /**
   * `proc` as the read sees it, calling `over` once the read's run of it is
   * over: its result is then the read's, and a halt cannot fail it. Its
   * process having exited is not enough, since the read may still be reading
   * its outputs. The read awaits `exited` only once it has read both outputs
   * to their end (or to stop the command, which these tests never do before
   * `over`), and on that await notes whether it was halted. So `over` runs
   * once the read has read `exited` and the process has exited. The read's
   * reaction to that exit is then queued already (exited first: at its
   * await; read first: next to this one's, after it), so whatever a test
   * does on seeing `over` runs after it.
   */
  function watchedRun(proc: SpawnResult, over: () => void): SpawnResult {
    const exited = proc.exited;
    let awaited = false;
    let done = false;
    void exited.then(() => {
      done = true;
      if (awaited) over();
    });
    return {
      stdout: proc.stdout, stderr: proc.stderr, pid: proc.pid,
      kill: signal => proc.kill?.(signal),
      get exited() {
        if (!awaited) {
          awaited = true;
          if (done) over();
        }
        return exited;
      },
    };
  }

  /**
   * Real git, except that the `sub` subcommand runs `stand_in` instead, with
   * the options the read gives. It records every command and every stand-in,
   * and in `over` the subcommand of each real git whose run is over
   * ({@link watchedRun}).
   */
  function probeStandIn(sub: string, stand_in: string[]) {
    const spawned: string[][] = [];
    const procs: Subprocess[] = [];
    const over: string[] = [];
    const spawn: SpawnFn = (cmd, opts) => {
      spawned.push(cmd);
      if (subcommand(cmd) !== sub) return watchedRun(realGit(cmd, opts), () => over.push(subcommand(cmd)!));
      const proc = Bun.spawn(stand_in, { stdout: "pipe", stderr: "pipe", ...opts });
      procs.push(proc);
      return proc as SpawnResult;
    };
    return { spawn, spawned, procs, over };
  }

  const NO_LIGHTS = { cli: false, watchdog: false, tmux: false };
  /** An agent with no paths block: the three empty lists, `Paths: runtime roots only` on the panel. */
  const NO_PATHS = { allowRead: [], allowWrite: [], deny: [] };

  /** A CLI PID-write epoch: the CLI light then needs the process's start time. */
  const EPOCH = 1_795_000_000;
  /** A start time as `ps -o lstart=` prints one, as far as `Date.parse` is concerned. */
  const lstart = (epoch: number) => new Date(epoch * 1000).toUTCString();

  /** `agent` with a live-looking CLI PID 1111 written at {@link EPOCH}, its worktree unchanged. */
  const withCli = (agent: Agent): Agent => ({ ...agent, meta: { ...agent.meta, claude_pid: "1111", claude_pid_epoch: EPOCH } });

  /**
   * Real git, except that `ps` runs `standIn(pid)` instead, with the options
   * the read gives. It records every `ps` command with its options.
   */
  function psStandIn(standIn: (pid: string) => string[]) {
    const ps: { cmd: string[]; detached?: boolean; env?: NodeJS.ProcessEnv }[] = [];
    const procs: Subprocess[] = [];
    const spawn: SpawnFn = (cmd, opts) => {
      if (cmd[0] !== "ps") return realGit(cmd, opts);
      ps.push({ cmd, detached: opts?.detached, env: opts?.env });
      const proc = Bun.spawn(standIn(cmd[4]!), { stdout: "pipe", stderr: "pipe", ...opts });
      procs.push(proc);
      return proc as SpawnResult;
    };
    return { spawn, ps, procs };
  }

  test("the Git Status line is the local probe's: clean, dirty through an untracked file, the head, and the commits since main or the manager's branch", async () => {
    const side = serve(probeReaders([clean, dirty, managed]));
    try {
      const cases = [
        [clean, { cleanliness: "clean", head: await headOf("clean"), commits: 2 }],
        [dirty, { cleanliness: "dirty", head: await headOf("dirty"), commits: 0 }],
        // One commit since agent/mgr; it is two since main.
        [managed, { cleanliness: "clean", head: await headOf("managed"), commits: 1 }],
      ] as const;
      for (const [agent, git] of cases) {
        expect(await requestAgentProbe(side.a, "app", agent.id)).toEqual({ lights: NO_LIGHTS, git, paths: NO_PATHS });
        // What the local info panel's probe gives for the same agent.
        expect(await probeWorktreeGitStatus(agentWorktreePath(agent), agent, cmd => runCmd(realGit, cmd))).toEqual(git);
      }
    } finally { await side.close(); }
  });

  test("the path lists are the agent's resolved meta.paths, as its local panel reads them, cut for the wire", async () => {
    const withPaths = (paths: Agent["meta"]["paths"]): Agent => ({ ...clean, meta: { ...clean.meta, paths } });
    const long = `/${"x".repeat(5_000)}`;
    const cases: [Agent, PathsConfig][] = [
      [withPaths(undefined), NO_PATHS],
      [withPaths({ allowRead: ["/data", "/shared"], allowWrite: ["/out"], deny: ["/secrets"] }), { allowRead: ["/data", "/shared"], allowWrite: ["/out"], deny: ["/secrets"] }],
      [withPaths({ allowRead: [long, "/never"], allowWrite: [], deny: [] }), pathsProjection({ allowRead: [long, "/never"], allowWrite: [], deny: [] })],
    ];
    for (const [agent, paths] of cases) {
      // The host's reader has the whole lists; the reply carries what the panel can show.
      expect((await readAgentProbe(() => ({ agents: [agent], liveTmuxSessions: live }), "app", "clean", { bounds: BOUNDS })).paths)
        .toEqual(resolvePathsConfig(agent.meta.paths));
      const side = serve(probeReaders([agent]));
      try {
        expect((await requestAgentProbe(side.a, "app", "clean")).paths).toEqual(paths);
      } finally { await side.close(); }
    }
    expect(pathsProjection({ allowRead: [long, "/never"], allowWrite: [], deny: [] }).allowRead).not.toContain("/never");
  });

  test("a missing parent branch leaves the commits null; a missing worktree leaves every git field null", async () => {
    const side = serve(probeReaders([orphan, unmade]));
    try {
      expect(await requestAgentProbe(side.a, "App", "orphan"))
        .toEqual({ lights: NO_LIGHTS, git: { cleanliness: "clean", head: await headOf("orphan"), commits: null }, paths: NO_PATHS });
      expect(await requestAgentProbe(side.a, "App", "unmade"))
        .toEqual({ lights: NO_LIGHTS, git: { cleanliness: null, head: null, commits: null }, paths: NO_PATHS });
    } finally { await side.close(); }
  });

  test("without bounds the probe spawns through gitStatusSpawnCtx, the local probe's context, each command in its own process group", async () => {
    const seen: { cmd: string[]; detached?: boolean }[] = [];
    gitStatusSpawnCtx.set((cmd, opts) => {
      seen.push({ cmd, detached: opts?.detached });
      return realGit(cmd, opts);
    });
    try {
      expect((await readAgentProbe(() => ({ agents: [clean], liveTmuxSessions: live }), "app", "clean")).git)
        .toEqual({ cleanliness: "clean", head: await headOf("clean"), commits: 2 });
      const tree = agentWorktreePath(clean);
      expect(seen).toEqual([
        { cmd: ["git", "-C", tree, "--no-optional-locks", "status", "--porcelain"], detached: true },
        { cmd: ["git", "-C", tree, "rev-parse", "--short", "HEAD"], detached: true },
        { cmd: ["git", "-C", tree, "rev-list", "--count", "refs/heads/main..HEAD"], detached: true },
      ]);
    } finally { gitStatusSpawnCtx.reset(); }
  });

  test("the CLI, watchdog, tmux and proxy lights match the local panel", async () => {
    const agent = (id: string, meta: Partial<Agent["meta"]>) => {
      const a = makeAgent({ id, repoRegistryName: "App", repoPath: repo });
      Object.assign(a.meta, meta);
      return a;
    };
    const lit = agent("lit", {
      claude_pid: "1111", claude_pid_epoch: EPOCH, watchdog_pid: 2222, tmux_session: "ib-lit",
      sandbox: { enabled: true, rawAllow: [], domains: [] }, sandbox_proxy_pid: 3344,
    });
    // A reused PID: the live process started an hour after the PID was written.
    const reused = agent("reused", { claude_pid: "5555", claude_pid_epoch: EPOCH, tmux_session: "" });
    // A record from before claude_pid_epoch: its live PID alone lights it.
    const legacy = agent("legacy", { claude_pid: "6666", tmux_session: "" });
    const dark = agent("dark", { claude_pid: "3333", claude_pid_epoch: EPOCH, watchdog_pid: 4444, tmux_session: "ib-dark" });
    const halfLit = agent("half", { claude_pid: "", watchdog_pid: 4444, tmux_session: "" });
    halfLit.transient = { watchdog_pid: 2222 } as Agent["transient"];
    const recycledWatchdog = agent("recycled-watchdog", { claude_pid: "", watchdog_pid: 2222, tmux_session: "" });
    recycledWatchdog.transient = { watchdog_pid: 7777, watchdog_pid_epoch: EPOCH } as Agent["transient"];
    isPidAliveCtx.set(pid => [1111, 2222, 3344, 5555, 6666, 7777].includes(pid));
    const starts: Record<string, number> = { 1111: EPOCH + 5, 5555: EPOCH + 3600, 7777: EPOCH + 3600 };
    const readPids: number[] = [];
    const readStart = async (pid: number) => {
      readPids.push(pid);
      return { value: starts[pid] ?? null };
    };
    live.add("ib-lit");
    const all = [lit, reused, legacy, dark, halfLit, recycledWatchdog];
    const panePids = new Map([["ib-lit", 2233], ["ib-dark", 4455]]);
    const side = serve(probeReaders(all, { ...BOUNDS, readStart }, [], () => panePids));
    try {
      expect((await requestAgentProbe(side.a, "app", "lit")).lights).toEqual({
        cli: true, watchdog: true, tmux: true, cliPid: 1111, watchdogPid: 2222, tmuxPanePid: 2233, proxyPid: 3344, proxy: true,
      });
      expect((await requestAgentProbe(side.a, "app", "reused")).lights).toEqual({ ...NO_LIGHTS, cliPid: 5555 });
      expect((await requestAgentProbe(side.a, "app", "legacy")).lights).toEqual({ ...NO_LIGHTS, cli: true, cliPid: 6666 });
      expect((await requestAgentProbe(side.a, "app", "dark")).lights).toEqual({ ...NO_LIGHTS, cliPid: 3333, watchdogPid: 4444 });
      // No CLI PID and no session; the watchdog's self-written transient PID counts, as locally.
      expect((await requestAgentProbe(side.a, "app", "half")).lights).toEqual({ cli: false, watchdog: true, tmux: false, watchdogPid: 2222 });
      expect((await requestAgentProbe(side.a, "app", "recycled-watchdog")).lights).toEqual({ ...NO_LIGHTS, watchdogPid: 7777 });
      // Only a live PID with a recorded epoch needs its start time.
      expect(readPids).toEqual([1111, 5555, 7777]);
      // The probe cached nothing. The local panel's rule, reading the same start
      // times itself, draws the same lights, and the probe then reads what it cached.
      expect(readCachedProcessStart(1111)).toBeUndefined();
      processStartEpochSecondsCtx.set(pid => starts[pid] ?? null);
      for (const agent of all) {
        const local = agentProcessLights(agent, live, panePids.get(agent.meta.tmux_session));
        expect((await requestAgentProbe(side.a, "app", agent.id)).lights).toEqual(local);
      }
      expect(readPids).toHaveLength(3);
    } finally { await side.close(); }
  });

  test("a warm process-start cache spawns nothing: the CLI light is read from it", async () => {
    isPidAliveCtx.set(pid => pid === 1111);
    const readStart = mock(async () => ({ value: null }));
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, readStart }));
    try {
      for (const [start, cli] of [[EPOCH, true], [EPOCH + 3600, false], [null, true]] as const) {
        writeCachedProcessStart(1111, start);
        expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(cli);
      }
      expect(readStart).not.toHaveBeenCalled();
    } finally { await side.close(); }
  });

  test("the watchdog light goes red if the watchdog exits while the CLI start time is pending", async () => {
    const agent = withCli(clean);
    agent.transient = { watchdog_pid: 2222 } as Agent["transient"];
    let watchdogAlive = true;
    let watchdogChecks = 0;
    isPidAliveCtx.set(pid => {
      if (pid !== 2222) return pid === 1111;
      watchdogChecks++;
      return watchdogAlive;
    });
    const cliExit = Promise.withResolvers<{ value: number }>();
    const side = serve(probeReaders([agent], { ...BOUNDS, readStart: () => cliExit.promise }));
    try {
      const reply = requestAgentProbe(side.a, "app", "clean");
      await waitFor(() => watchdogChecks === 1, { message: "the watchdog's first liveness check" });
      watchdogAlive = false;
      cliExit.resolve({ value: EPOCH });
      expect((await reply).lights).toEqual({ cli: true, watchdog: false, tmux: false, cliPid: 1111, watchdogPid: 2222 });
      expect(watchdogChecks).toBe(2);
    } finally {
      cliExit.resolve({ value: EPOCH });
      await side.close();
    }
  });

  test.skipIf(process.platform === "darwin")("on a miss, the local read's ps runs through the probe's runner in its own process group, for that reply only: the cache stays empty and nothing runs synchronously", async () => {
    isPidAliveCtx.set(pid => pid === 1111);
    let syncReads = 0;
    processStartEpochSecondsCtx.set(() => { syncReads++; return null; });
    const spawnSync = spyOn(Bun, "spawnSync");
    const { spawn, ps } = psStandIn(() => ["echo", lstart(EPOCH + 5)]);
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, spawn }));
    try {
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(true);
      expect(ps).toHaveLength(1);
      expect(ps[0]!.cmd).toEqual(["ps", "-o", "lstart=", "-p", "1111"]);
      expect(ps[0]!.detached).toBe(true);
      expect(ps[0]!.env).toEqual({ ...process.env, LC_ALL: "C", LC_TIME: "C" });
      expect(readCachedProcessStart(1111)).toBeUndefined();
      expect(syncReads).toBe(0);
      expect(spawnSync).not.toHaveBeenCalled();
      // The probe wrote nothing, so the next one reads the start time again.
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(true);
      expect(ps).toHaveLength(2);
      expect(readCachedProcessStart(1111)).toBeUndefined();
    } finally {
      spawnSync.mockRestore();
      await side.close();
    }
  });

  test("the real probe agrees with the local start-time reader, including when ps is unavailable", async () => {
    processStartEpochSecondsCtx.reset();
    const start = processStartEpochSecondsCtx.fn(process.pid);
    if (start === null) expect(isSandboxedProcess()).toBe(true);
    const self = (epoch: number) => {
      const a = withCli(clean);
      Object.assign(a.meta, { claude_pid: String(process.pid), claude_pid_epoch: epoch });
      return a;
    };
    const epoch = start ?? EPOCH;
    for (const [recorded, cli] of [[epoch, true], [epoch + 3600, start === null]] as const) {
      resetProcessStartEpochSecondsCache();
      expect((await readAgentProbe(() => ({ agents: [self(recorded)], liveTmuxSessions: live }), "app", "clean", { bounds: BOUNDS })).lights.cli).toBe(cli);
      expect(readCachedProcessStart(process.pid)).toBeUndefined();
    }
  });

  test.skipIf(process.platform === "darwin")("a ps past the deadline: its group is signaled, CLI liveness stays unknown, and the reply has git's fields", async () => {
    const pidFile = join(root, "probe-ps-deadline.pid");
    isPidAliveCtx.set(pid => pid === 1111);
    const { spawn, procs } = psStandIn(() => helperGit(pidFile, "sleep 60"));
    live.add(clean.meta.tmux_session);
    const deadline = testDeadline();
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, deadlineMs: 1500, spawn, deadlineTimer: deadline.deadlineTimer }));
    try {
      const head = await headOf("clean");
      const probe = requestAgentProbe(side.a, "app", "clean");
      // The deadline passes once ps hangs with its helper started. The lights
      // come after the three gits, so by then each of their fields is final.
      await waitFor(async () => procs.length === 1 && await processGroupHelperReady(pidFile), { message: "the stand-in ps and its helper" });
      deadline.fire();
      expect(await probe)
        .toEqual({ lights: { cli: null, cliPid: 1111, watchdog: false, tmux: true }, git: { cleanliness: "clean", head, commits: 2 }, paths: NO_PATHS });
      expect(procs).toHaveLength(1);
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      await expectGroupsStopped(pidFile, procs);
      expect(readCachedProcessStart(1111)).toBeUndefined();
    } finally { await side.close(); }
  });

  test.skipIf(process.platform === "darwin")("a requester disconnect during ps signals its group without caching or sending a reply", async () => {
    const pidFile = join(root, "probe-ps-disconnect.pid");
    isPidAliveCtx.set(pid => pid === 1111);
    const { spawn, procs } = psStandIn(() => helperGit(pidFile, "sleep 60"));
    const reads: Promise<AgentProbe>[] = [];
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, deadlineMs: 60_000, spawn }, reads));
    try {
      await sendRequest(side.a, { op: "agent-probe", repo: "app", id: "clean" });
      await waitFor(async () => procs.length === 1 && await processGroupHelperReady(pidFile),
        { message: "the stand-in ps and its helper" });
      side.a.close(PEER_CLOSE.done, "requester gone");
      await expect(reads[0]!).rejects.toThrow("Peer connection closed");
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      await expectGroupsStopped(pidFile, procs);
      expect(readCachedProcessStart(1111)).toBeUndefined();
      expect(side.written).toEqual([]);
    } finally { await side.close(); }
  });

  test("a probe stopped before its lights starts no process read: the CLI light is unknown on a cold cache, and the cache's on a warm one", async () => {
    isPidAliveCtx.set(pid => pid === 1111);
    const readStart = mock(async () => ({ value: EPOCH }));
    const spawn: SpawnFn = (cmd, opts) => {
      if (subcommand(cmd) === "status") return Bun.spawn(["sleep", "60"], { stdout: "pipe", stderr: "pipe", ...opts }) as SpawnResult;
      return realGit(cmd, opts);
    };
    // Only the deadline ends the held status command, before the lights are read.
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, deadlineMs: 300, spawn, readStart }));
    try {
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBeNull();
      writeCachedProcessStart(1111, EPOCH);
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(true);
      expect(readStart).not.toHaveBeenCalled();
    } finally { await side.close(); }
  });

  test.skipIf(process.platform === "darwin")("ps output past the bound: CLI light unknown, live watchdog stays lit, nothing cached", async () => {
    isPidAliveCtx.set(pid => pid === 1111 || pid === 2222);
    const { spawn, procs } = psStandIn(() => ["yes", lstart(EPOCH)]);
    const agent = withCli(clean);
    agent.transient = { watchdog_pid: 2222, watchdog_pid_epoch: EPOCH } as Agent["transient"];
    const side = serve(probeReaders([agent], { ...BOUNDS, maxBytes: 1000, spawn }));
    try {
      expect((await requestAgentProbe(side.a, "app", "clean")).lights)
        .toEqual({ cli: null, watchdog: true, tmux: false, cliPid: 1111, watchdogPid: 2222 });
      expect(procs.map(proc => proc.signalCode)).toEqual(["SIGKILL", "SIGKILL"]);
      expect(readCachedProcessStart(1111)).toBeUndefined();
      expect(readCachedProcessStart(2222)).toBeUndefined();
    } finally { await side.close(); }
  });

  test("an unavailable start fails open as the local read does and does not populate the cache", async () => {
    isPidAliveCtx.set(pid => pid === 1111);
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, readStart: async () => ({ value: null }) }));
    try {
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(true);
      expect(readCachedProcessStart(1111)).toBeUndefined();
    } finally { await side.close(); }
  });

  test.each(["spawn rejected", "nonzero exit"])("portable process reader: %s keeps a live CLI lit", async failure => {
    isPidAliveCtx.set(pid => pid === 1111);
    let processReads = 0;
    const spawn: SpawnFn = (cmd, opts) => {
      if (cmd[0] !== "ps") return realGit(cmd, opts);
      processReads++;
      if (failure === "spawn rejected") throw new Error("process command could not start");
      // A parseable but stale timestamp must still be ignored on nonzero exit.
      return { stdout: new Response(lstart(EPOCH + 3600)).body, stderr: null, exited: Promise.resolve(1) };
    };
    const readStart: typeof readBoundedProcessStart = (...args) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...descriptor, value: "linux" });
      try {
        return readBoundedProcessStart(...args);
      } finally {
        Object.defineProperty(process, "platform", descriptor);
      }
    };
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, spawn, readStart }));
    try {
      expect((await requestAgentProbe(side.a, "app", "clean")).lights.cli).toBe(true);
      expect(processReads).toBe(1);
      expect(readCachedProcessStart(1111)).toBeUndefined();
    } finally { await side.close(); }
  });

  test.skipIf(process.platform !== "darwin")("a start-time read that crosses the deadline leaves the CLI light unknown", async () => {
    const bounds = { ...BOUNDS, deadlineTimer: testDeadline().deadlineTimer };
    const agent = withCli(clean);
    agent.meta.claude_pid = String(process.pid);
    agent.meta.claude_pid_epoch = readProcessStart(process.pid)!;
    expect(agent.meta.claude_pid_epoch).toBeGreaterThan(0);
    isPidAliveCtx.set(pid => pid === process.pid);
    let now = 0;
    const reply = await readAgentProbe(() => ({ agents: [agent], liveTmuxSessions: live }), "app", "clean", {
      bounds,
      now: () => now,
      readStart: (pid, halted, run) => readBoundedProcessStart(pid, () => {
        const stopped = halted();
        now = bounds.deadlineMs;
        return stopped;
      }, run),
    });
    expect(reply.lights.cli).toBeNull();
    expect(reply.git.cleanliness).toBe("clean");
    expect(readCachedProcessStart(process.pid)).toBeUndefined();
  });

  test("a probe read that finishes after a newer local observation leaves the local cache unchanged", async () => {
    isPidAliveCtx.set(pid => pid === 1111);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<{ value: number }>();
    const reads: Promise<AgentProbe>[] = [];
    const side = serve(probeReaders([withCli(clean)], { ...BOUNDS, readStart: () => {
      reading.resolve();
      return release.promise;
    } }, reads));
    try {
      await sendRequest(side.a, { op: "agent-probe", repo: "app", id: "clean" });
      await reading.promise;
      processStartEpochSecondsCtx.set(() => EPOCH + 3600);
      expect(isPidAliveSinceUncached(1111, EPOCH)).toBe(false);
      expect(readCachedProcessStart(1111)).toEqual({ value: EPOCH + 3600 });
      release.resolve({ value: EPOCH });
      expect((await reads[0]!).lights.cli).toBe(true);
      expect(readCachedProcessStart(1111)).toEqual({ value: EPOCH + 3600 });
      processStartEpochSecondsCtx.set(() => { throw new Error("the local verdict comes from the cache"); });
      expect(isPidAliveSinceCtx.fn(1111, EPOCH)).toBe(false);
    } finally {
      release.resolve({ value: EPOCH });
      await side.close();
    }
  });

  test("the lights follow the same-name launch and pane from the completed refresh after git", async () => {
    const gate = join(root, "probe-status-gate");
    await rm(gate, { force: true });
    // git status prints nothing (clean), but only once the gate is opened.
    const { spawn, procs } = probeStandIn("status", ["sh", "-c", `while [ ! -e "$1" ]; do sleep 0.02; done`, "status", gate]);
    const session = clean.meta.tmux_session;
    const agents: Agent[] = [{ ...clean, meta: { ...clean.meta, claude_pid: "1111", watchdog_pid: 2222 } }];
    const replacement: Agent = { ...clean, meta: {
      ...clean.meta, claude_pid: "3333", watchdog_pid: 4444,
      sandbox: { enabled: true, rawAllow: [], domains: [] }, sandbox_proxy_pid: 5555,
    } };
    isPidAliveCtx.set(() => false);
    live = new Set([session]);
    let panes = new Map([[session, 6666]]);
    const side = serve(probeReaders(agents, { ...BOUNDS, deadlineMs: 60_000, spawn }, [], () => panes));
    const git = { cleanliness: "clean", head: await headOf("clean"), commits: 2 } as const;
    try {
      let probe = requestAgentProbe(side.a, "app", "clean");
      await waitFor(() => procs.length === 1, { message: "the first probe's held git status" });
      // A replacement reused the session name while the probe's git was held.
      agents[0] = replacement;
      live = new Set([session]);
      panes = new Map([[session, 7777]]);
      await Bun.write(gate, "");
      expect(await probe).toEqual({
        lights: { ...NO_LIGHTS, tmux: true, cliPid: 3333, watchdogPid: 4444, tmuxPanePid: 7777, proxyPid: 5555, proxy: false },
        git, paths: NO_PATHS,
      });
      // The session ended while the second probe's git was held.
      await rm(gate);
      probe = requestAgentProbe(side.a, "app", "clean");
      await waitFor(() => procs.length === 2, { message: "the second probe's held git status" });
      agents[0] = clean;
      live = new Set();
      panes = new Map();
      await Bun.write(gate, "");
      expect(await probe).toEqual({ lights: NO_LIGHTS, git, paths: NO_PATHS });
    } finally {
      await rm(gate, { force: true });
      await side.close();
    }
  });

  test("porcelain output past the bound signals the group and reports a dirty worktree with the remaining git fields", async () => {
    const pidFile = join(root, "probe-cap.pid");
    const { spawn, procs } = probeStandIn("status", helperGit(pidFile, "yes '?? untracked.txt'"));
    const side = serve(probeReaders([clean], { ...BOUNDS, maxBytes: 1000, spawn }));
    try {
      expect(await requestAgentProbe(side.a, "app", "clean"))
        .toEqual({ lights: NO_LIGHTS, git: { cleanliness: "dirty", head: await headOf("clean"), commits: 2 }, paths: NO_PATHS });
      expect(procs).toHaveLength(1);
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      await expectGroupsStopped(pidFile, procs);
    } finally { await side.close(); }
  });

  test.each([
    ["porcelain error output", "status", ["sh", "-c", "yes err >&2"], "cleanliness"],
    ["rev-parse output", "rev-parse", ["yes", "abc"], "head"],
    ["rev-list output", "rev-list", ["yes", "7"], "commits"],
  ] as const)("%s past the bound is stopped there and leaves its field null", async (_name, sub, stand_in, field) => {
    const { spawn, procs } = probeStandIn(sub, [...stand_in]);
    const side = serve(probeReaders([clean], { ...BOUNDS, maxBytes: 1000, spawn }));
    try {
      const git: GitStatusProbe = { cleanliness: "clean", head: await headOf("clean"), commits: 2, [field]: null };
      expect(await requestAgentProbe(side.a, "app", "clean")).toEqual({ lights: NO_LIGHTS, git, paths: NO_PATHS });
      expect(procs.map(proc => proc.signalCode)).toEqual(["SIGKILL"]);
    } finally { await side.close(); }
  });

  test("the deadline signals the hanging git group and replies with the finished fields", async () => {
    const pidFile = join(root, "probe-deadline.pid");
    const { spawn, spawned, procs, over } = probeStandIn("status", helperGit(pidFile, "sleep 60"));
    live.add(clean.meta.tmux_session);
    const deadline = testDeadline();
    const side = serve(probeReaders([clean], { ...BOUNDS, deadlineMs: 1500, spawn, deadlineTimer: deadline.deadlineTimer }));
    try {
      const head = await headOf("clean");
      const probe = requestAgentProbe(side.a, "app", "clean");
      // The deadline passes once the real rev-parse and rev-list are over and status hangs with its helper started.
      await waitFor(async () => over.length === 2 && procs.length === 1 && await processGroupHelperReady(pidFile),
        { message: "rev-parse and rev-list over, and the stand-in git status and its helper" });
      expect(over.toSorted()).toEqual(["rev-list", "rev-parse"]);
      deadline.fire();
      expect(await probe)
        .toEqual({ lights: { cli: false, watchdog: false, tmux: true }, git: { cleanliness: null, head, commits: 2 }, paths: NO_PATHS });
      // Git is reaped before the reply goes out.
      expect(procs).toHaveLength(1);
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      await expectGroupsStopped(pidFile, procs);
      await Bun.sleep(100);
      expect(spawned.map(subcommand)).toEqual(["status", "rev-parse", "rev-list"]);
    } finally { await side.close(); }
  });

  test("the deadline signals every hanging git group, reaps each leader, and replies with null fields", async () => {
    const procs: Subprocess[] = [];
    const pidFiles: string[] = [];
    const spawn: SpawnFn = (_cmd, opts) => {
      const pidFile = join(root, `probe-all-${pidFiles.length}.pid`);
      pidFiles.push(pidFile);
      const proc = Bun.spawn(helperGit(pidFile, "sleep 60"), { stdout: "pipe", stderr: "pipe", ...opts });
      procs.push(proc);
      return proc as SpawnResult;
    };
    const deadline = testDeadline();
    const side = serve(probeReaders([clean], { ...BOUNDS, deadlineMs: 300, spawn, deadlineTimer: deadline.deadlineTimer }));
    try {
      const probe = requestAgentProbe(side.a, "app", "clean");
      // The deadline passes once all three hang, each with its helper started.
      await waitFor(async () => pidFiles.length === 3 && (await Promise.all(pidFiles.map(processGroupHelperReady))).every(Boolean),
        { message: "the three stand-in gits and their helpers" });
      deadline.fire();
      expect(await probe).toEqual({ lights: NO_LIGHTS, git: { cleanliness: null, head: null, commits: null }, paths: NO_PATHS });
      expect(procs.map(proc => proc.signalCode)).toEqual(["SIGKILL", "SIGKILL", "SIGKILL"]);
      await expectGroupsStopped(pidFiles, procs);
    } finally { await side.close(); }
  });

  test("a requester disconnect during a probe signals the git group and sends no reply", async () => {
    const pidFile = join(root, "probe-disconnect.pid");
    const { spawn, spawned, procs, over } = probeStandIn("status", helperGit(pidFile, "sleep 60"));
    const reads: Promise<AgentProbe>[] = [];
    // A deadline far past the test's: only the disconnect stops this read.
    const side = serve(probeReaders([clean], { ...BOUNDS, deadlineMs: 60_000, spawn }, reads));
    try {
      await sendRequest(side.a, { op: "agent-probe", repo: "app", id: "clean" });
      await waitFor(async () => over.length === 2 && procs.length === 1 && await processGroupHelperReady(pidFile),
        { message: "rev-parse and rev-list over, and the stand-in git status and its helper" });
      side.a.close(PEER_CLOSE.done, "requester gone");
      // The read waits for git to exit before giving up.
      await expect(reads[0]!).rejects.toThrow("Peer connection closed");
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      await expectGroupsStopped(pidFile, procs);
      await Bun.sleep(100);
      expect(spawned.map(subcommand)).toEqual(["status", "rev-parse", "rev-list"]);
      expect(side.written).toEqual([]);
    } finally { await side.close(); }
  });

  test("a probe already disconnected runs no git", async () => {
    const { spawn, spawned } = probeStandIn("status", ["sleep", "60"]);
    const gone = new AbortController();
    gone.abort(new Error("Peer connection closed"));
    await expect(readAgentProbe(() => ({ agents: [clean], liveTmuxSessions: live }), "app", "clean", { signal: gone.signal, bounds: { ...BOUNDS, spawn } }))
      .rejects.toThrow("Peer connection closed");
    expect(spawned).toEqual([]);
  });

  test("the default probe bounds: 12 s, under the requester's 15 s, and 64 KiB of each stream", () => {
    expect(PEER_PROBE_DEADLINE_MS).toBe(12_000);
    expect(PEER_PROBE_OUTPUT_BYTES).toBe(64 * 1024);
  });
});

describe("which agent a read names", () => {
  const listed = makeAgent({ id: "worker", repoName: "app nickname", repoRegistryName: "App", repoPath: "/repos/app" });
  const elsewhere = makeAgent({ id: "other", repoName: "lib", repoRegistryName: "lib", repoPath: "/repos/lib" });
  const system = makeAgent({ id: "system", repoRegistryName: "App", repoPath: "/repos/app" });
  system.meta.agentType = SYSTEM_COORDINATOR_TYPE;
  const broken = { ...makeAgent({ id: "broken", repoRegistryName: "App", repoPath: "/repos/app" }), metadataError: "meta.json is not JSON" };
  const agents = [listed, elsewhere, system, broken];

  test("the reads serve exactly the agents the agents reply lists", () => {
    expect(toRemoteAgents(agents).map(a => a.id)).toEqual(["worker", "other"]);
  });

  const reads = {
    "agent-diff-text": (conn: MemoryConnection, repo: string, id: string) => requestAgentDiffText(conn, repo, id),
    "agent-status": (conn: MemoryConnection, repo: string, id: string) => requestAgentStatus(conn, repo, id),
    "agent-log": (conn: MemoryConnection, repo: string, id: string) => requestAgentLog(conn, repo, id, "agent-log", null),
    "agent-denials": (conn: MemoryConnection, repo: string, id: string) => requestAgentDenials(conn, repo, id),
    "agent-probe": (conn: MemoryConnection, repo: string, id: string) => requestAgentProbe(conn, repo, id),
  };
  const refused = [
    ["a wrong repo", "lib", "worker"],
    ["the repo's display name", "app nickname", "worker"],
    ["an unknown agent", "App", "missing"],
    ["an id in another case", "App", "WORKER"],
    ["the system coordinator", "App", "system"],
    ["an unreadable record", "App", "broken"],
  ] as const;

  test.each(Object.keys(reads) as (keyof typeof reads)[])("%s refuses every agent the agents reply does not list with one text", async op => {
    const side = serve(readers(agents));
    try {
      for (const [, repo, id] of refused) {
        await expect(reads[op](side.a, repo, id)).rejects.toThrow(new PeerErrorReply("Agent not found"));
      }
      // The registry name's case is ignored; the read itself then runs (the log op is the cheap one to check).
      if (op === "agent-log") expect(await reads[op](side.a, "APP", "worker")).toEqual({ size: null, window: null });
    } finally { await side.close(); }
  });
});

describe("agent-log", () => {
  let dir: string;
  let agent: Agent;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ib-agent-reads-log-"));
    agent = { ...makeAgent({ id: "worker", repoRegistryName: "app", repoPath: "/repos/app" }), storageDir: dir };
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const WINDOW = { rows: 10, scrollOffset: 0, bufferRows: 20 };

  test("a size-only read is the file's size and no window; a missing file's size is null", async () => {
    await Bun.write(join(dir, "agent.log"), "one\ntwo\n");
    const side = serve(readers([agent]));
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: null })))
        .toEqual({ op: "agent-log", size: 8, window: null });
      expect(await requestAgentLog(side.a, "app", "worker", "watchdog-log", null)).toEqual({ size: null, window: null });
    } finally { await side.close(); }
  });

  test("a window read is readAgentFileWindow's window, each line cleaned", async () => {
    await Bun.write(join(dir, "watchdog.log"), "first\r\n\tindented \x1b[31mred\x1b[0m‮\nlast\n");
    const side = serve(readers([agent]));
    try {
      expect(await requestAgentLog(side.a, "app", "worker", "watchdog-log", WINDOW)).toEqual({
        size: 38,
        window: { lines: ["first", "   indented [31mred[0m", "last", ""], fileSize: 38, atTop: true, isPlaceholder: false, fileState: null },
      });
    } finally { await side.close(); }
  });

  test("a log read whose requester disconnects after the open stops before reading a byte, and sends nothing", async () => {
    await Bun.write(join(dir, "agent.log"), "one\ntwo\n");
    const opened = Promise.withResolvers<FileHandle>();
    const release = Promise.withResolvers<void>();
    const reads: Promise<AgentLogRead>[] = [];
    const side = serve({ readLog: (repo, id, file, window, signal) => {
      const read = readAgentLogWindow([agent], repo, id, file, window, { signal, opened: async handle => {
        opened.resolve(handle);
        await release.promise;
      } });
      reads.push(read);
      return read;
    } });
    try {
      await sendRequest(side.a, { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: WINDOW });
      const readSpy = spyOn(await opened.promise, "read");
      side.a.close(PEER_CLOSE.done, "requester gone");
      release.resolve();
      await expect(reads[0]!).rejects.toThrow("Peer connection closed");
      expect(readSpy).not.toHaveBeenCalled();
      await Bun.sleep(50);
      expect(side.written).toEqual([]);
    } finally { await side.close(); }
  });

  test("a missing and an empty file are the local placeholders, with their file states", async () => {
    await Bun.write(join(dir, "sandbox-proxy.log"), "");
    const side = serve(readers([agent]));
    try {
      expect(await requestAgentLog(side.a, "app", "worker", "agent-log", WINDOW)).toEqual({
        size: null,
        window: { lines: ["No agent.log found"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "missing" },
      });
      expect(await requestAgentLog(side.a, "app", "worker", "proxy-log", WINDOW)).toEqual({
        size: 0,
        window: { lines: ["sandbox-proxy.log is empty"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "empty" },
      });
    } finally { await side.close(); }
  });

  test("a file longer than the window is the local tail: its partial first line dropped, atTop false", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"x".repeat(i % 50)}`);
    await Bun.write(join(dir, "agent.log"), lines.join("\n") + "\n");
    const side = serve(readers([agent]));
    try {
      const local = await readAgentFileWindow(agent, "agent.log", WINDOW);
      expect(local.atTop).toBe(false);
      const reply = await requestAgentLog(side.a, "app", "worker", "agent-log", WINDOW);
      expect(reply.window).toEqual({ ...local, fileState: null });
      expect(reply.window!.lines.at(-2)).toBe(lines.at(-1)!);
    } finally { await side.close(); }
  });

  // One-element rows: test.each spreads a row that is an array.
  test.each(["../agent.log", "/etc/passwd", "agent.log", "Agent-Log", "constructor", "__proto__", "toString", "hasOwnProperty", "", 7, null, ["agent-log"]].map(file => [file]))(
    "the file %j is refused before anything is read", async file => {
      let reads = 0;
      const side = serve({ readLog: async () => { reads++; return { size: 0, window: null }; } });
      try {
        expect(decode(await rawRequest(side.a, { op: "agent-log", repo: "app", id: "worker", file, window: null })))
          .toEqual({ op: "error", reason: "Unknown log file" });
        expect(reads).toBe(0);
      } finally { await side.close(); }
    });

  const outside = (key: keyof PeerLogWindowRequest) => {
    const { min, max } = PEER_LOG_WINDOW_LIMITS[key];
    return `Log window ${key} must be an integer from ${min} to ${max}`;
  };
  test.each([
    [{ ...WINDOW, rows: 0 }, outside("rows")],
    [{ ...WINDOW, rows: 1001 }, outside("rows")],
    [{ ...WINDOW, rows: 1.5 }, outside("rows")],
    [{ ...WINDOW, rows: "10" }, outside("rows")],
    [{ ...WINDOW, rows: null }, outside("rows")],
    [{ scrollOffset: 0, bufferRows: 0 }, outside("rows")],
    [{ ...WINDOW, scrollOffset: -1 }, outside("scrollOffset")],
    [{ ...WINDOW, scrollOffset: 2001 }, outside("scrollOffset")],
    [{ ...WINDOW, scrollOffset: 1e300 }, outside("scrollOffset")],
    [{ ...WINDOW, bufferRows: -1 }, outside("bufferRows")],
    [{ ...WINDOW, bufferRows: 2001 }, outside("bufferRows")],
    [{ ...WINDOW, bufferRows: 0.5 }, outside("bufferRows")],
    [undefined, "Expected a log window or null"],
    [[10, 0, 20], "Expected a log window or null"],
    ["rows=10", "Expected a log window or null"],
    [5, "Expected a log window or null"],
  ] as const)("the window %j is refused before anything is read", async (window, reason) => {
    let reads = 0;
    const side = serve({ readLog: async () => { reads++; return { size: 0, window: null }; } });
    try {
      const request = { op: "agent-log", repo: "app", id: "worker", file: "agent-log", ...window !== undefined && { window } };
      expect(decode(await rawRequest(side.a, request))).toEqual({ op: "error", reason });
      expect(reads).toBe(0);
    } finally { await side.close(); }
  });

  test("each input's bounds are accepted, and the dialer clamps its own inputs into them", async () => {
    const asked: [PeerLogFile, PeerLogWindowRequest | null][] = [];
    const window: LogWindow = { lines: ["a"], fileSize: 1, atTop: true, isPlaceholder: false };
    const side = serve({ readLog: async (_repo, _id, file, w) => { asked.push([file, w]); return { size: 1, window: w && window }; } });
    try {
      for (const w of [{ rows: 1, scrollOffset: 0, bufferRows: 0 }, { rows: 1000, scrollOffset: 2000, bufferRows: 2000 }]) {
        expect(decode(await rawRequest(side.a, { op: "agent-log", repo: "app", id: "worker", file: "proxy-log", window: w })).window).not.toBeNull();
      }
      await requestAgentLog(side.a, "app", "worker", "agent-log", { rows: 0, scrollOffset: -3, bufferRows: Number.NaN });
      await requestAgentLog(side.a, "app", "worker", "agent-log", { rows: 5000, scrollOffset: 2500.7, bufferRows: 12.9 });
      expect(asked).toEqual([
        ["proxy-log", { rows: 1, scrollOffset: 0, bufferRows: 0 }],
        ["proxy-log", { rows: 1000, scrollOffset: 2000, bufferRows: 2000 }],
        ["agent-log", { rows: 1, scrollOffset: 0, bufferRows: 0 }],
        ["agent-log", { rows: 1000, scrollOffset: 2000, bufferRows: 12 }],
      ]);
    } finally { await side.close(); }
  });

  test("a window over the reply cap keeps its newest lines and is no longer atTop", async () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `${String(i).padStart(4, "0")} ${"\\".repeat(150)}`);
    const side = serve({ readLog: async () => ({ size: 9_000_000, window: { lines, fileSize: 9_000_000, atTop: true, isPlaceholder: false } }) });
    try {
      const bytes = await rawRequest(side.a, { op: "agent-log", repo: "app", id: "worker", file: "agent-log", window: WINDOW });
      expect(bytes.length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      expect(bytes.length).toBeGreaterThan(PEER_MAX_REPLY_BYTES - 400);
      const { window } = decode(bytes);
      expect(window.lines.length).toBeLessThan(lines.length);
      expect(window.lines).toEqual(lines.slice(-window.lines.length));
      expect(window).toMatchObject({ fileSize: 9_000_000, atTop: false, isPlaceholder: false, fileState: null });
    } finally { await side.close(); }
  });

  test("a window whose newest line alone is over the cap is the local `line too long` placeholder", async () => {
    const lines = ["older", "\\".repeat(PEER_MAX_REPLY_BYTES / 2), ""];
    const side = serve({ readLog: async () => ({ size: 600_000, window: { lines, fileSize: 600_000, atTop: true, isPlaceholder: false } }) });
    try {
      expect(await requestAgentLog(side.a, "app", "worker", "watchdog-log", WINDOW)).toEqual({
        size: 600_000,
        window: { lines: ["watchdog.log line too long to window"], fileSize: 600_000, atTop: false, isPlaceholder: true, fileState: null },
      });
    } finally { await side.close(); }
  });

  test("a read that returns a window for a size-only request, or none for a window request, is refused", async () => {
    const window: LogWindow = { lines: ["a"], fileSize: 1, atTop: true, isPlaceholder: false };
    const always = serve({ readLog: async () => ({ size: 1, window }) });
    const never = serve({ readLog: async () => ({ size: 1, window: null }) });
    try {
      await expect(requestAgentLog(always.a, "app", "worker", "agent-log", null)).rejects.toThrow(new PeerErrorReply("Log read failed"));
      await expect(requestAgentLog(never.a, "app", "worker", "agent-log", WINDOW)).rejects.toThrow(new PeerErrorReply("Log read failed"));
    } finally { await always.close(); await never.close(); }
  });
});

describe("agent-denials", () => {
  let dir: string;
  let agent: Agent;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ib-agent-reads-denials-"));
    agent = { ...makeAgent({ id: "worker", repoRegistryName: "app", repoPath: "/repos/app" }), storageDir: dir };
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("every denial in the whole agent.log counts: one older than any window, and each of repeated ones", async () => {
    const old = "[2026-11-01 08:00:00] [PreToolUse] Permission denied: Write /etc/hosts";
    const repeated = "[2026-11-27 09:00:00] [PreToolUse] Permission denied: Bash rm -rf /";
    const alert = "[2026-11-27 09:01:00] [SandboxCollector] WARNING: the collector fell behind";
    const proxy = "[2026-11-27 09:02:00] [SandboxProxy] denied example.com:443\t(no rule)";
    const filler = Array.from({ length: 6000 }, (_, i) => `[2026-11-27 08:00:00] [watchdog] tick ${i} ${"-".repeat(170)}`);
    const lines = [old, ...filler, repeated, repeated, repeated, alert, proxy, ""];
    await Bun.write(join(dir, "agent.log"), lines.join("\n"));
    // The largest window a peer may ask for does not reach the oldest denial.
    const widest = await readAgentFileWindow(agent, "agent.log", { rows: 1000, scrollOffset: 2000, bufferRows: 2000 });
    expect(widest.lines).not.toContain(old);
    const side = serve(readers([agent]));
    try {
      const reply = await requestAgentDenials(side.a, "app", "worker");
      expect(reply.total).toBe(6);
      expect(reply.alerts).toBe(1);
      expect(reply.denials.map(d => d.line)).toEqual([old, repeated, repeated, repeated, alert, proxy.replace("\t", "   ")]);
      expect(reply.denials).toEqual(parseDenials(lines).map(d => ({ ...d, line: d.line.replace("\t", "   ") })));
    } finally { await side.close(); }
  });

  test("a missing agent.log has no denials", async () => {
    const side = serve(readers([agent]));
    try {
      expect(await requestAgentDenials(side.a, "app", "worker")).toEqual({ total: 0, alerts: 0, denials: [] });
    } finally { await side.close(); }
  });

  /**
   * A log of 3,000 denials among 9,000 other lines, an old denial first; every
   * tenth denial a collector alert. Multi-byte characters in every line put
   * some of them across the scan's chunk boundaries.
   */
  function longLog(): string[] {
    const lines = ["[2026-11-01 08:00:00] [PreToolUse] Permission denied: Write /etc/hosts"];
    for (let i = 0; i < 9000; i++) {
      lines.push(`[2026-11-27 08:00:00] [watchdog] tick ${i} ünïcödé 😀 ${"-".repeat(i % 97)}`);
      if (i % 3 !== 0) continue;
      lines.push(i % 30 === 0 ? `[2026-11-27 09:00:00] [SandboxCollector] ERROR: alert ${i} 😀` : `[2026-11-27 09:00:00] [PreToolUse] Permission denied: Bash ${i} ✓`);
    }
    lines.push("");
    return lines;
  }

  // The small chunks are 1,200 and 1,500 reads of the 1.2 MB log, so the scan
  // takes as long as the load makes it: its deadline, far past the test's, and
  // the test's own timeout guard against a hang only.
  test.each([
    ["the count bound", { deadlineMs: 60_000, chunkBytes: 1000, maxEntries: 40, maxBytes: PEER_MAX_REPLY_BYTES }],
    ["the byte bound", { deadlineMs: 60_000, chunkBytes: 777, maxEntries: MAX_PEER_DENIALS, maxBytes: 3000 }],
    ["the default bounds", undefined],
  ] as const)("the scan counts every denial of a long log, the oldest too, and keeps only the newest within %s", async (_name, bounds) => {
    const lines = longLog();
    await Bun.write(join(dir, "agent.log"), lines.join("\n"));
    const all = parseDenials(lines);
    expect(all).toHaveLength(3001);
    const read = await readAgentDenials([agent], "app", "worker", { bounds });
    expect(read.total).toBe(all.length);
    expect(read.alerts).toBe(all.filter(d => isCollectorAlert(d.line)).length);
    // The newest entries that fit both bounds, in log order: the oldest denial is counted, not kept.
    const { maxEntries, maxBytes } = bounds ?? { maxEntries: MAX_PEER_DENIALS, maxBytes: PEER_MAX_REPLY_BYTES };
    let fit = 0;
    let bytes = 0;
    while (fit < maxEntries && bytes + Buffer.byteLength(all.at(-1 - fit)!.line) <= maxBytes) bytes += Buffer.byteLength(all.at(-1 - fit++)!.line);
    expect(read.denials).toEqual(all.slice(-fit));
    expect(fit).toBeLessThan(all.length);
    if (bounds?.maxBytes === 3000) expect(fit).toBeLessThan(maxEntries);
    else expect(fit).toBe(maxEntries);
  }, 30_000);

  test("a line longer than the byte bound is matched and counted by its prefix, which is all of it kept", async () => {
    const long = `[2026-11-27 09:00:00] [PreToolUse] Permission denied: Write ${"x".repeat(10_000)}`;
    const bounds = { deadlineMs: 10_000, chunkBytes: 1000, maxEntries: MAX_PEER_DENIALS, maxBytes: 3000 };
    // The log's last line, with no line break after it.
    await Bun.write(join(dir, "agent.log"), `[2026-11-27 08:00:00] [watchdog] start\n${long}`);
    expect(await readAgentDenials([agent], "app", "worker", { bounds })).toEqual({
      total: 1, alerts: 0, denials: [{ timestamp: "2026-11-27 09:00:00", epoch: parseDenials([long])[0]!.epoch, line: long.slice(0, 3000) }],
    });
    // Lines after an overlong one are read as before.
    const sandbox = "[2026-11-27 10:00:00] [Sandbox] file-write-data process=node /etc/hosts";
    await Bun.write(join(dir, "agent.log"), [long, `[2026-11-27 08:00:00] [watchdog] ${"y".repeat(10_000)}`, sandbox, ""].join("\n"));
    expect(await readAgentDenials([agent], "app", "worker", { bounds })).toEqual({ total: 2, alerts: 0, denials: parseDenials([sandbox]) });
  });

  test("a scan past its deadline is refused, never answered with partial totals", async () => {
    await Bun.write(join(dir, "agent.log"), "[2026-11-27 09:00:00] [PreToolUse] Permission denied: Bash ls\n".repeat(40_000));
    // 16 bytes at a time, 2.4 MB take far longer than 20 ms.
    const bounds = { deadlineMs: 20, chunkBytes: 16, maxEntries: MAX_PEER_DENIALS, maxBytes: PEER_MAX_REPLY_BYTES };
    const side = serve({ readDenials: (repo, id) => readAgentDenials([agent], repo, id, { bounds }) });
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-denials", repo: "app", id: "worker" })))
        .toEqual({ op: "error", reason: "Agent denials scan took longer than 0.02 s" });
    } finally { await side.close(); }
  });

  test("a scan whose requester disconnects mid-scan stops at its next chunk, closes the log, and sends nothing", async () => {
    await Bun.write(join(dir, "agent.log"), "[2026-11-27 09:00:00] [PreToolUse] Permission denied: Bash ls\n".repeat(40_000));
    // 16 bytes at a time, 2.4 MB are 150,000 chunks; the deadline is far past the test's.
    const bounds = { deadlineMs: 60_000, chunkBytes: 16, maxEntries: MAX_PEER_DENIALS, maxBytes: PEER_MAX_REPLY_BYTES };
    /** The chunk read held until the test releases it. */
    const HELD_READ = 3;
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let readsStarted = 0;
    let closed = false;
    let connection: AbortSignal | undefined;
    const reads: Promise<PeerDenials>[] = [];
    const side = serve({ readDenials: (repo, id, signal) => {
      connection = signal;
      const read = readAgentDenials([agent], repo, id, { signal, bounds, opened: handle => {
        const readChunk = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>;
        handle.read = (async (...args: unknown[]) => {
          if (++readsStarted === HELD_READ) {
            held.resolve();
            await release.promise;
          }
          return readChunk(...args);
        }) as unknown as FileHandle["read"];
        const close = handle.close.bind(handle);
        handle.close = async () => { closed = true; return close(); };
      } });
      reads.push(read);
      return read;
    } });
    try {
      await sendRequest(side.a, { op: "agent-denials", repo: "app", id: "worker" });
      await held.promise;
      // The requester leaves while the scan's third chunk read is held; the scan hears of it before that read returns.
      side.a.close(PEER_CLOSE.done, "requester gone");
      await new Promise<void>(resolve => connection!.aborted ? resolve() : connection!.addEventListener("abort", () => resolve(), { once: true }));
      release.resolve();
      await expect(reads[0]!).rejects.toThrow("Peer connection closed");
      // Stopped at its next chunk, not abandoned: the log is closed, and no read started after the held one.
      expect(closed).toBe(true);
      expect(readsStarted).toBe(HELD_READ);
      await Bun.sleep(50);
      expect(readsStarted).toBe(HELD_READ);
      expect(side.written).toEqual([]);
    } finally {
      release.resolve();
      await side.close();
    }
  });

  test("the default scan deadline is 12 s, under the requester's 15 s", () => {
    expect(PEER_DENIALS_DEADLINE_MS).toBe(12_000);
  });

  const entry = (i: number, line = `denial ${i}`): DenialEntry => ({ timestamp: "2026-11-27 09:00:00", epoch: 1_795_000_000 + i, line: `[2026-11-27 09:00:00] ${line}` });
  const denials = (entries: DenialEntry[]) => ({ total: entries.length, alerts: entries.filter(e => isCollectorAlert(e.line)).length, denials: entries });

  test("a provider's entries over the count cap: the newest in log order, the totals as the provider counted them", async () => {
    const entries = Array.from({ length: MAX_PEER_DENIALS + 500 }, (_, i) => entry(i, i % 10 === 0 ? `[SandboxCollector] ERROR: alert ${i}` : `denial ${i}`));
    const side = serve({ readDenials: async () => ({ ...denials(entries), total: 9000 }) });
    try {
      const reply = await requestAgentDenials(side.a, "app", "worker");
      expect(reply.total).toBe(9000);
      expect(reply.alerts).toBe((MAX_PEER_DENIALS + 500) / 10);
      expect(reply.denials).toEqual(entries.slice(500));
    } finally { await side.close(); }
  });

  test("over the byte cap: the oldest dropped until the reply fits, the totals still whole", async () => {
    const entries = Array.from({ length: 1500 }, (_, i) => entry(i, `denial ${i} ${"\"".repeat(500)}`));
    const side = serve({ readDenials: async () => denials(entries) });
    try {
      const bytes = await rawRequest(side.a, { op: "agent-denials", repo: "app", id: "worker" });
      expect(bytes.length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      expect(bytes.length).toBeGreaterThan(PEER_MAX_REPLY_BYTES - 1200);
      const reply = decode(bytes);
      expect(reply).toMatchObject({ op: "agent-denials", total: 1500, alerts: 0 });
      expect(reply.denials.length).toBeLessThan(1500);
      expect(reply.denials).toEqual(entries.slice(-reply.denials.length));
    } finally { await side.close(); }
  });

  test("each entry is cleaned on the host before it is measured", async () => {
    const side = serve({ readDenials: async () => denials([{ timestamp: "2026-11-27\x1b 09:00:00", epoch: 1, line: "[x] \x1b[31mred\x1b[0m\tdenied‮\r" }]) });
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-denials", repo: "app", id: "worker" })).denials)
        .toEqual([{ timestamp: "2026-11-27 09:00:00", epoch: 1, line: "[x] [31mred[0m   denied" }]);
    } finally { await side.close(); }
  });
});

// chmod 000 denies nothing to root.
describe.skipIf(process.getuid?.() === 0)("a host read failure is an error reply, not content", () => {
  let dir: string;
  let agent: Agent;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ib-agent-reads-eacces-"));
    agent = { ...makeAgent({ id: "worker", repoRegistryName: "app", repoPath: "/repos/app" }), storageDir: dir };
    await Bun.write(join(dir, "agent.log"), "[2026-11-27 09:00:00] [PreToolUse] Permission denied: Bash ls\n");
  });
  afterEach(async () => {
    await chmod(dir, 0o700);
    await chmod(join(dir, "agent.log"), 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const WINDOW = { rows: 10, scrollOffset: 0, bufferRows: 20 };
  const request = (op: string, extra: Record<string, unknown> = {}) => ({ op, repo: "app", id: "worker", ...extra });
  const EACCES = { op: "error", reason: "Could not read agent.log: EACCES" };

  test("an unreadable log: the size read, the window read and the denials read are errors, since each opens the file", async () => {
    await chmod(join(dir, "agent.log"), 0o000);
    const side = serve(readers([agent]));
    try {
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: null })))).toEqual(EACCES);
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: WINDOW })))).toEqual(EACCES);
      expect(decode(await rawRequest(side.a, request("agent-denials")))).toEqual(EACCES);
    } finally { await side.close(); }
  });

  test("a storage folder the host cannot search: the size read, the window read and the denials read are errors", async () => {
    await chmod(dir, 0o000);
    const side = serve(readers([agent]));
    try {
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: null })))).toEqual(EACCES);
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: WINDOW })))).toEqual(EACCES);
      expect(decode(await rawRequest(side.a, request("agent-denials")))).toEqual(EACCES);
    } finally { await side.close(); }
  });

  // A FIFO with no writer would block a plain open: O_NONBLOCK opens it at once, and its fstat refuses it.
  test.each([
    ["a directory", (path: string) => mkdir(path)],
    ["a FIFO", (path: string) => Bun.$`mkfifo ${path}`.quiet()],
  ] as const)("a log that is %s is an error, read by none of the three", async (_name, make) => {
    await rm(join(dir, "agent.log"));
    await make(join(dir, "agent.log"));
    const side = serve(readers([agent]));
    try {
      const notAFile = { op: "error", reason: "Could not read agent.log: not a regular file" };
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: null })))).toEqual(notAFile);
      expect(decode(await rawRequest(side.a, request("agent-log", { file: "agent-log", window: WINDOW })))).toEqual(notAFile);
      expect(decode(await rawRequest(side.a, request("agent-denials")))).toEqual(notAFile);
    } finally { await side.close(); }
  });

  test("a missing and an empty log are still the placeholders and zero", async () => {
    const side = serve(readers([agent]));
    try {
      await Bun.write(join(dir, "agent.log"), "");
      expect(await requestAgentLog(side.a, "app", "worker", "agent-log", WINDOW)).toEqual({
        size: 0, window: { lines: ["agent.log is empty"], fileSize: 0, atTop: true, isPlaceholder: true, fileState: "empty" },
      });
      expect(await requestAgentDenials(side.a, "app", "worker")).toEqual({ total: 0, alerts: 0, denials: [] });
      await rm(join(dir, "agent.log"));
      expect(await requestAgentLog(side.a, "app", "worker", "agent-log", null)).toEqual({ size: null, window: null });
      expect(await requestAgentDenials(side.a, "app", "worker")).toEqual({ total: 0, alerts: 0, denials: [] });
    } finally { await side.close(); }
  });

  test("the local readers keep their placeholders for the same failures", async () => {
    await chmod(join(dir, "agent.log"), 0o000);
    expect(await readAgentFileWindow(agent, "agent.log", WINDOW)).toEqual({ lines: ["Failed to read agent.log"], fileSize: 0, atTop: true, isPlaceholder: true });
    expect(await readAgentLog(agent)).toEqual(["Failed to read agent.log"]);
    await chmod(dir, 0o000);
    expect(await statAgentFileSize(agent, "agent.log")).toBeNull();
    expect(await readAgentFileWindow(agent, "agent.log", WINDOW)).toMatchObject({ lines: ["No agent.log found"], fileState: "missing" });
  });
});

describe("a host log read reads only the file it names, through the one descriptor it opened", () => {
  let dir: string;
  let agent: Agent;
  /** A regular file that is not one of the three logs. */
  let other: string;
  const OTHER_LINE = "[2026-11-27 09:00:00] [PreToolUse] Permission denied: Read /secret/other-file";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ib-agent-reads-open-"));
    agent = { ...makeAgent({ id: "worker", repoRegistryName: "app", repoPath: "/repos/app" }), storageDir: dir };
    other = join(dir, "other.txt");
    await Bun.write(other, `${OTHER_LINE}\n`);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const WINDOW = { rows: 10, scrollOffset: 0, bufferRows: 20 };
  const request = (op: string, extra: Record<string, unknown> = {}) => ({ op, repo: "app", id: "worker", ...extra });

  test.each(PEER_LOG_FILES.map(file => [file]))("a %s that is a symlink to another regular file is refused by every read, its target never read", async file => {
    const name = PEER_LOG_FILE_NAMES[file];
    await symlink(other, join(dir, name));
    const side = serve(readers([agent]));
    try {
      const refused = { op: "error", reason: `Could not read ${name}: ELOOP` };
      expect(decode(await rawRequest(side.a, request("agent-log", { file, window: null })))).toEqual(refused);
      expect(decode(await rawRequest(side.a, request("agent-log", { file, window: WINDOW })))).toEqual(refused);
      if (file === "agent-log") expect(decode(await rawRequest(side.a, request("agent-denials")))).toEqual(refused);
    } finally { await side.close(); }
  });

  test("the local readers still follow a symlinked log: they never take a peer's request", async () => {
    await symlink(other, join(dir, "agent.log"));
    expect((await readAgentFileWindow(agent, "agent.log", WINDOW)).lines).toEqual([OTHER_LINE, ""]);
    expect(parseDenials(await readAgentLog(agent))).toHaveLength(1);
  });

  /** An `opened` hook: once the read has opened `name`, a symlink to the other file takes its place at the path. */
  const swapAfterOpen = (name: string) => async () => {
    await rm(join(dir, name));
    await symlink(other, join(dir, name));
  };

  test("a log replaced at its path between the open and the read: the size and the window are the opened file's", async () => {
    await Bun.write(join(dir, "watchdog.log"), "opened line one\nopened line two\n");
    const side = serve({ readLog: (repo, id, file, window) => readAgentLogWindow([agent], repo, id, file, window, { opened: swapAfterOpen("watchdog.log") }) });
    try {
      expect(await requestAgentLog(side.a, "app", "worker", "watchdog-log", WINDOW)).toEqual({
        size: 32, window: { lines: ["opened line one", "opened line two", ""], fileSize: 32, atTop: true, isPlaceholder: false, fileState: null },
      });
      // The path now holds the symlink, which the next read refuses at its open.
      await expect(requestAgentLog(side.a, "app", "worker", "watchdog-log", WINDOW)).rejects.toThrow(new PeerErrorReply("Could not read watchdog.log: ELOOP"));
    } finally { await side.close(); }
  });

  test("an agent.log replaced at its path between the open and the scan: the denials are the opened file's", async () => {
    const opened = "[2026-11-27 08:00:00] [PreToolUse] Permission denied: Bash ls";
    await Bun.write(join(dir, "agent.log"), `${opened}\n`);
    const side = serve({ readDenials: (repo, id) => readAgentDenials([agent], repo, id, { opened: swapAfterOpen("agent.log") }) });
    try {
      expect(await requestAgentDenials(side.a, "app", "worker")).toEqual({ total: 1, alerts: 0, denials: parseDenials([opened]) });
    } finally { await side.close(); }
  });
});

describe("DIFF and STATUS caps", () => {
  test.each(["agent-diff-text", "agent-status"] as const)("%s over the reply cap keeps its leading whole lines and ends with the cut line", async op => {
    const lines = Array.from({ length: 12_000 }, (_, i) => `+${String(i).padStart(5, "0")} ${"\"".repeat(50)}`);
    const text = lines.join("\n");
    const side = serve({ readDiffText: async () => ({ text, cut: false }), readStatus: async () => ({ text, cut: false }) });
    try {
      const bytes = await rawRequest(side.a, { op, repo: "app", id: "worker" });
      expect(bytes.length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      expect(bytes.length).toBeGreaterThan(PEER_MAX_REPLY_BYTES - 200);
      const shown: string[] = decode(bytes).text.split("\n");
      expect(shown.at(-1)).toBe(PEER_TEXT_CUT_LINE);
      expect(PEER_TEXT_CUT_LINE).toBe("── cut at the 1048576-byte reply limit ──");
      expect(shown.slice(0, -1)).toEqual(lines.slice(0, shown.length - 1));
      expect(shown.length).toBeLessThan(lines.length);
    } finally { await side.close(); }
  });

  test("an oversized line ends the kept text: nothing after it is shown, even what would fit", async () => {
    const text = ["diff --git a/min.js b/min.js", `+${"x".repeat(PEER_MAX_REPLY_BYTES)}`, "+short"].join("\n");
    const side = serve({ readDiffText: async () => ({ text, cut: false }) });
    try {
      expect(await requestAgentDiffText(side.a, "app", "worker")).toBe(`diff --git a/min.js b/min.js\n${PEER_TEXT_CUT_LINE}`);
    } finally { await side.close(); }
  });

  test("the text is cleaned on the host: line breaks kept, tabs expanded, other control and format characters dropped", async () => {
    const side = serve({ readStatus: async () => ({ text: "Agent: w\r\n\tcommit \x1b[1mbold\x1b[0m‮\x07\nlast", cut: false }) });
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-status", repo: "app", id: "worker" })))
        .toEqual({ op: "agent-status", text: "Agent: w\n   commit [1mbold[0m\nlast" });
    } finally { await side.close(); }
  });
});
