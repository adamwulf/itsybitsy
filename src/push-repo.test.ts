import { test, expect, describe, afterEach } from "bun:test";
import { readdirSync } from "fs";
import { mkdir, mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pushRepo, setPushSpawnRunner, resetPushSpawnRunner } from "./ib-commands";
import * as runtimeNames from "./runtime-names";
import { makeSpawnResult } from "./test-utils";
import type { SpawnResult } from "./types";

// `ib push` and the push after `ib merge` (merge.pushAfterMerge, SPEC.md §3.4)
// share one push loop. These pin `ib push`'s own result through it. Every git
// call goes to a stubbed runner, so nothing is pushed anywhere.
describe("pushRepo", () => {
  const calls: string[][] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];

  /** A repo with `main` and the given remotes; `git push` fails for each remote in `rejects`. */
  function stubRepo(remotes: string[], rejects: string[] = [], failure = "fatal: could not read from remote repository") {
    calls.length = 0;
    envs.length = 0;
    setPushSpawnRunner((cmd: string[], opts): SpawnResult => {
      calls.push(cmd);
      envs.push(opts?.env);
      if (cmd.includes("show-ref")) return makeSpawnResult(cmd.at(-1) === "refs/heads/main" ? 0 : 1);
      if (cmd.includes("remote") && cmd.includes("-v")) {
        return makeSpawnResult(0, remotes.map((r) => `${r}\t/remotes/${r}.git (fetch)\n${r}\t/remotes/${r}.git (push)`).join("\n"));
      }
      if (cmd.includes("push")) {
        const remote = cmd[cmd.indexOf("push") + 1]!;
        return rejects.includes(remote)
          ? makeSpawnResult(1, "", failure)
          : makeSpawnResult(0, "", `To /remotes/${remote}.git`);
      }
      return makeSpawnResult(1, "", `unexpected: ${cmd.join(" ")}`);
    });
  }

  afterEach(() => {
    resetPushSpawnRunner();
  });

  test("pushes main to every remote with one status line each", async () => {
    stubRepo(["origin", "upstream"]);

    const result = await pushRepo("/repo");

    // Exactly the command result: nothing from the shared loop leaks into it.
    expect(result).toEqual({
      ok: true, exitCode: 0, stderr: "",
      stdout: "✓ origin: pushed main\n  To /remotes/origin.git\n✓ upstream: pushed main\n  To /remotes/upstream.git",
    });
    expect(calls.filter((c) => c.includes("push"))).toEqual([
      ["git", "-C", "/repo", "push", "origin", "main"],
      ["git", "-C", "/repo", "push", "upstream", "main"],
    ]);
    // Run from a terminal, `ib push` may still prompt for credentials: only
    // the merge's push sets GIT_TERMINAL_PROMPT=0.
    expect(envs.every((env) => env === undefined)).toBe(true);
  });

  test("still tries every remote when one fails, and exits non-zero", async () => {
    stubRepo(["origin", "upstream"], ["origin"]);

    const result = await pushRepo("/repo");

    expect(result).toEqual({
      ok: false, exitCode: 1, stderr: "",
      stdout: "✗ origin: fatal: could not read from remote repository\n✓ upstream: pushed main\n  To /remotes/upstream.git",
    });
  });

  test("a repo without remotes is an error", async () => {
    stubRepo([]);

    const result = await pushRepo("/repo");

    expect(result).toEqual({ ok: false, exitCode: 1, stdout: "", stderr: "No remotes configured in /repo" });
  });

  test("reports a stale ref without retrying a manual push", async () => {
    const failure = `remote: error: cannot lock ref 'refs/heads/main': is at ${"a".repeat(40)} but expected ${"b".repeat(40)}`;
    stubRepo(["origin"], ["origin"], failure);

    const result = await pushRepo("/repo");

    expect(result.ok).toBe(false);
    expect(result.stdout).toBe(`✗ origin: ${failure}`);
    expect(calls.filter(cmd => cmd[3] === "push")).toHaveLength(1);
  });

  // SPEC.md §3.7: ib watch shows ↑ on the repo while `ib push` runs.
  test("holds a push marker in the repo while each git push runs, and removes it after", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ib-push-sync-"));
    try {
      await mkdir(runtimeNames.runtimeDir(repo));
      const syncDir = runtimeNames.repoSyncDir(repo);
      const atPush: string[][] = [];
      setPushSpawnRunner((cmd: string[]): SpawnResult => {
        if (cmd.includes("show-ref")) return makeSpawnResult(0);
        if (cmd.includes("remote")) return makeSpawnResult(0, "origin\t/remotes/origin.git (fetch)\norigin\t/remotes/origin.git (push)");
        if (cmd[3] === "push") atPush.push(readdirSync(syncDir));
        return makeSpawnResult(0);
      });

      expect((await pushRepo(repo)).ok).toBe(true);

      expect(atPush).toHaveLength(1);
      expect(atPush[0]).toHaveLength(1);
      expect(atPush[0]![0]).toMatch(new RegExp(`^push-${process.pid}-`));
      expect(readdirSync(syncDir)).toEqual([]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
