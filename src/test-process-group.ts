import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { rm } from "node:fs/promises";
import { waitFor } from "./test-utils";
import type { SpawnResult } from "./types";
import { shellQuote } from "./validation";

/** Start a helper that survives its parent and records its PID. Removing the
 * private PID file releases it if the kernel blocks the test's group signal. */
export function startProcessGroupHelper(pidFile: string): string {
  const file = shellQuote(pidFile);
  return [
    `: >> ${file}`,
    `(i=0; while [ -e ${file} ] && [ "$i" -lt 1200 ]; do i=$((i + 1)); sleep 0.05; done) &`,
    `echo $! >> ${file}`,
  ].join("\n");
}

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

export function useProcessGroupAssertions() {
  let calls: () => unknown[][];
  let restore: () => void;
  beforeEach(() => {
    const kill = spyOn(process, "kill");
    calls = () => kill.mock.calls;
    restore = () => kill.mockRestore();
  });
  afterEach(() => restore());

  return async function expectProcessGroupsStopped(pidFile: string, procs: readonly Pick<SpawnResult, "pid">[]): Promise<void> {
    expect(procs.length).toBeGreaterThan(0);
    for (const { pid } of procs) {
      if (pid === undefined || pid < 1) throw new Error("Missing process group leader PID");
      expect(calls()).toContainEqual([-pid, "SIGKILL"]);
    }
    const pids = (await Bun.file(pidFile).text()).trim().split("\n").map(Number);
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
    if (pids.every(pid => !processExists(pid))) return;

    // Seatbelt can kill the direct child and return success for the group
    // while denying delivery to its descendants. Keep the group signal
    // assertion and stop the private helpers through their fixture in that case.
    if (await (descendantSignalsAllowed ??= probeDescendantSignals())) {
      expect(pids.filter(processExists)).toEqual([]);
      return;
    }
    await rm(pidFile);
    await waitFor(() => pids.every(pid => !processExists(pid)), { message: "fixture helpers to exit" });
  };
}
