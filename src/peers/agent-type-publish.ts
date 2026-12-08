import {
  AGENT_TYPE_FILE_LIMITS, SSH_DIRECTORY_SNAPSHOT_MAX_BYTES, validateAgentTypePublishSnapshot, type AgentTypePublishSnapshot,
} from "./agent-type-files";
import type { PairStream } from "./pairing";
import { encodeFrameHeader, readExactBytes, requireSendFin, type FileBodyOptions } from "./send-frame";
import { IDLE_TIMEOUT_MS } from "./transfer-limits";

// Use a different op from the Markdown-only protocol. Neither version can
// acknowledge or apply the other version's request.
export const AGENT_TYPE_PUBLISH_OP = "publish-agent-types-and-ssh";
export const AGENT_TYPE_PUBLISH_ACK_TIMEOUT_MS = 30_000;
export const AGENT_TYPE_PUBLISH_PROGRESS_INTERVAL_MS = 10_000;
// The receiver can coalesce its last progress before hitting the read idle deadline.
export const AGENT_TYPE_PUBLISH_REPLY_IDLE_MS = IDLE_TIMEOUT_MS + AGENT_TYPE_PUBLISH_PROGRESS_INTERVAL_MS;
export const AGENT_TYPE_PUBLISH_PROGRESS_BYTE = 0x20;
export const AGENT_TYPE_PUBLISH_UNAVAILABLE = "Peer does not support publishing agent types and SSH files";

export type AgentTypePublishRequest = [header: Uint8Array, body: Uint8Array];

export class AgentTypePublishUnconfirmed extends Error {}

// JSON can use six bytes to escape a one-byte character. Leave room for
// both strings in each entry, the objects, their commas and the array.
const { maxFiles, maxTotalBytes, maxNameBytes } = AGENT_TYPE_FILE_LIMITS;
const FILES_MAX_BYTES =
  6 * (maxTotalBytes + maxFiles * maxNameBytes) + maxFiles * ',{"name":"","content":""}'.length + 2;
const PUBLISH_MIN_BYTES = '{"files":[],"ssh":null}'.length;
export const AGENT_TYPE_PUBLISH_MAX_BYTES =
  '{"files":,"ssh":}'.length + FILES_MAX_BYTES + Math.max(4, SSH_DIRECTORY_SNAPSHOT_MAX_BYTES);

export function encodeAgentTypePublish(snapshot: AgentTypePublishSnapshot): AgentTypePublishRequest {
  validateAgentTypePublishSnapshot(snapshot);
  const { files, ssh } = snapshot;
  const body = Buffer.from(JSON.stringify({
    files: files.map(({ name, content }) => ({ name, content })),
    ssh: ssh === null ? null : {
      mode: ssh.mode,
      entries: ssh.entries.map(entry => entry.kind === "file"
        ? { kind: entry.kind, path: entry.path, mode: entry.mode, content: entry.content }
        : { kind: entry.kind, path: entry.path, mode: entry.mode }),
    },
  }));
  if (body.length > AGENT_TYPE_PUBLISH_MAX_BYTES) throw new Error("Agent type and SSH snapshot exceeds the request limit");
  return [encodeFrameHeader({ op: AGENT_TYPE_PUBLISH_OP, size: body.length }), body];
}

export function agentTypePublishSize(frame: unknown): number {
  const size = typeof frame === "object" && frame !== null && "size" in frame ? frame.size : undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < PUBLISH_MIN_BYTES || size > AGENT_TYPE_PUBLISH_MAX_BYTES) {
    throw new Error("Invalid agent type and SSH snapshot size");
  }
  return size;
}

export async function readAgentTypePublish(size: number, stream: Pick<PairStream, "read">, options: FileBodyOptions,
  reportProgress: (bytes: number) => Promise<void>): Promise<AgentTypePublishSnapshot> {
  const body = await readExactBytes(stream, size, options, "agent type and SSH snapshot", reportProgress);
  await requireSendFin(stream, options);
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new Error("Malformed agent type and SSH snapshot");
  }
  validateAgentTypePublishSnapshot(snapshot);
  return snapshot;
}
