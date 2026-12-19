import { readChildPids, readProcessCommands, readProcessCwds, type ProcessCwd } from "./process-table";
import * as runtimeNames from "./runtime-names";
/**
 * Shared agent lifecycle helpers used by multiple ib commands.
 * Mirrors the behavior of the ib bash script's teardown, archive,
 * kill, and utility functions.
 */

import { basename, join, dirname, resolve } from "path";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import {
  readdir,
  mkdir,
  mkdtemp,
  cp,
  rm,
  rename,
  appendFile,
  link,
  lstat,
  readlink,
  stat,
  symlink,
} from "fs/promises";
import { InjectionContext, SpawnContext, type SpawnResult } from "./types";
import {
  isValidAgentId,
  isValidTmuxSession,
  tmuxSessionTarget,
} from "./validation";
import {
  deleteAgentTransient,
  readAgentMeta,
  terminateProcess,
  type AgentMeta,
} from "./agents";
import { deleteAgentOutbox, agentOutboxDir } from "./outbox";
import { deleteClaudeRateLimits } from "./claude-rate-limits";
import { deleteClaudeContext } from "./claude-context";
import { addMember, pruneAgentFromAllTeams } from "./teams";
import { logWarning } from "./watch-log";
import { formatLogTimestamp } from "./log-timestamp";
import { withPinnedRegularFile } from "./pinned-directory";
import { archiveAgentTranscript } from "./agent-transcript";

/** Spawn context for agent lifecycle operations */
export const spawnCtx = new SpawnContext();

/** Prefer new retirements; the legacy namespace is consulted only if absent. */
export async function resolveRetainedHeadRef(
  repoPath: string,
  archiveKey: string,
  context: SpawnContext = spawnCtx,
): Promise<{ ref: string; gitHead: string }> {
  const refs = [runtimeNames.retiredHeadRef(archiveKey), runtimeNames.legacyRetiredHeadRef(archiveKey)];
  for (const ref of refs) {
    const result = await context.run(["git", "-C", repoPath, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (result.exitCode === 0) return { ref, gitHead: result.stdout.trim() };
    if (result.exitCode !== 1) {
      throw new Error(`Cannot resolve retained HEAD ${ref}: ${result.stderr.trim() || `git exited ${result.exitCode}`}`);
    }
  }
  throw new Error(`Retained HEAD not found: neither ${refs[0]} nor ${refs[1]}`);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Format a date as YYYYMMDD-HHMMSS for archive folder names */
function formatArchiveTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * A new archive key for `agentId`, from this machine's clock. Keys sort by
 * that local time, and rehire takes the newest: a moved archive gets one
 * here too (src/peers/move-agent.ts), not the other machine's.
 */
export function newArchiveKey(agentId: string, date: Date = new Date()): string {
  return `${formatArchiveTimestamp(date)}-${agentId}`;
}

export const RETIREMENT_PAYLOAD_DIR = ".retirement";
const RETIREMENT_MANIFEST_FILE = "retirement.json";
const WORKTREE_PATCH_FILE = "worktree.patch";
const UNTRACKED_DIR = "untracked";
const RUNTIME_DIR = "runtime";
export const PREPARED_RETIREMENT_FILE = "prepared-retirement.json";

export interface RetirementManifestV1 {
  version: 1;
  agentId: string;
  retiredAt: string;
  repoPath: string;
  archiveKey: string;
  worktree: boolean;
  gitHead: string | null;
  headRef: string | null;
  untrackedFiles: string[];
  prunedTeams: Array<{ team: string; id: string }>;
}

export interface PreparedRetirement {
  archiveKey: string;
  payloadDir: string;
  manifest: Omit<RetirementManifestV1, "prunedTeams">;
}

export interface RetiredAgentArchive {
  repoPath: string;
  archiveDir: string;
  archiveKey: string;
  meta: AgentMeta;
  manifest: RetirementManifestV1 | null;
}

function isGitObjectId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value);
}

function isSafeArchiveKey(value: unknown, agentId: string): value is string {
  return (
    typeof value === "string" &&
    value.endsWith(`-${agentId}`) &&
    /^\d{8}-\d{6}-[a-zA-Z0-9_-]+$/.test(value)
  );
}

/** Validate a path stored in a retirement manifest before filesystem use. */
export function isSafeRetirementRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  const parts = value.split(/[\\/]/);
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

export function parseRetirementManifest(
  value: unknown,
  expectedAgentId?: string,
): RetirementManifestV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) return null;
  if (typeof raw.agentId !== "string" || !isValidAgentId(raw.agentId)) return null;
  if (expectedAgentId !== undefined && raw.agentId !== expectedAgentId) return null;
  if (typeof raw.retiredAt !== "string" || Number.isNaN(Date.parse(raw.retiredAt))) return null;
  if (typeof raw.repoPath !== "string" || raw.repoPath.length === 0) return null;
  if (!isSafeArchiveKey(raw.archiveKey, raw.agentId)) return null;
  if (typeof raw.worktree !== "boolean") return null;
  if (raw.worktree) {
    if (!isGitObjectId(raw.gitHead)) return null;
    if (
      typeof raw.headRef !== "string" ||
      !runtimeNames.isRetiredHeadRef(raw.headRef, raw.archiveKey)
    ) return null;
  } else if (raw.gitHead !== null || raw.headRef !== null) {
    return null;
  }
  if (
    !Array.isArray(raw.untrackedFiles) ||
    !raw.untrackedFiles.every(isSafeRetirementRelativePath)
  ) return null;
  if (
    !Array.isArray(raw.prunedTeams) ||
    !raw.prunedTeams.every((entry) => (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { team?: unknown }).team === "string" &&
      (entry as { id?: unknown }).id === raw.agentId
    ))
  ) return null;
  return raw as unknown as RetirementManifestV1;
}

async function runRawBytes(
  cmd: string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<{ stdout: Uint8Array; stderr: string; exitCode: number }> {
  options.signal?.throwIfAborted();
  const proc = spawnCtx.runner(cmd, { stdout: "pipe", stderr: "pipe", ...(options.env && { env: options.env }) });
  const stop = () => proc.kill?.("SIGKILL");
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).bytes(),
      new Response(proc.stderr).text(),
    ]);
    return { stdout, stderr, exitCode: await proc.exited };
  } finally { options.signal?.removeEventListener("abort", stop); }
}

async function copySnapshotEntry(source: string, destination: string): Promise<void> {
  const sourceStat = await lstat(source);
  await mkdir(dirname(destination), { recursive: true });
  if (sourceStat.isSymbolicLink()) {
    const target = await readlink(source);
    await symlink(target, destination);
    return;
  }
  if (!sourceStat.isFile()) {
    throw new Error(`unsupported untracked file type: ${source}`);
  }
  await cp(source, destination, {
    dereference: false,
    preserveTimestamps: true,
  });
}

/**
 * Capture every recoverable bit of an agent before teardown mutates it.
 *
 * Worktree agents retain their exact HEAD through a hidden ref, a binary patch
 * for tracked changes, and copies of non-ignored untracked files. The payload
 * stays under the agent directory until archiveAgent moves it into the final
 * timestamped archive.
 */
/** The agent-directory files a retirement copies when they are there; each must be a regular file. */
const RETIREMENT_RUNTIME_FILES = ["agent.log", "prompt.txt", "start.sh", "exit-check.sh"] as const;

/**
 * Retirement's own refusal of a file it copies that is not a regular file
 * (a symlink, say), checked read-only with its rules and in its words, or
 * null. A move check runs it; `prepareAgentRetirement` checks the same files.
 */
export async function retirementFileProblem(agentDir: string, worktreePath: string): Promise<string | null> {
  const regular = (path: string) => lstat(path).then(info => info.isFile(), () => false);
  const present = (path: string) => Bun.file(path).exists().catch(() => false);
  if (!await regular(join(agentDir, "meta.json"))) return "agent meta.json is not a regular file";
  for (const fileName of RETIREMENT_RUNTIME_FILES) {
    const source = join(agentDir, fileName);
    if (await present(source) && !await regular(source)) return `${fileName} is not a regular file`;
  }
  const coordinatorSettings = join(agentDir, ".claude", "settings.local.json");
  if (await present(coordinatorSettings) && !await regular(coordinatorSettings)) return "coordinator settings.local.json is not a regular file";
  const worktreeSettings = join(worktreePath, ".claude", "settings.local.json");
  if (await present(worktreeSettings) && !await regular(worktreeSettings)) return "worktree settings.local.json is not a regular file";
  return null;
}

/**
 * Whether an unfinished retirement left its payload in `agentDir`. Its
 * recovery state blocks every later retirement until it is resolved
 * (`prepareAgentRetirement`); a move check reports it.
 */
export async function hasUnfinishedRetirement(agentDir: string): Promise<boolean> {
  return lstat(join(agentDir, RETIREMENT_PAYLOAD_DIR)).then(() => true, () => false);
}

/**
 * Each untracked, non-ignored path a retirement snapshots from the worktree,
 * checked as a retirement checks it (valid UTF-8 names, no path or symlink
 * that leads out of the worktree) and then handed to `visit` with its full
 * path, one at a time: a retirement copies each entry right after checking
 * it. Throws what a retirement would throw. A move check runs it read-only,
 * with its own `visit`, `signal` (which also stops git) and git `env`.
 */
export async function visitRetirementUntracked(
  worktreePath: string,
  visit: (relativePath: string, source: string) => Promise<void>,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<void> {
  const untrackedResult = await runRawBytes([
    "git", "-C", worktreePath, "ls-files", "--others", "--exclude-standard", "-z",
  ], options);
  if (untrackedResult.exitCode !== 0) {
    throw new Error(untrackedResult.stderr.trim() || "could not enumerate untracked files");
  }
  let untrackedOutput: string;
  try {
    untrackedOutput = new TextDecoder("utf-8", { fatal: true }).decode(
      untrackedResult.stdout,
    );
  } catch {
    throw new Error(
      "untracked filenames must be valid UTF-8 to create a recoverable retirement",
    );
  }
  for (const relativePath of untrackedOutput.split("\0")) {
    if (!relativePath) continue;
    options.signal?.throwIfAborted();
    if (!isSafeRetirementRelativePath(relativePath)) {
      throw new Error(`unsafe untracked path reported by git: ${JSON.stringify(relativePath)}`);
    }
    const source = resolve(worktreePath, relativePath);
    if (source !== worktreePath && !source.startsWith(worktreePath + "/")) {
      throw new Error(`untracked path escapes worktree: ${relativePath}`);
    }
    const sourceStat = await lstat(source);
    if (sourceStat.isSymbolicLink()) {
      const target = await readlink(source);
      const resolvedTarget = resolve(dirname(source), target);
      if (
        (resolvedTarget !== worktreePath &&
          !resolvedTarget.startsWith(worktreePath + "/"))
      ) {
        throw new Error(`untracked symlink escapes worktree: ${relativePath}`);
      }
    }
    await visit(relativePath, source);
  }
}

export async function prepareAgentRetirement(
  repoPath: string,
  agentId: string,
  agentDir: string,
  worktree: boolean,
): Promise<PreparedRetirement> {
  if (!isValidAgentId(agentId)) {
    throw new Error(`invalid agent id: ${agentId}`);
  }

  const archiveKey = newArchiveKey(agentId);
  const archivePath = join(runtimeNames.runtimeDir(repoPath), "archive", archiveKey);
  if (await lstat(archivePath).then(() => true).catch(() => false)) {
    throw new Error(`retirement archive already exists: ${archiveKey}`);
  }

  const payloadDir = join(agentDir, RETIREMENT_PAYLOAD_DIR);
  if (await lstat(payloadDir).then(() => true).catch(() => false)) {
    const pending = await Bun.file(
      join(payloadDir, PREPARED_RETIREMENT_FILE),
    ).json().catch(() => null) as Record<string, unknown> | null;
    const retainedRef =
      typeof pending?.headRef === "string"
        ? ` and retained ref ${pending.headRef}`
        : "";
    throw new Error(
      `unfinished retirement payload already exists: ${payloadDir}${retainedRef}. ` +
      `Preserve or remove that recovery state before retrying, or use ` +
      `'ib nuke ${agentId}' to discard the agent`,
    );
  }
  await mkdir(payloadDir);

  let headRef: string | null = null;
  try {
    const runtimeDir = join(payloadDir, RUNTIME_DIR);
    await mkdir(runtimeDir, { recursive: true });
    const metaSource = join(agentDir, "meta.json");
    if (!(await lstat(metaSource)).isFile()) {
      throw new Error("agent meta.json is not a regular file");
    }
    await cp(metaSource, join(runtimeDir, "meta.json"));
    for (const fileName of RETIREMENT_RUNTIME_FILES) {
      const source = join(agentDir, fileName);
      if (await Bun.file(source).exists().catch(() => false)) {
        if (!(await lstat(source)).isFile()) {
          throw new Error(`${fileName} is not a regular file`);
        }
        await cp(source, join(runtimeDir, fileName));
      }
    }
    const coordinatorSettings = join(agentDir, ".claude", "settings.local.json");
    if (await Bun.file(coordinatorSettings).exists().catch(() => false)) {
      if (!(await lstat(coordinatorSettings)).isFile()) {
        throw new Error("coordinator settings.local.json is not a regular file");
      }
      await mkdir(join(runtimeDir, ".claude"), { recursive: true });
      await cp(
        coordinatorSettings,
        join(runtimeDir, ".claude", "settings.local.json"),
      );
    }

    let gitHead: string | null = null;
    const untrackedFiles: string[] = [];

    if (worktree) {
      const worktreePath = join(agentDir, "repo");
      const worktreeExists = await lstat(worktreePath)
        .then((value) => value.isDirectory())
        .catch(() => false);
      if (!worktreeExists) {
        throw new Error(`agent worktree is missing: ${worktreePath}`);
      }

      const worktreeSettings = join(worktreePath, ".claude", "settings.local.json");
      if (await Bun.file(worktreeSettings).exists().catch(() => false)) {
        if (!(await lstat(worktreeSettings)).isFile()) {
          throw new Error("worktree settings.local.json is not a regular file");
        }
        await cp(worktreeSettings, join(runtimeDir, "settings.local.json"));
      }

      const headResult = await spawnCtx.run(["git", "-C", worktreePath, "rev-parse", "HEAD"]);
      if (headResult.exitCode !== 0 || !isGitObjectId(headResult.stdout)) {
        throw new Error(headResult.stderr || "could not resolve agent worktree HEAD");
      }
      gitHead = headResult.stdout;

      const patchResult = await runRawBytes([
        "git", "-C", worktreePath, "diff", "--binary", "--full-index", "HEAD", "--",
      ]);
      if (patchResult.exitCode !== 0) {
        throw new Error(patchResult.stderr.trim() || "could not snapshot tracked worktree changes");
      }
      await Bun.write(join(payloadDir, WORKTREE_PATCH_FILE), patchResult.stdout);

      await visitRetirementUntracked(worktreePath, async (relativePath, source) => {
        await copySnapshotEntry(
          source,
          join(payloadDir, UNTRACKED_DIR, relativePath),
        );
        untrackedFiles.push(relativePath);
      });

      headRef = runtimeNames.retiredHeadRef(archiveKey);
      const refResult = await spawnCtx.run([
        "git", "-C", repoPath, "update-ref", headRef, gitHead,
      ]);
      if (refResult.exitCode !== 0) {
        throw new Error(refResult.stderr || `could not retain agent HEAD at ${headRef}`);
      }
    }

    const manifest = {
      version: 1 as const,
      agentId,
      retiredAt: new Date().toISOString(),
      repoPath,
      archiveKey,
      worktree,
      gitHead,
      headRef,
      untrackedFiles,
    };
    await Bun.write(
      join(payloadDir, PREPARED_RETIREMENT_FILE),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    return {
      archiveKey,
      payloadDir,
      manifest,
    };
  } catch (err) {
    if (headRef) {
      await spawnCtx.run(["git", "-C", repoPath, "update-ref", "-d", headRef]).catch(() => {});
    }
    await rm(payloadDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function cleanupPreparedRetirement(
  repoPath: string,
  prepared: PreparedRetirement,
): Promise<void> {
  if (prepared.manifest.headRef) {
    await deleteUnpublishedHead(repoPath, prepared.archiveKey, prepared.manifest.headRef);
  }
  await rm(prepared.payloadDir, { recursive: true, force: true }).catch(() => {});
}

/** A retirement's archive written while the agent stays as it is ({@link snapshotAgentArchive}). */
export interface AgentArchiveSnapshot {
  archiveKey: string;
  manifest: RetirementManifestV1;
  /** Removes the retained HEAD ref and the prepared payload in the agent's folder. */
  release(): Promise<void>;
}

/**
 * A retirement's archive of agent `agentId` (with its own worktree), written
 * into `folder` while the agent itself stays as it is: a move sends it, and
 * retires the agent only once it landed (SPEC §20.4 "Moving an agent"). The
 * same preparation a retirement makes, and the files it publishes from it:
 * the metadata and runtime files, the worktree's settings, the pane's
 * scrollback (`output.log`), the patch of the tracked changes, the untracked
 * files and the manifest (no team pruned). Its HEAD stays at the manifest's
 * `headRef` until `release`. Nothing else changes: no team is pruned and no
 * queue is touched.
 */
export async function snapshotAgentArchive(
  repoPath: string,
  agentId: string,
  agentDir: string,
  folder: string,
): Promise<AgentArchiveSnapshot> {
  const prepared = await prepareAgentRetirement(repoPath, agentId, agentDir, true);
  const release = () => cleanupPreparedRetirement(repoPath, prepared);
  try {
    await mkdir(folder, { recursive: true });
    const runtimeDir = join(prepared.payloadDir, RUNTIME_DIR);
    for (const fileName of ["meta.json", ...RETIREMENT_RUNTIME_FILES, "settings.local.json"]) {
      const source = join(runtimeDir, fileName);
      if (await Bun.file(source).exists().catch(() => false)) await cp(source, join(folder, fileName));
    }
    const output = join(agentDir, "output.log");
    if ((await lstat(output).catch(() => null))?.isFile()) await cp(output, join(folder, "output.log"));
    await cp(join(prepared.payloadDir, WORKTREE_PATCH_FILE), join(folder, WORKTREE_PATCH_FILE));
    for (const path of prepared.manifest.untrackedFiles) {
      await copySnapshotEntry(join(prepared.payloadDir, UNTRACKED_DIR, path), join(folder, UNTRACKED_DIR, path));
    }
    const manifest: RetirementManifestV1 = { ...prepared.manifest, prunedTeams: [] };
    await Bun.write(join(folder, RETIREMENT_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
    return { archiveKey: prepared.archiveKey, manifest, release };
  } catch (err) {
    await release().catch(() => {});
    throw err;
  }
}

async function deleteUnpublishedHead(repoPath: string, archiveKey: string, headRef: string): Promise<void> {
  const manifest = join(runtimeNames.archiveDir(repoPath), archiveKey, RETIREMENT_MANIFEST_FILE);
  try {
    await lstat(manifest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await spawnCtx.run(["git", "-C", repoPath, "update-ref", "-d", headRef]).catch(() => {});
    }
  }
}

/** Scan timestamped archive folders and resolve immutable exact agent IDs. */
export async function findRetiredAgentArchives(
  repoPath: string,
  agentId: string,
): Promise<RetiredAgentArchive[]> {
  if (!isValidAgentId(agentId)) return [];
  const archiveRoot = runtimeNames.archiveDir(repoPath);
  const entries = await readdir(archiveRoot, { withFileTypes: true }).catch(() => []);
  const matches: RetiredAgentArchive[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const archiveDir = join(archiveRoot, entry.name);
    const { meta } = await readAgentMeta(archiveDir);
    if (!meta || meta.id !== agentId) continue;
    const rawManifest = await Bun.file(join(archiveDir, RETIREMENT_MANIFEST_FILE))
      .json()
      .catch(() => null);
    const parsedManifest = parseRetirementManifest(rawManifest, agentId);
    matches.push({
      repoPath,
      archiveDir,
      archiveKey: entry.name,
      meta,
      manifest:
        parsedManifest?.archiveKey === entry.name ? parsedManifest : null,
    });
  }
  return matches.sort((a, b) => b.archiveKey.localeCompare(a.archiveKey));
}

// ── logAgent ─────────────────────────────────────────────────────────────────

/**
 * Append a timestamped line to an agent's agent.log.
 * Format: [YYYY-MM-DD HH:MM:SS] message
 * Only writes if the agent directory exists.
 */
export async function logAgent(agentDir: string, message: string, pinned = false): Promise<void> {
  try {
    const logFile = join(agentDir, "agent.log");
    const line = `[${formatLogTimestamp()}] ${message}\n`;
    if (pinned) await withPinnedRegularFile(logFile, file => file.appendFile(line), true);
    else await appendFile(logFile, line);
  } catch { /* agent dir may not exist */ }
}

// ── logSpawn ─────────────────────────────────────────────────────────────────

/** Log a spawn event to the spawnee and (if detected) spawner agent.log, tagged distinctly. */
export async function logSpawn(
  spawneeDir: string,
  spawnerDir: string | null,
  spawneeId: string,
  message: string,
): Promise<void> {
  await Promise.all([
    logAgent(spawneeDir, `[spawn] ${message}`),
    spawnerDir ? logAgent(spawnerDir, `[spawn child=${spawneeId}] ${message}`) : Promise.resolve(),
  ]);
}

// ── removeAgentQuestions ─────────────────────────────────────────────────────

/**
 * Remove entries for the given agent from .itsybitsy/user-questions.json.
 */
export async function removeAgentQuestions(repoPath: string, agentId: string): Promise<void> {
  const questionsPath = runtimeNames.userQuestionsFile(repoPath);
  try {
    const file = Bun.file(questionsPath);
    if (!(await file.exists())) return;
    const data = await file.json();
    if (!data || !Array.isArray(data.questions)) return;
    data.questions = data.questions.filter(
      (q: { agent?: string }) => q.agent !== agentId
    );
    await Bun.write(questionsPath, JSON.stringify(data, null, 2));
  } catch { /* ignore — file may not exist or be malformed */ }
}

// ── killAgentProcess ─────────────────────────────────────────────────────────

export interface KillAgentMeta {
  claude_pid?: string;
}

/** Optional log-enrichment context for {@link killAgentProcess}. Threaded
 *  through to {@link terminateProcess} so the resulting `[terminate]` line
 *  carries agent/repo provenance. All callers SHOULD pass this when known —
 *  the optional shape is purely for backward compatibility with the test
 *  surface that already exercises the function without an agent.
 */
export interface KillAgentLogContext {
  agentId?: string;
  repoName?: string;
}

/**
 * Kill the Claude process for an agent.
 *
 * Strategy 1: tmux list-panes pane_pid -> find a child whose command contains claude
 * Strategy 2: claude_pid from meta
 *
 * Delegates the SIGTERM → wait → SIGKILL escalation to the canonical
 * {@link terminateProcess} funnel in src/agents.ts, which writes a
 * `[terminate] label=claude …` line to watch.log per call and uses the
 * EPERM-aware liveness probe (so a sandboxed view of an unsignal-able PID is
 * not misread as already-dead, the bug that originally motivated this
 * refactor).
 *
 * Returns true if the process was killed (or was already dead), false if no
 * PID could be resolved or the kill failed.
 */
export async function killAgentProcess(
  tmuxSession: string,
  meta: KillAgentMeta,
  logCtx: KillAgentLogContext = {}
): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    logWarning(`[agent-lifecycle] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }

  let pid: string | null = null;

  // Strategy 1: Dynamic lookup from tmux
  const hasSession = await spawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
  if (hasSession.exitCode === 0) {
    const paneResult = await spawnCtx.run([
      "tmux", "list-panes", "-t", tmuxSessionTarget(tmuxSession), "-F", "#{pane_pid}",
    ]);
    if (paneResult.exitCode === 0 && paneResult.stdout) {
      const panePid = paneResult.stdout.split("\n")[0]!.trim();
      if (panePid) {
        const child = (await lifecycleChildPidsCtx.fn(Number(panePid)))[0];
        if (child !== undefined) {
          pid = String(child);
        }
      }
    }
  }

  // Strategy 2: Fallback to meta.json PID
  if (!pid && meta.claude_pid && meta.claude_pid !== "null") {
    pid = meta.claude_pid;
  }

  if (!pid) return false;

  const numPid = parseInt(pid, 10);
  if (isNaN(numPid)) return false;

  const result = await terminateProcess({
    pid: numPid,
    label: "claude",
    agentId: logCtx.agentId,
    repoName: logCtx.repoName,
    tmuxSession,
  });
  return result.killed;
}

// ── captureTmuxOutputToFile ──────────────────────────────────────────────────

/**
 * Capture tmux pane output and write it to a file.
 * Equivalent to: tmux capture-pane -t <session> -p -S - > outputPath
 */
export async function captureTmuxOutputToFile(
  tmuxSession: string,
  outputPath: string
): Promise<boolean> {
  if (!isValidTmuxSession(tmuxSession)) {
    logWarning(`[agent-lifecycle] Invalid tmux session name: ${tmuxSession}`);
    return false;
  }
  try {
    const proc = spawnCtx.runner(
      ["tmux", "capture-pane", "-t", tmuxSessionTarget(tmuxSession), "-p", "-S", "-"],
      { stdout: "pipe", stderr: "pipe" }
    );
    const raw = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return false;
    await Bun.write(outputPath, raw);
    return true;
  } catch { /* expected: tmux session doesn't exist or permission error */
    return false;
  }
}

// ── archiveAgent ─────────────────────────────────────────────────────────────

/**
 * Result of {@link archiveAgent}. Carries BOTH the historical archive-folder
 * path (`null` when there were no artifacts to archive) AND the set of
 * `(team, removed-agent-id)` pairs this agent was pruned from at teardown
 * (§16.5). The leave-notice fan-out lives in the `ib-commands.ts` command layer,
 * which threads `prunedTeams` up to decide who to notify; `archiveAgent` itself
 * emits NO notice and only performs the membership write.
 */
export interface ArchiveAgentResult {
  warnings: string[];
  /** Archive folder path, or null if there were no artifacts to archive. */
  archivePath: string | null;
  /** `(team, id)` pairs this agent was pruned from (empty if it was in no team). */
  prunedTeams: Array<{ team: string; id: string }>;
}

interface ArchiveAgentOptions {
  preparedRetirement?: PreparedRetirement;
  transcriptCheckout?: string;
  keepOperationMarker?: boolean;
  afterPublish?: () => Promise<void>;
}

async function transferArchiveFile(source: string, destination: string, staging: boolean): Promise<void> {
  if (staging) {
    await cp(source, destination);
    return;
  }
  try {
    await rename(source, destination);
  } catch {
    try {
      await cp(source, destination);
      await rm(source);
    } catch { /* historical artifacts are best-effort */ }
  }
}

/**
 * Archive agent artifacts to .itsybitsy/archive/YYYYMMDD-HHMMSS-<id>/.
 * Recoverable archives stage copies before publication. Historical archives
 * move output.log and settings.local.json when present.
 *
 * Also performs the EAGER team-membership prune (§16.5): the agent's id is
 * removed from every team it belonged to, including when there are no
 * artifacts. The command layer uses the returned memberships to notify teams.
 */
export async function archiveAgent(
  repoPath: string,
  agentId: string,
  agentDir: string,
  options: ArchiveAgentOptions = {},
): Promise<ArchiveAgentResult> {
  const { preparedRetirement } = options;
  const archiveDir = runtimeNames.archiveDir(repoPath);
  const archiveKey =
    preparedRetirement?.archiveKey ?? `${formatArchiveTimestamp()}-${agentId}`;
  const archivePath = join(archiveDir, archiveKey);
  if (!preparedRetirement) {
    return writeAgentArchive(repoPath, agentId, agentDir, archivePath, archivePath, options);
  }

  await mkdir(archiveDir, { recursive: true });
  // Keep incomplete archives out of discovery and retain the source files
  // until the archive has been published.
  const stagingFolder = await mkdtemp(join(runtimeNames.runtimeDir(repoPath), ".archive-"));
  try {
    return await writeAgentArchive(repoPath, agentId, agentDir, stagingFolder, archivePath, options);
  } finally {
    await rm(stagingFolder, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeAgentArchive(
  repoPath: string,
  agentId: string,
  agentDir: string,
  archiveFolder: string,
  archivePath: string,
  { preparedRetirement, transcriptCheckout, keepOperationMarker, afterPublish }: ArchiveAgentOptions,
): Promise<ArchiveAgentResult> {
  // With recovery data, wait until the files are staged before pruning teams.
  let prunedTeams = preparedRetirement ? [] : await pruneAgentFromAllTeams(agentId);

  // Check if there's anything to archive
  const hasOutput = await Bun.file(join(agentDir, "output.log")).exists().catch(() => false);
  const hasLog = await Bun.file(join(agentDir, "agent.log")).exists().catch(() => false);
  const hasMeta = await Bun.file(join(agentDir, "meta.json")).exists().catch(() => false);

  // Teardown without a recovery payload discards the retained ref from an
  // interrupted close. Retire and closing merge pass their prepared payloads.
  if (!preparedRetirement) {
    const pending = await Bun.file(
      join(agentDir, RETIREMENT_PAYLOAD_DIR, PREPARED_RETIREMENT_FILE),
    ).json().catch(() => null) as Record<string, unknown> | null;
    const pendingArchiveKey = pending?.archiveKey;
    const pendingHeadRef = pending?.headRef;
    if (
      isSafeArchiveKey(pendingArchiveKey, agentId) &&
      runtimeNames.isRetiredHeadRef(pendingHeadRef, pendingArchiveKey)
    ) {
      await deleteUnpublishedHead(repoPath, pendingArchiveKey, pendingHeadRef);
    }
  }

  const warnings: string[] = [];
  const live = await readAgentMeta(agentDir);
  let identity = live;
  if (!live.meta && preparedRetirement) {
    const snapshot = await readAgentMeta(join(preparedRetirement.payloadDir, RUNTIME_DIR));
    // A missing snapshot adds no information about the live metadata.
    if (!snapshot.missing) identity = snapshot;
  }
  let queueDir: string | undefined;
  try {
    if (!identity.meta) throw new Error(identity.error ?? "No readable agent metadata");
    queueDir = agentOutboxDir({ id: agentId, meta: identity.meta });
  } catch (err) {
    warnings.push(`Warning: skipped queue cleanup for '${agentId}': ${(err as Error).message}`);
  }
  if (!hasOutput && !hasLog && live.missing && !preparedRetirement) {
    return { archivePath: null, prunedTeams, warnings };
  }
  await mkdir(archiveFolder, { recursive: true });

  if (identity.meta && transcriptCheckout) {
    try {
      await archiveAgentTranscript(identity.meta, transcriptCheckout, archiveFolder, transcriptCheckout === repoPath);
    } catch (err) {
      const warning = `Warning: could not archive transcript for '${agentId}': ${(err as Error).message}`;
      warnings.push(warning);
      await logAgent(agentDir, warning, true);
    }
  }

  if (hasOutput) {
    await transferArchiveFile(join(agentDir, "output.log"), join(archiveFolder, "output.log"), !!preparedRetirement);
  }

  // agent.log — copy
  if (hasLog) {
    try {
      await cp(join(agentDir, "agent.log"), join(archiveFolder, "agent.log"));
    } catch { /* ignore */ }
  }

  // meta.json — copy
  if (hasMeta && identity === live) {
    try {
      await cp(join(agentDir, "meta.json"), join(archiveFolder, "meta.json"));
    } catch { /* ignore */ }
  }

  for (const fileName of ["prompt.txt", "start.sh", "exit-check.sh"]) {
    const source = join(agentDir, fileName);
    if (await Bun.file(source).exists().catch(() => false)) {
      await cp(source, join(archiveFolder, fileName));
    }
  }

  // Coordinators keep isolated settings in the agent directory.
  try {
    await readdir(join(agentDir, ".claude"));
    await cp(join(agentDir, ".claude"), join(archiveFolder, ".claude"), {
      recursive: true,
    });
  } catch { /* absent for ordinary agents */ }

  // Recoverable worktrees use the settings captured from the checkout. A
  // previous teardown attempt may have left a stale copy in the agent dir.
  const settingsSource = preparedRetirement?.manifest.worktree
    ? transcriptCheckout
      ? join(transcriptCheckout, ".claude", "settings.local.json")
      : join(preparedRetirement.payloadDir, RUNTIME_DIR, "settings.local.json")
    : join(agentDir, "settings.local.json");
  if (await Bun.file(settingsSource).exists().catch(() => false)) {
    if (preparedRetirement && !(await lstat(settingsSource)).isFile()) {
      throw new Error(`settings.local.json is not a regular file: ${settingsSource}`);
    }
    await transferArchiveFile(settingsSource, join(archiveFolder, "settings.local.json"), !!preparedRetirement);
  }

  // debug-logs/ — copy recursive (use readdir to check existence; Bun.file().exists() doesn't work on dirs)
  try {
    const debugLogsDir = join(agentDir, "debug-logs");
    await readdir(debugLogsDir);
    await cp(debugLogsDir, join(archiveFolder, "debug-logs"), { recursive: true });
  } catch { /* dir doesn't exist or copy failed */ }

  if (preparedRetirement) {
    const runtimeDir = join(preparedRetirement.payloadDir, RUNTIME_DIR);
    for (const fileName of [
      "meta.json",
      "agent.log",
      "prompt.txt",
      "start.sh",
      "exit-check.sh",
    ]) {
      const source = join(runtimeDir, fileName);
      const destination = join(archiveFolder, fileName);
      if (
        !(await Bun.file(destination).exists().catch(() => false)) &&
        await Bun.file(source).exists().catch(() => false)
      ) {
        await cp(source, destination);
      }
    }
    const coordinatorSettings = join(runtimeDir, ".claude", "settings.local.json");
    const archivedCoordinatorSettings = join(
      archiveFolder,
      ".claude",
      "settings.local.json",
    );
    if (
      !(await Bun.file(archivedCoordinatorSettings).exists().catch(() => false)) &&
      await Bun.file(coordinatorSettings).exists().catch(() => false)
    ) {
      await mkdir(join(archiveFolder, ".claude"), { recursive: true });
      await cp(coordinatorSettings, archivedCoordinatorSettings);
    }

    const patchSource = join(preparedRetirement.payloadDir, WORKTREE_PATCH_FILE);
    if (preparedRetirement.manifest.worktree) {
      await cp(patchSource, join(archiveFolder, WORKTREE_PATCH_FILE));
    }
    for (const path of preparedRetirement.manifest.untrackedFiles) {
      await copySnapshotEntry(
        join(preparedRetirement.payloadDir, UNTRACKED_DIR, path),
        join(archiveFolder, UNTRACKED_DIR, path),
      );
    }

    let published = false;
    try {
      prunedTeams = await pruneAgentFromAllTeams(agentId, async (removed) => {
        const manifest: RetirementManifestV1 = { ...preparedRetirement.manifest, prunedTeams: [...removed] };
        await Bun.write(join(archiveFolder, RETIREMENT_MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
        await rename(archiveFolder, archivePath);
        published = true;
      });
      await afterPublish?.();
    } catch (err) {
      if (!published) throw err;
      // A failed helper response can leave the seal removed. Keep the
      // published archive and its ref, and restore the live roster if pruned.
      const restorationErrors: string[] = [];
      for (const { team, id } of prunedTeams) {
        await addMember(team, id).catch((error) => {
          restorationErrors.push(`Could not restore '${id}' to team '${team}': ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const detail = err instanceof Error ? err.message : String(err);
      const { headRef } = preparedRetirement.manifest;
      const saved = `Recovery archive saved at ${archivePath}${headRef ? ` (retained HEAD ${headRef})` : ""}.`;
      throw new Error([`${detail}. ${saved} Retry the close after resolving the error.`, ...restorationErrors].join("\n"));
    }
    await rm(preparedRetirement.payloadDir, { recursive: true, force: true }).catch((err) => {
      warnings.push(`Warning: could not remove prepared archive ${preparedRetirement.payloadDir}: ${err.message}`);
    });
  }

  // Closing merge holds the marker until worktree and branch removal finish.
  if (!keepOperationMarker) await deleteAgentTransient(agentDir);

  // The outbox queue + its lock are runtime delivery state — no historical
  // value, so delete (not archive) alongside meta.transient.json. Any
  // not-yet-delivered messages are intentionally dropped: the agent is being
  // torn down, so there is no live tmux session to deliver to. The outbox
  // now lives under the CENTRAL coordinator-home root (agentOutboxDir), not
  // beside meta.json in the per-worktree agent dir; deleteAgentOutbox also
  // removes the per-agent outbox subdir. The statusline's Claude
  // rate-limit record lives in the same folder and must go first, or the
  // rmdir fails and the folder stays for good.
  if (queueDir) {
    warnings.push(...await deleteClaudeRateLimits(queueDir));
    warnings.push(...await deleteClaudeContext(queueDir));
    warnings.push(...await deleteAgentOutbox(queueDir));
  }

  return { archivePath, prunedTeams, warnings };
}

// ── teardownAgent ────────────────────────────────────────────────────────────

/** Let a pending push's open log handle reach the archive while retaining
 * the live path until removal. Keep the archive snapshot if linking fails. */
async function linkArchivedAgentLog(agentDir: string, archivePath: string): Promise<boolean> {
  const liveLog = join(agentDir, "agent.log");
  if (!(await lstat(liveLog).catch(() => null))?.isFile()) return false;
  const staging = join(archivePath, `.agent.log.${crypto.randomUUID()}`);
  try {
    await link(liveLog, staging);
    try {
      await rename(staging, join(archivePath, "agent.log"));
      return true;
    } finally {
      // rename can be a no-op when both archive names already share an inode.
      await rm(staging, { force: true }).catch(() => {});
    }
  } catch {
    return false;
  }
}

/** Surface cleanup failures after the agent's artifacts have been archived. */
export async function removeArchivedAgentDirectory(
  agentDir: string,
  archivePath: string | null,
): Promise<{ logLinked: boolean; warning?: string }> {
  const logLinked = !!archivePath && await linkArchivedAgentLog(agentDir, archivePath);
  try {
    await rm(agentDir, { recursive: true, force: true });
  } catch (err) {
    const warning = `Warning: could not remove agent directory ${agentDir}: ${err instanceof Error ? err.message : String(err)}`;
    return { logLinked, warning };
  }
  return { logLinked };
}

export interface TeardownMeta {
  tmux_session: string;
  claude_pid?: string;
  sandbox_proxy_pid?: number;
}

let sandboxProxyKillFn = (pid: number): void => { process.kill(pid, "SIGTERM"); };

export function setSandboxProxyKillForTesting(fn: (pid: number) => void): void {
  sandboxProxyKillFn = fn;
}

export function resetSandboxProxyKillForTesting(): void {
  sandboxProxyKillFn = (pid) => { process.kill(pid, "SIGTERM"); };
}

/**
 * Full teardown of an agent:
 * 1. Log the action
 * 2. Capture tmux output before killing
 * 3. Kill Claude process
 * 4. Kill tmux session
 * 5. Copy settings.local.json from worktree
 * 6. Publish the recovery archive, if prepared
 * 7. Remove git worktree and branch
 * 8. Archive historical artifacts for teardown without a recovery payload
 * 9. Remove agent directory
 */
export async function teardownAgent(
  repoPath: string,
  agentId: string,
  agentDir: string,
  meta: TeardownMeta,
  logMsg: string = "Agent killed",
  preparedRetirement?: PreparedRetirement,
  beforeRemove?: () => Promise<void>,
): Promise<{ ok: boolean; prunedTeams: Array<{ team: string; id: string }>; warnings: string[] }> {
  const tmuxSession = meta.tmux_session;

  if (!isValidTmuxSession(tmuxSession)) {
    // §16.5 makes the eager team prune UNCONDITIONAL. archiveAgent (which
    // normally runs the prune) is skipped on this early-return path, so prune
    // here directly — otherwise an agent with a corrupt tmux_session would be
    // silently left in its teams until a later lazy prune self-healed it.
    const prunedTeams = await pruneAgentFromAllTeams(agentId);
    logWarning(`[agent-lifecycle] Invalid tmux session name in meta for agent ${agentId}: ${tmuxSession}`);
    return { ok: false, prunedTeams, warnings: [] };
  }

  // 1. Log
  await logAgent(agentDir, logMsg);

  // 2. Capture tmux output
  const hasSession = await spawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
  if (hasSession.exitCode === 0) {
    await captureTmuxOutputToFile(tmuxSession, join(agentDir, "output.log"));
  }

  // 3. Kill Claude process
  const killed = await killAgentProcess(tmuxSession, meta, { agentId });
  if (killed) {
    await logAgent(agentDir, "Terminated Claude process");
  }

  // The proxy is deliberately outside Claude's Seatbelt profile and process
  // group. Tear it down explicitly; start.sh's EXIT trap is the natural-exit
  // backstop, while this covers retire/pause/nuke and abrupt pane loss.
  const proxyPids = new Set<number>();
  if (typeof meta.sandbox_proxy_pid === "number") proxyPids.add(meta.sandbox_proxy_pid);
  try {
    const pidText = (await Bun.file(join(agentDir, "sandbox-proxy.pid")).text()).trim();
    if (/^[1-9][0-9]*$/.test(pidText)) proxyPids.add(Number(pidText));
  } catch { /* no proxy pid file */ }
  for (const pid of proxyPids) {
    try { sandboxProxyKillFn(pid); } catch { /* already exited */ }
  }
  if (proxyPids.size > 0) await logAgent(agentDir, "Terminated sandbox proxy");

  // 4. Kill tmux session
  const hasSession2 = await spawnCtx.run(["tmux", "has-session", "-t", tmuxSessionTarget(tmuxSession)]);
  if (hasSession2.exitCode === 0) {
    await spawnCtx.run(["tmux", "kill-session", "-t", tmuxSessionTarget(tmuxSession)]);
    await logAgent(agentDir, "Killed tmux session");
  }

  // 5. Historical archives move settings from the agent directory after the
  // worktree is gone. Recoverable archives read the checkout directly.
  if (!preparedRetirement) {
    const settingsPath = join(agentDir, "repo", ".claude", "settings.local.json");
    try {
      if (await Bun.file(settingsPath).exists()) {
        const content = await Bun.file(settingsPath).text();
        await Bun.write(join(agentDir, "settings.local.json"), content);
      }
    } catch { /* ignore */ }
  }

  // D5 teardown (SPEC-ANTIGRAVITY-CLI.md): drop the worktree from agy's
  // trustedWorkspaces BEFORE it is removed (so realpath still resolves). The
  // helper reads meta.model and is a no-op — and never throws — for
  // claude/codex agents, so teardown can't fail on it.
  try {
    const { untrustAgyWorkspaceForTeardown } = await import("./agy-spawn");
    await untrustAgyWorkspaceForTeardown(agentDir, join(agentDir, "repo"));
  } catch {
    /* a module-load failure must never abort a teardown */
  }

  const repoDir = join(agentDir, "repo");
  const entries = await readdir(repoDir).catch(() => null);
  const transcriptCheckout = preparedRetirement
    ? (entries !== null || preparedRetirement.manifest.worktree ? repoDir : repoPath)
    : undefined;
  const archive = () => archiveAgent(repoPath, agentId, agentDir, { preparedRetirement, transcriptCheckout });
  // Publish recoverable archives while the worktree still exists, including
  // when staging the payload runs out of space.
  let recoveryArchive: ArchiveAgentResult | undefined;
  if (preparedRetirement) {
    try {
      recoveryArchive = await archive();
    } catch (err) {
      return {
        ok: false,
        prunedTeams: [],
        warnings: [`Could not archive agent '${agentId}': ${err instanceof Error ? err.message : String(err)}`],
      };
    }
  }

  // 7. Remove git worktree and branch
  try {
    if (entries !== null) {
      const result = await spawnCtx.run([
        "git", "-C", repoPath, "worktree", "remove", repoDir, "--force",
      ]);
      if (result.exitCode !== 0) {
        await rm(repoDir, { recursive: true, force: true });
      }
      const branchResult = await spawnCtx.run(["git", "-C", repoPath, "branch", "-D", `agent/${agentId}`]);
      if (branchResult.exitCode === 0) {
        await logAgent(agentDir, `Deleted branch agent/${agentId}`);
      }
    }
  } catch { /* ignore */ }

  // 8. Archive — also performs the eager team-membership prune (§16.5) and
  // returns the pruned (team, id) pairs, which we thread up to the command
  // layer so it can fan out the leave notice.
  const { archivePath, prunedTeams, warnings } = recoveryArchive ?? await archive();

  // 9. Finish external lifecycle cleanup while agentDir/meta still exist. A
  // checked seal deletion uses this boundary so failure leaves a retryable
  // stopped/archive state instead of silently orphaning protected state.
  if (beforeRemove) await beforeRemove();

  // 10. Remove agent directory
  const { warning } = await removeArchivedAgentDirectory(agentDir, archivePath);
  if (warning) warnings.push(warning);
  return { ok: !warning, prunedTeams, warnings };
}

// ── scanAndKillOrphans ───────────────────────────────────────────────────────

/** Separate seams so the test preload can keep orphan scans away from live PIDs. */
export const orphanScanSpawnCtx = new SpawnContext();
export const orphanScanProcessCtx = new InjectionContext(() => readProcessCommands(true));
export const lifecycleChildPidsCtx = new InjectionContext((parent: number) => readChildPids(parent, "claude", spawnCtx.runner));

/**
 * Whether a command line is a `bun test` run: argv[0]'s basename is `bun` and
 * the first argument is `test`. the command line joins argv with spaces, so it is
 * split on whitespace. Only the bun process itself matches: not a claude
 * process whose prompt mentions "bun test", and not a `bash -c "bun test"`
 * wrapper, which exits on its own once its bun child dies.
 */
export function isBunTestCommand(command: string): boolean {
  const [argv0, firstArg] = command.trim().split(/\s+/);
  return argv0 !== undefined && basename(argv0) === "bun" && firstArg === "test";
}

/**
 * The claude rule: a cwd inside an agent directory that no longer exists.
 * Returns the kill reason, or null to leave the process alone.
 */
async function claudeOrphanReason(cwd: string): Promise<string | null> {
  // Safety check 1: Must contain "/.itsybitsy/agents/"
  if (runtimeNames.firstAgentsMarker(cwd) === -1) return null;
  // Safety check 2: Extract agent dir and verify it doesn't exist
  const match = runtimeNames.matchAgentPrefix(cwd);
  if (!match) return null;
  try {
    await readdir(match[1]!);
    return null; // Dir exists — not an orphan
  } catch {
    return "agent-dir-deleted";
  }
}

/**
 * The `bun test` rule: the cwd directory no longer exists, anywhere on disk.
 * A path that exists but is not the same directory (another inode than the
 * process's cwd, as for an agent re-created under the same name, or not a
 * directory at all) counts as gone. Any other stat failure (EACCES, say)
 * leaves the process alone. Returns the kill reason, or null.
 */
async function bunTestOrphanReason(cwd: ProcessCwd): Promise<string | null> {
  let info;
  try {
    info = await stat(cwd.path, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "bun-test-cwd-deleted" : null;
  }
  if (!info.isDirectory()) return "bun-test-cwd-replaced";
  if (cwd.inode !== null && info.ino !== cwd.inode) return "bun-test-cwd-replaced";
  return null;
}

/**
 * Find orphaned processes and kill them through {@link terminateProcess}
 * (SIGTERM, then SIGKILL after the grace period). Two rules use one process
 * snapshot and its readable command lines:
 *
 *  - a command line containing `claude` (the match `pgrep -f claude` made)
 *    whose cwd is inside a deleted agent directory → `agent-dir-deleted`;
 *  - a `bun test` process ({@link isBunTestCommand}) whose cwd directory no
 *    longer exists anywhere on disk → `bun-test-cwd-deleted`, or whose cwd
 *    path now names another directory → `bun-test-cwd-replaced`.
 *
 * The claude rule is tried first. On macOS, one lsof call reads the cwd and its
 * inode for every candidate PID, and a cwd name lsof printed escaped
 * leaves the process alone; elsewhere,
 * /proc/<pid>/cwd is read per PID.
 * The scan is process-wide: it reads no repo or agents directory of its own.
 * Returns count of killed orphans.
 */
export async function scanAndKillOrphans(): Promise<number> {
  const candidates = (await orphanScanProcessCtx.fn())
    .map(({ pid, command }) => ({ pid, claude: command.includes("claude"), bunTest: isBunTestCommand(command) }))
    .filter((c) => c.claude || c.bunTest);
  if (candidates.length === 0) return 0;

  const readCwd = await readProcessCwds(candidates.map(c => c.pid), orphanScanSpawnCtx.runner);
  let killedCount = 0;
  for (const candidate of candidates) {
    const cwd = await readCwd(candidate.pid);
    if (!cwd?.path) continue;

    const reason =
      (candidate.claude ? await claudeOrphanReason(cwd.path) : null) ??
      (candidate.bunTest ? await bunTestOrphanReason(cwd) : null);
    if (!reason) continue;

    // Kill the orphan via the canonical funnel — extract the agent id from
    // the cwd path so the watch.log line carries provenance.
    const agentPath = runtimeNames.matchAgentPrefix(cwd.path)?.[1];
    const orphanAgentId = agentPath?.match(/\/agents\/([^/]+)$/)?.[1];
    const result = await terminateProcess({
      pid: candidate.pid,
      label: "lifecycle-orphan",
      agentId: orphanAgentId,
      reason,
    });
    if (result.killed && result.outcome !== "not-alive") killedCount++;
  }

  return killedCount;
}

// ── getDescendantsRecursive ──────────────────────────────────────────────────

/**
 * Depth-first descendant collection.
 * Returns all descendants including the manager itself as first element.
 * Each agent is listed once: `meta.manager` can form a cycle (or name the
 * agent itself), which the Agents tab draws (SPEC §20.5) and so lets `!` and
 * `r` reach; the walk stops at an agent it already listed.
 */
export async function getDescendantsRecursive(
  agentsDir: string,
  managerId: string,
  listed: Set<string> = new Set(),
): Promise<string[]> {
  listed.add(managerId);
  const result: string[] = [managerId];

  let entries: string[];
  try {
    const dirEntries = await readdir(agentsDir, { withFileTypes: true });
    entries = dirEntries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return result;
  }

  for (const entry of entries) {
    const metaPath = join(agentsDir, entry, "meta.json");
    try {
      const file = Bun.file(metaPath);
      if (!(await file.exists())) continue;
      const meta = await file.json();
      if (meta.manager === managerId && !listed.has(entry)) {
        const children = await getDescendantsRecursive(agentsDir, entry, listed);
        result.push(...children);
      }
    } catch { /* skip malformed meta */ }
  }

  return result;
}

// ── isRunningAsAgent ─────────────────────────────────────────────────────────

/**
 * Check if we're running inside an agent context.
 * True if cwd matches agent worktree path pattern
 * OR if inside an itsybitsy tmux session.
 */
export async function isRunningAsAgent(cwd?: string): Promise<boolean> {
  const dir = cwd ?? process.cwd();

  // Primary check: worktree path pattern
  if (runtimeNames.AGENT_WORKTREE_PATTERN.test(dir)) {
    return true;
  }

  // Secondary check: ib-spawned tmux session name
  if (process.env.TMUX) {
    try {
      const result = await spawnCtx.run(["tmux", "display-message", "-p", "#{session_name}"]);
      if (result.exitCode === 0 && runtimeNames.isAgentTmuxSession(result.stdout)) {
        return true;
      }
    } catch { /* ignore */ }
  }

  return false;
}

// ── resolveGitRoot ───────────────────────────────────────────────────────────

async function readGitPipe(
  stream: ReadableStream<Uint8Array> | null,
  readers: ReadableStreamDefaultReader<Uint8Array>[],
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  readers.push(reader);
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function runGitRootQuery(repoPath: string, flags: string[], signal?: AbortSignal) {
  const deadline = Promise.withResolvers<never>();
  const onAbort = () => deadline.reject(signal?.reason);
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let proc: SpawnResult | undefined;
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", onAbort);
    proc = spawnCtx.runner(
      ["git", "-C", repoPath, "rev-parse", ...flags],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const [exitCode, stdout] = await Promise.race([
      Promise.all([proc.exited, readGitPipe(proc.stdout, readers), readGitPipe(proc.stderr, readers)]),
      deadline.promise,
    ]);
    return { exitCode, stdout };
  } catch (err) {
    // A wrapper's descendants can hold the pipes open after the wrapper dies.
    for (const reader of readers) void reader.cancel().catch(() => {});
    try { proc?.kill?.("SIGKILL"); } catch { /* the child may have already exited */ }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Resolve the main repository root, including from inside a linked worktree. */
export async function resolveGitRoot(repoPath: string, signal?: AbortSignal): Promise<string | null> {
  const query = (...flags: string[]) => runGitRootQuery(repoPath, flags, signal);
  try {
    const combined = await query("--git-common-dir", "--git-dir", "--show-toplevel");
    if (combined.exitCode === 0) {
      const fields = combined.stdout.replace(/\n$/, "").split("\n");
      const [commonDir, gitDir, topLevel] = fields.map((field) => field.trim());
      if (fields.length === 3 && commonDir && gitDir && topLevel) {
        return commonDir === ".git" || commonDir === gitDir ? topLevel : dirname(resolve(repoPath, commonDir));
      }
    }

    // A path can contain a newline, and --show-toplevel can fail inside a
    // worktree's admin directory even when its common directory is usable.
    const common = await query("--git-common-dir");
    if (common.exitCode === 0) {
      const commonDir = common.stdout.trim();
      const gitDir = await query("--git-dir");
      if (commonDir !== ".git" && commonDir !== gitDir.stdout.trim()) return dirname(resolve(repoPath, commonDir));
    }
    const top = await query("--show-toplevel");
    return top.exitCode === 0 ? top.stdout.trim() : null;
  } catch {
    return null;
  }
}

// ── Exported for testing ─────────────────────────────────────────────────────

/** @internal Exposed for testing only */
export { formatLogTimestamp as _formatTimestamp, formatArchiveTimestamp as _formatArchiveTimestamp };
