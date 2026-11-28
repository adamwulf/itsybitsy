/**
 * Long text work that shares the event loop (SPEC §20.4 "Remote snapshots"):
 * the word wrap of a snapshot runs on a paired machine's request path, where
 * an 8 MiB capture would otherwise hold the loop for most of a second.
 *
 * Resumable work is a generator ({@link Steps}) that reports what it did to a
 * {@link WorkMeter} and yields wherever the meter asks. {@link runSteps} runs
 * it to its end at once: with {@link NEVER_YIELD}, which never asks, that is
 * one call, so a synchronous caller (the live panes) gets exactly what it got
 * before. A {@link Pacer} runs the same steps but gives the event loop back
 * once a slice of work is spent, and checks after each yield whether the work
 * was stopped. The result is the same either way: only where the work pauses
 * differs.
 */

/** Resumable work: a generator that yields at its checkpoints and returns its result. */
export type Steps<T> = Generator<void, T, void>;

/** Where resumable work reports its work. */
export interface WorkMeter {
  /** Record `units` of work (about one per code point or row handled): true when the work should yield here. */
  spend(units: number): boolean;
}

/** The synchronous callers' meter: it never asks for a yield. */
export const NEVER_YIELD: WorkMeter = { spend: () => false };

/**
 * How many units a loop counts before it reports them, so a meter is called
 * about once per this much work, not once per code point.
 */
export const STEP_UNITS = 1024;

/** What a loop over rows reports for a row besides its length, so a run of short rows still counts. */
export const ROW_UNITS = 16;

/** Run `steps` to its end at once, ignoring its yields. */
export function runSteps<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The most work a {@link Pacer} does between two yields to the event loop. */
export const PACE_SLICE_MS = 10;

/**
 * Give the event loop back: a timer, so a timer or I/O that is due runs
 * before the work goes on, in the order it was scheduled.
 */
export const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

/** What a {@link Pacer} takes. */
export interface PaceOptions {
  /** Called after each yield, once the event loop ran: throws to stop the work (a deadline, a disconnect). */
  check?(): void;
  /** The most work between two yields, in ms: {@link PACE_SLICE_MS} when unset. 0 yields at every report. */
  sliceMs?: number;
  /** Test seam: called at each yield, before the event loop runs. */
  atYield?(): void;
}

/**
 * Paces resumable work: its {@link meter} asks for a yield once a slice of
 * work has passed since the last one, reading the clock once per
 * {@link STEP_UNITS} units or more. {@link run} runs steps to their end,
 * giving the event loop back at each yield; {@link spent} reports work done
 * outside steps and yields the same way. After each yield, `check` runs, so a
 * stop that the event loop delivered stops the work there.
 */
export class Pacer {
  private units = 0;
  private sliceStart = performance.now();

  constructor(private readonly options: PaceOptions = {}) {}

  readonly meter: WorkMeter = { spend: units => this.due(units) };

  private due(units: number): boolean {
    this.units += units;
    if (this.units < STEP_UNITS) return false;
    this.units = 0;
    return performance.now() - this.sliceStart >= (this.options.sliceMs ?? PACE_SLICE_MS);
  }

  private async pause(): Promise<void> {
    this.options.atYield?.();
    await yieldToEventLoop();
    this.sliceStart = performance.now();
    this.options.check?.();
  }

  /** Run `steps` to its end, giving the event loop back wherever it yields. */
  async run<T>(steps: Steps<T>): Promise<T> {
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await this.pause();
    }
  }

  /** Report `units` of work done outside steps; yields there when the slice is spent. */
  async spent(units: number): Promise<void> {
    if (this.due(units)) await this.pause();
  }
}
