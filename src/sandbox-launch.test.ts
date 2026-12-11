/**
 * Unit tests for src/sandbox-launch.ts — the CLI-agnostic sandbox launch
 * primitives shared by the per-repo launcher (ib-commands.ts) and the system
 * coordinator launcher (coordinator.ts / sandbox-system-launch). These assert the
 * subprocess-gate refusals, the shell-quoting of the exec prefix, and the two
 * proxy-preamble modes (per-agent meta persist vs @system pid-file only).
 */

import { test, expect, describe } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SandboxCommandRunner,
  resolveSandboxExecPath,
  sandboxDefinitionArgs,
  sandboxExecShellPrefix,
  lintSandboxProfile,
  sandboxProxyScriptPreamble,
} from "./sandbox-launch";

/** A scripted runner: matches an argv shape to a fixed result, else exit 0/empty. */
function makeRunner(
  handler: (cmd: string[]) => { stdout?: string; stderr?: string; exitCode?: number } | undefined,
): SandboxCommandRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(cmd: string[]) {
      calls.push(cmd);
      const r = handler(cmd) ?? {};
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? 0 };
    },
  };
}

describe("resolveSandboxExecPath", () => {
  test("throws on a non-darwin platform (Seatbelt is macOS-only)", async () => {
    const runner = makeRunner(() => ({ stdout: "/usr/bin/sandbox-exec", exitCode: 0 }));
    await expect(resolveSandboxExecPath(runner, { platform: "linux" })).rejects.toThrow(
      /Seatbelt requires macOS \(current platform: linux\)/,
    );
    // The platform gate short-circuits before probing `which`.
    expect(runner.calls.length).toBe(0);
  });

  test("throws when `which sandbox-exec` fails or returns nothing", async () => {
    const missing = makeRunner((cmd) =>
      cmd[0] === "which" ? { stdout: "", exitCode: 1 } : undefined,
    );
    await expect(resolveSandboxExecPath(missing, { platform: "darwin" })).rejects.toThrow(
      /sandbox-exec not found \(macOS only\)/,
    );
    // exit 0 but empty stdout is also a failure.
    const empty = makeRunner((cmd) => (cmd[0] === "which" ? { stdout: "  \n", exitCode: 0 } : undefined));
    await expect(resolveSandboxExecPath(empty, { platform: "darwin" })).rejects.toThrow(
      /sandbox-exec not found/,
    );
  });

  test("returns the first line of `which` stdout on success", async () => {
    const runner = makeRunner((cmd) =>
      cmd[0] === "which" && cmd[1] === "sandbox-exec"
        ? { stdout: "/usr/bin/sandbox-exec\n/other\n", exitCode: 0 }
        : undefined,
    );
    expect(await resolveSandboxExecPath(runner, { platform: "darwin" })).toBe("/usr/bin/sandbox-exec");
    expect(runner.calls[0]).toEqual(["which", "sandbox-exec"]);
  });
});

describe("sandboxDefinitionArgs", () => {
  test("expands a parameter map into -D key=value argv pairs", () => {
    expect(sandboxDefinitionArgs({ AGENTDIR: "/a", WORKTREE: "/w" })).toEqual([
      "-D", "AGENTDIR=/a",
      "-D", "WORKTREE=/w",
    ]);
  });

  test("empty map → no args", () => {
    expect(sandboxDefinitionArgs({})).toEqual([]);
  });
});

describe("sandboxExecShellPrefix", () => {
  test("defaults to the safe absolute /usr/bin/sandbox-exec (never a bare PATH lookup), no trailing space", () => {
    const prefix = sandboxExecShellPrefix("/tmp/a b/sandbox.sb", { AGENTDIR: "/x y", WORKTREE: "/w" });
    expect(prefix).toBe("'/usr/bin/sandbox-exec' -f '/tmp/a b/sandbox.sb' -D 'AGENTDIR=/x y' -D 'WORKTREE=/w'");
    expect(prefix.endsWith(" ")).toBe(false);
    // Never emits a bare `sandbox-exec` token that would re-resolve PATH.
    expect(prefix.startsWith("sandbox-exec ")).toBe(false);
  });

  test("empty parameter map → just the exec + -f profile, no trailing space", () => {
    expect(sandboxExecShellPrefix("/tmp/sandbox.sb", {})).toBe("'/usr/bin/sandbox-exec' -f '/tmp/sandbox.sb'");
  });

  test("threads the resolved sandbox-exec path so the LINTED binary is the one launched (path with spaces)", () => {
    // Manager finding: resolveSandboxExecPath returns an absolute path; that exact
    // path must appear (shell-quoted) in the emitted launch — not a bare re-resolved
    // `sandbox-exec`. A path with a space proves the quoting keeps it one argument.
    const execPath = "/opt/my sandbox/sandbox-exec";
    const prefix = sandboxExecShellPrefix("/tmp/p.sb", { AGENTDIR: "/a" }, execPath);
    expect(prefix).toBe("'/opt/my sandbox/sandbox-exec' -f '/tmp/p.sb' -D 'AGENTDIR=/a'");
    // The exact linted path leads the launch, shell-quoted as a single token.
    expect(prefix.startsWith("'/opt/my sandbox/sandbox-exec' ")).toBe(true);
  });

  test("rejects an empty or non-absolute sandbox-exec path (never a bare PATH lookup)", () => {
    expect(() => sandboxExecShellPrefix("/tmp/p.sb", {}, "")).toThrow(/requires an absolute sandbox-exec path/);
    expect(() => sandboxExecShellPrefix("/tmp/p.sb", {}, "sandbox-exec")).toThrow(
      /requires an absolute sandbox-exec path/,
    );
    expect(() => sandboxExecShellPrefix("/tmp/p.sb", {}, "./sandbox-exec")).toThrow(
      /requires an absolute sandbox-exec path/,
    );
  });
});

describe("lintSandboxProfile", () => {
  test("resolves when `sandbox-exec … /usr/bin/true` exits 0", async () => {
    const runner = makeRunner((cmd) => (cmd[0] === "/usr/bin/sandbox-exec" ? { exitCode: 0 } : undefined));
    await expect(
      lintSandboxProfile(runner, "/usr/bin/sandbox-exec", "/tmp/p.sb", { AGENTDIR: "/a" }),
    ).resolves.toBeUndefined();
    // The lint invokes sandbox-exec with -f <profile>, the -D pairs, and /usr/bin/true.
    expect(runner.calls[0]).toEqual([
      "/usr/bin/sandbox-exec", "-f", "/tmp/p.sb", "-D", "AGENTDIR=/a", "/usr/bin/true",
    ]);
  });

  test("throws with the compile error on a nonzero exit", async () => {
    const runner = makeRunner((cmd) =>
      cmd[0] === "/usr/bin/sandbox-exec" ? { stderr: "syntax error near (", exitCode: 1 } : undefined,
    );
    await expect(
      lintSandboxProfile(runner, "/usr/bin/sandbox-exec", "/tmp/p.sb", {}),
    ).rejects.toThrow(/sandbox\.sb failed to compile: syntax error near \(/);
  });
});

describe("sandboxProxyScriptPreamble", () => {
  test("launcher exit verifies a substituted proxy PID through the guarded helper", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "ib-proxy-exit-"));
    const trace = join(agentDir, "trace");
    try {
      const preamble = sandboxProxyScriptPreamble({ agentDir, port: 41999, persistPidToMeta: false });
      const script = `
        log() { printf '%s\\n' "$1"; }
        kill() { printf '%s\\n' raw-signal >> "$TRACE"; }
        ib() {
          if [[ "$1" == sandbox-proxy-launch ]]; then
            printf '%s\\n' 301 > "$PROXY_PID_FILE"
            return 0
          fi
          printf '%s\\n' "$@" >> "$TRACE"
          return 1
        }
        ${preamble}
        printf '%s\\n' 302 > "$PROXY_PID_FILE"
      `;
      const result = Bun.spawnSync(["/bin/bash", "-c", script], { env: { ...process.env, TRACE: trace } });
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(trace).text()).toBe([
        "sandbox-proxy-stop", "--pid", "302", "--port", "41999", "--domains", join(agentDir, "sandbox-domains.txt"),
        "--log", join(agentDir, "sandbox-proxy.log"), "--agent-log", join(agentDir, "agent.log"),
        "--pid-file", join(agentDir, "sandbox-proxy.pid"), "--ready-file", join(agentDir, "sandbox-proxy.ready"), "",
      ].join("\n"));
      expect(result.stdout.toString()).toContain("sandbox proxy cleanup refused for pid 302");
      expect(await Bun.file(join(agentDir, "sandbox-proxy.pid")).exists()).toBe(false);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  });

  test("persistPidToMeta:true (default) emits the ib write-proxy-pid line + proxy exports", () => {
    const preamble = sandboxProxyScriptPreamble({ agentDir: "/agents/x", port: 41999, agentId: "agent-x" });
    // Proxy boot + port + exports.
    expect(preamble).toContain("PROXY_PORT=41999");
    expect(preamble).toContain("ib sandbox-proxy-launch --port \"$PROXY_PORT\"");
    expect(preamble).toContain("--domains '/agents/x/sandbox-domains.txt'");
    // Proxy connection-attempt logging: full record → sandbox-proxy.log,
    // allowlist-denied → agent.log (fed to the DENIALS pane).
    expect(preamble).toContain("--log '/agents/x/sandbox-proxy.log'");
    expect(preamble).toContain("--agent-log '/agents/x/agent.log'");
    expect(preamble).toContain("trap cleanup_sandbox_proxy EXIT");
    expect(preamble).toContain('export http_proxy="http://localhost:$PROXY_PORT"');
    // The per-agent meta persist lines.
    expect(preamble).toContain('PROXY_PID=$(cat "$PROXY_PID_FILE")');
    expect(preamble).toContain("ib write-proxy-pid 'agent-x' \"$PROXY_PID\" \"$PROXY_PORT\"");
  });

  test("persistPidToMeta:false (the @system coordinator) omits write-proxy-pid but keeps the proxy + exports", () => {
    const preamble = sandboxProxyScriptPreamble({ agentDir: "/coord/home", port: 42000, persistPidToMeta: false });
    expect(preamble).toContain("PROXY_PORT=42000");
    expect(preamble).toContain("ib sandbox-proxy-launch --port \"$PROXY_PORT\"");
    expect(preamble).toContain("trap cleanup_sandbox_proxy EXIT");
    expect(preamble).toContain('export https_proxy="$http_proxy"');
    // No meta persist: neither the write-proxy-pid call nor the PROXY_PID read.
    expect(preamble).not.toContain("write-proxy-pid");
    expect(preamble).not.toContain('PROXY_PID=$(cat "$PROXY_PID_FILE")');
    // The pid still lands in the --pid-file for the coordinator to read.
    expect(preamble).toContain("--pid-file \"$PROXY_PID_FILE\"");
  });

  test.each([
    { label: "per-agent", opts: { agentDir: "/agents/x", port: 41999, agentId: "agent-x" } },
    { label: "@system coordinator", opts: { agentDir: "/coord/home", port: 42000, persistPidToMeta: false } },
  ])("$label: echoes the sandbox-enabled banner after the proxy exports", ({ opts }) => {
    const preamble = sandboxProxyScriptPreamble(opts);
    const banner = 'echo "itsybitsy sandbox ENABLED: this agent runs inside the itsybitsy macOS Seatbelt sandbox; ' +
      'network goes only through its proxy (pid $(cat "$PROXY_PID_FILE" 2>/dev/null), localhost:$PROXY_PORT)."';
    const confined = 'echo "Any yolo, bypass-permissions or full-access mode the CLI reports below is still confined by this sandbox."';
    expect(preamble).toContain(banner);
    expect(preamble).toContain(confined);
    // Printed only once the proxy launched (a failed launch exits before it).
    expect(preamble.indexOf(banner)).toBeGreaterThan(preamble.indexOf('export NO_PROXY="$no_proxy"'));
  });

  test("the banner renders the proxy pid and port when the preamble runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-banner-"));
    try {
      await mkdir(join(dir, "bin"));
      // A stand-in `ib` that writes the pid file as sandbox-proxy-launch does.
      const fakeIb = join(dir, "bin", "ib");
      await Bun.write(fakeIb, [
        "#!/bin/bash",
        'while [[ $# -gt 0 ]]; do',
        '  if [[ "$1" == "--pid-file" ]]; then echo 4242 > "$2"; echo 4242; fi',
        "  shift",
        "done",
        "",
      ].join("\n"));
      await chmod(fakeIb, 0o755);
      // `kill() { :; }` + `trap - EXIT`: the preamble's EXIT cleanup must never
      // signal whatever real process happens to own the fake pid.
      const script = 'log() { :; }\nkill() { :; }\n' +
        sandboxProxyScriptPreamble({ agentDir: dir, port: 41999, persistPidToMeta: false }) +
        "trap - EXIT\n";
      const proc = Bun.spawn(["/bin/bash", "-c", script], {
        env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout.split("\n")).toEqual([
        "4242",
        "itsybitsy sandbox ENABLED: this agent runs inside the itsybitsy macOS Seatbelt sandbox; " +
          "network goes only through its proxy (pid 4242, localhost:41999).",
        "Any yolo, bypass-permissions or full-access mode the CLI reports below is still confined by this sandbox.",
        "",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws when persistPidToMeta is true but no agentId is supplied", () => {
    expect(() => sandboxProxyScriptPreamble({ agentDir: "/x", port: 1 })).toThrow(
      /requires agentId when persistPidToMeta is true/,
    );
  });

  test("package tools inherit the configured sandbox SSH wrapper and explicit SSH settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox ssh "));
    const wrapper = join(dir, ".itsybitsy", "ssh", "git-ssh");
    const config = join(dir, ".gitconfig");
    try {
      await mkdir(join(dir, ".itsybitsy", "ssh"), { recursive: true });
      await Bun.write(wrapper, "#!/bin/sh\necho sandbox-wrapper\n");
      await chmod(wrapper, 0o755);
      // Run the launch preamble with a stub proxy, then inspect the environment
      // from a child shell, as a package resolver would.
      const script = "ib() { :; }\n" +
        sandboxProxyScriptPreamble({ agentDir: dir, port: 41999, persistPidToMeta: false }) +
        `/bin/sh -c 'if [ -n "$GIT_SSH_COMMAND" ]; then /bin/sh -c "$GIT_SSH_COMMAND"; else echo "ssh=$GIT_SSH"; fi'`;
      async function check(extraEnv: Record<string, string> = {}) {
        const proc = Bun.spawn(["/bin/bash", "-c", script], {
          cwd: dir,
          env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", ...extraEnv },
          stdout: "pipe", stderr: "pipe",
        });
        const output = await new Response(proc.stdout).text();
        expect(await proc.exited).toBe(0);
        return output.trimEnd().split("\n").at(-1);
      }
      await Bun.write(config, `[core]\n\tsshCommand = ${wrapper}\n`);
      expect(await check()).toBe("sandbox-wrapper");
      expect(await check({ GIT_SSH_COMMAND: "echo user-command" })).toBe("user-command");
      expect(await check({ GIT_SSH: "/path/to/user-ssh" })).toBe("ssh=/path/to/user-ssh");
      await Bun.write(config, "[core]\n\tsshCommand = ssh -i other-key\n");
      expect(await check()).toBe("ssh=");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("agentId may be omitted when persistPidToMeta is false", () => {
    expect(() => sandboxProxyScriptPreamble({ agentDir: "/x", port: 1, persistPidToMeta: false })).not.toThrow();
  });
});
