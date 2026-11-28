/** Keep a single filesystem lookup alive across a poll, an interrupt and the
 * final result check. A late completion is retained until a caller consumes it. */
export function requestLookup<T>(read: () => Promise<T>, diagnostic: (err: unknown) => void) {
  let flight: Promise<T | undefined> | undefined;
  async function withinBudget(budgetMs: number, signal?: AbortSignal): Promise<T | undefined> {
    if (signal?.aborted) return;
    const pending = flight ??= read().catch(err => { diagnostic(err); return undefined; });
    const interrupted = Symbol();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = Promise.withResolvers<typeof interrupted>();
    const abort = () => end.resolve(interrupted);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) return;
      timer = setTimeout(abort, Math.max(0, budgetMs));
      const result = await Promise.race([pending, end.promise]);
      if (result === interrupted) return;
      flight = undefined;
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function final(budgetMs: number, signal?: AbortSignal): Promise<T | undefined> {
    const joinedPending = flight !== undefined;
    const started = Bun.nanoseconds();
    const result = await withinBudget(budgetMs, signal);
    if (!joinedPending || flight || result !== undefined || signal?.aborted) return result;

    // The pending read can report a miss from before the result was published.
    // Make one fresh attempt with whatever is left of the same final budget.
    const remaining = budgetMs - (Bun.nanoseconds() - started) / 1_000_000;
    if (remaining > 0) return withinBudget(remaining, signal);
  }

  return { poll: withinBudget, final };
}
