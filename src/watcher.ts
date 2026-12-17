import * as runtimeNames from "./runtime-names";
/**
 * Watch each repo's .itsybitsy/agents/ directory (shallow / non-recursive) with
 * fs.watch, so the watch stays off macOS fseventsd — see the rationale at the
 * watch() call in setupWatchersAsync (recursive watching pegged fseventsd at
 * ~100% CPU and cost ~27s at startup). NOTE: on Bun 1.3.10 / macOS a
 * non-recursive DIRECTORY watch does not fire on entry changes, so the way the
 * dashboard actually stays current is the single 2s refresh below (readAllAgents
 * — catches spawn / retire and out-of-band meta.json edits — plus state
 * detection). The agents/ watch is kept as a cheap, dormant fast-path for
 * platforms / Bun versions that do dispatch directory events; dashboard-initiated
 * edits refresh immediately via executeAndRefresh regardless.
 * Captures tmux output and feeds it through parseState() for each active agent.
 */

import { watch, type FSWatcher } from "fs";
import { join } from "path";
import { readAllAgents, buildAgentTree, flattenAgentTree, readPendingQuestions, detectAgentStates, computeAge } from "./agents";
import type { Agent, FlatEntry, PendingQuestion, ReadAgentsResult, RepoReadInput } from "./agents";
import { repoDisplayName } from "./registry";
import type { RepoEntry } from "./registry";
import { checkRepoHealth, checkGlobalHealth } from "./health-check";
import type { RepoHealthReport, RepoHealthWarning } from "./health-check";
import { getActiveSystemCoordinatorModel, pollSystemCoordinator, IB_COORDINATOR_SESSION } from "./coordinator";
import { isCodexBackedCli, metadataCliOrClaude } from "./agent-cli";
import { readTmuxInfoInventory, spawnCtx as tmuxSpawnCtx, type TmuxInfoInventory } from "./tmux-poller";
import { InjectionContext } from "./types";
import { tmuxSessionTarget } from "./validation";
import { logToWatchLog } from "./watch-log";
import { readRepoSync, type RepoSyncState } from "./repo-sync";

/**
 * Map `items` through `fn` with at most `chunkSize` calls in flight at once,
 * preserving input order in the returned results. Each chunk fully settles
 * before the next begins, so peak concurrency never exceeds `chunkSize`. Used
 * to bound the per-repo `git` spawn burst in health checks (a big Promise.all
 * over ~50 repos would launch 150+ processes in one tick). A non-positive
 * `chunkSize` degrades to a single all-at-once Promise.all.
 */
export async function mapInChunks<T, R>(
  items: readonly T[],
  chunkSize: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (chunkSize <= 0) return Promise.all(items.map((item, i) => fn(item, i)));
  const results: R[] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const settled = await Promise.all(chunk.map((item, j) => fn(item, i + j)));
    results.push(...settled);
  }
  return results;
}

/**
 * Injectable bundle of the ./agents functions AgentWatcher consumes. Defaults
 * to the real implementations; tests inject fakes via `agentsCtx.set(...)` and
 * restore with `agentsCtx.reset()`. This replaces the old per-file
 * `mock.module("./agents", ...)` in watcher.test.ts — bun's mock.module is a
 * PROCESS-GLOBAL registry that is never auto-restored, so stubbing ./agents
 * there leaked into any later-loading test file whose ./agents binding resolved
 * afterward (it would receive the mockReset()-emptied stubs and get `undefined`
 * back from readAllAgents/buildAgentTree). Scoping the seam to this context
 * keeps the swap local to the watcher and off the global module registry.
 * Mirrors the SpawnContext pattern in types.ts (tmux-poller's spawnCtx,
 * coordinator's coordinatorSpawnCtx).
 */
export interface WatcherAgentsApi {
  readAllAgents: (repos: RepoReadInput[], includeArchived: boolean) => Promise<ReadAgentsResult>;
  detectAgentStates: (
    agents: Agent[],
    opts?: { reap?: boolean; confirmTmuxMissingAcrossPolls?: boolean }
  ) => Promise<void>;
  buildAgentTree: (agents: Agent[]) => Agent[];
  flattenAgentTree: (roots: Agent[], repos?: string[] | { name: string; path: string; registryName?: string }[], coordinator?: { state: string; age: string }, groupByParent?: boolean) => FlatEntry[];
  readPendingQuestions: (repoPath: string) => Promise<PendingQuestion[]>;
}

export const agentsCtx = new InjectionContext<WatcherAgentsApi>({
  readAllAgents,
  detectAgentStates,
  buildAgentTree,
  flattenAgentTree,
  readPendingQuestions,
});

/**
 * The sync-marker reader refresh() runs once per repo (src/repo-sync.ts).
 * Injectable like {@link agentsCtx}: a test that drives refresh() with fake
 * timers stubs it, since a real directory read does not settle inside a
 * microtask flush.
 */
export const repoSyncReaderCtx = new InjectionContext<(repoPath: string) => Promise<RepoSyncState | null>>(readRepoSync);

export interface WatcherEvents {
  onUpdate: (agents: Agent[], flatList: FlatEntry[], questions: PendingQuestion[], orphanedTmuxSessions: string[]) => void;
  onError?: (error: Error) => void;
}

export class AgentWatcher {
  private repos: RepoEntry[];
  private events: WatcherEvents;
  private watchers: FSWatcher[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private refreshing = false;
  private refreshQueued = false;
  private hasCompletedInitialRefresh = false;
  private _lastAgents: Agent[] = [];
  private _lastDetectedAgents: Agent[] = [];
  private _lastQuestions: PendingQuestion[] = [];
  private tmuxInfo: TmuxInfoInventory = { sessions: new Set(), panePids: new Map() };
  private tmuxInfoCache: { key: string; expiresAt: number; inventory: TmuxInfoInventory | null } | null = null;
  /** Cached coordinator tmux session_created epoch — immutable for the session
   * lifetime, so we query tmux display-message once and reuse. Cleared when
   * pollSystemCoordinator() reports 'stopped' (session ended). */
  private coordinatorSessionEpoch: number | null = null;

  /**
   * Whether flattenAgentTree groups repos under a shared parent-directory
   * header (the `tree.groupByParent` display preference). Owned here so the
   * flag flows into the flatten call in refresh(); the dashboard flips it live
   * via setGroupByParent(), which re-flattens on the next refresh with NO
   * `ib watch` restart required.
   */
  private groupByParent = false;

  /** Health check results per repo path */
  healthReports: Map<string, RepoHealthReport> = new Map();
  /** Global health warnings (e.g. missing hooks in ~/.claude/settings.json) */
  globalHealthWarnings: RepoHealthWarning[] = [];
  /** Timestamp of last health check run (for cooldown) */
  private lastHealthCheckAt = 0;
  /** The pushes and pulls running in each repo (by path) at the last refresh; a repo with none is absent. */
  repoSync: Map<string, RepoSyncState> = new Map();

  /** Public read-only access to the most recently loaded agents list */
  get lastAgents(): Agent[] {
    return this._lastAgents;
  }

  /**
   * The agents last passed to onUpdate: state detection has finished for every
   * one of them, so none is still the placeholder "unknown" that readAllAgents
   * starts with. `lastAgents` is replaced at the start of a refresh, before
   * detection fills the states in over several awaits; this one only once the
   * pass is done. Each refresh builds new Agent objects, so a later pass never
   * rewrites these. Empty until the first refresh completes. The trusted peer
   * link serves it (src/peers/peer-link.ts).
   */
  get lastDetectedAgents(): Agent[] {
    return this._lastDetectedAgents;
  }

  /** The pending questions passed to onUpdate with {@link lastDetectedAgents}, from the same refresh. */
  get lastQuestions(): PendingQuestion[] {
    return this._lastQuestions;
  }

  /** Public read-only access to the most recent live tmux session set. */
  get lastLiveTmuxSessions(): Set<string> {
    return this.tmuxInfo.sessions;
  }

  get lastTmuxPanePids(): ReadonlyMap<string, number> {
    return this.tmuxInfo.panePids;
  }

  constructor(repos: RepoEntry[], events: WatcherEvents) {
    this.repos = repos;
    this.events = events;
  }

  async start(): Promise<void> {
    this.running = true;

    // Initial load
    await this.refresh();

    // Run health checks asynchronously (non-blocking — don't delay first render)
    this.runHealthChecks();

    // Set up fs.watch on each repo's .itsybitsy/agents/, archive/, and user-questions.json
    this.setupWatchers();

    // The one periodic pass. On Bun 1.3.10 / macOS the non-recursive agents/
    // watch does not fire on spawn/retire, so this refresh() is the primary way
    // new and removed agents (and out-of-band meta.json edits) reach the
    // dashboard, and it is also what keeps agent states fresh. It replaced a 3s
    // structural refresh plus a separate 2s state-only poll: together those ran
    // ~50 detection passes/min, each one a coordinator capture-pane, a transient
    // read per agent, a questions read per repo and a dashboard render.
    // readAllAgents is cheap (~30ms). A tick that lands while a refresh is
    // running is queued (refreshQueued), never run concurrently.
    this.pollTimer = setInterval(() => {
      if (this.running) this.refresh();
    }, AgentWatcher.REFRESH_INTERVAL_MS);
  }

  /** Interval of the periodic refresh() pass — the watcher's only timer. */
  static readonly REFRESH_INTERVAL_MS = 2_000;

  /** Cooldown period for health checks (5 min) — avoids re-running on every
   *  fs.watch event. Raised from 30s: each pass fans out 3 `git` spawns per
   *  repo, so on a large repo set (~50 repos ≈ 150 processes) a 30s cooldown
   *  retriggered by every refresh was a steady background spawn storm. Health
   *  data is slow-moving; 5 min is ample. The `H` keybinding
   *  (recheckHealth → force=true) still bypasses this for an on-demand refresh. */
  static readonly HEALTH_CHECK_COOLDOWN_MS = 300_000;

  /** Max repos health-checked concurrently — bounds the `git` spawn burst so a
   *  large repo set can't launch 150+ processes in one tick. */
  static readonly HEALTH_CHECK_CHUNK_SIZE = 8;

  /** Run health checks for all repos and global config.
   *  Skips if the last check was within the cooldown period (unless force=true). */
  private async runHealthChecks(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastHealthCheckAt < AgentWatcher.HEALTH_CHECK_COOLDOWN_MS) return;
    this.lastHealthCheckAt = now;
    try {
      // Cap concurrency: process repos in fixed-size chunks instead of one big
      // Promise.all, so the per-repo `git` spawns (3 each) never exceed
      // HEALTH_CHECK_CHUNK_SIZE * 3 in flight at once.
      const [repoResults, globalWarnings] = await Promise.all([
        mapInChunks(
          this.repos,
          AgentWatcher.HEALTH_CHECK_CHUNK_SIZE,
          (r) => checkRepoHealth(r.path),
        ),
        checkGlobalHealth(),
      ]);
      for (const report of repoResults) {
        this.healthReports.set(report.repoPath, report);
      }
      this.globalHealthWarnings = globalWarnings;
    } catch {
      // Health checks are non-critical — silently ignore errors
    }
  }

  /** Re-run all health checks and refresh the UI (called on demand via H keybinding) */
  async recheckHealth(): Promise<void> {
    await this.runHealthChecks(true);
    // Trigger a full refresh so the UI picks up new health data
    if (this.running) {
      this.refresh();
    }
  }

  stop(): void {
    this.running = false;
    this.teardownWatchers();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /** Replace the repos list and reset fs.watch watchers (the poll timer keeps running) */
  updateRepos(repos: RepoEntry[]): void {
    this.repos = repos;
    this.teardownWatchers();
    this.setupWatchers();
    // Force health checks for new/changed repos (bypass cooldown)
    this.runHealthChecks(true);
  }

  /**
   * Set the parent-directory grouping preference. When the value actually
   * changes, kick a refresh() so the tree re-flattens with (or without) the
   * parent-header rows on the next tick — the live-toggle path used by the 'h'
   * settings menu. A no-op change avoids a redundant refresh.
   */
  setGroupByParent(value: boolean): void {
    if (this.groupByParent === value) return;
    this.groupByParent = value;
    if (this.running) this.refresh();
  }

  /** Close all fs.watch watchers */
  private teardownWatchers(): void {
    this.watcherGeneration++;
    for (const w of this.watchers) {
      w.close();
    }
    this.watchers = [];
  }

  private watcherGeneration = 0;
  private hasLoggedInitialWatchers = false;

  /** Set up fs.watch on each repo's .itsybitsy/agents/ and user-questions.json */
  private setupWatchers(): void {
    const gen = ++this.watcherGeneration;
    void this.setupWatchersAsync(gen);
  }

  static readonly WATCHER_CHUNK_SIZE = 4;

  private async setupWatchersAsync(gen: number): Promise<void> {
    const t0 = Date.now();
    for (let i = 0; i < this.repos.length; i++) {
      if (i > 0 && i % AgentWatcher.WATCHER_CHUNK_SIZE === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      if (!this.running || gen !== this.watcherGeneration) return;

      const repo = this.repos[i]!;
      const agentsDir = runtimeNames.agentsDir(repo.path);
      const questionsFile = runtimeNames.userQuestionsFile(repo.path);

      // Watch the agents dir NON-RECURSIVELY. We deliberately do NOT recurse:
      // each agent dir holds a full `repo/` worktree (a complete checkout), and a
      // recursive watch descended into every file of every worktree across all
      // repos. That registered huge FSEvents streams (watch.log recorded ~27s to
      // install 93 targets across 56 repos) and pegged macOS `fseventsd` at ~100%
      // CPU as agents churned files in their worktrees — churn the dashboard never
      // reads (readAllAgents only reads each agent's top-level meta.json). A
      // non-recursive watch uses kqueue, not FSEvents, so it stays entirely off
      // fseventsd (verified with lsof on Bun 1.3.10) and fixes both the CPU pin
      // and the ~27s startup.
      //
      // CAVEAT (Bun 1.3.10, macOS): a non-recursive fs.watch on a DIRECTORY does
      // not dispatch entry-change events (create / rename / unlink of children).
      // A watch on a FILE fires; a watch on a DIRECTORY does not — confirmed by an
      // isolated probe. So on this platform THIS WATCH DOES NOT FIRE on
      // spawn / retire. We keep it because it is cheap, harmless when dormant, and
      // correct on platforms / Bun versions that do dispatch directory events.
      // What actually keeps the dashboard current here is the 2s periodic
      // refresh (readAllAgents re-reads the agent dirs — catches spawn / retire
      // and out-of-band meta.json edits — and state detection runs on them).
      // Dashboard-initiated mutations (rename / model change / retire / etc.)
      // refresh immediately on their own via executeAndRefresh, independent of
      // this watch.
      try {
        const watcher = watch(agentsDir, () => {
          this.debounceRefresh();
        });
        if (!this.running || gen !== this.watcherGeneration) {
          watcher.close();
          return;
        }
        this.watchers.push(watcher);
      } catch (err) {
        this.events.onError?.(new Error(`Failed to watch ${agentsDir}: ${err}`));
      }

      try {
        const watcher = watch(questionsFile, () => {
          this.debounceRefresh();
        });
        if (!this.running || gen !== this.watcherGeneration) {
          watcher.close();
          return;
        }
        this.watchers.push(watcher);
      } catch (err) {
        // user-questions.json may not exist yet — not an error
      }
    }

    if (this.running && gen === this.watcherGeneration && !this.hasLoggedInitialWatchers) {
      this.hasLoggedInitialWatchers = true;
      logToWatchLog(
        `[startup] initial fs.watch setup completed: ${this.watchers.length} targets across ${this.repos.length} repos in ${Date.now() - t0}ms`,
      );
    }
  }

  /** Debounce refresh to avoid rapid successive updates */
  private debounceRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      if (this.running) this.refresh();
    }, 200);
  }

  /** Get coordinator info for flattenAgentTree: state + age from tmux session creation time.
   *  pollSystemCoordinator() also drives the continuous permission-prompt
   *  auto-accept and edge-triggered pane-condition logging off its single
   *  capture — see src/coordinator.ts. */
  private async getCoordinatorInfo(): Promise<{ state: string; age: string; model?: string } | undefined> {
    try {
      const state = await pollSystemCoordinator();
      if (state === "stopped") {
        // Session ended — invalidate cached epoch so a new session re-queries
        this.coordinatorSessionEpoch = null;
        return { state, age: "" };
      }
      const model = await getActiveSystemCoordinatorModel();
      const info = isCodexBackedCli(metadataCliOrClaude(model)) ? { state, model } : { state };

      // Use the cached session_created epoch when available — it's immutable
      // for the lifetime of the tmux session, so a single display-message
      // call covers every refresh until the session is replaced.
      if (this.coordinatorSessionEpoch !== null) {
        return { ...info, age: computeAge(this.coordinatorSessionEpoch) };
      }

      const proc = tmuxSpawnCtx.runner(
        ["tmux", "display-message", "-t", tmuxSessionTarget(IB_COORDINATOR_SESSION), "-p", "#{session_created}"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const output = (await new Response(proc.stdout).text()).trim();
      const exitCode = await proc.exited;
      if (exitCode !== 0 || !output) return { ...info, age: "" };

      const epoch = parseInt(output, 10);
      if (isNaN(epoch)) return { ...info, age: "" };
      this.coordinatorSessionEpoch = epoch;
      return { ...info, age: computeAge(epoch) };
    } catch {
      return undefined;
    }
  }

  private async readTmuxInfo(agents: Agent[], fallbackSessions: Set<string>): Promise<TmuxInfoInventory> {
    const agentsWithSession = agents.filter(agent => agent.meta.tmux_session);
    const fallback = { sessions: fallbackSessions, panePids: new Map<string, number>() };
    if (!fallbackSessions.size && !agentsWithSession.some(agent => agent.state !== "stopped")) {
      this.tmuxInfoCache = null;
      return fallback;
    }

    // Coalesce fs.watch bursts between periodic refreshes. A new CLI identity
    // or a stopped session must not inherit the previous pane observation.
    const launches = agentsWithSession.map(({ meta, transient, state }) => [
      meta.tmux_session, meta.claude_pid, meta.claude_pid_epoch, transient?.watchdog_pid, state === "stopped",
    ]);
    const key = JSON.stringify([[...fallbackSessions].sort(), launches]);
    const cached = this.tmuxInfoCache;
    if (cached?.key === key && Date.now() < cached.expiresAt &&
        !agentsWithSession.some(agent => agent.state === "stopped" && cached.inventory?.sessions.has(agent.meta.tmux_session))) {
      return cached.inventory ?? fallback;
    }
    const inventory = await readTmuxInfoInventory();
    this.tmuxInfoCache = { key, expiresAt: Date.now() + 1_000, inventory };
    return inventory ?? fallback;
  }

  /** Read all agents, detect states, and emit update */
  async refresh(): Promise<void> {
    // State detection has destructive authority (reaping). Serialize refreshes
    // — the 2s tick, the fs.watch debounce, setGroupByParent, recheckHealth and
    // executeAndRefresh all land here — so two passes never overlap: a stale
    // pass cannot race a newer one, and one temporal observation cannot be
    // counted twice. A request that arrives mid-pass sets refreshQueued and
    // runs once when the current pass finishes; any further requests in that
    // window coalesce into the same queued pass.
    if (this.refreshing) {
      this.refreshQueued = true;
      return;
    }
    this.refreshing = true;
    const isInitial = !this.hasCompletedInitialRefresh;
    const tRefreshStart = isInitial ? Date.now() : 0;
    try {
      const agentsApi = agentsCtx.fn;
      // The display name is what the tree shows; the registry name keys its rows
      // and is what a peer is sent (SPEC §17.1, §20.4), so a nickname rename
      // never re-keys a row.
      const reposWithDisplayNames = this.repos.map((r) => ({ path: r.path, name: repoDisplayName(r), registryName: r.name }));
      // Skip archived agents: the dashboard never renders them (flattenAgentTree
      // drops every archived row) and re-stat'ing thousands of immutable archived
      // meta.json files on every refresh tick is pure waste. See readAllAgents docs.
      const tReadStart = isInitial ? Date.now() : 0;
      const { agents, errors, orphanedTmuxSessions, liveTmuxSessions } = await agentsApi.readAllAgents(reposWithDisplayNames, false);
      const tReadMs = isInitial ? Date.now() - tReadStart : 0;

      // Report any read errors
      for (const err of errors) {
        this.events.onError?.(new Error(err.error));
      }

      // Expose the latest agent records while state detection runs.
      this._lastAgents = agents;

      // Detect state for each agent via tmux capture + parseState, and get coordinator info.
      // Lifecycle path: the watcher refresh is authorized to reap orphan PIDs
      // and tear down husk tmux sessions for agents detected as stopped.
      const tDetectStart = isInitial ? Date.now() : 0;
      const [, coordinatorInfo] = await Promise.all([
        agentsApi.detectAgentStates(agents, {
          reap: true,
          confirmTmuxMissingAcrossPolls: true,
        }),
        this.getCoordinatorInfo(),
      ]);
      const tDetectMs = isInitial ? Date.now() - tDetectStart : 0;

      const roots = agentsApi.buildAgentTree(agents);
      const repoInfos = this.repos.map((r) => ({ name: repoDisplayName(r), path: r.path, registryName: r.name }));
      const flatList = agentsApi.flattenAgentTree(roots, repoInfos, coordinatorInfo, this.groupByParent);

      // State detection may have reaped a session. Sample both Info fields
      // after it finishes, while the pending questions and the repos' sync
      // markers (one directory listing per repo) are read. A directory watch
      // does not fire on macOS (see setupWatchersAsync), so the sync directory
      // has none: this 2s pass is what shows a push or pull, and clears it.
      const tQuestionsStart = isInitial ? Date.now() : 0;
      const [questionResults, tmuxInfo, syncResults] = await Promise.all([
        Promise.all(this.repos.map((r) => agentsApi.readPendingQuestions(r.path))),
        this.readTmuxInfo(agents, liveTmuxSessions),
        Promise.all(this.repos.map(async (r) => [r.path, await repoSyncReaderCtx.fn(r.path)] as const)),
      ]);
      const repoSync = new Map<string, RepoSyncState>();
      for (const [path, state] of syncResults) if (state) repoSync.set(path, state);
      const questions = questionResults.flat();
      const tQuestionsMs = isInitial ? Date.now() - tQuestionsStart : 0;

      if (isInitial) {
        this.hasCompletedInitialRefresh = true;
        logToWatchLog(
          `[startup] initial watcher.refresh completed in ${Date.now() - tRefreshStart}ms ` +
          `(readAllAgents=${tReadMs}ms, detectStates=${tDetectMs}ms, readQuestions=${tQuestionsMs}ms)`,
        );
      }

      // Run health checks (fire-and-forget — results available on next update)
      this.runHealthChecks();

      if (!this.running) return;
      this._lastDetectedAgents = agents;
      this.tmuxInfo = tmuxInfo;
      this._lastQuestions = questions;
      this.repoSync = repoSync;
      this.events.onUpdate(agents, flatList, questions, orphanedTmuxSessions);
    } catch (err) {
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.refreshing = false;
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.refresh();
      }
    }
  }
}
