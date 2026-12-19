import { describe, expect, test } from "bun:test";
import type { Agent } from "../agents";
import type { IbCommandResult } from "../ib-commands";
import type { RepoEntry } from "../registry";
import { isInertCliCommand } from "../test-cli-runner";
import { makeAgent } from "../test-utils";
import { MOVE_COMMITS_OLD_WATCH, MOVE_USAGE, parseMoveArgs, runMove, type MoveCliDeps } from "./cli-move";
import type { MoveCommitsRequest } from "./move-bundle";
import type { MoveAgentRequest } from "./move-agent";
import { mergeBaseCarriedWarning, MOVE_COMMITS_INTERRUPTED, type MoveCheckDeps, type MoveCheckRequest } from "./move-check";
import type { Peer } from "./store";

const BASE = "0123456789abcdef0123456789abcdef01234567";
const LAPTOP_B: Peer = { id: "b2".repeat(32), name: "Laptop B", pairedAt: "2026-12-01T00:00:00Z" };
const STUDIO: Peer = { id: "c3".repeat(32), name: "studio", pairedAt: "2026-12-01T00:00:00Z" };
const REPO = { path: "/repos/app", name: "app" } as RepoEntry;

function localAgent(id: string): Agent {
  const agent = makeAgent({ id, repoPath: REPO.path, repoName: "app", repoRegistryName: "app", storageDir: `${REPO.path}/.itsybitsy/agents/${id}` });
  Object.assign(agent.meta, { agentType: "worker", nickname: "builder", paths: { allowRead: [], allowWrite: [], deny: [] } });
  return agent;
}

/** This machine is `laptop-a`, paired with `Laptop B` and `studio`. */
function fixture(options: {
  agents?: Agent[];
  /** What each paired machine's ib watch hands back, by clean name. */
  replies?: Record<string, IbCommandResult | ((request: MoveCheckRequest) => IbCommandResult)>;
  denial?: string | null;
  localTarget?: { problems?: string[]; free?: boolean };
  watcher?: boolean;
  /** Paired machines the connected-peers snapshot lists; both by default. */
  connected?: Peer[];
  /** Runs in place of the local git and tmux, before they answer. */
  onRun?: () => void;
  /** What this machine's ib watch answers a carry with; the head carried into the hidden ref by default. */
  carried?: IbCommandResult;
  /** What this machine's ib watch answers a move with; the agent rehired and resumed by default. */
  moved?: IbCommandResult;
} = {}) {
  const handoffs: { peer: string; machine: string; request: MoveCheckRequest }[] = [];
  const carries: { peer: string; machine: string; request: MoveCommitsRequest }[] = [];
  const moves: { peer: string; machine: string; request: MoveAgentRequest }[] = [];
  const agents = options.agents ?? [localAgent("worker-1")];
  const check: MoveCheckDeps = {
    listRepos: async () => [REPO],
    readAgents: async () => ({ agents, unreadableRepos: [] }),
    resolveAgent: async () => ({ agent: null }),
    typeSandbox: async () => false,
    worktreeProblems: async () => [],
    run: async cmd => {
      options.onRun?.();
      const line = cmd.join(" ");
      if (line.includes("merge-base")) return { stdout: BASE, stderr: "", exitCode: 0 };
      // The merge base's first-parent line: one commit behind it, which a sample offers.
      if (line.includes("rev-list --first-parent")) return { stdout: `${BASE}\n${SAMPLED}\n`, stderr: "", exitCode: 0 };
      if (line.includes("for-each-ref")) return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      if (line.includes("rev-parse --verify --quiet --end-of-options")) {
        return options.localTarget?.free === false ? { stdout: "", stderr: "", exitCode: 1 } : { stdout: `${cmd.at(-1)}\n`, stderr: "", exitCode: 0 };
      }
      if (line.includes("cat-file")) return options.localTarget?.free === false ? { stdout: "", stderr: "", exitCode: 128 } : { stdout: "commit\n", stderr: "", exitCode: 0 };
      if (line.includes("branch --list")) return { stdout: "", stderr: "", exitCode: 0 };
      if (line.startsWith("tmux")) return { stdout: "", stderr: `can't find session: ${cmd.at(-1)}`, exitCode: 1 };
      return { stdout: "", stderr: "", exitCode: 1 };
    },
    findTranscript: async () => "/session.jsonl",
    retirementProblem: async () => null,
    repoId: async () => "rid",
    queueDir: key => `/home/u/.itsybitsy/agents/${key}`,
    machineName: async () => "laptop-a",
    pathState: async () => "missing",
    hasEntry: async () => false,
    onPath: () => true,
    sandboxUnavailable: () => null,
  };
  const deps: MoveCliDeps = {
    denial: async () => options.denial ?? null,
    readMachineName: async () => "laptop-a",
    readPeers: async () => [LAPTOP_B, STUDIO],
    hasWatcher: async () => options.watcher !== false,
    listRepos: async () => [REPO],
    resolve: async address => {
      const parts = address.split("/");
      const name = parts.at(-1)!;
      if (parts.length > 1 && parts[0] !== "laptop-a" && !parts[0]!.startsWith("@")) {
        const peer = (options.connected ?? [LAPTOP_B, STUDIO]).find(p => p.name.toLowerCase().replace(" ", "-") === parts[0]);
        if (!peer) return { agent: null, isSystemCoordinator: false, error: `Unknown machine: ${parts[0]}` };
        return { agent: null, isSystemCoordinator: false, remote: { peer: peer.id, target: { kind: "agent", repo: "app", agent: name } } };
      }
      const agent = agents.find(a => a.id === name || a.meta.nickname === name);
      return agent ? { agent, isSystemCoordinator: false } : { agent: null, isSystemCoordinator: false, error: `Agent not found: ${address}` };
    },
    checkDeps: async () => check,
    handoff: async (peer, machine, request) => {
      handoffs.push({ peer, machine, request });
      const reply = options.replies?.[machine];
      if (!reply) return { ok: false, exitCode: 1, stdout: "", stderr: `${machine} is disconnected` };
      return typeof reply === "function" ? reply(request) : reply;
    },
    carry: async (peer, machine, request) => {
      carries.push({ peer, machine, request });
      return options.carried ?? ok({ head: HEAD, ref: `refs/itsybitsy/incoming/${request.id}` });
    },
    move: async (peer, machine, request) => {
      moves.push({ peer, machine, request });
      return options.moved ?? ok({ message: `Rehired agent: ${request.id}`, resumed: true, warnings: [] });
    },
  };
  return { deps, handoffs, carries, moves };
}

const HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const SAMPLED = "9".repeat(40);

const ok = (reply: unknown): IbCommandResult => ({ ok: true, exitCode: 0, stdout: JSON.stringify(reply), stderr: "" });

describe("the CLI test guard", () => {
  test("treats move's help as inert only before --", () => {
    expect(isInertCliCommand(["move", "--help"])).toBe(true);
    expect(isInertCliCommand(["move", "worker-1", "--check", "--", "--help"])).toBe(false);
    expect(isInertCliCommand(["move", "-h", "--", "worker-1", "laptop-b"])).toBe(true);
  });
});

describe("parseMoveArgs", () => {
  test("takes the agent, the machine and --check", () => {
    expect(parseMoveArgs(["worker-1", "laptop-b", "--check"])).toEqual({ agent: "worker-1", machine: "laptop-b", check: true, commits: false });
    expect(parseMoveArgs(["--check", "worker-1", "laptop-b"])).toEqual({ agent: "worker-1", machine: "laptop-b", check: true, commits: false });
    expect(parseMoveArgs(["worker-1", "laptop-b", "--commits"])).toEqual({ agent: "worker-1", machine: "laptop-b", check: false, commits: true });
    expect(parseMoveArgs(["worker-1"])).toEqual({ error: MOVE_USAGE });
    expect(parseMoveArgs(["worker-1", "laptop-b", "--force"])).toEqual({ error: `Unknown option: --force\n${MOVE_USAGE}` });
    // A machine whose clean name starts with "-" comes after --.
    expect(parseMoveArgs(["--check", "--", "worker-1", "-desktop"])).toEqual({ agent: "worker-1", machine: "-desktop", check: true, commits: false });
    expect(parseMoveArgs(["worker-1", "-desktop", "--check"])).toEqual({ error: `Unknown option: -desktop\n${MOVE_USAGE}` });
  });
});

describe("runMove", () => {
  test("without a flag the agent moves: both halves of the check pass, then ib watch moves it", async () => {
    const { deps, moves } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) } });
    expect(await runMove(["worker-1", "laptop-b"], deps)).toEqual({ ok: true, exitCode: 0, stdout: "Moved worker-1 from laptop-a to laptop-b", stderr: "" });
    expect(moves).toEqual([{ peer: LAPTOP_B.id, machine: "laptop-b", request: { direction: "push", repo: "app", id: "worker-1", shared: BASE } }]);
    // A paired machine's agent moves here: this machine pulls it.
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    const pulled = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], agent: facts }) } });
    expect((await runMove(["laptop-b/worker-9", "laptop-a"], pulled.deps)).stdout).toBe("Moved worker-9 from laptop-b to laptop-a");
    expect(pulled.moves).toEqual([{ peer: LAPTOP_B.id, machine: "laptop-b", request: { direction: "pull", repo: "app", id: "worker-9", shared: BASE } }]);
  });

  test("a paused agent moves paused, and says what starts it", async () => {
    const paused = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      moved: ok({ message: "Reconstructed paused agent 'worker-1' from x", resumed: false, paused: true, warnings: [] }) });
    expect((await runMove(["worker-1", "laptop-b"], paused.deps)).stdout)
      .toBe("Moved worker-1 from laptop-a to laptop-b, paused as it was: ib resume worker-1 on laptop-b starts it");
  });

  test("a move the check refuses is not handed over; one that left the agent stopped says what starts it", async () => {
    const refused = fixture({ replies: { "laptop-b": ok({ problems: ["An agent worker-1 is already active in app"], warnings: [], shared: BASE }) } });
    expect((await runMove(["worker-1", "laptop-b"], refused.deps)).stderr)
      .toBe("worker-1 cannot move from laptop-a to laptop-b:\n  laptop-b: An agent worker-1 is already active in app");
    expect(refused.moves).toEqual([]);
    const stopped = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      moved: ok({ message: "Reconstructed stopped agent 'worker-1'", resumed: false,
        stopped: "Re-seal failed: disk full (ib sandbox refresh worker-1, then ib resume worker-1 starts it)", warnings: ["Re-seal failed: disk full"] }) });
    expect(await runMove(["worker-1", "laptop-b"], stopped.deps)).toEqual({
      ok: true, exitCode: 0,
      stdout: "Moved worker-1 from laptop-a to laptop-b, but it is stopped on laptop-b: Re-seal failed: disk full (ib sandbox refresh worker-1, then ib resume worker-1 starts it)",
      stderr: "Warning: laptop-b: Re-seal failed: disk full",
    });
  });

  test("a move that fails says so; this machine's ib watch failures and Ctrl-C say what to check", async () => {
    const failed = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      moved: { ok: false, exitCode: 1, stdout: "", stderr: "Could not rehire worker-1 here: tmux; worker-1 was rehired here" } });
    expect((await runMove(["worker-1", "laptop-b"], failed.deps)).stderr)
      .toBe("Could not move worker-1 from laptop-a to laptop-b: Could not rehire worker-1 here: tmux; worker-1 was rehired here");
    const old = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      moved: { ok: false, exitCode: 1, stdout: "", stderr: "Invalid peer-outbox request" } });
    expect((await runMove(["worker-1", "laptop-b"], old.deps)).stderr).toBe("This machine's ib watch predates moving agents: restart ib watch here");
    const stopping = new AbortController();
    const cancelled = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) } });
    cancelled.deps.move = async () => { stopping.abort(); return { ok: false, exitCode: 130, stdout: "", stderr: "outcome unknown — check laptop-b and this machine" }; };
    expect(await runMove(["worker-1", "laptop-b"], cancelled.deps, stopping.signal)).toEqual({
      ok: false, exitCode: 130, stdout: "",
      stderr: "Move cancelled: worker-1 may have landed on laptop-b (or still be landing there), and is paused on laptop-a. Check laptop-b " +
        "(ib list on laptop-b): if it is there, ib retire worker-1 on laptop-a; if not, ib resume worker-1 on laptop-a starts it, or move it again",
    });
  });

  test("an agent here moving to a paired machine: checks it here, then asks that machine with the facts found", async () => {
    const { deps, handoffs } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [] }) } });
    expect(await runMove(["builder", "Laptop B", "--check"], deps)).toEqual({
      ok: true, exitCode: 0, stdout: "worker-1 can move from laptop-a to laptop-b", stderr: "",
    });
    expect(handoffs).toEqual([{
      peer: LAPTOP_B.id, machine: "laptop-b",
      request: { role: "target", agent: { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE, history: [SAMPLED], caseSensitive: true } },
    }]);
  });

  test("a paired machine's agent moving here: that machine checks the agent, this one checks it can take it", async () => {
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    const { deps, handoffs } = fixture({
      replies: { "laptop-b": ok({ problems: [], warnings: ["worker-9 would no longer be managed by boss"], agent: facts }) },
      localTarget: { free: false },
    });
    const result = await runMove(["laptop-b/worker-9", "laptop-a", "--check"], deps);
    expect(handoffs).toEqual([{ peer: LAPTOP_B.id, machine: "laptop-b", request: { role: "source", repo: "app", id: "worker-9" } }]);
    expect(result).toEqual({
      ok: false, exitCode: 1, stdout: "",
      stderr: [
        "worker-9 cannot move from laptop-b to laptop-a:",
        `  laptop-a: app here has none of the agent's recent history (its merge base ${BASE.slice(0, 10)} and the commits sampled behind it): pull app first`,
        "Warning: laptop-b: worker-9 would no longer be managed by boss",
      ].join("\n"),
    });
  });

  test("problems on both machines are all reported, each under its machine", async () => {
    const worker = localAgent("worker-1");
    worker.meta.model = "codex:gpt-5.5";
    const { deps } = fixture({ agents: [worker], replies: { studio: ok({ problems: ["Repo app is not registered"], warnings: [] }) } });
    const result = await runMove(["worker-1", "studio", "--check"], deps);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe([
      "worker-1 cannot move from laptop-a to studio:",
      "  laptop-a: Only Claude agents can move; worker-1 runs codex",
      "  studio: Repo app is not registered",
    ].join("\n"));
  });

  test("a paired machine that cannot answer is a problem on that machine", async () => {
    const { deps } = fixture();
    expect((await runMove(["worker-1", "laptop-b", "--check"], deps)).stderr).toBe(
      "worker-1 cannot move from laptop-a to laptop-b:\n  laptop-b: laptop-b is disconnected");
    const remote = fixture({ replies: { "laptop-b": { ok: true, exitCode: 0, stdout: "{\"problems\":[]}", stderr: "" } } });
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--check"], remote.deps)).stderr).toBe(
      "worker-9 cannot move from laptop-b to laptop-a:\n  laptop-b: Malformed move-check result");
  });

  test("an @repo/agent address names an agent here, as for ib retire", async () => {
    const { deps, handoffs } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [] }) } });
    expect((await runMove(["@app/worker-1", "laptop-b", "--check"], deps)).stdout).toBe("worker-1 can move from laptop-a to laptop-b");
    expect(handoffs.map(h => h.machine)).toEqual(["laptop-b"]);
  });

  test("a paired source that cannot be asked says why, not that the machine is unknown", async () => {
    const disconnected = fixture({ connected: [STUDIO] });
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--check"], disconnected.deps)).stderr).toBe("laptop-b is disconnected");
    const noWatch = fixture({ watcher: false });
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--check"], noWatch.deps)).stderr).toBe("Moving agents needs ib watch running on this machine");
    const { deps } = fixture();
    expect((await runMove(["nowhere/worker-9", "laptop-a", "--check"], deps)).stderr).toBe("Unknown machine: nowhere");
    expect([...disconnected.handoffs, ...noWatch.handoffs]).toEqual([]);
  });

  test("Ctrl-C while this machine checks its half reports a cancelled check", async () => {
    const controller = new AbortController();
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    const inbound = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], agent: facts }) }, onRun: () => controller.abort() });
    expect(await runMove(["laptop-b/worker-9", "laptop-a", "--check"], inbound.deps, controller.signal))
      .toEqual({ ok: false, exitCode: 130, stdout: "", stderr: "Move check cancelled" });
    const outbound = new AbortController();
    const local = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [] }) }, onRun: () => outbound.abort() });
    expect((await runMove(["worker-1", "laptop-b", "--check"], local.deps, outbound.signal)).stderr).toBe("Move check cancelled");
    expect(local.handoffs).toEqual([]);
  });

  test("Ctrl-C before any check, while this machine's state is still being read, is a cancelled check", async () => {
    const controller = new AbortController();
    const { deps } = fixture();
    const stalled = Promise.withResolvers<string>();
    deps.readMachineName = () => stalled.promise;
    const result = runMove(["worker-1", "laptop-b", "--check"], deps, controller.signal, 0);
    controller.abort();
    expect(await result).toEqual({ ok: false, exitCode: 130, stdout: "", stderr: "Move check cancelled" });
    stalled.resolve("laptop-a");
  });

  test("after Ctrl-C the paired machine's request is withdrawn before the command ends", async () => {
    const controller = new AbortController();
    let withdrawn = false;
    const { deps } = fixture();
    deps.handoff = async (_peer, _machine, _request, signal) => {
      controller.abort();
      await new Promise(resolve => signal.aborted ? resolve(undefined) : signal.addEventListener("abort", resolve, { once: true }));
      await Bun.sleep(5);
      withdrawn = true;
      return { ok: false, exitCode: 130, stdout: "", stderr: "cancelled before sending" };
    };
    expect(await runMove(["worker-1", "laptop-b", "--check"], deps, controller.signal))
      .toEqual({ ok: false, exitCode: 130, stdout: "", stderr: "Move check cancelled" });
    expect(withdrawn).toBe(true);
  });

  test("an agent here whose record cannot be read is reported as such, not as missing", async () => {
    const { deps } = fixture();
    const base = await deps.checkDeps();
    deps.checkDeps = async () => ({ ...base, hasEntry: async (dir, name) => dir === "/repos/app/.itsybitsy/agents" && name === "scout" });
    expect((await runMove(["@app/scout", "laptop-b", "--check"], deps)).stderr).toBe("The metadata of scout could not be read");
    expect((await runMove(["nobody", "laptop-b", "--check"], deps)).stderr).toBe("Agent not found: nobody");
    // A typo that differs only in case is not taken for the agent.
    expect((await runMove(["@app/SCOUT", "laptop-b", "--check"], deps)).stderr).toBe("Agent not found: @app/SCOUT");
    // The repo segment is matched as the resolver matches it: a stray space names no repo.
    expect((await runMove(["laptop-a/app /scout", "laptop-b", "--check"], deps)).stderr).toBe("Agent not found: laptop-a/app /scout");
    expect((await runMove(["laptop-a/APP/scout", "laptop-b", "--check"], deps)).stderr).toBe("The metadata of scout could not be read");
  });

  test("this machine's half ends at its own deadline when a command hangs, as its problem", async () => {
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    const { deps } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], agent: facts }) } });
    const base = await deps.checkDeps();
    deps.checkDeps = async () => ({
      ...base,
      // A wedged tmux server: the probe returns only when its signal stops it.
      run: async (cmd, signal) => cmd[0] === "tmux"
        ? new Promise(resolve => signal?.addEventListener("abort", () => resolve({ stdout: "", stderr: "killed", exitCode: 137 }), { once: true }))
        : base.run(cmd, signal),
    });
    const result = await runMove(["laptop-b/worker-9", "laptop-a", "--check"], deps, new AbortController().signal, 0, 50);
    expect(result.stderr).toBe("worker-9 cannot move from laptop-b to laptop-a:\n  laptop-a: Move check took longer than 0.05 s");
  });

  test("a reply about another agent, or with no facts and no problem, is malformed", async () => {
    const facts = { id: "worker-2", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    for (const reply of [{ problems: [], warnings: [], agent: facts }, { problems: [], warnings: [], agent: null }]) {
      const { deps } = fixture({ replies: { "laptop-b": ok(reply) } });
      expect((await runMove(["laptop-b/worker-9", "laptop-a", "--check"], deps)).stderr).toBe(
        "worker-9 cannot move from laptop-b to laptop-a:\n  laptop-b: Malformed move-check result");
    }
  });

  test("a destination name this machine shares with a peer is ambiguous", async () => {
    const { deps } = fixture();
    deps.readMachineName = async () => "studio";
    expect((await runMove(["worker-1", "studio", "--check"], deps)).stderr).toBe("Ambiguous machine: studio");
  });

  test("this machine's ib watch failures end the check under no machine's name", async () => {
    const stopped = fixture({ watcher: false });
    // Checked before either half runs: this machine's half reads nothing.
    stopped.deps.checkDeps = async () => { throw new Error("this machine's half ran"); };
    expect((await runMove(["worker-1", "laptop-b", "--check"], stopped.deps)).stderr).toBe("Moving agents needs ib watch running on this machine");
    expect(stopped.handoffs).toEqual([]);
    for (const [stderr, expected] of [
      ["ib watch did not take the request within 10 s", "ib watch did not take the request within 10 s"],
      ["Watcher shutting down", "ib watch stopped during the move check"],
      ["Endpoint stopped", "ib watch stopped during the move check"],
      ["ib watch stopped during the move check", "ib watch stopped during the move check"],
    ]) {
      const { deps } = fixture({ replies: { "laptop-b": { ok: false, exitCode: 1, stdout: "", stderr: stderr! } } });
      expect((await runMove(["worker-1", "laptop-b", "--check"], deps)).stderr).toBe(expected!);
    }
  });

  test("an ib watch older than move checks is told apart from a failed check", async () => {
    const { deps } = fixture({ replies: { "laptop-b": { ok: false, exitCode: 1, stdout: "", stderr: "Invalid peer-outbox request" } } });
    // The watch that needs a restart is this machine's, in either direction.
    expect((await runMove(["worker-1", "laptop-b", "--check"], deps)).stderr).toBe("This machine's ib watch predates move checks: restart ib watch here");
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--check"], deps)).stderr).toBe("This machine's ib watch predates move checks: restart ib watch here");
  });

  test("--commits pushes the agent's commits here from the shared commit the other machine names", async () => {
    const older = BASE;
    const { deps, carries } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: older }) } });
    expect(await runMove(["worker-1", "laptop-b", "--commits"], deps)).toEqual({
      ok: true, exitCode: 0, stderr: "",
      stdout: `Carried the commits of worker-1 from laptop-a to laptop-b (${HEAD.slice(0, 10)}); laptop-b keeps them as refs/itsybitsy/incoming/worker-1`,
    });
    expect(carries).toEqual([{ peer: LAPTOP_B.id, machine: "laptop-b", request: { direction: "push", repo: "app", id: "worker-1", shared: older } }]);
  });

  test("--commits pulls a paired machine's agent's commits from the shared commit this machine has", async () => {
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true };
    const { deps, carries } = fixture({
      replies: { "laptop-b": ok({ problems: [], warnings: [], agent: facts }) },
      carried: ok({ head: HEAD, ref: null }),
    });
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--commits"], deps)).stdout)
      .toBe(`laptop-a already has every commit of worker-9 (${HEAD.slice(0, 10)})`);
    expect(carries).toEqual([{ peer: LAPTOP_B.id, machine: "laptop-b", request: { direction: "pull", repo: "app", id: "worker-9", shared: BASE } }]);
  });

  test("--commits needs a shared commit; the move's other problems only follow the result", async () => {
    const none = fixture({ replies: { "laptop-b": ok({ problems: ["Repo app is not registered"], warnings: [], shared: null }) } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], none.deps)).stderr)
      .toBe([
        "The commits of worker-1 cannot be carried from laptop-a to laptop-b: laptop-b named no commit to start a bundle from",
        "The move itself would still be refused:", "  laptop-b: Repo app is not registered"].join("\n"));
    expect(none.carries).toEqual([]);
    const busy = fixture({ replies: { "laptop-b": ok({ problems: ["An agent worker-1 is already active in app"], warnings: [], shared: BASE }) } });
    const result = await runMove(["worker-1", "laptop-b", "--commits"], busy.deps);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("The move itself would still be refused:\n  laptop-b: An agent worker-1 is already active in app");
  });

  test("a carry that fails says so, this machine's ib watch failures under no machine's name", async () => {
    const lost = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "laptop-b runs an ib without move bundles; update ib there" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], lost.deps)).stderr)
      .toBe("Could not carry the commits of worker-1 from laptop-a to laptop-b: laptop-b runs an ib without move bundles; update ib there");
    const stopped = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "Endpoint stopped" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], stopped.deps)).stderr).toBe(MOVE_COMMITS_INTERRUPTED);
    // The check's warnings follow a failed carry: a shallow clone's is how to recover.
    const shallowWarning = "app here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)";
    const shallow = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [shallowWarning], shared: BASE }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], shallow.deps)).stderr).toBe([
      "Could not carry the commits of worker-1 from laptop-a to laptop-b: This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed",
      `Warning: laptop-b: ${shallowWarning}`].join("\n"));
    const old = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "Invalid peer-outbox request" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], old.deps)).stderr).toBe(MOVE_COMMITS_OLD_WATCH);
    // The move's other problems still follow a failed carry.
    const busy = fixture({ replies: { "laptop-b": ok({ problems: ["An agent worker-1 is already active in app"], warnings: [], shared: BASE }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "busy, try again" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], busy.deps)).stderr).toBe([
      "Could not carry the commits of worker-1 from laptop-a to laptop-b: busy, try again",
      "The move itself would still be refused:", "  laptop-b: An agent worker-1 is already active in app"].join("\n"));
    const malformed = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) }, carried: ok({ head: "HEAD", ref: null }) });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], malformed.deps)).stderr).toBe("Could not carry the commits of worker-1: malformed result");
  });

  test("a carry that brought the merge base along says so, and drops the check's warning that it would", async () => {
    const shallowWarning = "app here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)";
    const { deps, carries } = fixture({ replies: {
      "laptop-b": ok({ problems: [], warnings: [mergeBaseCarriedWarning("app", BASE, SAMPLED), shallowWarning], shared: SAMPLED }),
    } });
    expect(await runMove(["worker-1", "laptop-b", "--commits"], deps)).toEqual({
      ok: true, exitCode: 0,
      stdout: `Carried the commits of worker-1 from laptop-a to laptop-b (${HEAD.slice(0, 10)}, with its merge base ${BASE.slice(0, 10)}); laptop-b keeps them as refs/itsybitsy/incoming/worker-1`,
      stderr: `Warning: laptop-b: ${shallowWarning}`,
    });
    expect(carries.map(carry => carry.request.shared)).toEqual([SAMPLED]);
    // A carry that fails brought nothing: the warning still holds.
    const failed = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [mergeBaseCarriedWarning("app", BASE, SAMPLED)], shared: SAMPLED }) },
      carried: { ok: false, exitCode: 1, stdout: "", stderr: "busy, try again" } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], failed.deps)).stderr).toBe([
      "Could not carry the commits of worker-1 from laptop-a to laptop-b: busy, try again",
      `Warning: laptop-b: ${mergeBaseCarriedWarning("app", BASE, SAMPLED)}`].join("\n"));
  });

  test("--commits stops when the receiving half did not finish, and says so", async () => {
    // No reply from laptop-b: its half failed (here, a lost link).
    const { deps, carries } = fixture({ replies: {} });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], deps)).stderr).toBe([
      "The commits of worker-1 cannot be carried from laptop-a to laptop-b: laptop-b did not finish its half of the check",
      "The move itself would still be refused:", "  laptop-b: laptop-b is disconnected"].join("\n"));
    expect(carries).toEqual([]);
  });

  test("--commits starts only from a commit the agent's machine offered, from an ib that has bundles", async () => {
    const unoffered = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: "a".repeat(40) }) } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], unoffered.deps)).stderr)
      .toBe("The commits of worker-1 cannot be carried from laptop-a to laptop-b: laptop-b named a commit the agent's history was not sampled at");
    expect(unoffered.carries).toEqual([]);
    const older = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [] }) } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], older.deps)).stderr)
      .toBe("laptop-b runs an ib without move bundles, or this machine's ib watch predates them: update ib there, or restart ib watch here");
    // A peer's unoffered commit is the reason given even when the move has other problems, which follow it.
    const both = fixture({ replies: { "laptop-b": ok({ problems: ["An agent worker-1 is already active in app"], warnings: [], shared: "a".repeat(40) }) } });
    expect((await runMove(["worker-1", "laptop-b", "--commits"], both.deps)).stderr).toBe([
      "The commits of worker-1 cannot be carried from laptop-a to laptop-b: laptop-b named a commit the agent's history was not sampled at",
      "The move itself would still be refused:", "  laptop-b: An agent worker-1 is already active in app"].join("\n"));
    expect(older.carries).toEqual([]);
    expect(parseMoveArgs(["worker-1", "laptop-b", "--check", "--commits"])).toEqual({ error: `--check and --commits do not go together\n${MOVE_USAGE}` });
  });

  test("a pull from an agent's machine that sent no history sample names the ib there, or this machine's ib watch", async () => {
    const facts = { id: "worker-9", nickname: null, agentType: "worker", repo: "app", base: BASE, caseSensitive: true };
    const { deps, carries } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], agent: facts }) } });
    expect((await runMove(["laptop-b/worker-9", "laptop-a", "--commits"], deps)).stderr)
      .toBe("laptop-b runs an ib without move bundles, or this machine's ib watch predates them: update ib there, or restart ib watch here");
    expect(carries).toEqual([]);
  });

  test("Ctrl-C once the carry is handed to ib watch says the commits may have landed", async () => {
    const controller = new AbortController();
    // The check's findings follow a cancelled carry too.
    const shallowWarning = "app here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)";
    const { deps } = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [shallowWarning], shared: BASE }) } });
    deps.carry = async () => {
      controller.abort();
      return { ok: false, exitCode: 130, stdout: "", stderr: "outcome unknown — check refs/itsybitsy/incoming/worker-1 on laptop-b" };
    };
    expect(await runMove(["worker-1", "laptop-b", "--commits"], deps, controller.signal)).toEqual({
      ok: false, exitCode: 130, stdout: "",
      stderr: [
        "Carry cancelled: laptop-b may already have the commits of worker-1 (check refs/itsybitsy/incoming/worker-1 there)",
        `Warning: laptop-b: ${shallowWarning}`].join("\n"),
    });
    // Ctrl-C before ib watch took the request: the carry never started.
    const early = new AbortController();
    const unsent = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [shallowWarning], shared: BASE }) } });
    unsent.deps.carry = async () => { early.abort(); return { ok: false, exitCode: 130, stdout: "", stderr: "cancelled before sending" }; };
    expect((await runMove(["worker-1", "laptop-b", "--commits"], unsent.deps, early.signal)).stderr)
      .toBe(["Carry cancelled before it started", `Warning: laptop-b: ${shallowWarning}`].join("\n"));
    // A carry that does not settle within the cancel grace still keeps them.
    const stuck = new AbortController();
    const hung = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [shallowWarning], shared: BASE }) } });
    hung.deps.carry = () => { stuck.abort(); return new Promise(() => {}); };
    expect((await runMove(["worker-1", "laptop-b", "--commits"], hung.deps, stuck.signal, 10)).stderr).toBe([
      "Carry cancelled: laptop-b may already have the commits of worker-1 (check refs/itsybitsy/incoming/worker-1 there)",
      `Warning: laptop-b: ${shallowWarning}`].join("\n"));
    // A failure that came back is the outcome, Ctrl-C or not.
    const refused = new AbortController();
    const busy = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) } });
    busy.deps.carry = async () => { refused.abort(); return { ok: false, exitCode: 1, stdout: "", stderr: "busy, try again" }; };
    expect((await runMove(["worker-1", "laptop-b", "--commits"], busy.deps, refused.signal)).stderr)
      .toBe("Could not carry the commits of worker-1 from laptop-a to laptop-b: busy, try again");
    // A carry whose result came back is reported, Ctrl-C or not.
    const late = new AbortController();
    const landed = fixture({ replies: { "laptop-b": ok({ problems: [], warnings: [], shared: BASE }) } });
    const carry = landed.deps.carry;
    landed.deps.carry = async (...args) => { late.abort(); return carry(...args); };
    expect((await runMove(["worker-1", "laptop-b", "--commits"], landed.deps, late.signal)).exitCode).toBe(0);
  });

  test("one end must be this machine, and the two ends must differ", async () => {
    const { deps, handoffs } = fixture();
    expect((await runMove(["laptop-b/worker-9", "studio", "--check"], deps)).stderr).toBe("One end of a move must be this machine (laptop-a)");
    expect((await runMove(["laptop-b/worker-9", "laptop-b", "--check"], deps)).stderr).toBe("worker-9 is already on laptop-b");
    expect((await runMove(["worker-1", "laptop-a", "--check"], deps)).stderr).toBe("worker-1 is already on laptop-a");
    expect(handoffs).toEqual([]);
  });

  test("an unknown machine, an unknown agent and a human-only refusal stop before any check", async () => {
    const { deps, handoffs } = fixture();
    expect((await runMove(["worker-1", "nowhere", "--check"], deps)).stderr).toBe("Unknown machine: nowhere");
    expect((await runMove(["nobody", "laptop-b", "--check"], deps)).stderr).toBe("Agent not found: nobody");
    const denied = fixture({ denial: "Remote starts are disabled: the caller could not be verified" });
    expect((await runMove(["worker-1", "laptop-b", "--check"], denied.deps)).stderr).toBe("Remote move is disabled: the caller could not be verified");
    expect(handoffs).toEqual([]);
    expect(denied.handoffs).toEqual([]);
  });
});
