import { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import { createWriteStream } from "fs";
import type { FileHandle } from "fs/promises";
import { readdir, rename, rm } from "fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
import { isCodexBackedCli, metadataCli } from "./agent-cli";
import { mutateAgentMeta, type AgentMeta } from "./agents";
import { userHome } from "./home";
import { withPinnedDirectory, withPinnedRegularFile } from "./pinned-directory";
import { canonicalizeSandboxPath } from "./sandbox";
import { decompressZstd } from "./usage/zstd";
import { isValidSessionId } from "./validation";

function isSessionId(id: unknown): id is string {
  return typeof id === "string" && isValidSessionId(id);
}

/** Remember the harness's latest report without changing the ID used for resume. */
export async function recordAgentTranscript(agentDir: string, sessionId: unknown, path?: unknown): Promise<void> {
  if (!isSessionId(sessionId)) return;
  await mutateAgentMeta(agentDir, meta => {
    const previous = meta.transcript as AgentMeta["transcript"];
    const sameSession = previous?.sessionId === sessionId;
    const reportedPath = typeof path === "string" && isAbsolute(path) && !path.includes("\0") ? path : undefined;
    if (sameSession && (reportedPath === undefined || previous.path === reportedPath)) return null;
    meta.transcript = { sessionId, path: reportedPath };
  });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function rolloutName(name: string, id: string): string | undefined {
  const match = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]+)(?:_[0-9a-f-]+)?\.jsonl(?:\.zst)?$/i.exec(name);
  if (match?.[1] === id) return name.replace(/\.zst$/, "");
}

const CODEX_DATE_PARTS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

function isCodexRollout(path: unknown, codexHome: string, id: string): path is string {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || path.includes("\0")) return false;
  const [root, ...parts] = relative(codexHome, path).split(sep);
  const file = parts.pop();
  if (!file || !rolloutName(file, id)) return false;
  return (root === "archived_sessions" && parts.length === 0) ||
    (root === "sessions" && parts.length === CODEX_DATE_PARTS.length &&
      CODEX_DATE_PARTS.every((part, index) => part.test(parts[index]!)));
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
      } else if (!datePart && entry.isFile()) {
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

function claudeProjectName(checkout: string): string {
  const encoded = checkout.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length <= 200) return encoded;
  // Claude truncates long directory names and appends the base-36 path hash.
  let hash = 0;
  for (let index = 0; index < checkout.length; index++) {
    hash = (Math.imul(31, hash) + checkout.charCodeAt(index)) | 0;
  }
  return `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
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
  let foundLine = false;
  for await (const chunk of stream) {
    // Drain compressed data so Bun closes the decoder cleanly, keeping only the first line.
    if (foundLine) continue;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const newline = bytes.indexOf(10);
    const part = newline === -1 ? bytes : bytes.subarray(0, newline);
    length += part.length;
    if (length > limit) throw new Error("Codex rollout session metadata exceeds the read limit");
    chunks.push(part);
    foundLine = newline !== -1;
  }
  const record = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const cwd = record?.payload?.cwd;
  if (record?.type !== "session_meta" || (record.payload?.id ?? record.payload?.session_id) !== id ||
      typeof cwd !== "string" || !isAbsolute(cwd) || canonicalizeSandboxPath(cwd) !== checkout) {
    throw new Error("Codex rollout does not belong to the agent checkout");
  }
}

async function verifyAgyWorkspace(store: string, id: string, checkout: string): Promise<void> {
  await withPinnedDirectory(store, false, directory => {
    const path = join(directory, "conversation_summaries.db");
    return withPinnedRegularFile(path, async () => {
      // READONLY | NOFOLLOW. Use the name within the pinned directory so SQLite
      // can read the WAL when the harness has not checkpointed the summary yet.
      const db = new Database(path, 0x00000001 | 0x01000000);
      try {
        const record = db.query<{ workspace_uris: string }, [string]>(
          "SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?",
        ).get(id);
        const uris: unknown = JSON.parse(record?.workspace_uris ?? "[]");
        if (!Array.isArray(uris) || !uris.some(uri => typeof uri === "string" && uri.startsWith("file:") &&
            canonicalizeSandboxPath(fileURLToPath(uri)) === checkout)) {
          throw new Error("Antigravity conversation does not belong to the agent checkout");
        }
      } finally {
        db.close();
      }
    });
  });
}

/** Open through pinned directories so an archive request cannot follow a link
 * from the harness store to an unrelated file. Publish only a complete copy. */
async function copyTranscript(source: string, archiveFolder: string,
  verify?: (file: FileHandle, size: number) => Promise<void>,
): Promise<boolean> {
  let sourceOpened = false;
  try {
    await withPinnedDirectory(dirname(source), false, sourceDir =>
      withPinnedRegularFile(join(sourceDir, basename(source)), async (file, info) => {
        sourceOpened = true;
        await verify?.(file, Number(info.size));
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
      }));
    return true;
  } catch (error) {
    if (!sourceOpened && isMissing(error)) return false;
    throw error;
  }
}

export async function archiveAgentTranscript(
  meta: AgentMeta, checkout: string, archiveFolder: string,
): Promise<void> {
  const cli = metadataCli(meta.model);
  const reported = meta.transcript;
  const currentId = isSessionId(reported?.sessionId) ? reported.sessionId : undefined;
  const canonicalCheckout = canonicalizeSandboxPath(checkout);
  if (cli === "claude") {
    const home = resolve(process.env.CLAUDE_CONFIG_DIR || join(userHome(), ".claude"));
    const id = currentId ?? meta.session_id;
    if (!isSessionId(id)) return;
    const paths = [...new Set([canonicalCheckout, checkout])]
      .map(path => join(home, "projects", claudeProjectName(path), `${id}.jsonl`));
    if (reported?.path && paths.includes(reported.path) && await copyTranscript(reported.path, archiveFolder)) return;
    for (const path of paths) {
      if (path !== reported?.path && await copyTranscript(path, archiveFolder)) return;
    }
  } else if (cli === "agy") {
    const id = currentId ?? meta.agy_conversation_id;
    if (!isSessionId(id)) return;
    const store = join(userHome(), ".gemini", "antigravity-cli");
    const path = join(store, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    await copyTranscript(path, archiveFolder, () => verifyAgyWorkspace(store, id, canonicalCheckout));
  } else if (cli && isCodexBackedCli(cli)) {
    const id = currentId ?? meta.codex_session_id;
    if (!isSessionId(id)) return;
    const home = resolve(process.env.CODEX_HOME || join(userHome(), ".codex"));
    const reportedPath = isCodexRollout(reported?.path, home, id) ? reported.path : undefined;
    const path = await findCodexRollout(join(home, "sessions"), id, CODEX_DATE_PARTS) ??
      await findCodexRollout(join(home, "archived_sessions"), id, []) ?? reportedPath;
    if (path) await copyTranscript(path, archiveFolder,
      (file, size) => verifyCodexWorkspace(file, size, path, id, canonicalCheckout));
  }
}
