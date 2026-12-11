import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import {
  buildCodexLaunchArgs,
  assertSupportedCoordinatorCodexVersion,
  preflightCoordinatorCodexConfig,
  isCodexSafeBinaryPath,
  renderCodexHookFlagPayload,
  renderCodexPermissionProfileOverrides,
  CODEX_PERMISSION_PROFILE,
  CODEX_REGISTERED_EVENTS,
  SYSTEM_CODEX_REGISTERED_EVENTS,
  DEFAULT_CODEX_HOOK_TIMEOUT_SECS,
  FUGU_CODEX_CONFIG_OVERRIDES,
} from "./codex-config";
import { setCoordinatorHome, resetCoordinatorHome } from "./coordinator";
import { setUserHome, resetUserHome } from "./home";
import { mockCoordinatorCodexConfig } from "./test-codex-config";

// Pin the coordinator-home to a stable, safe absolute path so assertions about
// the always-prepended `--add-dir <coordinatorHome>` pair are deterministic
// regardless of the real ~/.itsybitsy/ on the host. Real installs always
// resolve to a path under $HOME with no apostrophes/quotes/backslashes, so
// pinning to a hand-crafted safe path is fine for the well-formedness tests.
const FAKE_COORDINATOR_HOME = "/tmp/codex-config-test-home";

// The Library/Caches grant is derived from userHome() at call time, so pin the
// shared seam to a stable, shell-safe path for the same reason.
const FAKE_HOME = "/tmp/codex-config-test-home-dir";
const FAKE_LIBRARY_CACHES = `${FAKE_HOME}/Library/Caches`;

test("coordinator version preflight accepts supported stable releases", () => {
  expect(() => assertSupportedCoordinatorCodexVersion("codex-cli 0.165.0\n")).not.toThrow();
  expect(() => assertSupportedCoordinatorCodexVersion("codex-cli 0.174.0")).not.toThrow();
  for (const version of ["codex-cli 0.164.9", "codex-cli 0.174.0-alpha.1", "0.174.0", ""]) {
    expect(() => assertSupportedCoordinatorCodexVersion(version)).toThrow("stable Codex CLI 0.165.0");
  }
});

describe("Codex coordinator hook admission", () => {
  const executable = "/opt/test/bin/codex";
  const cwd = "/tmp/checkout";
  const repo = {
    agentId: "repo", ibBinaryPath: "/opt/test/bin/ib", agentDir: "/tmp/repo-agent", repoCwd: cwd,
    repoLaunchId: "019e7b21-cb7d-7f23-8674-11036ed141ef",
  };

  test("pins OpenAI for a codex coordinator and trusts exact enabled handlers in one CLI layer", async () => {
    const { args } = buildCodexLaunchArgs({ ...repo, cli: "codex" });
    expect(args).toEqual(expect.arrayContaining([
      'model_provider="openai"', 'openai_base_url=""', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
      "features.plugins=false", "check_for_update_on_startup=false", "--no-daemon",
    ]));
    const state = args.find(arg => arg.startsWith("hooks.state="))!;
    const { hooks } = Bun.TOML.parse(state) as { hooks: { state: Record<string, unknown> } };
    expect(hooks.state["/<session-flags>/config.toml:pre_tool_use:0:0"]).toMatchObject({
      enabled: true, trusted_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
    const methods: string[] = [];
    await preflightCoordinatorCodexConfig(executable, cwd, args, (command, options) => {
      expect(options?.cwd).toBe(cwd);
      expect(options?.env?.HOME).toBe(FAKE_HOME);
      expect(options?.env?.OPENAI_BASE_URL).toBeUndefined();
      expect(command).not.toContain("--dangerously-bypass-hook-trust");
      return mockCoordinatorCodexConfig(command, cwd, (method, reply) => {
        methods.push(method);
        return reply;
      });
    });
    expect(methods).toEqual(["initialize", "configRequirements/read", "config/read", "hooks/list"]);
  });

  test("verifies the system coordinator's background model request hook", async () => {
    const { args } = buildCodexLaunchArgs({
      agentId: "@system", ibBinaryPath: repo.ibBinaryPath, agentDir: FAKE_COORDINATOR_HOME, cli: "codex",
    });
    const hook = args.find(arg => arg.startsWith("hooks.PreModelRequest="))!;
    expect(Bun.TOML.parse(hook)).toEqual({
      hooks: { PreModelRequest: [{ hooks: [{
        type: "command", command: "'/opt/test/bin/ib' hooks codex-pre-model-request @system",
        timeout: DEFAULT_CODEX_HOOK_TIMEOUT_SECS, async: true,
      }] }] },
    });
    const state = args.find(arg => arg.startsWith("hooks.state="))!;
    const { hooks } = Bun.TOML.parse(state) as { hooks: { state: Record<string, unknown> } };
    // Codex 0.165.0 hooks/list reports this currentHash for the declaration above,
    // without any supplied trust state.
    expect(hooks.state["/<session-flags>/config.toml:pre_model_request:0:0"]).toEqual({
      enabled: true,
      trusted_hash: "sha256:217a92acdf218e77db1a9ee0dd18c88698429591ae0d5984231fb65ffa9c0785",
    });
    for (const input of [repo, { agentId: "worker", agentDir: repo.agentDir, ibBinaryPath: repo.ibBinaryPath }]) {
      expect(buildCodexLaunchArgs(input).args.some(arg => arg.startsWith("hooks.PreModelRequest="))).toBe(false);
    }
    const spawn = (command: string[]) => mockCoordinatorCodexConfig(command, FAKE_COORDINATOR_HOME);
    await preflightCoordinatorCodexConfig(executable, FAKE_COORDINATOR_HOME, args, spawn, SYSTEM_CODEX_REGISTERED_EVENTS);
    const synchronous = args.map(arg => arg === hook ? arg.replace("async=true", "async=false") : arg);
    await expect(preflightCoordinatorCodexConfig(
      executable, FAKE_COORDINATOR_HOME, synchronous, spawn, SYSTEM_CODEX_REGISTERED_EVENTS,
    )).rejects.toThrow("generated Codex PreModelRequest hook");
  });

  test.each([
    ["managed hooks", { allowManagedHooksOnly: true }, "managed hook requirements"],
    ["managed plugin discovery", { featureRequirements: { plugins: true } }, "requires Codex plugins"],
    ["managed provider", { modelProvider: "other" }, "requires a different model provider"],
  ])("refuses %s before listing hooks", async (_name, requirements, error) => {
    const { args } = buildCodexLaunchArgs({ ...repo, cli: "codex" });
    const methods: string[] = [];
    await expect(preflightCoordinatorCodexConfig(executable, cwd, args, (command) =>
      mockCoordinatorCodexConfig(command, cwd, (method, reply) => {
        methods.push(method);
        return method === "configRequirements/read" ? { requirements } : reply;
      }),
    )).rejects.toThrow(error);
    expect(methods).toEqual(["initialize", "configRequirements/read"]);
  });

  test.each([
    ["missing", null, "did not register the generated PreToolUse"],
    ["disabled", { enabled: false }, "generated Codex PreToolUse hook is disabled"],
    ["modified", { command: "/usr/bin/false" }, "does not match its coordinator declaration"],
    ["asynchronous", { async: true }, "does not match its coordinator declaration"],
  ])("refuses a %s generated PreToolUse handler", async (_name, override, error) => {
    const { args } = buildCodexLaunchArgs({ ...repo, cli: "codex" });
    await expect(preflightCoordinatorCodexConfig(executable, cwd, args, (command) =>
      mockCoordinatorCodexConfig(command, cwd, (method, reply) => {
        if (method !== "hooks/list") return reply;
        const [entry] = reply.data as [{ hooks: Record<string, unknown>[] }];
        const [preToolUse, ...other] = entry.hooks;
        return { data: [{ ...entry, hooks: override ? [{ ...preToolUse, ...override }, ...other] : other }] };
      }),
    )).rejects.toThrow(error);
  });

  test.each(["user", "project", "system"])("refuses an enabled %s hook and allows reviewed disabled ordinary hooks", async (source) => {
    const { args } = buildCodexLaunchArgs({ ...repo, cli: "codex" });
    const spawn = (enabled: boolean, trustStatus = "trusted") => (command: string[]) => mockCoordinatorCodexConfig(command, cwd, (method, reply) => {
      if (method !== "hooks/list") return reply;
      const [entry] = reply.data as [{ hooks: Record<string, unknown>[] }];
      const unrelated = { key: "other", enabled, trustStatus, isManaged: source === "system", source, sourcePath: "/tmp/hooks.json" };
      return { data: [{ ...entry, hooks: [...entry.hooks, unrelated] }] };
    });
    await expect(preflightCoordinatorCodexConfig(executable, cwd, args, spawn(true))).rejects.toThrow("unexpected enabled Codex hook");
    if (source !== "system") {
      await preflightCoordinatorCodexConfig(executable, cwd, args, spawn(false));
      await expect(preflightCoordinatorCodexConfig(executable, cwd, args, spawn(false, "untrusted"))).rejects.toThrow("unreviewed disabled Codex hook");
    }
  });
});

// Pin process.platform to "darwin" for the positional-argv tests. The
// Library/Caches grant only fires on macOS, so on Linux/Windows CI the args
// array would lack that pair and every `--add-dir`-position assertion would
// shift back. The non-darwin behavior gets its own dedicated test below.
const originalPlatform = process.platform;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

beforeEach(() => {
  setCoordinatorHome(FAKE_COORDINATOR_HOME);
  setUserHome(FAKE_HOME);
  setPlatform("darwin");
});
afterEach(() => {
  resetCoordinatorHome();
  resetUserHome();
  setPlatform(originalPlatform);
});

describe("FUGU_CODEX_CONFIG_OVERRIDES — Sakana tool-type guard", () => {
  test("keeps the Sakana provider block", () => {
    expect(FUGU_CODEX_CONFIG_OVERRIDES).toContain('model_provider="sakana"');
    expect(FUGU_CODEX_CONFIG_OVERRIDES).toContain(
      'model_providers.sakana.base_url="https://api.sakana.ai/v1"',
    );
    expect(FUGU_CODEX_CONFIG_OVERRIDES).toContain('model_providers.sakana.wire_api="responses"');
  });

  test("disables Codex's API-typed built-in tools (image_generation + web_search)", () => {
    // Sakana's Responses API only accepts tool types `function` and `custom`;
    // Codex's default `image_generation` and `web_search` tools use other API
    // types and abort the whole request. These exact `-c` payloads (verified
    // against codex-cli 0.141.0) turn both off. See the comment in codex-config.ts.
    expect(FUGU_CODEX_CONFIG_OVERRIDES).toContain("features.image_generation=false");
    expect(FUGU_CODEX_CONFIG_OVERRIDES).toContain('web_search="disabled"');
  });
});

describe("isCodexSafeBinaryPath", () => {
  test("accepts a normal absolute install path", () => {
    expect(isCodexSafeBinaryPath("/usr/local/bin/ib")).toBe(true);
    expect(isCodexSafeBinaryPath("/Users/alice/Developer/itsybitsy/ib")).toBe(true);
  });

  test("rejects apostrophes (would close the shell single-quoted arg)", () => {
    expect(isCodexSafeBinaryPath("/Users/o'malley/bin/ib")).toBe(false);
  });

  test("rejects double quotes (would corrupt the TOML string literal)", () => {
    expect(isCodexSafeBinaryPath('/some/"weird"/path/ib')).toBe(false);
  });

  test("rejects backslashes (would escape inside the TOML string)", () => {
    expect(isCodexSafeBinaryPath("/some/back\\slash/ib")).toBe(false);
  });

  test("rejects control characters", () => {
    expect(isCodexSafeBinaryPath("/path/with\nnewline/ib")).toBe(false);
    expect(isCodexSafeBinaryPath("/path/with\ttab/ib")).toBe(false);
    expect(isCodexSafeBinaryPath("/path/with\x00null/ib")).toBe(false);
    expect(isCodexSafeBinaryPath("/path/with\x7fdel/ib")).toBe(false);
  });

  test("rejects empty / non-string inputs", () => {
    expect(isCodexSafeBinaryPath("")).toBe(false);
    // @ts-expect-error — test runtime guard against non-strings
    expect(isCodexSafeBinaryPath(undefined)).toBe(false);
    // @ts-expect-error — test runtime guard against non-strings
    expect(isCodexSafeBinaryPath(null)).toBe(false);
  });
});

describe("renderCodexHookFlagPayload", () => {
  test("system PreToolUse uses a quoted absolute dispatcher and falls back to Codex exit 2", async () => {
    const path = "/missing fixture/ib";
    const flag = renderCodexHookFlagPayload("PreToolUse", path, "@system", 30);
    const parsed = Bun.TOML.parse(flag) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    const command = parsed.hooks.PreToolUse[0]!.hooks[0]!.command;
    expect(command).toBe("'/missing fixture/ib' hooks codex-pre-tool-use @system || exit 2");
    const proc = Bun.spawn(["/bin/bash", "-c", command], { stderr: "ignore" });
    expect(await proc.exited).toBe(2);
  });

  test("emits a single hooks.<Event>=[...] payload with the right event name", () => {
    const out = renderCodexHookFlagPayload("PreToolUse", "/usr/local/bin/ib", "agent-abc123", 30);
    expect(out.startsWith("hooks.PreToolUse=[")).toBe(true);
  });

  test("interpolates the dispatcher command for each event", () => {
    const pre = renderCodexHookFlagPayload("PreToolUse", "/bin/ib", "agent-abc123", 30);
    expect(pre).toContain('command="/bin/ib hooks codex-pre-tool-use agent-abc123"');

    const ss = renderCodexHookFlagPayload("SessionStart", "/bin/ib", "agent-abc123", 30);
    expect(ss).toContain('command="/bin/ib hooks codex-session-start agent-abc123"');

    const prompt = renderCodexHookFlagPayload("UserPromptSubmit", "/bin/ib", "agent-abc123", 30);
    expect(prompt).toBe(
      'hooks.UserPromptSubmit=[{matcher=".*",hooks=[{type="command",command="/bin/ib hooks codex-user-prompt-submit agent-abc123",timeout=30}]}]',
    );

    const stop = renderCodexHookFlagPayload("Stop", "/bin/ib", "agent-abc123", 30);
    expect(stop).toContain('command="/bin/ib hooks codex-stop agent-abc123"');
  });

  test("includes the matcher and timeout fields", () => {
    const out = renderCodexHookFlagPayload("PreToolUse", "/bin/ib", "agent-abc123", 42);
    expect(out).toContain('matcher=".*"');
    expect(out).toContain("timeout=42");
    expect(out).toContain('type="command"');
  });

  test("only SessionStart turns off codex's additionalContext cap (it carries the role text)", () => {
    expect(renderCodexHookFlagPayload("SessionStart", "/bin/ib", "agent-abc123", 30)).toBe(
      'hooks.SessionStart=[{matcher=".*",hooks=[{type="command",command="/bin/ib hooks codex-session-start agent-abc123",timeout=30,additionalContextLimit=0}]}]',
    );
    expect(renderCodexHookFlagPayload("PreToolUse", "/bin/ib", "agent-abc123", 30)).not.toContain("additionalContextLimit");
    expect(renderCodexHookFlagPayload("Stop", "/bin/ib", "agent-abc123", 30)).not.toContain("additionalContextLimit");
  });
});

describe("buildCodexLaunchArgs — well-formedness", () => {
  test("emits exactly one '-c' flag per registered event in stable order", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    // Every codex spawn ALWAYS prepends `--add-dir <coordinatorHome>` so the
    // agent can write to centralized state under ~/.itsybitsy/ (per-agent
    // outboxes, team channels, teams.json) under `-s workspace-write`.
    // Immediately after comes `--add-dir <home>/Library/Caches` so macOS
    // toolchains (SwiftPM, xcodebuild, etc.) can write their per-user caches.
    // Skip both leading pairs, then verify the -c flags alternate as before.
    expect(args[0]).toBe("--add-dir");
    expect(args[1]).toBe(FAKE_COORDINATOR_HOME);
    expect(args[2]).toBe("--add-dir");
    expect(args[3]).toBe(FAKE_LIBRARY_CACHES);
    const flags = args.slice(4);
    // flags alternates: -c, payload, -c, payload, ... The trailing pairs
    // beyond the hook events are the 5 always-on flags:
    //   features.multi_agent, sandbox_workspace_write.network_access,
    //   log_dir, tui.show_tooltips, tui.status_line.
    // The final element is the valueless `--no-alt-screen` flag (no pair).
    expect(flags.length).toBe(CODEX_REGISTERED_EVENTS.length * 2 + 11);
    expect(flags[flags.length - 1]).toBe("--no-alt-screen");
    for (let i = 0; i < flags.length - 1; i += 2) {
      expect(flags[i]).toBe("-c");
    }
    expect(flags[1]).toContain("hooks.PreToolUse=");
    expect(flags[3]).toContain("hooks.SessionStart=");
    expect(flags[5]).toContain("hooks.UserPromptSubmit=");
    expect(flags[7]).toContain("hooks.Stop=");
  });

  test("each hook payload contains <abs ib> and <agentId>", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    // Skip the leading `--add-dir <coordinatorHome>` AND `--add-dir
    // <Library/Caches>` pairs, then inspect the hook flag payloads. Only the
    // hook-flag payloads carry the dispatcher command — the trailing
    // multi_agent / log_dir / tui flags are intentionally agent-agnostic.
    const flags = args.slice(4);
    for (let i = 1; i < CODEX_REGISTERED_EVENTS.length * 2; i += 2) {
      const payload = flags[i]!;
      expect(payload).toContain("/usr/local/bin/ib hooks codex-");
      expect(payload).toContain("agent-abc123");
    }
  });

  test("uses the default timeout when none is supplied", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    // First hook payload is at args[5] (after the two leading --add-dir pairs:
    // coordinator-home and Library/Caches).
    expect(args[5]).toContain(`timeout=${DEFAULT_CODEX_HOOK_TIMEOUT_SECS}`);
  });

  test("honors a caller-supplied timeout", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
      timeoutSecs: 12,
    });
    // Skip the two leading --add-dir pairs (coordinator-home + Library/Caches),
    // then check the hook payloads. Only the hook-flag payloads carry a timeout
    // — the trailing multi_agent / log_dir / tui flags
    // have nothing to do with hooks.
    const flags = args.slice(4);
    for (let i = 1; i < CODEX_REGISTERED_EVENTS.length * 2; i += 2) {
      expect(flags[i]).toContain("timeout=12");
    }
  });

  test("prepends --add-dir pairs for extra writable roots", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
      extraWritableRoots: ["/repo/.git"],
    });
    // Stable order: always-on `--add-dir <coordinatorHome>` first (centralized
    // state), then `--add-dir <Library/Caches>` (macOS toolchain caches), then
    // any user-supplied extra roots, then the hook -c flags.
    expect(args[0]).toBe("--add-dir");
    expect(args[1]).toBe(FAKE_COORDINATOR_HOME);
    expect(args[2]).toBe("--add-dir");
    expect(args[3]).toBe(FAKE_LIBRARY_CACHES);
    expect(args[4]).toBe("--add-dir");
    expect(args[5]).toBe("/repo/.git");
    expect(args[6]).toBe("-c");
    expect(args[7]).toContain("hooks.PreToolUse=");
  });

  test("always prepends --add-dir <coordinatorHome> so codex can write to centralized state", () => {
    // The whole coordinator home is writable so codex agents can use `ib send`
    // (writes to per-agent outboxes under `agents/`), `ib send @<team>` (team
    // channels under `teams/`), and team membership commands (teams.json).
    // One root covers all three plus any future centralized state.
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    // Find the --add-dir pair pointing at the coordinator home — must be there
    // regardless of whether the caller supplied extraWritableRoots.
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--add-dir" && args[i + 1] === FAKE_COORDINATOR_HOME) {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
    // And it MUST appear even when no extraWritableRoots are supplied — the
    // central-state grant is unconditional.
    expect(foundAt).toBe(0);
  });

  test("always prepends --add-dir <home>/Library/Caches so macOS toolchains can write their caches", () => {
    // SwiftPM, xcodebuild's manifest loader, Homebrew helpers, and Xcode all
    // write to ~/Library/Caches BEFORE any -derivedDataPath redirection
    // applies — without this grant, even `xcodebuild build` aborts during
    // package resolution with EPERM on ~/Library/Caches/org.swift.swiftpm.
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--add-dir" && args[i + 1] === FAKE_LIBRARY_CACHES) {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
    // Must appear immediately after the coordinator-home pair (positions 2-3),
    // regardless of extraWritableRoots — the macOS-cache grant is unconditional.
    expect(foundAt).toBe(2);
  });

  test("rejects when $HOME resolves to a path with shell-unsafe chars (Library/Caches grant)", () => {
    // Library/Caches is derived from $HOME; the same shell/TOML safety check
    // that gates coordinator-home and the ib binary path must gate this too.
    setUserHome("/Users/o'malley");
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/var/agents/agent-abc",
      }),
    ).toThrow(/Unsafe Library\/Caches path/);
  });

  test("uses an absolute home-seam path for the Library/Caches grant", () => {
    // The empty-$HOME fallback semantics live in home.test.ts. This integration
    // test verifies that buildCodexLaunchArgs consumes the injected seam value
    // and never emits a relative Library/Caches grant.
    setUserHome("/tmp/codex-config-absolute-home");
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    // The Library/Caches --add-dir pair MUST be an absolute path.
    let found: string | undefined;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--add-dir" && args[i + 1]!.endsWith("/Library/Caches")) {
        found = args[i + 1];
        break;
      }
    }
    expect(found).toBeDefined();
    expect(found!.startsWith("/")).toBe(true);
    expect(found).toBe("/tmp/codex-config-absolute-home/Library/Caches");
    // Explicitly assert the regression: must NOT be the relative form.
    expect(found).not.toBe("Library/Caches");
  });

  test("skips the Library/Caches --add-dir on non-darwin platforms", () => {
    // ~/Library/Caches is a macOS-only convention. On Linux/Windows, pushing
    // it would be either noise (path never exists) or actively wrong (some
    // unrelated tool auto-creating it would silently grant write access).
    setPlatform("linux");
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    // Coordinator home is unconditional — verify it's still first.
    expect(args[0]).toBe("--add-dir");
    expect(args[1]).toBe(FAKE_COORDINATOR_HOME);
    // Library/Caches MUST NOT appear anywhere in the args on linux.
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--add-dir") {
        expect(args[i + 1]!.endsWith("/Library/Caches")).toBe(false);
      }
    }
    // And the next non-add-dir argv element should be a -c flag, not a
    // second --add-dir for Library/Caches.
    expect(args[2]).toBe("-c");
  });

  test("rejects when getCoordinatorHome resolves to a path with shell-unsafe chars", () => {
    // The defensive path-safety check on getCoordinatorHome() guards a path
    // like /Users/o'malley/.itsybitsy/ that would corrupt the shell quoting
    // around the inline `-c` payload. setCoordinatorHome lets us simulate.
    setCoordinatorHome("/Users/o'malley/.itsybitsy");
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/var/agents/agent-abc",
      }),
    ).toThrow(/Unsafe coordinator home/);
  });

  test("rejects unsafe extra writable roots", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/var/agents/agent-abc",
        extraWritableRoots: ["/Users/o'malley/repo/.git"],
      }),
    ).toThrow(/Unsafe extra writable root/);
  });

  test("rejects invalid timeouts (zero, negative, non-integer)", () => {
    const base = {
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    };
    expect(() => buildCodexLaunchArgs({ ...base, timeoutSecs: 0 })).toThrow();
    expect(() => buildCodexLaunchArgs({ ...base, timeoutSecs: -5 })).toThrow();
    expect(() => buildCodexLaunchArgs({ ...base, timeoutSecs: 3.5 })).toThrow();
  });

  test("payload body parses to a structure with the expected fields", () => {
    // We can't fully parse TOML inline, but the body shape is small enough
    // to verify the load-bearing fragments without a TOML parser. The Phase 2
    // spike captured this exact wire format and codex consumed it cleanly.
    const out = renderCodexHookFlagPayload("PreToolUse", "/bin/ib", "agent-abc", 30);
    expect(out).toMatch(/^hooks\.PreToolUse=\[\{matcher=".*?",hooks=\[\{type="command",command=".+?",timeout=\d+\}\]\}\]$/);
  });
});

test("forces system coordinator hooks and leaves normal Codex feature defaults alone", () => {
  const paths = { ibBinaryPath: "/usr/local/bin/ib", agentDir: "/var/agents/coordinator" };
  expect(buildCodexLaunchArgs({ ...paths, agentId: "@system" }).args).toContain("features.hooks=true");
  const worker = buildCodexLaunchArgs({ ...paths, agentId: "worker" }).args;
  expect(worker).not.toContain("features.hooks=true");
  expect(worker).not.toContain('web_search="disabled"');
  expect(worker).not.toContain("features.image_generation=false");
});

describe("buildCodexLaunchArgs — disables codex's native multi-agent feature", () => {
  test("appends `-c features.multi_agent=false` to the args array", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    // The flag pair must appear as two adjacent entries: the `-c` token,
    // then the literal TOML `features.multi_agent=false` payload.
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "-c" && args[i + 1] === "features.multi_agent=false") {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
  });

  test("does NOT pass commit_attribution via -c (rejected by codex CLI -c/--config)", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    expect(args.some((arg) => arg.includes("commit_attribution"))).toBe(false);
  });

  test("appends `-c sandbox_workspace_write.network_access=true` so codex agents can reach the network", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "-c" && args[i + 1] === "sandbox_workspace_write.network_access=true") {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
  });

  test("all five always-on flags appear regardless of timeout override", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
      timeoutSecs: 7,
    });
    expect(args).toContain("features.multi_agent=false");
    expect(args).toContain("sandbox_workspace_write.network_access=true");
    expect(args).toContain('log_dir="/var/agents/agent-abc123/codex"');
    expect(args).toContain("tui.show_tooltips=false");
    expect(args).toContain('tui.status_line=["model-with-reasoning","context-remaining","five-hour-limit","weekly-limit"]');
  });
});

describe("buildCodexLaunchArgs — permission profile (itsybitsy kernel sandbox off)", () => {
  // Real-shaped linked-worktree paths: Git names the admin dir itself
  // (`repo4`, not the agent id), and every path carries dots that a dotted
  // `-c` key would split on.
  const GIT_ROOTS = {
    gitDir: "/Users/me/src/my.repo/.git/worktrees/repo4",
    commonDir: "/Users/me/src/my.repo/.git",
  };
  const profileArgs = () => buildCodexLaunchArgs({
    ibBinaryPath: "/usr/local/bin/ib",
    agentId: "agent-abc123",
    agentDir: "/var/agents/agent-abc123",
    extraWritableRoots: [GIT_ROOTS.commonDir, "/Users/me/src/my.repo/.itsybitsy"],
    permissionProfileGitRoots: GIT_ROOTS,
  }).args;
  const configValues = (args: string[]) => args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
  const filesystemOverride = (args: string[]) =>
    configValues(args).filter((value) => value.startsWith(`permissions.${CODEX_PERMISSION_PROFILE}.filesystem=`));

  test("selects the profile, extends :workspace and enables network", () => {
    const values = configValues(profileArgs());
    expect(values).toContain(`default_permissions="${CODEX_PERMISSION_PROFILE}"`);
    expect(values).toContain(`permissions.${CODEX_PERMISSION_PROFILE}.extends=":workspace"`);
    expect(values).toContain(`permissions.${CODEX_PERMISSION_PROFILE}.network.enabled=true`);
  });

  test("grants the exact per-worktree gitdir and the common objects/refs/logs in ONE inline table", () => {
    const filesystem = filesystemOverride(profileArgs());
    expect(filesystem).toHaveLength(1);
    const value = filesystem[0]!.slice(filesystem[0]!.indexOf("=") + 1);
    // Parse the value as Codex does (TOML): the paths must stay whole keys, dots
    // and all, and the gitdir key must match Git's path byte for byte.
    const parsed = Bun.TOML.parse(`filesystem = ${value}`) as { filesystem: Record<string, string> };
    expect(parsed.filesystem).toEqual({
      "/Users/me/src/my.repo/.git/worktrees/repo4": "write",
      "/Users/me/src/my.repo/.git/objects": "write",
      "/Users/me/src/my.repo/.git/refs": "write",
      "/Users/me/src/my.repo/.git/logs": "write",
    });
    expect(Object.keys(parsed.filesystem)[0]).toBe(GIT_ROOTS.gitDir);
  });

  test("no path ever lands in a -c key (Codex splits keys on every '.')", () => {
    for (const value of renderCodexPermissionProfileOverrides(GIT_ROOTS)) {
      const key = value.slice(0, value.indexOf("="));
      expect(key).not.toContain("/");
      expect(key).toMatch(/^[A-Za-z0-9_.]+$/);
    }
  });

  test("drops the legacy sandbox_workspace_write key, which a selected profile ignores", () => {
    const args = profileArgs();
    expect(args.some((arg) => arg.startsWith("sandbox_workspace_write"))).toBe(false);
    expect(args).not.toContain("-s");
    expect(args).not.toContain("--sandbox");
  });

  test("keeps every existing --add-dir grant, hook and always-on flag", () => {
    const args = profileArgs();
    const addDirs = args.flatMap((arg, i) => (args[i - 1] === "--add-dir" ? [arg] : []));
    expect(addDirs).toEqual([
      FAKE_COORDINATOR_HOME,
      FAKE_LIBRARY_CACHES,
      GIT_ROOTS.commonDir,
      "/Users/me/src/my.repo/.itsybitsy",
    ]);
    for (const event of CODEX_REGISTERED_EVENTS) {
      expect(args.some((arg) => arg.startsWith(`hooks.${event}=`))).toBe(true);
    }
    expect(args).toContain("features.multi_agent=false");
    expect(args).toContain("--no-alt-screen");
  });

  test("without git roots the legacy network key stays and no profile is defined", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    expect(args).toContain("sandbox_workspace_write.network_access=true");
    expect(args.some((arg) => arg.includes("default_permissions") || arg.startsWith("permissions."))).toBe(false);
  });

  test("rejects a relative or quote-unsafe git dir instead of emitting a broken profile", () => {
    for (const gitRoots of [
      { gitDir: ".git/worktrees/repo4", commonDir: GIT_ROOTS.commonDir },
      { gitDir: GIT_ROOTS.gitDir, commonDir: "relative/.git" },
      { gitDir: "/Users/me/it's/.git/worktrees/repo4", commonDir: GIT_ROOTS.commonDir },
      { gitDir: GIT_ROOTS.gitDir, commonDir: '/Users/me/"q"/.git' },
    ]) {
      expect(() => renderCodexPermissionProfileOverrides(gitRoots)).toThrow(/Unsafe Git directory for the codex permission profile/);
    }
  });

  function renderedGrants(grants: Record<string, "read" | "write" | "deny">) {
    const overrides = renderCodexPermissionProfileOverrides(GIT_ROOTS, grants);
    const values = overrides.filter((value) => value.startsWith(`permissions.${CODEX_PERMISSION_PROFILE}.filesystem=`));
    expect(values).toHaveLength(1);
    return (Bun.TOML.parse(`filesystem=${values[0]!.split("=").slice(1).join("=")}`) as {
      filesystem: Record<string, string>;
    }).filesystem;
  }

  test("merges grants deterministically without duplicate TOML keys or upgrading reads", () => {
    const grants = {
      "/external/read only.with.dots": "read",
      "/external/write": "write",
      [GIT_ROOTS.gitDir]: "read",
      [`${GIT_ROOTS.commonDir}/objects`]: "write",
      [`${GIT_ROOTS.gitDir}/logs`]: "read",
    } as const;
    const parsed = renderedGrants(grants);
    expect(parsed["/external/read only.with.dots"]).toBe("read");
    expect(parsed["/external/write"]).toBe("write");
    expect(parsed[GIT_ROOTS.gitDir]).toBe("write");
    expect(parsed[`${GIT_ROOTS.gitDir}/logs`]).toBe("read");
    expect(renderCodexPermissionProfileOverrides(GIT_ROOTS, grants)).toEqual(
      renderCodexPermissionProfileOverrides(GIT_ROOTS, Object.fromEntries(Object.entries(grants).reverse())),
    );
  });

  test("exact and ancestor denies cannot be reopened by required Git writes", () => {
    const parsed = renderedGrants({
      [GIT_ROOTS.gitDir]: "deny",
      [GIT_ROOTS.commonDir]: "deny",
    });
    expect(parsed).toEqual({ [GIT_ROOTS.commonDir]: "deny", [GIT_ROOTS.gitDir]: "deny" });
    const globbed = renderedGrants({ [`${GIT_ROOTS.commonDir}/**`]: "deny" });
    expect(globbed).toEqual({ [`${GIT_ROOTS.commonDir}/**`]: "deny" });
  });

  test("rejects unsafe translated keys and invalid permission values", () => {
    for (const path of ["relative/path", "/unsafe'quote", '/unsafe"quote', "/unsafe\\slash", "/unsafe\nline", "/unsafe\x7f"]) {
      expect(() => renderedGrants({ [path]: "read" })).toThrow("Unsafe path for the codex permission profile");
    }
    expect(() => renderedGrants({ "/external": "execute" as "read" })).toThrow("Invalid codex path permission");
  });

  test("enabled-mode launch ignores translated grants, including invalid keys", () => {
    const input = { ibBinaryPath: "/usr/local/bin/ib", agentId: "agent-abc123", agentDir: "/var/agents/agent-abc123" };
    expect(buildCodexLaunchArgs({ ...input, permissionProfilePathGrants: { "unsafe'path": "read" } })).toEqual(buildCodexLaunchArgs(input));
  });
});

describe("buildCodexLaunchArgs — model_reasoning_effort override", () => {
  test("appends `-c model_reasoning_effort=\"<level>\"` for each mapped codex level", () => {
    for (const level of ["low", "medium", "high"]) {
      const { args } = buildCodexLaunchArgs({
        ibBinaryPath: "/usr/local/bin/ib",
        agentId: "agent-abc123",
        agentDir: "/var/agents/agent-abc123",
        effort: level,
      });
      // The flag pair must appear as two adjacent entries: the `-c` token, then
      // the TOML string-literal payload.
      let foundAt = -1;
      for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === "-c" && args[i + 1] === `model_reasoning_effort="${level}"`) {
          foundAt = i;
          break;
        }
      }
      expect(foundAt).toBeGreaterThanOrEqual(0);
    }
  });

  test("emits no model_reasoning_effort flag when effort is absent", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    expect(args.some((a) => a.startsWith("model_reasoning_effort="))).toBe(false);
  });

  test("rejects an unmapped itsybitsy level (must be mapped to the codex subset first)", () => {
    // xhigh / max are itsybitsy levels codex doesn't understand — buildCodexLaunchArgs
    // is a defensive gate: the caller must map via mapEffortForCodex() beforehand.
    for (const bad of ["xhigh", "max", "extreme", 'high"; rm -rf /']) {
      expect(() =>
        buildCodexLaunchArgs({
          ibBinaryPath: "/usr/local/bin/ib",
          agentId: "agent-abc123",
          agentDir: "/var/agents/agent-abc123",
          effort: bad,
        }),
      ).toThrow(/Invalid codex reasoning effort/);
    }
  });
});

describe("buildCodexLaunchArgs — log_dir and tui.show_tooltips flags", () => {
  test("appends `-c log_dir=\"<agentDir>/codex\"` so codex logs land in the agent dir", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/Users/me/work/.itsybitsy/agents/agent-abc123",
    });
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (
        args[i] === "-c" &&
        args[i + 1] === 'log_dir="/Users/me/work/.itsybitsy/agents/agent-abc123/codex"'
      ) {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
  });

  test("the log_dir value ends with `/codex` (the substring the manager asked for)", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/bin/ib",
      agentId: "agent-abc",
      agentDir: "/var/agents/agent-abc",
    });
    const logDirFlag = args.find((a) => a.startsWith("log_dir="));
    expect(logDirFlag).toBeDefined();
    expect(logDirFlag).toContain("codex");
    expect(logDirFlag!.endsWith('/codex"')).toBe(true);
  });

  test("appends `-c tui.show_tooltips=false` so the welcome onboarding tips stay off", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "-c" && args[i + 1] === "tui.show_tooltips=false") {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
  });

  test("passes the bare `--no-alt-screen` flag exactly once so tmux keeps scrollback", () => {
    // codex >= 0.158.0 defaults to the alternate screen, where tmux keeps no
    // history (`#{alternate_on}`=1, `#{history_size}`=0). itsybitsy reads
    // scrollback via `tmux capture-pane -J -S -`, so the flag must stay. It is
    // a valueless flag — never a `-c` pair.
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    expect(args.filter((a) => a === "--no-alt-screen")).toHaveLength(1);
    const at = args.indexOf("--no-alt-screen");
    expect(args[at - 1]).not.toBe("-c");
  });

  test("appends `-c tui.status_line=[...]` with Codex context and limit usage items", () => {
    const { args } = buildCodexLaunchArgs({
      ibBinaryPath: "/usr/local/bin/ib",
      agentId: "agent-abc123",
      agentDir: "/var/agents/agent-abc123",
    });
    let foundAt = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (
        args[i] === "-c" &&
        args[i + 1] === 'tui.status_line=["model-with-reasoning","context-remaining","five-hour-limit","weekly-limit"]'
      ) {
        foundAt = i;
        break;
      }
    }
    expect(foundAt).toBeGreaterThanOrEqual(0);
  });

  test("rejects agentDir containing an apostrophe (would close the shell quoting)", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/Users/o'malley/agents/agent-abc",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects agentDir containing a double quote (would corrupt the TOML string)", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: '/Users/who"ah/agents/agent-abc',
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects agentDir containing a backslash", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/Users/back\\slash/agents/agent-abc",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects agentDir containing a control character (newline)", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "/Users/new\nline/agents/agent-abc",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });

  test("rejects an empty agentDir", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc",
        agentDir: "",
      }),
    ).toThrow(/Unsafe agent directory path/);
  });
});

describe("buildCodexLaunchArgs — path-safety rejection (gate (b))", () => {
  const okAgentDir = "/var/agents/agent-abc";

  test("rejects ibBinaryPath containing an apostrophe", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/Users/o'malley/bin/ib",
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects ibBinaryPath containing a double quote", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: '/Users/who"ah/ib',
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects ibBinaryPath containing a backslash", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/Users/back\\slash/ib",
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects ibBinaryPath containing a newline", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/Users/new\nline/ib",
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects ibBinaryPath containing a tab", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/Users/with\ttab/ib",
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects an empty ibBinaryPath", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "",
        agentId: "agent-abc",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Unsafe ib binary path/);
  });

  test("rejects an invalid agent id (special chars)", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "bad id with spaces",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Invalid agent id/);
  });

  test("rejects an agent id containing a shell metacharacter", () => {
    expect(() =>
      buildCodexLaunchArgs({
        ibBinaryPath: "/bin/ib",
        agentId: "agent-abc;rm-rf",
        agentDir: okAgentDir,
      }),
    ).toThrow(/Invalid agent id/);
  });
});
