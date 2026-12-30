import * as runtimeNames from "../runtime-names";
/**
 * PreToolUse path isolation hook.
 * Ported from ib bash script's check_pretooluse_access().
 *
 * Enforces that agents can only access files within their own worktree,
 * their own agent.log, and general system paths.
 */

import { ackOwner, coordinatorAckOwner } from "../ack-ownership";
import { sameRepoPath } from "../repo-identity";
import { join, resolve, dirname, basename } from "path";
import { userHome } from "../home";
import { lstatSync } from "fs";
import { readdir, realpath, stat } from "fs/promises";
import { logAgent } from "../agent-lifecycle";
import { isSandboxedProcess } from "../sandbox-detect";
import { writeAgentState, type Agent } from "../agents";
import { isValidAgentId, isValidPeerSenderIdSegment, shellQuote } from "../validation";
import { allowListDenialReason, checkGitDirectoryFlags, coordinatorShellDenial, formatDenialLog, resolveAgentFromCwd, SYSTEM_AGENT_ID } from "./shared";
import { AGY_WORKTREE_FILES } from "../agy-worktree-files";
import { heredocBodyRanges } from "./shell-metachar";
import {
  buildAgentAccessTable,
  buildSystemHookPolicy,
  claudeProjectDirFor,
  pathDenialReason,
} from "./paths-table";
import {
  canonicalizeAccessPath,
  canonicalizeSandboxPath,
  resolvePreparedAccess,
  type PathOperation,
  type PreparedAccessTable,
} from "../sandbox";
import { findShellMetachar } from "./shell-metachar";
import { resolveBoundHookAgent } from "./agent-context";
import { metaCanSpawnChildren } from "../agent-types";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { metaToolsIgnoringPaths, toolIgnoresPaths } from "../tools-ignoring-paths";
import { withWaitHint } from "./wait-hint";

// Re-exported for existing callers/tests that import it from this module; the
// definition moved to ./paths-table to break the import cycle.
export { claudeProjectDirFor };

/**
 * Appended to the path-parsing deny reasons: `heredocBodyRanges` stops at
 * constructs it does not model, so a heredoc after one of them is scanned as
 * commands, and an agent already using a heredoc needs to know why.
 */
const HEREDOC_SCAN_HINT =
  " A heredoc body counts as literal text only for the command's first heredoc, opened on its first " +
  "line with a quoted <<'EOF' followed by nothing but unquoted words (put redirects before <<), " +
  "and no `(`, backtick or `$'` before it; otherwise pass the text via a file.";

/**
 * Deny reason for a bash token that mixes a `..` path segment with shell
 * expansion/quoting we cannot resolve safely (empty quotes, `$…`, `${…}`,
 * backticks, backslashes, a leading `~`). Rather than emulate the shell, the
 * traversal scanner fails closed on these.
 */
export const TRAVERSAL_NOISE_DENY_REASON =
  "Access denied: path contains `..` combined with shell expansion or quoting that cannot be resolved safely. " +
  "If this is literal text (a commit message, an `ib send` body), put it in a quoted-delimiter heredoc " +
  "(<<'EOF' … EOF) or pass it via a file (e.g. `git commit -F <file>`) instead of on the command line." +
  HEREDOC_SCAN_HINT;

// ── Types ────────────────────────────────────────────────────────────────────

export interface PathCheckInput {
  toolName: string;
  /** Original tool name when an adapter uses a different name for permission matching. */
  invokedToolName?: string;
  toolInput: Record<string, unknown>;
  cwd: string;
}

/**
 * A path whose WRITES are denied while reads are left untouched — a structural
 * guard, NOT a `paths.deny` entry (deny would block reads too, and every agent
 * legitimately reads these files). Enforced BEFORE the resolver even though the
 * resolver's runtime roots would otherwise grant the write (e.g. AGENTDIR is a
 * kernel write root; @system's whole `~/.itsybitsy` is its worktree root).
 */
export interface ProtectedWritePath {
  /** Canonical absolute path. */
  path: string;
  /** true → the path and everything under it; false → exactly this file. */
  subtree: boolean;
  /** The deny reason, naming the file, shown in the Denials tab. */
  reason: string;
}

export interface PathCheckContext {
  agentId: string;
  agentDir: string;
  worktreePath: string;
  agentsDir: string;
  rootRepo: string;
  allowList: string[];
  /**
   * Explicit tool denials from the same generated settings file as allowList.
   * Deny wins when a call matches both lists. Optional for translated CLI
   * callers that already apply their deny list before delegating here.
   */
  denyList?: string[];
  /** Frozen/dynamically resolved spawn capability for direct `ib new-agent`. */
  canSpawnChildren?: boolean;
  /**
   * MCP tools whose calls skip the path checks (`toolsIgnoringPaths:`; exact
   * `mcp__<server>__<tool>` names or `mcp__<server>__*` prefixes). Consulted
   * only after the deny and allow lists, and only for MCP tool names, so Bash
   * and the built-in tools always keep their path checks. Claude agents read it
   * from `meta.toolsIgnoringPaths` (frozen at spawn); @system and codex resolve
   * it live from the type layers. Absent means no tool skips path checks.
   */
  toolsIgnoringPaths?: string[];
  /**
   * The prepared filesystem access table (meta.paths ∪ the spawn-keyed runtime
   * roots, plus the tmux-socket deny), built once per hook invocation by
   * buildAgentAccessTable, or for @system by buildSystemHookPolicy (.access).
   * A missing paths block
   * produces empty allow lists — so anything outside the runtime roots is
   * denied. There is no "undefined means allow" mode: the field is required.
   */
  access: PreparedAccessTable;
  /**
   * Files/dirs whose WRITES are denied (reads untouched). For a normal agent:
   * its own `<agentDir>/meta.json`. For @system: the agent-types dir, config.json,
   * repos.json, layout.json and the sealed dir under `~/.itsybitsy`, none of
   * which @system may rewrite to widen itself (its worktree root is its whole
   * home), and the peer dir (the iroh secret key and the trusted-peer list).
   */
  protectedWritePaths: ProtectedWritePath[];
}

export interface HookDecision {
  decision: "allow" | "deny";
  reason: string;
}

// ── Pattern matching ─────────────────────────────────────────────────────────

/**
 * Check if a tool name + input matches an allow-list pattern.
 *
 * Patterns:
 * - "Bash(prefix:*)": matches Bash tool where command starts with prefix
 * - "Bash(exact command)": matches Bash tool where command equals exact string
 * - "ToolName": exact tool name match
 */
export function toolMatchesPattern(
  toolName: string,
  toolInput: Record<string, unknown>,
  pattern: string
): boolean {
  // Check for Bash(prefix:*) pattern
  const bashMatch = pattern.match(/^Bash\(([^:]+):\*\)$/);
  if (bashMatch) {
    const prefix = bashMatch[1]!;
    if (toolName === "Bash") {
      const command = String(toolInput.command ?? "");
      if (command === prefix || command.startsWith(prefix + " ")) {
        return true;
      }
    }
    return false;
  }

  // Check for Bash(exact command) pattern — no :* wildcard
  const exactBashMatch = pattern.match(/^Bash\((.+)\)$/);
  if (exactBashMatch) {
    if (toolName === "Bash") {
      const exactCommand = exactBashMatch[1]!;
      const command = String(toolInput.command ?? "");
      return command === exactCommand;
    }
    return false;
  }

  // Exact tool name match
  return pattern === toolName;
}

// ── Settings file protection ─────────────────────────────────────────────────

/**
 * Tool names that mutate files. Used to gate the settings*.json write block —
 * Read/Glob/Grep/LS on settings.json must still be allowed. MultiEdit is
 * included so an agent (claude directly, or agy via multi_replace_file_content)
 * cannot rewrite its own .claude/settings.local.json to self-escalate.
 */
const WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "MultiEdit"]);

/** File tools whose schemas require one of the supported path fields. */
const REQUIRED_PATH_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "LS"]);

/** Search tools may omit their path and search relative to the hook cwd. */
const CWD_FALLBACK_PATH_TOOLS = new Set(["Glob", "Grep"]);

/** Path fields understood across Claude, codex synthesis, and agy translation. */
const TOOL_PATH_KEYS = ["file_path", "path", "notebook_path"] as const;

/** Build a stable fail-closed reason for malformed nested tool input. */
function invalidToolInputReason(detail: string): HookDecision {
  return { decision: "deny", reason: `Invalid tool input schema: ${detail}` };
}

/**
 * Check if an absolute, normalized path points directly to a settings*.json
 * file inside <worktreePath>/.claude/. Files in subdirectories of .claude do
 * not match — only files immediately under .claude.
 */
export function isWorktreeSettingsFile(filePath: string, worktreePath: string): boolean {
  const claudeDir = join(worktreePath, ".claude");
  if (dirname(filePath) !== claudeDir) return false;
  return /^settings.*\.json$/.test(basename(filePath));
}

/** Deny reason for mutating an agy agent's own hook/rule boundary files. */
export const AGY_BOUNDARY_WRITE_DENY_REASON =
  `Access denied: agents cannot modify their own agy hook/rule files (.agents/hooks.json, ${runtimeNames.AGY_RULE_FILE})`;

/**
 * Deny reason for an agent writing its OWN `<agentDir>/meta.json`. The hook
 * reads its path lists (and canSpawnChildren) from that file at every call, so
 * an agent that could rewrite it could widen its own access. In kernel mode the
 * frozen profile + sealed record already stop this; the hook adds the same guard
 * for hook-only mode (sandbox disabled, agy, Linux). Mirrors the settings-file
 * rule. Exported so tests can assert against it.
 */
export const META_WRITE_DENY_REASON =
  "Access denied: agents cannot modify their own meta.json (the hook reads its path lists from it)";

/** Hook-only analogue of the kernel's reserved seal-helper result namespace. */
export const SEAL_HELPER_RESULT_WRITE_DENY_REASON =
  "Access denied: .ib-seal-helper-* is a protected lifecycle result namespace (agents may read it, not modify it)";

function isSealHelperResultPath(filePath: string): boolean {
  return filePath.split("/").some((component) => /^\.ib-seal-helper-[0-9a-f-]+$/.test(component));
}

/**
 * Deny reason for a WRITE to a protected coordinator-configuration path (the
 * @system agent-types dir, config.json, repos.json, layout.json, sealed). Names
 * the file so the Denials tab shows exactly what was refused. Reads are allowed.
 * Exported so tests can assert against it. The peer dir has its own reason,
 * {@link peerDirWriteDenyReason}.
 */
export function protectedConfigWriteDenyReason(path: string): string {
  return `Access denied: ${path} is a protected coordinator configuration path (agents may read it, not modify it — use 'ib' to change configuration)`;
}

/**
 * Deny reason for a WRITE under @system's `~/.itsybitsy/peer/` (the iroh secret
 * key and the trusted-peer list). Unlike the configuration paths, agents may
 * not read all of it (`_all.md` denies secret.key) and no agent can change it
 * through `ib`, so it tells the agent to ask the user.
 * Names the path for the Denials tab. Exported so tests can assert against it.
 */
export function peerDirWriteDenyReason(path: string): string {
  return `Access denied: ${path} is managed by the user's peering commands and ib watch; agents cannot modify it. Ask the user`;
}

/**
 * The protected-write list for a normal agent: its own meta.json (the hook
 * reads its path lists and canSpawnChildren from it), plus the isolated Claude
 * settings file for worktree:false agents. That agent-local file is passed via
 * `--settings` and is the hook's allow/deny authority, so it must be immutable
 * to the running agent just like a worktree's `.claude/settings*.json`.
 *
 * The path is canonicalized (longest-existing-prefix, resolving symlinks) so it
 * matches the realpath'd inbound path in checkFilePath even when a parent
 * directory is a symlink — `agentDir` here is derived from cwd and is NOT
 * necessarily realpath'd.
 */
const transferStagingGuards = () => runtimeNames.transferStagingPaths().map(path => ({
  path, subtree: true, reason: "Only ib watch can stage peer transfers",
}));

export function agentProtectedWritePaths(
  agentDir: string,
  protectIsolatedClaudeSettings = false,
  access?: PreparedAccessTable,
): ProtectedWritePath[] {
  // This directory can be unreadable under the frozen profile. In that
  // case keep the named anchor: structuralPath compares it by identity.
  // Only the unsandboxed hook needs to resolve home symlinks here.
  const anchor = (path: string) => access && !access.kernelSandboxed ? canonicalizeSandboxPath(path) : path;
  const peer = anchor(runtimeNames.peerDir());
  const protectedPaths: ProtectedWritePath[] = [...transferStagingGuards(), {
    path: canonicalizeSandboxPath(join(agentDir, "meta.json")),
    subtree: false,
    reason: META_WRITE_DENY_REASON,
  }, {
    path: anchor(join(agentDir, "send-attachments")),
    subtree: true,
    reason: "Only ib send can stage remote attachments",
  }, {
    path: anchor(runtimeNames.peerOutboxDir()),
    subtree: true,
    reason: "Only ib send and the watchdog can publish remote send requests",
  }, { path: peer, subtree: true, reason: peerDirWriteDenyReason(peer) }];
  if (protectIsolatedClaudeSettings) {
    protectedPaths.push({
      path: canonicalizeSandboxPath(join(agentDir, ".claude", "settings.local.json")),
      subtree: false,
      reason: SETTINGS_WRITE_DENY_REASON,
    });
  }
  return protectedPaths;
}

/**
 * The protected-write list for the @system coordinator, whose worktree root is
 * its whole `~/.itsybitsy` home: the agent-types dir (widening its own layers),
 * config.json / repos.json / layout.json (widening the harness), the sealed
 * dir, and the peer dir (the iroh secret key and peers.json, the list of
 * installs trusted to connect). `itsybitsyHome` is the resolved `~/.itsybitsy`
 * directory. Each path is
 * canonicalized (symlink-resolving) so a symlinked parent cannot defeat the
 * match against the realpath'd inbound path.
 */
export function systemProtectedWritePaths(itsybitsyHome: string): ProtectedWritePath[] {
  const dir = (name: string): ProtectedWritePath => {
    const p = canonicalizeSandboxPath(join(itsybitsyHome, name));
    return { path: p, subtree: true, reason: protectedConfigWriteDenyReason(p) };
  };
  const file = (name: string): ProtectedWritePath => {
    const p = canonicalizeSandboxPath(join(itsybitsyHome, name));
    return { path: p, subtree: false, reason: protectedConfigWriteDenyReason(p) };
  };
  const peer = canonicalizeSandboxPath(join(itsybitsyHome, "peer"));
  return [
    dir("agent-types"),
    file("config.json"),
    file("repos.json"),
    file("layout.json"),
    file("coordinator-codex-launch.json"),
    file("coordinator-codex-session.json"),
    file("coordinator-command-clear.json"),
    file(".coordinator-conversation.lock"),
    dir("sealed"),
    dir("peer-outbox"),
    ...transferStagingGuards(),
    { path: peer, subtree: true, reason: peerDirWriteDenyReason(peer) },
  ];
}

/**
 * Return the deny reason if `filePath` is a protected WRITE target, else null.
 * A subtree entry matches the path and everything under it; a file entry matches
 * exactly. Shared by the file-tool check (step 6) and the Bash redirect/sed guard.
 */
export function matchProtectedWrite(
  protectedWritePaths: ProtectedWritePath[],
  filePath: string,
): string | null {
  if (runtimeNames.deliveredAttachmentPath.test(filePath)) return "Delivered attachments are read-only";
  if (isSealHelperResultPath(filePath)) return SEAL_HELPER_RESULT_WRITE_DENY_REASON;
  for (const entry of protectedWritePaths) {
    if (entry.subtree) {
      if (filePath === entry.path || filePath.startsWith(entry.path + "/")) return entry.reason;
    } else if (filePath === entry.path) {
      return entry.reason;
    }
  }
  return null;
}

/** `dev:ino` of a path by lstat (metadata only), or undefined when it is missing. */
function fileIdentity(path: string): string | undefined {
  try {
    const stats = lstatSync(path);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return undefined;
  }
}

/**
 * The path the hook-only structural checks (protected writes, other agents'
 * dirs, the main repo) compare. They compare by spelling, and the kernel does
 * not back them up. Inside the kernel sandbox the canonical path can keep a
 * typed or aliased spelling where the hook may not open a directory: letter
 * case, Unicode folding (APFS equates `ſ` and `s`), or a firmlink alias such as
 * /System/Volumes/Data/.... So the deepest existing prefix that IS one of the
 * anchors below (same dev+ino; lstat is metadata only: no open, no denial) takes
 * that anchor's spelling. Stricter only: a path can only come to match an anchor
 * it is under. Outside the kernel sandbox the canonical path is used as is.
 */
function structuralPath(ctx: PathCheckContext, canonical: string): string {
  if (!ctx.access.kernelSandboxed) return canonical;
  const anchors = new Map<string, string>();
  for (const anchor of [
    ctx.rootRepo, ctx.agentsDir, ctx.agentDir, ctx.worktreePath, join(ctx.worktreePath, ".claude"),
    ...AGY_WORKTREE_FILES.map((rel) => join(ctx.worktreePath, rel)),
    ...ctx.protectedWritePaths.map((entry) => entry.path),
  ]) {
    const id = anchor ? fileIdentity(anchor) : undefined;
    if (id !== undefined && !anchors.has(id)) anchors.set(id, anchor);
  }
  for (let prefix = canonical; prefix !== "/"; prefix = dirname(prefix)) {
    const id = fileIdentity(prefix);
    const anchor = id === undefined ? undefined : anchors.get(id);
    if (anchor !== undefined) return anchor + canonical.slice(prefix.length);
  }
  return canonical;
}

/**
 * Deny reason when `meta.json` is missing or unparseable. The hook builds its
 * access table from `meta.paths`; without a readable meta there is no table, so
 * it fails CLOSED rather than falling back to a permissive default (the
 * invariant: missing == deny). Exported so tests can assert against it.
 */
export const META_UNREADABLE_DENY_REASON =
  "Access denied: meta.json is missing or unreadable — cannot resolve the agent's path lists";

/**
 * Deny reason when meta.json was read but the access table cannot be built from
 * it, for example a stored `meta.paths` entry that is not absolute. Names the
 * error and the fix: refresh re-derives and re-stores the paths. Shared by the
 * claude, codex and agy PreToolUse hooks.
 */
export function accessTableDenyReason(agentId: string, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `Access denied: cannot build the path table from meta.json (${detail}); ` +
    `run \`ib sandbox refresh ${agentId}\` from an unsandboxed session`;
}

/**
 * Classify a write target as a PROTECTED worktree file that agents must not
 * rewrite — either `.claude/settings*.json` (permission self-escalation) or an
 * agy boundary file (`.agents/hooks.json` / the always-on rule file, whose
 * rewrite would disable the hook gate on the next resume). Returns the kind so
 * the caller picks the right deny reason, or null for any other path. Reads are
 * never gated here — only the WRITE_TOOLS callers consult this.
 */
export function worktreeProtectedFileKind(
  filePath: string,
  worktreePath: string,
): "settings" | "agy" | null {
  if (isWorktreeSettingsFile(filePath, worktreePath)) return "settings";
  for (const rel of AGY_WORKTREE_FILES) {
    if (filePath === join(worktreePath, rel)) return "agy";
  }
  return null;
}

// ── Pure decision logic ──────────────────────────────────────────────────────

/**
 * Determine whether to allow or deny a tool invocation.
 * Pure function — no I/O, fully testable.
 */
export function checkPathAccess(
  input: PathCheckInput,
  ctx: PathCheckContext
): HookDecision {
  const { toolName, toolInput, cwd } = input;
  const { agentDir, worktreePath, agentsDir, rootRepo, allowList } = ctx;

  // Claude's PreToolUse decision is the permission authority in both kernel
  // modes. Enforce the generated deny list here as well as in Claude's native
  // settings so --dangerously-skip-permissions (enabled mode) cannot erase a
  // type-level denial. Deny has the same precedence as Claude settings: a
  // matching deny always wins over a matching allow.
  for (const pattern of ctx.denyList ?? []) {
    if (!pattern) continue;
    if (toolMatchesPattern(toolName, toolInput, pattern)) {
      return { decision: "deny", reason: "Tool in deny list" };
    }
  }
  if (ctx.agentId === SYSTEM_AGENT_ID && toolName === "Bash" &&
      typeof toolInput.command === "string" && isReadOnlyPeerShellCommand(toolInput.command) &&
      deniesLiteralIbCommand(["ib", "peer", "list"], ctx.denyList ?? [])) {
    return { decision: "deny", reason: "Tool in deny list" };
  }

  if (typeof cwd !== "string") {
    return invalidToolInputReason("cwd must be a string");
  }

  // 1. Check allow list (TaskCreate is handled by intercept-task hook)
  let inAllowList = false;
  for (const pattern of allowList) {
    if (!pattern) continue;
    if (toolMatchesPattern(toolName, toolInput, pattern)) {
      inAllowList = true;
      break;
    }
  }

  // ListAgents is not an agent capability to grant: the intercept-task hook
  // redirects it to `ib list` (read-only), so this hook must not deny it first
  // — Claude surfaces only one of two denials, and a bare "not in allow list"
  // would hide the listing. The deny list above still wins.
  if (!inAllowList && toolName !== "ListAgents") {
    const command = toolName === "Bash" || toolName === "Monitor" ? toolInput.command : undefined;
    return { decision: "deny", reason: allowListDenialReason(input.invokedToolName ?? toolName, command) };
  }

  // 2. Special handling for Bash tool — check cd commands
  if (toolName === "Bash") {
    if (typeof toolInput.command !== "string") {
      return invalidToolInputReason("Bash requires a string command");
    }
    const command = toolInput.command;

    // Direct Bash must obey the same leaf restriction as native Task tools.
    // This is especially important for worktree:false agents, whose shared cwd
    // cannot identify the caller inside newAgent without trusted ancestry.
    if (
      ctx.canSpawnChildren === false &&
      containsIbNewAgentInvocation(command)
    ) {
      return { decision: "deny", reason: "Access denied: this agent cannot spawn sub-agents" };
    }

    if (command.startsWith("cd ") || command === "cd") {
      // Extract cd target
      let cdTarget = command.slice(3).trim();

      // Remove surrounding quotes if present
      if ((cdTarget.startsWith('"') && cdTarget.endsWith('"')) ||
          (cdTarget.startsWith("'") && cdTarget.endsWith("'"))) {
        cdTarget = cdTarget.slice(1, -1);
      }

      // Empty cd target → the shell would cd to the home directory. Check it
      // like any other path (read op) rather than auto-allowing: home is not a
      // runtime root, so a strict agent is denied — matching the invariant.
      if (!cdTarget || !cdTarget.trim()) {
        cdTarget = userHome();
      }

      // Use cd target as file_path for further path checks below
      return checkFilePath(cdTarget, cwd, toolName, ctx);
    }

    // Check bash command for references to restricted directories
    const bashDenial = checkBashCommandPaths(command, cwd, ctx);
    if (bashDenial) return bashDenial;

    // Not a cd command — allowed by allow list, no path check needed
    return { decision: "allow", reason: "Tool in allow list" };
  }

  // 3. An MCP tool listed in toolsIgnoringPaths skips path extraction: its
  // `path`-like arguments are not local files (e.g. sosumi's documentation page
  // path). It already passed the deny and allow lists above. toolIgnoresPaths
  // matches only MCP tool names, so Bash (handled above) and the built-in file
  // tools below can never take this branch.
  if (toolIgnoresPaths(toolName, ctx.toolsIgnoringPaths)) {
    return { decision: "allow", reason: "Tool in allow list; path checks skipped (toolsIgnoringPaths)" };
  }

  // 4. Extract file_path / path / notebook_path without coercion. A present
  // malformed field fails closed; required-path tools also deny when none is
  // present. Glob/Grep deliberately support their schemas' cwd fallback, but
  // still run that fallback through the same structural/resolver checks.
  let filePath: string | undefined;
  for (const key of TOOL_PATH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(toolInput, key)) continue;
    const value = toolInput[key];
    if (typeof value !== "string" || value.length === 0) {
      return invalidToolInputReason(`${toolName}.${key} must be a non-empty string path`);
    }
    if (filePath === undefined) {
      filePath = value;
    }
  }

  if (filePath === undefined) {
    if (REQUIRED_PATH_TOOLS.has(toolName)) {
      return invalidToolInputReason(`${toolName} requires a path argument`);
    }
    if (CWD_FALLBACK_PATH_TOOLS.has(toolName)) {
      return checkFilePath(cwd, cwd, toolName, ctx);
    }
    return { decision: "allow", reason: "Tool in allow list" };
  }

  return checkFilePath(filePath, cwd, toolName, ctx);
}

/**
 * Reason string used when a bash command is denied for mutating the agent's
 * own .claude/settings*.json. Exported so tests can assert against it.
 */
export const SETTINGS_WRITE_DENY_REASON =
  "Access denied: agents cannot modify their own .claude/settings*.json (use 'ib' to change permissions)";

/**
 * Detect a bash command that WRITES (redirect `>`/`>>` or in-place `sed -i`) to
 * one of the agent's protected files — `.claude/settings*.json` (permission
 * self-escalation), the agy boundary files (`.agents/hooks.json` / the rule
 * file, whose rewrite disables the hook gate on the next resume), or any
 * `protectedWritePaths` entry (a normal agent's own `<agentDir>/meta.json`, or
 * @system's agent-types/config/sealed/peer). The hook can tell the agent's redirect
 * from `ib` writing the file, because it sees the command; the kernel cannot.
 *
 * Each candidate write-target token is RESOLVED against cwd (join + resolve +
 * longest-existing-prefix canonicalization against `access`, as checkFilePath
 * does) and compared with
 * the resolved protected files via `worktreeProtectedFileKind` and
 * `matchProtectedWrite`, rather than literal-matching the raw token. That closes
 * obfuscated spellings the old regex missed — `.agents/rules/../hooks.json`,
 * `./.agents/hooks.json`, and the absolute `…/.agents/rules/../hooks.json` (and
 * the same for `.claude/settings` and the protected paths).
 *
 * Best-effort target extraction: a `>` / `>>` token's following token (or a
 * glued `>file`), and — when `sed -i` / `--in-place` is present — every token as
 * a possible file argument. Reads without redirection are left alone.
 */
function checkBashSettingsWrite(
  command: string,
  cwd: string,
  ctx: PathCheckContext,
): HookDecision | null {
  // Resolve one candidate write-target token and deny if it lands on a protected
  // file. Strips one layer of surrounding quotes first.
  const denyForTarget = (rawToken: string): HookDecision | null => {
    let t = rawToken;
    if (
      t.length >= 2 &&
      ((t[0] === "'" && t[t.length - 1] === "'") || (t[0] === '"' && t[t.length - 1] === '"'))
    ) {
      t = t.slice(1, -1);
    }
    if (!t) return null;
    // Redirect and sed targets support the same leading home anchors as the
    // advisory Bash scanner. Expand before canonicalization so @system cannot
    // address a protected file as ~/.itsybitsy/config.json, $HOME/…, or
    // ${HOME}/… and have the raw spelling miss the protected-path table.
    if (startsWithPathAnchor(t)) {
      t = expandBashPathPortion(t, userHome());
    }
    const absolute = t.startsWith("/") ? resolve(t) : resolve(join(cwd, t));
    // Resolve the longest existing parent as well as the leaf. Redirect
    // targets commonly do not exist yet, and on macOS /var aliases
    // /private/var; exact-only realpath would leave that spelling mismatch.
    const resolved = structuralPath(ctx, canonicalizeAccessPath(ctx.access, absolute));
    const kind = worktreeProtectedFileKind(resolved, ctx.worktreePath);
    if (kind === "settings") return { decision: "deny", reason: SETTINGS_WRITE_DENY_REASON };
    if (kind === "agy") return { decision: "deny", reason: AGY_BOUNDARY_WRITE_DENY_REASON };
    const protectedReason = matchProtectedWrite(ctx.protectedWritePaths, resolved);
    if (protectedReason) return { decision: "deny", reason: protectedReason };
    return null;
  };

  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (tokens === null) return { decision: "deny", reason: BASH_PATH_SYNTAX_DENY_REASON };

  // Redirect targets: an optional fd digit(s) or `&`, then `>` / `>>`, then an
  // optional `|` force-clobber, then either the following token (with a space)
  // or a glued target — so `>`, `>>`, `1>`, `2>>`, `&>`, `>|`, and `1>|file` are
  // all covered.
  for (let idx = 0; idx < tokens.length; idx++) {
    const m = tokens[idx]!.match(/^(?:&|\d+)?(>>?)\|?(.*)$/s);
    if (!m) continue;
    const gluedTarget = m[2]!;
    if (gluedTarget) {
      const d = denyForTarget(gluedTarget);
      if (d) return d;
    } else {
      const target = tokens[idx + 1];
      if (target) {
        const d = denyForTarget(target);
        if (d) return d;
      }
    }
  }

  // sed -i / sed -i'<suffix>' / sed --in-place: any file argument that resolves
  // to a protected file is an in-place mutation.
  const sedInPlace = /(^|[\s;&|])sed\s+(?:-i\S*|--in-place\S*)/;
  if (sedInPlace.test(command)) {
    for (const tok of tokens) {
      const d = denyForTarget(tok);
      if (d) return d;
    }
  }

  return null;
}

/**
 * Replace every heredoc BODY range (from heredocBodyRanges) with spaces so the
 * body — data like commit messages and `ib send` payloads that legitimately
 * carries `..`, apostrophes and absolute paths — is never tokenized, while every
 * char offset OUTSIDE the bodies stays put. Shared by the relative-traversal
 * scanner and the advisory Bash path scanner so both agree on what is data.
 * heredocBodyRanges stops at constructs it does not model, so a heredoc after
 * one of them is not masked and its body is scanned like any other text.
 */
function maskHeredocBodies(command: string): string {
  const bodyRanges = heredocBodyRanges(command);
  if (bodyRanges.length === 0) return command;
  let out = "";
  let pos = 0;
  for (const r of [...bodyRanges].sort((a, b) => a.start - b.start)) {
    const start = Math.max(pos, r.start);
    if (start > pos) out += command.slice(pos, start);
    const end = Math.min(command.length, r.end);
    if (end > start) out += " ".repeat(end - start);
    pos = Math.max(pos, end);
  }
  out += command.slice(pos);
  return out;
}

const BASH_PATH_SYNTAX_DENY_REASON =
  "Access denied: unterminated shell quote or escape prevents safe path parsing." + HEREDOC_SCAN_HINT;

/**
 * Split shell words without splitting quoted or escaped whitespace. Keep the
 * original spelling so downstream conservative checks can still reject shell
 * expansions and mixed quoting they cannot resolve. This is lexical grouping,
 * not shell evaluation: no substitutions, globbing, or commands are executed.
 * Only shell whitespace separates words; Unicode spaces are filename content.
 * Callers mask heredoc bodies before tokenizing because those bodies are data.
 */
function tokenizeBashPaths(command: string, skipLeadingContinuations = false): string[] | null {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\" && quote !== "'") {
      const next = command[++i];
      if (next === undefined) return null;
      // Outside quotes, Bash removes a continuation without starting a word.
      // Keep continuations inside a word visible to literal-operand checks.
      if (skipLeadingContinuations && !token && quote === null && next === "\n") continue;
      token += c + next;
    } else if (quote !== null) {
      token += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      token += c;
    } else if (/[ \t\n]/.test(c)) {
      if (token) tokens.push(token);
      token = "";
    } else {
      token += c;
    }
  }
  if (quote !== null) return null;
  if (token) tokens.push(token);
  return tokens;
}

const GIT_BUILTIN_PRETTY_FORMATS = new Set(["oneline", "short", "medium", "full", "fuller", "reference", "email", "mboxrd", "raw"]);

/** Run Codex coordinator Git reads without the operator's pager, fsmonitor,
 * external diff, textconv, signature verifier, or optional index updates. Literal args prevent
 * shell expansion from manufacturing a Git option after validation. */
export function repoCoordinatorGitRead(command: string): string | null {
  const words = tokenizeBashPaths(command);
  if (!words || words.length < 2 || words.some((word, index) => index > 1 &&
      !/^(?:[\w@./:+%=^~-]|'[^']*'|"(?:[^"\\$`]|\\["\\$`])*"|\\[^\r\n])+$/u.test(word))) return null;
  const subcommand = words[1]!;
  const args = words.slice(2).map((word) => splitShellWord(word).join(""));
  for (const arg of args) {
    if (arg === "--") break;
    const [flag] = arg.split("=", 1);
    if (!flag?.startsWith("--")) continue;
    if (["--output", "--ext-diff", "--textconv", "--show-signature"].some(option => option.startsWith(flag))) return null;
    if (arg.includes("=") && ["--format", "--pretty"].some(option => option.startsWith(flag))) {
      const format = arg.slice(flag.length + 1);
      const inline = /^(?:t?format:)|%/.test(format);
      if (/%[+\- ]?G/.test(format) || (!inline && !GIT_BUILTIN_PRETTY_FORMATS.has(format))) return null;
    }
  }
  const diffFlags = subcommand === "status" || subcommand === "ls-files" ? "" : " --no-ext-diff --no-textconv";
  const historyConfig = subcommand === "log" || subcommand === "show" ? " -c log.showSignature=false -c format.pretty=medium" : "";
  return `GIT_OPTIONAL_LOCKS=0 git --no-pager -c core.fsmonitor=false${historyConfig} ${subcommand}${diffFlags}${args.length ? " " + args.map(shellQuote).join(" ") : ""}`;
}

/**
 * Detect a RELATIVE-path traversal in a bash command that escapes the worktree
 * into another agent's directory or the main checkout. The absolute-needle
 * scans (checkBashCommandPaths) only catch absolute references — a relative
 * `../..` resolves identically at the shell but has no absolute needle to match.
 *
 * The shell can rewrite a token in ways `path.resolve` cannot follow — empty
 * quotes (`../..''/x`), parameter expansion (`${FOO:-../..}/x`), brace
 * expansion (`../..{,}/x`), backslashes (`..\/..\/x`), a leading `~`. Rather
 * than emulate more of the shell, this scanner is CONSERVATIVE: after the
 * quote-aware word split and stripping only surrounding quotes, a token that contains
 * `..` AND any in-token shell-noise character (single/double quote, `$`, `{`,
 * `}`, backtick, backslash, or a LEADING `~`) is DENIED outright — it "cannot be
 * resolved safely". Git ranges (`HEAD..main`, `origin/main..origin/dev`,
 * `HEAD~2..HEAD^`) carry no noise (the `~`/`^` sit mid-token) and pass through.
 *
 * Only CLEAN tokens go through the segment logic. `..` is a traversal risk only
 * when it is a WHOLE path segment (`form.split("/")` contains `".."`). Each
 * candidate form is resolved against `cwd` and gated by the same two rules the
 * absolute needles use:
 *   - inside `agentsDir` but outside this agent's own `agentDir` → deny
 *   - inside `rootRepo` (the main checkout) but outside the worktree → deny
 * A path resolving to (or under) the agent's own `agentDir` — e.g. bare `..`
 * from the worktree — stays allowed, and anything resolving entirely outside the
 * repo is left to the same (permissive) treatment absolute references get.
 *
 * Glued FLAG prefixes still need care even when clean: `--output=../../x` hides
 * the path from `path.resolve` (which treats `--output=..` as a directory NAME).
 * So for a clean token we test up to FOUR forms and deny if ANY escapes: the
 * whole token; the suffix from the first `..` (drops the glued prefix); and,
 * when the token has `=`, the right-hand side plus its own suffix-from-first-`..`.
 * Over-denial for contrived shapes like `a/b/../../..` is accepted as the safe
 * direction.
 *
 * Heredoc BODY lines are excluded (masked to spaces) before tokenizing — they
 * are data (commit messages, `ib send` bodies) that legitimately contain `..`
 * and apostrophes. The opener line and lines after the terminator stay scanned,
 * and so does a heredoc after a construct heredocBodyRanges stops at.
 *
 * Known safe-direction OVER-denies (denied though harmless; the caller-facing
 * reason names the workarounds — a quoted-delimiter heredoc or `-F <file>`):
 *   - `printf '..\n'` — a quoted `..` argument carrying a backslash.
 *   - quoted prose containing both `..` and additional shell-noise characters;
 *     use a heredoc body to keep that text out of traversal checks.
 */
function checkRelativeTraversalPaths(
  command: string,
  cwd: string,
  ctx: PathCheckContext
): HookDecision | null {
  const { agentDir, agentsDir, worktreePath, rootRepo } = ctx;

  // Return a deny decision when `resolved` escapes into another agent's dir or
  // the main checkout; null when it is the agent's own dir or outside the repo.
  const escapeDenial = (resolved: string): HookDecision | null => {
    // The agent's own directory (and anything under it) is allowed — bare `..`
    // from the worktree lands on agentDir, mirroring an absolute self-reference.
    if (resolved === agentDir || resolved.startsWith(agentDir + "/")) return null;
    // Inside another agent's directory (under agentsDir, not our own) → deny.
    if (agentsDir && resolved.startsWith(agentsDir + "/")) {
      return { decision: "deny", reason: "Access denied: bash command references other agents' directory" };
    }
    // Inside the main checkout but outside the worktree → deny.
    if (
      rootRepo &&
      rootRepo !== worktreePath &&
      (resolved === rootRepo || resolved.startsWith(rootRepo + "/")) &&
      resolved !== worktreePath &&
      !resolved.startsWith(worktreePath + "/")
    ) {
      return { decision: "deny", reason: "Access denied: bash command references main repo" };
    }
    return null;
  };

  // Mask heredoc body lines (data) to spaces so they aren't tokenized, keeping
  // char offsets stable for everything else.
  const scannable = maskHeredocBodies(command);

  const tokens = tokenizeBashPaths(scannable);
  if (tokens === null) return { decision: "deny", reason: BASH_PATH_SYNTAX_DENY_REASON };
  for (let token of tokens) {
    if (!token) continue;
    // Strip only one layer of surrounding matching quotes (what the shell peels
    // off before the path is used). We deliberately do NOT try to emulate any
    // other shell rewriting — see the noise rule below.
    if (
      token.length >= 2 &&
      ((token[0] === "'" && token[token.length - 1] === "'") ||
        (token[0] === '"' && token[token.length - 1] === '"'))
    ) {
      token = token.slice(1, -1);
    }
    if (!token.includes("..")) continue; // no traversal risk

    // Noise rule: a `..` mixed with shell expansion/quoting/globbing we can't
    // resolve safely — fail closed rather than guess how the shell rewrites it.
    // Globs (`*?[]`) are included because a `..` token like
    // `../../../../../itsyb*/SPEC.md` matches the repo dir name at runtime but
    // resolves to a literal (non-escaping) segment here.
    if (/['"$`{}\\*?[\]]/.test(token) || token.startsWith("~")) {
      return { decision: "deny", reason: TRAVERSAL_NOISE_DENY_REASON };
    }

    // Clean token → resolve the candidate forms (whole, suffix-from-first-`..`,
    // and the `=` RHS with its own suffix) and deny if any escapes.
    const candidates = new Set<string>();
    const addForms = (s: string) => {
      if (s) candidates.add(s);
      const idx = s.indexOf("..");
      if (idx > 0) candidates.add(s.slice(idx)); // suffix dropping a glued prefix
    };
    addForms(token);
    const eq = token.indexOf("=");
    if (eq !== -1) addForms(token.slice(eq + 1)); // RHS of `--flag=<path>`

    for (const cand of candidates) {
      // Absolute paths are handled by the needle scans; skip them here.
      if (cand.startsWith("/")) continue;
      // Only forms where `..` is a whole path segment (excludes `HEAD..main`).
      if (!cand.split("/").includes("..")) continue;
      const denial = escapeDenial(resolve(cwd, cand));
      if (denial) return denial;
    }
  }
  return null;
}

// ── Advisory Bash path scanner (SPEC-PATH-ALLOWLIST.md §6.6) ──────────────────

/** Verbs whose every path-looking argument is a WRITE target. */
const BASH_WRITE_ALL_ARGS = new Set(["mkdir", "touch", "rm", "rmdir", "chmod", "ln"]);

/**
 * The deny reason for a path-looking Bash token that carries shell
 * expansion/quoting the string scanner cannot resolve safely (a leftover quote,
 * a `$` other than the leading `$HOME`, a backtick, a brace, or a backslash).
 * Fails closed like the traversal scanner and names the token plus the fix.
 */
export function bashPathNoiseDenyReason(token: string): string {
  return (
    `Access denied: path-looking argument \`${token}\` mixes shell expansion or quoting ` +
    `that cannot be resolved safely. If this is literal text (a commit message, an ` +
    `\`ib send\` body), put it in a quoted-delimiter heredoc (<<'EOF' … EOF) or pass it ` +
    `via a file (e.g. \`git commit -F <file>\`) instead of on the command line.` +
    HEREDOC_SCAN_HINT
  );
}

/** Does a (quote-stripped) string begin with a path anchor the scanner resolves? */
function startsWithPathAnchor(s: string): boolean {
  return (
    s.startsWith("/") ||
    s === "~" ||
    s.startsWith("~/") ||
    s === "$HOME" ||
    s.startsWith("$HOME/") ||
    s === "${HOME}" ||
    s.startsWith("${HOME}/")
  );
}

/** Strip the one matching quote layer that the simple Bash tokenizer supports. */
function stripBashSurroundingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token[0] === "'" && token[token.length - 1] === "'") ||
      (token[0] === '"' && token[token.length - 1] === '"'))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

/**
 * Return the path PORTION of a token if it is path-looking, else null:
 *   - a bare path anchor (`/x`, `~`, `~/x`, `$HOME/x`, `${HOME}/x`);
 *   - a `--flag=<path>` whose right-hand side is a path anchor;
 *   - a glued short flag `-X<path>` whose right-hand side is a path anchor.
 * A token that starts with a letter, a digit, a URL scheme, a git range, or a
 * dash with no path suffix returns null — it is never a path.
 */
function bashPathPortion(token: string): string | null {
  token = stripBashSurroundingQuotes(token);
  const anchored = (s: string) => startsWithPathAnchor(s) || startsWithPathAnchor(s.replace(/['"\\]/g, ""));
  if (startsWithPathAnchor(token)) return token;
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    if (eq > 2) {
      // --flag=<path>
      const rhs = stripBashSurroundingQuotes(token.slice(eq + 1));
      return anchored(rhs) ? rhs : null;
    }
    return null;
  }
  if (token.startsWith("-") && token.length > 2) {
    // -X<path>: X is exactly one short-option character and the right-hand
    // side starts immediately after it. Do not reinterpret a value such as
    // `-abc/etc` as the unrelated absolute path `/etc`.
    const rhs = stripBashSurroundingQuotes(token.slice(2));
    if (anchored(rhs)) return rhs;
  }
  // Mixed quotes or a leading escape can hide an anchor (e.g. ''/outside or
  // '/outside folder'/file). Recognize it for denial, but retain the raw noise
  // so denyIfRejected cannot grant access using an incorrectly decoded path.
  if (anchored(token)) return token;
  return null;
}

/**
 * True when a path PORTION carries shell noise the scanner cannot resolve: a
 * quote, backtick, brace, backslash, or a `$` that is NOT the leading `$HOME` /
 * `${HOME}`. Glob chars (`*?[]`) are deliberately NOT noise — the caller reduces
 * a glob to its literal directory prefix instead.
 */
function bashPathPortionIsNoise(portion: string): boolean {
  let rest = portion;
  if (rest.startsWith("${HOME}")) rest = rest.slice("${HOME}".length);
  else if (rest.startsWith("$HOME")) rest = rest.slice("$HOME".length);
  return /['"`{}\\$]/.test(rest);
}

/** Expand a leading `~` / `$HOME` / `${HOME}` in a noise-free portion to an absolute path. */
function expandBashPathPortion(portion: string, home: string): string {
  if (portion === "~") return home;
  if (portion.startsWith("~/")) return join(home, portion.slice(2));
  if (portion === "$HOME" || portion === "${HOME}") return home;
  if (portion.startsWith("$HOME/")) return join(home, portion.slice("$HOME/".length));
  if (portion.startsWith("${HOME}/")) return join(home, portion.slice("${HOME}/".length));
  return portion; // already absolute
}

/** Reduce an absolute path that may contain a glob to the literal directory before the first `*`/`?`/`[`. */
function bashLiteralDirPrefix(absPath: string): string {
  const globIdx = absPath.search(/[*?[]/);
  if (globIdx === -1) return absPath;
  const slashIdx = absPath.lastIndexOf("/", globIdx);
  return slashIdx <= 0 ? "/" : absPath.slice(0, slashIdx);
}

/**
 * Advisory scan of a Bash command line for path-looking arguments that the
 * per-agent access table (`ctx.access`) denies — the visibility layer required
 * by SPEC-PATH-ALLOWLIST.md §8 (2026-09-05): kernel denials never reach
 * `agent.log`, so the Denials tab of `ib watch` only sees command-line paths
 * that the HOOK denies. It never allows what the table denies and never denies
 * what the table allows: each candidate is resolved through the SAME
 * `resolvePreparedAccess` the file-tool check uses, with the reason worded by
 * `pathDenialReason`. Runs after the structural checks (traversal, protected
 * writes, cross-agent and main-repo needles), which fire first with their own
 * reasons. Only invoked from the Bash branch of checkPathAccess, so it covers
 * claude Bash, the agy `run_command` translated to Bash, and the codex shell.
 *
 * Operation class (SPEC §6.11 item 8): a redirect target (`>`/`>>`/`1>`/`2>`/
 * `&>`/`>|`, glued or separate), a `sed -i` / `--in-place` argument, a `tee`
 * argument, the last argument of `cp`, every argument of `mv`/`ln`, and every
 * argument of `mkdir`, `touch`, `rm`, `rmdir`, `chmod` are WRITES; every other path-looking token is
 * a READ. The protected-file guard (checkBashSettingsWrite) already ran first.
 */
function scanBashCommandPaths(
  command: string,
  cwd: string,
  ctx: PathCheckContext,
): HookDecision | null {
  const home = userHome();
  // Heredoc bodies are data — never scan them (mirrors the traversal scanner).
  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (tokens === null) return { decision: "deny", reason: BASH_PATH_SYNTAX_DENY_REASON };
  if (tokens.length === 0) return null;

  // Resolve one candidate path against the table for the given op; deny (with the
  // resolver's own reason) only when the resolver denies. cwd is unused for
  // absolute/home-expanded candidates but kept for symmetry with the file check.
  const denyIfRejected = (
    portion: string,
    op: PathOperation,
    rawToken: string,
  ): HookDecision | null => {
    if (bashPathPortionIsNoise(portion)) {
      return { decision: "deny", reason: bashPathNoiseDenyReason(rawToken) };
    }
    const abs = bashLiteralDirPrefix(expandBashPathPortion(portion, home));
    try {
      // Literal needles cannot see a symlink alias into the main checkout or
      // another agent. Apply the same structural boundary as file tools after
      // resolving the candidate, before an authored allow can grant it.
      const canonical = canonicalizeAccessPath(ctx.access, abs);
      const structural = structuralPath(ctx, canonical);
      const boundaryDenial = checkWorktreeBoundary(structural, ctx);
      if (boundaryDenial) return boundaryDenial;
      if (op === "write") {
        const protectedReason = matchProtectedWrite(ctx.protectedWritePaths, structural);
        if (protectedReason) return { decision: "deny", reason: protectedReason };
      }
      if (resolvePreparedAccess(ctx.access, canonical, op) === "deny") {
        return { decision: "deny", reason: pathDenialReason(ctx.access, canonical, op) };
      }
    } catch {
      // This scanner is the only path fence in hook-only mode. An unexpected
      // resolver failure must fail closed; allowing here could turn a malformed
      // spelling into a write the access table would have denied.
      return { decision: "deny", reason: bashPathNoiseDenyReason(rawToken) };
    }
    return null;
  };

  // ── Classify write-target token indices ──
  const forcedWriteIndex = new Set<number>();
  const redirectSyntaxIndex = new Set<number>();
  const redirectTargetIndex = new Set<number>();
  const gluedWriteTargets: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    // A redirect operator: optional fd digits or `&`, then `>`/`>>`, an optional
    // `|` force-clobber, then either a glued target or (empty) the next token.
    const m = tokens[i]!.match(/^(?:&|\d+)?(>>?)\|?(.*)$/s);
    if (!m) continue;
    redirectSyntaxIndex.add(i);
    if (m[2]) gluedWriteTargets.push(m[2]);
    else {
      forcedWriteIndex.add(i + 1);
      redirectTargetIndex.add(i + 1);
    }
  }

  const verb = tokens[0]!;
  const sedInPlace = /(^|[\s;&|])sed\s+(?:-i\S*|--in-place\S*)/.test(command);
  const sedIndex = sedInPlace ? tokens.indexOf("sed") : -1;
  const teeIndex = tokens.indexOf("tee");
  const isCpMv = verb === "cp" || verb === "mv";
  // BSD/GNU cp hard-link modes mutate the source inode's link count. Treat
  // every operand as a write so a protected result cannot be linked into an
  // ordinary writable alias (`cp -l` / `cp --link`). Plain cp remains read
  // source + write destination below.
  const cpHardLink = verb === "cp" && (() => {
    for (const token of tokens.slice(1)) {
      if (token === "--") break;
      if (token === "--link" || (/^-[^-]/.test(token) && token.slice(1).includes("l"))) return true;
    }
    return false;
  })();
  const isWriteVerb = BASH_WRITE_ALL_ARGS.has(verb);
  let cpMvWriteIndex = -1;
  if (isCpMv) {
    // Redirections are shell syntax, not cp/mv arguments. Select the final
    // command argument after excluding both redirect operators and their
    // separate targets, so `cp src /dest > /log` still treats /dest as WRITE.
    for (let i = 1; i < tokens.length; i++) {
      if (redirectSyntaxIndex.has(i) || redirectTargetIndex.has(i)) continue;
      cpMvWriteIndex = i;
    }
  }

  const opForIndex = (i: number): PathOperation => {
    if (forcedWriteIndex.has(i)) return "write";
    if (sedIndex !== -1 && i > sedIndex) return "write";
    if (teeIndex !== -1 && i > teeIndex) return "write";
    if (isWriteVerb && i > 0) return "write";
    // mv mutates both its source and destination. Treating the source as a read
    // would let an agent rename/unlink a protected result directory.
    if (verb === "mv" && i > 0) return "write";
    if (cpHardLink && i > 0) return "write";
    if (i === cpMvWriteIndex) return "write";
    return "read";
  };

  // A glued redirect target (`>/tmp/x`, `2>>log`) is always a WRITE.
  for (const target of gluedWriteTargets) {
    // The shell accepts a quote layer immediately after the operator, as in
    // `>"/tmp/x"`; normalize it just like an ordinary whitespace token.
    const portion = bashPathPortion(stripBashSurroundingQuotes(target));
    if (portion === null) continue;
    const d = denyIfRejected(portion, "write", target);
    if (d) return d;
  }

  for (let i = 0; i < tokens.length; i++) {
    const rawToken = tokens[i]!;
    // Strip one layer of surrounding matching quotes (what the shell peels off).
    const token = stripBashSurroundingQuotes(rawToken);
    const portion = bashPathPortion(token);
    if (portion === null) continue;
    const d = denyIfRejected(portion, opForIndex(i), rawToken);
    if (d) return d;
  }

  return null;
}

/**
 * Check a bash command string for references to restricted directories.
 * Catches commands like `cat /repo/.itsybitsy/agents/agent-other/...`
 * or commands referencing the root repo directly.
 *
 * Only checks paths at word boundaries (preceded by space, quote, =, or start of string)
 * to avoid false positives from substring matches within longer paths.
 */
function checkBashCommandPaths(
  command: string,
  cwd: string,
  ctx: PathCheckContext
): HookDecision | null {
  const { agentDir, agentsDir, worktreePath, rootRepo } = ctx;

  // Block git commands that use directory-changing flags (bypasses path isolation).
  const blockedFlag = checkGitDirectoryFlags(command);
  if (blockedFlag) {
    return { decision: "deny", reason: `The ${blockedFlag} flag is not allowed with git. Run git commands from your working directory instead.` };
  }

  // Block RELATIVE-path traversal that escapes the worktree. The absolute-needle
  // scans below only catch absolute references; a relative `../..` resolves the
  // same way at the shell but slips past them. Resolve every token that carries
  // a `..` path SEGMENT against the call's cwd and apply the same rules as the
  // absolute needles.
  const traversalDenial = checkRelativeTraversalPaths(command, cwd, ctx);
  if (traversalDenial) return traversalDenial;

  // Block bash mutations of the agent's protected files (.claude/settings*.json,
  // the agy boundary files, and every ctx.protectedWritePaths entry — a normal
  // agent's own meta.json, or @system's config/agent-types/sealed/peer) — agents
  // must not grant themselves new permissions, disable their own hook gate,
  // rewrite the files the hook and harness read their configuration from, or
  // change the install's peering identity and trusted peers.
  const settingsDenial = checkBashSettingsWrite(command, cwd, ctx);
  if (settingsDenial) return settingsDenial;

  // Check for references to other agents' directories
  if (agentsDir) {
    const needle = agentsDir + "/";
    let pos = 0;
    while ((pos = command.indexOf(needle, pos)) !== -1) {
      // Only match at path boundaries (start of string, after space/quote/=)
      if (pos === 0 || " '\"=".includes(command[pos - 1]!)) {
        const pathFromHere = command.slice(pos);
        // Allow if the path is under our own agent directory
        if (!pathFromHere.startsWith(agentDir + "/") && !pathFromHere.startsWith(agentDir + " ")) {
          return { decision: "deny", reason: "Access denied: bash command references other agents' directory" };
        }
      }
      pos++;
    }
  }

  // Check for references to root repo (when it's not the worktree)
  if (rootRepo && rootRepo !== worktreePath) {
    const needle = rootRepo;
    let pos = 0;
    while ((pos = command.indexOf(needle, pos)) !== -1) {
      const beforeIsBoundary = pos === 0 || /[\s'"=|;&<>()]/.test(command[pos - 1]!);
      const afterRoot = command[pos + needle.length];
      const afterIsBoundary =
        afterRoot === undefined || afterRoot === "/" || /[\s'"`|;&<>()]/.test(afterRoot);
      if (beforeIsBoundary && afterIsBoundary) {
        const pathFromHere = command.slice(pos);
        const afterWorktree = pathFromHere[worktreePath.length];
        const isOwnWorktree =
          pathFromHere.startsWith(worktreePath) &&
          (afterWorktree === undefined || afterWorktree === "/" || /[\s'"`|;&<>()]/.test(afterWorktree));
        if (!isOwnWorktree) {
          return { decision: "deny", reason: "Access denied: bash command references main repo" };
        }
      }
      pos++;
    }
  }

  // Advisory: resolve every path-looking argument against the access table so a
  // command reaching outside the allowed roots is denied with a readable reason
  // and logged to the Denials tab (kernel denials never reach agent.log). Runs
  // LAST so the structural checks above keep their specific reasons.
  const scanDenial = scanBashCommandPaths(command, cwd, ctx);
  if (scanDenial) return scanDenial;

  return null;
}

/**
 * Check whether a resolved file path is allowed.
 * Shared by both Bash cd and general file-path tools.
 */
function checkFilePath(
  rawPath: string,
  cwd: string,
  toolName: string,
  ctx: PathCheckContext
): HookDecision {
  const { worktreePath } = ctx;

  // 4. Resolve relative to absolute using cwd
  let filePath = rawPath;
  if (!filePath.startsWith("/")) {
    filePath = join(cwd, filePath);
  }

  // 5. Resolve symlink parents even when a file is being created. Structural
  // checks and the access-table resolver must inspect the same canonical path.
  // canonicalizeAccessPath never opens what the agent may not read: inside the
  // kernel sandbox each such open is a denial in the agent's DENIALS view. The
  // structural steps compare `structural`: by identity, not by spelling.
  filePath = canonicalizeAccessPath(ctx.access, resolve(filePath));
  const structural = structuralPath(ctx, filePath);

  // The structural steps (6, 10, 11) run BEFORE the resolver so the hook stays
  // STRICTER than the kernel inside the agent dir and the main repo: the
  // resolver's table lists AGENTDIR / GITDIR / REPOAGENTS as runtime roots (to
  // match what the kernel grants), but the hook must still refuse an agent
  // rewriting its own meta.json, reaching a sibling's dir, or touching the main
  // checkout's .git through a file tool. Steps 7/8/9/12/13 are folded into the
  // single resolvePreparedAccess call at the end.

  // 6. Block: writes to a PROTECTED file — <worktreePath>/.claude/settings*.json
  // (permission self-escalation), the agy boundary files (.agents/hooks.json /
  // the rule file, whose rewrite disables the hook gate on the next resume), or
  // any ctx.protectedWritePaths entry (a normal agent's own meta.json; for
  // @system the agent-types dir, config.json, repos.json, layout.json, sealed —
  // all self-widening — and peer, the iroh key and trusted peers). Reads are
  // allowed here; only mutation tools are blocked.
  if (WRITE_TOOLS.has(toolName)) {
    const kind = worktreeProtectedFileKind(structural, worktreePath);
    if (kind === "settings") return { decision: "deny", reason: SETTINGS_WRITE_DENY_REASON };
    if (kind === "agy") return { decision: "deny", reason: AGY_BOUNDARY_WRITE_DENY_REASON };
    const protectedReason = matchProtectedWrite(ctx.protectedWritePaths, structural);
    if (protectedReason) return { decision: "deny", reason: protectedReason };
  }

  const boundaryDenial = checkWorktreeBoundary(structural, ctx, toolName);
  if (boundaryDenial) return boundaryDenial;

  // Resolver: the worktree, own agent.log's dir, project dir, scratchpad and any
  // configured paths.allow* are runtime/allow entries in the table; everything
  // else is denied (empty lists => deny by default). Write tools resolve as a
  // write op; reads (and cd) as a read op.
  const op: PathOperation = WRITE_TOOLS.has(toolName) ? "write" : "read";
  const decision = resolvePreparedAccess(ctx.access, filePath, op);
  if (decision === "allow") {
    return { decision: "allow", reason: `Tool in allow list, ${op} ${filePath} permitted by paths` };
  }
  return { decision: "deny", reason: pathDenialReason(ctx.access, filePath, op) };
}

/** Structural steps shared by file tools, cd, and canonical Bash candidates. */
function checkWorktreeBoundary(
  filePath: string,
  ctx: PathCheckContext,
  toolName = "Read",
): HookDecision | null {
  const { agentDir, worktreePath, agentsDir, rootRepo } = ctx;

  // 10. Block: other agents' directories, and the agent's OWN dir except its
  // worktree and its agent.log. The worktree (a runtime root) and the own log
  // are allowed via the resolver below; everything else under the agent dir —
  // meta.json, prompt.txt, outbox, etc. — stays denied here, keeping the hook
  // stricter than the kernel's AGENTDIR write root.
  // Guard: an empty agentsDir means there are no sibling agents to isolate
  // against (e.g. the @system context — see hookCheckPath). Without the guard,
  // `"" + "/"` becomes `/`, which startsWith() matches every absolute path.
  if (agentsDir !== "" && filePath.startsWith(agentsDir + "/")) {
    // A worktree:false agent's worktreePath is the shared repo root, which also
    // contains `.itsybitsy/agents`. Do not let that broad root turn every
    // sibling agent directory into "in worktree". Its only readable lifecycle
    // artifact beyond agent.log is the isolated settings authority; writes to
    // that exact file were already refused by protectedWritePaths in step 6.
    const isNoWorktree = worktreePath === resolve(agentsDir, "..", "..");
    const inWorktree = !isNoWorktree &&
      (filePath === worktreePath || filePath.startsWith(worktreePath + "/"));
    const isOwnLog = filePath === join(agentDir, "agent.log");
    const isOwnIsolatedSettings = isNoWorktree &&
      filePath === join(agentDir, ".claude", "settings.local.json");
    if (!inWorktree && !isOwnLog && !isOwnIsolatedSettings) {
      if (toolName === "Bash") {
        return { decision: "deny", reason: "Access denied: cannot cd into other agents' worktrees" };
      }
      return { decision: "deny", reason: "Access denied: cannot access other agents' files" };
    }
  }

  // 11. Block: main repo (outside worktree). The worktree itself and paths under
  // it are excluded (they are allowed by the resolver); the main checkout's .git
  // — a kernel write root — stays denied to file tools here. The agents dir is
  // excluded too — it lives under the main repo but is step 10's domain (which
  // already allowed the worktree + own agent.log and denied the rest), so
  // step 11 must not re-block the own agent.log that step 10 let through.
  if (
    rootRepo &&
    (filePath === rootRepo || filePath.startsWith(rootRepo + "/")) &&
    filePath !== worktreePath &&
    !filePath.startsWith(worktreePath + "/") &&
    !(agentsDir !== "" && filePath.startsWith(agentsDir + "/"))
  ) {
    return { decision: "deny", reason: "Access denied: work in your worktree, not the main repo" };
  }

  return null;
}

// ── ib command manager access check ─────────────────────────────────────────

/**
 * ib subcommands that require a manager or spawner relationship. Read-only
 * and communication commands (send, look, diff, status, merge-check) remain unrestricted.
 * merge-check is read-only (checks mergeability without mutating) — workers
 * need to run it as a preflight before asking their manager to merge.
 *
 * `nuke` is deliberately NOT in this set: it is a user-only command (no agent
 * — worker, manager, coordinator, or @system — may run it), enforced by the
 * blanket deny near the top of checkIbCommandAccess.
 *
 * Targeted `ack` and `ackAgent` share the same ownership check.
 */
const IB_MANAGER_ONLY_COMMANDS = new Set([
  "retire",
  "rehire",
  "merge",
  "resume",
  "pause",
  "reassign",
  "ack",
]);

/**
 * Parse an `ib <subcommand> <agent-id> [flags...]` command string.
 * Returns { subcommand, targetId } when parsed, or null if not an ib command
 * that targets a specific agent.
 *
 * Use the same positional operand as the CLI, including merge's leading
 * flags and shell quoting around machine names containing spaces.
 */
export function parseIbCommand(command: string): { subcommand: string; targetId: string } | null {
  const words = tokenizeIbOperands(command);
  return words ? parseManagerOperand(words) : null;
}

function tokenizeIbOperands(command: string): string[] | null {
  return tokenizeBashPaths(maskHeredocBodies(command), true);
}

/** Read literal ib arguments, leaving expansion and other shell syntax unresolved. */
export function literalIbWords(command: string): (string | undefined)[] {
  return tokenizeIbOperands(command.replace(/\\\r?\n/g, ""))?.map(literalWord) ?? [];
}

/** Match an ib deny against shell words or the CLI's expanded argv. */
export function deniesLiteralIbCommand(words: readonly (string | undefined)[], denyList: readonly string[]): boolean {
  return denyList.some(pattern => {
    if (pattern === "Bash") return true;
    const prefix = /^Bash\(([^:]+):\*\)$/.exec(pattern);
    const command = prefix?.[1] ?? /^Bash\((.+)\)$/.exec(pattern)?.[1];
    if (!command) return false;
    const denied = literalIbWords(command);
    if (denied[0] !== "ib" || (!prefix && denied.length !== words.length)) return false;
    return denied.every((word, index) => word !== undefined && word === words[index]);
  });
}

/** Accept only literal shell words in positions used to authorize an action. */
function literalWord(raw: string): string | undefined {
  if (!/^(?:[\w@./:=+%-]|\\[^\r\n]|'[^']*'|"(?:[^"\\$`]|\\["\\$`])*")+$/.test(raw)) return undefined;
  return splitShellWord(raw).join("");
}

export function checkSystemFileOperand(path: string, cwd: string, ctx: PathCheckContext, tool: "Read" | "Write" = "Read"): HookDecision | null {
  if (tool === "Read") {
    const target = canonicalizeAccessPath(ctx.access, resolve(cwd, path));
    for (const privateFile of ["config.json", "peer/secret.key"]) {
      if (target === canonicalizeAccessPath(ctx.access, join(ctx.worktreePath, privateFile))) {
        return { decision: "deny", reason: "The system coordinator cannot read configuration or identity credentials." };
      }
    }
  }
  const result = checkFilePath(path, cwd, tool, ctx);
  return result.decision === "deny" ? result : null;
}

/** A system Codex attachment is an explicit file read, including relative paths. */
export function checkSystemTelegramFilePath(command: string, ctx: PathCheckContext): HookDecision | null {
  const words = tokenizeIbOperands(command.replace(/\\\r?\n/g, ""));
  if (!words || literalWord(words[1] ?? "") !== "tgsendfile") return null;
  for (const raw of words.slice(2)) {
    const relativeToHome = raw.startsWith("~/") ? literalWord(raw.slice(2)) : undefined;
    const path = relativeToHome === undefined ? literalWord(raw) : join(userHome(), relativeToHome);
    if (path === "--photo" || path === "--document") continue;
    if (!path) return { decision: "deny", reason: "ib tgsendfile requires a literal file path" };
    return checkSystemFileOperand(path, ctx.worktreePath, ctx);
  }
  return null;
}

function parseManagerOperand(words: string[]): { subcommand: string; targetId: string } | null {
  if (basename(literalWord(words[0] ?? "") ?? "") !== "ib") return null;
  const subcommand = literalWord(words[1] ?? "");
  if (!subcommand) return null;
  for (const raw of words.slice(2)) {
    const targetId = literalWord(raw);
    if (!targetId) return null;
    if (subcommand !== "merge" || !targetId.startsWith("-")) return { subcommand, targetId };
  }
  return null;
}

/**
 * Detect the capability-bearing `ib new-agent` verb without trying to parse
 * its prompt as a target agent id. `parseIbCommand` intentionally serves
 * manager commands that take an existing id, so quoted/multi-word new-agent
 * prompts would otherwise evade the leaf guard. Also recognize a later shell
 * segment in an otherwise allowed `ib ...; ib new-agent ...` command.
 */
function containsIbNewAgentInvocation(command: string): boolean {
  return /(?:^|[;&|()\n])\s*ib[\t ]+new-agent(?:[\t \n]|$)/.test(command);
}

/**
 * Detect a user-only `--model` flag on an `ib new-agent` invocation. The model
 * override may only be set by a human at the CLI — an agent's spawned children
 * inherit their model from the agent-type layers / config (§2 item 3). This is
 * quote/heredoc aware so a prompt body containing the literal text "--model" is
 * never mistaken for the flag: only a standalone `--model` (or `--model=...`)
 * token counts. Untokenizable input is left to the newAgent() backstop rather
 * than denied here, to avoid false positives on unusual quoting.
 *
 * The verb match covers BOTH `new-agent` and its `new` alias (index.ts accepts
 * either) — deliberately broader than containsIbNewAgentInvocation so the alias
 * cannot smuggle a `--model` past this gate.
 */
function containsIbNewAgentModelFlag(command: string): boolean {
  if (!/(?:^|[;&|()\n])\s*ib[\t ]+new(?:-agent)?(?:[\t \n]|$)/.test(command)) return false;
  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (!tokens) return false;
  for (const raw of tokens) {
    const tok = stripBashSurroundingQuotes(raw);
    if (tok === "--model" || tok.startsWith("--model=")) return true;
  }
  return false;
}

function containsInternalIbInvocation(command: string): boolean {
  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (!tokens) return true;
  for (let i = 0; i + 1 < tokens.length; i++) {
    const executable = stripBashSurroundingQuotes(tokens[i]!);
    if (basename(executable) !== "ib") continue;
    const verb = stripBashSurroundingQuotes(tokens[i + 1]!);
    if (verb === "hooks" || /^(?:hook-check-path|hook-status|hook-permission-denied|hook-mark-running|write-pid|write-proxy-pid|sandbox-collector|sandbox-log-stream|sandbox-proxy|sandbox-proxy-launch)$/.test(verb)) {
      return true;
    }
    if (verb === "sandbox") {
      const action = stripBashSurroundingQuotes(tokens[i + 2] ?? "");
      if (/^(?:seal|delete-seal|verify-seal|refresh)$/.test(action)) return true;
    }
  }
  return false;
}

/**
 * Outbound Telegram commands. Only the system coordinator receives Telegram
 * messages, so it is the only agent that may reply, react, or send files.
 */
const IB_TELEGRAM_OUTBOUND_COMMANDS = new Set(["tgsend", "tgsendfile", "tgreact"]);

/**
 * `ib bounce` quits `ib watch` and restarts the system coordinator. Only the
 * system coordinator may ask for that.
 */
const IB_BOUNCE_COMMANDS = new Set(["bounce"]);

/**
 * `ib export-logs` copies the ib watch logs of this machine and of every
 * paired peer (SPEC §20.4 "Watch log copies"). It is for the user, and the
 * system coordinator may run it too; every other agent is denied.
 */
const IB_EXPORT_LOGS_COMMANDS = new Set(["export-logs"]);

const IB_PEER_COMMANDS = new Set(["peer"]);

/** Only the pairing list reads the peer store without managing identity or trust. */
export function isReadOnlyPeerCommand(args: readonly (string | undefined)[]): boolean {
  return args.length === 1 && args[0] === "list";
}

export function isReadOnlyPeerShellCommand(command: string): boolean {
  const [executable, verb, ...args] = literalIbWords(command);
  return basename(executable ?? "") === "ib" && verb === "peer" && isReadOnlyPeerCommand(args);
}
/**
 * `ib move` moves an agent between this machine and a paired one (SPEC
 * §20.4 "Moving agents"); `--check` only checks, and `--commits` carries its
 * commits. Human-only: no agent, not even @system, may run it. The CLI also
 * refuses any caller in tmux.
 */
const IB_MOVE_COMMANDS = new Set(["move"]);
const IB_NUKE_COMMANDS = new Set(["nuke"]);
const IB_CONFIG_COMMANDS = new Set(["config"]);

/**
 * `ib notes` shows and changes a registered repo's notes (SPEC §9.3). Every
 * agent may read them; only coordinators may change them (`set`, `clear`):
 * @system and per-repo coordinators. These are the words that may follow
 * `ib notes` for any agent: the read verb and the help flags. See
 * containsIbNotesWrite for why this is an allowlist.
 */
const IB_NOTES_READ_WORDS = new Set(["show", "-h", "--help"]);

/**
 * Is `callingAgentId` a per-repo coordinator, by its own meta.json in
 * `agentsDir`? No agent can write its own meta.json (META_WRITE_DENY_REASON).
 * A missing or unreadable file means no.
 */
async function callerMetaIsRepoCoordinator(agentsDir: string, callingAgentId: string): Promise<boolean> {
  try {
    const callerMetaFile = Bun.file(join(agentsDir, callingAgentId, "meta.json"));
    if (!(await callerMetaFile.exists())) return false;
    const callerMeta = await callerMetaFile.json();
    return callerMeta?.agentType === REPO_COORDINATOR_TYPE;
  } catch {
    return false;
  }
}

/** Unquoted characters that end a shell word: control and redirection operators. */
const SHELL_OPERATOR_CHARS = new Set([";", "&", "|", "(", ")", "<", ">", "`"]);

/**
 * Split one tokenizeBashPaths token into the shell words it holds, each
 * dequoted. tokenizeBashPaths splits only on whitespace, so `list;ib` is one
 * token, though the shell starts a new command `ib` after the `;`. This breaks
 * the token at every unquoted, unescaped operator character in
 * SHELL_OPERATOR_CHARS, then removes quotes and backslash escapes the way the
 * shell does for a literal word: `pe''er`, `"peer"` and `p\eer` all read as
 * `peer`. Quoted text stays one word. Expansions (`$X`, `$(…)`, `$'…'`) are
 * not resolved; see containsIbSubcommandInvocation for what that leaves.
 */
function splitShellWord(token: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < token.length; i++) {
    const c = token[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < token.length && '$`"\\'.includes(token[i + 1]!)) word += token[++i];
      else word += c;
    } else if (c === "\\") {
      if (i + 1 < token.length) word += token[++i];
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (SHELL_OPERATOR_CHARS.has(c)) {
      if (word) words.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word) words.push(word);
  return words;
}

/**
 * Detect an `ib <subcommand>` invocation for any subcommand in `subcommands`,
 * including one glued to an operator (`ib list;ib peer id`, `ib list|ib peer`,
 * `(ib peer id)`, `ib peer>out`) or spelled with quotes or escapes inside the
 * word (`ib pe''er`). An untokenizable command never gets here —
 * containsInternalIbInvocation has already denied it.
 *
 * Quoted text and heredoc bodies are treated as data, so a message that only
 * mentions `ib tgsend` is not a match. That is safe only for single quotes and
 * quoted-delimiter heredocs (`<<'EOF'`). In double quotes and in an
 * unquoted-delimiter heredoc the shell still runs command substitution, so
 * `ib tgsend "id: $(ib peer id)"` runs `ib peer id`, and this scan does not
 * see it.
 *
 * This scan does not stand alone. It also misses a redirect between `ib` and
 * the subcommand (`ib 2>/dev/null peer id`), ANSI-C quoting (`ib $'peer' id`),
 * and any other expansion that produces the subcommand. Agents other than
 * @system are stopped by the chained-command check in checkIbCommandAccess.
 * Coordinators, @system included, are stopped by the intercept-task hook's
 * shell-metacharacter gate (findShellMetachar, SPEC §12.2.4), which rejects
 * every one of these forms. Relaxing that gate reopens them.
 */
function containsIbSubcommandInvocation(command: string, subcommands: ReadonlySet<string>): boolean {
  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (!tokens) return false;
  const words = tokens.flatMap(splitShellWord);
  for (let i = 0; i + 1 < words.length; i++) {
    if (basename(words[i]!) !== "ib") continue;
    if (subcommands.has(words[i + 1]!)) return true;
  }
  return false;
}

/**
 * Detect an `ib notes` invocation that may change a repo's notes. It finds
 * `ib notes` in the same shell words containsIbSubcommandInvocation reads, then
 * allows only a next token that is, as a whole, the literal word `show`, `-h`
 * or `--help`. Every other next token counts as a write: `set`, `clear`, and
 * anything whose word the shell could turn into another verb.
 *
 * It is an allowlist because the verb is the second word. checkIbCommandAccess
 * requires only the first word after `ib` to be literal, and findShellMetachar
 * allows parameter expansion and heredocs. `ib notes ${X:-set} app text` and
 * `ib notes $UNSET set app text` both run `ib notes set`. So do
 * `ib notes <<show set app text` and `ib notes << show set app text`: `show`
 * is the heredoc's delimiter, not the verb. Requiring the whole token to be
 * literal is what stops the heredoc forms, since splitShellWord reads
 * `<<show` as the word `show` and a bare `<<` as no word at all. A bare
 * `ib notes` prints usage and changes nothing.
 */
function containsIbNotesWrite(command: string): boolean {
  const tokens = tokenizeBashPaths(maskHeredocBodies(command));
  if (!tokens) return false;
  // Each word keeps the literal its whole token spells (undefined for an
  // operator, expansion or heredoc opener). A token with no word still takes
  // a place, so it cannot drop out from between `notes` and the verb.
  const words = tokens.flatMap((raw) => {
    const literal = literalWord(raw);
    const split = splitShellWord(raw);
    return split.length ? split.map((word) => ({ word, literal })) : [{ word: "", literal }];
  });
  for (let i = 0; i + 1 < words.length; i++) {
    if (basename(words[i]!.word) !== "ib" || words[i + 1]!.word !== "notes") continue;
    const verb = words[i + 2];
    if (verb && !IB_NOTES_READ_WORDS.has(verb.literal ?? "")) return true;
  }
  return false;
}

/**
 * True when this process is inside the kernel sandbox AND that sandbox hides
 * `<repo>/.itsybitsy/archive` from it. A worktree agent's profile does not
 * grant the archive; a worktree:false agent (whose worktree IS the repo root)
 * can read it. An archive that is merely absent, or unreadable for an
 * unsandboxed process, is not "hidden".
 */
async function archiveHiddenBySandbox(repoRoot: string): Promise<boolean> {
  if (!isSandboxedProcess()) return false;
  try {
    await readdir(runtimeNames.archiveDir(repoRoot));
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM" || code === "EACCES";
  }
}

/**
 * Check whether a Bash `ib <cmd> <target>` call is permitted for the calling
 * agent. Relationship-gated commands (retire, merge, ack, etc.) check
 * the target's manager or spawner in meta.json.
 *
 * Returns a deny decision if the check fails, or null to continue normally.
 */
export async function checkIbCommandAccess(
  command: string,
  callingAgentId: string,
  agentsDir: string,
  cwd = resolve(agentsDir, "..", ".."),
  hookCallerMeta?: Record<string, unknown>,
): Promise<HookDecision | null> {
  // Shell line continuations are removed before execution. Normalize them
  // before authorization so a continued `ib sandbox seal ...` cannot evade
  // the internal-command guard.
  const normalizedCommand = command.replace(/\\\r?\n/g, "");

  // Seal is an internal tmux-server operation.  It must never be reachable
  // from an agent's Bash(ib:*) allowance: the command writes the protected
  // seal record directly and therefore bypasses the normal path hook.  The
  // trusted tmux fallback does not pass through this hook.
  if (/(?:^|[;&|]\s*)ib\s+sandbox\s+(?:seal|delete-seal|verify-seal)(?:\s|$)/.test(normalizedCommand)) {
    return {
      decision: "deny",
      reason: "Access denied: ib sandbox seal is an internal operation",
    };
  }
  if (/(?:^|[;&|]\s*)ib\s+sandbox\s+refresh(?:\s|$)/.test(normalizedCommand)) {
    return { decision: "deny", reason: "Access denied: ib sandbox refresh is manager-only" };
  }

  // `nuke` is a user-only command. No agent — worker, manager, coordinator, or
  // @system — may run it: it is a destructive, irreversible teardown reserved
  // for a human at the CLI/TUI. This blanket deny sits ahead of the @system
  // early-return below so even the system coordinator is blocked. It matches
  // `ib nuke <id>`, `ib nuke --force`, and the bare `ib nuke` (nuke-all) form.
  // Agents tear down agents through `ib retire` instead.
  if (containsIbSubcommandInvocation(normalizedCommand, IB_NUKE_COMMANDS)) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib nuke' is a user-only command — ask the user to nuke, or use 'ib retire' to tear down an agent",
    };
  }

  // `--model` on `ib new-agent` is a user-only override. An agent spawning a
  // child must inherit the model from the agent-type layers / config (§2 item
  // 3), never pin it with --model. Applies to every agent (the leaf-spawn
  // restriction is enforced separately in checkPathAccess).
  if (containsIbNewAgentModelFlag(normalizedCommand)) {
    return {
      decision: "deny",
      reason: "Access denied: '--model' on 'ib new-agent' is user-only — the spawned agent's model comes from its agent type; ask the user if a different model is needed",
    };
  }

  // Hook entry points accept an agent id because Claude invokes them outside
  // the Bash tool. They are never valid agent-authored ib commands: allowing A
  // to run one as B would let attacker-controlled argv select B's state or
  // policy handler before that handler can authenticate its process context.
  // A command the path tokenizer cannot split is denied by that check too;
  // give the parsing reason, which says when a heredoc body is literal text,
  // since this runs on every Bash command, not only ib ones.
  if (!tokenizeBashPaths(maskHeredocBodies(normalizedCommand))) {
    return { decision: "deny", reason: BASH_PATH_SYNTAX_DENY_REASON };
  }
  if (containsInternalIbInvocation(normalizedCommand)) {
    return { decision: "deny", reason: "Access denied: ib lifecycle dispatch is an internal operation" };
  }

  // Require the complete literal command for the coordinator's exception.
  // The invocation scan also catches peer commands in larger shell segments.
  const system = callingAgentId === SYSTEM_AGENT_ID;
  if (containsIbSubcommandInvocation(normalizedCommand, IB_PEER_COMMANDS) &&
      !(system && isReadOnlyPeerShellCommand(normalizedCommand))) {
    return {
      decision: "deny",
      reason: system
        ? "Access denied: only the user can run this form of 'ib peer'. The system coordinator may run exactly 'ib peer list'"
        : "Access denied: 'ib peer' is a user-only command for this agent. Ask the system coordinator to list peers or the user to manage peering",
    };
  }
  if (containsIbSubcommandInvocation(normalizedCommand, IB_MOVE_COMMANDS)) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib move' is a user-only command — it moves an agent between paired machines. Ask the user to run it",
    };
  }

  // @system has system-wide relationship authority, but cannot invoke the
  // internal lifecycle entry points above through its Bash tool. Legitimate
  // launch helpers call those commands directly and never enter PreToolUse.
  if (system && containsIbSubcommandInvocation(normalizedCommand, IB_CONFIG_COMMANDS)) {
    return { decision: "deny", reason: "Access denied: ib config is for the user. Ask the user to inspect or change configuration" };
  }

  // Outbound Telegram belongs to @system alone: it is the only agent that
  // receives Telegram messages, so it is the only one that replies. Every
  // other agent — worker, manager, per-repo coordinator — is denied here.
  if (!system && containsIbSubcommandInvocation(normalizedCommand, IB_TELEGRAM_OUTBOUND_COMMANDS)) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib tgsend', 'ib tgsendfile' and 'ib tgreact' are for the system coordinator only — it is the only agent that receives Telegram messages. Report to your manager (or to the user, if you have no manager) instead",
    };
  }
  if (!system && containsIbSubcommandInvocation(normalizedCommand, IB_BOUNCE_COMMANDS)) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib bounce' is for the system coordinator only — it quits ib watch and restarts the system coordinator. Report to your manager (or to the user, if you have no manager) instead",
    };
  }
  if (!system && containsIbSubcommandInvocation(normalizedCommand, IB_EXPORT_LOGS_COMMANDS)) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib export-logs' is for the user (and the system coordinator) only — it copies the ib watch logs of this machine and its paired peers. Ask the user to run it",
    };
  }
  // Reading notes is open to every agent; changing them is for coordinators.
  if (!system && containsIbNotesWrite(normalizedCommand) &&
      !(await callerMetaIsRepoCoordinator(agentsDir, callingAgentId))) {
    return {
      decision: "deny",
      reason: "Access denied: 'ib notes set' and 'ib notes clear' are for coordinators only (the system coordinator and per-repo coordinators). Any agent may run 'ib notes show <repo>' with a literal verb. Report to your manager (or to the user, if you have no manager) instead",
    };
  }

  // Bash(ib:*) must represent one shell command.  Otherwise a permitted
  // `ib send ...` can append a second lifecycle/internal command after `;`,
  // `&&`, a pipe, or a newline.  The scanner is quote/heredoc aware, so
  // punctuation in a quoted message remains usable.
  if (!system && /(?:^|[;&|\n]\s*)ib\s+/.test(normalizedCommand)) {
    const shellHit = findShellMetachar(command);
    if (shellHit) {
      return {
        decision: "deny",
        reason: `Access denied: chained shell command (${shellHit})`,
      };
    }
  }

  const words = tokenizeBashPaths(maskHeredocBodies(normalizedCommand));
  if (!words) return { decision: "deny", reason: "Access denied: cannot parse the ib command" };
  if (basename(literalWord(words[0] ?? "") ?? "") !== "ib" || words.length === 1) return null;
  const verb = literalWord(words[1]!);
  const invalid = { decision: "deny", reason: "Access denied: ib requires a literal command and agent target" } as const;
  if (!verb) return invalid;
  if (!IB_MANAGER_ONLY_COMMANDS.has(verb)) return null;
  // Authorize from the original literal operands. The normalized command
  // identifies a wrapped verb, but a continuation in a trailing flag cannot
  // change a verb or target that was already complete.
  const rawWords = tokenizeIbOperands(command);
  if (!rawWords || basename(literalWord(rawWords[0] ?? "") ?? "") !== "ib" ||
      literalWord(rawWords[1] ?? "") !== verb) return invalid;
  const args = rawWords.slice(2).map(literalWord);
  if (args.every((arg) => arg !== undefined) && args.some((arg) => arg === "--help" || arg === "-h")) return null;
  if (verb === "ack" && !args.length) return null;
  const parsed = parseManagerOperand(rawWords);
  if (!parsed) return invalid;
  return checkManagerCommandAccess(parsed.subcommand, parsed.targetId, callingAgentId, agentsDir, { cwd, hookCallerMeta });
}

/** Options for {@link checkManagerCommandAccess}. */
export interface ManagerCommandAccessOptions {
  cwd?: string;
  /** Bound hook caller; an explicit address can still resolve in another repo. */
  hookCallerMeta?: Record<string, unknown>;
  /**
   * The caller's meta.json, already read and verified by whoever calls this.
   * When given, the caller's own file is NOT read again: the watchdog broker
   * checks the meta against its seal first, and a second read would let the
   * agent swap the file in between.
   */
  callerMeta?: Record<string, unknown>;
  /** Only the watchdog can supply this exact, verified active target record. */
  targetAgent?: Agent;
  /**
   * `rehire` only: decide from the archive of the caller's OWN repo and nothing
   * else. An active `agents/<id>/meta.json` and other repos are not consulted.
   * The watchdog broker sets it: a spawner can write an active record at any
   * time, but no worktree agent can write the archive afterwards. (The archived
   * meta.json is still a copy of the file the retired agent itself could write
   * until its teardown, so its `manager` / `spawned_by` are that agent's word.)
   */
  ownArchiveOnly?: boolean;
}

/**
 * The manager-relationship rule behind {@link checkIbCommandAccess}: may
 * `callingAgentId` run the manager-only command `subcommand` on `targetId`?
 * Only the target's manager or spawner may, plus the repo's coordinator for
 * retire / rehire / reassign (SPEC §12.2). The system coordinator's
 * targeted ack authority is limited to registered repos (SPEC §8.5.2).
 *
 * Returns a deny decision, or null when the command is allowed. Unlike
 * `checkIbCommandAccess`, null here never means "not my concern": a command
 * that is not manager-only, or an unresolved target, is
 * DENIED. The watchdog lifecycle broker calls this directly, with structured
 * arguments, so nothing is lost or reinterpreted in a synthesized command line.
 */
export async function checkManagerCommandAccess(
  subcommand: string,
  targetId: string,
  callingAgentId: string,
  agentsDir: string,
  opts: ManagerCommandAccessOptions = {},
): Promise<HookDecision | null> {
  const legacyCoordinator = opts.targetAgent?.id === targetId && opts.targetAgent.meta.worktree === false &&
    opts.targetAgent.meta.agentType === REPO_COORDINATOR_TYPE && isValidPeerSenderIdSegment(targetId);
  if (!IB_MANAGER_ONLY_COMMANDS.has(subcommand) ||
      ((opts.callerMeta || opts.ownArchiveOnly) && !isValidAgentId(targetId) && !legacyCoordinator)) {
    return {
      decision: "deny",
      reason: `Access denied: 'ib ${subcommand}' on '${targetId}' is not a manager command on an agent id`,
    };
  }

  const requestedSubcommand = subcommand;
  let targetRepo: string;
  const callerRepoRoot = resolve(agentsDir, "..", "..");

  /** Is the CALLER a per-repo coordinator? From the verified meta when given. */
  async function callerIsCoordinator(): Promise<boolean> {
    if (opts.callerMeta) return opts.callerMeta.agentType === REPO_COORDINATOR_TYPE;
    return callerMetaIsRepoCoordinator(agentsDir, callingAgentId);
  }

  /** Check if the target's metadata names the caller as manager or spawner. */
  async function hasAccess(meta: Record<string, unknown>): Promise<boolean> {
    if (requestedSubcommand === "ack") {
      const system = callingAgentId === SYSTEM_AGENT_ID;
      const caller = {
        id: callingAgentId,
        repoPath: system ? null : callerRepoRoot,
        repoCoordinator: opts.hookCallerMeta ? opts.hookCallerMeta.agentType === REPO_COORDINATOR_TYPE : !system && await callerIsCoordinator(),
        sharedCheckout: opts.hookCallerMeta?.worktree === false,
      };
      return (ackOwner(meta, targetRepo, caller) ?? await coordinatorAckOwner(targetRepo, caller)) !== null;
    }
    // Allow if caller is the manager
    if (sameRepoPath(targetRepo, callerRepoRoot, callingAgentId) && meta.manager === callingAgentId) {
      return true;
    }
    // Allow if caller is the spawner.
    const sb = meta.spawned_by as { agent_id?: string; repo_path?: string | null } | undefined;
    if (!sb || typeof sb.agent_id !== "string") return false;

    // Real agent ID: existing path — match by ID and repo_path.
    if (!sb.agent_id.startsWith("@")) {
      if (
        sb.agent_id === callingAgentId &&
        typeof sb.repo_path === "string" &&
        sameRepoPath(sb.repo_path, callerRepoRoot, callingAgentId)
      ) {
        return true;
      }
      return false;
    }

    // @<coordinator id> sentinel: caller must be the per-repo coordinator of
    // that repo. We require all of:
    //   1. repo_path is a string and resolves to the caller's own repo root
    //   2. caller's meta.agentType === REPO_COORDINATOR_TYPE
    //   3. caller's agent ID matches the sentinel (per-repo coordinators
    //      take their ID from the repo folder name — see getCoordinatorAgentId)
    if (sb.agent_id !== SYSTEM_AGENT_ID) {
      const coordinatorId = sb.agent_id.slice(1);
      if (typeof sb.repo_path !== "string") return false;
      if (!sameRepoPath(sb.repo_path, callerRepoRoot, callingAgentId)) return false;
      if (callingAgentId !== coordinatorId) return false;
      return callerIsCoordinator();
    }
    return false;
  }

  async function hasCoordinatorBypass(meta: Record<string, unknown>): Promise<boolean> {
    if (
      !["retire", "rehire", "reassign"].includes(requestedSubcommand) ||
      meta.agentType === REPO_COORDINATOR_TYPE
    ) return false;
    return callerIsCoordinator();
  }

  const denied = (reason: string): HookDecision => ({ decision: "deny", reason: `Access denied: ${reason}` });
  let meta: Record<string, unknown> | undefined;
  if (opts.targetAgent) {
    const agent = opts.targetAgent;
    if (!opts.callerMeta || agent.id !== targetId || agent.archived || !sameRepoPath(agent.repoPath, callerRepoRoot)) {
      return denied(`agent '${targetId}' is not a verified active target in the caller's repository`);
    }
    targetRepo = agent.repoPath;
    meta = agent.meta as unknown as Record<string, unknown>;
  } else if (opts.ownArchiveOnly) {
    if (subcommand !== "rehire") return denied(`'ib ${subcommand}' has no archived target`);
    targetRepo = callerRepoRoot;
  } else {
    const { listRepos } = await import("../registry");
    const { resolveAgentTarget } = await import("../resolve-target");
    // Broker requests already bind the canonical id to the requester's repo.
    const repos = opts.callerMeta ? [{ path: callerRepoRoot, name: basename(callerRepoRoot) }] : await listRepos();
    const { agent, error, incompleteVisibility } = await resolveAgentTarget(targetId, repos, opts.cwd ?? callerRepoRoot,
      subcommand === "rehire" ? "rehire" : "agent");
    // A sandbox-hidden archive can change resolution. Rehire's watchdog
    // resolves the original address and checks ownership against the archive.
    if (subcommand === "rehire" && incompleteVisibility?.unreadableDirs.some((dir) => {
      const repoRoot = dirname(dirname(dir));
      return dir === runtimeNames.archiveDir(repoRoot) && sameRepoPath(repoRoot, callerRepoRoot, callingAgentId);
    }) && await archiveHiddenBySandbox(callerRepoRoot)) return null;
    if (!agent) return denied(error ?? `Agent not found: ${targetId}`);
    if (opts.callerMeta && agent.id !== targetId) return denied(`Agent not found: ${targetId}`);
    targetRepo = agent.repoPath;
    targetId = agent.id;
    if (callingAgentId === SYSTEM_AGENT_ID && subcommand !== "ack") return null;
    if (!agent.archived) meta = agent.meta as unknown as Record<string, unknown>;
  }
  if (!meta) {
    const { findRetiredAgentArchives } = await import("../agent-lifecycle");
    const archives = await findRetiredAgentArchives(targetRepo, targetId);
    const archived = archives.find((entry) => entry.manifest !== null) ?? archives[0];
    if (!archived) return denied(`retired agent '${targetId}' not found in this repository`);
    meta = archived.meta as unknown as Record<string, unknown>;
  }
  if (sameRepoPath(targetRepo, callerRepoRoot, callingAgentId) && await hasCoordinatorBypass(meta)) return null;
  if (await hasAccess(meta)) return null;
  const actors = subcommand === "ack" ? "manager, spawner, or responsible coordinator" : "manager or spawner";
  return denied(`only the ${actors} of '${targetId}' can run 'ib ${subcommand}'`);
}

// ── CLI entry point ──────────────────────────────────────────────────────────

/**
 * CLI entry for hook-check-path subcommand.
 * Reads stdin JSON, resolves context, calls checkPathAccess(), outputs JSON.
 */
export async function hookCheckPath(agentId: string, rawStdin?: string): Promise<void> {
  try {
    await hookCheckPathImpl(agentId, rawStdin);
  } catch (err) {
    // Last-ditch explicit deny: Claude treats a hook crash as an unreliable
    // boundary. Keep this outside the implementation so unexpected failures
    // during stdin reads, context resolution, state writes, or logging cannot
    // escape without a deny decision.
    const detail = err instanceof Error ? err.message : String(err);
    try {
      process.stderr.write(`hook-check-path: unexpected processing failure: ${detail}\n`);
    } catch { /* best effort */ }
    try {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Unexpected hook processing failure: ${detail}`,
        },
      }));
    } catch { /* no remaining output channel */ }
  }
}

async function hookCheckPathImpl(agentId: string, rawStdin?: string): Promise<void> {
  // Read JSON from stdin (use pre-read value if provided)
  const raw = rawStdin ?? await new Response(Bun.stdin.stream()).text();
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // Malformed stdin → DENY (fail closed). Historically this allowed; the
    // invariant (SPEC §8) requires no fail-open answer here.
    process.stderr.write(`hook-check-path: failed to parse stdin JSON: ${raw.slice(0, 200)}\n`);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Failed to parse stdin" } }));
    return;
  }

  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    process.stderr.write(`hook-check-path: stdin is not a JSON object\n`);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Invalid stdin schema" } }));
    return;
  }

  const data = json as Record<string, unknown>;

  // Validate tool_name is a string
  if (data.tool_name !== undefined && typeof data.tool_name !== "string") {
    process.stderr.write(`hook-check-path: tool_name is not a string\n`);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Invalid stdin schema" } }));
    return;
  }

  // Validate tool_input is a non-null object
  if (
    data.tool_input !== undefined &&
    (typeof data.tool_input !== "object" || data.tool_input === null || Array.isArray(data.tool_input))
  ) {
    process.stderr.write(`hook-check-path: tool_input is not an object\n`);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Invalid stdin schema" } }));
    return;
  }

  if (data.cwd !== undefined && typeof data.cwd !== "string") {
    process.stderr.write(`hook-check-path: cwd is not a string\n`);
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Invalid stdin schema" } }));
    return;
  }

  const toolName: string = (data.tool_name as string) ?? "";
  const toolInput: Record<string, unknown> = (data.tool_input as Record<string, unknown>) ?? {};
  const cwd: string = (data.cwd as string) ?? process.cwd();

  let agentsDir: string;
  let agentDir: string;
  let worktreePath: string;
  let rootRepo = "";
  let isNoWorktree = false;
  let hookCallerMeta: Record<string, unknown> | undefined;
  let canSpawnChildren: boolean | undefined;
  // Coordinators get their own wait hint (wait-hint.ts). Same test as
  // intercept-task's coordinator check: @system, or agentType REPO_COORDINATOR_TYPE.
  let isCoordinator = agentId === SYSTEM_AGENT_ID;
  // The prepared access table for this invocation. Both branches assign it or
  // return early on a build failure — there is no permissive default.
  let access!: PreparedAccessTable;
  // Files/dirs whose writes are denied structurally (reads untouched).
  let protectedWritePaths: ProtectedWritePath[] = [];
  // MCP tools that skip the path checks. Empty (nothing skips) unless resolved
  // below from a store the agent cannot write.
  let toolsIgnoringPaths: string[] = [];

  if (agentId === SYSTEM_AGENT_ID) {
    // System coordinator: it owns its own directory entirely. There is no
    // outer agents-dir to isolate against and no main-repo to block.
    //   - agentsDir = ""     → cross-agent blocks never fire.
    //   - rootRepo = worktree → main-repo block never fires.
    // Its path lists and toolsIgnoringPaths come from _all.md ∪
    // system-coordinator.md (buildSystemHookPolicy, which loads each layer once),
    // resolved live; a missing list there is strict (deny), never permissive.
    const resolved = resolveAgentFromCwd(cwd);
    // Prefer the resolved home (handles symlinked HOME) when available.
    const home = resolved?.agentDir ?? join(userHome(), ".itsybitsy");
    agentsDir = "";
    agentDir = home;
    worktreePath = home;
    rootRepo = home;
    // @system's worktree root is its whole ~/.itsybitsy home, so the resolver
    // would grant writes to the agent-types dir, the harness config files and
    // the peer dir; deny those writes structurally so @system cannot widen
    // itself or change which installs are trusted.
    protectedWritePaths = systemProtectedWritePaths(home);
    try {
      const policy = await buildSystemHookPolicy(userHome());
      access = policy.access;
      // A layer that fails to load contributes nothing, so failure only narrows it.
      toolsIgnoringPaths = policy.toolsIgnoringPaths;
    } catch {
      // Even a layer-load failure must not fail open.
      await emitPathDecision(agentDir, toolName, toolInput, {
        decision: "deny",
        reason: META_UNREADABLE_DENY_REASON,
      }, isCoordinator);
      return;
    }
  } else {
    // Authenticate the explicit id against an operator-registered record and
    // either its canonical worktree cwd or its live shared-repo Claude process.
    // Cwd-shaped metadata alone never supplies hook authority.
    let boundContext;
    try {
      boundContext = await resolveBoundHookAgent(agentId, cwd);
    } catch (error) {
      // Name the resolver's cause: a missing record, a cwd outside the
      // worktree, and an unreadable registered repo all land here, and the bare
      // reason alone sends the operator looking at a meta.json that is fine.
      const fallbackAgentDir = runtimeNames.agentDir(cwd, agentId);
      const cause = error instanceof Error ? error.message : String(error);
      await emitPathDecision(fallbackAgentDir, toolName, toolInput, {
        decision: "deny",
        reason: `${META_UNREADABLE_DENY_REASON} (${cause})`,
      }, isCoordinator);
      return;
    }
    agentsDir = boundContext.agentsDir;
    hookCallerMeta = boundContext.meta;
    agentDir = boundContext.agentDir;
    worktreePath = boundContext.worktreePath;
    isNoWorktree = boundContext.meta.worktree === false;

    // Read meta.json — REQUIRED. The hook resolves its path lists from it, so a
    // missing or unparseable meta.json DENIES (fail closed) rather than building
    // a permissive table (the invariant, SPEC-PATH-ALLOWLIST.md §8).
    const meta: Record<string, unknown> | null = boundContext.meta;
    if (!meta) {
      await emitPathDecision(agentDir, toolName, toolInput, {
        decision: "deny",
        reason: META_UNREADABLE_DENY_REASON,
      }, isCoordinator);
      return;
    }
    canSpawnChildren = await metaCanSpawnChildren(meta);
    isCoordinator = meta.agentType === REPO_COORDINATOR_TYPE;
    // Frozen at spawn alongside the allow list; the agent cannot write its own
    // meta.json (META_WRITE_DENY_REASON). Invalid entries are dropped.
    toolsIgnoringPaths = metaToolsIgnoringPaths(meta);

    // For non-worktree agents (e.g., coordinators), worktreePath is the repo root
    if (isNoWorktree) {
      // Derive repo root: agents dir is <repo>/.itsybitsy/agents
      const repoRoot = resolve(agentsDir, "..", "..");
      worktreePath = repoRoot;
    }

    // Detect root repo via git worktree list --porcelain
    try {
      const proc = Bun.spawn(
        ["git", "worktree", "list", "--porcelain"],
        { cwd: worktreePath, stdout: "pipe", stderr: "pipe" }
      );
      const output = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      if (exitCode === 0) {
        const match = output.match(/^worktree (.+)$/m);
        if (match) {
          rootRepo = resolve(match[1]!);
        }
      }
    } catch { /* ignore */ }

    // PreToolUse fires before every tool call — flip state to 'running' so
    // tmux send-keys messages from other agents (e.g. notify_manager) and
    // background-tool completions don't leave the agent stuck at 'waiting'.
    // Skipped for @system because there is no meta.json to write to.
    await writeAgentState(agentDir, "running");

    // Build the access table from meta.paths ∪ the spawn-keyed runtime roots. A
    // build failure (e.g. an invalid frozen paths block) denies, never fails open.
    try {
      access = await buildAgentAccessTable({
        meta,
        agentDir,
        worktreePath,
        agentsDir,
        rootRepo,
        home: userHome(),
      });
      protectedWritePaths = agentProtectedWritePaths(agentDir, isNoWorktree, access);
    } catch (error) {
      await emitPathDecision(agentDir, toolName, toolInput, {
        decision: "deny",
        reason: accessTableDenyReason(agentId, error),
      }, isCoordinator);
      return;
    }
  }

  // Read the exact settings file that owns this agent's permissions. Worktree
  // agents use their project-local file. Coordinators and regular
  // --no-worktree agents use an isolated agent-local file passed to Claude via
  // --settings, so consulting the repo's shared settings here would apply the
  // wrong agent type (and could miss the hook's deny list entirely).
  let allowList: string[] = [];
  let denyList: string[] = [];
  try {
    const agentLocalSettingsPath = join(agentDir, ".claude", "settings.local.json");
    const settingsPath = agentId !== SYSTEM_AGENT_ID && isNoWorktree
      ? agentLocalSettingsPath
      : join(worktreePath, ".claude", "settings.local.json");
    const settingsFile = Bun.file(settingsPath);
    if (await settingsFile.exists()) {
      const settings = await settingsFile.json();
      if (Array.isArray(settings?.permissions?.allow)) {
        allowList = settings.permissions.allow;
      }
      if (Array.isArray(settings?.permissions?.deny)) {
        denyList = settings.permissions.deny;
      }
    }
  } catch { /* ignore */ }

  // Check ib manager-only command access before path checks
  const ctx: PathCheckContext = {
    agentId,
    agentDir,
    worktreePath,
    agentsDir,
    rootRepo,
    allowList,
    denyList,
    canSpawnChildren,
    toolsIgnoringPaths,
    access,
    protectedWritePaths,
  };
  let decision: HookDecision;
  if (toolName === "Bash") {
    const command = String(toolInput.command ?? "");
    // Mirror intercept-task's coordinator rule here so only the path hook
    // logs it, and a missing allow never makes a compound command approvable.
    const shellDenial = isCoordinator ? coordinatorShellDenial(command) : null;
    if (shellDenial) {
      // Keep the more specific diagnostic for redirects to protected files.
      decision = checkBashSettingsWrite(command, cwd, ctx) ?? { decision: "deny", reason: shellDenial };
    } else {
      decision = await checkIbCommandAccess(command, agentId, agentsDir, cwd, hookCallerMeta)
        ?? checkPathAccess({ toolName, toolInput, cwd }, ctx);
    }
  } else {
    decision = checkPathAccess({ toolName, toolInput, cwd }, ctx);
  }

  await emitPathDecision(agentDir, toolName, toolInput, decision, isCoordinator);
}

/**
 * Emit a PreToolUse hook decision: log denials to agent.log and print the JSON
 * contract. The log keeps the exact `[PreToolUse] Permission denied: <tool>
 * <suffix>` prefix that parseDenials (src/agents.ts) matches, and appends
 * ` — <reason>` so the Denials tab of `ib watch` shows the operation, the
 * resolved path, and the rule that denied it. A denied wait attempt (Monitor,
 * sleep, a polling loop) also tells the agent how to wait (the coordinator
 * variant when `coordinator`); that hint goes only to the agent, so the
 * Denials tab keeps the short reason.
 */
async function emitPathDecision(
  agentDir: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  decision: HookDecision,
  coordinator: boolean,
): Promise<void> {
  let reason = decision.reason;
  if (decision.decision === "deny") {
    await logAgent(agentDir, formatDenialLog(toolName, toolInput, decision.reason));
    reason = withWaitHint(decision.reason, toolName, toolInput, coordinator);
  }
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision.decision,
      permissionDecisionReason: reason,
    },
  }));
}
