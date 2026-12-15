import { statSync } from "node:fs";
import { systemCoordinatorHome } from "../hooks/shared";
import { readSystemTurnRecord, systemCoordinatorStatePath } from "../system-coordinator-state";
import { isAllowed } from "./access";
import type { TelegramClient } from "./telegram-client";

// Telegram shows a chat action for up to five seconds. Leave a second for transit.
export const TYPING_REFRESH_MS = 4_000;

interface TypingTurn {
  at: number | null;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}

/** The active Telegram bridge owns the typing loop. */
export function startCoordinatorTyping(
  client: Pick<TelegramClient, "sendChatAction">,
  chatId: string,
  signal: AbortSignal,
  home = systemCoordinatorHome(),
  refreshMs = TYPING_REFRESH_MS,
  pollMs = 200,
): void {
  if (signal.aborted) return;
  const path = systemCoordinatorStatePath(home);
  let turn: TypingTurn | undefined;
  let retryAt = 0;

  function endTurn() {
    if (!turn) return;
    clearTimeout(turn.timer);
    turn.abort.abort();
    turn = undefined;
  }

  async function send(active: TypingTurn) {
    const startedAt = performance.now();
    try {
      if (startedAt < retryAt) return;
      if (!await isAllowed(chatId, undefined)) return;
      const current = readSystemTurnRecord(home);
      if (active.abort.signal.aborted || performance.now() < retryAt || current?.state !== "running" || current.at !== active.at) return;
      const retryAfter = await client.sendChatAction({ chat_id: chatId, action: "typing" }, active.abort.signal);
      if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
        retryAt = Math.max(retryAt, performance.now() + retryAfter * 1_000);
      }
    } catch {
      // A failed action is cosmetic. The next scheduled refresh can try again.
    } finally {
      if (turn === active && !active.abort.signal.aborted) {
        // Keep `refreshMs` between starts when possible, with one request in flight.
        const dueAt = Math.max(startedAt + refreshMs, retryAt);
        const delay = Math.min(2_147_483_647, Math.max(0, dueAt - performance.now()));
        active.timer = setTimeout(() => {
          sync();
          if (turn === active) void send(active);
        }, delay);
        active.timer.unref();
      }
    }
  }

  function sync() {
    if (signal.aborted) return;
    const current = readSystemTurnRecord(home);
    if (current?.state !== "running") {
      endTurn();
      return;
    }
    if (turn && turn.at === current.at) return;
    endTurn();
    const active: TypingTurn = { at: current.at, abort: new AbortController() };
    turn = active;
    void send(active);
  }

  // Bun's directory watch can miss an atomic rename, so poll the file's stat.
  // Not with watchFile: Bun takes its first stat later, on another thread, and
  // a write that lands before that stat is never reported. This baseline is
  // taken here, before the first read.
  let seen = fileStamp(path);
  const poll = setInterval(() => {
    const stamp = fileStamp(path);
    if (stamp === seen) return;
    seen = stamp;
    sync();
  }, pollMs);
  poll.unref();
  signal.addEventListener("abort", () => {
    clearInterval(poll);
    endTurn();
  }, { once: true });
  sync();
}

/** What changes when the state file is replaced, rewritten or removed. */
function fileStamp(path: string): string {
  try {
    const { ino, mtimeMs, size } = statSync(path);
    return `${ino}:${mtimeMs}:${size}`;
  } catch {
    return "missing";
  }
}
