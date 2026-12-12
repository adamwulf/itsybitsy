/**
 * Shows the system coordinator's state in the Telegram bot's display name,
 * as a trailing dot: 🟢 running, 🟡 waiting, 🔴 shutting down.
 *
 * Rules:
 *  - Never rename when the name already shows the wanted state.
 *  - Any error (network, flood wait, non-2xx) starts a backoff that grows
 *    each time it repeats, and honors Telegram's `retry_after` when larger.
 *    While backed off, nothing is sent.
 *  - Best effort and silent: a hook must never fail or stall over this.
 *
 * State lives in `~/.itsybitsy/telegram-name-status.json`.
 */

import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { flock, LOCK_EX, LOCK_NB } from "../file-lock";
import { systemCoordinatorHome } from "../hooks/shared";
import { readSystemTurnState, type SystemTurnState } from "../system-coordinator-state";

export type BotStatus = "running" | "waiting" | "stopped";
type ResolveBotStatus = () => BotStatus | null | Promise<BotStatus | null>;

export const BOT_STATUS_DOTS: Readonly<Record<BotStatus, string>> = {
  running: "🟢",
  waiting: "🟡",
  stopped: "🔴",
};

export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_MAX_MS = 6 * 60 * 60_000;
const NAME_REQUEST_TIMEOUT_MS = 2_000;
const DOT_SUFFIX = /\s*[🟢🟡🔴]\s*$/u;

interface NameStatusFile {
  /** The state whose dot the name currently shows. */
  applied?: BotStatus;
  /** The bot's name without any dot. */
  baseName?: string;
  /** Consecutive failures since the last success. */
  failures?: number;
  /** Epoch ms before which nothing is sent. */
  backoffUntil?: number;
}

export function nameStatusPath(home = systemCoordinatorHome()): string {
  return join(home, "telegram-name-status.json");
}

function read(home: string): NameStatusFile {
  try {
    const parsed = JSON.parse(readFileSync(nameStatusPath(home), "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function write(home: string, file: NameStatusFile): void {
  const path = nameStatusPath(home);
  const temp = `${path}.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(temp, JSON.stringify(file) + "\n");
    renameSync(temp, path);
  } catch { /* best effort */ }
}

export function stripStatusDot(name: string): string {
  return name.replace(DOT_SUFFIX, "").trim();
}

export function botNameStatusNeedsUpdate(status: BotStatus, home: string): boolean {
  const file = read(home);
  return file.applied !== status && !(typeof file.backoffUntil === "number" && file.backoffUntil > Date.now());
}

export function backoffMs(failures: number, retryAfterSec: number | null): number {
  const grown = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
  return Math.max(grown, (retryAfterSec ?? 0) * 1000);
}

export interface NameClient {
  getMyName(): Promise<{ ok: true; name?: string } | { ok: false; retryAfterSec: number | null }>;
  setMyName(name: string): Promise<{ ok: true; name?: string } | { ok: false; retryAfterSec: number | null }>;
}

/**
 * Make the bot's name show `status`. Returns true when a rename was sent and
 * accepted. Pure of config lookups so tests can pass a fake client.
 */
export async function applyBotNameStatus(
  status: BotStatus | ResolveBotStatus,
  client: NameClient,
  opts: { home?: string; now?: number } = {},
): Promise<boolean> {
  const home = opts.home ?? systemCoordinatorHome();
  const now = opts.now ?? Date.now();
  const file = read(home);
  if (typeof file.backoffUntil === "number" && file.backoffUntil > now) return false;
  let desired = typeof status === "function" ? await status() : status;
  if (desired === null || file.applied === desired) return false;

  const fail = (retryAfterSec: number | null): false => {
    const failures = (file.failures ?? 0) + 1;
    write(home, { ...file, failures, backoffUntil: now + backoffMs(failures, retryAfterSec) });
    return false;
  };

  let baseName = file.baseName;
  if (!baseName) {
    const current = await client.getMyName();
    if (!current.ok) return fail(current.retryAfterSec);
    baseName = stripStatusDot(current.name ?? "");
    if (baseName === "") return fail(null);
    // A cold cache adds another round trip. A prompt or replacement session
    // can appear during that lookup, so check again before changing the name.
    if (typeof status === "function") desired = await status();
    if (desired === null || file.applied === desired) return false;
  }
  const result = await client.setMyName(`${baseName} ${BOT_STATUS_DOTS[desired]}`);
  if (!result.ok) return fail(result.retryAfterSec);
  write(home, { applied: desired, baseName, failures: 0 });
  return true;
}

/**
 * Hooks and the launcher run in different processes. Serialize the rename
 * and cache write on a lock dedicated to Telegram names. Check that the
 * requested state is still current after waiting for the lock.
 */
export async function syncBotNameStatus(
  status: SystemTurnState | ResolveBotStatus,
  home = systemCoordinatorHome(),
  options: { shuttingDown?: boolean } = {},
): Promise<void> {
  try {
    const { readConfig } = await import("../config");
    const cfg = await readConfig();
    const token = cfg["channels.telegram.bot_token"]?.value;
    if (typeof token !== "string" || token === "") return;
    const { TelegramClient } = await import("./telegram-client");
    const fd = openSync(join(home, ".telegram-name-status.lock"), "a", 0o600);
    try {
      // A first rename needs two requests. Let the last watcher wait through
      // both and a liveness check, with its own request time budget afterward.
      const lockWaitMs = options.shuttingDown ? 5_500 : 4_500;
      const deadline = performance.now() + lockWaitMs;
      while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        if (performance.now() >= deadline) return;
        await Bun.sleep(25);
      }
      const resolveStatus = typeof status === "function" ? status
        : () => readSystemTurnState(home) === status ? status : null;
      await applyBotNameStatus(resolveStatus, new TelegramClient({
        token,
        timeouts: { sendMessageMs: NAME_REQUEST_TIMEOUT_MS },
      }), { home });
    } finally {
      closeSync(fd);
    }
  } catch {
    // Cosmetic — never surface failures.
  }
}
