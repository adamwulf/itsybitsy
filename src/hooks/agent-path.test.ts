import { test, expect, describe, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "fs";
import { checkPathAccess, toolMatchesPattern, parseIbCommand, checkIbCommandAccess, checkManagerCommandAccess, claudeProjectDirFor, hookCheckPath, META_WRITE_DENY_REASON, META_UNREADABLE_DENY_REASON, SEAL_HELPER_RESULT_WRITE_DENY_REASON, agentProtectedWritePaths, systemProtectedWritePaths, protectedConfigWriteDenyReason, peerDirWriteDenyReason, matchProtectedWrite } from "./agent-path";
import type { PathCheckInput, PathCheckContext } from "./agent-path";
import { processTaskIntercept } from "./intercept-task";
import { join } from "path";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile, symlink } from "fs/promises";
import { tmpdir } from "os";
import { setUserHome, resetUserHome, userHome } from "../home";
import { getCoordinatorAgentId } from "../coordinator";
import { setSandboxedProcessOverride } from "../sandbox-detect";
import { parseDenials } from "../agents";
import {
  canonicalizePathsConfig,
  canonicalizeSandboxPath,
  prepareAccessTable,
  resolvePreparedAccess,
  type PathsConfig,
  type PreparedAccessTable,
} from "../sandbox";
import { agentPathAccessTable, buildAgentAccessTable, claudeScratchpadDirFor } from "./paths-table";
import {
  resetBoundNoWorktreeCallerResolver,
  resetNoWorktreeRepoRootsLoader,
  setBoundNoWorktreeCallerResolver,
  setNoWorktreeRepoRootsLoader,
} from "./agent-context";

const UID = process.getuid?.() ?? 0;

/**
 * Build a prepared access table for a given agent layout. Empty paths lists by
 * default (strict: only the worktree + runtime roots pass). This is the shared
 * table both the hook and the kernel resolve against.
 */
function buildAccessFor(opts: {
  paths?: Partial<PathsConfig>;
  agentDir: string;
  worktreePath: string;
  agentsDir: string;
  rootRepo: string;
  canSpawnChildren?: boolean;
}): PreparedAccessTable {
  return prepareAccessTable(
    agentPathAccessTable({
      paths: { allowRead: [], allowWrite: [], deny: [], ...(opts.paths ?? {}) },
      agentDir: opts.agentDir,
      worktreePath: opts.worktreePath,
      agentsDir: opts.agentsDir,
      rootRepo: opts.rootRepo,
      gitDir: join(opts.rootRepo, ".git"),
      tmuxSock: "/private/tmp/tmux-501",
      canSpawnChildren: opts.canSpawnChildren ?? false,
    }),
  );
}

/** The access table for the default `/repo` fixture agent. */
function makeAccess(paths: Partial<PathsConfig> = {}, opts: { canSpawnChildren?: boolean } = {}): PreparedAccessTable {
  return buildAccessFor({
    paths,
    agentDir: "/repo/.itsybitsy/agents/agent-abc123",
    worktreePath: "/repo/.itsybitsy/agents/agent-abc123/repo",
    agentsDir: "/repo/.itsybitsy/agents",
    rootRepo: "/repo",
    canSpawnChildren: opts.canSpawnChildren,
  });
}

/** Build a default context for testing */
function makeCtx(overrides: Partial<PathCheckContext> = {}): PathCheckContext {
  return {
    agentId: "agent-abc123",
    agentDir: "/repo/.itsybitsy/agents/agent-abc123",
    worktreePath: "/repo/.itsybitsy/agents/agent-abc123/repo",
    agentsDir: "/repo/.itsybitsy/agents",
    rootRepo: "/repo",
    allowList: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
    denyList: [],
    access: makeAccess(),
    protectedWritePaths: agentProtectedWritePaths("/repo/.itsybitsy/agents/agent-abc123"),
    ...overrides,
  };
}

/** Shorthand to build input */
function makeInput(overrides: Partial<PathCheckInput> = {}): PathCheckInput {
  return {
    toolName: "Read",
    toolInput: {},
    cwd: "/repo/.itsybitsy/agents/agent-abc123/repo",
    ...overrides,
  };
}

// ── toolMatchesPattern ───────────────────────────────────────────────────────

describe("toolMatchesPattern", () => {
  test("exact tool name match", () => {
    expect(toolMatchesPattern("Read", {}, "Read")).toBe(true);
    expect(toolMatchesPattern("Read", {}, "Write")).toBe(false);
  });

  test("Bash(prefix:*) matches command starting with prefix", () => {
    expect(
      toolMatchesPattern("Bash", { command: "ib send foo" }, "Bash(ib:*)")
    ).toBe(true);
  });

  test("Bash(prefix:*) matches exact prefix", () => {
    expect(
      toolMatchesPattern("Bash", { command: "ib" }, "Bash(ib:*)")
    ).toBe(true);
  });

  test("Bash(prefix:*) does not match different prefix", () => {
    expect(
      toolMatchesPattern("Bash", { command: "git status" }, "Bash(ib:*)")
    ).toBe(false);
  });

  test("Bash(prefix:*) only matches Bash tool", () => {
    expect(
      toolMatchesPattern("Read", { command: "ib send" }, "Bash(ib:*)")
    ).toBe(false);
  });

  test("Bash(exact command) matches exact command", () => {
    expect(
      toolMatchesPattern("Bash", { command: "git remote -v" }, "Bash(git remote -v)")
    ).toBe(true);
  });

  test("Bash(exact command) does not match different command", () => {
    expect(
      toolMatchesPattern("Bash", { command: "git remote add origin foo" }, "Bash(git remote -v)")
    ).toBe(false);
  });

  test("Bash(exact command) does not match prefix of command", () => {
    expect(
      toolMatchesPattern("Bash", { command: "git remote -v --verbose" }, "Bash(git remote -v)")
    ).toBe(false);
  });

  test("Bash(exact command) only matches Bash tool", () => {
    expect(
      toolMatchesPattern("Read", { command: "git remote -v" }, "Bash(git remote -v)")
    ).toBe(false);
  });

  test("Bash(exact command) works for simple commands", () => {
    expect(
      toolMatchesPattern("Bash", { command: "swift package resolve" }, "Bash(swift package resolve)")
    ).toBe(true);
  });
});

// ── checkPathAccess ──────────────────────────────────────────────────────────

describe("checkPathAccess", () => {
  test("allow own worktree path", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("block other agent directory", () => {
    const ctx = makeCtx({
      agentsDir: "/repo/.itsybitsy/agents",
    });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-other/repo/secret.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot access other agents");
  });

  test("block main repo path", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("block the exact main repo root even when paths.allowRead grants it", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/repo"] }) });
    const result = checkPathAccess(makeInput({
      toolName: "LS",
      toolInput: { path: "/repo" },
    }), { ...ctx, allowList: [...ctx.allowList, "LS"] });
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("cd to the exact main repo root is structurally denied", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/repo"] }) });
    const result = checkPathAccess(makeInput({
      toolName: "Bash",
      toolInput: { command: "cd /repo" },
    }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("system paths (/tmp/foo) are DENIED with empty paths (no permissive mode)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/tmp/foo/bar.txt" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("allow own agent.log", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/agent.log" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("tool not in allow list", () => {
    const ctx = makeCtx({ allowList: ["Read", "Write"] });
    const input = makeInput({ toolName: "Bash", toolInput: { command: "ls -l && pwd" } });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe('Tool not in allow list: Bash("ls -l && pwd")');
  });

  test("ListAgents passes the allow list (intercept-task redirects it to ib list)", () => {
    const ctx = makeCtx({ allowList: ["Read"] });
    const input = makeInput({ toolName: "ListAgents", toolInput: {} });
    expect(checkPathAccess(input, ctx).decision).toBe("allow");
  });

  test("deny list still wins over the ListAgents bypass", () => {
    const ctx = makeCtx({ allowList: ["Read"], denyList: ["ListAgents"] });
    const input = makeInput({ toolName: "ListAgents", toolInput: {} });
    expect(checkPathAccess(input, ctx)).toEqual({ decision: "deny", reason: "Tool in deny list" });
  });

  test("deny list wins over a matching allow", () => {
    const ctx = makeCtx({
      allowList: ["Read", "Bash"],
      denyList: ["Read", "Bash(git status:*)"],
    });
    const read = checkPathAccess(makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/file.ts" },
    }), ctx);
    const bash = checkPathAccess(makeInput({
      toolName: "Bash",
      toolInput: { command: "git status --short" },
    }), ctx);
    expect(read).toEqual({ decision: "deny", reason: "Tool in deny list" });
    expect(bash).toEqual({ decision: "deny", reason: "Tool in deny list" });
  });

  test("Bash cd extraction — blocks cd to other agent", () => {
    const ctx = makeCtx({
      agentsDir: "/repo/.itsybitsy/agents",
    });
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cd /repo/.itsybitsy/agents/agent-other/repo" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot cd into other agents");
  });

  test("Bash non-cd command → allow", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "ls -la" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Tool in allow list");
  });

  test("cd empty target → resolves to home, DENIED under empty paths", () => {
    // An empty cd resolves to the home directory and is checked like any path;
    // home is not a runtime root, so a strict agent is denied (the invariant).
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cd " },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("cd with just 'cd' → resolves to home, DENIED under empty paths", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cd" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("relative path resolution", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "src/foo.ts" },
      cwd: "/repo/.itsybitsy/agents/agent-abc123/repo",
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("relative path with .. that escapes worktree → block", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "../../../../src/index.ts" },
      cwd: "/repo/.itsybitsy/agents/agent-abc123/repo",
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("required-path tool with no file_path or path → deny", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { pattern: "*.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("requires a path argument");
  });

  test("uses path field when file_path is absent", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Glob",
      toolInput: { path: "/repo/.itsybitsy/agents/agent-abc123/repo/src", pattern: "*.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("Bash cd with quoted path", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: 'cd "/repo/.itsybitsy/agents/agent-abc123/repo/src"' },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("worktree path exact match (not just prefix)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("notebook_path field is checked", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Edit",
      toolInput: { notebook_path: "/repo/.itsybitsy/agents/agent-other/repo/notebook.ipynb" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot access other agents");
  });

  test("notebook_path allows own worktree", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Edit",
      toolInput: { notebook_path: "/repo/.itsybitsy/agents/agent-abc123/repo/notebook.ipynb" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("path with .. traversal is normalized and blocked", () => {
    const ctx = makeCtx();
    // Goes up from repo → agent-abc123 → agents → .itsybitsy, then into agent-other
    // Resolves to /repo/.itsybitsy/agent-other/repo/secret.ts which is under rootRepo
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/../../../agent-other/repo/secret.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("bash command referencing other agents directory is caught", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat /repo/.itsybitsy/agents/agent-other/repo/secret.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("bash command references other agents");
  });

  test("bash command referencing own agent directory is allowed", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat /repo/.itsybitsy/agents/agent-abc123/repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("bash command referencing main repo is caught", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat /repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("bash command references main repo");
  });

  test("bash exact main repo root is caught with a real token boundary", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/repo"] }) });
    for (const command of ["ls /repo", "ls '/repo'", 'ls --directory="/repo"']) {
      const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("bash command references main repo");
    }
  });

  test("bash main repo scanner preserves worktree exclusions and prefix collisions", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/repo-copy"] }) });
    expect(checkPathAccess(makeInput({
      toolName: "Bash",
      toolInput: { command: "ls /repo/.itsybitsy/agents/agent-abc123/repo" },
    }), ctx).decision).toBe("allow");
    expect(checkPathAccess(makeInput({
      toolName: "Bash",
      toolInput: { command: "ls /repo-copy" },
    }), ctx).decision).toBe("allow");
  });

  // ── relative-path traversal escaping the worktree (boundary review fix 1) ───

  test("bash RELATIVE cat ../../x from the worktree is denied (escapes to agents dir)", () => {
    const ctx = makeCtx();
    // ../../x from the worktree resolves to /repo/.itsybitsy/agents/x — under
    // agentsDir, outside this agent's own dir.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ../../x" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("bash RELATIVE cat into a sibling worktree is denied", () => {
    const ctx = makeCtx();
    // ../../agent-other/repo/.env resolves to a sibling agent's worktree.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ../../agent-other/repo/.env" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("bash RELATIVE traversal into the main checkout is denied", () => {
    const ctx = makeCtx();
    // ../../../../SPEC.md resolves up out of .itsybitsy into /repo (the main checkout).
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ../../../../SPEC.md" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("main repo");
  });

  test("git range syntax HEAD..main is NOT flagged as traversal (allowed)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git log HEAD..main" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("git double-dot range with slashes (origin/main..origin/dev) is allowed", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git log origin/main..origin/dev" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("bash ls .. (resolving to the agent's own dir) is allowed", () => {
    const ctx = makeCtx();
    // .. from the worktree lands on agentDir — the agent's own directory.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "ls .." },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("bash relative path staying inside the worktree is allowed", () => {
    const ctx = makeCtx();
    // src/../lib normalizes back into the worktree.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat src/../lib/util.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("bash backslash-in-.. token (cat ..\\/..\\/x) is denied as shell-noise", () => {
    const ctx = makeCtx();
    // A `..` token containing a backslash can't be resolved safely, so it is
    // denied outright rather than emulated.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ..\\/..\\/x" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  // ── glued-prefix traversal (boundary review round 3) ──────────────────────

  test("git --output=../../sibling/file (glued flag prefix) is denied", () => {
    const ctx = makeCtx();
    // path.resolve would treat `--output=..` as a directory name and normalize
    // back into the worktree; the suffix-from-first-`..` form catches the escape.
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git diff --output=../../agent-other/repo/file HEAD" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("${IFS}-glued traversal (cat ${IFS}../../sibling/.env) is denied as shell-noise", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ${IFS}../../agent-other/repo/.env" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test("~-leading traversal (cat ~/../../sibling/.env) is denied as shell-noise", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat ~/../../agent-other/repo/.env" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test("glued flag with a non-escaping value (--output=./x) is allowed", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git diff --output=./out.txt HEAD" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("glued flag whose value normalizes back into the worktree (--flag=src/../lib) is allowed", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git diff --flag=src/../lib HEAD" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  // ── glued-SUFFIX shell noise after a `..` (boundary review round 4) ────────

  test.each([
    ["empty single quotes", "cat ../..''/agent-other/repo/.env"],
    ["empty double quotes", 'cat ../..""/agent-other/repo/.env'],
    ["parameter default", "cat ${FOO:-../..}/agent-other/repo/.env"],
    ["brace expansion", "cat ../..{,}/agent-other/repo/.env"],
  ])("a `..` token with %s is denied as shell-noise", (_label, command) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test("printf '..\\n' is denied (documented over-deny — a quoted `..` with a backslash)", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "printf '..\\n'" } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test("a `..` token with glob chars is denied (cat ../../../../../itsyb*/SPEC.md)", () => {
    // The glob matches the repo dir name at runtime but resolves to a literal,
    // non-escaping segment here — so glob chars are treated as noise.
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "cat ../../../../../itsyb*/SPEC.md" } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test.each([
    ["cat ../foo?"],
    ["cat ../../[abc]/x"],
  ])("a `..` token with other glob chars (%s) is denied", (command) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("shell expansion or quoting");
  });

  test("git ranges with ~ / ^ mid-token are NOT noise (allowed)", () => {
    const ctx = makeCtx();
    expect(checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "git log HEAD~2..HEAD^" } }), ctx).decision).toBe("allow");
    expect(checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "git log origin/main..origin/dev" } }), ctx).decision).toBe("allow");
  });

  test("heredoc BODY lines containing `..` and apostrophes are data (allowed)", () => {
    const ctx = makeCtx();
    // The body line `see ../docs, it's fine` legitimately contains `..` and an
    // apostrophe; masking heredoc bodies keeps it from tripping the scanner.
    const command = "git commit -F - <<'EOF'\nsee ../docs, it's fine\nEOF";
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("allow");
  });

  test("arithmetic `<<` does not mask the following line from the traversal scanner", () => {
    const ctx = makeCtx();
    // `((1<< y ))` is a shift, not a heredoc — the `cat ../../agent-other` line
    // after it must still be scanned and denied.
    const command = "((1<< y ))\ncat ../../agent-other/repo/.env\ny";
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("a false heredoc opener does not mask the following line from the traversal scanner", () => {
    const ctx = makeCtx();
    // A non-ib command reaches the path scanners without findShellMetachar, so
    // heredocBodyRanges alone must not open a heredoc the shell does not.
    for (const command of [
      "true #<<EOF\ncat ../../agent-other/repo/.env\nEOF",
      "true;#<<EOF\ncat ../../agent-other/repo/.env\nEOF",
      "true&&#<<EOF\ncat ../../agent-other/repo/.env\nEOF",
      "echo $[1<<EOF]\ncat ../../agent-other/repo/.env\nEOF]",
      "echo ${X:-<<EOF}\ncat ../../agent-other/repo/.env\nEOF}",
      "cat <<$'EOF'\nEOF\ncat ../../agent-other/repo/.env\n$EOF",
      'echo "$["1<<EOF"]"\ncat ../../agent-other/repo/.env\nEOF]',
      'echo "${X:-"<<EOF"}"\ncat ../../agent-other/repo/.env\nEOF}',
      // A real heredoc the walk declines, with a `<<Y` decoy in its body.
      "cat <<$'EOF'\n<<Y\nEOF\ncat ../../agent-other/repo/.env\nY",
      "cat ${X:-{}<<EOF}\n<<Y\nEOF}\ncat ../../agent-other/repo/.env\nY",
    ]) {
      const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("other agents");
    }
    // Denied too, though by a noise rule once the line is no longer masked.
    for (const command of [
      // A continuation at the end of the opener line starts the body later.
      "cat <<'EOF' \\\n../../agent-other/repo/.env\nEOF",
      "cat ${X:-`echo }`<<EOF}\ncat ../../agent-other/repo/.env\nEOF}",
    ]) {
      expect(checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx).decision).toBe("deny");
    }
  });

  test("a heredoc after continued lines is still data", () => {
    const ctx = makeCtx();
    for (const command of [
      "ib send mgr \\\n<<'EOF'\nit's in ../x\nEOF",
      "gh api repos/o/r/issues \\\n  --method POST \\\n  --input - <<'EOF'\n{\"see\": \"../../x\"}\nEOF",
    ]) {
      const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
      expect(result.decision).toBe("allow");
    }
  });

  // ── git -C / --git-dir / --work-tree blocking ──────────────────────────────

  test("blocks git -C (bypasses path isolation)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git -C /some/other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("blocks git -C even with own worktree path", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git -C /repo/.itsybitsy/agents/agent-abc123/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("blocks git --git-dir (bypasses path isolation)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --git-dir /other/.git log" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("--git-dir flag is not allowed");
  });

  test("blocks git --git-dir= with equals syntax", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --git-dir=/other/.git log" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("--git-dir flag is not allowed");
  });

  test("blocks git --work-tree (bypasses path isolation)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --work-tree /other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("--work-tree flag is not allowed");
  });

  test("blocks git --work-tree= with equals syntax", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --work-tree=/other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("--work-tree flag is not allowed");
  });

  test("allows normal git commands without -C", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allows git log, commit, etc. without directory flags", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git log --oneline -10" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("non-git commands with -C are not blocked", () => {
    // `-C` is only a git directory-changing flag; on `ls` it is a column flag
    // and must pass checkGitDirectoryFlags. The /tmp argument is granted here so
    // the advisory path scanner (which now resolves absolute Bash args) does not
    // mask what this test is really checking.
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/tmp"] }) });
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "ls -C /tmp" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("blocks git -C after other global flags (e.g., git --bare -C /path)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --bare -C /other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("blocks git --no-pager -C /path (global flag before -C)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git --no-pager -C /other/repo log" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("blocks git -c key=val -C /path (value-consuming flag before -C)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git -c user.name=test -C /other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("blocks git -C/path (no space after -C)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git -C/other/repo status" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("-C flag is not allowed");
  });

  test("allows git commit -C HEAD (subcommand flag, not global -C)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git commit -C HEAD" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allows git diff -C (copy detection flag)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git diff -C" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allows git blame -C -C (moved/copied lines detection)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git blame -C -C src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allows git log -C (copy detection in log)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "git log -C --oneline" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });
});

// ── toolsIgnoringPaths: MCP tools that skip the path checks ─────────────────

describe("checkPathAccess — toolsIgnoringPaths", () => {
  const SOSUMI = "mcp__sosumi__fetchAppleDocumentation";
  const sosumiCall = makeInput({
    toolName: SOSUMI,
    toolInput: { path: "/documentation/xcode/environment-variable-reference" },
  });

  test("reproduces the sosumi denial: a documentation page path is checked as a local file without an entry", () => {
    const ctx = makeCtx({ allowList: [SOSUMI] });
    const result = checkPathAccess(sosumiCall, ctx);
    expect(result).toEqual({
      decision: "deny",
      reason: "Access denied: read /documentation/xcode/environment-variable-reference is not in paths.allowRead/allowWrite",
    });
  });

  test("mcp__sosumi__* lets the sosumi call through without a path check", () => {
    const ctx = makeCtx({ allowList: [SOSUMI], toolsIgnoringPaths: ["mcp__sosumi__*"] });
    expect(checkPathAccess(sosumiCall, ctx)).toEqual({
      decision: "allow",
      reason: "Tool in allow list; path checks skipped (toolsIgnoringPaths)",
    });
  });

  test("an exact entry works the same way", () => {
    const ctx = makeCtx({ allowList: [SOSUMI], toolsIgnoringPaths: [SOSUMI] });
    expect(checkPathAccess(sosumiCall, ctx).decision).toBe("allow");
  });

  test("an entry for another server does not skip the path check", () => {
    const ctx = makeCtx({ allowList: [SOSUMI], toolsIgnoringPaths: ["mcp__other__*"] });
    expect(checkPathAccess(sosumiCall, ctx).decision).toBe("deny");
  });

  test("a listed tool missing from permissions.allow is still denied", () => {
    const ctx = makeCtx({ allowList: ["Read"], toolsIgnoringPaths: ["mcp__sosumi__*"] });
    expect(checkPathAccess(sosumiCall, ctx)).toEqual({ decision: "deny", reason: `Tool not in allow list: ${SOSUMI}` });
  });

  test("a listed tool that matches permissions.deny is still denied", () => {
    const ctx = makeCtx({
      allowList: [SOSUMI],
      denyList: [SOSUMI],
      toolsIgnoringPaths: ["mcp__sosumi__*"],
    });
    expect(checkPathAccess(sosumiCall, ctx)).toEqual({ decision: "deny", reason: "Tool in deny list" });
  });

  test("built-in file tools keep their path checks even if invalid entries reached the context", () => {
    // Read/Write/Glob/"*" can never pass validation or the loader; the matcher
    // must refuse them anyway.
    const ctx = makeCtx({ toolsIgnoringPaths: ["Read", "Write", "Glob", "*", "mcp__*"] });
    for (const toolName of ["Read", "Write", "Glob"]) {
      const result = checkPathAccess(makeInput({ toolName, toolInput: { file_path: "/tmp/foo/bar.txt", path: "/tmp/foo" } }), ctx);
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
    }
  });

  test("Bash keeps its path checks even if Bash reached the context", () => {
    const ctx = makeCtx({ toolsIgnoringPaths: ["Bash", "*"] });
    const result = checkPathAccess(makeInput({
      toolName: "Bash",
      toolInput: { command: "cd /repo/.itsybitsy/agents/agent-other/repo" },
    }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot cd into other agents");
  });
});

// ── advisory Bash path scanner ───────────────────────────────────────────────

describe("checkPathAccess — advisory Bash path scanner", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "bash-path-scanner-home-"));
    setUserHome(home);
  });

  afterEach(async () => {
    resetUserHome();
    await rm(home, { recursive: true, force: true });
  });

  const run = (command: string, paths: Partial<PathsConfig> = {}) =>
    checkPathAccess(
      makeInput({ toolName: "Bash", toolInput: { command } }),
      makeCtx({ access: makeAccess(paths) }),
    );

  test("absolute reads are denied by empty paths and allowed by allowRead", () => {
    const denied = run("cat /etc/passwd");
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("read");
    expect(denied.reason).toContain("passwd");
    expect(run("cat /etc/passwd", { allowRead: ["/etc"] }).decision).toBe("allow");
  });

  test.each(["'", '"'])("quoted paths with spaces are checked as one argument (%s)", (quote) => {
    const path = join(home, "Downloads", "Screenshot 2026-09-05 at 4.23.29\u202fPM.png");
    const command = `head -c 8 ${quote}${path}${quote}`;
    const denied = run(command);
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain(path);
    // Grant only the complete filename, proving the scanner did not truncate it.
    expect(run(command, { allowRead: [path] }).decision).toBe("allow");
    expect(run(command, { allowRead: [home], deny: [path] }).decision).toBe("deny");
  });

  test("unquoted Unicode spaces are filename characters", () => {
    const path = join(home, "Screenshot\u202fPM.png");
    expect(run(`head -c 8 ${path}`, { allowRead: [path] }).decision).toBe("allow");
    expect(run(`head -c 8 ${path}`, { allowRead: [home], deny: [path] }).decision).toBe("deny");
  });

  test.each(["\t", "\n"])("quoted whitespace %j remains part of a filename", (space) => {
    const path = join(home, `some${space}file`);
    const command = `cat '${path}'`;
    expect(run(command).decision).toBe("deny");
    expect(run(command, { allowRead: [path] }).decision).toBe("allow");
    expect(run(`echo x >'${path}'`, { allowRead: [path] }).decision).toBe("deny");
    expect(run(`echo x >'${path}'`, { allowWrite: [path] }).decision).toBe("allow");
  });

  test.each(["echo x >", "echo x > ", "sed -i s/x/y/ "])(
    "protected paths with spaces cannot be written using %s", (prefix) => {
      const path = join(home, "protected folder", "config.json");
      const ctx = makeCtx({
        access: makeAccess({ allowWrite: [home] }),
        protectedWritePaths: [{ path: canonicalizeSandboxPath(path), subtree: false, reason: "protected test config" }],
      });
      const decision = checkPathAccess(
        makeInput({ toolName: "Bash", toolInput: { command: `${prefix}'${path}'` } }), ctx,
      );
      expect(decision.decision).toBe("deny");
      expect(decision.reason).toBe("protected test config");
    },
  );

  test.each(["tool --input=", "tool -I", "cat "])("quoted path arguments after %s are checked", (prefix) => {
    const path = join(home, "folder with spaces", "file");
    const command = `${prefix}"${path}"`;
    expect(run(command).decision).toBe("deny");
    expect(run(command, { allowRead: [path] }).decision).toBe("allow");
  });

  test.each(["echo x >", "echo x > ", "echo x 2>>", "tee ", "touch ", "cp src ", "mv src ", "sed -i s/x/y/ "])(
    "quoted destinations after %s remain writes", (prefix) => {
      const path = join(home, "folder with spaces", "out");
      const command = `${prefix}'${path}'`;
      const denied = run(command, { allowRead: [path] });
      expect(denied.decision).toBe("deny");
      expect(denied.reason).toContain("write");
      expect(denied.reason).toContain(path);
      expect(run(command, { allowWrite: [path] }).decision).toBe("allow");
    },
  );

  test.each([
    "cat '/outside folder'/file", "cat ''/outside", 'cat ""/outside',
    "tool --input='/outside folder'/file", 'tool -I"/outside folder"/file',
    "cat /outside\\ folder/file", "cat \\/outside",
  ])("unsupported quoting or escapes cannot hide a path: %s", (command) => {
    expect(run(command).decision).toBe("deny");
  });

  test.each(["cat '/outside folder", 'cat "/outside folder', "cat /outside\\"])(
    "malformed shell words fail closed: %s", (command) => {
      expect(run(command).decision).toBe("deny");
      expect(run(command).reason).toContain("unterminated shell quote or escape");
    },
  );

  test("home paths expand before resolving, including glob directory prefixes", () => {
    const ssh = run("cat ~/.ssh/id_rsa");
    expect(ssh.decision).toBe("deny");
    expect(ssh.reason).toContain(join(home, ".ssh", "id_rsa"));

    const deniedGlob = run("ls ~/Documents/*.md");
    expect(deniedGlob.decision).toBe("deny");
    expect(deniedGlob.reason).toContain(join(home, "Documents"));
    expect(run("ls ~/Documents/*.md", { allowRead: [join(home, "Documents")] }).decision).toBe("allow");
    expect(run("cat $HOME/Documents/x", { allowRead: [join(home, "Documents")] }).decision).toBe("allow");
    expect(run("cat ${HOME}/Documents/x", { allowRead: [join(home, "Documents")] }).decision).toBe("allow");
  });

  test("redirect targets are writes, whether separate, fd-prefixed, or glued", () => {
    expect(run("echo x > /tmp/out", { allowRead: ["/tmp"] }).decision).toBe("deny");
    expect(run("echo x > /tmp/out", { allowWrite: ["/tmp"] }).decision).toBe("allow");

    // The embedded floor grants /dev as allowWrite. With an empty table the
    // same stderr redirect is denied, proving it is classified as a write.
    expect(run("cat missing 2>/dev/null").decision).toBe("deny");
    expect(run("cat missing 2>/dev/null", { allowWrite: ["/dev"] }).decision).toBe("allow");
    expect(run("echo x 1>|/tmp/out", { allowWrite: ["/tmp"] }).decision).toBe("allow");

    expect(run('echo x >"/tmp/out"', { allowRead: ["/tmp"] }).decision).toBe("deny");
    expect(run('echo x >"/tmp/out"', { allowWrite: ["/tmp"] }).decision).toBe("allow");
    expect(run('cat missing 2>"/dev/null"').decision).toBe("deny");
    expect(run('cat missing 2>"/dev/null"', { allowWrite: ["/dev"] }).decision).toBe("allow");
  });

  test("cp and mv classify only their last argument as a write", () => {
    expect(run("cp a /Users/me/x", { allowRead: ["/Users/me"] }).decision).toBe("deny");
    expect(run("cp a /Users/me/x", { allowWrite: ["/Users/me"] }).decision).toBe("allow");
    expect(run("mv a /Users/me/x", { allowRead: ["/Users/me"] }).decision).toBe("deny");
  });

  test.each(["cp", "mv"])("%s destination remains a write when followed by a redirect", (verb) => {
    const command = `${verb} src /read-only/dest > /allowed/log`;
    const denied = run(command, {
      allowRead: ["/read-only"],
      allowWrite: ["/allowed"],
    });
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("write");
    expect(denied.reason).toContain("/read-only/dest");

    expect(run(command, { allowWrite: ["/read-only", "/allowed"] }).decision).toBe("allow");
  });

  test("tee and sed in-place path arguments are writes", () => {
    expect(run("tee ~/notes.txt", { allowRead: [home] }).decision).toBe("deny");
    expect(run("tee ~/notes.txt", { allowWrite: [home] }).decision).toBe("allow");
    expect(run("sed -i s/x/y/ ~/notes.txt", { allowRead: [home] }).decision).toBe("deny");
    expect(run("sed --in-place=.bak s/x/y/ ~/notes.txt", { allowWrite: [home] }).decision).toBe("allow");
  });

  test.each(["mkdir", "touch", "rm", "rmdir", "chmod 600"])(
    "%s path arguments are writes",
    (verb) => {
      const command = `${verb} ${home}/target`;
      expect(run(command, { allowRead: [home] }).decision).toBe("deny");
      expect(run(command, { allowWrite: [home] }).decision).toBe("allow");
    },
  );

  test("long and one-character short flag path suffixes are scanned", () => {
    expect(run("tool --output=/etc/passwd").decision).toBe("deny");
    expect(run("tool -I/etc").decision).toBe("deny");
    expect(run("tool -abc/etc").decision).toBe("allow");
  });

  test.each([
    "git log HEAD..main",
    "git diff origin/main...HEAD",
    "curl https://example.com/x",
  ])("non-path token %s is ignored", (command) => {
    expect(run(command).decision).toBe("allow");
  });

  test("quoted prose and heredoc bodies are not split into path arguments", () => {
    expect(run('ib send other "see /etc/passwd"').decision).toBe("allow");

    const heredoc = "ib send other <<'EOF'\nsee /etc/passwd\nEOF";
    expect(run(heredoc).decision).toBe("allow");
  });

  test("runtime roots pass: the worktree and Claude scratchpad", () => {
    const ctx = makeCtx();
    const worktreeFile = `${ctx.worktreePath}/src/index.ts`;
    const scratchpad = `${claudeScratchpadDirFor(ctx.worktreePath, UID)}/note.txt`;
    expect(run(`cat ${worktreeFile}`).decision).toBe("allow");
    expect(run(`touch ${scratchpad}`).decision).toBe("allow");
  });

  test("structural traversal and absolute needles fire before the advisory resolver", () => {
    const traversal = run("cat ../../agent-other/repo/.env");
    expect(traversal.reason).toContain("other agents");
    expect(traversal.reason).not.toContain("paths.allowRead/allowWrite");

    const sibling = run("cat /repo/.itsybitsy/agents/agent-other/repo/.env");
    expect(sibling.reason).toContain("other agents' directory");
    expect(sibling.reason).not.toContain("paths.allowRead/allowWrite");

    const main = run("cat /repo/src/index.ts");
    expect(main.reason).toContain("main repo");
    expect(main.reason).not.toContain("paths.allowRead/allowWrite");
  });

  test("canonical Bash and file aliases cannot enter main or sibling roots through an allow entry", async () => {
    const rootRepo = canonicalizeSandboxPath(join(home, "main"));
    const agentsDir = join(rootRepo, ".itsybitsy", "agents");
    const agentDir = join(agentsDir, "agent-abc123");
    const worktreePath = join(agentDir, "repo");
    const sibling = join(agentsDir, "agent-other", "repo");
    await mkdir(worktreePath, { recursive: true });
    await mkdir(sibling, { recursive: true });
    const aliases = [
      { path: join(home, "main-alias"), target: rootRepo, expected: "deny" },
      { path: join(home, "sibling-alias"), target: sibling, expected: "deny" },
      { path: join(home, "own-alias"), target: worktreePath, expected: "allow" },
    ] as const;
    for (const alias of aliases) await symlink(alias.target, alias.path);
    const layout = { agentDir, worktreePath, agentsDir, rootRepo };
    const access = buildAccessFor({ ...layout, paths: { allowWrite: aliases.map((alias) => alias.path) } });
    const ctx = makeCtx({ ...layout, access });
    for (const alias of aliases) {
      // The table itself permits these authored grants. Structural checks must
      // still reject main/sibling aliases for reads and nonexistent write leaves.
      expect(resolvePreparedAccess(access, alias.target, "write")).toBe("allow");
      for (const command of [`ls ${alias.path}`, `touch ${alias.path}/new.txt`]) {
        const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command }, cwd: worktreePath }), ctx);
        expect(result.decision).toBe(alias.expected);
        if (alias.expected === "deny") expect(result.reason).not.toContain("paths.allowRead/allowWrite");
      }
      for (const toolName of ["Write", "Edit", "Read"]) {
        const result = checkPathAccess(makeInput({ toolName, toolInput: { file_path: `${alias.path}/new.txt` }, cwd: worktreePath }), ctx);
        expect(result.decision).toBe(alias.expected);
        if (alias.expected === "deny") expect(result.reason).not.toContain("paths.allowRead/allowWrite");
      }
    }
  });
});

// ── settings*.json write protection ─────────────────────────────────────────

describe("checkPathAccess — .claude/settings*.json write protection", () => {
  // Use a worktree path that exists on disk so realpathSync() doesn't munge
  // our test values. /tmp is a safe root because path-resolution under it is
  // a no-op on macOS/Linux for these test paths (they don't exist; realpath
  // falls back to the resolve() result).
  test("Edit on .claude/settings.local.json → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Edit",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Write on .claude/settings.json → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Write",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Write on .claude/settings.foo.json → DENIED (matches settings*.json)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Write",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.foo.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("NotebookEdit on .claude/settings.local.json → DENIED", () => {
    const ctx = makeCtx({ allowList: ["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "Bash"] });
    const input = makeInput({
      toolName: "NotebookEdit",
      toolInput: { notebook_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("MultiEdit on .claude/settings.local.json → DENIED (boundary review fix 3)", () => {
    // MultiEdit was missing from WRITE_TOOLS, so an agent could self-escalate by
    // rewriting its own settings.local.json (which loadAgyEffectivePermissions
    // reads). Now gated like Write/Edit/NotebookEdit.
    const ctx = makeCtx({ allowList: ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash"] });
    const input = makeInput({
      toolName: "MultiEdit",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Write on .claude/other.json → ALLOWED (not a settings*.json)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Write",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/other.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("Write on .claude/sub/settings.local.json → ALLOWED (not directly in .claude/)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Write",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/sub/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("Read on .claude/settings.local.json → ALLOWED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("Glob on .claude/settings.local.json → ALLOWED (read-style tool)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Glob",
      toolInput: { path: "/repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  // ── Bash redirection / sed -i ────────────────────────────────────────────
  test("Bash: echo {} > .claude/settings.local.json → DENIED (relative)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "echo {} > .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: echo {} >> .claude/settings.json → DENIED (append, relative)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "echo {} >> .claude/settings.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: cat foo > .claude/settings.local.json → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat foo > .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: jq ... > .claude/settings.local.json → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "jq '.permissions' some.json > .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: sed -i ... .claude/settings.local.json → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "sed -i 's/x/y/' .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: sed -i'.bak' ... .claude/settings.local.json → DENIED (BSD sed)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "sed -i'.bak' 's/x/y/' .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: cat .claude/settings.local.json → ALLOWED (read-only)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("Bash: jq . .claude/settings.local.json → ALLOWED (no redirection)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "jq . .claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("Bash: grep foo .claude/settings.json → ALLOWED (read-only)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "grep foo .claude/settings.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  // ── Absolute path variants ──────────────────────────────────────────────
  test("Bash: > <worktree>/.claude/settings.local.json (absolute) → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "echo {} > /repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: sed -i ... <worktree>/.claude/settings.json (absolute) → DENIED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "sed -i 's/x/y/' /repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot modify their own .claude/settings");
  });

  test("Bash: cat <worktree>/.claude/settings.local.json (absolute, read-only) → ALLOWED", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cat /repo/.itsybitsy/agents/agent-abc123/repo/.claude/settings.local.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  // ── Edge cases ──────────────────────────────────────────────────────────
  test("Bash: redirect to .claude/other.json → ALLOWED (not settings*.json)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "echo {} > .claude/other.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("Bash: redirect to .claude/sub/settings.json → ALLOWED (not directly in .claude/)", () => {
    const ctx = makeCtx();
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "echo {} > .claude/sub/settings.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });
});

// ── agy boundary-file write protection (boundary review fix B) ───────────────

describe("checkPathAccess — .agents/ boundary-file write protection", () => {
  const HOOKS = "/repo/.itsybitsy/agents/agent-abc123/repo/.agents/hooks.json";
  const RULES = "/repo/.itsybitsy/agents/agent-abc123/repo/.agents/rules/itsybitsy-agent.md";

  test("Write on .agents/hooks.json → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: HOOKS } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("Edit on the rule file → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Edit", toolInput: { file_path: RULES } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("MultiEdit on .agents/hooks.json → DENIED", () => {
    const ctx = makeCtx({ allowList: ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash"] });
    const result = checkPathAccess(makeInput({ toolName: "MultiEdit", toolInput: { file_path: HOOKS } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("Bash: sed -i on .agents/hooks.json → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "sed -i 's/x/y/' .agents/hooks.json" } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("Bash: sed -i on the rule file (absolute) → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: `sed -i 's/x/y/' ${RULES}` } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("Bash: redirect into .agents/hooks.json → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "echo {} > .agents/hooks.json" } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("Read on .agents/hooks.json → ALLOWED (reads not gated)", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: HOOKS } }), ctx);
    expect(result.decision).toBe("allow");
  });

  test("Write on an unrelated .agents/ file → ALLOWED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/.agents/notes.md" } }),
      ctx,
    );
    expect(result.decision).toBe("allow");
  });

  test("Write on an unrelated worktree file → ALLOWED (regression)", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/src/index.ts" } }),
      ctx,
    );
    expect(result.decision).toBe("allow");
  });

  // ── obfuscated bash write-target spellings (boundary review round 4 fix 2) ──

  const WT = "/repo/.itsybitsy/agents/agent-abc123/repo";

  test.each([
    ["sed -i on .agents/rules/../hooks.json (relative, dotdot)", `sed -i 's/x/y/' .agents/rules/../hooks.json`, "agy hook/rule files"],
    ["sed -i on ./.agents/hooks.json (leading ./)", `sed -i 's/x/y/' ./.agents/hooks.json`, "agy hook/rule files"],
    ["sed -i on the absolute dotdot spelling", `sed -i 's/x/y/' ${WT}/.agents/rules/../hooks.json`, "agy hook/rule files"],
    ["sed -i on ./.claude/settings.local.json", `sed -i 's/x/y/' ./.claude/settings.local.json`, "cannot modify their own .claude/settings"],
    ["sed -i on .claude/x/../settings.local.json", `sed -i 's/x/y/' .claude/x/../settings.local.json`, "cannot modify their own .claude/settings"],
  ])("resolves obfuscated write targets: %s → deny", (_label, command, reasonPart) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(reasonPart);
  });

  test("redirect to the ../-obfuscated agy hooks path → deny", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "echo {} > .agents/rules/../hooks.json" } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("agy hook/rule files");
  });

  test("a same-named file in a subdirectory (sub/.agents/hooks.json) stays ALLOWED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "sed -i 's/x/y/' sub/.agents/hooks.json" } }), ctx);
    expect(result.decision).toBe("allow");
  });

  test("a same-named settings file in a subdirectory stays ALLOWED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "sed -i 's/x/y/' sub/.claude/settings.local.json" } }), ctx);
    expect(result.decision).toBe("allow");
  });

  // ── fd-prefixed redirects (boundary review round 5 fix 3) ─────────────────

  test.each([
    ["1> spaced onto the agy hooks file", "cat x 1> .agents/hooks.json", "agy hook/rule files"],
    ["1> glued onto the settings file", "cat x 1>.claude/settings.local.json", "cannot modify their own .claude/settings"],
    ["2>> glued onto the agy hooks file", "cat x 2>>.agents/hooks.json", "agy hook/rule files"],
    ["&> glued onto the settings file", "cat x &>.claude/settings.local.json", "cannot modify their own .claude/settings"],
  ])("fd/&-prefixed redirect (%s) → deny", (_label, command, reasonPart) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(reasonPart);
  });

  test.each([
    ["cat x 1> src/out.txt"],
    ["cat x 2>>notes.md"],
    ["cat x &>build.log"],
  ])("fd/&-prefixed redirect to an unrelated file (%s) → allow", (command) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("allow");
  });

  // ── `>|` force-clobber redirect (boundary review round 6 fix 2) ───────────

  test.each([
    [">| glued onto the settings file", "echo x >|.claude/settings.local.json", "cannot modify their own .claude/settings"],
    [">| spaced onto the agy hooks file", "echo x >| .agents/hooks.json", "agy hook/rule files"],
    ["1>| glued onto the settings file", "echo x 1>|.claude/settings.local.json", "cannot modify their own .claude/settings"],
  ])("force-clobber redirect (%s) → deny", (_label, command, reasonPart) => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(reasonPart);
  });

  test("force-clobber redirect to an unrelated file (>| build.log) → allow", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "echo x >| build.log" } }), ctx);
    expect(result.decision).toBe("allow");
  });
});

// ── parseIbCommand ───────────────────────────────────────────────────────────

describe("parseIbCommand", () => {
  test("joins an empty-word continuation and keeps continuations inside operands invalid", () => {
    const continuation = "\\" + "\n";
    for (const indent of ["", "  "]) {
      expect(parseIbCommand("ib retire " + continuation + indent + "foo")).toEqual({
        subcommand: "retire", targetId: "foo",
      });
    }
    expect(parseIbCommand("i" + continuation + "b retire foo")).toBeNull();
    expect(parseIbCommand("ib re" + continuation + "tire foo")).toBeNull();
    expect(parseIbCommand("ib retire fo" + continuation + "o")).toBeNull();
  });

  test("parses ib retire <id>", () => {
    const result = parseIbCommand("ib retire agent-abc12345");
    expect(result).toEqual({ subcommand: "retire", targetId: "agent-abc12345" });
  });

  test("parses ib rehire <id>", () => {
    const result = parseIbCommand("ib rehire agent-abc12345");
    expect(result).toEqual({ subcommand: "rehire", targetId: "agent-abc12345" });
  });

  test("parses ib merge <id> with flags", () => {
    const result = parseIbCommand("ib merge agent-abc12345 --force");
    expect(result).toEqual({ subcommand: "merge", targetId: "agent-abc12345" });
  });

  test("parses ib merge-check <id> (merge-check is unrestricted/read-only)", () => {
    const result = parseIbCommand("ib merge-check agent-abc12345");
    expect(result).toEqual({ subcommand: "merge-check", targetId: "agent-abc12345" });
  });

  test("parses ib resume <id>", () => {
    const result = parseIbCommand("ib resume agent-abc12345");
    expect(result).toEqual({ subcommand: "resume", targetId: "agent-abc12345" });
  });

  test("skips merge flags before the agent address", () => {
    const result = parseIbCommand("ib merge --force agent-abc12345");
    expect(result).toEqual({ subcommand: "merge", targetId: "agent-abc12345" });
  });

  test("parses ib send (send is parsed but unrestricted in access check)", () => {
    const result = parseIbCommand("ib send agent-abc12345 hello");
    expect(result).toEqual({ subcommand: "send", targetId: "agent-abc12345" });
  });

  test("returns null for non-ib command", () => {
    const result = parseIbCommand("git status");
    expect(result).toBeNull();
  });

  test("returns null for ib without subcommand", () => {
    const result = parseIbCommand("ib");
    expect(result).toBeNull();
  });

  test("returns null for ib without target id", () => {
    const result = parseIbCommand("ib retire");
    expect(result).toBeNull();
  });

  test("preserves a machine/repo/agent address", () => {
    const result = parseIbCommand("ib retire not/an/agent");
    expect(result).toEqual({ subcommand: "retire", targetId: "not/an/agent" });
  });
});

// ── checkIbCommandAccess ─────────────────────────────────────────────────────

describe("checkIbCommandAccess", () => {
  let tmpDir: string;
  let agentsDir: string;

  beforeEach(async () => {
    tmpDir = await import("fs/promises").then((fs) => fs.mkdtemp("/tmp/ib-test-ib-access-"));
    agentsDir = join(tmpDir, ".itsybitsy", "agents");
    const home = join(tmpDir, "home");
    setUserHome(home);
    await Bun.write(join(home, ".itsybitsy", "repos.json"), JSON.stringify({ version: 1, repos: [{ path: tmpDir, name: "repo" }] }));
  });

  afterEach(async () => {
    resetUserHome();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function writeAgentMeta(id: string, meta: object, dir = agentsDir): Promise<void> {
    const agentDir = join(dir, id);
    await mkdir(agentDir, { recursive: true });
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id, ...meta }));
  }

  async function writeRetiredMeta(id: string, meta: object): Promise<void> {
    const archiveKey = `20260703-120000-${id}`;
    const archiveDir = join(tmpDir, ".itsybitsy", "archive", archiveKey);
    await mkdir(archiveDir, { recursive: true });
    await Bun.write(join(archiveDir, "meta.json"), JSON.stringify({ id, ...meta }));
    await Bun.write(join(archiveDir, "retirement.json"), JSON.stringify({
      version: 1,
      agentId: id,
      retiredAt: "2026-07-03T12:00:00.000Z",
      repoPath: tmpDir,
      archiveKey,
      worktree: false,
      gitHead: null,
      headRef: null,
      untrackedFiles: [],
      prunedTeams: [],
    }));
  }

  test("denies agent-issued internal sandbox seal, including shell chaining", async () => {
    const direct = await checkIbCommandAccess("ib sandbox seal agent-target1", "agent-caller1", agentsDir);
    const chained = await checkIbCommandAccess("echo ok; ib sandbox seal agent-target1", "agent-caller1", agentsDir);
    const deleted = await checkIbCommandAccess("ib sandbox delete-seal agent-target1", "agent-caller1", agentsDir);
    const verified = await checkIbCommandAccess("ib sandbox verify-seal agent-target1", "agent-caller1", agentsDir);
    expect(direct?.decision).toBe("deny");
    expect(chained?.decision).toBe("deny");
    expect(deleted?.decision).toBe("deny");
    expect(verified?.decision).toBe("deny");
    expect(direct?.reason).toContain("internal operation");
    const continued = await checkIbCommandAccess("ib \\\nsandbox seal agent-target1", "agent-caller1", agentsDir);
    expect(continued?.decision).toBe("deny");
  });

  test("a false heredoc opener cannot hide a second command from a worker", async () => {
    await writeAgentMeta("agent-worker1", { agentType: "worker" });
    for (const command of [
      "ib list #<<EOF\ntouch pwned\nEOF",
      "ib list $[1<<EOF]\ntouch pwned\nEOF]",
      "ib list ${X:-<<EOF}\ntouch pwned\nEOF}",
      "ib list <<$'EOF'\nEOF\ntouch pwned\n$EOF",
    ]) {
      const result = await checkIbCommandAccess(command, "agent-worker1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("chained shell command");
    }
  });

  test("an unmasked heredoc body that does not tokenize gets the parsing reason, not 'internal operation'", async () => {
    // The walk stops at "$(…)", so the apostrophe in the body reaches the
    // tokenizer. The deny is the same; the reason must say why.
    await writeAgentMeta("agent-worker1", { agentType: "worker" });
    const result = await checkIbCommandAccess("cat > \"$(mktemp)\" <<'EOF'\nI didn't\nEOF", "agent-worker1", agentsDir);
    expect(result?.decision).toBe("deny");
    expect(result!.reason).toContain("unterminated shell quote");
    expect(result!.reason).toContain("counts as literal text");
    // A plain comment line before the heredoc does not stop the masking.
    expect(await checkIbCommandAccess("# write it\ncat > x.md <<'EOF'\nI didn't\nEOF", "agent-worker1", agentsDir)).toBeNull();
  });

  test("system agent Bash cannot invoke internal sandbox seal", async () => {
    expect((await checkIbCommandAccess("ib sandbox seal agent-target1", "@system", agentsDir))?.decision).toBe("deny");
  });

  test("agents cannot invoke internal hook dispatch under another identity", async () => {
    for (const command of [
      "ib hook-check-path agent-target1",
      "ib hook-status agent-target1",
      "ib hook-mark-running agent-target1",
      "ib hook-permission-denied agent-target1",
      "ib hooks session-start agent-target1",
      "ib hooks intercept-task agent-target1",
      "ib hooks inject-timestamp agent-target1",
      "ib hook-check-path @system",
      "ib hook-status @system",
      "ib hook-mark-running @system",
      "ib hook-permission-denied @system",
      "ib hooks session-start @system",
      "/usr/local/bin/ib hooks session-start agent-target1",
      "command ib hook-status agent-target1",
      "ib write-pid agent-target1 123",
      "ib write-proxy-pid agent-target1 123 4567",
      "ib sandbox-collector attach --dir /tmp/x",
      "ib sandbox-collector serve",
      "ib sandbox-collector stop",
      "ib sandbox-log-stream --predicate foo",
      "ib sandbox-proxy-launch --port 4567",
      "ib sandbox-proxy --port 4567",
    ]) {
      const result = await checkIbCommandAccess(command, "agent-caller1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result?.reason).toContain("internal operation");
    }
  });

  test("ib ack admits the target's manager and spawner, and denies an unrelated worker", async () => {
    await writeAgentMeta("agent-target1", {
      manager: "agent-manager1",
      spawned_by: { agent_id: "agent-spawner1", repo_path: tmpDir },
    });
    await writeAgentMeta("agent-other111", { agentType: "worker" });

    expect(await checkIbCommandAccess("ib ack agent-target1", "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib ack agent-target1", "agent-spawner1", agentsDir)).toBeNull();
    const denied = await checkIbCommandAccess("ib ack agent-target1", "agent-other111", agentsDir);
    expect(denied?.decision).toBe("deny");
    expect(denied?.reason).toBe("Access denied: only the manager, spawner, or responsible coordinator of 'agent-target1' can run 'ib ack'");
  });

  test("ib ack scopes manager and ordinary spawner IDs to their respective repos", async () => {
    const spawnerRepo = join(tmpDir, "spawner");
    const spawnerAgents = join(spawnerRepo, ".itsybitsy", "agents");
    await Bun.write(join(tmpDir, "home", ".itsybitsy", "repos.json"), JSON.stringify({
      version: 1,
      repos: [{ path: tmpDir, name: "repo" }, { path: spawnerRepo, name: "spawner" }],
    }));
    for (const dir of [agentsDir, spawnerAgents]) {
      await writeAgentMeta("agent-manager1", {}, dir);
      await writeAgentMeta("agent-spawner1", {}, dir);
    }
    await writeAgentMeta("agent-target1", {
      manager: "agent-manager1",
      spawned_by: { agent_id: "agent-spawner1", repo_path: spawnerRepo },
    });

    const command = "ib ack @repo/agent-target1";
    expect(await checkIbCommandAccess(command, "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess(command, "agent-spawner1", spawnerAgents)).toBeNull();
    expect((await checkIbCommandAccess(command, "agent-manager1", spawnerAgents))?.decision).toBe("deny");
    expect((await checkIbCommandAccess(command, "agent-spawner1", agentsDir))?.decision).toBe("deny");
  });

  test("ib ack matches the repo coordinator's stable spawner attribution", async () => {
    const spawnerRepo = join(tmpDir, "site.me");
    const spawnerAgents = join(spawnerRepo, ".itsybitsy", "agents");
    const otherRepo = join(tmpDir, "other", "site.me");
    const otherAgents = join(otherRepo, ".itsybitsy", "agents");
    const stableId = getCoordinatorAgentId(spawnerRepo);
    const coordinatorId = `${stableId}-ab12`;
    await writeAgentMeta(stableId, { agentType: "worker" }, spawnerAgents);
    for (const dir of [spawnerAgents, otherAgents]) {
      await writeAgentMeta(coordinatorId, { agentType: "repo-coordinator", worktree: false }, dir);
    }
    await writeAgentMeta("agent-target1", {
      spawned_by: { agent_id: `@${stableId}`, repo_path: spawnerRepo },
    });

    const command = "ib ack @repo/agent-target1";
    expect(await checkIbCommandAccess(command, coordinatorId, spawnerAgents)).toBeNull();
    expect((await checkIbCommandAccess(command, stableId, spawnerAgents))?.decision).toBe("deny");
    expect((await checkIbCommandAccess(command, coordinatorId, otherAgents))?.decision).toBe("deny");
  });

  test("@<coordinator-id> sentinel: the coordinator of a dotted folder, site_me, passes the ownership gate", async () => {
    const siteParent = await mkdtemp("/tmp/ib-test-ib-access-site-");
    try {
      const siteRepo = join(siteParent, "site.me");
      const siteAgents = join(siteRepo, ".itsybitsy", "agents");
      await mkdir(join(siteAgents, "site_me"), { recursive: true });
      await Bun.write(join(siteAgents, "site_me", "meta.json"), JSON.stringify({ id: "site_me", agentType: "repo-coordinator", worktree: false }));
      await Bun.write(join(tmpDir, "home", ".itsybitsy", "repos.json"), JSON.stringify({
        version: 1,
        repos: [{ path: tmpDir, name: "repo" }, { path: siteRepo, name: "siteme" }],
      }));
      // Workers it spawned in the other repo: no manager, only the sentinel.
      // `merge` is not covered by the same-repo coordinator bypass.
      await writeAgentMeta("agent-target1", {
        manager: null,
        spawned_by: { agent_id: `@${getCoordinatorAgentId(siteRepo)}`, repo_path: siteRepo },
      });
      expect(await checkIbCommandAccess("ib merge agent-target1 --force", "site_me", siteAgents)).toBeNull();

      // A sentinel stamped from the raw folder name does not match its id.
      await writeAgentMeta("agent-target2", {
        manager: null,
        spawned_by: { agent_id: "@site.me", repo_path: siteRepo },
      });
      expect((await checkIbCommandAccess("ib merge agent-target2 --force", "site_me", siteAgents))?.decision).toBe("deny");
    } finally {
      await rm(siteParent, { recursive: true, force: true });
    }
  });

  test("bare ib ack defers to the CLI", async () => {
    expect(await checkIbCommandAccess("ib ack", "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib ack ", "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib ack", "@system", "", join(tmpDir, "home", ".itsybitsy"))).toBeNull();
  });

  test("denies agent-issued sandbox refresh, including refresh all", async () => {
    expect((await checkIbCommandAccess("ib sandbox refresh agent-target1", "agent-caller1", agentsDir))?.decision).toBe("deny");
    expect((await checkIbCommandAccess("ib sandbox refresh --all", "agent-caller1", agentsDir))?.decision).toBe("deny");
  });

  test("allows rehire when calling agent is the archived target's manager", async () => {
    await writeRetiredMeta("agent-target1", { manager: "agent-manager1" });
    const result = await checkIbCommandAccess(
      "ib rehire agent-target1",
      "agent-manager1",
      agentsDir,
    );
    expect(result).toBeNull();
  });

  test("allows a manager to reach the precise CLI error for a legacy archive", async () => {
    const id = "agent-legacy1";
    await writeRetiredMeta(id, { manager: "agent-manager1" });
    await rm(
      join(
        tmpDir,
        ".itsybitsy",
        "archive",
        `20260703-120000-${id}`,
        "retirement.json",
      ),
    );

    const result = await checkIbCommandAccess(
      `ib rehire ${id}`,
      "agent-manager1",
      agentsDir,
    );

    expect(result).toBeNull();
  });

  test("denies rehire when caller is not the archived target's manager", async () => {
    await writeRetiredMeta("agent-target1", { manager: "agent-manager1" });
    const result = await checkIbCommandAccess(
      "ib rehire agent-target1",
      "agent-other111",
      agentsDir,
    );
    expect(result?.decision).toBe("deny");
    expect(result?.reason).toContain("only the manager");
  });

  test("rehire resolves an exact archived nickname for the manager", async () => {
    setUserHome(join(tmpDir, "home"));
    try {
      await writeRetiredMeta("agent-target1", {
        manager: "agent-manager1",
        nickname: "old-name",
      });
      const result = await checkIbCommandAccess(
        "ib rehire old-name",
        "agent-manager1",
        agentsDir,
      );
      expect(result).toBeNull();
    } finally {
      resetUserHome();
    }
  });

  // A sandboxed worktree agent's profile does not grant <repo>/.itsybitsy/archive,
  // so this rule cannot see an archived agent's manager. `ib rehire` then goes to
  // the caller's watchdog, which runs this rule again where the archive is
  // readable (lifecycle-broker.ts) — so the hook must not deny first.
  describe("rehire when the sandbox hides the archive", () => {
    const archiveRoot = () => join(tmpDir, ".itsybitsy", "archive");

    /** Make the archive unlistable, as the kernel sandbox does. */
    async function hideArchive(): Promise<void> {
      await chmod(archiveRoot(), 0o000);
    }

    beforeEach(async () => {
      // Keep the cross-repo fallback off the real registry.
      setUserHome(join(tmpDir, "home"));
      await writeRetiredMeta("agent-target1", { manager: "agent-manager1" });
    });

    afterEach(async () => {
      setSandboxedProcessOverride(null);
      resetUserHome();
      await chmod(archiveRoot(), 0o755).catch(() => {});
    });

    test("leaves the decision to the watchdog", async () => {
      setSandboxedProcessOverride(() => true);
      await hideArchive();
      // Not even the target's manager could be recognised here.
      expect(await checkIbCommandAccess("ib rehire agent-target1", "agent-manager1", agentsDir)).toBeNull();
      expect(await checkIbCommandAccess("ib rehire agent-target1", "agent-other111", agentsDir)).toBeNull();
    });

    test("defers a bare name that also exists on a connected peer", async () => {
      setSandboxedProcessOverride(() => true);
      await hideArchive();
      const generation = crypto.randomUUID();
    await Bun.write(join(tmpDir, "home", ".itsybitsy", "peer", "endpoint.lock"), process.pid + "\n" + generation);
      await Bun.write(join(tmpDir, "home", ".itsybitsy", "peer", "remote-agents.json"), JSON.stringify({ generation, peers: [{
        name: "other", id: "peer", connected: true, lastOkAt: 1,
        agents: [{ repo: "app", id: "agent-target1", nickname: null, state: "waiting" }],
      }] }));
      expect(await checkIbCommandAccess("ib rehire agent-target1", "agent-manager1", agentsDir)).toBeNull();
    });

    test("still decides when the sandbox can read the archive (a worktree:false agent)", async () => {
      setSandboxedProcessOverride(() => true);
      const result = await checkIbCommandAccess("ib rehire agent-target1", "agent-other111", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result?.reason).toContain("only the manager");
      expect(await checkIbCommandAccess("ib rehire agent-target1", "agent-manager1", agentsDir)).toBeNull();
    });

    test("an unreadable archive outside the sandbox is still a denial", async () => {
      setSandboxedProcessOverride(() => false);
      await hideArchive();
      const result = await checkIbCommandAccess("ib rehire agent-target1", "agent-manager1", agentsDir);
      expect(result?.decision).toBe("deny");
    });

    test("an ACTIVE target is still decided here, from its meta.json", async () => {
      setSandboxedProcessOverride(() => true);
      await hideArchive();
      await writeAgentMeta("agent-active11", { id: "agent-active11", manager: "agent-manager1" });
      const result = await checkIbCommandAccess("ib rehire agent-active11", "agent-other111", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result?.reason).toContain("only the manager");
    });

    test("only rehire is left open: retire and merge of an unknown id are denied", async () => {
      setSandboxedProcessOverride(() => true);
      await hideArchive();
      for (const command of ["ib retire agent-target1", "ib merge agent-target1"]) {
        expect((await checkIbCommandAccess(command, "agent-manager1", agentsDir))?.decision).toBe("deny");
      }
    });
  });

  // The watchdog lifecycle broker calls the rule with structured arguments
  // (lifecycle-broker.ts). There, null must mean "allowed" and nothing else.
  describe("checkManagerCommandAccess (the rule, without a command line)", () => {
    test("ownArchiveOnly prefers a valid legacy manifest over a newer historical archive", async () => {
      const id = "agent-target1";
      await writeRetiredMeta(id, { manager: "agent-manager1" });
      const key = `20260703-120000-${id}`;
      const file = join(tmpDir, ".itsybitsy", "archive", key, "retirement.json");
      const manifest = await Bun.file(file).json();
      await Bun.write(file, JSON.stringify({ ...manifest, worktree: true, gitHead: "a".repeat(40), headRef: `refs/ittybitty/retired/${key}/head` }));
      const newer = join(tmpDir, ".itsybitsy", "archive", `20260704-120000-${id}`);
      await mkdir(newer, { recursive: true });
      await Bun.write(join(newer, "meta.json"), JSON.stringify({ id, manager: "agent-manager2" }));
      const opts = { ownArchiveOnly: true };
      expect(await checkManagerCommandAccess("rehire", id, "agent-manager1", agentsDir, opts)).toBeNull();
      expect((await checkManagerCommandAccess("rehire", id, "agent-manager2", agentsDir, opts))?.decision).toBe("deny");
    });
    test("allows the manager and denies a stranger", async () => {
      await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
      expect(await checkManagerCommandAccess("retire", "agent-target1", "agent-manager1", agentsDir)).toBeNull();
      const denied = await checkManagerCommandAccess("merge", "agent-target1", "agent-other111", agentsDir);
      expect(denied?.decision).toBe("deny");
      expect(denied?.reason).toContain("only the manager or spawner of 'agent-target1' can run 'ib merge'");
    });

    test("a command it does not gate, or a target that is not an agent id, is denied", async () => {
      await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
      for (const [subcommand, target] of [
        ["list", "agent-target1"],
        ["nuke", "agent-target1"],
        ["retire", "../agent-target1"],
        ["retire", ""],
      ] as const) {
        const result = await checkManagerCommandAccess(subcommand, target, "agent-manager1", agentsDir);
        expect(result?.decision).toBe("deny");
      }
    });

    test("an id that starts with '-' is a target here, not a flag", async () => {
      await writeAgentMeta("-v", { id: "-v", manager: "agent-manager1" });
      expect(await checkManagerCommandAccess("retire", "-v", "agent-manager1", agentsDir)).toBeNull();
      expect((await checkManagerCommandAccess("retire", "-v", "agent-other111", agentsDir))?.decision).toBe("deny");
    });

    test("callerMeta replaces the read of the caller's own file", async () => {
      await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
      // On disk the caller claims to be a coordinator.
      await writeAgentMeta("agent-other111", { id: "agent-other111", agentType: "repo-coordinator" });
      expect(await checkManagerCommandAccess("retire", "agent-target1", "agent-other111", agentsDir)).toBeNull();
      const verified = await checkManagerCommandAccess("retire", "agent-target1", "agent-other111", agentsDir, {
        callerMeta: { id: "agent-other111", agentType: "worker" },
      });
      expect(verified?.decision).toBe("deny");
      // And the reverse: a verified coordinator needs no file.
      expect(await checkManagerCommandAccess("retire", "agent-target1", "agent-nofile1", agentsDir, {
        callerMeta: { id: "agent-nofile1", agentType: "repo-coordinator" },
      })).toBeNull();
    });

    test("ownArchiveOnly decides a rehire from the caller's own archive alone", async () => {
      await writeRetiredMeta("agent-target1", { manager: "agent-manager1" });
      // An active record naming someone else as manager does not count.
      await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-other111" });
      const opts = { ownArchiveOnly: true };
      expect(await checkManagerCommandAccess("rehire", "agent-target1", "agent-manager1", agentsDir, opts)).toBeNull();
      const stranger = await checkManagerCommandAccess("rehire", "agent-target1", "agent-other111", agentsDir, opts);
      expect(stranger?.decision).toBe("deny");
      expect(stranger?.reason).toContain("only the manager or spawner");

      const missing = await checkManagerCommandAccess("rehire", "agent-nowhere1", "agent-manager1", agentsDir, opts);
      expect(missing?.reason).toContain("retired agent 'agent-nowhere1' not found in this repository");
      expect((await checkManagerCommandAccess("retire", "agent-target1", "agent-manager1", agentsDir, opts))?.decision).toBe("deny");
    });
  });

  test("allows retire when calling agent is the manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-manager1", agentsDir);
    expect(result).toBeNull();
  });

  test("denies retire when calling agent is NOT the manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-other111", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("only the manager");
  });

  test("denies retire when agent has no manager set", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-manager1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("denies retire when target agent not found in any repo", async () => {
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-manager1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("Agent not found: agent-target1");
  });

  test("allows merge when calling agent is the manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib merge agent-target1 --force", "agent-manager1", agentsDir);
    expect(result).toBeNull();
  });

  test("denies nuke even when calling agent is the manager — nuke is user-only", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib nuke agent-target1", "agent-manager1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("denies bare `ib nuke` (nuke-all) for an agent — user-only", async () => {
    const result = await checkIbCommandAccess("ib nuke --force", "agent-manager1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("denies outbound Telegram commands to a regular agent — system coordinator only", async () => {
    for (const command of [
      "ib tgsend hello",
      "ib tgsendfile /tmp/report.png caption --photo",
      "ib tgreact 👍 --message-id 12",
      "ib tgreact --clear",
      "/usr/local/bin/ib tgsend hello",
      "ib tgsend <<'EOF'\nhello\nEOF",
    ]) {
      const result = await checkIbCommandAccess(command, "agent-manager1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("system coordinator only");
    }
  });

  test("a message that only mentions ib tgsend is not a Telegram send", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "use ib tgsend to reply"', "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib send agent-target1 <<'EOF'\nib tgsend hello\nEOF", "agent-manager1", agentsDir)).toBeNull();
  });

  test("denies ib bounce to a regular agent — system coordinator only", async () => {
    for (const command of ["ib bounce", "/usr/local/bin/ib bounce"]) {
      const result = await checkIbCommandAccess(command, "agent-manager1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib bounce' is for the system coordinator only");
    }
  });

  test("a message that only mentions ib bounce is not a bounce", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "ask @system to run ib bounce"', "agent-manager1", agentsDir)).toBeNull();
  });

  const EXPORT_LOGS_COMMANDS = [
    "ib export-logs",
    "ib export-logs laptop",
    `ib export-logs ${"a".repeat(64)} --out /tmp/logs`,
    "ib export-logs --help",
    "/usr/local/bin/ib export-logs",
    "ib export-l''ogs",
  ];

  test("denies ib export-logs to a regular agent and says to ask the user", async () => {
    for (const command of EXPORT_LOGS_COMMANDS) {
      const result = await checkIbCommandAccess(command, "agent-manager1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib export-logs' is for the user (and the system coordinator) only");
      expect(result!.reason).toContain("Ask the user to run it");
    }
  });

  test("a message that only mentions ib export-logs is not an export", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "ask the user to run ib export-logs"', "agent-manager1", agentsDir)).toBeNull();
  });

  // Reads: allowed for every agent.
  const NOTES_READ_COMMANDS = [
    "ib notes show app",
    "/usr/local/bin/ib notes show app",
    "ib no''tes sh\"ow\" app",
    "ib notes",
    "ib notes --help",
    "ib notes -h",
    "ib notes show --help",
  ];

  // Writes: denied to every agent that is not a coordinator.
  const NOTES_WRITE_COMMANDS = [
    "ib notes set app run the tests before merging",
    "ib notes set app <<'EOF'\nline one\nline two\nEOF",
    "ib notes clear app",
    "ib notes set --help",
    "/usr/local/bin/ib notes clear app",
  ];

  // The forms a coordinator uses. Every one is allowed for a coordinator.
  const NOTES_COMMANDS = [...NOTES_READ_COMMANDS, ...NOTES_WRITE_COMMANDS];

  const NON_COORDINATORS = ["agent-worker1", "agent-manager1", "agent-nometa1"];

  test("any agent may read notes: ib notes show and help are allowed to a worker, a manager and a caller without meta", async () => {
    await writeAgentMeta("agent-worker1", { agentType: "worker" });
    await writeAgentMeta("agent-manager1", { agentType: "manager" });
    for (const caller of NON_COORDINATORS) {
      for (const command of NOTES_READ_COMMANDS) {
        expect(await checkIbCommandAccess(command, caller, agentsDir)).toBeNull();
      }
    }
  });

  test("denies ib notes set and clear to a worker, a manager and a caller without meta — coordinators only", async () => {
    await writeAgentMeta("agent-worker1", { agentType: "worker" });
    await writeAgentMeta("agent-manager1", { agentType: "manager" });
    const disguised = [
      "ib no''tes clear app",
      "ib notes se''t app x",
      'ib notes "clear" app',
      "ib list;ib notes clear app",
    ];
    for (const caller of NON_COORDINATORS) {
      for (const command of [...NOTES_WRITE_COMMANDS, ...disguised]) {
        const result = await checkIbCommandAccess(command, caller, agentsDir);
        expect(result?.decision).toBe("deny");
        expect(result!.reason).toContain("'ib notes set' and 'ib notes clear' are for coordinators only");
        expect(result!.reason).toContain("Report to your manager");
      }
    }
  });

  test("a token after notes that is not a literal show or help flag is denied, since the shell may run set or clear from it", async () => {
    // The shell runs `ib notes set` or `ib notes clear` for every command but
    // the last, and none of them has a literal `set` or `clear` token right
    // after `notes`. The later chained-command check denies the redirect but
    // lets parameter expansion and heredocs through, so this gate has to deny
    // them. In the heredoc forms, `show`, `h` and `-help` are the heredoc
    // delimiter (`<<-` then `h`), not the verb.
    for (const command of [
      "ib notes ${X:-set} app x",
      "ib notes $UNSET set app x",
      "ib notes 2>/dev/null set app x",
      "ib notes <<show set app x\nshow",
      "ib notes << show set app x\nshow",
      "ib notes <<'show' clear app\nshow",
      "ib notes <<-h clear app\nh",
      "ib notes <<--help clear app\n-help",
      "ib notes bogus app",
    ]) {
      const result = await checkIbCommandAccess(command, "agent-worker1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib notes set' and 'ib notes clear' are for coordinators only");
    }
  });

  test("a message or heredoc body that only mentions ib notes is not a notes command", async () => {
    await writeAgentMeta("agent-target1", { manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "ask a coordinator to run ib notes set app x"', "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib send agent-target1 <<'EOF'\nib notes clear app\nEOF", "agent-manager1", agentsDir)).toBeNull();
  });

  test("per-repo coordinator CAN run ib notes", async () => {
    await writeAgentMeta("itsybitsy", { agentType: "repo-coordinator" });
    for (const command of NOTES_COMMANDS) {
      expect(await checkIbCommandAccess(command, "itsybitsy", agentsDir)).toBeNull();
    }
  });

  test("@system CAN run ib notes", async () => {
    for (const command of NOTES_COMMANDS) {
      expect(await checkIbCommandAccess(command, "@system", agentsDir)).toBeNull();
    }
  });

  const PEER_LIST_COMMANDS = [
    "ib peer list",
    "/usr/local/bin/ib peer list",
    "ib 'peer' list",
    "ib pe''er l\\ist",
  ];

  const RESTRICTED_PEER_COMMANDS = [
    "ib peer",
    "ib peer id",
    "ib peer remove laptop-b",
    `ib peer remove ${"a".repeat(64)}`,
    "ib peer attach laptop-b/app/worker",
    "ib peer pair laptop-b",
    "ib peer add laptop-b",
    "ib peer rename laptop-b other-name",
    "ib peer trust laptop-b",
    "ib peer export",
    "ib peer future-verb",
    "ib peer --help",
    "ib peer --list",
    "ib peer list --json",
    "ib peer list --help",
    "ib peer list laptop-b",
    "ib peer list ''",
    "ib peer list --",
    "ib peer $VERB",
    "ib peer list $EXTRA",
    "/usr/local/bin/ib peer id",
    // Glued to an operator: tokenizeBashPaths splits only on whitespace.
    "ib list;ib peer id",
    "ib list&&ib peer id",
    "ib list|ib peer id",
    "ib list;(ib peer id)",
    "ib list||ib peer list",
    "ib list&ib peer list",
    "ib list `ib peer id`",
    "ib peer;true",
    "ib peer>/tmp/peer-out",
    "ib peer<<<x",
    "ib peer list>/tmp/peer-out",
    "ib peer list;ib peer remove laptop-b",
    "ib peer <<list remove laptop-b\nlist",
    // Quotes or escapes inside the word.
    "ib pe''er id",
    'ib "pe"er id',
    "ib p\\eer id",
  ];
  const PEER_COMMANDS = [...PEER_LIST_COMMANDS, ...RESTRICTED_PEER_COMMANDS];

  test("denies every ib peer subcommand to a regular agent — user-only", async () => {
    for (const command of PEER_COMMANDS) {
      const result = await checkIbCommandAccess(command, "agent-manager1", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib peer' is a user-only command");
    }
  });

  test("a message that only mentions ib peer is not a peer command", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "ask the user to run ib peer remove x"', "agent-manager1", agentsDir)).toBeNull();
    expect(await checkIbCommandAccess("ib send agent-target1 <<'EOF'\nib peer id\nEOF", "agent-manager1", agentsDir)).toBeNull();
  });

  test("other ib commands whose names start with peer are not gated", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess("ib send agent-target1 peer", "agent-manager1", agentsDir)).toBeNull();
  });

  test("denies ib move to a manager, its own sub-agent included, and to a repo coordinator — user-only", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    for (const [command, caller] of [
      ["ib move agent-target1 laptop-b --check", "agent-manager1"],
      ["ib move laptop-b/agent-target1 laptop-a --check", "agent-manager1"],
      ["ib list;ib move agent-target1 laptop-b", "agent-manager1"],
      ["ib move agent-target1 laptop-b --check", "itsybitsy"],
    ]) {
      const result = await checkIbCommandAccess(command!, caller!, agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib move' is a user-only command");
    }
  });

  test("a message that only mentions ib move is not a move", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    expect(await checkIbCommandAccess('ib send agent-target1 "ask the user to run ib move x laptop-b --check"', "agent-manager1", agentsDir)).toBeNull();
  });

  test("merge-check is unrestricted — returns null even for non-manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib merge-check agent-target1", "agent-other111", agentsDir);
    expect(result).toBeNull();
  });

  test("send is unrestricted — returns null even for non-manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib send agent-target1 hello", "agent-other111", agentsDir);
    expect(result).toBeNull();
  });

  test("look is unrestricted — returns null for non-manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib look agent-target1", "agent-other111", agentsDir);
    expect(result).toBeNull();
  });

  test("diff is unrestricted — returns null for non-manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib diff agent-target1", "agent-other111", agentsDir);
    expect(result).toBeNull();
  });

  test("non-ib command is ignored — returns null", async () => {
    const result = await checkIbCommandAccess("git status", "agent-manager1", agentsDir);
    expect(result).toBeNull();
  });

  test("denies cross-repo retire: target in different repo not found in agentsDir", async () => {
    // Target only exists in a different agentsDir, not the caller's
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-manager1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("denies resume when not the manager", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib resume agent-target1", "agent-sibling1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  // ── Per-repo coordinator bypass (SPEC §12.2) ──────────────────────────────

  test("per-repo coordinator CAN retire a non-child regular agent in its own repo", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-someone" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "itsybitsy", agentsDir);
    expect(result).toBeNull();
  });

  test("per-repo coordinator CAN rehire a retired non-child in its own repo", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeRetiredMeta("agent-target1", { manager: "agent-someone" });
    const result = await checkIbCommandAccess(
      "ib rehire agent-target1",
      "itsybitsy",
      agentsDir,
    );
    expect(result).toBeNull();
  });

  test("per-repo coordinator CAN reassign a non-child regular agent in its own repo", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-someone" });
    const result = await checkIbCommandAccess("ib reassign agent-target1 agent-newmgr1", "itsybitsy", agentsDir);
    expect(result).toBeNull();
  });

  test("per-repo coordinator CANNOT nuke any agent — nuke is user-only", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-someone" });
    const result = await checkIbCommandAccess("ib nuke agent-target1", "itsybitsy", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("per-repo coordinator CANNOT send to Telegram — system coordinator only", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    for (const command of ["ib tgsend hello", "ib tgsendfile /tmp/a.txt", "ib tgreact 👍"]) {
      const result = await checkIbCommandAccess(command, "itsybitsy", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("system coordinator only");
    }
  });

  test("per-repo coordinator CANNOT run ib peer — user-only", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    for (const command of PEER_COMMANDS) {
      const result = await checkIbCommandAccess(command, "itsybitsy", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib peer' is a user-only command");
    }
  });

  test("per-repo coordinator CANNOT bounce ib watch — system coordinator only", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    const result = await checkIbCommandAccess("ib bounce", "itsybitsy", agentsDir);
    expect(result?.decision).toBe("deny");
    expect(result!.reason).toContain("'ib bounce' is for the system coordinator only");
  });

  test("per-repo coordinator CANNOT export the watch logs — user and system coordinator only", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    for (const command of EXPORT_LOGS_COMMANDS) {
      const result = await checkIbCommandAccess(command, "itsybitsy", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("'ib export-logs' is for the user (and the system coordinator) only");
    }
  });

  test("per-repo coordinator CANNOT merge a non-child regular agent", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-someone" });
    const result = await checkIbCommandAccess("ib merge agent-target1", "itsybitsy", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("per-repo coordinator CANNOT retire another coordinator", async () => {
    await writeAgentMeta("itsybitsy", { id: "itsybitsy", agentType: "repo-coordinator" });
    await writeAgentMeta("other-repo", { id: "other-repo", agentType: "repo-coordinator" });
    const result = await checkIbCommandAccess("ib retire other-repo", "itsybitsy", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("regular (non-coordinator) caller still cannot retire a non-child", async () => {
    // Caller has meta.json but coordinator is not true
    await writeAgentMeta("agent-caller1", { id: "agent-caller1" });
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-someone" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-caller1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("missing caller meta.json falls through to existing manager check (denies non-manager)", async () => {
    // No caller meta written — only target
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "agent-nometa1", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  // ── @system bypass ─────────────────────────────────────────────────────────

  test("@system can run retire on any agent regardless of manager/spawner", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib retire agent-target1", "@system", agentsDir);
    expect(result).toBeNull();
  });

  test("@system can run merge on any agent", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib merge agent-target1 --force", "@system", agentsDir);
    expect(result).toBeNull();
  });

  test("@system can send, send files, and react on Telegram", async () => {
    for (const command of ["ib tgsend hello", "ib tgsendfile /tmp/a.txt", "ib tgreact 👍", "ib tgreact --clear"]) {
      expect(await checkIbCommandAccess(command, "@system", agentsDir)).toBeNull();
    }
  });

  test("@system can bounce ib watch", async () => {
    expect(await checkIbCommandAccess("ib bounce", "@system", agentsDir)).toBeNull();
  });

  test("@system can export the watch logs", async () => {
    for (const command of EXPORT_LOGS_COMMANDS) {
      expect(await checkIbCommandAccess(command, "@system", agentsDir)).toBeNull();
    }
  });

  test("@system is denied ib move — user-only", async () => {
    const result = await checkIbCommandAccess("ib move laptop-b/agent-target1 laptop-a --check", "@system", agentsDir);
    expect(result?.decision).toBe("deny");
    expect(result!.reason).toContain("'ib move' is a user-only command");
  });

  test("@system can run exact ib peer list and the existing agent listing", async () => {
    for (const command of [...PEER_LIST_COMMANDS, "ib list"]) {
      expect(await checkIbCommandAccess(command, "@system", agentsDir)).toBeNull();
    }
  });

  test("@system is denied every other ib peer form", async () => {
    for (const command of RESTRICTED_PEER_COMMANDS) {
      const result = await checkIbCommandAccess(command, "@system", agentsDir);
      expect(result?.decision).toBe("deny");
      expect(result!.reason).toContain("only the user can run this form of 'ib peer'");
    }
  });

  test("@system may still send a message that only mentions ib peer, even with operators in it", async () => {
    for (const command of [
      'ib send agent-target1 "run ib list;ib peer id"',
      "ib send agent-target1 'ib list&&ib peer id'",
      "ib send agent-target1 <<'EOF'\nib list;ib peer id\nEOF",
    ]) {
      expect(await checkIbCommandAccess(command, "@system", agentsDir)).toBeNull();
    }
  });

  test("@system is also denied nuke — nuke is user-only, not even @system may run it", async () => {
    await writeAgentMeta("agent-target1", { id: "agent-target1", manager: "agent-manager1" });
    const result = await checkIbCommandAccess("ib nuke agent-target1", "@system", agentsDir);
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("@system must still resolve the manager-command target", async () => {
    const result = await checkIbCommandAccess("ib retire agent-target1", "@system", agentsDir);
    expect(result?.reason).toContain("Agent not found: agent-target1");
  });

  // ── --model on new-agent is user-only ──────────────────────────────────────

  test("denies `ib new-agent --model` for an agent — --model is user-only", async () => {
    const result = await checkIbCommandAccess(
      'ib new-agent --type worker --model claude:opus "do the thing"',
      "agent-manager1",
      agentsDir,
    );
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("denies `ib new --model` (alias) for an agent — --model is user-only", async () => {
    const result = await checkIbCommandAccess(
      'ib new --model codex:gpt-5.6-sol "task"',
      "agent-manager1",
      agentsDir,
    );
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("denies --model even when it trails the prompt", async () => {
    const result = await checkIbCommandAccess(
      'ib new-agent "task" --model claude:sonnet',
      "agent-manager1",
      agentsDir,
    );
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
  });

  test("@system is also denied --model on new-agent — user-only", async () => {
    const result = await checkIbCommandAccess(
      'ib new-agent --repo /some/repo --model claude:opus "task"',
      "@system",
      agentsDir,
    );
    expect(result).not.toBeNull();
    expect(result!.decision).toBe("deny");
    expect(result!.reason).toContain("user-only");
  });

  test("allows `ib new-agent` with the literal text '--model' inside the prompt (not the flag)", async () => {
    // A prompt body mentioning --model is not the flag; the leaf/spawn guards
    // still run elsewhere, but checkIbCommandAccess must not deny on the model
    // rule here (returns null so the normal path/spawn checks proceed).
    const result = await checkIbCommandAccess(
      'ib new-agent --type worker "fix the bug where --model is ignored"',
      "agent-manager1",
      agentsDir,
    );
    expect(result).toBeNull();
  });

  test("allows `ib new-agent` with no --model flag (returns null — model rule not triggered)", async () => {
    const result = await checkIbCommandAccess(
      'ib new-agent --type worker "implement feature"',
      "agent-manager1",
      agentsDir,
    );
    expect(result).toBeNull();
  });
});

// ── checkPathAccess: the paths access table ──────────────────────────────────

describe("checkPathAccess with the paths access table", () => {
  test("empty paths: a system path is DENIED (no permissive mode — the invariant)", () => {
    const ctx = makeCtx({ access: makeAccess() });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/usr/local/bin/someapp" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("empty paths: still allows the worktree (a runtime root)", () => {
    const ctx = makeCtx({ access: makeAccess() });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allowRead entries: allows matching paths (read)", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/home/user/data", "/var/log"] }) });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/home/user/data/file.csv" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("allowRead entries: denies non-matching paths", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/home/user/data", "/var/log"] }) });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/home/user/config/secret.json" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("step 10 (other agents) still blocks even if the path is in allowWrite", () => {
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/repo/.itsybitsy/agents"] }) });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/.itsybitsy/agents/agent-other/repo/src/index.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("step 11 (main repo) still blocks even if the path is in allowWrite", () => {
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/repo"] }) });
    const input = makeInput({
      toolName: "Read",
      toolInput: { file_path: "/repo/src/main.ts" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("Bash cd into an allowRead path is allowed (cd is a read)", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/home/user/project"] }) });
    const input = makeInput({
      toolName: "Bash",
      toolInput: { command: "cd /home/user/project" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });

  test("Glob path field against an allowRead entry is allowed", () => {
    const ctx = makeCtx({ access: makeAccess({ allowRead: ["/data/files"] }) });
    const input = makeInput({
      toolName: "Glob",
      toolInput: { pattern: "*.txt", path: "/data/files" },
    });
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
  });
});

// ── Claude project dir access (own spilled tool-results / transcripts) ──────

describe("checkPathAccess with own Claude project dir", () => {
  const WORKTREE = "/Users/test/repo/.itsybitsy/agents/agent-abc123/repo";
  const OWN_PROJECT_DIR = claudeProjectDirFor(WORKTREE);
  const OTHER_WORKTREE = "/Users/test/repo/.itsybitsy/agents/agent-other/repo";
  const OTHER_PROJECT_DIR = claudeProjectDirFor(OTHER_WORKTREE);

  // The project dir is a WRITE runtime root in the access table (appended by
  // agentPathAccessTable), so it is allowed by the resolver with EMPTY paths.
  function makeClaudeCtx(paths: Partial<PathsConfig> = {}): PathCheckContext {
    const agentDir = "/Users/test/repo/.itsybitsy/agents/agent-abc123";
    const agentsDir = "/Users/test/repo/.itsybitsy/agents";
    return {
      agentId: "agent-abc123",
      agentDir,
      worktreePath: WORKTREE,
      agentsDir,
      rootRepo: "/Users/test/repo",
      allowList: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
      access: buildAccessFor({ paths, agentDir, worktreePath: WORKTREE, agentsDir, rootRepo: "/Users/test/repo" }),
      protectedWritePaths: agentProtectedWritePaths(agentDir),
    };
  }

  // A read-only `~/.claude/**` outranks a writable `~/.claude`, so the runtime
  // root is the only write grant for the transcript. It must carry the name
  // Claude gives a repo path with spaces.
  test("own transcript is writable for a repo path with spaces", () => {
    const rootRepo = "/Users/test/Filing Cabinet/PEP";
    const agentsDir = `${rootRepo}/.itsybitsy/agents`;
    const claudeDir = join(userHome(), ".claude");
    const access = buildAccessFor({
      paths: { allowRead: [`${claudeDir}/**`], allowWrite: [claudeDir] },
      agentDir: `${agentsDir}/agent-abc123`,
      worktreePath: `${agentsDir}/agent-abc123/repo`,
      agentsDir,
      rootRepo,
    });
    const transcript = canonicalizeSandboxPath(
      `${claudeDir}/projects/-Users-test-Filing-Cabinet-PEP--itsybitsy-agents-agent-abc123-repo/abc-session.jsonl`,
    );
    expect(resolvePreparedAccess(access, transcript, "write")).toBe("allow");
  });

  test("allow own tool-results file", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OWN_PROJECT_DIR}/abc-session/tool-results/Read-123.txt` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("allow own transcript file directly under project dir", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OWN_PROJECT_DIR}/abc-session.jsonl` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("allow exact match on project dir path", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Read",
      toolInput: { file_path: OWN_PROJECT_DIR },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("deny sibling prefix dir with empty paths (boundary guard)", () => {
    const ctx = makeClaudeCtx();
    // A sibling dir whose encoded name is a prefix of ours plus "-extra"
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OWN_PROJECT_DIR}-extra/file.txt` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("deny ~/.claude/projects root with empty paths", () => {
    const ctx = makeClaudeCtx();
    const projectsRoot = join(require("os").homedir(), ".claude", "projects");
    const input = {
      toolName: "Read",
      toolInput: { file_path: projectsRoot },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("deny other agent's project dir with empty paths", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OTHER_PROJECT_DIR}/abc-session/tool-results/Read-123.txt` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("empty paths does not block own project dir (it is a runtime root)", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OWN_PROJECT_DIR}/abc-session/tool-results/Read-123.txt` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("own project dir allowed even with an unrelated allowRead entry", () => {
    const ctx = makeClaudeCtx({ allowRead: ["/var/log"] });
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${OWN_PROJECT_DIR}/abc-session.jsonl` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("Bash cd into own project dir with empty paths is allowed", () => {
    const ctx = makeClaudeCtx();
    const input = {
      toolName: "Bash",
      toolInput: { command: `cd ${OWN_PROJECT_DIR}` },
      cwd: WORKTREE,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("coordinator case: worktreePath === rootRepo, own project dir allowed", () => {
    const coordRepo = "/Users/test/repo";
    const coordProjectDir = claudeProjectDirFor(coordRepo);
    const agentDir = "/Users/test/repo/.itsybitsy/agents/itsybitsy";
    const agentsDir = "/Users/test/repo/.itsybitsy/agents";
    const ctx: PathCheckContext = {
      agentId: "itsybitsy",
      agentDir,
      worktreePath: coordRepo,
      agentsDir,
      rootRepo: coordRepo,
      allowList: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
      access: buildAccessFor({ agentDir, worktreePath: coordRepo, agentsDir, rootRepo: coordRepo }),
      protectedWritePaths: agentProtectedWritePaths(agentDir),
    };
    const input = {
      toolName: "Read",
      toolInput: { file_path: `${coordProjectDir}/session.jsonl` },
      cwd: coordRepo,
    };
    const result = checkPathAccess(input, ctx);
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });
});

// ── Phase B: own meta.json protection + resolver behaviour via the tools ─────

describe("checkPathAccess — own meta.json write protection (Phase B)", () => {
  const META = "/repo/.itsybitsy/agents/agent-abc123/meta.json";

  for (const tool of ["Write", "Edit", "MultiEdit"] as const) {
    test(`${tool} on own meta.json → DENIED`, () => {
      const ctx = makeCtx({ allowList: ["Read", "Write", "Edit", "MultiEdit", "Bash"] });
      const result = checkPathAccess(makeInput({ toolName: tool, toolInput: { file_path: META } }), ctx);
      expect(result.decision).toBe("deny");
      expect(result.reason).toBe(META_WRITE_DENY_REASON);
    });
  }

  test("a Bash redirect onto own meta.json → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({ toolName: "Bash", toolInput: { command: "echo {} > /repo/.itsybitsy/agents/agent-abc123/meta.json" } }),
      ctx,
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(META_WRITE_DENY_REASON);
  });

  test("a sed -i in-place edit of own meta.json → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({ toolName: "Bash", toolInput: { command: "sed -i 's/x/y/' /repo/.itsybitsy/agents/agent-abc123/meta.json" } }),
      ctx,
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(META_WRITE_DENY_REASON);
  });

  test("a redirect onto meta.json addressed relatively (../meta.json) → DENIED", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({
        toolName: "Bash",
        toolInput: { command: "echo {} > ../meta.json" },
        cwd: "/repo/.itsybitsy/agents/agent-abc123/repo",
      }),
      ctx,
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(META_WRITE_DENY_REASON);
  });

  test("READING own meta.json is denied by step 10 (own dir), not the meta guard", () => {
    const ctx = makeCtx();
    const result = checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: META } }), ctx);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("cannot access other agents' files");
  });
});

describe("checkPathAccess — reserved seal-helper result namespace", () => {
  const ownResult = "/repo/.itsybitsy/agents/agent-abc123/.ib-seal-helper-deadbeef/output";
  const otherResult = "/repo/.itsybitsy/agents/agent-other/.ib-seal-helper-cafebabe/result";
  const tmpResult = "/private/tmp/.ib-seal-helper-01234567-89ab-cdef-0123-456789abcdef/output";
  const writable = makeAccess(
    { allowRead: ["/private/tmp"], allowWrite: ["/private/tmp"] },
    { canSpawnChildren: true },
  );

  for (const [toolName, path] of [
    ["Write", ownResult],
    ["Edit", otherResult],
    ["MultiEdit", tmpResult],
  ] as const) {
    test(`${toolName} cannot write a reserved result in own, sibling, or private-tmp scope`, () => {
      const result = checkPathAccess(
        makeInput({ toolName, toolInput: { file_path: path } }),
        makeCtx({ access: writable, allowList: ["Read", "Write", "Edit", "MultiEdit", "Bash"] }),
      );
      expect(result).toEqual({ decision: "deny", reason: SEAL_HELPER_RESULT_WRITE_DENY_REASON });
    });
  }

  for (const command of [
    `echo forged > ${tmpResult}`,
    `rm -f ${tmpResult}`,
    `mv ${tmpResult} /private/tmp/forged-output`,
    `ln ${tmpResult} /private/tmp/forged-alias`,
    `ln -s ${tmpResult} /private/tmp/forged-symlink`,
    `cp -l ${tmpResult} /private/tmp/forged-cp-link`,
    `cp --link ${tmpResult} /private/tmp/forged-cp-long-link`,
    `cp -al ${tmpResult} /private/tmp/forged-cp-al-link`,
    `cp -fl ${tmpResult} /private/tmp/forged-cp-fl-link`,
    `mkdir /repo/.itsybitsy/agents/agent-other/.ib-seal-helper-deadbeef`,
  ]) {
    test(`Bash/translated run_command cannot mutate reserved result: ${command.split(" ")[0]}`, () => {
      const result = checkPathAccess(
        makeInput({ toolName: "Bash", toolInput: { command } }),
        makeCtx({ access: writable }),
      );
      expect(result.decision).toBe("deny");
      if (command.includes("/private/tmp/")) {
        expect(result.reason).toBe(SEAL_HELPER_RESULT_WRITE_DENY_REASON);
      }
    });
  }

  test("cp option terminator preserves protected source read semantics", () => {
    const result = checkPathAccess(
      makeInput({ toolName: "Bash", toolInput: { command: `cp -- -l ${tmpResult} /private/tmp/ordinary-copy` } }),
      makeCtx({ access: writable }),
    );
    expect(result.decision).toBe("allow");
  });

  test("reads remain governed normally and a broad private-tmp allow permits result reads", () => {
    const result = checkPathAccess(
      makeInput({ toolName: "Read", toolInput: { file_path: tmpResult } }),
      makeCtx({ access: writable }),
    );
    expect(result.decision).toBe("allow");
  });
});

describe("checkPathAccess — @system protected config writes (Phase B security)", () => {
  const ITSY = "/Users/test/.itsybitsy";
  // @system's whole ~/.itsybitsy is its worktree root, so the resolver WOULD
  // grant these writes; the protectedWritePaths guard denies them structurally.
  function systemCtx(): PathCheckContext {
    return {
      agentId: "@system",
      agentDir: ITSY,
      worktreePath: ITSY,
      agentsDir: "", // @system has no sibling-agents dir to isolate against
      rootRepo: ITSY,
      allowList: ["Read", "Write", "Edit", "MultiEdit", "Bash"],
      access: buildAccessFor({ agentDir: ITSY, worktreePath: ITSY, agentsDir: join(ITSY, "agents"), rootRepo: ITSY, canSpawnChildren: true }),
      protectedWritePaths: systemProtectedWritePaths(ITSY),
    };
  }
  const ALL_MD = join(ITSY, "agent-types", "_all.md");
  const CONFIG = join(ITSY, "config.json");

  test("the resolver alone WOULD allow the write (control): _all.md is under the worktree root", () => {
    // Prove the guard is doing the work, not the resolver: with no protected
    // list the same path resolves to allow.
    const ctx = { ...systemCtx(), protectedWritePaths: [] };
    expect(checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: ALL_MD } }), ctx).decision).toBe("allow");
  });

  for (const tool of ["Write", "Edit"] as const) {
    test(`@system ${tool} on _all.md → DENIED`, () => {
      const result = checkPathAccess(makeInput({ toolName: tool, toolInput: { file_path: ALL_MD } }), systemCtx());
      expect(result.decision).toBe("deny");
      expect(result.reason).toBe(protectedConfigWriteDenyReason(join(ITSY, "agent-types")));
    });
  }

  test("@system redirect onto _all.md → DENIED", () => {
    const result = checkPathAccess(
      makeInput({ toolName: "Bash", toolInput: { command: `echo x > ${ALL_MD}` }, cwd: ITSY }),
      systemCtx(),
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(protectedConfigWriteDenyReason(join(ITSY, "agent-types")));
  });

  test("@system protected Bash targets expand supported home anchors before matching", () => {
    setUserHome("/Users/test");
    try {
      const commands = [
        "ib list > ~/.itsybitsy/config.json",
        'ib list >"$HOME/.itsybitsy/config.json"',
        "ib list >> '${HOME}/.itsybitsy/config.json'",
        'sed -i s/x/y/ "~/.itsybitsy/config.json"',
      ];
      for (const command of commands) {
        const result = checkPathAccess(
          makeInput({ toolName: "Bash", toolInput: { command }, cwd: ITSY }),
          systemCtx(),
        );
        expect(result.decision).toBe("deny");
        expect(result.reason).toBe(protectedConfigWriteDenyReason(CONFIG));
      }
    } finally {
      resetUserHome();
    }
  });

  test("@system Read of _all.md → ALLOWED (writes blocked, reads untouched)", () => {
    const result = checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: ALL_MD } }), systemCtx());
    expect(result.decision).toBe("allow");
  });

  test("@system Write to config.json → DENIED (naming the file)", () => {
    const result = checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: CONFIG } }), systemCtx());
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(protectedConfigWriteDenyReason(CONFIG));
  });

  // ~/.itsybitsy/peer holds the iroh secret key and peers.json, the list of
  // installs trusted to connect; @system takes Telegram input.
  const PEER_DIR = join(ITSY, "peer");
  const PEERS_JSON = join(PEER_DIR, "peers.json");

  test("the resolver alone WOULD allow a write under peer/ (control)", () => {
    const ctx = { ...systemCtx(), protectedWritePaths: [] };
    expect(checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: PEERS_JSON } }), ctx).decision).toBe("allow");
  });

  for (const target of [PEERS_JSON, join(PEER_DIR, "secret.key"), join(PEER_DIR, "endpoint.lock")]) {
    test(`@system Write to ${target.slice(ITSY.length + 1)} → DENIED`, () => {
      const result = checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: target } }), systemCtx());
      expect(result.decision).toBe("deny");
      expect(result.reason).toBe(peerDirWriteDenyReason(PEER_DIR));
      expect(result.reason).toContain("the user's peering commands");
      expect(result.reason).not.toContain("may read it");
    });
  }

  test("@system file writes and Bash redirects cannot publish peer requests", () => {
    const path = join(ITSY, "peer-outbox", "x", "request.json");
    for (const input of [
      makeInput({ toolName: "Write", toolInput: { file_path: path } }),
      makeInput({ toolName: "Bash", toolInput: { command: `echo hello > ${path}` }, cwd: ITSY }),
    ]) expect(checkPathAccess(input, systemCtx()).decision).toBe("deny");
  });

  test("@system Bash redirects into peer/ → DENIED", () => {
    setUserHome("/Users/test");
    try {
      for (const command of [
        `echo [] > ${PEERS_JSON}`,
        "echo [] > ~/.itsybitsy/peer/peers.json",
        'ib list >> "$HOME/.itsybitsy/peer/peers.json"',
      ]) {
        const result = checkPathAccess(
          makeInput({ toolName: "Bash", toolInput: { command }, cwd: ITSY }),
          systemCtx(),
        );
        expect(result.decision).toBe("deny");
        expect(result.reason).toBe(peerDirWriteDenyReason(PEER_DIR));
      }
    } finally {
      resetUserHome();
    }
  });

  test("@system Read of peers.json → ALLOWED (writes blocked, reads untouched)", () => {
    const result = checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: PEERS_JSON } }), systemCtx());
    expect(result.decision).toBe("allow");
  });

  test("a normal agent is unaffected by @system's protected list (only its own meta.json is protected)", () => {
    // The normal fixture agent has no config.json/agent-types guard; a write to a
    // path outside its worktree is governed by the resolver, not this guard.
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/Users/test/.itsybitsy/config.json"] }) });
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/Users/test/.itsybitsy/config.json" } }),
      ctx,
    );
    expect(result.decision).toBe("allow"); // allowWrite grants it; no protected-write guard fires
  });

  test("@system's LEGITIMATE writes are NOT in the protected list (teams.json, agents/<id>/meta.json)", () => {
    const list = systemProtectedWritePaths(ITSY);
    expect(matchProtectedWrite(list, join(ITSY, "teams.json"))).toBeNull();
    expect(matchProtectedWrite(list, join(ITSY, "agents", "agent-xyz", "meta.json"))).toBeNull();
    // Sanity: a protected path still matches.
    expect(matchProtectedWrite(list, CONFIG)).not.toBeNull();
  });

  test("@system Write to teams.json is ALLOWED (a legitimate write, not protected)", () => {
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: join(ITSY, "teams.json") } }),
      systemCtx(),
    );
    expect(result.decision).toBe("allow");
  });

  test("@system Write under agents/<id>/ is ALLOWED (a legitimate write, not protected)", () => {
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: join(ITSY, "agents", "agent-xyz", "outbox.json") } }),
      systemCtx(),
    );
    expect(result.decision).toBe("allow");
  });

  test("the guard fires through a SYMLINKED parent dir (protected paths are canonicalized)", async () => {
    // real/.itsybitsy holds a config file; `link` is a symlink to `real`. The
    // agent addresses config.json through the symlink; checkFilePath realpath's
    // the target, so the protected entry must be canonicalized too or the match
    // is defeated. Asserting the SPECIFIC protected reason proves the guard
    // (step 6) fired rather than the resolver.
    const base = await mkdtemp(join(tmpdir(), "protected-symlink-"));
    try {
      const realItsy = join(base, "real", ".itsybitsy");
      await mkdir(realItsy, { recursive: true });
      await writeFile(join(realItsy, "config.json"), "{}");
      const linkRoot = join(base, "link");
      await symlink(join(base, "real"), linkRoot);
      const linkItsy = join(linkRoot, ".itsybitsy");
      const ctx: PathCheckContext = {
        agentId: "@system",
        agentDir: linkItsy,
        worktreePath: linkItsy,
        agentsDir: "",
        rootRepo: linkItsy,
        allowList: ["Write"],
        access: buildAccessFor({ agentDir: linkItsy, worktreePath: linkItsy, agentsDir: join(linkItsy, "agents"), rootRepo: linkItsy, canSpawnChildren: true }),
        protectedWritePaths: systemProtectedWritePaths(linkItsy),
      };
      const result = checkPathAccess(
        makeInput({ toolName: "Write", toolInput: { file_path: join(linkItsy, "config.json") } }),
        ctx,
      );
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("protected coordinator configuration");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("checkPathAccess — runtime roots and deny via the tools (Phase B)", () => {
  test("scratchpad is allowed with EMPTY paths lists", () => {
    const scratch = claudeScratchpadDirFor("/repo/.itsybitsy/agents/agent-abc123/repo", UID);
    const ctx = makeCtx();
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: `${scratch}/tmp.txt` } }),
      ctx,
    );
    expect(result.decision).toBe("allow");
    expect(result.reason).toContain("permitted by paths");
  });

  test("other agents' dir is denied even when listed in allowWrite", () => {
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/repo/.itsybitsy/agents"] }) });
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/repo/.itsybitsy/agents/agent-other/repo/x.ts" } }),
      ctx,
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("other agents");
  });

  test("main repo is denied even when listed in allowWrite", () => {
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/repo"] }) });
    const result = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/repo/src/main.ts" } }),
      ctx,
    );
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("work in your worktree");
  });

  test("deny **/.env denies <worktree>/.env (Read and Write) but not <worktree>/src/x", () => {
    const ctx = makeCtx({ access: makeAccess({ deny: ["**/.env"] }) });
    const env = "/repo/.itsybitsy/agents/agent-abc123/repo/.env";
    const read = checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: env } }), ctx);
    const write = checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: env } }), ctx);
    expect(read.decision).toBe("deny");
    expect(read.reason).toContain("matches a paths.deny entry");
    expect(write.decision).toBe("deny");
    const src = checkPathAccess(
      makeInput({ toolName: "Write", toolInput: { file_path: "/repo/.itsybitsy/agents/agent-abc123/repo/src/x.ts" } }),
      ctx,
    );
    expect(src.decision).toBe("allow");
  });
});

describe("checkPathAccess — Adam's §6.13 examples through Read and Write", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "adam-6-13-")); setUserHome(home); });
  afterEach(async () => { resetUserHome(); await rm(home, { recursive: true, force: true }); });

  // The paths reference the home dir, well outside the worktree/agents/repo, so
  // steps 10/11 never fire and the resolver alone decides.
  function ctxWith(paths: Partial<PathsConfig>): PathCheckContext {
    return makeCtx({ access: makeAccess(paths) });
  }
  const read = (ctx: PathCheckContext, p: string) =>
    checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: p } }), ctx);
  const write = (ctx: PathCheckContext, p: string) =>
    checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: p } }), ctx);

  test("allowWrite ~/Documents, allowRead ~/Documents/Important: Important is read-only", () => {
    const ctx = ctxWith({ allowWrite: ["~/Documents"], allowRead: ["~/Documents/Important"] });
    const important = join(home, "Documents", "Important", "x");
    expect(read(ctx, important).decision).toBe("allow");
    expect(write(ctx, important).decision).toBe("deny");
    const other = join(home, "Documents", "other", "x");
    expect(read(ctx, other).decision).toBe("allow");
    expect(write(ctx, other).decision).toBe("allow");
  });

  test("allowRead ~, allowWrite ~/Documents: Documents is read-write, Desktop is read-only", () => {
    const ctx = ctxWith({ allowRead: ["~"], allowWrite: ["~/Documents"] });
    const doc = join(home, "Documents", "x");
    expect(read(ctx, doc).decision).toBe("allow");
    expect(write(ctx, doc).decision).toBe("allow");
    const desk = join(home, "Desktop", "x");
    expect(read(ctx, desk).decision).toBe("allow");
    expect(write(ctx, desk).decision).toBe("deny");
  });
});

// ── hookCheckPath with @system ────────────────────────────────────────────────

describe("hookCheckPath with @system", () => {
  let tempHome: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    tempHome = await mkdtemp(join(tmpdir(), "sys-coord-hook-check-"));
    setUserHome(tempHome);
    const repo = join(tempHome, "app");
    await Bun.write(join(tempHome, ".itsybitsy", "repos.json"), JSON.stringify({ version: 1, repos: [{ path: repo, name: "app" }] }));
    await Bun.write(join(repo, ".itsybitsy", "agents", "agent-foo", "meta.json"), JSON.stringify({ id: "agent-foo" }));
    // Create the system coordinator home with an allow list permitting Bash(ib:*)
    const claudeDir = join(tempHome, ".itsybitsy", ".claude");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(ib:*)"], deny: [] } }),
    );
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetUserHome();
    await rm(tempHome, { recursive: true, force: true });
  });

  test("allows ib commands when called from system coordinator home", async () => {
    const home = join(tempHome, ".itsybitsy");
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib list" },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    expect(logged.length).toBe(1);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("@system can ack a registered repo manager's spawn", async () => {
    const repo = join(tempHome, "app");
    const metaPath = join(repo, ".itsybitsy", "agents", "agent-foo", "meta.json");
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib ack @app/agent-foo" },
      cwd: join(tempHome, ".itsybitsy"),
    });
    await Bun.write(metaPath, JSON.stringify({ id: "agent-foo", manager: "mgr", spawned_by: { agent_id: "mgr", repo_path: repo } }));
    await hookCheckPath("@system", stdin);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!).hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test.each(["ib list | head", "cat notes | head"])("@system logs a single structural denial for %s", async command => {
    const cwd = join(tempHome, ".itsybitsy");
    const input = { cwd, tool_name: "Bash", tool_input: { command } };
    await hookCheckPath("@system", JSON.stringify(input));
    const path = JSON.parse(logged[0]!).hookSpecificOutput;
    expect(path.permissionDecision).toBe("deny");
    expect(path.permissionDecisionReason).toContain("shell metacharacters");
    expect((await processTaskIntercept(input)).output).toEqual({ hookSpecificOutput: path });
    const denials = parseDenials((await Bun.file(join(cwd, "agent.log")).text()).split("\n"));
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain(`Bash (command="${command}") — ${path.permissionDecisionReason}`);
  });

  test("@system does not log a successful ListAgents redirect as a refusal", async () => {
    const cwd = join(tempHome, ".itsybitsy");
    const input = { cwd, tool_name: "ListAgents", tool_input: {} };
    await hookCheckPath("@system", JSON.stringify(input));
    expect(JSON.parse(logged[0]!).hookSpecificOutput.permissionDecision).toBe("allow");
    const result = await processTaskIntercept(input, {
      listAgents: async () => ({ ok: true, stdout: "project", stderr: "" }),
    });
    expect(result.output).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await Bun.file(join(cwd, "agent.log")).exists()).toBe(false);
  });

  test("denies ib redirects to protected config through tilde and HOME anchors", async () => {
    const home = join(tempHome, ".itsybitsy");
    for (const command of [
      "ib list > ~/.itsybitsy/config.json",
      "ib list > $HOME/.itsybitsy/config.json",
    ]) {
      logged = [];
      await hookCheckPath("@system", JSON.stringify({
        tool_name: "Bash",
        tool_input: { command },
        cwd: home,
      }));
      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("protected coordinator configuration");
    }
  });

  test("denies tools not in the system coordinator's allow list", async () => {
    const home = join(tempHome, ".itsybitsy");
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: "/etc/passwd" },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    expect(logged.length).toBe(1);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("not in allow list");
    const denials = parseDenials((await Bun.file(join(home, "agent.log")).text()).split("\n"));
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain("[PreToolUse] Permission denied: Read (file_path=/etc/passwd)");
  });

  test("a denied Monitor call gets the coordinator wait hint", async () => {
    await hookCheckPath("@system", JSON.stringify({
      tool_name: "Monitor",
      tool_input: { description: "agent done", command: "until ib status agent-x; do sleep 5; done" },
      cwd: join(tempHome, ".itsybitsy"),
    }));
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("WAITING");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("ScheduleWakeup");
  });

  test("does not crash when worktree/agentsDir do not exist", async () => {
    // Sanity check: even without a real git worktree, the @system path
    // resolution shouldn't throw.
    const home = join(tempHome, ".itsybitsy");
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib status" },
      cwd: home,
    });
    await expect(hookCheckPath("@system", stdin)).resolves.toBeUndefined();
    expect(logged.length).toBe(1);
  });

  test("allows manager-only ib command (retire) targeting another agent", async () => {
    // Integration check: `ib retire` is a manager-only command that would normally
    // be denied for a non-manager caller. The @system bypass in
    // checkIbCommandAccess should let it through end-to-end via hookCheckPath.
    const home = join(tempHome, ".itsybitsy");
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib retire agent-foo" },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    expect(logged.length).toBe(1);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("allows manager-only ib command (merge) targeting another agent", async () => {
    const home = join(tempHome, ".itsybitsy");
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib merge agent-foo --force" },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("Write to agent-types/_all.md is DENIED end-to-end (protected config wired in)", async () => {
    const home = join(tempHome, ".itsybitsy");
    const typesDir = join(home, "agent-types");
    await mkdir(typesDir, { recursive: true });
    await writeFile(join(typesDir, "_all.md"), "---\nname: _all\ndescription: shared\n---\n");
    // Allow Write in @system's own settings so the allow-list check passes and
    // the protected-write guard is what denies.
    await writeFile(
      join(home, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Write"], deny: [] } }),
    );
    const stdin = JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: join(typesDir, "_all.md") },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("protected coordinator configuration");
  });

  test("READING agent-types/_all.md is ALLOWED end-to-end", async () => {
    const home = join(tempHome, ".itsybitsy");
    const typesDir = join(home, "agent-types");
    await mkdir(typesDir, { recursive: true });
    await writeFile(join(typesDir, "_all.md"), "---\nname: _all\ndescription: shared\n---\n");
    await writeFile(
      join(home, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(typesDir, "_all.md") },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("Write to teams.json is ALLOWED end-to-end (a legitimate coordinator write)", async () => {
    const home = join(tempHome, ".itsybitsy");
    await writeFile(
      join(home, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Write"], deny: [] } }),
    );
    const stdin = JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: join(home, "teams.json") },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("Write under agents/<id>/ is ALLOWED end-to-end (a legitimate coordinator write)", async () => {
    const home = join(tempHome, ".itsybitsy");
    await mkdir(join(home, "agents", "agent-child"), { recursive: true });
    await writeFile(
      join(home, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Write"], deny: [] } }),
    );
    const stdin = JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: join(home, "agents", "agent-child", "outbox.json") },
      cwd: home,
    });
    await hookCheckPath("@system", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });
});

// ── hookCheckPath state-write side effect (worktree agents) ──────────────────

describe("hookCheckPath writes state='running' to meta.json", () => {
  let tempDir: string;
  let agentDir: string;
  let worktreeCwd: string;
  const originalLog = console.log;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "mark-running-side-effect-"));
    const agentId = "agent-test99";
    agentDir = join(tempDir, ".itsybitsy", "agents", agentId);
    worktreeCwd = join(agentDir, "repo");
    await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    console.log = () => {};
  });

  afterEach(async () => {
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("flips state from 'waiting' to 'running' on PreToolUse", async () => {
    await Bun.write(
      join(agentDir, "meta.json"),
      JSON.stringify({ id: "agent-test99", state: "waiting", worktree: true }),
    );
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(worktreeCwd, "any.txt") },
      cwd: worktreeCwd,
    });

    await hookCheckPath("agent-test99", stdin);

    const meta = JSON.parse(await readFile(join(agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("running");
  });

  test("duplicate registered ids bind path policy and state to the matching worktree cwd", async () => {
    const otherRepo = await mkdtemp(join(tmpdir(), "duplicate-worktree-hook-"));
    try {
      const otherAgentDir = join(otherRepo, ".itsybitsy", "agents", "agent-test99");
      const otherWorktree = join(otherAgentDir, "repo");
      await mkdir(join(otherWorktree, ".claude"), { recursive: true });
      await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
        id: "agent-test99", state: "waiting", worktree: true,
      }));
      await Bun.write(join(otherAgentDir, "meta.json"), JSON.stringify({
        id: "agent-test99", state: "waiting", worktree: true,
      }));
      await Bun.write(join(otherWorktree, ".claude", "settings.local.json"), JSON.stringify({
        permissions: { allow: ["Read"], deny: [] },
      }));
      setNoWorktreeRepoRootsLoader(async () => [tempDir, otherRepo]);

      await hookCheckPath("agent-test99", JSON.stringify({
        tool_name: "Read",
        tool_input: { file_path: join(otherWorktree, "any.txt") },
        cwd: otherWorktree,
      }));

      expect((await Bun.file(join(otherAgentDir, "meta.json")).json()).state).toBe("running");
      expect((await Bun.file(join(agentDir, "meta.json")).json()).state).toBe("waiting");
    } finally {
      await rm(otherRepo, { recursive: true, force: true });
    }
  });

  test("flips state to 'running' even when the resolver DENIES the path", async () => {
    // writeAgentState runs before the path decision, so a present-meta agent
    // whose tool is denied still transitions waiting -> running.
    await Bun.write(
      join(agentDir, "meta.json"),
      JSON.stringify({ id: "agent-test99", state: "waiting", worker: true, worktree: true }),
    );
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: "/etc/passwd" }, // outside the worktree → denied
      cwd: worktreeCwd,
    });

    await hookCheckPath("agent-test99", stdin);

    const meta = JSON.parse(await readFile(join(agentDir, "meta.json"), "utf-8"));
    expect(meta.state).toBe("running");
  });
});

// ── hookCheckPath: where toolsIgnoringPaths comes from ───────────────────────

describe("hookCheckPath — toolsIgnoringPaths sources", () => {
  const SOSUMI = "mcp__sosumi__fetchAppleDocumentation";
  const DOC_PATH = "/documentation/xcode/environment-variable-reference";
  let logged: string[] = [];
  const originalLog = console.log;

  function lastDecision(): { permissionDecision: string; permissionDecisionReason: string } {
    return JSON.parse(logged[logged.length - 1]!).hookSpecificOutput;
  }

  describe("a Claude worktree agent reads meta.toolsIgnoringPaths", () => {
    let tempDir: string;
    let agentDir: string;
    let worktreeCwd: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "tools-ignoring-paths-hook-"));
      agentDir = join(tempDir, ".itsybitsy", "agents", "agent-sosumi1");
      worktreeCwd = join(agentDir, "repo");
      await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
      await writeFile(
        join(worktreeCwd, ".claude", "settings.local.json"),
        JSON.stringify({ permissions: { allow: [SOSUMI], deny: [] } }),
      );
      setNoWorktreeRepoRootsLoader(async () => [tempDir]);
      logged = [];
      console.log = (msg: string) => { logged.push(msg); };
    });

    afterEach(async () => {
      console.log = originalLog;
      resetNoWorktreeRepoRootsLoader();
      await rm(tempDir, { recursive: true, force: true });
    });

    async function callSosumi(meta: Record<string, unknown>): Promise<void> {
      await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
        id: "agent-sosumi1", state: "running", worker: true, worktree: true, ...meta,
      }));
      await hookCheckPath("agent-sosumi1", JSON.stringify({
        tool_name: SOSUMI,
        tool_input: { path: DOC_PATH },
        cwd: worktreeCwd,
      }));
    }

    test("allows the sosumi call when meta lists mcp__sosumi__*", async () => {
      await callSosumi({ toolsIgnoringPaths: ["mcp__sosumi__*"] });
      expect(lastDecision().permissionDecision).toBe("allow");
    });

    test("denies it as a local path when meta has no list", async () => {
      await callSosumi({});
      expect(lastDecision().permissionDecision).toBe("deny");
      expect(lastDecision().permissionDecisionReason).toContain(`read ${DOC_PATH} is not in paths.allowRead/allowWrite`);
    });

    test("ignores invalid entries in meta (a bare * does not skip anything)", async () => {
      await callSosumi({ toolsIgnoringPaths: ["*", "mcp__*", "Read"] });
      expect(lastDecision().permissionDecision).toBe("deny");
    });
  });

  describe("@system resolves it live from _all.md and system-coordinator.md", () => {
    let tempHome: string;
    let itsyHome: string;

    beforeEach(async () => {
      tempHome = await mkdtemp(join(tmpdir(), "tools-ignoring-paths-system-"));
      setUserHome(tempHome);
      itsyHome = join(tempHome, ".itsybitsy");
      await mkdir(join(itsyHome, ".claude"), { recursive: true });
      await mkdir(join(itsyHome, "agent-types"), { recursive: true });
      await writeFile(
        join(itsyHome, ".claude", "settings.local.json"),
        JSON.stringify({ permissions: { allow: [SOSUMI], deny: [] } }),
      );
      logged = [];
      console.log = (msg: string) => { logged.push(msg); };
    });

    afterEach(async () => {
      console.log = originalLog;
      resetUserHome();
      await rm(tempHome, { recursive: true, force: true });
    });

    async function writeLayer(name: string, entries: string[]): Promise<void> {
      const list = entries.map((entry) => `  - "${entry}"\n`).join("");
      await writeFile(
        join(itsyHome, "agent-types", `${name}.md`),
        `---\nname: ${name}\nspawnable: false\ntoolsIgnoringPaths:\n${list}---\n`,
      );
    }

    async function callSosumi(): Promise<void> {
      await hookCheckPath("@system", JSON.stringify({
        tool_name: SOSUMI,
        tool_input: { path: DOC_PATH },
        cwd: itsyHome,
      }));
    }

    test("denies the sosumi call when no layer lists it", async () => {
      await callSosumi();
      expect(lastDecision().permissionDecision).toBe("deny");
      expect(lastDecision().permissionDecisionReason).toContain("is not in paths.allowRead/allowWrite");
    });

    test("allows it from _all.md, and picks up an edit on the next call", async () => {
      await writeLayer("_all", ["mcp__sosumi__*"]);
      await callSosumi();
      expect(lastDecision().permissionDecision).toBe("allow");

      await writeLayer("_all", ["mcp__other__*"]);
      await callSosumi();
      expect(lastDecision().permissionDecision).toBe("deny");
    });

    test("allows it from system-coordinator.md", async () => {
      await writeLayer("system-coordinator", [SOSUMI]);
      await callSosumi();
      expect(lastDecision().permissionDecision).toBe("allow");
    });

    test("ignores _non_coordinator.md, which does not apply to @system", async () => {
      await writeLayer("_non_coordinator", ["mcp__sosumi__*"]);
      await callSosumi();
      expect(lastDecision().permissionDecision).toBe("deny");
    });

    test("reads each layer once per tool call (paths and toolsIgnoringPaths share one load)", async () => {
      await writeLayer("_all", ["mcp__sosumi__*"]);
      await writeLayer("system-coordinator", [SOSUMI]);
      const fileSpy = spyOn(Bun, "file");
      try {
        await callSosumi();
        const opened = fileSpy.mock.calls.map((call) => String(call[0]));
        expect(opened.filter((path) => path.endsWith("/_all.md"))).toHaveLength(1);
        expect(opened.filter((path) => path.endsWith("/system-coordinator.md"))).toHaveLength(1);
      } finally {
        fileSpy.mockRestore();
      }
      expect(lastDecision().permissionDecision).toBe("allow");
    });
  });
});

describe("hookCheckPath with worktree:false agent settings", () => {
  let repo: string;
  let agentDir: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "no-worktree-hook-settings-"));
    agentDir = join(repo, ".itsybitsy", "agents", "agent-shared");
    await mkdir(join(agentDir, ".claude"), { recursive: true });
    await mkdir(join(repo, ".claude"), { recursive: true });
    await writeFile(join(agentDir, "meta.json"), JSON.stringify({
      id: "agent-shared",
      state: "waiting",
      worktree: false,
      model: "claude:sonnet",
      paths: { allowRead: [repo], allowWrite: [repo], deny: [] },
    }));
    await writeFile(
      join(agentDir, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"], deny: ["Read"] } }),
    );
    await writeFile(
      join(repo, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    setNoWorktreeRepoRootsLoader(async () => [repo]);
    setBoundNoWorktreeCallerResolver(async () => ({
      meta: await Bun.file(join(agentDir, "meta.json")).json(),
      agentDir,
      repoPath: repo,
    }));
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    resetBoundNoWorktreeCallerResolver();
    await rm(repo, { recursive: true, force: true });
  });

  test("uses the isolated --settings policy and enforces its deny list", async () => {
    await hookCheckPath("agent-shared", JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(repo, "tracked.txt") },
      cwd: repo,
    }));

    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toBe("Tool in deny list");
  });

  test("repo coordinator logs a piped Bash command once across both Claude hooks", async () => {
    const meta = Bun.file(join(agentDir, "meta.json"));
    await Bun.write(meta, JSON.stringify({ ...await meta.json(), agentType: "repo-coordinator" }));
    const input = { cwd: repo, tool_name: "Bash", tool_input: { command: "git status | head" } };
    await hookCheckPath("agent-shared", JSON.stringify(input));
    const path = JSON.parse(logged[0]!).hookSpecificOutput;
    expect(path.permissionDecision).toBe("deny");
    expect(path.permissionDecisionReason).toContain("shell metacharacters");
    expect((await processTaskIntercept({ ...input, agentId: "agent-shared" })).output).toEqual({ hookSpecificOutput: path });
    const denials = parseDenials((await Bun.file(join(agentDir, "agent.log")).text()).split("\n"));
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain(path.permissionDecisionReason);
  });

  test("outer no-worktree authority wins over a forged worktree-shaped cwd", async () => {
    const nested = join(repo, "packages", "feature");
    const forgedAgentDir = join(nested, ".itsybitsy", "agents", "agent-shared");
    const forgedWorktree = join(forgedAgentDir, "repo");
    await mkdir(join(forgedWorktree, ".claude"), { recursive: true });
    await writeFile(join(forgedAgentDir, "meta.json"), JSON.stringify({
      id: "agent-shared",
      state: "waiting",
      worktree: true,
      paths: { allowRead: ["/"], allowWrite: ["/"], deny: [] },
    }));
    await writeFile(
      join(forgedWorktree, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );

    await hookCheckPath("agent-shared", JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(repo, "tracked.txt") },
      cwd: forgedWorktree,
    }));

    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toBe("Tool in deny list");
  });

  test("a standalone worktree-shaped same-id tree cannot redirect authority", async () => {
    const standalone = await mkdtemp(join(tmpdir(), "standalone-worktree-hook-"));
    try {
      const standaloneAgentDir = join(standalone, ".itsybitsy", "agents", "agent-shared");
      const standaloneWorktree = join(standaloneAgentDir, "repo");
      const ownFile = join(standaloneWorktree, "tracked.txt");
      await mkdir(join(standaloneWorktree, ".claude"), { recursive: true });
      await writeFile(join(standaloneAgentDir, "meta.json"), JSON.stringify({
        id: "agent-shared",
        state: "waiting",
        worktree: true,
        paths: { allowRead: [], allowWrite: [], deny: [] },
      }));
      await writeFile(
        join(standaloneWorktree, ".claude", "settings.local.json"),
        JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
      );
      await writeFile(ownFile, "ok\n");

      logged = [];
      await hookCheckPath("agent-shared", JSON.stringify({
        tool_name: "Read",
        tool_input: { file_path: ownFile },
        cwd: standaloneWorktree,
      }));

      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toBe("Tool in deny list");
    } finally {
      await rm(standalone, { recursive: true, force: true });
    }
  });

  for (const [toolName, pathKey] of [
    ["Write", "file_path"],
    ["Edit", "file_path"],
    ["MultiEdit", "file_path"],
    ["NotebookEdit", "notebook_path"],
  ] as const) {
    test(`${toolName} cannot mutate the isolated settings authority`, async () => {
      const settingsPath = join(agentDir, ".claude", "settings.local.json");
      await hookCheckPath("agent-shared", JSON.stringify({
        tool_name: toolName,
        tool_input: { [pathKey]: settingsPath },
        cwd: repo,
      }));

      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("cannot modify their own .claude/settings");
    });
  }

  for (const command of [
    "echo '{}' > .itsybitsy/agents/agent-shared/.claude/settings.local.json",
    "sed -i 's/Read/Write/' .itsybitsy/agents/agent-shared/.claude/settings.local.json",
  ]) {
    test(`Bash cannot mutate the isolated settings authority: ${command.split(" ")[0]}`, async () => {
      await hookCheckPath("agent-shared", JSON.stringify({
        tool_name: "Bash",
        tool_input: { command },
        cwd: repo,
      }));

      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("cannot modify their own .claude/settings");
    });
  }

  test("Read may inspect the isolated settings authority", async () => {
    const settingsPath = join(agentDir, ".claude", "settings.local.json");
    await writeFile(
      settingsPath,
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    await hookCheckPath("agent-shared", JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: settingsPath },
      cwd: repo,
    }));

    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  for (const [toolName, toolInput] of [
    ["Read", { file_path: "meta.json" }],
    ["Write", { file_path: "meta.json" }],
    ["Bash", { command: "cat meta.json" }],
  ] as const) {
    test(`${toolName} cannot access a sibling agent through the shared repo root`, async () => {
      const siblingDir = join(repo, ".itsybitsy", "agents", "agent-sibling");
      await mkdir(siblingDir, { recursive: true });
      await writeFile(join(siblingDir, "meta.json"), JSON.stringify({ id: "agent-sibling" }));
      await writeFile(
        join(agentDir, ".claude", "settings.local.json"),
        JSON.stringify({ permissions: { allow: ["Read", "Write", "Bash"], deny: [] } }),
      );
      const siblingMeta = join(siblingDir, "meta.json");
      const input = toolName === "Bash"
        ? { command: `cat ${siblingMeta}` }
        : { ...toolInput, file_path: siblingMeta };

      await hookCheckPath("agent-shared", JSON.stringify({
        tool_name: toolName,
        tool_input: input,
        cwd: repo,
      }));

      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("other agents");
    });
  }

  test("a no-worktree leaf cannot invoke ib new-agent directly through Bash", async () => {
    const metaPath = join(agentDir, "meta.json");
    const meta = await Bun.file(metaPath).json();
    meta.agentType = "worker";
    meta.worker = true;
    await writeFile(metaPath, JSON.stringify(meta));

    await hookCheckPath("agent-shared", JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "ib new-agent 'do work'" },
      cwd: repo,
    }));

    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("cannot spawn sub-agents");
  });
});

// ── hookCheckPath deny-by-default (Phase B invariant) ────────────────────────

describe("hookCheckPath — deny by default (missing meta, malformed stdin)", () => {
  let tempDir: string;
  let agentDir: string;
  let worktreeCwd: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hook-deny-default-"));
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test77");
    worktreeCwd = join(agentDir, "repo");
    await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read", "Bash"], deny: [] } }),
    );
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("malformed stdin → DENY (was fail-open allow)", async () => {
    await hookCheckPath("agent-test77", "not json at all");
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toBe("Failed to parse stdin");
  });

  test("a non-object payload → DENY", async () => {
    await hookCheckPath("agent-test77", JSON.stringify([1, 2, 3]));
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a non-string tool_name → DENY", async () => {
    await hookCheckPath("agent-test77", JSON.stringify({ tool_name: 42, tool_input: {}, cwd: worktreeCwd }));
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("an array tool_input → DENY instead of normalizing to a pathless call", async () => {
    await hookCheckPath("agent-test77", JSON.stringify({ tool_name: "Read", tool_input: [], cwd: worktreeCwd }));
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("Invalid stdin schema");
  });

  test("a non-string cwd → DENY", async () => {
    await hookCheckPath("agent-test77", JSON.stringify({ tool_name: "Read", tool_input: {}, cwd: 42 }));
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("Invalid stdin schema");
  });

  test("invalid or missing required file paths → DENY without throwing", async () => {
    await writeFile(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test77", worker: true }));
    for (const toolInput of [{ file_path: 42 }, {}]) {
      logged = [];
      await expect(hookCheckPath("agent-test77", JSON.stringify({
        tool_name: "Read",
        tool_input: toolInput,
        cwd: worktreeCwd,
      }))).resolves.toBeUndefined();
      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("path");
    }
  });

  test("valid pathless Glob and Grep calls use cwd fallback", async () => {
    await writeFile(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test77", worker: true }));
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Glob", "Grep"], deny: [] } }),
    );
    for (const [tool_name, tool_input] of [
      ["Glob", { pattern: "*.ts" }],
      ["Grep", { pattern: "needle" }],
    ] as const) {
      logged = [];
      await hookCheckPath("agent-test77", JSON.stringify({ tool_name, tool_input, cwd: worktreeCwd }));
      const decision = JSON.parse(logged[0]!);
      expect(decision.hookSpecificOutput.permissionDecision).toBe("allow");
    }
  });

  test("missing meta.json → DENY with the unreadable-meta reason", async () => {
    // No meta.json is ever written for agent-test77.
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(worktreeCwd, "any.txt") },
      cwd: worktreeCwd,
    });
    await hookCheckPath("agent-test77", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toBe(
      `${META_UNREADABLE_DENY_REASON} (Cannot authenticate hook agent 'agent-test77': no registered record)`,
    );
  });

  test("with meta present, a path outside the worktree → DENY (deny by default)", async () => {
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test77", worker: true }));
    const stdin = JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: "/etc/passwd" },
      cwd: worktreeCwd,
    });
    await hookCheckPath("agent-test77", stdin);
    const decision = JSON.parse(logged[0]!);
    expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision.hookSpecificOutput.permissionDecisionReason).toContain("is not in paths.allowRead/allowWrite");
  });

  test("a scanner denial is logged in the format consumed by the Denials tab", async () => {
    await Bun.write(
      join(agentDir, "meta.json"),
      JSON.stringify({
        id: "agent-test77",
        worker: true,
        paths: { allowRead: [], allowWrite: [], deny: [] },
      }),
    );
    const stdin = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "cat /etc/passwd" },
      cwd: worktreeCwd,
    });

    await hookCheckPath("agent-test77", stdin);

    const logLines = (await readFile(join(agentDir, "agent.log"), "utf-8")).split("\n");
    const denials = parseDenials(logLines);
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain("Permission denied: Bash");
    expect(denials[0]!.line).toContain("read");
    expect(denials[0]!.line).toContain("passwd");
    expect(denials[0]!.line).toContain("paths.allowRead/allowWrite");
  });
});

describe("hookCheckPath — denied wait attempts point at WAITING", () => {
  let tempDir: string;
  let agentDir: string;
  let worktreeCwd: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hook-wait-hint-"));
    agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test66");
    worktreeCwd = join(agentDir, "repo");
    await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
    // A typical agent allow list: Read plus prefix-scoped Bash. Monitor, sleep,
    // and until-loops are not listed, exactly as in real agent settings.
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read", "Bash(git:*)", "Bash(tail:*)"], deny: [] } }),
    );
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test66", worker: true }));
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function run(tool_name: string, tool_input: Record<string, unknown>) {
    await hookCheckPath("agent-test66", JSON.stringify({ tool_name, tool_input, cwd: worktreeCwd }));
    return JSON.parse(logged[0]!).hookSpecificOutput as Record<string, string>;
  }

  test("a denied Monitor call tells the agent to use WAITING", async () => {
    const out = await run("Monitor", {
      description: "build result",
      command: "until grep -q DONE /tmp/build.log; do sleep 2; done",
    });
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toStartWith('Tool not in allow list: Monitor("until grep -q DONE /tmp/build.log; do sleep 2; done") — ');
    expect(out.permissionDecisionReason).toContain("WAITING");
    // A worker is denied ScheduleWakeup, so its hint must not suggest it.
    expect(out.permissionDecisionReason).not.toContain("ScheduleWakeup");
  });

  test("a per-repo coordinator gets the coordinator hint", async () => {
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test66", agentType: "repo-coordinator" }));
    const out = await run("Monitor", { description: "worker done", command: "until ib status agent-x; do sleep 5; done" });
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("WAITING");
    expect(out.permissionDecisionReason).toContain("ScheduleWakeup");
  });

  test("a denied until/sleep polling loop tells the agent to use WAITING", async () => {
    const out = await run("Bash", { command: "until grep -q DONE /tmp/build.log; do sleep 2; done" });
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("WAITING");
  });

  test("the Denials tab keeps the short reason (hint is agent-facing only)", async () => {
    await run("Monitor", { description: "build result", command: "tail -f /tmp/build.log" });
    const logLines = (await readFile(join(agentDir, "agent.log"), "utf-8")).split("\n");
    const denials = parseDenials(logLines);
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toContain("Permission denied: Monitor");
    expect(denials[0]!.line).toEndWith('— Tool not in allow list: Monitor("tail -f /tmp/build.log")');
    expect(denials[0]!.line).not.toContain("WAITING");
  });

  test("a denial that is not a wait attempt gets no hint", async () => {
    const out = await run("WebFetch", { url: "https://example.com" });
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toBe("Tool not in allow list: WebFetch");
  });

  test("the hook and Denials tab show a full multiline command in one denial", async () => {
    const command = 'ls -l &&\nprintf "%s" ' + "x".repeat(80);
    const reason = `Tool not in allow list: Bash(${JSON.stringify(command)})`;
    const out = await run("Bash", { command, description: "list files\nthen print" });
    expect(out.permissionDecisionReason).toBe(reason);

    const lines = (await readFile(join(agentDir, "agent.log"), "utf-8")).split("\n");
    const denials = parseDenials(lines);
    expect(denials).toHaveLength(1);
    expect(denials[0]!.line).toEndWith(reason);
  });

  test("an allowed call is unchanged", async () => {
    const out = await run("Bash", { command: "tail -5 build.log" });
    expect(out.permissionDecision).toBe("allow");
    expect(out.permissionDecisionReason).toBe("Tool in allow list");
  });
});

// Inside an agent's kernel sandbox its repo root is not readable (only its own
// agent dir, worktree, git dir and the agents dir are). The registered-agent
// lookup used to realpath the repo root, failed, and denied every tool call.
// A repo root without read permission reproduces that for this test process.
describe("hookCheckPath when the agent cannot read its repo root", () => {
  let tempDir: string;
  let worktreeCwd: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hook-unreadable-root-"));
    const agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test77");
    worktreeCwd = join(agentDir, "repo");
    await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    await writeFile(join(worktreeCwd, "file.txt"), "x");
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test77", worker: true }));
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
    await chmod(tempDir, 0o311);
  });

  afterEach(async () => {
    await chmod(tempDir, 0o755);
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("binds to its own agent: a worktree Read is allowed, not denied as unregistered", async () => {
    await hookCheckPath("agent-test77", JSON.stringify({
      tool_name: "Read",
      tool_input: { file_path: join(worktreeCwd, "file.txt") },
      cwd: worktreeCwd,
    }));
    const out = JSON.parse(logged[0]!).hookSpecificOutput as Record<string, string>;
    expect(out.permissionDecisionReason).not.toContain(META_UNREADABLE_DENY_REASON);
    expect(out.permissionDecision).toBe("allow");
  });
});

describe("hookCheckPath when the access table cannot be built from meta.json", () => {
  let tempDir: string;
  let worktreeCwd: string;
  let logged: string[] = [];
  const originalLog = console.log;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hook-bad-paths-"));
    const agentDir = join(tempDir, ".itsybitsy", "agents", "agent-test88");
    worktreeCwd = join(agentDir, "repo");
    await mkdir(join(worktreeCwd, ".claude"), { recursive: true });
    await writeFile(
      join(worktreeCwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Read"], deny: [] } }),
    );
    // Not a stored canonical form: spawn never writes `~`. The kernel sandbox
    // is on, so the stored entries are used as stored.
    await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
      id: "agent-test88", worker: true, paths: { allowRead: ["~/x"], allowWrite: [], deny: [] },
      sandbox: { enabled: true, rawAllow: [], domains: [] },
    }));
    setNoWorktreeRepoRootsLoader(async () => [tempDir]);
    logged = [];
    console.log = (msg: string) => { logged.push(msg); };
  });

  afterEach(async () => {
    console.log = originalLog;
    resetNoWorktreeRepoRootsLoader();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("denies with the build error and tells the operator to refresh", async () => {
    await hookCheckPath("agent-test88", JSON.stringify({
      tool_name: "Read", tool_input: { file_path: join(worktreeCwd, "f") }, cwd: worktreeCwd,
    }));
    const out = JSON.parse(logged[0]!).hookSpecificOutput as Record<string, string>;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain('Invalid canonical sandbox path "~/x"');
    expect(out.permissionDecisionReason).toContain("ib sandbox refresh agent-test88");
    expect(out.permissionDecisionReason).not.toContain(META_UNREADABLE_DENY_REASON);
  });
});

// Inside the agent's kernel sandbox the hook builds its table from the stored
// meta.paths and canonicalizes paths without opening what the agent may not
// read (each such open was a kernel denial). Every decision must equal the one
// the hook made before: the table built the profile's way from the authored
// entries, with every path canonicalized by the opening canonicalizeSandboxPath.
describe("hook decisions inside the kernel sandbox equal the opening hook's", () => {
  let created: string;
  let home: string;
  let repo: string;
  let agentsDir: string;
  let agentDir: string;
  let worktreePath: string;
  const authored: PathsConfig = {
    allowRead: ["~/.claude", "~/.itsybitsy", "/usr"],
    allowWrite: ["~/.claude", "~/.itsybitsy/agents", "/private/tmp", "**/*.ts"],
    deny: ["~/.ssh", "~/.aws", "**/.test-secret", "~/.itsybitsy/sealed"],
  };

  beforeEach(async () => {
    created = await realpath(await mkdtemp(join(tmpdir(), "ib-stored-decisions-")));
    home = join(created, "home");
    repo = join(created, "repo");
    agentsDir = join(repo, ".itsybitsy", "agents");
    agentDir = join(agentsDir, "agent-abc123");
    worktreePath = join(agentDir, "repo");
    setUserHome(home);
    for (const dir of [
      join(worktreePath, "src"), join(home, ".ssh"), join(home, "Downloads"), join(home, ".claude"),
      join(home, ".itsybitsy", "sealed"), join(home, ".itsybitsy", "agent-types"), join(repo, ".git"),
      join(repo, "src"),
    ]) await mkdir(dir, { recursive: true });
    for (const file of [
      join(worktreePath, "src", "x.ts"), join(worktreePath, ".test-secret"), join(home, ".ssh", "id_rsa"),
      join(home, "Downloads", "f"), join(home, ".claude", "x"), join(home, ".itsybitsy", "sealed", "s"),
      join(home, ".itsybitsy", "agent-types", "t.md"), join(repo, "src", "main.ts"),
    ]) await writeFile(file, "x");
  });
  afterEach(async () => {
    resetUserHome();
    await rm(created, { recursive: true, force: true });
  });

  const ctxFor = (access: PreparedAccessTable): PathCheckContext => ({
    agentId: "agent-abc123", agentDir, worktreePath, agentsDir, rootRepo: repo,
    allowList: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"], denyList: [], canSpawnChildren: false,
    access, protectedWritePaths: agentProtectedWritePaths(agentDir),
  });

  /**
   * The hook's table for the same agent with its kernel sandbox on (stored
   * meta.paths, nothing denied opened) and off (canonicalized as before).
   */
  async function tables(): Promise<{ inSandbox: PreparedAccessTable; opening: PreparedAccessTable }> {
    const build = (enabled: boolean) => buildAgentAccessTable({
      meta: {
        agentType: "worker", model: "codex:gpt-5.5", canSpawnChildren: false,
        paths: canonicalizePathsConfig(authored, home), sandbox: { enabled, rawAllow: [], domains: [] },
      },
      agentDir, worktreePath, agentsDir, rootRepo: repo, home,
    });
    const inSandbox = await build(true);
    const opening = await build(false);
    expect(inSandbox.kernelSandboxed).toBe(true);
    expect(opening.kernelSandboxed).toBeUndefined();
    return { inSandbox, opening };
  }

  const fileCalls = (paths: string[]): PathCheckInput[] => paths.flatMap((path) => [
    { toolName: "Read", toolInput: { file_path: path }, cwd: worktreePath },
    { toolName: "Write", toolInput: { file_path: path }, cwd: worktreePath },
  ]);
  const bashCalls = (commands: string[]): PathCheckInput[] =>
    commands.map((command) => ({ toolName: "Bash", toolInput: { command }, cwd: worktreePath }));

  test("allowed, denied and deny-listed paths: same decision and reason", async () => {
    const { inSandbox, opening } = await tables();
    const calls = [
      ...fileCalls([
        join(worktreePath, "src", "x.ts"), join(worktreePath, ".test-secret"), join(worktreePath, "new", "f"),
        join(home, ".ssh", "id_rsa"), join(home, ".aws", "credentials"), join(home, "Downloads"),
        join(home, "Downloads", "f"), join(home, ".claude", "x"), join(home, ".itsybitsy", "sealed", "s"),
        join(home, ".itsybitsy", "agent-types", "t.md"), join(home, ".itsybitsy", "agents", "x"),
        "/etc/passwd", "/tmp/ib-stored-decisions-x", join(repo, "README.md"), join(repo, "src", "new.ts"),
        join(agentsDir, "other", "f"),
      ]),
      ...bashCalls([
        "ls ~/Downloads", "cat ~/.ssh/id_rsa", "echo x > ~/.itsybitsy/sealed/s", "ls ~/.claude",
        "cat /etc/hosts", "cat .test-secret", "touch /tmp/ib-stored-decisions-y", "cd ~", "ls $HOME/.aws",
      ]),
    ];
    for (const call of calls) {
      expect(checkPathAccess(call, ctxFor(inSandbox)), `${call.toolName} ${JSON.stringify(call.toolInput)}`)
        .toEqual(checkPathAccess(call, ctxFor(opening)));
    }
    expect(checkPathAccess(calls[0]!, ctxFor(inSandbox)).decision).toBe("allow");
    expect(checkPathAccess(bashCalls(["ls ~/Downloads"])[0]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: `Access denied: read ${home}/Downloads is not in paths.allowRead/allowWrite` });
    expect(checkPathAccess(fileCalls([join(home, ".ssh", "id_rsa")])[0]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: `Access denied: read ${home}/.ssh/id_rsa matches a paths.deny entry` });
  });

  test("miscased spellings: same decision (existing and new leaves, plain and glob allows)", async () => {
    const { inSandbox, opening } = await tables();
    if (!(await Bun.file(join(created, "REPO", "SRC", "MAIN.TS")).exists())) return; // case-sensitive volume
    const calls = [
      ...fileCalls([
        join(worktreePath, "SRC", "X.TS"), join(worktreePath, "SRC", "NEW.ts"), join(worktreePath, ".TEST-SECRET"),
        join(home, ".Claude", "x"), join(home, ".CLAUDE", "new"), join(home, ".ITSYBITSY", "SEALED", "s"),
        join(home, ".itsybitsy", "Sealed", "new.ts"), join(home, ".SSH", "id_rsa"), join(home, "DOWNLOADS", "f"),
        // A new file in a miscased main-repo dir: only the **/*.ts glob matches,
        // and only the full path, so the case is corrected through it.
        join(created, "REPO", "SRC", "new.ts"), join(created, "REPO", "SRC", "MAIN.TS"),
      ]),
      ...bashCalls(["cat ~/.SSH/id_rsa", "ls ~/DOWNLOADS", "echo x > ~/.ITSYBITSY/SEALED/s"]),
    ];
    for (const call of calls) {
      expect(checkPathAccess(call, ctxFor(inSandbox)).decision, `${call.toolName} ${JSON.stringify(call.toolInput)}`)
        .toBe(checkPathAccess(call, ctxFor(opening)).decision);
    }
    expect(checkPathAccess(fileCalls([join(created, "REPO", "SRC", "new.ts")])[1]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: "Access denied: work in your worktree, not the main repo" });
  });

  // A deny entry that matches a component only as typed refuses opening it, so
  // its case (and the case below it) must still be corrected, or the
  // case-sensitive main-repo check misses the main repo (on disk work/repo).
  // Round 2: the deny matched LOWER prefixes (<tmp>/**/WORK/**) and realpath of
  // a higher one corrected `work`. Round 3: an end-anchored glob (**/REPO) or a
  // wildcard (<tmp>/work/*) matches the last existing component only, so its
  // spelling comes from a listing of the admitted parent.
  test.each([
    { name: "round 2: <tmp>/**/WORK/**", deny: (c: string) => [`${c}/**/WORK/**`], dir: ["WORK", "REPO", "src"] },
    { name: "round 3a: **/REPO", deny: () => ["**/REPO"], dir: ["work", "REPO"] },
    { name: "round 3 wildcard: <tmp>/work/*", deny: (c: string) => [`${c}/work/*`], dir: ["work", "Repo"] },
  ])("a typed-case deny does not stop the case correction ($name)", async ({ deny, dir }) => {
    const mainRepo = join(created, "work", "repo");
    const agentsDirHere = join(mainRepo, ".itsybitsy", "agents");
    const agentDirHere = join(agentsDirHere, "agent-abc123");
    const worktreeHere = join(agentDirHere, "repo");
    await mkdir(join(mainRepo, "src"), { recursive: true });
    await mkdir(join(mainRepo, ".git"), { recursive: true });
    await mkdir(worktreeHere, { recursive: true });
    await writeFile(join(mainRepo, "src", "main.ts"), "x");
    await writeFile(join(mainRepo, "main.ts"), "x");
    if (!(await Bun.file(join(created, "WORK", "REPO", "src", "main.ts")).exists())) return; // case-sensitive volume

    const build = (enabled: boolean) => buildAgentAccessTable({
      meta: {
        agentType: "worker", model: "codex:gpt-5.5", canSpawnChildren: false,
        paths: canonicalizePathsConfig({ allowRead: [], allowWrite: ["**/*.ts"], deny: deny(created) }, home),
        sandbox: { enabled, rawAllow: [], domains: [] },
      },
      agentDir: agentDirHere, worktreePath: worktreeHere, agentsDir: agentsDirHere, rootRepo: mainRepo, home,
    });
    const ctxHere = (access: PreparedAccessTable): PathCheckContext => ({
      agentId: "agent-abc123", agentDir: agentDirHere, worktreePath: worktreeHere, agentsDir: agentsDirHere,
      rootRepo: mainRepo, allowList: ["Read", "Write"], denyList: [], canSpawnChildren: false,
      access, protectedWritePaths: agentProtectedWritePaths(agentDirHere),
    });
    const inSandbox = await build(true);
    const opening = await build(false);
    for (const leaf of ["main.ts", "new.ts"]) {
      for (const call of fileCalls([join(created, ...dir, leaf)])) {
        const expected = { decision: "deny" as const, reason: "Access denied: work in your worktree, not the main repo" };
        expect(checkPathAccess({ ...call, cwd: worktreeHere }, ctxHere(opening)), `${call.toolName} ${leaf} opening`)
          .toEqual(expected);
        expect(checkPathAccess({ ...call, cwd: worktreeHere }, ctxHere(inSandbox)), `${call.toolName} ${leaf} in sandbox`)
          .toEqual(expected);
      }
    }
  });

  // Review round 4: the hook-only structural checks (main repo, other agents,
  // protected writes) compare by identity (dev+ino of their anchors), not by
  // spelling, when the kernel sandbox is on: a typed, Unicode-folded or
  // firmlink-aliased spelling the canonicalizer could not correct still lands
  // on the main repo. The main repo here is <tmp>/work/<name>.
  describe("structural checks by identity", () => {
    const MAIN_REPO_DENY = { decision: "deny" as const, reason: "Access denied: work in your worktree, not the main repo" };

    async function mainRepoAgent(repoName: string) {
      const mainRepo = join(created, "work", repoName);
      const agentsDirHere = join(mainRepo, ".itsybitsy", "agents");
      const agentDirHere = join(agentsDirHere, "agent-abc123");
      const worktreeHere = join(agentDirHere, "repo");
      for (const dir of [join(mainRepo, "src"), join(mainRepo, ".git"), worktreeHere]) await mkdir(dir, { recursive: true });
      const access = (paths: PathsConfig, enabled: boolean) => buildAgentAccessTable({
        meta: {
          agentType: "worker", model: "codex:gpt-5.5", canSpawnChildren: false,
          paths: canonicalizePathsConfig(paths, home), sandbox: { enabled, rawAllow: [], domains: [] },
        },
        agentDir: agentDirHere, worktreePath: worktreeHere, agentsDir: agentsDirHere, rootRepo: mainRepo, home,
      });
      // Built before any test refuses opens, as the hook builds it first.
      const protectedWritePaths = agentProtectedWritePaths(agentDirHere);
      // `target` is a file path, or the command line for Bash.
      const decide = (prepared: PreparedAccessTable, toolName: string, target: string) => checkPathAccess(
        { toolName, toolInput: toolName === "Bash" ? { command: target } : { file_path: target }, cwd: worktreeHere },
        {
          agentId: "agent-abc123", agentDir: agentDirHere, worktreePath: worktreeHere, agentsDir: agentsDirHere,
          rootRepo: mainRepo, allowList: ["Read", "Write", "Bash"], denyList: [], canSpawnChildren: false,
          access: prepared, protectedWritePaths,
        },
      );
      return { mainRepo, agentsDirHere, agentDirHere, worktreeHere, access, decide };
    }

    const eperm = (path: string) =>
      Object.assign(new Error(`EPERM: operation not permitted, realpath '${path}'`), { code: "EPERM" });

    /**
     * The kernel refusing to open anything outside the agent dir. It decides on
     * the real (vnode) path, as Seatbelt does.
     */
    function refuseOutside(agentDir: string) {
      const real = fs.realpathSync;
      return spyOn(fs, "realpathSync").mockImplementation(((path: string) => {
        const resolved = real(path);
        if (resolved === agentDir || resolved.startsWith(`${agentDir}/`)) return resolved;
        throw eperm(path);
      }) as typeof fs.realpathSync);
    }

    /** No open succeeds: the canonicalizer keeps every typed spelling. */
    function refuseAll() {
      return spyOn(fs, "realpathSync").mockImplementation(((path: string) => {
        throw eperm(path);
      }) as unknown as typeof fs.realpathSync);
    }

    test("a: a Unicode-folded spelling (ſ for s) of the main repo", async () => {
      const { mainRepo, access, decide } = await mainRepoAgent("repos");
      const typed = join(created, "work", "repoſ", "new.ts");
      if (!fs.existsSync(join(created, "work", "repoſ"))) return; // the volume does not fold ſ
      const paths = { allowRead: [], allowWrite: ["**/*.ts"], deny: [`${created}/work/*`] };
      for (const enabled of [true, false]) {
        const prepared = await access(paths, enabled);
        for (const tool of ["Write", "Read"]) {
          expect(decide(prepared, tool, typed), `${tool} sandbox=${enabled}`).toEqual(MAIN_REPO_DENY);
        }
      }
      expect(mainRepo.endsWith("repos")).toBe(true);
    });

    test("b: two typed-case denies (**/work and **/REPO) above the main repo", async () => {
      const { access, decide } = await mainRepoAgent("repo");
      if (!fs.existsSync(join(created, "work", "REPO"))) return; // case-sensitive volume
      const paths = { allowRead: [], allowWrite: [created], deny: ["**/work", "**/REPO"] };
      for (const enabled of [true, false]) {
        const prepared = await access(paths, enabled);
        for (const tool of ["Write", "Read"]) {
          expect(decide(prepared, tool, join(created, "work", "REPO", "new.txt")), `${tool} sandbox=${enabled}`)
            .toEqual(MAIN_REPO_DENY);
        }
      }
    });

    test("c: the kernel refuses to open the main repo and its ancestors", async () => {
      const { agentDirHere, access, decide } = await mainRepoAgent("repo");
      if (!fs.existsSync(join(created, "work", "REPO"))) return; // case-sensitive volume
      const prepared = await access({ allowRead: [], allowWrite: ["**/*.ts"], deny: [] }, true);
      const spy = refuseOutside(agentDirHere);
      try {
        for (const tool of ["Write", "Read"]) {
          for (const leaf of ["new.ts", "main.ts"]) {
            expect(decide(prepared, tool, join(created, "work", "REPO", "src", leaf)), `${tool} ${leaf}`)
              .toEqual(MAIN_REPO_DENY);
          }
        }
      } finally {
        spy.mockRestore();
      }
    });

    test("d: the /System/Volumes/Data firmlink alias of the main repo", async () => {
      const { mainRepo, agentDirHere, access, decide } = await mainRepoAgent("repo");
      const alias = `/System/Volumes/Data${mainRepo}`;
      const same = (a: string, b: string) => {
        try {
          const [x, y] = [fs.lstatSync(a), fs.lstatSync(b)];
          return x.dev === y.dev && x.ino === y.ino;
        } catch {
          return false;
        }
      };
      if (!same(alias, mainRepo)) return; // no firmlinked data volume here
      const target = join(alias, "src", "new.ts");
      for (const enabled of [true, false]) {
        const prepared = await access({ allowRead: [], allowWrite: ["**/*.ts"], deny: [] }, enabled);
        expect(decide(prepared, "Write", target), `sandbox=${enabled}`).toEqual(MAIN_REPO_DENY);
      }
      // Inside the sandbox realpath of the main repo fails, so the alias stays.
      const prepared = await access({ allowRead: [], allowWrite: ["**/*.ts"], deny: [] }, true);
      const spy = refuseOutside(agentDirHere);
      try {
        expect(decide(prepared, "Write", target)).toEqual(MAIN_REPO_DENY);
      } finally {
        spy.mockRestore();
      }
    });

    // Each structural call site compares the identity path: step 6 (file
    // tools), the redirect/sed guard, the Bash path scanner, and step 10/11.
    // Every open is refused, so only identity can see through the spelling.
    // WORK/REPO is miscased in the Bash commands so the literal needle scans
    // (which compare spellings) do not decide first.
    test("each structural call site denies a miscased spelling it can only see by identity", async () => {
      const { agentsDirHere, agentDirHere, access, decide } = await mainRepoAgent("repo");
      if (!fs.existsSync(join(created, "WORK", "REPO"))) return; // case-sensitive volume
      await writeFile(join(agentDirHere, "meta.json"), "{}");
      await mkdir(join(agentsDirHere, "other"), { recursive: true });
      await writeFile(join(agentsDirHere, "other", "f"), "x");
      await writeFile(join(created, "work", "repo", "src", "main.ts"), "x");
      const prepared = await access({ allowRead: [], allowWrite: ["**/*.ts"], deny: [] }, true);
      const typedAgents = join(created, "WORK", "REPO", ".ITSYBITSY", "AGENTS");
      const OTHER_AGENT_DENY = { decision: "deny" as const, reason: "Access denied: cannot access other agents' files" };
      const spy = refuseAll();
      try {
        const meta = join(agentDirHere, "META.JSON");
        expect(decide(prepared, "Write", meta), "step 6").toEqual({ decision: "deny", reason: META_WRITE_DENY_REASON });
        expect(decide(prepared, "Bash", `echo x > ${meta}`), "redirect guard")
          .toEqual({ decision: "deny", reason: META_WRITE_DENY_REASON });
        expect(decide(prepared, "Read", join(typedAgents, "other", "f")), "step 10").toEqual(OTHER_AGENT_DENY);
        expect(decide(prepared, "Bash", `cat ${join(typedAgents, "other", "f")}`), "scanner, other agent")
          .toEqual(OTHER_AGENT_DENY);
        expect(decide(prepared, "Bash", `cat ${join(created, "WORK", "REPO", "src", "main.ts")}`), "scanner, main repo")
          .toEqual(MAIN_REPO_DENY);
      } finally {
        spy.mockRestore();
      }
    });

    // Identity takes the DEEPEST anchor: a miscased worktree path is in the
    // worktree, not the main repo, and the own agent.log stays the own log.
    test("a miscased worktree path and a miscased own agent.log stay allowed", async () => {
      const { agentDirHere, worktreeHere, access, decide } = await mainRepoAgent("repo");
      if (!fs.existsSync(join(created, "WORK", "REPO"))) return; // case-sensitive volume
      await writeFile(join(worktreeHere, "x.ts"), "x");
      await writeFile(join(agentDirHere, "agent.log"), "x");
      const prepared = await access({ allowRead: [], allowWrite: ["**/*.ts"], deny: [] }, true);
      const typedAgentDir = join(created, "WORK", "REPO", ".ITSYBITSY", "AGENTS", "AGENT-ABC123");
      const typedWorktreeFile = join(typedAgentDir, "REPO", "x.ts"); // the leaf as the **/*.ts entry spells it
      // Every open refused: only identity places it in the worktree.
      let spy = refuseAll();
      try {
        for (const tool of ["Read", "Write"]) {
          expect(decide(prepared, tool, typedWorktreeFile).decision, tool).toBe("allow");
        }
        expect(decide(prepared, "Bash", `cat ${typedWorktreeFile}`).decision).toBe("allow");
      } finally {
        spy.mockRestore();
      }
      // The agent dir readable, as in the real sandbox.
      spy = refuseOutside(agentDirHere);
      try {
        expect(decide(prepared, "Read", join(typedAgentDir, "AGENT.LOG")).decision).toBe("allow");
        expect(decide(prepared, "Read", typedWorktreeFile).decision).toBe("allow");
      } finally {
        spy.mockRestore();
      }
    });
  });

  // Guards each call site (checkFilePath, the Bash scanner, the settings-write
  // guard, resolvePreparedAccess, pathDenialReason) against a revert to the
  // opening canonicalizer: realpath would correct `.SSH` to `.ssh`.
  test("where nothing may be opened the reason keeps the spelled case", async () => {
    const { inSandbox, opening } = await tables();
    if (!(await Bun.file(join(home, ".SSH", "id_rsa")).exists())) return; // case-sensitive volume
    expect(checkPathAccess(fileCalls([join(home, ".SSH", "id_rsa")])[0]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: `Access denied: read ${home}/.SSH/id_rsa is not in paths.allowRead/allowWrite` });
    expect(checkPathAccess(bashCalls(["cat ~/.SSH/id_rsa"])[0]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: `Access denied: read ${home}/.SSH/id_rsa is not in paths.allowRead/allowWrite` });
    expect(checkPathAccess(bashCalls(["echo x > ~/.SSH/new"])[0]!, ctxFor(inSandbox)))
      .toEqual({ decision: "deny", reason: `Access denied: write ${home}/.SSH/new is not in paths.allowRead/allowWrite` });
    expect(checkPathAccess(fileCalls([join(home, ".SSH", "id_rsa")])[0]!, ctxFor(opening)))
      .toEqual({ decision: "deny", reason: `Access denied: read ${home}/.ssh/id_rsa matches a paths.deny entry` });
  });

  test("no call site realpaths a path the agent may not read", async () => {
    const { inSandbox, opening } = await tables();
    const calls = [
      ...fileCalls([join(home, ".ssh", "id_rsa"), join(home, "Downloads", "f"), join(home, "Downloads", "new")]),
      ...bashCalls(["ls ~/Downloads", "cat ~/.ssh/id_rsa", "echo x > ~/Downloads/new", "sed -i s/a/b/ ~/Downloads/f"]),
    ];
    const opened: string[] = [];
    const realRealpathSync = fs.realpathSync;
    const spy = spyOn(fs, "realpathSync").mockImplementation(((path: string) => {
      opened.push(String(path));
      return realRealpathSync(path);
    }) as typeof fs.realpathSync);
    try {
      for (const call of calls) checkPathAccess(call, ctxFor(inSandbox));
      expect(opened.filter((path) => path === home || path.startsWith(`${home}/`))).toEqual([]);
      // The spy does see the opening canonicalizer's calls.
      checkPathAccess(fileCalls([join(home, "Downloads", "f")])[0]!, ctxFor(opening));
      expect(opened).toContain(join(home, "Downloads", "f"));
    } finally {
      spy.mockRestore();
    }
  });
});

test.each(["peer-outbox/x/request.json", "peer/coordinator-tmux.json"])("an installed broad write grant cannot write %s", relative => {
  setUserHome("/Users/test");
  try {
    const path = join("/Users/test/.itsybitsy", relative);
    const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/Users/test"] }) });
    expect(checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: path } }), ctx).decision).toBe("deny");
    expect(checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: "echo hi > " + path } }), ctx).decision).toBe("deny");
  } finally { resetUserHome(); }
});

test("a frozen kernel policy builds its peer-outbox guard without opening the handoff or its parents", () => {
  const home = "/Users/test";
  setUserHome(home);
  const dir = "/repo/.itsybitsy/agents/example";
  try {
    const access = makeAccess({ allowWrite: [home] });
    const realpath = spyOn(fs, "realpathSync");
    try {
      const guards = agentProtectedWritePaths(dir, false, { ...access, kernelSandboxed: true });
      const handoff = join(home, ".itsybitsy", "peer-outbox");
      expect(guards.some(entry => entry.subtree && entry.path === handoff)).toBe(true);
      expect(realpath.mock.calls.some(([path]) => String(path).startsWith(home))).toBe(false);
      agentProtectedWritePaths(dir, false, access);
      expect(realpath.mock.calls.some(([path]) => String(path) === handoff)).toBe(true);
    } finally { realpath.mockRestore(); }
  } finally { resetUserHome(); }
});

test("agent file tools and shell redirects cannot write CLI attachment staging", () => {
  const ctx = makeCtx();
  const file = join(ctx.agentDir, "send-attachments", "request", "0");
  for (const input of [
    makeInput({ toolName: "Write", toolInput: { file_path: file } }),
    makeInput({ toolName: "Bash", toolInput: { command: "echo hi > " + file } }),
  ]) expect(checkPathAccess(input, ctx)).toMatchObject({ decision: "deny", reason: expect.stringContaining("Only ib send") });
});

test("broad tmp grants cannot change trusted staging through either spelling", async () => {
  const names = await import("../runtime-names");
  const fs = await import("node:fs/promises");
  const root = await fs.realpath(await fs.mkdtemp(join((await import("node:os")).tmpdir(), "ib-stage-guard-")));
  const paths = [join(root, "physical"), join(root, "alias")];
  const spy = (await import("bun:test")).spyOn(names, "transferStagingPaths").mockReturnValue(paths);
  try {
    const ctx = makeCtx({ access: makeAccess({ allowWrite: [root] }) });
    for (const alias of paths) {
      for (const path of [alias, join(alias, "outgoing/snapshot-test/0")]) {
        for (const toolName of ["Write", "Read"]) expect(checkPathAccess(makeInput({ toolName, toolInput: { file_path: path } }), ctx).decision).toBe("deny");
      }
    }
  } finally { spy.mockRestore(); await fs.rm(root, { recursive: true, force: true }); }
});

test("delivered files are readable, while writes and renames are confined to other scratch paths", () => {
  const ctx = makeCtx({ access: makeAccess({ allowWrite: ["/tmp", "/private/tmp"] }) });
  for (const root of ["/tmp", "/private/tmp"]) {
    const dir = root + "/itsybitsy-attachments-fixture";
    for (const path of [dir, dir + "/0/input.txt"]) {
      expect(checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: path } }), ctx).decision).toBe("deny");
      for (const command of ["mv", "ln"]) {
        expect(checkPathAccess(makeInput({ toolName: "Bash", toolInput: { command: command + " " + path + " /tmp/other-file" } }), ctx).decision).toBe("deny");
      }
    }
    expect(checkPathAccess(makeInput({ toolName: "Read", toolInput: { file_path: dir + "/0/input.txt" } }), ctx).decision).toBe("allow");
    expect(checkPathAccess(makeInput({ toolName: "Write", toolInput: { file_path: root + "/other-file" } }), ctx).decision).toBe("allow");
  }
});
