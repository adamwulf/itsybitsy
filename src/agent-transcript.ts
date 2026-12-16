import { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import { createWriteStream, type BigIntStats } from "fs";
import type { FileHandle } from "fs/promises";
import { readdir, rename, rm } from "fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
import { isCodexBackedCli, metadataCli } from "./agent-cli";
import { mutateAgentMeta, type AgentMeta } from "./agents";
import { encodeClaudeProjectPath } from "./claude-project-name";
import { userHome } from "./home";
import { readBoundedRegularFile, withPinnedDirectory, withPinnedRegularFile } from "./pinned-directory";
import { canonicalizeSandboxPath } from "./sandbox";
import { decompressZstd } from "./usage/zstd";
import { isValidSessionId } from "./validation";

function isSessionId(id: unknown): id is string {
  return typeof id === "string" && isValidSessionId(id);
}

/** Remember the harness's latest report without changing the ID used for resume. */
export async function recordAgentTranscript(agentDir: string, sessionId: unknown, path?: unknown, sqliteHome?: string): Promise<void> {
  if (!isSessionId(sessionId)) return;
  await mutateAgentMeta(agentDir, meta => {
    const previous = meta.transcript as AgentMeta["transcript"];
    const sameSession = previous?.sessionId === sessionId;
    const reportedPath = typeof path === "string" && isAbsolute(path) && !path.includes("\0") ? path : previous?.path;
    const reportedSqliteHome = sqliteHome === undefined ? previous?.sqliteHome : sqliteHome || undefined;
    if (sameSession && previous.path === reportedPath && previous.sqliteHome === reportedSqliteHome) return null;
    meta.transcript = { sessionId, path: reportedPath, sqliteHome: reportedSqliteHome };
  });
}

export async function recordResumedTranscript(agentDir: string, resumedId: string): Promise<void> {
  await mutateAgentMeta(agentDir, meta => {
    const observed = meta.transcript as AgentMeta["transcript"];
    if (!observed || observed.sessionId === resumedId) return null;
    meta.transcript = { ...observed, sessionId: resumedId };
  });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function rolloutName(name: string, id?: string): string | undefined {
  const match = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]+)(?:_[0-9a-f-]+)?\.jsonl(?:\.zst)?$/i.exec(name);
  if (match && (id === undefined || match[1] === id)) return name.replace(/\.zst$/, "");
}

const CODEX_DATE_PARTS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

function reportedCodexHome(path: unknown, id?: string): string | undefined {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || path.includes("\0") ||
      !rolloutName(basename(path), id)) return;
  let parent = dirname(path);
  if (basename(parent) === "archived_sessions") return dirname(parent);
  for (const part of [...CODEX_DATE_PARTS].reverse()) {
    if (!part.test(basename(parent))) return;
    parent = dirname(parent);
  }
  if (basename(parent) === "sessions") return dirname(parent);
}

async function findCodexRollout(root: string, id: string, dateParts: RegExp[]): Promise<string | undefined> {
  let latest: { path: string; name: string } | undefined;
  async function visit(directory: string, depth: number): Promise<void> {
    const entries = await withPinnedDirectory(directory, false, path => readdir(path, { withFileTypes: true }))
      .catch(error => { if (isMissing(error)) return []; throw error; });
    const datePart = dateParts[depth];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (datePart && entry.isDirectory() && datePart.test(entry.name)) {
        await visit(path, depth + 1);
      } else if (!datePart) {
        // Reverting a thread creates a new timestamped rollout with the same
        // thread ID. Prefer the newest revision and the plain file of that revision.
        const name = rolloutName(entry.name, id);
        if (name && (!latest || name > latest.name || (name === latest.name && latest.path.endsWith(".zst")))) {
          latest = { path, name };
        }
      }
    }
  }
  await visit(root, 0);
  return latest?.path;
}

async function verifyCodexWorkspace(file: FileHandle, size: number, source: string, id: string, checkout: string): Promise<void> {
  const limit = 1024 * 1024;
  const read = async (start: number, length: number) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  };
  const stream = source.endsWith(".zst") ? decompressZstd(size, read) : [await read(0, Math.min(size, limit + 1))];
  const chunks: Buffer[] = [];
  let length = 0;
  let finished = false;
  for await (const chunk of stream) {
    // Drain compressed data so Bun closes the decoder cleanly, keeping only the first line.
    if (finished) continue;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const newline = bytes.indexOf(10);
    const part = newline === -1 ? bytes : bytes.subarray(0, newline);
    length += part.length;
    if (length <= limit) chunks.push(part);
    finished = newline !== -1 || length > limit;
  }
  if (length > limit) throw new Error("Codex rollout session metadata exceeds the read limit");
  let record;
  try {
    record = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Unreadable Codex rollout session metadata");
  }
  const cwd = record?.payload?.cwd;
  if (record?.type !== "session_meta" || (record.payload?.id ?? record.payload?.session_id) !== id ||
      typeof cwd !== "string" || !isAbsolute(cwd) || canonicalizeSandboxPath(cwd) !== checkout) {
    throw new Error("Codex rollout does not belong to the agent checkout");
  }
}

/** Read only the live rollout named by the session hook, with its identity
 * verified before exposing its contents to a watchdog. */
export async function withLiveCodexRollout<T>(
  transcript: AgentMeta["transcript"], checkout: string,
  use: (file: FileHandle, info: BigIntStats, verify: () => Promise<void>) => Promise<T>,
): Promise<T | undefined> {
  const id = transcript?.sessionId;
  const path = transcript?.path;
  if (!isSessionId(id) || !path?.endsWith(".jsonl") || basename(dirname(path)) === "archived_sessions") return;
  const reportedHome = reportedCodexHome(path, id);
  const codexHome = canonicalizeSandboxPath(resolve(process.env.CODEX_HOME || join(userHome(), ".codex")));
  if (!reportedHome || canonicalizeSandboxPath(reportedHome) !== codexHome) return;
  return withPinnedDirectory(dirname(path), false, parent =>
    withPinnedRegularFile(join(parent, basename(path)), (file, info) =>
      use(file, info, () => verifyCodexWorkspace(file, Number(info.size), path, id, canonicalizeSandboxPath(checkout)))));
}

async function queryNativeStore<Row>(store: string, filename: string, sql: string, id: string): Promise<Row | null> {
  return withPinnedDirectory(store, false, directory => {
    const path = join(directory, filename);
    return withPinnedRegularFile(path, async () => {
      // READONLY | NOFOLLOW. Use the name within the pinned directory so SQLite
      // can read the WAL when the harness has not checkpointed the summary yet.
      const db = new Database(path, 0x00000001 | 0x01000000);
      try {
        return db.query<Row, [string]>(sql).get(id);
      } finally {
        db.close();
      }
    });
  });
}

async function codexSqliteHome(home: string, observed: unknown): Promise<string> {
  const configured = await withPinnedDirectory(home, false, async dir => {
    const config = await readBoundedRegularFile(join(dir, "config.toml"), 1024 * 1024);
    const parsed = Bun.TOML.parse(config.text);
    return "sqlite_home" in parsed ? parsed.sqlite_home : undefined;
  }).catch(() => undefined);
  if (typeof configured === "string" && configured.trim() && !configured.includes("\0")) {
    return resolve(home, configured);
  }
  return typeof observed === "string" && isAbsolute(observed) && !observed.includes("\0") ? observed : home;
}

async function verifyAgyWorkspace(store: string, id: string, checkout: string): Promise<void> {
  const record = await queryNativeStore<{ workspace_uris: string }>(store, "conversation_summaries.db",
    "SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?", id);
  const uris: unknown = JSON.parse(record?.workspace_uris ?? "[]");
  if (!Array.isArray(uris) || !uris.some(uri => typeof uri === "string" && uri.startsWith("file:") &&
      canonicalizeSandboxPath(fileURLToPath(uri)) === checkout)) {
    throw new Error("Antigravity conversation does not belong to the agent checkout");
  }
}

/**
 * Open a harness transcript through pinned directories, so an archive request
 * cannot follow a link from the harness store to an unrelated file, and run
 * `use` on it. False when it is not there; any other failure throws.
 */
async function withTranscriptSource(source: string, use: (file: FileHandle, size: number) => Promise<void>): Promise<boolean> {
  let sourceOpened = false;
  try {
    await withPinnedDirectory(dirname(source), false, sourceDir =>
      withPinnedRegularFile(join(sourceDir, basename(source)), async (file, info) => {
        sourceOpened = true;
        await use(file, Number(info.size));
      }));
    return true;
  } catch (error) {
    if (!sourceOpened && isMissing(error)) return false;
    throw error;
  }
}

/** Copy a transcript opened by {@link withTranscriptSource}. Publish only a complete copy. */
function copyTranscript(source: string, archiveFolder: string,
  verify: (file: FileHandle, size: number) => Promise<void>,
): Promise<boolean> {
  return withTranscriptSource(source, async (file, size) => {
    await verify(file, size);
    await withPinnedDirectory(archiveFolder, false, async archiveDir => {
      const name = source.endsWith(".zst") ? "transcript.jsonl.zst" : "transcript.jsonl";
      const temp = join(archiveDir, `.transcript-${randomUUID()}`);
      try {
        await pipeline(file.createReadStream({ start: 0, autoClose: false }), createWriteStream(temp, { flags: "wx", mode: 0o600 }));
        await rename(temp, join(archiveDir, name));
      } finally {
        await rm(temp, { force: true });
      }
    });
  });
}

/**
 * Where Claude keeps session `id` of the agent checkout, in the order the
 * archive tries them: the hook-reported path when it is one of them, then the
 * project folders of the canonical and the given checkout path.
 */
function claudeTranscriptPaths(id: string, reportedPath: string | undefined, checkout: string,
  canonicalCheckout = canonicalizeSandboxPath(checkout)): string[] {
  const home = resolve(process.env.CLAUDE_CONFIG_DIR || join(userHome(), ".claude"));
  const paths = [...new Set([canonicalCheckout, checkout])]
    .map(path => join(home, "projects", encodeClaudeProjectPath(path), `${id}.jsonl`));
  return reportedPath && paths.includes(reportedPath)
    ? [reportedPath, ...paths.filter(path => path !== reportedPath)]
    : paths;
}

/**
 * The transcript of the Claude session a rehire would resume (`session_id`),
 * where the archive looks for it and opened as the archive opens it: the
 * first of {@link claudeTranscriptPaths} that is there, or undefined when the
 * agent is not a Claude agent, has no session id, or none is there. Any other
 * failure to open one throws, as it would fail the archive's copy. A move
 * check (src/peers/move-check.ts) uses it to see that the session can travel.
 * After `/clear` the hook-reported session can be a newer one than the one
 * rehire resumes; the reported path then names another file and is not used.
 */
export async function findClaudeTranscript(meta: AgentMeta, checkout: string): Promise<string | undefined> {
  if (metadataCli(meta.model) !== "claude" || !isSessionId(meta.session_id)) return undefined;
  const reported = meta.transcript?.sessionId === meta.session_id ? meta.transcript.path : undefined;
  for (const path of claudeTranscriptPaths(meta.session_id, reported, checkout)) {
    if (await withTranscriptSource(path, async () => {})) return path;
  }
  return undefined;
}

export async function archiveAgentTranscript(
  meta: AgentMeta, checkout: string, archiveFolder: string, sharedCheckout: boolean,
): Promise<void> {
  const cli = metadataCli(meta.model);
  const reported = meta.transcript;
  const resumeId = cli === "claude" ? meta.session_id : cli === "agy" ? meta.agy_conversation_id : meta.codex_session_id;
  const id = isSessionId(reported?.sessionId) ? reported.sessionId : resumeId;
  if (!cli || !isSessionId(id)) return;
  const copy = (source: string, verify?: (file: FileHandle, size: number) => Promise<void>) =>
    copyTranscript(source, archiveFolder, async (file, size) => {
      // Refuse an existing shared-checkout transcript before reading it. The
      // checkout alone cannot distinguish the operator's session from the agent's.
      if (sharedCheckout) throw new Error("shared checkout has no verified transcript identity");
      await verify?.(file, size);
    });
  const canonicalCheckout = canonicalizeSandboxPath(checkout);
  if (cli === "claude") {
    for (const path of claudeTranscriptPaths(id, reported?.path, checkout, canonicalCheckout)) {
      if (await copy(path)) return;
    }
  } else if (cli === "agy") {
    const store = join(userHome(), ".gemini", "antigravity-cli");
    const path = join(store, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    await copy(path, () => verifyAgyWorkspace(store, id, canonicalCheckout));
  } else if (isCodexBackedCli(cli)) {
    // The launch and closing processes can have different CODEX_HOME values.
    // Infer the launch store from the native path shape, then corroborate the
    // selected file against the session metadata and agent checkout.
    const configuredHome = resolve(process.env.CODEX_HOME || join(userHome(), ".codex"));
    const homes = new Set([reportedCodexHome(reported?.path) ?? configuredHome, configuredHome]);
    for (const home of homes) {
      // The index identifies the current revision even when its local-time
      // filename sorts before an earlier one. Older installations use the scan.
      const entry = await queryNativeStore<{ rollout_path: string }>(await codexSqliteHome(home, reported?.sqliteHome), "state_5.sqlite",
        "SELECT rollout_path FROM threads WHERE id = ?", id).catch(() => null);
      const indexed = entry?.rollout_path;
      if (indexed && reportedCodexHome(indexed, id) === home) {
        // Compression or archival can move the indexed revision. Check the
        // same basename in both formats and in the archive before scanning.
        for (const location of new Set([indexed, join(home, "archived_sessions", basename(indexed))])) {
          const sibling = location.endsWith(".zst") ? location.slice(0, -4) : `${location}.zst`;
          for (const path of [location, sibling]) {
            if (await copy(path, (file, size) => verifyCodexWorkspace(file, size, path, id, canonicalCheckout))) return;
          }
        }
      }
      const path = await findCodexRollout(join(home, "sessions"), id, CODEX_DATE_PARTS) ??
        await findCodexRollout(join(home, "archived_sessions"), id, []);
      if (path && await copy(path,
        (file, size) => verifyCodexWorkspace(file, size, path, id, canonicalCheckout))) return;
    }
  }
}
