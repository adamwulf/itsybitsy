import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { worktreeHookPaths, worktreeHookPreamble } from "./worktree-hooks";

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

function launch() {
  const preamble = worktreeHookPreamble(worktreeHookPaths(repo), worktree, "");
  const script = 'log() { echo "$1" >> "$AGENT_LOG"; }\n' + preamble + 'echo cli >> "$AGENT_LOG"';
  return Bun.spawn(["/bin/bash", "-c", script], {
    cwd: root, env: { ...process.env, AGENT_LOG: join(root, "agent.log") },
  }).exited;
}

test("optional user and main-checkout hooks run independently in the worktree before the CLI", async () => {
  expect(worktreeHookPaths(repo)).toEqual([]);
  await writeHook(worktree, "exit 93");
  const userHook = await writeHook(home, 'echo "user $PWD"; cd /; export HOOK_LOCAL=1');
  expect(worktreeHookPaths(repo)).toEqual([userHook]);
  const repoHook = await writeHook(repo, 'echo "repo $PWD"; test -z "$HOOK_LOCAL"');
  expect(worktreeHookPaths(repo)).toEqual([userHook, repoHook]);
  expect(await launch()).toBe(0);
  const log = await Bun.file(join(root, "agent.log")).text();
  expect(log.split("\n")).toEqual([
    `Running worktree hook: ${userHook}`, `user ${worktree}`,
    `Running worktree hook: ${repoHook}`, `repo ${worktree}`, "cli", "",
  ]);
});

test("hook failure preserves diagnostics and exit status and stops the launch", async () => {
  const path = await writeHook(home, "echo setup-failed >&2; exit 23");
  await writeHook(repo, "echo should-not-run");
  expect(await launch()).toBe(23);
  expect(await Bun.file(join(root, "agent.log")).text()).toBe(
    `Running worktree hook: ${path}\nsetup-failed\nWorktree hook failed (exit=23): ${path}\n`,
  );
});
