/**
 * Stopping a command together with the helpers it started: spawned
 * `detached`, it leads a process group of its own (git's pack-objects and
 * index-pack, for one).
 */

/**
 * SIGKILL the process group `proc` leads (it was spawned `detached`), then
 * `proc` itself, for a spawn that gave it no group of its own.
 */
export function killProcessGroup(proc: { pid?: number; kill?: (signal?: NodeJS.Signals | number) => void }): void {
  if (proc.pid !== undefined) {
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* no such group: it is gone, or the spawn made none */ }
  }
  proc.kill?.("SIGKILL");
}

/** Whether the process group `pgid` has a member left (EPERM: one this process may not signal). */
function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/** Wait until the process group `pgid` is gone, or `ms` passed. */
export async function processGroupGone(pgid: number, ms: number): Promise<void> {
  const until = performance.now() + ms;
  while (processGroupAlive(pgid) && performance.now() < until) await Bun.sleep(10);
}
