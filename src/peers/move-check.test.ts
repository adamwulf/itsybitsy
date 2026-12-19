import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { isRecentlyCreatedDirCtx, type Agent, type AgentMeta } from "../agents";
import { findClaudeTranscript } from "../agent-transcript";
import { resetUserHome, setUserHome } from "../home";
import type { RepoEntry } from "../registry";
import { makeAgent } from "../test-utils";
import { PROMISOR_KEYS } from "./move-commits";
import {
  acceptMoveCheck, checkMoveSource, checkMoveTarget, encodeMoveCheckReply, localMoveCheckDeps, MAX_MOVE_CHECK_LINE_CHARS,
  MAX_MOVE_CHECK_LINES, parseMoveCheckReply, parseMoveCheckRequest, volumeCaseSensitive, type MoveAgentFacts, type MoveCheckDeps, type PathState,
} from "./move-check";

const BASE = "0123456789abcdef0123456789abcdef01234567";
const REPO: RepoEntry = { path: "/repos/app", name: "app" } as RepoEntry;
const QUEUE_ROOT = "/home/u/.itsybitsy/agents";

function agent(id: string, meta: Partial<AgentMeta> = {}, repoPath = REPO.path): Agent {
  const made = makeAgent({ id, repoPath, repoName: "app", repoRegistryName: "app", storageDir: `${repoPath}/.itsybitsy/agents/${id}` });
  // As spawned today: a sandboxed agent with its paths block frozen in meta.json.
  Object.assign(made.meta, { agentType: "worker", paths: { allowRead: [], allowWrite: [], deny: [] }, ...meta });
  return made;
}

/** Deps whose commands answer from `commands` (by the joined argv), and record what ran. */
function deps(options: {
  repos?: RepoEntry[];
  agents?: Agent[];
  unreadableRepos?: string[];
  /** Which agents could not be read, and why, by repo path. */
  unreadableAgents?: Record<string, string[]>;
  /** The source lookup could not read every agent of the repo. */
  incomplete?: boolean;
  types?: string[];
  commands?: Record<string, { stdout?: string; stderr?: string; exitCode?: number }>;
  transcript?: "present" | "missing" | "unreadable";
  retirement?: string;
  repoId?: string | null | Error;
  sandboxUnavailable?: string;
  /** Whether the agent's type gives it the sandbox here. */
  sandboxed?: boolean;
  /** Commands missing from PATH. */
  missing?: string[];
  paths?: Record<string, PathState>;
  claude?: boolean;
  /** What the worktree scan finds; null when git could not say. */
  lost?: string[] | null;
} = {}) {
  const ran: string[] = [];
  const d: MoveCheckDeps = {
    listRepos: async () => options.repos ?? [REPO],
    readAgents: async repos => ({
      agents: (options.agents ?? []).filter(a => repos.some(r => r.path === a.repoPath)),
      unreadableRepos: (options.unreadableRepos ?? []).filter(path => repos.some(r => r.path === path)),
      ...options.unreadableAgents && { unreadableAgents: options.unreadableAgents },
    }),
    resolveAgent: async (id, repo) => ({
      agent: (options.agents ?? []).find(a => a.repoPath === repo.path && (a.id === id || a.meta.nickname === id)) ?? null,
      ...(options.incomplete && { incompleteVisibility: { unreadableDirs: [`${repo.path}/.itsybitsy/agents/x`] } }),
    }),
    typeSandbox: async name => {
      if (!(options.types ?? ["worker", "manager"]).includes(name)) throw new Error(`/home/u/.itsybitsy/agent-types/${name}.md: missing`);
      return options.sandboxed ?? false;
    },
    run: async cmd => {
      const key = cmd.join(" ");
      ran.push(key);
      const answer = options.commands?.[key];
      if (!answer && cmd[0] === "tmux") return { stdout: "", stderr: `can't find session: ${cmd.at(-1)}`, exitCode: 1 };
      return { stdout: answer?.stdout ?? "", stderr: answer?.stderr ?? "", exitCode: answer?.exitCode ?? 1 };
    },
    findTranscript: async () => {
      if (options.transcript === "unreadable") throw new Error("EACCES: /home/u/.claude/projects");
      return options.transcript === "missing" ? undefined : "/home/u/.claude/projects/x/session.jsonl";
    },
    worktreeProblems: async () => options.lost === undefined ? [] : options.lost,
    retirementProblem: async () => options.retirement ?? null,
    repoId: async () => {
      if (options.repoId instanceof Error) throw options.repoId;
      return options.repoId === undefined ? "rid" : options.repoId;
    },
    queueDir: (key, id) => {
      if (!key.endsWith(`/${id}`)) throw new Error("Invalid queue key");
      return `${QUEUE_ROOT}/${key}`;
    },
    machineName: async () => "laptop-a",
    pathState: async path => options.paths?.[path] ?? "missing",
    hasEntry: async (dir, name) => options.paths?.[`${dir}/${name}`] === "present",
    onPath: name => !(options.missing ?? []).includes(name) && (name !== "claude" || options.claude !== false),
    sandboxUnavailable: () => options.sandboxUnavailable ?? null,
  };
  return { deps: d, ran };
}

const worktreeOf = (id: string) => `${REPO.path}/.itsybitsy/agents/${id}/repo`;
const branches = (_id: string) => `git -C ${REPO.path} for-each-ref --format=%(refname) refs/heads/main refs/heads/master`;
const mergeBase = (id: string, branch = "main") => `git -C ${REPO.path} merge-base refs/heads/agent/${id} refs/heads/${branch}`;
const movable = (id: string) => ({
  [branches(id)]: { stdout: "refs/heads/main\n", exitCode: 0 },
  [mergeBase(id)]: { stdout: `${BASE}\n`, exitCode: 0 },
});

describe("checkMoveSource", () => {
  test("a Claude worktree agent with its session and a merge base can move, and its facts are reported", async () => {
    const worker = agent("worker-1", { nickname: "builder" });
    const { deps: d } = deps({ agents: [worker], commands: movable("worker-1") });
    expect(await checkMoveSource(worker, d)).toEqual({
      problems: [], warnings: [],
      agent: { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE, history: [], caseSensitive: true },
    });
  });

  test("samples the merge base's first-parent history at distances 1, 2, 4, … for the receiving machine", async () => {
    const worker = agent("worker-1");
    const line = Array.from({ length: 6 }, (_, n) => n.toString(16).repeat(40));
    const revList = `git -C ${REPO.path} rev-list --first-parent --max-count=1025 ${BASE}`;
    const { deps: d } = deps({ agents: [worker], commands: { ...movable("worker-1"), [revList]: { stdout: `${line.join("\n")}\n`, exitCode: 0 } } });
    // The line ends inside the reach: its root comes last.
    expect((await checkMoveSource(worker, d)).agent?.history).toEqual([line[1]!, line[2]!, line[4]!, line[5]!]);
  });

  test("uses master only when git lists no main", async () => {
    const worker = agent("worker-1");
    const { deps: d, ran } = deps({ agents: [worker], commands: {
      [branches("worker-1")]: { stdout: "refs/heads/master\n", exitCode: 0 },
      [mergeBase("worker-1", "master")]: { stdout: BASE, exitCode: 0 },
    } });
    expect((await checkMoveSource(worker, d)).agent?.base).toBe(BASE);
    expect(ran).toEqual([branches("worker-1"), mergeBase("worker-1", "master"),
      `git -C ${REPO.path} rev-list --first-parent --max-count=1025 ${BASE}`,
      `git -C ${REPO.path} config --type=bool --get-regexp ${PROMISOR_KEYS}`, `git -C ${REPO.path} config --get extensions.partialClone`,
      `git -C ${REPO.path} grep -q -I -e filter=lfs refs/heads/agent/worker-1 -- :(glob)**/.gitattributes`]);

    // A main that shares no history with the agent is not replaced by master,
    // and branches git cannot list are not taken as no main.
    for (const listing of [{ stdout: "refs/heads/main\nrefs/heads/master\n", exitCode: 0 }, { stderr: "fatal: bad ref", exitCode: 128 }]) {
      const other = deps({ agents: [worker], commands: { [branches("worker-1")]: listing, [mergeBase("worker-1", "master")]: { stdout: BASE, exitCode: 0 } } });
      const found = await checkMoveSource(worker, other.deps);
      expect(found.agent?.base).toBeNull();
      expect(found.problems).toEqual(["Could not find the agent's merge base with main"]);
      expect(other.ran).not.toContain(mergeBase("worker-1", "master"));
    }
  });

  test("an agent whose repo is not the one registered under its name is not described", async () => {
    const stray = makeAgent({ id: "worker-1", repoPath: "/scratch/app", repoName: "app", repoRegistryName: "app" });
    const { deps: d, ran } = deps({ agents: [stray] });
    expect(await checkMoveSource(stray, d)).toEqual({ problems: ["The repo of worker-1 is not registered on this machine"], warnings: [], agent: null });
    expect(ran).toEqual([]);
  });

  test("reports every problem it finds, and still describes the agent", async () => {
    const worker = agent("worker-1", { manager: "boss" });
    const children = [agent("child-b", { manager: "worker-1" }), agent("child-a", { manager: "worker-1" }), agent("other", { manager: "boss" })];
    const { deps: d } = deps({
      agents: [worker, ...children], transcript: "missing", unreadableRepos: [REPO.path],
      retirement: "untracked symlink escapes worktree: .env",
    });
    const found = await checkMoveSource(worker, d);
    expect(found.problems).toEqual([
      "worker-1 cannot be retired: untracked symlink escapes worktree: .env",
      "The Claude session of worker-1 was not found on this machine",
      "worker-1 manages child-a, child-b: merge, retire or reassign them first",
      "Could not find the agent's merge base with main",
    ]);
    // Another agent it could not read does not stop the move: it is named, in case it is one of this agent's.
    expect(found.warnings).toEqual([
      "Could not read some agents of app: one that worker-1 manages would no longer be managed by it",
      "worker-1 would no longer be managed by boss",
    ]);
    expect(found.agent).toEqual({ id: "worker-1", nickname: null, agentType: "worker", repo: "app", base: null, history: [], caseSensitive: true });
  });

  test("the source says whether its volume tells names apart by case", async () => {
    const worker = agent("worker-1");
    const insensitive = deps({ agents: [worker], commands: movable("worker-1"), paths: { [`${REPO.path}/.GIT`]: "present" } });
    expect((await checkMoveSource(worker, insensitive.deps)).agent?.caseSensitive).toBe(false);
    const unreadable = deps({ agents: [worker], commands: movable("worker-1"), paths: { [`${REPO.path}/.GIT`]: "unreadable" } });
    const found = await checkMoveSource(worker, unreadable.deps);
    expect(found.problems).toEqual(["Could not tell whether the volume of app here tells file names apart by case"]);
    expect(found.agent && "caseSensitive" in found.agent).toBe(false);
  });

  test("work a retirement would drop stops the move in the check too, each kind its own line", async () => {
    const worker = agent("worker-1");
    const lost = deps({ agents: [worker], commands: movable("worker-1"),
      lost: ["it has unmerged files (a.txt)", "a rebase is unfinished in its worktree"] });
    expect((await checkMoveSource(worker, lost.deps)).problems).toEqual([
      "worker-1 cannot move: it has unmerged files (a.txt)", "worker-1 cannot move: a rebase is unfinished in its worktree",
    ]);
    const unread = deps({ agents: [worker], commands: movable("worker-1"), lost: null });
    expect((await checkMoveSource(worker, unread.deps)).problems).toEqual(["Could not read the state of worker-1's worktree"]);
  });

  test("another agent that could not be read is named in a warning, and does not stop the move", async () => {
    const worker = agent("worker-1");
    const { deps: d } = deps({ agents: [worker], commands: movable("worker-1"), unreadableRepos: [REPO.path],
      unreadableAgents: { [REPO.path]: ["old-agent: missing or invalid worktree flag"] } });
    const found = await checkMoveSource(worker, d);
    expect(found.problems).toEqual([]);
    expect(found.warnings).toEqual(["Could not read some agents of app (old-agent: missing or invalid worktree flag): " +
      "one that worker-1 manages would no longer be managed by it"]);
  });

  test("a session file that is there but cannot be opened is a problem that names no path", async () => {
    const worker = agent("worker-1");
    const { deps: d } = deps({ agents: [worker], transcript: "unreadable", commands: movable("worker-1") });
    expect((await checkMoveSource(worker, d)).problems).toEqual(["The Claude session of worker-1 could not be read on this machine"]);
  });

  test("refuses coordinators, other CLIs and shared-checkout agents without reading their session or git", async () => {
    const coordinator = agent("app", { agentType: "repo-coordinator", worktree: false });
    const codex = agent("codex-1", { model: "codex:gpt-5.5" });
    const { deps: d, ran } = deps({ agents: [coordinator, codex] });
    expect((await checkMoveSource(coordinator, d)).problems).toEqual([
      "Coordinators cannot move",
      "Agents without their own worktree cannot move",
    ]);
    expect(ran).toEqual([]);
    expect((await checkMoveSource(codex, d)).problems[0]).toBe("Only Claude agents can move; codex-1 runs codex");
  });

  test("a saved model resume would refuse, and no agent type, are problems; the frozen sandbox paths are not", async () => {
    const legacy = agent("worker-1", { model: "sonnet" });
    const { deps: d } = deps({ agents: [legacy], commands: movable("worker-1") });
    expect((await checkMoveSource(legacy, d)).problems).toEqual(["worker-1 would not resume: its saved model sonnet is not <cli>:<model>"]);
    const unpathed = agent("worker-1", { paths: undefined });
    const found = await checkMoveSource(unpathed, deps({ agents: [unpathed], commands: movable("worker-1") }).deps);
    // A move derives the sandbox policy again from the type on the receiving machine.
    expect(found.problems).toEqual([]);
    const untyped = agent("worker-1", { agentType: undefined });
    const untypedFound = await checkMoveSource(untyped, deps({ agents: [untyped], commands: movable("worker-1") }).deps);
    expect(untypedFound.problems).toEqual(["worker-1 has no agent type: a move derives its sandbox policy from its type"]);
    expect(untypedFound.agent?.agentType).toBeNull();
    // A type name the import would not take is refused here, before anything moves; one with a dot is fine.
    const odd = agent("worker-1", { agentType: "../x" });
    expect((await checkMoveSource(odd, deps({ agents: [odd], commands: movable("worker-1") }).deps)).problems)
      .toEqual(["worker-1's agent type ../x is not a type name a move can carry"]);
    const dotted = agent("worker-1", { agentType: "qa.v2" });
    expect((await checkMoveSource(dotted, deps({ agents: [dotted], commands: movable("worker-1") }).deps)).problems).toEqual([]);
  });

  test("a repo that uses Git LFS is a warning: a move carries its files as pointers", async () => {
    const worker = agent("worker-1");
    const lfs = `git -C ${REPO.path} grep -q -I -e filter=lfs refs/heads/agent/worker-1 -- :(glob)**/.gitattributes`;
    const { deps: d } = deps({ agents: [worker], commands: { ...movable("worker-1"), [lfs]: { stdout: "", exitCode: 0 } } });
    expect((await checkMoveSource(worker, d)).warnings).toEqual([
      "app uses Git LFS: a move carries LFS files as pointers, so commit them and push their content first (git lfs push --all <remote> agent/worker-1)",
    ]);
  });

  test("an agent whose metadata could not be read is not described at all", async () => {
    const broken = agent("worker-1");
    broken.metadataError = "meta.json is not valid JSON";
    const { deps: d, ran } = deps({ agents: [broken] });
    expect(await checkMoveSource(broken, d)).toEqual({ problems: ["The metadata of worker-1 could not be read"], warnings: [], agent: null });
    expect(ran).toEqual([]);
  });

  test("stops once its signal aborts", async () => {
    const worker = agent("worker-1");
    const controller = new AbortController();
    const { deps: d } = deps({ agents: [worker], commands: movable("worker-1") });
    d.retirementProblem = async () => { controller.abort(new Error("Move check took longer than 20 s")); return null; };
    await expect(checkMoveSource(worker, d, controller.signal)).rejects.toThrow("Move check took longer than 20 s");
  });
});

describe("checkMoveTarget", () => {
  const facts: MoveAgentFacts = { id: "worker-1", nickname: "builder", agentType: "worker", repo: "APP", base: BASE, history: [], caseSensitive: true };
  const revParse = (commit: string) => `git -C ${REPO.path} rev-parse --verify --quiet --end-of-options ${commit}`;
  const shallow = `git -C ${REPO.path} rev-parse --is-shallow-repository`;
  const partial = `git -C ${REPO.path} config --type=bool --get-regexp ${PROMISOR_KEYS}`;
  const partialExtension = `git -C ${REPO.path} config --get extensions.partialClone`;
  const catFile = `git -C ${REPO.path} cat-file -t ${BASE}`;
  const branch = `git -C ${REPO.path} for-each-ref --format=%(refname) refs/heads/agent`;
  const tmux = "tmux has-session -t =itsybitsy-rid-worker-1:";
  const ready = { [revParse(BASE)]: { stdout: `${BASE}\n`, exitCode: 0 }, [catFile]: { stdout: "commit\n", exitCode: 0 }, [branch]: { exitCode: 0 } };

  test("volumes that differ in telling names apart by case refuse the move, as does an agent's machine that does not say", async () => {
    const problem = (here: "missing" | "present", there: boolean | undefined) =>
      checkMoveTarget({ ...facts, caseSensitive: there }, deps({ commands: ready, paths: { [`${REPO.path}/.GIT`]: here } }).deps)
        .then(found => found.problems);
    // `.GIT` found: a case-insensitive volume here.
    expect(await problem("present", true)).toEqual(["app is on a case-insensitive volume here and a case-sensitive one on the agent's machine: " +
      "a move between them could lose files whose names differ only in case"]);
    expect(await problem("missing", false)).toEqual(["app is on a case-sensitive volume here and a case-insensitive one on the agent's machine: " +
      "a move between them could lose files whose names differ only in case"]);
    expect(await problem("present", false)).toEqual([]);
    expect(await problem("missing", true)).toEqual([]);
    expect(await problem("missing", undefined)).toEqual(["The agent's machine did not say whether its volume tells file names apart by case: update ib there"]);
  });

  test("a free id in the same registered repo with the merge base present is ready, the repo matched ignoring case", async () => {
    const { deps: d, ran } = deps({ commands: ready });
    expect(await checkMoveTarget(facts, d)).toEqual({ problems: [], warnings: [], shared: BASE });
    expect(ran).toEqual([branch, tmux, revParse(BASE), catFile, partial, partialExtension, shallow]);
  });

  test("an unregistered repo is the only problem: nothing else can be checked", async () => {
    const { deps: d, ran } = deps({ repos: [{ path: "/repos/web", name: "web" } as RepoEntry] });
    expect(await checkMoveTarget(facts, d)).toEqual({ problems: ["Repo APP is not registered"], warnings: [], shared: null });
    expect(ran).toEqual([]);
    const twice = deps({ repos: [REPO, { path: "/other/app", name: "app" } as RepoEntry] });
    expect((await checkMoveTarget(facts, twice.deps)).problems).toEqual(["Repo APP is registered more than once"]);
  });

  test("a type name the import would not take is a problem, before the type is loaded", async () => {
    const { deps: d } = deps({});
    let loaded = 0;
    d.typeSandbox = async () => { loaded++; return false; };
    expect((await checkMoveTarget({ ...facts, agentType: "../x" }, d)).problems).toContain("Agent type ../x is not a type name a move can carry");
    expect(loaded).toBe(0);
  });

  test("reports the type, every use of the id, a missing merge base and a taken nickname", async () => {
    const clash = agent("worker-1");
    const nicknamed = agent("helper", { nickname: "worker-1" }, "/repos/web");
    const builder = agent("builder-2", { nickname: "builder" }, "/repos/web");
    const { deps: d } = deps({
      repos: [REPO, { path: "/repos/web", name: "web" } as RepoEntry],
      agents: [clash, nicknamed, builder],
      types: ["manager"],
      commands: { [branch]: { stdout: "refs/heads/agent/other\nrefs/heads/agent/worker-1\n", exitCode: 0 }, [tmux]: { exitCode: 0 } },
      paths: { [`${QUEUE_ROOT}/laptop-a/app/worker-1`]: "present" },
    });
    expect(await checkMoveTarget(facts, d)).toEqual({
      problems: [
        "Agent type worker could not be loaded here, with its inherits chain",
        "An agent worker-1 is already active in app",
        "Agent id worker-1 is the nickname of helper",
        "Branch agent/worker-1 already exists in app",
        "A tmux session for worker-1 is already running",
        "The message queue laptop-a/app/worker-1 is already reserved here",
        `app here has none of the agent's recent history (its merge base ${BASE.slice(0, 10)} and the commits sampled behind it): pull app first`,
      ],
      warnings: ["Nickname builder is used by builder-2; the moved agent would have none"],
      shared: null,
    });
  });

  test("a branch named agent, or one below agent/<id>/, stops creating the agent's branch", async () => {
    for (const [listing, blocking] of [["refs/heads/agent\n", "agent"], ["refs/heads/agent/worker-1/docs\n", "agent/worker-1/docs"]]) {
      const { deps: d } = deps({ commands: { ...ready, [branch]: { stdout: listing, exitCode: 0 } } });
      expect((await checkMoveTarget(facts, d)).problems).toEqual([`Branch ${blocking} in app stops creating agent/worker-1`]);
    }
    const sibling = deps({ commands: { ...ready, [branch]: { stdout: "refs/heads/agent/worker-10\n", exitCode: 0 } } });
    expect((await checkMoveTarget(facts, sibling.deps)).problems).toEqual([]);
  });


  test("a merge base missing here is carried by a move from the newest sampled commit here; none shared is a problem", async () => {
    const older = "a".repeat(40);
    const oldest = "b".repeat(40);
    const has = (commit: string) => `git -C ${REPO.path} cat-file -t ${commit}`;
    const carried = deps({ commands: {
      [branch]: { exitCode: 0 }, [revParse(oldest)]: { stdout: `${oldest}\n`, exitCode: 0 }, [has(oldest)]: { stdout: "commit\n", exitCode: 0 },
    } });
    expect(await checkMoveTarget({ ...facts, history: [older, oldest] }, carried.deps)).toEqual({
      problems: [],
      warnings: [`app here lacks the agent's merge base ${BASE.slice(0, 10)}: a move carries it, with the commits after ${oldest.slice(0, 10)}`],
      shared: oldest,
    });
    // Newest first, and no further once one is found.
    // A partial clone can lack objects the agent's commits reuse: a warning.
    const partialClone = deps({ commands: { ...ready, [partial]: { stdout: "remote.origin.promisor true\n", exitCode: 0 } } });
    expect((await checkMoveTarget(facts, partialClone.deps)).warnings)
      .toContain("app here is a partial clone: a carry can need objects it never fetched (fetch them, then carry)");
    // A shallow clone can lack an older commit a bundle starts from: a warning.
    const shallowClone = deps({ commands: { ...ready, [shallow]: { stdout: "true\n", exitCode: 0 } } });
    expect((await checkMoveTarget(facts, shallowClone.deps)).warnings)
      .toContain("app here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)");
    // An id this repo does not resolve to itself is not looked up further.
    expect(carried.ran.filter(command => command.includes("rev-parse --verify"))).toEqual([revParse(BASE), revParse(older), revParse(oldest)]);
    expect(carried.ran.filter(command => command.includes("cat-file"))).toEqual([has(oldest)]);
    const unrelated = deps({ commands: { [branch]: { exitCode: 0 } } });
    expect((await checkMoveTarget({ ...facts, history: [older, oldest] }, unrelated.deps)).problems)
      .toEqual([`app here has none of the agent's recent history (its merge base ${BASE.slice(0, 10)} and the commits sampled behind it): pull app first`]);
  });

  test("a leftover or unreadable agent directory, or queue, is a problem; another agent that could not be read is not", async () => {
    const dir = `${REPO.path}/.itsybitsy/agents/worker-1`;
    const leftover = deps({ commands: ready, paths: { [dir]: "present" } });
    expect((await checkMoveTarget(facts, leftover.deps)).problems).toEqual(["The agent directory worker-1 already exists in app"]);
    const unreadable = deps({
      commands: ready, unreadableRepos: [REPO.path],
      paths: { [dir]: "unreadable", [`${QUEUE_ROOT}/laptop-a/app/worker-1`]: "unreadable" },
    });
    expect((await checkMoveTarget(facts, unreadable.deps)).problems).toEqual([
      "Could not read the agents directory of app",
      "Could not read the message queue laptop-a/app/worker-1",
    ]);
  });

  test("an agent that could not be read, in any repo here, does not stop the move here", async () => {
    const { deps: d } = deps({ repos: [REPO, { path: "/repos/web", name: "web" } as RepoEntry], commands: ready, unreadableRepos: ["/repos/web", REPO.path] });
    expect((await checkMoveTarget(facts, d)).problems).toEqual([]);
  });

  test("a repo with no id yet skips the tmux probe; an unreadable id or a failed probe is a problem", async () => {
    const fresh = deps({ commands: ready, repoId: null });
    expect(await checkMoveTarget(facts, fresh.deps)).toEqual({ problems: [], warnings: [], shared: BASE });
    expect(fresh.ran).not.toContain(tmux);
    const broken = deps({ commands: ready, repoId: new Error("Cannot read repository id /repos/app/.itsybitsy/repo-id") });
    expect((await checkMoveTarget(facts, broken.deps)).problems).toEqual(["Could not read the repository id of app"]);
    const noTmux = deps({ commands: { ...ready, [tmux]: { stderr: "Executable not found in $PATH: \"tmux\"", exitCode: 127 } } });
    expect((await checkMoveTarget(facts, noTmux.deps)).problems).toEqual(["Could not ask tmux whether worker-1 has a session here"]);
    for (const stderr of ["no server running on /tmp/tmux-501/default\n", "error connecting to /tmp/tmux-501/default (No such file or directory)"]) {
      const noServer = deps({ commands: { ...ready, [tmux]: { stderr, exitCode: 1 } } });
      expect((await checkMoveTarget(facts, noServer.deps)).problems).toEqual([]);
    }
    const denied = deps({ commands: { ...ready, [tmux]: { stderr: "error connecting to /tmp/tmux-501/default (Permission denied)", exitCode: 1 } } });
    expect((await checkMoveTarget(facts, denied.deps)).problems).toEqual(["Could not ask tmux whether worker-1 has a session here"]);
  });

  test("no tmux on this machine is a problem, even for a repo that never had an agent here", async () => {
    for (const repoId of ["rid", null]) {
      const { deps: d, ran } = deps({ commands: ready, repoId, missing: ["tmux"] });
      expect((await checkMoveTarget(facts, d)).problems).toEqual(["tmux was not found on this machine's PATH"]);
      expect(ran).not.toContain(tmux);
    }
  });

  test("an agent whose type gives it the sandbox here needs a machine that can run it", async () => {
    const linux = "Seatbelt requires macOS (this machine is linux)";
    const sandboxed = deps({ commands: ready, sandboxUnavailable: linux, sandboxed: true });
    expect((await checkMoveTarget(facts, sandboxed.deps)).problems).toEqual([`This machine cannot run the sandbox of worker-1: ${linux}`]);
    const unsandboxed = deps({ commands: ready, sandboxUnavailable: linux, sandboxed: false });
    expect((await checkMoveTarget(facts, unsandboxed.deps)).problems).toEqual([]);
  });

  test("no claude on the PATH is a warning; a legacy agent with no type, and no merge base, skips those checks", async () => {
    const { deps: d, ran } = deps({ types: [], commands: { [branch]: { exitCode: 0 } }, claude: false });
    expect(await checkMoveTarget({ ...facts, agentType: null, base: null, nickname: null }, d))
      .toEqual({ problems: [], warnings: ["claude was not found on this machine's PATH"], shared: null });
    expect(ran).not.toContain(revParse(BASE));
  });
});

describe("acceptMoveCheck", () => {
  test("a source request resolves the exact id in its one registered repo, and its refusals name no path", async () => {
    const worker = agent("worker-1", { nickname: "builder" });
    const { deps: d } = deps({ agents: [worker], commands: movable("worker-1") });
    expect((await acceptMoveCheck({ role: "source", repo: "APP", id: "worker-1" }, d))).toMatchObject({ problems: [], agent: { id: "worker-1" } });
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "builder" }, d)).rejects.toThrow(new Error("Agent not found: builder"));
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "nobody" }, d)).rejects.toThrow(new Error("Agent not found: nobody"));
    await expect(acceptMoveCheck({ role: "source", repo: "web", id: "worker-1" }, d)).rejects.toThrow("Repo is not uniquely registered on this machine");
    const unreadable = deps({ agents: [], incomplete: true });
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "worker-1" }, unreadable.deps)).rejects.toThrow(new Error("Could not read every agent of app"));
    // The agent's own directory is there but its record could not be read.
    const damaged = deps({ agents: [], paths: { [`${REPO.path}/.itsybitsy/agents/worker-1`]: "present" } });
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "worker-1" }, damaged.deps)).rejects.toThrow(new Error("The metadata of worker-1 could not be read"));
  });

  test("a target request runs the receiving half", async () => {
    const { deps: d } = deps();
    const reply = await acceptMoveCheck({ role: "target", agent: { id: "w", nickname: null, agentType: null, repo: "web", base: null, history: [], caseSensitive: true } }, d);
    expect(reply).toEqual({ problems: ["Repo web is not registered"], warnings: [], shared: null });
  });
});

describe("this machine's dependencies", () => {
  /** A git repo with one commit under a temp dir, its path canonical as the registry stores it. */
  async function gitRepo() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-check-")));
    const repo = join(dir, "app");
    await mkdir(repo);
    const git = async (cwd: string, ...args: string[]) => {
      const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      expect(await proc.exited).toBe(0);
    };
    await git(repo, "init", "-b", "main");
    await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "base");
    return { dir, repo, git };
  }

  test("the worktree scan runs with this machine's git: a merge left unfinished is found", async () => {
    const { dir, repo, git } = await gitRepo();
    try {
      await git(repo, "checkout", "-q", "-b", "agent/worker-1");
      const local = await localMoveCheckDeps();
      expect(await local.worktreeProblems(repo, "worker-1")).toEqual([]);
      await writeFile(join(repo, ".git", "MERGE_HEAD"), "0".repeat(40) + "\n");
      expect(await local.worktreeProblems(repo, "worker-1")).toEqual(["a merge is unfinished in its worktree"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("an agent that could not be read is named, with why, and does not stop a move here", async () => {
    const { dir, repo } = await gitRepo();
    try {
      // A record that parses but fails the reader's identity check (an old agent's, say).
      await mkdir(join(repo, ".itsybitsy", "agents", "old-agent"), { recursive: true });
      await writeFile(join(repo, ".itsybitsy", "agents", "old-agent", "meta.json"), JSON.stringify({ id: "old-agent" }));
      const real = await localMoveCheckDeps();
      const read = await real.readAgents([{ path: repo, name: "app", registryName: "app" }]);
      expect(read.unreadableRepos).toEqual([repo]);
      expect(read.unreadableAgents).toEqual({ [repo]: ["old-agent: missing or invalid worktree flag"] });
      const d: MoveCheckDeps = { ...real, listRepos: async () => [{ path: repo, name: "app" } as RepoEntry], machineName: async () => "laptop-a" };
      const found = await checkMoveTarget({ id: "worker-1", nickname: null, agentType: null, repo: "app", base: null, history: [],
        caseSensitive: await volumeCaseSensitive(d, repo) ?? true }, d);
      expect(found.problems).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("checking a repo that never hosted an agent assigns it no repository id", async () => {
    const { dir, repo } = await gitRepo();
    try {
      const real = await localMoveCheckDeps();
      const d: MoveCheckDeps = { ...real, listRepos: async () => [{ path: repo, name: "app" } as RepoEntry], machineName: async () => "laptop-a" };
      const found = await checkMoveTarget({ id: "worker-1", nickname: null, agentType: null, repo: "app", base: null, history: [], caseSensitive: await volumeCaseSensitive(d, repo) ?? true }, d);
      expect(found.problems).toEqual([]);
      expect(await Bun.file(join(repo, ".itsybitsy", "repo-id")).exists()).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a retirement's own preconditions are reported as retire would refuse them", async () => {
    const { dir, repo, git } = await gitRepo();
    try {
      // A plain layout: an agent sandbox may not make links under a real `.itsybitsy/agents`.
      const agentDir = join(dir, "worker-1");
      const worktree = join(agentDir, "repo");
      await mkdir(agentDir, { recursive: true });
      await git(repo, "worktree", "add", "-b", "agent/worker-1", worktree);
      const { retirementProblem } = await localMoveCheckDeps();
      // Retirement copies meta.json, which must be there, and the runtime files that are, each a regular file.
      expect(await retirementProblem(agentDir, worktree)).toBe("agent meta.json is not a regular file");
      await Bun.write(join(agentDir, "meta.json"), "{}");
      expect(await retirementProblem(agentDir, worktree)).toBeNull();
      await Bun.write(join(dir, "shared.log"), "");
      await symlink("../shared.log", join(agentDir, "agent.log"));
      expect(await retirementProblem(agentDir, worktree)).toBe("agent.log is not a regular file");
      await rm(join(agentDir, "agent.log"));
      // A settings file shared by a link: retirement copies only regular files.
      await mkdir(join(worktree, ".claude"));
      await Bun.write(join(dir, "shared.json"), "{}");
      await symlink("../../../shared.json", join(worktree, ".claude", "settings.local.json"));
      expect(await retirementProblem(agentDir, worktree)).toBe("worktree settings.local.json is not a regular file");
      await rm(join(worktree, ".claude"), { recursive: true });
      await symlink("../../app/settings.txt", join(worktree, "shared-settings.txt"));
      expect(await retirementProblem(agentDir, worktree)).toBe("untracked symlink escapes worktree: shared-settings.txt");
      await rm(join(worktree, "shared-settings.txt"));
      // A link to an absolute path inside the worktree names this machine's path.
      await Bun.write(join(worktree, "local.txt"), "x");
      await symlink(join(worktree, "local.txt"), join(worktree, "local-link.txt"));
      expect(await retirementProblem(agentDir, worktree)).toBe("untracked symlink has an absolute target: local-link.txt");
      await rm(join(worktree, "local-link.txt"));
      await Bun.write(join(worktree, "build.bin"), "x");
      await chmod(join(worktree, "build.bin"), 0);
      expect(await retirementProblem(agentDir, worktree)).toBe("untracked file cannot be read: build.bin");
      await chmod(join(worktree, "build.bin"), 0o644);
      await mkdir(join(agentDir, ".retirement"));
      expect(await retirementProblem(agentDir, worktree)).toBe("an unfinished retirement left its recovery state; resolve it first");
      const stopped = new AbortController();
      stopped.abort(new Error("Move check took longer than 20 s"));
      await rm(join(agentDir, ".retirement"), { recursive: true });
      await expect(retirementProblem(agentDir, worktree, stopped.signal)).rejects.toThrow("Move check took longer than 20 s");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a damaged meta.json marks its repo unread, and a source lookup of it says so", async () => {
    const { dir, repo } = await gitRepo();
    // An agent directory this new reads as a spawn still writing its meta.json.
    isRecentlyCreatedDirCtx.set(async () => false);
    try {
      const agentDir = join(repo, ".itsybitsy", "agents", "scout");
      await mkdir(agentDir, { recursive: true });
      await Bun.write(join(agentDir, "meta.json"), "{");
      const real = await localMoveCheckDeps();
      const entry = { path: repo, name: "app" } as RepoEntry;
      const d: MoveCheckDeps = { ...real, listRepos: async () => [entry] };
      expect((await d.readAgents([{ path: repo, name: "app", registryName: "app" }])).unreadableRepos).toEqual([repo]);
      await expect(acceptMoveCheck({ role: "source", repo: "app", id: "scout" }, d)).rejects.toThrow(new Error("The metadata of scout could not be read"));
    } finally { isRecentlyCreatedDirCtx.reset(); await rm(dir, { recursive: true, force: true }); }
  });

  test("an agent entry must match exactly, case included", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-entry-")));
    try {
      await mkdir(join(dir, "scout"));
      const { hasEntry } = await localMoveCheckDeps();
      expect(await hasEntry(dir, "scout")).toBe(true);
      expect(await hasEntry(dir, "SCOUT")).toBe(false);
      expect(await hasEntry(join(dir, "missing"), "scout")).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a type's sandbox is derived with its layers, for a type that is not spawnable too; a missing parent refuses", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-types-")));
    setUserHome(dir);
    try {
      const types = join(dir, ".itsybitsy", "agent-types");
      await mkdir(types, { recursive: true });
      await Bun.write(join(types, "solo.md"), "---\nname: solo\nspawnable: false\n---\nSolo.\n");
      await Bun.write(join(types, "open.md"), "---\nname: open\nsandbox: false\n---\nOpen.\n");
      await Bun.write(join(types, "child.md"), "---\nname: child\ninherits: gone\n---\nChild.\n");
      const { typeSandbox } = await localMoveCheckDeps();
      // No layer or type says otherwise: the sandbox is on, as for a spawn.
      expect(await typeSandbox("solo")).toBe(true);
      expect(await typeSandbox("open")).toBe(false);
      // The _all layer's setting reaches a type that leaves it alone.
      await Bun.write(join(types, "_all.md"), "---\nname: _all\nspawnable: false\nsandbox: false\n---\n");
      expect(await typeSandbox("solo")).toBe(false);
      await expect(typeSandbox("child")).rejects.toThrow();
    } finally { resetUserHome(); await rm(dir, { recursive: true, force: true }); }
  });

  test("the transcript probe looks for the session rehire resumes, opened as the archive opens it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-transcript-")));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    try {
      const checkout = join(dir, "worktree");
      const project = join(dir, "claude", "projects", checkout.replace(/[^A-Za-z0-9]/g, "-"));
      const resumed = "11111111-1111-1111-1111-111111111111";
      const cleared = "22222222-2222-2222-2222-222222222222";
      await mkdir(project, { recursive: true });
      // After /clear the hook reports a newer session; only its file is there.
      await Bun.write(join(project, `${cleared}.jsonl`), "{}\n");
      const meta = { model: "claude:opus", session_id: resumed, transcript: { sessionId: cleared, path: join(project, `${cleared}.jsonl`) } } as unknown as AgentMeta;
      expect(await findClaudeTranscript(meta, checkout)).toBeUndefined();
      await Bun.write(join(project, `${resumed}.jsonl`), "{}\n");
      expect(await findClaudeTranscript(meta, checkout)).toBe(join(project, `${resumed}.jsonl`));
      // A project folder that is a link is refused by the archive's pinned open, so the probe throws too.
      await rm(project, { recursive: true });
      await mkdir(join(dir, "elsewhere"));
      await Bun.write(join(dir, "elsewhere", `${resumed}.jsonl`), "{}\n");
      await symlink(join(dir, "elsewhere"), project);
      await expect(findClaudeTranscript(meta, checkout)).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["move-check.ts", "cli-move.ts", "peer-link.ts"])("%s imports first in a fresh process", async file => {
    // The two move modules and peer-link import each other; a fresh import of either must not reach an uninitialized binding.
    const proc = Bun.spawn(["bun", "-e", `await import(${JSON.stringify(join(import.meta.dir, file))})`], { stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(proc.stderr).text();
    expect({ exitCode: await proc.exited, stderr }).toEqual({ exitCode: 0, stderr: "" });
  });
});

describe("wire", () => {
  const facts = { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE, history: [] };
  const source = { role: "source", repo: "APP", id: "worker-1" } as const;
  const target = { role: "target", agent: facts } as const;

  test("whether the agent's volume tells names apart by case travels with its facts, checked", () => {
    expect(parseMoveCheckRequest({ role: "target", agent: { ...facts, caseSensitive: false } }))
      .toEqual({ role: "target", agent: { ...facts, caseSensitive: false } });
  });

  test("requests: each role carries only its own fields, each checked", () => {
    expect(parseMoveCheckRequest({ role: "source", repo: "app", id: "worker-1" })).toEqual({ role: "source", repo: "app", id: "worker-1" });
    expect(parseMoveCheckRequest({ role: "target", agent: facts })).toEqual({ role: "target", agent: facts });
    for (const [raw, error] of [
      [{ role: "source", repo: "app", id: "../x" }, "Invalid agent id"],
      [{ role: "source", repo: "app", id: "x".repeat(256) }, "Invalid agent id"],
      [{ role: "source", repo: "a/b", id: "w" }, "Invalid repo registry name"],
      [{ role: "source", repo: "app", id: "w", agent: facts }, "A source check carries no agent"],
      [{ role: "target", repo: "app", agent: facts }, "A target check carries only the agent"],
      [{ role: "target", agent: { ...facts, base: "HEAD" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, nickname: "a\nb" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, agentType: "../worker" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, nickname: undefined } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, history: ["HEAD"] } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, history: Array(12).fill(BASE) } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, base: null, history: [BASE] } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, caseSensitive: "no" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, history: {} } }, "Invalid agent description"],
      [{ role: "constructor" }, "Unknown move-check role"],
    ] as const) {
      expect(() => parseMoveCheckRequest(raw as Record<string, unknown>)).toThrow(error);
    }
    // An ib from before bundles sends its merge base without a sample: the base alone is checked.
    const { history: _, ...older } = facts;
    expect(parseMoveCheckRequest({ role: "target", agent: older })).toEqual({ role: "target", agent: older });
  });

  test("replies: lines are cleaned and capped, and the agent appears exactly for a source check", () => {
    const encoded = encodeMoveCheckReply({ problems: ["a\u0007\nb", "x".repeat(400), ...Array(40).fill("p")], warnings: [], agent: null });
    expect((encoded.problems as string[]).length).toBe(MAX_MOVE_CHECK_LINES);
    expect((encoded.problems as string[])[0]).toBe("a b");
    expect((encoded.problems as string[])[1]!.length).toBe(MAX_MOVE_CHECK_LINE_CHARS);
    expect(parseMoveCheckReply(encoded, source)).toEqual({ problems: encoded.problems as string[], warnings: [], agent: null });
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: facts }, source)).toEqual({ problems: [], warnings: [], agent: facts });
    // An ib from before bundles names no shared commit: it stays absent, which a carry reads as that ib.
    expect(parseMoveCheckReply({ problems: [], warnings: [] }, target)).toEqual({ problems: [], warnings: [] });
    expect(parseMoveCheckReply({ problems: [], warnings: [], shared: null }, target)).toEqual({ problems: [], warnings: [], shared: null });
    expect(parseMoveCheckReply({ problems: [], warnings: [], shared: BASE }, target)).toEqual({ problems: [], warnings: [], shared: BASE });
    expect(parseMoveCheckReply({ problems: [], warnings: [], shared: "HEAD" }, target)).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: facts }, target)).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [] }, source)).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: { ...facts, id: "a/b" } }, source)).toBeNull();
    expect(parseMoveCheckReply({ problems: Array(33).fill("p"), warnings: [] }, target)).toBeNull();
    expect(parseMoveCheckReply({ problems: [1], warnings: [] }, target)).toBeNull();
  });

  test("a source reply must describe the agent asked about, or say why it cannot", () => {
    // No facts and no problem would skip the receiving half and report success.
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: null }, source)).toBeNull();
    expect(parseMoveCheckReply({ problems: ["\u0007"], warnings: [], agent: null }, source)).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: { ...facts, id: "worker-2" } }, source)).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: { ...facts, repo: "web" } }, source)).toBeNull();
  });
});
