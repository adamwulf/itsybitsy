import { brokerProcessParentCtx } from "./src/read-broker";
import { resumeProcessCommandCtx, sendProcessParentsCtx } from "./src/ib-commands";
import { stateChildPidsCtx, stateProcessCommandCtx, stateProcessListCtx } from "./src/state-command";
/**
 * Global `bun test` preload (wired in via bunfig.toml `[test].preload`).
 *
 * Three safety jobs, all for the WHOLE test run and all impossible to forget in
 * an individual test:
 *
 *  0. Replace the home userHome() resolves with a throwaway directory, so a
 *     test that never calls setUserHome() still reads and writes nothing under
 *     the developer's real ~/.itsybitsy, ~/.claude or ~/.codex. It holds a
 *     machine name, like an installation `ib watch` has initialized. HOME is
 *     left alone: a subprocess a test starts needs its own home in its env.
 *
 *  1. Redirect the ib-watch diagnostic log away from the developer's real
 *     ~/.itsybitsy/watch.log. logToWatchLog is reached transitively by many code
 *     paths under test (orphan reaping, coordinator refcount pruning, lifecycle
 *     teardown), and any of them writing to the live log pollutes it. watch-log.ts
 *     reads IB_WATCH_LOG_PATH as its default path, so setting the env here —
 *     before any module loads — makes both the default and whatever
 *     resetWatchLogPath() restores to point at a throwaway temp file.
 *
 *     The temp path deliberately ends in `.itsybitsy/watch.log` so watch-log's own
 *     "reset restores the default" assertion (which matches /\.itsybitsy\/watch\.log$/)
 *     still holds. Individual tests that call setWatchLogPath() to a per-test temp
 *     file continue to work unchanged.
 *
 *  2. Neuter the two spawn contexts that drive the developer's fixed-name
 *     `ib-coordinator` tmux session — see the tmux safety backstop below.
 *
 * Jobs 0 and 1 live in test-preload-home.ts, which MUST stay the first import:
 * it has to run before any module that reads IB_WATCH_LOG_PATH or userHome()
 * at import time. Every other import here is static too, never a top-level
 * `await import()`. Under `bun test --isolate` and `--parallel` (Bun 1.3.14),
 * the preload runs again for each test file, and the file starts without
 * waiting for the preload's top-level await. Code after the first `await`
 * never ran, so every spawn context kept the live `Bun.spawn`.
 */
import "./test-preload-home";
import { bounceProcessCtx, coordinatorSpawnCtx } from "./src/coordinator";
import { spawnCtx as tmuxPollerSpawnCtx } from "./src/tmux-poller";
import { gitStatusSpawnCtx } from "./src/git-status";
import { codexLiveSpawnCtx } from "./src/codex-live-usage";
import { cloneRepoSpawnCtx } from "./src/clone-repo";
import { lifecycleChildPidsCtx, orphanScanProcessCtx, orphanScanSpawnCtx } from "./src/agent-lifecycle";
import type { SpawnFn, SpawnResult } from "./src/types";

// ---------------------------------------------------------------------------
// tmux safety backstop
// ---------------------------------------------------------------------------
//
// The coordinator (src/coordinator.ts) and the tmux poller (src/tmux-poller.ts)
// both talk to ONE fixed, shared tmux session — `ib-coordinator` — on the
// developer's ONE default tmux server. That session is the live coordinator the
// developer is actually using while `ib watch` runs. Unlike per-agent sessions
// (whose names carry a random agent id and live only inside a test's temp home),
// this name is a hard-coded constant, so a stray call from a test hits the real
// thing every time.
//
// The dangerous command classes both contexts can emit against that fixed
// session, and why each is unsafe against a shared server/session:
//
//   • tmux new-session ... -s ib-coordinator  — would spawn a real coordinator
//        Claude process attached to the developer's session (or collide with the
//        one already there).
//   • tmux send-keys    ... -t =ib-coordinator:  — would type keystrokes / an
//        `Enter` into whatever the developer's coordinator is doing right now.
//   • tmux kill-session ... -t =ib-coordinator:  — would tear down the developer's
//        live coordinator mid-session, dropping its refcount and transcript.
//   • tmux capture-pane ... -t =ib-coordinator:  — would read the developer's live
//        pane; harmless on its own, but it proves a real tmux subprocess launched
//        where none should.
//
// A per-test `.set(mock)` normally intercepts these, but two gaps remain that no
// individual test can close: a test that forgets to stub, and — the real hazard
// (dashboard/coordinator tests especially) — async work (a poll tick, a pending
// coordinator step) that is still draining AFTER the test called `.reset()`.
// Before this backstop, `.reset()` restored the production default, which is the
// live `Bun.spawn`, so that late work launched a real `tmux ...` against
// `ib-coordinator`.
//
// The fix installs a safe no-op runner as the RESET BASELINE of both contexts
// via SpawnContext.setDefault() (see src/types.ts). It returns a well-formed but
// empty SpawnResult — closed stdout/stderr streams and exit code 0 — and never
// calls Bun.spawn, so no subprocess is ever launched. After this, `.reset()`
// lands on the stub, not on `Bun.spawn`, while any per-test `.set(mock)` still
// overrides it exactly as before. This is wired through the bunfig preload (not
// NODE_ENV) so it is structurally in force for every `bun test` invocation.

/** Fresh, already-closed empty stream so each caller gets its own reader. */
function closedStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
}

/**
 * Safe replacement for `Bun.spawn` during tests. Returns a well-formed
 * SpawnResult with empty stdout/stderr and a success exit code, and launches no
 * subprocess. Exported so the regression test (src/test-isolation.test.ts) can
 * assert, by identity, that a context's `.reset()` restored THIS runner rather
 * than the real spawner.
 */
export const safeTestSpawnRunner: SpawnFn = (): SpawnResult => ({
  stdout: closedStream(),
  stderr: closedStream(),
  exited: Promise.resolve(0),
  kill: () => {},
});

// Importing these modules only constructs the SpawnContext singletons (no spawn
// happens at module load), then we replace their reset baseline with the stub.
coordinatorSpawnCtx.setDefault(safeTestSpawnRunner);
bounceProcessCtx.setDefault({ list: async () => [], parent: async () => null, command: async () => null });
tmuxPollerSpawnCtx.setDefault(safeTestSpawnRunner);

// The dashboard's "Git Status" stoplight probe (src/git-status.ts) runs
// `git status` against the selected agent's worktree from a timer AND from
// every selection change, so dashboard tests reach it constantly. Unlike the
// tmux contexts it can't touch the live coordinator, but a real `git status`
// against a fake test path is still a subprocess launched where none should
// be — and it keeps firing from late async work after a test tore down. Same
// backstop: the reset baseline becomes the stub (stdout "" / exit 0 → "clean").
// The same refresh also runs `git rev-parse` (HEAD hash) and `git rev-list`
// (commit count) through this context; on the stub both read as null.
gitStatusSpawnCtx.setDefault(safeTestSpawnRunner);

// The dashboard probes live Codex usage (`codex app-server`, src/codex-live-usage.ts)
// when polling starts and from an 8-hour timer. A dashboard test that resets
// usageFetchCtx leaves the real probe as the fetcher, so late async work could
// start a real codex process that talks to OpenAI. Same backstop: the stub has
// no stdin pipe, so the probe fails at once without spawning anything.
codexLiveSpawnCtx.setDefault(safeTestSpawnRunner);

// Every dashboard setRepos reads each repo's `remote.origin.url` for the peer
// snapshot (src/clone-repo.ts), and dashboard tests call it with fake paths.
// Same backstop: on the stub every origin reads as unset, and no git runs.
cloneRepoSpawnCtx.setDefault(safeTestSpawnRunner);

// The orphan scan (scanAndKillOrphans, src/agent-lifecycle.ts) lists every
// process with `ps` and kills a `bun test` whose cwd is gone and a claude
// process whose agent directory is gone. Retire, merge and nuke reach it
// from teardown, so a test that ran one with a real spawner would kill real
// processes on the developer's machine. Same backstop: on the stub `ps` lists
// nothing, so the scan finds no candidate and signals nothing.
orphanScanSpawnCtx.setDefault(safeTestSpawnRunner);
orphanScanProcessCtx.setDefault(async () => []);
lifecycleChildPidsCtx.setDefault(async () => []);
sendProcessParentsCtx.setDefault(async () => null);
resumeProcessCommandCtx.setDefault(async () => null);
brokerProcessParentCtx.setDefault(async () => null);
stateChildPidsCtx.setDefault(async () => []);
stateProcessCommandCtx.setDefault(async () => null);
stateProcessListCtx.setDefault(async () => []);
