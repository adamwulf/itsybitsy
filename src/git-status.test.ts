import { test, expect, describe, afterEach } from "bun:test";
import { checkWorktreeCleanliness, getBranchHead, getCommitsSinceParent, gitStatusSpawnCtx, probeWorktreeGitStatus, type GitStatusRunner } from "./git-status";
import { makeAgent } from "./test-utils";
import type { SpawnFn, SpawnResult } from "./types";

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      if (text.length > 0) c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
}

function fakeSpawn(
  handler: (cmd: string[]) => { stdout?: string; stderr?: string; exitCode?: number },
): { fn: SpawnFn; calls: string[][] } {
  const calls: string[][] = [];
  const fn: SpawnFn = (cmd): SpawnResult => {
    calls.push(cmd);
    const r = handler(cmd);
    return {
      stdout: streamOf(r.stdout ?? ""),
      stderr: streamOf(r.stderr ?? ""),
      exited: Promise.resolve(r.exitCode ?? 0),
      kill: () => {},
    };
  };
  return { fn, calls };
}

describe("checkWorktreeCleanliness", () => {
  afterEach(() => {
    gitStatusSpawnCtx.reset();
  });

  test("runs a lock-free porcelain status against the given path", async () => {
    const { fn, calls } = fakeSpawn(() => ({ stdout: "" }));
    gitStatusSpawnCtx.set(fn);
    await checkWorktreeCleanliness("/repo/.itsybitsy/agents/agent-1/repo");
    expect(calls).toEqual([[
      "git", "-C", "/repo/.itsybitsy/agents/agent-1/repo",
      "--no-optional-locks", "status", "--porcelain",
    ]]);
  });

  test("reports clean when porcelain output is empty", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: "" })).fn);
    expect(await checkWorktreeCleanliness("/wt")).toBe("clean");
  });

  test("reports dirty for a modified tracked file", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: " M src/index.ts\n" })).fn);
    expect(await checkWorktreeCleanliness("/wt")).toBe("dirty");
  });

  test("reports dirty for a staged file", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: "A  src/new.ts\n" })).fn);
    expect(await checkWorktreeCleanliness("/wt")).toBe("dirty");
  });

  test("reports dirty for an untracked file (same rule as the spawn gate)", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: "?? scratch.txt\n" })).fn);
    expect(await checkWorktreeCleanliness("/wt")).toBe("dirty");
  });

  test("returns null (unknown) when git exits non-zero", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({
      stderr: "fatal: not a git repository",
      exitCode: 128,
    })).fn);
    expect(await checkWorktreeCleanliness("/not-a-repo")).toBeNull();
  });

  test("returns null (unknown) when the spawn itself throws", async () => {
    gitStatusSpawnCtx.set((() => {
      throw new Error("ENOENT: no such file or directory");
    }) as SpawnFn);
    expect(await checkWorktreeCleanliness("/gone")).toBeNull();
  });

  test("returns null when the porcelain stream rejects mid-read", async () => {
    gitStatusSpawnCtx.set(((): SpawnResult => ({
      stdout: new ReadableStream({ start(c) { c.error(new Error("pipe broke")); } }),
      stderr: streamOf(""),
      exited: Promise.resolve(0),
      kill: () => {},
    })) as SpawnFn);
    expect(await checkWorktreeCleanliness("/wt")).toBeNull();
  });
});

describe("getCommitsSinceParent", () => {
  afterEach(() => {
    gitStatusSpawnCtx.reset();
  });

  test("counts the commits HEAD has that the parent branch does not", async () => {
    const { fn, calls } = fakeSpawn(() => ({ stdout: "3\n" }));
    gitStatusSpawnCtx.set(fn);
    expect(await getCommitsSinceParent("/wt", "agent/agent-mgr")).toBe(3);
    expect(calls).toEqual([[
      "git", "-C", "/wt", "rev-list", "--count", "agent/agent-mgr..HEAD",
    ]]);
  });

  test("reports 0 when the agent has no commits of its own", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: "0\n" })).fn);
    expect(await getCommitsSinceParent("/wt", "main")).toBe(0);
  });

  test("returns null for empty output — the shape of the bun test safety stub", async () => {
    // Every dashboard test reaches this probe through the preload stub (exit 0,
    // stdout ""); it must read as unknown, never as "0 commits".
    gitStatusSpawnCtx.set(fakeSpawn(() => ({ stdout: "" })).fn);
    expect(await getCommitsSinceParent("/wt", "main")).toBeNull();
  });

  test("returns null when git exits non-zero (parent branch is gone)", async () => {
    gitStatusSpawnCtx.set(fakeSpawn(() => ({
      stderr: "fatal: ambiguous argument 'agent/agent-gone..HEAD'",
      exitCode: 128,
    })).fn);
    expect(await getCommitsSinceParent("/wt", "agent/agent-gone")).toBeNull();
  });

  test("returns null when the spawn itself throws", async () => {
    gitStatusSpawnCtx.set((() => {
      throw new Error("ENOENT: no such file or directory");
    }) as SpawnFn);
    expect(await getCommitsSinceParent("/gone", "main")).toBeNull();
  });
});

describe("probeWorktreeGitStatus", () => {
  afterEach(() => {
    gitStatusSpawnCtx.reset();
  });

  test("runs the three probe commands through gitStatusSpawnCtx and returns the Git Status line", async () => {
    const { fn, calls } = fakeSpawn(cmd => ({ stdout: cmd[3] === "rev-parse" ? "abc1234\n" : cmd[3] === "rev-list" ? "2\n" : "?? new.txt\n" }));
    gitStatusSpawnCtx.set(fn);
    const agent = makeAgent({ id: "worker" });
    agent.meta.manager = "mgr";
    expect(await probeWorktreeGitStatus("/wt", agent)).toEqual({ cleanliness: "dirty", head: "abc1234", commits: 2 });
    expect(calls).toEqual([
      ["git", "-C", "/wt", "--no-optional-locks", "status", "--porcelain"],
      ["git", "-C", "/wt", "rev-parse", "--short", "HEAD"],
      ["git", "-C", "/wt", "rev-list", "--count", "agent/mgr..HEAD"],
    ]);
  });

  test("a given runner replaces the context, and a failing command leaves only its own field null", async () => {
    const { fn, calls } = fakeSpawn(() => ({ stdout: "" }));
    gitStatusSpawnCtx.set(fn);
    const run: GitStatusRunner = async cmd => {
      if (cmd[3] === "rev-list") throw new Error("stopped");
      return cmd[3] === "rev-parse" ? { stdout: "def5678", stderr: "", exitCode: 0 } : { stdout: "", stderr: "", exitCode: 0 };
    };
    expect(await probeWorktreeGitStatus("/wt", makeAgent({ id: "worker" }), run)).toEqual({ cleanliness: "clean", head: "def5678", commits: null });
    expect(calls).toEqual([]);
  });
});

describe("getBranchHead", () => {
  const hash = "0123456789abcdef0123456789abcdef01234567";

  test("returns the full hash of the local branch", async () => {
    const commands: string[][] = [];
    const head = await getBranchHead("/repo", "muse", async cmd => {
      commands.push(cmd);
      return { stdout: `${hash}\n`, stderr: "", exitCode: 0 };
    });
    expect(head).toBe(hash);
    expect(commands).toEqual([["git", "-C", "/repo", "rev-parse", "--verify", "--quiet", "refs/heads/muse^{commit}"]]);
  });

  test("is null when there is no such branch or git cannot run", async () => {
    expect(await getBranchHead("/repo", "main", async () => ({ stdout: "", stderr: "", exitCode: 1 }))).toBeNull();
    expect(await getBranchHead("/repo", "main", async () => { throw new Error("no git"); })).toBeNull();
  });
});
