import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  clearSystemTurnState,
  overlaySystemTurnState,
  readSystemTurnState,
  systemCoordinatorStatePath,
  writeSystemTurnState,
} from "./system-coordinator-state";

describe("system coordinator turn state", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "ib-turn-state-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  test("reads nothing before any hook has fired", () => {
    expect(readSystemTurnState(home)).toBeNull();
  });

  test("records the latest turn state and can forget it", () => {
    writeSystemTurnState("waiting", home);
    expect(readSystemTurnState(home)).toBe("waiting");
    writeSystemTurnState("running", home);
    expect(readSystemTurnState(home)).toBe("running");
    clearSystemTurnState(home);
    expect(readSystemTurnState(home)).toBeNull();
  });

  test("ignores a corrupt or unknown file", async () => {
    await Bun.write(systemCoordinatorStatePath(home), "{not json");
    expect(readSystemTurnState(home)).toBeNull();
    await Bun.write(systemCoordinatorStatePath(home), JSON.stringify({ state: "complete" }));
    expect(readSystemTurnState(home)).toBeNull();
  });

  test("a failed write never throws", () => {
    expect(() => writeSystemTurnState("waiting", join(home, "missing", "dir"))).not.toThrow();
  });
});

describe("overlaySystemTurnState", () => {
  test("a stopped turn on a live pane shows waiting", () => {
    expect(overlaySystemTurnState("running", "waiting", false)).toBe("waiting");
  });
  test("a running turn, or no record, stays running", () => {
    expect(overlaySystemTurnState("running", "running", false)).toBe("running");
    expect(overlaySystemTurnState("running", null, false)).toBe("running");
  });
  test("background tasks keep a stopped turn running", () => {
    expect(overlaySystemTurnState("running", "waiting", true)).toBe("running");
  });
  test("pane states other than running always win", () => {
    for (const pane of ["stopped", "compacting", "rate_limited"] as const) {
      expect(overlaySystemTurnState(pane, "waiting", false)).toBe(pane);
    }
  });
});
