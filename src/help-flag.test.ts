import { test, expect, describe, setDefaultTimeout } from "bun:test";
import { hasHelpFlag, printCommandHelp } from "./index";
import { runIsolatedCli } from "./test-cli-runner";

// The tests at the bottom of this file spawn a real `bun` subprocess, which
// has to transpile the whole index.ts import graph first. That is far more
// load-sensitive than an in-process unit test, and bun's 5s default leaves
// little headroom on a busy machine. Raising the bound only changes how long
// a genuinely stuck spawn takes to fail; it weakens no assertion.
setDefaultTimeout(60_000);

describe("hasHelpFlag", () => {
  test("detects --help anywhere after the command", () => {
    expect(hasHelpFlag(["send", "--help"])).toBe(true);
    expect(hasHelpFlag(["send", "agent-x", "--help"])).toBe(true);
    expect(hasHelpFlag(["team", "add", "name", "id", "--help"])).toBe(true);
  });

  test("detects -h short form anywhere after the command", () => {
    expect(hasHelpFlag(["new-agent", "-h"])).toBe(true);
    expect(hasHelpFlag(["new-agent", "--type", "worker", "-h"])).toBe(true);
  });

  test("returns false when the command itself is --help", () => {
    // The dispatcher handles top-level --help before reaching this helper;
    // hasHelpFlag explicitly ignores args[0].
    expect(hasHelpFlag(["--help"])).toBe(false);
    expect(hasHelpFlag(["-h"])).toBe(false);
  });

  test("returns false when no help flag is present", () => {
    expect(hasHelpFlag([])).toBe(false);
    expect(hasHelpFlag(["send"])).toBe(false);
    expect(hasHelpFlag(["send", "agent-x", "hello"])).toBe(false);
  });
});

describe("printCommandHelp", () => {
  // Capture console.log output so we don't pollute test output and can assert
  // on the printed text.
  function captureStdout(fn: () => void): string {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
    };
    try {
      fn();
    } finally {
      console.log = original;
    }
    return lines.join("\n");
  }

  test("returns true and prints help for a known command", () => {
    let result = false;
    const out = captureStdout(() => {
      result = printCommandHelp("new-agent");
    });
    expect(result).toBe(true);
    expect(out).toContain("Usage: ib new-agent");
    expect(out).toContain("--type");
  });

  test("returns false and prints nothing for an unknown command", () => {
    let result = true;
    const out = captureStdout(() => {
      result = printCommandHelp("definitely-not-a-command");
    });
    expect(result).toBe(false);
    expect(out).toBe("");
  });

  test("prints sub-grouped command help when given the full key", () => {
    let result = false;
    const out = captureStdout(() => {
      result = printCommandHelp("team add");
    });
    expect(result).toBe(true);
    expect(out).toContain("Usage: ib team add");
  });
});

// ─── End-to-end: subprocess invocations of the CLI entrypoint ───────────────

describe("CLI --help end-to-end", () => {
  const runCli = (cliArgs: string[]) => runIsolatedCli(cliArgs);

  test("resume --help warns that resetting a repo coordinator also tears down descendants", async () => {
    const { stdout, exitCode } = await runCli(["resume", "--help"]);
    expect(exitCode).toBe(0);
    const help = stdout.replace(/\s+/g, " ");
    expect(help).toContain("without confirmation");
    expect(help).toContain("all its descendants");
    expect(help).toContain("ib sandbox refresh <agent-id>");
  });

  test("new-agent --help prints command-specific usage and exits 0", async () => {
    const { stdout, exitCode } = await runCli(["new-agent", "--help"]);
    expect(stdout).toContain("Usage: ib new-agent");
    expect(stdout).toContain("--type");
    expect(stdout).toContain("--model");
    expect(exitCode).toBe(0);
  });

  test("send -h prints command-specific usage and exits 0", async () => {
    const { stdout, exitCode } = await runCli(["send", "-h"]);
    expect(stdout).toContain("Usage: ib send");
    expect(stdout).toContain("@system");
    expect(exitCode).toBe(0);
  });

  test("retire --help exits 0 and does not actually try to retire", async () => {
    const { stdout, exitCode } = await runCli(["retire", "--help"]);
    expect(stdout).toContain("Usage: ib retire");
    expect(exitCode).toBe(0);
  });

  test("rehire --help lists qualified archive addresses", async () => {
    const { stdout, exitCode } = await runCli(["rehire", "--help"]);
    expect(stdout).toContain("Usage: ib rehire");
    expect(stdout).toContain("exact agent ID or nickname");
    expect(stdout).toContain("machine/repo/agent");
    expect(exitCode).toBe(0);
  });

  test("team add --help prints sub-subcommand usage", async () => {
    const { stdout, exitCode } = await runCli(["team", "add", "--help"]);
    expect(stdout).toContain("Usage: ib team add");
    expect(exitCode).toBe(0);
  });

  test("team --help prints the team group overview", async () => {
    const { stdout, exitCode } = await runCli(["team", "--help"]);
    expect(stdout).toContain("Usage: ib team <subcommand>");
    expect(stdout).toContain("create");
    expect(stdout).toContain("add");
    expect(exitCode).toBe(0);
  });

  test("config set --help prints sub-subcommand usage", async () => {
    const { stdout, exitCode } = await runCli(["config", "set", "--help"]);
    expect(stdout).toContain("Usage: ib config set");
    expect(exitCode).toBe(0);
  });

  test("hooks --help prints the hooks group overview", async () => {
    const { stdout, exitCode } = await runCli(["hooks", "--help"]);
    expect(stdout).toContain("Usage: ib hooks <subcommand>");
    expect(stdout).toContain("install");
    expect(stdout).toContain("intercept-install");
    expect(exitCode).toBe(0);
  });

  test("list -h alias resolves to list help (not ls)", async () => {
    const { stdout, exitCode } = await runCli(["ls", "-h"]);
    expect(stdout).toContain("Usage: ib list");
    expect(stdout).toContain("Aliases: ls");
    expect(exitCode).toBe(0);
  });

  test("repos --help alias resolves to list-repos help", async () => {
    const { stdout, exitCode } = await runCli(["repos", "--help"]);
    expect(stdout).toContain("Usage: ib list-repos [--json | --md]");
    expect(stdout).toContain("Alias: repos");
    expect(exitCode).toBe(0);
  });

  test("state --help shows --cleanup and --dry-run", async () => {
    const { stdout, exitCode } = await runCli(["state", "--help"]);
    expect(stdout).toContain("Usage: ib state");
    expect(stdout).toContain("--cleanup");
    expect(stdout).toContain("--dry-run");
    expect(exitCode).toBe(0);
  });

  test("pull --help prints usage and exits 0 without pulling", async () => {
    const { stdout, exitCode } = await runCli(["pull", "--help"]);
    expect(stdout).toContain("Usage: ib pull <repo-id>");
    expect(stdout).toContain("fast-forward");
    expect(exitCode).toBe(0);
  });

  test("normal commands still work — `models` lists models", async () => {
    // Regression guard: no help flag means the command runs normally.
    const { stdout, exitCode } = await runCli(["list-models"]);
    expect(stdout).toContain("CLAUDE");
    expect(exitCode).toBe(0);
  });
});
