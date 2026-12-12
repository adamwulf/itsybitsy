import { withLiveCodexRollout } from "./agent-transcript";
import type { AgentMeta, MetaState } from "./agents";
import { isValidSessionId } from "./validation";

const MAX_TAIL_BYTES = 1024 * 1024;

export interface CodexShellWakeup {
  sessionId: string;
  turnId: string;
  /** The idle turn's state_updated_at, including for a complete agent. */
  waitingSince: number;
}

export function isCodexShellWakeupIdle(state: MetaState | undefined): boolean {
  return state === "waiting" || state === "complete";
}

interface IdleTurn {
  turnId: string;
  endedAt: number;
  exits: Map<string, number>;
}

/** Codex persists commandExecution item/completed in paginated rollouts.
 * A command completing between turns needs a fresh prompt. */
function parseIdleTurn(tail: string): IdleTurn | undefined {
  let idle: IdleTurn | undefined;
  // The writer can still be appending the last record.
  for (const line of tail.split("\n").slice(0, -1)) {
    if (!line.includes('"event_msg"')) continue;
    try {
      const { type, timestamp, payload } = JSON.parse(line);
      if (type !== "event_msg" || !payload) continue;
      switch (payload.type) {
        case "task_started":
        case "turn_aborted":
          idle = undefined;
          break;
        case "task_complete": {
          const endedAt = Date.parse(timestamp);
          idle = typeof payload.turn_id === "string" && isValidSessionId(payload.turn_id) &&
            Number.isFinite(endedAt)
            ? { turnId: payload.turn_id, endedAt, exits: new Map() }
            : undefined;
          break;
        }
        case "item_completed": {
          if (!idle) break;
          const item = payload.item;
          if (item?.type === "CommandExecution" && item.source === "unified_exec_startup" &&
            (item.status === "completed" || item.status === "failed") &&
            typeof item.process_id === "string" && /^\d{1,10}$/.test(item.process_id) &&
            Number.isSafeInteger(item.exit_code)) {
            idle.exits.set(item.process_id, item.exit_code);
          }
          break;
        }
      }
    } catch { /* An incomplete or malformed record is not a wakeup. */ }
  }
  return idle;
}

export class CodexShellCompletionReader {
  private previous?: { fileVersion: string; idle?: IdleTurn };

  /** Undefined means no current completion. Null means the rollout could not be read. */
  async read(meta: AgentMeta, checkout: string): Promise<{ wakeup: CodexShellWakeup; message: string } | undefined | null> {
    const transcript = meta.transcript;
    const idleSince = meta.state_updated_at;
    if (!transcript?.path || !isCodexShellWakeupIdle(meta.state) || idleSince === undefined) return;

    const idle = await withLiveCodexRollout(transcript, checkout, async (file, info, verify) => {
      const fileVersion = JSON.stringify([transcript.sessionId, transcript.path, checkout,
        String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs)]);
      if (this.previous?.fileVersion === fileVersion) return this.previous.idle;

      await verify();
      const size = Number(info.size);
      const start = Math.max(0, size - MAX_TAIL_BYTES);
      const bytes = Buffer.alloc(size - start);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, start + length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const tail = bytes.toString("utf8", 0, length);
      const idle = parseIdleTurn(start > 0 ? tail.slice(tail.indexOf("\n") + 1) : tail);
      this.previous = { fileVersion, idle };
      return idle;
    }).catch(() => null);

    if (idle === null) return null;
    if (!idle?.exits.size || idle.endedAt < idleSince * 1000) return;
    const messages = [...idle.exits].map(([processId, exitCode]) => {
      const outcome = exitCode === -1 ? "finished without an exit status" : `exited with code ${exitCode}`;
      return `Background command session ${processId} ${outcome}.`;
    });
    return {
      wakeup: { sessionId: transcript.sessionId, turnId: idle.turnId, waitingSince: idleSince },
      message: `${messages.join(" ")} Collect the results and continue your task.`,
    };
  }
}
