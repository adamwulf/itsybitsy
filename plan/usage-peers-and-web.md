# Historical usage across peers

Each install owns the usage it collects. A peer pulls a complete snapshot of that install’s usage and replaces its cached copy. The web dashboard reads the local index and the last good snapshot from each paired peer, so filtering works even when those peers are offline.

## Current status

The existing [historical scan plan](usage-scan.md) led to merge `5ccce290`, which added `ib usage scan`, and merge `6ef5e0a0`, which added compressed Codex rollouts. The scan runs independently of `ib watch`. It uses a private local SQLite index with normalized agents, sessions, and usage events as well as source checkpoints. It skips unchanged files, checks the existing prefix before resuming a growing file, and retains imported observations when sources disappear. The scan report is mostly monthly and currently lacks the filters needed for the browser. The older quota work in `ib watch` tracks current provider limits separately.[^1][^2][^3]

| Source | What the historical scanner reads |
| --- | --- |
| ItsyBitsy | Registry and repo IDs, live and archived agent metadata in both runtime layouts, retirement manifests, and saved prompts when needed for role inference. Ownership uses known session IDs and parent links, with working-directory evidence as a fallback.[^4][^5] |
| Claude Code | JSONL under `~/.claude/projects`, including subagents. Assistant records supply response identity, timestamp, actual model, and counters. Input includes uncached input, cache creation and cache reads. Repeated response snapshots are reconciled. The latest recorded cost estimate is session-lifetime and should stay out of date-filtered totals.[^6][^7] |
| Codex | `sessions` and `archived_sessions` under `CODEX_HOME` or `~/.codex`, including plain and Zstandard-compressed rollouts. The parser reads request records and cumulative checkpoints, reconciles overlapping observations, and keeps usage with an uncertain time interval outside the dated series. Provider and model are tracked separately, including LM Studio and Fugu through Codex.[^8][^9] |
| Antigravity CLI | `transcript_full.jsonl` under each conversation’s `brain` directory. Explicit counters come from `PLANNER_RESPONSE` steps. The summary database supplies workspace and parent hints. Top-level conversations without a usable transcript and steps without counters leave gaps. The parser only fills total input for the counter shape it recognizes.[^10][^11] |
| Standalone LM Studio | Desktop conversation and server-log files are inventoried. Codex rollouts are the current source of LM Studio tokens. A desktop reader would need reliable timestamped counters and a way to identify requests already counted in Codex.[^12] |

The 78 targeted historical usage and quota tests passed. I also ran a read-only parser sample on this machine. It found metered records in 21 of 25 recent Claude files, 24 of 25 recent Codex files, and all 54 discovered agy transcripts. The sample used plain files up to 5 MiB and parsed complete lines. These are per-file parser results, before session reconciliation or agent attribution. The sampled agy transcript records included 13 events with an unknown model. A read-only schema check of the agy summary database found workspace and parent columns and no dedicated token-counter columns. There was no existing usage index in this environment to audit for historical coverage. The older scan plan’s survey and this sample had different scopes.

## Phase 1 · Close gaps in the local history

1. **Import the retained transcripts.** Merge `c07e4677` added `transcript.jsonl` and `transcript.jsonl.zst` to agent archives. The scanner walks those archives for metadata only and searches the harness directories separately for sessions. An isolated scan indexed a retired Claude agent but found zero session matches when its transcript existed only in the archive. Use the archive’s metadata and verified transcript identity, including `meta.transcript.sessionId` where recorded. An archive filename provides no session ID, and an agy archive path provides no conversation ID. Feed these copies through the same harness parsers and reconcile them with their native copies. Also honor `CLAUDE_CONFIG_DIR` for discovery, as the archive writer already does.[^1][^8][^13]
2. **Fix coordinator attribution and define Role.** The current system-workspace rule attaches only Claude sessions to `@system`. An isolated Codex-only system coordinator fixture had tokens in SQLite with no attached agent, and the report omitted them. Attribute Codex-backed `@system` sessions with the recorded session identity when available. Keep older ambiguous matches visible as unresolved, and verify exact-ID attribution for repo coordinators that share a checkout. Keep **Agent type** as the recorded `agentType` from the `.md` definition. Use **Role** for coordinator, manager, worker, or unknown, using coordinator identity, declared types, and the recorded worker flag. A worker assigned a review remains a worker in this filter. The scanner’s existing review inference can stay available as a separate workload classification.[^2][^5][^14]
3. **Check totals and preserve coverage.** Run a full scan twice on a representative install and compare totals, attribution and file counts. Check native plus retained copies, native removal before first scan, a Codex model/provider switch and fork, agy records with missing counters, and source corrections. Keep explicit zero, missing counters and unknown dates distinct. Include known historical repos in the query even if they’re absent from today’s registry. The current report scopes totals to registered repo identities even when older rows remain in SQLite.[^2][^15]

This phase is done when a saved transcript survives loss of the native file without a second count, coordinator filters work for verified sessions, and the scan identifies gaps by harness and period. Use the existing index for the backfill.

## Phase 2 · Pull and replace one snapshot per peer

1. Add `ib usage sync` to publish this install’s last committed scan and pull each paired install’s published snapshot over the existing authenticated peer link. Reuse the endpoint-owning `ib watch` and its bulk-transfer plumbing. A fetch serves the last publication without triggering a scan. Start with manual sync, with a result for each peer and a clear status when a peer is offline, unsupported, or has never published.[^16]
2. Export a versioned, standalone SQLite snapshot from a consistent committed read. Include normalized repos, agent types and roles, sessions, events, and coverage counts. Keep absolute paths, raw records, prompts, and parser state in the private index. Use opaque export keys where the local index falls back to a path. Export history sourced from this install, including local standalone sessions and its retained archive copies. Keep usage found only in imported roots with unverified origin outside the combined total until its origin can be established. The browser is the only consumer that combines local data and peer caches.
3. Key the cache by authenticated install ID. Use the saved peer name for display. Stream to a temporary file, validate the format version, expected tables, length, and digest, then atomically replace only that peer’s cache. Serialize refreshes per peer. Failed refreshes keep the last good copy and its timestamps. Show the peer’s scan time and local fetch time. Exclude an unpaired peer from subsequent queries. Keep identities scoped to their origin, even if two peers have the same repo ID, agent ID, or display name. Treat a manually copied native log on a second device as an attribution problem to correct at the source.

This phase is done when repeated syncs leave totals stable, a corrected remote snapshot replaces the old totals without touching local history, and a failed or interrupted transfer leaves the previous snapshot readable. Test two peers plus local data to verify that a cached copy is never republished.

## Phase 2.5 · Trigger scans on connected peers

`ib usage scan --peers` runs the local scan and requests the default local scan on each peer connected at startup. It waits for the local scan and each peer's commit acknowledgement, explicit failure, or lost result. The endpoint-owning `ib watch` carries the fixed `usage-scan` operation through the authenticated link. Each install writes its own private index. Use `ib usage sync` separately to publish and fetch snapshots.

## Phase 3 · Browse the combined history on localhost

Add `ib usage web` with a loopback-only `Bun.serve` page and read-only queries. Show a daily token chart, totals, a breakdown by model or other selected dimension, and a paginated session table. Apply filters consistently across the chart, totals and table. Read each install’s data using the same query fields and combine the results, so closing the page or losing a peer connection leaves the stored history intact.

| Filter | Behavior |
| --- | --- |
| Start and end date | Inclusive calendar days in the displayed timezone, using event time. Match the scan’s default of `America/Chicago`. Show unbucketed usage separately because its date is unknown.[^17] |
| Harness and model | Claude, Codex, and agy. Filter by the model recorded for the event. Offer provider as a separate filter so OpenAI, LM Studio, and Fugu can be distinguished within Codex. |
| Agent type and role | Offer the actual recorded `.md` type independently of coordinator, manager, worker, or unknown. |
| Repo | Offer the registry name across installs, following the existing peer tree’s naming convention. Keep each repo’s origin available so selecting a machine narrows the result. Include unknown repo and the system coordinator.[^18] |
| Machine and session ownership | Offer this install and each cached peer. Include agent, standalone, and unresolved usage. Display freshness and coverage for the sources in view. |

Show input and output as the primary totals. Label cache and reasoning as breakdowns where already included in the primary counters. An empty or unmetered result should read differently from measured zero. Date-filtered tokens can come from sessions created before the selected range. Keep the existing scan report for agent creation and coverage, and defer periodic scanning, automatic sync, and standalone LM Studio accounting until the manual flow shows where those are needed.[^2][^6][^9]

This phase is done when a combined view can be narrowed by date, harness, model, type, role, repo, and machine together, and its totals agree with the sum of the same filters on each source individually. The local dashboard should still work with `ib watch` closed. The importer reads the files produced by the existing lifecycle and hooks. The `ib watch` endpoint handles snapshot transfers, and the separate browser process handles historical queries. The watchdog continues to handle live agent state.

[^1]: [Local scan and reconciliation transaction](../src/usage/scan.ts:scanUsage)
[^2]: [Report scoping, monthly buckets and usage totals](../src/usage/report.ts:buildReport)
[^3]: [Live Codex quota probe](../src/codex-live-usage.ts:fetchCodexLiveUsage)
[^4]: [Live and archived metadata roots](../src/usage/agents.ts:agentRoots)
[^5]: [Session ownership reconciliation](../src/usage/report.ts:readSessions)
[^6]: [Claude response, token and cost parsing](../src/usage/parsers.ts:claude)
[^7]: [Repeated response reconciliation](../src/usage/parsers.ts:mergeEvent)
[^8]: [Harness session roots](../src/usage/scan.ts:sessionRoots)
[^9]: [Codex request and cumulative token parsing](../src/usage/parsers.ts:codex)
[^10]: [Antigravity step and token parsing](../src/usage/parsers.ts:agy)
[^11]: [Antigravity summary database lookup](../src/usage/scan.ts:scanAgyWorkspaces)
[^12]: [Standalone LM Studio inventory](../src/usage/scan.ts:scanLmStudio)
[^13]: [Verified transcript retention](../src/agent-transcript.ts:archiveAgentTranscript)
[^14]: [Recorded system Codex session identity](../src/coordinator.ts:recordSystemCodexSession)
[^15]: [Test for history retained under a reused repo path](../src/usage-command.test.ts)
[^16]: [Existing peer watch-log bulk transfer](../src/peers/peer-link.ts:requestWatchLog)
[^17]: [Usage scan date and timezone defaults](../src/usage-command.ts:parseUsageScanArgs)
[^18]: [Existing repo grouping in the peer tree](../src/tui/peer-repos.ts:collectPeerRepos)
