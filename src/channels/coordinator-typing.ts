import { watchFile, unwatchFile } from "node:fs";
import { systemCoordinatorHome } from "../hooks/shared";
import { readSystemTurnRecord, systemCoordinatorStatePath } from "../system-coordinator-state";
import { isAllowed } from "./access";
import type { TelegramClient } from "./telegram-client";

// Telegram shows a chat action for up to five seconds. Leave a second for transit.
const REFRESH_MS = 4_000;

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
): void {
  if (signal.aborted) return;
  const path = systemCoordinatorStatePath(home);
  let turn: TypingTurn | undefined;

  function endTurn() {
    if (!turn) return;
    clearTimeout(turn.timer);
    turn.abort.abort();
    turn = undefined;
  }

  async function send(active: TypingTurn) {
    const startedAt = performance.now();
    try {
      if (!await isAllowed(chatId, undefined)) return;
      const current = readSystemTurnRecord(home);
      if (active.abort.signal.aborted || current?.state !== "running" || current.at !== active.at) return;
      await client.sendChatAction({ chat_id: chatId, action: "typing" }, active.abort.signal);
    } catch {
      // A failed action is cosmetic. The next scheduled refresh can try again.
    } finally {
      if (turn === active && !active.abort.signal.aborted) {
        // Keep four seconds between starts when possible, with one request in flight.
        active.timer = setTimeout(() => {
          sync();
          if (turn === active) void send(active);
        }, Math.max(0, REFRESH_MS - (performance.now() - startedAt)));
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

  // Bun's directory watch can miss an atomic rename. Poll the file so a new
  // inode or a cleared state file is observed promptly.
  watchFile(path, { persistent: false, interval: 200 }, sync);
  signal.addEventListener("abort", () => {
    unwatchFile(path, sync);
    endTurn();
  }, { once: true });
  sync();
}
