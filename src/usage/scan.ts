import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { Database } from "bun:sqlite";
import type { Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { hostname } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readRegistryStrict, repoResolutionError, resolveRepo } from "../registry";
import { userHome } from "../home";
import { runtimeDir } from "../runtime-names";
import { isValidSessionId } from "../validation";
import { cleanMachineName, FALLBACK_MACHINE_NAME, readMachineName } from "../machine-name";
import { agentRoots, describeRepo, needsSavedPrompt, parseAgent, reviewWorkload, sessionIds } from "./agents";
import { AGENT_PARSER_VERSION, migrateUsageIndex, openUsageIndex, sessionParserVersion, SourceIndex, type SourceRow } from "./index";
import { initialState, parseLine, type ParserState } from "./parsers";
import { buildReport } from "./report";
import { asObject, emptyDiagnostics, type AgentObservation, type Diagnostics, type Harness } from "./types";
import { decompressZstd } from "./zstd";

export interface ScanOptions {
  repos: string[];
  since: string | null;
  timezone: string;
  roots: { harness: Harness; path: string }[];
  rescan: boolean;
  json: boolean;
}

export function defaultScanOptions(): ScanOptions {
  return { repos: [], since: null, timezone: "America/Chicago", roots: [], rescan: false, json: false };
}

export interface Warning {
  code: string;
  path: string;
  count?: number;
}

export interface FileCounts {
  new: number;
  updated: number;
  unchanged: number;
  unreadable: number;
  retained: number;
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function fingerprint(info: Stats): string {
  return JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]);
}

async function sidecarVersion(path: string): Promise<string> {
  try {
    return fingerprint(await stat(path));
  } catch (err) {
    return errorCode(err) ?? "unavailable";
  }
}

async function readSidecar(path: string, warnings: Warning[]): Promise<string | null> {
  try {
    return await Bun.file(path).text();
  } catch (err) {
    if (errorCode(err) !== "ENOENT") warnings.push({ code: "unreadable-sidecar", path });
    return null;
  }
}

function warnDiagnostics(path: string, diagnostics: Diagnostics, warnings: Warning[]): void {
  for (const [code, count] of Object.entries(diagnostics)) {
    if (count) warnings.push({ code, path, count });
  }
}

function skipped(index: SourceIndex, row: SourceRow, files: FileCounts, warnings: Warning[]): void {
  index.status(row.id, "available");
  files.unchanged++;
  if (row.parser_state && !(JSON.parse(row.parser_state) as ParserState).session.id) {
    warnings.push({ code: "missing-session-id", path: row.path });
  }
  warnDiagnostics(row.path, JSON.parse(row.diagnostics), warnings);
  warnings.push(...JSON.parse(row.source_warnings));
}

function failed(index: SourceIndex, row: SourceRow, files: FileCounts, warnings: Warning[], code: string): void {
  index.status(row.id, "unreadable");
  files.unreadable++;
  warnings.push({ code, path: row.path });
}

async function scanAgent(
  index: SourceIndex, row: SourceRow, archived: boolean, options: ScanOptions, files: FileCounts, warnings: Warning[],
): Promise<AgentObservation | undefined> {
  const folder = dirname(row.path);
  const retirementPath = join(folder, "retirement.json");
  const movedPath = join(folder, "moved.json");
  const promptPath = join(folder, "prompt.txt");
  let info: Stats;
  try {
    info = await stat(row.path);
    if (!info.isFile()) throw new Error("Not a file");
  } catch (err) {
    failed(index, row, files, warnings, errorCode(err) === "ENOENT" ? "missing-meta" : "unreadable-meta");
    return;
  }
  const metaVersion = fingerprint(info);
  const retirementVersion = archived ? await sidecarVersion(retirementPath) : "";
  // Written just after its archive, once its agent moved away: read with it.
  const movedVersion = archived ? await sidecarVersion(movedPath) : "";
  const sourceFingerprint = (promptVersion: string) => JSON.stringify([metaVersion, retirementVersion, promptVersion, movedVersion]);
  const promptVersion = row.uses_prompt ? await sidecarVersion(promptPath) : "";
  const retrySidecar = (JSON.parse(row.source_warnings) as Warning[]).some(item => item.code === "unreadable-sidecar");
  if (!options.rescan && row.status !== "unreadable" && row.parser_version === AGENT_PARSER_VERSION &&
      row.fingerprint === sourceFingerprint(promptVersion) && !retrySidecar) {
    skipped(index, row, files, warnings);
    return JSON.parse(row.agent!);
  }
  let meta: unknown;
  try {
    meta = await Bun.file(row.path).json();
  } catch (err) {
    failed(index, row, files, warnings, errorCode(err) ? "unreadable-meta" : "malformed-meta");
    return;
  }
  const object = asObject(meta);
  const sidecarWarnings: Warning[] = [];
  const usesPrompt = !!object && needsSavedPrompt(object);
  const newPromptVersion = usesPrompt ? await sidecarVersion(promptPath) : "";
  const prompt = usesPrompt ? await readSidecar(promptPath, sidecarWarnings) : null;
  const rawRetirement = archived ? await readSidecar(retirementPath, sidecarWarnings) : null;
  let manifest: unknown;
  if (rawRetirement !== null) {
    try {
      manifest = JSON.parse(rawRetirement);
    } catch {
      sidecarWarnings.push({ code: "malformed-retirement", path: retirementPath });
    }
  }
  let moved: unknown = null;
  const rawMoved = movedVersion ? await readSidecar(movedPath, sidecarWarnings) : null;
  if (rawMoved !== null) {
    try { moved = JSON.parse(rawMoved); } catch { sidecarWarnings.push({ code: "malformed-moved", path: movedPath }); }
  }
  const agent = parseAgent(meta, archived ? basename(folder) : null, manifest, prompt, moved);
  if (!agent) {
    failed(index, row, files, warnings, "unsupported-meta");
    return;
  }
  if (row.agent) {
    const old: AgentObservation = JSON.parse(row.agent);
    const sameGeneration = !old.createdAt || !agent.createdAt || old.createdAt.slice(0, 19) === agent.createdAt.slice(0, 19);
    const sameQueue = !old.queueKey || !agent.queueKey || old.queueKey === agent.queueKey;
    if (old.id === agent.id && sameGeneration && sameQueue) {
      const prior = new Map(sessionIds(old).filter(session => agent.sessions[session.harness] !== session.id)
        .map(session => [JSON.stringify(session), session]));
      if (prior.size) agent.sessionHistory = [...prior.values()];
      if (usesPrompt && !prompt && agent.role !== "coordinator") {
        agent.reviewWorkload ??= reviewWorkload(old);
      }
      if (archived && !agent.archivedAt && old.archiveTimeSource === "manifest") {
        agent.archivedAt = old.archivedAt;
        agent.archiveTimeSource = old.archiveTimeSource;
        agent.archiveTimePrecision = old.archiveTimePrecision;
        agent.archiveLocalTime = null;
      }
    } else {
      index.supersede(row.id);
      row = index.source(row.path, "agent", row.scope, row.machine, row.repo_path, false, row.repo_identity);
    }
  }
  warnings.push(...sidecarWarnings);
  index.commitSource(row.id, sourceFingerprint(newPromptVersion), `${info.dev}:${info.ino}`, info.size, 0, null,
    { agent, needsPrompt: usesPrompt, parserVersion: AGENT_PARSER_VERSION }, emptyDiagnostics(), sidecarWarnings);
  files[row.parser_version ? "updated" : "new"]++;
  return agent;
}

async function readBytes(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(data, offset, length - offset, start + offset);
    if (!bytesRead) throw Object.assign(new Error("Source changed while reading"), { code: "EIO" });
    offset += bytesRead;
  }
  return data;
}

async function hashPrefix(file: FileHandle, offset: number): Promise<Bun.CryptoHasher> {
  const hash = new Bun.CryptoHasher("sha256");
  for (let start = 0; start < offset;) {
    const chunk = await readBytes(file, start, Math.min(512 * 1024, offset - start));
    hash.update(chunk);
    start += chunk.length;
  }
  return hash;
}

async function* plainChunks(file: FileHandle, start: number, end: number): AsyncGenerator<Buffer> {
  for (let cursor = start; cursor < end;) {
    const chunk = await readBytes(file, cursor, Math.min(256 * 1024, end - cursor));
    yield chunk;
    cursor += chunk.length;
  }
}

async function completeLines(
  stream: AsyncIterable<Buffer>, offset: number, closed: boolean, hash: Bun.CryptoHasher | null, line: (value: string) => void,
): Promise<number> {
  let cursor = offset;
  let committed = offset;
  let chunks: Buffer[] = [];
  for await (const chunk of stream) {
    let start = 0;
    let newline = chunk.indexOf(10);
    while (newline !== -1) {
      const tail = chunk.subarray(start, newline);
      line(chunks.length ? Buffer.concat([...chunks, tail]).toString("utf8") : tail.toString("utf8"));
      if (hash) {
        for (const prior of chunks) hash.update(prior);
        hash.update(chunk.subarray(start, newline + 1));
      }
      chunks = [];
      committed = cursor + newline + 1;
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
    cursor += chunk.length;
  }
  if (closed && chunks.length) {
    const tail = Buffer.concat(chunks).toString("utf8");
    let complete = false;
    try { complete = !!asObject(JSON.parse(tail)); } catch { /* active partial records remain pending */ }
    if (complete) {
      line(tail);
      for (const chunk of chunks) hash?.update(chunk);
      return cursor;
    }
  }
  return committed;
}

async function scanSession(
  index: SourceIndex, row: SourceRow, harness: Harness, options: ScanOptions, files: FileCounts, warnings: Warning[],
  archiveSessionId?: string, rootOrigin?: { external: boolean; machine: string | null },
): Promise<void> {
  const previous = row;
  const compressed = harness === "codex" && row.path.endsWith(".jsonl.zst");
  let file: FileHandle;
  try {
    file = await open(row.path, "r");
  } catch {
    failed(index, row, files, warnings, "unreadable-session");
    return;
  }
  try {
    const info = await file.stat();
    const versionOf = (info: Stats) => archiveSessionId ? JSON.stringify([fingerprint(info), archiveSessionId]) : fingerprint(info);
    const version = versionOf(info);
    const identity = `${info.dev}:${info.ino}`;
    const parserVersion = sessionParserVersion(harness);
    const sameParser = !options.rescan && row.parser_version === parserVersion && row.status !== "unreadable";
    const differentRootOrigin = rootOrigin && rootOrigin.external !== !!row.external;
    // A touch can change the filesystem fingerprint after a root switch.
    // Keep the checkpoint's origin when its digest still covers the file.
    const sameObservedBytes = differentRootOrigin && version !== row.fingerprint && row.checkpoint !== null &&
      row.offset === info.size && row.checkpoint === (await hashPrefix(file, row.offset)).digest("hex");
    if (sameParser && (version === row.fingerprint || sameObservedBytes)) {
      skipped(index, row, files, warnings);
      return;
    }
    const originChanged = differentRootOrigin && version !== row.fingerprint && !sameObservedBytes;
    // A compressed source's fingerprint is reusable, but its decoded cursor cannot be resumed.
    const prefix = !originChanged && !archiveSessionId && !compressed && sameParser && row.parser_state && row.identity === identity && info.size > row.size
      ? await hashPrefix(file, row.offset) : null;
    const append = prefix !== null && row.checkpoint === prefix.copy().digest("hex");
    const hash = compressed ? null : append ? prefix : new Bun.CryptoHasher("sha256");
    const state: ParserState = append ? JSON.parse(row.parser_state!) :
      initialState(harness, compressed ? row.path.slice(0, -".zst".length) : row.path);
    if (archiveSessionId) state.session.id = harness === "codex" ? "" : archiveSessionId;
    const diagnostics: Diagnostics = append ? JSON.parse(row.diagnostics) : emptyDiagnostics();
    const previousState: ParserState | null = row.parser_state ? JSON.parse(row.parser_state) : null;
    index.db.exec("SAVEPOINT read_source");
    try {
      if (previousState && !append) {
        index.supersede(row.id);
        const origin = originChanged && rootOrigin ? rootOrigin : { machine: row.machine, external: !!row.external };
        row = index.source(row.path, harness, row.scope, origin.machine, row.repo_path, origin.external, row.repo_identity);
      }
      let valid = 0;
      const start = append ? row.offset : 0;
      const closed = !!archiveSessionId || compressed || (harness === "codex" && row.path.split("/").includes("archived_sessions"));
      const stream = compressed
        ? decompressZstd(info.size, (start, length) => readBytes(file, start, length))
        : plainChunks(file, start, info.size);
      const offset = await completeLines(stream, start, closed, hash, line => {
        const invalid = diagnostics.malformed + diagnostics.unsupported;
        for (const event of parseLine(harness, line, state, diagnostics, archiveSessionId)) index.event(row.id, event);
        if (state.checkpointKey) index.checkpoint(row.id, state.checkpointKey);
        if (line.trim() && invalid === diagnostics.malformed + diagnostics.unsupported) valid++;
      });
      if (archiveSessionId && valid && (state.session.id !== archiveSessionId ||
          (harness === "claude" && !state.archiveIdentitySeen))) {
        throw Object.assign(new Error("Archive session identity does not match metadata"), { code: "ARCHIVE_IDENTITY" });
      }
      if (!append && (archiveSessionId || previousState?.session.id) && (!valid || !state.session.id)) {
        warnDiagnostics(row.path, diagnostics, warnings);
        throw Object.assign(new Error("Replacement has no usable session records"), { code: "UNUSABLE_SESSION" });
      }
      const nextCheckpoint = hash?.digest("hex") ?? null;
      const after = await file.stat();
      if (after.size < info.size || (versionOf(after) !== version &&
          (nextCheckpoint === null || nextCheckpoint !== (await hashPrefix(file, offset)).digest("hex")))) {
        throw Object.assign(new Error("Source changed while reading"), { code: "EIO" });
      }
      // A relocated import with the same session identity is still the
      // imported history, even when a native root discovers it again.
      if (previous.external && !row.external && previousState?.session.id === state.session.id) {
        row = index.source(row.path, harness, row.scope, previous.machine, row.repo_path, true, row.repo_identity);
      }
      const replaces = previousState?.session.id === state.session.id && previous.external === row.external;
      const priorCost = replaces ? previousState?.claudeCost : undefined;
      if (priorCost && (!state.claudeCost || (priorCost.through ?? "") > (state.claudeCost.through ?? ""))) {
        state.claudeCost = priorCost;
      }
      index.commitSource(row.id, version, identity, info.size, compressed ? 0 : offset, nextCheckpoint,
        { state, parserVersion }, diagnostics);
      if (previousState && replaces) {
        index.replaceObservedEvents(previous, row.id, state.session.id);
      }
    } catch (err) {
      index.db.exec("ROLLBACK TO read_source");
      throw err;
    } finally {
      index.db.exec("RELEASE read_source");
    }
    files[previous.parser_version ? "updated" : "new"]++;
    if (!state.session.id) warnings.push({ code: "missing-session-id", path: row.path });
    warnDiagnostics(row.path, diagnostics, warnings);
  } catch (err) {
    const code = errorCode(err) ?? "";
    if (code === "ARCHIVE_IDENTITY") failed(index, previous, files, warnings, "unverified-archive-session");
    else if (code === "UNUSABLE_SESSION") failed(index, previous, files, warnings, "unusable-session");
    else if (["ENOENT", "EACCES", "EPERM", "EIO", "EISDIR", "ENOTDIR"].includes(code)) {
      failed(index, previous, files, warnings, "unreadable-session");
    } else throw err;
  } finally {
    await file.close();
  }
}

interface SessionRoot {
  harness: Harness;
  path: string;
  external: boolean;
  optional?: boolean;
}

function sessionRoots(options: ScanOptions): SessionRoot[] {
  const home = userHome();
  const codex = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(home, ".codex");
  const archive = join(codex, "archived_sessions");
  const explicitArchive = options.roots.some(root => root.harness === "codex" && root.path === archive);
  return [
    { harness: "claude", path: join(resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude")), "projects"), external: false },
    { harness: "codex", path: join(codex, "sessions"), external: false },
    { harness: "codex", path: archive, external: false, optional: !explicitArchive },
    { harness: "agy", path: join(home, ".gemini", "antigravity-cli", "brain"), external: false },
    ...options.roots.map(root => ({ ...root, external: true })),
  ];
}

async function scanRetainedTranscripts(
  index: SourceIndex, metadata: SourceRow, agent: AgentObservation | undefined, scope: string,
  seen: Set<string>, denied: string[], options: ScanOptions, files: FileCounts, warnings: Warning[],
): Promise<void> {
  const folder = dirname(metadata.path);
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      denied.push(folder);
      warnings.push({ code: "unreadable-root", path: folder });
    }
    return;
  }
  const sessionId = agent && (agent.transcriptSessionId ?? agent.sessions[agent.harness]);
  for (const entry of entries) {
    if (!entry.isFile() || (entry.name !== "transcript.jsonl" && entry.name !== "transcript.jsonl.zst")) continue;
    const path = join(folder, entry.name);
    if (!agent || !sessionId || !isValidSessionId(sessionId) || (entry.name.endsWith(".zst") && agent.harness !== "codex")) {
      files.unreadable++;
      warnings.push({ code: "unverified-archive-session", path });
      continue;
    }
    seen.add(path);
    const row = index.source(path, agent.harness, scope, metadata.machine, metadata.repo_path, false, metadata.repo_identity);
    await scanSession(index, row, agent.harness, options, files, warnings, sessionId);
  }
}

async function walkSessions(
  root: SessionRoot, path: string, visit: (path: string) => Promise<void>, warnings: Warning[], denied: string[], depth = 0,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (err) {
    const missing = errorCode(err) === "ENOENT";
    // agy conversations can exist before a transcript is produced.
    if (missing && (depth === 0 ? root.optional : root.harness === "agy")) return;
    warnings.push({ code: missing ? "missing-root" : "unreadable-root", path });
    if (!missing) denied.push(path);
    return;
  }
  for (const entry of entries) {
    const file = join(path, entry.name);
    if (root.harness === "agy") {
      if (depth === 0 && entry.isDirectory()) {
        await walkSessions(root, join(file, ".system_generated", "logs"), visit, warnings, denied, depth + 1);
      } else if (depth === 1 && entry.name === "transcript_full.jsonl" && entry.isFile()) {
        await visit(file);
      }
    } else if (entry.isDirectory() && entry.name !== "tool-results") {
      await walkSessions(root, file, visit, warnings, denied, depth + 1);
    } else if (entry.isFile() && (entry.name.endsWith(".jsonl") ||
        (root.harness === "codex" && entry.name.endsWith(".jsonl.zst")))) {
      await visit(file);
    }
  }
}

async function scanLmStudio(index: SourceIndex, machine: string, files: FileCounts, warnings: Warning[]): Promise<void> {
  const home = userHome();
  const alternate = await readSidecar(join(home, ".lmstudio-home-pointer"), warnings);
  const homes = new Set([join(home, ".lmstudio"), join(home, ".cache", "lm-studio")]);
  if (alternate && isAbsolute(alternate.trim())) homes.add(alternate.trim());
  for (const home of homes) {
    for (const { folder, kind, extension } of [
      { folder: "conversations", kind: "lmstudio-chat", extension: /\.json$/i },
      { folder: "server-logs", kind: "lmstudio-log", extension: /\.(?:log|txt|jsonl)$/i },
    ] as const) {
      const root = join(home, folder);
      const scope = `${kind}:${root}`;
      const seen = new Set<string>();
      const denied: string[] = [];
      const walk = async (path: string): Promise<void> => {
        let entries;
        try {
          entries = await readdir(path, { withFileTypes: true });
        } catch (err) {
          if (errorCode(err) !== "ENOENT") {
            denied.push(path);
            warnings.push({ code: "unreadable-inventory", path });
          }
          return;
        }
        for (const entry of entries) {
          const file = join(path, entry.name);
          if (entry.isDirectory()) {
            await walk(file);
          } else if (entry.isFile() && extension.test(entry.name)) {
            seen.add(file);
            const row = index.source(file, kind, scope, machine, null, false);
            let info: Stats;
            try {
              info = await stat(file);
            } catch {
              failed(index, row, files, warnings, "unreadable-inventory");
              continue;
            }
            const version = fingerprint(info);
            if (row.fingerprint === version) skipped(index, row, files, warnings);
            else {
              index.commitSource(row.id, version, `${info.dev}:${info.ino}`, info.size, 0, null, {}, emptyDiagnostics());
              files[row.parser_version ? "updated" : "new"]++;
            }
          }
        }
      };
      await walk(root);
      files.unreadable += index.markUnseen(scope, seen, denied);
    }
  }
}

async function scanAgyWorkspaces(index: SourceIndex, root: string, scope: string, warnings: Warning[]): Promise<void> {
  const path = join(dirname(root), "conversation_summaries.db");
  try {
    if (!(await stat(path)).isFile()) return;
  } catch (err) {
    if (errorCode(err) !== "ENOENT") warnings.push({ code: "unreadable-agy-summary", path });
    return;
  }
  type Summary = { conversation_id: string; workspace_uris: string; parent_conversation_id: string };
  const read = (db: Database) => {
    try {
      return db.query<Summary, []>(
        "SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries",
      ).all();
    } finally {
      db.close();
    }
  };
  let records: Summary[];
  try {
    try {
      records = read(new Database(path, { readonly: true }));
    } catch (err) {
      if (errorCode(err) !== "SQLITE_CANTOPEN") throw err;
      // SQLite cannot open a WAL database read-only if it needs to create
      // shared memory. Its checkpointed image still supplies older hints.
      const uri = pathToFileURL(path);
      uri.search = "mode=ro&immutable=1";
      records = read(new Database(uri.href, 0x01 | 0x40)); // READONLY | URI
    }
  } catch {
    warnings.push({ code: "unreadable-agy-summary", path });
    return;
  }
  const upsert = index.db.query(`
    INSERT INTO agy_conversations VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, conversation_id) DO UPDATE SET workspaces = excluded.workspaces, parent_id = excluded.parent_id
    WHERE excluded.workspaces != agy_conversations.workspaces OR excluded.parent_id IS NOT agy_conversations.parent_id
  `);
  for (const record of records) {
    const workspaces: string[] = [];
    try {
      const parsed: unknown = JSON.parse(record.workspace_uris);
      if (Array.isArray(parsed)) {
        for (const uri of parsed) if (typeof uri === "string" && uri.startsWith("file:")) workspaces.push(fileURLToPath(uri));
      }
    } catch {
      warnings.push({ code: "unsupported-agy-workspace", path });
    }
    if (upsert.run(scope, record.conversation_id, JSON.stringify(workspaces), record.parent_conversation_id || null).changes) {
      index.changed = true;
    }
  }
}

export async function scanUsage(options: ScanOptions, progress: (message: string) => void = () => {}) {
  const registry = await readRegistryStrict();
  const registered = new Set(registry.repos.map(repo => repo.path));
  const selected = new Set(options.repos.map(key => {
    const result = resolveRepo(key, registry.repos);
    if (!result.ok) throw new Error(repoResolutionError(key, result));
    return result.repo.path;
  }));
  const warnings: Warning[] = [];
  const files: FileCounts = { new: 0, updated: 0, unchanged: 0, unreadable: 0, retained: 0 };
  const machine = await readMachineName().catch(() => cleanMachineName(hostname().replace(/\.local$/i, "")) || FALLBACK_MACHINE_NAME);
  // The index has one local origin. Host and saved machine labels may change.
  const localSource = "local";
  const path = join(runtimeDir(userHome()), "usage", "index.sqlite");
  const db = await openUsageIndex(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const index = new SourceIndex(db);
      index.changed = migrateUsageIndex(db);
      for (const entry of registry.repos) {
        const repo = await describeRepo(entry);
        const repoId = index.saveRepo(repo, entry.name);
        if (selected.size && !selected.has(repo.path)) continue;
        progress(`Scanning agent metadata for ${repo.name}`);
        if (!repo.available) warnings.push({ code: "unavailable-repo", path: repo.path });
        let discovered = repo.available;
        for (const root of agentRoots(repo.path)) {
          const scope = `agent:${root.path}`;
          const archiveScope = `agent-transcript:${root.path}`;
          const seen = new Set<string>();
          const transcripts = new Set<string>();
          const deniedTranscripts: string[] = [];
          let entries;
          try {
            entries = await readdir(root.path, { withFileTypes: true });
          } catch (err) {
            const denied = errorCode(err) === "ENOENT" ? [] : [root.path];
            if (denied.length) {
              discovered = false;
              warnings.push({ code: "unreadable-root", path: root.path });
            }
            files.unreadable += index.markUnseen(scope, seen, denied);
            if (root.archived) files.unreadable += index.markUnseen(archiveScope, transcripts, denied);
            continue;
          }
          for (const folder of entries) {
            if (!folder.isDirectory()) continue;
            const path = join(root.path, folder.name, "meta.json");
            seen.add(path);
            const row = index.source(path, "agent", scope, localSource, repo.path, false, repoId);
            const agent = await scanAgent(index, row, root.archived, options, files, warnings);
            if (root.archived) {
              await scanRetainedTranscripts(index, row, agent, archiveScope, transcripts, deniedTranscripts, options, files, warnings);
            }
          }
          index.markUnseen(scope, seen);
          if (root.archived) files.unreadable += index.markUnseen(archiveScope, transcripts, deniedTranscripts);
        }
        index.repoScanned(repoId, discovered);
      }
      index.markUnregisteredRepos(registered);
      const roots = new Set<string>();
      const visited = new Set<string>();
      for (const root of sessionRoots(options)) {
        const scope = `${root.harness}:${root.path}`;
        if (roots.has(scope)) continue;
        roots.add(scope);
        progress(`Scanning ${root.harness} sessions in ${root.path}`);
        const seen = new Set<string>();
        const denied: string[] = [];
        if (root.harness === "agy") await scanAgyWorkspaces(index, root.path, scope, warnings);
        await walkSessions(root, root.path, async path => {
          seen.add(path);
          const key = `${root.harness}:${path}`;
          if (visited.has(key)) return;
          visited.add(key);
          const origin = { external: root.external, machine: root.external ? null : localSource };
          const row = index.source(path, root.harness, scope, origin.machine, null, origin.external);
          await scanSession(index, row, root.harness, options, files, warnings, undefined, origin);
        }, warnings, denied);
        files.unreadable += index.markUnseen(scope, seen, denied);
      }
      index.markUnscannedRoots(roots);
      await scanLmStudio(index, localSource, files, warnings);
      progress("Reconciling session ownership and usage");
      const report = await buildReport(db, {
        path, machine, localSource, registered, selected, options, files, warnings,
        changed: index.changed, completedAt: new Date().toISOString(),
      });
      db.query("INSERT INTO scan_runs(completed_at, options, file_counts, warnings) VALUES (?, ?, ?, ?)")
        .run(report.scan.completedAt, JSON.stringify(options), JSON.stringify(files), JSON.stringify(warnings));
      db.exec("COMMIT");
      return report;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.close();
  }
}
