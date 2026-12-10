# Plan for `ib usage scan`

`ib usage scan` imports local agent and session history into a SQLite index and prints a coverage report. It works with `ib watch` closed. The index will support a future web dashboard and static exports. This command handles importing and reporting coverage.

## Command

```sh
ib usage scan
ib usage scan --json
ib usage scan --repo itsybitsy --repo muse --since 2026-11-01
ib usage scan --session-root codex=/Volumes/Backup/codex/sessions
ib usage scan --rescan
```

- The default scans all registered local repos and the standard session roots. Repeat `--repo` to narrow the report and agent metadata scan. Session files live in shared roots, so a repo filter can still require reading a new session file to establish its owner.
- `--since YYYY-MM-DD` sets the report's lower bound, inclusive at midnight. Keep indexing older events so a later report can use them. Store timestamps in UTC and default report buckets to `America/Chicago`, with `--timezone <IANA zone>` as an override.
- Repeat `--session-root <harness>=<path>` to add relocated homes or backups by their session directory. Keep the built-in roots enabled. Label external sessions with the machine inferred from a confirmed agent match, or leave the source machine unresolved when ambiguous.
- `--rescan` rereads selected sources and rechecks attribution. It retains observations from files that have aged out. A regular scan revisits files when their contents or parser version change.
- `--json` writes one versioned report to stdout. Progress goes to stderr in either mode. Exit 0 for a completed scan, with warnings for individual unavailable roots, unreadable files, or unsupported records. Exit nonzero for invalid arguments or index failures. Preserve the last committed index on failure.

## Source discovery

Use the repo registry reader and the existing runtime paths for the current layout. Add an explicit read-only probe for legacy `.ittybitty` paths. The scanner should discover the current machine's history and accept additional local session roots. Peer histories can be imported later with an explicit source identity.

| Source | What to read | What to extract |
| --- | --- | --- |
| Registered repos | `~/.itsybitsy/repos.json` via `src/registry.ts` and each repo's runtime `repo-id` when available | Stable repo identity and display name. Canonicalize paths for matching including worktrees. Keep a record of unavailable repos. |
| Live and archived agents | `<repo>/.itsybitsy/agents/*/meta.json`, `<repo>/.itsybitsy/archive/*/meta.json`, and corresponding legacy paths | Agent ID, queue key, creation time, configured model and harness, declared type, legacy worker flag, and harness session IDs. Use `created_epoch` with `created` as a fallback. Record archive times separately. Use `retirement.json` where present and parse the archive folder's local timestamp as a fallback, marking its precision and provenance. |
| Agent assignment | Initial task in `meta.prompt` and, if absent, the saved `prompt.txt` | Classify role using the original assignment text. Read the supplemental file only when the metadata cannot resolve the role. Keep the classification and evidence category in the index. |
| Claude Code | `~/.claude/projects/**/*.jsonl`, including nested subagent files | Session ID, working directory, assistant response/message ID, event time, actual model, and input/output/cache counters from `message.usage`. |
| Codex | `sessions/` and `archived_sessions/` under `CODEX_HOME` or its default, `~/.codex` | `session_meta` IDs, provider and source, `turn_context` model and working directory, and `event_msg` records of type `token_count`. Index LM Studio and Fugu sessions through this same reader when present. |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` | Conversation ID from the path, plus `PLANNER_RESPONSE` step index, event time, model, and any explicit input, output, and cache counters. If needed, inspect `conversation_summaries.db` read-only for workspace attribution. Per-conversation databases remain a follow-up source until their usage schema is verified. |
| LM Studio desktop | Configured LM Studio home, observed at `~/.cache/lm-studio/` on this machine | Inventory standalone conversations and server logs as optional sources. Enable usage import only once they offer a verified timestamped input/output split and a way to correlate or exclude requests already counted in Codex rollouts. |

Read metadata and structured events. Broad scans of terminal captures, debug logs, credentials, and current quota caches are outside the importer. Exact historical concurrency would require more lifecycle evidence from sources such as `agent.log`.

## Identity and role attribution

- **Agent identity.** Use source machine, stable repo identity, and agent ID together. Use `queue_key` as additional identity evidence when present. Merge live and archived snapshots of the same agent. Count creation once and retain distinct archive events and observed session IDs. Separate identities across repos even when short agent IDs collide.
- **Session ownership.** Join Claude on `session_id`, Codex variants on `codex_session_id`, and agy on `agy_conversation_id`. Use explicit parent/subagent information when available so harness children can contribute usage to their owning `ib` agent without inflating the agent count. With no exact owner, a canonical working directory or identifiable agent worktree can establish a repo. Leave the agent unresolved unless the evidence uniquely identifies it. Keep standalone sessions and unknown repo attribution queryable.
- **Harness, provider, and model.** Keep these as separate fields. For example, `lmstudio:<model>` is an `ib` selector for a Codex harness using the LM Studio provider. Hold on to the configured model for agent creation reports and prefer the recorded model for token events. Use an explicit unknown value when actual model attribution is ambiguous.
- **Declared type and effective role.** Keep `agentType` and legacy flags for a declared-type filter. Derive a separate effective role using the following rules, in order. Attach a source and confidence to the result.

  1. Known system and repo coordinator identities or types map to `coordinator`. Preserve the distinction in declared type.
  2. An explicitly mapped reviewer type maps to `reviewer`. Custom types can be added to an explicit mapping after inspecting the user's type names.
  3. A clear initial assignment to review, audit, or verify another agent's work maps to `reviewer` even when its declared type is `worker`. Recognize direct assignments such as “Review agent X's changes and report findings.” Skip shared instructions, quoted review requests, and incidental language such as “implement the fix and review your diff.”
  4. Fall back to the declared manager or worker type, then the legacy worker flag where the meaning is known. Use `unknown` for ambiguous assignments. Keep useful custom types visible even when their effective role is unknown.

  Use deterministic, versioned rules and store the evidence category, such as `declared_type` or `assignment_inferred`. An exact reviewer type and an inferred reviewer can both appear in a reviewer filter, with inference visible and independently filterable. Assign one primary role per agent for rollups. Mixed assignments with no clear primary role stay unknown. Classification uses the initial assignment, so later changes in duties remain an open question.

## Parsing and token accounting

- Stream JSONL records. Advance an active-file cursor through the last complete line and revisit partial tails. Track parse errors, unsupported shapes, and missing counters separately. A complete malformed line should not prevent reading later records.
- Store UTC event time, session identity, source event identity, and nullable input/output/cache/reasoning counters. Preserve original counter fields needed for auditing. Explicit zero is a recorded value. Missing or ambiguous counters remain null.
- For Claude, deduplicate repeated or copied assistant records using the most reliable response identity available. Confirm the treatment of partial records against fixtures. Record uncached input, cache creation and cache read separately, and derive total input from the fields appropriate to that schema.
- For Codex, compare consecutive `total_token_usage` snapshots within a rollout or known counter segment. Repeated totals produce no new usage. Use `last_token_usage` to cross-check deltas or cover an unambiguous request when cumulative data is missing. Handle counter resets, imported sessions with a missing prefix, and forked history explicitly. A first cumulative total covering an unknown interval can contribute to a separately labeled session total without being assigned wholesale to that day's chart. Confirm cached-input and reasoning inclusion by format version before combining counters.
- For agy, deduplicate metered steps by conversation and step identity. Record model and time from each step where available. Check whether the cache count is included in input for the observed format. Count the conversation in session coverage even if its transcript has no metered steps.
- In every harness, deduplicate across copies and moved files through logical session and event identity. Keep links to the contributing sources. Prefer observed event times for the token timeline, and report unbucketed usage when the time cannot be established.

## Local index and refresh

Use Bun's `bun:sqlite` at `~/.itsybitsy/usage/index.sqlite`. Keep the database private to the user. It stores both the scan cache and the historical observations. As raw logs expire, the database remains the local copy of previously imported usage.

| Records | Contents |
| --- | --- |
| Repos, agents, and lifecycle observations | Stable identities, display labels, creation/archive times, declared type, effective role, and classification source |
| Sessions and ownership | Harness, provider, session ID, model observations, repo/agent link, and attribution source |
| Usage events | Deduplicated counters, timestamps, and source references |
| Sources and scan runs | Path and source kind, file identity, size and mtime, committed offset, parser version, coverage status, and scan diagnostics |

Skip unchanged files. For a growing JSONL file with the same identity and a matching checkpoint, read from its stored offset with the parser state needed for that session. For a replacement, truncation, or parser upgrade, reparse the readable file and transactionally refresh its source observations. Preserve observations that no longer have a readable copy, and show their retained status. Keep versioned schema migrations and distinguish a correction from a file that disappeared. Commit cursor and observations together. Permit dashboard reads during scans and serialize scan writers. Store structured metrics, identifiers, and terse diagnostics without copying prompts, transcripts, or raw parse-error lines into the index.

## Report

The default output is a coverage summary. Count unique agents after deduplication. Distinguish matched session files from agents with recorded token counters. Show missing roots or parse problems when they affect coverage. The numbers below are illustrative.

```text
Usage scan · 2026-11-01 through 2026-11-30 · America/Chicago
Scope  All registered local repos
Index  ~/.itsybitsy/usage/index.sqlite
Files  34 new · 28 updated · 1,102 unchanged · 2 unreadable

Harness       Provider       Agents   Session matched   With tokens
Claude Code   Anthropic         230               179           173
Codex         OpenAI            180               146           142
Codex         LM Studio          15                15            15
agy           Google             20                18             4

ib agent tokens     81.2M input · 6.4M output
Standalone tokens    3.5M input · 0.4M output
Agent roles         12 coordinator · 18 manager · 352 worker
                    43 reviewer (35 inferred) · 20 unknown
Attribution         27 standalone sessions · 9 sessions with unknown repo
Coverage            Token totals include records with observed counters
```

In the report window, count agents by their creation time and usage by event time. The coverage table describes session matches and token availability for the agent creation cohort. The `ib agent tokens` line includes attributed usage in the window from agents created earlier. Report standalone usage separately. In JSON, expose `schemaVersion`, the reporting window and timezone, scan and file counts, coverage by repo/harness/provider/month, agent counts by declared type and effective role, token totals, and warnings. Emit raw integer counts and use null for unavailable measurements.

## Implementation order

1. Add repo discovery, agent metadata import, identity deduplication, and the coverage report. Verify against live and archived duplicates, rehires, legacy layout, and missing metadata.
2. Import Claude and Codex sessions, including the LM Studio provider. Add focused fixtures for repeated counters, model switches, partial tails, copied or moved transcripts, and missing history.
3. Import agy transcripts and report their coverage. Add role inference with examples of explicit review assignments, mixed duties, and misleading prompt boilerplate.
4. Run the scan twice against local data. Verify that unchanged files are skipped and totals are stable. Exercise a growing file and a removed or relocated source. Run `bun test` and `bunx tsc --noEmit` after implementation.

The first historical survey found 22,760 archived metadata records and 35 in current agent directories before deduplication. Exact ID matching found a transcript for about 17% of Claude records and 21% of Codex records in the standard roots. Only six of 63 agy transcripts exposed explicit token counters. Use the first real scan to locate gaps by repo and period. If retention proves to be the main gap, consider collecting normalized counters periodically while source logs still exist.

The scanner's lifecycle impact is limited to reading snapshots. It adds no hooks or watchdog work. `ib watch` stays independent and can later link to a dashboard backed by the same index.
