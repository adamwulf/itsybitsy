import { describe, expect, test } from "bun:test";
import type { Agent, AgentMeta, RepoReadInput } from "../agents";
import type { RepoEntry } from "../registry";
import { makeAgent } from "../test-utils";
import {
  acceptMoveCheck, checkMoveSource, checkMoveTarget, encodeMoveCheckReply, MAX_MOVE_CHECK_LINE_CHARS, MAX_MOVE_CHECK_LINES,
  parseMoveCheckReply, parseMoveCheckRequest, type MoveAgentFacts, type MoveCheckDeps,
} from "./move-check";

const BASE = "0123456789abcdef0123456789abcdef01234567";
const REPO: RepoEntry = { path: "/repos/app", name: "app" } as RepoEntry;

function agent(id: string, meta: Partial<AgentMeta> = {}, repoPath = REPO.path): Agent {
  const made = makeAgent({ id, repoPath, repoName: "app", repoRegistryName: "app", storageDir: `${repoPath}/.itsybitsy/agents/${id}` });
  Object.assign(made.meta, { agentType: "worker", ...meta });
  return made;
}

/** Deps whose commands answer from `commands` (by the joined argv), and record what ran. */
function deps(options: {
  repos?: RepoEntry[];
  agents?: Agent[];
  types?: string[];
  commands?: Record<string, { stdout?: string; exitCode?: number }>;
  transcript?: boolean;
  existing?: string[];
} = {}) {
  const ran: string[] = [];
  const reads: RepoReadInput[][] = [];
  const d: MoveCheckDeps = {
    listRepos: async () => options.repos ?? [REPO],
    readAgents: async repos => {
      reads.push(repos);
      return (options.agents ?? []).filter(a => repos.some(r => r.path === a.repoPath));
    },
    resolveAgent: async (id, repo) => {
      const found = (options.agents ?? []).find(a => a.repoPath === repo.path && (a.id === id || a.meta.nickname === id));
      return found ? { agent: found } : { agent: null, error: `Agent not found: ${id}` };
    },
    listSpawnableTypes: () => options.types ?? ["worker", "manager"],
    run: async cmd => {
      const key = cmd.join(" ");
      ran.push(key);
      const answer = options.commands?.[key];
      return { stdout: answer?.stdout ?? "", stderr: "", exitCode: answer?.exitCode ?? 1 };
    },
    findTranscript: async () => options.transcript === false ? undefined : "/home/u/.claude/projects/x/session.jsonl",
    repoId: async () => "rid",
    exists: async path => (options.existing ?? []).includes(path),
  };
  return { deps: d, ran, reads };
}

const mergeBase = (id: string) => `git -C ${REPO.path}/.itsybitsy/agents/${id}/repo merge-base HEAD main`;

describe("checkMoveSource", () => {
  test("a Claude worktree agent with its session and a merge base can move, and its facts are reported", async () => {
    const worker = agent("worker-1", { nickname: "builder" });
    const { deps: d } = deps({ agents: [worker], commands: { [mergeBase("worker-1")]: { stdout: `${BASE}\n`, exitCode: 0 } } });
    expect(await checkMoveSource(worker, d)).toEqual({
      problems: [], warnings: [],
      agent: { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE },
    });
  });

  test("falls back to master when the repo has no main", async () => {
    const worker = agent("worker-1");
    const master = mergeBase("worker-1").replace(/ main$/, " master");
    const { deps: d, ran } = deps({ agents: [worker], commands: { [master]: { stdout: BASE, exitCode: 0 } } });
    expect((await checkMoveSource(worker, d)).agent?.base).toBe(BASE);
    expect(ran).toEqual([mergeBase("worker-1"), master]);
  });

  test("reports every problem it finds, and still describes the agent", async () => {
    const worker = agent("worker-1", { manager: "boss" });
    const children = [agent("child-b", { manager: "worker-1" }), agent("child-a", { manager: "worker-1" }), agent("other", { manager: "boss" })];
    const { deps: d } = deps({ agents: [worker, ...children], transcript: false });
    const found = await checkMoveSource(worker, d);
    expect(found.problems).toEqual([
      "The Claude session of worker-1 was not found on this machine",
      "worker-1 manages child-a, child-b: merge, retire or reassign them first",
      "Could not find the agent's merge base with main",
    ]);
    expect(found.warnings).toEqual(["worker-1 would no longer be managed by boss"]);
    expect(found.agent).toEqual({ id: "worker-1", nickname: null, agentType: "worker", repo: "app", base: null });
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

  test("an agent whose metadata could not be read is not described at all", async () => {
    const broken = agent("worker-1");
    broken.metadataError = "meta.json is not valid JSON";
    const { deps: d, ran } = deps({ agents: [broken] });
    expect(await checkMoveSource(broken, d)).toEqual({ problems: ["The metadata of worker-1 could not be read"], warnings: [], agent: null });
    expect(ran).toEqual([]);
  });
});

describe("checkMoveTarget", () => {
  const facts: MoveAgentFacts = { id: "worker-1", nickname: "builder", agentType: "worker", repo: "APP", base: BASE };
  const catFile = `git -C ${REPO.path} cat-file -e ${BASE}^{commit}`;
  const branch = `git -C ${REPO.path} branch --list agent/worker-1`;
  const tmux = "tmux has-session -t =itsybitsy-rid-worker-1:";

  test("a free id in the same registered repo with the merge base present is ready, the repo matched ignoring case", async () => {
    const { deps: d, ran } = deps({ commands: { [catFile]: { exitCode: 0 }, [branch]: { exitCode: 0 } } });
    expect(await checkMoveTarget(facts, d)).toEqual({ problems: [], warnings: [] });
    expect(ran).toEqual([branch, tmux, catFile]);
  });

  test("an unregistered repo is the only problem: nothing else can be checked", async () => {
    const { deps: d, ran } = deps({ repos: [{ path: "/repos/web", name: "web" } as RepoEntry] });
    expect(await checkMoveTarget(facts, d)).toEqual({ problems: ["Repo APP is not registered"], warnings: [] });
    expect(ran).toEqual([]);
    const twice = deps({ repos: [REPO, { path: "/other/app", name: "app" } as RepoEntry] });
    expect((await checkMoveTarget(facts, twice.deps)).problems).toEqual(["Repo APP is registered more than once"]);
  });

  test("reports the type, every use of the id, a missing merge base and a taken nickname", async () => {
    const clash = agent("worker-1");
    const nicknamed = agent("helper", { nickname: "worker-1" }, "/repos/web");
    const builder = agent("builder-2", { nickname: "builder" }, "/repos/web");
    const { deps: d } = deps({
      repos: [REPO, { path: "/repos/web", name: "web" } as RepoEntry],
      agents: [clash, nicknamed, builder],
      types: ["manager"],
      commands: { [branch]: { stdout: "  agent/worker-1\n", exitCode: 0 }, [tmux]: { exitCode: 0 } },
    });
    expect(await checkMoveTarget(facts, d)).toEqual({
      problems: [
        "Agent type worker is unknown or not spawnable",
        "An agent worker-1 is already active in app",
        "Agent id worker-1 is the nickname of helper",
        "Branch agent/worker-1 already exists in app",
        "A tmux session for worker-1 is already running",
        `Commit ${BASE.slice(0, 10)} (the agent's merge base) is not in app: pull app first`,
      ],
      warnings: ["Nickname builder is used by builder-2; the moved agent would have none"],
    });
  });

  test("a leftover agent directory is a problem when no agent is active there", async () => {
    const { deps: d } = deps({
      existing: [`${REPO.path}/.itsybitsy/agents/worker-1`],
      commands: { [catFile]: { exitCode: 0 }, [branch]: { exitCode: 0 } },
    });
    expect((await checkMoveTarget(facts, d)).problems).toEqual(["The agent directory worker-1 already exists in app"]);
  });

  test("a legacy agent with no type, and no merge base, skips those checks", async () => {
    const { deps: d, ran } = deps({ types: [], commands: { [branch]: { exitCode: 0 } } });
    expect(await checkMoveTarget({ ...facts, agentType: null, base: null, nickname: null }, d)).toEqual({ problems: [], warnings: [] });
    expect(ran).not.toContain(catFile);
  });
});

describe("acceptMoveCheck", () => {
  test("a source request resolves the exact id in its one registered repo", async () => {
    const worker = agent("worker-1", { nickname: "builder" });
    const { deps: d } = deps({ agents: [worker], commands: { [mergeBase("worker-1")]: { stdout: BASE, exitCode: 0 } } });
    expect((await acceptMoveCheck({ role: "source", repo: "APP", id: "worker-1" }, d))).toMatchObject({ problems: [], agent: { id: "worker-1" } });
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "builder" }, d)).rejects.toThrow("Agent not found: builder");
    await expect(acceptMoveCheck({ role: "source", repo: "app", id: "nobody" }, d)).rejects.toThrow("Agent not found: nobody");
    await expect(acceptMoveCheck({ role: "source", repo: "web", id: "worker-1" }, d)).rejects.toThrow("Repo is not uniquely registered on this machine");
  });

  test("a target request runs the receiving half", async () => {
    const { deps: d } = deps();
    const reply = await acceptMoveCheck({ role: "target", agent: { id: "w", nickname: null, agentType: null, repo: "web", base: null } }, d);
    expect(reply).toEqual({ problems: ["Repo web is not registered"], warnings: [] });
  });
});

describe("wire", () => {
  const facts = { id: "worker-1", nickname: "builder", agentType: "worker", repo: "app", base: BASE };

  test("requests: each role carries only its own fields, each checked", () => {
    expect(parseMoveCheckRequest({ role: "source", repo: "app", id: "worker-1" })).toEqual({ role: "source", repo: "app", id: "worker-1" });
    expect(parseMoveCheckRequest({ role: "target", agent: facts })).toEqual({ role: "target", agent: facts });
    for (const [raw, error] of [
      [{ role: "source", repo: "app", id: "../x" }, "Invalid agent id"],
      [{ role: "source", repo: "app", id: "x".repeat(129) }, "Invalid agent id"],
      [{ role: "source", repo: "a/b", id: "w" }, "Invalid repo registry name"],
      [{ role: "source", repo: "app", id: "w", agent: facts }, "A source check carries no agent"],
      [{ role: "target", repo: "app", agent: facts }, "A target check carries only the agent"],
      [{ role: "target", agent: { ...facts, base: "HEAD" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, nickname: "a\nb" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, agentType: "../worker" } }, "Invalid agent description"],
      [{ role: "target", agent: { ...facts, nickname: undefined } }, "Invalid agent description"],
      [{ role: "constructor" }, "Unknown move-check role"],
    ] as const) {
      expect(() => parseMoveCheckRequest(raw as Record<string, unknown>)).toThrow(error);
    }
  });

  test("replies: lines are cleaned and capped, and the agent appears exactly for a source check", () => {
    const encoded = encodeMoveCheckReply({ problems: ["a\u0007\nb", "x".repeat(400), ...Array(40).fill("p")], warnings: [], agent: null });
    expect((encoded.problems as string[]).length).toBe(MAX_MOVE_CHECK_LINES);
    expect((encoded.problems as string[])[0]).toBe("a b");
    expect((encoded.problems as string[])[1]!.length).toBe(MAX_MOVE_CHECK_LINE_CHARS);
    expect(parseMoveCheckReply(encoded, "source")).toEqual({ problems: encoded.problems as string[], warnings: [], agent: null });
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: facts }, "source")).toEqual({ problems: [], warnings: [], agent: facts });
    expect(parseMoveCheckReply({ problems: [], warnings: [] }, "target")).toEqual({ problems: [], warnings: [] });
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: facts }, "target")).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [] }, "source")).toBeNull();
    expect(parseMoveCheckReply({ problems: [], warnings: [], agent: { ...facts, id: "a/b" } }, "source")).toBeNull();
    expect(parseMoveCheckReply({ problems: Array(33).fill("p"), warnings: [] }, "target")).toBeNull();
    expect(parseMoveCheckReply({ problems: [1], warnings: [] }, "target")).toBeNull();
  });
});
