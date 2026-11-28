import { expect, test } from "bun:test";
import { reapChild, waitFor } from "./test-utils";

test("reapChild ends a child that reads its stdin pipe even when kill is refused, as in a sandboxed agent", async () => {
  // Reads stdin until EOF; its own 20 s deadline is only the last resort.
  const script = `
    setTimeout(() => process.exit(97), 20000).unref();
    process.stdin.on("data", () => {});
    process.stdout.write("READY");
  `;
  const child = Bun.spawn([process.execPath, "--eval", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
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
    child.kill("SIGKILL");
    await child.exited;
  }
});
