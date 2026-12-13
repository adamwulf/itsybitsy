import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { BOUNCE_STARTED_NOTICE, getCoordinatorHome } from "../coordinator";
import { telegramSend } from "../ib-commands";
import { logToWatchLog } from "../watch-log";

// Kept apart from coordinator-bounce.json, which the session-start hook consumes.
function completionPath(): string {
  return join(getCoordinatorHome(), "watch-bounce");
}

export async function notifyBounceStarted(): Promise<void> {
  try {
    await telegramSend(BOUNCE_STARTED_NOTICE, { awaitResult: false });
  } catch (err) {
    logToWatchLog(`[bounce] could not queue Telegram start notice: ${err}`);
  }
}

/** Leave the completion notice for the next watcher launched by this bounce.sh. */
export async function recordBounceShutdown(parentPid: number): Promise<void> {
  try {
    await Bun.write(completionPath(), String(parentPid));
  } catch (err) {
    logToWatchLog(`[bounce] could not record bounce shutdown: ${err}`);
  }
}

/** Call once the replacement dashboard and its initial agent scan are up. */
export async function notifyBounceCompleted(parentPid: number): Promise<void> {
  const path = completionPath();
  try {
    if (await Bun.file(path).text() !== String(parentPid)) return;
    await telegramSend("ib watch bounce completed.", { awaitResult: false });
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logToWatchLog(`[bounce] could not queue or clear Telegram completion notice: ${err}`);
    }
  }
}
