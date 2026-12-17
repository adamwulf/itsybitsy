/**
 * Agent types system: load and parse agent type definitions from ~/.itsybitsy/agent-types/
 */

import { join } from "path";
import { userHome } from "./home";
import { readdirSync, readFileSync } from "fs";
import { Glob } from "bun";
import managerMd from '../docs/agent-types/manager.md' with { type: 'text' };
import workerMd from '../docs/agent-types/worker.md' with { type: 'text' };
import repoCoordinatorMd from '../docs/agent-types/repo-coordinator.md' with { type: 'text' };
import systemCoordinatorLayerMd from '../docs/agent-types/system-coordinator.md' with { type: 'text' };
import allLayerMd from '../docs/agent-types/_all.md' with { type: 'text' };
import nonCoordinatorLayerMd from '../docs/agent-types/_non_coordinator.md' with { type: 'text' };
import { parseModel } from './agent-cli';
import { isValidEffort } from './validation';
import type { PathsConfig, SandboxConfigInput } from './sandbox';
import { validatePathsFrontmatter, validateSandboxFrontmatter } from './sandbox';
import { REPO_COORDINATOR_TYPE, SYSTEM_COORDINATOR_TYPE } from './coordinator-type-names';
import { sanitizeToolsIgnoringPaths, toolsIgnoringPathsValueErrors } from './tools-ignoring-paths';

const EMBEDDED_TYPES: Record<string, string> = {
  'manager': managerMd,
  'worker': workerMd,
  [REPO_COORDINATOR_TYPE]: repoCoordinatorMd,
  [SYSTEM_COORDINATOR_TYPE]: systemCoordinatorLayerMd,
  '_all': allLayerMd,
  '_non_coordinator': nonCoordinatorLayerMd,
};

const SANDBOX_LIST_KEYS = [
  "rawAllow",
  "domains",
] as const;
type SandboxListKey = (typeof SANDBOX_LIST_KEYS)[number];

const PATHS_LIST_KEYS = ["allowRead", "allowWrite", "deny"] as const;
type PathsListKey = (typeof PATHS_LIST_KEYS)[number];

/** Result of parsing and validating an `autothreshold` frontmatter value. */
export interface ParseAutoThresholdsResult {
  thresholds?: number[];
  error?: string;
}

const AUTOTHRESHOLD_NUMERIC_TOKEN = /^-?\d+(?:\.\d+)?$/;
const YAML_BLOCK_SCALAR_INDICATOR = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/;

function parseOneAutoThreshold(raw: unknown): { value?: number; error?: string } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
      return { error: `autothreshold entries must be numbers between 0 and 100, got ${raw}` };
    }
    return { value: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().replace(/\s+#.*$/, "").trim();
    if (trimmed === "") {
      return { error: "autothreshold contains an empty entry" };
    }
    if (!AUTOTHRESHOLD_NUMERIC_TOKEN.test(trimmed)) {
      return { error: `autothreshold entries must be numbers between 0 and 100, got "${trimmed}"` };
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      return { error: `autothreshold entries must be numbers between 0 and 100, got "${trimmed}"` };
    }
    return { value: n };
  }
  return { error: `autothreshold entries must be numbers between 0 and 100, got ${typeof raw}` };
}

/**
 * Parse and validate an `autothreshold` frontmatter value.
 *
 * Accepted forms:
 *   - absent / empty string (`""`): `{}` (not set / inherit)
 *   - single number (`50`): `{ thresholds: [50] }`
 *   - comma-separated numbers (`"50,30,20,10"`): `{ thresholds: [50, 30, 20, 10] }`
 *   - YAML list (`[50, 30, 20, 10]` or multi-line `- 50`): `{ thresholds: [50, 30, 20, 10] }`
 *
 * Returned thresholds are deduplicated and sorted descending.
 */
export function parseAutoThresholds(value: unknown): ParseAutoThresholdsResult {
  if (value === undefined || value === "") return {};

  const parsed: number[] = [];

  if (typeof value === "number") {
    const one = parseOneAutoThreshold(value);
    if (one.error) return { error: one.error };
    parsed.push(one.value!);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return {};
    const parts = trimmed.split(",");
    for (const part of parts) {
      const one = parseOneAutoThreshold(part);
      if (one.error) return { error: one.error };
      parsed.push(one.value!);
    }
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      return { error: "autothreshold must be absent or a non-empty list of numbers between 0 and 100" };
    }
    for (const item of value) {
      const one = parseOneAutoThreshold(item);
      if (one.error) return { error: one.error };
      parsed.push(one.value!);
    }
  } else {
    return {
      error: "autothreshold must be a number, comma-separated list of numbers, or YAML list of numbers between 0 and 100",
    };
  }

  const uniqueSorted = Array.from(new Set(parsed)).sort((a, b) => b - a);
  return { thresholds: uniqueSorted };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export interface AgentType {
  name: string;
  description: string;
  canSpawnChildren: boolean;
  /**
   * Whether this agent type can be spawned directly via `ib new-agent --type <name>`.
   * Defaults to `true` when absent. Types with `spawnable: false` are layer-only
   * files (e.g. `_all.md`, `_non_coordinator.md`) whose frontmatter permissions
   * and markdown body merge into every spawned agent.
   */
  spawnable?: boolean;
  /**
   * Claude Code Remote Control for the system coordinator. Only meaningful in
   * `system-coordinator.md`: validation rejects the key in every other file.
   * `true` launches the system coordinator with `--remote-control`; `false`
   * (the value when absent) writes `disableRemoteControl: true` into its
   * settings instead (SPEC.md §15). Like `spawnable`, read from the target
   * file's own frontmatter only, never inherited.
   */
  remoteControl?: boolean;
  model?: string;
  /**
   * Reasoning-effort level threaded to the underlying CLI (Claude's
   * `--effort <level>`, codex's `model_reasoning_effort`). One of
   * `low|medium|high|xhigh|max`. Inheritable the same way `model` is (child
   * replaces when present and non-empty — an empty string means inherit).
   * Absent → the spawn falls through to the `"xhigh"` default (see §2 item 4).
   */
  effort?: string;
  /**
   * Prompt text sent automatically to the agent whenever its remaining context
   * percentage crosses a threshold in `autothreshold`. `{CONTEXT}` in the text
   * is replaced with the current remaining context percentage. Inheritable
   * like `model` and `effort` (empty string means inherit).
   */
  autoprompt?: string;
  /**
   * Remaining-context percentage thresholds (0-100, deduplicated and sorted
   * descending, e.g. `[50, 30, 20, 10]`) that trigger `autoprompt`.
   * Inheritable like `model` and `effort` (empty string means inherit).
   */
  autothreshold?: number[];
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  icon?: string;
  /** Resolved, inheritance-merged filesystem policy. */
  paths?: PathsConfig;
  /**
   * MCP tools whose calls skip the PreToolUse path checks (exact
   * `mcp__<server>__<tool>` names or `mcp__<server>__*` prefixes). Unioned
   * across the `inherits:` chain like `permissions.allow`; invalid entries are
   * dropped here, never honored (src/tools-ignoring-paths.ts). Undefined when no
   * file in the chain declares a valid entry.
   */
  toolsIgnoringPaths?: string[];
  /**
   * What the loader dropped from `toolsIgnoringPaths:` in this type's chain,
   * one `<file>.md: toolsIgnoringPaths...` message per bad value or entry.
   * `newAgent` warns with these at spawn (validateAllAgentTypes reports the
   * same problems at `ib watch` startup). Undefined when nothing was dropped.
   */
  toolsIgnoringPathsErrors?: string[];
  /** Inheritance-merged sandbox policy; omitted enablement inherits from layers. */
  sandbox?: SandboxConfigInput;
  /**
   * If defined, this type can only be spawned in repos whose name or nickname
   * matches an entry. Checked by `newAgent` before any worktree or tmux
   * allocation. Absent → no restriction (type works in any repo).
   */
  repos?: string[];
  markdownBody?: string;
}

/**
 * Parse YAML front matter from a markdown file and extract metadata + body.
 * Front matter is between --- delimiters at the start of the file.
 * Supports nested objects (one level deep) and YAML arrays.
 */
export function parseAgentTypeFile(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const lines = content.split("\n");

  // Check if starts with ---
  if (lines[0] !== "---") {
    return { frontmatter: {}, body: content };
  }

  // Find closing ---
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return { frontmatter: {}, body: content };
  }

  // Parse YAML-like front matter with support for nested objects
  const fmLines = lines.slice(1, endIdx);
  const frontmatter: Record<string, unknown> = {};

  let currentParent: string | null = null;
  let currentObj: Record<string, unknown> | null = null;
  let currentListKey: string | null = null; // tracks which nested key receives list items

  for (const line of fmLines) {
    // Skip blank lines and comments
    if (!line.trim() || line.trim().startsWith("#")) {
      continue;
    }

    // Check if this is an indented child line (part of a nested object or top-level list)
    const indentMatch = line.match(/^(\s+)(\S.*)/);
    if (indentMatch && currentParent) {
      const childLine = indentMatch[2]!.trim();

      // Top-level list: parent has no nested subkeys yet and child is a list item
      if (childLine.startsWith("- ") && currentObj && Object.keys(currentObj).length === 0 && !currentListKey) {
        // Convert from tentative nested object to top-level list
        const value = childLine.substring(2).trim().replace(/^["']|["']$/g, "");
        const arr = Array.isArray(frontmatter[currentParent]) ? frontmatter[currentParent] as unknown[] : [];
        arr.push(value);
        frontmatter[currentParent] = arr;
        currentObj = null; // no longer a nested object
        continue;
      }

      // Continue appending to an existing top-level list
      if (childLine.startsWith("- ") && !currentObj && Array.isArray(frontmatter[currentParent])) {
        const value = childLine.substring(2).trim().replace(/^["']|["']$/g, "");
        (frontmatter[currentParent] as unknown[]).push(value);
        continue;
      }

      // Nested object handling
      if (currentObj) {
        // A YAML list item under a nested key. Must be checked BEFORE the
        // colon branch, since list values can legitimately contain `:`
        // (e.g. `- "Bash(xcodebuild:*)"`).
        if (childLine.startsWith("- ")) {
          if (currentListKey && Array.isArray(currentObj[currentListKey])) {
            (currentObj[currentListKey] as unknown[]).push(childLine.substring(2).trim().replace(/^["']|["']$/g, ""));
          }
          continue;
        }
        const colonIdx = childLine.indexOf(":");
        if (colonIdx !== -1) {
          const key = childLine.substring(0, colonIdx).trim();
          const valueStr = childLine.substring(colonIdx + 1).trim();
          if (valueStr.startsWith("- ")) {
            // YAML list item as value of parent.key — treat as single-item array start
            currentObj[key] = [valueStr.substring(2).trim().replace(/^["']|["']$/g, "")];
            currentListKey = key;
          } else if (valueStr === "") {
            // Empty value in nested context starts a list (e.g. allow:\n    - Read)
            currentObj[key] = [];
            currentListKey = key;
          } else {
            currentObj[key] = parseSimpleValue(valueStr);
            currentListKey = null;
          }
          continue;
        }
      }
    }

    // Transitioning to a top-level line: close any open nested object or list
    if (currentParent) {
      if (currentObj && Object.keys(currentObj).length === 0) {
        // Pending empty-value key that never got nested children → store as ""
        frontmatter[currentParent] = currentParent === "paths" ? {} : "";
      }
      // currentObj with content is already stored via reference in frontmatter[currentParent]
      // top-level lists are already stored directly in frontmatter[currentParent]
      currentParent = null;
      currentObj = null;
      currentListKey = null;
    }

    // Top-level key
    const trimmed = line.trim();
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;

    const key = trimmed.substring(0, colonIdx).trim();
    const valueStr = trimmed.substring(colonIdx + 1).trim();

    // If value is empty, tentatively start a nested object
    // (will be converted to "" if no indented children follow)
    if (valueStr === "") {
      currentParent = key;
      currentObj = {};
      currentListKey = null;
      frontmatter[key] = currentObj;
    } else {
      frontmatter[key] = parseSimpleValue(valueStr);
    }
  }

  // Flush any trailing empty-value key that never got nested children
  if (currentParent && currentObj && Object.keys(currentObj).length === 0) {
    frontmatter[currentParent] = currentParent === "paths" ? {} : "";
  }

  const body = lines.slice(endIdx + 1).join("\n").trim();

  return { frontmatter, body };
}

/**
 * Parse a simple YAML value: booleans, numbers, strings, inline arrays.
 */
function parseSimpleValue(valueStr: string): unknown {
  if (valueStr === "true") return true;
  if (valueStr === "false") return false;
  // Only parse as number if it's a non-empty string that looks like a number
  if (valueStr !== "" && !isNaN(Number(valueStr))) {
    return Number(valueStr);
  }
  if (valueStr.startsWith("[") && valueStr.endsWith("]")) {
    const itemsStr = valueStr.substring(1, valueStr.length - 1);
    if (itemsStr.trim() === "") return [];
    return itemsStr
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""));
  }
  // String value — strip surrounding quotes
  return valueStr.replace(/^["']|["']$/g, "");
}

/**
 * Ensure ~/.itsybitsy/agent-types/ directory exists and populate it with
 * embedded type files on first run. If the directory already exists, does nothing.
 * Use {@link initAgentTypes} to restore missing files without overwriting existing ones.
 */
export async function ensureAgentTypesDir(): Promise<void> {
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");
  const { mkdir, stat } = await import("fs/promises");

  try {
    // Check if path exists and is a directory
    const stats = await stat(typesDir);
    if (stats.isDirectory()) {
      // Directory already exists, don't overwrite anything
      return;
    }
    // Path exists but is not a directory (e.g., a file) — delete it
    // This handles the case where an empty file was created instead of a dir
    await Bun.file(typesDir).delete();
  } catch {
    // Path doesn't exist, continue to create it
  }

  // Create the directory and all parents
  await mkdir(typesDir, { recursive: true });

  // Write all embedded type files
  for (const [name, content] of Object.entries(EMBEDDED_TYPES)) {
    const filePath = join(typesDir, `${name}.md`);
    await Bun.write(filePath, content);
  }
}

/**
 * Ensure the agent-types directory exists and restore any missing embedded
 * type files without overwriting existing ones. Returns the list of file
 * names that were created.
 *
 * Intended for `ib init-types`: users can delete a built-in `.md` to restore
 * a stock copy without losing their edits to the others.
 */
export async function initAgentTypes(): Promise<string[]> {
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");
  const { mkdir, stat } = await import("fs/promises");

  // Make sure the directory exists (without writing any embedded files yet)
  try {
    const stats = await stat(typesDir);
    if (!stats.isDirectory()) {
      // Path exists but is not a directory — remove the stale file
      await Bun.file(typesDir).delete();
      await mkdir(typesDir, { recursive: true });
    }
  } catch {
    await mkdir(typesDir, { recursive: true });
  }

  // Write only the missing embedded files
  const created: string[] = [];
  for (const [name, content] of Object.entries(EMBEDDED_TYPES)) {
    const fileName = `${name}.md`;
    const filePath = join(typesDir, fileName);
    if (!(await Bun.file(filePath).exists())) {
      await Bun.write(filePath, content);
      created.push(fileName);
    }
  }
  return created;
}

/**
 * One field difference between an embedded default and its live copy, as
 * surfaced by {@link checkAgentTypeFloors}.
 */
export interface AgentTypeFloorDiff {
  /** The type file, e.g. `_all.md`. */
  file: string;
  /** Human-readable difference lines (indented, one per missing entry / scalar). */
  lines: string[];
}

/**
 * Compare every embedded agent-type file that ALSO exists locally against the
 * embedded default, reporting the `paths:` (allowRead, allowWrite, deny) and
 * `sandbox:` (rawAllow, domains) entries present in the embedded block but
 * missing from the local file, per list. Sandbox enablement is a user override,
 * not a floor value, and is intentionally excluded from this comparison.
 * Nothing is written. Backs `ib init-types --check`.
 *
 * The compare is **literal string set-membership**, entry for entry: a locally
 * rewritten but equivalent form (e.g. the absolute spelling of an embedded `~`
 * entry, or `/private/tmp` for `/tmp`) is reported as MISSING because it is not
 * the same string. This is intentional — the fix is to copy the embedded block
 * verbatim, not to hand-translate it — and keeps the check trivially auditable.
 * (SPEC-PATH-ALLOWLIST.md section 8; docs/SANDBOX-ROLLOUT.md gate preconditions)
 */
export async function checkAgentTypeFloors(): Promise<{
  diffs: AgentTypeFloorDiff[];
  hasDifferences: boolean;
}> {
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");

  const blockList = (
    fm: Record<string, unknown>,
    block: "paths" | "sandbox",
    key: string,
  ): string[] => {
    const value = fm[block];
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    return stringList((value as Record<string, unknown>)[key]);
  };
  const listChecks: Array<{ block: "paths" | "sandbox"; key: string }> = [
    { block: "paths", key: "allowRead" },
    { block: "paths", key: "allowWrite" },
    { block: "paths", key: "deny" },
    { block: "sandbox", key: "rawAllow" },
    { block: "sandbox", key: "domains" },
  ];

  // Accumulate missing entries in embedded-file order.
  const linesByFile = new Map<string, string[]>();
  const fileOrder: string[] = [];
  const addLines = (fileName: string, newLines: string[]): void => {
    if (newLines.length === 0) return;
    if (!linesByFile.has(fileName)) fileOrder.push(fileName);
    const existing = linesByFile.get(fileName) ?? [];
    existing.push(...newLines);
    linesByFile.set(fileName, existing);
  };

  // Compare embedded and local lists.
  for (const [name, content] of Object.entries(EMBEDDED_TYPES)) {
    const fileName = `${name}.md`;
    const filePath = join(typesDir, fileName);
    if (!(await Bun.file(filePath).exists())) continue;
    let localContent: string;
    try {
      localContent = await Bun.file(filePath).text();
    } catch {
      continue;
    }

    const embedded = parseAgentTypeFile(content).frontmatter;
    const local = parseAgentTypeFile(localContent).frontmatter;

    const lines: string[] = [];
    for (const { block, key } of listChecks) {
      const localSet = new Set(blockList(local, block, key));
      for (const entry of blockList(embedded, block, key)) {
        if (!localSet.has(entry)) lines.push(`  ${block}.${key}: missing ${entry}`);
      }
    }
    addLines(fileName, lines);
  }

  const diffs: AgentTypeFloorDiff[] = fileOrder.map((file) => ({
    file,
    lines: linesByFile.get(file)!,
  }));
  return { diffs, hasDifferences: diffs.length > 0 };
}

/**
 * Check if an agent type exists (as a file in ~/.itsybitsy/agent-types/<name>.md).
 * Does NOT check built-in types — those must be written to disk by ensureAgentTypesDir().
 */
export async function agentTypeExists(name: string): Promise<boolean> {
  const home = userHome();
  const typeFile = join(home, ".itsybitsy", "agent-types", `${name}.md`);
  try {
    return await Bun.file(typeFile).exists();
  } catch {
    return false;
  }
}

/**
 * Read an agent type file from disk and return its raw parsed frontmatter + body.
 * Does NOT resolve inheritance or apply any defaults — callers that want the
 * resolved `AgentType` should use {@link loadAgentType} instead.
 *
 * Throws if the file does not exist. Use {@link agentTypeExists} to check first
 * when the absence should not be an error.
 */
async function readRawTypeFile(
  name: string, home = userHome(), parse = parseAgentTypeFile,
): Promise<{ frontmatter: Record<string, unknown>; body: string }> {
  const typeFile = join(home, ".itsybitsy", "agent-types", `${name}.md`);
  const content = await Bun.file(typeFile).text();
  try {
    return parse(content);
  } catch (error) {
    throw new Error(`${typeFile}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Validate permission values before the ordinary parser can normalize them. */
function parseStrictAgentTypeFile(content: string): ReturnType<typeof parseAgentTypeFile> {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return { frontmatter: {}, body: content };
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end === -1) throw new Error("Unterminated agent type frontmatter");
  const frontmatter: unknown = Bun.YAML.parse(lines.slice(1, end).join("\n")) ?? {};
  if (typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    throw new Error("Agent type frontmatter must be an object");
  }
  return { frontmatter: frontmatter as Record<string, unknown>, body: lines.slice(end + 1).join("\n") };
}

/**
 * Treat an `inherits:` frontmatter value as "set" only when it's a non-empty
 * string. Absent keys and the empty-string sentinel (`inherits:` with no
 * value, or `inherits: ""`) both resolve to "no parent" — matching the
 * `model: ""` convention used elsewhere.
 */
function inheritsParentName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Walk the inheritance chain starting at `name`, returning each step's raw
 * parsed file in root-first order (so `[root, ..., leaf]`). Throws on cycles
 * (including self-inheritance) and missing parents.
 */
async function resolveChain(
  name: string,
  visited: string[] = [], home = userHome(), parse = parseAgentTypeFile,
): Promise<Array<{ name: string; frontmatter: Record<string, unknown>; body: string }>> {
  // Cycle check — includes self-inheritance (name === visited[-1])
  if (visited.includes(name)) {
    const chain = [...visited, name].join(" -> ");
    throw new Error(`Circular inheritance detected: ${chain}`);
  }

  let raw: { frontmatter: Record<string, unknown>; body: string };
  try {
    raw = await readRawTypeFile(name, home, parse);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const expectedPath = join(home, ".itsybitsy", "agent-types", `${name}.md`);
    if (visited.length === 0) {
      throw new Error(
        `Unknown agent type '${name}'. Run 'ib init-types' to restore default type files, or create ${expectedPath}`,
      );
    }
    // Missing parent — produce a child-aware error
    const child = visited[visited.length - 1]!;
    throw new Error(
      `Type '${child}' inherits from unknown type '${name}' (file not found: ${expectedPath})`,
    );
  }

  const parent = inheritsParentName(raw.frontmatter.inherits);
  if (parent === null) {
    return [{ name, frontmatter: raw.frontmatter, body: raw.body }];
  }

  const parentChain = await resolveChain(parent, [...visited, name], home, parse);
  return [...parentChain, { name, frontmatter: raw.frontmatter, body: raw.body }];
}

/**
 * Merge a root-first chain of raw `{frontmatter, body}` records into a single
 * record. Scalar fields take the descendant's value when the key is **present**
 * in the descendant's frontmatter. `permissions.allow` / `permissions.deny`
 * are unioned (deduped via Set) across the entire chain. Paths and sandbox
 * list fields are likewise unioned. Sandbox enablement takes the most specific
 * explicit boolean (`sandbox: false` or `sandbox.enabled: false`); omission
 * inherits the ancestor value, defaulting to true only after the full merge.
 * `toolsIgnoringPaths` is unioned the same way as `permissions.allow`, keeping
 * only valid entries. `repos` is replaced (not merged) when the descendant
 * declares it.
 *
 * The `name`, `spawnable` and `remoteControl` keys are intentionally not set
 * here — the caller (`buildAgentTypeFromFrontmatter`) is responsible for the
 * final `name` (from the filename), and `spawnable` and `remoteControl` (both
 * read from the leaf file only).
 *
 * `toolsIgnoringPathsErrors` names, per file in the chain, every
 * `toolsIgnoringPaths` value or entry that was dropped, so `newAgent` can warn.
 */
function mergeRawFrontmatters(
  chain: Array<{ name: string; frontmatter: Record<string, unknown>; body: string }>,
): { frontmatter: Record<string, unknown>; body: string; toolsIgnoringPathsErrors: string[] } {
  const merged: Record<string, unknown> = {};
  const toolsIgnoringPathsErrors: string[] = [];

  // Scalar keys that follow the "present in child → replace" rule.
  const SCALAR_KEYS = new Set([
    "description",
    "canSpawnChildren",
    "icon",
    "model",
    "effort",
    "autoprompt",
    "autothreshold",
    "repos",
  ]);

  // Keys that treat an explicit empty string as "inherit / no override" —
  // matching PLAN-INHERITS.md's rules table (icon must be present *and
  // non-empty*; model's empty string collapses to the inherit convention).
  // Without this, a child that declares `icon:`, `model:`, or `effort:` with no
  // value silently wipes the parent's value to undefined. `effort` follows
  // `model`'s convention so a child declaring a blank `effort:` inherits the
  // parent's value. description keeps the strict "present → replace" rule.
  const EMPTY_STRING_INHERITS = new Set(["icon", "model", "effort", "autoprompt", "autothreshold"]);

  // Accumulated permission lists (unioned across the chain, deduped below).
  const allAllow: string[] = [];
  const allDeny: string[] = [];
  // MCP tools that skip path checks, unioned like permissions.allow.
  const allToolsIgnoringPaths: string[] = [];

  // Union lists independently of the most specific explicit enablement value.
  let sawSandbox = false;
  let sandboxEnabled: boolean | undefined;
  const sandboxLists: Record<SandboxListKey, string[]> = {
    rawAllow: [],
    domains: [],
  };

  // Filesystem policy is independent of the kernel switch and unions across
  // every inheritance layer. Exact string duplicates within a list collapse;
  // cross-list ties are preserved for the sandbox write-wins rule, applied in
  // production by the profile/resolver access table (sortedAllowEntries) and,
  // in Phase B, by normalizePathsConfig — both via one shared helper.
  let sawPaths = false;
  const pathsLists: Record<PathsListKey, string[]> = {
    allowRead: [],
    allowWrite: [],
    deny: [],
  };

  // Accumulated body parts — concatenated root-first with blank-line
  // separators in PLAN-BODY-APPEND.md. Each entry's body is already trimmed
  // by parseAgentTypeFile, so no re-trim here.
  const bodyParts: string[] = [];

  for (const entry of chain) {
    const fm = entry.frontmatter;

    for (const key of Object.keys(fm)) {
      if (SCALAR_KEYS.has(key)) {
        // Skip empty-string values for icon/model — those mean "inherit",
        // matching the PLAN-INHERITS.md rule and the existing `""` → undefined
        // coercion in buildAgentTypeFromFrontmatter.
        if (EMPTY_STRING_INHERITS.has(key) && fm[key] === "") continue;
        merged[key] = fm[key];
      }
    }

    // Permissions — union across the chain.
    if (typeof fm.permissions === "object" && fm.permissions !== null) {
      const perms = fm.permissions as Record<string, unknown>;
      if (Array.isArray(perms.allow)) {
        for (const v of perms.allow) if (typeof v === "string") allAllow.push(v);
      }
      if (Array.isArray(perms.deny)) {
        for (const v of perms.deny) if (typeof v === "string") allDeny.push(v);
      }
    }

    // toolsIgnoringPaths — union across the chain. Invalid entries are dropped
    // so a bad file can only narrow the list; validateAllAgentTypes reports
    // them at startup, and newAgent warns about them from
    // toolsIgnoringPathsErrors at spawn.
    if (fm.toolsIgnoringPaths !== undefined) {
      allToolsIgnoringPaths.push(...sanitizeToolsIgnoringPaths(fm.toolsIgnoringPaths));
      for (const message of toolsIgnoringPathsValueErrors(fm.toolsIgnoringPaths)) {
        toolsIgnoringPathsErrors.push(`${entry.name}.md: ${message}`);
      }
    }

    // A shorthand boolean changes only enablement; inherited lists survive.
    if (typeof fm.sandbox === "boolean") {
      sawSandbox = true;
      sandboxEnabled = fm.sandbox;
    }
    if (typeof fm.sandbox === "object" && fm.sandbox !== null && !Array.isArray(fm.sandbox)) {
      sawSandbox = true;
      const sandbox = fm.sandbox as Record<string, unknown>;
      if (typeof sandbox.enabled === "boolean") sandboxEnabled = sandbox.enabled;
      for (const key of SANDBOX_LIST_KEYS) {
        const values = sandbox[key];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
          if (typeof value === "string") sandboxLists[key].push(value);
        }
      }
    }

    if (typeof fm.paths === "object" && fm.paths !== null && !Array.isArray(fm.paths)) {
      sawPaths = true;
      const paths = fm.paths as Record<string, unknown>;
      for (const key of PATHS_LIST_KEYS) {
        const values = paths[key];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
          if (typeof value === "string") pathsLists[key].push(value);
        }
      }
    }

    // Body — root-first concatenation. Skip empties so missing-body
    // ancestors don't produce stray blank lines.
    if (entry.body.length > 0) {
      bodyParts.push(entry.body);
    }
  }

  const body = bodyParts.join("\n\n");

  // Emit merged permissions only when something accumulated.
  if (allAllow.length > 0 || allDeny.length > 0) {
    const permsOut: Record<string, string[]> = {};
    if (allAllow.length > 0) permsOut.allow = Array.from(new Set(allAllow));
    if (allDeny.length > 0) permsOut.deny = Array.from(new Set(allDeny));
    merged.permissions = permsOut;
  }

  if (allToolsIgnoringPaths.length > 0) {
    merged.toolsIgnoringPaths = Array.from(new Set(allToolsIgnoringPaths));
  }

  if (sawSandbox) {
    merged.sandbox = {
      enabled: sandboxEnabled,
      rawAllow: Array.from(new Set(sandboxLists.rawAllow)),
      domains: Array.from(new Set(sandboxLists.domains)),
    } satisfies SandboxConfigInput;
  }

  if (sawPaths) {
    merged.paths = {
      allowRead: Array.from(new Set(pathsLists.allowRead)),
      allowWrite: Array.from(new Set(pathsLists.allowWrite)),
      deny: Array.from(new Set(pathsLists.deny)),
    } satisfies PathsConfig;
  }

  return { frontmatter: merged, body, toolsIgnoringPathsErrors };
}

/**
 * Build the final `AgentType` record from an already-merged frontmatter + body.
 * Applies defaults (e.g. `canSpawnChildren: false` when absent) — which is why
 * chain resolution must happen before this step, not after, so that a child's
 * explicit `canSpawnChildren: false` correctly overrides a parent's `true`.
 *
 * The `name` field is always set from the caller-supplied `name` argument
 * (the filename), never read from the merged frontmatter — the plan's
 * "name is never inherited" rule is enforced here.
 *
 * The `spawnable` flag is supplied separately so it can be read from the leaf
 * file only. See §Why `spawnable` is not inherited in PLAN-INHERITS.md.
 * `remoteControl` is supplied the same way: it belongs to
 * `system-coordinator.md` alone, so no other file can hand it down.
 */
function buildAgentTypeFromFrontmatter(
  frontmatter: Record<string, unknown>,
  body: string,
  name: string,
  leafSpawnable: boolean,
  leafRemoteControl: boolean,
): AgentType {
  const getString = (val: unknown, fallback: string): string =>
    typeof val === "string" ? val : fallback;

  const permissions = typeof frontmatter.permissions === "object" && frontmatter.permissions !== null
    ? (frontmatter.permissions as Record<string, unknown>)
    : undefined;

  const sandbox = typeof frontmatter.sandbox === "boolean"
    ? { enabled: frontmatter.sandbox }
    : typeof frontmatter.sandbox === "object" && frontmatter.sandbox !== null
      ? (frontmatter.sandbox as Record<string, unknown>)
      : undefined;
  const paths = typeof frontmatter.paths === "object" && frontmatter.paths !== null
    ? (frontmatter.paths as Record<string, unknown>)
    : undefined;

  // Extract icon: first non-whitespace character of the icon field.
  const rawIcon = getString(frontmatter.icon, "");
  const iconChar = rawIcon.match(/\S/)?.[0] || undefined;

  // Parse repos: absent → undefined; present non-array → undefined (the
  // validator is the actual gate for bad shapes — defensive here). Entries
  // are trimmed and empties dropped.
  let repos: string[] | undefined = undefined;
  if ("repos" in frontmatter) {
    if (Array.isArray(frontmatter.repos)) {
      const entries: string[] = [];
      for (const v of frontmatter.repos) {
        if (typeof v === "string") {
          const t = v.trim();
          if (t.length > 0) entries.push(t);
        }
      }
      repos = entries;
    }
    // Non-array shapes fall through → repos stays undefined (validator reports).
  }

  return {
    name,
    description: getString(frontmatter.description, ""),
    canSpawnChildren: frontmatter.canSpawnChildren === true,
    spawnable: leafSpawnable,
    remoteControl: leafRemoteControl,
    icon: iconChar,
    model: getString(frontmatter.model, "") || undefined,
    effort: getString(frontmatter.effort, "") || undefined,
    autoprompt: (() => {
      const raw = getString(frontmatter.autoprompt, "").trim();
      return raw && !YAML_BLOCK_SCALAR_INDICATOR.test(raw) ? raw : undefined;
    })(),
    autothreshold: parseAutoThresholds(frontmatter.autothreshold).thresholds,
    permissions: permissions
      ? {
          allow: Array.isArray(permissions.allow) ? (permissions.allow as string[]) : undefined,
          deny: Array.isArray(permissions.deny) ? (permissions.deny as string[]) : undefined,
        }
      : undefined,
    paths: paths
      ? {
          allowRead: stringList(paths.allowRead),
          allowWrite: stringList(paths.allowWrite),
          deny: stringList(paths.deny),
        }
      : undefined,
    // mergeRawFrontmatters already kept only valid entries; sanitize again so
    // this builder never trusts its input shape.
    toolsIgnoringPaths: "toolsIgnoringPaths" in frontmatter
      ? sanitizeToolsIgnoringPaths(frontmatter.toolsIgnoringPaths)
      : undefined,
    sandbox: sandbox
      ? {
          enabled: typeof sandbox.enabled === "boolean" ? sandbox.enabled : undefined,
          rawAllow: stringList(sandbox.rawAllow),
          domains: stringList(sandbox.domains),
        }
      : undefined,
    repos,
    markdownBody: body || undefined,
  };
}

/**
 * Load an agent type definition from ~/.itsybitsy/agent-types/<name>.md,
 * resolving `inherits:` chains via `resolveChain` and merging permissions
 * across the whole chain (see PLAN-INHERITS.md).
 *
 * Throws if the file does not exist, if the chain contains a cycle, or if
 * any parent in the chain is missing.
 */
export async function loadAgentType(name: string, home = userHome(), { strictPermissions = false } = {}): Promise<AgentType> {
  const chain = await resolveChain(name, [], home, strictPermissions ? parseStrictAgentTypeFile : parseAgentTypeFile);
  if (strictPermissions) {
    for (const layer of chain) {
      const permissions = layer.frontmatter.permissions;
      if (permissions === undefined || permissions === null) continue;
      if (typeof permissions !== "object" || Array.isArray(permissions)) {
        throw new Error(`Type '${layer.name}': permissions must be an object with allow and deny lists`);
      }
      for (const [key, entries] of Object.entries(permissions)) {
        // YAML represents a bare key (including a list with only comments) as null.
        if ((key === "allow" || key === "deny") && entries !== null &&
            (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string"))) {
          throw new Error(`Type '${layer.name}': permissions.${key} must be a list of strings`);
        }
      }
    }
  }
  const leaf = chain[chain.length - 1]!;
  // `spawnable` is read from the leaf file only — see PLAN-INHERITS.md
  // §"Why `spawnable` is not inherited".
  const leafSpawnable = leaf.frontmatter.spawnable === false ? false : true;
  // `remoteControl` is leaf-only too, and anything but a literal `true` is off.
  const leafRemoteControl = leaf.frontmatter.remoteControl === true;
  const { frontmatter, body, toolsIgnoringPathsErrors } = mergeRawFrontmatters(chain);
  const type = buildAgentTypeFromFrontmatter(frontmatter, body, name, leafSpawnable, leafRemoteControl);
  if (toolsIgnoringPathsErrors.length > 0) type.toolsIgnoringPathsErrors = toolsIgnoringPathsErrors;
  return type;
}

/**
 * Decide whether the agent described by a `meta.json` object is permitted to
 * spawn sub-agents. This is the single source of truth for that question — the
 * intercept-task hook (Task/Agent tool path) and the `ib new-agent` CLI caller
 * gate both call it, so a leaf agent is blocked identically no matter which
 * path it uses (closing the hole that let a worker spawn by naming a different
 * `--manager`).
 *
 * Precedence (highest first):
 *   1. Per-agent `canSpawnChildren` override (the `ib watch` 'b' dialog toggle):
 *      an explicit boolean wins over everything.
 *   2. The `system-coordinator` layer type is top-level and spawns via
 *      `ib new-agent --repo <name>`, so it counts as able to spawn. (The
 *      Task/Agent hook still denies @system with a specific message BEFORE
 *      calling this — Task is the wrong mechanism, not a permission denial — so
 *      that one deliberate divergence lives at the call site, not here.)
 *   3. `agentType` decides via its (inherited) `canSpawnChildren`. An unknown
 *      type resolves to `false` — the safer default is "cannot spawn" (fail
 *      closed), so a broken/missing type file never opens the gate on either
 *      path.
 *   4. Legacy agents without an `agentType` fall back to the `worker` boolean.
 *   5. Absent all signals, default to manager-like (can spawn).
 */
export async function metaCanSpawnChildren(meta: Record<string, unknown>, home = userHome()): Promise<boolean> {
  if (typeof meta.canSpawnChildren === "boolean") return meta.canSpawnChildren;
  if (meta.agentType === SYSTEM_COORDINATOR_TYPE) return true;
  if (typeof meta.agentType === "string" && meta.agentType.length > 0) {
    try {
      const type = await loadAgentType(meta.agentType, home);
      return type.canSpawnChildren;
    } catch {
      return false;
    }
  }
  if (meta.worker === true) return false;
  return true;
}

/**
 * Synchronously list agent type names from ~/.itsybitsy/agent-types/
 * without parsing the files. Returns the basenames of *.md files,
 * sorted alphabetically. Falls back to the embedded default type names
 * when the directory doesn't exist yet (e.g. before ensureAgentTypesDir
 * has run). Used by UI code that needs to cycle through types without
 * blocking on disk I/O or YAML parsing.
 */
export function listAgentTypeNamesSync(): string[] {
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");
  try {
    return readdirSync(typesDir)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
  } catch {
    // fall through to embedded defaults
  }
  return Object.keys(EMBEDDED_TYPES).sort();
}

/**
 * Synchronously list the names of types that can be spawned directly
 * (i.e. their frontmatter does not declare `spawnable: false`).
 * Used by UI cyclers in the new-agent dialog so layer-only files like
 * `_all.md` / `_non_coordinator.md` never appear as spawn choices.
 *
 * Performs a lightweight scan of each `.md` file's frontmatter for
 * `spawnable` — no full parse is required.
 *
 * Listing order is alphabetical (inherited from {@link listAgentTypeNamesSync}).
 */
export function listSpawnableTypeNamesSync(): string[] {
  const allNames = listAgentTypeNamesSync();
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");

  const result: string[] = [];
  for (const name of allNames) {
    const filePath = join(typesDir, `${name}.md`);
    let content: string | undefined;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      // File gone between listing and read — fall back to embedded content if we know it
      content = EMBEDDED_TYPES[name];
    }
    // No content: directory didn't exist and no embedded default — assume spawnable
    if (content === undefined || readFrontmatterSpawnable(content)) {
      result.push(name);
    }
  }
  return result;
}

/**
 * Lightweight sync extractor: read `spawnable` from a frontmatter block.
 * Avoids the full parser so this stays cheap enough to call from UI render
 * paths. True unless the block explicitly declares `spawnable: false`.
 *
 * Only top-level keys are considered: lines beginning with whitespace
 * (i.e. nested values like `permissions:\n  spawnable: ...`) are skipped so
 * a nested key never accidentally shadows the top-level one.
 */
function readFrontmatterSpawnable(content: string): boolean {
  const lines = content.split("\n");
  if (lines[0] !== "---") return true;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "---") break;
    // Skip nested keys: anything indented is part of a nested object/list,
    // not a top-level frontmatter key.
    if (/^\s/.test(line)) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.substring(0, colonIdx).trim();
    const valueStr = line.substring(colonIdx + 1).trim();
    if (key === "spawnable" && valueStr === "false") return false;
  }
  return true;
}

/**
 * List all available agent types from ~/.itsybitsy/agent-types/.
 * Only returns types that exist as .md files on disk.
 */
export async function listAgentTypes(): Promise<AgentType[]> {
  const types: AgentType[] = [];
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");

  try {
    const glob = new Glob("*.md");
    for await (const file of glob.scan(typesDir)) {
      const name = file.replace(/\.md$/, "");
      try {
        const type = await loadAgentType(name);
        types.push(type);
      } catch {
        // Skip files that can't be parsed
      }
    }
  } catch {
    // Types directory doesn't exist or can't be read
  }

  return types;
}

/**
 * Validate all agent type files in ~/.itsybitsy/agent-types/.
 * Returns an array of error messages. Empty array means all valid.
 */
export async function validateAllAgentTypes(): Promise<string[]> {
  const errors: string[] = [];
  const home = userHome();
  const typesDir = join(home, ".itsybitsy", "agent-types");

  // Collect the basenames we see — used afterwards to try loading each type
  // so cycles / missing parents are caught at `ib watch` startup rather than
  // at spawn time.
  const seenBasenames: string[] = [];

  try {
    const glob = new Glob("*.md");
    for await (const file of glob.scan(typesDir)) {
      const filePath = join(typesDir, file);
      const basename = file.replace(/\.md$/, "");
      seenBasenames.push(basename);
      try {
        const content = await Bun.file(filePath).text();
        const { frontmatter } = parseAgentTypeFile(content);

        // Validate required fields
        if (frontmatter.canSpawnChildren !== undefined && typeof frontmatter.canSpawnChildren !== "boolean") {
          errors.push(`${file}: canSpawnChildren must be true or false, got "${frontmatter.canSpawnChildren}"`);
        }

        if (frontmatter.spawnable !== undefined && typeof frontmatter.spawnable !== "boolean") {
          errors.push(`${file}: spawnable must be true or false, got "${frontmatter.spawnable}"`);
        }

        // `remoteControl` belongs to the system coordinator alone (SPEC.md
        // §15): every other agent always runs with Remote Control disabled, so
        // the key anywhere else is an error rather than a silently ignored line.
        if (frontmatter.remoteControl !== undefined) {
          if (basename !== SYSTEM_COORDINATOR_TYPE) {
            errors.push(
              `${file}: remoteControl is only allowed in ${SYSTEM_COORDINATOR_TYPE}.md — Remote Control is a system coordinator setting, and every other agent always runs with it disabled. Remove the key from this file.`,
            );
          } else if (typeof frontmatter.remoteControl !== "boolean") {
            errors.push(`${file}: remoteControl must be true or false, got "${frontmatter.remoteControl}"`);
          }
        }

        // Validate permissions structure
        if (frontmatter.permissions !== undefined) {
          if (typeof frontmatter.permissions !== "object" || frontmatter.permissions === null) {
            errors.push(`${file}: permissions must be an object with allow/deny arrays`);
          } else {
            const perms = frontmatter.permissions as Record<string, unknown>;
            if (perms.allow !== undefined && !Array.isArray(perms.allow)) {
              errors.push(`${file}: permissions.allow must be a list`);
            }
            if (perms.deny !== undefined && !Array.isArray(perms.deny)) {
              errors.push(`${file}: permissions.deny must be a list`);
            }
          }
        }

        // Validate `toolsIgnoringPaths:` — MCP tools that skip the path checks.
        // Only exact `mcp__<server>__<tool>` names and `mcp__<server>__*`
        // prefixes are accepted, so a built-in tool can never skip path checks.
        // The loader drops the same invalid entries (it never honors them).
        if (frontmatter.toolsIgnoringPaths !== undefined) {
          for (const message of toolsIgnoringPathsValueErrors(frontmatter.toolsIgnoringPaths)) {
            errors.push(`${file}: ${message}`);
          }
        }

        // Validate the flat sandbox object. Warnings are deliberately emitted
        // without joining the returned error list: catch-all raw SBPL is risky
        // but remains an explicit user-owned escape hatch.
        if (frontmatter.sandbox !== undefined) {
          const sandboxValidation = validateSandboxFrontmatter(frontmatter.sandbox);
          for (const message of sandboxValidation.errors) {
            errors.push(`${file}: ${message}`);
          }
          for (const message of sandboxValidation.warnings) {
            console.warn(`${file}: warning: ${message}`);
          }
        }

        if (frontmatter.paths !== undefined) {
          // Agent-type frontmatter accepts relative (./ ../) entries, anchored
          // at the main repo root at spawn time; the generator/kernel never see
          // one. (SPEC-PATH-ALLOWLIST.md 6.1, 6.2)
          const pathsValidation = validatePathsFrontmatter(frontmatter.paths, undefined, {
            allowRelative: true,
          });
          for (const message of pathsValidation.errors) {
            errors.push(`${file}: ${message}`);
          }
        }

        // Validate model if present. Per D1/D5 the value must be the qualified
        // `<cli>:<model>` form (e.g. "claude:opus", "codex:gpt-5.1-codex").
        // Empty string is the "inherit" convention (see EMPTY_STRING_INHERITS).
        if (frontmatter.model !== undefined && typeof frontmatter.model !== "string") {
          errors.push(`${file}: model must be a string`);
        } else if (typeof frontmatter.model === "string" && frontmatter.model !== "") {
          try {
            parseModel(frontmatter.model);
          } catch (err) {
            errors.push(`${file}: invalid model — ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // Validate effort if present. Must be one of low|medium|high|xhigh|max.
        // Empty string is the "inherit" convention (see EMPTY_STRING_INHERITS),
        // mirroring model above.
        if (frontmatter.effort !== undefined && typeof frontmatter.effort !== "string") {
          errors.push(`${file}: effort must be a string`);
        } else if (typeof frontmatter.effort === "string" && frontmatter.effort !== "" && !isValidEffort(frontmatter.effort)) {
          errors.push(`${file}: invalid effort '${frontmatter.effort}' — must be one of low, medium, high, xhigh, max`);
        }

        // Validate autoprompt and autothreshold if present.
        // Empty string is the "inherit" convention (see EMPTY_STRING_INHERITS).
        if (frontmatter.autoprompt !== undefined && typeof frontmatter.autoprompt !== "string") {
          errors.push(`${file}: autoprompt must be a string`);
        } else if (typeof frontmatter.autoprompt === "string" && YAML_BLOCK_SCALAR_INDICATOR.test(frontmatter.autoprompt.trim())) {
          errors.push(`${file}: autoprompt must be a single-line string (YAML block scalars like "${frontmatter.autoprompt.trim()}" are not supported)`);
        }
        if (frontmatter.autothreshold !== undefined && frontmatter.autothreshold !== "") {
          const parsedThresholds = parseAutoThresholds(frontmatter.autothreshold);
          if (parsedThresholds.error) {
            errors.push(`${file}: ${parsedThresholds.error}`);
          }
        }

        // allowedPaths is retired: it was replaced by the top-level `paths:`
        // block. A type file that still declares it is a hard error so the
        // author migrates rather than silently losing the setting.
        if (frontmatter.allowedPaths !== undefined) {
          errors.push(
            `${file}: allowedPaths was replaced by paths: (allowRead / allowWrite / deny); see SPEC-PATH-ALLOWLIST.md section 6.11`,
          );
        }

        // Validate `inherits:` shape
        if (frontmatter.inherits !== undefined) {
          if (typeof frontmatter.inherits !== "string") {
            errors.push(`${file}: inherits must be a string (the name of the parent type)`);
          } else if (frontmatter.spawnable === false && frontmatter.inherits.trim().length > 0) {
            // Layer files (spawnable: false) may not use `inherits:` — a layer
            // inheriting an unrelated type's body would silently prepend that
            // body to every spawned agent's prompt.
            errors.push(
              `${file}: layer files (spawnable: false) cannot use 'inherits:' — layer files inject their body into every agent and inheritance would be surprising.`,
            );
          }
        }

        // Validate `repos:` shape (see PLAN-INHERITS.md §Part 2).
        if (frontmatter.repos !== undefined) {
          if (typeof frontmatter.repos === "string") {
            errors.push(
              `${file}: repos must be a YAML list of strings; got string "${frontmatter.repos}". Use [${frontmatter.repos}] or a multi-line list.`,
            );
          } else if (!Array.isArray(frontmatter.repos)) {
            errors.push(`${file}: repos must be a list of strings.`);
          } else if (frontmatter.repos.length === 0) {
            errors.push(
              `${file}: repos must be absent (no restriction) or a non-empty list; an empty list makes the type unspawnable.`,
            );
          } else {
            for (const r of frontmatter.repos) {
              if (typeof r !== "string") {
                errors.push(`${file}: repos entries must be strings; got ${typeof r}.`);
                break;
              }
            }
          }
        }
      } catch (err) {
        errors.push(`${file}: failed to parse — ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch {
    // Types directory doesn't exist — that's fine, no files to validate
  }

  // Second pass: try to resolve every type's inheritance chain so cycles and
  // missing parents surface at startup rather than at spawn time. Layer files
  // (spawnable: false) are still attempted — a clean chain resolution for a
  // layer is harmless, and failure modes (e.g. layer with `inherits:`) are
  // already reported by the per-file pass above.
  for (const basename of seenBasenames) {
    try {
      await loadAgentType(basename);
    } catch (err) {
      errors.push(`${basename}.md: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return errors;
}
