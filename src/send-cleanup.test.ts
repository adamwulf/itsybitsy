import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warnSendCleanup } from "./send-cleanup";
import { resetWatchLogPath, setWatchLogPath, setWatchRunning } from "./watch-log";

afterEach(() => {
  setWatchRunning(false);
  resetWatchLogPath();
});

test("while ib watch runs, a send-cleanup warning goes to watch.log, not to its terminal", () => {
  const dir = mkdtempSync(join(tmpdir(), "send-cleanup-test-"));
  const printer = spyOn(console, "error").mockImplementation(() => {});
  try {
    setWatchLogPath(join(dir, "watch.log"));
    setWatchRunning(true);
    warnSendCleanup("Remote send progress update failed: rename unavailable");
    expect(printer).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, "watch.log"), "utf8")).toContain("Remote send progress update failed: rename unavailable");
  } finally {
    printer.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outside ib watch, a send-cleanup warning still goes to stderr", () => {
  const lines: string[] = [];
  const printer = spyOn(console, "error").mockImplementation((line) => { lines.push(String(line)); });
  try {
    warnSendCleanup("Send cleanup failed");
    expect(lines).toEqual(["Send cleanup failed"]);
  } finally {
    printer.mockRestore();
  }
});
