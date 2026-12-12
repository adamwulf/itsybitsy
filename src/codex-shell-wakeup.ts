import { withLiveCodexRollout } from "./agent-transcript";
import type { AgentMeta } from "./agents";
import { isValidSessionId } from "./validation";

const MAX_TAIL_BYTES = 1024 * 1024;

export interface CodexShellWakeup {
  sessionId: string;
  turnId: string;
  waitingSince: number;
}

interface WaitingTurn {
  turnId: string;
  endedAt: number;
  exits: Map<string, number>;
}

/** Codex persists commandExecution item/completed in paginated rollouts.
 * A command completing after a turn ended in WAITING needs a fresh prompt. */
function parseWaitingTurn(tail: string): WaitingTurn | undefined {
  let waiting: WaitingTurn | undefined;
  // The writer can still be appending the last record.
  for (const line of tail.split("\n").slice(0, -1)) {
    if (!line.includes('"event_msg"')) continue;
    try {
      const { type, timestamp, payload } = JSON.parse(line);
      if (type !== "event_msg" || !payload) continue;
      switch (payload.type) {
        case "task_started":
        case "turn_aborted":
          waiting = undefined;
          break;
        case "task_complete": {
          const endedAt = Date.parse(timestamp);
          waiting = typeof payload.turn_id === "string" && isValidSessionId(payload.turn_id) &&
            Number.isFinite(endedAt) && typeof payload.last_agent_message === "string" &&
            /(?:^|\n)\s*WAITING\s*$/.test(payload.last_agent_message)
            ? { turnId: payload.turn_id, endedAt, exits: new Map() }
            : undefined;
          break;
        }
        case "item_completed": {
          if (!waiting) break;
          const item = payload.item;
          if (item?.type === "CommandExecution" && item.source === "unified_exec_startup" &&
            (item.status === "completed" || item.status === "failed") &&
            typeof item.process_id === "string" && /^\d{1,10}$/.test(item.process_id) &&
            Number.isSafeInteger(item.exit_code)) {
            waiting.exits.set(item.process_id, item.exit_code);
          }
          break;
        }
      }
    } catch { /* An incomplete or malformed record is not a wakeup. */ }
  }
  return waiting;
}

export class CodexShellCompletionReader {
  private previous?: { fileVersion: string; waiting?: WaitingTurn };

  /** Undefined means no current completion. Null means the rollout could not be read. */
  async read(meta: AgentMeta, checkout: string): Promise<{ wakeup: CodexShellWakeup; message: string } | undefined | null> {
    const transcript = meta.transcript;
    const waitingSince = meta.state_updated_at;
    if (!transcript?.path || meta.state !== "waiting" || waitingSince === undefined) return;

    const waiting = await withLiveCodexRollout(transcript, checkout, async (file, info, verify) => {
      const fileVersion = JSON.stringify([transcript.sessionId, transcript.path, checkout,
        String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs)]);
      if (this.previous?.fileVersion === fileVersion) return this.previous.waiting;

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
      const waiting = parseWaitingTurn(start > 0 ? tail.slice(tail.indexOf("\n") + 1) : tail);
      this.previous = { fileVersion, waiting };
      return waiting;
    }).catch(() => null);

    if (waiting === null) return null;
    if (!waiting?.exits.size || waiting.endedAt < waitingSince * 1000) return;
    const messages = [...waiting.exits].map(([processId, exitCode]) => {
      const outcome = exitCode === -1 ? "finished without an exit status" : `exited with code ${exitCode}`;
      return `Background command session ${processId} ${outcome}.`;
    });
    return {
      wakeup: { sessionId: transcript.sessionId, turnId: waiting.turnId, waitingSince },
      message: `${messages.join(" ")} Collect the results and continue your task.`,
    };
  }
}
