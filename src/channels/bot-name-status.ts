/** Restore the Telegram bot's display name when ib watch starts. */

import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { flock, LOCK_EX, LOCK_NB } from "../file-lock";
import { systemCoordinatorHome } from "../hooks/shared";
import type { TelegramClient } from "./telegram-client";

export const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60_000;
export const TELEGRAM_NAME_STATUS_FILE_NAME = "telegram-name-status.json";
const NAME_REQUEST_TIMEOUT_MS = 2_000;
const DOT_SUFFIX = /(?:\s*[🟢🟡🔴])+\s*$/u;

interface NameStatusFile {
  failures?: number;
  backoffUntil?: number;
}

export function nameStatusPath(home = systemCoordinatorHome()): string {
  return join(home, TELEGRAM_NAME_STATUS_FILE_NAME);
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
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
  }
}

function stripStatusDot(name: string): string {
  return name.replace(DOT_SUFFIX, "").trim();
}

function backoffMs(failures: number, retryAfterSec: number | null): number {
  const grown = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
  return Math.max(grown, (retryAfterSec ?? 0) * 1_000);
}

type NameClient = Pick<TelegramClient, "getMyName" | "setMyName">;

/** Return the delay before trying again, or null once restoration is finished. */
export async function restoreBotName(
  client: NameClient,
  { home = systemCoordinatorHome(), now = Date.now, signal }: { home?: string; now?: () => number; signal?: AbortSignal } = {},
): Promise<number | null> {
  if (signal?.aborted) return null;
  const file = read(home);
  const remaining = (file.backoffUntil ?? 0) - now();
  if (remaining > 0) return remaining;

  const retry = (retryAfterSec: number | null): number => {
    const failures = (file.failures ?? 0) + 1;
    const delay = backoffMs(failures, retryAfterSec);
    write(home, { ...file, failures, backoffUntil: now() + delay });
    return delay;
  };
  const requestSignal = () => {
    const timeout = AbortSignal.timeout(NAME_REQUEST_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };

  const current = await client.getMyName(requestSignal());
  if (!current.ok && current.retryAfterSec !== null) return retry(current.retryAfterSec);
  if (signal?.aborted) return null;
  if (!current.ok) return retry(current.retryAfterSec);
  if (typeof current.name !== "string") return retry(null);
  const plainName = stripStatusDot(current.name);
  if (plainName && plainName !== current.name.trim()) {
    const result = await client.setMyName(plainName, requestSignal());
    if (!result.ok && result.retryAfterSec !== null) return retry(result.retryAfterSec);
    if (signal?.aborted) return null;
    if (!result.ok) return retry(result.retryAfterSec);
  }
  write(home, { failures: 0 });
  return null;
}

/** Attempt at launch, retry after backoff, and finish once the name is plain. */
export async function restoreBotNameOnLaunch(
  client: NameClient, signal: AbortSignal, home = systemCoordinatorHome(),
): Promise<void> {
  while (!signal.aborted) {
    try {
      let delay: number | null = 1_000;
      const fd = openSync(join(home, ".telegram-name-status.lock"), "a", 0o600);
      try {
        if (flock(fd, LOCK_EX | LOCK_NB) === 0) delay = await restoreBotName(client, { home, signal });
      } finally {
        closeSync(fd);
      }
      if (delay === null || signal.aborted) return;
      await sleep(Math.min(delay, 2_147_483_647), undefined, { signal, ref: false });
    } catch {
      // Name restoration is cosmetic and must never interrupt the bridge.
      return;
    }
  }
}
