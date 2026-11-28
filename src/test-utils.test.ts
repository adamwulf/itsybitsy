import { expect, test } from "bun:test";
import { isSandboxedProcess } from "./sandbox-detect";
import { reapChild, waitFor } from "./test-utils";

type PipeChild = ReturnType<typeof spawnChild>;

/** A child with stdin and stdout pipes, and its own 20 s deadline as the last resort. */
function spawnChild(body: string) {
  const script = `setTimeout(() => process.exit(97), 20000).unref();\n${body}`;
  return Bun.spawn([process.execPath, "--eval", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
}

/**
 * This file's own cleanup, independent of the reapChild under test: close
 * the stdin pipe without waiting on it, SIGKILL (a sandbox refuses it with
 * EPERM), and wait a bounded time. So a failing assertion is not masked by
 * an EPERM from the cleanup.
 */
async function cleanUp(child: PipeChild): Promise<void> {
  try {
    Promise.resolve(child.stdin.end()).catch(() => {});
  } catch {
    /* already closed */
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* EPERM in a sandbox: EOF or the deadline ends it */
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([child.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); })]);
  clearTimeout(timer);
}

test("reapChild ends a child that reads its stdin pipe even when kill is refused, as in a sandboxed agent", async () => {
  const child = spawnChild(`process.stdin.on("data", () => {}); process.stdout.write("READY");`);
  let output = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  let killAttempts = 0;
  const refusingKill = {
    stdin: child.stdin,
    exited: child.exited,
    kill() {
      killAttempts += 1;
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
  };
  try {
    await waitFor(() => output.includes("READY"), { message: "the child's start" });
    const started = Date.now();
    await reapChild(refusingKill);
    // EOF on stdin ended it: no signal was needed, and it did not wait for its deadline.
    expect(child.exitCode).toBe(0);
    expect(killAttempts).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    await reading;
  } finally {
    await cleanUp(child);
  }
});

// It ends the child with SIGKILL, which a sandboxed agent may not send.
test.skipIf(isSandboxedProcess())("reapChild does not hang on a stdin pipe the child stopped reading", async () => {
  // Never reads stdin, so the pipe fills and a flush can never finish.
  const child = spawnChild(`setInterval(() => {}, 1000); process.stdout.write("READY");`);
  let output = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  try {
    await waitFor(() => output.includes("READY"), { message: "the child's start" });
    // More than the pipe holds: the rest stays buffered in the parent.
    child.stdin.write("x".repeat(4 * 1024 * 1024));
    const started = Date.now();
    await reapChild(child, 500);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    await cleanUp(child);
  }
});
