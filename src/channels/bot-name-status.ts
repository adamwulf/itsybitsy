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

export type BotStatus = "running" | "waiting" | "stopped";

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
  status: BotStatus,
  client: NameClient,
  opts: { home?: string; now?: number } = {},
): Promise<boolean> {
  const home = opts.home ?? systemCoordinatorHome();
  const now = opts.now ?? Date.now();
  const file = read(home);
  if (file.applied === status) return false;
  if (typeof file.backoffUntil === "number" && file.backoffUntil > now) return false;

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
  }
  const result = await client.setMyName(`${baseName} ${BOT_STATUS_DOTS[status]}`);
  if (!result.ok) return fail(result.retryAfterSec);
  write(home, { applied: status, baseName, failures: 0 });
  return true;
}

/**
 * Hooks and the coordinator launcher run in different processes. Serialize
 * the rename and its cache write on the coordinator directory so a later
 * update always sees the result of the one already in flight.
 */
export async function syncBotNameStatus(
  status: BotStatus | (() => BotStatus | null),
  home = systemCoordinatorHome(),
): Promise<void> {
  try {
    const fd = openSync(home, "r");
    try {
      // A first update can need both getMyName and setMyName. Bound the time
      // a hook spends waiting for that update as well as its own API calls.
      const deadline = performance.now() + 2 * NAME_REQUEST_TIMEOUT_MS;
      while (flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        if (performance.now() >= deadline) return;
        await Bun.sleep(25);
      }
      const current = typeof status === "function" ? status() : status;
      if (current === null) return;
      const file = read(home);
      if (file.applied === current) return;
      if (typeof file.backoffUntil === "number" && file.backoffUntil > Date.now()) return;
      const { readConfig } = await import("../config");
      const cfg = await readConfig();
      const token = cfg["channels.telegram.bot_token"]?.value;
      if (typeof token !== "string" || token === "") return;
      const { TelegramClient } = await import("./telegram-client");
      await applyBotNameStatus(current, new TelegramClient({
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
