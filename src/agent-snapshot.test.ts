/**
 * The snapshot's paced tab expansion (src/agent-snapshot.ts, SPEC §20.4
 * "Remote snapshots"; plan Phase 10 review round 3). Each test sets the
 * pacer's slice to 0, a yield at every report, so none depends on how fast
 * the work is.
 */
import { describe, expect, test } from "bun:test";
import { EXPAND_TABS_UNITS, expandTabsPaced, snapshotBodies, snapshotTexts } from "./agent-snapshot";
import { Pacer } from "./cooperative";
import { parseStateForCli } from "./parse-state";
import { expandTabs } from "./tmux-poller";

/** A capture of `slices` expansion slices, every unit a tab or a short tab-separated column. */
const tabHeavy = (slices: number): string => "\tcol\t\tx\n".repeat(Math.ceil((slices * EXPAND_TABS_UNITS) / 8)).slice(0, slices * EXPAND_TABS_UNITS);

describe("expandTabsPaced", () => {
  test("gives expandTabs' text, with tabs, lines and surrogate pairs across the slice boundaries", async () => {
    const boundary = "a".repeat(EXPAND_TABS_UNITS - 1);
    const captures = [
      "",
      "no tabs at all\nsecond line",
      "\t",
      tabHeavy(3),
      "\t".repeat(EXPAND_TABS_UNITS * 2 + 7),
      // One long line, its tabs on both sides of each cut.
      `${boundary}\t\t${boundary}\t${"b\t".repeat(EXPAND_TABS_UNITS)}`,
      // A surrogate pair cut between its halves, and a tab right after it.
      `${boundary}😀\t${"漢字\t".repeat(EXPAND_TABS_UNITS)}`,
    ];
    for (const capture of captures) {
      expect(await expandTabsPaced(capture, new Pacer({ sliceMs: 0 }))).toBe(expandTabs(capture));
    }
  });

  test("a capture without a tab comes back as it is, with no yield", async () => {
    let yields = 0;
    const capture = "x".repeat(EXPAND_TABS_UNITS * 4);
    expect(await expandTabsPaced(capture, new Pacer({ sliceMs: 0, atYield: () => { yields++; } }))).toBe(capture);
    expect(yields).toBe(0);
  });

  test("a large tab-heavy capture yields during expansion: a timer scheduled at its start fires before it ends", async () => {
    const order: string[] = [];
    const capture = tabHeavy(8);
    const pacer = new Pacer({ sliceMs: 0, atYield: () => { if (!order.includes("first yield")) order.push("first yield"); } });
    setTimeout(() => order.push("timer"), 0);
    const expanded = await expandTabsPaced(capture, pacer);
    order.push("done");
    expect(order).toEqual(["first yield", "timer", "done"]);
    expect(expanded).toBe(expandTabs(capture));
  });

  test("a check that throws at a yield stops it there: no later slice is expanded", async () => {
    let yields = 0;
    let checks = 0;
    const pacer = new Pacer({
      sliceMs: 0,
      atYield: () => { yields++; },
      check: () => { if (++checks === 2) throw new Error("stopped"); },
    });
    await expect(expandTabsPaced(tabHeavy(8), pacer)).rejects.toThrow("stopped");
    // Two slices expanded and reported, then the second yield's check stopped it.
    expect(yields).toBe(2);
  });
});

describe("snapshotBodies' paced expansion", () => {
  test("its capture and bodies are the ones a whole expandTabs gives", async () => {
    const capture = `${tabHeavy(3)}\n❯ \n`;
    const bodies = await snapshotBodies(capture, "claude", 80, new Pacer({ sliceMs: 0 }));
    const state = parseStateForCli(capture, "claude");
    const expanded = expandTabs(capture);
    expect(bodies.capture).toBe(expanded);
    expect({ unwrapped: bodies.unwrapped, wrapped: bodies.wrapped }).toEqual(snapshotTexts(state.state, state.reason, expanded, 80));
  });
});
