import { randomUUID } from "crypto";
import { createWriteStream } from "fs";
import { readdir, rename, rm } from "fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { pipeline } from "stream/promises";
import { isCodexBackedCli, metadataCli } from "./agent-cli";
import { mutateAgentMeta, type AgentMeta } from "./agents";
import { encodeClaudeProjectPath } from "./auto-compact";
import { userHome } from "./home";
import { withPinnedDirectory, withPinnedRegularFile } from "./pinned-directory";
import { isValidSessionId } from "./validation";

function isSessionId(id: unknown): id is string {
  return typeof id === "string" && isValidSessionId(id);
}

/** Remember the harness's latest report without changing the ID used for resume. */
export async function recordAgentTranscript(agentDir: string, sessionId: unknown, path: unknown): Promise<void> {
  if (!isSessionId(sessionId) || typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return;
  await mutateAgentMeta(agentDir, meta => {
    const previous = meta.transcript as AgentMeta["transcript"];
    if (previous?.sessionId === sessionId && previous.path === path) return null;
    meta.transcript = { sessionId, path };
  });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isRolloutName(name: string, id: string): boolean {
  return name.startsWith("rollout-") && (name.endsWith(`-${id}.jsonl`) || name.endsWith(`-${id}.jsonl.zst`));
}

const CODEX_DATE_PARTS = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

function isCodexRollout(path: unknown, codexHome: string, id: string): path is string {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || path.includes("\0")) return false;
  const [root, ...parts] = relative(codexHome, path).split(sep);
  const file = parts.pop();
  if (!file || !isRolloutName(file, id)) return false;
  return (root === "archived_sessions" && parts.length === 0) ||
    (root === "sessions" && parts.length === CODEX_DATE_PARTS.length &&
      CODEX_DATE_PARTS.every((part, index) => part.test(parts[index]!)));
}

async function findCodexRollout(root: string, id: string, dateParts: RegExp[]): Promise<string | undefined> {
  const matches: string[] = [];
  async function visit(directory: string, depth: number): Promise<void> {
    const entries = await withPinnedDirectory(directory, false, path => readdir(path, { withFileTypes: true }))
      .catch(error => { if (isMissing(error)) return []; throw error; });
    const datePart = dateParts[depth];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (datePart && entry.isDirectory() && datePart.test(entry.name)) {
        await visit(path, depth + 1);
      } else if (!datePart && entry.isFile() && isRolloutName(entry.name, id)) {
        matches.push(path);
      }
    }
  }
  await visit(root, 0);
  if (matches.length > 1) throw new Error("multiple Codex rollouts match the session ID");
  return matches[0];
}

/** Open through pinned directories so an archive request cannot follow a link
 * from the harness store to an unrelated file. Publish only a complete copy. */
async function copyTranscript(source: string, archiveFolder: string): Promise<boolean> {
  let sourceOpened = false;
  try {
    await withPinnedDirectory(dirname(source), false, sourceDir =>
      withPinnedRegularFile(join(sourceDir, basename(source)), async file => {
        sourceOpened = true;
        await withPinnedDirectory(archiveFolder, false, async archiveDir => {
          const name = source.endsWith(".zst") ? "transcript.jsonl.zst" : "transcript.jsonl";
          const temp = join(archiveDir, `.transcript-${randomUUID()}`);
          try {
            await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(temp, { flags: "wx", mode: 0o600 }));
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
  if (cli === "claude") {
    const home = resolve(process.env.CLAUDE_CONFIG_DIR || join(userHome(), ".claude"));
    const project = join(home, "projects", encodeClaudeProjectPath(checkout));
    // Claude's /clear starts a new session within the same project directory.
    if (isSessionId(reported?.sessionId) && reported.path === join(project, `${reported.sessionId}.jsonl`)) {
      await copyTranscript(reported.path, archiveFolder);
    } else if (isSessionId(meta.session_id)) {
      await copyTranscript(join(project, `${meta.session_id}.jsonl`), archiveFolder);
    }
  } else if (cli === "agy" && isSessionId(meta.agy_conversation_id)) {
    const path = join(userHome(), ".gemini", "antigravity-cli", "brain", meta.agy_conversation_id,
      ".system_generated", "logs", "transcript_full.jsonl");
    await copyTranscript(path, archiveFolder);
  } else if (cli && isCodexBackedCli(cli) && isSessionId(meta.codex_session_id)) {
    const id = meta.codex_session_id;
    const home = resolve(process.env.CODEX_HOME || join(userHome(), ".codex"));
    if (reported?.sessionId === id && isCodexRollout(reported.path, home, id) &&
        await copyTranscript(reported.path, archiveFolder)) return;
    const path = await findCodexRollout(join(home, "sessions"), id, CODEX_DATE_PARTS) ??
      await findCodexRollout(join(home, "archived_sessions"), id, []);
    if (path) await copyTranscript(path, archiveFolder);
  }
}
