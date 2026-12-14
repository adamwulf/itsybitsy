import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "./home";
import { runtimeDir } from "./runtime-names";
import { worktreeHookPaths, worktreeHookPreamble, waitForWorktreeHooks } from "./worktree-hooks";
import { shellQuote } from "./validation";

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

function launch(failedTmuxSetting = "") {
  const preamble = worktreeHookPreamble(worktreeHookPaths(repo), repo, worktree, null, "attempt");
  const script = `tmux() {
    [[ "$5 $6" == "$FAILED_TMUX_SETTING" ]] || return 0
    printf 'tmux failed to set %s\\n' "$FAILED_TMUX_SETTING" >&2
    return 1
}
log() { echo "$1" >> "$AGENT_LOG"; }
${preamble}echo cli >> "$AGENT_LOG"`;
  return Bun.spawn(["/bin/bash", "-c", script], {
    cwd: root,
    env: { ...process.env, AGENT_LOG: join(root, "agent.log"), FAILED_TMUX_SETTING: failedTmuxSetting, LC_ALL: "C" },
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
  const diagnostics = `setup failed\n  detail: ${"x".repeat(70_000)}\nlast line`;
  const path = await writeHook(home, `printf '%s\\n' ${shellQuote(diagnostics)} >&2\nexit 23`);
  await writeHook(repo, "echo should-not-run");
  expect(await launch()).toBe(23);
  expect(await Bun.file(join(root, "agent.log")).text()).toBe(
    `Running worktree hook: ${path}\n${diagnostics}\nWorktree hook failed (exit=23): ${path} [attempt 0 23]\n`,
  );
  const gone = { run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) };
  await appendFile(join(root, "agent.log"), "delayed sandbox diagnostic\n".repeat(4000));
  expect(await waitForWorktreeHooks([path], "%9", gone, root, "attempt", 0)).toContain("Worktree hook failed (exit=23)");
  expect(await waitForWorktreeHooks([path], "%9", gone, root, "another-attempt", 0)).toContain("interrupted");
});

test("a failed worktree setup command writes its stderr to agent.log", async () => {
  await rm(worktree, { recursive: true });
  await writeHook(home, "touch setup-ran");
  expect(await launch()).toBe(1);
  expect(await Bun.file(join(root, "agent.log")).text()).toContain(`cd: ${worktree}: No such file or directory`);
  expect(await Bun.file(join(root, "setup-ran")).exists()).toBe(false);
});

test.each(["remain-on-exit on", "@ib-worktree-setup ready"])("logs a failure to set tmux %s", async (setting) => {
  await writeHook(home, "true");
  expect(await launch(setting)).toBe(1);
  expect(await Bun.file(join(root, "agent.log")).text()).toEndWith(`tmux failed to set ${setting}\n`);
});

test("a worktree path redirected to the main checkout cannot run setup", async () => {
  await rm(worktree, { recursive: true });
  await symlink(repo, worktree);
  await writeHook(home, "touch setup-ran");
  expect(await launch()).toBe(1);
  expect(await Bun.file(join(root, "agent.log")).text()).toContain(
    `Worktree setup resolved to an unexpected directory: ${repo} (expected ${worktree})`,
  );
  expect(await Bun.file(join(repo, "setup-ran")).exists()).toBe(false);
});

function privateTmux() {
  const socket = join(root, "s");
  return {
    async run(cmd: string[]) {
      const proc = Bun.spawnSync(["tmux", "-S", socket, "-f", "/dev/null", ...cmd.slice(1)]);
      return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    },
  };
}

test.skipIf(!Bun.which("tmux"))("the caller observes setup success and failure on an isolated tmux server", async () => {
  const runner = privateTmux();
  try {
    for (const status of [0, 23]) {
      const hook = await writeHook(home, `exit ${status}`);
      const setup = worktreeHookPreamble([hook], repo, worktree, null, "attempt");
      const script = join(root, "start.sh");
      await Bun.write(script, `AGENT_LOG=${shellQuote(join(root, "agent.log"))}\nlog() { echo "$1" >> "$AGENT_LOG"; }\n${setup}\n`);
      const result = await runner.run(["tmux", "new-session", "-d", "-P", "-F", "#{pane_id}",
        "-s", `fixture-${status}`, "-c", worktree, "/bin/bash", script]);
      expect(result.exitCode, result.stderr).toBe(0);
      const error = await waitForWorktreeHooks([hook], result.stdout.trim(), runner, root, "attempt", 0);
      if (status === 0) expect(error).toBeNull();
      else expect(error).toContain(`Worktree hook failed (exit=23): ${hook}`);
    }
  } finally {
    await runner.run(["tmux", "kill-server"]);
  }
});

test.skipIf(!Bun.which("tmux"))("closing the setup pane stops an active hook", async () => {
  const runner = privateTmux();
  try {
    const hook = await writeHook(home, "touch started\nsleep 0.5\ntouch finished");
    const setup = worktreeHookPreamble([hook], repo, worktree, null, "attempt");
    const script = join(root, "start.sh");
    // The sandbox collector ignores HUP before setup starts.
    await Bun.write(script, `trap '' HUP\nAGENT_LOG=${shellQuote(join(root, "agent.log"))}\nlog() { :; }\n${setup}\n`);
    const result = await runner.run(["tmux", "new-session", "-d", "-P", "-F", "#{pane_id}",
      "-s", "cancel", "-c", worktree, "/bin/bash", script]);
    expect(result.exitCode, result.stderr).toBe(0);
    const started = join(worktree, "started");
    for (let i = 0; i < 100 && !existsSync(started); i++) await Bun.sleep(10);
    expect(existsSync(started)).toBe(true);
    await runner.run(["tmux", "kill-pane", "-t", result.stdout.trim()]);
    await Bun.sleep(600); // past the hook's own sleep
    expect(await Bun.file(join(worktree, "finished")).exists()).toBe(false);
  } finally {
    await runner.run(["tmux", "kill-server"]);
  }
});
