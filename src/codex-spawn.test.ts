/**
 * Unit tests for src/codex-spawn.ts — the pure helpers behind the codex
 * branch of newAgent() (SPEC-CODEX-MODEL.md §6 Phase 4).
 *
 * The Phase 4 acceptance gate spans these as unit-level invariants on the
 * SHELL STRING and the shared role text (`buildAgentRoleBody`, which the
 * codex SessionStart hook returns). End-to-end spawn coverage is the manual
 * gate documented in the SPEC; we explicitly DO NOT spawn a real codex / tmux
 * session from this file.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { chmod, mkdtemp, rm, mkdir, realpath } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildCodexStartContent,
  buildCodexResumeContent,
  appendCodexGitignoreEntry,
  resolveIbBinaryPath,
} from "./codex-spawn";
import { stripItsybitsyWrapper, buildSkillsSection } from "./agent-instructions-shared";
import { CODEX_REGISTERED_EVENTS } from "./codex-config";
import { setUserHome, resetUserHome } from "./home";
import { sandboxDenialExecPrefix, sandboxDenialScriptPreamble } from "./sandbox-log-launch";
import { AGENT_LAUNCH_HEADER, REPO_CODEX_LAUNCH_ID_ENV } from "./runtime-names";
import { shellQuote } from "./validation";

// Enabled-mode wrapper fixtures. Builders require the complete pair only when
// sandboxEnabled is true and ignore both when it is false.
const SANDBOX_PREAMBLE = "\n# test proxy preamble\nexport http_proxy=\"http://localhost:54321\"\n";
const SANDBOX_PREFIX = "sandbox-exec -f '/tmp/test/sandbox.sb' -D 'AGENTDIR=/tmp/test'";
const sandboxFields = () => ({
  sandboxEnabled: true,
  sandboxScriptPreamble: SANDBOX_PREAMBLE,
  sandboxExecPrefix: SANDBOX_PREFIX,
});

// Disabled-mode fields: no wrapper, plus the worktree's Git dirs for the
// permission profile. Shaped like a real linked worktree: Git names the admin
// dir (`repo4`, not the agent id) and the paths contain dots.
const GIT_ROOTS = { gitDir: "/repo/my.app/.git/worktrees/repo4", commonDir: "/repo/my.app/.git" };
const disabledFields = () => ({ sandboxEnabled: false, gitRoots: GIT_ROOTS });
// The two unwrapped codex launch arms (setsid and bare), not the log lines.
const unwrappedLaunchLines = (content: string) =>
  content.split("\n").filter((line) => /^\s*(setsid )?codex (?:-m |resume |'--model=)/.test(line));
// Every shell-quoted permission-profile `-c` payload, in order.
const profileFlags = (content: string) =>
  content.match(/'(?:default_permissions|permissions\.itsybitsy_agent)[^']*'/g) ?? [];

test.each(["start", "resume"])("shared checkout %s records the same PID and enables live repo hooks", async (phase) => {
  const root = await mkdtemp(join(tmpdir(), "ib-codex-shared-script-"));
  try {
    const checkout = join(root, "shared checkout");
    const agentDir = join(root, "runtime");
    await mkdir(checkout);
    await mkdir(agentDir);
    const pidFile = join(agentDir, "recorded-pid");
    const observation = join(agentDir, "observed-launch");
    const fakeIb = join(root, "bin with spaces", "ib");
    const fakeCodex = join(root, "fake codex");
    const exitScript = join(agentDir, "exit-check.sh");
    const launchId = crypto.randomUUID();
    await mkdir(join(root, "bin with spaces"));
    await Bun.write(fakeIb, `#!/bin/sh
if [ "$1" = hooks ]; then
    printf '%s\\n' "$${REPO_CODEX_LAUNCH_ID_ENV}" "$@"
    exit 0
fi
[ "$1" = write-pid ] && [ "$2" = project ] || exit 80
printf '%s\\n' "$3" > ${shellQuote(pidFile)}
`);
    await Bun.write(fakeCodex, `#!/bin/sh
[ "$$" = "$(cat ${shellQuote(pidFile)})" ] || exit 81
printf '%s\\0' "$(pwd -P)" "$@" > ${shellQuote(observation)}
`);
    await Bun.write(exitScript, "#!/bin/sh\nexit 0\n");
    for (const path of [fakeIb, fakeCodex, exitScript]) await chmod(path, 0o755);
    const prompt = join(agentDir, "prompt.txt");
    await Bun.write(prompt, "Coordinate the 'review'.\n");
    const common = {
      ...disabledFields(), agentId: "project", ibBinaryPath: fakeIb, agentDir,
      sharedCheckout: { path: checkout, codexBinary: fakeCodex, launchId },
      cli: phase === "start" ? "codex" as const : "lmstudio" as const,
      codexModel: phase === "start" ? "gpt-5.4-mini" : "local/model",
      contextWindow: 8192,
      absMetaJson: join(agentDir, "meta.json"), absExitScript: exitScript,
      absAgentLog: join(agentDir, "agent.log"), absStderrLog: join(agentDir, "stderr.log"),
    };
    const script = join(agentDir, `${phase}.sh`);
    const content = phase === "start" ? buildCodexStartContent({ ...common, absPromptFile: prompt })
      : buildCodexResumeContent({ ...common, codexSessionId: "019e7b21-cb7d-7f23-8674-11036ed141ef" });
    expect(content).toContain("allow_login_shell=false");
    await Bun.write(script, content);
    const proc = Bun.spawn(["/bin/bash", script], { cwd: root, env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(await proc.exited).toBe(0);
    const [cwd, ...argv] = (await Bun.file(observation).text()).split("\0").slice(0, -1);
    expect(cwd).toBe(await realpath(checkout));
    expect(argv[0]).toBe(phase === "start" ? "-m" : "resume");
    expect(argv).not.toContain("Coordinate the 'review'.");
    expect(argv).toEqual(expect.arrayContaining([
      "--no-daemon", "features.hooks=true", "features.plugins=false", "allow_login_shell=false",
      'web_search="disabled"', "features.image_generation=false",
    ]));
    expect(argv).not.toContain("--dangerously-bypass-hook-trust");
    if (phase === "resume") {
      expect(argv).toEqual(expect.arrayContaining([
        "019e7b21-cb7d-7f23-8674-11036ed141ef", "--model=local/model",
        'model_provider="itsybitsy_lmstudio"', "model_context_window=8192",
      ]));
    }
    const commands = ["PreToolUse", "UserPromptSubmit"].map((event) => {
      const payload = argv.find(arg => arg.startsWith(`hooks.${event}=`));
      return JSON.parse(payload!.match(/command=("(?:[^"\\]|\\.)*")/)![1]!);
    });
    for (const [i, command] of commands.entries()) {
      // Not Bun.spawnSync: under heavy CPU load, Bun 1.3.14 sometimes returns
      // exit code 0 with empty stdout from it.
      const response = Bun.spawn(["/bin/sh", "-c", command], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(response.stdout).text(), new Response(response.stderr).text(), response.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      expect(stdout.trim().split("\n")).toEqual([
        launchId, "hooks", i === 0 ? "codex-pre-tool-use" : "codex-user-prompt-submit", "project",
      ]);
    }
    await rm(fakeIb);
    for (const command of commands) {
      expect(Bun.spawnSync(["/bin/sh", "-c", command], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(2);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("buildCodexStartContent — launch line", () => {
  const baseInput = () => ({
    agentId: "agent-abc12345",
    ibBinaryPath: "/usr/local/bin/ib",
    agentDir: "/tmp/test",
    codexModel: "gpt-5.4-mini",
    absPromptFile: "/tmp/test/prompt.txt",
    absMetaJson: "/tmp/test/meta.json",
    absExitScript: "/tmp/test/exit-check.sh",
    absAgentLog: "/tmp/test/agent.log",
    absStderrLog: "/tmp/test/claude.stderr.log",
    ...sandboxFields(),
  });

  test("start.sh exports the git-editor variables in both sandbox modes", () => {
    for (const content of [buildCodexStartContent(baseInput()), buildCodexStartContent({ ...baseInput(), ...disabledFields() })]) {
      expect(content.startsWith(`${AGENT_LAUNCH_HEADER}\n`)).toBe(true);
      expect(content).toContain("\nexport GIT_EDITOR=true GIT_SEQUENCE_EDITOR=false\n");
    }
  });

  test("enabled mode disables Codex native protections beneath the shared Seatbelt wrapper", () => {
    const content = buildCodexStartContent(baseInput());
    // The model is shell-quoted, so it ends up wrapped in single quotes.
    expect(content).toContain("-m 'gpt-5.4-mini'");
    expect(content).toContain("-a never");
    expect(content).toContain("-s danger-full-access");
    expect(content).not.toContain("-s workspace-write");
    expect(content).toContain("--dangerously-bypass-hook-trust");
  });

  test("uses our sandbox wrapper, proxy exports, and danger-full-access on both launch arms", () => {
    const content = buildCodexStartContent({
      ...baseInput(),
      sandboxScriptPreamble: "\nexport HTTPS_PROXY=\"http://localhost:43123\"\n",
      sandboxExecPrefix: "sandbox-exec -f '/tmp/test/sandbox.sb' -D 'AGENTDIR=/tmp/test'",
    });
    expect(content).toContain("export HTTPS_PROXY=\"http://localhost:43123\"");
    expect(content).toContain("setsid sandbox-exec -f '/tmp/test/sandbox.sb'");
    expect(content).toMatch(/^    sandbox-exec -f '\/tmp\/test\/sandbox\.sb'.* codex -m/m);
    expect(content).toContain("-a never -s danger-full-access --dangerously-bypass-hook-trust");
    expect(content).not.toContain("-s workspace-write");
    expect(content).toMatch(/sandbox-exec [^\n]* codex [^\n]* <&0 2> "\$STDERR_LOG" &/);
  });

  test.each(["codex", "fugu", "lmstudio"] as const)("start owns collection before both CLI launch arms (%s)", cli => {
    const content = buildCodexStartContent({ ...baseInput(), cli,
      sandboxScriptPreamble: SANDBOX_PREAMBLE + sandboxDenialScriptPreamble("/tmp/test", undefined, true),
      sandboxExecPrefix: sandboxDenialExecPrefix(SANDBOX_PREFIX, true) });
    expect(content.indexOf("ib sandbox-collector attach")).toBeGreaterThan(-1);
    expect(content.indexOf("ib sandbox-collector attach")).toBeLessThan(content.indexOf("setsid /bin/sh -c"));
    expect(content.match(/sandbox-log-gate sandbox-exec[^\n]* codex (?:-m |'--model=)/g)?.length).toBe(2);
    expect(content).toContain("trap 'cleanup_sandbox_log; cleanup_sandbox_proxy' EXIT");
  });

  test("REFUSES an enabled launch without the complete wrapper", () => {
    expect(() => buildCodexStartContent({ ...baseInput(), sandboxScriptPreamble: "" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexStartContent({ ...baseInput(), sandboxExecPrefix: "" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexStartContent({ ...baseInput(), sandboxScriptPreamble: " \n\t" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexStartContent({ ...baseInput(), sandboxExecPrefix: " \t" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
  });

  test.each(["codex", "fugu", "lmstudio"] as const)("disabled launch selects the permission profile without -s, keeps hooks, and omits kernel helpers (%s)", (cli) => {
    const content = buildCodexStartContent({
      ...baseInput(),
      ...disabledFields(),
      cli,
    });
    const launches = unwrappedLaunchLines(content);
    expect(launches).toHaveLength(2);
    for (const line of launches) {
      expect(line).toContain("-a never --dangerously-bypass-hook-trust");
      expect(line).toContain(`'default_permissions="itsybitsy_agent"'`);
      expect(line).toContain(`'permissions.itsybitsy_agent.extends=":workspace"'`);
      expect(line).toContain(`'permissions.itsybitsy_agent.network.enabled=true'`);
      expect(line).toContain(`"${GIT_ROOTS.gitDir}"="write"`);
      expect(line).toContain("hooks.PreToolUse");
      // A legacy sandbox flag would make Codex ignore the profile.
      expect(line).not.toMatch(/ (-s|--sandbox) /);
      expect(line).not.toContain("sandbox_workspace_write");
    }
    expect(content).not.toContain("-s workspace-write");
    expect(content).not.toContain("-s danger-full-access");
    expect(content).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(content).not.toContain("sandbox-exec");
    expect(content).not.toContain("sandbox-proxy-launch");
    expect(content).not.toContain("sandbox-collector");
    expect(content).not.toContain("export http_proxy=");
  });

  test("REFUSES a disabled launch without the worktree's Git dirs (no legacy or full-access fallback)", () => {
    expect(() => buildCodexStartContent({ ...baseInput(), sandboxEnabled: false }))
      .toThrow(/Sandbox-disabled codex launch requires the worktree's Git dirs/);
  });

  test("enabled launch ignores git roots: no profile, the legacy network key stays", () => {
    const content = buildCodexStartContent({ ...baseInput(), gitRoots: GIT_ROOTS, pathGrants: { "unsafe'path": "write" } });
    expect(content).toBe(buildCodexStartContent(baseInput()));
    expect(profileFlags(content)).toEqual([]);
    expect(content).toContain("-a never -s danger-full-access --dangerously-bypass-hook-trust");
    expect(content).toContain("'sandbox_workspace_write.network_access=true'");
  });

  test("disabled launch ignores stale wrapper fields instead of partially enabling the kernel sandbox", () => {
    const content = buildCodexStartContent({
      ...baseInput(),
      ...disabledFields(),
      sandboxScriptPreamble: "STALE-PREAMBLE",
      sandboxExecPrefix: "STALE-PREFIX",
    });
    expect(content).not.toContain("STALE-PREAMBLE");
    expect(content).not.toContain("STALE-PREFIX");
    expect(content).toContain("-a never --dangerously-bypass-hook-trust");
    expect(content).toContain("hooks.PreToolUse");
  });

  test("threads codexEffort into the -c model_reasoning_effort override", () => {
    const content = buildCodexStartContent({ ...baseInput(), codexEffort: "high" });
    // Each `-c` payload is shell-quoted, so it appears single-quoted.
    expect(content).toContain(`'model_reasoning_effort="high"'`);
  });

  test("omits model_reasoning_effort when codexEffort is absent", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).not.toContain("model_reasoning_effort");
  });

  test("adds the Sakana Responses provider and loads its key only into the child environment for Fugu", () => {
    const content = buildCodexStartContent({ ...baseInput(), codexModel: "fugu-ultra", cli: "fugu" });
    expect(content).toContain("'model_provider=\"sakana\"'");
    expect(content).toContain("'model_providers.sakana.base_url=\"https://api.sakana.ai/v1\"'");
    expect(content).toContain("'model_providers.sakana.wire_api=\"responses\"'");
    expect(content).toContain("config get providers.fugu.api_key");
    expect(content).toContain("export SAKANA_API_KEY");
    expect(content).not.toContain("fish_");
  });

  test("keeps a custom LM Studio alias literal in both the argument and startup log", () => {
    const codexModel = "-Local @ Adam's $(echo alias)";
    const content = buildCodexStartContent({ ...baseInput(), codexModel, cli: "lmstudio", ...disabledFields() });
    expect(unwrappedLaunchLines(content)).toHaveLength(2);
    for (const line of unwrappedLaunchLines(content)) {
      expect(line).toContain(shellQuote(`--model=${codexModel}`));
    }
    expect(content).toContain(`log ${shellQuote(`Starting codex -m ${codexModel} -a never (codex agent id=agent-abc12345)`)}`);
  });

  test.each([
    ["*", "*", "*,127.0.0.1", "*"],
    ["*", "", "*,127.0.0.1", "*"],
    ["internal.example", "localhost", "internal.example,127.0.0.1", "localhost,127.0.0.1"],
    ["internal.example", "", "internal.example,127.0.0.1", "internal.example,127.0.0.1"],
  ])("keeps inherited LM Studio proxy exclusions (%s, %s)", async (upper, lower, expectedUpper, expectedLower) => {
    const content = buildCodexStartContent({ ...baseInput(), cli: "lmstudio", ...disabledFields() });
    const begin = content.indexOf('\nNO_PROXY=');
    const end = content.indexOf('\nexport NO_PROXY no_proxy\n', begin) + '\nexport NO_PROXY no_proxy\n'.length;
    expect(begin).toBeGreaterThan(0);
    const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("direct connection") });
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("proxied connection") });
    try {
      const probeScript = content.slice(begin, end) + 'printf "%s\\n" "$NO_PROXY" "$no_proxy"\nexec /usr/bin/curl --disable --fail --silent --max-time 2 "$1"';
      const probe = Bun.spawn(["/bin/bash", "-c", probeScript, "probe", origin.url.href], {
        env: { NO_PROXY: upper, no_proxy: lower, HTTP_PROXY: proxy.url.href, http_proxy: proxy.url.href },
        stdout: "pipe",
      });
      expect(await new Response(probe.stdout).text()).toBe(`${expectedUpper}\n${expectedLower}\ndirect connection`);
      expect(await probe.exited).toBe(0);
    } finally {
      origin.stop(true);
      proxy.stop(true);
    }
  });

  test("disables Codex's API-typed built-in tools for Fugu (Sakana accepts only function/custom)", () => {
    // Sakana's Responses API rejects any tool whose `type` is not `function`
    // or `custom`. Codex's default `image_generation` and `web_search` tools
    // use such API types and abort the whole request, so the Fugu provider
    // overrides must turn both off. Each `-c` payload is shell-quoted, so it
    // appears single-quoted in the launch line.
    const content = buildCodexStartContent({ ...baseInput(), codexModel: "fugu-ultra", cli: "fugu" });
    expect(content).toContain("'features.image_generation=false'");
    expect(content).toContain("'web_search=\"disabled\"'");
    // multi_agent (the `namespace` tool group) is already disabled for every
    // codex agent via buildCodexLaunchArgs(), so it appears on the Fugu line too.
    expect(content).toContain("'features.multi_agent=false'");
  });

  test("does NOT emit the Fugu tool-disabling overrides for a regular codex (OpenAI) agent", () => {
    // The image_generation / web_search overrides are scoped strictly to the
    // custom provider paths. A plain `codex:` agent must keep
    // Codex's default built-in tools, so neither override may appear, and the
    // Sakana provider block must be absent entirely.
    const content = buildCodexStartContent(baseInput());
    expect(content).not.toContain("features.image_generation=false");
    expect(content).not.toContain('web_search="disabled"');
    expect(content).not.toContain("model_provider=\"sakana\"");
    expect(content).not.toContain("itsybitsy_lmstudio");
  });

  test("passes extra writable roots through as --add-dir flags", () => {
    const content = buildCodexStartContent({
      ...baseInput(),
      extraWritableRoots: ["/repo/.git"],
    });
    expect(content).toContain("'--add-dir' '/repo/.git'");
  });

  test("always grants --add-dir <coordinatorHome> so codex can write centralized state", async () => {
    // Per-agent outboxes (`<coordinatorHome>/agents/<machine>/<repo>/<agent>/outbox.jsonl`),
    // team channels (`<coordinatorHome>/teams/...`), and `teams.json` all
    // live under the coordinator home. The --add-dir flags are emitted on every
    // codex spawn regardless of sandbox mode, so the entire coordinator home
    // appears as an --add-dir — otherwise `ib send <other-id>` and `ib send
    // @<team>` fail with EPERM trying to append to centralized state.
    const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
    const fakeHome = "/tmp/codex-spawn-test-home";
    setCoordinatorHome(fakeHome);
    try {
      const content = buildCodexStartContent(baseInput());
      expect(content).toContain(`'--add-dir' '${fakeHome}'`);
    } finally {
      resetCoordinatorHome();
    }
  });

  test("contains one inline `-c` flag per registered hook event", () => {
    const content = buildCodexStartContent(baseInput());
    for (const event of CODEX_REGISTERED_EVENTS) {
      // The `-c` token + payload are each shell-quoted, so they appear as
      // `'-c' 'hooks.<Event>=[...]'`.
      expect(content).toContain(`'hooks.${event}=[`);
    }
  });

  test("each -c payload interpolates the agent id and absolute ib path", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("/usr/local/bin/ib hooks codex-pre-tool-use agent-abc12345");
    expect(content).toContain("/usr/local/bin/ib hooks codex-session-start agent-abc12345");
    expect(content).toContain("/usr/local/bin/ib hooks codex-stop agent-abc12345");
  });

  test("passes the prompt via $(cat <qAbsPromptFile>) — matches claude convention", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain(`"$(cat '/tmp/test/prompt.txt')"`);
  });

  test("captures the PID into CLAUDE_PID (kept for back-compat with the watchdog)", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("CLAUDE_PID=$!");
    // The meta.json write routes through `ib write-pid` (HIGH 2 fix from
    // the Phase 4 review) so the claude_pid write does not race with
    // concurrent codex SessionStart meta mutations.
    expect(content).toContain(`'/usr/local/bin/ib' write-pid 'agent-abc12345' "$CLAUDE_PID"`);
    // Must NOT use the old race-prone inline read-modify-write.
    expect(content).not.toContain("m.claude_pid=String(process.argv[2])");
  });

  test("includes the SIGHUP-ignore trap (mirrors the claude start.sh insulation)", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("trap '' HUP");
  });

  test("offers both setsid and bare-launch paths (sandbox-wrapped)", () => {
    const content = buildCodexStartContent(baseInput());
    // Both arms wrap codex under our sandbox-exec prefix (mandatory sandbox).
    expect(content).toMatch(/setsid sandbox-exec [^\n]* codex -m/);
    // Bare-launch arm: an indented `sandbox-exec … codex -m` line in the else branch.
    expect(content).toMatch(/else\s*\n\s*sandbox-exec [^\n]* codex -m/);
  });

  test("redirects stdin from <&0 on both launch arms (codex enforces isatty(0); bash bg-jobs default stdin to /dev/null)", () => {
    const content = buildCodexStartContent(baseInput());
    // setsid arm (sandbox-wrapped)
    expect(content).toMatch(/setsid sandbox-exec [^\n]* codex -m [^\n]* <&0 2> "\$STDERR_LOG" &/);
    // bare arm (sandbox-wrapped)
    expect(content).toMatch(/^    sandbox-exec [^\n]* codex -m [^\n]* <&0 2> "\$STDERR_LOG" &$/m);
  });

  test("rejects an unsafe ib binary path (SPEC §7 risk 14)", () => {
    expect(() =>
      buildCodexStartContent({
        ...baseInput(),
        ibBinaryPath: "/Users/o'malley/bin/ib",
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects an invalid agent id", () => {
    expect(() =>
      buildCodexStartContent({
        ...baseInput(),
        agentId: "bad agent id with spaces",
      }),
    ).toThrow(/Invalid agent id/);
  });

  test("does NOT pass --session-id (codex generates its own rollout id)", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).not.toContain("--session-id");
  });

  test("does NOT pass --model (codex uses -m)", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).not.toContain("--model");
  });

  test("does NOT call out to `claude` — it's a codex launcher", () => {
    const content = buildCodexStartContent(baseInput());
    // Several log lines + the exit-handler reference codex; never claude.
    expect(content).not.toMatch(/setsid claude/);
    expect(content).not.toMatch(/^claude /m);
  });

  test("the start.sh log line names the codex model + agent id (not the prompt)", () => {
    const content = buildCodexStartContent(baseInput());
    // The log line names the model + sentinel — prompt content is not leaked
    // to agent.log here.
    expect(content).toContain("log 'Starting codex -m gpt-5.4-mini");
    expect(content).toContain("codex agent id=agent-abc12345");
  });

  test("disables codex's native multi-agent feature on every spawn", () => {
    // `-c features.multi_agent=false` is shell-quoted by shellQuote, so it
    // appears as `'-c' 'features.multi_agent=false'` in the launch line.
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("'features.multi_agent=false'");
  });

  test("does NOT pass commit_attribution on spawn", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).not.toContain("commit_attribution");
  });

  test("sets codex's log_dir to <agentDir>/codex on every spawn", () => {
    // shellQuote wraps the payload in apostrophes; the TOML string literal
    // inside uses double quotes around the path.
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain(`'log_dir="/tmp/test/codex"'`);
  });

  test("suppresses codex's onboarding tooltips on every spawn", () => {
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("'tui.show_tooltips=false'");
  });

  test("keeps codex on the normal screen with --no-alt-screen on every spawn", () => {
    // codex >= 0.158.0 defaults to the alternate screen, where tmux keeps no
    // scrollback; the dashboard's `capture-pane -S -` would then see only the
    // visible screen. The flag must stay before the positional prompt.
    const content = buildCodexStartContent(baseInput());
    expect(content).toContain("'--no-alt-screen'");
    expect(content.indexOf("'--no-alt-screen'")).toBeLessThan(content.indexOf('"$(cat '));
  });

  test("rejects an unsafe agentDir (apostrophe would break TOML+shell quoting)", () => {
    expect(() =>
      buildCodexStartContent({
        ...baseInput(),
        agentDir: "/Users/o'malley/work/.itsybitsy/agents/agent-abc12345",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects unsafe extra writable roots", () => {
    expect(() =>
      buildCodexStartContent({
        ...baseInput(),
        extraWritableRoots: ["/Users/o'malley/repo/.git"],
      }),
    ).toThrow(/Unsafe extra writable root/);
  });
});

describe("buildCodexResumeContent — launch line (SPEC §5.8 + §6 Phase 7)", () => {
  const baseInput = () => ({
    agentId: "agent-abc12345",
    ibBinaryPath: "/usr/local/bin/ib",
    agentDir: "/tmp/test",
    codexSessionId: "019e7b21-cb7d-7f23-8674-11036ed141ef",
    codexModel: "gpt-5.4-mini",
    absMetaJson: "/tmp/test/meta.json",
    absExitScript: "/tmp/test/exit-check.sh",
    absAgentLog: "/tmp/test/agent.log",
    absStderrLog: "/tmp/test/claude.stderr.log",
    ...sandboxFields(),
  });

  test("resume.sh exports the git-editor variables in both sandbox modes", () => {
    for (const content of [buildCodexResumeContent(baseInput()), buildCodexResumeContent({ ...baseInput(), ...disabledFields() })]) {
      expect(content.startsWith(`${AGENT_LAUNCH_HEADER}\n`)).toBe(true);
      expect(content).toContain("\nexport GIT_EDITOR=true GIT_SEQUENCE_EDITOR=false\n");
    }
  });

  test("launches `codex resume <UUID>` (subcommand form, not the --resume flag)", () => {
    const content = buildCodexResumeContent(baseInput());
    // The UUID is shell-quoted by shellQuote (no metacharacters in a UUID, so
    // single-quoting is the form bun's shellQuote produces). The launch is
    // sandbox-wrapped, so the setsid arm carries our prefix ahead of `codex`.
    expect(content).toContain(`setsid ${SANDBOX_PREFIX} codex resume '019e7b21-cb7d-7f23-8674-11036ed141ef'`);
    expect(content).toContain("codex resume '019e7b21-cb7d-7f23-8674-11036ed141ef'"); // bare-launch arm
    // MUST NOT use claude's --resume flag pattern.
    expect(content).not.toContain("--resume");
  });

  test("enabled resume disables Codex native protections beneath the shared Seatbelt wrapper", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("-a never");
    expect(content).toContain("-s danger-full-access");
    expect(content).not.toContain("-s workspace-write");
    expect(content).toContain("--dangerously-bypass-hook-trust");
  });

  test("uses our sandbox wrapper, proxy exports, and danger-full-access on both resume arms", () => {
    const content = buildCodexResumeContent({
      ...baseInput(),
      sandboxScriptPreamble: "\nexport HTTPS_PROXY=\"http://localhost:43124\"\n",
      sandboxExecPrefix: "sandbox-exec -f '/tmp/test/sandbox.sb' -D 'AGENTDIR=/tmp/test'",
    });
    expect(content).toContain("export HTTPS_PROXY=\"http://localhost:43124\"");
    expect(content).toContain("setsid sandbox-exec -f '/tmp/test/sandbox.sb'");
    expect(content).toMatch(/^    sandbox-exec -f '\/tmp\/test\/sandbox\.sb'.* codex resume/m);
    expect(content).toContain("-a never -s danger-full-access --dangerously-bypass-hook-trust");
    expect(content).not.toContain("-s workspace-write");
    expect(content).toMatch(/sandbox-exec [^\n]* codex resume [^\n]* <&0 2> "\$STDERR_LOG" &/);
  });

  test.each(["codex", "fugu", "lmstudio"] as const)("resume owns collection before both CLI launch arms (%s)", cli => {
    const content = buildCodexResumeContent({ ...baseInput(), cli,
      sandboxScriptPreamble: SANDBOX_PREAMBLE + sandboxDenialScriptPreamble("/tmp/test", undefined, true),
      sandboxExecPrefix: sandboxDenialExecPrefix(SANDBOX_PREFIX, true) });
    expect(content.indexOf("ib sandbox-collector attach")).toBeGreaterThan(-1);
    expect(content.indexOf("ib sandbox-collector attach")).toBeLessThan(content.indexOf("setsid /bin/sh -c"));
    expect(content.match(/sandbox-log-gate sandbox-exec[^\n]* codex resume/g)?.length).toBe(2);
  });

  test("REFUSES an enabled resume without the complete wrapper", () => {
    expect(() => buildCodexResumeContent({ ...baseInput(), sandboxScriptPreamble: "" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexResumeContent({ ...baseInput(), sandboxExecPrefix: "" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexResumeContent({ ...baseInput(), sandboxScriptPreamble: " \n\t" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
    expect(() => buildCodexResumeContent({ ...baseInput(), sandboxExecPrefix: " \t" }))
      .toThrow(/requires the proxy preamble and sandbox-exec prefix/);
  });

  test.each(["codex", "fugu", "lmstudio"] as const)("disabled resume selects the permission profile without -s, keeps hooks, and omits kernel helpers (%s)", (cli) => {
    const content = buildCodexResumeContent({
      ...baseInput(),
      ...disabledFields(),
      cli,
    });
    const launches = unwrappedLaunchLines(content);
    expect(launches).toHaveLength(2);
    for (const line of launches) {
      expect(line).toContain("-a never --dangerously-bypass-hook-trust");
      expect(line).toContain(`'default_permissions="itsybitsy_agent"'`);
      expect(line).toContain(`"${GIT_ROOTS.gitDir}"="write"`);
      expect(line).toContain("hooks.PreToolUse");
      expect(line).not.toMatch(/ (-s|--sandbox) /);
      expect(line).not.toContain("sandbox_workspace_write");
    }
    expect(content).not.toContain("-s workspace-write");
    expect(content).not.toContain("-s danger-full-access");
    expect(content).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(content).not.toContain("sandbox-exec");
    expect(content).not.toContain("sandbox-proxy-launch");
    expect(content).not.toContain("sandbox-collector");
    expect(content).not.toContain("export http_proxy=");
  });

  test.each(["codex", "fugu", "lmstudio"] as const)("disabled resume re-passes exactly the profile and --add-dir grants start.sh used (%s)", (cli) => {
    // Codex recompiles the rollout's saved profile id from the flags passed on
    // resume, so resume must define the same profile as the original launch.
    const shared = {
      agentId: "agent-abc12345",
      ibBinaryPath: "/usr/local/bin/ib",
      agentDir: "/tmp/test",
      absMetaJson: "/tmp/test/meta.json",
      absExitScript: "/tmp/test/exit-check.sh",
      absAgentLog: "/tmp/test/agent.log",
      absStderrLog: "/tmp/test/claude.stderr.log",
      extraWritableRoots: [GIT_ROOTS.commonDir, "/repo/my.app/.itsybitsy"],
      pathGrants: { "/external/read only": "read", "/external/write": "write", "/external/denied": "deny" } as const,
      cli,
      codexModel: "gpt-5.4-mini",
      ...disabledFields(),
    };
    const start = buildCodexStartContent({ ...shared, codexModel: "gpt-5.4-mini", absPromptFile: "/tmp/test/prompt.txt" });
    const resume = buildCodexResumeContent({ ...shared, codexSessionId: "019e7b21-cb7d-7f23-8674-11036ed141ef" });
    expect(profileFlags(start)).toHaveLength(8); // 4 payloads × 2 launch arms
    expect(profileFlags(resume)).toEqual(profileFlags(start));
    for (const content of [start, resume]) {
      for (const line of unwrappedLaunchLines(content)) {
        const maps = [...line.matchAll(/'permissions\.itsybitsy_agent\.filesystem=(\{[^']*\})'/g)];
        expect(maps).toHaveLength(1);
        const parsed = Bun.TOML.parse(`filesystem=${maps[0]![1]}`) as { filesystem: Record<string, string> };
        expect(parsed.filesystem["/external/read only"]).toBe("read");
        expect(parsed.filesystem["/external/write"]).toBe("write");
        expect(parsed.filesystem["/external/denied"]).toBe("deny");
        expect(parsed.filesystem[GIT_ROOTS.gitDir]).toBe("write");
        expect(line).toContain('permissions.itsybitsy_agent.network.enabled=true');
        expect(line).not.toContain("'--add-dir' '/external");
      }
    }
    const addDirs = (content: string) => content.match(/'--add-dir' '[^']*'/g);
    expect(addDirs(resume)).toEqual(addDirs(start));
  });

  test("REFUSES a disabled resume without the worktree's Git dirs (no legacy or full-access fallback)", () => {
    expect(() => buildCodexResumeContent({ ...baseInput(), sandboxEnabled: false }))
      .toThrow(/Sandbox-disabled codex resume requires the worktree's Git dirs/);
  });

  test("enabled resume ignores git roots: no profile, the legacy network key stays", () => {
    const content = buildCodexResumeContent({ ...baseInput(), gitRoots: GIT_ROOTS, pathGrants: { "unsafe'path": "write" } });
    expect(content).toBe(buildCodexResumeContent(baseInput()));
    expect(profileFlags(content)).toEqual([]);
    expect(content).toContain("-a never -s danger-full-access --dangerously-bypass-hook-trust");
    expect(content).toContain("'sandbox_workspace_write.network_access=true'");
  });

  test("disabled resume ignores stale wrapper fields instead of partially enabling the kernel sandbox", () => {
    const content = buildCodexResumeContent({
      ...baseInput(),
      ...disabledFields(),
      sandboxScriptPreamble: "STALE-PREAMBLE",
      sandboxExecPrefix: "STALE-PREFIX",
    });
    expect(content).not.toContain("STALE-PREAMBLE");
    expect(content).not.toContain("STALE-PREFIX");
    expect(content).toContain("-a never --dangerously-bypass-hook-trust");
    expect(content).toContain("hooks.PreToolUse");
  });

  test("re-passes extra writable roots through as --add-dir flags on resume", () => {
    const content = buildCodexResumeContent({
      ...baseInput(),
      extraWritableRoots: ["/repo/.git"],
    });
    expect(content).toContain("'--add-dir' '/repo/.git'");
  });

  test("re-applies the -c model_reasoning_effort override on resume (a -c config override, unlike rollout-bound -m)", () => {
    const content = buildCodexResumeContent({ ...baseInput(), codexEffort: "medium" });
    expect(content).toContain(`'model_reasoning_effort="medium"'`);
    // The model flag is NOT re-passed on resume (bound to the rollout).
    expect(content).not.toContain("-m ");
  });

  test("omits model_reasoning_effort on resume when codexEffort is absent (legacy agents)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).not.toContain("model_reasoning_effort");
  });

  test("re-passes one inline `-c` flag per registered hook event on resume (Phase 7 Q1)", () => {
    const content = buildCodexResumeContent(baseInput());
    for (const event of CODEX_REGISTERED_EVENTS) {
      expect(content).toContain(`'hooks.${event}=[`);
    }
  });

  test("each -c payload interpolates the agent id and absolute ib path", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("/usr/local/bin/ib hooks codex-pre-tool-use agent-abc12345");
    expect(content).toContain("/usr/local/bin/ib hooks codex-session-start agent-abc12345");
    expect(content).toContain("/usr/local/bin/ib hooks codex-stop agent-abc12345");
  });

  test("captures the PID into CLAUDE_PID (kept for back-compat with the watchdog)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("CLAUDE_PID=$!");
    // PID writeback routes through `ib write-pid` (Phase 4 HIGH 2 — same as start.sh).
    expect(content).toContain(`'/usr/local/bin/ib' write-pid 'agent-abc12345' "$CLAUDE_PID"`);
  });

  test("includes the SIGHUP-ignore trap (mirrors the claude resume.sh insulation)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("trap '' HUP");
  });

  test("offers both setsid and bare-launch paths (sandbox-wrapped)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toMatch(/setsid sandbox-exec [^\n]* codex resume/);
    expect(content).toMatch(/else\s*\n\s*sandbox-exec [^\n]* codex resume/);
  });

  test("redirects stdin from <&0 on both launch arms (codex enforces isatty(0); bash bg-jobs default stdin to /dev/null)", () => {
    const content = buildCodexResumeContent(baseInput());
    // setsid arm (sandbox-wrapped)
    expect(content).toMatch(/setsid sandbox-exec [^\n]* codex resume [^\n]* <&0 2> "\$STDERR_LOG" &/);
    // bare arm (sandbox-wrapped)
    expect(content).toMatch(/^    sandbox-exec [^\n]* codex resume [^\n]* <&0 2> "\$STDERR_LOG" &$/m);
  });

  test("includes the exit-code annotation table (matches start.sh)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("exit=0 → clean exit");
    expect(content).toContain("exit=127 → command not found");
    expect(content).toContain("exit=129 → SIGHUP");
    expect(content).toContain("exit=143 → SIGTERM");
  });

  test("dumps codex stderr tail into agent.log on non-clean exit", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain('"$EXIT_CODE" -ne 0 && -s "$STDERR_LOG"');
    expect(content).toContain("tail -n 50");
  });

  test("does NOT pass `-m <model>` on resume — model is bound to the rollout", () => {
    const content = buildCodexResumeContent(baseInput());
    // `codex resume` re-attaches an existing session; no -m needed.
    // The shell-quoted form would be `-m '<model>'` (with quotes), so the
    // bare `-m ` (with trailing space) suffices to assert absence.
    expect(content).not.toMatch(/\bcodex resume[^\n]* -m /);
  });

  test("does NOT pass a positional prompt — resume continues an existing session", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).not.toContain("$(cat ");
  });

  test("rejects an unsafe ib binary path", () => {
    expect(() =>
      buildCodexResumeContent({
        ...baseInput(),
        ibBinaryPath: "/Users/o'malley/bin/ib",
      }),
    ).toThrow(/Unsafe ib binary path for codex resume/);
  });

  test("rejects an invalid agent id (caught via buildCodexLaunchArgs)", () => {
    expect(() =>
      buildCodexResumeContent({
        ...baseInput(),
        agentId: "bad agent id with spaces",
      }),
    ).toThrow(/Invalid agent id/);
  });

  test("the resume.sh log line names the codex agent id (not the prompt)", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("Resuming codex resume 019e7b21-cb7d-7f23-8674-11036ed141ef");
    expect(content).toContain("codex agent id=agent-abc12345");
  });

  test("does NOT call out to `claude` — it's a codex resume launcher", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).not.toMatch(/setsid claude/);
    expect(content).not.toMatch(/^claude /m);
  });

  test("re-passes features.multi_agent=false on resume", () => {
    // Resume goes through buildCodexLaunchArgs (same path as start.sh), so the
    // disable flag propagates. Verifying explicitly because resume.sh is the
    // resurrection path — if the flag were lost here, a resumed agent would
    // regain access to the codex native multi-agent tools.
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("'features.multi_agent=false'");
  });

  test("re-passes the Fugu tool-disabling overrides on resume", () => {
    // resume.sh is the resurrection path: a resumed Fugu agent must keep the
    // image_generation / web_search tools disabled or it would re-trip Sakana's
    // "Supported values are: 'function' and 'custom'" rejection on its first turn.
    const content = buildCodexResumeContent({ ...baseInput(), cli: "fugu" });
    expect(content).toContain("'features.image_generation=false'");
    expect(content).toContain("'web_search=\"disabled\"'");
  });

  test("does NOT emit the Fugu tool-disabling overrides on resume for a regular codex agent", () => {
    // Scope guard: the overrides ride on FUGU_CODEX_CONFIG_OVERRIDES, gated on
    // the provider selector. A plain `codex:` resume keeps Codex's defaults.
    const content = buildCodexResumeContent(baseInput());
    expect(content).not.toContain("features.image_generation=false");
    expect(content).not.toContain('web_search="disabled"');
    expect(content).not.toContain("itsybitsy_lmstudio");
  });

  test("does NOT pass commit_attribution on resume", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).not.toContain("commit_attribution");
  });

  test("re-passes log_dir=\"<agentDir>/codex\" on resume", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain(`'log_dir="/tmp/test/codex"'`);
  });

  test("re-passes tui.show_tooltips=false on resume", () => {
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("'tui.show_tooltips=false'");
  });

  test("re-passes --no-alt-screen on resume so a resumed pane keeps tmux scrollback", () => {
    // `--no-alt-screen` is a launch argument, so resume.sh must pass it again
    // or a resumed codex would use the alternate screen (no tmux scrollback).
    const content = buildCodexResumeContent(baseInput());
    expect(content).toContain("'--no-alt-screen'");
  });

  test("rejects an unsafe agentDir on resume", () => {
    expect(() =>
      buildCodexResumeContent({
        ...baseInput(),
        agentDir: "/Users/o'malley/work/.itsybitsy/agents/agent-abc12345",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects unsafe extra writable roots on resume", () => {
    expect(() =>
      buildCodexResumeContent({
        ...baseInput(),
        extraWritableRoots: ["/Users/o'malley/repo/.git"],
      }),
    ).toThrow(/Unsafe extra writable root/);
  });
});

describe("write-pid stdin is redirected off the pane tty (codex COOKED-mode wedge fix)", () => {
  // Regression guard for the codex tty-cook wedge. `ib write-pid` is a bun
  // process that runs in the foreground AFTER codex has been backgrounded and
  // has switched the pane pty to RAW mode. If write-pid inherits the pane tty as
  // stdin, bun's tty save/restore restores the COOKED settings it snapshotted at
  // startup, undoing codex's raw-mode setup so Enter never submits and the agent
  // wedges. Redirecting stdin from /dev/null keeps write-pid off the tty; its
  // stdout/stderr go to the agent log so nothing is lost. Both templates spawn
  // codex the same way, so BOTH must carry the redirect.
  const startInput = () => ({
    agentId: "agent-abc12345",
    ibBinaryPath: "/usr/local/bin/ib",
    agentDir: "/tmp/test",
    codexModel: "gpt-5.4-mini",
    absPromptFile: "/tmp/test/prompt.txt",
    absMetaJson: "/tmp/test/meta.json",
    absExitScript: "/tmp/test/exit-check.sh",
    absAgentLog: "/tmp/test/agent.log",
    absStderrLog: "/tmp/test/claude.stderr.log",
    ...sandboxFields(),
  });
  const resumeInput = () => ({
    agentId: "agent-abc12345",
    ibBinaryPath: "/usr/local/bin/ib",
    agentDir: "/tmp/test",
    codexSessionId: "019e7b21-cb7d-7f23-8674-11036ed141ef",
    absMetaJson: "/tmp/test/meta.json",
    absExitScript: "/tmp/test/exit-check.sh",
    absAgentLog: "/tmp/test/agent.log",
    absStderrLog: "/tmp/test/claude.stderr.log",
    ...sandboxFields(),
  });
  // The full line the fix must produce in both templates: stdin off the tty,
  // stdout/stderr appended to the agent log, and the OR-log fallback preserved
  // so it still fires only on write-pid failure.
  const EXPECTED_WRITE_PID_LINE =
    `'/usr/local/bin/ib' write-pid 'agent-abc12345' "$CLAUDE_PID" </dev/null >> "$AGENT_LOG" 2>&1 || log "write-pid failed (exit=$?); meta.json claude_pid not set"`;

  test("start.sh redirects write-pid stdin from /dev/null", () => {
    const content = buildCodexStartContent(startInput());
    // Indispensable part: stdin comes from /dev/null, not the pane tty.
    expect(content).toContain(`write-pid 'agent-abc12345' "$CLAUDE_PID" </dev/null`);
    // Full form, including log capture and preserved OR-log fallback.
    expect(content).toContain(EXPECTED_WRITE_PID_LINE);
  });

  test("resume.sh redirects write-pid stdin from /dev/null", () => {
    const content = buildCodexResumeContent(resumeInput());
    expect(content).toContain(`write-pid 'agent-abc12345' "$CLAUDE_PID" </dev/null`);
    expect(content).toContain(EXPECTED_WRITE_PID_LINE);
  });
});

describe("appendCodexGitignoreEntry", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-spawn-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("creates .gitignore with .codex/ when missing", async () => {
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("appended");
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toContain(".codex/");
  });

  test("appends .codex/ when .gitignore exists without it", async () => {
    await Bun.write(join(tempDir, ".gitignore"), "node_modules/\n.env\n");
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("appended");
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toContain("node_modules/");
    expect(text).toContain(".env");
    expect(text).toContain(".codex/");
  });

  test("is idempotent — already-present .codex/ is a no-op", async () => {
    await Bun.write(join(tempDir, ".gitignore"), "node_modules/\n.codex/\n");
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("already-present");
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toBe("node_modules/\n.codex/\n");
  });

  test("recognizes .codex without trailing slash as the equivalent entry", async () => {
    await Bun.write(join(tempDir, ".gitignore"), ".codex\n");
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("already-present");
  });

  test("appends a leading newline when existing content does not end with one", async () => {
    await Bun.write(join(tempDir, ".gitignore"), "node_modules/");
    await appendCodexGitignoreEntry(tempDir);
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toBe("node_modules/\n.codex/\n");
  });

  // MED 3 from Phase 4 review: respect explicit `!.codex/` negation.
  test("MED 3: respects !.codex/ negation — leaves file untouched", async () => {
    const before = "node_modules/\n!.codex/\n";
    await Bun.write(join(tempDir, ".gitignore"), before);
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("negation-respected");
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toBe(before);
    expect(text).not.toContain("\n.codex/\n");
  });

  test("MED 3: respects !.codex (no slash) negation — leaves file untouched", async () => {
    const before = "node_modules/\n!.codex\n";
    await Bun.write(join(tempDir, ".gitignore"), before);
    const result = await appendCodexGitignoreEntry(tempDir);
    expect(result).toBe("negation-respected");
    const text = await Bun.file(join(tempDir, ".gitignore")).text();
    expect(text).toBe(before);
  });
});

describe("stripItsybitsyWrapper", () => {
  test("removes a clean outer wrapper", () => {
    const input = "<itsybitsy>\n## Hello\n\nbody text\n</itsybitsy>";
    const out = stripItsybitsyWrapper(input);
    expect(out.startsWith("<itsybitsy>")).toBe(false);
    expect(out).toContain("## Hello");
    expect(out).toContain("body text");
  });

  test("leaves input unchanged when no wrapper present", () => {
    const input = "## No wrapper here\n\nbody text\n";
    const out = stripItsybitsyWrapper(input);
    expect(out).toBe(input);
  });

  test("preserves text before AND after the wrapper (defensive)", () => {
    const input = "preface\n<itsybitsy>\ninner\n</itsybitsy>\npostscript";
    const out = stripItsybitsyWrapper(input);
    expect(out).toContain("preface");
    expect(out).toContain("inner");
    expect(out).toContain("postscript");
  });

  test("uses lastIndexOf for the close tag — survives commentary mentioning the tag", () => {
    const input = `<itsybitsy>
## Header

The agent runs inside <itsybitsy>...</itsybitsy>.
</itsybitsy>`;
    const out = stripItsybitsyWrapper(input);
    expect(out).toContain("## Header");
    // The inner mention is preserved because we drop the OUTER tags only.
    expect(out).toContain("inside <itsybitsy>...");
  });
});

describe("resolveIbBinaryPath", () => {
  test("returns Bun.which result when available", () => {
    const result = resolveIbBinaryPath(() => "/usr/local/bin/ib");
    expect(result).toBe("/usr/local/bin/ib");
  });

  test("returns null when which has no match and execPath is not ib", () => {
    // process.execPath in the test runner is bun, not /ib — so the fallback
    // returns null.
    const result = resolveIbBinaryPath(() => null);
    expect(result).toBe(null);
  });
});

describe("buildAgentRoleBody (the role text the codex SessionStart hook returns)", () => {
  let tempDir: string;
  let fakeHome: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-role-body-test-"));
    // Provide a fake HOME so generateInstructions() can resolve agent-types
    // without polluting the developer's real ~/.itsybitsy.
    fakeHome = join(tempDir, "home");
    await mkdir(join(fakeHome, ".itsybitsy"), { recursive: true });
    setUserHome(fakeHome);
    await (await import("./agent-types")).ensureAgentTypesDir();
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("strips the <itsybitsy> wrapper", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    const ctx = {
      role: "worker" as const,
      agentId: "agent-test01",
      agentManager: "agent-mgr01",
      parentBranch: "main",
      branchName: "agent/agent-test01",
      worktreePath: join(tempDir, "wt"),
      rootRepoPath: tempDir,
      agentType: "worker",
    };
    const body = await buildAgentRoleBody(ctx);
    expect(body.startsWith("<itsybitsy>")).toBe(false);
    expect(body.endsWith("</itsybitsy>")).toBe(false);
    expect(body.endsWith("</itsybitsy>\n")).toBe(false);
  });

  test("contains the agent id (interpolated from template)", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    const ctx = {
      role: "worker" as const,
      agentId: "agent-test01",
      agentManager: "agent-mgr01",
      parentBranch: "main",
      branchName: "agent/agent-test01",
      worktreePath: join(tempDir, "wt"),
      rootRepoPath: tempDir,
      agentType: "worker",
    };
    const body = await buildAgentRoleBody(ctx);
    expect(body).toContain("agent-test01");
  });

  // HIGH 4 from Phase 4 review: codex manager instructions must not
  // reference Claude-only tools like TodoWrite.
  test("HIGH 4: codex manager instructions do not reference TodoWrite", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    const ctx = {
      role: "manager" as const,
      agentId: "agent-mgr-test",
      agentManager: "",
      parentBranch: "main",
      branchName: "agent/agent-mgr-test",
      worktreePath: join(tempDir, "wt"),
      rootRepoPath: tempDir,
      agentType: "manager",
    };
    const body = await buildAgentRoleBody(ctx);
    expect(body).not.toContain("TodoWrite");
    // Replacement phrasing should be present.
    expect(body).toContain("Track progress with measurable criteria");
  });

  test("HIGH 4: codex worker instructions do not contain Write(...) tool reference", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    const ctx = {
      role: "worker" as const,
      agentId: "agent-w-test",
      agentManager: "agent-mgr",
      parentBranch: "main",
      branchName: "agent/agent-w-test",
      worktreePath: join(tempDir, "wt"),
      rootRepoPath: tempDir,
      agentType: "worker",
    };
    const body = await buildAgentRoleBody(ctx);
    // The original _non_coordinator.md had `Write(/tmp/commit-msg.txt, ...)`
    // which references the Claude `Write` tool. After the HIGH 4 fix, this
    // exact snippet must be gone.
    expect(body).not.toContain('Write(/tmp/commit-msg.txt');
  });

  test("copies in no project or user-wide instruction file — each CLI reads its own natively", async () => {
    // Codex reads the repo's AGENTS.md itself and its user-wide text from
    // ~/.codex/AGENTS.md; copying any of these in would give the agent two
    // copies (or, for CLAUDE.md, text the other CLIs never see).
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    const worktree = join(tempDir, "wt");
    await mkdir(join(worktree, ".claude"), { recursive: true });
    await Bun.write(join(worktree, "CLAUDE.md"), "project-claude-marker-3141\n");
    await Bun.write(join(worktree, ".claude", "CLAUDE.md"), "dot-claude-marker-2718\n");
    await Bun.write(join(worktree, "AGENTS.md"), "project-agents-marker-1618\n");
    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    await Bun.write(join(fakeHome, ".claude", "CLAUDE.md"), "user-global-marker-1414\n");
    const ctx = {
      role: "worker" as const,
      agentId: "agent-noinline",
      agentManager: "agent-mgr",
      parentBranch: "main",
      branchName: "agent/agent-noinline",
      worktreePath: worktree,
      rootRepoPath: tempDir,
      agentType: "worker",
    };
    const body = await buildAgentRoleBody(ctx);
    for (const marker of [
      "project-claude-marker-3141",
      "dot-claude-marker-2718",
      "project-agents-marker-1618",
      "user-global-marker-1414",
      "## Project CLAUDE.md",
      "## User-global CLAUDE.md",
      "@./CLAUDE.md",
    ]) {
      expect(body).not.toContain(marker);
    }
  });
});

describe("buildSkillsSection — skills catalog", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-skills-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // Helper: write a skill <name>/SKILL.md with the given file contents.
  async function writeSkill(
    skillsDir: string,
    name: string,
    contents: string,
  ): Promise<string> {
    const dir = join(skillsDir, name);
    await mkdir(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    await Bun.write(path, contents);
    return path;
  }

  test("lists 2+ skills alphabetically, each with absolute SKILL.md path + raw frontmatter", async () => {
    const skillsDir = join(tempDir, "skills");
    // Write out of alphabetical order to prove the function sorts.
    const zebraPath = await writeSkill(
      skillsDir,
      "zebra",
      "---\nname: zebra\ndescription: Zebra skill\n---\n\n# Zebra body\nkey: not-frontmatter\n",
    );
    const alphaPath = await writeSkill(
      skillsDir,
      "alpha",
      "---\nname: alpha\ndescription: Alpha skill\n---\n\n# Alpha body\n",
    );

    const section = await buildSkillsSection(skillsDir);

    expect(section).toContain("## Skills (read-on-demand workflow guides)");
    // Both skills listed.
    expect(section).toContain("### alpha");
    expect(section).toContain("### zebra");
    // Absolute SKILL.md paths present.
    expect(section).toContain(`Path: ${alphaPath}`);
    expect(section).toContain(`Path: ${zebraPath}`);
    // Raw frontmatter reproduced verbatim.
    expect(section).toContain("name: alpha");
    expect(section).toContain("description: Alpha skill");
    expect(section).toContain("name: zebra");
    expect(section).toContain("description: Zebra skill");
    // Skill BODY is NOT inlined — only the frontmatter region is shown.
    expect(section).not.toContain("# Alpha body");
    expect(section).not.toContain("# Zebra body");
    // The body's `key:`-looking line must NOT leak into the frontmatter (it is
    // after the closing `---`, so the first-block parse never sees it).
    expect(section).not.toContain("key: not-frontmatter");
    // Alphabetical order: alpha's header appears before zebra's.
    expect(section.indexOf("### alpha")).toBeLessThan(
      section.indexOf("### zebra"),
    );
  });

  test("skips a subdirectory that has no SKILL.md", async () => {
    const skillsDir = join(tempDir, "skills");
    await writeSkill(
      skillsDir,
      "real",
      "---\nname: real\ndescription: Real skill\n---\n",
    );
    // A subdir with no SKILL.md inside.
    await mkdir(join(skillsDir, "empty"), { recursive: true });

    const section = await buildSkillsSection(skillsDir);
    expect(section).toContain("### real");
    expect(section).not.toContain("### empty");
  });

  test("still lists a SKILL.md that has no frontmatter (name only, empty block, no throw)", async () => {
    const skillsDir = join(tempDir, "skills");
    await writeSkill(
      skillsDir,
      "noheader",
      "# Just a body\nThere is no frontmatter here.\nkey: value\n",
    );

    const section = await buildSkillsSection(skillsDir);
    expect(section).toContain("### noheader");
    // The body content must not be inlined as frontmatter.
    expect(section).not.toContain("Just a body");
    expect(section).not.toContain("key: value");
  });

  test("frontmatter containing a ``` run is wrapped in a >=4-backtick fence and not corrupted", async () => {
    const skillsDir = join(tempDir, "skills");
    // A description whose value embeds a literal triple-backtick fenced example.
    // With a naive 3-backtick wrapper this inner ``` would close the fence
    // early and leak everything after it into the rendered role text.
    const fmDescription =
      'description: "Use ```code``` blocks in your output"';
    await writeSkill(
      skillsDir,
      "fenced",
      "---\nname: fenced\n" + fmDescription + "\n---\n\n# body\n",
    );
    // A second skill AFTER it alphabetically — if the fence leaked, this skill's
    // header would be swallowed into the previous code block.
    await writeSkill(
      skillsDir,
      "later",
      "---\nname: later\ndescription: Later skill\n---\n",
    );

    const section = await buildSkillsSection(skillsDir);

    // The opening fence for the fenced skill must be >= 4 backticks (the inner
    // run is 3, so fenceFor returns 4). Assert the >=4 fence appears.
    expect(section).toContain("````");
    // The inner triple-backtick frontmatter is reproduced verbatim.
    expect(section).toContain(fmDescription);
    // The block after it is NOT corrupted: the later skill's header survives.
    expect(section).toContain("### later");
    expect(section).toContain("description: Later skill");
    // Sanity: alphabetical order preserved (fenced before later).
    expect(section.indexOf("### fenced")).toBeLessThan(
      section.indexOf("### later"),
    );
  });

  test("CRLF-line-ended SKILL.md does not leak \\r into the emitted frontmatter", async () => {
    const skillsDir = join(tempDir, "skills");
    // Author the file with Windows CRLF line endings throughout.
    const crlf =
      "---\r\nname: crlfskill\r\ndescription: CRLF skill\r\n---\r\n\r\n# body\r\n";
    await writeSkill(skillsDir, "crlfskill", crlf);

    const section = await buildSkillsSection(skillsDir);
    expect(section).toContain("### crlfskill");
    expect(section).toContain("name: crlfskill");
    expect(section).toContain("description: CRLF skill");
    // No carriage return must survive into the rendered output.
    expect(section).not.toContain("\r");
  });

  test("returns '' when the skills dir does not exist", async () => {
    const section = await buildSkillsSection(join(tempDir, "does-not-exist"));
    expect(section).toBe("");
  });

  test("returns '' when the skills dir exists but contains no skills", async () => {
    const skillsDir = join(tempDir, "skills");
    await mkdir(skillsDir, { recursive: true });
    const section = await buildSkillsSection(skillsDir);
    expect(section).toBe("");
  });

  test("buildAgentRoleBody integration: output contains the Skills header when a skills dir exists", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    // buildAgentRoleBody reads ~/.claude/skills via the default param, so point
    // HOME at a temp dir holding a single skill. generateInstructions() also
    // resolves agent-types from HOME, so build the full fake-home layout.
    try {
      const fakeHome = join(tempDir, "home");
      await mkdir(join(fakeHome, ".itsybitsy"), { recursive: true });
      setUserHome(fakeHome);
      await (await import("./agent-types")).ensureAgentTypesDir();
      await writeSkill(
        join(fakeHome, ".claude", "skills"),
        "demo",
        "---\nname: demo\ndescription: Demo skill\n---\n",
      );

      const ctx = {
        role: "worker" as const,
        agentId: "agent-skilltest",
        agentManager: "agent-mgr",
        parentBranch: "main",
        branchName: "agent/agent-skilltest",
        worktreePath: join(tempDir, "wt"),
        rootRepoPath: tempDir,
        agentType: "worker",
      };
      const body = await buildAgentRoleBody(ctx);
      expect(body).toContain("## Skills (read-on-demand workflow guides)");
      expect(body).toContain("### demo");
      expect(body).toContain("description: Demo skill");
    } finally {
      resetUserHome();
    }
  });

  test("buildAgentRoleBody integration: no Skills header when the skills dir is absent", async () => {
    const { buildAgentRoleBody } = await import("./agent-instructions-shared");
    try {
      // Fake home WITHOUT a .claude/skills dir.
      const fakeHome = join(tempDir, "home-noskills");
      await mkdir(join(fakeHome, ".itsybitsy"), { recursive: true });
      setUserHome(fakeHome);
      await (await import("./agent-types")).ensureAgentTypesDir();

      const ctx = {
        role: "worker" as const,
        agentId: "agent-noskill",
        agentManager: "agent-mgr",
        parentBranch: "main",
        branchName: "agent/agent-noskill",
        worktreePath: join(tempDir, "wt"),
        rootRepoPath: tempDir,
        agentType: "worker",
      };
      const body = await buildAgentRoleBody(ctx);
      expect(body).not.toContain("## Skills (read-on-demand workflow guides)");
    } finally {
      resetUserHome();
    }
  });
});
