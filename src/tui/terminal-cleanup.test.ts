import { expect, test } from "bun:test";
import { isSandboxedProcess } from "../sandbox-detect";
import { reapChild, waitFor } from "../test-utils";

/**
 * A sandboxed agent may not send signals: kill() fails with EPERM. Tests
 * that signal their child skip there, and every child also exits on its own
 * after CHILD_DEADLINE, so no test can leave one running when kill fails.
 */
const canSignal = !isSandboxedProcess();
const CHILD_DEADLINE = `setTimeout(() => process.exit(97), 20000).unref();`;

/** Resolve when the child exits; fail, rather than hang, past `ms`. */
async function exitWithin(child: { exited: Promise<number> }, ms: number, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the child did not exit within ${ms} ms (${what})`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const termination of ["SIGTERM", "SIGHUP", "SIGINT", "normal", "graceful"] as const) {
  const signals = termination !== "normal" && termination !== "graceful";
  test.skipIf(signals && !canSignal)(`late Kitty negotiation and ${termination} cleanup use the real WatchTerminal`, async () => {
    // A subprocess isolates WatchTerminal's real stdin listeners, signal
    // handlers, raw-mode setup, and global Kitty state from the test runner.
    // Wired as launchDashboard wires it; stdout is a pipe here, so the output
    // is the process.stdout fallback (terminal-writer.ts).
    const script = `
      ${CHILD_DEADLINE}
      import { installExitDrain, openTerminalOutput } from ${JSON.stringify(`${import.meta.dir}/terminal-writer.ts`)};
      import { WatchTerminal } from ${JSON.stringify(`${import.meta.dir}/watch-terminal.ts`)};
      import { TypePickerKeyboard } from ${JSON.stringify(`${import.meta.dir}/type-picker-keyboard.ts`)};
      import { installTerminalCleanup } from ${JSON.stringify(`${import.meta.dir}/terminal-cleanup.ts`)};
      const output = openTerminalOutput();
      const terminal = new WatchTerminal(output);
      let focused = false;
      const keyboard = new TypePickerKeyboard(terminal.controlView(), () => focused);
      const cleanup = installTerminalCleanup(() => { keyboard.stop(); terminal.stop(); });
      installExitDrain(output);
      terminal.start(data => keyboard.handleInput(data, input => {
        if (input === "t") focused = true;
        if (input === "n") process.exit(0);
        if (input === "q") { cleanup(); cleanup(); process.exit(0); }
      }), () => {});
      keyboard.start();
      process.stdin.on("data", () => {
        if (terminal.kittyProtocolActive) process.stdout.write("READY");
      });
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      // Carries the preload's IB_WATCH_LOG_PATH: the child's terminal logs.
      env: { ...process.env },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    let output = "";
    const readOutput = (async () => {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        output += decoder.decode(next.value, { stream: true });
      }
    })();
    try {
      await waitFor(() => output.includes("\x1b[?u"));
      // Enter Type focus BEFORE the terminal answers the capability query.
      child.stdin.write("t");
      await child.stdin.flush();
      child.stdin.write("\x1b[?0u");
      await child.stdin.flush();
      await waitFor(() => output.includes("READY"));
      // No further keypress is needed to enable report-all-keys.
      expect(output).toContain("\x1b[>7u\x1b[=24;2uREADY");
      if (termination === "normal" || termination === "graceful") {
        child.stdin.write(termination === "normal" ? "n" : "q");
        await child.stdin.flush();
      } else {
        child.kill(termination);
      }
      await exitWithin(child, 5_000, `after ${termination}`);
      await readOutput;
      expect(output.match(/\x1b\[<u/g)).toHaveLength(1);
      expect(output.match(/\x1b\[=24;3u/g)).toHaveLength(1);
      // The Type picker's reset, then stop()'s restores: bracketed paste off,
      // the Kitty pop, and the cursor shown (a stall may have dropped TUI.stop()'s).
      expect(output).toContain("\x1b[=24;3u\x1b[?2004l\x1b[<u\x1b[?25h");
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      await reapChild(child);
    }
  });
}

/**
 * The window between the cleanup and the exit: the dashboard's quit runs its
 * shutdown there. A SIGTERM or SIGHUP then must still exit through the
 * "exit" listeners (where the exit drain delivers the restores and the
 * terminal mode), not by a bare default kill.
 */
for (const [signal, code] of [["SIGTERM", 143], ["SIGHUP", 129], ["SIGINT", null]] as const) {
  test.skipIf(!canSignal)(code === null
    ? "after the cleanup ran, SIGINT is left to the caller (the dashboard ignores it while it shuts down)"
    : `after the cleanup ran, ${signal} still exits through the exit listeners (code ${code})`, async () => {
    const script = `
      ${CHILD_DEADLINE}
      import { installTerminalCleanup } from ${JSON.stringify(`${import.meta.dir}/terminal-cleanup.ts`)};
      const cleanup = installTerminalCleanup(() => process.stdout.write("STOPPED;"));
      process.on("exit", (code) => process.stdout.write("EXIT " + code + ";"));
      cleanup();
      process.stdout.write("CLEANED;");
      // A shutdown still running.
      setInterval(() => {}, 1000);
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    let output = "";
    const readOutput = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    try {
      await waitFor(() => output.includes("CLEANED;"), { message: "the cleanup" });
      child.kill(signal);
      await exitWithin(child, 5_000, `after ${signal}`);
      await readOutput;
      if (code === null) {
        expect(child.signalCode).toBe("SIGINT");
        expect(output).toBe("STOPPED;CLEANED;");
      } else {
        expect(child.signalCode).toBeNull();
        expect(child.exitCode).toBe(code);
        // The cleanup ran once; the exit listeners ran on the signal.
        expect(output).toBe(`STOPPED;CLEANED;EXIT ${code};`);
      }
    } finally {
      await reapChild(child);
    }
  });
}
