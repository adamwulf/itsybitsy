import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { worktreeHookPaths, runWorktreeHooks } from "./worktree-hooks";
import { SpawnContext } from "./types";

let root: string, home: string, repo: string, worktree: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ib-worktree-hook-")));
  home = join(root, "user home");
  repo = join(root, "owner's project");
  worktree = join(repo, "agent's worktree");
  await mkdir(worktree, { recursive: true });
  setUserHome(home);
});

afterEach(async () => {
  resetUserHome();
  await rm(root, { recursive: true, force: true });
});

async function writeHook(base: string, body: string) {
  const dir = join(runtimeDir(base), "hooks");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "worktree.sh");
  await Bun.write(path, body);
  return path;
}

test("optional user and main-checkout hooks run independently in the worktree before the CLI", async () => {
  expect(worktreeHookPaths(repo)).toEqual([]);
  await writeHook(worktree, "exit 93");
  const userHook = await writeHook(home, 'echo "user $PWD"; cd /; export HOOK_LOCAL=1');
  expect(worktreeHookPaths(repo)).toEqual([userHook]);
  const repoHook = await writeHook(repo, 'echo "repo $PWD"; test -z "$HOOK_LOCAL"');
  expect(worktreeHookPaths(repo)).toEqual([userHook, repoHook]);
  await runWorktreeHooks(worktreeHookPaths(repo), worktree, root, null, new SpawnContext());
  const log = await Bun.file(join(root, "agent.log")).text();
  expect(log).toContain(`user ${worktree}\n`);
  expect(log).toContain(`repo ${worktree}\n`);
  expect(log.indexOf(`user ${worktree}`)).toBeLessThan(log.indexOf(`repo ${worktree}`));
});

test("hook failure preserves diagnostics and exit status and stops the launch", async () => {
  const path = await writeHook(home, "echo setup-failed >&2; exit 23");
  await writeHook(repo, "echo should-not-run");
  await expect(runWorktreeHooks(worktreeHookPaths(repo), worktree, root, null, new SpawnContext()))
    .rejects.toThrow(`Worktree hook failed (exit=23): ${path}`);
  const log = await Bun.file(join(root, "agent.log")).text();
  expect(log).toContain("setup-failed");
  expect(log).not.toContain("should-not-run");
});
