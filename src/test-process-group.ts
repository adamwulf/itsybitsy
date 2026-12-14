import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { waitFor } from "./test-utils";
import type { SpawnResult } from "./types";
import { shellQuote } from "./validation";

export async function processGroupHelperReady(pidFile: string): Promise<boolean> {
  const file = Bun.file(pidFile);
  return await file.exists() && (await file.text()).trim() !== "";
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

let descendantSignalsAllowed: Promise<boolean> | undefined;

/** Probe the kernel with a live, private grandchild. The shell reaps it on EOF. */
async function probeDescendantSignals(): Promise<boolean> {
  const probe = Bun.spawn(["sh", "-c", 'sleep 10 & child=$!; echo "$child"; read -r command; kill "$child"; wait "$child"'], {
    detached: true, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = probe.stdout.getReader();
  try {
    const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Missing signal probe helper PID");
    try {
      process.kill(pid, "SIGCONT");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      throw error;
    }
  } finally {
    probe.stdin.end();
    await probe.exited;
    reader.releaseLock();
  }
}

/**
 * The `groupExitWaitMs` for a test's git read bounds. A sandbox that cannot
 * signal descendants leaves every helper alive until its test releases it, so
 * the full production wait would only run out. Elsewhere: unset, the real wait.
 */
export async function testGroupExitWaitMs(): Promise<number | undefined> {
  return await (descendantSignalsAllowed ??= probeDescendantSignals()) ? undefined : 50;
}

export function useProcessGroupAssertions() {
  const holds = new Set<string>();
  let calls: () => unknown[][];
  let restore: () => void;
  beforeEach(() => {
    const kill = spyOn(process, "kill");
    calls = () => kill.mock.calls;
    restore = () => kill.mockRestore();
  });
  afterEach(async () => {
    restore();
    for (const hold of holds) await rm(hold, { force: true });
    holds.clear();
  });

  /** Start a helper that survives the leader until the group signal or fixture cleanup. */
  function startHelper(pidFile: string): string {
    const hold = pidFile + ".hold";
    writeFileSync(hold, "");
    holds.add(hold);
    return [
      `(i=0; while [ -e ${shellQuote(hold)} ] && [ "$i" -lt 1200 ]; do i=$((i + 1)); sleep 0.05; done) &`,
      `echo $! >> ${shellQuote(pidFile)}`,
    ].join("\n");
  }

  async function expectGroupsStopped(pidFiles: string | readonly string[], procs: readonly Pick<SpawnResult, "pid">[]): Promise<void> {
    expect(procs.length).toBeGreaterThan(0);
    const leaders = procs.map(({ pid }) => {
      if (pid === undefined || pid < 1) throw new Error("Missing process group leader PID");
      return -pid;
    });
    const targets = calls().filter(([pid, signal]) => typeof pid === "number" && pid < 0 && signal === "SIGKILL");
    expect(new Set(targets.map(([pid]) => pid))).toEqual(new Set(leaders));

    const files = typeof pidFiles === "string" ? [pidFiles] : pidFiles;
    const pids: number[] = [];
    for (const file of files) pids.push(...(await Bun.file(file).text()).trim().split("\n").map(Number));
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
    if (pids.every(pid => !processExists(pid))) return;

    // Seatbelt can kill the direct child and return success for the group
    // while denying delivery to its descendants. Keep the group signal
    // assertion and stop the private helpers through their fixture in that case.
    if (await (descendantSignalsAllowed ??= probeDescendantSignals())) {
      expect(pids.filter(processExists)).toEqual([]);
      return;
    }
    for (const file of files) await rm(file + ".hold", { force: true });
    await waitFor(() => pids.every(pid => !processExists(pid)), { message: "fixture helpers to exit" });
  }

  return { startHelper, expectGroupsStopped };
}
