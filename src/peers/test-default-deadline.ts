// Test support for the host reads' default deadline (`realDeadlineTimer` in
// agent-reads.ts, used when a read's bounds name no `deadlineTimer`). Not a
// test file itself.

/** One `setTimeout` of the caught length: its callback, and what has happened to it. */
export interface CaughtTimeout {
  /** The callback the code under test passed. */
  callback: () => void;
  /** The handle `setTimeout` returned, which `clearTimeout` is given back. */
  handle: object;
  /** `fire()` ran it. */
  fired: boolean;
  /** `clearTimeout` was given its handle. */
  cleared: boolean;
}

/**
 * Catches the default deadline's `setTimeout`, so a test of a read with no
 * `deadlineTimer` in its bounds still fires its deadline itself. Until
 * `restore()`, a `setTimeout` of exactly `ms` is recorded in `caught` and
 * not armed, and `clearTimeout` of its handle marks it cleared; every other
 * `setTimeout` and `clearTimeout` runs as usual. `fire()` runs each caught
 * callback not yet fired or cleared, and throws when there is none, so a
 * deadline never armed fails the test instead of leaving it waiting. Pick an
 * `ms` nothing else in the test uses. Load can only make such a test slower:
 * no time has to pass for the deadline to fire, and it cannot fire early.
 */
export function catchDefaultDeadline(ms: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const caught: CaughtTimeout[] = [];
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== ms) return realSetTimeout(callback, delay, ...args);
    const timeout: CaughtTimeout = { callback: () => callback(...args), handle: {}, fired: false, cleared: false };
    caught.push(timeout);
    return timeout.handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: unknown) => {
    const timeout = caught.find(t => t.handle === handle);
    if (timeout) timeout.cleared = true;
    else realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout;
  return {
    caught,
    fire() {
      const due = caught.filter(t => !t.fired && !t.cleared);
      if (due.length === 0) throw new Error(`no setTimeout of ${ms} ms is armed`);
      for (const timeout of due) {
        timeout.fired = true;
        timeout.callback();
      }
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}
