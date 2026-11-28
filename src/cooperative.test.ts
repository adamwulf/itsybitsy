/**
 * The pacing of resumable work (src/cooperative.ts), which a remote
 * snapshot's processing runs under (SPEC §20.4 "Remote snapshots"). Each
 * test sets the slice to 0 (a yield at every report) or past any run, so
 * none depends on how fast the work is.
 */
import { describe, expect, test } from "bun:test";
import { NEVER_YIELD, Pacer, runSteps, STEP_UNITS, type Steps, type WorkMeter } from "./cooperative";

/** Steps that report `reports` times `units` units, recording how far they got, and return "done". */
function counting(meter: WorkMeter, reports: number, units = STEP_UNITS) {
  const progress = { reported: 0 };
  function* steps(): Steps<string> {
    for (let i = 0; i < reports; i++) {
      progress.reported++;
      if (meter.spend(units)) yield;
    }
    return "done";
  }
  return { steps: steps(), progress };
}

describe("runSteps and NEVER_YIELD", () => {
  test("runs steps to their end at once, whatever they report", () => {
    const { steps, progress } = counting(NEVER_YIELD, 50);
    expect(runSteps(steps)).toBe("done");
    expect(progress.reported).toBe(50);
  });
});

describe("Pacer", () => {
  test("with a slice of 0 it yields once a report reaches STEP_UNITS, and runs its check after each yield", async () => {
    const events: string[] = [];
    const pacer = new Pacer({ sliceMs: 0, atYield: () => events.push("yield"), check: () => { events.push("check"); } });
    const { steps } = counting(pacer.meter, 3);
    expect(await pacer.run(steps)).toBe("done");
    expect(events).toEqual(["yield", "check", "yield", "check", "yield", "check"]);
  });

  test("reports under STEP_UNITS add up before it asks for a yield", async () => {
    let yields = 0;
    const pacer = new Pacer({ sliceMs: 0, atYield: () => { yields++; } });
    const { steps } = counting(pacer.meter, 8, STEP_UNITS / 4);
    await pacer.run(steps);
    expect(yields).toBe(2);
  });

  test("a slice longer than the run never yields", async () => {
    let yields = 0;
    const pacer = new Pacer({ sliceMs: 60_000, atYield: () => { yields++; } });
    const { steps } = counting(pacer.meter, 100);
    expect(await pacer.run(steps)).toBe("done");
    await pacer.spent(10 * STEP_UNITS);
    expect(yields).toBe(0);
  });

  test("a check that throws stops the run at that yield: the steps go no further", async () => {
    let checks = 0;
    const pacer = new Pacer({ sliceMs: 0, check: () => { if (++checks === 2) throw new Error("stopped"); } });
    const { steps, progress } = counting(pacer.meter, 10);
    await expect(pacer.run(steps)).rejects.toThrow("stopped");
    expect(progress.reported).toBe(2);
  });

  test("its yield is a macrotask: a timer scheduled before it runs before the work goes on", async () => {
    const order: string[] = [];
    const pacer = new Pacer({ sliceMs: 0, atYield: () => { if (order.length === 0) order.push("first yield"); } });
    setTimeout(() => order.push("timer"), 0);
    const { steps } = counting(pacer.meter, 3);
    await pacer.run(steps);
    order.push("done");
    expect(order).toEqual(["first yield", "timer", "done"]);
  });

  test("spent yields as a step's report does, and its check runs after", async () => {
    const events: string[] = [];
    const pacer = new Pacer({ sliceMs: 0, atYield: () => events.push("yield"), check: () => { events.push("check"); } });
    await pacer.spent(STEP_UNITS - 1);
    expect(events).toEqual([]);
    await pacer.spent(1);
    expect(events).toEqual(["yield", "check"]);
  });
});
