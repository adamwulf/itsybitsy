/** Restore terminal modes on normal exit and catchable termination signals.
 * Return the same idempotent cleanup for the dashboard's graceful Ctrl+C path.
 * SIGTERM and SIGHUP stay handled after the cleanup has run: a second one
 * during a slow shutdown still ends it, but through process.exit, so the
 * "exit" listeners run (the [exit] record, and the exit drain that delivers
 * the queued restores and restores the terminal mode; SPEC §8.16). A bare
 * default kill would skip them and could leave the shell raw. SIGINT's
 * handler is dropped: the dashboard ignores SIGINT during its shutdown, so
 * that a second Ctrl-C cannot skip releasing the coordinator.
 */
export function installTerminalCleanup(stop: () => void): () => void {
  let stopped = false;
  const onInterrupt = () => { cleanup(); process.exit(130); };
  const onTerminate = () => { cleanup(); process.exit(143); };
  const onHangup = () => { cleanup(); process.exit(129); };
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    process.off("exit", cleanup);
    process.off("SIGINT", onInterrupt);
    stop();
  };
  process.on("exit", cleanup);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  process.on("SIGHUP", onHangup);
  return cleanup;
}
