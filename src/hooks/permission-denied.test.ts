import { test, expect, describe, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { mkdir, mkdtemp, realpath, rm, readFile } from "fs/promises";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { parseDenials } from "../agents";
import { setCoordinatorHome, resetCoordinatorHome } from "../coordinator";
import { setUserHome, resetUserHome } from "../home";
import { hookPermissionDenied } from "./permission-denied";
import { resolveHookLogAgentDir } from "../index";
import { runIsolatedCli } from "../test-cli-runner";
import {
  resetBoundNoWorktreeCallerResolver,
  resetNoWorktreeRepoRootsLoader,
  setBoundNoWorktreeCallerResolver,
  setNoWorktreeRepoRootsLoader,
} from "./agent-context";

/**
 * Per-process itsybitsy home for the whole file.
 *
 * The `@system` block below already redirects HOME for its own tests, and does
 * it correctly — it captures the previous value inside `beforeEach`, at runtime,
 * so it restores whatever was actually installed rather than a value frozen at
 * module load. The first block has no such override, and `logAgent` there is one
 * changed path away from resolving HOME. This makes the whole file independent of
 * the developer's real `~/.itsybitsy` rather than just the half that remembered.
 *
 * Because the `@system` block captures at runtime, it now saves and restores
 * THIS home, so isolation survives that block instead of being reverted by it.
 */
let testHome: string;

beforeAll(() => {
  testHome = mkdtempSync(join(tmpdir(), "ib-permission-denied-home-"));
  setUserHome(testHome);
  setCoordinatorHome(join(testHome, ".itsybitsy"));
});

afterAll(() => {
  resetCoordinatorHome();
  resetUserHome();
  rmSync(testHome, { recursive: true, force: true });
});

describe("hookPermissionDenied", () => {
  let tempDir: string;
  let agentDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "perm-denied-test-"));
    originalCwd = process.cwd();
    process.chdir(tempDir);
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test123");
    // Create agent directory structure
    await Bun.write(join(agentDir, "agent.log"), "");
    await Bun.write(
      join(agentDir, "meta.json"),
      JSON.stringify({ id: "agent-test123", worktree: false }),
    );
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    setBoundNoWorktreeCallerResolver(async () => ({
      meta: { id: "agent-test123", worktree: false },
      agentDir,
      repoPath: tempDir,
    }));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    resetBoundNoWorktreeCallerResolver();
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("logs tool_name and emits a PermissionRequest denial instead of deferring to a prompt", async () => {
    const output: string[] = [];
    await hookPermissionDenied("agent-test123", JSON.stringify({ tool_name: "Bash" }), {
      write: (chunk) => output.push(chunk),
    });

    const logContent = await readFile(join(agentDir, "agent.log"), "utf-8");
    expect(logContent).toContain("[PermissionRequest] Tool denied: Bash");
    expect(output).toHaveLength(1);
    expect(JSON.parse(output[0]!)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Permission denied by itsybitsy: tool requests must be authorized by the PreToolUse hook.",
        },
      },
    });
  });

  test.each(["{}", "null", "[]", "{broken", '{"tool_name":42}'])("malformed or incomplete input %s still denies", async (raw) => {
    let output = "";
    await hookPermissionDenied("agent-test123", raw, { write: (chunk) => { output += chunk; } });
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");

    const logContent = await readFile(join(agentDir, "agent.log"), "utf-8");
    expect(logContent).toContain("[PermissionRequest] Tool denied: unknown");
  });

  test("logging failure cannot turn a denial into a native prompt", async () => {
    let output = "";
    await hookPermissionDenied("agent-test123", '{"tool_name":"Bash"}', {
      write: (chunk) => { output += chunk; },
      log: async () => { throw new Error("log filesystem unavailable"); },
    });
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  test("logs a command only for the tools that run one", async () => {
    for (const tool_name of ["Bash", "Monitor", "mcp__shell__run"]) {
      await hookPermissionDenied("agent-test123", JSON.stringify({ tool_name, tool_input: { command: "ls -la" } }), { write: () => {} });
    }
    const logged = (await readFile(join(agentDir, "agent.log"), "utf-8")).trimEnd().split("\n").slice(-3);
    expect(logged.map(line => line.slice(line.indexOf("denied: ") + 8))).toEqual(['Bash("ls -la")', 'Monitor("ls -la")', "mcp__shell__run"]);
  });

  test("nested no-worktree cwd routes the diagnostic to the validated agent", async () => {
    const nested = join(tempDir, "packages", "app", "src");
    await mkdir(nested, { recursive: true });
    process.chdir(nested);
    let output = "";

    await hookPermissionDenied("agent-test123", '{"tool_name":"Edit"}', {
      write: (chunk) => { output += chunk; },
    });

    expect(await readFile(join(agentDir, "agent.log"), "utf-8")).toContain(
      "[PermissionRequest] Tool denied: Edit",
    );
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  test("registered ordinary worktree logging remains supported", async () => {
    const worktreeId = "agent-permworktree1";
    const worktreeAgentDir = join(tempDir, ".itsybitsy", "agents", worktreeId);
    const worktree = join(worktreeAgentDir, "repo");
    await mkdir(worktree, { recursive: true });
    await Bun.write(join(worktreeAgentDir, "meta.json"), JSON.stringify({ id: worktreeId, worktree: true }));
    await Bun.write(join(worktreeAgentDir, "agent.log"), "");
    process.chdir(worktree);
    let output = "";

    await hookPermissionDenied(worktreeId, '{"tool_name":"Read"}', {
      write: (chunk) => { output += chunk; },
    });

    expect(await readFile(join(worktreeAgentDir, "agent.log"), "utf-8")).toContain("Tool denied: Read");
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  test("registered caller logging and debug routing ignore a standalone fake cwd and reject a sibling claim", async () => {
    const siblingId = "agent-permsibling1";
    const siblingDir = join(tempDir, ".itsybitsy", "agents", siblingId);
    const fakeRoot = await mkdtemp(join(tmpdir(), "perm-denied-fake-"));
    try {
      const fakeAgentDir = join(fakeRoot, ".itsybitsy", "agents", siblingId);
      const fakeCwd = join(fakeAgentDir, "repo");
      await mkdir(siblingDir, { recursive: true });
      await mkdir(fakeCwd, { recursive: true });
      await Bun.write(join(siblingDir, "meta.json"), JSON.stringify({ id: siblingId, worktree: false }));
      await Bun.write(join(siblingDir, "agent.log"), "");
      await Bun.write(join(fakeAgentDir, "meta.json"), JSON.stringify({ id: siblingId, worktree: true }));
      process.chdir(fakeCwd);

      expect(await resolveHookLogAgentDir(fakeCwd, "agent-test123")).toBe(await realpath(agentDir));
      expect(await resolveHookLogAgentDir(fakeCwd, siblingId)).toBeNull();

      let callerOutput = "";
      await hookPermissionDenied("agent-test123", '{"tool_name":"Edit"}', {
        write: (chunk) => { callerOutput += chunk; },
      });
      let siblingOutput = "";
      await hookPermissionDenied(siblingId, '{"tool_name":"Bash"}', {
        write: (chunk) => { siblingOutput += chunk; },
      });

      expect(await readFile(join(agentDir, "agent.log"), "utf-8")).toContain("Tool denied: Edit");
      expect(await readFile(join(siblingDir, "agent.log"), "utf-8")).toBe("");
      expect(JSON.parse(callerOutput).hookSpecificOutput.decision.behavior).toBe("deny");
      expect(JSON.parse(siblingOutput).hookSpecificOutput.decision.behavior).toBe("deny");
    } finally {
      process.chdir(originalCwd);
      await rm(fakeRoot, { recursive: true, force: true });
    }
  });

  test("entrypoint spoofed identity still emits structured denial when attribution fails", async () => {
    const fakeRoot = await mkdtemp(join(tmpdir(), "perm-denied-entrypoint-fake-"));
    try {
      const fakeId = "agent-permspoof1";
      const fakeCwd = join(fakeRoot, ".itsybitsy", "agents", fakeId, "repo");
      await mkdir(fakeCwd, { recursive: true });
      await Bun.write(
        join(fakeRoot, ".itsybitsy", "agents", fakeId, "meta.json"),
        JSON.stringify({ id: fakeId, worktree: false }),
      );
      const { stdout, stderr, exitCode } = await runIsolatedCli(["hook-permission-denied", fakeId], {
        cwd: fakeCwd,
        stdin: '{"tool_name":"Bash"}',
      });

      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout).hookSpecificOutput.decision.behavior).toBe("deny");
    } finally {
      await rm(fakeRoot, { recursive: true, force: true });
    }
  });

  test("invalid fallback agent identity denies without writing a diagnostic outside the agent", async () => {
    let output = "";
    let logged = false;
    await hookPermissionDenied("../escape", "{}", {
      write: (chunk) => { output += chunk; },
      log: async () => { logged = true; },
    });
    expect(logged).toBe(false);
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");
  });
});

describe("hookPermissionDenied with @system", () => {
  let tempHome: string;
  let originalCwd: string;
  let coordHome: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tempHome = await mkdtemp(join(tmpdir(), "perm-denied-system-"));
    setUserHome(tempHome);
    coordHome = join(tempHome, ".itsybitsy");
    await mkdir(coordHome, { recursive: true });
    process.chdir(coordHome);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    setUserHome(testHome);
    await rm(tempHome, { recursive: true, force: true });
  });

  test("routes log to ~/.itsybitsy/agent.log when called from system coordinator", async () => {
    const stdin = JSON.stringify({ tool_name: "Read" });
    let output = "";
    await hookPermissionDenied("@system", stdin, { write: (chunk) => { output += chunk; } });

    const logContent = await readFile(join(coordHome, "agent.log"), "utf-8");
    const denials = parseDenials(logContent.split("\n"));
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain("[PermissionRequest] Tool denied: Read");
    expect(JSON.parse(output).hookSpecificOutput.decision.behavior).toBe("deny");
  });
});
